'use strict';

// Source profiles are lossless constituents. Tournament IDs remain valid even when
// a listener later corrects an association. Negative decisions override older links.
const ArtistIdentity = (() => {
    const source = id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ? 'musicbrainz'
        : /^(genius|spotify|yandex|youtube|soundcloud|apple|vk)-/.exec(id)?.[1];
    const fold = s => String(s||'').normalize('NFKD').toLowerCase().replace(/\p{M}/gu,'').replace(/[^\p{L}\p{N}]+/gu,'');
    const names = p => [p.name,...(p.aliases||[])].map(fold).filter(Boolean);
    const overlap = (a,b) => a.some(v=>b.includes(v));
    const translit = ['a','b','v','g','d','e','e','zh','z','i','y','k','l','m','n','o','p','r','s','t','u','f','kh','ts','ch','sh','shch','','y','','e','yu','ya'];
    const latin = s => s.replace(/[а-яё]/g,c=>translit['абвгдеёжзийклмнопрстуфхцчшщъыьэюя'.indexOf(c)]);
    const similar = (a,b) => overlap(names(a).map(latin),names(b).map(latin));
    const pair = (a,b) => JSON.stringify([a,b].sort());
    function parts(a) {
        if(a.memberProfiles?.length) return a.memberProfiles;
        if(a.catalog?.id && a.catalog.id!==a.id)return [a,{...a.catalog,source:a.catalog.source||'MusicBrainz'}];
        return [a];
    }
    function linkKey(raw) {
        try {
            const u=new URL(raw);
            const host=u.hostname.toLowerCase().replace(/^www\./,'');
            const path=decodeURIComponent(u.pathname).replace(/\/$/,'');
            if(u.protocol!=='https:' && u.protocol!=='http:')return '';
            if(host==='genius.com' && /^\/artists\/[^/]+$/i.test(path))return host+path.toLowerCase();
            if(host==='open.spotify.com' && /^\/artist\/[A-Za-z0-9]{22}$/.test(path))return host+path;
            if(['music.yandex.ru','music.yandex.com'].includes(host) && /^\/artist\/\d+$/.test(path))return 'music.yandex.ru'+path;
            if(host==='musicbrainz.org' && /^\/artist\/[a-f0-9-]{36}$/i.test(path))return host+path.toLowerCase();
            if(['instagram.com','twitter.com','x.com'].includes(host) && /^\/[\w.]{1,60}$/.test(path) && !/^\/(share|home|explore|intent|login)$/i.test(path))return (host==='twitter.com'?'x.com':host)+path.toLowerCase();
        } catch {}
        return '';
    }
    function links(p) {
        return [...(p.officialLinks||[]),p.profileUrl,p.geniusUrl,p.spotifyUrl,p.yandexUrl].map(linkKey).filter(Boolean);
    }
    function evidence(a,b) {
        if(!source(a.id)||!source(b.id)||source(a.id)===source(b.id))return '';
        const left=links(a), right=links(b);
        for(const site of ['genius.com/artists/','open.spotify.com/artist/','music.yandex.ru/artist/','musicbrainz.org/artist/']) {
            const x=left.filter(k=>k.startsWith(site)), y=right.filter(k=>k.startsWith(site));
            if(x.length && y.length && !overlap(x,y))return '';
        }
        const direct=left.find(x=>right.includes(x) && /^(genius|open\.spotify|music\.yandex|musicbrainz)\./.test(x));
        if(direct)return 'Профиль '+direct;
        if(!similar(a,b) || a.country && b.country && a.country!==b.country)return '';
        if(overlap(left,right))return 'Совпадают имя и официальный профиль';
        const titles=p=>new Set((p.titles||[]).map(fold).filter(v=>v.length>=5 && !['intro','outro','interlude','freestyle','untitled','skit'].includes(v)));
        const bt=titles(b), shared=[...titles(a)].filter(t=>bt.has(t));
        const context=(a.country && a.country===b.country) || overlap((a.genres||[]).map(fold),(b.genres||[]).map(fold));
        return shared.length>=3 || shared.length>=2 && context ? 'Совпадают имя и записи: '+shared.slice(0,3).join(', ') : '';
    }
    function decision(a,b,state,reason) {
        const keys=['id','name','source','country','photo','photoWidth','detail','aliases','genres','titles','officialLinks','profileUrl','geniusUrl','yandexUrl','spotifyUrl','youtubeUrl','appleUrl','soundcloudUrl'];
        const snapshot=p=>Object.fromEntries(keys.filter(k=>p[k]!==undefined).map(k=>[k,p[k]]));
        return {id:pair(a.id,b.id),left:a.id,right:b.id,state,reason,profiles:[snapshot(a),snapshot(b)]};
    }
    function entity(profiles,preferred) {
        const primary=profiles.find(p=>p.id===preferred)||profiles[0];
        const ranked=[primary,...profiles.filter(p=>p!==primary)];
        const fields={}, result={...primary};
        for(const key of ['name','detail','country','photo','profileUrl','geniusUrl','spotifyUrl','yandexUrl','appleUrl','youtubeUrl','soundcloudUrl']) {
            const options=ranked.filter(p=>p[key]);
            if(key==='photo') {
                const width=p=>Number(p.photoWidth)||Number(/(?:^|[^0-9])(\d{2,4})x\d{2,4}(?:[^0-9]|$)/i.exec(p.photo)?.[1])||0;
                options.sort((a,b)=>width(b)-width(a));
            }
            if(options.length) {result[key]=options[0][key];fields[key]=options[0].id;}
        }
        const allIds=[...new Set(profiles.flatMap(p=>[p.id,p.catalog?.id,...(p.verifiedIds||[])].filter(Boolean)))];
        const bySource={};
        for(const id of allIds)if(source(id))bySource[source(id)]=id;
        // Choose identically on every device. Former single-profile IDs remain aliases.
        const anchor='tb-artist:'+(bySource.musicbrainz||[...allIds].sort()[0]);
        for(const key of ['aliases','genres','officialLinks'])fields[key]=profiles.filter(p=>p[key]?.length).map(p=>p.id);
        fields.aliases=profiles.map(p=>p.id);
        return {...result,entityAliases:allIds.map(id=>'tb-artist:'+id),genres:[...new Set(profiles.flatMap(p=>p.genres||[]))],entityId:anchor,memberProfiles:profiles,fields,bySource,verifiedIds:allIds,
            aliases:[...new Set(profiles.flatMap(p=>[p.name,...(p.aliases||[])]))],
            firstAdded:Math.min(...profiles.map(p=>p.firstAdded||Infinity))===Infinity?0:Math.min(...profiles.map(p=>p.firstAdded||Infinity)),
            lastAdded:Math.max(...profiles.map(p=>p.lastAdded||0)),addedCount:profiles.reduce((sum,p)=>sum+(p.addedCount||0),0)};
    }
    function resolve(rows, decisions, discover=false) {
        const nodes=new Map();
        const add=p=>{
            if(!p?.id || !p.name)return;
            const prev=nodes.get(p.id)||{};
            const combined={...prev,...p};
            for(const k of ['photo','detail','geniusUrl','profileUrl','spotifyUrl','yandexUrl'])combined[k] ||= prev[k];
            for(const k of ['titles','aliases','officialLinks','genres','verifiedIds'])combined[k]=[...new Set([...(prev[k]||[]),...(p[k]||[])])];
            nodes.set(p.id,combined);
        };
        // Add fresh/saved metadata last; cached decisions must not overwrite it.
        for(const d of decisions)if(d.state==='join')d.profiles?.forEach(add);
        for(const row of rows)parts(row).forEach(add);
        const groups=new Map([...nodes.keys()].map(id=>[id,new Set([id])]));
        const banned=new Set(decisions.filter(d=>d.state==='apart').map(d=>d.id));
        function join(a,b) {
            const ga=groups.get(a),gb=groups.get(b);
            if(!ga||!gb||ga===gb)return false;
            for(const x of ga)for(const y of gb) {
                if(banned.has(pair(x,y)) || source(x) && source(x)===source(y))return false;
            }
            for(const y of gb){ga.add(y);groups.set(y,ga);}
            return true;
        }
        for(const d of decisions)if(d.state==='join')join(d.left,d.right);
        for(const row of rows) {
            const ps=parts(row);
            for(const p of ps) {
                join(ps[0].id,p.id);
                for(const id of [p.catalog?.id,...(p.verifiedIds||[])])if(id)join(p.id,id);
            }
        }
        const found=[];
        if(discover) {
            const candidates=[], counts=new Map(), buckets=new Map(), checked=new Set();
            const profiles=[...nodes.values()];
            for(const p of profiles)for(const key of new Set([...names(p),...links(p)])){
                if(!buckets.has(key))buckets.set(key,[]);
                buckets.get(key).push(p);
            }
            for(const bucket of buckets.values())for(let i=0;i<bucket.length;i++)for(let j=i+1;j<bucket.length;j++){
                const a=bucket[i],b=bucket[j], key=pair(a.id,b.id);
                if(checked.has(key))continue;
                checked.add(key);
                if(groups.get(a.id)===groups.get(b.id)||banned.has(pair(a.id,b.id)))continue;
                const reason=evidence(a,b);
                if(!reason)continue;
                candidates.push([a,b,reason]);
                for(const [x,y] of [[a,b],[b,a]]){const k=x.id+'|'+source(y.id);counts.set(k,(counts.get(k)||0)+1);}
            }
            for(const [a,b,reason] of candidates)if(counts.get(a.id+'|'+source(b.id))===1 && counts.get(b.id+'|'+source(a.id))===1 && join(a.id,b.id))found.push(decision(a,b,'join',reason));
        }
        const result=[], index=new Map();
        for(const row of rows)for(const p of parts(row)) {
            if(index.has(p.id))continue;
            const ids=groups.get(p.id);
            if(!ids)continue;
            const profiles=[...ids].map(id=>{
                const profile=nodes.get(id);
                const retains=other=>!groups.has(other)||groups.get(other)===ids;
                if((profile.catalog && !retains(profile.catalog.id)) || profile.verifiedIds?.some(k=>!retains(k))) {
                    return {...profile,catalog:profile.catalog && retains(profile.catalog.id)?profile.catalog:null,
                        verifiedIds:(profile.verifiedIds||[]).filter(retains)};
                }
                return profile;
            });
            const artist=entity(profiles,p.id);
            artist.verifiedIds=artist.verifiedIds.filter(id=>!groups.has(id)||groups.get(id)===ids);
            for(const id of artist.verifiedIds){index.set(id,artist);index.set('tb-artist:'+id,artist);}
            result.push(artist);
        }
        return {result,index,found};
    }
    return {source,fold,parts,pair,similar,evidence,decision,entity,resolve};
})();
