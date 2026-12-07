const {chromium}=require('playwright');
const assert=require('node:assert/strict');

(async()=>{
    const browser=await chromium.launch({executablePath:process.env.CHROMIUM || undefined});
    try{
        const base=process.env.TRACKBATTLE_URL||'http://127.0.0.1:8000/';
        const page=await browser.newPage({viewport:{width:390,height:844}});
        const errors=[];page.on('pageerror',e=>errors.push(e.message));
        const login={id:'00000000-0000-4000-8000-000000000001',revision:0,identities:[],data:{},nickname:'Fixture',catalogModerator:true};
        await page.route('**/api/account**',r=>r.fulfill({json:r.request().url().endsWith('/config')?{enabled:true,providers:[]}:login}));
        // Browser contract fixtures only. PostgreSQL, actual HTTP guards and mutations have separate API tests.
        let reviewed=false;
        const row={id:'a',title:'Test recording',artist:'Fixture',url:'',facets:{evidence:[]},metadata:{isrcs:[]},analysis:{flags:['Статус выпуска не подтверждён'],suggestions:[]},fingerprint:'a'.repeat(64),revision:0};
        await page.route('**/api/ai/lab**',async r=>{
            if(r.request().method()==='POST'){
                const d=r.request().postDataJSON();assert.equal(d.items[0].id,'a');assert.deepEqual(d.labels,{version:['demo']});
                if(d.preview){assert.equal(d.preview,'verified');reviewed=true;return r.fulfill({json:{saved:1}});}
                return r.fulfill({json:{preview:'verified',titles:[row.title]}});
            }
            return r.fulfill({json:{total:1,analyzed:1,labels:{confirmed:+reviewed},queue:reviewed?[]:[row],more:false,
                models:[],active:'rules',rules:'metadata-2',relations:[],identity:[],proposals:[],moderation:[],audit:[],distribution:[]}});
        });
        await page.goto(base+'#account');
        await page.getByRole('button',{name:'TrackBattle AI Lab'}).click();
        const lab=page.locator('dialog.ai-lab');
        await lab.locator('[data-row]').check();await lab.locator('[data-labels] [value="demo"]').check();
        await lab.locator('[data-evidence]').fill('Reviewed metadata fixture');
        await lab.locator('[data-preview]').click();
        assert.equal(reviewed,false);
        await lab.getByRole('button',{name:'Подтвердить разметку'}).click();
        await lab.getByText('Записей для этих условий нет.').waitFor();
        assert(reviewed);
        assert.equal(await lab.evaluate(d=>d.scrollWidth<=d.clientWidth+1),true);
        await lab.locator('[data-close]').click();
        await page.locator('[data-page=statistics]').click();
        const toggle=page.getByLabel('Учитывать мои сравнения');assert.equal(await toggle.isChecked(),false);
        await toggle.check();await page.getByText('Пока нет сыгранных сравнений.').waitFor();await toggle.uncheck();
        const result=await page.evaluate(()=>{
            const t={tracks:[{id:'one',title:'One',artistIds:['a']},{id:'two',title:'Two',artistIds:['b']}],rounds:[{matches:[{a:'one',b:'two',score:75}]}]};
            const before=JSON.stringify(t),r=preferenceRatings([t]),pairs=practicePairs(t.tracks,'close',r.ratings);
            return [r.ratings.get('one').value,r.ratings.get('two').value,pairs.length,before===JSON.stringify(t)];
        });
        assert.deepEqual(result,[1506,1494,1,true]);
        assert.deepEqual(errors,[]);console.log('Mobile AI Lab review, preview, personal Elo and opt-out passed');
    }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
