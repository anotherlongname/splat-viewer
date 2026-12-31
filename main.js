import * as THREE from "three";
import { SparkControls, SparkRenderer, SparkXr, SplatAccumulator, SplatMesh } from "@sparkjsdev/spark";
import { Ambience, Buttons, Sound, findSeat, sitAt } from "./ambience.js";
import { VirtualHands } from "./handmodel.js";
import { Hands } from "./hands.js";
import {
  describe, listScenes, openScene, recall, remember, removeScene, savePicture, saveScene,
} from "./library.js";
import { LOOKS, MISTS, after, findLook, findMist } from "./looks.js";
import { Menu, facts } from "./menu.js";
import { canTakePicture, takePicture } from "./picture.js";
import { Quality } from "./quality.js";
import { Travel } from "./travel.js";

// Each scene's .json levels it, scales it to metres and puts the ground at y = 0.
const EYE_HEIGHT = 1.6;
const onHeadset = /Quest|OculusBrowser/i.test(navigator.userAgent);
const params = new URLSearchParams(location.search);
const statusEl = document.getElementById("status");
const fpsEl = document.getElementById("fps");

// Edge with Virtual Desktop opens a VR session but never delivers a frame when WebXR
// projection layers are used ("The page isn't responding"). Removing the method makes
// three.js use the older XRWebGLLayer. The Quest browser is fine with layers.
if (!onHeadset && typeof XRWebGLBinding !== "undefined") {
  delete XRWebGLBinding.prototype.createProjectionLayer;
}

// Spark ends the VR session as soon as a menu or flat window takes focus. Hide that
// event from it, so the scene keeps running behind the window.
if (typeof XRSystem !== "undefined") {
  const requestSession = XRSystem.prototype.requestSession;
  XRSystem.prototype.requestSession = async function (...args) {
    updates.entering = true;
    const session = await requestSession.apply(this, args).catch((e) => { updates.entering = false; throw e; });
    hands.listen(session);
    virtualHands.prepare();
    session.addEventListener("visibilitychange", (e) => {
      e.stopImmediatePropagation();
      hands.reset();
      quality.setWindowOpen(session.visibilityState !== "visible");
      xr.lastControllersUpdate = 0; // do not count the pause as walking time
    });
    return session;
  };
}

// A newer viewer is downloaded in the background. It's put to use as soon as that interrupts nothing:
// the page reloads, unless VR is running or starting, or a scene is being saved or opened.
const updates = {
  ready: false, entering: false, saving: false,
  use() {
    if (this.ready && !this.entering && !this.saving && !loading && !renderer.xr.isPresenting) location.reload();
  },
};

const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance" });
// Browsers start with hardware dithering on. Splats blend many faint layers on each pixel,
// so on the Quest the dither pattern added up to a visible screen-door grid. ?dither=1 turns it back on.
const gl = renderer.getContext();
if (params.get("dither") !== "1") gl.disable(gl.DITHER);
renderer.setPixelRatio(onHeadset ? 1 : Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xaec6d8);
const camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.05, 500);
const rig = new THREE.Group(); // moved by the controllers; the headset moves the camera
rig.add(camera);
camera.position.y = EYE_HEIGHT;
scene.add(rig);

// Smaller maxStdDev trims the faint edge of each splat, which costs the Quest most.
const stdDev = Number(params.get("std")) || Math.sqrt(onHeadset ? 5 : 8);
// Spark fades splats thinner than a pixel, but training programs widen them instead, so grass, leaves
// and distant trees came out faint and hazy. preBlur widens like the trainer does: 0.3 square pixels
// at the training size is about 0.12 at the headset's. The rest still fades, against shimmer.
// It cost no measurable time on a PC. ?detail=0 goes back to Spark's own way.
const detail = params.get("detail") !== "0";
// Spark also cuts off colours brighter than white, which dulls sunlit leaves and sky. ?bright=1 keeps
// them, for about a tenth more drawing time and 22 MB. Not the default until tried on a headset.
const bright = params.get("bright") === "1";
const BRIGHT = { rgbMin: -0.2, rgbMax: 1.9, lnScaleMin: -12, lnScaleMax: 9, sh1Max: 1, sh2Max: 1, sh3Max: 1 };
// Tested on a Quest 3: 350,000 splats in the background tore when the head moved, at 70% and at
// full resolution. 200,000 at full resolution was clean, with and without a window open.
const quality = new Quality({
  stdDev,
  preBlur: detail ? 0.12 : 0,
  background: { preBlur: 0, stdDev: Math.min(stdDev, 1.8), viewScale: Number(params.get("bgres")) || 1, splats: Number(params.get("bgsplats")) || 200000 },
});

const controls = new SparkControls({ canvas: renderer.domElement });
const xr = new SparkXr({
  renderer,
  mode: "vr",
  button: true,
  referenceSpaceType: "local-floor",
  fixedFoveation: Number(params.get("fov") ?? (onHeadset ? 1 : 0)), // 1 = coarsest edges, 0 = even
  frameBufferScaleFactor: Number(params.get("res")) || 1,
  // Optional, so refusing it leaves the controllers working. ?hands=0 doesn't ask.
  sessionInit: { optionalFeatures: params.get("hands") === "0" ? [] : ["hand-tracking"] },
  // Left stick walks, right stick turns, left trigger and grip go up and down.
  controllers: {
    moveSpeed: 1.5, rotateSpeed: 1.5, moveDirection: true,
    // Holding the right trigger walks faster, but in the scene menu it chooses. Spark's own
    // slow walking on the right grip is off, because the grip opens the menu.
    getFast: (pads) => !menu.isOpen && !pads.rightIsHand && (pads.right?.buttons[0]?.pressed ?? false),
    getSlow: () => false,
  },
  // Support is checked once, when the page loads.
  onReady: (supported) => {
    document.getElementById("vr").textContent = supported
      ? "VR is ready"
      : "VR not available. Connect the headset, then reload this page.";
  },
  onEnterXr: () => { updates.entering = false; camera.position.set(0, 0, 0); frames = 0; vrStart = performance.now(); needsSeat = true; },
  onExitXr: () => {
    quality.reset();
    hands.reset();
    virtualHands.hide();
    if (menu.isOpen) menu.close();
    const seconds = (performance.now() - vrStart) / 1000;
    fpsEl.textContent = `Last VR session: ${(frames / seconds).toFixed(0)} fps average`
      + (hands.gestures === false ? ". This browser doesn't report thumb swipes or the left-hand menu pinch." : "");
    camera.position.set(0, EYE_HEIGHT, 0);
    camera.quaternion.identity();
    sitAt(rig, camera, seats[seat]);
    setTimeout(() => updates.use(), 500);
  },
});

let frames = 0;
let vrStart = 0;
let lastFps = performance.now();
let lastFrame = performance.now();
const eye = new THREE.Vector3();

const NO_SEATS = [{ name: "Start", position: [0, 0, 0], facing: 0 }];
let entries = []; // every scene that can be opened
let current = null; // the open scene: { entry, spark, mesh, generators, places, place, settings, wantsPicture }
let loading = null; // the entry being opened
let said = { message: "", progress: 0 }; // about loading; shown on the page and in the menu
let seats = NO_SEATS;
let seat = 0;
let needsSeat = false;
let ambience;
const sound = new Sound();
const buttons = new Buttons();
const hands = new Hands(rig);
const virtualHands = new VirtualHands(rig);
const ways = new Travel(scene, rig, camera, hands, (to) => travel(to));
let travelling = false;
const version = document.getElementById("version").textContent; // filled in by build_standalone.py
const menu = new Menu(rig, hands, {
  getState: () => ({
    entries, current: current?.entry, loading, ...said,
    version: updates.ready ? "update ready, exit VR to get it" : version,
    looks: LOOKS.map((look) => ({
      label: look.name, on: look === ambience?.look, act: () => { setLook(look); showButtons(); },
    })),
    settings: Object.keys(actions).filter((name) => name !== "look" && labels()[name]) // each look has its own button
      .map((name) => ({ label: labels()[name], act: () => act(name) }))
      .concat({ label: virtualHands.on ? "Virtual hands on" : "Virtual hands off", act: () => { virtualHands.toggle(); menu.changed(); } }),
  }),
  onPick: (entry) => { if (entry === current?.entry) menu.close(); else switchTo(entry); },
  onExit: () => setTimeout(() => renderer.xr.getSession()?.end()), // not in the middle of a frame
});

// Changes made by hand are remembered for the scene they were made in.
function setLook(look, mist = ambience?.mist) {
  if (!current) return;
  ambience.set(look, mist);
  sound.set(look.sound);
  remember(current.entry.name, { look: look.id, mist: mist.id });
}
const actions = {
  place() { if (current?.places.length) travel((current.place + 1) % current.places.length); },
  seat() {
    if (!current) return;
    seat = (seat + 1) % seats.length;
    needsSeat = true;
    remember(current.entry.name, { seat: { index: seat, name: seats[seat].name } });
  },
  look() { if (current) setLook(after(LOOKS, ambience.look)); },
  mist() { if (current) setLook(ambience.look, after(MISTS, ambience.mist)); },
  fireflies() {
    if (!current) return;
    ambience.firefliesOn = !ambience.firefliesOn;
    remember(current.entry.name, { fireflies: ambience.firefliesOn });
  },
  quality() { quality.setBackground(!quality.background); },
  sound() {
    if (!current) return;
    sound.set(sound.mode, !sound.on);
    sound.unlock();
    remember(current.entry.name, { sound: sound.on });
  },
};
const byButton = { A: "seat", B: "look", X: "sound", Y: "quality" };
const byKey = { KeyP: "place", KeyC: "seat", KeyN: "look", KeyG: "mist", KeyF: "fireflies", KeyM: "sound", KeyB: "quality" };

// What each button says, on the page and in the menu.
const labels = () => ({
  place: current?.places.length ? `Place: ${current.places[current.place].name}` : "", // most scenes have only one
  seat: `Seat: ${seats[seat].name}`,
  look: `Look: ${(ambience?.look ?? LOOKS[0]).name}`,
  mist: (ambience?.mist ?? MISTS[0]).name,
  fireflies: ambience?.firefliesOn === false ? "Fireflies off" : "Fireflies on",
  quality: quality.background ? "Background quality" : "Immersive quality",
  sound: sound.on ? "Sound on" : "Sound off",
});
function showButtons() {
  for (const [name, label] of Object.entries(labels())) {
    const button = document.getElementById(`b-${name}`);
    button.textContent = label;
    button.hidden = !label;
  }
  menu.changed();
}
function act(name) { actions[name](); showButtons(); }
for (const name of Object.keys(actions)) {
  document.getElementById(`b-${name}`).addEventListener("click", () => act(name));
}
addEventListener("keydown", (e) => { if (!e.repeat && byKey[e.code]) act(byKey[e.code]); });
addEventListener("click", () => sound.unlock());
// On the page, a click on a marker goes there. Dragging looks around.
let pressedAt = null;
renderer.domElement.addEventListener("pointerdown", (e) => { pressedAt = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener("pointerup", (e) => {
  if (!pressedAt || renderer.xr.isPresenting || loading || Math.hypot(e.clientX - pressedAt[0], e.clientY - pressedAt[1]) > 5) return;
  ways.click((e.clientX / innerWidth) * 2 - 1, 1 - (e.clientY / innerHeight) * 2);
});

renderer.setAnimationLoop((_time, xrFrame) => {
  frames++;
  const tick = performance.now();
  const dt = (tick - lastFrame) / 1000;
  ambience?.update(dt, camera.getWorldPosition(eye));
  sound.hear(camera);
  lastFrame = tick;
  if (renderer.xr.isPresenting) {
    for (const b of buttons.pressed(renderer.xr.getSession())) {
      if (b === "rightGrip") menu.toggle(camera);
      else act(byButton[b]);
    }
    // The head position is known only once the headset has reported it.
    if (needsSeat && xrFrame?.getViewerPose(renderer.xr.getReferenceSpace())) {
      if (camera.position.y !== 0) { sitAt(rig, camera, seats[seat]); ways.around(seats[seat]); hands.steps = []; needsSeat = false; }
    }
    xr.updateControllers(camera);
    if (hands.move(xrFrame, renderer.xr.getReferenceSpace(), renderer.xr.getSession(), camera, !menu.isOpen && !loading)) menu.toggle(camera);
    if (hands.opens(xrFrame, renderer.xr.getReferenceSpace(), renderer.xr.getSession(), camera, !menu.isOpen)) menu.open(camera);
    menu.update(xrFrame, renderer.xr.getReferenceSpace(), renderer.xr.getSession());
    virtualHands.update(xrFrame, renderer.xr.getReferenceSpace(), renderer.xr.getSession(), ambience?.now.tint, menu.isOpen);
    quality.scaleViews(xrFrame, renderer.xr.getReferenceSpace());
  } else {
    if (needsSeat) {
      camera.position.set(0, EYE_HEIGHT, 0);
      camera.quaternion.identity();
      sitAt(rig, camera, seats[seat]);
      ways.around(seats[seat]);
      needsSeat = false;
    }
    controls.update(camera);
    const now = performance.now();
    if (now - lastFps > 1000 && !vrStart) {
      fpsEl.textContent = `${Math.round((frames * 1000) / (now - lastFps))} fps`;
      frames = 0;
      lastFps = now;
    }
  }
  const session = renderer.xr.isPresenting ? renderer.xr.getSession() : null;
  ways.update(dt, camera.getWorldPosition(eye), {
    session, frame: xrFrame, space: session && renderer.xr.getReferenceSpace(),
    allowed: !menu.isOpen && !loading && !travelling && !needsSeat, hidden: needsSeat || quality.windowOpen,
  });
  // Not renderer.xr.getCamera(): until render() runs, that still holds the head's place in the
  // room, without the seat. This one is a frame behind, which is close enough.
  quality.hold(camera, ambience?.fading);
  if (current?.wantsPicture) makePicture(current);
  renderer.render(scene, camera);
});

addEventListener("resize", () => {
  if (renderer.xr.isPresenting) return;
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// Options that are about one scene, so they go no further than the scene the link opens.
const SCENE_OPTIONS = ["place", "seat", "light", "mist", "fireflies", "sound"];
function linkTo(name) {
  const next = new URLSearchParams(location.search); // keep any tuning options
  for (const option of SCENE_OPTIONS) next.delete(option);
  next.set("scene", name);
  return `?${next}`;
}

let pictureUrls = [];
function showScenes() {
  pictureUrls.forEach((url) => URL.revokeObjectURL(url));
  pictureUrls = [];
  document.getElementById("scenes").replaceChildren(...entries.map((entry) => {
    const { name, picture, credit } = entry;
    const row = document.createElement("div");
    row.className = entry === current?.entry ? "scene open" : "scene";
    const link = document.createElement("a");
    link.href = linkTo(name);
    link.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return; // open another tab as usual
      e.preventDefault();
      if (entry !== current?.entry) switchTo(entry);
    });
    const image = document.createElement(picture ? "img" : "span");
    image.className = "picture";
    if (picture) {
      image.src = URL.createObjectURL(picture);
      image.alt = "";
      pictureUrls.push(image.src);
    }
    const words = document.createElement("span");
    const title = document.createElement("b");
    title.textContent = name;
    words.append(title, ...[facts(entry), credit?.creator && `by ${credit.creator}`].filter(Boolean).map((line) => {
      const small = document.createElement("small");
      small.textContent = line;
      return small;
    }));
    link.append(image, words);
    row.append(link);
    if (entry.saved) {
      const remove = document.createElement("button");
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove ${name}`);
      remove.addEventListener("click", async () => {
        if (!confirm(`Remove "${name}" from this browser? You can add it again from its file.`)) return;
        await removeScene(name);
        const next = new URLSearchParams(location.search);
        if (next.get("scene") === name) next.delete("scene");
        history.replaceState(null, "", `?${next}`);
        location.reload();
      });
      row.append(remove);
    }
    return row;
  }));
}

// The list changed, or something in it did.
function refresh() { showScenes(); menu.changed(); }

// Downloaded scenes name their creator; most licences require it.
function showCredit({ title, creator, source, licence } = {}) {
  const el = document.getElementById("credit");
  el.textContent = [title && `"${title}"`, creator && `by ${creator}`, licence && `(${licence})`].filter(Boolean).join(" ");
  if (!/^https?:\/\//.test(source ?? "")) return;
  const a = document.createElement("a");
  a.href = source;
  a.textContent = "source";
  el.append(" ", a);
}

const picker = document.getElementById("file");
document.getElementById("add").addEventListener("click", () => picker.click());
picker.addEventListener("change", async () => {
  const [file] = picker.files;
  picker.value = "";
  if (!file) return;
  statusEl.textContent = `Saving ${file.name}…`;
  updates.saving = true;
  try {
    const name = await saveScene(file);
    await listAgain(name);
    const entry = entries.find((e) => e.saved && e.name === name);
    if (!await switchTo(entry)) statusEl.textContent = said.message || `Saved ${name}.`;
  } catch (e) {
    console.error(e);
    statusEl.textContent = e.message;
  }
  updates.saving = false;
  updates.use();
});

// Entries that were listed before stay the same objects, because the open scene refers to its
// own. What is known about `replaced` is out of date.
async function listAgain(replaced) {
  entries = (await listScenes()).map((e) => {
    const old = entries.find((o) => o.name === e.name && o.saved === e.saved);
    if (!old) return e;
    if (old.saved && old.name === replaced) {
      Object.assign(old, { bytes: undefined, splats: undefined, credit: undefined, places: undefined, picture: undefined, described: false });
    }
    return old;
  });
  refresh();
  await describeAll();
}

function say(message, progress = 0) {
  statusEl.textContent = progress ? `${message} ${Math.round(progress * 100)}%` : message;
  // The menu is redrawn and sent to the graphics chip each time, so only in steps of 5%.
  const step = Math.floor(progress * 20) / 20;
  if (message === said.message && step === said.progress) return;
  said = { message, progress: step };
  menu.changed();
}

// Free everything the open scene holds. Its SparkRenderer goes too: that ends its workers and
// frees the merged splats, sort order and textures that Spark would otherwise keep.
// `keepSound` lets it play on while travelling to a place that sounds the same.
async function close(keepSound = false) {
  if (!current) return;
  const { spark, mesh, generators } = current;
  current = null;
  ways.clear();
  scene.remove(mesh, spark);
  ambience?.close(); // missing if the scene failed halfway
  ambience = undefined;
  if (!keepSound) sound.release();
  const released = quality.release();
  spark.dispose();
  mesh.rgbaDisplaceEdits?.sdfTexture.dispose(); // made for the lamps; Spark forgets this one
  mesh.dispose();
  // Spark also never lets go of the shaders it writes for a scene, and they hold its picks.
  for (const g of generators) SplatAccumulator.generatorProgram.get(g)?.prepareMaterial().dispose();
  await released;
}

function makeSpark(splats) {
  const spark = new SparkRenderer({
    renderer, maxStdDev: stdDev, lodCleanupTimeoutMs: Infinity,
    accumExtSplats: bright,
  });
  // Spark 2.4 makes the texture for its drawing order at the first sort. If a second sort ends
  // before a frame has been drawn, its order is lost, and the scene shows full of holes until the
  // head moves. That happens around a switch. A texture that is in place from the start avoids it.
  const rows = Math.ceil(splats / 16384);
  const order = new THREE.DataTexture(new Uint32Array(rows * 16384), 4096, rows, THREE.RGBAIntegerFormat, THREE.UnsignedIntType);
  order.internalFormat = "RGBA32UI";
  order.needsUpdate = true;
  renderer.initTexture(order);
  spark.orderingTexture = order;
  return spark;
}

async function loadSplats(source, name) {
  let mesh;
  try {
    const options = await source.splat((part) => say(`Loading ${name}…`, part));
    if (travelling) ways.reach(1);
    if (bright) options.splatEncoding = BRIGHT;
    mesh = new SplatMesh(options);
    await mesh.initialized;
    options.fileBytes = undefined; // the mesh keeps `options`, but no longer needs the file
    if (!mesh.numSplats) throw new Error("no splats in it");
    return mesh;
  } catch (e) {
    mesh?.dispose();
    console.error("splats", e);
    throw new Error(`The splats in "${name}" couldn't be loaded.`);
  }
}

// A sound that comes from somewhere has another direction in each place.
const soundsAlike = (a, b) => JSON.stringify(a.sounds ?? {}) === JSON.stringify(b.sounds ?? {})
  && !Object.keys({ ...a.soundPlaces, ...b.soundPlaces }).length;

// Open a scene in place of the current one. If it throws and `current` is still set, the old
// scene was never touched.
async function open(entry, options) {
  const { name } = entry;
  say(`Opening ${name}…`);
  const source = await openScene(entry, options.place);
  await close(travelling && current?.entry === entry && soundsAlike(current.settings, source.settings));
  showCredit(source.credit);
  const mesh = await loadSplats(source, name).catch((e) => { sound.release(); throw e; });
  try {
    await show(entry, source, mesh, options);
  } catch (e) {
    await close();
    throw e;
  }
}

async function show(entry, source, mesh, { seat: wantedSeat, look, evening, mist, fireflies, sound: soundOn = true }) {
  const { name } = entry;
  let note = "";
  if (source.placement) {
    const p = source.placement;
    mesh.quaternion.fromArray(p.quaternion);
    mesh.scale.setScalar(p.scale);
    mesh.position.fromArray(p.position);
    if (!p.measured) note = " (scale is a guess)";
  }
  const spark = makeSpark(mesh.numSplats);
  const generators = new Set();
  mesh.onFrame = () => { generators.add(mesh.generator); };
  const { settings, places = [], place = 0, markers = [] } = source;
  current = { entry, spark, mesh, generators, places, place, settings, wantsPicture: false };
  ways.use(markers);
  seats = settings.seats?.length ? settings.seats : NO_SEATS;
  seat = findSeat(seats, wantedSeat);
  ambience = new Ambience(scene, spark, mesh, settings);
  ambience.set(findLook({ look, evening }), findMist(mist), true);
  ambience.firefliesOn = fireflies ?? !settings.indoor; // they belong outdoors
  sound.set(ambience.look.sound, soundOn);
  sound.use(settings.sounds, source.sound, settings.soundPlaces);
  const merged = quality.use(spark, mesh);
  if (quality.active === quality.light) {
    // Showing the whole scene first is what background quality is there to avoid.
    say(`Preparing ${name}…`);
    await merged.catch(() => {});
  }
  needsSeat = true;
  scene.add(spark, mesh);
  entry.splats ??= mesh.numSplats;
  say(`${name}: ${places.length ? `${places[place].name}, ` : ""}${mesh.numSplats.toLocaleString()} splats${note}`);
  const mine = current;
  quality.pick(new THREE.Vector3(0, EYE_HEIGHT, 0)).then((picked) => { if (picked) mine.wantsPicture = true; }).catch((e) => {
    console.error("background quality", e);
    if (current === mine) say(`${said.message}. Background quality isn't available for it.`);
  });
}

const optionsNow = () => ({
  place: { index: current.place, name: current.places[current.place]?.name },
  seat: { index: seat, name: seats[seat].name },
  look: ambience.look.id, mist: ambience.mist.id, fireflies: ambience.firefliesOn, sound: sound.on,
});

// Go to another place of the open scene, in the dark, with everything else as it was.
async function travel(to) {
  if (!current || loading || travelling || to === current.place) return;
  const { entry, places } = current;
  const place = { index: to, name: places[to].name };
  travelling = true;
  try {
    await ways.fade(true, place.name);
    if (loading || current?.entry !== entry) return; // another scene was chosen meanwhile
    ways.reach(0);
    const arrived = await switchTo(entry, { ...optionsNow(), place, seat: null });
    ways.reach(2);
    if (arrived) {
      remember(entry.name, { place, seat: { index: seat, name: seats[seat].name } });
    }
    // Come back when the splats are sorted for the new seat, or the first look is full of holes.
    const late = performance.now() + 6000;
    while (current && performance.now() < late && (needsSeat || !canTakePicture(current.spark, current.mesh, seats[seat]))) {
      await new Promise((done) => setTimeout(done, 30));
    }
    if (arrived) ways.reach(3);
  } finally {
    travelling = false;
    ways.fade(false);
  }
}

// The only way scenes are opened. One at a time; gives whether the scene opened.
async function switchTo(entry, options = recall(entry.name), keepAddress = false) {
  if (loading) return false;
  loading = entry;
  const before = current && { entry: current.entry, options: optionsNow() };
  let opened = false;
  try {
    await open(entry, options);
    opened = true;
    try { localStorage.setItem("splat-viewer-last", entry.name); } catch { /* it opens another one next time */ }
    // A link's options stay in the address until another scene is chosen.
    if (!keepAddress) history.replaceState(null, "", linkTo(entry.name));
  } catch (e) {
    console.error(e);
    let message = e.message;
    if (!current && before && (before.entry !== entry || travelling)) {
      try {
        await open(before.entry, before.options);
        message += ` Went back to ${travelling ? before.options.place.name : before.entry.name}.`;
      } catch (again) {
        console.error(again);
        message += ` ${before.entry.name} didn't open again either. Choose another scene.`;
      }
    }
    if (!current) showCredit();
    say(message);
  }
  loading = null;
  document.getElementById("buttons").hidden = !current;
  showButtons();
  refresh();
  if (opened && menu.isOpen) menu.close();
  if (!opened && !menu.isOpen && renderer.xr.isPresenting) menu.open(camera); // to show what went wrong
  updates.use();
  return opened;
}

function makePicture(from) {
  const { entry, spark, mesh } = from;
  if (!entry.described) return; // it may have one already
  from.wantsPicture = false;
  if (entry.picture) return;
  // Outside the VR frame, which is also where Spark draws to its own textures.
  setTimeout(async () => {
    if (current !== from) return;
    if (needsSeat || travelling || ways.dark > 0 || ambience.fading || !canTakePicture(spark, mesh, seats[seat])) { from.wantsPicture = true; return; }
    try {
      menu.panel.visible = menu.beam.visible = false;
      virtualHands.hide(); // until the next frame
      ways.group.visible = ways.beam.visible = false; // as well
      const taken = takePicture(renderer, scene, spark, seats[seat]); // draws before it first waits
      menu.panel.visible = true;
      await savePicture(entry, await taken);
      refresh();
    } catch (e) { console.warn("picture", e); } // the scene works without one
  }, 1);
}

// `quick` leaves out scenes that would have to be read first.
async function describeAll(quick = false) {
  for (const entry of entries) {
    if (entry.described) continue;
    try {
      entry.described = await describe(entry, quick);
    } catch (e) {
      console.warn(entry.name, e);
      entry.described = true; // trying again wouldn't help
    }
    if (entry.described) refresh();
  }
}

// What a link asks for wins over what the scene remembers.
function linkOptions() {
  const options = {};
  if (params.has("place")) { options.place = params.get("place"); options.seat = null; }
  if (params.has("seat")) options.seat = params.get("seat");
  if (params.has("light")) { // a look's id, or "evening" from before there were looks
    options.look = params.get("light");
    options.evening = options.look === "evening";
  }
  if (params.has("mist")) options.mist = params.get("mist");
  if (params.has("fireflies")) options.fireflies = params.get("fireflies") !== "off";
  if (params.has("sound")) options.sound = params.get("sound") !== "off";
  return options;
}

async function start() {
  entries = await listScenes();
  refresh();
  if (!entries.length) { statusEl.textContent = "No scenes yet. Add a scene file to begin."; return; }
  const suffix = onHeadset ? "_quest" : "_pc";
  let last;
  try { last = localStorage.getItem("splat-viewer-last"); } catch { /* storage is blocked */ }
  const wanted = params.get("scene");
  const entry = wanted !== null ? entries.find((e) => e.name === wanted)
    : entries.find((e) => e.name === last) ?? entries.find((e) => e.name.includes(suffix)) ?? entries[0];
  if (params.get("quality") === "background") act("quality");
  await describeAll(true);
  if (entry) await switchTo(entry, { ...recall(entry.name), ...linkOptions() }, true);
  else say(`Scene "${wanted}" isn't here. Choose another, or add its file.`);
  await describeAll();
}

// For tuning from the console.
window.viewer = {
  renderer, scene, camera, rig, quality, sound, menu, virtualHands, ways, travel,
  get spark() { return current?.spark; },
  get mesh() { return current?.mesh; },
  get ambience() { return ambience; },
};

// The hosted viewer keeps a copy of itself, so it opens with no network or PC.
async function keepOffline() {
  if (!document.documentElement.hasAttribute("data-standalone")) return;
  const el = document.getElementById("offline");
  if (!navigator.serviceWorker) { el.textContent = "This browser can't keep the viewer for offline use."; return; }
  // A newer copy takes over in the background; this page keeps running the one it opened with.
  let updating = Boolean(navigator.serviceWorker.controller); // the first copy ever isn't an update
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (updating) {
      document.getElementById("update").textContent = "Update downloaded. The page reloads to use it.";
      updates.ready = true;
      menu.changed();
      updates.use();
    }
    updating = true;
  });
  try {
    const copy = await navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" });
    // A headset keeps the page open for days, so opening it isn't often enough to look for updates.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") copy.update().catch(() => {}); // there may be no network
    });
    await navigator.serviceWorker.ready;
    el.textContent = "Ready to use offline";
  } catch (e) {
    console.error("offline copy", e);
    el.textContent = "Offline copy could not be saved";
  }
}

start().catch((e) => { console.error(e); statusEl.textContent = e.message; }).finally(keepOffline);
if (navigator.xr) (window.requestIdleCallback ?? setTimeout)(() => virtualHands.prepare());
