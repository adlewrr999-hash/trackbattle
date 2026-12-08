"""Small inspectable classifier. Only version suggestions can come from learned weights."""

import hashlib
import json
import math
import re
from collections import Counter

from music_metadata import QUALIFIER, STATUSES, TYPES, VERSIONS, fold, classify

RULES = "metadata-2"
AXES = {
    "version": {"original", *VERSIONS},
    "status": {"unconfirmed", "official", *STATUSES},
    "type": {"unknown", "standalone", *TYPES},
    "role": {"primary", "joint", "guest", "unknown"},
}
MODEL_LABELS = set(VERSIONS)
MAX_BYTES = 1_000_000


def packed(value):
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    )


def digest(value):
    return hashlib.sha256(packed(value).encode()).hexdigest()


def features(track):
    """CC0 core field allowlist, shared by offline training and serving. No free-text notes or tags."""
    return {
        "title": track["title"][:500],
        "album": (track.get("album") or "")[:500],
        "duration": int(track.get("length") or 0),
        "credits": len(set(track.get("artistIds") or [])),
        "year": (track.get("date") or "")[:4],
        "isrc": bool(track.get("isrcs")),
    }


def vector(fields):
    words = Counter()
    for prefix, value in [("t", fields["title"]), ("a", fields["album"])]:
        if not value:
            continue
        for match in QUALIFIER.finditer(value):
            marker = next((p for p in match.groups() if p), "")
            for w in fold(marker).split():
                words["qual:" + w] += 1
        tokens = fold(value).split()[:60]
        for word in tokens:
            words[prefix + ":" + word] += 1
            framed = "^" + word + "$"
            for n in (3, 4):
                words.update(
                    prefix + framed[i : i + n] for i in range(len(framed) - n + 1)
                )
        words.update(prefix + ":" + a + " " + b for a, b in zip(tokens, tokens[1:]))
    words["credits:" + str(min(fields["credits"], 3))] = 1
    if fields["duration"]:
        words["length:" + str(min(10, fields["duration"] // 60000))] = 1
    if fields["year"]:
        words["dated"] = 1
    if fields["isrc"]:
        words["isrc"] = 1
    return {k: 1 + math.log(v) for k, v in words.items()}


def validate(model):
    if (
        model.get("schema") != 1
        or model.get("rules") != RULES
        or not isinstance(model.get("heads"), dict)
        or not model["heads"]
    ):
        raise ValueError("Несовместимый формат модели.")
    if len(packed(model).encode()) > MAX_BYTES:
        raise ValueError("Модель слишком велика.")
    for label, head in model["heads"].items():
        if label not in MODEL_LABELS or not isinstance(head, dict):
            raise ValueError("Неизвестный класс.")
        weights = head.get("weights")
        if not isinstance(weights, dict) or len(weights) > 5000:
            raise ValueError("Недопустимый словарь.")
        if any(not isinstance(k, str) or len(k) > 1024 for k in weights):
            raise ValueError("Недопустимый признак.")
        for v in [*weights.values(), head.get("bias"), head.get("threshold")]:
            if type(v) not in (float, int) or not math.isfinite(v) or abs(v) > 1000:
                raise ValueError("Недопустимый вес.")
    return model


def scores(fields, model):
    values = vector(fields)
    norm = math.sqrt(sum(v * v for v in values.values())) or 1
    return {
        k: h["bias"] + sum(v * h["weights"].get(f, 0) for f, v in values.items()) / norm
        for k, h in model["heads"].items()
    }


def recording_facets(track):
    stored = track.get("classification")
    if not isinstance(stored, dict):
        return classify(track)
    fields = {k: stored[k] for k in ("status", "type", "version", "role")
              if isinstance(stored.get(k), list) and all(isinstance(v, str) for v in stored[k])}
    if isinstance(stored.get("baseTitle"), str):
        fields["baseTitle"] = stored["baseTitle"]
    if isinstance(stored.get("evidence"), list):
        fields["evidence"] = [v for v in stored["evidence"] if isinstance(v, dict)
                              and all(isinstance(v.get(k), str) for k in ("axis", "value", "confidence"))]
    return fields if len(fields) == 6 else {**classify(track), **fields}


def analyze(track, model=None):
    f = dict(recording_facets(track))
    parsed = classify(track)
    f["version"] = parsed["version"]
    evidence = f.get("evidence", [])
    flags = []
    if any(
        e["axis"] == "status"
        and e["value"] in {"removed", "lost", "unreleased"}
        and (e["confidence"] == "low" or "official" in f["status"])
        for e in evidence
    ):
        flags.append("Спорные сведения о выпуске или доступности")
    rare = set(f["version"]) & {"demo", "snippet", "alternate"} or set(f["status"]) & {
        "unreleased",
        "exclusive",
    }
    if not track.get("isCollaboration") and re.search(r"\b(feat(?:uring)?|ft)\.?(?=\s)", track["title"], re.I):
        flags.append("Возможное гостевое участие без структурированного кредита")
    if rare:
        flags.append("Редкая категория")
    if f["status"] == ["unconfirmed"]:
        flags.append("Статус выпуска не подтверждён")
    suggestions = []
    if model:
        for label, score in scores(features(track), model).items():
            if (
                score >= model["heads"][label]["threshold"]
                and label not in f["version"]
            ):
                suggestions.append(label)
        if suggestions:
            flags.append("Расхождение модели с правилами")
    return {
        "flags": flags,
        "suggestions": suggestions,
        "source": track.get("source", "MusicBrainz"),
        "version": f["version"],
        "versionEvidence": [e for e in parsed["evidence"] if e["axis"] == "version"],
        "state": "review"
        if flags and ("Спорные" in flags[0] or suggestions)
        else "unknown"
        if f["status"] == ["unconfirmed"]
        else "structured"
        if any(e["axis"] == "status" and e["confidence"] == "high" for e in evidence)
        else "tentative",
        "priority": 4 * len(flags)
        + 10 * bool(suggestions)
        + 8 * bool(flags and flags[0].startswith("Спорные")),
    }
