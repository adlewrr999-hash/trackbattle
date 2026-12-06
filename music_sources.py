"""Catalog contracts. Login sessions, tournament state and provider secrets never enter the catalog API."""
import os
import re
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query

from catalog import mb, recording
import genius_catalog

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


@router.get('/{source}/artists')
def find(source:str, q:str=Query(min_length=1,max_length=150), cursor:str=Query('0',max_length=40)):
    if not q.strip():
        raise HTTPException(422,'Введи имя артиста.')
    return source_for(source).search(q.strip(),cursor)


@router.get('/{source}/artists/{key}/collection')
def collection(source:str, key:str, cursor:str=Query('0',max_length=40), rare:bool=False):
    return source_for(source).collection(key,cursor,rare)

@router.get('/musicbrainz/artists/{key}/identity')
def artist_evidence(key: UUID, recordings: bool = False):
    """Only public identity evidence, fetched on demand for actual candidates."""
    artist_id = str(key)
    if recordings:
        data = mb('recording', {'artist':artist_id,'limit':100,'inc':'artist-credits'})
        return {'titles':[r['title'] for r in data.get('recordings',[])
                          if credits(r.get('artist-credit',[]))[:1] == [artist_id] and r.get('title')]}
    data = mb('artist/'+artist_id, {'inc':'url-rels aliases'})
    return {'officialLinks':[r['url']['resource'] for r in data.get('relations',[])
                             if r.get('url',{}).get('resource') and not r.get('ended')],
            'aliases':[a['name'] for a in data.get('aliases',[]) if a.get('name')]}
