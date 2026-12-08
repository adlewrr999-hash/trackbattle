'use strict';

// Genius pages stay in this tab only and expire together after a short browsing session.
const temporaryPages=new Map();
async function readCollectionPage(path,source,refresh,signal){
    if(source!=='genius')return catalogPage(path,signal);
    const key=path.replace(/refresh=(true|false)/,'refresh=false'),now=Date.now();
    const cached=temporaryPages.get(key);
    if(!refresh&&cached&&cached.until>now)return cached.value;
    const value=await catalogPage(path,signal);
    for(const [k,v] of temporaryPages)if(v.until<=now)temporaryPages.delete(k);
    if(temporaryPages.size>=40)temporaryPages.delete(temporaryPages.keys().next().value);
    temporaryPages.set(key,{value,until:now+5*60*1000});
    return value;
}
const collectionKey='tb-track-collections';
const axes={
    status:{official:'Официальный',unreleased:'Неизданный',removed:'Удалённый',exclusive:'Эксклюзив',lost:'Утраченный',unconfirmed:'Не подтверждён'},
    type:{album:'Альбом',single:'Сингл',ep:'EP',mixtape:'Микстейп',compilation:'Сборник',standalone:'Самостоятельная запись',unknown:'Тип неизвестен'},
    version:{original:'Оригинальная',remix:'Ремикс',alternate:'Альтернативная',demo:'Демо',instrumental:'Инструментал',live:'Live',acoustic:'Акустическая',snippet:'Отрывок',extended:'Расширенная',short:'Сокращённая',sped:'Sped up',slowed:'Slowed',remaster:'Ремастер',clean:'Clean',explicit:'Explicit'},
    role:{primary:'Основной исполнитель',joint:'Совместная',guest:'Гостевое участие',unknown:'Роль не подтверждена'}
};
const axisNames={status:'Статус',type:'Тип релиза',version:'Версия',role:'Роль'};
const levels={high:'Высокая',medium:'Средняя',low:'Низкая',personal:'Моя оценка'};
const collectionTabs={all:'Все композиции',official:'Официальные релизы',joint:'Совместные работы',remix:'Ремиксы',rare:'Неизданное',versions:'Другие версии'};
const choicesHtml=options=>Object.entries(options).map(([v,label])=>`<option value="${esc(v)}">${esc(label)}</option>`).join('');
const trackIds=t=>[...new Set([t.id,...(t.recordingIds||[])])];
const cyr='абвгдеёжзийклмнопрстуфхцчшщъыьэюя',latin='a b v g d e yo zh z i y k l m n o p r s t u f kh ts ch sh shch _ y _ e yu ya'.split(' ');
function musicFold(v) {
    return normalized(v).normalize('NFKC').replace(/[а-яё]/g,c=>latin[cyr.indexOf(c)]).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}
function musicContains(text,query){
    const value=musicFold(text), key=musicFold(query);
    if(!key||value.includes(key))return true;
    if(key.length<4||key.includes(' '))return false;
    return value.split(' ').some(word=>{
        if(Math.abs(word.length-key.length)>1)return false;
        let i=0,j=0,errors=0;
        while(i<key.length && j<word.length){
            if(key[i]===word[j]){i++;j++;continue;}
            if(++errors>1)return false;
            if(key.length===word.length && key[i]===word[j+1] && key[i+1]===word[j]){i+=2;j+=2;continue;}
            if(key.length>=word.length)i++;
            if(word.length>=key.length)j++;
        }
        return errors+key.length-i+word.length-j<=1;
    });
}
function facets(track) {
    const category=track.category, origin=track.classification||{};
    const role=[...(track.isCollaboration?['joint']:[]),track.isGuest?'guest':'primary'];
    return {status:origin.status||['unconfirmed'],type:origin.type||[axes.type[category]?category:'unknown'],
        version:origin.version||[axes.version[category]?category:'original'],role:origin.role||role,
        evidence:origin.evidence||[],baseTitle:origin.baseTitle||track.title};
}
function loadPersonal(artist,mode) {
    const id=(artist.entityId||'tb-artist:'+artist.id)+'|'+mode;
    const ids=new Set([id,...[...artistIdentities(artist)].map(key=>'tb-artist:'+key+'|'+mode)]);
    const records=get(collectionKey,[]).filter(r=>validCollection(r)&&ids.has(r.id));
    const data={id,selected:[],excluded:[],recordings:{},sets:{},custom:{},patches:{},joins:{},apart:[],settings:{},initialized:false};
    for(const row of records) {
        for(const k of ['selected','excluded','apart'])data[k]=[...new Set([...data[k],...(row[k]||[])])];
        for(const k of ['sets','custom','patches','joins','settings','recordings'])Object.assign(data[k],row[k]||{});
        data.initialized ||= row.initialized;
    }
    return {data,ids};
}
function editRecording(t, patch, onApply, onPropose) {
    const dialog=document.createElement('dialog'), f=facets(t);
    dialog.className='music-edit';
    dialog.innerHTML=`<form><header class="section-top"><h2>${esc(t.title)}</h2><button type="button" data-close>×</button></header>
    <label>Название<input name="title" required maxlength="500" value="${esc(t.title)}"></label>
    <label>Ссылка<input type="url" name="url" value="${esc(safeUrl(t.url))}" maxlength="1000"></label>
    <div class="facet-edit">${Object.entries(axes).map(([axis,opts])=>`<details><summary>${axisNames[axis]} · ${esc(f[axis].map(v=>opts[v]).join(', '))}</summary>${Object.keys(opts).map(v=>`<label><input type="checkbox" name="${axis}" value="${v}" ${f[axis].includes(v)?'checked':''}> ${opts[v]}</label>`).join('')}</details>`).join('')}</div>
    <details><summary>Основания классификации</summary>${t.analysis?`<p>TrackBattle AI · ${esc(t.analysis.algorithm.slice(0,16))} · ${esc(new Date(t.analysis.analyzed*1000).toLocaleDateString('ru-RU'))}</p>${t.analysis.flags.map(v=>`<small>${esc(v)}</small>`).join('')}${t.analysis.suggestions?.length?`<p>Модель предлагает проверить: ${esc(t.analysis.suggestions.map(k=>axes.version[k]).join(', '))}</p>`:''}`:''}${f.evidence.map(e=>`<p>${esc(axisNames[e.axis])} · ${esc(axes[e.axis]?.[e.value]||e.value)} · ${esc(levels[e.confidence]||'')}<small>${esc(e.reason)} ${safeUrl(e.url)?`<a href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener noreferrer">Источник ↗</a>`:''}</small></p>`).join('')||'Источник не передал подтверждения.'}</details>
    <div class="actions"><button class="primary">Сохранить у меня</button>${onPropose?'<button value="propose">Предложить модератору</button>':''}</div><p role="status"></p></form>`;
    document.body.append(dialog);dialog.onclose=()=>dialog.remove();dialog.querySelector('[data-close]').onclick=()=>dialog.close();
    dialog.querySelector('form').onsubmit=async e=>{
        e.preventDefault();const form=new FormData(e.target), next={...patch}, title=form.get('title').trim(),url=form.get('url').trim();
        if(!title || url && !safeUrl(url).startsWith('https:'))return toast('Проверь название и HTTPS-ссылку.');
        if(title!==t.title)next.title=title;if(url!==(t.url||''))next.url=url;
        for(const axis of Object.keys(axes)){const v=form.getAll(axis);if(!v.length)return toast('Выбери значение для поля «'+axisNames[axis]+'».');if(v.slice().sort().join()!==f[axis].slice().sort().join())next[axis]=v;}
        try{if(e.submitter?.value==='propose')await onPropose(next);else await onApply(next);dialog.close();}
        catch(error){dialog.querySelector('[role=status]').textContent=error.message;}
    };
    dialog.showModal();
}
async function openCollection(artists,rare=false,initial=[]) {
    const mode=catalogMode(),scope=Account.scope(builderKey),controller=new AbortController();
    try{await DeviceStore.load(Account.scope(collectionKey));}catch(error){return toast(storageMessage(error));}
    if(!['all','extended'].includes(mode))artists=artists.map(a=>strictProfile(a,mode)).filter(Boolean);
    if(!artists.length)return toast('Выбери исполнителя из доступного каталога.');
    const persons=artists.map(a=>{
        const person=loadPersonal(a,mode);
        return {...person,baseline:structuredClone({...person.data,recordings:{}})};
    });
    const single=artists.length===1, pref=persons[0].data;
    const owns=(t,i)=>artistOwns(artists[i],t);
    const seeds=new Set(), raw=new Map(), selected=new Set(), excluded=new Set(), savedIds=new Set(), problems=[],expanded=new Set();
    let items=[], page=0, shown=[],done=false,current='',updated=0,tab=rare?'rare':'all',busy=false;
    const dialog=document.createElement('dialog');dialog.className='music-collection';
    dialog.innerHTML=`<header class="section-top">${single?artistAvatar(artists[0]):''}<div class="grow"><h2>${esc(single?artists[0].name:'Коллекции исполнителей')}</h2>${artists.map(sourceBadges).join('')}</div><button data-close aria-label="Закрыть">×</button></header>
    <div class="collection-meta"><span data-totals></span><button data-refresh>Обновить дискографию</button></div>
    <div class="collection-tabs" aria-label="Раздел дискографии">${Object.entries(collectionTabs).map(([key,title])=>`<button data-tab="${key}">${title}</button>`).join('')}</div>
    <div class="collection-controls"><input type="search" aria-label="Поиск внутри дискографии" placeholder="Название трека или релиза"><select data-view aria-label="Вид коллекции">${choicesHtml({all:'Список',families:'Группы версий',albums:'По альбомам и синглам',year:'По годам',type:'По типам релизов',single:'Синглы',collab:'Совместные работы'})}</select></div>
    <div class="actions"><button data-online>Искать трек в каталогах</button><button data-new>+ Своя композиция</button></div>
    <details data-filters><summary>Фильтры и сортировка</summary><div class="facet-grid">
    ${Object.entries(axes).map(([a,o])=>`<label>${axisNames[a]}<select name="${a}"><option value="">Все</option>${choicesHtml(o)}</select></label>`).join('')}
    <label>Год<input name="year" type="number" placeholder="Любой"></label><label>Альбом<input name="album" placeholder="Любой"></label>
    <label>Источник<select name="source"><option value="">Все</option>${choicesHtml(Object.fromEntries(catalogIds(mode).map(k=>[k,catalogServices[k].name])))}</select></label>
    <label>Подтверждение<select name="confidence"><option value="">Любое</option>${choicesHtml(levels)}</select></label>
    <label>В коллекции<select name="saved">${choicesHtml({'':'Все',yes:'Сохранённые',no:'Несохранённые'})}</select></label>
    <label>Сортировка<select name="sort">${choicesHtml({title:'По названию',date:'Сначала новые',old:'Сначала старые',album:'По альбому'})}</select></label></div></details>
    <div class="actions"><select data-action aria-label="Быстрое действие">${choicesHtml({'':'Быстрые действия',official:'Выбрать официальные',all:'Выбрать всю дискографию',original:'Только оригинальные',rare:'Добавить неизданные',instrumental:'Исключить инструменталы',snippet:'Исключить отрывки',duplicates:'Исключить подтверждённые дубликаты'})}</select>
    <button data-all>Выбрать найденные</button><button data-none>Снять выделение</button></div>
    ${single?`<details data-sets><summary>Мои наборы</summary><select data-set aria-label="Сохранённый набор"></select><div class="actions">${Object.entries({use:'Выбрать набор',create:'Создать',update:'Сохранить выбор в набор',rename:'Переименовать',remove:'Удалить'}).map(([k,v])=>`<button data-set-action="${k}">${v}</button>`).join('')}</div></details>`:''}
    <p data-status role="status"></p><div data-list class="collection-list"></div><div class="actions"><button data-prev>←</button><span data-page></span><button data-next>→</button></div>
    <p role="status" data-save-notice></p><p role="status" data-sync-notice></p><footer class="actions"><button data-save>Сохранить коллекцию</button><button data-apply class="primary">Применить к турниру</button></footer>`;
    document.body.append(dialog);const q=s=>dialog.querySelector(s);
    q('[data-sync-notice]').textContent=Account.syncWarning();
    dialog.onclose=()=>{controller.abort();dialog.remove();};q('[data-close]').onclick=()=>dialog.close();
    const input=q('input[type=search]'),view=q('[data-view]'), filters=dialog.querySelector('[data-filters]');
    const filter=k=>filters.querySelector('[name="'+k+'"]').value;
    for(const {data} of persons){
        data.selected.forEach(id=>{selected.add(id);savedIds.add(id);});data.excluded.forEach(id=>excluded.add(id));
        for(const t of Object.values(data.recordings)){addRaw(t);seeds.add(t.id);}
        Object.values(data.custom).forEach(addRaw);
    }
    for(const t of [...draft.tracks.filter(t=>artists.some(a=>artistOwns(a,t))),...initial]){
        if(initial.includes(t) || (!draft.excluded.includes(t.id) && !persons.some(({data},i)=>data.initialized && owns(t,i))))select(t,true);
        addRaw(t);seeds.add(t.id);
    }
    const settings=single?pref.settings:{};
    view.value=settings.view||'all';
    for(const el of filters.querySelectorAll('[name]'))if(settings[el.name]!==undefined)el.value=settings[el.name];
    function addRaw(t) {
        if(!t?.id)return;
        const old=raw.get(t.id);
        if(old)mergeRecording(old,structuredClone(t));else raw.set(t.id,structuredClone(t));
    }
    function rebuild(){
        const patches=Object.assign({},...persons.map(p=>p.data.patches)),joins=Object.assign({},...persons.map(p=>p.data.joins));
        const apart=new Set(persons.flatMap(p=>p.data.apart));
        for(const t of raw.values())if(t.analysis?.rejected?.length)apart.add(t.id);
        for(const t of raw.values()){
            for(const other of t.analysis?.confirmed||[]){
                if(!raw.has(other)||t.id<other||joins[t.id]||apart.has(t.id)||apart.has(other))continue;
                joins[t.id]=other;
            }
        }
        const idx=recordingIndex([],apart),records=idx.records;
        for(const original of raw.values()){
            const t=structuredClone(original),change=patches[t.id];
            t.classification=facets(t);
            if(change){
                for(const k of ['title','url'])if(change[k]!==undefined)t[k]=change[k];
                for(const a of Object.keys(axes))if(change[a]){
                    t.classification[a]=change[a];t.classification.evidence=[...t.classification.evidence.filter(e=>e.axis!==a),...change[a].map(value=>({axis:a,value,confidence:'personal',reason:'Личная поправка',url:t.url}))];
                }
            }
            idx.add(t);
        }
        const byId=new Map([...records.values()].flatMap(t=>trackIds(t).map(id=>[id,t])));
        for(const [child,parent] of Object.entries(joins)){
            const a=byId.get(parent),b=byId.get(child);
            if(a && b && a!==b && records.has(a.id) && records.has(b.id)){mergeRecording(a,b);records.delete(b.id);for(const id of trackIds(b))byId.set(id,a);}
        }
        items=[...records.values()];
    }
    const isSelected=t=>trackIds(t).some(id=>selected.has(id));
    const isSaved=t=>trackIds(t).some(id=>savedIds.has(id));
    function select(t,value){for(const id of trackIds(t)){if(value){selected.add(id);excluded.delete(id);}else{selected.delete(id);excluded.add(id);}}}
    const rareTrack=f=>f.status.some(v=>['unreleased','lost','removed'].includes(v))||f.version.some(v=>['demo','snippet'].includes(v));
    function draw(){
        const query=input.value,yearFilter=filter('year'),album=filter('album'),source=filter('source'),confidence=filter('confidence'),saved=filter('saved'),order=filter('sort');
        const base=Object.fromEntries(Object.keys(axes).map(a=>[a,filter(a)]));
        shown=items.filter(t=>{
            const f=facets(t);
            return (!query||musicContains([t.title,t.artist,t.album,...(t.editions||[]).map(e=>e.title)].join(' '),query)) &&
            (!yearFilter||String(year(t))===yearFilter) && (!album||[t.album,...(t.editions||[]).map(e=>e.title)].some(v=>musicContains(v,album))) &&
            (!source||source===t.catalogProvider||t.sources?.includes(catalogServices[source]?.name)) && (!confidence||f.evidence.some(e=>e.confidence===confidence)) &&
            (!saved||isSaved(t)===(saved==='yes')) && Object.entries(base).every(([a,v])=>!v||f[a].includes(v)) &&
            (view.value!=='single'||f.type.includes('single')) && (view.value!=='collab'||f.role.some(v=>v==='guest'||v==='joint')) &&
            (tab==='all'||tab==='official'&&f.status.includes('official')||tab==='joint'&&f.role.some(v=>v==='guest'||v==='joint')||tab==='remix'&&f.version.includes('remix')||tab==='rare'&&rareTrack(f)||tab==='versions'&&f.version.some(v=>v!=='original'));
        }).sort((a,b)=>(order==='date'?String(b.date||'').localeCompare(a.date||''):order==='old'?String(a.date||'9999').localeCompare(b.date||'9999'):order==='album'?String(a.album||'').localeCompare(b.album||'') : 0)||a.title.localeCompare(b.title,'ru'));
        const groups=new Map();
        for(const t of shown){
            const f=facets(t);
            let labels=[['','']];
            if(view.value==='albums')labels=(t.editions?.length?t.editions:[{title:t.album||'Релиз не указан',source:t.source}]).map(e=>[editionKey(e),e.title]);
            if(view.value==='year')labels=[[String(year(t)||'Год неизвестен'),String(year(t)||'Год неизвестен')]];
            if(view.value==='type')labels=f.type.map(v=>[v,axes.type[v]]);
            if(view.value==='families')labels=[[musicFold(f.baseTitle)+'|'+recordingCredits(t).join(','),f.baseTitle]];
            for(const [key,label] of labels){if(!groups.has(key))groups.set(key,{key,label,tracks:[]});groups.get(key).tracks.push(t);}
        }
        const ordered=[...groups.values()],rows=[];
        ordered.forEach((g,i)=>{
            const grouped=view.value==='families'&&g.tracks.length>1;
            if(grouped && !expanded.has(g.key))rows.push({g:i,head:true});
            else g.tracks.forEach((t,n)=>rows.push({t,g:i,head:n===0&&(grouped||view.value!=='families')}));
        });
        const pages=Math.max(1,Math.ceil(rows.length/50));page=Math.min(page,pages-1);
        q('[data-list]').innerHTML=rows.slice(page*50,page*50+50).map(({t,g,head})=>{
            const group=ordered[g],family=view.value==='families';
            const heading=head&&group.label?`<div class="section-top"><strong>${esc(group.label)}</strong>${family?`<button data-expand="${g}">${expanded.has(group.key)?'Свернуть':'Версии · '+group.tracks.length}</button>`:''}<button data-group="${g}">Выбрать группу</button></div>`:'';
            if(!t)return heading;
            const f=facets(t);
            return heading+`<div class="track-row"><label><input type="checkbox" data-id="${esc(t.id)}" ${isSelected(t)?'checked':''}> ${coverThumb(t)}<span>${esc(t.title)}<small>${esc([t.album,t.date,t.source,...f.status.map(v=>axes.status[v]),...f.version.filter(v=>v!=='original').map(v=>axes.version[v])].filter(Boolean).join(' · '))}</small></span></label><button data-edit="${esc(t.id)}" aria-label="Сведения и исправления">•••</button></div>`;
        }).join('')||'<p class="muted">По этим фильтрам записей нет.</p>';
        q('[data-list]').onclick=e=>{
            const group=e.target.closest('[data-group]'),expand=e.target.closest('[data-expand]'),edit=e.target.closest('[data-edit]');
            if(group)ordered[+group.dataset.group].tracks.forEach(t=>select(t,true));
            else if(expand){const k=ordered[+expand.dataset.expand].key;expanded.has(k)?expanded.delete(k):expanded.add(k);}
            else if(edit)return editTrack(items.find(t=>t.id===edit.dataset.edit));
            else return;
            draw();
        };
        q('[data-prev]').disabled=!page;q('[data-next]').disabled=page+1>=pages;q('[data-page]').textContent=(page+1)+' / '+pages;
        q('[data-status]').textContent=[done?(problems.length?'Загрузка неполная':'Загрузка завершена'):current||'Загрузка…','Получено: '+items.length,...problems].join(' · ');
        q('[data-refresh]').disabled=busy;
        dialog.querySelectorAll('[data-tab]').forEach(b=>b.setAttribute('aria-pressed',String(tab===b.dataset.tab)));
        totals();
    }
    function totals(){
        q('[data-totals]').textContent=`Сохранено: ${items.filter(isSaved).length} · Выбрано: ${items.filter(isSelected).length} · Обновлено: ${updated?new Date(updated*1000).toLocaleString('ru-RU'):'нет данных'}`;
    }
    q('[data-list]').onchange=e=>{if(e.target.dataset.id){const t=items.find(t=>t.id===e.target.dataset.id);select(t,e.target.checked);totals();}};
    const redraw=()=>{page=0;draw();};input.oninput=redraw;view.onchange=redraw;filters.oninput=redraw;
    dialog.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{tab=b.dataset.tab;redraw();});
    q('[data-prev]').onclick=()=>{page--;draw();};q('[data-next]').onclick=()=>{page++;draw();};
    q('[data-all]').onclick=()=>{shown.forEach(t=>select(t,true));draw();};
    q('[data-none]').onclick=()=>{selected.clear();items.forEach(t=>select(t,false));draw();};
    q('[data-action]').onchange=e=>{
        const action=e.target.value;e.target.value='';
        if(action==='duplicates'){rebuild();draw();return;}
        for(const t of items){
            const f=facets(t);
            if(action==='all'||action==='rare'&&rareTrack(f))select(t,true);
            if(action==='official'||action==='original')select(t,action==='official'?f.status.includes('official'):f.version.length===1&&f.version[0]==='original');
            if(['instrumental','snippet'].includes(action)&&f.version.includes(action))select(t,false);
        }draw();
    };
    function prepareCollection(){
        if(scope!==Account.scope(builderKey)||Account.leaving())throw Error('Аккаунт изменился. Открой дискографию в нужном аккаунте.');
        const list=get(collectionKey,[]);
        const updates=persons.map(({data,baseline},i)=>{
            const latest=loadPersonal(artists[i],mode).data;
            // Keep sets and corrections written by another device while this dialog was open.
            for(const k of ['sets','custom','patches','joins']){
                for(const key of new Set([...Object.keys(baseline[k]),...Object.keys(data[k])])){
                    if(JSON.stringify(baseline[k][key])===JSON.stringify(data[k][key]))continue;
                    if(Object.hasOwn(data[k],key))latest[k][key]=data[k][key];
                    else delete latest[k][key];
                }
            }
            latest.apart=[...new Set([...latest.apart,...data.apart])];
            const mine=items.filter(t=>owns(t,i)),known=new Set(mine.flatMap(trackIds));
            latest.selected=[...new Set([...latest.selected.filter(id=>!known.has(id)&&(!baseline.selected.includes(id)||selected.has(id))),...mine.filter(isSelected).flatMap(trackIds)])];
            latest.excluded=[...new Set([...latest.excluded.filter(id=>!known.has(id)),...[...known].filter(id=>excluded.has(id))])];
            const retained=new Set([...latest.selected,...Object.values(latest.sets).flatMap(set=>set.ids)]);
            for(const id of Object.keys(latest.recordings))if(!retained.has(id))delete latest.recordings[id];
            for(const id of retained)if(raw.has(id))latest.recordings[id]=raw.get(id);
            latest.settings={view:view.value,...Object.fromEntries([...filters.querySelectorAll('[name]')].map(e=>[e.name,e.value]))};
            latest.initialized=true;
            return latest;
        });
        return {updates,list:[...list.filter(r=>!persons.some(p=>p.ids.has(r.id))),...updates]};
    }
    function saved(updates){
        savedIds.clear();
        updates.forEach((value,i)=>{
            Object.assign(persons[i].data,value);
            persons[i].baseline=structuredClone({...value,recordings:{}});
            value.selected.forEach(id=>savedIds.add(id));
        });
    }
    async function persist(){
        if(dialog.inert)return false;
        dialog.inert=true;
        try{
            const next=prepareCollection();
            await writeLocalBatch([[collectionKey,next.list]]);saved(next.updates);
            q('[data-save-notice]').textContent='Коллекция сохранена в этом браузере.';
            return true;
        }catch(error){q('[data-save-notice]').textContent=storageMessage(error);return false;}
        finally{dialog.inert=false;}
    }
    q('[data-save]').onclick=async()=>{if(await persist())draw();};
    q('[data-apply]').onclick=async()=>{
        if(dialog.inert)return;
        dialog.inert=true;const button=q('[data-apply]');button.disabled=true;
        let picked;
        try{
            const personal=prepareCollection();
            // The account timer can replace draft with a freshly deserialized copy.
            // Apply this dialog's selection to the latest draft for its original catalog.
            const modes={...sourceDrafts};
            let current=draft;
            if(catalogMode()!==mode){
                modes[catalogMode()]=draft;
                current=modes[mode]||{...defaults(),catalogMode:mode};
                delete modes[mode];
            }
            picked=items.filter(isSelected);
            const lineup=prepareTournamentArtists(artists.filter((_,i)=>picked.some(t=>owns(t,i))),current.artists,mode);
            const represented=new Set(items.flatMap(trackIds)),allowed=new Set(picked.flatMap(trackIds));
            const keep=current.tracks.filter(t=>!trackIds(t).some(id=>represented.has(id)));
            const combined=recordingIndex(keep.map(t=>({...t})),new Set(persons.flatMap(p=>p.data.apart)));
            for(const track of picked)combined.add(structuredClone(track));
            const next={...current,artists:lineup.lineup,tracks:[...combined.records.values()],
                excluded:current.excluded.filter(id=>!allowed.has(id)),catalogMode:mode,loaded:true,
                types:[...new Set([...current.types,...picked.map(t=>t.category)])]};
            const changes=[[collectionKey,personal.list],[builderKey,builderSnapshot(next,modes)]];
            if(lineup.count)changes.push([libraryKey,lineup.entries]);
            await writeLocalBatch(changes);
            draft=next;sourceDrafts=modes;saved(personal.updates);
        }catch(error){dialog.inert=false;button.disabled=false;q('[data-save-notice]').textContent=storageMessage(error);return;}
        dialog.close();if(inBuilder())home();toast('Выбрано для турнира: '+picked.length);
    };
    function setMenu(){
        if(!single)return;const select=q('[data-set]'),last=select.value;
        select.innerHTML=Object.entries(pref.sets).map(([id,s])=>`<option value="${esc(id)}">${esc(s.name)} · ${s.ids.length}</option>`).join('');if(pref.sets[last])select.value=last;
    }
    dialog.querySelectorAll('[data-set-action]').forEach(b=>b.onclick=async()=>{
        let key=q('[data-set]').value;const op=b.dataset.setAction,entry=pref.sets[key];
        if(op==='use'&&entry){const ids=new Set(entry.ids);selected.clear();entry.ids.forEach(id=>selected.add(id));items.forEach(t=>select(t,trackIds(t).some(id=>ids.has(id))));draw();return;}
        if(op==='create'||op==='rename'){if(op==='rename'&&!entry)return;const name=prompt('Название набора',entry&&op==='rename'?entry.name:'')?.trim();if(!name)return;
            if(op==='create'){key=id();pref.sets[key]={name:name.slice(0,120),ids:[...selected]};}else entry.name=name.slice(0,120);
        }else if(op==='update'&&entry)entry.ids=[...selected];
        else if(op==='remove'&&entry&&confirm('Удалить набор «'+entry.name+'»?'))delete pref.sets[key];else return;
        if(await persist()){setMenu();if(pref.sets[key])q('[data-set]').value=key;draw();}
    });
    function editTrack(t){
        const owner=persons.find((_,i)=>owns(t,i))?.data||pref;
        const apply=async patch=>{
            owner.patches[t.id]=patch;rebuild();
            if(!await persist())throw Error(q('[data-save-notice]').textContent);
            draw();
        };
        const proposal=Account.state()&&recordingId.test(t.id)?patch=>api('/api/catalog/recordings/'+t.id+'/proposals',{patch,artist:t.sourceArtists?.find(id=>recordingId.test(id))}).then(()=>toast('Передано на модерацию')):null;
        editRecording(t,owner.patches[t.id]||{},apply,proposal);
        const box=document.querySelector('dialog.music-edit:last-of-type form');
        if(!box)return;
        const ownerIndex=persons.findIndex(p=>p.data===owner);
        const controls=document.createElement('details');controls.innerHTML=`<summary>Совпадения записей</summary><label>Другая запись<select><option value="">Выбери подтверждённый дубликат</option>${items.filter(x=>x.id!==t.id&&owns(x,ownerIndex)).map(x=>`<option value="${esc(x.id)}">${esc(x.title+' · '+x.source)}</option>`).join('')}</select></label><button type="button" data-merge>Объединить у меня</button><button type="button" data-split ${trackIds(t).length<2?'disabled':''}>Разделить записи</button>`;box.append(controls);
        if(recordingId.test(t.id)){
            const graph=document.createElement('details');graph.innerHTML='<summary>Связи TrackBattle AI</summary><div></div>';box.append(graph);
            graph.ontoggle=async()=>{if(!graph.open)return;const out=graph.querySelector('div');
                try{const rows=await api('/api/ai/recordings/'+t.id+'/relations');out.textContent=rows.map(r=>r.title+' · '+r.kind+' · '+(r.decision==='confirmed'?'Подтверждено':'Кандидат')+' · '+JSON.parse(r.evidence).reason).join(' / ')||'Связей пока нет.';}catch(err){out.textContent=err.message;}};
            if(Account.state()){
                controls.insertAdjacentHTML('beforeend','<button type="button" data-propose-pair>Предложить объединение</button><button type="button" data-propose-split>Предложить разделение</button>');
                for(const button of controls.querySelectorAll('[data-propose-pair],[data-propose-split]'))button.onclick=async()=>{
                    const other=controls.querySelector('select').value||(t.analysis?.confirmed||[])[0];
                    if(!recordingId.test(other||''))return toast('Выбери вторую запись из общего каталога.');
                    const reason=prompt('Основание для модератора')?.trim();if(!reason)return;
                    try{await api('/api/ai/relations/propose',{left:t.id,right:other,action:button.hasAttribute('data-propose-pair')?'merge':'split',reason});toast('Предложение отправлено');}catch(err){toast(err.message);}
                };
            }
        }
        controls.onclick=async e=>{
            if(e.target.matches('[data-merge]')){const child=controls.querySelector('select').value;if(!child)return;owner.joins[child]=t.id;}
            else if(e.target.matches('[data-split]')){owner.apart=[...new Set([...owner.apart,...trackIds(t)])];for(const k of trackIds(t))delete owner.joins[k];}
            else return;
            rebuild();
            if(!await persist()){box.querySelector('[role=status]').textContent=q('[data-save-notice]').textContent;return;}
            draw();box.closest('dialog').close();
        };
    }
    q('[data-new]').onclick=async()=>{
        if(!single)return toast('Открой коллекцию одного исполнителя.');
        const title=prompt('Название отсутствующей композиции')?.trim();if(!title)return;
        const a=artists[0],t={id:'manual-'+id(),title:title.slice(0,500),artist:a.name,artistIds:[a.id],sourceArtists:[a.id],category:'other',source:'Вручную',date:''};
        pref.custom[t.id]=t;addRaw(t);select(t,true);rebuild();const stored=await persist();draw();if(stored)editTrack(t);
    };
    q('[data-online]').onclick=async()=>{
        if(!input.value.trim())return toast('Введи название композиции.');
        const button=q('[data-online]');button.disabled=true;
        try{for(const a of artists)for(const {source,id} of collectionCatalogs(a,mode)){
            const params=new URLSearchParams({q:input.value,artist:a.name,key:id,source,external:true});
            try{const data=await catalogPage('/api/catalog/songs?'+params,controller.signal);
                for(const t of data.tracks)ingest(t,a,id,source);
            }catch(err){if(!controller.signal.aborted)problems.push(err.message);}
        }rebuild();draw();}finally{button.disabled=false;}
    };
    function ingest(t,a,id,source){
        const origin=ArtistIdentity.parts(a).find(p=>p.id===id), combined=['all','extended'].includes(mode);
        const ids=artistIdentities(a),creditKeys=(t.artistIds||[]).map(id=>ids.has(id)?a.id:artistLookup.get(id)?.id||id);
        if(seeds.delete(t.id)){
            const seed=raw.get(t.id);
            raw.delete(t.id);
            if(seed && trackIds(seed).length===1)t=mergeRecording(structuredClone(t),seed);
        }
        addRaw({...t,strictCatalog:!combined,creditKeys,artistPhoto:(combined?a.photo:origin?.photo)||t.artistPhoto||'',sourceArtists:[...new Set([...(t.sourceArtists||[]),a.id])]});
    }
    async function load(force=false){
        if(busy)return;busy=true;done=false;problems.length=0;draw();await capabilitiesReady;
        try{
            for(const a of artists){
                const services=collectionCatalogs(a,mode);
                if(!services.length)problems.push(a.name+' · нет доступного профиля каталога.');
                for(const {id,source} of services){
                    let cursor='0',refresh=force,again=false;const visited=new Set();
                    try{do{
                        current=a.name+' · '+catalogServices[source].name;
                        if(visited.has(refresh+cursor))throw Error('Источник повторил страницу.');visited.add(refresh+cursor);
                        const params=new URLSearchParams({cursor,rare,refresh});
                        const r=await readCollectionPage('/api/catalog/'+source+'/artists/'+encodeURIComponent(id)+'/collection?'+params,source,refresh,controller.signal);
                        if(controller.signal.aborted)return;
                        for(const t of r.tracks)ingest(t,a,id,source);
                        updated=Math.max(updated,r.updated||0);cursor=r.next??null;
                        if(r.partial && !r.retryReady && !cursor)problems.push('Сохранена часть дискографии. Можно продолжить обновление.');
                        again ||= r.stored&&r.stale&&r.retryReady;
                        if(!cursor&&again&&!refresh){cursor='0';refresh=true;again=false;}
                        rebuild();draw();
                    }while(cursor!==null);}
                    catch(error){if(controller.signal.aborted)return;problems.push(a.name+' · '+catalogServices[source].name+': '+error.message);}
                }
            }
        }finally{busy=false;done=true;if(!controller.signal.aborted)draw();}
    }
    q('[data-refresh]').onclick=()=>load(true);
    setMenu();rebuild();dialog.showModal();await load();
}
function validCollection(r){
    const object=x=>x&&typeof x==='object'&&!Array.isArray(x);
    return typeof r?.id==='string' && (r.recordings===undefined||object(r.recordings)&&Object.values(r.recordings).every(t=>typeof t?.id==='string'&&typeof t.title==='string')) && ['selected','excluded','apart'].every(k=>Array.isArray(r[k])&&r[k].every(v=>typeof v==='string')) &&
        ['sets','custom','patches','joins','settings'].every(k=>object(r[k])) &&
        Object.values(r.sets).every(s=>typeof s?.name==='string'&&Array.isArray(s.ids)&&s.ids.every(v=>typeof v==='string')) &&
        Object.values(r.custom).every(t=>typeof t?.id==='string'&&typeof t.title==='string'&&Array.isArray(t.artistIds)) &&
        Object.values(r.patches).every(p=>object(p)&&Object.entries(p).every(([k,v])=>['url','title'].includes(k)?typeof v==='string':Object.hasOwn(axes,k)&&Array.isArray(v)&&v.every(item=>Object.hasOwn(axes[k],item))));
}
let songSearchRequest;
function bindSongSearch(){
    const form=document.querySelector('#song-search');
    if(!form)return;
    form.onsubmit=async e=>{
        e.preventDefault();songSearchRequest?.abort();
        const ctl=new AbortController();songSearchRequest=ctl;
        const out=app.querySelector('[data-song-results]'),data=new FormData(form),results=new Map(),notes=[];
        const draw=()=>{
            const rows=[...results.values()];
            out.innerHTML=rows.map((t,i)=>`<div class="line"><div>${esc(t.title)}<small>${esc(t.artist+' · '+t.source)}</small></div><button data-song="${i}">В коллекцию</button></div>`).join('')+`<p>${esc(notes.join(' · '))}</p>`;
            out.querySelectorAll('[data-song]').forEach(b=>b.onclick=()=>{
                const t=rows[+b.dataset.song],key=t.sourceArtists?.[0]||t.artistIds[0],found=artistLookup.get(key);
                openCollection([found||{id:key,name:t.artistName||t.artist,source:t.source}],false,[t]);
            });
        };
        out.textContent='Поиск в базе…';await capabilitiesReady;
        for(const external of [false,true]){
            await Promise.all(catalogIds(catalogMode()).map(async source=>{
                if(!external&&source!=='musicbrainz')return;
                const params=new URLSearchParams({q:data.get('title'),artist:data.get('artist'),source,external});
                try{const response=await catalogPage('/api/catalog/songs?'+params,ctl.signal);for(const t of response.tracks)results.set(t.id,t);}
                catch(err){if(!ctl.signal.aborted)notes.push(catalogServices[source].name+' · '+err.message);}
            }));
            if(ctl.signal.aborted||!out.isConnected)return;
            if(external&&!results.size)notes.push('Записей не найдено.');
            draw();
        }
    };
}
