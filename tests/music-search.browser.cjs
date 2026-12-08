const {chromium}=require('playwright');
const assert=require('node:assert/strict');

(async()=>{
    const browser=await chromium.launch({executablePath:process.env.CHROMIUM||undefined});
    try{
        const page=await browser.newPage(),errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        const artist={id:'10000000-0000-4000-8000-000000000001',name:'SALUKI',detail:'Russian rapper',source:'MusicBrainz'};
        const other={...artist,id:'10000000-0000-4000-8000-000000000002',name:'Saluki',detail:'Group · NO'};
        const account={id:'11111111-1111-4111-8111-111111111111',revision:0,identities:[],nickname:'Fixture',data:{}};
        let polls=0,slow=true;
        const deep=[];
        await page.route('**/api/account**',r=>{
            if(r.request().url().includes('/config'))return r.fulfill({json:{enabled:true,providers:[]}});
            if(r.request().method()==='PUT'){account.data=r.request().postDataJSON().data;account.revision++;}
            else polls++;
            return r.fulfill({json:account});
        });
        function row(n){return {id:'track-'+n,title:'Test '+n,artist:'SALUKI & Guest',artistIds:[artist.id,'guest'],sourceArtists:[artist.id],
            catalogProvider:'musicbrainz',source:'MusicBrainz',isCollaboration:true,category:'album',matchGrade:'confirmed',date:'2020'};}
        await page.route('**/api/catalog/**',async r=>{
            const url=new URL(r.request().url()),part=url.pathname.split('/').pop();
            if(part==='sources')return r.fulfill({json:{musicbrainz:{name:'MusicBrainz',available:true}}});
            if(part==='query-intent')return r.fulfill({json:{text:'SALUKI',filters:{role:['joint']}}});
            if(part==='artists')return r.fulfill({json:{artists:[artist,other],next:null}});
            if(part==='discovery'){
                const p=url.searchParams;
                assert.equal(p.get('key'),artist.id);
                if(p.get('stage')==='local')return r.fulfill({json:{tracks:[row(1)],next:null,checked:4}});
                if(p.get('stage')==='quick')return r.fulfill({json:{tracks:[row(1),row(2)],next:null,checked:7}});
                deep.push(p.get('cursor'));
                if(p.get('cursor')==='0')return r.fulfill({json:{tracks:[row(3)],next:'page2',checked:3}});
                if(slow)await new Promise(resolve=>setTimeout(resolve,33000));
                return r.fulfill({json:{tracks:[row(4)],next:null,checked:2}}).catch(()=>{});
            }
            return r.fulfill({json:{artists:[]}});
        });
        await page.goto(process.env.TRACKBATTLE_URL||'http://127.0.0.1:3146/');
        await page.locator('#search').fill('SALUKI фиты');
        await page.locator('#search-form button').click();
        await page.locator('[data-person]').first().waitFor();
        assert.equal(await page.locator('[data-person]').count(),2);
        await page.locator('[data-person]').first().click();
        await page.locator('[data-pick="track-2"]').check();
        assert.equal(await page.locator('[data-pick]').count(),2);
        assert.equal(deep.length,0);
        await page.locator('[data-deep]').click();
        await page.locator('[data-pick="track-3"]').waitFor();
        const before=polls;account.data.profile={nickname:'Remote'};account.revision++;
        await page.waitForTimeout(31200);
        assert(polls>before,'account poll must run during search');
        assert(await page.locator('[data-pick="track-2"]').isChecked());
        await page.locator('[data-stop]').click();await page.locator('[data-resume]').waitFor();
        slow=false;await page.locator('[data-resume]').click();
        await page.locator('[data-pick="track-4"]').waitFor();
        assert.deepEqual(deep,['0','page2','page2']);
        await page.locator('[data-group="joint"]').click();
        page.once('dialog',dialog=>dialog.accept('Мои фиты'));
        await page.locator('[data-write="set"]').click();
        await page.getByText('Сохранено в набор · 4').waitFor();
        await page.locator('[data-write="draft"]').click();
        await page.waitForFunction(()=>draft.tracks.length===4 && draft.artists.length===1);
        await page.reload();await page.locator('#load').waitFor();
        assert.equal(await page.evaluate(()=>draft.tracks.length),4);
        const sizes=await page.evaluate(async()=>{await DeviceStore.load(Account.scope(collectionKey));return get(collectionKey,[]).map(r=>Object.values(r.sets)[0].ids.length);});
        assert.deepEqual(sizes,[4]);assert.deepEqual(errors,[]);
        console.log('Homonyms, progressive pages, stop/resume, 31s account poll, selection, set and durable tournament draft passed');
    }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
