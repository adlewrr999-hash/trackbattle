const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const out=process.env.TRACKBATTLE_SCREENSHOTS;
const base=process.env.TRACKBATTLE_URL || 'http://127.0.0.1:8000/';
if (out) fs.mkdirSync(out,{recursive:true});
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM || undefined});
 try {
 const page=await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(7500);
 await page.route('**/api/cover?*',async req=>{
  const url=new URL(req.request().url()).searchParams.get('url');
  const index=Math.max(0,Number(url.match(/art(\d+)/)?.[1])||0);
  const bytes=await page.evaluate(index=>{
   const c=document.createElement('canvas');c.width=c.height=320;const ctx=c.getContext('2d');
   const palette=[['#ae5bd4','#2e114d'],['#31c9d6','#063054'],['#ff965b','#6d2640'],['#63cc8f','#134a38']][index%4];
   const g=ctx.createRadialGradient(206,65,0,180,136,260);g.addColorStop(0,palette[0]);g.addColorStop(1,palette[1]);ctx.fillStyle=g;ctx.fillRect(0,0,320,320);
   ctx.strokeStyle='#fffeea88';ctx.lineWidth=2;ctx.translate(162,147);ctx.rotate(.45*index-.55);
   for(let i=0;i<11;i++){ctx.beginPath();ctx.ellipse(0,0,i*11+11,i*7+8,0,0,Math.PI*2);ctx.stroke();}
   ctx.font='700 18px system-ui';ctx.fillStyle='#fffeea';ctx.fillText(['NIGHT SIGNAL','BLUE CURRENT','GLASS HORIZON','AFTERIMAGE'][index%4],-124,108);
   return c.toDataURL('image/png').split(',')[1];
  },index);
  await req.fulfill({contentType:'image/png',body:Buffer.from(bytes,'base64')});
 });
 const shots=async (name,fullPage=true)=>{if(out) await page.screenshot({path:path.join(out,name+'.png'),fullPage});};
 const noOverflow=async()=>assert(await page.evaluate(()=>document.documentElement.scrollWidth===innerWidth));
 await page.goto(base);
 await page.getByRole('heading',{name:'Турнир треков',exact:true}).waitFor();
 await shots('01-home');
 await page.locator('#focus-artist').click();await page.locator('#search:focus').waitFor();
 await page.locator('#demo').click();
 await page.evaluate(()=>{
  draft.tracks.forEach((t,i)=>{t.coverUrl='https://images.genius.com/art'+(i%4)+'.png';});
  draft.slots=4;draft.mode='equal';draft.name='Night Sessions';home();
 });
 await shots('02-builder');
 await page.evaluate(()=>DeviceStore.flush());await page.reload();
 await page.locator('#preview').click();
 await shots('03-preview');
 await page.locator('#preview-artist').selectOption({index:1});
 await page.locator('#exclude-filtered').click();assert.equal(await page.locator('[data-track]:checked').count(),0);
 await page.locator('#include-filtered').click();assert(await page.locator('[data-track]:checked').count()>0);
 await page.locator('#start').click();await page.locator('.versus').waitFor();
 await page.evaluate(()=>{
  const ids=active.tracks.map(track=>track.id);
  const matches=active.rounds[0].matches;
  for(let i=0;i<matches.length;i++){matches[i].a=ids[i*2];matches[i].b=ids[i*2+1];}
  return saveLocal().then(battle);
 });
 await page.locator('.track-cover:not([hidden])').first().waitFor();
 await page.waitForFunction(()=>getComputedStyle(document.querySelector('.workspace-content')).getPropertyValue('--battle-left-secondary').trim().startsWith('rgb'));
 await page.waitForTimeout(720);await shots('04-arena',false);
 await noOverflow();
 const dimensions=await page.locator('#confirm').boundingBox();
 console.log("Arena vote bottom:",dimensions.y+dimensions.height);
 assert(dimensions.y+dimensions.height<=900,'Desktop vote is below the fold');
 await page.locator('[data-replace]').first().click();
 await page.locator('body').click({position:{x:1200,y:50}});
 const currentTitle=await page.locator('.track-card h2').first().textContent();
 await page.keyboard.press('Shift+ArrowLeft');assert.equal(await page.locator('#left-score').textContent(),'55%');
 await page.locator('[data-score="70"]').click();await page.locator('#confirm').click();
 await page.locator('.versus.decided').waitFor();
 await page.getByText('1 / 3 сыграно').waitFor();
 assert.notEqual(await page.locator('.track-card h2').first().textContent(),currentTitle);
 await page.waitForTimeout(720);await shots('05-next-match',false);
 for(const [width,height] of [[1920,1080],[1366,768],[768,1024],[390,844]]){
  await page.setViewportSize({width,height});await noOverflow();
  await page.locator('#confirm').scrollIntoViewIfNeeded();
  assert(await page.locator('#confirm').isVisible());
 }
 await page.evaluate(()=>scrollTo(0,0));await shots('10-mobile');
 await page.setViewportSize({width:1440,height:900});
 await page.locator('#history').click();await shots('06-bracket');
 await page.locator('#bracket-search').fill('zzzz');
 assert.equal(await page.locator('.rounds .match:visible').count(),0);
 await page.locator('#bracket-search').clear();
 await page.locator('[data-edit-match]').first().click();
 await page.locator('dialog[open] #edit-score').fill('75');
 await page.locator('dialog[open] button[type=submit]').click();
 await page.locator('.rounds').getByText('75%',{exact:true}).waitFor();
 await page.locator('#return').click();
 for(let left=2; left>0; left--){
  await page.locator('[data-score="70"]').click();await page.locator('#confirm').click();
  await page.getByText((4-left)+' / 3 сыграно').waitFor();
 }
 await page.locator('.champion-screen').waitFor();await shots('07-winner');
 await page.locator('#winner-grid').click();await shots('06-bracket');
 await page.locator('#return').click();
 const png=page.waitForEvent('download');await page.locator('#winner-card').click();assert((await png).suggestedFilename().endsWith('.png'));
 await page.locator('#winner-repeat').click();await page.locator('.versus').waitFor();
 assert.equal(await page.evaluate(()=>get('tb-saved',[]).length),2);
 await page.locator('#exit').click();
 await page.locator('[data-archive-status=finished]').click();assert.equal(await page.locator('[data-resume]').count(),1);
 await page.locator('[data-archive-status=""]').click();await shots('08-history');
 await page.locator('[data-page=library]').click();
 const artists=['NEON','ECHO','VANTA'].map((name,i)=>({name,uri:'spotify:artist:'+String(i+1).repeat(22)}));
 await page.locator('.library-panel summary').click();
 await page.locator('#spotify-import').setInputFiles({name:'YourLibrary.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({artists}))});
 await page.getByRole('button',{name:'NEON',exact:true}).waitFor();await shots('09-library');
 await page.locator('#library-select').click();await page.getByRole('button',{name:'NEON',exact:true}).click();
 await page.locator('#library-start-artists').click();await page.getByRole('heading',{name:'Турнир исполнителей',exact:true}).waitFor();
 await page.locator('[data-page=statistics]').click();await page.getByRole('heading',{name:'Статистика',exact:true}).waitFor();
 await page.locator('[data-page=settings]').click();await page.locator('[data-ui-setting=motion]').selectOption('off');
 await page.locator('#preset-form input').fill('Studio test');await page.locator('#preset-form button').click();
 const backup=page.waitForEvent('download');await page.locator('#backup-download').click();assert.equal((await backup).suggestedFilename(),'TrackBattle-backup.json');
 await page.evaluate(()=>{const data=backup();importBackup(data);});
 assert.equal(await page.evaluate(()=>get('tb-saved',[]).length),2);
 await page.evaluate(()=>{
   const tracks=Array.from({length:1024},(_,i)=>({id:'c'+i,title:'Track '+i,artist:'Artist '+i,artistIds:['a'+i]}));
   active=E.create(tracks,1024,false,'Full Size');
   let played=0;while(!active.champion){E.advance(active,70);played++;}
   if(played!==1023||active.rounds.length!==10)throw Error('Incorrect full-size tournament');
   openBattle(active);
 });
 await page.locator('.champion-screen').waitFor();assert.equal(await page.locator('.arena-stages li').count(),10);
 const token=await page.evaluate(()=>get('tb-token',''));
 const shared=await page.request.post(new URL('/api/community',base).href,{headers:{'X-Token':token},data:{
   name:'Shared Studio',slots:4,minimum:1,tracks:[1,2].map(n=>({id:'s'+n,title:'Shared '+n,artist:'Artist '+n,artistIds:['a'+n]}))
 }});
 assert(shared.ok(),await shared.text());
 const sharedId=(await shared.json()).id;
 await page.goto(new URL('#community/'+sharedId,base).href);
 await page.locator('[data-score="70"]').click();
 await page.locator('#confirm').click();
 await page.locator('#close-match:enabled').waitFor();
 page.once('dialog',dialog=>dialog.accept());
 await page.locator('#close-match').click();
 await page.locator('.champion-screen').waitFor();
 assert(await page.evaluate(()=>get('tb-community-history',[]).some(t=>t.name==='Shared Studio'&&t.champion)));
 await page.setViewportSize({width:390,height:844});
 for(const route of ['home','archive','library','settings','statistics']){
   await page.locator(`[data-page="${route}"]`).click();
   await noOverflow();
 }
 assert.deepEqual(errors,[]);
 console.log('TrackBattle studio browser flow passed');
 }finally{await browser.close()}
})().catch(err=>{console.error(err);process.exit(1)});
