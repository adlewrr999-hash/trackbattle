"""Artist discovery and song metadata from the Genius developer API."""

import os
from functools import lru_cache
from time import monotonic

import requests
from fastapi import HTTPException


@lru_cache(maxsize=256)
def _fetch(path, params, hour):
    token = os.environ.get("GENIUS_ACCESS_TOKEN")
    if not token:
        raise HTTPException(503, "Поиск Genius ещё не подключён.")
    try:
        response = requests.get(
            "https://api.genius.com" + path,
            params=dict(params),
            headers={"Authorization": f"Bearer {token}"},
            timeout=(4, 8),
            allow_redirects=False,
        )
        if response.status_code != 200:
            raise ValueError(f"Genius returned HTTP {response.status_code}")
        data = response.json()["response"]
        if not isinstance(data, dict):
            raise ValueError("Invalid Genius response")
        return data
    except (requests.RequestException, ValueError, KeyError) as error:
        raise HTTPException(503, "Genius временно недоступен.") from error


def genius(path, **params):
    return _fetch(path, tuple(sorted(params.items())), int(monotonic() // 3600))


def search_artists(query):
    if not os.environ.get("GENIUS_ACCESS_TOKEN"):
        return {"artists": [], "total": 0, "configured": False}
    artists = {}
    for hit in genius("/search", q=query)["hits"]:
        result = hit["result"]
        for artist in [result["primary_artist"], *result.get("featured_artists", [])]:
            key = "genius-" + str(artist["id"])
            artists.setdefault(key, {"id": key, "name": artist["name"], "source": "Genius", "photo": artist.get("image_url") or "", "geniusUrl": artist.get("url") or ""})
    ordered = sorted(artists.values(), key=lambda artist: artist["name"].casefold() != query.strip().casefold())
    return {"artists": ordered, "total": len(ordered), "configured": True}


def artist_tracks(artist_id, page):
    data = genius(f"/artists/{artist_id}/songs", page=page, per_page=50, sort="title")
    key = f"genius-{artist_id}"
    tracks = []
    for song in data["songs"]:
        credits = [song["primary_artist"], *song.get("featured_artists", [])]
        date = song.get("release_date_components") or {}
        tracks.append({
            "id": f"genius-song-{song['id']}", "title": song["title"],
            "artist": song.get("artist_names") or ", ".join(artist["name"] for artist in credits),
            "artistIds": [f"genius-{artist['id']}" for artist in credits],
            "sourceArtists": [key], "date": str(date.get("year") or ""),
            "category": "other", "source": "Genius", "url": song.get("url") or "",
            "coverUrl": song.get("song_art_image_thumbnail_url") or song.get("song_art_image_url") or "",
            "isCollaboration": len({artist["id"] for artist in credits}) > 1,
        })
    return {"tracks": tracks, "nextPage": data.get("next_page")}



def song_links(song_id):
    song = genius(f"/songs/{song_id}")["song"]
    return [item["url"] for item in song.get("media", [])
            if item.get("provider") in {"youtube", "spotify"} and item.get("url")]
