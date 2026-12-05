import os
from pathlib import Path
import sys
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import accounts

app = FastAPI()
app.include_router(accounts.router)
ORIGIN = 'https://trackbattle-pg1i.onrender.com'
UID = '11111111-1111-4111-8111-111111111111'
OTHER = '22222222-2222-4222-8222-222222222222'


def test_oauth_only_exposes_verified_providers_and_uses_pkce():
    with patch.object(accounts,'enabled',return_value=True), patch.object(accounts,'config',return_value=('https://project.supabase.co','public')), patch.dict(os.environ,{'AUTH_VERIFIED_PROVIDERS':'google,discord'}):
        client=TestClient(app,base_url=ORIGIN)
        assert client.get('/api/account/config').json()['providers']==['google']
        assert client.post('/api/account/oauth/google',headers={'Origin':'https://other.invalid'}).status_code==403
        assert client.post('/api/account/oauth/spotify',headers={'Origin':ORIGIN}).status_code==404
        result=client.post('/api/account/oauth/google',headers={'Origin':ORIGIN})
        assert result.status_code==200
        assert 'code_challenge_method=s256' in result.json()['url']
        assert 'redirect_to=https%3A%2F%2Ftrackbattle-pg1i.onrender.com%2Fauth%2Fcallback' in result.json()['url']
        assert 'HttpOnly' in result.headers['Set-Cookie'] and 'Secure' in result.headers['Set-Cookie']
        with patch.object(accounts,'auth_request',return_value={'access_token':'access','refresh_token':'refresh'}) as exchange:
            callback=client.get('/auth/callback?code=example',follow_redirects=False)
        assert callback.headers['Location']=='/#account?auth=ok'
        assert 'Secure' in callback.headers['Set-Cookie']
        assert exchange.call_args.kwargs['json']['auth_code']=='example'
        assert len(exchange.call_args.kwargs['json']['code_verifier'])>=43


@pytest.mark.skipif(not os.getenv('TRACKBATTLE_TEST_POSTGRES'),reason='requires isolated PostgreSQL with auth.users fixture')
def test_postgres_account_isolation_conflicts_and_delete():
    # The test DSN must point to an isolated local database, never to the production service.
    import psycopg
    from storage import initialize
    client=TestClient(app,base_url=ORIGIN)
    headers={'Origin':ORIGIN}
    with psycopg.connect(os.environ['TRACKBATTLE_TEST_POSTGRES']) as connection:
        connection.execute('INSERT INTO auth.users(id) VALUES(%s),(%s) ON CONFLICT DO NOTHING',(UID,OTHER))
    initialize()
    try:
        with patch.object(accounts,'enabled',return_value=True), patch.object(accounts,'auth_request',side_effect=lambda *a,token,**k:
                {'id':UID if token=='a' else OTHER,'identities':[]}):
            client.cookies.set(accounts.access_cookie,'a')
            first=client.get('/api/account').json()
            body={'account':UID,'revision':first['revision'],'data':{'profile':{'nickname':'Alice'}}}
            assert client.put('/api/account',json=body,headers=headers).status_code==200
            assert client.put('/api/account',json=body,headers=headers).status_code==409
            client.cookies.set(accounts.access_cookie,'b')
            assert client.get('/api/account').json()['data']=={}
            assert client.put('/api/account',json=body,headers=headers).status_code==403
            assert client.delete('/api/account',headers={**headers,'X-Confirm-Delete':'delete','X-Expected-Account':UID}).status_code==403
            client.cookies.set(accounts.access_cookie,'a')
            assert client.delete('/api/account',headers={**headers,'X-Confirm-Delete':'delete','X-Expected-Account':UID}).status_code==200
            assert client.get('/api/account').json()['data']=={}
    finally:
        with psycopg.connect(os.environ['TRACKBATTLE_TEST_POSTGRES']) as connection:
            connection.execute('DELETE FROM auth.users WHERE id IN (%s,%s)',(UID,OTHER))
