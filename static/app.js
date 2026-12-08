'use strict';
const $=s=>document.querySelector(s), app=$('#app'), offline=location.protocol==='file:';const E=TB;
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const cat={album:'Альбом',single:'Сингл',ep:'EP',other:'Другие / фиты',mixtape:'Микстейп',remix:'Ремикс',live:'Live',instrumental:'Инструментал',demo:'Демо',unreleased:'Невышедший',deleted:'Удалённый',snippet:'Отрывок',alternate:'Альтернативная версия',exclusive:'Эксклюзив',lost:'Утраченная запись',unconfirmed:'Не подтверждён'};
const defaults=()=>({collectionSelection:true,artists:[],tracks:[],slots:16,mode:'equal',quota:16,from:'',to:'',unknown:true,soloOnly:false,adaptive:true,types:['album','single','ep','mixtape','other'],selection:'random',name:'',visibility:'private',minimum:1,excluded:[],loaded:false});
let draft=defaults(), searchResults=[],searchOffset=0,searchTotal=0,searchTerm='',active=null,score=50,previewFilter='',previewPage=0,poll=null,viewPage='home';
function get(k,d){try{return JSON.parse(DeviceStore.getItem(Account.scope(k)))??d}catch{return d}}
// Commit related browser keys in one event turn. Queue account sync only after all writes succeed.
function writeLocalBatch(entries) {
    const changes=entries.map(([key,value])=>[Account.scope(key),JSON.stringify(value)]);
    return DeviceStore.commit(changes,{user:true}).then(changed=>{if(changed && entries.some(([key])=>Account.tracks(key)))Account.queue();return changed;});
}
function storageMessage(error) {
    if(error.name==='QuotaExceededError')return 'Недостаточно места в браузере для сохранения. Браузер исчерпал квоту IndexedDB. Выбор остаётся открыт. Проверь доступное место на устройстве.';
    if(error.name==='SecurityError')return 'Браузер заблокировал локальное хранилище. Проверь разрешения сайта.';
    return 'Не удалось сохранить изменения: '+(error.message||String(error));
}
async function put(key,value){
    try{await writeLocalBatch([[key,value]]);return true;}
    catch(error){toast(storageMessage(error));return false;}
}
let token='',deviceReady=false;
function toast(s){let t=$('#toast');t.textContent=s;t.style.display='block';clearTimeout(toast.timer);toast.timer=setTimeout(()=>t.style.display='none',4500)}
async function api(url, body, signal) {
    if (offline) throw Error('Для живого поиска и коллективных турниров запустите сервер из архива.');
    const response = await fetch(url, {
        signal,
        headers: {'Content-Type': 'application/json', ...(url.startsWith('/api/community') ? {'X-Token':token} : {})},
        ...(body === undefined ? {} : {method: 'POST', body: JSON.stringify(body)}),
    });
    const data = await response.json().catch(()=>null);
    if (!response.ok) {
        const wait = Number(response.headers.get('Retry-After'));
        const detail = typeof data?.detail === 'string' ? data.detail : 'Ошибка сервера (HTTP '+response.status+').';
        throw Error(wait > 0 ? detail + ` Повторная попытка через ${wait} с.` : detail);
    }
    if(data===null)throw Error('Сервер вернул некорректный ответ.');
    return data;
}
function safeUrl(s){try{let u=new URL(s);return ['https:','http:'].includes(u.protocol)?u.href:''}catch{return ''}}
function year(t){return /^\d{4}/.test(t.date)?Number(t.date.slice(0,4)):null}
function id(){return crypto.randomUUID?.()||Array.from(crypto.getRandomValues(new Uint32Array(4)),x=>x.toString(16)).join('')}
async function saveLocal(tournament=active){
    tournament.updated=Date.now();
    await DeviceStore.saveTournament(Account.scope('tb-saved'),tournament);
    Account.queue();
}
function progress(t){return t.rounds.flatMap(r=>r.matches).filter(m=>m.score!==null).length}
function stopPoll(){if(poll)clearInterval(poll);poll=null}
function setRoute(route) {
    if (location.hash !== '#' + route) location.hash = route;
}
let artistCup = false;
let rotationOrder = 'random';
let artistSlots = 0;
const bracketSizes = [4,8,16,32,64,128,256,512,1024];
const inBuilder = () => viewPage === 'home' || viewPage === 'artists';

function page(p){if(!deviceReady)return;if(!['home','artists'].includes(p))searchRequest?.abort();saveBuilder();if(p==='home'||p==='artists')artistCup=p==='artists';stopPoll();if(p!=='battle')setBattleAmbient();viewPage=p;setRoute(p);render()}
function requireStored(keys,action){
    const missing=keys.map(Account.scope).filter(k=>!DeviceStore.loaded(k));
    if(!missing.length)return false;
    const route=viewPage;
    Promise.all(missing.map(k=>DeviceStore.load(k))).then(()=>{if(viewPage===route)action();}).catch(error=>toast(storageMessage(error)));
    return true;
}
function render(){
    if(['archive','statistics','history','library','preview','battle','community'].includes(viewPage) &&
        requireStored(['tb-saved','tb-community-history','tb-music-references'],render))return;
    document.querySelectorAll('[data-page]').forEach(button => {
        if (button.dataset.page === (viewPage === 'history' ? 'archive' : viewPage)) {
            button.setAttribute('aria-current', 'page');
        } else {
            button.removeAttribute('aria-current');
        }
    });
    if(viewPage==='archive')archive();
    else if(viewPage==='library')artistLibrary();
    else if(viewPage==='statistics'){userStatistics();preferencePanel();}
    else if(viewPage==='settings')settingsPage();
    else if(viewPage==='account-test')accountTestPage();
    else if(viewPage==='account')accountPage();
    else if(inBuilder())home();else if(viewPage==='preview')preview();else if(viewPage==='community')community();else if(viewPage==='battle')battle();else if(viewPage==='history')tournamentHistory()}
function hero() {
    return `<section class="hero">
        <div class="hero-copy"><h2>Музыка<br>против музыки.</h2><p class="lead">${artistCup?'Сравнивай артистов. Каждый раунд — новый трек.':'Собери сетку и определи трек-победитель.'}</p>
        <div class="actions"><button id="focus-artist" class="primary">Добавить исполнителя</button><button id="demo">Тестовый турнир</button></div></div>
        <div class="hero-art" aria-hidden="true"><div class="hero-record"></div></div>
    </section>`;
}
function home() {
    saveBuilder();
    app.innerHTML = `<header class="dashboard-title"><h1>${artistCup?'Турнир исполнителей':'Турнир треков'}</h1></header>
    <div class="dashboard-feature ${draft.artists.length?'has-artists':''}">${hero()}</div>
    <div class="layout dashboard-layout"><div><section class="panel search-panel"><div class="section-top"><h2>Исполнители</h2><span class="chip">${draft.artists.length} выбрано</span>
    <button id="clear-artists" ${draft.artists.length?'':'disabled'}>Очистить</button></div>
    <label class="field">Музыкальный каталог<select id="catalog-mode">${catalogOptions(catalogMode())}</select></label><div class="artist-search-bar"><form id="search-form" class="search"><input id="search" type="search" aria-label="Поиск исполнителя" placeholder="Поиск исполнителя…" value="${esc(searchTerm)}" required><button>Найти</button></form>
    <details id="artist-history" ${quickHistory.open?'open':''}><summary><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg> История исполнителей</summary>
      <div class="artist-history-popover"><input id="artist-history-search" type="search" aria-label="Поиск по истории исполнителей" placeholder="Найти сохранённого исполнителя" value="${esc(quickHistory.query)}">
      <select id="artist-history-sort" aria-label="Сортировка истории исполнителей">${previewOptions(libraryOrders,quickHistory.sort)}</select>
      <div id="artist-history-list"></div></div></details></div><div id="results">${resultsHtml()}</div><details class="song-search"><summary>Поиск композиций</summary><form id="song-search"><input name="title" placeholder="Название композиции" required maxlength="150"><input name="artist" placeholder="Исполнитель (необязательно)" maxlength="150"><button>Найти трек</button></form><div data-song-results role="status"></div></details>
    <p class="muted search-empty" ${searchResults.length?'hidden':''}>Ищи по имени. Для импорта ссылки используй отдельное поле ниже.</p><div class="search-panel-tools"><form id="artist-link-import" class="search collection-import"><input name="url" type="url" aria-label="Ссылка на артиста или коллекцию" placeholder="Ссылка Яндекс Музыки или Spotify" required value="${esc(importUrl)}"><button>Импортировать</button>${importNeedsName?'<input name="artist-name" aria-label="Имя артиста" placeholder="Имя артиста, например mightymason" maxlength="150" required>':''}</form><p id="import-status" class="muted" role="status">${esc(importStatus)}</p><div class="actions artist-tools"><button id="manual-artist">+ Добавить вручную</button></div></div></section>
    <section class="panel lineup-panel"><div class="section-top"><h2>Участники</h2><span class="chip">${draft.artists.length} выбрано</span></div><div class="artists-grid">${draft.artists.length?draft.artists.map((a,i)=>`<div class="artist">${artistAvatar(a)}<div class="grow"><button class="artist-name" data-collection="${i}">${esc(a.name)}</button><small>${sourceBadges(a)} ${esc(a.detail||a.source||'Пользовательский артист')}${a.yandexUrl?` · <a href="${esc(a.yandexUrl)}" rel="noopener noreferrer" target="_blank">Яндекс Музыка ↗</a>`:''}${a.spotifyUrl?` · <a href="${esc(a.spotifyUrl)}" rel="noopener noreferrer" target="_blank">Spotify ↗</a>`:''}</small></div><button data-collection="${i}" aria-label="Открыть коллекцию ${esc(a.name)}">Дискография</button><button data-delartist="${i}" aria-label="Удалить">×</button></div>${draft.mode==='individual'?`<div class="artist-settings"><input type="number" min="1" max="1024" aria-label="Квота" placeholder="Треков" data-aquota="${i}" value="${a.quota||16}"><input type="number" aria-label="От года" placeholder="От года" data-afrom="${i}" value="${esc(a.from||'')}"><input type="number" aria-label="До года" placeholder="До года" data-ato="${i}" value="${esc(a.to||'')}"></div>`:''}`).join(''):'<div class="empty">Добавь первого исполнителя</div>'}</div></section><section class="panel catalog-panel"><div class="section-top"><h2>Дискографии</h2><span class="chip">${draft.tracks.length} записей</span></div><p class="muted">Загрузи треки выбранных артистов или добавь свои.</p><div class="actions"><button id="load" ${!draft.artists.length?'disabled':''}>Загрузить дискографии</button><button id="archive" ${!draft.artists.length?'disabled':''}>Поиск редких записей</button><button id="custom">+ Свой трек</button></div><div id="load-status" class="notice" role="status" ${catalogStatus?'':'hidden'}>${esc(catalogStatus)}</div></section></div><section class="panel sticky"><h2>Настройки турнира</h2><div class="field"><label>Название турнира</label><input id="name" placeholder="Мой музыкальный турнир" value="${esc(draft.name)}"></div><div ${artistCup?'hidden':''}><div class="field"><label>Размер сетки</label><div class="slots">${bracketSizes.map(n=>`<button data-slot="${n}" class="${draft.slots===n?'on':''}">${n}</button>`).join('')}</div></div><div class="field"><label>Количество треков</label><select id="mode">${[['all','Вся доступная дискография'],['equal','Поровну по исполнителям'],['fixed','Одинаковая квота'],['individual','Индивидуальные квоты']].map(([v,l])=>`<option value="${v}" ${draft.mode===v?'selected':''}>${l}</option>`).join('')}</select>${draft.mode==='fixed'?`<input style="margin-top:7px" id="quota" type="number" min="1" max="1024" value="${draft.quota}">`:''}</div><details><summary>Расширенные настройки</summary><div class="field"><label>Отбор при избытке</label><select id="selection">${[['random','Случайный'],['new','Сначала новые'],['old','Сначала старые'],['album','Равномерно по релизам'],['manual','Вручную в предпросмотре']].map(([v,l])=>`<option value="${v}" ${draft.selection===v?'selected':''}>${l}</option>`).join('')}</select></div></details></div>
    ${artistCup?`<div class="field"><label for="artist-slots">Размер сетки</label>
    <select id="artist-slots"><option value="0" ${artistSlots===0?'selected':''}>Авто</option>
    ${bracketSizes.map(size=>`<option value="${size}" ${artistSlots===size?'selected':''}>${size} мест</option>`).join('')}</select>
    <p class="muted">Указанный размер ограничивает число артистов. Пустые уровни сетки пропускаются.</p></div>
    <div class="field"><label for="rotation-order">Порядок треков по раундам</label>
    <select id="rotation-order"><option value="random" ${rotationOrder==='random'?'selected':''}>Случайно</option>
    <option value="oldest" ${rotationOrder==='oldest'?'selected':''}>От старых к новым</option></select>
    <p class="muted">У каждого артиста одно место. Треки выбираются случайно. В режиме «От старых к новым» следующий трек должен быть новее предыдущего.</p></div>`:''}<div class="builder-filters"><label class="solo-filter"><input type="checkbox" id="soloOnly" ${draft.soloOnly?'checked':''}> Без фитов</label><div class="field"><label>Период (годы)</label><div class="two"><input id="from" type="number" placeholder="От" value="${esc(draft.from)}"><input id="to" type="number" placeholder="До" value="${esc(draft.to)}"></div><label style="margin-top:8px"><input type="checkbox" id="unknown" ${draft.unknown?'checked':''}> Включать неизвестные даты</label></div></div><div class="field"><label><input id="adaptive" type="checkbox" ${draft.adaptive?'checked':''}> Избегать пар с общим артистом, включая фиты (от 3 выбранных)</label></div><div class="field"><label>Доступ</label><select id="visibility"><option value="private" ${draft.visibility==='private'?'selected':''}>Личный</option><option value="link" ${draft.visibility==='link'?'selected':''}>По ссылке</option><option value="public" ${draft.visibility==='public'?'selected':''}>Публичный</option></select>${draft.visibility!=='private'?`<label style="margin-top:7px">Минимум голосов на матч</label><input id="minimum" type="number" min="1" max="100000" value="${draft.minimum}">`:''}</div><div class="builder-footer"><div id="builder-summary" class="notice"></div><button class="primary wide" id="preview">Проверить участников →</button></div></section></div>`;bindHome()}
function artistAvatar(artist) {
    const photo=safeUrl(artist.photo||artist.catalog?.photo);
    return `<span class="avatar artist-portrait" aria-hidden="true">${esc(artist.name.slice(0,2).toUpperCase())}${photo.startsWith('https:')?`<img alt="" loading="lazy" referrerpolicy="no-referrer" src="${esc(photo)}">`:''}</span>`;
}
document.addEventListener('error',event=>{
    if(event.target.matches?.('.artist-portrait img'))event.target.hidden=true;
},true);
function resultsHtml() {
    const more=Object.values(searchCursors).some(Boolean);
    if(!searchResults.length && !more) return '';
    const rows=searchResults.map((a,i)=>{
        const added=draft.artists.some(item=>sameArtist(item,a));
        return `<div class="result">${artistAvatar(a)}<div class="grow"><button class="artist-name" data-search-collection="${i}">${esc(a.name)}</button><small>${esc([a.detail,a.source,...(a.genreHints||[]).map(h=>h.genre)].filter(Boolean).join(' · '))} ${sourceBadges(a)}</small></div>${['all','extended'].includes(catalogMode()) && (ArtistIdentity.parts(a).length>1 || discovered.some(b=>a!==b && ArtistIdentity.similar(a,b)))?`<button data-review="${i}">Профили</button>`:''}<button data-add="${i}" ${added?'disabled':''}>${added?'Добавлен':'Добавить'}</button></div>`;
    }).join('');
    return `<div class="scroll" style="max-height:300px">${rows}</div><div class="pagination"><button id="prev-search" ${searchOffset===0?'disabled':''}>←</button><small>${searchResults.length?searchOffset+1:0}–${searchOffset+searchResults.length} / ${searchTotal}</small><button id="next-search" ${searchOffset+25>=searchTotal?'disabled':''}>→</button>${more?'<button id="more-search">Ещё из каталога</button>':''}</div>`;
}
const capabilitiesReady=offline?Promise.resolve():api('/api/catalog/sources').then(data=>{
    if(data.musicbrainz) catalogServices=data;
}).catch(()=>{});
let searchRequest, rawResults=[], discovered=[], searchNotice='', searchCursors={};
async function doSearch(append=false) {
    const term=$('#search').value.trim();
    if (!term) return;
    if (term!==searchTerm) append=false;
    searchRequest?.abort();
    const request=new AbortController();
    searchRequest=request;
    searchTerm=term;
    if(!append){rawResults=[];discovered=[];searchCursors={};searchOffset=0;}
    $('#results').textContent='Ищу исполнителей…';
    await capabilitiesReady;
    if(!append && /\s/.test(term)){
        try {
            const parsed=await catalogPage('/api/catalog/query-intent?q='+encodeURIComponent(term),request.signal);
            if(request.signal.aborted || !inBuilder() || $('#search')?.value.trim()!==term)return;
            if(parsed.filters && Object.keys(parsed.filters).length){
                const songs=$('#song-search');songs.closest('details').open=true;songs.elements.title.value=term;
                songs.elements.artist.value='';$('#results').textContent='Результаты в разделе «Поиск композиций».';songs.requestSubmit();return;
            }
        } catch {if(request.signal.aborted)return;}
    }
    const services=catalogIds(catalogMode()).filter(k=>!append || searchCursors[k]);
    if(!append && services.includes('musicbrainz')){
        try {
            const cached=await catalogPage('/api/catalog/local/artists?q='+encodeURIComponent(term),request.signal);
            if(request.signal.aborted || !inBuilder() || $('#search')?.value.trim()!==term)return;
            if(cached.local && cached.artists.length){
                rawResults=cached.artists;discovered=ArtistIdentity.resolve(rawResults,matchDecisions()).result;
                searchNotice='Ищу дополнительные профили в каталогах…';applySearchPage(0);
            }
        } catch {if(request.signal.aborted)return;}
    }
    const pages=await Promise.all(services.map(async key=>{
        try{
            const data=await catalogPage('/api/catalog/'+key+'/artists?q='+encodeURIComponent(term)+'&cursor='+encodeURIComponent(searchCursors[key]||'0'),request.signal);
            return {key,...data};
        }catch(error){return {key,artists:[],error:error.message};}
    }));
    if(request.signal.aborted || !inBuilder() || $('#search')?.value.trim()!==term)return;
    const previousCount=discovered.length;
    const previous=new Set(rawResults.map(a=>a.id));
    const incoming=[];
    for(const result of pages){
        searchCursors[result.key]=result.error ? searchCursors[result.key]||'0' : result.next;
        for(const a of result.artists){
            if(!previous.has(a.id)){previous.add(a.id);incoming.push(a);}
            else {const old=rawResults.find(row=>row.id===a.id);if(old)Object.assign(old,a);}
        }
    }
    incoming.sort((a,b)=>Number(normalized(b.name)===normalized(term))-Number(normalized(a.name)===normalized(term)));
    rawResults.push(...incoming);
    if(['all','extended'].includes(catalogMode()))discovered=await resolveArtistRows(rawResults,request.signal);
    else discovered=rawResults.slice();
    if(request.signal.aborted || !inBuilder() || $('#search')?.value.trim()!==term)return;
    searchNotice=pages.filter(p=>p.error||p.warning).map(p=>catalogServices[p.key].name+' · '+(p.error||p.warning)).join(' ');
    if(!discovered.length && !searchNotice)searchNotice='Исполнителей по запросу нет.';
    applySearchPage(append && incoming.length ? 25*Math.floor(Math.min(previousCount,Math.max(0,discovered.length-1))/25) : searchOffset);
}
function applySearchPage(offset) {
    searchOffset=offset;searchResults=discovered.slice(offset,offset+25);searchTotal=discovered.length;
    home();
    $('.search-empty').hidden=true;
    if(searchNotice)$('#results').insertAdjacentHTML('beforeend',`<p class="muted">${esc(searchNotice)}</p>`);
}
let importStatus = '';
let importUrl = '';
let importNeedsName = false;

function directSpotifyArtistId(url) {
    try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:' && parsed.host === 'open.spotify.com') {
            return parsed.pathname.match(/^\/(?:intl-[a-zA-Z-]+\/)?artist\/([A-Za-z0-9]{22})\/?$/)?.[1];
        }
    } catch {}
}

function directYandexArtistId(url) {
    try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:' && ['music.yandex.ru', 'music.yandex.com'].includes(parsed.host)) {
            return parsed.pathname.match(/^\/artist\/(\d{1,20})\/?$/)?.[1];
        }
    } catch {}
}

let importing = false;
async function importCollection(event) {
    event.preventDefault();
    if (importing) return;
    const target = draft;
    const form = new FormData(event.currentTarget);
    const url = form.get('url').trim();
    const suppliedName = form.get('artist-name')?.trim();
    const spotifyId = directSpotifyArtistId(url);
    const artistId = spotifyId || directYandexArtistId(url);
    importUrl = url;
    importNeedsName = false;
    importing = true;
    function status(message) {
        importStatus = message;
        const output = $('#import-status');
        if (output) output.textContent = message;
    }
    status(spotifyId ? 'Читаю профиль Spotify…' : 'Читаю открытую страницу Яндекс Музыки…');
    try {
        if (!spotifyId && new URL(url).hostname==='open.spotify.com') {
            throw Error('Для профиля Spotify используй YourLibrary.json в разделе «Мои исполнители». Здесь поддерживается прямая ссылка на артиста.');
        }
        const artists = suppliedName && artistId
            ? [{id:artistId, name:suppliedName}]
            : (await api(spotifyId ? '/api/spotify/artists' : '/api/yandex/artists', {url})).artists;
        let added = 0;
        let unresolved = 0;
        for (const artist of artists) {
            if (draft !== target) break;
            status(`Добавлено: ${added}. Сохраняю ${artist.name}…`);

            const source = spotifyId ? 'Spotify' : 'Яндекс Музыка';
            const key = spotifyId ? 'spotify' : 'yandex';
            const linked = {id:key + '-' + artist.id,name:artist.name,source};
            const profile = spotifyId ? {spotifyUrl:'https://open.spotify.com/artist/' + artist.id}
                : {yandexUrl:'https://music.yandex.ru/artist/' + artist.id};
            const existing = target.artists.find(item => sameArtist(item,linked));
            if (existing) continue;
            added+=await addTournamentArtists([{...linked,...profile}]);
            unresolved++;
        }
        status(`Добавлено: ${added}.` + (unresolved ? ` Для ${unresolved} исполнителей пока доступен только источник по ссылке. Совпадение в MusicBrainz можно выбрать вручную в библиотеке.` : ''));
    } catch (error) {
        importNeedsName = Boolean(artistId);
        status(importNeedsName ? 'Не удалось прочитать имя. Введи имя артиста и снова нажми «Импортировать».' : error.message);
    } finally {
        importing = false;
        if (inBuilder()) home();
    }
}

function bindHome(){
bindArtistHistory();
bindSongSearch();
app.querySelectorAll('[data-search-collection]').forEach(b=>b.onclick=()=>openCollection([searchResults[+b.dataset.searchCollection]]));
$('#catalog-mode').onchange=e=>{
    const mode=e.target.value;
    if(!catalogIds(mode).length)return home();
    sourceDrafts[catalogMode()]=draft;
    draft=sourceDrafts[mode]||{...defaults(),catalogMode:mode};
    delete sourceDrafts[mode];draft.catalogMode=mode;
    searchRequest?.abort();searchTerm='';discovered=[];searchResults=[];home();
};
app.querySelectorAll('[data-collection]').forEach(b=>b.onclick=()=>openCollection([draft.artists[+b.dataset.collection]]));
$('#focus-artist').onclick=()=>$('#search').focus();
$('#clear-artists').onclick=()=>{
    if (!confirm('Очистить состав и загруженные треки этого черновика?')) return;
    searchRequest?.abort();
    draft.artists=[];draft.tracks=[];draft.excluded=[];draft.loaded=false;catalogStatus='';
    home();
};
updateBuilderSummary();

$('#artist-link-import').onsubmit=importCollection;
$('#rotation-order')?.addEventListener('change', event => { rotationOrder = event.target.value; });
$('#artist-slots')?.addEventListener('change', event => { artistSlots = Number(event.target.value); });
 $('#search-form').onsubmit=e=>{e.preventDefault();doSearch()};$('#prev-search')?.addEventListener('click',()=>applySearchPage(Math.max(0,searchOffset-25)));$('#next-search')?.addEventListener('click',()=>applySearchPage(searchOffset+25));$('#more-search')?.addEventListener('click',()=>doSearch(true));app.querySelectorAll('[data-review]').forEach(b=>b.onclick=()=>reviewArtists(searchResults[+b.dataset.review],discovered,()=>{discovered=ArtistIdentity.resolve(rawResults,matchDecisions()).result;applySearchPage(0);}));document.querySelectorAll('[data-add]').forEach(b=>b.onclick=async()=>{const artist=searchResults[+b.dataset.add];await addTournamentArtists([artist]);home();openCollection([artist])});document.querySelectorAll('[data-delartist]').forEach(b=>b.onclick=()=>{let a=draft.artists.splice(+b.dataset.delartist,1)[0];draft.tracks=draft.tracks.filter(t=>!t.sourceArtists?.includes(a.id)||draft.artists.some(z=>t.artistIds.includes(z.id)||t.sourceArtists.includes(z.id)));home()});$('#manual-artist').onclick=async()=>{let n=prompt('Имя исполнителя');if(n?.trim()){await addTournamentArtists([manualArtist(n.trim())]);home()}};$('#demo').onclick=demo;$('#load').onclick=()=>openCollection(draft.artists);$('#archive').onclick=()=>openCollection(draft.artists,true);$('#custom').onclick=custom;
for(let f of ['name','from','to','quota','minimum'])if($('#'+f))$('#'+f).oninput=e=>draft[f]=['quota','minimum'].includes(f)?+e.target.value:e.target.value;
for(let f of ['mode','visibility','selection'])$('#'+f).onchange=e=>{draft[f]=e.target.value;if(f!=='selection')home()};for(let f of ['unknown','adaptive','soloOnly'])$('#'+f).onchange=e=>draft[f]=e.target.checked;
document.querySelectorAll('[data-slot]').forEach(b=>b.onclick=()=>{draft.slots=+b.dataset.slot;home()});for(let f of ['quota','from','to'])document.querySelectorAll('[data-a'+f+']').forEach(b=>b.oninput=()=>draft.artists[+b.dataset['a'+f]][f]=f==='quota'?+b.value:b.value);$('#preview').onclick=()=>{if(draft.from&&draft.to&&+draft.from>+draft.to)return toast('Проверь диапазон дат');if(draft.artists.some(a=>a.from&&a.to&&+a.from>+a.to))return toast('Проверь индивидуальные даты');previewPage=0;previewFilter='';previewArtist='';previewState='';page('preview')};}
const normalized = text => String(text??'').normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
let catalogStatus='';
function custom(){let d=document.createElement('dialog');d.innerHTML=`<form id="custom-form"><h2>Добавить композицию</h2><div class="field"><label>Название</label><input name="title" required maxlength="500"></div><div class="field"><label>Исполнитель</label><input name="artist" list="artist-options" required maxlength="500"><datalist id="artist-options">${draft.artists.map(a=>`<option value="${esc(a.name)}">`).join('')}</datalist></div>${draft.artists.length?`<fieldset class="field"><legend>Участники фита</legend><div class="checks">${draft.artists.map(artist=>`<label><input type="checkbox" name="featured" value="${esc(artist.id)}"> ${esc(artist.name)}</label>`).join('')}</div></fieldset>`:''}<div class="two"><div class="field"><label>Год</label><input name="date" type="number" min="1000" max="2100"></div><div class="field"><label>Категория</label><select name="category">${Object.entries(cat).map(([v,l])=>`<option value="${v}">${l}</option>`).join('')}</select></div></div><div class="field"><label>Альбом</label><input name="album" maxlength="500"></div><div class="field"><label>Ссылка на источник или трек Яндекс Музыки</label><input name="url" type="url"></div><div class="field"><label>Альтернативные названия</label><input name="aliases" maxlength="500"></div><div class="field"><label>Источник сведений или комментарий</label><textarea name="evidence" maxlength="1000"></textarea></div><div class="field"><label>Длительность, секунд</label><input name="seconds" type="number" min="1" step="1"></div><div class="actions"><button class="primary">Добавить</button><button type="button" id="cancel-custom">Отмена</button></div></form>`;document.body.append(d);d.showModal();d.onclose=()=>d.remove();d.querySelector('#cancel-custom').onclick=()=>d.close();d.querySelector('form').onsubmit=async e=>{e.preventDefault();const formData=new FormData(e.target);let x=Object.fromEntries(formData);delete x.featured;if(!x.title.trim()||!x.artist.trim())return toast('Укажи название и исполнителя.');let a=draft.artists.find(a=>a.name.toLowerCase()===x.artist.trim().toLowerCase());if(!a){a=manualArtist(x.artist.trim());await addTournamentArtists([a]);a=draft.artists.find(item=>sameArtist(item,a))}if(draft.tracks.some(t=>t.title.toLowerCase()===x.title.trim().toLowerCase()&&t.artistIds.includes(a.id)&&t.category===x.category)){if(!confirm('Похожая запись уже есть. Добавить отдельную версию?'))return}const featured=formData.getAll('featured');
const collaborators=draft.artists.filter(artist=>artist.id!==a.id&&featured.includes(artist.id));
draft.tracks.push({...x,title:x.title.trim(),artist:collaborators.length?a.name+' feat. '+collaborators.map(artist=>artist.name).join(', '):a.name,id:'manual-'+id(),artistIds:[a.id,...collaborators.map(artist=>artist.id)],sourceArtists:[a.id],source:'Вручную',length:x.seconds?Number(x.seconds)*1000:null,confidence:'Сведения добавлены пользователем',url:safeUrl(x.url)});draft.types=[...new Set([...draft.types,x.category])];d.close();render();toast('Композиция добавлена')}}
function demo(){searchRequest?.abort();catalogStatus='';draft=defaults();draft.slots=16;draft.name='Демонстрационный турнир';draft.artists=['NEON','ECHO','VANTA','NOVA'].map((name,i)=>({name,id:'demo-'+i,detail:'Вымышленный артист',quota:16}));let names=['Midnight Signal','Afterimage','Static Heart','Glass Horizon','Digital Rain','Night Drive','Pulse Zero','No Gravity','Silver Lines','Deep Blue','Soft Crash','Orbit','Lost Frequency','Blackout','Fever Dream','Last Light'];draft.tracks=names.map((title,i)=>{let a=draft.artists[i%4];return {id:'demo-t'+i,title,artist:a.name,artistIds:[a.id],sourceArtists:[a.id],date:'2025',category:'album',source:'Тестовые данные',album:'Demo release'}});draft.loaded=true;home();toast('Добавлены вымышленные тестовые композиции')}
function sortPool(a){let r=E.rng(137);if(draft.selection==='new'||draft.selection==='old')return a.slice().sort((x,y)=>(draft.selection==='new'?-1:1)*((year(x)||0)-(year(y)||0)));if(draft.selection==='album'){let groups=new Map;for(let t of E.shuffle(a,r)){let k=t.album||'—';if(!groups.has(k))groups.set(k,[]);groups.get(k).push(t)}let out=[];while(groups.size)for(let [k,g] of groups){out.push(g.shift());if(!g.length)groups.delete(k)}return out}return draft.selection==='manual'?a.slice():E.shuffle(a,r)}
function isCollaboration(track) {
    return track.isCollaboration || new Set(track.creditKeys||track.artistIds).size > 1
        || /\b(?:feat\.?|ft\.?|featuring)\s/i.test(track.title + ' ' + track.artist);
}
function eligible(){return draft.tracks.filter(t=>{if(draft.soloOnly&&isCollaboration(t))return false;if(draft.excluded.includes(t.id))return false;let y=year(t);if(y===null&&!draft.unknown)return false;if(y!==null&&((draft.from&&y<+draft.from)||(draft.to&&y>+draft.to)))return false;return draft.artists.some(a=>(artistOwns(a,t))&&(y===null||((!a.from||y>=+a.from)&&(!a.to||y<=+a.to))))})}
function selection(cup = false, seed = 137) {
    const ordered = (a,b) => (a.date || '9999').localeCompare(b.date || '9999') || a.id.localeCompare(b.id);
    const pool = cup
        ? (rotationOrder === 'oldest' ? eligible().sort(ordered) : E.shuffle(eligible(), E.rng(seed)))
        : sortPool(eligible());
    const perArtist = Math.min(64, 1 + Math.floor(9216 / Math.max(2,draft.artists.length)));
    const target = cup ? draft.artists.length * perArtist : draft.selection === 'manual' ? pool.length : draft.slots;
    const counts = Object.create(null);
    if (!cup && draft.mode === 'all') return {pool, chosen: pool.slice(0, target), counts};

    const groups = draft.artists.map(artist => ({
        artist,
        tracks: pool.filter(track => {
            const y = year(track);
            return (artistOwns(artist,track))
                && (y === null || ((!artist.from || y >= +artist.from) && (!artist.to || y <= +artist.to)));
        }),
        limit: cup ? perArtist : draft.mode === 'equal' ? target : Math.max(1, Math.floor(
            (draft.mode === 'individual' ? artist.quota : draft.quota) || 1
        )),
    }));
    const assigned = new Map();

    function claim(group, seen) {
        for (const track of group.tracks) {
            if (seen.has(track)) continue;
            const owner = assigned.get(track);
            if (!owner) {
                assigned.set(track, group);
                return true;
            }
        }
        // Reassign a shared credit if that frees a place without reducing another quota.
        for (const track of group.tracks) {
            const owner = assigned.get(track);
            if (seen.has(track) || owner === group) continue;
            seen.add(track);
            if (claim(owner, seen)) {
                assigned.set(track, group);
                return true;
            }
        }
        return false;
    }

    let moved = true;
    while (moved && assigned.size < target) {
        moved = false;
        for (const group of groups) {
            if (assigned.size >= target) break;
            const artist = group.artist.id;
            if ((counts[artist] ?? 0) >= group.limit || !claim(group, new Set())) continue;
            counts[artist] = (counts[artist] ?? 0) + 1;
            moved = true;
        }
    }
    const lineups = cup ? groups.map(group => ({
        artist:group.artist,
        tracks:[...assigned].filter(([,owner])=>owner===group).map(([track])=>track),
    })).filter(group=>group.tracks.length) : [];
    if (cup && rotationOrder === 'oldest') lineups.forEach(group => group.tracks.sort(ordered));
    const owners = new Map([...assigned].map(([track, group]) => [track.id, group.artist.id]));
    return {pool, chosen: [...assigned.keys()], counts, lineups, owners};
}
let previewArtist = '', previewState = '', previewSort = '';
function previewOptions(options, current) {
    return options.map(([value,label])=>`<option value="${esc(value)}" ${value===current?'selected':''}>${esc(label)}</option>`).join('');
}
function coverThumb(track, className = 'cover-thumb') {
    const artwork = trackArtwork(track);
    return artwork ? `<img class="${className}" alt="" loading="lazy" decoding="async" src="/api/cover?url=${encodeURIComponent(artwork)}">`
        : `<span class="${className} cover-placeholder" aria-hidden="true"></span>`;
}
function preview(){saveBuilder();let {pool,chosen,counts,lineups,owners}=selection(artistCup),
participants=artistCup?lineups.length:chosen.length,
slots=artistCup?(artistSlots||Math.max(4,E.nextPower(participants))):draft.slots,
selected=new Set(chosen.map(t=>t.id)),excluded=new Set(draft.excluded),filtered=draft.tracks.filter(t=>
    `${t.title} ${t.artist} ${t.album??''} ${t.aliases??''}`.toLowerCase().includes(previewFilter.toLowerCase())
    && (!previewArtist || t.artistIds.includes(previewArtist) || t.sourceArtists?.includes(previewArtist))
    && (!previewState || (previewState==='included' ? !excluded.has(t.id) : excluded.has(t.id))));
if (previewSort) filtered.sort((a,b)=>previewSort==='title'?a.title.localeCompare(b.title,'ru'):b.date.localeCompare(a.date));
let pages=Math.max(1,Math.ceil(filtered.length/50));previewPage=Math.min(previewPage,pages-1);app.innerHTML=`<header class="workspace-heading"><h1>Участники турнира</h1></header><div class="layout"><section class="panel"><div class="section-top"><h2>Каталог</h2><button id="custom">+ Свой трек</button></div><input id="filter" value="${esc(previewFilter)}" placeholder="Найти трек или исполнителя"><div class="preview-filters">
<select id="preview-artist" aria-label="Исполнитель">${previewOptions([['','Все артисты'],...draft.artists.map(a=>[a.id,a.name])],previewArtist)}</select>
<select id="preview-state" aria-label="Участие">${previewOptions([['','Все записи'],['included','Включённые'],['excluded','Исключённые']],previewState)}</select>
<select id="preview-sort" aria-label="Сортировка">${previewOptions([['','По каталогу'],['title','По названию'],['recent','Сначала новые']],previewSort)}</select></div>
<div class="actions"><button id="include-filtered">Включить найденные</button><button id="exclude-filtered">Исключить найденные</button></div><div class="scroll">${filtered.slice(previewPage*50,previewPage*50+50).map(t=>`<div class="track-row"><input type="checkbox" data-track="${esc(t.id)}" aria-label="${esc(t.title)}" ${!excluded.has(t.id)?'checked':''}>${coverThumb(t)}<div class="grow"><strong>${esc(t.title)}</strong><small>${esc(t.artist)} · ${esc(t.date||'год неизвестен')} · ${esc(cat[t.category]||t.category)} · ${esc(t.sources?.join(' · ') || t.source)}${t.confidence?' · '+esc(t.confidence):''}</small>${t.evidence?`<small>${esc(t.evidence)}</small>`:''}</div><span class="chip">${selected.has(t.id)?'В сетке':draft.excluded.includes(t.id)?'Исключён':'Вне отбора'}</span></div>`).join('')||'<div class="empty">Нет записей. Добавь треки или загрузи каталог.</div>'}</div><div class="pagination"><button id="prev" ${previewPage===0?'disabled':''}>←</button><small>${previewPage+1} / ${pages}</small><button id="next" ${previewPage===pages-1?'disabled':''}>→</button></div></section><section class="panel sticky"><h2>Готовность сетки</h2><div ${artistCup?'hidden':''}><label class="label" for="preview-mode">Распределение мест</label><select id="preview-mode">${[['equal','Поровну по исполнителям'],['all','Вся доступная дискография'],['fixed','Одинаковая квота'],['individual','Индивидуальные квоты']].map(([value,label])=>`<option value="${value}" ${draft.mode===value?'selected':''}>${label}</option>`).join('')}</select></div><div class="stats"><div><strong>${pool.length}</strong><small>Под фильтры</small></div><div><strong>${participants}</strong><small>${artistCup?'Артисты':'Участники'}</small></div><div><strong>${slots}</strong><small>Слоты</small></div></div>${participants>slots?`<div class="notice error">${artistCup?'Увеличь размер сетки или убери лишних артистов.':'Исключи лишние записи или увеличь сетку.'}</div>`:participants>=2?`<div class="notice">${participants-1} матчей · ${E.nextPower(participants)-participants} автопроходов в первом раунде.</div>`:''}${pool.length>chosen.length?`<p class="muted">${pool.length-chosen.length} записей не попали в отбор.</p>`:''}${draft.artists.map(a=>`<div class="line" style="margin:8px 0"><span>${esc(a.name)}</span><span>${!artistCup&&draft.mode==='all'?chosen.filter(t=>artistOwns(a,t)).length:(counts[a.id]||0)}</span></div>`).join('')}<small>${artistCup?'Число рядом с именем — треки для смены по раундам. Артисты без треков пропускаются.':`${draft.mode==='equal'?'Места распределяются по кругу. Если у артиста треков не хватит, остальные места получат другие артисты. ':''}Фит занимает одно место в сетке. При жеребьёвке учитываются все его участники.`}</small><div class="actions" style="margin-top:15px"><button id="back">Назад к настройкам</button><button class="primary" id="start" ${participants<2||participants>1024||participants>slots?'disabled':''}>Начать турнир →</button></div></section></div>`;$('#custom').onclick=custom;$('#preview-mode').onchange=e=>{draft.mode=e.target.value;preview()};$('#back').onclick=()=>page(artistCup?'artists':'home');$('#prev').onclick=()=>{previewPage--;preview()};$('#next').onclick=()=>{previewPage++;preview()};$('#filter').oninput=e=>{previewFilter=e.target.value;previewPage=0;let pos=e.target.selectionStart;preview();$('#filter').focus();$('#filter').setSelectionRange(pos,pos)};document.querySelectorAll('[data-track]').forEach(b=>b.onchange=()=>{draft.excluded=b.checked?draft.excluded.filter(x=>x!==b.dataset.track):[...draft.excluded,b.dataset.track];preview()});$('#preview-artist').onchange=e=>{previewArtist=e.target.value;previewPage=0;preview()};
$('#preview-state').onchange=e=>{previewState=e.target.value;previewPage=0;preview()};
$('#preview-sort').onchange=e=>{previewSort=e.target.value;previewPage=0;preview()};
for (const include of [true,false]) $(include?'#include-filtered':'#exclude-filtered').onclick=()=>{
    for (const track of filtered) include ? excluded.delete(track.id) : excluded.add(track.id);
    draft.excluded=[...excluded];preview();
};
$('#start').onclick=async()=>{
const entrantsByProfile=new Map(draft.artists.flatMap(a=>[...artistIdentities(a)].map(id=>[id,a.id])));
const canonicalCredit=id=>entrantsByProfile.get(id)||artistLookup.get(id)?.id||id;
const withCredits = track => ({
    ...track,
    artistPhoto:trackPortrait(track)||draft.artists.find(a=>a.photo && artistOwns(a,track) && (!track.strictCatalog || catalogArtistSource(a.id)===track.catalogProvider))?.photo||'',
    artistServices:track.strictCatalog?[track.catalogProvider]:Object.keys(trackIdentity(track)?.bySource||{}),
    providerArtistIds:track.providerArtistIds||track.artistIds,
    artistEntityIds:[...new Set((track.creditKeys||track.artistIds).map(id=>artistLookup.get(id)?.entityId||'tb-artist:'+id))],
    artistIds:[...new Set([...(track.creditKeys||track.artistIds),...(track.sourceArtists||[])].map(canonicalCredit))],
    isCollaboration:isCollaboration(track),
});
const selectedArtists = new Set(draft.artists.map(artist => artist.id));
let ts = chosen.map(track => {
    const entry = withCredits(track);
    entry.replacementArtistId = owners?.get(track.id) ?? entry.artistIds.find(id=>selectedArtists.has(id));
    return entry;
});
const artists = new Set(ts.map(track => track.replacementArtistId));
let reserves = pool.map(withCredits)
    .filter(track => !selected.has(track.id) && track.artistIds.some(id=>artists.has(id)));
reserves.sort((a,b) => Number(a.isCollaboration) - Number(b.isCollaboration));
const rotation = artistCup ? rotationOrder : null;
if (rotation) {
    const groups = selection(true, Math.floor(Math.random()*4294967296)).lineups;
    const lineup = groups.map(group => group.tracks.map(track => ({
        ...withCredits(track), entrantId:group.artist.id, entrantName:group.artist.name,
    })));
    ts = lineup.map(group => {
        const choices = rotation === 'oldest' ? E.openingChoices(group) : group;
        return choices[Math.floor(Math.random() * choices.length)];
    });
    reserves = lineup.flatMap((group,index) => group.filter(track=>track.id!==ts[index].id));
}
const adaptive = draft.adaptive && draft.artists.length > 2;
const name = draft.name.trim() || draft.artists.map(artist => artist.name).join(' × ').slice(0,120) || 'Музыкальный турнир';
try {
    if (draft.visibility === 'private') {
        active = E.create(ts, slots, adaptive, name);
        active.catalogMode=catalogMode();
        active.reserves = reserves;
        if (rotation) active.rotation = rotation;
        await saveLocal();
        if (uiSettings.fullscreen && !document.fullscreenElement) toggleFullscreen();
        openBattle(active);
    } else {
        const snapshot=t=>({...t,recordingIds:(t.recordingIds||[]).slice(0,100),urls:(t.urls||[]).slice(0,30),releaseIds:(t.releaseIds||[]).slice(0,100),isrcs:(t.isrcs||[]).slice(0,100)});
        const created = await api('/api/community', {
            catalogMode:catalogMode(),name:name.slice(0,120), tracks:ts.map(snapshot), reserves:(rotation ? reserves : reserves.slice(0,4096)).map(snapshot), slots, adaptive, rotation,
            public:draft.visibility==='public',minimum:Math.max(1,draft.minimum||1),
        });
        await openCommunity(created.id);
    }
} catch (error) { toast(error.message); }
};}
function openBattle(t){active=t;score=50;page('battle')}
async function openCommunity(bid){try{active=await api('/api/community/'+encodeURIComponent(bid));score=active.myVote??50;let list=get('tb-community',[]);if(!list.includes(bid))put('tb-community',[bid,...list]);setRoute('community/'+bid);stopPoll();viewPage='battle';battle();startPoll()}catch(e){toast(e.message)}}
function voteStatus(tournament) {
    const {voteCount, minimum, myVote} = tournament;
    return `Голосов: ${voteCount||0} / минимум ${minimum}.` +
        (myVote == null ? '' : ` Твой голос: ${myVote}:${100-myVote}. Его можно изменить.`);
}

function applyCommunityUpdate(fresh) {
    const old = curMatch(active);
    const next = curMatch(fresh);
    const sameMatch = old && next && old.id === next.id &&
        old.revote === next.revote && old.revision === next.revision;
    active = fresh;
    const status = $('#community-votes');
    if (sameMatch && status) {
        status.textContent = voteStatus(fresh);
        const close = $('#close-match');
        if (close) close.disabled = fresh.voteCount < fresh.minimum;
        if (fresh.voteCount) app.querySelectorAll('[data-replace]').forEach(button => { button.hidden = true; });
        return;
    }
    score = fresh.myVote ?? 50;
    const decided = old && fresh.rounds.flatMap(round => round.matches)
        .find(match => match.id === old.id && match.score !== null);
    if (decided) {
        saveCommunityHistory(fresh);
        showMatchDecision(decided);
    } else battle();
}

function startPoll() {
    stopPoll();
    if (!active?.community) return;
    let pending = false;
    const bid = active.id;
    poll = setInterval(async () => {
        if (viewPage !== 'battle' || pending) return;
        pending = true;
        const snapshot = active;
        try {
            const fresh = await api('/api/community/' + bid);
            if (viewPage !== 'battle' || active !== snapshot || active.id !== bid) return;
            const old = curMatch(snapshot);
            const next = curMatch(fresh);
            if (old?.id !== next?.id || old?.revote !== next?.revote || old?.revision !== next?.revision ||
                fresh.voteCount !== snapshot.voteCount || fresh.myVote !== snapshot.myVote || fresh.champion !== snapshot.champion) {
                applyCommunityUpdate(fresh);
            }
        } catch {} finally {
            pending = false;
        }
    },3500);
}
function curMatch(t){return t.rounds.at(-1).matches.find(x=>x.score===null)}
function track(tid){return E.allTracks(active).find(x=>x.id===tid)||{title:'Неизвестный трек',artist:'—'}}
function youtubeSearch(trackData) {
    const query = encodeURIComponent(trackData.artist + ' ' + trackData.title);
    return 'https://www.youtube.com/results?search_query=' + query;
}
const recordingId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function youtubePlayer(url) {
    try {
        const parsed = new URL(url);
        if (!['https:', 'http:'].includes(parsed.protocol)) return null;
        const host = parsed.hostname;
        if (['www.youtube.com','youtube.com','music.youtube.com','youtu.be'].includes(host)) {
            const id = parsed.searchParams.get('v') ?? parsed.pathname.match(/^\/(?:embed\/|shorts\/)?([\w-]{11})\/?$/)?.[1];
            if (/^[\w-]{11}$/.test(id ?? '')) {
                return {label:'YouTube', src:`https://www.youtube-nocookie.com/embed/${id}`, href:`https://www.youtube.com/watch?v=${id}`};
            }
        }
    } catch {}
    return null;
}

function soundcloudPlayer(url) {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || !['soundcloud.com','www.soundcloud.com'].includes(parsed.host)
            || !/^\/[^/]+\/[^/]+\/?$/.test(parsed.pathname)) return null;
        const href = parsed.origin + parsed.pathname;
        return {label:'SoundCloud', href, src:'https://w.soundcloud.com/player/?url=' + encodeURIComponent(href)};
    } catch { return null; }
}

function trackSearch(base, trackData) {
    return base + encodeURIComponent(trackData.artist + ' ' + trackData.title);
}

function geniusTrackLink(trackData) {
    for (const url of [trackData.url, ...(trackData.urls ?? [])]) {
        try {
            const parsed = new URL(url);
            if (parsed.protocol === 'https:' && ['genius.com','www.genius.com'].includes(parsed.host)) return parsed.href;
        } catch {}
    }
    return trackSearch('https://genius.com/search?q=', trackData);
}

const matchPlayers = {
    youtube: {name:'YouTube', parse:youtubePlayer, search:youtubeSearch, example:'https://youtu.be/…', path:'youtube/video'},
    soundcloud: {name:'SoundCloud', parse:soundcloudPlayer,
        search:trackData=>trackSearch('https://soundcloud.com/search/sounds?q=', trackData),
        example:'https://soundcloud.com/артист/трек', path:'soundcloud/audio'},
};

function showPlayer(output, player, title) {
    const frame = document.createElement('iframe');
    frame.title = player.label + ' — ' + title;
    frame.src = player.src;
    frame.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    const link = document.createElement('a');
    link.href = player.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Открыть в ' + player.label + ' ↗';
    output.replaceChildren(frame, link);
}

function showPlayerLinkForm(output, trackData, service) {
    output.innerHTML = `<p>Вставь прямую ссылку на запись в ${service.name}, чтобы включить плеер.</p>
        <a href="${service.search(trackData)}" target="_blank" rel="noopener noreferrer">Найти запись в ${service.name} ↗</a>
        <form class="search player-link"><input type="url" required aria-label="Ссылка на запись в ${service.name}" placeholder="${service.example}"><button>Включить</button></form>
        <p class="player-status" role="status"></p>`;
    output.querySelector('form').onsubmit = event => {
        event.preventDefault();
        const player = service.parse(output.querySelector('input').value);
        if (player) showPlayer(output, player, trackData.title);
        else output.querySelector('.player-status').textContent = 'Нужна прямая ссылка на запись в ' + service.name + '.';
    };
}

async function mountPlayer(card, trackData, service) {
    const buttons = card.querySelectorAll('[data-listen]');
    const output = card.querySelector('.player');
    buttons.forEach(button => button.disabled = true);
    output.textContent = 'Ищу запись в ' + service.name + '…';
    try {
        let player = [trackData.url, ...(trackData.urls ?? [])].map(service.parse).find(Boolean);
        if (!player) {
            const genius = trackData.id.match(/^genius-song-(\d+)$/);
            const endpoint = genius ? '/api/genius/songs/' + genius[1]
                : recordingId.test(trackData.id) ? '/api/recordings/' + trackData.id : '';
            const knownLinks = endpoint ? api(endpoint + '/links').catch(()=>({urls:[]})) : {urls:[]};
            const query = new URLSearchParams({artist:trackData.artist,title:trackData.title});
            const [known, search] = await Promise.all([
                knownLinks, api('/api/discovery/' + service.path + '?' + query).catch(()=>({urls:[]})),
            ]);
            player = [...known.urls,...search.urls].map(service.parse).find(Boolean);
        }
        if (player) showPlayer(output, player, trackData.title);
        else showPlayerLinkForm(output, trackData, service);
    } finally {
        buttons.forEach(button => button.disabled = false);
    }
}

function trackArtwork(track) {
    try {
        const url = new URL(track.coverUrl);
        if (url.protocol === 'https:' && (url.host === 'images.genius.com' || /^is[1-5]\.mzstatic\.com$/.test(url.host))) return url.href;
    } catch {}
    const release = track.releaseIds?.find(id => recordingId.test(id));
    return release ? `https://coverartarchive.org/release/${release}/front-250` : '';
}

const ambient = $('.battle-ambient');
const ambientDefaults = ['#7252c7', '#258fb0'];
const ambientColors = new Map();
let ambientPair = [];

function setBattleAmbient(left, right) {
    if (!left || !right) {
        ambient.classList.remove('on');
        ambientPair = [];
        return;
    }
    const pair = [left,right].map(track => track.id + ' ' + trackArtwork(track));
    if (pair.every((item,i) => item === ambientPair[i])) return;
    ambientPair = pair;
    ambient.classList.add('on');
    [left,right].forEach((track,index) => {
        const artwork = trackArtwork(track);
        if (ambientColors.has(artwork)) paintAmbient(index, ambientColors.get(artwork), artwork);
        else paintAmbient(index, ambientDefaults[index]);
    });
}

function paintAmbient(index, palette, artwork = '') {
    const side = index === 0 ? 'left' : 'right';
    const colors = Array.isArray(palette) ? palette : [palette,palette];
    const style = ambient.parentElement.style;
    style.setProperty(`--battle-${side}-color`, colors[0]);
    style.setProperty(`--battle-${side}-secondary`, colors[1] || colors[0]);
    style.setProperty(`--battle-${side}-dark`, colors[2] || colors[0]);
    style.setProperty(`--battle-${side}-light`, colors[3] || colors[0]);
    ambient.children[index].style.setProperty('--ambient-artwork', artwork ? `url(${JSON.stringify('/api/cover?url='+encodeURIComponent(artwork))})` : 'none');
}

function dominantCoverColor(image) {
    const sample = document.createElement('canvas');
    sample.width = sample.height = 24;
    const context = sample.getContext('2d', {willReadFrequently:true});
    context.drawImage(image, 0, 0, 24, 24);
    const pixels = context.getImageData(0,0,24,24).data;
    const buckets = new Map();
    for (let i = 0; i < pixels.length; i += 4) {
        const [r,g,b,a] = pixels.subarray(i,i+4);
        const high = Math.max(r,g,b);
        const low = Math.min(r,g,b);
        if (a < 140 || high < 20) continue;
        const key = (r >> 6) * 16 + (g >> 6) * 4 + (b >> 6);
        const weight = .15 + (high-low) / 70;
        const bucket = buckets.get(key) ?? [0,0,0,0];
        [r,g,b].forEach((value,k) => { bucket[k] += value * weight; });
        bucket[3] += weight;
        buckets.set(key,bucket);
    }
    const ranked = [...buckets.values()].sort((a,b)=>b[3]-a[3]).map(bucket=>bucket.slice(0,3).map(v=>v/bucket[3]));
    if (!ranked.length) return null;
    const distance = (x,y) => Math.hypot(...x.map((value,i)=>value-y[i]));
    const main = ranked[0], secondary = ranked.find(rgb=>distance(rgb,main)>50) || main;
    const dark = ranked.find(rgb=>Math.max(...rgb)<95) || main.map(value=>value*.42);
    const light = ranked.find(rgb=>Math.max(...rgb)>215 && distance(rgb,main)>35) || main.map(value=>value*.66+255*.34);
    const scale = Math.max(1,155/Math.max(...main));
    return [main.map(value=>value*scale),secondary,dark,light].map(rgb=>`rgb(${rgb.map(value=>Math.round(value)).join(' ')})`);
}

function creditPortrait(t) {
    const entity=t.strictCatalog?null:trackIdentity(t);
    const badges=entity?sourceBadges(entity):serviceIcons(t.artistServices||[]);
    return `<span class="credit-portrait">${artistAvatar({photo:trackPortrait(t),name:t.entrantName||t.artist||'♪'})}${badges}</span>`;
}
function streamingLink(t,service) {
    for(const value of [t.url,...(t.urls??[])]) {
        try {
            const u=new URL(value);
            if(u.protocol!=='https:')continue;
            if(service==='spotify' && u.host==='open.spotify.com' && /^\/(?:intl-[a-z-]+\/)?track\/[a-zA-Z0-9]{22}\/?$/.test(u.pathname))return u.href;
            if(service==='yandex' && ['music.yandex.ru','music.yandex.com'].includes(u.host) && /^\/album\/\d+\/track\/\d+\/?$/.test(u.pathname))return u.href;
        }catch{}
    }
    return '';
}
function card(t,right,replaceable) {
    const artwork = trackArtwork(t);
    const cover = artwork ? `<img class="track-cover" alt="" hidden src="${esc(offline ? artwork : '/api/cover?url='+encodeURIComponent(artwork))}">` : '';
    const artist = t.entrantName && t.entrantName !== t.artist ? `${t.entrantName} · ${t.artist}` : t.artist;
    const primary=t.source==='Spotify'?'spotify':t.source==='Яндекс Музыка'?'yandex':'';
    const primaryLink=primary && streamingLink(t,primary);
    const releaseInfo = [t.album, t.date].filter(Boolean).join(' · ');
    return `<article class="track-card ${right?'right':'left'}" data-battle-side="${right?'b':'a'}">
        <div class="art"><div class="disc" aria-hidden="true"></div>${cover}

            ${replaceable?`<button class="replace-track" type="button" aria-label="Заменить трек: ${esc(t.title)}" title="Заменить трек" data-replace="${right?'b':'a'}"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7h3c4 0 8 10 12 10h3m-4-4 4 4-4 4M3 17h3c4 0 8-10 12-10h3m-4-4 4 4-4 4"/></svg></button>`:''}
        </div>
            <div class="track-caption"><h2>${esc(t.title)}</h2><p>${creditPortrait(t)}${esc(artist)}</p>${releaseInfo?`<small>${esc(releaseInfo)}</small>`:''}</div>
        <div class="links">${primaryLink?`<a class="primary" href="${esc(primaryLink)}" target="_blank" rel="noopener noreferrer">Слушать · ${esc(t.source)}</a>`:`<button type="button" data-listen="${uiSettings.provider}">Слушать</button>`}
            <details class="track-services"><summary>Площадки</summary><div>
            <button type="button" data-listen="youtube">YouTube</button><button type="button" data-listen="soundcloud">SoundCloud</button>
            <a href="${esc(streamingLink(t,'spotify')||trackSearch('https://open.spotify.com/search/',t))}" target="_blank" rel="noopener noreferrer">Spotify ↗</a>
            <a href="${esc(streamingLink(t,'yandex')||trackSearch('https://music.yandex.ru/search?text=',t))}" target="_blank" rel="noopener noreferrer">Яндекс Музыка ↗</a>
            <a href="${esc(geniusTrackLink(t))}" target="_blank" rel="noopener noreferrer">Открыть в Genius ↗</a>${safeUrl(t.url)?`<a href="${esc(safeUrl(t.url))}" target="_blank" rel="noopener noreferrer">Источник ↗</a>`:''}</div></details></div>
        <div class="player" aria-live="polite"></div>
    </article>`;
}

function bindTrackCard(card, trackData) {
    card.querySelectorAll('[data-listen]').forEach(button => {
        button.onclick = () => mountPlayer(card, trackData, matchPlayers[button.dataset.listen]);
    });
    const cover = card.querySelector('.track-cover');
    if (!cover) return;
    const reveal = () => {
        if (!cover.naturalWidth) return;
        cover.hidden = false;
        card.querySelector('.disc').hidden = true;
        card.style.setProperty('--artwork', `url(${JSON.stringify(cover.src)})`);
        if (!card.isConnected) return;
        const artwork = trackArtwork(trackData);
        const index = Number(card.classList.contains('right'));
        if (ambientPair[index] !== trackData.id + ' ' + artwork) return;
        try {
            const color = ambientColors.get(artwork) || dominantCoverColor(cover);
            if (!color) return;
            if (ambientColors.size >= 256) ambientColors.delete(ambientColors.keys().next().value);
            ambientColors.set(artwork, color);
            paintAmbient(index, color, artwork);
        } catch {
            paintAmbient(index, ambientDefaults[index], artwork);
        }
    };
    cover.onerror = () => {
        const artwork = trackArtwork(trackData);
        if (cover.src === artwork) return;
        cover.src = artwork;
    };
    cover.addEventListener('load', reveal);
    if (cover.complete) reveal();
}
async function replaceBattleTrack(tournament, match, side) {
    try {
        if (tournament.community) {
            const updated = await api('/api/community/' + tournament.id + '/replace-track', {
                match:match.id, side, revision:match.revision ?? 0,
            });
            if (viewPage !== 'battle' || active?.id !== tournament.id) return;
            active = updated;
        } else {
            const next=structuredClone(tournament);
            E.replaceTrack(next,side);await saveLocal(next);active=next;
        }
        score = 50;
        battle();
        toast('Трек заменён');
    } catch (error) {
        toast(error.message);
    }
}

function roundLabel(number, total) {
    return number === total ? 'Финал' : number === total - 1 ? 'Полуфинал' : 'Раунд ' + number;
}

function battleProgress(t, round) {
    const total = t.tracks.length - 1;
    const done = progress(t);
    const totalRounds = Math.log2(t.rounds[0].capacity);
    const label = roundLabel(round.number, totalRounds);
    const units = t.rotation ? 'Артистов' : 'Треков';
    const stages = Array.from({length:totalRounds}, (_,index) => {
        const number = index + 1;
        const text = roundLabel(number, totalRounds);
        return `<li class="${number<round.number||t.champion?'done':number===round.number?'current':''}" ${number===round.number&&!t.champion?'aria-current="step"':''} title="${text}">
            <span class="stage-dot" aria-hidden="true">${number}</span><span>${text}</span></li>`;
    }).join('');
    return `<section class="arena-progress panel" aria-label="Ход турнира">
        <div class="arena-progress-values">
            <div><small>${label}</small><strong>${round.matches.filter(m=>m.score!==null).length} / ${round.matches.length}</strong></div>
            <div><small>Матчей осталось</small><strong>${total-done}</strong></div>
            <div><small>${units} осталось</small><strong>${t.tracks.length-done}</strong></div>
            <div class="arena-progress-count"><small>Общий прогресс</small><strong>${done} / ${total} сыграно</strong></div>
        </div>
        <div class="progress" role="progressbar" aria-label="Сыграно матчей" aria-valuenow="${done}" aria-valuemin="0" aria-valuemax="${total}"><i style="width:${100*done/total}%"></i></div>
        <ol class="arena-stages" style="--stage-count:${totalRounds}">${stages}</ol>
    </section>`;
}

function showMatchDecision(match) {
    const scene = $('.versus');
    if (!scene || uiSettings.motion==='off' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        battle();
        return;
    }
    const winner = match.tieWinner || (match.score > 50 ? match.a : match.b);
    const card = scene.querySelector(`[data-battle-side="${winner===match.a?'a':'b'}"]`);
    card.classList.add('match-winner');
    scene.classList.add('decided');
    scene.style.setProperty('--victory', winner === match.a ? 'var(--battle-left-color)' : 'var(--battle-right-color)');
    scene.querySelector('.victory-label').hidden = false;
    const arena = scene.closest('.arena');
    arena.querySelectorAll('.versus button, .arena-vote button, #score, #undo').forEach(control => { control.disabled = true; });
    window.setTimeout(() => {
        if (scene.isConnected && viewPage === 'battle') battle();
    }, 560);
}

function battle() {
    if (!active) return page('home');
    const t = active;
    if (t.community) saveCommunityHistory(t);
    const round = t.rounds.at(-1);
    const match = curMatch(t);
    if (match && !t.champion) setBattleAmbient(track(match.a),track(match.b));
    else setBattleAmbient();
    const replaceable = (round.number===1||t.rotation) && (!t.community||(t.owner&&!t.voteCount&&!match?.revote));
    const type = t.rotation?'Турнир исполнителей':t.community?'Коллективный турнир':'Турнир треков';
    const finalTrack = t.champion ? track(t.champion) : null;
    app.innerHTML = `<div class="arena">
        <div class="battle-head arena-head">
            <div><div class="eyebrow">${type} · ${roundLabel(round.number,Math.log2(t.rounds[0].capacity))}</div><h1>${esc(t.name)}</h1></div>
            <div class="actions">
                <button id="exit">Сохранить и выйти</button><button id="history">Турнирная сетка</button><button id="arena-fullscreen">Полный экран</button><details class="arena-tools"><summary>Действия</summary><button id="arena-export">Скачать результаты</button></details>
                ${t.community?'<button id="share">Ссылка для друзей</button>':''}
                ${!t.community&&progress(t)?'<button id="undo">↶ Отменить результат</button>':''}
            </div>
        </div>
        ${battleProgress(t, round)}
        ${finalTrack?championScreen(t,finalTrack):match?`
        <div class="versus">${card(track(match.a),false,replaceable)}
            <div class="arena-center"><div class="vs-ring" aria-hidden="true">VS</div><span class="victory-label" role="status" hidden>Победитель</span></div>
            ${card(track(match.b),true,replaceable)}</div>
        ${t.adaptive&&E.conflict(track(match.a),track(match.b))?`<p class="notice">У треков общий исполнитель. ${round.replaced?'В раунде были замены.':'Жеребьёвка свела число таких пар к минимуму.'}</p>`:''}
        <section class="panel arena-vote">
            <div class="score-display"><span id="left-score">${score}%</span><small>Голосование</small><span id="right-score">${100-score}%</span></div>
            <div class="scorebar"><div id="score-fill" style="width:${score}%"></div></div>
            <input id="score" type="range" min="0" max="100" step="1" value="${score}" aria-label="Процент первой композиции">
            <div class="quick">${[90,70,55,50,45,30,10].map(value=>`<button data-score="${value}">${value}:${100-value}</button>`).join('')}</div>
            <details class="more-scores"><summary>Другие значения</summary><div class="quick">${[0,20,40,49,51,60,80,100].map(value=>`<button data-score="${value}">${value}:${100-value}</button>`).join('')}</div></details>
            <p id="score-text"></p>
            ${match.revote?'<div class="notice">Ничья: повторное голосование. При второй ничьей победителя определит жеребьёвка.</div>':''}
            ${t.community?`<div class="notice" id="community-votes">${voteStatus(t)}</div>`:''}
            <button class="primary wide" id="confirm">${t.community?'Отправить голос':'Подтвердить результат →'}</button>
            ${t.community&&t.owner?`<button class="wide" id="close-match" ${(t.voteCount||0)<t.minimum?'disabled':''}>Закрыть голосование и определить победителя</button>`:''}
        </section>`:'<div class="notice">Матчей нет.</div>'}
    </div>`;
    $('#history').onclick = () => openHistory(active);
    $('#arena-fullscreen').onclick = toggleFullscreen;
    $('#arena-export').onclick=()=>exportHistory(t);
    $('#exit').onclick = () => page('archive');
    $('#undo')?.addEventListener('click', async () => { const next=structuredClone(t);E.undo(next);try{await saveLocal(next);active=next;score=50;battle();}catch(e){toast(storageMessage(e));} });
    $('#share')?.addEventListener('click',async () => {
        const url = location.origin+location.pathname+'#community/'+t.id;
        try { await navigator.clipboard.writeText(url); toast('Ссылка скопирована'); }
        catch { prompt('Ссылка для приглашения',url); }
    });
    if (finalTrack) {
        $('#winner-grid').onclick=()=>openHistory(t);
        $('#winner-export').onclick=()=>exportHistory(t);
        $('#winner-card').onclick=()=>downloadWinner(t,finalTrack);
        $('#winner-new').onclick=()=>page(t.rotation?'artists':'home');
        $('#winner-repeat').onclick=()=>repeatTournament(t);
    }
    if (match && !t.champion) {
        bindArenaMatch(t, match);
        const next = round.matches.find(item=>item!==match && item.score===null);
        for (const id of next ? [next.a,next.b] : []) {
            const artwork = trackArtwork(track(id));
            if (artwork) new Image().src='/api/cover?url='+encodeURIComponent(artwork);
        }
    }
}

function bindArenaMatch(t, match) {
    const cards = app.querySelectorAll('.track-card');
    bindTrackCard(cards[0],track(match.a));
    bindTrackCard(cards[1],track(match.b));
    app.querySelectorAll('[data-replace]').forEach(button => {
        button.onclick = () => replaceBattleTrack(t, match, button.dataset.replace);
    });
    function update() {
        $('#score').value = score;
        $('#left-score').textContent = score+'%';
        $('#right-score').textContent = (100-score)+'%';
        $('#score-fill').style.width = score+'%';
        $('#score-text').textContent = score===50 ? 'Равенство' : `Преимущество: ${track(score>50?match.a:match.b).title} · ${Math.abs(score*2-100)} п.п.`;
        $('#confirm').disabled = !t.community && score===50;
    }
    $('#score').oninput = event => { score=Number(event.target.value); update(); };
    app.querySelectorAll('[data-score]').forEach(button => {
        button.onclick = () => { score=Number(button.dataset.score); update(); };
    });
    update();

    const ballot = {match:match.id, ballot:match.revote?2:1, revision:match.revision??0};
    let voting = false;
    $('#confirm').onclick = async () => {
        if (voting) return;
        voting = true;
        const button = $('#confirm');
        button.disabled = true;
        if (!t.community) {
            const next=structuredClone(t);
            E.advance(next,score);
            try{await saveLocal(next);active=next;}catch(error){voting=false;button.disabled=false;toast(storageMessage(error));return;}
            score=50;
            showMatchDecision(next.rounds.flatMap(r=>r.matches).find(m=>m.id===match.id));
            return;
        }
        try {
            const fresh = await api('/api/community/'+t.id+'/vote',{...ballot,score});
            if (viewPage==='battle' && active?.id===t.id) {
                applyCommunityUpdate(fresh);
                toast('Голос сохранён');
            }
        } catch (error) { toast(error.message); }
        finally { voting = false; button.disabled = false; }
    };
    $('#close-match')?.addEventListener('click',async () => {
        if (voting || !confirm('Закрыть голосование?')) return;
        voting=true;
        const button=$('#close-match');
        button.disabled=true;
        try {
            const fresh = await api('/api/community/'+t.id+'/close',ballot);
            if (viewPage==='battle' && active?.id===t.id) applyCommunityUpdate(fresh);
        } catch (error) { toast(error.message); }
        finally { voting=false; button.disabled=(active?.voteCount||0)<t.minimum; }
    });
}
function championBouts(t, winner) {
    return t.rounds.flatMap(round=>round.matches.flatMap(match=>{
        if (match.score==null) return [];
        const winningId=match.tieWinner || (match.score>50?match.a:match.b);
        const won=track(winningId);
        if (t.rotation ? won.entrantId!==winner.entrantId : winningId!==winner.id) return [];
        const left=match.a===winningId;
        return [{round:round.number, opponent:track(left?match.b:match.a), score:left?match.score:100-match.score}];
    }));
}

function championScreen(t,winner) {
    const bouts=championBouts(t,winner);
    const sorted=bouts.slice().sort((a,b)=>a.score-b.score);
    const describe=bout=>bout?`${esc(bout.opponent.title)} · ${format(bout.score)}%`:'—';
    return `<section class="panel final champion-screen" style="--champion-color:${ambientColors.get(trackArtwork(winner))?.[0]??'#aa864b'}"><div class="eyebrow">Победитель турнира</div>
        ${coverThumb(winner,'champion-cover')}<h1>${esc(winner.title)}</h1><h2>${creditPortrait(winner)}${esc(winner.entrantName||winner.artist)}</h2>
        <div class="stats"><div><strong>${bouts.length}</strong><small>Победы</small></div>
        <div><strong>${bouts.length?format(bouts.reduce((sum,b)=>sum+b.score,0)/bouts.length)+'%':'—'}</strong><small>Средний результат</small></div></div>
        <p>Самый сложный матч · ${describe(sorted[0])}</p><p>Самая уверенная победа · ${describe(sorted.at(-1))}</p>
        <ol class="champion-path">${bouts.map(b=>`<li>Раунд ${b.round} · ${describe(b)}</li>`).join('')}</ol>
        <div class="actions"><button id="winner-grid">Открыть сетку</button><button id="winner-export">Скачать результаты</button>
        <button id="winner-card">Создать карточку результата</button><button id="winner-repeat">Повторить турнир</button>
        <button class="primary" id="winner-new">Новый турнир</button></div></section>`;
}
function downloadWinner(t,winner) {
    const canvas=document.createElement('canvas');
    canvas.width=1000; canvas.height=620;
    const c=canvas.getContext('2d');
    c.fillStyle='#191720'; c.fillRect(0,0,1000,620);
    c.fillStyle='#e7c883'; c.font='600 28px system-ui'; c.fillText('TRACKBATTLE / ПОБЕДИТЕЛЬ ТУРНИРА',68,100,864);
    c.fillStyle='#f3f0f7'; c.font='700 68px system-ui'; c.fillText(winner.title,68,280,864);
    c.font='36px system-ui'; c.fillText(winner.artist,68,356,864);
    c.fillStyle='#bb9af8'; c.fillText(t.name,68,512,864);
    canvas.toBlob(blob=>{if(blob) downloadFile(blob,'TrackBattle-'+t.id+'.png')});
}
async function repeatTournament(t) {
    const button=$('#winner-repeat');
    button.disabled=true;
    try {
        const slots=t.rounds[0].capacity;
        const reserves=t.reserves??[];
        if (t.community) {
            const created=await api('/api/community',{catalogMode:t.catalogMode||'legacy',name:t.name,slots,tracks:t.tracks,reserves,rotation:t.rotation,
                adaptive:t.adaptive,public:!!t.public,minimum:t.minimum??1});
            if (viewPage==='battle' && active===t) await openCommunity(created.id);
        } else {
            active=E.create(t.tracks,slots,t.adaptive,t.name);
            active.catalogMode=t.catalogMode||'legacy';
            active.reserves=reserves;
            if(t.rotation) active.rotation=t.rotation;
            await saveLocal();
            openBattle(active);
        }
    } catch(error) { toast(error.message); }
    finally { button.disabled=false; }
}

function stats(t){let ms=t.rounds.flatMap(r=>r.matches).filter(m=>m.score!==null);let victories=new Map();for(let m of ms){let w=track(m.tieWinner||(m.score>50?m.a:m.b));let key=w.entrantName||w.artist;victories.set(key,(victories.get(key)||0)+1)}let ordered=ms.slice().sort((a,b)=>Math.abs(a.score-50)-Math.abs(b.score-50));let label=m=>m?`${esc(track(m.a).title)} / ${esc(track(m.b).title)} — ${format(m.score)}:${format(100-m.score)}`:'—';return `<section class="panel"><h2>Статистика</h2><div class="stats"><div><strong>${ms.length}</strong><small>Матчей</small></div><div><strong>${t.rounds.reduce((s,r)=>s+r.internal,0)}</strong><small>Внутренних пар</small></div><div><strong>${t.rounds.reduce((s,r)=>s+r.byes.length,0)}</strong><small>Автопроходов</small></div></div><h3>Самый близкий матч</h3><p>${label(ordered[0])}</p><h3>Самая уверенная победа</h3><p>${label(ordered.at(-1))}</p><h3>Победы по кредитам исполнителей</h3>${[...victories].sort((a,b)=>b[1]-a[1]).map(([a,n])=>`<div class="line"><span>${esc(a)}</span><strong>${n}</strong></div>`).join('')}</section>`}
const format=n=>Number.isInteger(n)?n:n.toFixed(2);
function saveCommunityHistory(tournament) {
    const list = get('tb-community-history', []);
    const {id, name, rounds, tracks, substitutes, champion, rotation} = tournament;
    const previous = list.find(item => item.id === id);
    if (previous && JSON.stringify(previous.rounds) === JSON.stringify(rounds)) return;
    put('tb-community-history', [
        {id, name, rounds, tracks, substitutes, champion, rotation, catalogMode:tournament.catalogMode||'legacy', community:true, updated:Date.now()},
        ...list.filter(item => item.id !== id),
    ]);
}

function openHistory(tournament) {
    setBattleAmbient();
    active = tournament;
    stopPoll();
    viewPage = 'history';
    setRoute('history/' + (tournament.community ? 'community/' : 'local/') + encodeURIComponent(tournament.id));
    render();
}

async function restoreHistory(kind, id) {
    const stored = get(kind === 'community' ? 'tb-community-history' : 'tb-saved', []).find(item => item.id === id);
    if (stored) {
        openHistory(stored);
    } else if (kind === 'community') {
        page('archive');
        try {
            const tournament = await api('/api/community/' + encodeURIComponent(id));
            if (viewPage !== 'archive') return;
            saveCommunityHistory(tournament);
            openHistory(tournament);
        } catch (error) {
            toast(error.message);
        }
    } else {
        page('archive');
    }
}

const archiveFilters = {status:'',query:'',sort:'date'};
function visibleTournaments() {
    const removed=new Set(get('tb-history-removed',[]));
    return [...get('tb-saved',[]),...get('tb-community-history',[])]
        .filter(t=>!removed.has((t.community?'community:':'local:')+t.id));
}
function tournamentType(t) {
    return (t.rotation?'Исполнители':'Треки') + (t.community?' · Коллективный':' · Личный');
}
function archive() {
    const snapshots = get('tb-community-history', []);
    const known = new Set(snapshots.map(item => item.id));
    const removed = new Set(get('tb-history-removed', []));
    const historyKey = item => (item.community ? 'community:' : 'local:') + item.id;
    const entries = visibleTournaments()
        .filter(t=>(!archiveFilters.status || Boolean(t.champion)===(archiveFilters.status==='finished'))
            && t.name.toLowerCase().includes(archiveFilters.query.trim().toLowerCase()))
        .sort((a,b)=>archiveFilters.sort==='participants'?b.tracks.length-a.tracks.length:
            archiveFilters.sort==='type'?tournamentType(a).localeCompare(tournamentType(b),'ru'):(b.updated??0)-(a.updated??0));
    const older = archiveFilters.query||archiveFilters.status==='finished'?[]:get('tb-community', []).filter(id => !known.has(id) && !removed.has('community:' + id));
    const removeButton = key => `<details class="archive-menu"><summary aria-label="Действия с турниром">•••</summary><button class="danger" data-remove-history="${esc(key)}">Удалить из истории</button></details>`;
    app.innerHTML = `<section class="archive-head"><h1>История турниров</h1><p class="muted">Счёт и сетка сохраняются в этом браузере.</p></section>
        <div class="archive-toolbar">
        <div class="actions" aria-label="Статус турнира">${[['','Все'],['active','Незавершённые'],['finished','Завершённые']].map(([value,label])=>`<button data-archive-status="${value}" aria-pressed="${archiveFilters.status===value}">${label}</button>`).join('')}</div>
        <input id="archive-search" type="search" value="${esc(archiveFilters.query)}" aria-label="Поиск по истории" placeholder="Поиск турнира">
        <select id="archive-sort" aria-label="Сортировка истории">${previewOptions([['date','По дате'],['participants','По числу участников'],['type','По типу']],archiveFilters.sort)}</select></div>
        <div class="archive-grid">${entries.map((item,index)=>`<article class="panel archive-card">
            <div class="archive-collage">${item.tracks.slice(0,4).map(t=>coverThumb(t)).join('')}</div>
            <small>${tournamentType(item)} · ${item.champion?'Завершён':'В процессе'} · ${item.updated?new Date(item.updated).toLocaleDateString('ru-RU'):'Дата не сохранена'}</small>
            <h2>${esc(item.name)}</h2><div>${item.tracks.slice(0,4).map(creditPortrait).join('')}</div>
            <p class="muted">${item.tracks.length} участников · ${progress(item)} из ${item.tracks.length-1} матчей</p>
            <progress aria-label="Ход турнира" max="${Math.max(1,item.tracks.length-1)}" value="${progress(item)}"></progress>
            ${item.champion?`<p>Победитель · ${esc(E.allTracks(item).find(t=>t.id===item.champion)?.title??'—')}</p>`:''}
            <div class="actions"><button class="primary" data-resume="${index}">${item.champion?'Посмотреть результаты':'Продолжить'}</button><button data-archive="${index}">Открыть сетку →</button>${removeButton(historyKey(item))}</div>
        </article>`).join('')}${older.map((id,index)=>`<article class="panel archive-card"><h2>Коллективный турнир</h2><div class="actions"><button data-older-resume="${index}">Открыть турнир</button><button data-older="${index}">Открыть сетку →</button>${removeButton('community:' + id)}</div></article>`).join('')}
        ${!entries.length&&!older.length?'<div class="empty">В истории пока нет турниров.</div>':''}</div>`;
    app.querySelectorAll('[data-archive-status]').forEach(button=>button.onclick=()=>{
        archiveFilters.status=button.dataset.archiveStatus;archive();
    });
    $('#archive-sort').onchange=event=>{archiveFilters.sort=event.target.value;archive()};
    $('#archive-search').oninput=event=>{
        archiveFilters.query=event.target.value;
        const caret=event.target.selectionStart;
        archive();$('#archive-search').focus();$('#archive-search').setSelectionRange(caret,caret);
    };
    app.querySelectorAll('[data-resume]').forEach(button => button.onclick = () => {
        const tournament = entries[Number(button.dataset.resume)];
        if (tournament.community) openCommunity(tournament.id);
        else openBattle(tournament);
    });
    app.querySelectorAll('[data-older-resume]').forEach(button => button.onclick = () => openCommunity(older[Number(button.dataset.older)]));
    app.querySelectorAll('[data-archive]').forEach(button => button.onclick = () => openHistory(entries[Number(button.dataset.archive)]));
    app.querySelectorAll('[data-older]').forEach(button => button.onclick = () => restoreHistory('community', older[Number(button.dataset.older)]));
    app.querySelectorAll('[data-remove-history]').forEach(button => button.onclick = async () => {
        if (!confirm('Убрать турнир из списка истории в этом браузере?')) return;
        const saved = new Set(get('tb-history-removed', []));
        saved.add(button.dataset.removeHistory);
        if (await put('tb-history-removed', [...saved])) {
            archive();
            const next = app.querySelector('[data-archive], [data-older]') ?? document.querySelector('[data-page="archive"]');
            next?.focus();
            toast('Запись удалена из истории');
        }
    });
}

function exportHistory(tournament) {
    const lines = [tournament.name];
    for (const round of tournament.rounds) {
        lines.push('', 'Раунд ' + round.number);
        for (const id of round.byes) lines.push('Автопроход · ' + track(id).title);
        for (const match of round.matches) {
            const a = track(match.a);
            const b = track(match.b);
            const result = match.score === null ? 'ожидается' : format(match.score) + '% : ' + format(100 - match.score) + '%';
            const tie = match.tieWinner ? ' · победитель по жеребьёвке: ' + track(match.tieWinner).title : '';
            lines.push(`${a.artist} — ${a.title} / ${b.artist} — ${b.title} · ${result}${tie}`);
        }
    }
    if (tournament.champion) {
        const winner = track(tournament.champion);
        lines.push('', 'Победитель · ' + (winner.entrantName ? winner.entrantName + ' — ' : '') + winner.title);
    }
    const url = URL.createObjectURL(new Blob([lines.join('\n')], {type:'text/plain;charset=utf-8'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'TrackBattle-' + tournament.id + '.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function bracketMap(tournament) {
    const rounds = tournament.rounds.slice(-5);
    if (rounds[0].matches.length + rounds[0].byes.length > 32) return '';
    const columns = rounds.map(round => [
        ...round.matches.map(match => ({
            ids:[match.a,match.b],
            winner:match.score === null ? null : match.tieWinner || (match.score > 50 ? match.a : match.b),
        })),
        ...round.byes.map(id => ({ids:[id],winner:id})),
    ]);
    const entrant = id => id && (track(id).entrantId || id);
    const sides = new Map();
    const last = columns.at(-1);
    last.forEach(node => node.ids.forEach((id, index) => sides.set(entrant(id), index === 0 ? 'left' : 'right')));
    const wings = columns.slice(0,-1).map(() => ({left:[],right:[]}));
    for (let round = columns.length - 2; round >= 0; round--) {
        columns[round].forEach((node,index) => {
            const side = sides.get(entrant(node.winner)) ?? (index % 2 ? 'right' : 'left');
            wings[round][side].push(node);
            node.ids.forEach(id => sides.set(entrant(id),side));
        });
    }
    const avatar = id => {
        const entry = track(id);
        const artwork = safeUrl(trackPortrait(entry));
        const icon = esc(entry.artist.slice(0,1));
        return `<span class="map-avatar" aria-hidden="true">${icon}${artwork?`<img alt="" loading="lazy" src="${esc(artwork)}">`:''}</span>`;
    };
    const nodeHtml = (node, round) => `<div class="map-node" data-map-round="${round}" data-advanced="${esc(entrant(node.winner)||'')}">
        ${node.ids.map(id=>`<div data-entrant="${esc(entrant(id))}" class="map-track ${id===node.winner?'won':''}">${avatar(id)}<span><strong>${esc(track(id).title)}</strong><small>${esc(track(id).artist)}</small></span></div>`).join('')}
    </div>`;
    const wing = (side, reverse) => (reverse ? [...wings.keys()].reverse() : [...wings.keys()]).map(index =>
        `<div class="map-column ${side}">${wings[index][side].map(node=>nodeHtml(node, index)).join('')}</div>`
    ).join('');
    const caption = tournament.champion ? (track(tournament.champion).entrantName||track(tournament.champion).title) : (rounds.at(-1).capacity === 2 ? 'Финал' : 'Раунд ' + rounds.at(-1).number);
    return `<section class="bracket-stage" aria-label="Обзор турнирной сетки">
        <div class="map-viewport" tabindex="0"><div class="map-board">
            <canvas class="map-lines" aria-hidden="true"></canvas>
            ${wing('left',false)}
            <div class="map-center"><span class="map-prize" aria-hidden="true">🏆</span><strong>${esc(caption)}</strong>
            <div class="map-final">${last.map(node=>nodeHtml(node, columns.length-1)).join('')}</div></div>
            ${wing('right',true)}
        </div></div>
        <div class="map-controls"><button type="button" data-map-zoom="out" aria-label="Уменьшить сетку">−</button>
        <button type="button" data-map-zoom="center" aria-label="Центрировать сетку">◎</button>
        <button type="button" data-map-zoom="in" aria-label="Увеличить сетку">+</button></div>
    </section>`;
}

function drawBracketMap() {
    const board = $('.map-board');
    if (!board) return;
    const canvas = board.querySelector('canvas');
    const width = board.offsetWidth;
    const height = board.offsetHeight;
    if (!width || !height) return;
    const origin = board.getBoundingClientRect();
    const scale = origin.width / width;
    canvas.width = width;
    canvas.height = height;
    const line = canvas.getContext('2d');
    line.strokeStyle = '#e5a84e';
    line.lineWidth = 1.5;
    const entrants = new Map();
    for (const node of board.querySelectorAll('.map-node')) {
        for (const entry of node.querySelectorAll('[data-entrant]')) {
            entrants.set(node.dataset.mapRound + ':' + entry.dataset.entrant, entry);
        }
    }
    for (const node of board.querySelectorAll('[data-advanced]')) {
        if (!node.dataset.advanced) continue;
        const id = node.dataset.advanced;
        const source = entrants.get(node.dataset.mapRound + ':' + id);
        const target = entrants.get((Number(node.dataset.mapRound) + 1) + ':' + id);
        if (!source || !target) continue;
        const from = source.getBoundingClientRect();
        const to = target.getBoundingClientRect();
        const rightward = from.left < to.left;
        const x1 = ((rightward ? from.right : from.left) - origin.left) / scale;
        const x2 = ((rightward ? to.left : to.right) - origin.left) / scale;
        const y1 = (from.top + from.height / 2 - origin.top) / scale;
        const y2 = (to.top + to.height / 2 - origin.top) / scale;
        const mid = (x1 + x2) / 2;
        line.beginPath();
        line.moveTo(x1,y1);
        line.bezierCurveTo(mid,y1,mid,y2,x2,y2);
        line.stroke();
    }
}

window.addEventListener('resize', drawBracketMap);

function tournamentHistory() {
    if (!active) return page('archive');
    const t = active;
    const matchNow=curMatch(t);
    const entriesById=new Map(E.allTracks(t).map(entry=>[entry.id,entry]));
    const lookup=id=>entriesById.get(id)??{title:'Неизвестный трек',artist:'—'};
    const roundLinks = t.rounds.map(round => `<button data-round="${round.number}">${round.number}</button>`).join('');
    app.innerHTML = `<section class="archive-head bracket-head">
        <div class="actions"><button id="back-archive">← История</button><button id="return">К турниру →</button><button id="export-history">Скачать результаты</button></div>
        <h1>${esc(t.name)}</h1>
        <div class="line"><p class="muted">${progress(t)} из ${t.tracks.length-1} матчей</p>${t.champion?`<strong class="champion-pill">Победитель · ${esc((lookup(t.champion).entrantName||lookup(t.champion).title))}</strong>`:''}</div>
    </section>
    ${bracketMap(t)}
    <div class="bracket-toolbar"><h2>Матчи по раундам</h2><button id="current-column">Текущий раунд</button>${roundLinks}
      <input id="bracket-search" type="search" placeholder="Трек или исполнитель" aria-label="Поиск по сетке"></div>
    <div class="rounds bracket" tabindex="0" aria-label="Турнирная сетка">${t.rounds.map((round,index)=>`<section class="panel round" data-column="${round.number}">
        <h2>Раунд ${round.number}</h2><small>${round.internal} внутренних пар · ${round.byes.length} автопроходов</small>
        ${round.byes.map(id=>`<div class="match"><strong>${esc(lookup(id).title)}</strong><br><small>${esc(lookup(id).artist)} · Автопроход</small></div>`).join('')}
        ${round.matches.map(match => {
            const winner = match.score === null ? null : match.tieWinner || (match.score > 50 ? match.a : match.b);
            const sides = [match.a,match.b].map((id,side) => `<div class="match-side ${winner===id?'winner':winner?'loser':''}">
                ${coverThumb(lookup(id))}<div class="grow"><strong>${esc(lookup(id).title)}</strong><small>${creditPortrait(lookup(id))}${esc(lookup(id).artist)}</small></div>
                <b>${match.score===null?'—':format(side===0?match.score:100-match.score)+'%'}</b></div>`).join('');
            return `<div class="match ${match===matchNow?'current-match':''} ${t.champion && match.score!==null && (winner===t.champion || (t.rotation&&lookup(winner).entrantId===lookup(t.champion).entrantId))?'champion-match':''}">${sides}${!t.community&&match.score!==null?`<button class="edit-result" data-edit-round="${index}" data-edit-match="${esc(match.id)}">Изменить счёт</button>`:''}</div>`;
        }).join('')}
    </section>`).join('')}</div>${t.champion?stats(t):''}`;
    const board = $('.map-board');
    if (board) {
        const viewport = board.parentElement;
        board.querySelectorAll('img').forEach(image => {
            const hide = () => { image.hidden = true; };
            image.addEventListener('error', hide, {once:true});
            if (image.complete && !image.naturalWidth) hide();
        });
        let drag;
        viewport.onpointerdown = event => {
            if (event.pointerType==='touch'||event.button!==0) return;
            drag={x:event.clientX,y:event.clientY,left:viewport.scrollLeft,top:viewport.scrollTop};
            viewport.setPointerCapture(event.pointerId);
        };
        viewport.onpointermove = event => {
            if (!drag) return;
            viewport.scrollLeft=drag.left+drag.x-event.clientX;
            viewport.scrollTop=drag.top+drag.y-event.clientY;
        };
        viewport.onpointerup=viewport.onpointercancel=()=>{drag=null};
        let zoom = 1;
        const center = () => { viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2; };
        requestAnimationFrame(() => { drawBracketMap(); center(); });
        app.querySelectorAll('[data-map-zoom]').forEach(button => button.onclick = () => {
            const action = button.dataset.mapZoom;
            zoom = action === 'center' ? 1 : Math.min(1.6, Math.max(.6, zoom + (action === 'in' ? .2 : -.2)));
            board.style.zoom = zoom;
            drawBracketMap();
            center();
        });
    }
    $('#current-column').onclick=()=>{
        app.querySelector(`[data-round="${t.rounds.at(-1).number}"]`)?.click();
        $('.rounds').scrollIntoView({block:'nearest'});
    };
    $('#bracket-search').oninput=event=>{
        const query=event.target.value.trim().toLowerCase();
        app.querySelectorAll('.rounds .match').forEach(node=>{
            node.hidden=!!query&&!node.textContent.toLowerCase().includes(query);
        });
    };
    $('#back-archive').onclick = () => page('archive');
    $('#export-history').onclick = () => exportHistory(t);
    $('#return').onclick = () => t.community ? openCommunity(t.id) : openBattle(t);
    app.querySelectorAll('[data-round]').forEach(button => {
        button.onclick = () => {
            const column = app.querySelector(`[data-column="${button.dataset.round}"]`);
            const bracket = column.parentElement;
            bracket.scrollLeft += column.getBoundingClientRect().left - bracket.getBoundingClientRect().left;
        };
    });
    app.querySelectorAll('[data-edit-match]').forEach(button => {
        button.onclick = () => editMatch(t, Number(button.dataset.editRound), button.dataset.editMatch);
    });
}

function editMatch(tournament, roundIndex, matchId) {
    const match = tournament.rounds[roundIndex].matches.find(item => item.id === matchId);
    const dialog = document.createElement('dialog');
    dialog.innerHTML = `<form>
        <h2>Изменить счёт</h2>
        <label for="edit-score">${esc(track(match.a).title)} / ${esc(track(match.b).title)}</label>
        <div class="score-display"><output id="edit-left"></output><output id="edit-right"></output></div>
        <input id="edit-score" type="range" min="0" max="100" step="1" value="${match.score}" aria-label="Процент первой композиции">
        <p id="edit-impact" role="status"></p>
        <div class="actions"><button type="submit" class="primary">Сохранить</button><button type="button" id="cancel-edit">Отмена</button></div>
    </form>`;
    const form = dialog.querySelector('form');
    const slider = dialog.querySelector('#edit-score');
    const hasLaterRounds = roundIndex < tournament.rounds.length - 1;
    function update() {
        const result = Number(slider.value);
        dialog.querySelector('#edit-left').textContent = result + '%';
        dialog.querySelector('#edit-right').textContent = (100 - result) + '%';
        dialog.querySelector('#edit-impact').textContent = result === 50
            ? 'При 50:50 нужно выбрать победителя.'
            : hasLaterRounds && (result > 50) !== (match.score > 50)
                ? 'При смене победителя результаты следующих раундов будут сброшены.'
                : '';
        form.querySelector('[type=submit]').disabled = result === 50;
    }
    slider.oninput = update;
    dialog.querySelector('#cancel-edit').onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    form.onsubmit = async event => {
        event.preventDefault();
        const next=structuredClone(tournament);
        E.editResult(next,roundIndex,matchId,Number(slider.value));
        score = 50;
        try{await saveLocal(next);active=next;}catch(e){toast(storageMessage(e));return;}
        dialog.close();
        tournamentHistory();
    };
    document.body.append(dialog);
    update();
    dialog.showModal();
}
async function community(){app.innerHTML=`<header class="workspace-heading"><h1>Сообщество</h1></header><section class="panel"><h2>Присоединиться по ссылке</h2><form class="search" id="join"><input placeholder="Ссылка или ID турнира" id="join-id" required><button>Открыть</button></form></section><section class="panel"><h2>Публичные турниры</h2><div id="public-list">Загрузка...</div></section>`;$('#join').onsubmit=e=>{e.preventDefault();let v=$('#join-id').value.trim().split('#community/').at(-1);openCommunity(v)};try{let list=await api('/api/community');if(viewPage!=='community')return;$('#public-list').innerHTML=list.map((t,i)=>`<div class="saved-row"><div class="grow"><strong>${esc(t.name)}</strong><small style="display:block">${t.count} треков · ${t.finished?'Завершён':'Идёт голосование'}</small></div><span>${(t.artists||[]).map(creditPortrait).join('')}</span><button data-join="${i}">Открыть</button></div>`).join('')||'<div class="empty">Пока нет публичных турниров</div>';document.querySelectorAll('[data-join]').forEach(b=>b.onclick=()=>openCommunity(list[+b.dataset.join].id))}catch(e){if($('#public-list'))$('#public-list').textContent=e.message}}
for(let b of document.querySelectorAll('[data-page]'))b.onclick=()=>page(b.dataset.page);
document.querySelector('.brand').onclick=e=>{e.preventDefault();page('home')};
window.addEventListener('keydown',e=>{if(viewPage!=='battle'||$('.versus.decided')||!curMatch(active)||document.querySelector('dialog[open]')||document.activeElement?.closest('input,textarea,button,select,a,iframe,summary,[contenteditable]'))return;if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();score=Math.max(0,Math.min(100,score+(e.key==='ArrowLeft'?1:-1)*(e.shiftKey?5:1)));$('#score').value=score;$('#score').dispatchEvent(new Event('input'))}else if(e.key==='Enter'&&!$('#confirm')?.disabled)$('#confirm')?.click()});
function restoreRoute() {
    const route = location.hash;
    if (route === '#' + viewPage && app.firstElementChild) return;
    const historyRoute = route.match(/^#history\/(local|community)\/([a-zA-Z0-9_-]+)$/);
    if (historyRoute) {
        if(requireStored(['tb-saved','tb-community-history'],restoreRoute))return;
        if (viewPage !== 'history' || active?.id !== historyRoute[2]) restoreHistory(historyRoute[1], historyRoute[2]);
    } else if (route.startsWith('#community/')) {
        const id = route.slice(11);
        if (viewPage !== 'battle' || active?.id !== id) openCommunity(id);
    } else {
        const name = route === '#saved' ? 'archive' : route.slice(1);
        const destination = name === 'battle' && active ? 'battle' : ['archive','community','home','artists','preview','library','statistics','settings','account','account-test'].includes(name) ? name : 'home';
        if (viewPage !== destination || !app.firstElementChild) page(destination);
    }
}
window.addEventListener('hashchange', restoreRoute);
const libraryKey = 'tb-artist-library';
const legacyLibraryKey = 'tb-spotify-artists';

function artistIdentities(artist) {
    // Catalog suggestions are name matches. Only primary IDs and explicit links establish identity.
    return new Set([artist.id,artist.catalog?.id,...(artist.verifiedIds??[])].filter(Boolean));
}

function sameArtist(a,b) {
    const ids=artistIdentities(b);
    return [...artistIdentities(a)].some(id=>ids.has(id));
}

function validArtist(a) {
    return typeof a?.id==='string' && a.id.length>0 && a.id.length<=200
        && typeof a.name==='string' && Boolean(a.name.trim())
        && ['aliases','officialLinks','genres','titles'].every(k=>a[k]===undefined || Array.isArray(a[k]) && a[k].every(v=>typeof v==='string'))
        && (a.memberProfiles===undefined || Array.isArray(a.memberProfiles) && a.memberProfiles.length>0 && a.memberProfiles.every(p=>p && !p.memberProfiles && validArtist(p)))
        && (a.verifiedIds===undefined || Array.isArray(a.verifiedIds) && a.verifiedIds.every(value=>typeof value==='string'))
        && (a.catalog===undefined || a.catalog===null || a.catalog!==a && typeof a.catalog?.id==='string' && typeof a.catalog?.name==='string')
        && (a.catalogs===undefined || Array.isArray(a.catalogs) && a.catalogs.every(item=>typeof item?.id==='string' && typeof item.name==='string' && typeof item.source==='string'))
        && (a.releases===undefined || Array.isArray(a.releases) && a.releases.every(item=>typeof item?.id==='string' && typeof item.title==='string'));
}

function artistLinksForId(artist) {
    const links={};
    const spotify=artist.id.match(/^spotify-([A-Za-z0-9]{22})$/);
    const yandex=artist.id.match(/^yandex-(\d{1,20})$/);
    const youtube=artist.id.match(/^youtube-(UC[A-Za-z0-9_-]+)$/);
    if(spotify) links.spotifyUrl='https://open.spotify.com/artist/'+spotify[1];
    if(yandex) links.yandexUrl='https://music.yandex.ru/artist/'+yandex[1];
    if(youtube) links.youtubeUrl='https://www.youtube.com/channel/'+youtube[1];
    return links;
}

function storeArtist(entries, artist, addedAt = 0) {
    const matches=entries.filter(a=>sameArtist(a,artist));
    const previous=matches[0];
    const byId=new Map();
    for(const entry of [...matches,artist])for(const p of ArtistIdentity.parts(entry)) {
        const {quota,from,to,...meta}=p;
        const old=byId.get(p.id)||{};
        const next={...old,...artistLinksForId(meta),...meta};
        next.addedCount=Math.max(old.addedCount||0,meta.addedCount||0);
        next.firstAdded=Math.min(old.firstAdded||Infinity,meta.firstAdded||Infinity);
        if(!Number.isFinite(next.firstAdded))next.firstAdded=0;
        next.lastAdded=Math.max(old.lastAdded||0,meta.lastAdded||0);
        byId.set(p.id,next);
    }
    const primary=byId.get(previous?.id)||byId.get(artist.id)||byId.values().next().value;
    if(addedAt){primary.addedCount++;primary.firstAdded ||= addedAt;primary.lastAdded=addedAt;}
    const next=ArtistIdentity.entity([...byId.values()],primary.id);
    return [...entries.filter(a=>!matches.includes(a)),next];
}

function spotifyLibraryArtist(a) {
    return {...a,id:'spotify-'+a.id,source:'Spotify',spotifyUrl:'https://open.spotify.com/artist/'+a.id};
}

function legacyLibrary(subscriptions,tournaments,artists) {
    let entries=[];
    for (const artist of subscriptions) entries=storeArtist(entries,spotifyLibraryArtist(artist));
    for (const tournament of tournaments) {
        for (const track of tournament.tracks ?? []) {
            const soloId=!isCollaboration(track) && track.artistIds?.length===1 ? track.artistIds[0] : '';
            const artist=tournament.rotation ? {id:track.entrantId,name:track.entrantName}
                : {id:soloId,name:track.artist};
            if(validArtist(artist)&&!artist.id.startsWith('demo-')&&!entries.some(item=>sameArtist(item,artist))) {
                entries=storeArtist(entries,{...artist,source:'История турниров'});
            }
        }
    }
    for (const artist of artists) if (validArtist(artist)&&!artist.id.startsWith('demo-')) entries=storeArtist(entries,artist);
    return entries;
}

function migrateArtistLibrary() {
    if (DeviceStore.getItem(Account.scope(libraryKey))!==null) return;
    put(libraryKey,legacyLibrary(get(legacyLibraryKey,[]),get('tb-saved',[]),draft.artists));
}

function prepareTournamentArtists(artists,current,mode) {
    const lineup=[...current];
    let entries=get(libraryKey,[]);
    let count=0;
    for (const candidate of artists) {
        const artist=strictProfile(candidate,mode);
        if(!artist){toast('У артиста нет профиля в выбранном каталоге.');continue;}
        if (!validArtist(artist)||lineup.some(item=>sameArtist(item,artist))) continue;
        const {verifiedIds,firstAdded,lastAdded,addedCount,releases,checked,...entrant}=artist;
        lineup.push({...entrant,verifiedIds:[...artistIdentities(artist)],quota:16});
        entries=storeArtist(entries,artist,Date.now());
        count++;
    }
    return {lineup,entries,count};
}
async function addTournamentArtists(artists) {
    const {lineup,entries,count}=prepareTournamentArtists(artists,draft.artists,catalogMode());
    if(count){
        const next={...draft,artists:lineup};
        try{
            const committed=writeLocalBatch([[libraryKey,entries],[builderKey,builderSnapshot(next)]]);
            draft.artists=lineup;
            await committed;
        }catch(error){readBuilder();toast(storageMessage(error));return 0;}
    }
    return count;
}

function manualArtist(name) {
    return get(libraryKey,[]).find(a=>a.id.startsWith('manual-')&&normalized(a.name)===normalized(name))
        ?? {id:'manual-'+id(),name,detail:'Добавлен вручную',source:'Ручной ввод'};
}

function librarySort(entries, order, usage) {
    const name=(a,b)=>a.name.localeCompare(b.name,'ru');
    return entries.slice().sort((a,b)=>{
        if (order==='name') return name(a,b);
        const first=order==='usage'?(usage(b)-usage(a)||b.addedCount-a.addedCount):0;
        return first || b.lastAdded-a.lastAdded || name(a,b);
    });
}

const libraryOrders=[['recent','По последнему добавлению'],['name','По алфавиту'],['usage','По частоте использования']];
const quickHistory={open:false,query:'',sort:'recent'};

function bindArtistHistory() {
    const menu=$('#artist-history');
    const filter=$('#artist-history-search');
    const sort=$('#artist-history-sort');
    const list=$('#artist-history-list');
    const update=()=>{
        if(quickHistory.sort==='usage' && requireStored(['tb-saved','tb-community-history'],update))return;
        const usage=quickHistory.sort==='usage'?libraryUsage():(()=>0);
        const query=normalized(quickHistory.query);
        const artists=librarySort(get(libraryKey,[]),quickHistory.sort,usage).filter(a=>normalized(a.name).includes(query));
        list.innerHTML=artists.map((a,i)=>{
            const selected=draft.artists.some(item=>sameArtist(item,a));
            return `<button type="button" class="history-artist" data-quick-artist="${i}" ${selected?'disabled':''}>
                ${artistAvatar(a)}<span class="grow">${esc(a.name)}<small>${sourceBadges(a)} ${esc(a.detail||a.source||'')}</small></span>
                ${selected?'<span aria-label="Уже в турнире">✓</span>':''}</button>`;
        }).join('') || '<p class="muted">Сохранённые исполнители не найдены.</p>';
        list.querySelectorAll('[data-quick-artist]').forEach(button=>button.onclick=async()=>{
            if (!await addTournamentArtists([artists[Number(button.dataset.quickArtist)]])) return;
            const top=list.scrollTop;
            quickHistory.open=true;
            home();
            $('#artist-history-search').focus({preventScroll:true});
            $('#artist-history-list').scrollTop=top;
        });
    };
    menu.ontoggle=()=>{
        if (!menu.isConnected) return;
        quickHistory.open=menu.open;
        if(menu.open && document.activeElement===menu.querySelector('summary')) filter.focus({preventScroll:true});
    };
    menu.onkeydown=event=>{
        if(event.key==='Escape'){menu.open=false;menu.querySelector('summary').focus();event.stopPropagation();}
    };
    filter.oninput=()=>{quickHistory.query=filter.value;update();};
    sort.onchange=()=>{quickHistory.sort=sort.value;update();};
    update();
}

function libraryUsage() {
    const index=new Map();
    for (const tournament of visibleTournaments()) {
        const key=(tournament.community?'community:':'local:')+tournament.id;
        for (const t of E.allTracks(tournament)) {
            for (const identity of [...(t.artistIds??[]),t.entrantId,t.replacementArtistId].filter(Boolean)) {
                if(!index.has(identity)) index.set(identity,new Set());
                index.get(identity).add(key);
            }
        }
    }
    return artist=>new Set([...artistIdentities(artist)].flatMap(identity=>[...(index.get(identity)??[])])).size;
}

function spotifyArtists(data) {
    if (!Array.isArray(data?.artists)) throw Error('Выбери файл YourLibrary.json из архива данных Spotify.');
    const entries = new Map();
    for (const artist of data.artists) {
        const match = /^(?:spotify:artist:|https:\/\/open\.spotify\.com\/artist\/)([a-zA-Z0-9]{22})(?:\?.*)?$/.exec(artist?.uri ?? '');
        const name = typeof artist?.name === 'string' ? artist.name.trim().slice(0, 150) : '';
        if (match && name) entries.set(match[1], {id:match[1], name});
    }
    if (data.artists.length && !entries.size) throw Error('В файле нет записей с именами и идентификаторами артистов Spotify.');
    return [...entries.values()];
}

function artistTournamentStats(artist) {
    const removed = new Set(get('tb-history-removed', []));
    const identities=artistIdentities(artist);
    const matchesArtist = (track, rotation) => {
        if (!track) return false;
        const ids = rotation ? [track.entrantId] : [...(track.artistIds ?? []), ...(track.sourceArtists ?? [])];
        return ids.some(id=>identities.has(id));
    };
    const results = [];
    for (const tournament of new Map([...get('tb-saved', []), ...get('tb-community-history', [])]
        .map(t => [(t.community ? 'community:' : 'local:') + t.id, t]))) {
        const [key, t] = tournament;
        if (removed.has(key)) continue;
        const tracks = new Map(E.allTracks(t).map(track => [track.id, track]));
        const belongs = id => matchesArtist(tracks.get(id), t.rotation);
        if (![...tracks.values()].some(track => matchesArtist(track, t.rotation))) continue;
        let played = 0, wins = 0;
        const winningTracks=[];
        for (const round of t.rounds) {
            for (const match of round.matches) {
                if (match.score == null || (!belongs(match.a) && !belongs(match.b))) continue;
                played++;
                const winningId=match.tieWinner || (match.score > 50 ? match.a : match.b);
                if (belongs(winningId)) {
                    wins++;
                    winningTracks.push(tracks.get(winningId));
                }
            }
        }
        results.push({t, played, wins, winningTracks, champion:belongs(t.champion)});
    }
    return results;
}

function artistLibrary() {
    const chosen=new Set();
    let selecting=false;
    const usage=libraryUsage();
    app.innerHTML=`<header class="workspace-heading"><h1>Мои исполнители</h1></header>
        <section class="panel library-panel">
            <div class="section-top"><span id="library-count" class="chip"></span><button id="library-select" aria-pressed="false">Выбрать нескольких</button></div>
            <div class="preview-filters library-tools"><input id="library-filter" type="search" aria-label="Поиск по библиотеке" placeholder="Найти своего исполнителя">
            <select id="library-source" aria-label="Источник исполнителя"><option value="">Все источники</option>${[...new Set(get(libraryKey,[]).flatMap(a=>ArtistIdentity.parts(a).map(p=>p.source)).filter(Boolean))].map(s=>`<option value="${esc(s)}">${esc(s)}</option>`).join('')}</select><select id="library-sort"  aria-label="Сортировка библиотеки">${previewOptions(libraryOrders,'recent')}</select></div>
            <details><summary>Импорт и резервная копия</summary>
            <div class="actions library-import"><fieldset><legend>Что импортировать из архива Spotify</legend><div class="checks">${[['artists','Подписки'],['tracks','Любимые треки'],['albums','Альбомы'],['playlists','Плейлисты']].map(([key,title])=>`<label><input data-import-kind="${key}" type="checkbox" ${key==='artists'?'checked':''}>${title}</label>`).join('')}</div></fieldset><label>Файл Spotify <input id="spotify-import" type="file" accept=".json,application/json"></label>
            <a href="https://www.spotify.com/account/privacy/" target="_blank" rel="noopener noreferrer">Запросить YourLibrary.json ↗</a></div>
            <div class="actions"><button id="library-export">Экспорт библиотеки</button>
            <label>Импорт библиотеки <input id="library-import" type="file" accept=".json,application/json"></label></div></details><div id="imported-music"></div>
        </section><div class="archive-grid" id="library-list"></div>
        <section class="library-selection panel" id="library-selection" aria-label="Выбранные исполнители" hidden>
            <strong id="library-selected-count" aria-live="polite"></strong>
            <div class="actions"><button class="primary" id="library-start-tracks">Создать турнир треков</button>
            <button id="library-start-artists">Создать турнир исполнителей</button>
            <button id="library-deselect">Снять выделение</button></div></section>`;
    const list=$('#library-list');
    const filter=$('#library-filter');
    let shown=[];
    const show=()=>{
        if (viewPage!=='library' || !list.isConnected) return;
        const entries=get(libraryKey,[]);
        $('#library-count').textContent='Исполнителей: '+entries.length;
        const query=normalized(filter.value);
        shown=librarySort(entries,$('#library-sort').value,usage).filter(a=>[a.name,...(a.aliases||[])].some(n=>normalized(n).includes(query)) && (!$('#library-source').value || ArtistIdentity.parts(a).some(p=>p.source===$('#library-source').value)));
        list.innerHTML=shown.map((a,i)=>`<article class="panel archive-card saved-artist ${chosen.has(a.id)?'selected':''}">
            <button class="remove-artist" type="button" data-library-delete="${i}" aria-label="Удалить ${esc(a.name)} из библиотеки">×</button>
            ${artistAvatar(a)}<h2><button class="library-artist" data-library-card="${i}" ${selecting?`aria-pressed="${chosen.has(a.id)}"`:''}>${esc(a.name)}</button></h2>
            <small>${sourceBadges(a)||esc(a.source||'Вручную')} · ${artistProfileLinks(a)}</small><small>Турниров: ${usage(a)} · ${a.lastAdded?'Добавлен '+new Date(a.lastAdded).toLocaleDateString('ru-RU'):'Дата добавления неизвестна'}</small>
            <div class="actions"><button data-library-profiles="${i}">Профили</button><button data-library-stats="${i}">Статистика</button><button data-library-add="${i}">Добавить в турнир</button></div></article>`).join('')
            || '<div class="empty">Сохранённые исполнители не найдены.</div>';
        $('#library-selection').hidden=!selecting||!chosen.size;
        $('#library-selected-count').textContent='Выбрано: '+chosen.size;
    };
    filter.oninput=show;
    $('#library-sort').onchange=show; $('#library-source').onchange=show;
    $('#library-select').onclick=()=>{
        selecting=!selecting;chosen.clear();$('#library-select').setAttribute('aria-pressed',selecting);show();
    };
    $('#library-deselect').onclick=()=>{chosen.clear();show();$('#library-select').focus();};
    for (const [selector,destination] of [['#library-start-tracks','home'],['#library-start-artists','artists']]) {
        $(selector).onclick=async()=>{
            await addTournamentArtists(get(libraryKey,[]).filter(a=>chosen.has(a.id)));
            page(destination);
        };
    }
    list.onclick=async event=>{
        const button=event.target.closest('button');
        if(!button) return;
        if('libraryDelete' in button.dataset){
            const artist=shown[Number(button.dataset.libraryDelete)];
            if (!await put(libraryKey,get(libraryKey,[]).filter(a=>a.id!==artist.id))) return;
            chosen.delete(artist.id);
            show();
            offerArtistUndo(artist,show);
            return;
        }
        if ('libraryProfiles' in button.dataset)return reviewArtists(shown[+button.dataset.libraryProfiles],get(libraryKey,[]),artistLibrary);
        if ('libraryStats' in button.dataset) return artistLibraryCard(shown[+button.dataset.libraryStats].id);
        if ('libraryAdd' in button.dataset) {
            await addTournamentArtists([shown[Number(button.dataset.libraryAdd)]]);
            page(artistCup?'artists':'home');
            return;
        }
        const index=Number(button.dataset.libraryCard);
        const artist=shown[index];
        if(!artist) return;
        if(!selecting) openCollection([artist]);
        else {
            chosen.has(artist.id)?chosen.delete(artist.id):chosen.add(artist.id);
            show();
            list.querySelector(`[data-library-card="${index}"]`)?.focus();
        }
    };
    $('#library-export').onclick=()=>downloadFile(new Blob([JSON.stringify({version:1,artists:get(libraryKey,[])},null,2)],{type:'application/json'}),'TrackBattle-artists.json');
    for (const [selector,spotify] of [['#spotify-import',true],['#library-import',false]]) {
        $(selector).onchange=async event=>{
            const input=event.currentTarget;
            const file=input.files[0];
            if(!file) return;
            input.disabled=true;
            try {
                if(file.size>20*1024*1024) throw Error('Файл больше 20 МБ.');
                const data=JSON.parse(await file.text());
                const kinds=new Set([...app.querySelectorAll('[data-import-kind]:checked')].map(e=>e.dataset.importKind));
                if(spotify && ![...kinds].some(key=>Array.isArray(data[key])))throw Error('Выбери категории, которые есть в этом файле Spotify.');
                const refs=spotify?await archiveReferences(data,kinds):[];
                if(refs.length){
                    const byId=new Map(get('tb-music-references',[]).map(t=>[t.id,t]));
                    for(const ref of refs)byId.set(ref.id,ref);
                    if(!await put('tb-music-references',[...byId.values()]))return;
                    showReferenceShelf($('#imported-music'));
                }
                const incoming=spotify?(kinds.has('artists')&&data.artists?spotifyArtists(data).map(spotifyLibraryArtist):[]):data.artists;
                if((!spotify&&data.version!==1)||!Array.isArray(incoming)||!incoming.every(validArtist)) throw Error('Выбери JSON, экспортированный из библиотеки TrackBattle.');
                const current=get(libraryKey,[]);
                if(await put(libraryKey,incoming.reduce((entries,artist)=>storeArtist(entries,artist),current))){
                    show();
                    toast('Обработано исполнителей: '+incoming.length+(refs.length?' · музыкальных ссылок: '+refs.length:''));
                }
            } catch(error) {
                toast(error instanceof SyntaxError?'Файл не удалось прочитать как JSON.':error.message);
            } finally {input.disabled=false;input.value='';}
        };
    }
    showReferenceShelf($('#imported-music'));
    show();
}

function offerArtistUndo(artist, onRestore) {
    const notice=document.createElement('div');
    notice.className='library-undo';
    notice.setAttribute('role','status');
    const message=document.createElement('span');
    message.textContent=artist.name+' удалён из библиотеки';
    const button=document.createElement('button');
    button.type='button';
    button.textContent='Отменить';
    notice.append(message,button);
    $('.library-undo-stack').append(notice);
    const expires=setTimeout(()=>notice.remove(),6500);
    button.onclick=async()=>{
        if(!await put(libraryKey,storeArtist(get(libraryKey,[]),artist))) return;
        clearTimeout(expires);notice.remove();onRestore();toast('Исполнитель восстановлен');
    };
}

function artistProfileLinks(artist) {
    const known=[
        ['Spotify',artist.spotifyUrl],['Яндекс Музыка',artist.yandexUrl],['SoundCloud',artist.soundcloudUrl],
        ['YouTube',artist.youtubeUrl],['Apple Music',artist.appleUrl],['Genius',artist.geniusUrl],
        ['MusicBrainz',artist.catalog?.id ? 'https://musicbrainz.org/artist/'+encodeURIComponent(artist.catalog.id) :
            recordingId.test(artist.id)?'https://musicbrainz.org/artist/'+encodeURIComponent(artist.id):''],
    ];
    return known.map(([site,url])=>safeUrl(url)?`<a href="${esc(safeUrl(url))}" rel="noopener noreferrer" target="_blank">${site} ↗</a>`:'').join(' ');
}

function artistLibraryCard(artistId) {
    const dialog = document.createElement('dialog');
    const request = new AbortController();
    document.body.append(dialog);
    dialog.onclose = () => {
        request.abort();
        dialog.remove();
    };
    const update = changes => {
        const entries = get(libraryKey, []);
        const artist=entries.find(a=>a.id===artistId);
        if (!artist) return false;
        const profiles=ArtistIdentity.parts(artist).map(p=>p.id===artist.id?{...p,...changes}:p);
        const replacement=ArtistIdentity.entity(profiles,artist.id);
        return put(libraryKey,entries.map(a=>a.id===artistId?replacement:a));
    };
    const show = () => {
        const record=get(libraryKey,[]).find(a=>a.id===artistId);
        if(!record){dialog.close();return;}
        const mbProfile=ArtistIdentity.parts(record).find(p=>recordingId.test(p.id));
        const artist={...record,catalog:mbProfile||record.catalog};
        const results = artistTournamentStats(artist);
        const totals = results.reduce((sum, item) => [sum[0] + item.played, sum[1] + item.wins, sum[2] + Number(item.champion)], [0,0,0]);
        const best=new Map();
        for (const {winningTracks} of results.filter(item=>!item.t.community)) {
            for (const track of winningTracks) {
                const previous=best.get(track.id);
                best.set(track.id,{title:track.title,total:(previous?.total??0)+1});
            }
        }
        const leaders=[...best.values()].sort((a,b)=>b.total-a.total).slice(0,5);
        dialog.innerHTML = `<div class="section-top">${artistAvatar(artist)}<h2>${esc(artist.name)}</h2><button id="library-close" aria-label="Закрыть">×</button></div>
            <div class="actions">${artistProfileLinks(artist)}</div>
            <h3>Турниры</h3><div class="stats">${[results.length,...totals].map((n,i) => `<div><strong>${n}</strong><small>${['Турниры','Матчи','Победы','Титулы'][i]}</small></div>`).join('')}</div>
            ${results.map(({t,played,wins,champion},i) => `<div class="line"><button data-library-history="${i}">${esc(t.name)}</button><small>${wins}/${played}${champion?' · Чемпион':''}</small></div>`).join('')}
            ${leaders.length?`<h3>Успешные треки в личных турнирах</h3><ol>${leaders.map(item=>`<li>${esc(item.title)} · ${item.total}</li>`).join('')}</ol>`:''}
            <h3>Релизы</h3><p class="muted">${artist.catalog ? esc([artist.catalog.name,artist.catalog.detail].filter(Boolean).join(' · ')) : 'Выбери совпадение в MusicBrainz, чтобы загрузить релизы и дискографию.'}</p>
            <div class="actions"><button id="library-match">${artist.catalog?'Сменить совпадение':'Найти в MusicBrainz'}</button>
            ${artist.catalog?'<button id="library-refresh">Обновить релизы</button><button id="library-tracks">Показать записи</button>':''}</div>
            <div id="library-card-status" role="status"></div><div id="library-discography" class="scroll"></div>
            ${artist.checked&&Array.isArray(artist.releases)?`<small>Проверено ${esc(new Date(artist.checked).toLocaleString('ru-RU'))} · новых при последней проверке: ${artist.releases.filter(r=>r.new).length}</small>`:''}
            <ul>${(artist.releases ?? []).map(r=>`<li>${esc(r.title)} · ${esc(r.date)}${r.new?' · Новый':''}</li>`).join('')}</ul>
            <div class="actions"><button data-builder="home">+ В турнир треков</button>
            <button data-builder="artists">+ В турнир исполнителей</button></div>`;
        dialog.querySelector('#library-close').onclick = () => dialog.close();
        dialog.querySelectorAll('[data-library-history]').forEach(button => button.onclick = () => {
            dialog.close();
            openHistory(results[Number(button.dataset.libraryHistory)].t);
        });
        dialog.querySelectorAll('[data-builder]').forEach(button => button.onclick = async () => {
            await addTournamentArtists([record]);
            dialog.close();
            page(button.dataset.builder);
        });
        const status = dialog.querySelector('#library-card-status');
        const run = async work => {
            dialog.querySelectorAll('#library-match, #library-refresh, #library-tracks').forEach(item => item.disabled = true);
            status.textContent = 'Загрузка…';
            try { await work(); }
            catch (error) { if (error.name !== 'AbortError') status.textContent = error.message; }
            finally {
                dialog.querySelectorAll('#library-match, #library-refresh, #library-tracks').forEach(item => item.disabled = false);
            }
        };
        dialog.querySelector('#library-match').hidden=Boolean(artist.catalog);
        dialog.querySelector('#library-match').onclick = () => run(async () => {
            const {artists} = await api('/api/artists?q=' + encodeURIComponent(artist.name), undefined, request.signal);
            status.innerHTML = artists.map((a,i) => `<button data-catalog-match="${i}">${esc([a.name,a.detail].filter(Boolean).join(' · '))}</button>`).join('')
                || 'Совпадений в MusicBrainz нет.';
            status.querySelectorAll('[data-catalog-match]').forEach(button => button.onclick = async () => {
                const catalog = artists[Number(button.dataset.catalogMatch)];
                if(catalog.id!==artist.catalog?.id && !await changeArtistMatch(record,catalog,true))return;
                if(await update({releases:[],checked:null}))show();
            });
        });
        const catalogTracks=dialog.querySelector('#library-tracks');
        if (catalogTracks) catalogTracks.onclick=()=>{dialog.close();openCollection([record]);};
        const refresh = dialog.querySelector('#library-refresh');
        if (refresh) refresh.onclick = () => run(async () => {
            const {releases} = await api('/api/artists/' + artist.catalog.id + '/recent-releases', undefined, request.signal);
            const known = new Set((artist.releases ?? []).map(r=>r.id));
            if (await update({checked:Date.now(), releases:releases.map(r=>({...r,new:!!artist.checked && !known.has(r.id)}))})) show();
        });
    };
    show();
    dialog.showModal();
}


const defaultUiSettings={personalRanking:false,catalogMode:'all',provider:'youtube',glow:'normal',motion:'system',density:'normal',fullscreen:false,collapsed:false};
let uiSettings={...defaultUiSettings,...get('tb-ui-settings',{})};
if (!matchPlayers[uiSettings.provider]) uiSettings.provider='youtube';
const layoutRoot=$('.studio');
let mobileMenu=false;

function applyUiSettings() {
    layoutRoot.classList.toggle('nav-collapsed',Boolean(uiSettings.collapsed));
    layoutRoot.classList.toggle('mobile-menu',mobileMenu);
    layoutRoot.dataset.glow=uiSettings.glow;
    layoutRoot.dataset.motion=uiSettings.motion;
    layoutRoot.dataset.density=uiSettings.density;
    const mobile=matchMedia('(max-width:850px)').matches;
    $('#nav-toggle').setAttribute('aria-expanded',String(mobile?mobileMenu:!uiSettings.collapsed));
    $('#nav-toggle').setAttribute('aria-label',mobile?'Меню навигации':uiSettings.collapsed?'Развернуть навигацию':'Свернуть навигацию');
}

function toggleFullscreen() {
    const action=document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.();
    action?.catch(()=>toast('Полноэкранный режим недоступен.'));
}
$('#nav-toggle').onclick=()=>{
    if (matchMedia('(max-width:850px)').matches) mobileMenu=!mobileMenu;
    else {
        uiSettings.collapsed=!uiSettings.collapsed;
        put('tb-ui-settings',uiSettings);
    }
    applyUiSettings();
};
document.querySelector('.site-header nav').addEventListener('click',()=>{
    mobileMenu=false;
    applyUiSettings();
});
matchMedia('(max-width:850px)').addEventListener('change',applyUiSettings);

const builderKey='tb-builder';
function migrateBuilderDraft(previous) {
    const next={...defaults(),...previous};
    if(!previous.collectionSelection && Array.isArray(previous.types)){
        const hidden=next.tracks.filter(t=>!next.types.includes(t.category)).map(t=>t.id);
        next.excluded=[...new Set([...next.excluded,...hidden])];
    }
    next.collectionSelection=true;
    return next;
}
function readBuilder() {
    const saved=get(builderKey,null);
    if (!saved) return;
    if (Array.isArray(saved.draft?.artists) && Array.isArray(saved.draft?.tracks)) {
        draft=migrateBuilderDraft(saved.draft);
    }
    sourceDrafts=Object.fromEntries(Object.entries(saved.sourceDrafts??{}).map(([k,v])=>[k,migrateBuilderDraft(v)]));
    rotationOrder=saved.rotationOrder==='oldest'?'oldest':'random';
    artistSlots=bracketSizes.includes(saved.artistSlots)?saved.artistSlots:0;
}
let sourceDrafts={};
function builderSnapshot(next=draft,modes=sourceDrafts){
    return {draft:next,rotationOrder,artistSlots,sourceDrafts:modes};
}
function saveBuilder() {
    return deviceReady && !Account.leaving() && put(builderKey,builderSnapshot());
}
function updateBuilderSummary() {
    const box=$('#builder-summary');
    if (!box) return;
    const pool=eligible();
    const available=artistCup?draft.artists.filter(a=>pool.some(t=>artistOwns(a,t))).length:pool.length;
    const slots=artistCup?(artistSlots||Math.max(4,E.nextPower(available))):draft.slots;
    const note=available<2?' · Нужно минимум два участника':available>slots?' · Есть участники сверх сетки':'';
    box.textContent=`Артисты: ${draft.artists.length} · Треки: ${pool.length} · Сетка: ${slots}${note}`;
}
let builderTimer;
for (const event of ['change','input']) app.addEventListener(event,()=>{
    if (!inBuilder() && viewPage!=='preview') return;
    clearTimeout(builderTimer);
    builderTimer=setTimeout(()=>{saveBuilder();updateBuilderSummary()},180);
});
window.addEventListener('pagehide',saveBuilder);
document.addEventListener('visibilitychange',()=>{if(document.hidden && inBuilder())saveBuilder();});

function downloadFile(blob, name) {
    const url=URL.createObjectURL(blob);
    const link=document.createElement('a');
    link.href=url;link.download=name;link.click();
    setTimeout(()=>URL.revokeObjectURL(url),2000);
}

const backupArrays=[collectionKey,matchKey,'tb-music-references','tb-saved','tb-community-history','tb-community','tb-history-removed','tb-presets',libraryKey];
function backup() {
    saveBuilder();
    const records=Object.fromEntries(backupArrays.map(key=>[key,get(key,[])]));
    return {version:1,records,settings:uiSettings,builder:get(builderKey,null)};
}
function validTournament(t) {
    return typeof t?.id==='string' && typeof t.name==='string' && Array.isArray(t.tracks)
        && t.tracks.length>=2 && t.tracks.every(track=>typeof track?.id==='string' && typeof track.title==='string' && typeof track.artist==='string' && Array.isArray(track.artistIds))
        && Array.isArray(t.rounds) && t.rounds.length>0 && t.rounds.every(round=>Array.isArray(round?.matches) && Array.isArray(round.byes)
            && round.matches.every(match=>typeof match?.a==='string' && typeof match?.b==='string' && (match.score===null || Number.isFinite(match.score))));
}
async function importBackup(data) {
    if(data?.version!==1||!data.records) throw Error('Выбери JSON, экспортированный из настроек TrackBattle.');
    const restored={};
    for (const key of backupArrays) {
        let input=data.records[key];
        if ([collectionKey,matchKey,'tb-music-references'].includes(key) && input===undefined) continue;
        if (key===libraryKey && input===undefined) {
            const subscriptions=data.records[legacyLibraryKey]??[];
            if(!Array.isArray(subscriptions)||!subscriptions.every(a=>/^[a-zA-Z0-9]{22}$/.test(a?.id??'')&&typeof a.name==='string')) {
                throw Error('Файл содержит повреждённую библиотеку Spotify.');
            }
            const artists=Array.isArray(data.builder?.draft?.artists)?data.builder.draft.artists.filter(a=>validArtist(a)&&!a.id.startsWith('demo-')):[];
            input=[...subscriptions.map(spotifyLibraryArtist),...artists];
        }
        if (!Array.isArray(input)) throw Error('Файл содержит повреждённые сохранения.');
        if (key==='tb-saved'||key==='tb-community-history') {
            if (!input.every(validTournament)) throw Error('Файл содержит повреждённый турнир.');
        } else if (['tb-history-removed','tb-community'].includes(key)) {
            if (!input.every(value=>typeof value==='string')) throw Error('Файл содержит повреждённую историю.');
        } else if (key===collectionKey) {
            if(!input.every(validCollection))throw Error('Повреждены коллекции записей.');
        } else if (key===matchKey) {
            if(!input.every(validArtistDecision))throw Error('Повреждены связи исполнителей.');
        } else if (key==='tb-music-references') {
            if(!input.every(t=>typeof t?.id==='string' && typeof t.name==='string' && ['track','album','playlist'].includes(t.kind) &&
                (t.tracks===undefined||Array.isArray(t.tracks)&&t.tracks.every(i=>typeof i?.name==='string'))))throw Error('Некорректный архив музыкальных ссылок.');
        } else if (key===libraryKey) {
            if (!input.every(validArtist)) throw Error('Файл содержит повреждённую библиотеку.');
            restored[key]=input.reduce((entries,artist)=>storeArtist(entries,artist),get(key,[]));
            continue;
        } else if (!input.every(p=>typeof p?.name==='string' && typeof p.settings==='object' && p.settings)) {
            throw Error('Файл содержит повреждённый пресет.');
        }
        const identity=item=>typeof item==='string'?item:item.id??item.name;
        const kept=new Map(get(key,[]).map(item=>[identity(item),item]));
        for (const item of input) if (!kept.has(identity(item))) kept.set(identity(item),item);
        restored[key]=[...kept.values()];
    }
    // Preserve this browser's draft and preferences when they already exist.
    if (!DeviceStore.getItem(Account.scope('tb-ui-settings')) && data.settings) {
        restored['tb-ui-settings']={...defaultUiSettings,...Object.fromEntries(
            Object.entries(data.settings).filter(([key,value])=>Object.hasOwn(defaultUiSettings,key)&&typeof value===typeof defaultUiSettings[key]))};
    }
    if (!draft.artists.length && !draft.tracks.length && Array.isArray(data.builder?.draft?.tracks) && Array.isArray(data.builder?.draft?.artists)) restored[builderKey]=data.builder;
    await writeLocalBatch(Object.entries(restored));
    readBuilder();
    uiSettings={...defaultUiSettings,...get('tb-ui-settings',{})};
    if (!matchPlayers[uiSettings.provider]) uiSettings.provider='youtube';
    applyUiSettings();
}

const presetFields=['slots','mode','quota','from','to','unknown','soloOnly','adaptive','types','selection','visibility','minimum'];
function settingsPage() {
    const presets=get('tb-presets',[]);
    const controls=[
        ['provider','Площадка для кнопки «Слушать»',[['youtube','YouTube'],['soundcloud','SoundCloud']]],
        ['glow','Свечение арены',[['normal','Полное'],['soft','Мягкое'],['off','Выключено']]],
        ['motion','Анимации',[['system','Как в системе'],['off','Выключены']]],
        ['density','Плотность интерфейса',[['normal','Стандартная'],['compact','Компактная']]],
    ];
    app.innerHTML=`<header class="workspace-heading"><h1>Настройки</h1></header><div class="layout settings-layout">
    <section class="panel"><h2>Интерфейс и арена</h2><label class="field">Основной музыкальный каталог<select data-ui-setting="catalogMode">${catalogOptions(uiSettings.catalogMode==='extended'?'all':uiSettings.catalogMode)}</select></label>
    ${controls.map(([key,label,options])=>`<label class="field">${label}<select data-ui-setting="${key}">${previewOptions(options,uiSettings[key])}</select></label>`).join('')}
    <label class="field"><input type="checkbox" data-ui-setting="fullscreen" ${uiSettings.fullscreen?'checked':''}> Включать полный экран при запуске личного турнира</label>
    <h3>Горячие клавиши</h3><dl class="shortcut-list"><dt>← / →</dt><dd>Изменить оценку на 1%</dd><dt>Shift + ← / →</dt><dd>Изменить на 5%</dd><dt>Enter</dt><dd>Подтвердить счёт</dd><dt>Escape</dt><dd>Закрыть диалог</dd></dl></section>
    <div><section class="panel"><h2>Хранилище и данные</h2><p id="storage-metrics" role="status">Подсчёт…</p><button id="clean-cache">Очистить временный кэш</button><p class="muted">Хранятся в этом браузере. Экспорт переносит историю, черновик, настройки и артистов. Доступ организатора коллективного турнира привязан к исходному браузеру.</p>
    <div class="actions"><button id="backup-download">Экспорт JSON</button><label>Импорт JSON<input type="file" id="backup-upload" accept=".json,application/json"></label></div></section>
    <section class="panel"><h2>Пресеты турнира</h2><form id="preset-form" class="search"><input name="name" required maxlength="70" placeholder="Название пресета"><button>Сохранить текущие настройки</button></form>
    ${presets.map((preset,i)=>`<div class="line"><strong>${esc(preset.name)}</strong><button data-preset="${i}">Применить</button><button data-delete-preset="${i}" aria-label="Удалить ${esc(preset.name)}">Удалить</button></div>`).join('')}</section></div></div>`;
    app.querySelectorAll('[data-ui-setting]').forEach(input=>input.onchange=()=>{
        uiSettings[input.dataset.uiSetting]=input.type==='checkbox'?input.checked:input.value;
        put('tb-ui-settings',uiSettings);applyUiSettings();
    });
    const scope=DeviceStore.prefix(Account.scope(builderKey));
    async function metrics(){
        const info=await DeviceStore.diagnostics(scope),box=$('#storage-metrics');
        if(!box)return;
        const mb=n=>(n/1048576).toLocaleString('ru-RU',{maximumFractionDigits:2})+' МБ';
        const blocks=Object.entries(info.sizes).map(([k,n])=>k+' — '+mb(n));
        box.textContent='Занято сайтом: '+(info.usage===undefined?'неизвестно':mb(info.usage))+
            ' · Квота: '+(info.quota===undefined?'неизвестна':mb(info.quota))+
            ' · Турниры: '+info.tournaments+' · Коллекции: '+mb(info.sizes[collectionKey]||0)+
            ' · Резервные копии конфликтов: '+info.conflicts+' · Изменений в очереди: '+info.pending+' · '+(Account.state()?(Account.syncWarning()||'Аккаунт подключён'):'Гостевой режим')+
            ' · Последняя запись: '+(info.last?new Date(info.last).toLocaleString('ru-RU'):'—');
        const details=document.createElement('details'),summary=document.createElement('summary');summary.textContent='Размеры блоков до устранения повторов';details.append(summary,document.createTextNode(blocks.join(' · ')));box.append(details);
    }
    metrics().catch(e=>toast(e.message));
    $('#clean-cache').onclick=async()=>{try{temporaryPages.clear();identityEvidence.clear();await DeviceStore.cleanCache(scope);await metrics();toast('Временный кэш очищен.');}catch(e){toast(e.message);}};
    $('#backup-download').onclick=async()=>{try{
        const data=await DeviceStore.scopedBackup(scope);
        downloadFile(new Blob([JSON.stringify(data)],{type:'application/json'}),'TrackBattle-backup.json');
    }catch(error){toast(error.message);}};
    $('#backup-upload').onchange=async event=>{
        const file=event.target.files[0];if(!file)return;
        try{
            const data=JSON.parse(await file.text());
            if(data.version===2){await DeviceStore.restore(data,scope);Account.queue();readBuilder();}
            else{await DeviceStore.warm(scope);await importBackup(data);}
            toast('Резервная копия восстановлена');settingsPage();
        }catch(error){toast(error.message);}finally{event.target.value='';}
    };
    $('#preset-form').onsubmit=async event=>{
        event.preventDefault();
        const name=new FormData(event.currentTarget).get('name').trim();
        if (!name) return;
        if (presets.some(p=>p.name===name) && !confirm('Заменить пресет с этим названием?')) return;
        const settings=Object.fromEntries(presetFields.map(key=>[key,draft[key]]));
        if (await put('tb-presets',[...presets.filter(p=>p.name!==name),{name,settings,rotationOrder,artistSlots}])) settingsPage();
    };
    app.querySelectorAll('[data-preset]').forEach(button=>button.onclick=()=>{
        const preset=presets[Number(button.dataset.preset)];
        for (const key of presetFields) if (Object.hasOwn(preset.settings,key)) draft[key]=preset.settings[key];
        rotationOrder=preset.rotationOrder==='oldest'?'oldest':'random';
        artistSlots=bracketSizes.includes(preset.artistSlots)?preset.artistSlots:0;
        saveBuilder();page(artistCup?'artists':'home');
    });
    app.querySelectorAll('[data-delete-preset]').forEach(button=>button.onclick=async()=>{
        if (await put('tb-presets',presets.filter((_,i)=>i!==Number(button.dataset.deletePreset)))) settingsPage();
    });
}

function summarizeTournaments(tournaments) {
    const artistWins=new Map(),trackWins=new Map(),artists=new Set(),tracks=new Set(),results=[];
    const count=(table,key,name,won,photo)=>{
        const value=table.get(key)??{name,wins:0,matches:0,photo};
        value.matches++;value.wins+=Number(won);table.set(key,value);
    };
    for (const tournament of tournaments) {
        const catalog=new Map(E.allTracks(tournament).map(t=>[t.id,t]));
        const artistKey=t=>trackIdentity(t)?.entityId||t.artistEntityIds?.[0]||t.entrantId||t.artistIds?.[0]||normalized(t.artist);
        for (const track of catalog.values()) {
            for (const id of track.providerArtistIds||track.artistIds||[artistKey(track)]) artists.add(artistLookup.get(id)?.entityId||'tb-artist:'+id);
            tracks.add(track.id);
        }
        for (const round of tournament.rounds) for (const match of round.matches) {
            if (match.score==null) continue;
            const a=catalog.get(match.a),b=catalog.get(match.b);
            if (!a||!b) continue;
            const winner=match.tieWinner||(match.score>50?match.a:match.b);
            const distinct=new Set();
            for (const [side,opponent] of [[a,b],[b,a]]) {
                count(trackWins,side.id,side.title,side.id===winner);
                const key=artistKey(side);
                if (!distinct.has(key)) count(artistWins,key,side.entrantName||side.artist,side.id===winner||artistKey(opponent)===key,trackPortrait(side));
                distinct.add(key);
            }
            results.push({title:a.title+' / '+b.title,score:Math.max(match.score,100-match.score)});
        }
    }
    return {tournaments:tournaments.length,artists:artists.size,tracks:tracks.size,results,artistWins,trackWins};
}
function userStatistics() {
    const tournaments=visibleTournaments();
    app.innerHTML=`<header class="workspace-heading"><h1>Статистика</h1></header><p class="muted">По турнирам, сохранённым в этом браузере.</p>
    ${[[false,'Турниры треков'],[true,'Турниры исполнителей']].map(([rotation,label])=>{
        const s=summarizeTournaments(tournaments.filter(t=>Boolean(t.rotation)===rotation));
        const sorted=s.results.slice().sort((a,b)=>a.score-b.score);
        const rows=table=>[...table.values()].sort((a,b)=>b.wins-a.wins||b.matches-a.matches).slice(0,5)
            .map(item=>`<li>${table===s.artistWins?creditPortrait({artist:item.name,artistPhoto:item.photo}):''}${esc(item.name)} · ${item.wins} / ${item.matches} матчей</li>`).join('')||'<li>Нет сыгранных матчей</li>';
        const result=value=>value?`${esc(value.title)} · ${format(value.score)}%`:'—';
        const mean=sorted.length?format(sorted.reduce((sum,m)=>sum+m.score,0)/sorted.length)+'%':'—';
        return `<section class="panel"><h2>${label}</h2><div class="stats">${[[s.tournaments,'Турниры'],[sorted.length,'Матчи'],[s.artists,'Артисты'],[s.tracks,'Треки'],[mean,'Средний счёт победы']].map(([value,label])=>`<div><strong>${value}</strong><small>${label}</small></div>`).join('')}</div>
        <div class="two"><div><h3>Артисты по числу побед</h3><ol>${rows(s.artistWins)}</ol></div><div><h3>Треки по числу побед</h3><ol>${rows(s.trackWins)}</ol></div></div>
        <p>Самый близкий матч · ${result(sorted[0])}</p><p>Самая уверенная победа · ${result(sorted.at(-1))}</p></section>`;
    }).join('')}`;
}

function accountBadge() {
    const session=Account.state();
    const profile=get('profile',{});
    const photo=[profile.avatar,session?.avatar,...(session?.identityProfiles??[]).map(i=>i.photo)].map(safeUrl).find(url=>url.startsWith('https:'))||'';
    const button=$('#account-access');
    button.innerHTML=session
        ? `${photo.startsWith('https:')?`<img class="account-avatar" alt="" referrerpolicy="no-referrer" src="${esc(photo)}">`:''}<span>${esc(profile.nickname||session.nickname||'Аккаунт')}</span>`
        : 'Войти';
    button.disabled=false;button.removeAttribute('aria-label');button.onclick=()=>page('account');
}

function accountTestPage() {
    app.innerHTML=`<header class="workspace-heading"><h1>Закрытая проверка входа</h1></header>
        <section class="panel account-panel"><form id="account-test-form">
        <label class="field">Ключ проверки из Render<input name="key" type="password" maxlength="128" autocomplete="off" required></label>
        <button class="primary">Открыть проверку на час</button>
        <p id="test-status" role="status"></p></form></section>`;
    $('#account-test-form').onsubmit=async event=>{
        event.preventDefault();
        const field=event.currentTarget.elements.key;
        const key=field.value;
        field.value='';
        try { await Account.unlock(key); }
        catch(error) { $('#test-status').textContent=error.message; }
    };
}

function accountPage() {
    const session=Account.state();
    const profile=get('profile',{});
    const choices=Account.providers().map(provider=>{
        const linked=session?.identities.includes(provider);
        const logo=provider==='custom:yandex'?'yandex':provider;
        const icon=`<img class="provider-logo" alt="" src="/providers/${logo}.svg">`;
        return `<button data-provider="${esc(provider)}" ${linked?'disabled':''}>${icon}${esc(Account.label(provider))}${linked?' · Привязан':Account.privateProvider(provider)?' · Проверка':''}</button>`;
    }).join('');
    app.innerHTML=`<header class="workspace-heading"><h1>${session?'Личный кабинет':'Вход в TrackBattle'}</h1></header>
        <section class="panel account-panel">
        ${session?`<form id="account-profile"><label class="field">Никнейм<input name="nickname" maxlength="60" required value="${esc(profile.nickname||session.nickname)}"></label>
          <label class="field">URL аватара<input name="avatar" type="url" maxlength="1000" value="${esc(profile.avatar||session.avatar)}"></label>
          <button class="primary">Сохранить профиль</button></form>
          <h2>Способы входа</h2>${(session.identityProfiles??[]).map(i=>`<div class="line identity-row">${artistAvatar({name:i.name||Account.label(i.provider),photo:i.photo})}
          <div class="grow"><strong>${esc(Account.label(i.provider))} · Подключён</strong><small>${esc([i.name,i.email].filter(Boolean).join(' · '))}</small>
          ${safeUrl(i.profileUrl)?`<a href="${esc(i.profileUrl)}" target="_blank" rel="noopener noreferrer">Профиль ↗</a>`:''}</div>
          <button data-unlink="${esc(i.id)}" ${i.id&&session.identityProfiles.some(j=>j.id!==i.id&&Account.providers().includes(j.provider)&&!Account.privateProvider(j.provider))?'':'disabled'}>Отвязать</button></div>`).join('')}`
          : '<p class="muted">Аккаунт хранит турниры, исполнителей и настройки между устройствами.</p>'}
        <div class="actions">${choices||'<p class="muted">Подтверждённые способы входа пока недоступны.</p>'}</div>
        ${!session&&choices?'<label><input id="account-transfer" type="checkbox"> Перенести гостевые сохранения этого браузера в мой аккаунт</label>':''}
        ${session?`<h2>Мои данные</h2><div class="actions">
          <button id="account-import">Перенести гостевые данные</button><button id="account-export">Экспорт JSON</button>
          <button id="account-settings">Настройки</button><button id="account-logout">Выйти</button>
          <button class="danger" id="account-delete">Удалить аккаунт</button></div>`
          : '<button id="account-guest">Продолжить как гость</button>'}
        ${session?.catalogModerator?'<button data-ai-lab>TrackBattle AI Lab</button><details data-moderation><summary>Предложения для общего каталога</summary><div data-queue></div></details>':''}
        ${Account.testing()?`<p>Закрытая проверка активна в этом браузере.${session?' UUID аккаунта <code>'+esc(session.id)+'</code>':''}</p>`:''}
        <p id="account-status" role="status">${esc(Account.notice())}</p></section>`;
    const perform = async (button, action)=>{
        button.disabled=true;
        try { await action(); } catch(error) { toast(error.message); }
        finally {button.disabled=false;}
    };
    app.querySelector('[data-ai-lab]')?.addEventListener('click',()=>openAiLab());
    const moderation=app.querySelector('[data-moderation]');
    if(moderation)moderation.ontoggle=async()=>{
        if(!moderation.open)return;
        const box=moderation.querySelector('[data-queue]');box.textContent='Загрузка…';
        try{
            const proposals=await api('/api/catalog/moderation');
            box.innerHTML=proposals.map(p=>`<article><a href="https://musicbrainz.org/recording/${esc(p.recording)}" target="_blank" rel="noopener noreferrer">Открыть запись MusicBrainz ↗</a><p>${esc(p.patch)}</p><button data-approve>Принять</button><button data-reject>Отклонить</button></article>`).join('')||'Новых предложений нет.';
            [...box.querySelectorAll('article')].forEach((el,i)=>el.onclick=e=>{
                if(!e.target.matches('button'))return;
                perform(e.target,async()=>{await api('/api/catalog/moderation/'+encodeURIComponent(proposals[i].id),{approve:e.target.hasAttribute('data-approve')});el.remove();if(!box.childElementCount)box.textContent='Новых предложений нет.';});
            });
        }catch(error){box.textContent=error.message;}
    };
    app.querySelectorAll('[data-provider]').forEach(button=>button.onclick=()=>perform(button,
        ()=>Account.login(button.dataset.provider,Boolean(session),$('#account-transfer')?.checked)));
    app.querySelectorAll('[data-unlink]').forEach(button=>button.onclick=()=>{
        if(confirm('Отвязать этот профиль от TrackBattle?')) perform(button,()=>Account.unlink(button.dataset.unlink));
    });
    $('#account-guest')?.addEventListener('click',()=>page('home'));
    $('#account-profile')?.addEventListener('submit',async event=>{
        event.preventDefault();
        const data=new FormData(event.currentTarget);
        const nickname=data.get('nickname').trim();
        const avatar=data.get('avatar').trim();
        if(!nickname||avatar&&!safeUrl(avatar).startsWith('https:')) return toast('Проверь никнейм и HTTPS-ссылку на аватар.');
        if(await put('profile',{nickname,avatar})) {accountBadge();toast('Профиль сохранён');}
    });
    $('#account-settings')?.addEventListener('click',()=>page('settings'));
    $('#account-import')?.addEventListener('click',()=>{
        if(confirm('Перенести данные из гостевого режима этого браузера и права на созданные здесь коллективные турниры в аккаунт?')) Account.importGuest();
    });
    $('#account-export')?.addEventListener('click',async()=>{
        try{const copy=await DeviceStore.scopedBackup(DeviceStore.prefix(Account.scope(builderKey)));
            downloadFile(new Blob([JSON.stringify(copy)],{type:'application/json'}),'TrackBattle-account.json');
        }catch(e){toast(e.message);}
    });
    $('#account-logout')?.addEventListener('click',event=>perform(event.currentTarget,Account.logout));
    $('#account-delete')?.addEventListener('click',event=>{
        if (prompt('Удаление аккаунта, его синхронизированных данных и созданных коллективных турниров необратимо. Введи УДАЛИТЬ для подтверждения.')==='УДАЛИТЬ') perform(event.currentTarget,Account.remove);
    });
}

function accountDataUpdated() {
    refreshArtists(false);
    token=get('tb-token',token);
    accountBadge();
    if (active && (viewPage==='battle' || viewPage==='history')) {
        if (active.community && viewPage==='battle') return;
        const saved=get(active.community?'tb-community-history':'tb-saved',[]).find(t=>t.id===active.id);
        if (!saved) return page('archive');
        if (JSON.stringify(active)!==JSON.stringify(saved)) {
            active=saved;
            score=50;
            document.querySelector('#edit-score')?.closest('dialog')?.close();
            render();
        }
        return;
    }
    if (viewPage==='preview') return;
    const collectionOpen=Boolean(document.querySelector('dialog.music-collection[open]'));
    if (!collectionOpen && document.activeElement?.matches('input,textarea,select')) return;
    if (collectionOpen || viewPage==='settings' || inBuilder()) {
        readBuilder();
        refreshArtists();
        uiSettings={...defaultUiSettings,...get('tb-ui-settings',{})};
        if(!matchPlayers[uiSettings.provider]) uiSettings.provider='youtube';
        applyUiSettings();
    }
    render();
}

Account.start({
    notify:toast,
    syncFeedback:message=>{
        const feedback=document.querySelector('dialog.music-collection[open] [data-sync-notice]');
        if(feedback)feedback.textContent=message;
        else if(message)toast(message);
    },
    updated:accountDataUpdated,
    activate:async()=>{
        deviceReady=true;token=get('tb-token','');
        if(!token){token=Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,'0')).join('');put('tb-token',token);}
        readBuilder();
        if(!Account.state() && !DeviceStore.getItem(libraryKey)) {await DeviceStore.load('tb-saved');migrateArtistLibrary();}
        uiSettings={...defaultUiSettings,...get('tb-ui-settings',{})};
        refreshArtists();
        reconcileSavedProfiles();
        if(!matchPlayers[uiSettings.provider]) uiSettings.provider='youtube';
        applyUiSettings();
        accountBadge();
        restoreRoute();
        if(!offline && navigator.serviceWorker)navigator.serviceWorker.register('/sw.js').catch(e=>console.warn('TrackBattle offline shell',e.message));
    },
});
