const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');

const base = process.env.TRACKBATTLE_URL || 'http://127.0.0.1:8000/';
const spotifyId = 'a'.repeat(22);
const catalogId = '12345678-1234-1234-1234-123456789012';
const secondCatalogId = '12345678-1234-1234-1234-123456789013';

(async () => {
    const browser = await chromium.launch({executablePath:process.env.CHROMIUM || undefined});
    try {
        const page = await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true});
        page.setDefaultTimeout(7500);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(id => {
            if (sessionStorage.getItem('seeded')) return;
            sessionStorage.setItem('seeded','1');
            localStorage.setItem('tb-spotify-artists',JSON.stringify([{id,name:'Same Name'}]));
        },spotifyId);
        let requests = 0;
        await page.route('**/api/**', route => {
            requests++;
            const path = new URL(route.request().url()).pathname;
            if(path === '/api/catalog/sources') return route.fulfill({json:{musicbrainz:{available:true,name:'MusicBrainz'}}});
            if(path.endsWith('/collection')) return route.fulfill({json:{tracks:[],next:null}});
            const artists = path === '/api/catalog/musicbrainz/artists' ? [
                {id:catalogId,name:'Same Name',source:'MusicBrainz',detail:'First result'},
                {id:secondCatalogId,name:'Second Artist',source:'MusicBrainz'},
            ] : [];
            return route.fulfill({json:{artists,configured:true}});
        });

        await page.goto(base);
        await page.locator('#search').fill('Same Name');
        await page.locator('#search-form button').click();
        await page.locator('[data-add]').first().click();
        await page.locator('[data-close]').click();
        assert.equal(await page.evaluate(()=>get(libraryKey,[]).length),2,'same names must stay distinct');
        await page.locator('[data-add]').last().click();
        await page.locator('[data-close]').click();
        await page.locator('[data-delartist]').first().click();
        await page.evaluate(()=>DeviceStore.flush());
        await page.reload();await page.locator('#load').waitFor();
        await page.locator('#artist-history summary').click();
        await page.locator('#artist-history-search').fill('Same Name');
        const prior = requests;
        await page.locator('[data-quick-artist]').filter({hasText:'First result'}).click();
        assert.equal(requests,prior,'quick add must not call catalogs');
        assert.equal(await page.locator('#artist-history').evaluate(el=>el.open),true);
        assert.equal(await page.locator('[data-quick-artist]').filter({hasText:'First result'}).isDisabled(),true);
        const record = await page.evaluate(id=>get(libraryKey,[]).find(a=>a.id===id),catalogId);
        assert.equal(record.addedCount,2);
        assert(record.firstAdded>0 && record.lastAdded>=record.firstAdded);
        assert.match(await page.locator('[data-quick-artist]').filter({hasText:'First result'}).textContent(),/✓/);

        await page.locator('[data-page=library]').click();
        await page.locator('[data-library-delete]').first().click();
        await page.locator('.library-undo').first().waitFor();
        assert.equal(await page.locator('[data-library-card]').count(),2);
        await page.getByRole('button',{name:'Отменить',exact:true}).click();
        await page.locator('[data-library-card]').nth(2).waitFor();
        assert.equal(await page.locator('[data-library-card]').count(),3);
        await page.locator('#library-select').click();
        await page.locator('[data-library-card]').first().click();
        await page.locator('[data-library-card]').last().click();
        await page.getByText('Выбрано: 2',{exact:true}).waitFor();
        await page.locator('#library-start-artists').click();
        await page.getByRole('heading',{name:'Турнир исполнителей',exact:true}).waitFor();
        assert((await page.locator('[data-delartist]').count())>=2);
        if (!await page.locator('#artist-history').evaluate(el=>el.open)) await page.locator('#artist-history summary').click();
        await page.locator('#artist-history-search').clear();
        await page.locator('[data-delartist]').first().click();
        await page.locator('[data-quick-artist]:enabled').first().click();
        assert.equal(requests,prior);
        await page.locator('#artist-history-search').press('Escape');

        await page.setViewportSize({width:390,height:844});
        await page.locator('[data-page=library]').click();
        await page.locator('.library-panel summary').click();
        const download = page.waitForEvent('download');
        await page.locator('#library-export').click();
        const exported=await download;
        assert.equal(exported.suggestedFilename(),'TrackBattle-artists.json');
        const exportedJson=await readFile(await exported.path());
        assert.equal(JSON.parse(exportedJson).artists.length,3);
        await page.locator('#spotify-import').setInputFiles({
            name:'YourLibrary.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({
                artists:[{name:'Same Name',uri:'spotify:artist:'+spotifyId}],
            })),
        });
        await page.getByText('Обработано исполнителей: 1',{exact:true}).waitFor();
        assert.equal(await page.locator('[data-library-card]').count(),3);
        await page.locator('[data-library-delete]').first().click();
        await page.waitForFunction(()=>get(libraryKey,[]).length===2);await page.evaluate(()=>DeviceStore.flush());
        await page.reload();await page.locator('[data-library-card]').first().waitFor();
        assert.equal(await page.locator('[data-library-card]').count(),2,'deleted artist must not migrate again');
        await page.locator('.library-panel summary').click();
        await page.locator('#library-import').setInputFiles({name:'TrackBattle-artists.json',mimeType:'application/json',buffer:exportedJson});
        await page.getByText('Обработано исполнителей: 3',{exact:true}).waitFor();
        assert.equal(await page.locator('[data-library-card]').count(),3);
        await page.locator('#library-select').click();
        await page.locator('[data-library-card]').first().click();
        await page.locator('#library-start-tracks').click();
        await page.getByRole('heading',{name:'Турнир треков',exact:true}).waitFor();
        assert(await page.evaluate(()=>document.documentElement.scrollWidth===innerWidth));
        assert.deepEqual(errors,[]);
        console.log('Artist library migration, verified identity, quick add, undo, export, Spotify merge and both builders passed');
    } finally { await browser.close(); }
})().catch(error => { console.error(error);process.exit(1); });
