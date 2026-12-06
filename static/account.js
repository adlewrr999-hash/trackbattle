'use strict';

const Account = (() => {
    const keys = new Set(['tb-saved','tb-community-history','tb-community','tb-history-removed',
        'tb-track-collections','tb-artist-matches','tb-music-references','tb-artist-library','tb-presets','tb-ui-settings','tb-builder','tb-token','profile']);
    const listKeys = new Set(['tb-saved','tb-community-history','tb-community','tb-history-removed','tb-track-collections','tb-artist-matches','tb-music-references','tb-artist-library','tb-presets']);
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
    let leaving=false, refreshing, authNotice='';
    function reloadScope(destination) {
        leaving=true;
        clearTimeout(timer);
        if (destination) window.history.replaceState(null,'',destination);
        location.reload();
    }
    const identifier = item => typeof item === 'string' ? item : item.id ?? item.name;
    const scope = key => session && keys.has(key) ? 'tb-account:'+session.id+':'+key : key;

    async function request(path, options = {}, retry = true) {
        const response = await fetch('/api/account'+path, {
            cache:'no-store', ...options, headers:{'Content-Type':'application/json',...options.headers},
        });
        if (response.status === 401 && retry && !['/config','/test-access','/logout'].includes(path)) {
            const refresh = () => fetch('/api/account/refresh',{method:'POST'});
            refreshing ??= (navigator.locks
                ? navigator.locks.request('tb-session-refresh',refresh) : refresh()).finally(()=>{refreshing=null});
            const refreshed = await refreshing;
            if (refreshed.ok) return request(path,options,false);
            if (refreshed.status >= 500) throw Error('Supabase временно недоступен.');
        }
        const data = await response.json();
        if (!response.ok && !(response.status===409 && path==='' && options.method==='PUT')) {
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
            const name=scope(key);
            const next=Object.hasOwn(data,key) ? JSON.stringify(data[key]) : null;
            if (localStorage.getItem(name)===next) continue;
            if (next===null) localStorage.removeItem(name);
            else localStorage.setItem(name,next);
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
        if (key==='tb-token' && remote) return remote;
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

    function pending() { return session && (!same(snapshot(accountPrefix()),base) || localStorage.getItem(accountPrefix()+'pending-guest-claim') || localStorage.getItem(accountPrefix()+'legacy-capability')); }
    function queue() {
        if (!session) return;
        changed=true;
        clearTimeout(timer);
        timer=setTimeout(()=>sync(),450);
    }

    async function sync() {
        if (!session || leaving) return;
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
                    reloadScope('/#account');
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
                for (const suffix of ['legacy-capability','pending-guest-claim']) {
                    const claimKey=accountPrefix()+suffix;
                    const old=localStorage.getItem(claimKey);
                    if (old && base['tb-token']) {
                        if (old!==base['tb-token']) await request('/claim',{method:'POST',body:JSON.stringify({account:id,token:old})});
                        localStorage.removeItem(claimKey);
                    }
                }
                changed=pending();
                if (repaint) updated();
                if (changed) queue();
            } catch(error) {
                if(error.status===401 || error.status===403) reloadScope('/#account');
                else if(changed) notify('Сохранение на сервере отложено. Копия осталась в этом браузере.');
            }
        })().finally(()=>{inFlight=null});
        return inFlight;
    }

    async function start(callbacks) {
        ({activate,notify,updated}=callbacks);
        if (location.protocol==='file:') return activate();
        const authResult=location.hash.match(/^#account\?auth=(ok|failed)$/)?.[1];
        if(authResult) window.history.replaceState(null,'','/#account');
        try {
            config=await request('/config');
            if (config.enabled) {
                const fresh=await request('');
                session=fresh;
                const prefix=accountPrefix();
                const cached=snapshot(prefix);
                if (cached['tb-token'] && fresh.data['tb-token'] && cached['tb-token']!==fresh.data['tb-token']) {
                    localStorage.setItem(prefix+'legacy-capability',cached['tb-token']);
                }
                const oldBase=localStorage.getItem(prefix+'base');
                const restored=oldBase ? merge(JSON.parse(oldBase),cached,fresh.data) : fresh.data;
                writeSnapshot(restored);
                base=clone(fresh.data);
                localStorage.setItem(prefix+'base',JSON.stringify(base));
                if (!restored['tb-token']) {
                    localStorage.setItem(scope('tb-token'),JSON.stringify(
                        Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,'0')).join('')));
                }
                if (authResult==='ok' && sessionStorage.getItem('tb-account-import')==='yes') importGuest(false);
                sessionStorage.removeItem('tb-account-import');
                if(pending()) queue();
            }
        } catch(error) {
            if(error.status!==401 && authResult) notify(error.message);
        } finally {
            if (authResult) {
                if (session && authResult==='ok') announceSession();
                sessionStorage.removeItem('tb-account-import');
                authNotice=authResult==='ok' && session ? 'Вход подтверждён. Аккаунт открыт.' :
                    'Вход или привязка не завершены. Проверь разрешения и журнал Authentication → Logs в Supabase.';
            }
            activate();
        }
        if (session) setInterval(()=>{if(!document.hidden) sync()},15000);
    }

    function guestValue(key) { return JSON.parse(localStorage.getItem(key) ?? 'null'); }
    function importGuest(publish = true) {
        if (!session) return;
        const guest=snapshot();
        if (guest['tb-token']) localStorage.setItem(accountPrefix()+'pending-guest-claim',guest['tb-token']);
        if (!guest['tb-artist-library']) {
            guest['tb-artist-library']=legacyLibrary(guestValue('tb-spotify-artists')??[],
                guest['tb-saved']??[],guest['tb-builder']?.draft?.artists??[]);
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
        announceSession();
        const prefix=accountPrefix();
        for (const key of Object.keys(localStorage)) if(key.startsWith(prefix)) localStorage.removeItem(key);
        reloadScope('/#home');
    }
    async function logout() {
        await sync();
        if (pending()) { await sync(); if(pending()) throw Error('Дождись отправки изменений перед выходом.'); }
        await request('/logout',{method:'POST',headers:{'X-Expected-Account':session.id}});
        const conflicts=allConflicts();
        if(conflicts.length) localStorage.setItem('tb-account-conflicts:'+session.id,JSON.stringify(conflicts));
        clearLocalAccount();
    }
    async function remove() {
        await sync();
        await request('',{method:'DELETE',headers:{'X-Confirm-Delete':'delete','X-Expected-Account':session.id}});
        localStorage.removeItem('tb-account-conflicts:'+session.id);
        clearLocalAccount();
    }

    function allConflicts() {
        const archive=JSON.parse(localStorage.getItem('tb-account-conflicts:'+session.id)??'[]');
        const current=JSON.parse(localStorage.getItem(accountPrefix()+'conflicts')??'[]');
        return [...archive,...current.filter(item=>!archive.some(old=>old.key===item.key && same(old.value,item.value)))];
    }

    function announceSession() {
        localStorage.setItem('tb-session-change',crypto.randomUUID());
    }
    window.addEventListener('storage',event=>{
        if (event.key==='tb-session-change' && !leaving) reloadScope('/#account');
    });
    document.addEventListener('visibilitychange',()=>{if(!document.hidden && session) sync()});
    window.addEventListener('online',()=>{if(session) sync()});


    return {start,scope,queue,tracks:key=>keys.has(key),sync,login,logout,remove,importGuest,
        state:()=>session, leaving:()=>leaving, notice:()=>authNotice, testing:()=>config?.testing,
        privateProvider:provider=>config?.testing && !config.publicProviders?.includes(provider),
        unlink:async id=>{
            await request('/identities/'+encodeURIComponent(id),{method:'DELETE',headers:{
                'X-Expected-Account':session.id,'X-Confirm-Unlink':'unlink'}});
            reloadScope('/#account');
        },
        unlock:async key=>{
            await request('/test-access',{method:'POST',headers:{'X-TrackBattle-Test-Key':key}});
            reloadScope('/#account');
        }, providers:()=>config?.providers??[], enabled:()=>config?.enabled,
        label:key=>providerNames[key]??key,
        exportData:()=>{
            const data=snapshot(accountPrefix());
            delete data['tb-token'];
            return {version:1,data,conflicts:allConflicts()};
        }};
})();
