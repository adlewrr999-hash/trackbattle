from extra_catalog import matching_videos, tracks


def test_apple_tracks_use_artist_id_and_keep_release_date(monkeypatch):
    def row(artist_id):
        return {'kind': 'song', 'artistId': artist_id, 'artistName': 'Same Name',
                'trackId': artist_id, 'trackName': 'New Song', 'releaseDate': '2026-12-01T12:00:00Z'}

    monkeypatch.setattr('extra_catalog.json_request', lambda *_args, **_kwargs: {'results': [row(3), row(4)]})
    result = tracks('apple', '3', 'Same Name', 0)
    assert result['total'] == 1
    assert result['tracks'][0]['date'] == '2026-12-01'
    assert result['tracks'][0]['sourceArtists'] == ['apple-3']


def test_video_matching_prioritizes_official_recording(monkeypatch):
    def video(key, title, channel):
        return {'id': {'videoId': key}, 'snippet': {'title': title, 'channelTitle': channel}}

    monkeypatch.setattr('extra_catalog.youtube', lambda *_: [
        video('COVER123456', 'Artist - New Song (Cover)', 'Cover Band'),
        video('TRACK123456', 'New Song', 'Artist - Topic'),
        video('OTHER123456', 'New Song', 'Unrelated'),
    ])
    assert matching_videos('Artist', 'New Song') == [
        'https://www.youtube.com/watch?v=TRACK123456',
    ]


def test_soundcloud_links_require_correct_artist_and_embeddable_track(monkeypatch):
    from extra_catalog import soundcloud_matches

    official = {'title': 'New Song', 'user': {'username': 'Artist'}, 'permalink_url': 'https://soundcloud.com/artist/song'}
    rows = [official, {**official, 'user': {'username': 'Another Artist'}},
            {**official, 'permalink_url': 'https://soundcloud.com/artist/private', 'embeddable_by': 'none'}]
    monkeypatch.setattr('extra_catalog.soundcloud', lambda *_: {'collection': rows})
    assert soundcloud_matches('Artist', 'New Song') == ['https://soundcloud.com/artist/song']
