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
function collectionCatalogs(artist) {
    const allowed=catalogIds(catalogMode());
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
    existing.isGuest ||= incoming.isGuest;
    existing.isCollaboration ||= incoming.isCollaboration;
    return existing;
}
function recordingVersion(t) {
    return [normalized(t.title),normalized(t.evidence),['live','remix','demo','alternate','instrumental','unreleased','snippet'].includes(t.category)?t.category:''];
}
function recordingCredits(t) {
    const ids=t.creditKeys?.length?t.creditKeys:t.artistIds||[];
    return [...new Set(ids.map(id=>artistLookup.get(id)?.entityId||id))].sort();
}
function recordingFingerprint(t) {
    if (!t.length || !t.isrcs?.length || !recordingCredits(t).length) return [];
    return t.isrcs.filter(isrc=>typeof isrc==='string' && isrc.trim()).map(isrc=>JSON.stringify([isrc.toUpperCase(),recordingVersion(t),t.length,recordingCredits(t)]));
}
function recordingIndex(initial=[]) {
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
        const keys=recordingFingerprint(track), ids=[track.id,...(track.recordingIds||[])];
        const credits=recordingCredits(track);
        const title=JSON.stringify([recordingVersion(track),credits]);
        const candidates=byTitle.get(title)||[];
        let found=ids.map(id=>aliases.get(id)).find(Boolean)||keys.map(k=>fingerprints.get(k)).find(Boolean);
        if(!found && credits.length) {
            const matches=candidates.filter(t=>comparable(t,track));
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

async function openCollection(artists,rare=false) {
    if(!['all','extended'].includes(catalogMode())){
        artists=artists.map(a=>strictProfile(a,catalogMode())).filter(Boolean);
        if(!artists.length)return toast('У выбранных исполнителей нет профиля в этом каталоге.');
    }
    if (!artists.length) return toast('Выбери исполнителя.');
    const target=draft, controller=new AbortController();
    const dialog=document.createElement('dialog');
    dialog.className='music-collection';
    const index=recordingIndex(), selected=new Set(), problems=[], groups=new Map();
    const title=artists.length===1 ? artists[0].name : 'Коллекции исполнителей';
    dialog.innerHTML=`<header class="section-top">${artists.length===1?artistAvatar(artists[0]):''}<h2>${esc(title)}</h2><button data-close aria-label="Закрыть">×</button></header>
        <p class="muted">${esc(catalogLabels[catalogMode()])} · ${rare?'Редкие записи':'Дискография'}</p>
        <div class="collection-controls"><input type="search" aria-label="Поиск внутри дискографии" placeholder="Название трека или релиза">
        <select aria-label="Вид коллекции"><option value="all">Все композиции</option><option value="albums">По альбомам</option><option value="year">По годам</option><option value="type">По типам релизов</option><option value="single">Синглы</option><option value="collab">Совместные работы</option></select></div>
        <div class="checks"><label><input type="checkbox" name="guest" checked> Гостевые участия</label><label><input type="checkbox" name="remix"> Без ремиксов</label><label><input type="checkbox" name="live"> Без концертных</label><label><input type="checkbox" name="reissue"> Без переизданий</label></div>
        <p data-status role="status"></p><div class="actions"><button data-all>Выбрать все найденные</button><button data-none>Снять выбор</button></div>
        <div data-list class="collection-list"></div><div class="actions"><button data-prev>←</button><span data-page></span><button data-next>→</button></div>
        <footer class="actions"><button data-apply class="primary" disabled>Добавить в турнир</button></footer>`;
    document.body.append(dialog);
    dialog.onclose=()=>{controller.abort();dialog.remove();};
    const q=s=>dialog.querySelector(s);
    q('[data-close]').onclick=()=>dialog.close();
    const input=q('input[type=search]'), view=q('select');
    let page=0, shown=[], done=false, current='';
    function draw() {
        const items=[...index.records.values()];
        const query=normalized(input.value);
        shown=items.filter(t=>(!query || normalized([t.title,t.artist,t.album,...(t.editions||[]).map(e=>e.title)].join(' ')).includes(query))
            && (!t.isGuest || q('[name=guest]').checked)
            && !(q('[name=remix]').checked && t.category==='remix')
            && !(q('[name=live]').checked && t.category==='live')
            && !(q('[name=reissue]').checked && t.editions?.length && t.editions.every(e=>e.reissue))
            && (view.value!=='single'||t.category==='single'||t.editions?.some(e=>e.type?.includes('Single')))
            && (view.value!=='collab'||t.isCollaboration));
        groups.clear();
        for (const t of shown) {
            let headings=[['','']];
            if (view.value==='albums') headings=(t.editions?.length?t.editions:[{title:t.album||'Релиз не указан',source:t.source}])
                .filter(e=>!q('[name=reissue]').checked || !e.reissue).map(e=>[editionKey(e),e.title||'Без названия']);
            if (view.value==='year') headings=[[year(t)||'Год не указан',year(t)||'Год не указан']];
            if (view.value==='type') headings=[...new Set((t.editions||[]).map(e=>e.type).filter(Boolean))].map(s=>[s,s]);
            if (!headings.length) headings=[[cat[t.category]||'Тип не указан',cat[t.category]||'Тип не указан']];
            for (const [k,label] of headings) {
                if (!groups.has(k)) groups.set(k,{label,tracks:[]});
                groups.get(k).tracks.push(t);
            }
        }
        const ordered=[...groups.values()].sort((a,b)=>String(a.label).localeCompare(String(b.label),'ru'));
        const rows=ordered.flatMap((group,g)=>group.tracks.map(t=>({g,t})));
        const pages=Math.max(1,Math.ceil(rows.length/50));
        page=Math.min(page,pages-1);
        let last=-1;
        q('[data-list]').innerHTML=rows.slice(page*50,page*50+50).map(({g,t})=>{
            const heading=g!==last && ordered[g].label!==''?`<div class="section-top"><strong>${esc(ordered[g].label)}</strong><button data-group="${g}">Выбрать группу</button></div>`:'';
            last=g;
            return heading+`<label class="track-row"><input type="checkbox" data-id="${esc(t.id)}" ${selected.has(t.id)?'checked':''}>${coverThumb(t)}<span class="grow">${esc(t.title)}<small>${esc([t.artist,t.album,t.date,t.source,t.confidence].filter(Boolean).join(' · '))}</small></span></label>`;
        }).join('') || '<p class="muted">Нет записей по текущему фильтру.</p>';
        q('[data-list]').onclick=e=>{
            const group=e.target.closest('[data-group]');
            if(group){ordered[+group.dataset.group].tracks.forEach(t=>selected.add(t.id));draw();}
        };
        q('[data-prev]').disabled=page===0;q('[data-next]').disabled=page+1>=pages;
        q('[data-page]').textContent=(page+1)+' / '+pages;
        q('[data-status]').textContent=[done?(problems.length?'Загрузка неполная':'Загрузка завершена'):current||'Загрузка…','Получено: '+items.length,...problems].join(' · ');
        updateApply();
    }
    function updateApply() {
        const count=shown.filter(t=>selected.has(t.id)).length;
        q('[data-apply]').disabled=!count;
        q('[data-apply]').textContent='Добавить в турнир · '+count;
    }
    q('[data-list]').onchange=e=>{const box=e.target.closest('[data-id]');if(box){if(box.checked)selected.add(box.dataset.id);else selected.delete(box.dataset.id);updateApply();}};
    input.oninput=()=>{page=0;draw();};view.onchange=input.oninput;
    dialog.querySelectorAll('.checks input').forEach(el=>el.onchange=input.oninput);
    q('[data-prev]').onclick=()=>{page--;draw();};q('[data-next]').onclick=()=>{page++;draw();};
    q('[data-all]').onclick=()=>{shown.forEach(t=>selected.add(t.id));draw();};
    q('[data-none]').onclick=()=>{selected.clear();draw();};
    q('[data-apply]').onclick=()=>{
        if (target!==draft) return dialog.close();
        const choices=shown.filter(t=>selected.has(t.id));
        const owners=new Set(choices.flatMap(t=>t.sourceArtists));
        addTournamentArtists(artists.filter(a=>owners.has(a.id)));
        const existing=recordingIndex(draft.tracks);
        const ownerIds=new Map(artists.map(a=>[a.id,draft.artists.find(b=>sameArtist(a,b))?.id||a.id]));
        for (const t of choices) {
            existing.add({...t,sourceArtists:[...new Set(t.sourceArtists.flatMap(id=>[id,ownerIds.get(id)||id]))]});
        }
        draft.tracks=[...existing.records.values()];draft.loaded=true;
        draft.catalogMode=catalogMode();
        draft.types=[...new Set([...draft.types,...choices.map(t=>t.category)])];
        saveBuilder();dialog.close();if(inBuilder())home();toast('Добавлено из коллекции: '+choices.length);
    };
    dialog.showModal();draw();
    await capabilitiesReady;
    if(controller.signal.aborted)return;
    for (const artist of artists) {
        const catalogs=collectionCatalogs(artist);
        if (!catalogs.length) problems.push(artist.name+': требуется подтверждённая карточка в выбранном каталоге.');
        for (const {id,source} of catalogs) {
            const visited=new Set();
            let cursor='0';
            try {
                while(cursor!==null && !controller.signal.aborted) {
                    if(visited.has(cursor)) throw Error('Каталог повторил страницу.');
                    visited.add(cursor);
                    current=artist.name+' · '+catalogServices[source].name;
                    const path='/api/catalog/'+source+'/artists/'+encodeURIComponent(id)+'/collection?cursor='+encodeURIComponent(cursor)+'&rare='+rare;
                    const result=await catalogPage(path,controller.signal);
                    if(controller.signal.aborted)return;
                    for(const t of result.tracks) {
                        const origin=ArtistIdentity.parts(artist).find(p=>p.id===id);
                        const combined=['all','extended'].includes(catalogMode());
                        const portrait=(combined?artist.photo:origin?.photo)||t.artistPhoto;
                        const ids=artistIdentities(artist);
                        const creditIds=(t.artistIds||[]).map(id=>ids.has(id)?artist.id:artistLookup.get(id)?.id||id);
                        index.add({...t,strictCatalog:!combined,creditKeys:creditIds,artistPhoto:portrait||'',sourceArtists:[...new Set([...(t.sourceArtists||[]),artist.id])]});
                    }
                    cursor=result.next??null;draw();
                }
            } catch(error) {
                if(controller.signal.aborted)return;
                problems.push(artist.name+' · '+catalogServices[source].name+': '+error.message+' Часть записей может отсутствовать.');
            }
        }
    }
    done=true;if(!controller.signal.aborted)draw();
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
        throw Error(detail.detail||'Каталог временно недоступен.');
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
