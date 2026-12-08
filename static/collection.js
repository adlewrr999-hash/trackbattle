'use strict';

const catalogLabels={all:'Все источники',musicbrainz:'Только MusicBrainz',genius:'Только Genius',extended:'Расширенный поиск · MusicBrainz и Genius',spotify:'Spotify',yandex:'Яндекс Музыка'};
let catalogServices={musicbrainz:{name:'MusicBrainz',available:true},genius:{available:false},spotify:{available:false},yandex:{available:false}};
function catalogMode() {
    const mode=draft.catalogMode || uiSettings.catalogMode || 'all';
    return mode==='extended'?'all':mode;
}
function catalogOptions(selected) {
    return Object.entries(catalogLabels).filter(([k])=>k!=='extended'||selected==='extended').map(([key,label])=>{
        const enabled=['all','extended'].includes(key) || catalogServices[key]?.available;
        return `<option value="${key}" ${key===selected?'selected':''} ${enabled?'':'disabled'}>${esc(label)}${enabled?'':' · доступ не подключён'}</option>`;
    }).join('');
}
function catalogIds(mode) {
    return (mode==='all'?Object.keys(catalogServices):mode==='extended'?['musicbrainz','genius']:[mode]).filter(key=>catalogServices[key]?.available);
}
function catalogArtistSource(id) {
    if (recordingId.test(id)) return 'musicbrainz';
    return /^(genius|spotify|yandex)-/.exec(id)?.[1];
}
function collectionCatalogs(artist,mode=catalogMode()) {
    const allowed=catalogIds(mode);
    // Old .catalogs entries were name suggestions. Only independently confirmed IDs qualify.
    const ids=artistIdentities(artist);
    return [...ids].map(id=>({id,source:catalogArtistSource(id)}))
        .filter(a=>allowed.includes(a.source));
}
const editionKey=e=>e.source+'|'+(e.id||e.title);
function mergeRecording(existing,incoming) {
    existing.recordingIds=[...new Set([existing.id,incoming.id,...(existing.recordingIds||[]),...(incoming.recordingIds||[])])];
    existing.urls=[...new Set([existing.url,incoming.url,...(existing.urls||[]),...(incoming.urls||[])].filter(Boolean))];
    existing.sources=[...new Set([existing.source,incoming.source,...(existing.sources||[]),...(incoming.sources||[])].filter(Boolean))];
    for (const field of ['sourceArtists','artistIds','releaseIds','isrcs','creditKeys']) {
        existing[field]=[...new Set([...(existing[field]||[]),...(incoming[field]||[])])];
    }
    const editions=new Map([...(existing.editions||[]),...(incoming.editions||[])].map(e=>[editionKey(e),e]));
    existing.editions=[...editions.values()];
    existing.artistPhoto ||= incoming.artistPhoto;
    existing.coverUrl ||= incoming.coverUrl;
    existing.album ||= incoming.album;
    existing.date=[existing.date,incoming.date].filter(Boolean).sort()[0]||'';
    if(incoming.classification){
        const merged=facets(existing),other=facets(incoming);
        for(const [axis,fallback] of [['status','unconfirmed'],['type','unknown'],['version','original'],['role','unknown']]){
            const values=[...new Set([...merged[axis],...other[axis]])];
            merged[axis]=values.length>1?values.filter(v=>v!==fallback):values;
        }
        merged.evidence=[...new Map([...merged.evidence,...other.evidence].map(e=>[JSON.stringify(e),e])).values()];
        existing.classification=merged;
    }
    existing.isGuest ||= incoming.isGuest;
    existing.isCollaboration ||= incoming.isCollaboration;
    return existing;
}
function recordingVersion(t) {
    const title=t.title.replace(/[(\[]\s*(?:feat\.?|ft\.?|featuring)\s+[^)\]]*[)\]]/gi,'').replace(/\s+(?:feat\.?|ft\.?|featuring)\s+[^([\]]*$/i,'');
    return [musicFold(title),musicFold(t.evidence),[...facets(t).version].sort().join('|')];
}
function recordingCredits(t) {
    const ids=t.creditKeys?.length?t.creditKeys:t.artistIds||[];
    return [...new Set(ids.map(id=>artistLookup.get(id)?.entityId||id))].sort();
}
function recordingFingerprint(t) {
    if (!t.length || !t.isrcs?.length || !recordingCredits(t).length) return [];
    return t.isrcs.filter(isrc=>typeof isrc==='string' && isrc.trim()).map(isrc=>JSON.stringify([isrc.toUpperCase(),recordingVersion(t),t.length,recordingCredits(t)]));
}
function recordingIndex(initial=[],apart=new Set()) {
    const records=new Map(), aliases=new Map(), fingerprints=new Map(), byTitle=new Map();
    function comparable(a,b) {
        if(!a.catalogProvider||!b.catalogProvider||a.catalogProvider===b.catalogProvider ||
            a.sources?.includes(b.source) || b.sources?.includes(a.source))return false;
        if(a.isrcs?.length && b.isrcs?.length && !a.isrcs.some(x=>b.isrcs.includes(x)))return false;
        if(a.length && b.length)return Math.abs(a.length-b.length)<=1500;
        const albums=t=>[t.album,...(t.editions||[]).map(e=>e.title)].filter(Boolean).map(normalized);
        return (a.date?.length>=10 && a.date===b.date) ||
            Boolean(year(a) && year(a)===year(b) && albums(a).some(x=>albums(b).includes(x)));
    }
    function add(track) {
        const isolated=apart.has(track.id);
        const keys=isolated?[]:recordingFingerprint(track), ids=isolated?[track.id]:[track.id,...(track.recordingIds||[])].filter(id=>!apart.has(id));
        const credits=recordingCredits(track);
        const title=JSON.stringify([recordingVersion(track),credits]);
        const candidates=byTitle.get(title)||[];
        let found=ids.map(id=>aliases.get(id)).find(Boolean)||keys.map(k=>fingerprints.get(k)).find(Boolean);
        if(!found && credits.length) {
            const matches=isolated?[]:candidates.filter(t=>!apart.has(t.id)&&comparable(t,track));
            if(matches.length===1)found=matches[0];
        }
        const record=found?mergeRecording(found,track):track;
        records.set(record.id,record);
        for(const id of ids)aliases.set(id,record);
        for(const k of keys)fingerprints.set(k,record);
        if(!found){candidates.push(record);byTitle.set(title,candidates);}
        return record;
    }
    for(const t of initial)add(t);
    return {records,add};
}

async function catalogPage(path,signal) {
    for(let attempt=0;;attempt++) {
        const response=await fetch(path,{signal});
        if(response.ok)return response.json();
        const retry=Number(response.headers.get('Retry-After')||2);
        if(attempt===0 && [429,503].includes(response.status) && retry>=0 && retry<=5) {
            await new Promise(resolve=>setTimeout(resolve,retry*1000));signal.throwIfAborted();continue;
        }
        const detail=await response.json().catch(()=>({}));
        throw Object.assign(Error(detail.detail||'Каталог временно недоступен.'),{status:response.status});
    }
}

function spotifyReference(kind,uri,name,artist='') {
    const id=typeof uri==='string' && uri.match(/^spotify:(track|album|playlist):([A-Za-z0-9]{22})$/);
    if(!id || id[1]!==kind || typeof name!=='string' || !name.trim())return null;
    return {id:uri,kind,name:name.trim(),artist:typeof artist==='string'?artist:'',
        url:'https://open.spotify.com/'+kind+'/'+id[2],source:'Spotify · файл пользователя'};
}
async function archiveReferences(data,kinds) {
    const result=[];
    if(kinds.has('tracks')) for(const row of data.tracks??[]) {
        const item=spotifyReference('track',row.uri,row.track,row.artist);
        if(item) result.push(item);
    }
    if(kinds.has('albums')) for(const row of data.albums??[]) {
        const item=spotifyReference('album',row.uri,row.album,row.artist);
        if(item) result.push(item);
    }
    if(kinds.has('playlists')) for(const row of data.playlists??[]) {
        if(typeof row.name!=='string' || !Array.isArray(row.items)) continue;
        const tracks=row.items.map(i=>i.track && spotifyReference('track',i.track.trackUri,i.track.trackName,i.track.artistName)).filter(Boolean);
        let item=spotifyReference('playlist',row.uri,row.name);
        if(!item) {
            const bytes=new TextEncoder().encode(JSON.stringify([row.name,row.lastModifiedDate,tracks.map(t=>t.id)]));
            const digest=await crypto.subtle.digest('SHA-256',bytes);
            item={kind:'playlist',name:row.name,source:'Spotify · файл пользователя',id:'file:'+Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')};
        }
        result.push({...item,tracks});
    }
    return result;
}
function showReferenceShelf(box) {
    const items=get('tb-music-references',[]);
    let count=40;
    const link=t=>safeUrl(t.url)?`<a href="${esc(safeUrl(t.url))}" target="_blank" rel="noopener noreferrer">${esc(t.name)} ↗</a>`:esc(t.name);
    const draw=()=>{
        box.innerHTML=items.length?`<details><summary>Музыка из моих файлов · ${items.length}</summary>${items.slice(0,count).map((t,index)=>
            `<div class="line"><div>${link(t)}<small>${esc(t.artist||({track:'Трек',album:'Альбом',playlist:'Плейлист'}[t.kind]))}</small></div>
            ${t.tracks?.length?`<button data-playlist="${index}">Треки · ${t.tracks.length}</button>`:''}</div>`).join('')}
            ${items.length>count?'<button data-more>Ещё</button>':''}</details>`:'';
        box.querySelector('[data-more]')?.addEventListener('click',()=>{count+=40;draw();box.firstElementChild.open=true;});
        box.querySelectorAll('[data-playlist]').forEach(b=>b.onclick=()=>{
            const dialog=document.createElement('dialog'), playlist=items[+b.dataset.playlist];
            dialog.innerHTML='<header class="section-top"><h2>'+esc(playlist.name)+'</h2><button>Закрыть</button></header><div class="scroll"></div>';
            const list=dialog.querySelector('.scroll');
            let offset=0;
            const more=()=>{
                const part=playlist.tracks.slice(offset,offset+50);
                list.insertAdjacentHTML('beforeend',part.map(t=>'<div class="line">'+link(t)+'</div>').join(''));
                offset+=part.length;
                if(offset<playlist.tracks.length){const next=document.createElement('button');next.textContent='Ещё';next.onclick=()=>{next.remove();more();};list.append(next);}
            };
            more();document.body.append(dialog);dialog.querySelector('button').onclick=()=>dialog.close();dialog.onclose=()=>dialog.remove();dialog.showModal();
        });
    };
    draw();
}
