const CACHE_NAME = "papervault-core-v4";
const STATIC_PRECACHE = [
  "/",
  "/app",
  "/manifest.webmanifest",
  "/icon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
];
const NAVIGATION_NETWORK_TIMEOUT_MS = 900;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          STATIC_PRECACHE.map((url) =>
            cache.add(new Request(url, { cache: "reload" })).catch(() => {}),
          ),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

function isStaticAsset(url) {
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith("/assets/")) return true;
  return /\.(?:js|mjs|css|woff2?|ttf|otf|png|jpg|jpeg|svg|webp|ico|webmanifest)$/i.test(
    url.pathname,
  );
}

function isAppShellPath(pathname) {
  return pathname === "/" || pathname === "/app" || pathname.startsWith("/app/");
}

async function cacheNavigationShell(cache, request, pathname, response) {
  if (!response || !response.ok) return;
  const ct = response.headers.get("content-type") || "";
  if (!ct.includes("text/html")) return;
  try {
    if (pathname === "/") {
      await cache.put("/", response.clone());
    } else if (isAppShellPath(pathname)) {
      await Promise.all([
        cache.put(pathname, response.clone()),
        cache.put("/app", response.clone()),
      ]);
    } else {
      await cache.put(request, response.clone());
    }
  } catch {
    // ignore cache quota errors
  }
}

async function findCachedShell(cache, pathname) {
  return (
    (await cache.match(pathname)) ||
    (pathname.startsWith("/app") ? await cache.match("/app") : null) ||
    (await cache.match("/")) ||
    (await cache.match("/app"))
  );
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Never intercept cross-origin requests (Supabase, Groq, iTunes, etc.)
  if (url.origin !== self.location.origin) return;

  // Never intercept API routes or SSE streams
  if (url.pathname.startsWith("/api/")) return;

  // Never cache Vite HMR or dev endpoints
  if (
    url.pathname.startsWith("/@") ||
    url.pathname.startsWith("/__") ||
    url.pathname.startsWith("/node_modules/")
  ) {
    return;
  }

  // Static hashed assets, fonts, scripts, styles, and icons -> CacheFirst for instant offline boot
  if (isStaticAsset(url)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (response && response.ok && response.type === "basic") {
            cache.put(request, response.clone()).catch(() => {});
          }
          return response;
        } catch {
          return new Response("", { status: 504 });
        }
      }),
    );
    return;
  }

  // SPA HTML navigations -> instant cached shell when offline or slow network (<900ms race)
  if (request.mode === "navigate") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await findCachedShell(cache, url.pathname);

        // If offline and we have a cached shell, return immediately in <5ms
        if (cached && typeof self.navigator !== "undefined" && !self.navigator.onLine) {
          return cached;
        }

        // If we have a cached shell, race network with a tight timeout so flaky/offline
        // networks never hang startup, while still refreshing the cache in background.
        if (cached) {
          const networkPromise = fetch(request)
            .then(async (response) => {
              if (response && response.ok) {
                await cacheNavigationShell(cache, request, url.pathname, response.clone());
              }
              return response;
            })
            .catch(() => null);

          event.waitUntil(networkPromise);

          let timeoutId;
          const timedResult = await Promise.race([
            networkPromise,
            new Promise((resolve) => {
              timeoutId = setTimeout(() => resolve(null), NAVIGATION_NETWORK_TIMEOUT_MS);
            }),
          ]);
          clearTimeout(timeoutId);

          if (timedResult && timedResult.ok) {
            return timedResult;
          }
          return cached;
        }

        // First-ever visit (no cached shell yet): fetch from network and populate cache
        try {
          const response = await fetch(request);
          if (response && response.ok) {
            await cacheNavigationShell(cache, request, url.pathname, response.clone());
          }
          return response;
        } catch {
          return new Response("Offline", {
            status: 503,
            headers: { "Content-Type": "text/plain" },
          });
        }
      }),
    );
  }
});
