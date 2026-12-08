"""MusicBrainz metadata adapter shared by artist lookup and catalog browsing."""

from collections import OrderedDict
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import logging
import math
import os
import re
import threading
import time

import requests
from fastapi import HTTPException

logger = logging.getLogger("uvicorn.error")
REQUEST_INTERVAL = 1.1
RETRY_DELAYS = (1.1, 2.2)
MAX_INLINE_WAIT = 4
FRESH_SECONDS = 3600
STALE_SECONDS = 24 * 3600
CACHE_SIZE = 600


def retry_after(value):
    """Parse both forms of the Retry-After header."""
    if not value:
        return 0
    if value.isascii() and value.isdigit():
        return int(min(int(value[:12]), 2**31 - 1))
    try:
        until = parsedate_to_datetime(value)
        if until.tzinfo is None:
            until = until.replace(tzinfo=timezone.utc)
        return max(0, (until - datetime.now(timezone.utc)).total_seconds())
    except (TypeError, ValueError, OverflowError):
        return 0


class MusicBrainz:
    def __init__(self):
        self.cache = OrderedDict()
        self.cache_lock = threading.Lock()
        self.upstream = threading.Lock()
        self.next_request = -math.inf

    def cached(self, key, ttl):
        with self.cache_lock:
            entry = self.cache.get(key)
            if entry is not None and time.monotonic() - entry[0] < ttl:
                self.cache.move_to_end(key)
                return entry[1]
        return None

    def unavailable(self, key, detail, delay=0, status=503):
        stale = self.cached(key, STALE_SECONDS)
        if stale is not None:
            logger.info("Serving cached MusicBrainz result after an upstream failure")
            return stale
        headers = {"Retry-After": str(math.ceil(delay))} if delay > 0 else None
        raise HTTPException(status, detail, headers=headers)

    def get(self, kind, params):
        key = kind, tuple(sorted(params.items()))
        cached = self.cached(key, FRESH_SECONDS)
        if cached is not None:
            return cached
        busy = "MusicBrainz занят. Повторите запрос немного позже."
        if not self.upstream.acquire(timeout=MAX_INLINE_WAIT):
            return self.unavailable(key, busy, REQUEST_INTERVAL)
        try:
            cached = self.cached(key, FRESH_SECONDS)
            if cached is not None:
                return cached
            for attempt in range(len(RETRY_DELAYS) + 1):
                wait = self.next_request - time.monotonic()
                if wait > MAX_INLINE_WAIT:
                    return self.unavailable(key, busy, wait)
                if wait > 0:
                    time.sleep(wait)
                self.next_request = time.monotonic() + REQUEST_INTERVAL
                try:
                    response = requests.get(
                        f"https://musicbrainz.org/ws/2/{kind}",
                        params={**params, "fmt": "json"},
                        headers={
                            "User-Agent": f"TrackBattle/0.1 ({os.getenv('MB_CONTACT') or 'developer contact not configured'})"
                        },
                        timeout=(4, 8),
                        allow_redirects=False,
                    )
                    if response.status_code == 200:
                        data = response.json()
                        if not isinstance(data, dict):
                            raise ValueError("Unexpected JSON response")
                        with self.cache_lock:
                            self.cache[key] = time.monotonic(), data
                            if len(self.cache) > CACHE_SIZE:
                                self.cache.popitem(last=False)
                        return data
                except (requests.RequestException, ValueError) as error:
                    logger.warning("MusicBrainz %s failed: %s", kind, error)
                    return self.unavailable(key, "MusicBrainz недоступен. Повторите позже.")
                status = response.status_code
                logger.warning("MusicBrainz %s returned HTTP %d (attempt %d)", kind, status, attempt + 1)
                if status not in (429, 503):
                    raise HTTPException(503, f"MusicBrainz: HTTP {status}. Повторите позже.")
                delay = max(
                    RETRY_DELAYS[min(attempt, len(RETRY_DELAYS) - 1)],
                    retry_after(response.headers.get("Retry-After")),
                )
                self.next_request = time.monotonic() + delay
                if delay > MAX_INLINE_WAIT or attempt == len(RETRY_DELAYS):
                    return self.unavailable(key, busy, delay, status)
        finally:
            self.upstream.release()


mb = MusicBrainz().get


def recording(record, artist_id):
    credits = record.get("artist-credit", [])
    releases = record.get("releases", [])
    artist_ids = [
        credit["artist"]["id"]
        for credit in credits
        if credit.get("artist", {}).get("id")
    ]
    artist = "".join(
        (credit.get("name") or credit.get("artist", {}).get("name", ""))
        + credit.get("joinphrase", "")
        for credit in credits
    )
    release = min(releases, key=lambda item: item.get("date") or "9999", default={})
    groups = [item.get("release-group", {}) for item in releases]
    types = {
        label for group in groups
        for label in [group.get("primary-type"), *group.get("secondary-types", [])]
    }
    evidence = record.get("disambiguation", "")
    label = f"{record['title']} {evidence}".casefold()
    category = "other"
    for matches, candidate in (
        ("Live" in types or "(live" in label, "live"),
        ("Remix" in types or "remix" in label, "remix"),
        ("demo" in label, "demo"),
        ("instrumental" in label, "instrumental"),
        ("Mixtape/Street" in types, "mixtape"),
        ("Album" in types, "album"),
        ("Single" in types, "single"),
        ("EP" in types, "ep"),
    ):
        if matches:
            category = candidate
            break
    editions = []
    for item in releases:
        group = item.get("release-group") or {}
        title = item.get("title", "")
        types_list = [group.get("primary-type") or "", *(group.get("secondary-types") or [])]
        editions.append({"id":item.get("id",""), "title":title, "date":item.get("date",""),
                         "type":" / ".join(filter(None,types_list)), "source":"MusicBrainz","status":item.get("status",""),
                         "guest":bool(credits and item.get("artist-credit") and artist_id in artist_ids[1:] and artist_id not in
                                      [c.get("artist",{}).get("id") for c in item["artist-credit"]]),
                         "reissue":bool(re.search(r"\b(deluxe|reissue|remaster(?:ed)?|anniversary edition)\b",title,re.I))})
    # A second credit joined by "&" is not necessarily a guest. Read the actual join phrase.
    guests = []
    featured = False
    for i, credit in enumerate(credits):
        if i and re.search(r"\b(?:feat(?:uring)?|ft)\.?(?:\s|$)", credits[i-1].get("joinphrase",""), re.I):
            featured = True
        if featured and credit.get("artist",{}).get("id"):
            guests.append(credit["artist"]["id"])
    leads = [key for key in artist_ids if key not in guests]
    joint_owners = set()
    for edition in releases:
        owners = {c['artist']['id'] for c in edition.get('artist-credit',[]) if c.get('artist',{}).get('id')}
        if len(owners)>1:
            joint_owners.update(owners)
    relations = [{"id":r["recording"]["id"],"type":r["type"]} for r in record.get("relations",[])
                 if r.get("recording",{}).get("id") and r.get("type") in
                 {"remix","remaster","edit","other version","instrumental","karaoke","medley","compilation"}]
    return {
        "id": record["id"],
        "title": record["title"],
        "artist": artist or "Неизвестный исполнитель",
        "artistIds": artist_ids or [artist_id], "creditsKnown":bool(artist_ids),
        "creditNames":{c["artist"]["id"]:c["artist"]["name"] for c in credits if c.get("artist",{}).get("id") and c["artist"].get("name")},
        "artistName":next((c.get("artist",{}).get("name","") for c in credits if c.get("artist",{}).get("id")==artist_id),artist),
        "sourceArtists": [artist_id], "editions":editions, "catalogProvider":"musicbrainz",
        "aliases":[a["name"] for a in record.get("aliases",[]) if a.get("name")],
        "recordingRelations":relations,"guestIds":guests,"jointLeadIds":leads,"jointReleaseOwners":sorted(joint_owners),
        "isGuest": artist_id in guests, "isCollaboration":len(set(artist_ids))>1,
        "date": record.get("first-release-date") or release.get("date") or "",
        "album": release.get("title", ""),
        "category": category,
        "length": record.get("length"),
        "isrcs": record.get("isrcs", []),
        "releaseIds": [item["id"] for item in releases if item.get("id")],
        "source": "MusicBrainz",
        "url": f"https://musicbrainz.org/recording/{record['id']}",
        "evidence": evidence,
    }
