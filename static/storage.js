'use strict';

// Immutable, account-scoped records. Roots point to exact versions so a catalog edit cannot change a played match.
const DeviceStore=(()=>{
    const names=['roots','objects','migration','outbox','conflicts'];
    const cache=new Map(), revisions=new Map(), dirty=new Map();
    const encoder=new TextEncoder(), channel=typeof BroadcastChannel==='function'?new BroadcastChannel('tb-device-v1'):null;
    let db, tail=Promise.resolve(), listener=()=>{}, failure=()=>{}, ready=false;
    const prefix=key=>/^tb-account:([^:]+):/.exec(key)?.[0] || (/^tb-account-conflicts:(.+)/.test(key)?'tb-account:'+key.slice(21)+':':'');
    const req=r=>new Promise((yes,no)=>{r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error);});
    const done=t=>new Promise((yes,no)=>{t.oncomplete=yes;t.onabort=()=>no(t.error||Error('Транзакция хранилища прервана.'));t.onerror=()=>{};});
    const read=(table,key)=>req(db.transaction(table).objectStore(table).get(key));
    const list=(table,scope)=>req(db.transaction(table).objectStore(table).index('scope').getAll(scope));
    const known=k=>/^tb-(saved|builder|community(-history)?|history-removed|track-collections|artist-matches|music-references|artist-library|spotify-artists|presets|ui-settings|token)$/.test(k);
    const legacy=k=>known(k)||k==='profile'||/^tb-account-conflicts:[\w-]+$/.test(k)||
        /^tb-account:[\w-]+:/.test(k)&&(known(k.slice(prefix(k).length))||['base','conflicts','pending-guest-claim','legacy-capability','profile'].includes(k.slice(prefix(k).length)));
    const refKey='__trackbattle_immutable_v1';
    function references(node,into){
        if(!node||typeof node!=='object')return;
        if(Object.hasOwn(node,refKey)&&typeof node[refKey]==='string'){into.add(node[refKey]);return;}
        for(const v of Object.values(node))references(v,into);
    }
    async function pack(raw,key,objects,memo){
        let data;
        try{data=JSON.parse(raw);}catch{return {text:raw};}
        async function node(value,field){
            if(!value||typeof value!=='object')return value;
            if(Array.isArray(value))return Promise.all(value.map(v=>node(v,field)));
            // Escape the reserved marker even in arbitrary imported metadata.
            const entries=await Promise.all(Object.entries(value).map(async ([k,v])=>[k,await node(v,k)]));
            const packed=Object.hasOwn(value,refKey)?{[refKey]:entries}:Object.fromEntries(entries);
            if(!(value.id&&(value.title||value.name||value.rounds)) && field!=='analysis')return packed;
            const json=JSON.stringify(packed);
            if(!memo.has(json)){
                const bytes=encoder.encode(json);
                memo.set(json,crypto.subtle.digest('SHA-256',bytes).then(hash=>{
                    const id=prefix(key)+Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
                    objects.set(id,{key:id,scope:prefix(key),node:packed,bytes:bytes.length});
                    return id;
                }));
            }
            return {[refKey]:await memo.get(json)};
        }
        const result={node:await node(data,'')};
        if(Array.isArray(data)&&['tb-saved','tb-community-history'].includes(key.slice(prefix(key).length)))result.memberIds=data.map(r=>r.id);
        if(result.memberIds)result.memberSizes=Object.fromEntries(data.map(v=>[v.id,encoder.encode(JSON.stringify(v)).length]));
        return result;
    }
    async function unpack(row){
        if(!row||row.deleted)return null;
        if(Object.hasOwn(row,'text'))return row.text;
        const nodes=new Map();
        let wanted=new Set();references(row.node,wanted);
        while(wanted.size){
            const keys=[...wanted];wanted=new Set();
            for(let i=0;i<keys.length;i+=512){
                const store=db.transaction('objects').objectStore('objects');
                const batch=await Promise.all(keys.slice(i,i+512).map(k=>req(store.get(k))));
                for(const obj of batch){
                    if(!obj)throw Error('Отсутствует запись в базе браузера. Исходные данные миграции сохранены.');
                    nodes.set(obj.key,obj.node);references(obj.node,wanted);
                }
            }
            for(const k of nodes.keys())wanted.delete(k);
        }
        function expand(v){
            if(!v||typeof v!=='object')return v;
            if(Array.isArray(v))return v.map(expand);
            if(Object.hasOwn(v,refKey)){
                if(typeof v[refKey]==='string')return expand(nodes.get(v[refKey]));
                return Object.fromEntries(v[refKey].map(([k,x])=>[k,expand(x)]));
            }
            return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,expand(x)]));
        }
        return JSON.stringify(expand(row.node));
    }
    async function load(key,force=false){
        if(!force&&cache.has(key)||dirty.has(key))return;
        const row=await read('roots',key),raw=await unpack(row);
        if(!dirty.has(key)&&(row?.revision||0)>=(revisions.get(key)||0)){
            revisions.set(key,row?.revision||0);cache.set(key,raw);
        }
    }
    async function persist(entries,opts){
        const objects=new Map(),memoByScope=new Map();
        const rows=await Promise.all(entries.map(async ([key,raw])=>{
            const scope=prefix(key);
            if(!memoByScope.has(scope))memoByScope.set(scope,new Map());
            const data=raw===null?{deleted:true}:await pack(raw,key,objects,memoByScope.get(scope));
            return {key,scope,...data,bytes:raw===null?0:encoder.encode(raw).length,at:Date.now()};
        }));
        const t=db.transaction(names,'readwrite'),completion=done(t);completion.catch(()=>{});
        const roots=t.objectStore('roots'),out=t.objectStore('outbox');
        const old=await Promise.all(rows.map(r=>req(roots.get(r.key))));
        const conflict=rows.some((r,i)=>(old[i]?.revision||0)!==(revisions.get(r.key)||0));
        if(conflict){
            // Preserve the entire attempted change, including the builder/collection pair.
            for(const [key,raw] of entries)t.objectStore('conflicts').add({key:crypto.randomUUID(),scope:prefix(key),name:key,raw,at:Date.now()});
            await completion;
            throw Error('Другая вкладка изменила сохранение. Ваша версия доступна в резервной копии. Повторите действие с обновлёнными данными.');
        }
        for(const obj of objects.values())t.objectStore('objects').put(obj);
        rows.forEach((r,i)=>{
            if(opts.tournament){
                const prior=old[i],index=prior?.memberIds?.indexOf(opts.tournament)??-1;
                const nodes=prior?.node?.slice()||[],ids=prior?.memberIds?.slice()||[];
                if(index>=0){nodes.splice(index,1);ids.splice(index,1);}
                r.node=[r.node,...nodes];r.memberIds=[opts.tournament,...ids];
                const previousSizes=prior?.memberSizes||{};
                r.memberSizes={...previousSizes,[opts.tournament]:r.bytes};
                r.bytes=(prior?.bytes||2)+r.bytes-(previousSizes[opts.tournament]||0)+(index<0?1:0);
            }
            r.revision=(old[i]?.revision||0)+1;roots.put(r);
            if(opts.migration)t.objectStore('migration').put({...r,original:entries[i][1]});
            if((opts.user||opts.queue?.includes(r.key))&&r.scope&&Account.tracks(r.key.slice(r.scope.length)))out.put({key:r.key,scope:r.scope,revision:r.revision});
            if(opts.ack?.includes(r.key))out.delete(r.key);
        });
        await completion;
        for(const r of rows)revisions.set(r.key,r.revision);
        channel?.postMessage(rows.map(r=>r.key));
    }
    function commit(entries,opts={}){
        const changes=entries.filter(([key,v])=>opts.migration||opts.queue?.includes(key)||opts.ack?.includes(key)||getItem(key)!==v);
        if(!changes.length)return tail.then(()=>false);
        for(const [k,v] of changes){cache.set(k,v);dirty.set(k,(dirty.get(k)||0)+1);}
        const result=tail.then(async()=>{
            let failed=false;
            try{await persist(changes,opts);return true;}
            catch(e){failed=true;throw e;}
            finally{
                for(const [k] of changes){
                    const count=dirty.get(k)-1;
                    if(count)dirty.set(k,count);else dirty.delete(k);
                    if(failed&&!count){cache.delete(k);await load(k,true);}
                }
            }
        });
        tail=result.catch(e=>{if(ready)failure(e);});
        return result;
    }
    function saveTournament(key,tournament){
        const raw=JSON.stringify(tournament);
        // Keep the existing immutable tournament roots in the transaction; only serialize the played match's tournament.
        const result=tail.then(async()=>{
            try{await persist([[key,raw]],{user:true,tournament:tournament.id});}
            catch(error){await load(key,true);throw error;}
            if(cache.has(key)){
                const previous=JSON.parse(getItem(key)||'[]');
                cache.set(key,JSON.stringify([JSON.parse(raw),...previous.filter(t=>t.id!==tournament.id)]));
            }
        });
        tail=result.catch(e=>failure(e));
        return result;
    }
    function getItem(k){return cache.get(k)??null;}
    async function preserveLegacyConflict(key,raw){
        const hash=await crypto.subtle.digest('SHA-256',encoder.encode(raw));
        const id='legacy:'+key+':'+Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
        const t=db.transaction('conflicts','readwrite'),finished=done(t);
        t.objectStore('conflicts').put({key:id,name:key,raw,scope:prefix(key),at:Date.now()});
        await finished;
        if((await read('conflicts',id))?.raw!==raw)throw Error('Не удалось проверить резервную копию старой вкладки.');
        if(localStorage.getItem(key)===raw)localStorage.removeItem(key);
    }
    async function migrate(){
        for(const key of Object.keys(localStorage).filter(legacy)){
            const original=localStorage.getItem(key);
            if(original===null)continue;
            const old=await read('migration',key);
            if(!old){
                const existing=await read('roots',key);
                if(existing){await preserveLegacyConflict(key,original);continue;}
                await commit([[key,original]],{migration:true});
            }else if(old.original!==original){await preserveLegacyConflict(key,original);continue;}
            const backup=await read('migration',key),verified=await unpack(backup);
            let expected=original;try{expected=JSON.stringify(JSON.parse(original));}catch{}
            if(verified!==expected||backup.original!==original)throw Error('Проверка переноса не прошла. Исходное сохранение осталось в браузере.');
            if(localStorage.getItem(key)===original)localStorage.removeItem(key);
        }
        cache.clear();
    }
    async function open(){
        const r=indexedDB.open('trackbattle-device',1);
        r.onupgradeneeded=()=>{for(const name of names)r.result.createObjectStore(name,{keyPath:'key'}).createIndex('scope','scope');};
        db=await req(r);db.onversionchange=()=>db.close();
        if(navigator.locks)await navigator.locks.request('tb-device-migration',migrate);else await migrate();
        ready=true;
    }
    async function warm(scope,skip=[]){
        const index=db.transaction('roots').objectStore('roots').index('scope');
        const keys=await req(index.getAllKeys(scope));
        for(const k of keys){
            if(skip.includes(k))revisions.set(k,(await read('roots',k)).revision);else await load(k);
        }
    }
    channel?.addEventListener('message',async e=>{
        try{
            await tail;
            const relevant=e.data.filter(k=>cache.has(k)||prefix(k)===Account.scope('tb-token').replace(/tb-token$/,''));
            for(const k of relevant)await load(k,true);
            if(relevant.length)listener();
        }catch(error){failure(error);}
    });
    async function diagnostics(scope){
        await tail;
        const rows=await list('roots',scope),queue=await list('outbox',scope);
        const conflicts=await req(db.transaction('conflicts').objectStore('conflicts').index('scope').count(scope));
        const sizes=Object.fromEntries(rows.filter(r=>!r.deleted).map(r=>[r.key.slice(scope.length),r.bytes]));
        const estimate=await navigator.storage?.estimate?.()||{};
        const tournaments=rows.filter(r=>[scope+'tb-saved',scope+'tb-community-history'].includes(r.key)).reduce((n,r)=>n+(r.node?.length||0),0);
        return {sizes,tournaments,conflicts,pending:queue.length,quota:estimate.quota,usage:estimate.usage,last:Math.max(0,...rows.map(r=>r.at))};
    }
    async function scopedBackup(scope){
        await tail;await warm(scope);
        const values=Object.fromEntries([...cache].filter(([k,v])=>prefix(k)===scope&&v!==null));
        return {version:2,scope,values,conflicts:await list('conflicts',scope),migration: (await list('migration',scope)).map(r=>({name:r.key,raw:r.original})),outbox:await list('outbox',scope)};
    }
    async function clearScope(scope){
        if(!scope)throw Error('Для удаления необходим аккаунт.');
        await tail;
        const t=db.transaction(names,'readwrite'),finished=done(t);
        await Promise.all(names.map(async name=>{
            const store=t.objectStore(name),keys=await req(store.index('scope').getAllKeys(scope));
            for(const k of keys)store.delete(k);
        }));
        await finished;
        for(const k of cache.keys())if(prefix(k)===scope){cache.delete(k);revisions.delete(k);}
    }
    async function cleanCache(scope){
        await tail;
        // A single transaction pins all live and migration roots while unreachable versions are collected.
        const t=db.transaction(['roots','migration','objects'],'readwrite'),finished=done(t);
        const roots=await Promise.all(['roots','migration'].map(name=>req(t.objectStore(name).index('scope').getAll(scope))));
        const store=t.objectStore('objects'),all=await req(store.index('scope').getAllKeys(scope));
        const live=new Set(),pending=new Set();for(const r of roots.flat())references(r.node,pending);
        while(pending.size){
            const batch=[...pending].slice(0,512);batch.forEach(k=>{pending.delete(k);live.add(k);});
            for(const obj of await Promise.all(batch.map(k=>req(store.get(k))))){
                const deps=new Set();references(obj?.node,deps);
                for(const k of deps)if(!live.has(k))pending.add(k);
            }
        }
        let count=0;for(const k of all)if(!live.has(k)){store.delete(k);count++;}
        await finished;return count;
    }
    async function restore(file,scope){
        if(file.scope!==scope||!file.values||typeof file.values!=='object'||Array.isArray(file.values))throw Error('Выбери копию этого аккаунта или гостевого режима.');
        await warm(scope);
        const changes=[],extras=[];
        for(const [k,v] of Object.entries(file.values)){
            if(prefix(k)!==scope||typeof v!=='string')throw Error('Некорректная запись в копии.');
            // Credentials and remote revision baselines belong to the current session.
            if(!(legacy(k)) || ['base','session','legacy-capability','pending-guest-claim'].includes(k.slice(scope.length)))continue;
            const field=k.slice(scope.length);
            if(field==='tb-token' && scope)continue;
            if(known(field)||field==='profile'){
                const value=JSON.parse(v);
                if(field==='tb-token' ? typeof value!=='string' : ['tb-builder','tb-ui-settings','profile'].includes(field)
                    ? !value||typeof value!=='object'||Array.isArray(value) : !Array.isArray(value))throw Error('Повреждён блок '+field+'.');
                if(field==='tb-builder' && (!Array.isArray(value.draft?.artists)||!Array.isArray(value.draft?.tracks)))throw Error('Повреждён черновик.');
            }
            const old=getItem(k);
            if(old!==null && old!==v)extras.push({name:k,raw:old});
            changes.push([k,v]);
        }
        for(const row of [...(file.conflicts||[]),...(file.migration||[])]){
            if(typeof row.name!=='string'||prefix(row.name)!==scope||typeof row.raw!=='string')throw Error('Повреждена резервная копия.');
            extras.push(row);
        }
        // Keep overwritten values before switching roots, so restoration is reversible even on quota failure.
        if(extras.length){
            const t=db.transaction('conflicts','readwrite'),finished=done(t);
            for(const {name,raw} of extras)t.objectStore('conflicts').put({key:crypto.randomUUID(),scope,name,raw,at:Date.now()});
            await finished;
        }
        await commit(changes,{user:true});
    }
    return {open,load,warm,saveTournament,loaded:k=>cache.has(k),restore,clearScope,cleanCache,getItem,commit,diagnostics,scopedBackup,legacy,prefix,
        queued:scope=>list('outbox',scope),flush:()=>tail,keys:()=>[...cache.keys()],
        setItem:(k,v)=>commit([[k,v]]),removeItem:k=>commit([[k,null]]),
        observe:(onchange,onerror)=>{listener=onchange;failure=onerror;}};
})();
