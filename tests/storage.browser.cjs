const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const site=process.env.TRACKBATTLE_URL||'http://127.0.0.1:8000/';
(async()=>{
    const ctx=await chromium.launchPersistentContext('',{executablePath:process.env.CHROMIUM||undefined});
    try{
        const page=await ctx.newPage(),errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        await page.addInitScript(()=>{
            if(sessionStorage.getItem('seeded'))return;
            sessionStorage.setItem('seeded','1');
            const original=JSON.stringify([{id:'fixture',kind:'playlist',name:'old',memo:'x'.repeat(4.8*1024*1024)}]);
            localStorage.setItem('tb-music-references',original);
            let quota=false;try{localStorage.setItem('tb-builder','z'.repeat(500000));}catch(e){quota=e.name==='QuotaExceededError';}
            if(!quota)throw Error('Legacy quota did not fail');
            localStorage.setItem('tb-account:fixture:profile',JSON.stringify({nickname:'Private'}));
            const remove=Storage.prototype.removeItem;
            Storage.prototype.removeItem=function(k){
                if(k==='tb-music-references')throw Error('fixture migration interruption');
                return remove.call(this,k);
            };
        });
        await page.goto(site);await page.getByText(/fixture migration interruption/).waitFor();
        assert(await page.evaluate(()=>localStorage.getItem('tb-music-references').length>4e6));
        await page.reload();await page.locator('#load').waitFor();
        assert.equal(await page.evaluate(()=>localStorage.getItem('tb-music-references')),null);
        const metrics=await page.evaluate(async()=>{
            await DeviceStore.load('tb-music-references');
            if(get('tb-music-references',[])[0].memo.length!==Math.floor(4.8*1024*1024))throw Error('Migration lost data');
            const tracks=Array.from({length:10000},(_,i)=>({id:'s'+i,title:'Песня '+i,artist:'Artist '+i%4,artistIds:['a'+i%4],
                source:i%2?'Genius':'MusicBrainz',date:'2022',category:'album',sourceArtists:['a'+i%4],
                analysis:{algorithm:'metadata-2',flags:[],analyzed:1,version:['original'],versionEvidence:[{axis:'version',reason:'Fixture'}]}}));
            const artists=Array.from({length:4},(_,i)=>({id:'a'+i,name:'Artist '+i}));
            const started=performance.now();
            const groups=artists.map(a=>({id:a.id+'|all',selected:tracks.filter(t=>t.artistIds.includes(a.id)).map(t=>t.id),custom:{},settings:{},sets:{},patches:{},joins:{},apart:[],excluded:[]}));
            draft={...draft,artists,tracks};
            await writeLocalBatch([[builderKey,builderSnapshot()],[collectionKey,groups]]);
            const catalogMs=Math.round(performance.now()-started);
            const tour=E.create(tracks.slice(0,1024),1024,false,'Fixture');
            const historyStart=performance.now();
            for(let i=0;i<32;i++)await DeviceStore.saveTournament('tb-saved',{...tour,id:'tour'+i,name:'Tournament '+i});
            const historyMs=Math.round(performance.now()-historyStart);
            const before=await DeviceStore.diagnostics('');
            // Change the current catalog version independently of the played tournament.
            draft.tracks[0].title='Revised';await writeLocalBatch([[builderKey,builderSnapshot()]]);
            await DeviceStore.load('tb-saved');
            const games=get('tb-saved',[]);
            if(games.length!==32||games[0].tracks.length!==1024||games[0].tracks[0].title==='Revised')throw Error('Historical snapshot mutated');
            const backup=await DeviceStore.scopedBackup('');
            if(Object.keys(backup.values).some(k=>k.startsWith('tb-account:')))throw Error('Scope leak');
            await DeviceStore.commit([['tb-track-collections','[]']]);
            await DeviceStore.restore(backup,'');
            if(get(collectionKey,[]).reduce((n,g)=>n+g.selected.length,0)!==10000)throw Error('Restore lost IDs');
            await DeviceStore.cleanCache('');
            const check=await DeviceStore.scopedBackup('');
            if(check.values['tb-saved']!==backup.values['tb-saved'])throw Error('Cache cleanup touched history');
            return {catalogMs,historyMs,usage:before.usage,historyJsonBytes:before.sizes['tb-saved'],builderBytes:before.sizes['tb-builder']};
        });
        console.log('10k tracks, 32 x 1024 snapshots',metrics);
        await page.reload();await page.locator('#load').waitFor();
        assert.equal(await page.evaluate(()=>draft.tracks.length),10000);
        const other=await ctx.newPage();
        // An inactive tab can miss notifications. Its outdated revision must never overwrite the new one.
        await other.addInitScript(()=>{window.BroadcastChannel=undefined;});
        await other.goto(site);await other.locator('#load').waitFor();
        await page.evaluate(()=>writeLocalBatch([['tb-presets',[{name:'Device A'}]]]));
        const conflict=await other.evaluate(async()=>{
            try{await writeLocalBatch([['tb-presets',[{name:'Device B'}]]]);return null;}
            catch{const backup=await DeviceStore.scopedBackup('');
                return [get('tb-presets',[])[0].name,JSON.parse(backup.conflicts.find(r=>r.name==='tb-presets').raw)[0].name];}
        });
        assert.deepEqual(conflict,['Device A','Device B']);
        await page.evaluate(()=>navigator.serviceWorker.ready);
        await ctx.setOffline(true);
        await page.reload();await page.locator('#load').waitFor();
        assert.equal(await page.evaluate(()=>draft.tracks[0].analysis.algorithm),'metadata-2');
        await page.evaluate(async()=>{await DeviceStore.load('tb-saved');active=get('tb-saved',[])[0];openBattle(active);});
        await page.locator('[data-score="70"]').click();await page.locator('#confirm').click();
        await page.waitForFunction(()=>get('tb-saved',[])[0].rounds[0].matches.some(m=>m.score!==null));
        await ctx.setOffline(false);
        // Chromium reserves writes per open database. Set the test quota before opening the database.
        const limited=await ctx.newPage();
        const url=new URL(site);url.hostname=url.hostname==='localhost'?'127.0.0.1':'localhost';
        await limited.goto(url.origin+'/providers/google.svg');
        const cdp=await ctx.newCDPSession(limited);
        await cdp.send('Storage.overrideQuotaForOrigin',{origin:url.origin,quotaSize:192*1024});
        assert((await cdp.send('Storage.getUsageAndQuota',{origin:url.origin})).overrideActive);
        await limited.goto(url.href);await limited.locator('#load').waitFor();
        const quota=await limited.evaluate(async()=>{
            await DeviceStore.commit([['tb-presets','[{"name":"old"}]']]);
            let buffer='';
            for(let n=0;n<256;n++)buffer+=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32768))));
            try{await DeviceStore.commit([['tb-presets',JSON.stringify([{name:buffer}])]]);return 'write succeeded';}
            catch(e){return [e.name,DeviceStore.getItem('tb-presets')];}
        });
        assert.deepEqual(quota,['QuotaExceededError','[{"name":"old"}]']);
        assert.deepEqual(errors,[]);
        console.log('Legacy quota, interrupted migration, both scopes, backup, offline reload and vote, tabs, real IndexedDB quota passed');
    }finally{await ctx.close();}
})().catch(err=>{console.error(err);process.exit(1);});
