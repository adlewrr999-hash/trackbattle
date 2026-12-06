import base64
import json
import os
from urllib.parse import parse_qs, urlsplit
from unittest.mock import Mock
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


TEST_KEY = b'unit-test-cookie-key'
HEADERS = {'Origin':ORIGIN}
SID = '33333333-3333-4333-8333-333333333333'


def access(uid=UID, sid=SID):
    claims = base64.urlsafe_b64encode(json.dumps({'sub':uid, 'session_id':sid}).encode()).decode().rstrip('=')
    return 'fixture.' + claims + '.fixture'


def session(uid=UID, sid=SID):
    return {'access_token':access(uid,sid), 'refresh_token':'fixture-refresh', 'user':{'id':uid}}


@pytest.fixture(autouse=True)
def unit_config(monkeypatch):
    monkeypatch.setattr(accounts,'signing_key',lambda:TEST_KEY)
    monkeypatch.setenv('AUTH_VERIFIED_PROVIDERS','google')
    monkeypatch.delenv('AUTH_TEST_KEY',raising=False)


def admit(client, uid=UID):
    client.cookies.set(accounts.access_cookie,access(uid))
    client.cookies.set(accounts.grant_cookie,accounts.pack(TEST_KEY,'session',{'user':uid,'sid':SID,'provider':'google'},3600))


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
        with patch.object(accounts,'issued_provider',return_value=True), patch.object(accounts,'auth_request',return_value=session()) as exchange:
            callback=client.get('/auth/callback?code=example',follow_redirects=False)
        assert callback.headers['Location']=='/#account?auth=ok'
        assert 'Secure' in callback.headers['Set-Cookie']
        assert exchange.call_args.kwargs['json']['auth_code']=='example'
        verifier=exchange.call_args.kwargs['json']['code_verifier']
        assert accounts.pkce_challenge(verifier)==parse_qs(urlsplit(result.json()['url']).query)['code_challenge'][0]
        assert client.get('/auth/callback?code=example',follow_redirects=False).headers['Location'].endswith('failed')


@pytest.mark.skipif(not os.getenv('TRACKBATTLE_TEST_POSTGRES'),reason='requires isolated PostgreSQL with auth.users fixture')
def test_postgres_account_isolation_conflicts_and_delete():
    # The test DSN must point to an isolated local database, never to the production service.
    import psycopg
    assert os.environ.get('DATABASE_URL')==os.environ['TRACKBATTLE_TEST_POSTGRES']
    assert urlsplit(os.environ['DATABASE_URL']).hostname in ('localhost','127.0.0.1')
    from storage import initialize
    client=TestClient(app,base_url=ORIGIN)
    headers={'Origin':ORIGIN}
    with psycopg.connect(os.environ['TRACKBATTLE_TEST_POSTGRES']) as connection:
        connection.execute('INSERT INTO auth.users(id) VALUES(%s),(%s) ON CONFLICT DO NOTHING',(UID,OTHER))
    initialize()
    try:
        with patch.object(accounts,'enabled',return_value=True), patch.object(accounts,'auth_request',side_effect=lambda *a,token,**k:
                {'id':accounts.token_ids(token)[0],'identities':[]}):
            admit(client)
            first=client.get('/api/account').json()
            body={'account':UID,'revision':first['revision'],'data':{'profile':{'nickname':'Alice'}}}
            assert client.put('/api/account',json=body,headers=headers).status_code==200
            assert client.put('/api/account',json=body,headers=headers).status_code==409
            shelf=[{'id':'spotify:track:fixture','name':'Saved'}]
            matches=[{'id':'pair','state':'apart'}]
            collections=[{'id':'artist|all','selected':['track'],'sets':{'favorites':{'name':'Favorites','ids':['track']}}}]
            newer={**body,'revision':first['revision']+1,'data':{'tb-music-references':shelf,'tb-artist-matches':matches,'tb-track-collections':collections}}
            assert client.put('/api/account',json=newer,headers=headers).status_code==200
            older={**body,'revision':newer['revision']+1}
            preserved=client.put('/api/account',json=older,headers=headers).json()['data']
            assert preserved['tb-music-references']==shelf and preserved['tb-artist-matches']==matches
            assert preserved['tb-track-collections']==collections
            admit(client,OTHER)
            assert set(client.get('/api/account').json()['data'])=={'tb-token'}
            assert client.put('/api/account',json=body,headers=headers).status_code==403
            assert client.delete('/api/account',headers={**headers,'X-Confirm-Delete':'delete','X-Expected-Account':UID}).status_code==403
            admit(client)
            assert client.delete('/api/account',headers={**headers,'X-Confirm-Delete':'delete','X-Expected-Account':UID}).status_code==200
            with psycopg.connect(os.environ['TRACKBATTLE_TEST_POSTGRES']) as db:
                assert not db.execute('SELECT 1 FROM trackbattle_private.accounts WHERE user_id=%s',(UID,)).fetchone()
    finally:
        with psycopg.connect(os.environ['TRACKBATTLE_TEST_POSTGRES']) as connection:
            connection.execute('DELETE FROM auth.users WHERE id IN (%s,%s)',(UID,OTHER))


def test_private_test_access_expiry_rotation_and_provider_binding(monkeypatch):
    key = 'fixture-test-key-' * 3
    monkeypatch.setenv('AUTH_TEST_KEY',key)
    client = TestClient(app,base_url=ORIGIN)
    visitor = TestClient(app,base_url=ORIGIN)
    with patch.object(accounts,'enabled',return_value=True):
        assert client.post('/api/account/test-access',headers=HEADERS).status_code==403
        assert client.post('/api/account/test-access',headers={'X-TrackBattle-Test-Key':key}).status_code==403
        result=client.post('/api/account/test-access',headers={**HEADERS,'X-TrackBattle-Test-Key':key})
        assert result.status_code==200 and 'HttpOnly' in result.headers['Set-Cookie']
        assert client.get('/api/account/config').json()['providers']==list(accounts.providers)
        assert visitor.get('/api/account/config').json()['providers']==['google']
        with patch.object(accounts,'auth_request',return_value={'mailer_autoconfirm':True}):
            assert client.post('/api/account/oauth/spotify',headers=HEADERS).status_code==503
        with patch.object(accounts,'auth_request',return_value={'mailer_autoconfirm':False}):
            assert client.post('/api/account/oauth/spotify',headers=HEADERS).status_code==200
        with patch.object(accounts,'issued_provider',return_value=False), patch.object(accounts,'auth_request') as exchange:
            assert client.get('/auth/callback?code=fixture',follow_redirects=False).headers['Location'].endswith('failed')
            exchange.assert_not_called()
        with patch.object(accounts.time,'time',return_value=accounts.time.time()+3610):
            assert not client.get('/api/account/config').json()['testing']
        monkeypatch.setenv('AUTH_TEST_KEY','rotated-'*7)
        assert not client.get('/api/account/config').json()['testing']


def test_link_and_refresh_stay_bound_to_account_and_session():
    client=TestClient(app,base_url=ORIGIN)
    with patch.object(accounts,'enabled',return_value=True):
        client.cookies.set(accounts.access_cookie,access())
        assert client.get('/api/account').status_code==401
        admit(client)
        with patch.object(accounts,'auth_request',side_effect=[{'id':UID},{'url':'https://accounts.google.com/o/oauth2/v2/auth'}]):
            result=client.post('/api/account/oauth/google?link=true',headers={**HEADERS,'X-Expected-Account':UID})
            assert result.status_code==200
        with patch.object(accounts,'issued_provider',return_value=True), patch.object(accounts,'auth_request',return_value=session(OTHER)):
            response=client.get('/auth/callback?code=fixture',follow_redirects=False)
            assert response.headers['Location'].endswith('failed')
            assert accounts.access_cookie not in response.headers['Set-Cookie']
        client.cookies.set(accounts.refresh_cookie,'fixture-refresh')
        with patch.object(accounts,'auth_request',return_value=session(OTHER)):
            assert client.post('/api/account/refresh',headers=HEADERS).status_code==401
        with patch.object(accounts,'auth_request',return_value=session()):
            assert client.post('/api/account/refresh',headers=HEADERS).status_code==200
        assert client.post('/api/account/logout',headers={**HEADERS,'X-Expected-Account':OTHER}).status_code==403


def test_yandex_profile_normalization(monkeypatch):
    client=TestClient(app,base_url=ORIGIN)
    monkeypatch.setenv('YANDEX_AUTH_CLIENT_ID','fixture-client')
    url='/api/auth/yandex/userinfo'
    assert client.get(url).status_code==401
    raw={'id':'1234','default_email':'user@example.org','display_name':'Alice','client_id':'fixture-client'}
    response=Mock(status_code=200)
    with patch.object(accounts.requests,'get',return_value=response) as upstream:
        for profile, status in [(raw,200),({**raw,'id':''},422),({**raw,'default_email':None},422),({**raw,'client_id':'other'},401)]:
            response.json.return_value=profile
            result=client.get(url,headers={'Authorization':'Bearer fixture-token'})
            assert result.status_code==status
            if status==200:
                assert result.json()=={'sub':'1234','email':'user@example.org','name':'Alice','email_verified':False}
                assert result.headers['Cache-Control']=='no-store'
        assert upstream.call_args.args==('https://login.yandex.ru/info',)
        assert upstream.call_args.kwargs['allow_redirects'] is False


def test_successful_link_checks_identity_returned_by_supabase():
    client=TestClient(app,base_url=ORIGIN)
    admit(client)
    with patch.object(accounts,'enabled',return_value=True), patch.object(accounts,'issued_provider',return_value=True):
        for identities,success in [([{'provider':'google'}],True),([],False)]:
            responses=[{'id':UID},{'url':'https://accounts.google.com/o/oauth2/v2/auth'},
                       session(),{'id':UID,'identities':identities}]
            with patch.object(accounts,'auth_request',side_effect=responses):
                assert client.post('/api/account/oauth/google?link=true',headers={**HEADERS,'X-Expected-Account':UID}).status_code==200
                location=client.get('/auth/callback?code=fixture',follow_redirects=False).headers['Location']
                assert location==('/#account?auth=ok' if success else '/#account?auth=failed')


def test_yandex_start_checks_provider_configuration(monkeypatch):
    from contextlib import contextmanager
    client=TestClient(app,base_url=ORIGIN)
    monkeypatch.setenv('YANDEX_AUTH_CLIENT_ID','fixture-client')
    monkeypatch.setenv('AUTH_VERIFIED_PROVIDERS','custom:yandex')
    row={'enabled':True,'provider_type':'oauth2','client_id':'fixture-client',
         'userinfo_url':ORIGIN+'/api/auth/yandex/userinfo','attribute_mapping':{},
         'authorization_url':'https://oauth.yandex.ru/authorize','token_url':'https://oauth.yandex.ru/token'}
    query=Mock()
    @contextmanager
    def connect():
        yield query
    with patch.object(accounts,'enabled',return_value=True), patch.object(accounts,'connect',connect), patch.object(accounts,'auth_request',return_value={'mailer_autoconfirm':False}):
        for override in [{},{'attribute_mapping':{'email_verified':True}},{'client_id':'unrelated'},{'userinfo_url':'https://login.yandex.ru/info'}]:
            query.execute.return_value.fetchone.return_value={**row,**override}
            response=client.post('/api/account/oauth/custom:yandex',headers=HEADERS)
            assert response.status_code==(503 if override else 200)


def test_unlink_requires_fresh_login_through_a_remaining_public_identity(monkeypatch):
    from contextlib import nullcontext
    import time
    client=TestClient(app,base_url=ORIGIN)
    admit(client)
    google={'identity_id':UID,'provider':'google','identity_data':{'picture':'https://example.org/photo'}}
    spotify={'identity_id':OTHER,'provider':'spotify','identity_data':{'sub':'listener','email':'listener@example.invalid'}}
    identities=[google,spotify]
    profile={'id':UID,'identities':identities}
    assert accounts.account_response(profile,None)['avatar']==google['identity_data']['picture']
    assert accounts.identity_profiles(profile)[1]['profileUrl']=='https://open.spotify.com/user/listener'
    headers={**HEADERS,'X-Expected-Account':UID,'X-Confirm-Unlink':'unlink'}
    origin='/api/account/identities/'
    with patch.object(accounts,'connect',lambda:nullcontext(Mock())), patch.object(accounts,'user',return_value=profile), patch.object(accounts,'auth_request') as auth:
        assert client.delete(origin+UID,headers=headers).status_code==409
        assert client.delete(origin+OTHER,headers={**headers,'X-Expected-Account':OTHER}).status_code==403
        assert client.delete(origin+OTHER,headers=headers).status_code==409
        auth.assert_not_called()
        claims={'sub':UID,'session_id':SID,'amr':[{'method':'oauth','timestamp':int(time.time())}]}
        token='fixture.'+base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')+'.fixture'
        client.cookies.set(accounts.access_cookie,token)
        assert client.delete(origin+OTHER,headers=headers).status_code==200
        auth.assert_called_once_with('DELETE','/user/identities/'+OTHER,token=token)
