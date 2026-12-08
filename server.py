"""Local-first TrackBattle API. Only permitted MusicBrainz metadata; no streaming."""
from pathlib import Path
import os, time, uuid, json, secrets, hashlib, random, re
from catalog import mb, recording
from genius_catalog import artist_tracks, search_artists, song_links
from yandex_music import collection_artists
from urllib.parse import urljoin, urlsplit
import requests
import networkx as nx
import extra_catalog
from fastapi import FastAPI, HTTPException, Header, Query
from fastapi.responses import HTMLResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from typing import Literal, Optional
ROOT=Path(__file__).parent
from storage import DATABASE_URL, connect, initialize
from accounts import router as accounts_router
app=FastAPI(title='TrackBattle',version='0.1.0')
from music_sources import router as catalog_router
app.include_router(accounts_router)
app.include_router(catalog_router)
from trackbattle_ai.lab import public as ai_public, router as ai_lab
app.include_router(ai_public)
app.include_router(ai_lab)
@app.get('/api/health')
def health():return {'ok':True,'provider':'MusicBrainz'}
class CollectionLink(BaseModel):
    url: str = Field(max_length=1000)


@app.post('/api/yandex/artists')
def import_yandex(body: CollectionLink):
    return {'artists': collection_artists(body.url)}


@app.post('/api/spotify/artists')
def import_spotify(body: CollectionLink):
    try:
        parts = urlsplit(body.url)
        match = re.fullmatch(r'/(?:intl-[a-zA-Z-]+/)?artist/([A-Za-z0-9]{22})/?', parts.path)
        valid = parts.scheme == 'https' and parts.netloc.lower() == 'open.spotify.com' and match
    except ValueError:
        valid = False
    if not valid:
        raise HTTPException(422, 'Вставь прямую ссылку на артиста в Spotify.')
    artist_id = match[1]
    url = f'https://open.spotify.com/artist/{artist_id}'
    if extra_catalog.configured('spotify'):
        try:
            artist = extra_catalog.spotify('artists/' + artist_id, {})
            if artist.get('name'):
                return {'artists': [{'id': artist_id, 'name': artist['name']}]}
        except HTTPException:
            pass
    metadata = extra_catalog.json_request('https://open.spotify.com/oembed', params={'url': url})
    title = metadata.get('title')
    if not isinstance(title, str) or not title.strip():
        raise HTTPException(503, 'Spotify не показал имя артиста.')
    return {'artists': [{'id': artist_id, 'name': title.strip()}]}


@app.get('/api/recordings/{recording_id}/links')
def recording_links(recording_id: uuid.UUID):
    data = mb(f'recording/{recording_id}', {'inc': 'url-rels'})
    return {'urls': [item['url']['resource'] for item in data.get('relations', [])
                     if item.get('url', {}).get('resource')]}


@app.get('/api/yandex/artists/{artist_id}/tracks')
def yandex_tracks(
    artist_id: str, offset: int = Query(0, ge=0), name: str = Query('', max_length=150)
):
    raise HTTPException(503, 'Каталог Яндекс Музыки ожидает партнёрского доступа.')


@app.get('/api/genius/songs/{song_id}/links')
def genius_song_links(song_id: int):
    if song_id <= 0:
        raise HTTPException(422, 'Некорректный идентификатор Genius.')
    return {'urls': song_links(song_id)}


IMAGE_TYPES = {'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'}


def cover_host(url):
    try:
        parts = urlsplit(url)
        if parts.scheme == 'https' and parts.netloc == parts.hostname:
            return parts.hostname
    except ValueError:
        pass
    return None


@app.get('/api/cover')
def cover_image(url: str = Query(max_length=1000)):
    # Only the catalog CDNs may be requested, including Archive redirects.
    origin = cover_host(url)
    if origin not in {'images.genius.com', 'coverartarchive.org'} and not re.fullmatch(r'is[1-5]\.mzstatic\.com', origin or ''):
        raise HTTPException(422, 'Неизвестный источник обложки.')
    try:
        for _ in range(3):
            with requests.get(url, allow_redirects=False, stream=True, timeout=(3, 5)) as image:
                if image.is_redirect:
                    url = urljoin(url, image.headers['Location'])
                    host = cover_host(url)
                    if host == origin or (origin == 'coverartarchive.org' and host and
                                          (host == 'archive.org' or host.endswith('.archive.org'))):
                        continue
                    break
                content_type = image.headers.get('Content-Type', '').split(';', 1)[0].lower()
                if image.status_code != 200 or content_type not in IMAGE_TYPES:
                    break
                content = bytearray()
                for chunk in image.iter_content(chunk_size=16384):
                    content.extend(chunk)
                    if len(content) > 2_000_000:
                        raise HTTPException(502, 'Обложка слишком большая.')
                return Response(bytes(content), media_type=content_type,
                                headers={'Cache-Control': 'public, max-age=86400',
                                         'X-Content-Type-Options': 'nosniff'})
    except requests.RequestException:
        pass
    raise HTTPException(502, 'Обложка недоступна.')


@app.get('/api/genius/search')
def genius_search(q: str = Query(min_length=1, max_length=150)):
    return search_artists(q.strip())


@app.get('/api/genius/artists/{artist_id}/tracks')
def genius_tracks(artist_id: int, page: int = Query(1, ge=1, le=10000)):
    if artist_id <= 0:
        raise HTTPException(422, 'Некорректный идентификатор Genius.')
    return artist_tracks(artist_id, page)


@app.get('/api/yandex/search')
def yandex_search(q: str = Query(min_length=1, max_length=150)):
    raise HTTPException(503, 'Каталог Яндекс Музыки ожидает партнёрского доступа.')


@app.get('/api/artists')
def artists(q:str=Query(min_length=1,max_length=150),offset:int=Query(0,ge=0,le=10000)):
    q = q.strip()
    if not q:
        return {'total': 0, 'artists': []}
    # Quote literal terms to prevent accidental Lucene syntax.
    term=q.replace('\\','\\\\').replace('"','\\"')
    d=mb('artist',{'query':f'artist:"{term}" OR alias:"{term}"','limit':25,'offset':offset})
    return {'total':d.get('count',0),'artists':[{'id':a['id'],'name':a['name'],'source':'MusicBrainz','detail':' · '.join(str(x) for x in [a.get('disambiguation'),a.get('type'),a.get('country'),a.get('life-span',{}).get('begin')] if x)} for a in d.get('artists',[])]}


@app.get('/api/discovery/providers')
def discovery_providers():
    return {'providers': {provider: extra_catalog.configured(provider) for provider in extra_catalog.PROVIDERS}}


@app.get('/api/discovery/{provider}/artists')
def discovery_artists(provider: Literal['apple', 'spotify', 'youtube', 'vk', 'soundcloud'],
                      q: str = Query(min_length=1, max_length=150)):
    if not extra_catalog.configured(provider):
        return {'artists': [], 'configured': False}
    return {'artists': extra_catalog.search(provider, q.strip()), 'configured': True}


@app.get('/api/discovery/{provider}/tracks')
def discovery_tracks(provider: Literal['apple', 'spotify', 'youtube', 'vk', 'soundcloud'],
                     key: str = Query(min_length=1, max_length=180),
                     name: str = Query(min_length=1, max_length=150),
                     offset: int = Query(0, ge=0, le=1000)):
    if not extra_catalog.configured(provider):
        raise HTTPException(503, 'Источник не настроен.')
    id_pattern = r'(?:soundcloud:users:)?[0-9]+' if provider == 'soundcloud' else r'[A-Za-z0-9_-]+'
    if provider != 'vk' and not re.fullmatch(id_pattern, key):
        raise HTTPException(422, 'Некорректный идентификатор артиста.')
    return extra_catalog.tracks(provider, key, name, offset)


@app.get('/api/discovery/youtube/video')
def youtube_video(artist: str = Query(min_length=1, max_length=500),
                  title: str = Query(min_length=1, max_length=500)):
    if not extra_catalog.configured('youtube'):
        return {'urls': [], 'configured': False}
    return {'urls': extra_catalog.matching_videos(artist, title), 'configured': True}


@app.get('/api/discovery/soundcloud/audio')
def soundcloud_audio(artist: str = Query(min_length=1, max_length=500),
                     title: str = Query(min_length=1, max_length=500)):
    if not extra_catalog.configured('soundcloud'):
        return {'urls': [], 'configured': False}
    return {'urls': extra_catalog.soundcloud_matches(artist, title), 'configured': True}


def recording_page(query, offset):
    params = {'query': query, 'limit': 100, 'offset': offset}
    try:
        data = mb('recording', params)
    except HTTPException as error:
        if error.status_code != 503:
            raise
    else:
        if data.get('recordings') or offset >= data.get('count', 0):
            return data
        # Some empty pages contradict the total reported by the search index.
        smaller = mb('recording', {**params, 'limit': 25})
        return smaller if smaller.get('recordings') else data
    return mb('recording', {**params, 'limit': 25})


@app.get('/api/artists/{artist_id}/recent-releases')
def recent_releases(artist_id: uuid.UUID):
    data = mb('release-group', {
        'query': f'arid:{artist_id}', 'limit': 100, 'offset': 0,
    })
    groups = sorted(
        data.get('release-groups', []),
        key=lambda item: item.get('first-release-date') or '',
        reverse=True,
    )
    return {'releases': [
        {'id': item['id'], 'title': item['title'], 'date': item.get('first-release-date') or 'дата неизвестна'}
        for item in groups[:12]
    ]}


@app.get('/api/artists/{artist_id}/tracks')
def tracks(artist_id:uuid.UUID,offset:int=Query(0,ge=0,le=1000000)):
    aid = str(artist_id)
    data = recording_page('arid:' + aid, offset)
    return {
        'total': data.get('count', 0),
        'tracks': [recording(item, aid) for item in data.get('recordings', [])],
    }


@app.get('/api/artists/{artist_id}/archive')
def archive(artist_id:uuid.UUID,offset:int=Query(0,ge=0,le=1000000)):
    aid = str(artist_id)
    terms = ('demo', 'unreleased', 'snippet', 'alternate', 'exclusive', 'deleted')
    filters = ' OR '.join(f'{field}:{term}' for field in ('recording', 'comment') for term in terms)
    data = recording_page(f'arid:{aid} AND ({filters})', offset)
    candidates = []
    for item in data.get('recordings', []):
        track = recording(item, aid)
        label = f"{track['title']} {track['evidence']}".casefold()
        track['category'] = next((term for term in ('demo', 'snippet', 'alternate', 'exclusive')
                                  if term in label), 'unconfirmed')
        track['confidence'] = 'Кандидат: статус выпуска не проверен'
        candidates.append(track)
    return {
        'total': data.get('count', 0),
        'tracks': candidates,
        'notice': 'Кандидаты MusicBrainz по названию и комментарию. Статус выпуска не подтверждён.',
    }

initialize()

def token_hash(t):return hashlib.sha256(t.encode()).hexdigest()
def auth(t):
    if not t or len(t)<24 or len(t)>128:raise HTTPException(401,'Требуется ключ участника')
    return token_hash(t)
class Track(BaseModel):
    id:str=Field(min_length=1,max_length=150);title:str=Field(min_length=1,max_length=500);artist:str=Field(min_length=1,max_length=500);artistIds:list[str]=Field(max_length=100);sourceArtists:list[str]=Field(default_factory=list,max_length=100);date:str=Field('',max_length=40);album:str=Field('',max_length=500);category:str=Field('other',max_length=50);source:str=Field('',max_length=80);url:str=Field('',max_length=2000);evidence:str=Field('',max_length=1000)
    confidence: str = Field('', max_length=150)
    aliases: str = Field('', max_length=500)
    length: int | None = Field(default=None, ge=0)
    releaseIds: list[str] = Field(default_factory=list, max_length=100)
    sources: list[str] = Field(default_factory=list, max_length=12)
    urls: list[str] = Field(default_factory=list, max_length=30)
    coverUrl: str = Field('', max_length=1000)
    isCollaboration: bool = False
    replacementArtistId: str = Field('', max_length=150)
    entrantId: str = Field('', max_length=150)
    entrantName: str = Field('', max_length=500)
    artistPhoto: str = Field('', max_length=2000)
    isrcs: list[str] = Field(default_factory=list,max_length=100)
    providerArtistIds: list[str] = Field(default_factory=list,max_length=100)
    artistEntityIds: list[str] = Field(default_factory=list,max_length=100)
    artistServices: list[str] = Field(default_factory=list,max_length=12)
    strictCatalog: bool = False
    recordingIds: list[str] = Field(default_factory=list,max_length=100)
    catalogProvider: str = Field('',max_length=60)

class BattleIn(BaseModel):
    catalogMode: Literal['all','musicbrainz','genius','extended','spotify','yandex','legacy'] = 'legacy'
    name:str=Field(min_length=1,max_length=120);tracks:list[Track]=Field(min_length=2,max_length=1024);slots:int;adaptive:bool=True;public:bool=False;minimum:int=Field(1,ge=1,le=100000)
    reserves: list[Track] = Field(default_factory=list, max_length=9216)
    rotation: Literal['oldest', 'random'] | None = None


class Vote(BaseModel):
    score:int=Field(ge=0,le=100,strict=True);match:str=Field(max_length=30)
    ballot: int = Field(default=1, ge=1, le=2)
    revision: int = Field(default=0, ge=0)
class Close(BaseModel):
    match: str = Field(max_length=30)
    ballot: int = Field(default=1, ge=1, le=2)
    revision: int = Field(default=0, ge=0)

class ReplaceTrack(BaseModel):
    match: str = Field(max_length=30)
    side: Literal['a', 'b']
    revision: int = Field(default=0, ge=0)


def all_tracks(state):
    return [*state['tracks'], *state.get('substitutes', [])]


def date_bound(track, latest):
    date = re.fullmatch(r'(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?', track.get('date', ''))
    if not date:
        return ''
    return '-'.join((date[1], date[2] or ('12' if latest else '01'), date[3] or ('31' if latest else '01')))


def opening_choices(tracks):
    dated = [track for track in tracks if date_bound(track, False)]
    if not dated:
        return tracks
    latest_start = max(date_bound(track, False) for track in dated)
    return [track for track in dated if date_bound(track, True) < latest_start] or dated


def rotate_entrants(state, winners):
    rotation = state.get('rotation')
    if not rotation:
        return winners
    groups = {track['entrantId']: [track] for track in state['tracks']}
    for track in state.get('reserves', []):
        groups[track['entrantId']].append(track)
    known = {track['id'] for track in all_tracks(state)}
    played = {track_id for current_round in state['rounds']
              for track_id in [*current_round['byes'], *(
                  entry[side] for entry in current_round['matches'] for side in ('a', 'b')
              )]}
    rng = random.Random(state['seed'] + len(state['rounds']) * 1597334677)
    next_tracks = []
    for winner in winners:
        group = groups[winner['entrantId']]
        if rotation == 'oldest':
            previous_date = date_bound(winner, True)
            candidates = [track for track in group if previous_date and date_bound(track, False) > previous_date]
        else:
            others = [track for track in group if track['id'] != winner['id']]
            candidates = [track for track in others if track['id'] not in played] or others
        chosen = rng.choice(candidates) if candidates else winner
        if chosen['id'] not in known:
            state.setdefault('substitutes', []).append(chosen)
            known.add(chosen['id'])
        next_tracks.append(chosen)
    return next_tracks


def next_power(n):return 1<<(max(2,n)-1).bit_length()
def round_for(ts,cap,adaptive,seed,index):
    rng=random.Random(seed+index*2654435761);ts=list(ts);rng.shuffle(ts);n=len(ts);cap=min(cap,next_power(n));b=cap-n;pairs=[];byes=[]
    if adaptive:
        sets=[set(t['artistIds']) for t in ts];g=nx.Graph();g.add_nodes_from(range(cap));g.add_edges_from((i,j) for i in range(n) for j in range(i+1,cap) if j>=n or not sets[i]&sets[j]);matching=nx.max_weight_matching(g,maxcardinality=True);m={i:j for a,z in matching for i,j in [(a,z),(z,a)]}
        for d in range(n,cap):
            if d in m:continue
            i=next((k for k in range(n) if k not in m),None)
            if i is None:
                i=next(k for k in range(n) if m[k]<n);del m[m[i]]
            m[d]=i;m[i]=d
        left=[]
        for i in range(n):
            if i not in m:left.append(ts[i])
            elif m[i]>=n:byes.append(ts[i])
            elif i<m[i]:pairs.append([ts[i],ts[m[i]]])
        pairs.extend([left[i:i+2] for i in range(0,len(left),2)])
    else:byes=ts[:b];pairs=[ts[i:i+2] for i in range(b,n,2)]
    rng.shuffle(pairs)
    for p in pairs:
        if rng.random()<.5:p.reverse()
    return {'number':index+1,'capacity':cap,'byes':[t['id'] for t in byes],'internal':sum(bool(set(a['artistIds'])&set(z['artistIds'])) for a,z in pairs),'matches':[{'id':f'{index+1}-{i+1}','a':a['id'],'b':z['id'],'score':None} for i,(a,z) in enumerate(pairs)]}

def load(c,bid,lock=False):
    if lock and not DATABASE_URL:
        c.execute('BEGIN IMMEDIATE')
    suffix = ' FOR UPDATE' if lock and DATABASE_URL else ''
    r=c.execute('SELECT * FROM battles WHERE id=?' + suffix,(bid,)).fetchone()
    if not r:raise HTTPException(404,'Турнир не найден')
    return r,json.loads(r['state'])
def current(s):return next((m for m in s['rounds'][-1]['matches'] if m['score'] is None),None)
def view(c,r,s,token):
    t=token_hash(token) if token else '';m=current(s);v=None;count=0
    if m:
        count=c.execute('SELECT count(*) AS total FROM votes WHERE battle=? AND match=?',(s['id'],m['id'])).fetchone()['total']
        row=c.execute('SELECT score FROM votes WHERE battle=? AND match=? AND voter=?',(s['id'],m['id'],t)).fetchone();v=row['score'] if row else None
    visible = {key: value for key, value in s.items() if key != 'reserves'}
    return {**visible,'owner':secrets.compare_digest(t,r['owner']),'voteCount':count,'myVote':v}
@app.post('/api/community')
def new_battle(body:BattleIn,x_token:Optional[str]=Header(None)):
    owner=auth(x_token);ts=[t.model_dump() for t in body.tracks]
    if body.slots not in (4,8,16,32,64,128,256,512,1024) or len(ts)>body.slots or len({t['id'] for t in ts})!=len(ts):raise HTTPException(400,'Некорректная сетка')
    bid=secrets.token_urlsafe(16);seed=secrets.randbits(32);s={'catalogMode':body.catalogMode,'id':bid,'name':body.name,'tracks':ts,'slots':body.slots,'adaptive':body.adaptive,'seed':seed,'rounds':[round_for(ts,body.slots,body.adaptive,seed,0)],'champion':None,'minimum':body.minimum,'public':body.public,'community':True}
    used = {track['id'] for track in ts}
    reserves = {}
    for track in body.reserves:
        if track.id not in used:
            reserves.setdefault(track.id, track.model_dump())
    if body.rotation:
        entrants = {track['entrantId'] for track in ts}
        if '' in entrants or len(entrants) != len(ts) or any(
            track['entrantId'] not in entrants or not track['entrantName'] or
            track['entrantId'] not in track['artistIds']
            for track in [*ts, *reserves.values()]
        ):
            raise HTTPException(400, 'У каждого артиста должен быть свой список треков.')
        s['rotation'] = body.rotation
    if reserves:
        s['reserves'] = list(reserves.values())
    with connect() as c:c.execute('INSERT INTO battles(id,owner,state,public) VALUES(?,?,?,?)',(bid,owner,json.dumps(s,ensure_ascii=False),int(body.public)))
    return {'id':bid}
@app.get('/api/community')
def public_battles():
    order = 'created_at' if DATABASE_URL else 'rowid'
    with connect() as c:rows=c.execute(f'SELECT state FROM battles WHERE public=1 ORDER BY {order} DESC LIMIT 100').fetchall()
    return [{'id':s['id'],'name':s['name'],'count':len(s['tracks']),'artists':[{'artist':t['artist'],'artistPhoto':t.get('artistPhoto',''),'artistIds':t.get('artistIds',[])[:1],'artistServices':t.get('artistServices',[]),'strictCatalog':t.get('strictCatalog',False)} for t in s['tracks'][:4]],'finished':bool(s['champion'])} for s in map(lambda r:json.loads(r['state']),rows)]
@app.get('/api/community/{bid}')
def get_battle(bid:str,x_token:Optional[str]=Header(None)):
    with connect() as c:r,s=load(c,bid);return view(c,r,s,x_token)
@app.post('/api/community/{bid}/replace-track')
def replace_track(bid: str, body: ReplaceTrack, x_token: Optional[str] = Header(None)):
    organizer = auth(x_token)
    with connect() as connection:
        row, state = load(connection, bid, lock=True)
        if not secrets.compare_digest(organizer, row['owner']):
            raise HTTPException(403, 'Только организатор может заменить трек.')
        match = current(state)
        if not match or match['id'] != body.match or match.get('revision', 0) != body.revision:
            raise HTTPException(409, 'Матч изменился. Обновите страницу.')
        round_state = state['rounds'][-1]
        if not state.get('rotation') and round_state['number'] != 1:
            raise HTTPException(409, 'Замена доступна только в первом раунде.')
        votes = connection.execute(
            'SELECT 1 FROM votes WHERE battle=? AND match=? LIMIT 1', (bid, match['id'])
        ).fetchone()
        if votes or match.get('revote'):
            raise HTTPException(409, 'Трек можно заменить только до первого голоса.')

        tracks = {track['id']: track for track in all_tracks(state)}
        previous = tracks[match[body.side]]
        opponent = tracks[match['b' if body.side == 'a' else 'a']]
        artist = previous.get('replacementArtistId') or next(iter(previous.get('sourceArtists', [])), None)
        artist = artist or next(iter(previous['artistIds']), None)
        candidates = [
            track for track in state.get('reserves', [])
            if track['id'] not in tracks and (
                track['entrantId'] == previous['entrantId'] if state.get('rotation')
                else artist and artist in track['artistIds']
            )
        ]
        chronological = state.get('rotation') == 'oldest'
        if chronological and round_state['number'] > 1:
            previous_round = state['rounds'][-2]
            previous_ids = set(previous_round['byes'])
            previous_ids.update(entry[side] for entry in previous_round['matches'] for side in ('a', 'b'))
            played = next((tracks[track_id] for track_id in previous_ids
                           if tracks[track_id].get('entrantId') == previous['entrantId']), {})
            latest = date_bound(played, True)
            candidates = [track for track in candidates if latest and date_bound(track, False) > latest]
            if not candidates:
                raise HTTPException(409, 'В запасе нет трека новее того, который играл в прошлом раунде.')
        if not candidates:
            raise HTTPException(409, 'В загруженном каталоге нет свободных треков этого исполнителя для замены.')
        solo = [
            track for track in candidates
            if not track.get('isCollaboration') and len(set(track['artistIds'])) == 1
            and not re.search(r'\b(?:feat\.?|ft\.?|featuring)\s', track['title'] + ' ' + track['artist'], re.I)
        ]
        if chronological:
            choices = opening_choices(candidates) if round_state['number'] == 1 else candidates
        else:
            choices = solo or candidates
        replacement = {**secrets.choice(choices), 'replacementArtistId': artist}
        other_artists = set(opponent['artistIds'])
        round_state['internal'] += bool(other_artists.intersection(replacement['artistIds'])) - bool(other_artists.intersection(previous['artistIds']))
        round_state['replaced'] = True
        match[body.side] = replacement['id']
        match['revision'] = body.revision + 1
        state.setdefault('substitutes', []).append(replacement)
        connection.execute('UPDATE battles SET state=? WHERE id=?', (json.dumps(state, ensure_ascii=False), bid))
        return view(connection, row, state, x_token)


@app.post('/api/community/{bid}/vote')
def vote(bid:str,body:Vote,x_token:Optional[str]=Header(None)):
    voter=auth(x_token)
    with connect() as c:
        r,s=load(c,bid,lock=True);m=current(s)
        if not m or m['id'] != body.match or body.ballot != (2 if m.get('revote') else 1) or body.revision != m.get('revision', 0):
            raise HTTPException(409, 'Это голосование уже закрыто. Обновите матч.')
        c.execute('INSERT INTO votes VALUES(?,?,?,?) ON CONFLICT(battle,match,voter) DO UPDATE SET score=excluded.score',(bid,body.match,voter,body.score));return view(c,r,s,x_token)
@app.post('/api/community/{bid}/close')
def close(bid:str,body:Close,x_token:Optional[str]=Header(None)):
    owner=auth(x_token)
    with connect() as c:
        r,s=load(c,bid,lock=True)
        if not secrets.compare_digest(owner,r['owner']):raise HTTPException(403,'Только организатор')
        m=current(s)
        if not m or m['id'] != body.match or body.ballot != (2 if m.get('revote') else 1) or body.revision != m.get('revision', 0):
            raise HTTPException(409, 'Это голосование уже закрыто. Обновите матч.')
        v=c.execute('SELECT count(*) AS count,sum(score) AS total FROM votes WHERE battle=? AND match=?',(bid,m['id'])).fetchone();count,total=v['count'],v['total']
        if count<s['minimum']:raise HTTPException(409,'Недостаточно голосов')
        if total==50*count:
            if not m.get('revote'):
                m['revote']=True;c.execute('DELETE FROM votes WHERE battle=? AND match=?',(bid,m['id']));c.execute('UPDATE battles SET state=? WHERE id=?',(json.dumps(s,ensure_ascii=False),bid));return view(c,r,s,x_token)
            m['tieWinner']=secrets.choice([m['a'],m['b']])
        m['score']=total/count;m['voteCount']=count
        rr=s['rounds'][-1]
        if all(x['score'] is not None for x in rr['matches']):
            ids=rr['byes']+[x.get('tieWinner') or (x['a'] if x['score']>50 else x['b']) for x in rr['matches']]
            if len(ids)==1:s['champion']=ids[0]
            else:
                mp = {t['id']: t for t in all_tracks(s)}
                winners = rotate_entrants(s, [mp[i] for i in ids])
                s['rounds'].append(round_for(winners, rr['capacity']//2, s['adaptive'], s['seed'], len(s['rounds'])))
        c.execute('UPDATE battles SET state=? WHERE id=?',(json.dumps(s,ensure_ascii=False),bid));return view(c,r,s,x_token)
STATIC_DIR = ROOT / 'static'


def shell_assets():
    assets = [*sorted(STATIC_DIR.glob('*.js')),STATIC_DIR/'style.css']
    return {p.name:hashlib.sha256(p.read_bytes()).hexdigest()[:16] for p in assets if p.name!='offline-worker.js'}


@app.get('/sw.js', include_in_schema=False)
def offline_worker():
    assets=shell_assets()
    urls=['/', *['/'+name+'?v='+version for name,version in assets.items()],
          '/arena-grain.png','/studio-cover.webp', *['/providers/'+p.name for p in sorted((STATIC_DIR/'providers').glob('*.svg'))]]
    worker=(STATIC_DIR/'offline-worker.js').read_text(encoding='utf-8')
    version=hashlib.sha256((json.dumps(urls)+worker).encode()+(STATIC_DIR/'index.html').read_bytes()).hexdigest()[:20]
    manifest={'assets':urls,'name':'trackbattle-shell-'+version}
    return Response(worker.replace('=MANIFEST;','='+json.dumps(manifest)+';'),media_type='text/javascript',headers={'Cache-Control':'no-cache'})


@app.api_route('/', methods=['GET', 'HEAD'], include_in_schema=False)
@app.api_route('/index.html', methods=['GET', 'HEAD'], include_in_schema=False)
def frontend():
    html = (STATIC_DIR / 'index.html').read_text(encoding='utf-8')
    for asset,digest in shell_assets().items():
        html = html.replace(f'"{asset}"', f'"{asset}?v={digest}"')
    return HTMLResponse(html, headers={
        'Cache-Control': 'no-cache', 'X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"script-src 'self'; base-uri 'none'; object-src 'none'; form-action 'self'",
        'Referrer-Policy':'strict-origin-when-cross-origin',
    })


class FrontendFiles(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers['Cache-Control'] = 'no-cache'
        return response


app.mount('/', FrontendFiles(directory=STATIC_DIR, html=True), name='static')
