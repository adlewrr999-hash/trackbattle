"""Contract check against a disposable local GoTrue with its real PostgreSQL schema.

The external consent step alone is represented by a completed flow_state fixture.
No Google, Spotify or Yandex account is used by this test.
"""
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
import requests
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import accounts
from storage import initialize


@pytest.mark.skipif(not os.getenv('TRACKBATTLE_TEST_GOTRUE'), reason='requires a disposable local Supabase Auth server')
def test_real_gotrue_pkce_refresh_read_and_logout(monkeypatch):
    import psycopg
    root=os.environ['TRACKBATTLE_TEST_GOTRUE'].rstrip('/')
    dsn=os.environ['TRACKBATTLE_TEST_POSTGRES']
    assert urlsplit(dsn).hostname in ('localhost','127.0.0.1') and os.environ['DATABASE_URL']==dsn
    assert urlsplit(root).hostname in ('localhost','127.0.0.1')
    initialize()
    origin='https://trackbattle-pg1i.onrender.com'
    monkeypatch.setenv('SUPABASE_URL','https://fixture.supabase.test')
    monkeypatch.setenv('SUPABASE_PUBLISHABLE_KEY','local-only')
    monkeypatch.setenv('AUTH_VERIFIED_PROVIDERS','spotify')
    # Standalone GoTrue serves /token and /user without the hosted gateway prefix.
    send=requests.request
    def forward(method,url,**options):
        assert url.startswith('https://fixture.supabase.test/auth/v1/')
        return send(method,root+url.removeprefix('https://fixture.supabase.test/auth/v1'),**options)
    monkeypatch.setattr(accounts.requests,'request',forward)
    app=FastAPI()
    app.include_router(accounts.router)
    from trackbattle_ai import lab
    app.include_router(lab.router)
    app.include_router(lab.public)
    uid=str(uuid4())
    client=TestClient(app,base_url=origin)
    try:
        start=client.post('/api/account/oauth/spotify',headers={'Origin':origin})
        assert start.status_code==200
        redirect=send('GET',root+'/authorize',params=urlsplit(start.json()['url']).query,allow_redirects=False,timeout=5)
        assert redirect.status_code==302 and urlsplit(redirect.headers['Location']).hostname=='accounts.spotify.com'
        from urllib.parse import parse_qs
        state=parse_qs(urlsplit(redirect.headers['Location']).query)['state'][0]
        with psycopg.connect(dsn) as db:
            db.execute("INSERT INTO auth.users(instance_id,id,aud,role,email,email_confirmed_at,created_at,updated_at,confirmation_token,email_change,recovery_token,email_change_token_new,raw_app_meta_data,raw_user_meta_data) VALUES ('00000000-0000-0000-0000-000000000000',%s,'authenticated','authenticated',%s,now(),now(),now(),'','','','','{}','{}')",(uid,uid+'@example.invalid'))
            code=db.execute('UPDATE auth.flow_state SET user_id=%s,auth_code_issued_at=now() WHERE id=%s RETURNING auth_code',(uid,state)).fetchone()[0]
        returned=client.get('/auth/callback',params={'code':code},follow_redirects=False)
        assert returned.headers['Location']=='/#account?auth=ok'
        assert client.get('/api/account').json()['id']==uid
        assert client.post('/api/account/refresh',headers={'Origin':origin}).status_code==200
        assert client.get('/api/account').json()['id']==uid
        # After refresh, an AI-enriched builder and its collection must survive a PostgreSQL JSONB round trip.
        current=client.get('/api/account').json()
        tracks=[]
        for i in range(1024):
            source='MusicBrainz' if i%2==0 else 'Genius'
            key=f'{source}-{i}'
            evidence={'axis':'version','value':'original','reason':'Исходная запись','confidence':'medium','url':f'https://example.invalid/{key}'}
            tracks.append({'id':key,'title':f'Песня {i}','source':source,'artistIds':[source],
                           'classification':{'version':['original'],'evidence':[evidence]},
                           'analysis':{'algorithm':'metadata-2','flags':[],'versionEvidence':[evidence]}})
        data={**current['data'],'tb-builder':{'draft':{'tracks':tracks,'artists':[{'id':k,'name':k} for k in ('MusicBrainz','Genius')],'catalogMode':'all'}},
              'tb-track-collections':[{'id':key+'|all','selected':[t['id'] for t in tracks if t['source']==key]} for key in ('MusicBrainz','Genius')]}
        saved=client.put('/api/account',headers={'Origin':origin},json={'account':uid,'revision':current['revision'],'data':data})
        assert saved.status_code==200
        restored=client.get('/api/account').json()
        assert restored['revision']==current['revision']+1 and restored['data']==data
        # Only the changed title crosses the wire; the untouched 1023 recordings stay in PostgreSQL.
        delta={'account':uid,'revision':restored['revision'],'changes':[['set',['tb-builder','draft','tracks',0,'title'],'Исправлено']]}
        import gzip,json
        response=client.patch('/api/account',headers={'Origin':origin,'Content-Encoding':'gzip'},content=gzip.compress(json.dumps(delta).encode()))
        assert response.status_code==200 and response.json()['accepted'] and 'data' not in response.json()
        assert client.get('/api/account',params={'since':response.json()['revision']}).json()['unchanged']
        assert client.get('/api/account',params={'since':restored['revision'],'delta':True}).json()['changes']==delta['changes']
        assert client.patch('/api/account',headers={'Origin':origin},json=delta).status_code==409
        tracks[0]['title']='Исправлено'
        assert client.get('/api/account').json()['data']['tb-builder']['draft']['tracks']==tracks
        check_moderator_session(client,uid,origin,dsn,monkeypatch)
        # Access cookie expired. Logout must also revoke the upstream refresh session.
        client.cookies.delete(accounts.access_cookie)
        result=client.post('/api/account/logout',headers={'Origin':origin,'X-Expected-Account':uid})
        assert result.status_code==200 and client.get('/api/account').status_code==401
        with psycopg.connect(dsn) as db:
            assert db.execute('SELECT count(*) FROM auth.sessions WHERE user_id=%s',(uid,)).fetchone()[0]==0
    finally:
        with psycopg.connect(dsn) as db:
            db.execute('DELETE FROM auth.users WHERE id=%s',(uid,))

def check_moderator_session(client,uid,origin,dsn,monkeypatch):
    from contextlib import nullcontext
    import json
    import psycopg
    from psycopg.rows import dict_row
    from storage import PostgresConnection
    from trackbattle_ai import lab
    from trackbattle_ai.classifier import digest,packed,RULES
    from music_metadata import fold
    h={'Origin':origin}
    url='/api/ai/lab'
    # Roll back fixture songs, review decisions and model changes together.
    with psycopg.connect(dsn,row_factory=dict_row) as connection, connection.transaction(force_rollback=True):
        connection.execute('SET LOCAL search_path TO trackbattle_private')
        db=PostgresConnection(connection)
        monkeypatch.setattr(lab,'connect',lambda:nullcontext(db))
        monkeypatch.setenv('CATALOG_MODERATOR_IDS','')
        assert client.get(url).status_code==403
        assert client.post(url+'/backfill',headers=h,json={}).status_code==403
        monkeypatch.setenv('CATALOG_MODERATOR_IDS',uid)
        keys=sorted([str(uuid4()),str(uuid4())])
        title='QA '+uid
        for key in keys:
            # Historical records may predate the classification field.
            t={'id':key,'title':title,'source':'MusicBrainz','artistIds':[uid],'isrcs':['QA123'],'length':180000}
            db.execute('INSERT INTO music_recordings VALUES(?,?,?,?,?)',(key,'MusicBrainz',title,json.dumps(t),fold(title)))
        assert client.get(url).status_code==200
        assert client.post(url+'/backfill',headers=h,json={}).json()['processed']>=2
        overview=client.get(url,params={'q':title}).json()
        rows=overview['queue']
        assert {r['id'] for r in rows}==set(keys) and all(r['facets']['version'] for r in rows)
        label={'items':[{k:r[k] for k in ('id','fingerprint','revision')} for r in rows],
               'labels':{'version':['original']},'decision':'confirmed','evidence':'QA recording review'}
        preview=client.post(url+'/labels',headers=h,json=label).json()['preview']
        assert client.post(url+'/labels',headers=h,json={**label,'preview':preview}).json()=={'saved':2}
        reviewed=client.get(url,params={'state':'confirmed','q':title}).json()
        assert len(reviewed['queue'])==2 and reviewed['labels']['confirmed']>=2
        body={'left':keys[0],'right':keys[1],'kind':'duplicate','decision':'rejected'}
        assert client.post(url+'/relations',headers=h,json=body).status_code==200
        proposal=client.post('/api/ai/relations/propose',headers=h,json={'left':keys[0],'right':keys[1],'action':'merge','reason':'Reviewed recording identifiers'})
        assert proposal.status_code==200
        proposal_id=next(r['id'] for r in client.get(url).json()['proposals'] if r['left_id']==keys[0])
        assert client.post(url+'/proposals/'+proposal_id,headers=h,json={'approve':True}).status_code==200
        assert client.get('/api/ai/recordings/'+keys[0]+'/relations').json()[0]['decision']=='confirmed'
        model={'schema':1,'rules':RULES,'heads':{'demo':{'bias':0,'threshold':0.8,'weights':{}}}}
        version=digest(model)
        db.execute('INSERT INTO ai_models VALUES(?,?,?,?) ON CONFLICT DO NOTHING',(version,1,packed(model),packed({'eligible':True})))
        for v in [version,'rules']:
            assert client.post(url+'/models',headers=h,json={'version':v}).status_code==200
            assert client.get(url).json()['active']==v
