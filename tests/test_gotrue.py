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
        # Access cookie expired. Logout must also revoke the upstream refresh session.
        client.cookies.delete(accounts.access_cookie)
        result=client.post('/api/account/logout',headers={'Origin':origin,'X-Expected-Account':uid})
        assert result.status_code==200 and client.get('/api/account').status_code==401
        with psycopg.connect(dsn) as db:
            assert db.execute('SELECT count(*) FROM auth.sessions WHERE user_id=%s',(uid,)).fetchone()[0]==0
    finally:
        with psycopg.connect(dsn) as db:
            db.execute('DELETE FROM auth.users WHERE id=%s',(uid,))
