from unittest.mock import patch

import pytest
from fastapi import HTTPException

import music_sources

ARTIST = '11111111-1111-4111-8111-111111111111'


def test_release_cursor_uses_actual_release_count_and_includes_standalone_recordings():
    source = music_sources.MusicBrainzSource()
    credit = [{'artist': {'id': ARTIST, 'name': 'Artist'}}]
    rec = {'id': 'r1', 'title': 'Track', 'artist-credit': credit}
    other = {'id': 'other', 'title': 'Another artist', 'artist-credit': []}
    release = {'id': 'edition', 'media': [{'tracks': [{'recording': rec}, {'recording': other}]}]}
    with patch.object(music_sources, 'mb', side_effect=[
        {'releases': [{'id': 'empty'}], 'release-count': 2},
        {'releases': [release], 'release-count': 2},
        {'recordings': [rec, dict(rec, id='orphan')], 'recording-count': 2},
    ]) as lookup:
        first = source.collection(ARTIST, '0', False)
        assert first == {'tracks': [], 'next': 'releases:1'}
        second = source.collection(ARTIST, first['next'], False)
        assert [(t['id'], t['releaseIds']) for t in second['tracks']] == [('r1', ['edition'])]
        last = source.collection(ARTIST, second['next'], False)
        assert [t['id'] for t in last['tracks']] == ['r1', 'orphan']
        assert last['next'] is None
        assert [c.args[1]['offset'] for c in lookup.call_args_list] == [0, 1, 0]


def test_empty_upstream_page_is_reported_as_partial():
    with patch.object(music_sources, 'mb', return_value={'release-count': 3, 'releases': []}):
        with pytest.raises(HTTPException) as error:
            music_sources.MusicBrainzSource().collection(ARTIST, '0', False)
        assert error.value.status_code == 503


@pytest.mark.parametrize('service', ['spotify', 'yandex'])
def test_private_oauth_credentials_do_not_activate_catalog(monkeypatch, service):
    monkeypatch.setenv('AUTH_VERIFIED_PROVIDERS', 'google,spotify,custom:yandex')
    assert not music_sources.capabilities()[service]['available']
    with pytest.raises(HTTPException) as error:
        music_sources.source_for(service)
    assert error.value.status_code == 503


def test_identity_evidence_excludes_ended_links_and_scopes_titles_to_primary_artist(monkeypatch,tmp_path):
    import storage
    monkeypatch.setattr(storage,'DATABASE_URL','')
    monkeypatch.setattr(storage,'DB',tmp_path/'catalog.sqlite')
    storage.initialize()
    from uuid import UUID
    with patch.object(music_sources,'mb',return_value={'relations':[
        {'url':{'resource':'https://genius.com/artists/Gonefludd'}},
        {'url':{'resource':'https://genius.com/artists/Old'},'ended':True}
    ],'aliases':[{'name':'alias'}]}) as request:
        assert music_sources.artist_evidence(UUID(ARTIST)) == {
            'officialLinks':['https://genius.com/artists/Gonefludd'],'aliases':['alias']}
        assert music_sources.artist_evidence(UUID(ARTIST))['aliases']==['alias']
        request.assert_called_once_with('artist/'+ARTIST,{'inc':'url-rels aliases'})
    def row(title, *ids):
        return {'title':title,'artist-credit':[{'artist':{'id':i}} for i in ids]}
    with patch.object(music_sources,'mb',return_value={'recordings':[row('Solo',ARTIST),row('Guest','other',ARTIST)]}):
        assert music_sources.artist_evidence(UUID(ARTIST),True)=={'titles':['Solo']}
