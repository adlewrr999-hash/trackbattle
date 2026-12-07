"""Offline-only training; the web process never imports scikit-learn."""

import hashlib
import math
import time
from pathlib import Path
from .classifier import MODEL_LABELS, RULES, digest, packed, scores, validate, vector

LIMIT = 32 * 1024 * 1024


def read_file(path, limit):
    with Path(path).open("rb") as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Файл превышает лимит.")
    return data


def clean(rows):
    by_id = {}
    for e in rows:
        if e.get("source") != "musicbrainz-core" or e.get("license") != "CC0-1.0":
            raise ValueError("Недопустимый источник.")
        if e.get("review") != "confirmed" or "version" not in e.get("labels", {}):
            continue
        f = e["features"]
        if (
            set(f) != {"title", "album", "duration", "credits", "year", "isrc"}
            or not all(
                isinstance(f[k], str) and len(f[k]) <= 500
                for k in ("title", "album", "year")
            )
            or not all(type(f[k]) is int and f[k] >= 0 for k in ("duration", "credits"))
            or type(f["isrc"]) is not bool
            or not e["artists"]
            or not all(isinstance(a, str) and a for a in e["artists"])
            or not set(e["labels"]["version"]) <= MODEL_LABELS | {"original"}
            or not e["labels"]["version"]
            or not e["evidence"]
        ):
            raise ValueError("Некорректный проверенный пример.")
        if e["id"] in by_id and by_id[e["id"]] != e:
            raise ValueError("Конфликт версий примера.")
        by_id[e["id"]] = e
    return [by_id[k] for k in sorted(by_id)]


def split(rows):
    parents = {}

    def root(k):
        parents.setdefault(k, k)
        while parents[k] != k:
            parents[k] = parents[parents[k]]
            k = parents[k]
        return k

    for e in rows:
        artists = e["artists"]
        for k in artists[1:]:
            a, b = sorted((root(artists[0]), root(k)))
            parents[b] = a
    sets = [[], [], []]
    for e in rows:
        bucket = (
            int(hashlib.sha256(root(e["artists"][0]).encode()).hexdigest()[:8], 16)
            % 100
        )
        sets[0 if bucket < 65 else 1 if bucket < 82 else 2].append(e)
    return sets


def metric(truth, pred):
    tp = sum(a and b for a, b in zip(truth, pred))
    fp = sum(not a and b for a, b in zip(truth, pred))
    fn = sum(a and not b for a, b in zip(truth, pred))
    return {
        "support": sum(truth),
        "negative": len(truth) - sum(truth),
        "fp": fp,
        "fn": fn,
        "precision": tp / max(1, tp + fp),
        "recall": tp / max(1, tp + fn),
        "f1": 2 * tp / max(1, 2 * tp + fp + fn),
    }


def evaluate(model, rows):
    start = time.perf_counter()
    scored = [scores(e["features"], model) for e in rows]
    elapsed = time.perf_counter() - start
    result = {}
    for k, h in model["heads"].items():
        truth = [k in e["labels"]["version"] for e in rows]
        base = [k in e["baseline"]["version"] for e in rows]
        pred = [s[k] >= h["threshold"] for s in scored]
        result[k] = {
            "rules": metric(truth, base),
            "linear": metric(truth, pred),
            "hybrid": metric(truth, [a or b for a, b in zip(base, pred)]),
            "never": metric(truth, [False] * len(truth)),
        }
    return result, round(1000 * elapsed / max(len(rows), 1), 4)


def thresholds(margins):
    values = sorted(set(float(x) for x in margins))
    if len(values) > 128:
        values = [values[i * (len(values) - 1) // 127] for i in range(128)]
    return [*values, values[-1] + 1]


def train(examples):
    import sklearn
    from sklearn.feature_extraction import DictVectorizer
    from sklearn.linear_model import LogisticRegression

    rows = clean(examples)
    tr, val, test = split(rows)
    if not all((tr, val, test)):
        raise ValueError("Недостаточно независимых исполнителей для трёх выборок.")
    vec = DictVectorizer()

    def normalized(e):
        v = vector(e["features"])
        n = math.sqrt(sum(x * x for x in v.values())) or 1
        return {k: x / n for k, x in v.items()}

    x = vec.fit_transform(normalized(e) for e in tr)
    names = vec.get_feature_names_out()
    model = {"schema": 1, "rules": RULES, "heads": {}}
    skipped = []
    for label in sorted(MODEL_LABELS):
        y = [label in e["labels"]["version"] for e in tr]
        yv = [label in e["labels"]["version"] for e in val]
        if min(sum(y), len(y) - sum(y), sum(yv), len(yv) - sum(yv)) < 3:
            skipped.append(label)
            continue
        clf = LogisticRegression(
            class_weight="balanced", solver="liblinear", random_state=19, max_iter=500
        ).fit(x, y)
        coefs = clf.coef_[0]
        top = sorted(range(len(coefs)), key=lambda i: -abs(coefs[i]))[:1000]
        h = {
            "bias": float(clf.intercept_[0]),
            "threshold": 0.0,
            "weights": {
                str(names[i]): round(float(coefs[i]), 7) for i in top if coefs[i]
            },
        }
        single = {"heads": {label: h}}
        sv = [scores(e["features"], single)[label] for e in val]
        base = [label in e["baseline"]["version"] for e in val]

        # Validation selects the operating threshold; the test set is touched only after freezing it.
        def objective(threshold):
            m = metric(yv, [b or v >= threshold for b, v in zip(base, sv)])
            return m["f1"], m["precision"], threshold

        h["threshold"] = max(thresholds(sv), key=objective)
        model["heads"][label] = h
    if not model["heads"]:
        raise ValueError(
            "Для каждого класса нужны подтверждённые положительные и отрицательные примеры."
        )
    validate(model)
    validation, _ = evaluate(model, val)
    quality, latency = evaluate(model, test)
    # Offline comparator. Its vocabulary and document frequencies are fitted on training groups only.
    from sklearn.feature_extraction.text import TfidfVectorizer

    tfidf = TfidfVectorizer(
        analyzer="char_wb", ngram_range=(2, 5), max_features=3000, sublinear_tf=True
    )
    text = lambda e: e["features"]["title"] + " " + e["features"]["album"]
    xx = tfidf.fit_transform(text(e) for e in tr)
    xv = tfidf.transform(text(e) for e in val)
    xt = tfidf.transform(text(e) for e in test)
    for k in model["heads"]:
        base = LogisticRegression(
            class_weight="balanced", solver="liblinear", random_state=19
        ).fit(xx, [k in e["labels"]["version"] for e in tr])
        yval = [k in e["labels"]["version"] for e in val]
        margins = base.decision_function(xv)
        threshold = max(
            thresholds(margins),
            key=lambda t: (metric(yval, [bool(m >= t) for m in margins])["f1"], t),
        )
        quality[k]["tfidf"] = metric(
            [k in e["labels"]["version"] for e in test],
            [bool(m >= threshold) for m in base.decision_function(xt)],
        )
    safe = all(
        min(v["hybrid"]["support"], v["hybrid"]["negative"]) >= 10
        and all(v["hybrid"][m] >= v["rules"][m] for m in ("precision", "recall", "f1"))
        for split_metrics in (validation, quality)
        for v in split_metrics.values()
    )
    improved = any(v["hybrid"]["f1"] > v["rules"]["f1"] for v in quality.values())
    return model, {
        "schema": 1,
        "dataset": digest(rows),
        "sizes": [len(tr), len(val), len(test)],
        "validation": validation,
        "test": quality,
        "eligible": safe and improved,
        "skipped": skipped,
        "ms_per_record": latency,
        "bytes": len(packed(model).encode()),
        "sklearn": sklearn.__version__,
        "created": int(time.time()),
        "false_merges": None,
    }
