'use strict';

const Account = (() => {
    const keys = new Set(['tb-saved','tb-community-history','tb-community','tb-history-removed',
        'tb-track-collections','tb-artist-matches','tb-music-references','tb-artist-library','tb-presets','tb-ui-settings','tb-builder','tb-token','profile']);
    const listKeys = new Set(['tb-saved','tb-community-history','tb-community','tb-history-removed','tb-track-collections','tb-artist-matches','tb-music-references','tb-artist-library','tb-presets']);
    const providerNames = {google:'Google',spotify:'Spotify','custom:yandex':'Яндекс ID'};
    let config, session, timer, inFlight, changed = false;
    let base = {}, activate, notify, updated, syncFeedback;
    let lastSyncNotice='';
    const conflictBuffer=[];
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
        const data = await response.json().catch(()=>null);
        if (!response.ok && !(response.status===409 && path==='' && ['PATCH','PUT'].includes(options.method))) {
            const error = Error(typeof data?.detail === 'string' ? data.detail : 'Сервер аккаунта вернул HTTP '+response.status+'.');
            error.status = response.status;
            throw error;
        }
        if(data===null)throw Error('Сервер аккаунта вернул некорректный ответ.');
        return data;
    }

    function snapshot(prefix = '') {
        const result = {};
        for (const key of keys) {
            const raw = DeviceStore.getItem(prefix+key);
            if (raw !== null) result[key]=JSON.parse(raw);
        }
        return result;
    }

    function accountPrefix() { return 'tb-account:'+session.id+':'; }

    async function decodeBase(raw){
        const value=JSON.parse(raw);
        if(value?.encoding!=='tb-sync-gzip-1')return value;
        const bytes=Uint8Array.from(atob(value.bytes),c=>c.charCodeAt(0));
        const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        return JSON.parse(await new Response(stream).text());
    }
    async function writeSnapshot(data,encodedBase,ack=[],profile,queue=[]){
        const changes=[...keys].map(key=>[scope(key),Object.hasOwn(data,key)?JSON.stringify(data[key]):null]);
        if(profile)changes.push([accountPrefix()+'session',JSON.stringify({...profile,data:undefined})]);
        if(encodedBase!==undefined)changes.unshift([accountPrefix()+'base',encodedBase]);
        const pendingConflicts=conflictBuffer.slice();
        if(pendingConflicts.length){
            const name=accountPrefix()+'conflicts';
            const records=JSON.parse(DeviceStore.getItem(name)||'[]');
            for(const row of pendingConflicts)if(!records.some(r=>r.key===row.key && same(r.value,row.value)))records.push(row);
            changes.push([name,JSON.stringify(records)]);
        }
        await DeviceStore.commit(changes,{ack,queue});
        conflictBuffer.splice(0,pendingConflicts.length);
    }
    function syncNotice(message){
        if(message===lastSyncNotice)return;
        lastSyncNotice=message;syncFeedback(message);
    }
    function syncError(error){
        if(error.name==='QuotaExceededError'||error.name==='SecurityError')return storageMessage(error);
        if(error.status===413||error.status===422)return 'Аккаунт не принял сохранение. '+error.message+' Локальная копия сохранена.';
        return 'Сохранение на сервере отложено. Копия осталась в этом браузере. '+error.message;
    }

    function preserveConflict(key, item) {
        conflictBuffer.push({key,value:item,at:new Date().toISOString()});
        notify('Одновременные изменения: в аккаунте оставлена серверная версия. Копия этого устройства доступна в кабинете.');
    }

    // Reconcile independent edits when a second device writes between Apply and the account PUT.
    function mergeDiscographyRecord(key,original,local,remote){
        let conflict=false;
        function field(before,mine,theirs){
            if(same(mine,before))return theirs;
            if(same(theirs,before)||same(mine,theirs))return mine;
            conflict=true;
            return theirs;
        }
        function fields(before={},mine,theirs,resolve){
            const result={};
            for(const name of new Set([...Object.keys(before),...Object.keys(mine),...Object.keys(theirs)])){
                const value=resolve(name,before[name],mine[name],theirs[name]);
                if(value!==undefined)result[name]=value;
            }
            return result;
        }
        function members(before=[],mine,theirs){
            const map=rows=>new Map(rows.map(row=>[identifier(row),row]));
            const old=map(before),a=map(mine),b=map(theirs);
            return [...new Set([...b.keys(),...a.keys()])].map(id=>field(old.get(id),a.get(id),b.get(id))).filter(row=>row!==undefined);
        }
        function property(name,before,mine,theirs){
            if(same(before,mine))return theirs;
            if(same(before,theirs)||same(mine,theirs))return mine;
            if(key==='tb-builder' && name==='draft' && mine && theirs && mine.catalogMode===theirs.catalogMode &&
                (!before || before.catalogMode===mine.catalogMode))return fields(before,mine,theirs,property);
            if(['artists','tracks','excluded','types','selected','apart'].includes(name) &&
                Array.isArray(mine) && Array.isArray(theirs))return members(before,mine,theirs);
            if(key==='tb-track-collections' && ['sets','custom','patches','joins','settings','recordings'].includes(name) && mine && theirs){
                return fields(before,mine,theirs,(_,old,a,b)=>field(old,a,b));
            }
            return field(before,mine,theirs);
        }
        const result=fields(original,local,remote,property);
        if(conflict)preserveConflict(key,local);
        return result;
    }

    function mergeValue(key, original, local, remote) {
        if (key==='tb-token' && remote) return remote;
        if (same(local,original)) return remote;
        if (same(remote,original) || same(local,remote)) return local;
        if(key==='tb-builder' && local?.draft && remote?.draft)return mergeDiscographyRecord(key,original,local,remote);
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
            else if(key==='tb-track-collections' && mine && theirs)result.push(mergeDiscographyRecord(key,prev,mine,theirs));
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

    function pending() { return session && (base!==null && !same(snapshot(accountPrefix()),base) || DeviceStore.getItem(accountPrefix()+'pending-guest-claim') || DeviceStore.getItem(accountPrefix()+'legacy-capability')); }
    function queue() {
        if (!session) return;
        changed=true;
        clearTimeout(timer);
        timer=setTimeout(()=>sync(),450);
    }

    function differences(before,after){
        const changes=[];
        function walk(a,b,path){
            if(a===b)return;
            if(Array.isArray(a)&&Array.isArray(b)){
                if(a.length===b.length && a.every((r,i)=>!r?.id||r.id===b[i]?.id)){
                    b.forEach((v,i)=>walk(a[i],v,[...path,i]));return;
                }
                if([...a,...b].every(r=>typeof r?.id==='string') && [a,b].every(rows=>new Set(rows.map(r=>r.id)).size===rows.length)){
                    const byId=new Map(a.map(r=>[r.id,r]));
                    changes.push(['order',path,b.map(r=>r.id)]);
                    b.forEach((v,i)=>walk(byId.get(v.id)||{id:v.id},v,[...path,i]));return;
                }
                let first=0,end=0;
                while(first<Math.min(a.length,b.length)&&same(a[first],b[first]))first++;
                while(end<Math.min(a.length,b.length)-first&&same(a[a.length-end-1],b[b.length-end-1]))end++;
                changes.push(['splice',path,first,a.length-first-end,b.slice(first,b.length-end)]);return;
            }
            if(a && b && typeof a==='object' && typeof b==='object' && !Array.isArray(a)&&!Array.isArray(b)){
                for(const k of Object.keys(a))if(!Object.hasOwn(b,k))changes.push(['delete',[...path,k]]);
                for(const k of Object.keys(b))walk(a[k],b[k],[...path,k]);
            }else changes.push(['set',path,b]);
        }
        for(const key of keys){
            if(key==='tb-token')continue;
            if(!Object.hasOwn(after,key)){if(Object.hasOwn(before,key))changes.push(['delete',[key]]);}
            else walk(before[key],after[key],[key]);
        }
        return changes;
    }
    function receiveChanges(prior,changes){
        const data=structuredClone(prior);
        for(const [op,path,...args] of changes){
            let parent=data;
            for(const segment of path.slice(0,-1)){
                if(!Object.hasOwn(parent,segment))throw Error('Не найдена предыдущая версия записи.');
                parent=parent[segment];
            }
            const key=path.at(-1);
            if(op==='set')Object.defineProperty(parent,key,{value:args[0],writable:true,configurable:true,enumerable:true});
            else if(op==='delete')delete parent[key];
            else if(op==='splice'){
                const [at,count,items]=args;
                parent[key]=[...parent[key].slice(0,at),...items,...parent[key].slice(at+count)];
            }else if(op==='order'){
                const byId=new Map(parent[key].map(r=>[r.id,r]));
                parent[key]=args[0].map(id=>byId.get(id)||{id});
            }else throw Error('Неизвестный формат изменения.');
        }
        return data;
    }
    async function readRevision(profile,previous){
        const r=await request('?since='+profile.revision+'&delta=true');
        if(r.id!==profile.id)return request('');
        if(r.unchanged){
            const {unchanged,...metadata}=r;
            const repaint=profile===session && Object.keys(metadata).some(k=>!same(profile[k],metadata[k]));
            Object.assign(profile,metadata);
            if(repaint)updated();
            return r;
        }
        if(!r.changes)return r;
        const {changes,...metadata}=r;
        try{return {...profile,...metadata,data:receiveChanges(await previous(),changes)};}
        catch{return request('');}
    }
    async function exchange(local,outgoing){
        const revision=session.revision,id=session.id;
        if(!outgoing){
            const r=session.syncProtocol===2?await readRevision(session,()=>base):await request('');
            return r.unchanged && r.id===id?session:r;
        }
        if(session.syncProtocol!==2)return request('',{method:'PUT',body:JSON.stringify({account:id,revision,data:local})});
        const json=JSON.stringify({account:id,revision,changes:differences(base,local)});
        const options={method:'PATCH',body:json};
        if(json.length>256*1024 && typeof CompressionStream==='function'){
            options.body=await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
            options.headers={'Content-Encoding':'gzip'};
        }
        const result=await request('',options);
        return result.accepted&&result.id===id?{...session,revision:result.revision,data:local}:result;
    }

    async function loadMergeState(){
        if(base!==null)return;
        await DeviceStore.warm(accountPrefix());
        base=await decodeBase(DeviceStore.getItem(accountPrefix()+'base')||'{}');
        session={...session,data:base};
    }
    async function openCached(profile){
        const prefix='tb-account:'+profile.id+':';
        const deferred=['tb-saved','tb-community-history','tb-track-collections','tb-music-references','base'];
        await DeviceStore.warm(prefix,deferred.map(key=>prefix+key));
        session=profile;base=null;
        if((await DeviceStore.queued(prefix)).length||pending())queue();
    }

    async function sync() {
        if (!session || leaving) return;
        if (inFlight) return inFlight;
        const id=session.id;
        inFlight=(async()=>{
            try {
                await DeviceStore.flush();
                const outstanding=await DeviceStore.queued(accountPrefix());
                let fetched;
                if(base===null){
                    if(!changed&&!outstanding.length){
                        fetched=await readRevision(session,async()=>{await loadMergeState();return base;});
                        if(fetched.unchanged&&fetched.id===id){syncNotice('');return;}
                    }
                    await loadMergeState();
                }
                const local=changed||outstanding.length?snapshot(accountPrefix()):base;
                const outgoing=!same(local,base);
                const fresh=fetched||await exchange(local,outgoing);
                if(fresh===session&&!outgoing&&!outstanding.length&&!changed){syncNotice('');return;}
                if (!session || session.id!==id) return;
                if (fresh.id!==id) {
                    reloadScope('/#account');
                    return;
                }
                const encoded=fresh.revision!==session.revision || !same(base,fresh.data) ? JSON.stringify(fresh.data) : undefined;
                if(leaving || session?.id!==id)return;
                const queued=await DeviceStore.queued(accountPrefix());
                const current=snapshot(accountPrefix());
                const accepted=outgoing&&fresh.revision===session.revision+1&&same(fresh.data,local);
                const next=merge(accepted?local:base,current,fresh.data);
                const repaint=!same(next,current);
                const ack=[...keys].filter(k=>same(next[k],fresh.data[k])).map(scope);
                await writeSnapshot(next,encoded,queued.map(r=>r.key).filter(k=>ack.includes(k)),fresh);
                base=clone(fresh.data);
                session=fresh;
                if (repaint) updated();
                for (const suffix of ['legacy-capability','pending-guest-claim']) {
                    const claimKey=accountPrefix()+suffix;
                    const old=DeviceStore.getItem(claimKey);
                    if (old && base['tb-token']) {
                        if (old!==base['tb-token']) await request('/claim',{method:'POST',body:JSON.stringify({account:id,token:old})});
                        await DeviceStore.removeItem(claimKey);
                    }
                }
                changed=pending();
                syncNotice('');
                if (changed) queue();
            } catch(error) {
                if(error.status===401 || error.status===403) reloadScope('/#account');
                else if(changed || error.name==='QuotaExceededError' || error.name==='SecurityError')syncNotice(syncError(error));
            }
        })().finally(()=>{inFlight=null});
        return inFlight;
    }

    async function start(callbacks) {
        ({activate,notify,updated,syncFeedback}=callbacks);
        try{
            await DeviceStore.open();
            await DeviceStore.warm('', ['tb-saved','tb-community-history','tb-track-collections','tb-music-references']);
            DeviceStore.observe(()=>{if(!leaving)updated();},error=>{const message=storageMessage(error);syncFeedback(message);});
        }catch(error){document.querySelector('#app').textContent='Не удалось открыть хранилище TrackBattle. '+error.message;return;}
        if (location.protocol==='file:') return activate();
        const authResult=location.hash.match(/^#account\?auth=(ok|failed)$/)?.[1];
        if(authResult) window.history.replaceState(null,'','/#account');
        try {
            config=await request('/config');
            if (config.enabled) {
                const last=sessionStorage.getItem('tb-device-session');
                if(last)await DeviceStore.load('tb-account:'+last+':session');
                const cachedProfile=last && JSON.parse(DeviceStore.getItem('tb-account:'+last+':session')||'null');
                let fresh=cachedProfile?.syncProtocol===2&&!authResult?await readRevision(cachedProfile,async()=>{
                    const key='tb-account:'+last+':base';await DeviceStore.load(key);
                    return decodeBase(DeviceStore.getItem(key));
                }):await request('');
                if(fresh.unchanged && fresh.id===last){
                    await openCached(cachedProfile);
                }else{
                    if(fresh.unchanged)fresh=await request('');
                    session=fresh;
                    const prefix=accountPrefix();
                    await DeviceStore.warm(prefix);
                    const rawBase=DeviceStore.getItem(prefix+'base');
                    const oldBase=rawBase===null?null:await decodeBase(rawBase);
                    const encoded=JSON.stringify(fresh.data);
                    const cached=snapshot(prefix);
                    if (cached['tb-token'] && fresh.data['tb-token'] && cached['tb-token']!==fresh.data['tb-token']) {
                        await DeviceStore.setItem(prefix+'legacy-capability',cached['tb-token']);
                    }
                    // Retain the last known ancestor even if IndexedDB rejects the bootstrap transaction.
                    base=oldBase||fresh.data;
                    const restored=merge(oldBase||{},cached,fresh.data);
                    await writeSnapshot(restored,encoded,[],fresh,[...keys].filter(k=>!same(restored[k],fresh.data[k])).map(scope));
                    sessionStorage.setItem('tb-device-session',fresh.id);
                    base=clone(fresh.data);
                    if (!restored['tb-token']) {
                        await DeviceStore.setItem(scope('tb-token'),JSON.stringify(
                            Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,'0')).join('')));
                    }
                    if (authResult==='ok' && sessionStorage.getItem('tb-account-import')==='yes') await importGuest(false);
                    sessionStorage.removeItem('tb-account-import');
                    if(pending()) queue();
                }
            }
        } catch(error) {
            const last=sessionStorage.getItem('tb-device-session');
            if(error.status===401||error.status===403)sessionStorage.removeItem('tb-device-session');
            else if(!session && last && !authResult){
                const prefix='tb-account:'+last+':';
                await DeviceStore.load(prefix+'session');
                const cached=JSON.parse(DeviceStore.getItem(prefix+'session')||'null');
                if(cached?.id===last){
                    await openCached(cached);
                    syncNotice('Нет связи с аккаунтом. Сохранения остаются на устройстве.');
                }
            }
            if(error.status!==401 && (authResult || session))notify(error.name==='QuotaExceededError'?storageMessage(error):error.message);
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

    function guestValue(key) { return JSON.parse(DeviceStore.getItem(key) ?? 'null'); }
    async function importGuest(publish = true) {
        if (!session) return;
        await DeviceStore.warm('');
        await loadMergeState();
        const guest=snapshot();
        if (guest['tb-token']) await DeviceStore.setItem(accountPrefix()+'pending-guest-claim',guest['tb-token']);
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
        await writeSnapshot(data,undefined,[],undefined,[...keys].filter(k=>!same(data[k],base[k])).map(scope));
        queue();
        if(publish) { updated();notify('Гостевые сохранения добавлены в аккаунт.'); }
    }

    async function login(provider, link, transfer) {
        if (transfer) sessionStorage.setItem('tb-account-import','yes');
        else sessionStorage.removeItem('tb-account-import');
        const result=await request('/oauth/'+encodeURIComponent(provider)+(link?'?link=true':''),{method:'POST',headers:link?{'X-Expected-Account':session.id}:{}});
        location.assign(result.url);
    }

    async function clearLocalAccount(erase=false) {
        leaving=true;announceSession();
        const prefix=accountPrefix();
        sessionStorage.removeItem('tb-device-session');
        if(erase)await DeviceStore.clearScope(prefix);
        reloadScope('/#home');
    }
    async function logout() {
        await sync();
        if (pending() || (await DeviceStore.queued(accountPrefix())).length) { await sync(); if(pending() || (await DeviceStore.queued(accountPrefix())).length) throw Error('Дождись отправки изменений перед выходом.'); }
        await request('/logout',{method:'POST',headers:{'X-Expected-Account':session.id}});
        const conflicts=allConflicts();
        if(conflicts.length) await DeviceStore.setItem('tb-account-conflicts:'+session.id,JSON.stringify(conflicts));
        await clearLocalAccount();
    }
    async function remove() {
        await sync();
        await request('',{method:'DELETE',headers:{'X-Confirm-Delete':'delete','X-Expected-Account':session.id}});
        await DeviceStore.removeItem('tb-account-conflicts:'+session.id);
        await clearLocalAccount(true);
    }

    function allConflicts() {
        const archive=JSON.parse(DeviceStore.getItem('tb-account-conflicts:'+session.id)??'[]');
        const current=JSON.parse(DeviceStore.getItem(accountPrefix()+'conflicts')??'[]');
        return [...archive,...current.filter(item=>!archive.some(old=>old.key===item.key && same(old.value,item.value)))];
    }

    function announceSession() {
        localStorage.setItem('tb-session-change',crypto.randomUUID());
    }
    window.addEventListener('storage',event=>{
        if (event.key==='tb-session-change' && !leaving) {sessionStorage.removeItem('tb-device-session');reloadScope('/#account');}
    });
    document.addEventListener('visibilitychange',()=>{if(!document.hidden && session) sync()});
    window.addEventListener('online',()=>{if(session) sync()});


    return {start,scope,queue,tracks:key=>keys.has(key),sync,login,logout,remove,importGuest,
        state:()=>session, syncWarning:()=>lastSyncNotice, leaving:()=>leaving, notice:()=>authNotice, testing:()=>config?.testing,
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
