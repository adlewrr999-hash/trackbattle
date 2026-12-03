/* TrackBattle: deterministic maximum-cardinality matching of non-conflicting edges. */
(function(root){
'use strict';
function rng(seed){let x=seed>>>0||1;return ()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)/4294967296;};}
function shuffle(a,r){a=a.slice();for(let i=a.length-1;i>0;i--){let j=Math.floor(r()*(i+1));[a[i],a[j]]=[a[j],a[i]];}return a;}
function nextPower(n){return 2**Math.ceil(Math.log2(Math.max(2,n)));}
function conflict(a,b){return a.artistIds.some(x=>b.artistIds.includes(x));}
// Edmonds' blossom algorithm for maximum cardinality matching, general undirected graph.
function blossom(g){const n=g.length, match=new Int32Array(n).fill(-1), p=new Int32Array(n),base=new Int32Array(n),used=new Uint8Array(n),marked=new Uint8Array(n),seen=new Uint8Array(n);
function lca(a,b){seen.fill(0);while(true){a=base[a];seen[a]=1;if(match[a]===-1)break;a=p[match[a]];}while(true){b=base[b];if(seen[b])return b;b=p[match[b]];}}
function mark(v,b,child){while(base[v]!==b){marked[base[v]]=marked[base[match[v]]]=1;p[v]=child;child=match[v];v=p[match[v]];}}
function find(s){used.fill(0);p.fill(-1);for(let i=0;i<n;i++)base[i]=i;let q=[s];used[s]=1;for(let h=0;h<q.length;h++){let v=q[h];for(const u of g[v]){if(base[v]===base[u]||match[v]===u)continue;if(u===s||(match[u]!==-1&&p[match[u]]!==-1)){let b=lca(v,u);marked.fill(0);mark(v,b,u);mark(u,b,v);for(let i=0;i<n;i++)if(marked[base[i]]){base[i]=b;if(!used[i]){used[i]=1;q.push(i);}}}else if(p[u]===-1){p[u]=v;if(match[u]===-1){let x=u;while(x!==-1){let pv=p[x],nx=pv===-1?-1:match[pv];match[x]=pv;if(pv!==-1)match[pv]=x;x=nx;}return true;}let m=match[u];used[m]=1;q.push(m);}}}return false;}
// Cheap greedy initialization, then augment to the exact optimum.
for(let v=0;v<n;v++)if(match[v]===-1)for(const u of g[v])if(match[u]===-1){match[v]=u;match[u]=v;break;}
for(let i=0;i<n;i++)if(match[i]===-1)find(i);return match;}
function pairRound(tracks,capacity,adaptive,seed){let n=tracks.length;if(n<2)return {pairs:[],byes:tracks.slice(),internal:0};capacity=Math.min(capacity,nextPower(n));let b=capacity-n,r=rng(seed),t=shuffle(tracks,r),pairs=[],byes=[];
if(!adaptive){byes=t.splice(0,b);for(let i=0;i<t.length;i+=2)pairs.push([t[i],t[i+1]]);}else{
// Dummy vertices represent byes, with no dummy-dummy edges. Maximize good real pairs + assigned byes.
let g=Array.from({length:capacity},()=>[]);for(let i=0;i<n;i++)for(let j=i+1;j<capacity;j++)if(j>=n||!conflict(t[i],t[j])){g[i].push(j);g[j].push(i);}let m=blossom(g);
// Ensure every dummy is matched; exchange a real-real good edge if needed without reducing cardinality.
for(let d=n;d<capacity;d++)if(m[d]===-1){let i=m.findIndex((v,k)=>k<n&&v===-1);if(i===-1){i=m.findIndex((v,k)=>k<n&&v>=0&&v<n);if(i===-1)throw Error('Bye allocation failed');m[m[i]]=-1;}m[d]=i;m[i]=d;}
let leftovers=[];for(let i=0;i<n;i++){if(m[i]>=n)byes.push(t[i]);else if(m[i]===-1)leftovers.push(t[i]);else if(i<m[i])pairs.push([t[i],t[m[i]]]);}for(let i=0;i<leftovers.length;i+=2)pairs.push([leftovers[i],leftovers[i+1]]);}
pairs=shuffle(pairs,r).map(p=>r()<.5?p:p.slice().reverse());return {pairs,byes,internal:pairs.filter(p=>conflict(...p)).length};}
function makeRound(tracks,capacity,adaptive,seed,index){let p=pairRound(tracks,capacity,adaptive,(seed+Math.imul(index+1,2654435761))>>>0);return {number:index+1,capacity:Math.min(capacity,nextPower(tracks.length)),byes:p.byes.map(t=>t.id),internal:p.internal,matches:p.pairs.map((a,i)=>({id:`${index+1}-${i+1}`,a:a[0].id,b:a[1].id,score:null}))};}
function create(tracks,slots,adaptive,name){if(tracks.length<2||tracks.length>slots||tracks.length>1024)throw Error('Неверное количество участников');let seed=(Math.random()*4294967296)>>>0;return {id:globalThis.crypto?.randomUUID?.()||String(Date.now()),name,tracks,slots,adaptive,seed,rounds:[makeRound(tracks,slots,adaptive,seed,0)],champion:null,updated:Date.now()};}
function validateScore(score) {
    if (!Number.isInteger(score) || score < 0 || score > 100 || score === 50) {
        throw Error('Выберите победителя');
    }
}

function allTracks(t) {
    return [...t.tracks, ...(t.substitutes ?? [])];
}

function replaceTrack(t, side, reserves = t.reserves ?? [], random = Math.random) {
    const round = t.rounds.at(-1);
    const match = round.matches.find(item => item.score === null);
    if ((!t.rotation && round.number !== 1) || !match || t.champion || t.community || !['a', 'b'].includes(side)) {
        throw Error('Этот трек нельзя заменить.');
    }
    const tracks = allTracks(t);
    const previous = tracks.find(track => track.id === match[side]);
    const opponent = tracks.find(track => track.id === match[side === 'a' ? 'b' : 'a']);
    const artist = previous.replacementArtistId || previous.sourceArtists?.[0] || previous.artistIds[0];
    const used = new Set(tracks.map(track => track.id));
    let candidates = reserves.filter(track => !used.has(track.id) && (t.rotation
        ? track.entrantId === previous.entrantId
        : artist && track.artistIds.includes(artist)));
    const chronological = t.rotation === 'oldest';
    if (chronological && round.number > 1) {
        const previousRound = t.rounds.at(-2);
        const previousIds = new Set([...previousRound.byes, ...previousRound.matches.flatMap(item=>[item.a,item.b])]);
        const played = tracks.find(track=>track.entrantId===previous.entrantId && previousIds.has(track.id));
        const latest = dateBound(played,true);
        candidates = latest ? candidates.filter(track=>dateBound(track,false)>latest) : [];
        if (!candidates.length) throw Error('В запасе нет трека новее того, который играл в прошлом раунде.');
    }
    if (!candidates.length) throw Error('В загруженном каталоге нет свободных треков этого исполнителя для замены.');
    const solo = candidates.filter(track => !track.isCollaboration && new Set(track.artistIds).size === 1 &&
        !/\b(?:feat\.?|ft\.?|featuring)\s/i.test(track.title + ' ' + track.artist));
    const choices = chronological ? (round.number === 1 ? openingChoices(candidates) : candidates) : solo.length ? solo : candidates;
    const replacement = {...choices[Math.floor(random() * choices.length)], replacementArtistId:artist};
    round.internal += Number(conflict(replacement, opponent)) - Number(conflict(previous, opponent));
    round.replaced = true;
    match[side] = replacement.id;
    (t.substitutes ??= []).push(replacement);
    t.updated = Date.now();
    return replacement;
}

function dateBound(track, latest) {
    const date = track?.date?.match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/);
    if (!date) return '';
    return [date[1],date[2] || (latest ? '12' : '01'),date[3] || (latest ? '31' : '01')].join('-');
}

function openingChoices(tracks) {
    const dated = tracks.filter(track=>dateBound(track,false));
    if (!dated.length) return tracks;
    const latestStart = dated.reduce((latest,track)=> {
        const date = dateBound(track,false);
        return date > latest ? date : latest;
    },'');
    const withLaterTrack = dated.filter(track=>dateBound(track,true)<latestStart);
    return withLaterTrack.length ? withLaterTrack : dated;
}

function rotateEntrants(t, winners, nextRound) {
    if (!t.rotation) return winners;
    const groups = new Map(t.tracks.map(track => [track.entrantId, [track]]));
    for (const track of t.reserves ?? []) groups.get(track.entrantId).push(track);
    const known = new Set(allTracks(t).map(track => track.id));
    const played = new Set(t.rounds.flatMap(round => [
        ...round.byes, ...round.matches.flatMap(match => [match.a,match.b]),
    ]));
    const random = rng(t.seed + Math.imul(nextRound, 1597334677));
    return winners.map(winner => {
        const group = groups.get(winner.entrantId);
        let candidates;
        if (t.rotation === 'oldest') {
            const previousDate = dateBound(winner,true);
            candidates = previousDate ? group.filter(track => dateBound(track,false) > previousDate) : [];
        } else {
            const others = group.filter(track => track.id !== winner.id);
            const unplayed = others.filter(track => !played.has(track.id));
            candidates = unplayed.length ? unplayed : others;
        }
        const chosen = candidates.length ? candidates[Math.floor(random()*candidates.length)] : winner;
        if (!known.has(chosen.id)) {
            (t.substitutes ??= []).push(chosen);
            known.add(chosen.id);
        }
        return chosen;
    });
}

function finishRound(t, round) {
    if (round.matches.some(match => match.score === null)) return;
    const ids = [...round.byes, ...round.matches.map(match => match.score > 50 ? match.a : match.b)];
    if (ids.length === 1) {
        t.champion = ids[0];
    } else {
        const tracks = new Map(allTracks(t).map(track => [track.id, track]));
        const winners = rotateEntrants(t, ids.map(id => tracks.get(id)), t.rounds.length);
        t.rounds.push(makeRound(winners, round.capacity / 2, t.adaptive, t.seed, t.rounds.length));
    }
}

function advance(t, score) {
    validateScore(score);
    const round = t.rounds.at(-1);
    const match = round.matches.find(match => match.score === null);
    if (!match || t.champion) throw Error('Нет открытых матчей');
    match.score = score;
    finishRound(t, round);
    t.updated = Date.now();
    return t;
}

function editResult(t, roundIndex, matchId, score) {
    validateScore(score);
    const round = t.rounds[roundIndex];
    const match = round?.matches.find(match => match.id === matchId);
    if (t.community || !match || match.score === null) throw Error('Результат недоступен для изменения');
    const changedWinner = (match.score > 50) !== (score > 50);
    match.score = score;
    if (changedWinner) {
        t.rounds.splice(roundIndex + 1);
        t.champion = null;
        finishRound(t, round);
    }
    t.updated = Date.now();
    return t;
}
function undo(t){if(!t.rounds.some(r=>r.matches.some(m=>m.score!==null)))return t;t.champion=null;while(t.rounds.length>1&&!t.rounds.at(-1).matches.some(m=>m.score!==null))t.rounds.pop();let m=t.rounds.at(-1).matches.filter(x=>x.score!==null).at(-1);if(m)m.score=null;t.updated=Date.now();return t;}
root.TB={rng,shuffle,nextPower,conflict,blossom,pairRound,makeRound,create,advance,editResult,undo,allTracks,replaceTrack,openingChoices};if(typeof module!=='undefined')module.exports=root.TB;
})(globalThis);
