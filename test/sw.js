/* HavenDue service worker — offline app shell only.
 *
 * What this does:
 *   - Caches the same-origin app shell (this folder's index.html,
 *     privacy.html and apple-touch-icon.png) so HavenDue opens
 *     offline and repeat visits start faster.
 *   - Lets the page show notifications through
 *     registration.showNotification, the supported path on
 *     Android Chrome and installed iOS PWAs.
 *
 * What this deliberately does NOT do:
 *   - Push handler below shows server-sent reminder notifications
 *     (free for everyone) even while the app is fully closed.
 *   - Never caches cross-origin requests (Pi SDK, Google Fonts,
 *     socialchain.app), non-GET requests (the Pi auth token
 *     exchange is a POST to another origin), or anything outside
 *     the shell allowlist below. Reminders live in localStorage
 *     and are never touched here.
 *
 * Freshness: page navigations are network-first, so online users
 * always get the newly published HTML; the cache is only an
 * offline fallback and is refreshed on every successful load.
 * Bump VERSION when the shell file list changes; old caches are
 * deleted on activate.
 */
"use strict";

var VERSION = "havendue-shell-v7"; /* 1.4.2: five-tab dock, Year inside Home */
var SHELL = ["./", "./index.html", "./manifest.webmanifest"];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(VERSION).then(function (cache) {
      /* Add files one by one: a single missing file (e.g. a
         deployment without privacy.html) must not fail install. */
      return Promise.all(SHELL.map(function (url) {
        return cache.add(url).catch(function () { /* optional */ });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        return key === VERSION ? null : caches.delete(key);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isShellPage(url) {
  var path = url.pathname;
  return path.endsWith("/") || path.endsWith("/index.html") ||
    path.endsWith("/privacy.html");
}

function offlineFallback(request) {
  return caches.match(request, {ignoreSearch: true}).then(function (hit) {
    if (hit) return hit;
    var fallback = new URL(request.url).pathname.endsWith("/privacy.html")
      ? "./privacy.html" : "./index.html";
    return caches.match(fallback);
  });
}

self.addEventListener("fetch", function (event) {
  var request = event.request;

  /* Only same-origin GETs are ever handled. Everything else —
     Pi auth/backend calls, the Pi SDK, fonts, form posts — goes
     straight to the network exactly as without a service worker. */
  if (request.method !== "GET") return;
  var url;
  try { url = new URL(request.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate" || isShellPage(url)) {
    /* Network-first: fresh HTML whenever online, shell offline. */
    event.respondWith(
      fetch(request).then(function (response) {
        if (response && response.ok && response.type === "basic" &&
            isShellPage(url)) {
          /* Store under the canonical shell key, never the raw
             request, so query strings cannot bloat the cache. */
          var copy = response.clone();
          var key = url.pathname.endsWith("/privacy.html")
            ? "./privacy.html" : "./index.html";
          caches.open(VERSION).then(function (cache) {
            return cache.put(key, copy);
          }).catch(function () { /* quota etc.: page still served */ });
        }
        return response;
      }).catch(function () { return offlineFallback(request); })
    );
    return;
  }

  if (url.pathname.endsWith("/apple-touch-icon.png")) {
    /* Stale-while-revalidate for the one static shell asset. */
    event.respondWith(
      caches.match(request, {ignoreSearch: true}).then(function (hit) {
        var refresh = fetch(request).then(function (response) {
          if (response && response.ok && response.type === "basic") {
            var copy = response.clone();
            caches.open(VERSION).then(function (cache) {
              return cache.put("./apple-touch-icon.png", copy);
            }).catch(function () {});
          }
          return response;
        }).catch(function () { return hit; });
        return hit || refresh;
      })
    );
  }
  /* Any other same-origin GET: no respondWith, network as usual. */
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({type: "window", includeUncontrolled: true})
      .then(function (clients) {
        for (var i = 0; i < clients.length; i++) {
          if ("focus" in clients[i]) return clients[i].focus();
        }
        if (self.clients.openWindow) return self.clients.openWindow("./");
        return null;
      })
      .catch(function () { /* nothing sensible left to do */ })
  );
});

/* ---------- Web Push (closed-app notifications, free) ---------- */
self.addEventListener("push", function (event) {
  var data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {
    try { data = { title: "HavenDue", body: event.data.text() }; } catch (e2) {}
  }
  var title = data.title || "HavenDue";
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || "",
    tag: data.tag || "havendue",
    icon: "https://havendue.pages.dev/apple-touch-icon.png",
    badge: "https://havendue.pages.dev/apple-touch-icon.png",
    data: { url: data.url || "./" }
  }));
});
self.addEventListener("pushsubscriptionchange", function (event) {
  /* Browser rotated the subscription: resubscribe with the same
   * options; the page re-syncs events on next open. */
  event.waitUntil(
    self.registration.pushManager.subscribe(
      event.oldSubscription ? event.oldSubscription.options
        : { userVisibleOnly: true }
    ).catch(function () { /* page will resubscribe on open */ })
  );
});
