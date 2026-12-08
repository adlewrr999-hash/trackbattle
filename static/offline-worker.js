// The server supplies a manifest tied to this exact interface build.
const shell=MANIFEST;
self.addEventListener('install',event=>event.waitUntil((async()=>{
    const cache=await caches.open(shell.name);
    await cache.addAll(shell.assets);
    await self.skipWaiting();
})()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{
    for(const name of await caches.keys())if(name.startsWith('trackbattle-shell-')&&name!==shell.name)await caches.delete(name);
    await self.clients.claim();
})()));
self.addEventListener('fetch',event=>{
    const url=new URL(event.request.url);
    if(url.origin!==location.origin||event.request.method!=='GET')return;
    if(event.request.mode==='navigate'&&['/','/index.html'].includes(url.pathname)){
        event.respondWith((async()=>{
            try{const response=await fetch(event.request);if(response.status<500)return response;}catch{}
            return (await caches.open(shell.name)).match('/');
        })());
    }else if(shell.assets.includes(url.pathname+url.search)){
        event.respondWith((async()=>(await (await caches.open(shell.name)).match(event.request))||fetch(event.request))());
    }
});
