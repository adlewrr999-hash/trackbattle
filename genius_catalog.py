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
    tracks = []
    for song in data["songs"]:
        credits = [song["primary_artist"], *song.get("featured_artists", [])]
        date = song.get("release_date_components") or {}
        released = str(date.get("year") or "")
        if released and date.get("month") and date.get("day"):
            released += f"-{date['month']:02d}-{date['day']:02d}"
        album=song.get("album") or {}
        title = song["title"]
        version = re.search(r"[（(\[][^)\]]*?\b(remix|live|demo|instrumental)\b", title, re.I)
        tracks.append({
            "id": f"genius-song-{song['id']}", "title": song["title"],
            "artist": song.get("artist_names") or ", ".join(artist["name"] for artist in credits),
            "artistIds": [f"genius-{artist['id']}" for artist in credits],
            "sourceArtists": [key], "date": released,
            "album":album.get("name") or "", "releaseIds":[f"genius-album-{album['id']}"] if album.get("id") else [],
            "editions":[{"id":f"genius-album-{album['id']}", "title":album.get("name") or "", "source":"Genius"}] if album.get("id") else [],
            "artistPhoto": next((a.get("image_url") or "" for a in credits if a["id"] == artist_id), ""),
            "catalogProvider":"genius", "isGuest":song["primary_artist"]["id"]!=artist_id,
            "category": version.group(1).lower() if version else "other", "source": "Genius", "url": song.get("url") or "",
            "coverUrl": song.get("song_art_image_thumbnail_url") or song.get("song_art_image_url") or "",
            "isCollaboration": len({artist["id"] for artist in credits}) > 1,
        })
    return {"tracks": tracks, "nextPage": data.get("next_page")}



def song_links(song_id):
    song = genius(f"/songs/{song_id}")["song"]
    return [item["url"] for item in song.get("media", [])
            if item.get("provider") in {"youtube", "spotify"} and item.get("url")]
