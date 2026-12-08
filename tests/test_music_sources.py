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


def test_genius_deep_checks_performer_ids_and_resumes_within_page():
    import genius_catalog as g
    primary={'id':1,'name':'Lead'}
    guest={'id':2,'name':'Guest'}
    summaries=[{'id':i,'title':'T','primary_artist':primary,'artist_names':'Lead & Guest'} for i in range(5)]
    def payload(path,**params):
        if path.endswith('/songs'):return {'songs':summaries,'next_page':2}
        i=int(path.split('/')[-1])
        return {'song':dict(summaries[i],featured_artists=[guest] if i>0 else [],writer_artists=[guest])}
    with patch.object(g,'genius',side_effect=payload):
        first=g.discovery_page(2,'0')
        assert first['checked']==3 and first['next']=='1:3'
        assert [t['id'] for t in first['tracks']]==['genius-song-1','genius-song-2']
        assert all(t['isGuest'] for t in first['tracks'])
        second=g.discovery_page(2,first['next'])
        assert second['checked']==2 and second['next']=='2'


def test_genius_alias_credit_page_rejects_producer_and_homonym():
    import genius_catalog as g
    owner={'id':7,'name':'A'};other={'id':2,'name':'A'}
    def lookup(path,**params):
        if path=='/artists/7':return {'artist':{**owner,'alternate_names':['Alias']}}
        if path=='/search':return {'hits':[{'result':{'id':i}} for i in (1,2)]}
        i=int(path.split('/')[-1])
        return {'song':{'id':i,'title':'Track','primary_artist':other,'producer_artists':[owner],
                        'featured_artists':[owner] if i==2 else []}}
    with patch.object(g,'genius',side_effect=lookup):
        first=g.credit_search(7,'0')
        assert first['next']=='1:1:0' and [r['id'] for r in first['tracks']]==['genius-song-2']
        assert g.credit_search(7,first['next'])['next'] is None


def test_search_qualifiers_and_candidates_have_separate_evidence():
    from trackbattle_ai.search import intent,match_grade
    from music_metadata import classify
    parsed=intent('SALUKI гостевые участия 2019–2023 альбом «Album»')
    assert parsed=={'text':'SALUKI','filters':{'role':['guest']},'years':[2019,2023],'album':'Album'}
    assert intent('MISOGI ремиксы')['filters']=={'version':['remix']}
    assert intent('Artist — Lost Forever')['title']=='Lost Forever'
    assert intent('Band демо и ремиксы')['filters']=={'version':['remix','demo']}
    t={'title':'Song (deleted)','album':'Album','date':'2019','artistIds':['a','b'],'sourceArtists':['b'],
       'isCollaboration':True,'isGuest':True,'jointLeadIds':['a'],'guestIds':['b']}
    t['classification']=classify(t)
    assert match_grade(t,parsed)=='confirmed'
    assert match_grade(t,intent('B удалённые треки'))=='candidate'
    assert match_grade(t,intent('B unreleased')) is None
    assert match_grade(t,intent('B with guests')) is None
    assert match_grade(t,intent('B joint releases')) is None
    assert match_grade(t,intent('B гостевые участия 2024')) is None


def test_musicbrainz_feature_vs_joint_credit():
    from catalog import recording
    def track(join,owner):
        return recording({'id':'r','title':'Example','artist-credit':[
            {'artist':{'id':'a','name':'A'},'joinphrase':join},{'artist':{'id':'b','name':'B'}}]},owner)
    equal=track(' & ','b')
    assert equal['isCollaboration'] and not equal['isGuest']
    assert track(' feat. ','b')['isGuest']
    assert track(' feat. ','a')['guestIds']==['b']


def test_paginated_quick_scan_reaches_guest_after_filtered_empty_page():
    from trackbattle_ai.search import intent
    def row(i,other=None):
        ids=[other,ARTIST] if other else [ARTIST]
        return {'id':str(i),'title':'Track','artist-credit':[{'artist':{'id':k,'name':k},
                'joinphrase':' feat. ' if k==other else ''} for k in ids]}
    with patch.object(music_sources,'mb',side_effect=[{'recordings':[row(i) for i in range(100)],'count':101},
            {'recordings':[row(100,'primary')],'count':101}]) as upstream:
        first=music_sources.search_page('musicbrainz',ARTIST,intent('Artist фиты'),'','0')
        second=music_sources.search_page('musicbrainz',ARTIST,intent('Artist фиты'),'',first['next'])
        assert second['tracks'][0]['isGuest'] and second['next'] is None
        assert upstream.call_args.args[1]['offset']==100


def test_joint_release_and_cancelled_edition_are_scoped():
    from catalog import recording
    from music_metadata import classify
    from trackbattle_ai.search import intent,match_grade
    credit=lambda i:{'artist':{'id':i,'name':i}}
    t=recording({'id':'r','title':'Example','artist-credit':[credit('a'),credit('c')],
                 'releases':[{'status':'Cancelled','artist-credit':[credit('a'),credit('b')]}]},'a')
    t['classification']=classify(t)
    assert match_grade(t,intent('A joint releases'))=='confirmed'
    assert match_grade(t,intent('A unreleased'))=='candidate'
    assert match_grade({**t,'sourceArtists':['c']},intent('C joint releases')) is None
