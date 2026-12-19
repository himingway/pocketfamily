/* PocketFamily Service Worker
 * Security rule: NEVER cache /api/*, /ws, WHIP/WHEP signaling, or auth credentials.
 */
const STATIC_CACHE = "pocketfamily-shell-v1";
const SHELL_ASSETS = ["/manifest.webmanifest", "/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== STATIC_CACHE).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") {
    return;
  }
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) {
    return;
  }
  // Strictly NetworkOnly for API, WebSocket, and RTC endpoints
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws")) {
    return;
  }
  // Cache-first only for immutable hashed /assets/ and icon/manifest
  if (url.pathname.startsWith("/assets/") || SHELL_ASSETS.includes(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          const contentType = res.headers?.get?.("Content-Type") || "";
          const isHtmlFallback =
            url.pathname.startsWith("/assets/") &&
            contentType.toLowerCase().includes("text/html");
          const statusOk = typeof res.status === "number" ? res.status === 200 : res.ok;
          const typeOk = !res.type || res.type === "basic";
          if (res.ok && statusOk && typeOk && !isHtmlFallback) {
            const copy = res.clone();
            caches.open(STATIC_CACHE).then((c) => c.put(req, copy));
          }
          return res;
        });
      }),
    );
  }
});

self.addEventListener("push", (event) => {
  if (!event.data) {
    return;
  }
  let payload = {
    title: "PocketFamily",
    body: "收到一条家庭通知",
    url: "/",
  };
  try {
    payload = { ...payload, ...event.data.json() };
  } catch {
    payload.body = event.data.text();
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/icon.svg",
      badge: "/icon.svg",
      tag: payload.callId || payload.type || "pocketfamily",
      renotify: true,
      data: { url: payload.url || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let targetUrl = "/";
  try {
    const raw = (event.notification.data && event.notification.data.url) || "/";
    const parsed = new URL(raw, self.location.origin);
    if (
      parsed.origin === self.location.origin &&
      (parsed.protocol === "https:" || parsed.protocol === "http:")
    ) {
      targetUrl = parsed.href;
    }
  } catch {
    targetUrl = "/";
  }

  const rootUrl = new URL("/", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ("focus" in client) {
          const shouldNavigate = targetUrl !== rootUrl && client.url !== targetUrl;
          if (shouldNavigate && typeof client.navigate === "function") {
            return client
              .navigate(targetUrl)
              .then((navClient) => (navClient || client).focus())
              .catch(() => client.focus());
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
