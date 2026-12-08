'use strict';

const matchKey='tb-artist-matches';
const identityEvidence=new Map();
let artistLookup=new Map();

function validArtistDecision(d) {
    return d && typeof d.left==='string' && typeof d.right==='string' && d.left!==d.right &&
        d.id===ArtistIdentity.pair(d.left,d.right) && ['join','apart'].includes(d.state) &&
        Array.isArray(d.profiles) && d.profiles.length===2 && d.profiles.every(validArtist);
}
function matchDecisions() { const data=get(matchKey,[]);return Array.isArray(data)?data.filter(validArtistDecision):[]; }
function saveMatches(changes) {
    if(!changes.length)return true;
    const saved=new Map(matchDecisions().map(d=>[d.id,d]));
    for(const d of changes)saved.set(d.id,d);
    return put(matchKey,[...saved.values()]);
}
const serviceNames={musicbrainz:'MusicBrainz',genius:'Genius',spotify:'Spotify',yandex:'Яндекс Музыка',soundcloud:'SoundCloud',apple:'Apple Music',youtube:'YouTube',vk:'VK'};
function serviceIcons(keys) {
    return [...new Set(keys)].filter(k=>Object.hasOwn(serviceNames,k)).map(key=>{
        const label=serviceNames[key];
        if(!['spotify','musicbrainz','genius'].includes(key))return `<small class="catalog-mark">${esc(label)}</small>`;
        return `<img class="catalog-logo" src="/providers/${key}.svg" title="${esc(label)}" alt="${esc(label)}">`;
    }).join('');
}
function sourceBadges(a) {
    return serviceIcons(ArtistIdentity.parts(a).map(p=>ArtistIdentity.source(p.id)));
}
function strictProfile(a,mode) {
    if(['all','extended','legacy'].includes(mode))return a;
    return ArtistIdentity.parts(a).find(p=>ArtistIdentity.source(p.id)===mode);
}
function trackIdentity(t) {
    return artistLookup.get(t.entrantId)||artistLookup.get(t.providerArtistIds?.[0])||artistLookup.get(t.artistIds?.[0])||artistLookup.get(t.replacementArtistId)||artistLookup.get(t.artistEntityIds?.[0]);
}
function trackPortrait(t) {
    if(t.strictCatalog)return t.artistPhoto||'';
    return trackIdentity(t)?.photo||t.artistPhoto||'';
}
function artistOwns(a,t) {
    const ids=artistIdentities(a);
    return [...(t.sourceArtists||[]),...(t.artistIds||[])].some(id=>ids.has(id));
}
function refreshArtists(updateDraft=true) {
    const decisions=matchDecisions();
    const library=get(libraryKey,[]);
    const migrate=rows=>ArtistIdentity.resolve(rows,decisions).result;
    const merged=migrate(library);
    if(JSON.stringify(merged)!==JSON.stringify(library))put(libraryKey,merged);
    if(updateDraft){
        const entrants=migrate(draft.artists).map(a=>{
            const old=draft.artists.find(p=>p.id===a.id);
            const view={...(strictProfile(a,catalogMode())||a)};
            for(const k of ['quota','from','to'])if(old && old[k]!==undefined)view[k]=old[k];
            return view;
        });
        if(JSON.stringify(entrants)!==JSON.stringify(draft.artists)){draft.artists=entrants;saveBuilder();}
    }
    artistLookup=ArtistIdentity.resolve([...merged,...draft.artists,...decisions.filter(d=>d.state==='join').flatMap(d=>d.profiles||[])],decisions).index;
}
async function resolveArtistRows(rows,signal) {
    const scope=Account.scope(matchKey);
    const decisions=matchDecisions();
    const library=get(libraryKey,[]);
    const pool=[...new Map([...library,...draft.artists,...rows].flatMap(ArtistIdentity.parts).map(p=>[p.id,p])).values()];
    const anchored=ArtistIdentity.resolve(pool,decisions).index;
    const known=new Set(decisions.map(d=>d.id));
    const requested=new Set(rows.flatMap(ArtistIdentity.parts).map(p=>p.id));
    for(const p of pool.filter(a=>ArtistIdentity.source(a.id)==='musicbrainz')) {
        const candidates=pool.filter(x=>ArtistIdentity.source(x.id)!=='musicbrainz' &&
            (requested.has(x.id)||requested.has(p.id)) && ArtistIdentity.similar(x,p) && anchored.get(p.id)!==anchored.get(x.id) && !known.has(ArtistIdentity.pair(p.id,x.id)));
        if(!candidates.length || candidates.every(c=>ArtistIdentity.evidence(p,c)))continue;
        const fetchEvidence=async kind=>{
            const key=p.id+kind, cached=identityEvidence.get(key);
            if(cached && Date.now()-cached.at<86400000)return cached.value;
            const value=await catalogPage('/api/catalog/musicbrainz/artists/'+encodeURIComponent(p.id)+'/identity'+kind,signal);
            if(identityEvidence.size>=400)identityEvidence.delete(identityEvidence.keys().next().value);
            identityEvidence.set(key,{at:Date.now(),value});return value;
        };
        try {
            const info=await fetchEvidence('');
            p.officialLinks=info.officialLinks||p.officialLinks||[];
            p.aliases=[...new Set([...(p.aliases||[]),...(info.aliases||[])])];
            if(candidates.some(c=>c.titles?.length>=2 && !ArtistIdentity.evidence(p,c)))Object.assign(p,await fetchEvidence('?recordings=true'));
        } catch { if(signal.aborted)return []; }
    }
    if(signal.aborted || Account.scope(matchKey)!==scope)return [];
    // Re-read decisions in case the listener corrected a match while the request was running.
    const now=matchDecisions();
    const resolved=ArtistIdentity.resolve(pool,now,true);
    const learned=resolved.found;
    if(learned.length)await saveMatches(learned);
    refreshArtists();
    const seen=new Set(), results=[];
    for(const row of rows) {
        const a=resolved.index.get(row.id)||row;
        if(seen.has(a.entityId||a.id))continue;
        seen.add(a.entityId||a.id);results.push(a);
    }
    return results;
}
async function changeArtistMatch(left,right,join) {
    const changes=[];
    if(join) {
        const a=ArtistIdentity.parts(left)[0], b=ArtistIdentity.parts(right)[0];
        const ids=new Map(ArtistIdentity.parts(left).map(p=>[ArtistIdentity.source(p.id),p.id]));
        if(ArtistIdentity.parts(right).some(p=>ids.has(ArtistIdentity.source(p.id)) && ids.get(ArtistIdentity.source(p.id))!==p.id)) {
            toast('Сначала отдели разные профили одного каталога.');return false;
        }
        changes.push(ArtistIdentity.decision(a,b,'join','Подтверждено пользователем'));
    } else {
        for(const p of ArtistIdentity.parts(left))if(p.id!==right.id)changes.push(ArtistIdentity.decision(p,right,'apart','Разделено пользователем'));
    }
    if(!await saveMatches(changes))return false;
    refreshArtists();
    return true;
}
function reviewArtists(a,options,after) {
    const dialog=document.createElement('dialog');
    const parts=ArtistIdentity.parts(a);
    const peers=options.filter(p=>!sameArtist(a,p) && ArtistIdentity.parts(p).some(x=>!parts.some(y=>ArtistIdentity.source(x.id)===ArtistIdentity.source(y.id))));
    dialog.innerHTML=`<header class="section-top"><h2>${esc(a.name)} · Профили</h2><button data-close>Закрыть</button></header>
    ${parts.map((p,i)=>`<div class="line"><div>${sourceBadges(p)} ${esc(p.name)}<small>${esc(p.detail||p.id)} · ${artistProfileLinks(p)}</small></div>${parts.length>1?`<button data-separate="${i}">Отделить</button>`:''}</div>`).join('')}
    ${peers.length?'<label>Найти второй профиль<input type="search" placeholder="Имя или источник"></label><div data-peers class="scroll"></div>':''}`;
    const reasons=matchDecisions().filter(d=>d.state==='join' && parts.some(p=>p.id===d.left) && parts.some(p=>p.id===d.right));
    if(reasons.length){
        const note=document.createElement('p');note.className='muted';
        note.textContent=reasons.map(d=>d.reason).join(' · ');
        dialog.querySelector('header').after(note);
    }
    const list=dialog.querySelector('[data-peers]');
    const draw=()=>{
        if(!list)return;
        const term=ArtistIdentity.fold(dialog.querySelector('input').value);
        const ranked=peers.map((p,i)=>({p,i})).filter(({p})=>!term || ArtistIdentity.fold(p.name+p.source).includes(term))
            .sort((a1,b)=>Number(ArtistIdentity.similar(a,b.p))-Number(ArtistIdentity.similar(a,a1.p)));
        list.innerHTML=ranked.map(({p,i})=>`<div class="line"><div>${sourceBadges(p)} ${esc(p.name)}<small>${esc(p.detail||p.id)} · ${artistProfileLinks(p)}</small></div><button data-join-profile="${i}">Объединить</button></div>`).join('');
    };
    draw();dialog.querySelector('input')?.addEventListener('input',draw);
    dialog.onclick=async e=>{
        if(e.target.closest('[data-close]'))return dialog.close();
        const split=e.target.closest('[data-separate]'), merge=e.target.closest('[data-join-profile]');
        if(!split&&!merge)return;
        const b=split?parts[+split.dataset.separate]:peers[+merge.dataset.joinProfile];
        if(!confirm((split?'Отделить профиль ':'Подтвердить, что это один исполнитель: ')+b.name+' ('+b.source+')?'))return;
        if(await changeArtistMatch(a,b,!split)){dialog.close();after();}
    };
    document.body.append(dialog);dialog.onclose=()=>dialog.remove();dialog.showModal();
}

let libraryResolution;
function reconcileSavedProfiles() {
    libraryResolution?.abort();
    const rows=get(libraryKey,[]);
    if(!rows.some(a=>ArtistIdentity.parts(a).some(p=>ArtistIdentity.source(p.id)==='musicbrainz')) || rows.length<2)return;
    const controller=new AbortController();
    libraryResolution=controller;
    resolveArtistRows(rows,controller.signal).then(()=>{
        if(controller.signal.aborted || document.querySelector('dialog[open]'))return;
        if(viewPage==='library')artistLibrary();
        else if(inBuilder() && !searchTerm && !document.activeElement?.matches('input,select'))home();
    }).catch(()=>{});
}
