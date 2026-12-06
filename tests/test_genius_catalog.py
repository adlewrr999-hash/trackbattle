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


def test_genius_artwork_and_media_links():
    from genius_catalog import song_links

    song = {"id": 5, "title": "Track", "primary_artist": {"id": 1, "name": "Artist"},
            "featured_artists": [{"id": 2, "name": "Guest"}],
            "song_art_image_thumbnail_url": "https://images.genius.com/cover.jpg",
            "media": [{"provider": "youtube", "url": "https://youtu.be/abcdefghijk"},
                      {"provider": "unsupported", "url": "https://invalid.example/file"}]}
    with patch("genius_catalog.genius", side_effect=[{"songs": [song]}, {"song": song}]):
        track = artist_tracks(1, 1)["tracks"][0]
        assert track["coverUrl"] == "https://images.genius.com/cover.jpg"
        assert track["isCollaboration"] is True
        assert song_links(5) == ["https://youtu.be/abcdefghijk"]


def test_genius_retry_after_is_shared_across_search_and_collection(monkeypatch):
    from types import SimpleNamespace
    import genius_catalog
    import pytest
    from fastapi import HTTPException
    monkeypatch.setenv('GENIUS_ACCESS_TOKEN','test-token')
    monkeypatch.setattr(genius_catalog,'_next_request',0)
    monkeypatch.setattr(genius_catalog,'monotonic',lambda:100)
    limited=SimpleNamespace(status_code=429,headers={'Retry-After':'12'})
    with patch.object(genius_catalog.requests,'get',return_value=limited) as request:
        for path in ['/search','/artists/42/songs']:
            with pytest.raises(HTTPException) as error:
                genius_catalog.genius(path,q='cooldown-test')
            assert error.value.status_code==429
            assert error.value.headers['Retry-After']=='12'
        assert request.call_count==1
