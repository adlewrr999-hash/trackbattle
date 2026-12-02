from unittest.mock import patch

from genius_catalog import artist_tracks, search_artists


def test_search_without_token(monkeypatch):
    monkeypatch.delenv("GENIUS_ACCESS_TOKEN", raising=False)
    assert search_artists("mightymason") == {"artists": [], "total": 0, "configured": False}


def test_search_deduplicates_and_prioritizes_artist(monkeypatch):
    monkeypatch.setenv("GENIUS_ACCESS_TOKEN", "test-token")
    exact = {"id": 42, "name": "mightymason"}
    other = {"id": 12, "name": "Another artist"}
    hit = {"result": {"primary_artist": other, "featured_artists": [exact]}}
    with patch("genius_catalog.genius", return_value={"hits": [hit, hit]}) as request:
        result = search_artists("mightymason")
    assert [a["id"] for a in result["artists"]] == ["genius-42", "genius-12"]
    request.assert_called_once_with("/search", q="mightymason")


def test_catalog_keeps_guest_credits_and_next_page():
    song = {"id": 5, "title": "Track", "primary_artist": {"id": 1, "name": "Artist"},
            "featured_artists": [{"id": 2, "name": "Guest"}], "url": "https://genius.com/song"}
    with patch("genius_catalog.genius", return_value={"songs": [song], "next_page": 3}) as request:
        result = artist_tracks(2, 2)
    assert result["nextPage"] == 3
    assert result["tracks"][0]["artistIds"] == ["genius-1", "genius-2"]
    assert result["tracks"][0]["sourceArtists"] == ["genius-2"]
    request.assert_called_once_with("/artists/2/songs", page=2, per_page=50, sort="title")
