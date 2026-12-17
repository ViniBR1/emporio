/* Service Worker - Empório Barbe PWA
   Estratégias:
   - Páginas (navegação): rede primeiro, cache como fallback, /offline se não tiver.
   - Estáticos (ícones, manifest): cache primeiro com atualização em segundo plano.
   - API: sempre rede (dados têm que ser frescos). */
const VERSION = 'v5';
const CACHE = `eb-${VERSION}`;

const PRECACHE = [
    '/',
    '/cliente',
    '/admin',
    '/mercado',
    '/cursos',
    '/aprender',
    '/loja',
    '/loja-painel',
    '/sucesso.html',
    '/pendente.html',
    '/falha.html',
    '/offline',
    '/manifest.json',
    '/css/app.css',
    '/js/app.js',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/maskable-512.png',
    '/icons/apple-touch-icon.png',
    '/fotos/c1.jpg',
    '/fotos/c2.jpg',
    '/fotos/c3.jpg',
    '/fotos/c4.jpg',
    '/fotos/c5.jpg'
];

self.addEventListener('install', (e) => {
    e.waitUntil((async () => {
        const cache = await caches.open(CACHE);
        // add() falha individualmente; allSettled evita quebrar a instalação inteira
        await Promise.allSettled(PRECACHE.map((u) => cache.add(u)));
        await self.skipWaiting();
    })());
});

self.addEventListener('activate', (e) => {
    e.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', (e) => {
    const req = e.request;
    const url = new URL(req.url);
    if (url.origin !== location.origin) return;

    // API: sempre online (sem cache de dados)
    if (url.pathname.startsWith('/api/')) {
        if (req.method === 'GET') {
            e.respondWith(
                fetch(req).catch(() =>
                    new Response(JSON.stringify({ error: 'Você está offline. Conecte-se para ver os dados.' }), {
                        status: 503,
                        headers: { 'Content-Type': 'application/json' }
                    })
                )
            );
        }
        return;
    }

    // Navegação entre páginas: rede primeiro
    if (req.mode === 'navigate') {
        e.respondWith((async () => {
            try {
                const fresh = await fetch(req);
                const cache = await caches.open(CACHE);
                cache.put(req, fresh.clone());
                return fresh;
            } catch (err) {
                const cached = await caches.match(req, { ignoreSearch: true });
                if (cached) return cached;
                const offline = await caches.match('/offline');
                return offline || new Response('Offline', { status: 503 });
            }
        })());
        return;
    }

    // Estáticos: cache primeiro, atualizando em segundo plano
    e.respondWith((async () => {
        const cached = await caches.match(req);
        const refresh = fetch(req)
            .then((res) => {
                if (res && res.ok) {
                    caches.open(CACHE).then((c) => c.put(req, res.clone()));
                }
                return res;
            })
            .catch(() => null);
        if (cached) return cached;
        const fresh = await refresh;
        if (fresh) return fresh;
        return new Response('', { status: 504 });
    })());
});
