"""Local-first TrackBattle API. Only permitted MusicBrainz metadata; no streaming."""
from pathlib import Path
import os, time, threading, uuid, json, sqlite3, secrets, hashlib, random
from urllib.parse import quote
import requests
import networkx as nx
from fastapi import FastAPI, HTTPException, Header, Query
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from typing import Optional
ROOT=Path(__file__).parent
DB=Path(os.environ.get('TRACKBATTLE_DB',str(ROOT/'trackbattle.sqlite3')))
app=FastAPI(title='TrackBattle',version='0.1.0')
lock=threading.Lock(); last=0.; cache={}

def mb(kind,params):
    global last
    key=(kind,tuple(sorted(params.items())))
    with lock:
        hit=cache.get(key)
        if hit and time.monotonic()-hit[0]<3600:return hit[1]
        time.sleep(max(0,1.1-(time.monotonic()-last)))
        try:
            r=requests.get('https://musicbrainz.org/ws/2/'+kind,params={**params,'fmt':'json'},headers={'User-Agent':'TrackBattle/0.1 (local personal music catalog; '+os.environ.get('MB_CONTACT','contact not configured')+')'},timeout=15)
            if r.status_code!=200:raise HTTPException(503,f'MusicBrainz: HTTP {r.status_code}. Повторите позже.')
            data=r.json()
        except (requests.RequestException,ValueError) as e:raise HTTPException(503,'MusicBrainz недоступен. Повторите позже или добавьте треки вручную.') from e
        finally:last=time.monotonic()
        if len(cache)>600:cache.pop(next(iter(cache)))
        cache[key]=(time.monotonic(),data);return data

@app.get('/api/health')
def health():return {'ok':True,'provider':'MusicBrainz'}
@app.get('/api/artists')
def artists(q:str=Query(min_length=1,max_length=150),offset:int=Query(0,ge=0,le=10000)):
    # Quote literal terms to prevent accidental Lucene syntax.
    term=q.replace('\\','\\\\').replace('"','\\"')
    d=mb('artist',{'query':f'artist:"{term}" OR alias:"{term}"','limit':25,'offset':offset})
    return {'total':d.get('count',0),'artists':[{'id':a['id'],'name':a['name'],'detail':' · '.join(str(x) for x in [a.get('disambiguation'),a.get('type'),a.get('country'),a.get('life-span',{}).get('begin')] if x)} for a in d.get('artists',[])]}

def recording(r,aid):
    credits=r.get('artist-credit',[]); releases=r.get('releases',[])
    ids=[c['artist']['id'] for c in credits if c.get('artist',{}).get('id')]; names=[c.get('name') or c.get('artist',{}).get('name','') for c in credits]
    dates=sorted(x['date'] for x in releases if x.get('date')); date=r.get('first-release-date') or (dates[0] if dates else '')
    types=[]
    for rel in releases:
        group=rel.get('release-group',{}); types += [group.get('primary-type',''),*group.get('secondary-types',[])]
    label=(r.get('title','')+' '+r.get('disambiguation','')).lower()
    category='live' if 'Live' in types or '(live' in label else 'remix' if 'Remix' in types or 'remix' in label else 'demo' if 'demo' in label else 'instrumental' if 'instrumental' in label else 'single' if 'Single' in types and 'Album' not in types else 'ep' if 'EP' in types and 'Album' not in types else 'album' if 'Album' in types else 'other'
    release=min(releases,key=lambda x:x.get('date') or '9999') if releases else {}
    return {'id':r['id'],'title':r['title'],'artist':''.join((c.get('name') or c.get('artist',{}).get('name',''))+c.get('joinphrase','') for c in credits) or 'Неизвестный исполнитель','artistIds':ids or [aid],'sourceArtists':[aid],'date':date,'album':release.get('title',''),'category':category,'length':r.get('length'),'isrcs':r.get('isrcs',[]),'source':'MusicBrainz','url':'https://musicbrainz.org/recording/'+r['id'],'evidence':r.get('disambiguation','')}

@app.get('/api/artists/{artist_id}/tracks')
def tracks(artist_id:uuid.UUID,offset:int=Query(0,ge=0,le=1000000)):
    aid=str(artist_id);d=mb('recording',{'query':'arid:'+aid,'limit':100,'offset':offset})
    return {'total':d.get('count',0),'tracks':[recording(r,aid) for r in d.get('recordings',[])]}

@app.get('/api/artists/{artist_id}/archive')
def archive(artist_id:uuid.UUID,offset:int=Query(0,ge=0,le=1000000)):
    aid=str(artist_id);d=mb('recording',{'query':f'arid:{aid} AND (recording:demo OR recording:unreleased OR recording:snippet OR comment:demo OR comment:unreleased)','limit':100,'offset':offset})
    out=[]
    for r in d.get('recordings',[]):
        t=recording(r,aid);t['category']='demo' if 'demo' in (t['title']+' '+t['evidence']).lower() else 'unconfirmed';t['confidence']='Кандидат: статус выпуска не проверен';out.append(t)
    return {'total':d.get('count',0),'tracks':out,'notice':'Поиск кандидатов MusicBrainz по названию/комментарию; это не подтверждение удаления или невыпуска.'}

# Local server community: capability tokens, SQLite transactions, no account system yet.
def connect():
    c=sqlite3.connect(DB,timeout=15);c.row_factory=sqlite3.Row;return c
with connect() as c:
    c.execute('CREATE TABLE IF NOT EXISTS battles(id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, public INTEGER NOT NULL)')
    c.execute('CREATE TABLE IF NOT EXISTS votes(battle TEXT, match TEXT, voter TEXT, score INTEGER, PRIMARY KEY(battle,match,voter))')

def token_hash(t):return hashlib.sha256(t.encode()).hexdigest()
def auth(t):
    if not t or len(t)<24 or len(t)>128:raise HTTPException(401,'Требуется ключ участника')
    return token_hash(t)
class Track(BaseModel):
    id:str=Field(min_length=1,max_length=150);title:str=Field(min_length=1,max_length=500);artist:str=Field(min_length=1,max_length=500);artistIds:list[str]=Field(max_length=100);sourceArtists:list[str]=Field(default_factory=list,max_length=100);date:str=Field('',max_length=40);album:str=Field('',max_length=500);category:str=Field('other',max_length=50);source:str=Field('',max_length=80);url:str=Field('',max_length=2000);evidence:str=Field('',max_length=1000)
class BattleIn(BaseModel):
    name:str=Field(min_length=1,max_length=120);tracks:list[Track]=Field(min_length=2,max_length=1024);slots:int;adaptive:bool=True;public:bool=False;minimum:int=Field(1,ge=1,le=100000)
class Vote(BaseModel):
    score:int=Field(ge=0,le=100);match:str=Field(max_length=30)
class Close(BaseModel):match:str=Field(max_length=30)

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

def load(c,bid):
    r=c.execute('SELECT * FROM battles WHERE id=?',(bid,)).fetchone()
    if not r:raise HTTPException(404,'Турнир не найден')
    return r,json.loads(r['state'])
def current(s):return next((m for m in s['rounds'][-1]['matches'] if m['score'] is None),None)
def view(c,r,s,token):
    t=token_hash(token) if token else '';m=current(s);v=None;count=0
    if m:
        count=c.execute('SELECT count(*) FROM votes WHERE battle=? AND match=?',(s['id'],m['id'])).fetchone()[0]
        row=c.execute('SELECT score FROM votes WHERE battle=? AND match=? AND voter=?',(s['id'],m['id'],t)).fetchone();v=row[0] if row else None
    return {**s,'owner':secrets.compare_digest(t,r['owner']),'voteCount':count,'myVote':v}
@app.post('/api/community')
def new_battle(body:BattleIn,x_token:Optional[str]=Header(None)):
    owner=auth(x_token);ts=[t.model_dump() for t in body.tracks]
    if body.slots not in (4,8,16,32,64,128,256,512,1024) or len(ts)>body.slots or len({t['id'] for t in ts})!=len(ts):raise HTTPException(400,'Некорректная сетка')
    bid=secrets.token_urlsafe(16);seed=secrets.randbits(32);s={'id':bid,'name':body.name,'tracks':ts,'slots':body.slots,'adaptive':body.adaptive,'seed':seed,'rounds':[round_for(ts,body.slots,body.adaptive,seed,0)],'champion':None,'minimum':body.minimum,'public':body.public,'community':True}
    with connect() as c:c.execute('INSERT INTO battles VALUES(?,?,?,?)',(bid,owner,json.dumps(s,ensure_ascii=False),int(body.public)))
    return {'id':bid}
@app.get('/api/community')
def public_battles():
    with connect() as c:rows=c.execute('SELECT state FROM battles WHERE public=1 ORDER BY rowid DESC LIMIT 100').fetchall()
    return [{'id':s['id'],'name':s['name'],'count':len(s['tracks']),'finished':bool(s['champion'])} for s in map(lambda r:json.loads(r[0]),rows)]
@app.get('/api/community/{bid}')
def get_battle(bid:str,x_token:Optional[str]=Header(None)):
    with connect() as c:r,s=load(c,bid);return view(c,r,s,x_token)
@app.post('/api/community/{bid}/vote')
def vote(bid:str,body:Vote,x_token:Optional[str]=Header(None)):
    voter=auth(x_token)
    with connect() as c:
        c.execute('BEGIN IMMEDIATE');r,s=load(c,bid);m=current(s)
        if not m or m['id']!=body.match:raise HTTPException(409,'Матч уже закрыт')
        c.execute('INSERT INTO votes VALUES(?,?,?,?) ON CONFLICT(battle,match,voter) DO UPDATE SET score=excluded.score',(bid,body.match,voter,body.score));return view(c,r,s,x_token)
@app.post('/api/community/{bid}/close')
def close(bid:str,body:Close,x_token:Optional[str]=Header(None)):
    owner=auth(x_token)
    with connect() as c:
        c.execute('BEGIN IMMEDIATE');r,s=load(c,bid)
        if not secrets.compare_digest(owner,r['owner']):raise HTTPException(403,'Только организатор')
        m=current(s)
        if not m or m['id']!=body.match:raise HTTPException(409,'Матч уже закрыт')
        v=c.execute('SELECT count(*),sum(score) FROM votes WHERE battle=? AND match=?',(bid,m['id'])).fetchone();count,total=v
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
                mp={t['id']:t for t in s['tracks']};s['rounds'].append(round_for([mp[i] for i in ids],rr['capacity']//2,s['adaptive'],s['seed'],len(s['rounds'])))
        c.execute('UPDATE battles SET state=? WHERE id=?',(json.dumps(s,ensure_ascii=False),bid));return view(c,r,s,x_token)
app.mount('/',StaticFiles(directory=ROOT/'static',html=True),name='static')
