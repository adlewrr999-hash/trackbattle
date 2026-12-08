"""Block by indexed family before evaluating a bounded number of compatible recordings."""

import json
from music_metadata import fold
from .classifier import recording_facets, packed


def relation(left, right):
    a, b = recording_facets(left), recording_facets(right)
    if not left.get("artistIds") or set(left["artistIds"]) != set(
        right.get("artistIds", [])
    ):
        return
    if not fold(a["baseTitle"]) or fold(a["baseTitle"]) != fold(b["baseTitle"]):
        return
    va, vb = set(a["version"]), set(b["version"])
    if va == vb:
        if fold(left["title"]) != fold(right["title"]):
            return
        if not set(left.get("isrcs", [])) & set(right.get("isrcs", [])):
            return
        if (
            not left.get("length")
            or not right.get("length")
            or abs(left["length"] - right["length"]) > 1500
        ):
            return
        return (
            "duplicate",
            "Одинаковые ISRC, название, версия и кредиты. Длительности совпадают в пределах 1,5 с.",
        )
    if (
        "original" in va
        or "original" in vb
        or va | vb in ({"clean", "explicit"}, {"short", "extended"})
    ):
        return "+".join(sorted(va)) + "→" + "+".join(
            sorted(vb)
        ), "Общее базовое название и кредиты. Источник различает обозначения версий."


def update(db, rows):
    by_family = {}
    for row in rows:
        by_family.setdefault(row["family"], []).append(json.loads(row["data"]))
    ids = tuple(row["id"] for row in rows)
    marks = ",".join("?" for _ in ids)
    db.execute(
        f"DELETE FROM ai_relations WHERE decision='pending' AND (left_id IN ({marks}) OR right_id IN ({marks}))",
        (*ids, *ids),
    )
    marks = ",".join("?" for _ in by_family)
    groups = db.execute(
        f"SELECT family FROM music_recordings WHERE family IN ({marks}) GROUP BY family HAVING COUNT(*)>1",
        tuple(by_family),
    ).fetchall()
    pairs = {}
    for group in groups:
        family = group["family"]
        candidates = [
            json.loads(r["data"])
            for r in db.execute(
                "SELECT data FROM music_recordings WHERE family=? ORDER BY id LIMIT 40",
                (family,),
            ).fetchall()
        ]
        for item in by_family[family]:
            for candidate in candidates:
                if item["id"] == candidate["id"]:
                    continue
                a, b = sorted((item, candidate), key=lambda t: t["id"])
                found = relation(a, b)
                if found:
                    kind, reason = found
                    pairs[a["id"], b["id"], kind] = packed(
                        {
                            "reason": reason,
                            "confidence": "candidate",
                            "sources": [a.get("url", ""), b.get("url", "")],
                        }
                    )
    db.executemany(
        "INSERT INTO ai_relations VALUES(?,?,?,?,'pending') ON CONFLICT DO NOTHING",
        [(*key, value) for key, value in pairs.items()],
    )
