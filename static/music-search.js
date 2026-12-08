'use strict';

let musicSearch;
const searchGrades={confirmed:'Подтверждено метаданными',probable:'По пометке источника',candidate:'Кандидат на проверку'};
const searchGroups={joint:'Совместные работы',rare:'Редкие записи',versions:'Альтернативные версии',songs:'Композиции'};

function resetMusicSearch(){
    musicSearch?.controller?.abort();
    musicSearch=null;
}
function currentSearch(s){
    return s && s===musicSearch && s.scope===Account.scope(builderKey) && s.mode===catalogMode();
}
function beginMusicSearch(query,parsed,request){
    const s={query,parsed,mode:catalogMode(),scope:Account.scope(builderKey),profiles:[],artist:null,
        index:recordingIndex(),selected:new Set(),tasks:[],checked:0,local:new Set(),limits:{},saved:new Set(),resolving:true};
    musicSearch=s;
    request.signal.addEventListener('abort',()=>{s.controller?.abort();},{once:true});
    drawMusicSearch();
    DeviceStore.load(Account.scope(collectionKey)).then(()=>{
        if(!currentSearch(s))return;
        for(const entry of get(collectionKey,[])){
            if(entry.id?.endsWith('|'+s.mode))for(const id of entry.selected||[])s.saved.add(id);
        }
        drawMusicSearch();
    }).catch(error=>{if(currentSearch(s)){s.notice=storageMessage(error);drawMusicSearch();}});
    if(!Object.keys(parsed.filters).length && !parsed.album && !parsed.years && !parsed.title && catalogIds(s.mode).includes('musicbrainz')){
        s.tasks.push({source:'musicbrainz',stage:'local',key:'',cursor:'0'});
        runMusicSearch(s);
    }
}
function resolveMusicSearch(profiles){
    const s=musicSearch;
    if(!currentSearch(s))return;
    s.resolving=false;
    const term=musicFold(s.parsed.text);
    s.profiles=profiles.filter(a=>[a.name,...(a.aliases||[])].some(n=>musicFold(n)===term));
    const qualified=Object.keys(s.parsed.filters).length || s.parsed.years || s.parsed.album || s.parsed.title;
    if(!s.profiles.length)s.profiles=profiles.slice(0,8);
    if(s.manual){drawMusicSearch();return;}
    if(s.profiles.length===1 && [s.profiles[0].name,...(s.profiles[0].aliases||[])].some(n=>musicFold(n)===term)){
        chooseSearchArtist(s,s.profiles[0]);
    }else if(!qualified){
        for(const source of catalogIds(s.mode))s.tasks.push({stage:'quick',source,cursor:'0',key:''});
        runMusicSearch(s);
    }
    drawMusicSearch();
}
function chooseSearchArtist(s,artist){
    if(!currentSearch(s))return;
    s.controller?.abort();
    s.artist=artist;s.tasks=[];s.checked=0;s.local.clear();s.selected.clear();s.index=recordingIndex();
    for(const {id:key,source} of collectionCatalogs(artist,s.mode)){
        if(source==='musicbrainz')s.tasks.push({stage:'local',source,key,cursor:'0'});
        s.tasks.push({stage:'quick',source,key,cursor:'0'});
    }
    runMusicSearch(s);
}
async function runMusicSearch(s){
    if(!currentSearch(s)||s.running && !s.controller.signal.aborted)return;
    const ctl=new AbortController();s.controller=ctl;s.running=true;s.paused=false;
    // Round-robin page scheduling. One network request at a time; stop or change scope between pages.
    let budget=30;
    try{
        while(currentSearch(s)&&!ctl.signal.aborted&&budget--){
            const task=s.tasks.find(t=>t.cursor!==null&&!t.error&&!t.held);
            if(!task)break;
            s.active=task;drawMusicSearch();
            const {key,stage,source,cursor}=task;
            const params=new URLSearchParams({q:s.query,key,stage,source,cursor,refresh:Boolean(task.refresh),collaboration:s.collaboration||''});
            try{
                const r=await catalogPage('/api/catalog/discovery?'+params,ctl.signal);
                if(ctl.signal.aborted||!currentSearch(s))return;
                const tracks=r.tracks||[];
                for(const t of tracks){
                    const owned=s.artist?artistIdentities(s.artist):new Set();
                    const item=s.index.add({...t,strictCatalog:s.mode!=='all',
                        creditKeys:(t.artistIds||[]).map(id=>owned.has(id)?s.artist.id:id),
                        recordingIds:[...new Set([...(t.recordingIds||[]),...(t.analysis?.confirmed||[])])]});
                    if(Object.keys(searchGrades).indexOf(t.matchGrade)<Object.keys(searchGrades).indexOf(item.matchGrade))
                        item.matchGrade=t.matchGrade;
                    if(stage==='local'||r.stored)s.local.add(item.id);
                }
                s.checked+=r.checked??tracks.length;
                if(r.next===cursor)throw Error('Источник повторил страницу.');
                task.cursor=r.next??null;
                if(stage==='deep'&&r.stored&&r.stale)task.refreshAfter=true;
                if(!task.cursor&&task.refreshAfter&&!task.refresh){task.cursor='0';task.refresh=true;}
                if(stage==='quick'&&task.cursor&&!s.deep)task.held=true;
                s.tasks.splice(s.tasks.indexOf(task),1);s.tasks.push(task);
            }catch(e){
                if(ctl.signal.aborted)break;
                if(task.stage==='deep'&&task.source==='musicbrainz'&&e.status===409&&!task.restarted){
                    Object.assign(task,{cursor:'0',refresh:false,refreshAfter:false,restarted:true});
                }else task.error=e.message;
            }
        }
    }finally{
        if(currentSearch(s)&&s.controller===ctl){s.running=false;s.active=null;drawMusicSearch();}
    }
}
function searchBucket(t){
    const f=facets(t);
    if(f.status.some(v=>['unreleased','removed','lost','exclusive'].includes(v))||f.version.some(v=>['snippet','demo'].includes(v))||
        f.evidence.some(e=>e.axis==='status'&&['removed','lost'].includes(e.value)))return 'rare';
    if(f.version.some(v=>v!=='original'))return 'versions';
    return f.role.includes('joint')?'joint':'songs';
}
function drawMusicSearch(){
    const out=document.querySelector('#music-discovery'),s=musicSearch;
    if(!out)return;
    if(!currentSearch(s)){out.replaceChildren();return;}
    const rows=[...s.index.records.values()];
    const groups=new Map(), releases=new Map();
    const ranks={confirmed:0,probable:1,candidate:2};
    rows.sort((a,b)=>(ranks[a.matchGrade]-ranks[b.matchGrade])|| (b.matchScore||0)-(a.matchScore||0)||
        Number(musicFold(b.title)===musicFold(s.parsed.text))-Number(musicFold(a.title)===musicFold(s.parsed.text))||
        a.title.localeCompare(b.title,'ru'));
    for(const t of rows){
        const k=searchBucket(t);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(t);
        for(const e of t.editions||[])if(e.title)releases.set(e.id||e.title,e.title);
    }
    const pending=s.tasks.some(t=>t.cursor!==null),keyMap=new Map(rows.map(t=>[t.id,t]));
    const allIds=new Set(draft.tracks.flatMap(trackIds));
    out.innerHTML=`<section class="discovery-results"><div class="actions">
        ${s.artist?'<button data-disc>Дискография · '+esc(s.artist.name)+'</button>':''}
        ${s.artist&&!Object.keys(s.parsed.filters).length&&!s.parsed.title?'<button data-as-title>Искать как название трека</button>':''}
        ${s.artist&&!s.deep?'<button data-deep>Углублённый поиск</button>':''}
        ${s.running?'<button data-stop>Остановить</button>':pending?'<button data-resume>Продолжить поиск</button>':''}</div>
        ${s.profiles.length&&(!s.artist||s.profiles.length>1)?'<p>Уточни профиль исполнителя</p>'+s.profiles.map((a,i)=>'<button data-person="'+i+'">'+esc([a.name,a.detail,a.source].filter(Boolean).join(' · '))+'</button>').join(''):''}
        ${s.artist?`<label class="field">Совместные работы<select data-collab>${previewOptions(Object.entries({all:'Все записи исполнителя',joint:'Все совместные композиции',withGuests:'Собственные треки с гостями',guest:'Гостевые участия',jointRelease:'Совместные релизы'}),s.collaboration||s.parsed.filters.role?.[0]||'all')}</select></label>`:''}
        <p role="status">${s.resolving?'Ищу профили · ':''}Проверено записей: ${s.checked} · Совпадений: ${rows.length} · Из базы: ${s.local.size}${pending?' · Неполная выдача':''}</p>
        <small>${s.tasks.map(t=>esc(catalogServices[t.source]?.name||t.source)+' ('+({quick:'поиск',local:'база',deep:'дискография',credits:'псевдонимы и кредиты'}[t.stage])+') · '+esc(t.error||(!t.cursor?'готово':s.active===t?'загрузка':'ожидает'))).join(' / ')}</small>
        ${!s.resolving&&!s.running&&!s.artist&&!s.profiles.length&&!rows.length?'<p>Совпадений пока нет. Уточни имя или название.</p>':''}
        ${[...groups].map(([key,list])=>`<section><div class="section-top"><h3>${searchGroups[key]} · ${list.length}</h3><button data-group="${key}">Выбрать все</button></div>${list.slice(0,s.limits[key]||20).map(t=>{
            const f=facets(t), id=esc(t.id),added=trackIds(t).some(k=>allIds.has(k)),saved=trackIds(t).some(k=>s.saved.has(k));
            return `<div class="line"><label><input type="checkbox" data-pick="${id}" ${s.selected.has(t.id)?'checked':''}> ${coverThumb(t)} ${esc(t.title)}</label><div>${esc(t.artist)}<small>${esc([t.date?.slice(0,4),(t.sources||[t.source]).join(' / '),...f.version.map(v=>axes.version[v]),...f.status.map(v=>axes.status[v]),searchGrades[t.matchGrade]].filter(Boolean).join(' · '))}</small></div><button data-one="${id}" ${saved?'disabled':''}>${saved?'В коллекции':'В коллекцию'}</button><button data-fast="${id}" ${added?'disabled':''}>${added?'В турнире':'В турнир'}</button></div>`;
        }).join('')}${list.length>(s.limits[key]||20)?'<button data-more="'+key+'">Показать ещё</button>':''}</section>`).join('')}
        ${releases.size?'<details><summary>Альбомы и релизы · '+releases.size+'</summary>'+[...releases.values()].map(esc).join(' · ')+'</details>':''}
        ${s.selected.size?`<div class="actions">Выбрано: ${s.selected.size}<button data-write="collection">Сохранить коллекцию</button><button data-write="set">Создать набор</button><button data-write="draft">Применить к турниру</button></div>`:''}
        <p role="status">${esc(s.notice||'')}</p></section>`;
    out.onchange=e=>{
        if(e.target.matches('[data-collab]')){s.collaboration=e.target.value;s.deep=false;chooseSearchArtist(s,s.artist);return;}
        if(e.target.matches('[data-pick]')){const k=e.target.dataset.pick;if(e.target.checked)s.selected.add(k);else s.selected.delete(k);drawMusicSearch();}};
    out.onclick=e=>{
        const b=e.target.closest('button');if(!b||!currentSearch(s))return;
        if(b.hasAttribute('data-stop')){s.controller.abort();return;}
        if(b.hasAttribute('data-resume')||b.hasAttribute('data-deep')){
            if(b.hasAttribute('data-deep')){
                s.deep=true;
                for(const {id:key,source} of collectionCatalogs(s.artist,s.mode)){
                    s.tasks.push({key,source,stage:'deep',cursor:'0'});
                    if(source==='genius')s.tasks.push({key,source,stage:'credits',cursor:'0'});
                }
            }
            s.tasks.forEach(t=>{delete t.error;delete t.held;});runMusicSearch(s);return;
        }
        if(b.hasAttribute('data-as-title')){
            s.controller?.abort();s.manual=true;s.artist=null;s.deep=false;s.index=recordingIndex();s.selected.clear();s.checked=0;s.local.clear();
            s.tasks=catalogIds(s.mode).flatMap(source=>(source==='musicbrainz'?['local','quick']:['quick']).map(stage=>({stage,source,cursor:'0',key:''})));
            runMusicSearch(s);return;
        }
        if(b.hasAttribute('data-disc')){openCollection([s.artist]);return;}
        if(b.dataset.person!==undefined){s.manual=true;s.deep=false;chooseSearchArtist(s,s.profiles[+b.dataset.person]);return;}
        if(b.dataset.group){for(const t of groups.get(b.dataset.group))s.selected.add(t.id);drawMusicSearch();return;}
        if(b.dataset.more){s.limits[b.dataset.more]=(s.limits[b.dataset.more]||20)+40;drawMusicSearch();return;}
        const one=b.dataset.one||b.dataset.fast;
        if(one||b.dataset.write)saveMusicResults(s,one?[keyMap.get(one)]:rows.filter(t=>s.selected.has(t.id)),b.dataset.write||(b.dataset.fast?'draft':'collection'));
    };
}
async function saveMusicResults(s,rows,action){
    if(s.saving||!rows.length)return;
    const setName=action==='set'?prompt('Название набора',s.query)?.trim().slice(0,120):null;
    if(action==='set'&&!setName)return;
    s.saving=true;
    try{
        await DeviceStore.load(Account.scope(collectionKey));
        if(!currentSearch(s)||Account.leaving())throw Error('Состав аккаунта изменился. Повтори поиск.');
        const owners=new Map();
        for(const t of rows){
            const key=t.sourceArtists?.[0]||t.artistIds?.[0];
            const a=s.artist||artistLookup.get(key)||{id:key,name:t.artistName||t.creditNames?.[key]||t.artist,source:t.source};
            if(!owners.has(a.id))owners.set(a.id,{a,tracks:[]});
            owners.get(a.id).tracks.push(t);
        }
        let list=get(collectionKey,[]);
        for(const {a,tracks} of owners.values()){
            const {data,ids}=loadPersonal(a,s.mode),chosen=tracks.flatMap(trackIds);
            data.selected=[...new Set([...data.selected,...chosen])];
            const picked=new Set(chosen);data.excluded=data.excluded.filter(k=>!picked.has(k));
            for(const t of tracks)data.recordings[t.id]=t;
            if(setName)data.sets[id()]={name:setName,ids:[...picked]};
            data.initialized=true;
            list=[...list.filter(r=>!ids.has(r.id)),data];
        }
        const changes=[[collectionKey,list]];
        let next;
        if(action==='draft'){
            const lineup=prepareTournamentArtists([...owners.values()].map(x=>x.a),draft.artists,s.mode);
            const index=recordingIndex(structuredClone(draft.tracks)),picked=new Set(rows.flatMap(trackIds));
            for(const t of rows)index.add(structuredClone(t));
            next={...draft,loaded:true,artists:lineup.lineup,tracks:[...index.records.values()],
                  types:[...new Set([...draft.types,...rows.map(t=>t.category)])],excluded:draft.excluded.filter(k=>!picked.has(k))};
            changes.push([builderKey,builderSnapshot(next)]);
            if(lineup.count)changes.push([libraryKey,lineup.entries]);
        }
        await writeLocalBatch(changes);
        if(!currentSearch(s))return;
        for(const t of rows)for(const id of trackIds(t))s.saved.add(id);
        if(next){readBuilder();home();}
        s.notice=(action==='draft'?'Применено к турниру':setName?'Сохранено в набор':'Сохранено в коллекцию')+' · '+rows.length;
    }catch(error){s.notice=storageMessage(error);}
    finally{s.saving=false;drawMusicSearch();}
}
