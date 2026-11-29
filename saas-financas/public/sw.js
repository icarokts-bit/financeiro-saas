// Service worker do FinZap: deixa o site instalável como app e abre a última versão
// carregada quando a internet cai. Sempre tenta a internet primeiro (nunca mostra versão velha após um deploy).
const CACHE = 'finzap-v1';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Apaga caches de versões antigas deste service worker
  event.waitUntil(
    caches.keys()
      .then((nomes) => Promise.all(nomes.filter((n) => n !== CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

const paginaSemConexao = () =>
  new Response(
    '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>FinZap - sem conexão</title></head>' +
    '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f8fb;color:#0f172a;font-family:sans-serif;text-align:center;padding:24px">' +
    '<div><h1 style="color:#059669;font-size:20px">Sem conexão com a internet</h1>' +
    '<p style="color:#5b6b80;font-size:14px">Verifique sua conexão e toque em tentar de novo.</p>' +
    '<button onclick="location.reload()" style="margin-top:12px;background:#10b981;color:#ffffff;border:0;border-radius:12px;padding:12px 20px;font-weight:600">Tentar de novo</button></div>' +
    '</body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Só cuida de GET do próprio site. Firestore, login do Google, servidor do WhatsApp, fontes etc.
  // seguem direto pela rede, sem passar por aqui (antes tudo passava e dava erro sem internet).
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then((resposta) => {
        // Guarda uma cópia do que carregou bem, para abrir quando a internet cair
        if (resposta.ok) {
          const copia = resposta.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copia)).catch(() => {});
        }
        return resposta;
      })
      .catch(async () => {
        const salvo = await caches.match(req);
        if (salvo) return salvo;
        // Página do app (qualquer rota): usa a página inicial guardada
        if (req.mode === 'navigate') {
          const inicio = await caches.match('/');
          if (inicio) return inicio;
          return paginaSemConexao();
        }
        return Response.error();
      })
  );
});
