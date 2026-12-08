"""Public catalog populated exclusively by upstream adapters. Personal choices live in account snapshots."""
import json
import time
from trackbattle_ai import store as intelligence
from trackbattle_ai.search import rank
from uuid import uuid4

from fastapi import HTTPException

from storage import connect, DATABASE_URL
from music_metadata import classify, fold

TTL=7*86400
PAGE=100


def dump(value):
    return json.dumps(value,ensure_ascii=False,separators=(',',':'))


def grams(value):
    return {word[i:i+3] for word in value.split() for i in range(len(word)-2)} | {w[:2] for w in value.split()}


def index_terms(db,kind,key,name):
    db.execute('DELETE FROM music_terms WHERE kind=? AND item=?',(kind,key))
    db.executemany('INSERT INTO music_terms(kind,gram,item) VALUES(?,?,?) ON CONFLICT DO NOTHING',
                   [(kind,g,key) for g in grams(name)])


def local_search(kind,query,artist='',limit=40):
    search=fold(query)
    tokens=list(grams(search))[:200]
    if not tokens:return []
    table='music_artists' if kind=='artist' else 'music_recordings'
    with connect() as db:
        placeholders=','.join('?' for _ in tokens)
        condition=' AND m.id IN (SELECT recording FROM music_credits WHERE artist=?)' if artist and kind=='track' else ''
        rows=db.execute(f'''SELECT m.data,m.search_name,COUNT(*) AS hits FROM music_terms g JOIN {table} m ON m.id=g.item
            WHERE g.kind=? AND g.gram IN ({placeholders}) {condition} GROUP BY m.id,m.data,m.search_name
            ORDER BY hits DESC,m.id LIMIT 200''',(kind,*tokens,*([artist] if condition else []))).fetchall()
        ranked=[]
        for r in rows:
            names=r['search_name'].split('|')
            score=rank(search,names)
            if score>=.58:ranked.append((score,json.loads(r['data'])))
        result=[t for _,t in sorted(ranked,key=lambda pair:-pair[0])[:limit]]
        if kind=='track':
            for t in result:
                t['sourceArtists']=[artist] if artist else (t.get('artistIds') or [])[:1]
            hydrate(db,result)
        return result


def search_artists(adapter,q,cursor):
    query=q.strip().casefold()
    with connect() as db:
        old=db.execute('SELECT * FROM music_search_pages WHERE query=? AND cursor=?',(query,cursor)).fetchone()
        if old and old['updated']>time.time()-86400:
            return {'artists':json.loads(old['items']),'next':old['following']}
    try: result=adapter.search(q,cursor)
    except HTTPException as error:
        local=local_search('artist',q) if cursor=='0' else []
        if local:return {'artists':local,'next':None,'warning':str(error.detail)}
        raise
    if cursor=='0':
        seen={a['id'] for a in result['artists']}
        result['artists'] += [a for a in local_search('artist',q) if a['id'] not in seen]
    with connect() as db:
        for a in result['artists']:
            names='|'.join(fold(n) for n in [a['name'],*a.get('aliases',[])])
            prev=db.execute('SELECT search_name FROM music_artists WHERE id=?',(a['id'],)).fetchone()
            # Core identifiers, names and aliases; omit supplementary genre/tag data from permanent storage.
            profile={k:v for k,v in a.items() if k in ('id','name','source','profileUrl','aliases','country','detail')}
            db.execute('''INSERT INTO music_artists VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,
                search_name=excluded.search_name''',(a['id'],'musicbrainz',dump(profile),names))
            if not prev or names!=prev['search_name']:index_terms(db,'artist',a['id'],names.replace('|',' '))
        if result['artists']:
            data=[{k:v for k,v in a.items() if k!='genres'} for a in result['artists']]
            db.execute('''INSERT INTO music_search_pages VALUES(?,?,?,?,?) ON CONFLICT(query,cursor) DO UPDATE SET
                items=excluded.items,following=excluded.following,updated=excluded.updated''',(query,cursor,dump(data),result['next'],int(time.time())))
            db.execute('DELETE FROM music_search_pages WHERE updated<?',(int(time.time())-86400,))
    return result


def persist(db,artist,section,tracks):
    if not tracks:return
    # Short, batched write transaction. Different artists can share a recording or a release.
    if DATABASE_URL:db.execute('SELECT pg_advisory_xact_lock(198324277)')
    ids=list(dict.fromkeys(t['id'] for t in tracks))
    records,old_names,roles={},{},{}
    for offset in range(0,len(ids),300):
        part=ids[offset:offset+300]
        marks=','.join('?' for _ in part)
        for row in db.execute(f'SELECT id,data,search_name FROM music_recordings WHERE id IN ({marks})',tuple(part)).fetchall():
            records[row['id']]=json.loads(row['data'])
            old_names[row['id']]=row['search_name']
        for row in db.execute(f'SELECT recording,role FROM music_credits WHERE artist=? AND section=? AND recording IN ({marks})',(artist,section,*part)).fetchall():
            roles[row['recording']]=json.loads(row['role'])
    releases,editions,names_by_artist={},set(),{}
    for track in tracks:
        key=track['id']
        names_by_artist.update(track.get('creditNames',{}))
        for edition in track.get('editions',[]):
            if edition.get('id'):
                releases[edition['id']]={k:v for k,v in edition.items() if k!='guest'}
                editions.add((key,edition['id']))
        info=track.get('classification') or classify(track)
        combined=set(roles.get(key,[]))|set(info['role'])
        roles[key]=sorted(combined-{'unknown'}) or ['unknown']
        old=records.get(key,{})
        record={**old,**{k:v for k,v in track.items() if v not in ('',None,[]) and k not in
                         ('editions','sourceArtists','isGuest','artistName','classification','analysis')}}
        for field in ('aliases','guestIds','jointLeadIds','jointReleaseOwners','artistIds'):
            record[field]=list(dict.fromkeys(old.get(field,[])+track.get(field,[])))
        record['creditNames']={**old.get('creditNames',{}),**track.get('creditNames',{})}
        record['isCollaboration']=len(set(record['artistIds']))>1
        record['recordingRelations']=list({(r['id'],r['type']):r for r in
            old.get('recordingRelations',[])+track.get('recordingRelations',[])}.values())
        record['isrcs']=sorted(set(old.get('isrcs',[])+track.get('isrcs',[])))
        record['releaseIds']=list(dict.fromkeys(old.get('releaseIds',[])+track.get('releaseIds',[])))
        record['classification']=dict(info)
        before=old.get('classification')
        if before:
            for axis,unknown in [('status','unconfirmed'),('type','unknown'),('version','original')]:
                values=list(dict.fromkeys(before[axis]+info[axis]))
                record['classification'][axis]=[v for v in values if v!=unknown] or [unknown]
            record['classification']['evidence']=list({dump(e):e for e in before['evidence']+info['evidence']}.values())
        records[key]=record
    rows,terms=[],[]
    for key,record in records.items():
        name=fold(record['title'])
        previous=old_names.get(key,'')
        names='|'.join(dict.fromkeys([name,*map(fold,record.get('aliases',[])),*filter(None,previous.split('|'))]))
        family=fold(record['classification']['baseTitle'])+'|'+','.join(sorted(record.get('artistIds',[])))
        rows.append((key,'musicbrainz',family,dump(record),names))
        if names!=previous:
            terms.extend(('track',gram,key) for gram in grams(names.replace('|',' ')))
    # A title search may be the first time TrackBattle encounters the artist.
    artist_rows=[]
    for artist_id,name in names_by_artist.items():
        profile={'id':artist_id,'name':name,'source':'MusicBrainz','profileUrl':'https://musicbrainz.org/artist/'+artist_id}
        artist_rows.append((artist_id,'musicbrainz',dump(profile),fold(name)))
        terms.extend(('artist',g,artist_id) for g in grams(fold(name)))
    db.executemany('INSERT INTO music_artists VALUES(?,?,?,?) ON CONFLICT DO NOTHING',artist_rows)
    db.executemany('INSERT INTO music_releases VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
                   [(key,dump(ed)) for key,ed in releases.items()])
    db.executemany('INSERT INTO music_recordings VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,family=excluded.family,search_name=excluded.search_name',rows)
    db.executemany('INSERT INTO music_editions VALUES(?,?) ON CONFLICT DO NOTHING',sorted(editions))
    db.executemany('INSERT INTO music_terms VALUES(?,?,?) ON CONFLICT DO NOTHING',terms)
    db.executemany('INSERT INTO music_credits VALUES(?,?,?,?) ON CONFLICT(artist,section,recording) DO UPDATE SET role=excluded.role',
                   [(artist,section,key,dump(role)) for key,role in roles.items()])

    other_credits=[]
    for record in records.values():
        for owner in set(record.get('artistIds',[]))-{artist}:
            info=classify({**record,'sourceArtists':[owner],'isGuest':owner in record.get('guestIds',[])})
            other_credits.append((owner,'credits',record['id'],dump(info['role'])))
    db.executemany("INSERT INTO music_credits VALUES(?,?,?,?) ON CONFLICT(artist,section,recording) DO UPDATE SET role=excluded.role",other_credits)
    intelligence.refresh(db,ids)


def hydrate(db,tracks):
    if not tracks:return
    by_id={t['id']:t for t in tracks}
    marks=','.join('?' for _ in by_id)
    for t in tracks:t['editions']=[]
    for ed in db.execute(f'SELECT e.recording,r.data FROM music_editions e JOIN music_releases r ON r.id=e.release_id WHERE e.recording IN ({marks}) ORDER BY r.id',tuple(by_id)).fetchall():
        by_id[ed['recording']]['editions'].append(json.loads(ed['data']))
    credits={}
    for row in db.execute(f'SELECT recording,artist,role FROM music_credits WHERE recording IN ({marks})',tuple(by_id)).fetchall():
        credits.setdefault((row['recording'],row['artist']),set()).update(json.loads(row['role']))
    for t in tracks:
        owner=next(iter(t.get('sourceArtists',[])),None)
        t['artistName']=t.get('creditNames',{}).get(owner,t.get('artist',''))
        roles=credits.get((t['id'],owner),set())-{'unknown'}
        if not roles and t.get('creditsKnown',True) and owner and (t.get('artistIds') or [None])[0]==owner:roles.add('primary')
        f=t['classification']=intelligence.recording_facets(t)
        f['role']=sorted(roles) or ['unknown']
        t['isGuest']='guest' in roles
        f['evidence']=[e for e in f['evidence'] if e['axis']!='role']+[
            {'axis':'role','value':v,'confidence':'low' if v=='unknown' else 'high',
             'reason':'Кредиты исполнителя в этой дискографии','url':t.get('url','')} for v in f['role']]
    apply_approved(db,tracks)


def apply_approved(db,tracks):
    if not tracks:return
    intelligence.annotate(db,tracks)
    by_id={}
    for t in tracks:by_id.setdefault(t['id'],[]).append(t)
    keys=list(by_id)
    for offset in range(0,len(keys),250):
        batch=keys[offset:offset+250]
        marks=','.join('?' for _ in batch)
        for fix in db.execute(f"SELECT recording,patch FROM music_corrections WHERE status='approved' AND recording IN ({marks}) ORDER BY reviewed,id",tuple(batch)).fetchall():
            for track in by_id[fix['recording']]:apply_patch(track,json.loads(fix['patch']))


def remember_discovery(items):
    with connect() as db:
        artists={t['sourceArtists'][0] for t in items if t.get('sourceArtists')}
        for artist in sorted(artists):
            db.execute("INSERT INTO music_runs VALUES(?,'discography','','',0,0) ON CONFLICT DO NOTHING",(artist,))
            persist(db,artist,'discography',[t for t in items if t.get('sourceArtists')==[artist]])
        apply_approved(db,items)


def snapshot(db,artist,section,after,state):
    sections=('discography','rare','credits') if section=='discography' else ('rare',)
    marks=','.join('?' for _ in sections)
    rows=db.execute(f"""SELECT data FROM music_recordings WHERE id IN (SELECT DISTINCT recording
        FROM music_credits WHERE artist=? AND recording>? AND section IN ({marks}) ORDER BY recording LIMIT 101)
        ORDER BY id""",(artist,after,*sections)).fetchall()
    tracks=[json.loads(r['data']) for r in rows[:PAGE]]
    for t in tracks:t['sourceArtists']=[artist]
    hydrate(db,tracks)
    return {'tracks':tracks,'next':'db:'+tracks[-1]['id'] if len(rows)>PAGE else None,
            'stored':True,'updated':state['completed'],'partial':bool(state['cursor']),
            'stale':state['completed']<time.time()-TTL or bool(state['cursor']),
            'retryReady':state['attempted']<time.time()-60}


def collection(adapter,artist,cursor,rare,refresh):
    section='rare' if rare else 'discography'
    now=int(time.time())
    with connect() as db:
        if not DATABASE_URL:db.execute('BEGIN IMMEDIATE')
        if DATABASE_URL:
            db.execute('SELECT pg_advisory_xact_lock(hashtextextended(?,0))',(artist+section,))
        state=db.execute('SELECT * FROM music_runs WHERE artist=? AND section=?',(artist,section)).fetchone()
        if state and (cursor.startswith('db:') or cursor=='0' and not refresh):
            cached=snapshot(db,artist,section,cursor[3:] if cursor.startswith('db:') else '',state)
            if cached['tracks'] or state['completed'] or cursor.startswith('db:'):return cached
        if cursor=='0':
            if state and state['cursor'] and now-state['attempted']<TTL:
                generation=state['generation']; upstream=state['cursor']
            else:
                generation=uuid4().hex;upstream='0'
            db.execute('''INSERT INTO music_runs VALUES(?,?,?,?,?,0) ON CONFLICT(artist,section) DO UPDATE SET
                generation=excluded.generation,cursor=excluded.cursor,attempted=excluded.attempted''',(artist,section,generation,upstream,now))
        elif state and cursor==state['generation']+':'+state['cursor'] and state['cursor']:
            generation=state['generation'];upstream=state['cursor']
        else:raise HTTPException(409,'Коллекция уже обновлена. Открой её снова.')
    result=adapter.collection(artist,upstream,rare)
    for t in result['tracks']:t['classification']=classify(t)
    following=result['next']
    with connect() as db:
        changed=db.execute('''UPDATE music_runs SET cursor=?,attempted=?,completed=CASE WHEN ?=1 THEN ? ELSE completed END
            WHERE artist=? AND section=? AND generation=? AND cursor=?''',(following or '',now,int(following is None),now,artist,section,generation,upstream))
        if changed.rowcount:
            persist(db,artist,section,result['tracks'])
            if rare and result['tracks']:
                db.execute("INSERT INTO music_runs VALUES(?,'discography','','',0,0) ON CONFLICT DO NOTHING",(artist,))
        else:raise HTTPException(409,'Другая вкладка уже обновила страницу. Открой сохранённую коллекцию.')
        apply_approved(db,result['tracks'])
    return {**result,'next':generation+':'+following if following else None,'updated':now if following is None else 0}


def apply_patch(track,patch):
    for k,v in patch.items():
        if k in ('title','url'):track[k]=v
        elif k in ('status','type','version','role'):
            if k=='role' and patch.get('roleArtist') not in track.get('sourceArtists',[]):continue
            if k=='version' and track.get('analysis'):
                # Historical human corrections outrank advisory predictions for the viewer.
                track['analysis']={**track['analysis'],'suggestions':[]}
            f=track.setdefault('classification',{})
            f[k]=v
            f['evidence']=[e for e in f.get('evidence',[]) if e['axis']!=k]+[
                {'axis':k,'value':value,'confidence':'high','reason':'Подтверждено модератором','url':patch.get('url') or track.get('url','')} for value in v]


def artist_matches(artist,filters):
    # Filter by facets across the artist, including moderated labels after hydration.
    from music_sources import matches_filters
    parameters=[artist]
    clauses=[]
    for axis,values in filters.items():
        for value in values:
            clauses.append('EXISTS (SELECT 1 FROM ai_facets f WHERE f.recording=r.id AND f.axis=? AND f.value=?)')
            parameters.extend([axis,value])
    # Include human overrides and old, not-yet-indexed rows in the bounded candidate pool.
    where=" AND ".join(clauses) or '1=1'
    with connect() as db:
        rows=db.execute(f"""SELECT data FROM music_recordings r WHERE id IN (SELECT recording FROM music_credits WHERE artist=?)
            AND (({where}) OR EXISTS (SELECT 1 FROM music_corrections c WHERE c.recording=r.id AND c.status='approved')
            OR NOT EXISTS (SELECT 1 FROM ai_analysis a WHERE a.recording=r.id)) ORDER BY id LIMIT 200""",tuple(parameters)).fetchall()
        tracks=[json.loads(r['data']) for r in rows]
        for t in tracks:t['sourceArtists']=[artist]
        hydrate(db,tracks)
        return [t for t in tracks if matches_filters(t,filters)][:40]
