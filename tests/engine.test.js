const assert=require('node:assert/strict');const E=require('../static/engine.js');
const track=(i,a)=>({id:String(i),title:'Track '+i,artist:'Artist '+a,artistIds:Array.isArray(a)?a:[String(a)]});
function brute(ts,byes){if(!ts.length)return 0;let [a,...r]=ts,best=Infinity;if(byes)best=brute(r,byes-1);for(let i=0;i<r.length;i++)best=Math.min(best,Number(E.conflict(a,r[i]))+brute(r.filter((_,j)=>j!==i),byes));return best;}
let rng=E.rng(42),cases=0;for(let n=2;n<=10;n++)for(let j=0;j<35;j++){let ts=Array.from({length:n},(_,i)=>track(i,[...new Set([String(Math.floor(rng()*4)),...(rng()<.4?[String(Math.floor(rng()*4))]:[])])]));let cap=E.nextPower(n),p=E.pairRound(ts,cap,true,j);assert.equal(p.internal,brute(ts,cap-n));assert.equal(new Set([...p.byes,...p.pairs.flat()].map(t=>t.id)).size,n);assert.equal(p.byes.length,cap-n);cases++}
for(let size of [4,8,16,32,64,128,256,512,1024]){let t=E.create(Array.from({length:size},(_,i)=>track(i,i%4)),size,true,'Test');let count=0;while(!t.champion){E.advance(t,70);count++}assert.equal(count,size-1);assert.equal(t.rounds.length,Math.log2(size));E.undo(t);assert.equal(t.champion,null);E.advance(t,30);assert.ok(t.champion)}
let t=E.create(Array.from({length:438},(_,i)=>track(i,i%3)),512,true,'Incomplete');assert.equal(t.rounds[0].byes.length,74);assert.equal(t.rounds[0].matches.length,182);let n=0;while(!t.champion){E.advance(t,55);n++}assert.equal(n,437);console.log(`${cases} exact-vs-brute-force cases; 9 full sizes; 438-track run; undo: PASS`);

{
    const battle = E.create(Array.from({length: 8}, (_, i) => track(i, i % 3)), 8, true, 'Edit');
    for (let i = 0; i < 7; i++) E.advance(battle, 70);
    const restored = JSON.parse(JSON.stringify(battle));
    const first = restored.rounds[0].matches[0];
    const originalChampion = restored.champion;
    const laterRounds = JSON.stringify(restored.rounds.slice(1));
    assert.throws(() => E.editResult(restored, 0, first.id, 50), /победителя/);
    E.editResult(restored, 0, first.id, 60);
    assert.equal(JSON.stringify(restored.rounds.slice(1)), laterRounds);
    assert.equal(restored.champion, originalChampion);
    E.editResult(restored, 0, first.id, 40);
    assert.equal(restored.champion, null);
    assert.equal(restored.rounds.length, 2);
    assert.equal(restored.rounds[0].matches.filter(m => m.score !== null).length, 4);
    assert.equal(restored.rounds[1].matches.flatMap(m => [m.a, m.b]).includes(first.b), true);
    for (let i = 0; i < 3; i++) E.advance(restored, 30);
    assert.ok(restored.champion);
}
console.log('Saved state, same-winner edit, and changed-winner redraw: PASS');

{
    const original = Array.from({length: 4}, (_, i) => track(i, i % 2));
    const reserves = [track(4, 0), track(5, 1)];
    const battle = E.create(original, 4, true, 'Substitutions');
    E.advance(battle, 70);
    const first = {...battle.rounds[0].matches[0]};
    const activeMatch = battle.rounds[0].matches[1];
    const artist = original.find(t => t.id === activeMatch.a).artistIds[0];
    battle.reserves = reserves;
    const substitute = E.replaceTrack(battle, 'a', reserves, () => 0);
    assert.deepEqual(substitute.artistIds, [artist]);
    assert.deepEqual(battle.rounds[0].matches[0], first);
    assert.throws(() => E.replaceTrack(battle, 'a'), /нет свободных треков/);
    const restored = JSON.parse(JSON.stringify(battle));
    E.advance(restored, 70);
    assert.ok(restored.rounds[1].matches.some(m => [m.a, m.b].includes(substitute.id)));
    assert.throws(() => E.replaceTrack(restored, 'a'), /нельзя заменить/);
    E.advance(restored, 70);
    assert.ok(restored.champion);
    assert.equal(restored.tracks.length, 4);
}
console.log('First-round replacement uses a same-artist reserve and preserves earlier results: PASS');

{
    const first = Array.from({length: 4}, (_, i) => ({...track(i,i), entrantId:String(i), entrantName:'Artist '+i,date:'2020'}));
    const second = first.map((t,i) => ({...t,id:'round2-'+i,title:'New song '+i,date:'2021'}));
    const tournament = E.create(first,4,false,'Artists');
    tournament.rotation = 'oldest';
    tournament.reserves = second;
    E.advance(tournament,70);
    E.advance(tournament,70);
    const opening = tournament.rounds[0].matches.map(m => m.a);
    const final = tournament.rounds[1].matches[0];
    assert.deepEqual([final.a,final.b].sort(),opening.map(id=>'round2-'+id).sort());
    assert(tournament.rounds[0].matches.every(m=>!m.a.startsWith('round2-')));
    const restored = JSON.parse(JSON.stringify(tournament));
    E.advance(restored,70);
    assert.equal(restored.champion,final.a);
    E.editResult(restored,0,restored.rounds[0].matches[0].id,30);
    assert(restored.rounds[1].matches.some(m=>[m.a,m.b].includes('round2-'+restored.rounds[0].matches[0].b)));
}
console.log('Artist tournament rotates songs and preserves round history after restoring and editing: PASS');

{
    const fit = {...track(0,['lead','guest']), replacementArtistId:'guest'};
    const opponent = track(1,'other');
    const battle = E.create([fit,opponent],4,false,'Solo replacement');
    const match = battle.rounds[0].matches[0];
    const side = match.a === fit.id ? 'a' : 'b';
    const solo = track(2,'guest');
    const reserves = [track(3,['guest','another']), track(4,'lead'), solo];
    assert.equal(E.replaceTrack(battle,side,reserves,()=>0).id,solo.id);
    assert.equal(E.replaceTrack(battle,side,reserves,()=>0).id,'3');
}
console.log('Featured entry uses its assigned artist and takes a solo before another feature: PASS');

{
    const first = Array.from({length: 4}, (_, i) => ({...track(i,i), entrantId:String(i), date:'2020'}));
    const reserves = first.flatMap(t => [
        {...t,id:'swap-'+t.id,date:'2019'},
        {...t,id:'older-'+t.id,date:'2018'},
        {...t,id:'same-year-'+t.id,date:'2020-06-05'},
        {...t,id:'newer-'+t.id,date:'2021'},
        {...t,id:'newest-'+t.id,date:'2022'},
        {...t,id:'unknown-'+t.id,date:''},
    ]);
    const battle = E.create(first,4,false,'Random chronology');
    battle.rotation = 'oldest';
    battle.reserves = reserves;
    const match = battle.rounds[0].matches[0];
    const previous = E.allTracks(battle).find(t=>t.id===match.a);
    const swapped = E.replaceTrack(battle,'a',reserves,()=>0);
    assert.equal(swapped.entrantId, previous.entrantId);
    assert.equal(swapped.date,'2019');
    E.advance(battle,70);
    const otherWinner = battle.rounds[0].matches[1].a;
    E.advance(battle,70);
    const final = battle.rounds[1].matches[0];
    const finalists = E.allTracks(battle).filter(t=>[final.a,final.b].includes(t.id));
    assert(Number(finalists.find(t=>t.entrantId===otherWinner).date)>2020);
    assert(finalists.find(t=>t.entrantId===swapped.entrantId).date > swapped.date);
    const side = finalists.find(t=>t.id===final.a).entrantId===otherWinner ? 'a' : 'b';
    const replaced = E.replaceTrack(battle,side,reserves,()=>0);
    assert.equal(replaced.entrantId,otherWinner);
    assert(Number(replaced.date)>2020);
    assert.throws(()=>E.replaceTrack(battle,side),/нет трека новее/);
}
console.log('Artist swaps work in every round and exclude older, same-year, and undated tracks: PASS');
