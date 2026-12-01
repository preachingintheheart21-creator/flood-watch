// Service worker: cache cangkang aplikasi, data API network-first dengan cadangan cache
const V = "banjir-v4";
const SHELL = ["/", "/icon-192.png", "/icon-512.png", "/manifest.webmanifest"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  if (u.pathname === "/api/stream" || u.pathname === "/api/health" || u.pathname.startsWith("/api/export")) return; // SSE dan unduhan tidak di-cache

  e.respondWith(
    fetch(e.request)
      .then((r) => {
        if (r.ok) { const c = r.clone(); caches.open(V).then((x) => x.put(e.request, c)); }
        return r;
      })
      .catch(() =>
        caches.match(e.request).then((r) =>
          r || (u.pathname.startsWith("/api/")
            ? new Response(JSON.stringify({ error: "offline", cached: false }), { status: 503, headers: { "Content-Type": "application/json" } })
            : caches.match("/"))
        )
      )
  );
});

// Notifikasi push peringatan banjir
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data.json(); } catch (_) {}
  e.waitUntil(
    self.registration.showNotification(d.title || "Peringatan banjir", {
      body: d.body || "",
      tag: d.tag || "banjir",
      renotify: true,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      requireInteraction: d.level === "BAHAYA",
      data: { url: d.url || "/" },
    })
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) if ("focus" in c) return c.focus();
      return clients.openWindow(e.notification.data.url);
    })
  );
});
