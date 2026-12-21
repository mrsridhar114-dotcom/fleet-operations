// VBS Ticket service worker: lets Android install the app, and opens it on a bus without signal or with a weak one.
// The page and its runtime are kept from the last visit and refreshed from the network whenever there is signal.
// Records and API calls are never cached here (the app keeps its own outbox and tickets on the phone).
const CACHE = "vt-shell-v2", SHELL = ["/", "/claude-shim.js", "/ticket-qr.js", "/manifest.webmanifest", "/ticket-icon-192.png", "/app-legacy.js", "/claude-shim-legacy.js"];
const OFFLINE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VBS Ticket</title>
<body style="font-family:system-ui,sans-serif;background:#0b0d0f;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center;padding:24px">
<div><h1 style="font-size:22px">No internet connection</h1><p style="opacity:.8">VBS Ticket needs the internet the first time it is opened on this phone.<br>Check the connection and try again.</p>
<button onclick="location.reload()" style="font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#e8251a;color:#fff">Try again</button></div></body>`;
self.addEventListener("install", e => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {})); });
self.addEventListener("activate", e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
// The network first, but on a weak signal (no answer in 4 seconds) the copy kept from the last visit opens the app; the
// network answer, when it comes, is kept for next time (and the app reloads itself when a newer version is out).
async function fresh(req, key) {
  const c = await caches.open(CACHE), hit = await c.match(key);
  const net = fetch(req).then(r => { if (r.ok) c.put(key, r.clone()); return r; });
  if (!hit) return net.catch(() => { throw new Error("offline"); });
  return Promise.race([net.catch(() => hit), new Promise(res => setTimeout(() => res(hit), 4000))]);
}
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return;
  if (e.request.mode === "navigate") { e.respondWith(fresh(e.request, "/").catch(() => new Response(OFFLINE, { headers: { "Content-Type": "text/html; charset=utf-8" } }))); return; }
  if (SHELL.includes(u.pathname)) e.respondWith(fresh(e.request, u.pathname));
});
