/* Reeper — service worker (application installable + secours hors ligne).
   Stratégie « réseau d'abord » : tant qu'il y a du réseau, on sert toujours la
   dernière version mise en ligne ; le cache ne sert qu'en cas de coupure.
   Les données (Supabase) et les autres sites ne passent jamais par ce fichier. */
var CACHE = "reeper-v2";
var SHELL = [
  "./offline.html",
  "./reeper-theme.css",
  "./reeper-shared.js",
  "./support.js",
  "./icons/icon-192.png"
];

self.addEventListener("install", function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // Supabase, cartes, polices : jamais interceptés
  if (url.pathname.indexOf("/data/") === 0) return;  // gros fichiers de la carte : pas de copie locale
  e.respondWith(
    fetch(req).then(function (res) {
      if (res && res.ok && res.type === "basic") {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(req, copy); });
      }
      return res;
    }).catch(function () {
      return caches.match(req, { ignoreSearch: true }).then(function (hit) {
        if (hit) return hit;
        if (req.mode === "navigate") return caches.match("./offline.html");
        return Response.error();
      });
    })
  );
});
