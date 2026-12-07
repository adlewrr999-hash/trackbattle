"""Catalog generations, personal/public boundary and conservative recording facets."""
from uuid import uuid4
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit
import os

import pytest
from fastapi import HTTPException
from unittest.mock import Mock

import music_store as store
import music_sources as sources
import storage
from music_metadata import classify


@pytest.fixture(params=['sqlite']+(['postgres'] if os.getenv('TRACKBATTLE_TEST_POSTGRES') else []))
def database(tmp_path,monkeypatch,request):
    if request.param=='sqlite':
        monkeypatch.setattr(storage,'DATABASE_URL','')
        monkeypatch.setattr(store,'DATABASE_URL','')
        monkeypatch.setattr(storage,'DB',tmp_path/'catalog.sqlite')
        storage.initialize()
        storage.initialize()
        yield
        return
    import psycopg
    from psycopg.rows import dict_row
    dsn=os.environ['TRACKBATTLE_TEST_POSTGRES']
    assert urlsplit(dsn).hostname in ('localhost','127.0.0.1')
    schema='test_music_'+uuid4().hex
    ddl='\n'.join(path.read_text() for path in sorted((storage.ROOT/'migrations').glob('*.sql')) if path.name[:3]>='003').replace('trackbattle_private',schema)
    with psycopg.connect(dsn) as db:
        db.execute('CREATE SCHEMA '+schema)
        db.execute(ddl)
        db.execute(ddl)
    @contextmanager
    def connect():
        with psycopg.connect(dsn,row_factory=dict_row) as db:
            db.execute('SET LOCAL search_path TO '+schema)
            yield storage.PostgresConnection(db)
    monkeypatch.setattr(store,'connect',connect)
    monkeypatch.setattr(sources,'connect',connect)
    monkeypatch.setattr(store,'DATABASE_URL',dsn)
    try:yield
    finally:
        with psycopg.connect(dsn) as db:db.execute('DROP SCHEMA '+schema+' CASCADE')


def track(title='Track',key=None):
    return {'id':key or str(uuid4()),'title':title,'source':'MusicBrainz','artistIds':['a'],'sourceArtists':['a'],
            'url':'https://musicbrainz.org','editions':[],'artist':'Artist'}


@pytest.mark.parametrize('title,status,version',[
    ('Live Forever','unconfirmed','original'),('Lost','unconfirmed','original'),
    ('Запись [слив] (демо)','unreleased','demo'),('Song *Snippet','unconfirmed','snippet'),
    ('Song (removed)','unconfirmed','original'),('Song (OG version)','unconfirmed','alternate')])
def test_markers_require_context(title,status,version):
    data=classify(track(title))
    assert status in data['status'] and version in data['version']
    assert all(e['reason'] for e in data['evidence'])


def test_remix_single_and_unconfirmed_genius():
    song=track('Echo (remix)')
    song['editions']=[{'type':'Single','status':'Official'}]
    f=classify(song)
    assert f['type']==['single'] and f['version']==['remix'] and f['status']==['official']
    assert f['baseTitle']=='Echo'
    f=classify({'title':'Lost in the Music','source':'Genius','date':'2024','creditsKnown':False})
    assert f['status']==['unconfirmed'] and f['role']==['unknown']


def test_resume_union_cache_and_partial_failure(database):
    adapter=Mock()
    one,two,three=track('Рассвет'),track('Track two'),track('Track three')
    one['editions']=[{'id':'album','type':'Album','title':'Album','status':'Official'}]
    adapter.collection.side_effect=[{'tracks':[one],'next':'recordings:0'},HTTPException(503),
        {'tracks':[two],'next':None},{'tracks':[three],'next':None}]
    def page(cursor='0',refresh=False):return store.collection(adapter,'a',cursor,False,refresh)
    first=page()
    with pytest.raises(HTTPException):page(first['next'])
    cache=page()
    assert cache['stored'] and cache['partial'] and cache['tracks'][0]['editions']==one['editions']
    page(refresh=True)
    assert adapter.collection.call_args.args==('a','recordings:0',False)
    assert len(page()['tracks'])==2 and not page()['stale']
    page(refresh=True)
    assert {t['id'] for t in page()['tracks']}=={one['id'],two['id'],three['id']}
    assert adapter.collection.call_count==4
    assert store.local_search('track','rassvet','a')[0]['id']==one['id']


def test_discovery_and_rare_available_in_saved_discography(database):
    adapter=Mock()
    song=track('Rare (demo)')
    store.remember_discovery([song])
    archive=track('Different [snippet]')
    adapter.collection.return_value={'tracks':[archive],'next':None}
    store.collection(adapter,'a','0',True,False)
    found=store.collection(adapter,'a','0',False,False)
    assert {t['id'] for t in found['tracks']}=={song['id'],archive['id']}
    assert found['stale'] and adapter.collection.call_count==1


def test_private_proposal_and_moderated_public_title(database,monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from accounts import origin
    actor=str(uuid4());admin=str(uuid4())
    monkeypatch.setattr(sources,'user',lambda req:{'id':req.headers.get('x-fixture-user')})
    monkeypatch.setenv('CATALOG_MODERATOR_IDS',admin)
    app=FastAPI();app.include_router(sources.router)
    client=TestClient(app)
    headers={'Origin':origin(),'x-fixture-user':actor}
    song=track('Old title')
    store.remember_discovery([song])
    assert client.post('/api/catalog/recordings/'+song['id']+'/proposals',json={'patch':{'title':'New name'}},headers=headers).is_success
    assert client.get('/api/catalog/moderation',headers=headers).status_code==403
    assert store.local_search('track','Old title')[0]['title']=='Old title'
    headers['x-fixture-user']=admin
    queue=client.get('/api/catalog/moderation',headers=headers).json()
    path='/api/catalog/moderation/'+queue[0]['id']
    assert client.post(path,json={'approve':True},headers=headers).is_success
    assert client.post(path,json={'approve':True},headers=headers).status_code==409
    assert store.local_search('track','New name')[0]['title']=='New name'
    store.remember_discovery([song])
    assert store.local_search('track','Old title')[0]['title']=='New name'


def test_thousand_recordings_snapshot(database):
    rows=[track(f'Track {n}') for n in range(1024)]
    store.remember_discovery(rows)
    adapter=Mock();cursor='0';ids=[]
    while cursor:
        page=store.collection(adapter,'a',cursor,False,False)
        ids.extend(row['id'] for row in page['tracks'])
        cursor=page['next']
    assert len(set(ids))==len(ids)==1024
    adapter.collection.assert_not_called()
