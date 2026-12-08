const {chromium}=require('playwright');
const assert=require('node:assert/strict');

(async()=>{
    const browser=await chromium.launch({executablePath:process.env.CHROMIUM || undefined});
    try {
        const page=await browser.newPage({viewport:{width:1280,height:900}});
        const mb='d3ac145e-4ac6-470f-9177-406bd5735e88',genius='genius-42';
        const mbArtist={id:mb,source:'MusicBrainz',name:'GONE.Fludd',country:'RU',firstAdded:100,lastAdded:200,addedCount:2};
        const gArtist={id:genius,source:'Genius',name:'GONE FLUDD',photo:'https://images.genius.com/artist.jpg',geniusUrl:'https://genius.com/artists/Gonefludd',firstAdded:110,lastAdded:300,addedCount:3};
        const errors=[],sources=[];
        let lookups=0;
        page.on('pageerror',e=>errors.push(e.message));
        await page.addInitScript(([m,g])=>{
            if(sessionStorage.seeded)return;
            sessionStorage.seeded='1';
            localStorage.setItem('tb-artist-library',JSON.stringify([m,g]));
            localStorage.setItem('tb-saved',JSON.stringify([{id:'historical',name:'Ранее сыгранный',tracks:[],rounds:[]}]));
        },[mbArtist,gArtist]);
        await page.route('**/api/catalog/**',route=>{
            const url=new URL(route.request().url()),path=url.pathname, source=path.split('/')[3];
            if(source==='sources')return route.fulfill({json:{musicbrainz:{available:true,name:'MusicBrainz'},genius:{available:true,name:'Genius'}}});
            if(path.endsWith('/identity')){lookups++;return route.fulfill({json:{officialLinks:[gArtist.geniusUrl]}});}
            if(path.endsWith('/collection')){
                sources.push(source);
                const isMB=source==='musicbrainz';
                const base={artist:'GONE.Fludd',artistIds:[isMB?mb:genius],sourceArtists:[isMB?mb:genius],date:'2020-05-01',album:'Album',title:'Original',category:'album',source:isMB?'MusicBrainz':'Genius',catalogProvider:source};
                return route.fulfill({json:{tracks:[{...base,id:isMB?'r1':'g1',url:isMB?'https://musicbrainz.org/recording/test':'https://genius.com/fixture'},...isMB?[]:[{...base,id:'g2',title:'Original (live)',category:'live'}]],next:null}});
            }
            return route.fulfill({json:{artists:[source==='musicbrainz'?mbArtist:gArtist],next:null}});
        });
        page.setDefaultTimeout(7500);
        await page.goto(process.env.TRACKBATTLE_URL||'http://127.0.0.1:8000/');
        await page.waitForFunction(()=>get(libraryKey,[]).length===1 && get(libraryKey,[])[0].memberProfiles?.length===2);
        const first=await page.evaluate(()=>get(libraryKey,[])[0]);
        assert.equal(first.fields.photo,genius);assert.equal(first.addedCount,5);
        assert.equal(first.firstAdded,100);assert.equal(first.lastAdded,300);
        const history=await page.evaluate(async()=>{await DeviceStore.load('tb-saved');return DeviceStore.getItem('tb-saved');});
        const search=async()=>{
            await page.locator('#search').fill('GONE.Fludd');
            await page.locator('#search-form button').click();
            await page.locator('#results .result').first().waitFor();
        };
        await search();
        assert.equal(await page.locator('.result').count(),1);
        assert.equal(await page.locator('.result .catalog-logo').count(),2);
        assert.equal(await page.locator('.result .avatar img').getAttribute('src'),gArtist.photo);
        assert.equal(lookups,1);
        await page.locator('[data-add]').click();
        const dialog=page.locator('dialog.music-collection');
        await dialog.getByText('Загрузка завершена · Получено: 2').waitFor();
        assert.deepEqual(sources.sort(),['genius','musicbrainz']);
        await dialog.locator('[data-all]').click();await dialog.locator('[data-apply]').click();await dialog.waitFor({state:'detached'});
        assert.equal(await page.locator('[data-add]').isDisabled(),true);
        assert.equal(await page.evaluate(()=>draft.tracks.find(t=>t.title==='Original').recordingIds.length),2);
        await page.locator('#catalog-mode').selectOption('musicbrainz');
        await search();
        assert.equal(await page.locator('.result .avatar img').count(),0);
        await page.locator('[data-add]').click();
        await dialog.getByText('Загрузка завершена · Получено: 1').waitFor();
        assert.equal(sources.at(-1),'musicbrainz');
        await dialog.locator('[data-close]').click();
        await page.locator('#catalog-mode').selectOption('all');
        await page.locator('[data-page=library]').click();
        await page.locator('[data-library-profiles]').click();
        page.once('dialog',d=>d.accept());
        await page.locator('[data-separate]').last().click();
        await page.locator('[data-library-card]').nth(1).waitFor();
        assert.equal(await page.locator('[data-library-card]').count(),2);
        await page.reload();await page.locator('[data-library-card]').first().waitFor();
        await page.locator('[data-library-card]').first().waitFor();
        assert.equal(await page.locator('[data-library-card]').count(),2);
        assert.equal(await page.evaluate(async()=>{await DeviceStore.load('tb-saved');return DeviceStore.getItem('tb-saved');}),history);
        await page.locator('[data-library-profiles]').first().click();
        page.once('dialog',d=>d.accept());await page.locator('[data-join-profile]').first().click();
        await page.waitForFunction(()=>document.querySelectorAll('[data-library-card]').length===1);
        assert.equal(await page.locator('[data-library-card]').count(),1);
        assert.equal(await page.evaluate(async()=>{await DeviceStore.load('tb-saved');return DeviceStore.getItem('tb-saved');}),history);
        assert.deepEqual(errors,[]);
        console.log('Persisted migration, provenance, cached matches, combined/strict catalogs, selection and reversible association passed');
    } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
