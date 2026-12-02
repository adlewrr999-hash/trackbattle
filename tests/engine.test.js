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
