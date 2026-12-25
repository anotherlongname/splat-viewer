// Where scenes come from: the PC server's folder, or scene files saved in this browser.
// A scene file is a zip made by scripts/pack_scene.py. It never leaves the device.
const STORE = "splat-viewer-scenes";
const keyFor = (name) => new URL(`./saved/${encodeURIComponent(name)}`, location.href.split(/[?#]/)[0]).href;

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

// Scenes in viewer/scenes. The hosted viewer has none.
export async function serverScenes() {
  if (document.documentElement.hasAttribute("data-standalone")) return [];
  return (await json("./scenes.json")) ?? [];
}

export async function savedScenes() {
  if (!("caches" in globalThis)) return [];
  const store = await caches.open(STORE);
  return (await store.keys()).map((r) => decodeURIComponent(r.url.split("/").pop())).sort();
}

export async function saveScene(file) {
  if (!("caches" in globalThis)) throw new Error("This browser can't save scenes on this address.");
  const { info } = await readScene(file);
  // Ask the browser not to clear the scene when space runs low. It may refuse.
  await navigator.storage?.persist?.();
  try {
    await (await caches.open(STORE)).put(keyFor(info.name), new Response(file));
  } catch (e) {
    throw e.name === "QuotaExceededError" ? new Error("There isn't enough free space to save that scene.") : e;
  }
  return info.name;
}

export async function removeScene(name) {
  await (await caches.open(STORE)).delete(keyFor(name));
}

// Both kinds give the same thing: what SplatMesh should load, and the scene's extras.
export async function openSaved(name) {
  const found = await (await caches.open(STORE)).match(keyFor(name));
  if (!found) throw new Error(`Scene "${name}" isn't saved here.`);
  const { info, files } = await readScene(await found.blob());
  return {
    splat: { fileBytes: new Uint8Array(await files.get(info.splat).arrayBuffer()), fileName: info.splat },
    placement: info.placement,
    settings: info.settings ?? {},
    credit: info.credit,
    sound: async (file) => files.get(`sounds/${file}.ogg`)?.arrayBuffer(),
  };
}

export async function openFromServer(name) {
  const path = `./scenes/${encodeURIComponent(name)}`;
  // Versions of one scene (yard_quest, yard_pc) share yard.settings.json.
  const shared = `./scenes/${encodeURIComponent(name.replace(/_(quest|pc)$/, ""))}.settings.json`;
  const [placement, settings] = await Promise.all([json(`${path}.json`), json(shared)]);
  return {
    splat: { url: `${path}.ply` },
    placement,
    settings: settings ?? {},
    sound: async (file) => {
      const r = await fetch(`./sounds/${encodeURIComponent(file)}.ogg`);
      return r.ok ? r.arrayBuffer() : undefined;
    },
  };
}
