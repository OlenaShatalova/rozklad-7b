// Кешує сам сайт, щоб він відкривався без інтернету. Дані розкладу кешує сторінка (localStorage).
const CACHE = "rozklad-v17";
const FILES = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "icon-512.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return; // таблицю Google і шрифти не чіпаємо
  // спершу мережа (щоб оновлення сайту приходили одразу), без мережі — кеш
  e.respondWith(
    fetch(e.request).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
      .catch(() => caches.match(e.request).then(r => r || caches.match("./")))
  );
});

/* ---------- нагадування про уроки (Web Push) ---------- */
// адресу Worker сповіщень сайт передає під час реєстрації: sw.js?push=https://...
const PUSH_URL = new URL(location.href).searchParams.get("push") || "";

self.addEventListener("push", e => {
  e.waitUntil((async () => {
    let m = { title: "Розклад", body: "Скоро урок. Відкрий розклад", url: "./" };
    try {
      const sub = await self.registration.pushManager.getSubscription();
      if (PUSH_URL && sub) {
        const r = await fetch(PUSH_URL + "/message?endpoint=" + encodeURIComponent(sub.endpoint), { cache: "no-store" });
        if (r.ok) m = await r.json();
      }
    } catch (_) { /* без звʼязку показуємо загальне нагадування */ }
    await self.registration.showNotification(m.title, {
      body: m.body, icon: "icon-192.png", badge: "icon-192.png",
      tag: "lesson", renotify: true, data: { url: m.url || "./" },
    });
  })());
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "./";
  e.waitUntil(self.clients.openWindow(url));
});
