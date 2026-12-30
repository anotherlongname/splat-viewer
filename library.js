// Where scenes come from: the PC server's folder, or scene files saved in this browser.
// A scene file is a zip made by scripts/pack_scene.py. It never leaves the device.
import { findSeat } from "./ambience.js";

const STORE = "splat-viewer-scenes";
// Pictures and facts about the scenes, kept apart so that STORE holds nothing but scene files.
// Losing this store loses no scene: everything in it can be made again.
const EXTRAS = "splat-viewer-extras";
const address = (path) => new URL(path, location.href.split(/[?#]/)[0]).href;
const keyFor = (name) => address(`./saved/${encodeURIComponent(name)}`);
const extraKey = (kind, entry) => address(`./${kind}/${entry.saved ? "saved" : "server"}/${encodeURIComponent(entry.name)}`);
const canSave = "caches" in globalThis;

// Read a zip's file list. Entries are stored uncompressed, so each is a slice of the file.
async function unzip(blob) {
  const bad = () => new Error("That isn't a scene file, or it is damaged.");
  const tail = new DataView(await blob.slice(-65557).arrayBuffer());
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw bad();
  const start = tail.getUint32(end + 16, true);
  const list = new DataView(await blob.slice(start, start + tail.getUint32(end + 12, true)).arrayBuffer());
  const files = new Map();
  for (let at = 0, i = 0; i < tail.getUint16(end + 10, true); i++) {
    if (at + 46 > list.byteLength || list.getUint32(at, true) !== 0x02014b50) throw bad();
    if (list.getUint16(at + 10, true) !== 0) throw new Error("That zip was re-compressed. Use the original scene file.");
    const size = list.getUint32(at + 24, true);
    const nameLength = list.getUint16(at + 28, true);
    const name = new TextDecoder().decode(new Uint8Array(list.buffer, at + 46, nameLength));
    const head = list.getUint32(at + 42, true);
    const local = new DataView(await blob.slice(head, head + 30).arrayBuffer());
    if (local.byteLength < 30) throw bad();
    const data = head + 30 + local.getUint16(26, true) + local.getUint16(28, true);
    if (data + size > blob.size) throw bad();
    files.set(name, blob.slice(data, data + size));
    at += 46 + nameLength + list.getUint16(at + 30, true) + list.getUint16(at + 32, true);
  }
  return files;
}

const numbers = (list, n) => Array.isArray(list) && list.length === n && list.every(Number.isFinite);

// Checked before the open scene is given up, because a bad seat would only fail much later.
function check(placement, settings) {
  const p = placement;
  if ((p && !(numbers(p.quaternion, 4) && numbers(p.position, 3) && Number.isFinite(p.scale) && p.scale > 0))
    || !(settings.seats ?? []).every((s) => numbers(s?.position, 3) && Number.isFinite(s.facing))
    || !(settings.lamps ?? []).every((l) => numbers(l?.position, 3) && numbers(l.color, 3))) {
    throw new Error("That scene file is damaged.");
  }
}

// A file can hold several places of one scene. Each has its own splats, seats and lamps, and `markers`
// that say where the others are, seen from it. The first place is also given the way a file with only
// one has it, so that older viewers open that.
const placesOf = (info) => (info.places?.length > 1 ? info.places : []);

function checkAll(info, files) {
  check(info.placement, info.settings ?? {});
  const places = placesOf(info);
  for (const { name, splat, placement, settings, markers } of places) {
    check(placement, settings ?? {});
    if (typeof name !== "string" || !files.has(splat)
      || !(markers ?? []).every((m) => places[m?.to] && numbers(m.position, 3))) throw new Error("That scene file is damaged.");
  }
}

async function readScene(blob) {
  const files = await unzip(blob);
  if (!files.has("scene.json")) throw new Error("That zip isn't a scene file.");
  const info = JSON.parse(await files.get("scene.json").text());
  if (info.format !== 1 || typeof info.name !== "string" || !files.has(info.splat)) {
    throw new Error("This viewer can't read that scene file.");
  }
  return { info, files };
}

const json = async (url) => { const r = await fetch(url); return r.ok ? r.json() : null; };

// The first bytes of a stream, which are enough for a splat file's header.
async function firstBytes(stream, wanted) {
  const reader = stream.getReader();
  const parts = [];
  let size = 0;
  while (size < wanted) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

// How many splats a file holds, without loading it. Null if the header doesn't say.
async function countSplats(stream) {
  try {
    let head = await firstBytes(stream, 4096);
    if (head[0] === 0x1f && head[1] === 0x8b) {
      head = await firstBytes(new Blob([head]).stream().pipeThrough(new DecompressionStream("gzip")), 16);
    }
    const view = new DataView(head.buffer);
    if (view.getUint32(0, true) === 0x5053474e) return view.getUint32(8, true); // SPZ
    return Number(/^ply\s[^]*?element vertex (\d+)/.exec(new TextDecoder().decode(head))?.[1]) || null;
  } catch {
    return null;
  }
}

// An entry is one scene in the list: { name, saved, bytes, splats, credit, picture }. Everything
// after `saved` is filled in later and may stay missing.
export async function listScenes() {
  const standalone = document.documentElement.hasAttribute("data-standalone"); // it has no scenes folder
  const server = (standalone ? null : await json("./scenes.json").catch(() => null)) ?? [];
  const saved = canSave
    ? (await (await caches.open(STORE)).keys()).map((r) => decodeURIComponent(r.url.split("/").pop())).sort() : [];
  return [...server.map((name) => ({ name, saved: false })), ...saved.map((name) => ({ name, saved: true }))];
}

// Fill in an entry's facts and picture. A scene saved by an older viewer is read once here,
// unless `quick`. Gives whether it was filled in.
export async function describe(entry, quick = false) {
  const extras = canSave ? await caches.open(EXTRAS) : null;
  if (entry.saved) {
    const known = await extras.match(extraKey("facts", entry));
    if (known) Object.assign(entry, await known.json());
    else if (quick) return false;
    else await learn(entry, await savedFile(entry.name));
  } else {
    if (quick) return false;
    const r = await fetch(`./scenes/${encodeURIComponent(entry.name)}.ply`);
    if (r.ok) {
      entry.bytes = Number(r.headers.get("Content-Length")) || null;
      entry.splats = await countSplats(r.body);
    }
  }
  const picture = await extras?.match(extraKey("picture", entry));
  // A picture of an earlier version of the scene is no use.
  if (picture && picture.headers.get("X-Scene-Bytes") === String(entry.bytes)) entry.picture = await picture.blob();
  return true;
}

async function learn(entry, blob, scene) {
  const { info, files } = scene ?? await readScene(blob);
  const facts = { bytes: blob.size, splats: await countSplats(files.get(info.splat).stream()), credit: info.credit, places: placesOf(info).length };
  Object.assign(entry, facts);
  const extras = await caches.open(EXTRAS);
  await extras.put(extraKey("facts", entry), new Response(JSON.stringify(facts)));
  const picture = files.get(info.picture);
  if (picture) await savePicture(entry, picture);
}

export async function savePicture(entry, picture) {
  entry.picture = picture;
  if (!canSave) return;
  await (await caches.open(EXTRAS)).put(extraKey("picture", entry), new Response(picture, {
    headers: { "Content-Type": "image/jpeg", "X-Scene-Bytes": String(entry.bytes) },
  }));
}

async function forgetExtras(entry) {
  const extras = await caches.open(EXTRAS);
  await Promise.all(["facts", "picture"].map((kind) => extras.delete(extraKey(kind, entry))));
}

export async function saveScene(file) {
  if (!canSave) throw new Error("This browser can't save scenes on this address.");
  const scene = await readScene(file);
  checkAll(scene.info, scene.files);
  // Ask the browser not to clear the scene when space runs low. It may refuse.
  await navigator.storage?.persist?.();
  try {
    await (await caches.open(STORE)).put(keyFor(scene.info.name), new Response(file));
  } catch (e) {
    throw e.name === "QuotaExceededError" ? new Error("There isn't enough free space to save that scene.") : e;
  }
  const entry = { name: scene.info.name, saved: true };
  // The scene itself is safe by now, so trouble here must not look like a failed save.
  try {
    await forgetExtras(entry);
    await learn(entry, file, scene);
  } catch (e) { console.warn("scene facts", e); }
  return entry.name;
}

export async function removeScene(name) {
  await (await caches.open(STORE)).delete(keyFor(name));
  await forgetExtras({ name, saved: true });
  try { localStorage.removeItem(memoryKey(name)); } catch { /* nothing was remembered */ }
}

async function savedFile(name) {
  const found = await (await caches.open(STORE)).match(keyFor(name));
  if (!found) throw new Error(`Scene "${name}" isn't saved here.`);
  return found.blob();
}

async function readAll(blob, onProgress) {
  const bytes = new Uint8Array(blob.size);
  const reader = blob.stream().getReader();
  for (let at = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return bytes;
    bytes.set(value, at);
    at += value.length;
    onProgress(at / blob.size);
  }
}

// Both kinds give the same thing: the scene's extras, and `splat`, which gets what SplatMesh
// should load. The splats aren't read until then, so the old scene can be freed first.
// `place` is which of the scene's places, as findSeat() takes it.
export async function openScene(entry, place) {
  const source = await (entry.saved ? openSaved(entry, place) : openFromServer(entry));
  check(source.placement, source.settings);
  return source;
}

async function openSaved(entry, wanted) {
  const { info, files } = await readScene(await savedFile(entry.name));
  const places = placesOf(info);
  if (places.length) checkAll(info, files);
  const place = findSeat(places, wanted);
  const at = places[place] ?? info;
  return {
    splat: async (onProgress) => ({ fileBytes: await readAll(files.get(at.splat), onProgress), fileName: at.splat }),
    placement: at.placement,
    settings: at.settings ?? {},
    places: places.map(({ name }) => ({ name })),
    place,
    markers: places.length ? (at.markers ?? []).map((m) => ({ ...m, name: places[m.to].name })) : [],
    credit: info.credit,
    sound: async (file) => files.get(`sounds/${file}.ogg`)?.arrayBuffer(),
  };
}

async function openFromServer({ name }) {
  const path = `./scenes/${encodeURIComponent(name)}`;
  // Versions of one scene (yard_quest, yard_pc) share yard.settings.json.
  const shared = `./scenes/${encodeURIComponent(name.replace(/_(quest|pc)$/, ""))}.settings.json`;
  const [placement, settings] = await Promise.all([json(`${path}.json`), json(shared)]);
  return {
    splat: async (onProgress) => ({
      url: `${path}.ply`,
      onProgress: (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); },
    }),
    placement,
    settings: settings ?? {},
    sound: async (file) => {
      const r = await fetch(`./sounds/${encodeURIComponent(file)}.ogg`);
      return r.ok ? r.arrayBuffer() : undefined;
    },
  };
}

// Each scene's last place, seat, look, mist and sound: { seat: { index, name }, look, mist, sound }, or
// { evening } from before there were looks. Only what
// was changed by hand is kept, so an option in a link is never remembered.
const memoryKey = (name) => `splat-viewer-scene:${name}`;

export function recall(name) {
  try { return JSON.parse(localStorage.getItem(memoryKey(name))) ?? {}; } catch { return {}; }
}

export function remember(name, change) {
  try {
    localStorage.setItem(memoryKey(name), JSON.stringify({ ...recall(name), ...change }));
  } catch (e) { console.warn("scene settings", e); }
}
