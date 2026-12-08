"""Parse trailing musical qualifiers without treating ordinary names like Live Forever as filters."""

import re
from difflib import SequenceMatcher
from music_metadata import STATUSES, VERSIONS, fold

PATTERNS = [
    (a, k, re.compile(r"\s+(?:" + p + r")\s*$", re.I))
    for a, rules in [
        ("status", STATUSES),
        ("version", VERSIONS),
        ("role", {"joint": r"фиты?|фитами|feats?|collabs?|совместные (?:работы|композиции)|collaborations?",
                  "guest": r"гостевые участия|guest (?:features?|appearances?)",
                  "withGuests": r"свои (?:треки )?с гостями|собственные треки с гостями|with guests",
                  "jointRelease": r"совместные релизы|joint releases?"}),
    ]
    for k, p in rules.items()
]
PATTERNS.insert(
    0, ("version", "alternate", re.compile(r"\s+альтернативн\w*\s+верси\w*$", re.I))
)


def intent(query):
    text = query.strip()
    filters = {}
    constraints = {}
    album = re.search(r'(?:^|\s)(?:альбом[ае]?|album)\s*[:=]?\s+(?:"([^"]+)"|«([^»]+)»|(.+?))(?=\s+(?:19|20)\d{2}\b|$)',text,re.I)
    if album:
        constraints["album"] = next(g for g in album.groups() if g).strip()
        text = (text[:album.start()]+" "+text[album.end():]).strip()
    years = re.search(r"\s+((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2}))?(?=\s|$)", text)
    if years:
        constraints["years"] = sorted([int(years[1]), int(years[2] or years[1])])
        text = (text[:years.start()]+" "+text[years.end():]).strip()
    text = re.sub(r"(?<=\s)(удал[её]нные|неизданные)\s+(?:треки|записи)$",r"\1",text,flags=re.I)
    for _ in range(8):
        match = next(
            ((axis, kind, m) for axis, kind, p in PATTERNS if (m := p.search(text))),
            None,
        )
        if not match:
            break
        axis, kind, m = match
        filters.setdefault(axis, []).append(kind)
        text = re.sub(r"(?:\s+(?:и|and)|[,;])$", "", text[: m.start()].strip(), flags=re.I)
    song=re.fullmatch(r'(.+?)(?:\s+[–—-]\s+|\s+["«])(.+?)["»]?',text)
    if song:
        text= song[1].strip()
        constraints["title"]=song[2].strip()
    return {"text": text, "filters": filters, **constraints}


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

def match_grade(track, parsed):
    """Confidence applies to the requested fact, not to the existence of an audio file."""
    facts = track["classification"]
    grades = {"low":1, "medium":2, "high":3, "personal":3}
    confidence = 3
    if parsed.get("title") and not any(fold(parsed["title"]) in fold(name) for name in
            [track.get("title",""), *track.get("aliases",[])]):
        return
    if parsed.get("album") and not any(fold(parsed["album"]) in fold(name) for name in
            [track.get("album",""), *(e.get("title","") for e in track.get("editions",[]))]):
        return
    if parsed.get("years"):
        year = str(track.get("date",""))[:4]
        if not year.isdigit() or not parsed["years"][0] <= int(year) <= parsed["years"][1]:
            return
    owners = set(track.get("sourceArtists",[]))
    for axis, values in parsed["filters"].items():
        for value in values:
            if axis == "role" and value in {"withGuests","jointRelease"}:
                if value=="jointRelease" and owners.intersection(track.get("jointReleaseOwners",[])):
                    continue
                if value=="withGuests" and track.get("guestIds") and owners.intersection(track.get("jointLeadIds",[])):
                    continue
                return
            evidence = [grades.get(e["confidence"],1) for e in facts.get("evidence",[])
                        if e["axis"]==axis and e["value"]==value]
            if value not in facts.get(axis,[]):
                if evidence or axis=="version" and value in (track.get("analysis") or {}).get("suggestions",[]):
                    confidence=1
                    continue
                return
            confidence=min(confidence,max(evidence,default=2))
    return {1:"candidate",2:"probable",3:"confirmed"}[confidence]
