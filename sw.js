// Keeps a copy of the viewer so it opens with no network. scripts/build_standalone.py
// fills in the file list and a version made from the files' contents. A new version is
// saved whole before it replaces the old one, and shows from the next time the page opens.
const VERSION = "1a5955ba1e60";
const FILES = ["./", "LICENSES.txt", "ambience.js", "fireflies.js", "handmodel.js", "hands.js", "hands/left.glb", "hands/right.glb", "icon-192.png", "icon-512.png", "lib/postprocessing/Pass.js", "lib/spark.module.min.js", "lib/three.core.min.js", "lib/three.module.min.js", "library.js", "looks.js", "main.js", "manifest.webmanifest", "menu.js", "picture.js", "quality.js", "travel.js"];
const PREFIX = "splat-viewer-app-";
const home = new URL("./", self.location).href;

self.addEventListener("install", (e) => e.waitUntil((async () => {
  const cache = await caches.open(PREFIX + VERSION);
  await cache.addAll(FILES.map((f) => new Request(new URL(f, home), { cache: "reload" })));
  await self.skipWaiting();
})()));

self.addEventListener("activate", (e) => e.waitUntil((async () => {
  // Only this viewer's old copies. Saved scenes are in a store with another name.
  for (const key of await caches.keys()) {
    if (key.startsWith(PREFIX) && key !== PREFIX + VERSION) await caches.delete(key);
  }
  await self.clients.claim();
})()));

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET" || !e.request.url.startsWith(home)) return;
  e.respondWith((async () => {
    const cache = await caches.open(PREFIX + VERSION);
    return (await cache.match(e.request, { ignoreSearch: true })) ?? fetch(e.request);
  })());
});
