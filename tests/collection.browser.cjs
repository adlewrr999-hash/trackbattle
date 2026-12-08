const {chromium} = require('playwright');
const assert = require('node:assert/strict');

(async () => {
    const browser = await chromium.launch({executablePath:process.env.CHROMIUM || undefined});
    try {
        for(const width of [1440,390]) {
            const page=await browser.newPage({viewport:{width,height:900}});
            page.setDefaultTimeout(7500);
            const artist='10000000-0000-4000-8000-000000000001';
            const pages=[], errors=[];
            page.on('pageerror',err=>errors.push(err.message));
            await page.route('**/api/catalog/**',route=>{
                const url=new URL(route.request().url());
                const source=url.pathname.split('/')[3];
                if(source==='sources')return route.fulfill({json:{
                    musicbrainz:{name:'MusicBrainz',available:true},genius:{name:'Genius',available:true}
                }});
                if(!url.pathname.endsWith('/collection'))return route.fulfill({json:{artists:[
                    {id:source==='genius'?'genius-42':artist,name:'Same name',source:source==='genius'?'Genius':'MusicBrainz'}
                ],next:null}});
                assert.equal(source,'musicbrainz');
                const cursor=url.searchParams.get('cursor');
                pages.push(cursor);
                const track=(id,title,album,extra={})=>({id,title,album,artist:'Same name',artistIds:[artist],
                    source:'MusicBrainz',sourceArtists:[artist],catalogProvider:source,category:'album',date:'2020',
                    editions:[{id:album,title:album,type:'Album',source:'MusicBrainz'}],...extra});
                return route.fulfill({json:cursor==='0'?{
                    tracks:[track('one','Original','First'),track('two','Live','First',{category:'live'})],next:'recordings:0'
                }:{tracks:[track('one','Original','Second'),track('three','Original','Second',{isGuest:true})],next:null}});
            });
            await page.goto(process.env.TRACKBATTLE_URL||'http://127.0.0.1:8000/');
            await page.locator('#search').fill('Same name');
            await page.locator('#search-form button').click();
            const results=page.locator('#results .result');
            await results.first().waitFor();
            assert.equal(await results.count(),2);
            const selectArtist=()=>results.filter({hasText:'MusicBrainz'}).locator('[data-add]').click();
            await selectArtist();
            const modal=page.locator('dialog.music-collection');
            await modal.getByText('Загрузка завершена · Получено: 3').waitFor();
            assert.deepEqual(pages,['0','recordings:0']);
            assert.equal(await page.evaluate(()=>draft.tracks.length),0);
            assert.equal(await modal.locator('[data-id]').count(),3);
            await modal.locator('[data-view]').selectOption('albums');
            assert.equal(await modal.locator('[data-group]').count(),2);
            await modal.locator('[data-filters] summary').click();
            await modal.locator('[name=version]').selectOption('original');
            await modal.locator('[name=role]').selectOption('primary');
            await modal.locator('[data-group]').first().click();
            await modal.locator('[data-sets] summary').click();
            page.once('dialog',d=>d.accept('Мой набор'));
            await modal.locator('[data-set-action=create]').click();
            await modal.locator('[data-tab=remix]').click();
            assert.equal(await modal.locator('[data-id]').count(),0);
            await modal.locator('[data-apply]').click();await modal.waitFor({state:'detached'});
            await page.reload();
            await page.locator('#search').waitFor();
            const saved=await page.evaluate(()=>({mode:draft.catalogMode,tracks:draft.tracks}));
            assert.equal(saved.mode,'all');
            assert.deepEqual(saved.tracks.map(t=>t.id),['one']);
            assert.equal(saved.tracks[0].editions.length,2);
            await page.locator('[data-collection]').first().click();
            await modal.getByText('Загрузка завершена · Получено: 3').waitFor();
            assert(await modal.locator('[data-id=one]').first().isChecked());
            await modal.locator('[data-sets] summary').click();
            assert.match(await modal.locator('[data-set]').textContent(),/Мой набор/);
            await modal.locator('[data-none]').click();
            await modal.locator('[data-set-action=use]').click();
            assert(await modal.locator('[data-id=one]').first().isChecked());
            await modal.locator('[data-view]').selectOption('all');
            await modal.locator('[data-filters] summary').click();
            await modal.locator('[name=version]').selectOption('');
            await modal.locator('[name=role]').selectOption('');
            await modal.locator('[data-edit=one]').click();
            const edit=page.locator('dialog.music-edit');
            await edit.getByText('Совпадения записей',{exact:true}).click();
            await edit.locator('select').selectOption('three');
            await edit.locator('[data-merge]').click();await edit.waitFor({state:'detached'});
            assert.equal(await modal.locator('[data-id]').count(),2);
            await modal.locator('[data-edit=one]').click();
            await edit.getByText('Совпадения записей',{exact:true}).click();
            await edit.locator('[data-split]').click();await edit.waitFor({state:'detached'});
            assert.equal(await modal.locator('[data-id]').count(),3);
            await modal.locator('[data-edit=three]').click();
            await edit.locator('[name=title]').fill('My corrected title');
            await edit.getByRole('button',{name:'Сохранить у меня'}).click();
            await modal.getByText('My corrected title',{exact:false}).first().waitFor();
            page.once('dialog',d=>d.accept('Мой переименованный набор'));
            await modal.locator('[data-set-action=rename]').click();await modal.locator('[data-set] option').filter({hasText:'переименованный'}).waitFor({state:'attached'});
            assert.match(await modal.locator('[data-set]').textContent(),/переименованный/);
            page.once('dialog',d=>d.accept());
            await modal.locator('[data-set-action=remove]').click();await modal.locator('[data-set] option').waitFor({state:'detached'});
            assert.equal(await modal.locator('[data-set] option').count(),0);
            assert.equal(await page.evaluate(()=>draft.tracks.length),1);
            await modal.locator('[data-close]').click();
            const checks=await page.evaluate(()=>{
                const base={title:'One',length:180000,artistIds:['a'],isrcs:['USAAA1200001']};
                const index=recordingIndex();
                for(const row of [{id:'a'},{id:'b'},{id:'remix',category:'remix'},{id:'short',length:150000}]) {
                    index.add({...base,...row});
                }
                const large=recordingIndex();
                for(let i=0;i<1024;i++)large.add({id:'s'+i,title:'Track '+i,artist:'Artist',artistIds:['a']});
                const game=E.create([...large.records.values()],1024,false,'Full collection');
                return {ids:[...index.records.keys()],size:game.tracks.length,firstRound:game.rounds[0].matches.length};
            });
            assert.deepEqual(checks,{ids:['a','remix','short'],size:1024,firstRound:512});
            assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth===innerWidth),true);
            assert.deepEqual(errors,[]);
            await page.close();
        }
        console.log('Desktop/mobile: separate identities, pagination, editions, filters, manual selection and reload passed');
    } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
