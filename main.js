import * as THREE from "three";
import { SparkControls, SparkRenderer, SparkXr, SplatMesh } from "@sparkjsdev/spark";
import { Ambience, Buttons, Sound, sitAt } from "./ambience.js";
import { openFromServer, openSaved, removeScene, savedScenes, saveScene, serverScenes } from "./library.js";
import { Quality } from "./quality.js";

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
    const session = await requestSession.apply(this, args);
    session.addEventListener("visibilitychange", (e) => {
      e.stopImmediatePropagation();
      quality.setWindowOpen(session.visibilityState !== "visible");
      xr.lastControllersUpdate = 0; // do not count the pause as walking time
    });
    return session;
  };
}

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
const spark = new SparkRenderer({ renderer, maxStdDev: stdDev, lodCleanupTimeoutMs: Infinity });
scene.add(spark);
// Tested on a Quest 3: 350,000 splats in the background tore when the head moved, at 70% and at
// full resolution. 200,000 at full resolution was clean, with and without a window open.
const quality = new Quality(spark, {
  stdDev,
  background: { stdDev: Math.min(stdDev, 1.8), viewScale: Number(params.get("bgres")) || 1, splats: Number(params.get("bgsplats")) || 200000 },
});

const controls = new SparkControls({ canvas: renderer.domElement });
const xr = new SparkXr({
  renderer,
  mode: "vr",
  button: true,
  referenceSpaceType: "local-floor",
  fixedFoveation: Number(params.get("fov") ?? (onHeadset ? 1 : 0)), // 1 = coarsest edges, 0 = even
  frameBufferScaleFactor: Number(params.get("res")) || 1,
  // Left stick walks, right stick turns, left trigger and grip go up and down.
  controllers: { moveSpeed: 1.5, rotateSpeed: 1.5, moveDirection: true },
  // Support is checked once, when the page loads.
  onReady: (supported) => {
    document.getElementById("vr").textContent = supported
      ? "VR is ready"
      : "VR not available. Connect the headset, then reload this page.";
  },
  onEnterXr: () => { camera.position.set(0, 0, 0); frames = 0; vrStart = performance.now(); needsSeat = true; },
  onExitXr: () => {
    quality.reset();
    const seconds = (performance.now() - vrStart) / 1000;
    fpsEl.textContent = `Last VR session: ${(frames / seconds).toFixed(0)} fps average`;
    camera.position.set(0, EYE_HEIGHT, 0);
    camera.quaternion.identity();
    sitAt(rig, camera, seats[seat]);
  },
});

let frames = 0;
let vrStart = 0;
let lastFps = performance.now();
let lastFrame = performance.now();

let seats = [{ name: "Start", position: [0, 0, 0], facing: 0 }];
let seat = 0;
let needsSeat = false;
let ambience;
let sound = new Sound();
const buttons = new Buttons();

const actions = {
  seat() { seat = (seat + 1) % seats.length; needsSeat = true; },
  evening() {
    if (!ambience) return;
    ambience.setEvening(!ambience.evening);
    sound.set(ambience.evening ? "evening" : "day");
  },
  quality() { quality.setBackground(!quality.background); },
  sound() { sound.set(sound.mode, !sound.on); sound.unlock(); },
};
const byButton = { A: "seat", B: "evening", X: "sound", Y: "quality" };
const byKey = { KeyC: "seat", KeyN: "evening", KeyM: "sound", KeyB: "quality" };

function act(name) {
  actions[name]();
  document.getElementById("b-seat").textContent = `Seat: ${seats[seat].name}`;
  document.getElementById("b-evening").textContent = ambience?.evening ? "Evening" : "Day";
  document.getElementById("b-quality").textContent = quality.background ? "Background quality" : "Immersive quality";
  document.getElementById("b-sound").textContent = sound.on ? "Sound on" : "Sound off";
}
for (const name of Object.keys(actions)) {
  document.getElementById(`b-${name}`).addEventListener("click", () => act(name));
}
addEventListener("keydown", (e) => { if (!e.repeat && byKey[e.code]) act(byKey[e.code]); });
addEventListener("click", () => sound.unlock());

renderer.setAnimationLoop((_time, xrFrame) => {
  frames++;
  const tick = performance.now();
  ambience?.update((tick - lastFrame) / 1000);
  lastFrame = tick;
  if (renderer.xr.isPresenting) {
    for (const b of buttons.pressed(renderer.xr.getSession())) if (byButton[b]) act(byButton[b]);
    // The head position is known only once the headset has reported it.
    if (needsSeat && xrFrame?.getViewerPose(renderer.xr.getReferenceSpace())) {
      if (camera.position.y !== 0) { sitAt(rig, camera, seats[seat]); needsSeat = false; }
    }
    xr.updateControllers(camera);
    quality.scaleViews(xrFrame, renderer.xr.getReferenceSpace());
  } else {
    if (needsSeat) {
      camera.position.set(0, EYE_HEIGHT, 0);
      camera.quaternion.identity();
      sitAt(rig, camera, seats[seat]);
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
  // Not renderer.xr.getCamera(): until render() runs, that still holds the head's place in the
  // room, without the seat. This one is a frame behind, which is close enough.
  quality.hold(camera, ambience?.fading);
  renderer.render(scene, camera);
});

addEventListener("resize", () => {
  if (renderer.xr.isPresenting) return;
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

function showScenes(server, saved) {
  const link = (name) => {
    const a = document.createElement("a");
    const next = new URLSearchParams(params); // keep any tuning options
    next.set("scene", name);
    a.href = `?${next}`;
    a.textContent = name;
    return a;
  };
  const rows = saved.map((name) => {
    const row = document.createElement("div");
    const remove = document.createElement("button");
    remove.textContent = "Remove";
    remove.addEventListener("click", async () => {
      if (!confirm(`Remove "${name}" from this browser? You can add it again from its file.`)) return;
      await removeScene(name);
      location.reload();
    });
    row.append(link(name), remove);
    return row;
  });
  document.getElementById("scenes").replaceChildren(...server.map(link), ...rows);
}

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
  try {
    const next = new URLSearchParams(params);
    next.set("scene", await saveScene(file));
    location.search = next;
    if (`?${next}` === location.search) location.reload(); // replaced the open scene
  } catch (e) {
    console.error(e);
    statusEl.textContent = e.message;
  }
});

async function start() {
  const [server, saved] = await Promise.all([serverScenes(), savedScenes()]);
  const scenes = [...server, ...saved];
  showScenes(server, saved);
  if (!scenes.length) { statusEl.textContent = "No scenes yet. Add a scene file to begin."; return; }
  const suffix = onHeadset ? "_quest" : "_pc";
  const last = localStorage.getItem("splat-viewer-last");
  const name = params.get("scene") ?? scenes.find((s) => s === last) ?? scenes.find((s) => s.includes(suffix)) ?? scenes[0];
  if (!scenes.includes(name)) throw new Error(`Scene "${name}" isn't here. Choose another, or add its file.`);
  statusEl.textContent = `Loading ${name}…`;
  const source = await (server.includes(name) ? openFromServer(name) : openSaved(name));
  showCredit(source.credit);
  const mesh = new SplatMesh({
    ...source.splat,
    onProgress: (e) => {
      if (e.lengthComputable) statusEl.textContent = `Loading ${name}: ${Math.round((100 * e.loaded) / e.total)}%`;
    },
  });
  let note = "";
  if (source.placement) {
    const p = source.placement;
    mesh.quaternion.fromArray(p.quaternion);
    mesh.scale.setScalar(p.scale);
    mesh.position.fromArray(p.position);
    if (!p.measured) note = " (scale is a guess)";
  }
  const { settings } = source;
  if (settings.seats?.length) seats = settings.seats;
  sound = new Sound(settings.sounds, source.sound);
  ambience = new Ambience(scene, mesh, settings);
  document.getElementById("b-seat").textContent = `Seat: ${seats[0].name}`;
  document.getElementById("buttons").hidden = false;
  scene.add(mesh);
  await mesh.initialized;
  localStorage.setItem("splat-viewer-last", name);
  const count = mesh.splats?.getNumSplats() ?? mesh.packedSplats?.numSplats ?? 0;
  statusEl.textContent = `${name}: ${count.toLocaleString()} splats${note}`;
  window.viewer = { spark, renderer, scene, camera, rig, mesh, quality, sound }; // for tuning from the console
  if (params.get("quality") === "background") act("quality");
  await quality.prepare(mesh, new THREE.Vector3(0, EYE_HEIGHT, 0));
}

// The hosted viewer keeps a copy of itself, so it opens with no network or PC.
async function keepOffline() {
  if (!document.documentElement.hasAttribute("data-standalone")) return;
  const el = document.getElementById("offline");
  if (!navigator.serviceWorker) { el.textContent = "This browser can't keep the viewer for offline use."; return; }
  try {
    await navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" });
    await navigator.serviceWorker.ready;
    el.textContent = "Ready to use offline";
  } catch (e) {
    console.error("offline copy", e);
    el.textContent = "Offline copy could not be saved";
  }
}

start().catch((e) => { console.error(e); statusEl.textContent = e.message; }).finally(keepOffline);
