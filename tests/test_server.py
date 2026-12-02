import os,tempfile,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
_db=tempfile.TemporaryDirectory();os.environ['TRACKBATTLE_DB']=str(Path(_db.name)/'test.sqlite3')
import server
from fastapi.testclient import TestClient
from unittest.mock import patch
client=TestClient(server.app)
owner={'X-Token':'a'*64};guest={'X-Token':'b'*64}
def test_catalog():
    with patch.object(server,'mb',return_value={'count':1,'artists':[{'id':'x','name':'Real fixture','country':'US'}]}):
        assert client.get('/api/artists?q=test').json()['artists'][0]['name']=='Real fixture'
    data={'count':1,'recordings':[{'id':'record','title':'Example','artist-credit':[{'name':'Example Artist','artist':{'id':'artist'}}],'first-release-date':'2024-01-01','releases':[{'title':'Release','release-group':{'primary-type':'Album'}}]}]}
    with patch.object(server,'mb',return_value=data):
        t=client.get('/api/artists/12345678-1234-1234-1234-123456789012/tracks').json()['tracks'][0]
        assert t['category']=='album' and t['date']=='2024-01-01'
def test_community():
    ts=[{'id':str(i),'title':'Track '+str(i),'artist':'Artist '+str(i%3),'artistIds':[str(i%3)]} for i in range(4)]
    r=client.post('/api/community',json={'name':'Test','tracks':ts,'slots':4,'adaptive':True,'public':True,'minimum':2},headers=owner);assert r.status_code==200,r.text
    bid=r.json()['id'];url='/api/community/'+bid
    assert any(x['id']==bid for x in client.get('/api/community').json())
    for i in range(3):
        state=client.get(url,headers=owner).json();m=server.current(state)['id']
        assert client.post(url+'/close',json={'match':m},headers=guest).status_code==403
        for token,score in [(owner,70),(guest,30),(guest,60)]:assert client.post(url+'/vote',json={'match':m,'score':score},headers=token).status_code==200
        state=client.post(url+'/close',json={'match':m},headers=owner).json();assert state['rounds'][int(m.split('-')[0])-1]['matches'][int(m.split('-')[1])-1]['score']==65
    assert state['champion']
