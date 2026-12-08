"""Supabase Auth and private revisioned account snapshots."""

import base64
import hashlib
import hmac
import time
import re
from functools import lru_cache
import json
import os
import secrets
from urllib.parse import urlencode, urlsplit
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, RedirectResponse
import requests
import psycopg

from storage import DATABASE_URL, connect

router = APIRouter()
providers = ('google', 'spotify', 'custom:yandex')
keys = frozenset({
    'tb-saved', 'tb-community-history', 'tb-community', 'tb-history-removed',
    'tb-track-collections','tb-artist-matches','tb-music-references','tb-artist-library', 'tb-presets', 'tb-ui-settings', 'tb-builder', 'tb-token', 'profile',
})
max_bytes = 12 * 1024 * 1024
access_cookie = '__Host-tb_access'
refresh_cookie = '__Host-tb_refresh'
flow_cookie = '__Host-tb_pkce'


def config():
    return os.getenv('SUPABASE_URL', '').rstrip('/'), os.getenv('SUPABASE_PUBLISHABLE_KEY', '')


def enabled():
    url, key = config()
    return bool(DATABASE_URL and url.startswith('https://') and key)


def origin():
    return os.getenv('TRACKBATTLE_ORIGIN', 'https://trackbattle-pg1i.onrender.com').rstrip('/')


def oauth_providers():
    configured = set(os.getenv('AUTH_VERIFIED_PROVIDERS', '').split(','))
    return [provider for provider in providers if provider in {item.strip() for item in configured}]


grant_cookie = '__Host-tb_grant'
tester_cookie = '__Host-tb_tester'
session_lifetime = 30 * 24 * 3600


@lru_cache(maxsize=1)
def signing_key():
    with connect() as connection:
        row = connection.execute('SELECT secret FROM auth_signing_key WHERE singleton=true').fetchone()
    return bytes(row['secret'])


def pack(key, purpose, value, ttl):
    data = base64.urlsafe_b64encode(json.dumps([int(time.time()) + ttl, value]).encode()).decode()
    signature = hmac.new(key, (purpose + ':' + data).encode(), hashlib.sha256).hexdigest()
    return data + '.' + signature


def unpack(key, purpose, value):
    if not value or len(value) > 2048 or not value.isascii():
        return None
    data, _, signature = value.partition('.')
    expected = hmac.new(key, (purpose + ':' + data).encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, signature):
        return None
    expires, payload = json.loads(base64.urlsafe_b64decode(data))
    return payload if expires > time.time() else None


def tester_key():
    value = os.getenv('AUTH_TEST_KEY', '')
    return value.encode() if 32 <= len(value) <= 128 and value.isascii() else None


def is_tester(request):
    key = tester_key()
    return bool(key and unpack(key, 'tester', request.cookies.get(tester_cookie)))


def permitted(request, provider):
    return provider in providers and (provider in oauth_providers() or is_tester(request))


def admission(request):
    raw = request.cookies.get(grant_cookie)
    grant = unpack(signing_key(), 'session', raw) if raw else None
    if not grant or not permitted(request, grant['provider']):
        raise HTTPException(401, 'Требуется новый вход в TrackBattle.')
    return grant


def token_ids(token):
    # This only reads identifiers. Incoming access tokens are authenticated by Supabase /user.
    try:
        segment = token.split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(segment + '=' * (-len(segment) % 4)))
        return str(UUID(claims['sub'])), str(UUID(claims['session_id']))
    except (AttributeError, IndexError, KeyError, TypeError, ValueError) as error:
        raise HTTPException(401, 'Некорректная сессия Supabase.') from error


def issued_provider(code, provider, challenge):
    # GoTrue consumes this row during the PKCE exchange. Check the actual provider,
    # including for users who already have several identities.
    with connect() as connection:
        return bool(connection.execute(
            'SELECT 1 FROM auth.flow_state WHERE auth_code=? AND provider_type=? AND code_challenge=?',
            (code, provider, challenge)).fetchone())


def require_yandex_setup():
    client_id = os.getenv('YANDEX_AUTH_CLIENT_ID', '').strip()
    if client_id:
        try:
            with connect() as connection:
                row = connection.execute(
                    "SELECT enabled, provider_type, client_id, userinfo_url, attribute_mapping, authorization_url, token_url "
                    "FROM auth.custom_oauth_providers WHERE identifier=?", ('custom:yandex',)
                ).fetchone()
        except psycopg.Error as error:
            raise HTTPException(503, 'Проверь доступ сервера к настройкам Custom OAuth Providers в Supabase.') from error
        if (row and row['enabled'] and row['provider_type']=='oauth2' and row['client_id']==client_id
                and row['userinfo_url']==origin()+'/api/auth/yandex/userinfo' and not row['attribute_mapping']
                and row['authorization_url'] in ('https://oauth.yandex.ru/authorize','https://oauth.yandex.com/authorize')
                and row['token_url'] in ('https://oauth.yandex.ru/token','https://oauth.yandex.com/token')):
            return
    raise HTTPException(503, 'Сверь YANDEX_AUTH_CLIENT_ID и настройки custom:yandex с инструкцией TrackBattle.')


def pkce_challenge(verifier):
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')


def require_origin(request):
    if request.headers.get('origin') != origin():
        raise HTTPException(403, 'Недопустимый источник запроса.')


def require_enabled():
    if not enabled():
        raise HTTPException(503, 'Вход в аккаунт ещё не настроен.')


def auth_request(method, path, *, token=None, **options):
    url, key = config()
    try:
        response = requests.request(method, url + '/auth/v1' + path,
            headers={'apikey': key, **({'Authorization': 'Bearer ' + token} if token else {})},
            timeout=(4, 10), allow_redirects=False, **options)
        if response.status_code in (400, 401, 403, 404, 422):
            raise HTTPException(401, 'Supabase не подтвердил авторизацию.')
        if not response.ok:
            raise HTTPException(503, 'Supabase Auth временно недоступен.')
        return response.json() if response.content else {}
    except (requests.RequestException, ValueError) as error:
        raise HTTPException(503, 'Supabase Auth временно недоступен.') from error


def user(request):
    require_enabled()
    token = request.cookies.get(access_cookie)
    if not token:
        raise HTTPException(401, 'Войди в аккаунт.')
    grant = admission(request)
    if token_ids(token) != (grant['user'], grant['sid']):
        raise HTTPException(401, 'Сессия изменилась.')
    profile = auth_request('GET', '/user', token=token)
    try:
        if str(UUID(profile['id'])) != grant['user']:
            raise ValueError('Account mismatch')
    except (KeyError, ValueError, TypeError) as error:
        raise HTTPException(401, 'Некорректная сессия.') from error
    return profile


def private(response):
    response.headers['Cache-Control'] = 'no-store'
    response.headers['Referrer-Policy'] = 'no-referrer'
    return response


def cookie(response, name, value, max_age):
    response.set_cookie(name, value, max_age=max_age, path='/', secure=True, httponly=True, samesite='lax')


def clear(response, name):
    cookie(response, name, '', 0)


def session_cookies(response, session, provider):
    uid, sid = token_ids(session.get('access_token'))
    refresh_token = session.get('refresh_token')
    if not refresh_token or uid != session.get('user', {}).get('id'):
        raise HTTPException(401, 'Supabase не подтвердил владельца сессии.')
    grant = pack(signing_key(), 'session', {'user':uid, 'sid':sid, 'provider':provider}, session_lifetime)
    cookie(response, access_cookie, session['access_token'], min(int(session.get('expires_in', 3600)), 3600))
    cookie(response, refresh_cookie, refresh_token, session_lifetime)
    cookie(response, grant_cookie, grant, session_lifetime)


@router.get('/api/account/config')
def account_config(request: Request):
    ready = enabled()
    testing = ready and is_tester(request)
    return private(JSONResponse({'enabled':ready, 'testing':testing, 'publicProviders':oauth_providers() if ready else [],
                                 'providers':[p for p in providers if ready and permitted(request, p)]}))


@router.post('/api/account/test-access')
def unlock_test(request: Request):
    require_origin(request)
    require_enabled()
    key = tester_key()
    candidate = request.headers.get('x-trackbattle-test-key', '').encode()
    if not key or not hmac.compare_digest(key, candidate):
        raise HTTPException(403, 'Закрытая проверка недоступна или ключ неверен.')
    response = private(JSONResponse({'ok':True}))
    cookie(response, tester_cookie, pack(key, 'tester', True, 3600), 3600)
    return response


@router.post('/api/account/oauth/{provider}')
def oauth(request: Request, provider: str, link: bool = False):
    require_origin(request)
    require_enabled()
    if not permitted(request, provider):
        raise HTTPException(404, 'Этот способ входа ещё не подтверждён.')
    if provider=='custom:yandex':
        require_yandex_setup()
    verifier = secrets.token_urlsafe(48)
    challenge = pkce_challenge(verifier)
    if provider in ('spotify', 'custom:yandex') and auth_request('GET', '/settings').get('mailer_autoconfirm') is not False:
        raise HTTPException(503, 'Включи Confirm email в Supabase перед проверкой этого способа входа.')
    auth_url, _ = config()
    params = {'provider':provider,'redirect_to':origin()+'/auth/callback',
              'code_challenge':challenge,'code_challenge_method':'s256'}
    expected = ''
    if link:
        expected = user(request)['id']
        if request.headers.get('x-expected-account')!=expected:
            raise HTTPException(403,'Сессия изменилась.')
        result = auth_request('GET', '/user/identities/authorize', token=request.cookies[access_cookie],
                              params={**params,'skip_http_redirect':'true'})
        target = result.get('url', '')
        destination = urlsplit(target)
        hosts = {'google':{'accounts.google.com'}, 'spotify':{'accounts.spotify.com'},
                 'custom:yandex':{'oauth.yandex.ru','oauth.yandex.com'}}
        if destination.scheme != 'https' or destination.hostname not in hosts[provider] or destination.username:
            raise HTTPException(503, 'Supabase не вернул адрес привязки.')
    else:
        target = auth_url + '/auth/v1/authorize?' + urlencode(params)
    response = private(JSONResponse({'url':target}))
    flow = {'verifier':verifier, 'provider':provider, 'account':expected,
            'sid':admission(request)['sid'] if link else None}
    cookie(response, flow_cookie, pack(signing_key(), 'pkce', flow, 600), 600)
    return response


@router.get('/auth/callback', include_in_schema=False)
def callback(request: Request, code: str = ''):
    flow = request.cookies.get(flow_cookie,'')
    response = private(RedirectResponse('/#account?auth=failed', status_code=303))
    clear(response, flow_cookie)
    if not enabled() or not flow or not code or len(code)>2048:
        return response
    flow = unpack(signing_key(), 'pkce', flow)
    if not flow or not permitted(request, flow['provider']):
        return response
    verifier, expected = flow['verifier'], flow['account']
    try:
        if expected:
            grant = admission(request)
            if grant['user'] != expected or grant['sid'] != flow['sid']:
                return response
        if not issued_provider(code, flow['provider'], pkce_challenge(verifier)):
            return response
        session = auth_request('POST', '/token?grant_type=pkce', json={'auth_code':code,'code_verifier':verifier})
        if expected:
            if session.get('user',{}).get('id')!=expected:
                return response
            linked = auth_request('GET', '/user', token=session['access_token'])
            if linked.get('id')!=expected or not any(identity.get('provider')==flow['provider']
                                                     for identity in linked.get('identities',[])):
                return response
        session_cookies(response, session, flow['provider'])
        response.headers['Location']='/#account?auth=ok'
    except (HTTPException, KeyError, ValueError, psycopg.Error):
        pass
    return response


@router.get('/api/auth/yandex/userinfo', include_in_schema=False)
def yandex_userinfo(request: Request):
    client_id = os.getenv('YANDEX_AUTH_CLIENT_ID', '').strip()
    if not client_id:
        raise HTTPException(503, 'Для Яндекс ID укажи YANDEX_AUTH_CLIENT_ID в Render.')
    scheme, _, token = request.headers.get('authorization', '').partition(' ')
    if scheme.lower() != 'bearer' or not re.fullmatch(r'[A-Za-z0-9._~-]{1,2048}', token):
        raise HTTPException(401, 'Требуется токен Яндекс ID.')
    try:
        result = requests.get('https://login.yandex.ru/info', params={'format':'json'},
                              headers={'Authorization':'OAuth ' + token}, timeout=(4, 8), allow_redirects=False)
        if result.status_code in (401, 403):
            raise HTTPException(401, 'Яндекс ID отклонил токен.')
        if result.status_code != 200:
            raise HTTPException(503, 'Профиль Яндекс ID временно недоступен.')
        data = result.json()
    except (requests.RequestException, ValueError) as error:
        raise HTTPException(503, 'Профиль Яндекс ID временно недоступен.') from error
    if not isinstance(data, dict) or data.get('client_id') != client_id:
        raise HTTPException(401, 'Токен выдан другому приложению.')
    subject = str(data.get('id', ''))
    email = data.get('default_email')
    if not re.fullmatch(r'[0-9]{1,32}', subject) or not isinstance(email,str) or not re.fullmatch(r'[^@\s]+@[^@\s]+', email):
        raise HTTPException(422, 'Нужны идентификатор Яндекс ID и основной email.')
    return private(JSONResponse({'sub':subject, 'email':email, 'email_verified':False,
                                 'name':data.get('display_name') or data.get('real_name') or ''}))


@router.post('/api/account/refresh')
def refresh(request: Request):
    require_origin(request)
    require_enabled()
    token = request.cookies.get(refresh_cookie)
    if not token:
        raise HTTPException(401, 'Сессия истекла.')
    grant = admission(request)
    session = auth_request('POST', '/token?grant_type=refresh_token', json={'refresh_token':token})
    if token_ids(session.get('access_token')) != (grant['user'], grant['sid']):
        raise HTTPException(401, 'Сессия изменилась.')
    response = private(JSONResponse({'ok':True}))
    session_cookies(response, session, grant['provider'])
    return response


@router.post('/api/account/logout')
def logout(request: Request):
    require_origin(request)
    token = request.cookies.get(access_cookie)
    raw = request.cookies.get(grant_cookie)
    grant = unpack(signing_key(), 'session', raw) if enabled() and raw else None
    if grant and request.headers.get('x-expected-account') != grant['user']:
        raise HTTPException(403, 'Сессия изменилась.')
    if enabled():
        revoked = False
        if token:
            try:
                auth_request('POST', '/logout?scope=local', token=token)
                revoked = True
            except HTTPException as error:
                if error.status_code != 401:
                    raise
        if not revoked and request.cookies.get(refresh_cookie):
            try:
                session = auth_request('POST', '/token?grant_type=refresh_token',
                                       json={'refresh_token':request.cookies[refresh_cookie]})
                auth_request('POST', '/logout?scope=local', token=session['access_token'])
            except HTTPException as error:
                if error.status_code != 401:
                    raise
    response = private(JSONResponse({'ok':True}))
    for name in (access_cookie,refresh_cookie,flow_cookie,grant_cookie):
        clear(response,name)
    return response


def https_image(value):
    return value if isinstance(value,str) and value.startswith('https://') else ''


def identity_profiles(profile):
    identities=[]
    for item in profile.get('identities') or []:
        provider=item.get('provider')
        if provider not in providers:
            continue
        data=item.get('identity_data') or {}
        profile_url=''
        subject=data.get('sub') or data.get('provider_id')
        if provider=='spotify' and isinstance(subject,str) and re.fullmatch(r'[A-Za-z0-9._-]{1,128}',subject):
            profile_url='https://open.spotify.com/user/'+subject
        identities.append({'id':item.get('identity_id'), 'provider':provider,
                           'name':data.get('full_name') or data.get('name') or data.get('preferred_username') or '',
                           'photo':https_image(data.get('picture')) or https_image(data.get('avatar_url')),
                           'email':data.get('email') or '', 'profileUrl':profile_url})
    return identities


def account_response(profile, row):
    meta = profile.get('user_metadata') or {}
    identities=identity_profiles(profile)
    photo=https_image(meta.get('avatar_url')) or https_image(meta.get('picture'))
    return {'syncProtocol':2,'id':profile['id'],'catalogModerator':profile['id'] in os.getenv('CATALOG_MODERATOR_IDS','').split(','),'nickname':meta.get('full_name') or meta.get('name') or '',
            'avatar':photo or next((i['photo'] for i in identities if i['photo']), ''),
            'identities':[i['provider'] for i in identities], 'identityProfiles':identities,
            'revision':row['revision'] if row else 0,'data':row['data'] if row else {}}


@router.delete('/api/account/identities/{identity_id}')
def unlink(request: Request, identity_id: UUID):
    require_origin(request)
    grant=admission(request)
    if request.headers.get('x-expected-account')!=grant['user'] or request.headers.get('x-confirm-unlink')!='unlink':
        raise HTTPException(403,'Подтверди отвязку в своём кабинете.')
    with connect() as db:
        # Serialize removals from different devices without locking rows managed by GoTrue.
        db.execute('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))',(grant['user'],))
        profile=user(request)
        identities=identity_profiles(profile)
        target=next((i for i in identities if i['id']==str(identity_id)),None)
        if not target:
            raise HTTPException(404,'Способ входа уже отключён.')
        remaining=[i for i in identities if i['id']!=str(identity_id) and i['provider'] in oauth_providers()]
        if not remaining:
            raise HTTPException(409,'Сначала привяжи другой публично доступный способ входа.')
        if grant['provider'] not in {i['provider'] for i in remaining}:
            raise HTTPException(409,'Сначала войди через публичный способ, который хочешь оставить.')
        token=request.cookies[access_cookie]
        segment=token.split('.')[1]
        claims=json.loads(base64.urlsafe_b64decode(segment+'='*(-len(segment)%4)))
        if not any(a.get('method')=='oauth' and isinstance(a.get('timestamp'),(int,float))
                   and time.time()-600 <= a['timestamp']<=time.time()+30 for a in claims.get('amr',[])):
            raise HTTPException(409,'Для отвязки войди заново через способ, который хочешь оставить.')
        auth_request('DELETE','/user/identities/'+str(identity_id),token=token)
    return private(JSONResponse({'ok':True}))


def sync_profile(profile, revision):
    metadata = account_response(profile, {'revision': revision, 'data': {}})
    metadata.pop('data')
    return metadata


@router.get('/api/account')
def read_account(request: Request, since: int | None = None, delta: bool = False):
    profile = user(request)
    with connect() as connection:
        if since is not None:
            current=connection.execute('SELECT revision FROM accounts WHERE user_id=?',(profile['id'],)).fetchone()
            if current and current['revision']==since:
                return private(JSONResponse({**sync_profile(profile,since),'unchanged':True}))
            if delta and current and current['revision']==since+1:
                recent=connection.execute('SELECT revision,last_change FROM accounts WHERE user_id=?',(profile['id'],)).fetchone()
                change=recent['last_change'] if recent else None
                if change and change['from']==since and recent['revision']==since+1:
                    return private(JSONResponse({**sync_profile(profile,since+1),'changes':change['changes']}))
        row=connection.execute('SELECT revision,data FROM accounts WHERE user_id=?',(profile['id'],)).fetchone()
        if not row or not row['data'].get('tb-token'):
            # Both devices must receive the same organizer capability on their first read.
            connection.execute("""INSERT INTO accounts(user_id,data) VALUES(?,jsonb_build_object('tb-token',CAST(? AS text)))
                ON CONFLICT(user_id) DO UPDATE SET data=accounts.data || EXCLUDED.data,revision=accounts.revision+1
                WHERE accounts.data->>'tb-token' IS NULL""", (profile['id'],secrets.token_urlsafe(32)))
            row=connection.execute('SELECT revision,data FROM accounts WHERE user_id=?',(profile['id'],)).fetchone()
    return private(JSONResponse(account_response(profile,row)))


async def json_body(request):
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data)>max_bytes:
            raise HTTPException(413,'Объём сохранений превышает допустимый.')
    if request.headers.get('content-encoding','identity')!='identity':
        if request.method!='PATCH' or request.headers.get('content-encoding')!='gzip':
            raise HTTPException(415,'Неизвестный формат сжатия.')
        import zlib
        try:
            decoder=zlib.decompressobj(31)
            data=decoder.decompress(data,64*1024*1024+1)
            if len(data)>64*1024*1024:raise HTTPException(413,'Изменение слишком большое.')
            if not decoder.eof or decoder.unused_data:raise ValueError()
        except (ValueError,zlib.error) as error:
            raise HTTPException(422,'Повреждённый архив.') from error
    try:
        return json.loads(data)
    except (ValueError, RecursionError) as error:
        raise HTTPException(422,'Некорректные данные.') from error


def apply_changes(data, operations):
    if not isinstance(operations,list) or len(operations)>100_000:
        raise ValueError()
    for entry in operations:
        op,path,*args=entry
        if not isinstance(path,list) or not 1<=len(path)<=50 or path[0] not in keys or path[0]=='tb-token':
            raise ValueError()
        parent=data
        for part in path[:-1]:
            if isinstance(parent,list) and (type(part) is not int or part<0):
                raise ValueError()
            parent=parent[part]
        key=path[-1]
        if isinstance(parent,list) and (type(key) is not int or key<0):
            raise ValueError()
        if op=='set' and len(args)==1:
            parent[key]=args[0]
        elif op=='delete' and not args:
            del parent[key]
        elif op=='splice' and len(args)==3:
            at,count,items=args
            target=parent[key]
            if not isinstance(target,list) or not isinstance(items,list) or type(at) is not int or type(count) is not int or not 0<=at<=len(target) or not 0<=count<=len(target)-at:
                raise ValueError()
            target[at:at+count]=items
        elif op=='order' and len(args)==1 and isinstance(parent[key],list) and isinstance(args[0],list):
            order=args[0]
            if len(order)!=len(set(order)):raise ValueError()
            existing={row['id']:row for row in parent[key]}
            parent[key]=[existing.get(i,{'id':i}) for i in order]
        else:
            raise ValueError()
    for key,value in data.items():
        expected=dict if key in ('profile','tb-builder','tb-ui-settings') else str if key=='tb-token' else list
        if not isinstance(value,expected):raise ValueError()


@router.patch('/api/account')
async def patch_account(request: Request):
    require_origin(request)
    profile=await run_in_threadpool(user,request)
    body=await json_body(request)
    if not isinstance(body,dict) or body.get('account')!=profile['id']:
        raise HTTPException(403,'Сессия изменилась.')
    if type(body.get('revision')) is not int:
        raise HTTPException(422,'Некорректная версия.')
    def commit():
        with connect() as db:
            row=db.execute('SELECT revision,data FROM accounts WHERE user_id=? FOR UPDATE',(profile['id'],)).fetchone()
            if not row or row['revision']!=body['revision']:
                return private(JSONResponse(account_response(profile,row),status_code=409))
            try:
                apply_changes(row['data'],body['changes'])
                payload=json.dumps(row['data'],ensure_ascii=False,allow_nan=False)
                change=json.dumps({'from':row['revision'],'changes':body['changes']},ensure_ascii=False)
                db.execute('UPDATE accounts SET data=CAST(? AS jsonb),last_change=CAST(? AS jsonb),revision=revision+1 WHERE user_id=?',
                           (payload,change if len(change.encode())<=1024*1024 else None,profile['id']))
            except (KeyError,IndexError,TypeError,ValueError,RecursionError,psycopg.DataError) as error:
                raise HTTPException(422,'Не удалось применить изменения аккаунта.') from error
            return private(JSONResponse({'id':profile['id'],'revision':row['revision']+1,'accepted':True}))
    return await run_in_threadpool(commit)


@router.put('/api/account')
async def write_account(request: Request):
    require_origin(request)
    profile = await run_in_threadpool(user, request)
    body = await json_body(request)
    if not isinstance(body,dict) or type(body.get('revision')) is not int or body['revision'] < 0:
        raise HTTPException(422,'Некорректная версия сохранения.')
    data = body.get('data')
    if not isinstance(data,dict) or set(data)-keys:
        raise HTTPException(422,'Некорректный формат сохранений.')
    capability=data.get('tb-token')
    if capability is not None and (not isinstance(capability,str) or not 24<=len(capability)<=128):
        raise HTTPException(422,'Некорректный ключ турниров.')
    for name in ('tb-saved','tb-community-history','tb-community','tb-history-removed','tb-track-collections','tb-artist-matches','tb-music-references','tb-artist-library','tb-presets'):
        if name in data and not isinstance(data[name], list):
            raise HTTPException(422,'Некорректный список сохранений.')
    for name in ('profile','tb-builder','tb-ui-settings'):
        if name in data and not isinstance(data[name], dict):
            raise HTTPException(422,'Некорректный формат настроек.')
    try:
        payload = json.dumps(data, ensure_ascii=False, allow_nan=False)
        payload.encode('utf-8')
    except (ValueError, RecursionError) as error:
        raise HTTPException(422,'Некорректные данные.') from error
    if len(payload.encode())>max_bytes:
        raise HTTPException(413,'Объём сохранений превышает допустимый.')
    try:
        return await run_in_threadpool(update_account,profile,body.get('account'),body['revision'],payload)
    except psycopg.DataError as error:
        raise HTTPException(422, 'PostgreSQL не поддерживает один из символов или чисел в сохранении.') from error


def update_account(profile, expected, revision, payload):
    if expected!=profile['id']:
        raise HTTPException(403,'Сессия изменилась. Перезагрузи страницу.')
    with connect() as connection:
        connection.execute("INSERT INTO accounts(user_id,data) VALUES(?,jsonb_build_object('tb-token',CAST(? AS text))) "
                           "ON CONFLICT DO NOTHING", (profile['id'],secrets.token_urlsafe(32)))
        row=connection.execute('''UPDATE accounts SET data=
            (CASE WHEN data->'tb-music-references' IS NOT NULL THEN jsonb_build_object('tb-music-references',data->'tb-music-references') ELSE '{}'::jsonb END)
            || (CASE WHEN data->'tb-artist-matches' IS NOT NULL THEN jsonb_build_object('tb-artist-matches',data->'tb-artist-matches') ELSE '{}'::jsonb END)
            || (CASE WHEN data->'tb-track-collections' IS NOT NULL THEN jsonb_build_object('tb-track-collections',data->'tb-track-collections') ELSE '{}'::jsonb END)
            || CAST(? AS jsonb) ||
            CASE WHEN data->'tb-token' IS NOT NULL THEN jsonb_build_object('tb-token',data->'tb-token') ELSE '{}'::jsonb END,
            revision=revision+1
            WHERE user_id=? AND revision=? RETURNING revision,data''',(payload,profile['id'],revision)).fetchone()
        if row:
            return private(JSONResponse(account_response(profile,row)))
        row=connection.execute('SELECT revision,data FROM accounts WHERE user_id=?',(profile['id'],)).fetchone()
        return private(JSONResponse(account_response(profile,row),status_code=409))


@router.delete('/api/account')
def delete_account(request: Request):
    require_origin(request)
    if request.headers.get('x-confirm-delete')!='delete':
        raise HTTPException(422,'Подтверди удаление аккаунта.')
    profile = user(request)
    if request.headers.get('x-expected-account')!=profile['id']:
        raise HTTPException(403,'Сессия изменилась.')
    with connect() as connection:
        row=connection.execute('SELECT data FROM accounts WHERE user_id=? FOR UPDATE',(profile['id'],)).fetchone()
        capability=(row['data'].get('tb-token') if row else None)
        if isinstance(capability,str) and len(capability)>=24:
            key=hashlib.sha256(capability.encode()).hexdigest()
            connection.execute('DELETE FROM votes WHERE voter=?',(key,))
            connection.execute('DELETE FROM battles WHERE owner=?',(key,))
        connection.execute("UPDATE ai_audit SET actor='' WHERE actor=?",(profile['id'],))
        connection.execute("UPDATE ai_proposals SET actor='' WHERE actor=?",(profile['id'],))
        connection.execute("UPDATE music_corrections SET author='' WHERE author=?",(profile['id'],))
        connection.execute('DELETE FROM auth.users WHERE id=?',(profile['id'],))
    response=private(JSONResponse({'ok':True}))
    for name in (access_cookie,refresh_cookie,flow_cookie,grant_cookie):
        clear(response,name)
    return response


@router.post('/api/account/claim')
async def claim_guest(request: Request):
    require_origin(request)
    profile = await run_in_threadpool(user, request)
    body = await json_body(request)
    token=body.get('token') if isinstance(body,dict) else None
    if not isinstance(token,str) or not 24<=len(token)<=128:
        raise HTTPException(422,'Некорректный ключ гостя.')
    return await run_in_threadpool(transfer_community,profile,body.get('account'),token)


def transfer_community(profile, expected, token):
    if expected!=profile['id']:
        raise HTTPException(403,'Сессия изменилась.')
    with connect() as connection:
        row=connection.execute('SELECT data FROM accounts WHERE user_id=? FOR UPDATE',(profile['id'],)).fetchone()
        target=row['data'].get('tb-token') if row else None
        if not isinstance(target,str) or not 24<=len(target)<=128:
            raise HTTPException(409,'Сначала синхронизируй аккаунт.')
        if token!=target:
            old=hashlib.sha256(token.encode()).hexdigest()
            new=hashlib.sha256(target.encode()).hexdigest()
            connection.execute('UPDATE battles SET owner=? WHERE owner=?',(new,old))
            connection.execute('''INSERT INTO votes(battle,match,voter,score)
                SELECT battle,match,?,score FROM votes WHERE voter=? ON CONFLICT DO NOTHING''',(new,old))
            connection.execute('DELETE FROM votes WHERE voter=?',(old,))
    return private(JSONResponse({'ok':True}))
