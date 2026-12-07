const {chromium}=require('playwright');
const assert=require('node:assert/strict');

const mb='10000000-0000-4000-8000-000000000001', genius='genius-43';
const base=process.env.TRACKBATTLE_URL||'http://127.0.0.1:8000/';
async function scenario(browser,{size,signed,mode,slow=false,quota=false}){
    const page=await browser.newPage(),errors=[];
    page.setDefaultTimeout(10000);
    page.on('pageerror',e=>errors.push(e.message));
    const profiles=[{id:mb,name:'MB fixture',source:'MusicBrainz'},{id:genius,name:'Genius fixture',source:'Genius'}]
        .filter(a=>mode==='all'||mode===a.source.toLowerCase());
    const rows=profiles.map(()=>[]);
    for(let i=0;i<size;i++){
        const j=i%profiles.length, a=profiles[j], source=a.source.toLowerCase(),key=source+'-fixture-'+i;
        const url='https://'+(source==='genius'?'genius.com':'musicbrainz.org')+'/recording/'+key;
        const evidence=['version','status','type','role'].map((axis,n)=>({axis,value:['original','unconfirmed','album','primary'][n],url,confidence:'medium',reason:'Сведения о версии и релизе из источника'}));
        rows[j].push({id:key,title:'Fixture '+i,artist:a.name,artistIds:[a.id],sourceArtists:[a.id],category:'album',source:a.source,catalogProvider:source,
            date:'2020',album:'Release',url,editions:[{id:'release',title:'Release',type:'Album',source:a.source}],
            classification:{evidence,version:['original'],type:['album'],role:['primary'],status:['unconfirmed'],baseTitle:'Fixture '+i},
            analysis:{algorithm:'metadata-2',analyzed:100,flags:[],suggestions:[],version:['original'],versionEvidence:[evidence[0]]}});
    }
    const ids=rows.flat().map(t=>t.id).sort();
    const account={id:'11111111-1111-4111-8111-111111111111',revision:0,identities:[],nickname:'Fixture',data:{'tb-token':'a'.repeat(64)}};
    let gets=0,offline=false;
    await page.route('**/api/account**',async r=>{
        const path=new URL(r.request().url()).pathname;
        if(path.endsWith('/config'))return r.fulfill({json:{enabled:signed,providers:[]}});
        if(offline)return r.fulfill({status:503,json:{detail:'Тестовая пауза синхронизации'}});
        if(r.request().method()==='PUT'){
            const body=r.request().postDataJSON();
            if(body.revision!==account.revision)return r.fulfill({status:409,json:account});
            account.data=body.data;account.revision++;
        }else gets++;
        return r.fulfill({json:account});
    });
    await page.route('**/api/catalog/**',r=>{
        const url=new URL(r.request().url());
        if(url.pathname.endsWith('/sources'))return r.fulfill({json:{musicbrainz:{name:'MusicBrainz',available:true},genius:{name:'Genius',available:true}}});
        const j=profiles.findIndex(a=>url.pathname.endsWith('/'+a.id+'/collection'));
        if(j<0)return r.fulfill({json:{artists:[],next:null}});
        const start=+url.searchParams.get('cursor'),tracks=rows[j].slice(start,start+100);
        return r.fulfill({json:{tracks,next:start+100<rows[j].length?String(start+100):null}});
    });
    await page.goto(base);
    await page.locator('#load').waitFor();
    if(mode==='genius')await page.locator('[data-page=artists]').click();
    await page.evaluate(({profiles,mode})=>{
        draft.catalogMode=mode;addTournamentArtists(profiles);home();
    },{profiles,mode});
    if(signed)await page.waitForFunction(()=>Account.state()?.data?.['tb-builder']?.draft?.artists?.length);
    await page.locator('#load').click();
    const modal=page.locator('dialog.music-collection');
    await modal.locator('[data-status]').getByText('Загрузка завершена · Получено: '+size,{exact:true}).waitFor();
    await modal.locator('[data-all]').click();
    await modal.locator('[data-tab=remix]').click(); // All checked tracks are now hidden.
    assert.equal(await modal.locator('[data-id]').count(),0);
    if(slow){
        const completed=gets;
        account.data['tb-builder'].draft.name='С другого устройства';
        const remote=await page.evaluate(()=>loadPersonal(draft.artists[0],catalogMode()).data);
        remote.sets.other={name:'Набор с другого устройства',ids:[rows[0][0].id]};
        account.data['tb-track-collections']=[remote];
        account.data.profile={nickname:'Remote profile'};account.revision++;
        await modal.locator('input[type=search]').focus();
        await page.waitForTimeout(31500); // Exercise the real 15s account timer twice.
        assert(gets>=completed+2);
        assert.equal(await page.evaluate(()=>draft.name),'С другого устройства');
        offline=true;
    }
    if(quota){
        await page.evaluate(()=>{
            window.realSetItem=Storage.prototype.setItem;
            Storage.prototype.setItem=function(k,v){
                if(k.endsWith(window.failingKey))throw new DOMException('Test quota','QuotaExceededError');
                return window.realSetItem.call(this,k,v);
            };window.failingKey='tb-track-collections';
        });
        await modal.locator('[data-save]').click();
        await modal.getByText(/места в браузере/i).waitFor();
        await page.evaluate(()=>window.failingKey='tb-builder');
        await modal.locator('[data-apply]').click();
        assert(await modal.isVisible());
        assert.equal(await page.evaluate(()=>draft.tracks.length),0);
        const previous=await page.evaluate(()=>{
            Storage.prototype.setItem=window.realSetItem;
            const before=[collectionKey,builderKey,libraryKey].map(k=>localStorage.getItem(Account.scope(k)));
            let low=0,high=8*1024*1024;
            while(high-low>1){
                const mid=Math.floor((high+low)/2);
                try{localStorage.setItem('test-quota','x'.repeat(mid));low=mid;}
                catch(error){if(error.name!=='QuotaExceededError')throw error;high=mid;}
            }
            localStorage.setItem('test-quota','x'.repeat(low-1500));
            return before;
        });
        await modal.locator('[data-apply]').click();
        await modal.getByText(/места в браузере/i).waitFor();
        assert(await modal.isVisible());
        assert.deepEqual(await page.evaluate(()=>[collectionKey,builderKey,libraryKey].map(k=>localStorage.getItem(Account.scope(k)))),previous);
        await page.evaluate(()=>localStorage.removeItem('test-quota'));
    }
    await modal.locator('[data-save]').click();
    assert.equal(await page.evaluate(()=>get(collectionKey,[]).reduce((n,r)=>n+r.selected.length,0)),size);
    if(slow)await modal.locator('[data-sync-notice]').getByText(/Сохранение на сервере отложено/).waitFor();
    await modal.locator('[data-apply]').click();
    await modal.waitFor({state:'detached'});
    assert.deepEqual(await page.evaluate(()=>draft.tracks.map(t=>t.id).sort()),ids);
    assert.deepEqual(await page.evaluate(()=>get('tb-builder',{}).draft.tracks.map(t=>t.id).sort()),ids);
    await page.locator('.catalog-panel .chip').getByText(size+' записей',{exact:true}).waitFor();
    if(slow){
        assert.match(await page.evaluate(()=>Account.syncWarning()),/отложено/);
        // A second device commits after Apply, before the queued PUT. Force a 409 and reconcile.
        account.data['tb-builder'].draft.quota=37;
        account.data['tb-track-collections'][0].sets.other.name='Обновлённый набор';
        account.revision++;
        offline=false;await page.evaluate(()=>Account.sync());
        await page.waitForFunction(n=>Account.state()?.data?.['tb-builder']?.draft.tracks.length===n,size);
        assert.equal(await page.evaluate(()=>draft.quota),37);
        assert.equal(account.data['tb-builder'].draft.name,'С другого устройства');
        assert.equal(account.data['tb-track-collections'][0].sets.other.name,'Обновлённый набор');
        assert.equal(account.data['tb-track-collections'].reduce((n,r)=>n+r.selected.length,0),size);
    }
    if(signed){
        await page.waitForFunction(n=>Account.state()?.data?.['tb-builder']?.draft.tracks.length===n,size);
        assert.equal(account.data['tb-builder'].draft.tracks.length,size);
    }
    await page.reload();await page.locator('#load').waitFor();
    assert.deepEqual(await page.evaluate(()=>draft.tracks.map(t=>t.id).sort()),ids);
    if(signed){
        assert.deepEqual(account.data['tb-builder'].draft.tracks[0].analysis,rows[0][0].analysis);
        if(slow)assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('tb-account:'+Account.state().id+':base')).encoding),'tb-sync-gzip-1');
    }
    assert.deepEqual(errors,[]);
    const bytes=await page.evaluate(()=>new Blob([localStorage.getItem(Account.scope('tb-builder'))]).size);
    console.log(`${signed?'account':'guest'} ${mode} ${size} tracks; builder ${bytes} bytes`);
    await page.close();
}
(async()=>{
    const browser=await chromium.launch({executablePath:process.env.CHROMIUM||undefined});
    try{
        const long={size:1024,signed:true,mode:'all',slow:true};
        if(process.env.TB_REPRO_ONLY){await scenario(browser,long);return;}
        await Promise.all([scenario(browser,long),(async()=>{
            for(const [size,signed,mode] of [[10,false,'musicbrainz'],[100,true,'genius'],[500,false,'all'],[1024,false,'all']]){
                await scenario(browser,{size,signed,mode,quota:size===10});
            }
        })()]);
    }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
