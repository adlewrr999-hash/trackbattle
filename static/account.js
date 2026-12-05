'use strict';

const Account = (() => {
    const keys = new Set(['tb-saved','tb-community-history','tb-community','tb-history-removed',
        'tb-artist-library','tb-presets','tb-ui-settings','tb-builder','tb-token','profile']);
    const listKeys = new Set(['tb-saved','tb-community-history','tb-community','tb-history-removed','tb-artist-library','tb-presets']);
    const providerNames = {google:'Google',spotify:'Spotify','custom:yandex':'Яндекс ID'};
    let config, session, timer, inFlight, changed = false;
    let base = {}, activate, notify, updated;
    const clone = value => JSON.parse(JSON.stringify(value));
    function canonical(value) {
        if (Array.isArray(value)) return value.map(canonical);
        if (value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
        return value;
    }
    const same = (a,b) => a===b || JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
    let settleClaim=false;
    const identifier = item => typeof item === 'string' ? item : item.id ?? item.name;
    const scope = key => session && keys.has(key) ? 'tb-account:'+session.id+':'+key : key;

    async function request(path, options = {}, retry = true) {
        const response = await fetch('/api/account'+path, {
            cache:'no-store', ...options, headers:{'Content-Type':'application/json',...options.headers},
        });
        if (response.status === 401 && retry && path !== '/config') {
            const refreshed = await fetch('/api/account/refresh',{method:'POST'});
            if (refreshed.ok) return request(path,options,false);
        }
        const data = await response.json();
        if (!response.ok && response.status !== 409) {
            const error = Error(typeof data.detail === 'string' ? data.detail : 'Ошибка аккаунта.');
            error.status = response.status;
            throw error;
        }
        return data;
    }

    function snapshot(prefix = '') {
        const result = {};
        for (const key of keys) {
            const raw = localStorage.getItem(prefix+key);
            if (raw !== null) result[key]=JSON.parse(raw);
        }
        return result;
    }

    function accountPrefix() { return 'tb-account:'+session.id+':'; }

    function writeSnapshot(data) {
        for (const key of keys) {
            if (Object.hasOwn(data,key)) localStorage.setItem(scope(key),JSON.stringify(data[key]));
            else localStorage.removeItem(scope(key));
        }
    }

    function preserveConflict(key, item) {
        const name = accountPrefix()+'conflicts';
        const records = JSON.parse(localStorage.getItem(name) ?? '[]');
        if (!records.some(record => record.key===key && same(record.value,item))) {
            records.push({key,value:item,at:new Date().toISOString()});
            localStorage.setItem(name,JSON.stringify(records));
        }
        notify('Одновременные изменения: в аккаунте оставлена серверная версия. Копия этого устройства доступна в кабинете.');
    }

    function mergeValue(key, original, local, remote) {
        if (same(local,original)) return remote;
        if (same(remote,original) || same(local,remote)) return local;
        if (!listKeys.has(key)) {
            if (local!==undefined && key!=='tb-token') preserveConflict(key,local);
            return remote;
        }
        const asMap = list => new Map((list ?? []).map(item=>[identifier(item),item]));
        const ancestor=asMap(original), device=asMap(local), server=asMap(remote);
        const ids = new Set([...server.keys(),...device.keys(),...ancestor.keys()]);
        const result=[];
        for (const id of ids) {
            const prev=ancestor.get(id), mine=device.get(id), theirs=server.get(id);
            if (same(mine,prev)) {if(theirs!==undefined) result.push(theirs);}
            else if (same(theirs,prev)||same(mine,theirs)) {if(mine!==undefined) result.push(mine);}
            else {
                if(mine!==undefined) preserveConflict(key,mine);
                if(theirs!==undefined) result.push(theirs);
            }
        }
        return result;
    }

    function merge(original, local, remote) {
        const result={};
        for (const key of keys) {
            const value=mergeValue(key,original[key],local[key],remote[key]);
            if (value!==undefined) result[key]=value;
        }
        return result;
    }

    function pending() { return session && !same(snapshot(accountPrefix()),base); }
    function queue() {
        if (!session) return;
        changed=true;
        clearTimeout(timer);
        timer=setTimeout(()=>sync(),450);
    }

    async function sync() {
        if (!session) return;
        if (inFlight) return inFlight;
        const id=session.id;
        inFlight=(async()=>{
            try {
                const local=snapshot(accountPrefix());
                const outgoing=changed&&!same(local,base);
                const fresh=outgoing
                    ? await request('',{method:'PUT',body:JSON.stringify({account:id,revision:session.revision,data:local})})
                    : await request('');
                if (!session || session.id!==id) return;
                if (fresh.id!==id) {
                    notify('Сессия на этом устройстве изменилась. Перезагрузи страницу.');
                    return;
                }
                const current=snapshot(accountPrefix());
                const accepted=outgoing&&fresh.revision===session.revision+1&&same(fresh.data,local);
                const next=merge(accepted?local:base,current,fresh.data);
                const repaint=!same(next,current);
                writeSnapshot(next);
                base=clone(fresh.data);
                localStorage.setItem(accountPrefix()+'base',JSON.stringify(base));
                session=fresh;
                if (settleClaim && base['tb-token']) {
                    const old=guestValue('tb-token');
                    if (old && old!==base['tb-token']) await request('/claim',{method:'POST',body:JSON.stringify({account:id,token:old})});
                    settleClaim=false;
                }
                changed=!same(next,base);
                if (repaint) updated();
                if (changed) queue();
            } catch(error) {
                if(error.status===401) notify('Сессия истекла. Локальная копия аккаунта сохранена. Войди снова.');
                else if(changed) notify('Сохранение на сервере отложено. Копия осталась в этом браузере.');
            }
        })().finally(()=>{inFlight=null});
        return inFlight;
    }

    async function start(callbacks) {
        ({activate,notify,updated}=callbacks);
        if (location.protocol==='file:') return activate();
        const authResult=location.hash.match(/^#account\?auth=(ok|failed)$/)?.[1];
        if(authResult) history.replaceState(null,'','/#account');
        try {
            config=await request('/config');
            if (config.enabled) {
                const fresh=await request('');
                session=fresh;
                const prefix=accountPrefix();
                const cached=snapshot(prefix);
                const oldBase=localStorage.getItem(prefix+'base');
                const restored=oldBase ? merge(JSON.parse(oldBase),cached,fresh.data) : fresh.data;
                writeSnapshot(restored);
                base=clone(fresh.data);
                localStorage.setItem(prefix+'base',JSON.stringify(base));
                if (!fresh.data['tb-token']) {
                    localStorage.setItem(scope('tb-token'),JSON.stringify(
                        Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,'0')).join('')));
                }
                if (sessionStorage.getItem('tb-account-import')==='yes') importGuest(false);
                sessionStorage.removeItem('tb-account-import');
                if(pending()) queue();
            }
        } catch(error) {
            if(error.status!==401 && authResult) notify(error.message);
        } finally {activate();}
        if(authResult==='failed') notify('Вход или привязка не завершены. Проверь настройки провайдера Supabase.');
        if (session) setInterval(()=>{if(!document.hidden) sync()},15000);
    }

    function guestValue(key) { return JSON.parse(localStorage.getItem(key) ?? 'null'); }
    function importGuest(publish = true) {
        if (!session) return;
        const guest=snapshot();
        settleClaim=true;
        if (!guest['tb-artist-library']) {
            const legacy=guestValue('tb-spotify-artists')??[];
            guest['tb-artist-library']=legacy.map(spotifyLibraryArtist);
        }
        const data=snapshot(accountPrefix());
        for (const key of keys) {
            if (key==='tb-token'||key==='profile'||guest[key]===undefined) continue;
            if (key==='tb-artist-library') {
                data[key]=guest[key].filter(validArtist).reduce((entries,artist)=>storeArtist(entries,artist),data[key]??[]);
            } else if (listKeys.has(key)) {
                const records = new Map((data[key]??[]).map(item=>[identifier(item),item]));
                for (const item of guest[key]) {
                    const id=identifier(item);
                    if(!records.has(id)) records.set(id,item);
                    else if (!same(records.get(id),item)) preserveConflict(key,item);
                }
                data[key]=[...records.values()];
            } else if (data[key]===undefined || key==='tb-builder' &&
                !data[key]?.draft?.artists?.length && !data[key]?.draft?.tracks?.length) data[key]=guest[key];
            else if (!same(data[key],guest[key])) preserveConflict(key,guest[key]);
        }
        writeSnapshot(data);
        queue();
        if(publish) { updated();notify('Гостевые сохранения добавлены в аккаунт.'); }
    }

    async function login(provider, link, transfer) {
        if (transfer) sessionStorage.setItem('tb-account-import','yes');
        else sessionStorage.removeItem('tb-account-import');
        const result=await request('/oauth/'+encodeURIComponent(provider)+(link?'?link=true':''),{method:'POST',headers:link?{'X-Expected-Account':session.id}:{}});
        location.assign(result.url);
    }

    function clearLocalAccount() {
        const prefix=accountPrefix();
        for (const key of Object.keys(localStorage)) if(key.startsWith(prefix)) localStorage.removeItem(key);
        session=null;
        location.replace('/#home');
        location.reload();
    }
    async function logout() {
        await sync();
        if (pending()) { await sync(); if(pending()) throw Error('Дождись отправки изменений перед выходом.'); }
        await request('/logout',{method:'POST'});
        const conflicts=localStorage.getItem(accountPrefix()+'conflicts');
        if(conflicts) localStorage.setItem('tb-account-conflicts:'+session.id,conflicts);
        clearLocalAccount();
    }
    async function remove() {
        await sync();
        await request('',{method:'DELETE',headers:{'X-Confirm-Delete':'delete','X-Expected-Account':session.id}});
        localStorage.removeItem('tb-account-conflicts:'+session.id);
        clearLocalAccount();
    }

    window.addEventListener('visibilitychange',()=>{if(!document.hidden && session) sync()});
    window.addEventListener('online',()=>{if(session) sync()});
    window.addEventListener('pagehide',()=>{
        if (!session) return;
        localStorage.setItem(accountPrefix()+'base',JSON.stringify(base));
    });

    return {start,scope,queue,tracks:key=>keys.has(key),sync,login,logout,remove,importGuest,
        state:()=>session, providers:()=>config?.providers??[], enabled:()=>config?.enabled,
        label:key=>providerNames[key]??key,
        exportData:()=>{
            const data=snapshot(accountPrefix());
            delete data['tb-token'];
            return {version:1,data,conflicts:JSON.parse(localStorage.getItem(accountPrefix()+'conflicts')
                ?? localStorage.getItem('tb-account-conflicts:'+session.id)??'[]')};
        }};
})();
