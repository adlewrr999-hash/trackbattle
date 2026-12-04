import os,tempfile,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
_db=tempfile.TemporaryDirectory();os.environ['TRACKBATTLE_DB']=str(Path(_db.name)/'test.sqlite3')
import server
from fastapi.testclient import TestClient
from unittest.mock import patch
client=TestClient(server.app)
owner={'X-Token':'a'*64};guest={'X-Token':'b'*64}
def test_catalog():
    with patch.object(server,'mb',return_value={'count':1,'artists':[{'id':'x','name':'Real fixture','country':'US'}]}):
        assert client.get('/api/artists?q=test').json()['artists'][0]['name']=='Real fixture'
    data={'count':1,'recordings':[{'id':'record','title':'Example','artist-credit':[{'name':'Example Artist','artist':{'id':'artist'}}],'first-release-date':'2024-01-01','releases':[{'title':'Release','release-group':{'primary-type':'Album'}}]}]}
    with patch.object(server,'mb',return_value=data):
        t=client.get('/api/artists/12345678-1234-1234-1234-123456789012/tracks').json()['tracks'][0]
        assert t['category']=='album' and t['date']=='2024-01-01'
def test_community():
    ts=[{'id':str(i),'title':'Track '+str(i),'artist':'Artist '+str(i%3),'artistIds':[str(i%3)]} for i in range(4)]
    r=client.post('/api/community',json={'name':'Test','tracks':ts,'slots':4,'adaptive':True,'public':True,'minimum':2},headers=owner);assert r.status_code==200,r.text
    bid=r.json()['id'];url='/api/community/'+bid
    assert any(x['id']==bid for x in client.get('/api/community').json())
    for i in range(3):
        state=client.get(url,headers=owner).json();m=server.current(state)['id']
        assert client.post(url+'/close',json={'match':m},headers=guest).status_code==403
        for token,score in [(owner,70),(guest,30),(guest,60)]:assert client.post(url+'/vote',json={'match':m,'score':score},headers=token).status_code==200
        state=client.post(url+'/close',json={'match':m},headers=owner).json();assert state['rounds'][int(m.split('-')[0])-1]['matches'][int(m.split('-')[1])-1]['score']==65
    assert state['champion']


def test_discography_pagination_and_archive_labels():
    artist = '12345678-1234-1234-1234-123456789012'
    records = [
        {'id': 'first', 'title': 'Unreleased?'},
        {'id': 'second', 'title': 'Track (snippet)', 'releases': [
            {'id': 'release', 'title': 'Compilation', 'date': '2024-06-01'},
        ]},
    ]
    with patch.object(server, 'mb', return_value={'count': 102, 'recordings': records}) as upstream:
        data = client.get(f'/api/artists/{artist}/tracks?offset=100').json()
        upstream.assert_called_once_with('recording', {'query': 'arid:' + artist, 'limit': 100, 'offset': 100})
        assert data['total'] == 102
        assert data['tracks'][1]['releaseIds'] == ['release']

        data = client.get(f'/api/artists/{artist}/archive').json()
        assert [track['category'] for track in data['tracks']] == ['unconfirmed', 'snippet']
        assert all(track['confidence'] for track in data['tracks'])


def test_second_ballot_isolated_from_stale_requests():
    tracks = [
        {'id': str(i), 'title': f'Track {i}', 'artist': f'Artist {i}', 'artistIds': [str(i)]}
        for i in range(2)
    ]
    response = client.post('/api/community', json={
        'name': 'Tie test', 'tracks': tracks, 'slots': 4, 'minimum': 2,
    }, headers=owner)
    url = '/api/community/' + response.json()['id']
    match = {'match': '1-1'}
    assert client.post(url + '/close', json=match, headers=owner).status_code == 409
    for headers in (owner, guest):
        assert client.post(url + '/vote', json={**match, 'score': 50}, headers=headers).status_code == 200
    response = client.post(url + '/close', json=match, headers=owner)
    assert response.json()['rounds'][0]['matches'][0]['revote']
    assert response.json()['voteCount'] == 0
    assert client.post(url + '/vote', json={**match, 'score': 95}, headers=guest).status_code == 409
    assert client.post(url + '/close', json=match, headers=owner).status_code == 409
    ballot = {**match, 'ballot': 2}
    for headers in (owner, guest):
        assert client.post(url + '/vote', json={**ballot, 'score': 50}, headers=headers).status_code == 200
    result = client.post(url + '/close', json=ballot, headers=owner).json()
    assert result['champion'] in {'0', '1'}
    assert result['rounds'][0]['matches'][0]['score'] == 50
    assert result['rounds'][0]['matches'][0]['tieWinner'] == result['champion']


def test_catalog_falls_back_to_smaller_page():
    artist = '12345678-1234-1234-1234-123456789012'
    upstream_results = [
        server.HTTPException(503),
        {'count': 49, 'recordings': [{'id': 'record', 'title': 'Track'}]},
    ]
    with patch.object(server, 'mb', side_effect=upstream_results) as upstream:
        result = client.get(f'/api/artists/{artist}/tracks?offset=25')
    assert result.status_code == 200
    assert result.json()['total'] == 49
    assert [(call.args[1]['offset'], call.args[1]['limit']) for call in upstream.call_args_list] == [(25, 100), (25, 25)]


def test_frontend_versions_assets_by_content():
    import hashlib

    from server import STATIC_DIR

    for url in ('/', '/index.html'):
        response = client.get(url)
        assert response.status_code == 200
        assert response.headers['cache-control'] == 'no-cache'
        for asset in ('style.css', 'engine.js', 'app.js'):
            content = (STATIC_DIR / asset).read_bytes()
            digest = hashlib.sha256(content).hexdigest()[:16]
            path = f'{asset}?v={digest}'
            assert f'"{path}"' in response.text
            static = client.get('/' + path)
            assert static.content == content
            assert static.headers['cache-control'] == 'no-cache'
            assert client.get('/' + path, headers={'If-None-Match': static.headers['etag']}).status_code == 304


def test_community_track_replacement_is_first_round_only_and_invalidates_old_ballot():
    tracks = [
        {'id': str(i), 'title': f'Track {i}', 'artist': f'Artist {i % 2}', 'artistIds': [str(i % 2)]}
        for i in range(4)
    ]
    reserves = [
        {'id': str(i), 'title': f'Reserve {i}', 'artist': f'Artist {i % 2}', 'artistIds': [str(i % 2)]}
        for i in range(4, 8)
    ]
    created = client.post('/api/community', json={
        'name': 'Replacement', 'slots': 4, 'tracks': tracks, 'reserves': reserves,
    }, headers=owner)
    url = '/api/community/' + created.json()['id']
    initial = client.get(url, headers=owner).json()
    assert 'reserves' not in initial
    first = initial['rounds'][0]['matches'][0]
    artist_id = next(track['artistIds'][0] for track in tracks if track['id'] == first['a'])
    change = {'match': first['id'], 'side': 'a'}
    assert client.post(url + '/replace-track', json=change, headers=guest).status_code == 403
    response = client.post(url + '/replace-track', json=change, headers=owner)
    assert response.status_code == 200
    state = response.json()
    replaced = state['rounds'][0]['matches'][0]
    assert replaced['a'] == state['substitutes'][0]['id']
    assert state['substitutes'][0]['artistIds'] == [artist_id]
    assert len(state['tracks']) == 4
    ballot = {'match': first['id'], 'score': 70}
    assert client.post(url + '/vote', json=ballot, headers=owner).status_code == 409
    ballot['revision'] = replaced['revision']
    assert client.post(url + '/vote', json=ballot, headers=owner).status_code == 200
    assert client.post(url + '/replace-track', json={**change, 'revision': ballot['revision']}, headers=owner).status_code == 409
    assert client.post(url + '/close', json=ballot, headers=owner).status_code == 200
    second = state['rounds'][0]['matches'][1]
    assert client.post(url + '/vote', json={'match': second['id'], 'score': 70}, headers=owner).status_code == 200
    after = client.post(url + '/close', json={'match': second['id']}, headers=owner).json()
    final = after['rounds'][1]['matches'][0]
    assert replaced['a'] in (final['a'], final['b'])
    assert client.post(url + '/replace-track', json={'match': final['id'], 'side': 'a'}, headers=owner).status_code == 409


def test_catalog_retries_an_empty_page_with_more_reported_results():
    artist = '12345678-1234-1234-1234-123456789012'
    upstream_results = [
        {'count': 200, 'recordings': []},
        {'count': 200, 'recordings': [{'id': 'record', 'title': 'Track'}]},
    ]
    with patch.object(server, 'mb', side_effect=upstream_results) as upstream:
        data = client.get(f'/api/artists/{artist}/tracks?offset=100').json()
    assert [track['id'] for track in data['tracks']] == ['record']
    assert [call.args[1]['limit'] for call in upstream.call_args_list] == [100, 25]


def test_cover_proxy_rejects_other_hosts_and_redirects():
    assert client.get('/api/cover', params={'url':'https://images.genius.com@localhost/a'}).status_code == 422
    with patch.object(server.requests, 'get') as request:
        response = request.return_value.__enter__.return_value
        response.is_redirect = True
        response.headers = {'Location':'http://localhost/cover.jpg'}
        assert client.get('/api/cover', params={'url':'https://images.genius.com/a'}).status_code == 502
        request.assert_called_once()


def test_community_artist_tournament_rotates_both_finalists():
    first = [
        {'id': str(i), 'title': f'First {i}', 'artist': f'Artist {i}', 'artistIds': [str(i)],
         'entrantId': str(i), 'entrantName': f'Artist {i}', 'date': '2020'}
        for i in range(4)
    ]
    second = [{**track, 'id': 'new-' + track['id'], 'title': 'New ' + track['title'], 'date': '2021'} for track in first]
    data = {'name': 'Artist Tournament', 'tracks': first, 'reserves': second, 'rotation': 'oldest', 'slots': 4}
    created = client.post('/api/community', json=data, headers=owner)
    assert created.status_code == 200
    url = '/api/community/' + created.json()['id']
    opening = client.get(url, headers=owner).json()['rounds'][0]['matches']
    for match in opening:
        assert client.post(url+'/vote', json={'match': match['id'], 'score': 70}, headers=owner).status_code == 200
        response = client.post(url+'/close', json={'match': match['id']}, headers=owner)
        assert response.status_code == 200
    state = response.json()
    assert state['rotation'] == 'oldest'
    assert state['rounds'][0]['matches'][0]['a'] == opening[0]['a']
    final = state['rounds'][1]['matches'][0]
    assert {final['a'], final['b']} == {'new-' + match['a'] for match in opening}
    assert {track['id'] for track in state['substitutes']} == {final['a'], final['b']}


def test_featured_slot_prefers_a_solo_by_the_assigned_artist():
    tracks = [
        {'id':'fit','title':'Fit','artist':'Lead feat. Guest','artistIds':['lead','guest'],
         'replacementArtistId':'guest'},
        {'id':'other','title':'Other','artist':'Other','artistIds':['other']},
    ]
    reserves = [
        {'id':'new-fit','title':'Fit 2','artist':'Guest feat. Another','artistIds':['guest','another']},
        {'id':'lead-solo','title':'Lead Solo','artist':'Lead','artistIds':['lead']},
        {'id':'guest-solo','title':'Guest Solo','artist':'Guest','artistIds':['guest']},
    ]
    created = client.post('/api/community', json={
        'name':'Artist credits','tracks':tracks,'reserves':reserves,'slots':4,
    }, headers=owner)
    url = '/api/community/' + created.json()['id']
    match = client.get(url, headers=owner).json()['rounds'][0]['matches'][0]
    response = client.post(url+'/replace-track', json={
        'match':match['id'],'side':'a' if match['a']=='fit' else 'b',
    }, headers=owner)
    assert response.status_code == 200
    assert response.json()['substitutes'][0]['id'] == 'guest-solo'


def test_artist_cup_can_replace_first_round_track():
    first = [
        {'id': f'first-{i}', 'title': f'First {i}', 'artist': f'Artist {i}', 'artistIds': [str(i)],
         'entrantId': str(i), 'entrantName': f'Artist {i}', 'date': '2020'}
        for i in range(2)
    ]
    reserves = [
        {**t, 'id': f'swap-{i}', 'title': 'Reserve', 'date': '2019'}
        for i, t in enumerate(first)
    ]
    created = client.post('/api/community', json={
        'name':'Artist swap', 'tracks':first, 'reserves':reserves, 'rotation':'oldest', 'slots':4,
    }, headers=owner)
    url = '/api/community/' + created.json()['id']
    match = client.get(url).json()['rounds'][0]['matches'][0]
    response = client.post(url+'/replace-track', json={'match':match['id'],'side':'a'}, headers=owner)
    assert response.status_code == 200
    updated = response.json()
    assert updated['substitutes'][0]['entrantId'] == match['a'].split('-')[1]
    assert updated['rounds'][0]['matches'][0]['revision'] == 1


def test_artist_cup_final_replacement_respects_previous_round_date():
    first = [
        {'id': str(i), 'title': f'Track {i}', 'artist': f'Artist {i}', 'artistIds': [str(i)],
         'entrantId': str(i), 'entrantName': f'Artist {i}', 'date': '2020'}
        for i in range(4)
    ]
    reserves = [
        {**t, 'id': f'{t["id"]}-{year}', 'date': str(year)}
        for t in first for year in (2019, 2021, 2022)
    ]
    created = client.post('/api/community', json={
        'name':'Artist swap final', 'tracks':first, 'reserves':reserves, 'rotation':'oldest', 'slots':4,
    }, headers=owner)
    url = '/api/community/' + created.json()['id']
    opening = client.get(url).json()['rounds'][0]['matches']
    for match in opening:
        assert client.post(url+'/vote', json={'match':match['id'],'score':70}, headers=owner).status_code == 200
        assert client.post(url+'/close', json={'match':match['id']}, headers=owner).status_code == 200
    final = client.get(url).json()['rounds'][1]['matches'][0]
    change = {'match':final['id'],'side':'a'}
    response = client.post(url+'/replace-track', json=change, headers=owner)
    assert response.status_code == 200
    state = response.json()
    replacement = state['substitutes'][-1]
    assert replacement['entrantId'] == final['a'].split('-')[0]
    assert replacement['date'] > '2020'
    assert replacement['id'] != final['a']
    rejected = client.post(url+'/replace-track', json={**change,'revision':1}, headers=owner)
    assert rejected.status_code == 409


def test_recent_releases_returns_most_recent_first():
    groups = [
        {'id': 'old', 'title': 'First release', 'first-release-date': '2021'},
        {'id': 'undated', 'title': 'Unknown release'},
        {'id': 'new', 'title': 'Latest release', 'first-release-date': '2025-03-01'},
    ]
    address = '/api/artists/12345678-1234-1234-1234-123456789012/recent-releases'
    with patch.object(server, 'mb', return_value={'release-groups': groups}):
        response = client.get(address)
    assert response.status_code == 200
    assert [release['id'] for release in response.json()['releases']] == ['new', 'old', 'undated']


def test_spotify_artist_link_uses_public_metadata_without_credentials(monkeypatch):
    monkeypatch.delenv('SPOTIFY_CLIENT_ID', raising=False)
    artist_id = 'ABCDEFGHIJKLMNOPQRSTUV'
    url = f'https://open.spotify.com/intl-ru/artist/{artist_id}?si=example'
    with patch.object(server.extra_catalog, 'json_request', return_value={'title': 'Example Artist'}) as fetch:
        response = client.post('/api/spotify/artists', json={'url': url})
        invalid = client.post('/api/spotify/artists', json={'url': f'https://example.com/artist/{artist_id}'})
    assert response.json() == {'artists': [{'id': artist_id, 'name': 'Example Artist'}]}
    assert invalid.status_code == 422
    fetch.assert_called_once_with('https://open.spotify.com/oembed', params={
        'url': f'https://open.spotify.com/artist/{artist_id}',
    })
