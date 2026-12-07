"""Catalog contracts. Login sessions, tournament state and provider secrets never enter the catalog API."""
import json
import os
import re
import time
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from accounts import require_origin, user
from storage import connect

from catalog import mb, recording
import genius_catalog
import music_store
from trackbattle_ai.search import intent
from trackbattle_ai.genres import hints
from trackbattle_ai.classifier import analyze, RULES
from music_metadata import classify

router = APIRouter(prefix='/api/catalog')


def cursor_number(value):
    if not re.fullmatch(r'[0-9]{1,9}', value):
        raise HTTPException(422, 'Некорректная страница каталога.')
    return int(value)


def credits(items):
    return [c.get('artist', {}).get('id') for c in items]


class MusicBrainzSource:
    label = 'MusicBrainz'

    def available(self):
        return True

    def search(self, query, cursor):
        offset = cursor_number(cursor)
        term = query.replace('\\', '\\\\').replace('"', '\\"')
        data = mb('artist', {'query':f'artist:"{term}" OR alias:"{term}"','offset':offset,'limit':25})
        if not offset and not data.get('artists'):
            words=re.findall(r'[^\W_]+',query,re.UNICODE)[:8]
            if words and all(len(w)>=3 for w in words):
                fuzzy=' AND '.join(w+'~1' for w in words)
                data=mb('artist',{'query':f'artist:({fuzzy}) OR alias:({fuzzy})','offset':0,'limit':25})
        artists = [{'id':a['id'], 'name':a['name'], 'source':self.label,
                    'profileUrl':'https://musicbrainz.org/artist/'+a['id'],
                    'aliases':[alias['name'] for alias in a.get('aliases',[]) if alias.get('name')],
                    'country':a.get('country',''), 'genres':[t['name'] for t in a.get('tags',[]) if t.get('name')],
                    'detail':' · '.join(filter(None,[a.get('disambiguation'),a.get('type'),a.get('country')]))}
                   for a in data.get('artists',[])]
        end = offset + len(artists)
        return {'artists':artists,'next':str(end) if artists and end < data.get('count',0) else None}

    def collection(self, key, cursor, rare):
        try:
            key = str(UUID(key))
        except ValueError:
            raise HTTPException(422, 'Некорректный MusicBrainz ID.')
        phase, _, number = cursor.partition(':')
        if cursor=='0':
            phase, number = ('rare' if rare else 'releases'), '0'
        if phase not in (('rare',) if rare else ('releases','recordings')):
            raise HTTPException(422, 'Неизвестный раздел коллекции.')
        offset = cursor_number(number)
        if rare:
            terms = ' OR '.join(f'{field}:{word}' for word in ('demo','unreleased','snippet','alternate','exclusive','deleted') for field in ('recording','comment'))
            data = mb('recording', {'query':f'arid:{key} AND ({terms})','offset':offset,'limit':100})
            rows, total = data.get('recordings',[]), data.get('count',0)
            tracks = [recording(row,key) | {'confidence':'Кандидат по названию или комментарию'} for row in rows]
        elif phase=='recordings':
            data = mb('recording', {'artist':key,'inc':'artist-credits isrcs','offset':offset,'limit':100})
            rows, total = data.get('recordings',[]), data.get('recording-count',0)
            tracks = [recording(row,key) for row in rows]
        else:
            data = mb('release', {'track_artist':key,'inc':'artist-credits recordings release-groups isrcs','offset':offset,'limit':25})
            rows, total = data.get('releases',[]), data.get('release-count',0)
            tracks = []
            for release in rows:
                for medium in release.get('media',[]):
                    for entry in medium.get('tracks',[]):
                        rec = entry.get('recording') or {}
                        credit = entry.get('artist-credit') or rec.get('artist-credit',[])
                        if not rec.get('id') or key not in credits(credit):
                            continue
                        value = recording({**rec,'artist-credit':credit,'releases':[release]},key)
                        tracks.append(value)
        end = offset + len(rows)
        if not rows and offset < total:
            raise HTTPException(503, 'Каталог вернул пустую страницу раньше конца списка.')
        following = f'{phase}:{end}' if end < total else ('recordings:0' if phase=='releases' else None)
        return {'tracks':tracks,'next':following}


class GeniusSource:
    label = 'Genius'

    def available(self):
        return bool(os.getenv('GENIUS_ACCESS_TOKEN'))

    def search(self, query, cursor):
        page = cursor_number(cursor) or 1
        data = genius_catalog.search_artists(query, page=page)
        return {'artists':data['artists'], 'next':str(page+1) if data.get('more') else None}

    def collection(self, key, cursor, rare):
        if not re.fullmatch(r'genius-[0-9]{1,14}',key):
            raise HTTPException(422,'Выбери исполнителя Genius.')
        page = cursor_number(cursor) or 1
        result = genius_catalog.artist_tracks(int(key[7:]),page)
        following = result.get('nextPage')
        tracks = result['tracks']
        if rare:
            marker = re.compile(r'\b(demo|unreleased|snippet|alternate|exclusive|deleted|демо|сниппет)\b', re.I)
            tracks = [t | {'confidence':'Кандидат по названию'} for t in tracks if marker.search(t['title'])]
        return {'tracks':tracks,'next':str(following) if isinstance(following,int) and following>page else None}


class RestrictedSource:
    """Replace with an authorized adapter implementing search and collection after partner approval."""
    def __init__(self, label, reason):
        self.label, self.reason = label, reason

    def available(self):
        return False


sources = {
    'musicbrainz':MusicBrainzSource(), 'genius':GeniusSource(),
    'spotify':RestrictedSource('Spotify','Требуется разрешение Spotify на использование каталога в турнирах.'),
    'yandex':RestrictedSource('Яндекс Музыка','Партнёрский доступ к каталогу не подключён.'),
}


def source_for(key):
    source = sources.get(key)
    if source is None:
        raise HTTPException(404,'Неизвестный каталог.')
    if not source.available():
        raise HTTPException(503,getattr(source,'reason','Требуется серверный ключ Genius.'))
    return source


@router.get('/sources')
def capabilities():
    return {key:{'name':value.label,'available':value.available(),
                 'reason':getattr(value,'reason','' if value.available() else 'Требуется ключ Genius.')}
            for key,value in sources.items()}


@router.get('/local/artists')
def local_artists(q:str=Query(min_length=1,max_length=150)):
    found=music_store.local_search('artist',q)
    known={a['id'] for a in found}
    if len(found)<15:
        for t in music_store.local_search('track',q,limit=8):
            for key,name in t.get('creditNames',{}).items():
                if key not in known:
                    found.append({'id':key,'name':name,'source':'MusicBrainz','profileUrl':'https://musicbrainz.org/artist/'+key,'detail':'По композиции · '+t['title']})
                    known.add(key)
    return {'local':True,'artists':found}


@router.get('/{source}/artists')
def find(source:str, q:str=Query(min_length=1,max_length=150), cursor:str=Query('0',max_length=40)):
    if not q.strip():
        raise HTTPException(422,'Введи имя артиста.')
    adapter=source_for(source)
    if source!='musicbrainz':return adapter.search(q.strip(),cursor)
    results=music_store.search_artists(adapter,q.strip(),cursor)
    for a in results['artists']:
        if a.get('genres'):a['genreHints']=hints(a['genres'])
    return results


@router.get('/{source}/artists/{key}/collection')
def collection(source:str, key:str, cursor:str=Query('0',max_length=100), rare:bool=False, refresh:bool=False):
    adapter=source_for(source)
    if source=='musicbrainz':
        try: key=str(UUID(key))
        except ValueError: raise HTTPException(422,'Некорректный ID исполнителя.')
        return music_store.collection(adapter,key,cursor,rare,refresh)
    result=adapter.collection(key,cursor,rare)
    for t in result['tracks']:
        t['classification']=classify(t)
        t['analysis']={**analyze(t),'algorithm':RULES,'analyzed':int(time.time())}
    return {**result,'updated':int(time.time())}

@router.get('/musicbrainz/artists/{key}/identity')
def artist_evidence(key: UUID, recordings: bool = False):
    """Only public identity evidence, fetched on demand for actual candidates."""
    artist_id = str(key)
    if recordings:
        data = mb('recording', {'artist':artist_id,'limit':100,'inc':'artist-credits'})
        return {'titles':[r['title'] for r in data.get('recordings',[])
                          if credits(r.get('artist-credit',[]))[:1] == [artist_id] and r.get('title')]}
    with connect() as db:
        state=db.execute('SELECT aliases,updated FROM music_profile_checks WHERE artist=?',(artist_id,)).fetchone()
        if state and state['updated']>time.time()-music_store.TTL:
            links=db.execute('SELECT url FROM music_profile_links WHERE artist=? ORDER BY url',(artist_id,)).fetchall()
            return {'officialLinks':[r['url'] for r in links],'aliases':json.loads(state['aliases'])}
    data=mb('artist/'+artist_id,{'inc':'url-rels aliases'})
    links=sorted({r['url']['resource'] for r in data.get('relations',[])
                  if r.get('url',{}).get('resource') and not r.get('ended')})
    aliases=[a['name'] for a in data.get('aliases',[]) if a.get('name')]
    with connect() as db:
        db.execute('INSERT INTO music_profile_checks VALUES(?,?,?) ON CONFLICT(artist) DO UPDATE SET aliases=excluded.aliases,updated=excluded.updated',
                   (artist_id,music_store.dump(aliases),int(time.time())))
        db.execute('DELETE FROM music_profile_links WHERE artist=?',(artist_id,))
        db.executemany('INSERT INTO music_profile_links VALUES(?,?) ON CONFLICT DO NOTHING',[(artist_id,url) for url in links])
    return {'officialLinks':links,'aliases':aliases}


@router.get('/query-intent')
def query_intent(q:str=Query(min_length=1,max_length=150)):
    return intent(q)


def matches_filters(track,filters):
    return all(set(values)<=set(track['classification'].get(axis,[])) for axis,values in filters.items())


@router.get('/songs')
def songs(q:str=Query(min_length=1,max_length=150),artist:str=Query('',max_length=150),
          key:str=Query('',max_length=100),source:str='musicbrainz',external:bool=False):
    source_for(source)
    parsed=intent(q)
    filters=parsed['filters']
    artist_query=bool(filters and not artist and not key)
    if artist_query:artist=parsed['text']
    if filters:q='' if artist_query else parsed['text']
    local=[]
    if source=='musicbrainz' and artist_query:
        for a in music_store.local_search('artist',artist,limit=3):
            local.extend(music_store.artist_matches(a['id'],filters))
    elif source=='musicbrainz':
        local=music_store.local_search('track',q,key)
        if artist and not key:local=[t for t in local if music_store.fold(artist) in music_store.fold(t['artist'])]
    local=[t for t in local if matches_filters(t,filters)]
    if not external:return {'tracks':local,'filters':filters}
    if source=='musicbrainz':
        def literal(s):
            return '"'+s.replace('\\','\\\\').replace('"','\\"')+'"'
        parts=['recording:'+literal(q)] if q else []
        if artist_query and ('version' in filters or 'status' in filters):
            markers={'alternate':'alternate OR alternative OR OG','unreleased':'unreleased OR leaked','remaster':'remaster OR remastered'}
            value=next(iter(filters.get('version') or filters['status']))
            words=markers.get(value,value)
            parts.append(f'(recording:({words}) OR comment:({words}))')
        term=' AND '.join(parts)
        if key:
            try: term=' AND '.join(filter(None,[term,'arid:'+str(UUID(key))]))
            except ValueError:raise HTTPException(422,'Некорректный ID исполнителя.')
        elif artist:term=' AND '.join(filter(None,[term,'artist:'+literal(artist)]))
        data=mb('recording',{'query':term,'limit':35})
        items=[recording(r,key or credits(r.get('artist-credit',[]))[0]) for r in data.get('recordings',[])
               if credits(r.get('artist-credit',[])) and (not key or key in credits(r['artist-credit']))]
    elif source=='genius':
        hits=genius_catalog.genius('/search',q=(artist+' '+q).strip()).get('hits',[])
        items=[]
        for hit in hits:
            s=hit.get('result',{})
            if not s.get('primary_artist') or not s.get('title'):continue
            owners=[s['primary_artist'],*s.get('featured_artists',[])]
            ids=['genius-'+str(a['id']) for a in owners]
            if key and key not in ids:continue
            if artist and not key and not any(music_store.fold(artist) in music_store.fold(a['name']) for a in owners):continue
            items.append({'id':'genius-song-'+str(s['id']),'title':s['title'],'artist':s.get('artist_names') or owners[0]['name'],
                          'artistIds':ids,'sourceArtists':[key or ids[0]],'artistName':next((a['name'] for a,i in zip(owners,ids) if i==key),owners[0]['name']),
                          'source':'Genius','url':s.get('url',''),'catalogProvider':'genius','category':'other',
                          'isGuest':bool(key and ids[0]!=key),'isCollaboration':len(ids)>1,'coverUrl':s.get('song_art_image_thumbnail_url','')})
    else:raise HTTPException(503,'Поиск записей недоступен.')
    for t in items:t['classification']=classify(t)
    if items and source=='musicbrainz':music_store.remember_discovery(items)
    return {'tracks':list({t['id']:t for t in local+items if matches_filters(t,filters)}.values()),'filters':filters}



class Correction(BaseModel):
    patch:dict=Field(max_length=6)
    artist:UUID|None=None

class Decision(BaseModel):
    approve:bool

def moderator(request):
    uid=user(request)['id']
    if uid not in os.getenv('CATALOG_MODERATOR_IDS','').split(','):
        raise HTTPException(403,'Нужна роль модератора.')
    return uid

@router.post('/recordings/{recording_id}/proposals')
def propose(recording_id:UUID,body:Correction,request:Request):
    require_origin(request)
    uid=user(request)['id']
    patch=body.patch
    from music_metadata import VERSIONS,STATUSES,TYPES
    options={'version':{'original',*VERSIONS},'status':{'official','unconfirmed',*STATUSES},
             'type':{'unknown','standalone',*TYPES},'role':{'primary','joint','guest','unknown'}}
    for k,v in patch.items():
        valid=(k=='title' and isinstance(v,str) and 0<len(v.strip())<=500 or
               k=='url' and isinstance(v,str) and len(v)<=1000 and re.fullmatch(r'https://[^\s]+',v) or
               k in options and isinstance(v,list) and 0<len(v)<=16 and all(isinstance(s,str) and s in options[k] for s in v))
        if not valid:raise HTTPException(422,'Некорректная поправка.')
    if not patch:raise HTTPException(422,'Укажи изменение.')
    with connect() as db:
        if not db.execute('SELECT 1 FROM music_recordings WHERE id=?',(str(recording_id),)).fetchone():raise HTTPException(404,'Запись отсутствует в базе.')
        if 'role' in patch:
            if not body.artist or not db.execute('SELECT 1 FROM music_credits WHERE recording=? AND artist=?',(str(recording_id),str(body.artist))).fetchone():
                raise HTTPException(422,'Выбери подтверждённый профиль исполнителя для изменения роли.')
            patch['roleArtist']=str(body.artist)
        if db.execute("SELECT COUNT(*) AS n FROM music_corrections WHERE author=? AND status='pending'",(uid,)).fetchone()['n']>=20:
            raise HTTPException(429,'Сначала дождись проверки отправленных поправок.')
        db.execute('INSERT INTO music_corrections VALUES(?,?,?,?,?,?,NULL)',(uuid4().hex,str(recording_id),uid,music_store.dump(patch),'pending',int(time.time())))
    return {'ok':True}

@router.get('/moderation')
def review_queue(request:Request,response:Response):
    moderator(request)
    response.headers['Cache-Control']='private, no-store'
    with connect() as db:
        return [dict(row) for row in db.execute("SELECT id,recording,patch,created FROM music_corrections WHERE status='pending' ORDER BY created LIMIT 100").fetchall()]

@router.post('/moderation/{proposal}')
def review(proposal:str,body:Decision,request:Request):
    require_origin(request)
    moderator(request)
    with connect() as db:
        changed=db.execute("UPDATE music_corrections SET status=?,reviewed=? WHERE id=? AND status='pending'",
                           ('approved' if body.approve else 'rejected',int(time.time()),proposal))
        if not changed.rowcount:raise HTTPException(409,'Поправка уже обработана или отсутствует.')
        if body.approve:
            row=db.execute('SELECT recording,patch FROM music_corrections WHERE id=?',(proposal,)).fetchone()
            patch=json.loads(row['patch'])
            if 'title' in patch:
                record=db.execute('SELECT search_name FROM music_recordings WHERE id=?',(row['recording'],)).fetchone()
                names=record['search_name'].split('|')
                title=music_store.fold(patch['title'])
                names=list(dict.fromkeys([names[0],title,*names[1:]]))[:16]
                db.execute('UPDATE music_recordings SET search_name=? WHERE id=?',('|'.join(names),row['recording']))
                music_store.index_terms(db,'track',row['recording'],' '.join(names))
    return {'ok':True}
