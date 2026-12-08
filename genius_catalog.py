"""Artist discovery and song metadata from the Genius developer API."""

import math
import os
import threading
import re
from functools import lru_cache
from time import monotonic, sleep

import requests
from fastapi import HTTPException

from catalog import retry_after

_request_lock = threading.Lock()
_next_request = 0.0


@lru_cache(maxsize=256)
def _fetch(path, params, hour):
    global _next_request
    token = os.environ.get("GENIUS_ACCESS_TOKEN")
    if not token:
        raise HTTPException(503, "Поиск Genius ещё не подключён.")
    wait = _next_request - monotonic()
    if wait > 1:
        raise HTTPException(429, "Genius временно ограничил запросы.",headers={"Retry-After":str(math.ceil(wait))})
    if wait > 0:
        sleep(wait)
    _next_request = monotonic() + 0.5
    try:
        response = requests.get(
            "https://api.genius.com" + path,
            params=dict(params),
            headers={"Authorization": f"Bearer {token}"},
            timeout=(4, 8),
            allow_redirects=False,
        )
        if response.status_code in (429,503):
            delay = math.ceil(retry_after(response.headers.get("Retry-After")) or 3)
            _next_request = monotonic() + delay
            raise HTTPException(response.status_code, "Genius временно ограничил запросы.",headers={"Retry-After":str(delay)})
        if response.status_code in (401, 403):
            raise HTTPException(503, "Genius отклонил доступ. Владельцу сайта нужно проверить ключ и права приложения.",
                                headers={"Retry-After":"60"})
        if response.status_code != 200:
            raise ValueError(f"Genius returned HTTP {response.status_code}")
        data = response.json()["response"]
        if not isinstance(data, dict):
            raise ValueError("Invalid Genius response")
        return data
    except (requests.RequestException, ValueError, KeyError) as error:
        raise HTTPException(503, "Genius временно недоступен.") from error


def genius(path, **params):
    if not _request_lock.acquire(timeout=3):
        raise HTTPException(503, "Genius занят. Повтори запрос позже.", headers={"Retry-After":"3"})
    try:
        return _fetch(path, tuple(sorted(params.items())), int(monotonic() // 3600))
    finally:
        _request_lock.release()


def search_artists(query, page=None):
    if not os.environ.get("GENIUS_ACCESS_TOKEN"):
        return {"artists": [], "total": 0, "configured": False}
    artists = {}
    data = genius("/search", q=query, **({"page":page,"per_page":20} if page else {}))
    hits = data["hits"]
    for hit in hits:
        result = hit["result"]
        for artist in [result["primary_artist"], *result.get("featured_artists", [])]:
            key = "genius-" + str(artist["id"])
            artists.setdefault(key, {"id": key, "name": artist["name"], "source": "Genius", "photo": artist.get("image_url") or "", "geniusUrl": artist.get("url") or ""})
            if artist["id"] == result["primary_artist"]["id"] and result.get("title"):
                artists[key].setdefault("titles", []).append(result["title"])
    ordered = sorted(artists.values(), key=lambda artist: artist["name"].casefold() != query.strip().casefold())
    return {"artists": ordered, "total": len(ordered), "configured": True, "more":bool(page and (data.get("next_page") if "next_page" in data else len(hits)>=10))}


def artist_tracks(artist_id, page):
    data = genius(f"/artists/{artist_id}/songs", page=page, per_page=50, sort="title")
    key = f"genius-{artist_id}"
    tracks = [song_record(song, key) for song in data["songs"]]
    return {"tracks": [t for t in tracks if t], "nextPage": data.get("next_page")}


def song_record(song, key=""):
    primary = song.get("primary_artist") or {}
    if not primary.get("id") or not song.get("title") or not song.get("id"):
        return
    leads = song.get("primary_artists") or [primary]
    guests = song.get("featured_artists") or []
    credits = {f"genius-{a['id']}": a for a in [primary, *leads, *guests] if a.get("id")}
    owner = key or next(iter(credits))
    if owner not in credits:
        return
    date = song.get("release_date_components") or {}
    released = str(date.get("year") or "")
    if released and date.get("month") and date.get("day"):
        released += f"-{date['month']:02d}-{date['day']:02d}"
    album = song.get("album") or {}
    release_owners = {f"genius-{a['id']}" for a in album.get("primary_artists") or [] if a.get("id")}
    release = f"genius-album-{album['id']}" if album.get("id") else ""
    return {
        "id": f"genius-song-{song['id']}", "title": song["title"],
        "artist": song.get("artist_names") or ", ".join(a["name"] for a in credits.values()),
        "creditNames": {k:a["name"] for k,a in credits.items()}, "artistIds": list(credits),
        "sourceArtists": [owner], "artistName": credits[owner]["name"], "date": released,
        "album": album.get("name") or "", "releaseIds": [release] if release else [],
        "editions": [{"id":release,"title":album.get("name",""),"source":"Genius"}] if release else [],
        "artistPhoto": credits[owner].get("image_url") or "", "catalogProvider": "genius",
        "isGuest": any(f"genius-{a.get('id')}" == owner for a in guests),
        "guestIds": [f"genius-{a['id']}" for a in guests if a.get("id")],
        "jointLeadIds": [f"genius-{a['id']}" for a in leads if a.get("id")],
        "jointReleaseOwners":sorted(release_owners) if len(release_owners)>1 else [],
        "aliases": [n for n in song.get("alternate_titles") or [] if isinstance(n,str)],
        "category": next((v for v in ("live","remix","demo","instrumental")
                          if re.search(r"[(\[][^)\]]*?\b"+v+r"\b",song["title"],re.I)), "other"),
        "source":"Genius","url":song.get("url") or "",
        "coverUrl":song.get("song_art_image_thumbnail_url") or song.get("song_art_image_url") or "",
        "isCollaboration":len(credits)>1,
    }


def discovery_page(artist_id, cursor):
    # Sparse list responses often omit structured featured artists. Bound detail lookups per request.
    match = re.fullmatch(r"([1-9]\d{0,5})(?::(\d{1,2}))?", cursor if cursor != "0" else "1")
    if not match:
        raise HTTPException(422, "Некорректная страница Genius.")
    page, start = int(match[1]), int(match[2] or 0)
    data = genius(f"/artists/{artist_id}/songs", page=page, per_page=50, sort="title")
    rows = data["songs"]
    tracks, details, index = [], 0, start
    while index < len(rows):
        song = rows[index]
        if "featured_artists" not in song:
            if details == 3:
                break
            song = genius(f"/songs/{int(song['id'])}")["song"]
            details += 1
        track = song_record(song, f"genius-{artist_id}")
        if track:
            tracks.append(track)
        index += 1
    following = data.get("next_page")
    if following is not None and (not isinstance(following,int) or following <= page):
        raise HTTPException(503,"Genius вернул повторяющуюся страницу.")
    return {"tracks": tracks, "checked":index-start,
            "next":f"{page}:{index}" if index<len(rows) else str(following) if following else None}


def credit_search(artist_id, cursor):
    """Supplement the artist list with ID-verified credits from its name and aliases."""
    match=re.fullmatch(r"([0-2]):([1-9]\d{0,3}):(\d{1,2})", "0:1:0" if cursor=="0" else cursor)
    if not match:
        raise HTTPException(422,"Некорректная страница поиска кредитов.")
    alias,page,index=map(int,match.groups())
    profile=genius(f"/artists/{artist_id}")["artist"]
    names=list(dict.fromkeys(n for n in [profile.get("name"),*(profile.get("alternate_names") or [])]
                             if isinstance(n,str) and n.strip()))[:3]
    if alias>=len(names):
        return {"tracks":[],"checked":0,"next":None}
    data=genius("/search",q=names[alias],page=page,per_page=20)
    hits=data.get("hits",[])
    start=index
    details=0
    tracks=[]
    while index<len(hits):
        raw=hits[index].get("result",{})
        if raw.get("id") and "featured_artists" not in raw:
            if details==3:
                break
            raw=genius(f"/songs/{int(raw['id'])}")["song"]
            details+=1
        track=song_record(raw,f"genius-{artist_id}")
        if track:
            tracks.append(track)
        index+=1
    following=data.get("next_page",page+1 if len(hits)>=20 else None)
    if index<len(hits):
        cursor=f"{alias}:{page}:{index}"
    elif isinstance(following,int) and following>page and page<9999:
        cursor=f"{alias}:{following}:0"
    else:
        cursor=f"{alias+1}:1:0" if alias+1<len(names) else None
    return {"tracks":tracks,"next":cursor,"checked":index-start}


def song_links(song_id):
    song = genius(f"/songs/{song_id}")["song"]
    return [item["url"] for item in song.get("media", [])
            if item.get("provider") in {"youtube", "spotify"} and item.get("url")]
