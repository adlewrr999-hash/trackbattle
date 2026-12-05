"""Supabase Auth and private revisioned account snapshots."""

import base64
import hashlib
import json
import os
import secrets
from urllib.parse import urlencode, urlsplit
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse
import requests

from storage import DATABASE_URL, connect

router = APIRouter()
providers = ('google', 'spotify', 'custom:yandex')
keys = frozenset({
    'tb-saved', 'tb-community-history', 'tb-community', 'tb-history-removed',
    'tb-artist-library', 'tb-presets', 'tb-ui-settings', 'tb-builder', 'tb-token', 'profile',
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
    profile = auth_request('GET', '/user', token=token)
    try:
        UUID(profile['id'])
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


def session_cookies(response, session):
    cookie(response, access_cookie, session['access_token'], min(int(session.get('expires_in', 3600)), 3600))
    cookie(response, refresh_cookie, session['refresh_token'], 30 * 24 * 3600)


@router.get('/api/account/config')
def account_config():
    return private(JSONResponse({'enabled':enabled(),'providers':oauth_providers() if enabled() else []}))


@router.post('/api/account/oauth/{provider}')
def oauth(request: Request, provider: str, link: bool = False):
    require_origin(request)
    require_enabled()
    if provider not in oauth_providers():
        raise HTTPException(404, 'Этот способ входа ещё не подтверждён.')
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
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
        if destination.scheme != 'https' or not destination.hostname or destination.username:
            raise HTTPException(503, 'Supabase не вернул адрес привязки.')
    else:
        target = auth_url + '/auth/v1/authorize?' + urlencode(params)
    response = private(JSONResponse({'url':target}))
    cookie(response, flow_cookie, verifier + '.' + expected, 600)
    return response


@router.get('/auth/callback', include_in_schema=False)
def callback(request: Request, code: str = ''):
    flow = request.cookies.get(flow_cookie,'')
    response = private(RedirectResponse('/#account?auth=failed', status_code=303))
    clear(response, flow_cookie)
    if not enabled() or not flow or not code or len(code)>2048:
        return response
    verifier, _, expected = flow.partition('.')
    try:
        session = auth_request('POST', '/token?grant_type=pkce', json={'auth_code':code,'code_verifier':verifier})
        if expected and session.get('user',{}).get('id')!=expected:
            return response
        session_cookies(response, session)
        response.headers['Location']='/#account?auth=ok'
    except (HTTPException, KeyError, ValueError):
        pass
    return response


@router.post('/api/account/refresh')
def refresh(request: Request):
    require_origin(request)
    require_enabled()
    token = request.cookies.get(refresh_cookie)
    if not token:
        raise HTTPException(401, 'Сессия истекла.')
    session = auth_request('POST', '/token?grant_type=refresh_token', json={'refresh_token':token})
    response = private(JSONResponse({'ok':True}))
    session_cookies(response,session)
    return response


@router.post('/api/account/logout')
def logout(request: Request):
    require_origin(request)
    token = request.cookies.get(access_cookie)
    if token and enabled():
        try:
            auth_request('POST','/logout?scope=local',token=token)
        except HTTPException as error:
            if error.status_code!=401:
                raise
    response = private(JSONResponse({'ok':True}))
    for name in (access_cookie,refresh_cookie,flow_cookie):
        clear(response,name)
    return response


def account_response(profile, row):
    meta = profile.get('user_metadata') or {}
    return {'id':profile['id'],'nickname':meta.get('full_name') or meta.get('name') or '',
            'avatar':meta.get('avatar_url') or meta.get('picture') or '',
            'identities':[item.get('provider') for item in profile.get('identities',[]) if item.get('provider')],
            'revision':row['revision'] if row else 0,'data':row['data'] if row else {}}


@router.get('/api/account')
def read_account(request: Request):
    profile = user(request)
    with connect() as connection:
        row=connection.execute('SELECT revision,data FROM accounts WHERE user_id=?',(profile['id'],)).fetchone()
    return private(JSONResponse(account_response(profile,row)))


async def json_body(request):
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data)>max_bytes:
            raise HTTPException(413,'Объём сохранений превышает допустимый.')
    try:
        return json.loads(data)
    except (ValueError, RecursionError) as error:
        raise HTTPException(422,'Некорректные данные.') from error


@router.put('/api/account')
async def write_account(request: Request):
    require_origin(request)
    body = await json_body(request)
    if not isinstance(body,dict) or type(body.get('revision')) is not int or body['revision'] < 0:
        raise HTTPException(422,'Некорректная версия сохранения.')
    data = body.get('data')
    if not isinstance(data,dict) or set(data)-keys:
        raise HTTPException(422,'Некорректный формат сохранений.')
    capability=data.get('tb-token')
    if capability is not None and (not isinstance(capability,str) or not 24<=len(capability)<=128):
        raise HTTPException(422,'Некорректный ключ турниров.')
    payload = json.dumps(data,ensure_ascii=False)
    if len(payload.encode())>max_bytes:
        raise HTTPException(413,'Объём сохранений превышает допустимый.')
    from starlette.concurrency import run_in_threadpool
    return await run_in_threadpool(update_account,request,body.get('account'),body['revision'],payload)


def update_account(request, expected, revision, payload):
    profile = user(request)
    if expected!=profile['id']:
        raise HTTPException(403,'Сессия изменилась. Перезагрузи страницу.')
    with connect() as connection:
        connection.execute('INSERT INTO accounts(user_id) VALUES(?) ON CONFLICT DO NOTHING',(profile['id'],))
        row=connection.execute('''UPDATE accounts SET data=CAST(? AS jsonb) ||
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
        connection.execute('DELETE FROM auth.users WHERE id=?',(profile['id'],))
    response=private(JSONResponse({'ok':True}))
    for name in (access_cookie,refresh_cookie,flow_cookie):
        clear(response,name)
    return response


@router.post('/api/account/claim')
async def claim_guest(request: Request):
    require_origin(request)
    body = await json_body(request)
    token=body.get('token') if isinstance(body,dict) else None
    if not isinstance(token,str) or not 24<=len(token)<=128:
        raise HTTPException(422,'Некорректный ключ гостя.')
    from starlette.concurrency import run_in_threadpool
    return await run_in_threadpool(transfer_community,request,body.get('account'),token)


def transfer_community(request, expected, token):
    profile=user(request)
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
