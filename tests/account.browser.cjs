const {chromium} = require('playwright');
const assert = require('node:assert/strict');

(async () => {
    const browser = await chromium.launch({executablePath:process.env.CHROMIUM || undefined});
    try {
        const base=process.env.TRACKBATTLE_URL || 'http://127.0.0.1:8000/';
        let state={id:'11111111-1111-4111-8111-111111111111',revision:0,identities:['google'],data:{},nickname:'Fixture'};
        const make = async () => {
            const page = await browser.newPage();
            let signedIn=true;
            await page.route('**/api/account**', async route=>{
                if (!signedIn) return route.continue();
                const path=new URL(route.request().url()).pathname;
                if(path.endsWith('/config')) return route.fulfill({json:{enabled:true,providers:['google','spotify']}});
                if(path.endsWith('/claim')) return route.fulfill({json:{ok:true}});
                if(path.endsWith('/logout')) {
                    signedIn=false;
                    return route.fulfill({json:{ok:true}});
                }
                if(route.request().method()==='PUT'){
                    const value=route.request().postDataJSON();
                    if(value.revision!==state.revision) return route.fulfill({status:409,json:state});
                    state={...state,revision:state.revision+1,data:value.data};
                }
                return route.fulfill({json:state});
            });
            return page;
        };
        const a=await make();
        const errors=[];
        a.on('pageerror',error=>errors.push(error.message));
        await a.addInitScript(()=>localStorage.setItem('tb-artist-library',JSON.stringify([{id:'manual-legacy',name:'Legacy artist'}])));
        await a.goto(base+'#account?auth=ok');
        await a.getByRole('heading',{name:'Личный кабинет'}).waitFor();
        assert.equal(new URL(a.url()).hash,'#account');
        assert.match(await a.locator('#account-status').textContent(),/Вход подтверждён/);
        assert.equal(await a.locator('[data-provider="custom:yandex"]').count(),0);
        await a.locator('#account-profile input[name=nickname]').fill('Saved username');
        await a.locator('#account-profile button').click();
        a.once('dialog',dialog=>dialog.accept());
        await a.locator('#account-import').click();
        await a.waitForFunction(()=>Account.state()?.data?.['tb-artist-library']?.[0]?.name==='Legacy artist');

        await a.evaluate(()=>put('tb-track-collections',[{id:'one|all',selected:['solo'],sets:{one:{name:'Solo',ids:['solo']}}}]));
        await a.waitForFunction(()=>Account.state()?.data?.['tb-track-collections']?.length===1);
        const b=await make();
        await b.goto(base+'#library');
        await b.getByRole('button',{name:'Legacy artist',exact:true}).waitFor();
        await b.getByRole('button',{name:'Saved username',exact:true}).waitFor();
        await a.evaluate(()=>{
            const tracks=[1,2].map(n=>({id:'s'+n,title:'Song '+n,artist:'Artist '+n,artistIds:['a'+n]}));
            active=E.create(tracks,4,false,'Cloud tournament');saveLocal();openBattle(active);
        });
        await a.locator('[data-score="70"]').click();
        await a.locator('#confirm').click();
        await a.waitForFunction(()=>Boolean(Account.state()?.data?.['tb-saved']?.[0]?.champion));
        await b.evaluate(()=>Account.sync());
        await b.locator('[data-page=archive]').click();
        await b.getByText('Cloud tournament',{exact:true}).waitFor();
        await a.locator('#account-access').click();
        await a.locator('#account-logout').click();
        await a.getByRole('button',{name:'Войти',exact:true}).waitFor();
        assert.equal(await a.evaluate(()=>JSON.parse(localStorage.getItem('tb-artist-library'))[0].name),'Legacy artist');
        assert.equal(await a.evaluate(()=>localStorage.getItem('tb-saved')),null);
        const again=await make();
        await again.goto(base+'#account');
        await again.getByRole('heading',{name:'Личный кабинет'}).waitFor();
        assert.equal(await again.evaluate(()=>get('tb-track-collections',[])[0].sets.one.ids[0]),'solo');
        const probe=await browser.newPage();
        await probe.goto(base+'#account-test');
        await probe.getByLabel('Ключ проверки из Render').fill('incorrect-fixture');
        await probe.getByRole('button',{name:'Открыть проверку на час'}).click();
        await probe.waitForFunction(()=>Boolean(document.querySelector('#test-status')?.textContent));
        if (process.env.TRACKBATTLE_BROWSER_TEST_KEY) {
            await probe.getByLabel('Ключ проверки из Render').fill(process.env.TRACKBATTLE_BROWSER_TEST_KEY);
            await probe.getByRole('button',{name:'Открыть проверку на час'}).click();
            await probe.getByText('Закрытая проверка активна в этом браузере.').waitFor();
            assert.equal(await probe.locator('[data-provider]').count(),3);
            assert(await probe.locator('[data-provider="custom:yandex"] img').evaluate(img=>img.complete && img.naturalWidth>0));
            const guest=await browser.newPage();
            await guest.goto(base+'#account');
            await guest.getByRole('heading',{name:'Вход в TrackBattle'}).waitFor();
            assert.equal(await guest.locator('[data-provider]').count(),0);
            const cancelled=await browser.newPage();
            await cancelled.goto(base+'#account?auth=failed');
            await cancelled.waitForFunction(()=>document.querySelector('#account-status')?.textContent.includes('не завершены'));
        }
        assert.deepEqual(errors,[]);
        console.log('Account migration, profile, second browser and per-match sync passed');
    } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exit(1)});
