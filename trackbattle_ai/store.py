"""Public analysis cache and append-only, moderator-reviewed labels."""

import json
import time
from uuid import uuid4

from music_metadata import classify
from . import relations
from .classifier import RULES, analyze, digest, features, packed, validate


def decoded(version, body):
    model = validate(json.loads(body))
    if digest(model) != version:
        raise ValueError("Неверная подпись содержимого модели.")
    return model


def model_for(db):
    row = db.execute("SELECT value FROM ai_config WHERE name='model'").fetchone()
    version = row["value"] if row else "rules"
    if version == "rules":
        return RULES, None
    cached = _models.get(version)
    if cached:
        return version, cached
    row = db.execute("SELECT artifact FROM ai_models WHERE id=?", (version,)).fetchone()
    try:
        model = decoded(version, row["artifact"])
    except (ValueError, TypeError, KeyError, AttributeError):
        return RULES, None
    _models.clear()
    _models[version] = model
    return version, model


_models = {}


def refresh(db, ids):
    version, model = model_for(db)
    now = int(time.time())
    for i in range(0, len(ids), 100):
        batch = ids[i : i + 100]
        marks = ",".join("?" for _ in batch)
        rows = db.execute(
            f"""SELECT r.id,r.data,r.family,a.fingerprint,a.algorithm FROM music_recordings r
            LEFT JOIN ai_analysis a ON a.recording=r.id WHERE r.id IN ({marks})""",
            tuple(batch),
        ).fetchall()
        changed = []
        updates = []
        for row in rows:
            fp = digest(row["data"])
            if fp == row["fingerprint"] and version == row["algorithm"]:
                continue
            track = json.loads(row["data"])
            result = analyze(track, model)
            updates.append(
                (
                    row["id"],
                    fp,
                    version,
                    now,
                    result["priority"],
                    result["state"],
                    packed(result),
                )
            )
            changed.append({**dict(row), "fresh_version": result["version"]})
        db.executemany(
            """INSERT INTO ai_analysis VALUES(?,?,?,?,?,?,?) ON CONFLICT(recording) DO UPDATE SET
            fingerprint=excluded.fingerprint,algorithm=excluded.algorithm,analyzed=excluded.analyzed,
            priority=excluded.priority,state=excluded.state,payload=excluded.payload""",
            updates,
        )
        if changed:
            db.executemany(
                "DELETE FROM ai_facets WHERE recording=?", [(r["id"],) for r in changed]
            )
            facets = []
            for r in changed:
                info = json.loads(r["data"])["classification"]
                info["version"] = r["fresh_version"]
                facets.extend(
                    (r["id"], axis, v)
                    for axis in ("version", "status", "type", "role")
                    for v in set(info[axis])
                )
            db.executemany("INSERT INTO ai_facets VALUES(?,?,?)", facets)
            relations.update(db, changed)


def annotate(db, tracks):
    ids = list({t["id"] for t in tracks})
    result = {}
    active, _ = model_for(db)
    for i in range(0, len(ids), 150):
        batch = ids[i : i + 150]
        marks = ",".join("?" for _ in batch)
        get = f"SELECT recording,algorithm,analyzed,payload FROM ai_analysis WHERE recording IN ({marks})"
        rows = db.execute(get, tuple(batch)).fetchall()
        missing = set(batch) - {
            r["recording"] for r in rows if r["algorithm"] == active
        }
        if missing:
            refresh(db, sorted(missing))
            rows = db.execute(get, tuple(batch)).fetchall()
        for row in rows:
            result[row["recording"]] = {
                **json.loads(row["payload"]),
                "algorithm": row["algorithm"],
                "analyzed": row["analyzed"],
            }
        for edge in db.execute(
            f"""SELECT left_id,right_id,decision FROM ai_relations WHERE kind='duplicate' AND decision IN ('confirmed','rejected')
            AND (left_id IN ({marks}) OR right_id IN ({marks}))""",
            (*batch, *batch),
        ).fetchall():
            a, b = edge["left_id"], edge["right_id"]
            for key, other in ((a, b), (b, a)):
                if key in result:
                    result[key].setdefault(edge["decision"], []).append(other)
    for t in tracks:
        if t["id"] in result:
            ai = result[t["id"]]
            t["analysis"] = ai
            if "version" in ai:
                if "classification" not in t:
                    t["classification"] = classify(t)
                t["classification"]["version"] = ai["version"]
                t["classification"]["evidence"] = [
                    e for e in t["classification"]["evidence"] if e["axis"] != "version"
                ] + ai["versionEvidence"]


def audit(db, who, kind, item, detail):
    db.execute(
        "INSERT INTO ai_audit VALUES(?,?,?,?,?,?)",
        (uuid4().hex, int(time.time()), who, kind, item, packed(detail)),
    )


def example(track, labels, decision, revision, algorithm, evidence):
    return {
        "id": track["id"],
        "features": features(track),
        "artists": sorted(set(track.get("artistIds") or [])),
        "family": track["classification"]["baseTitle"],
        "labels": labels,
        "source": "musicbrainz-core",
        "license": "CC0-1.0",
        "review": decision,
        "algorithm": algorithm,
        "revision": revision,
        "created": int(time.time()),
        "evidence": evidence,
        "url": track.get("url", ""),
        "baseline": {
            k: track["classification"][k] for k in ("version", "status", "type", "role")
        },
    }
