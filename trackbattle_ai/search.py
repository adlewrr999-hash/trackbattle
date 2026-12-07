"""Parse trailing musical qualifiers without treating ordinary names like Live Forever as filters."""

import re
from difflib import SequenceMatcher
from music_metadata import STATUSES, VERSIONS

PATTERNS = [
    (a, k, re.compile(r"\s+(?:" + p + r")\s*$", re.I))
    for a, rules in [
        ("status", STATUSES),
        ("version", VERSIONS),
        ("role", {"joint": r"фиты?|фитами|feats?|collabs?"}),
    ]
    for k, p in rules.items()
]
PATTERNS.insert(
    0, ("version", "alternate", re.compile(r"\s+альтернативн\w*\s+верси\w*$", re.I))
)


def intent(query):
    text = query.strip()
    filters = {}
    for _ in range(3):
        match = next(
            ((axis, kind, m) for axis, kind, p in PATTERNS if (m := p.search(text))),
            None,
        )
        if not match:
            break
        axis, kind, m = match
        filters.setdefault(axis, []).append(kind)
        text = text[: m.start()].strip()
    return {"text": text, "filters": filters}


def rank(query, names):
    best = 0
    tokens = query.split()
    for name in names:
        if name == query:
            return 1.0
        if query in name:
            best = max(best, 0.94)
        parts = name.split()
        if tokens and parts:
            coverage = sum(
                max(SequenceMatcher(None, t, p).ratio() for p in parts) for t in tokens
            ) / len(tokens)
            best = max(
                best, 0.90 * coverage, SequenceMatcher(None, query, name).ratio()
            )
    return best
