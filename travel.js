// Travel between the places of one scene file. Each other place has a marker near the seat, in the
// direction where it really is. Point at one and pull the right trigger, or pinch. The view goes dark
// while the next place loads, because only one fits in the headset's memory at a time.
import * as THREE from "three";
import { isHand } from "./hands.js";

const AWAY = 2.2; // metres from the seat to its markers
const HEIGHT = 0.95; // metres above the ground: below the eyes, so they don't cover the view
const APART = THREE.MathUtils.degToRad(20); // at least this between two markers, or their names would overlap
const HIT = THREE.MathUtils.degToRad(6); // how close to a marker counts as pointing at it
const HINT = THREE.MathUtils.degToRad(20); // and how close shows its name
const NAMES_FOR = 8; // seconds that the names show after sitting down
const FADE = 0.35; // seconds
const LABEL = { w: 512, h: 112, metres: 0.5 };
const BLUE = 0x9fd0ff;
const SOFT = 0.75; // opacity of a marker that isn't pointed at

function label(words, box = true) {
  const canvas = document.createElement("canvas");
  canvas.width = LABEL.w;
  canvas.height = LABEL.h;
  const g = canvas.getContext("2d");
  let size = 52;
  do g.font = `600 ${size}px system-ui, sans-serif`; while (g.measureText(words).width > LABEL.w - 60 && --size > 20);
  const wide = Math.min(LABEL.w, g.measureText(words).width + 60);
  if (box) {
    g.fillStyle = "#1b2026d9";
    g.beginPath();
    g.roundRect((LABEL.w - wide) / 2, 8, wide, LABEL.h - 16, 40);
    g.fill();
  }
  g.fillStyle = "#eef1f4";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(words, LABEL.w / 2, LABEL.h / 2 + 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// Splats leave no depth to hide things with, so everything here is drawn on top of them.
function part(geometry, order, options) {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
    transparent: true, depthTest: false, depthWrite: false, toneMapped: false, ...options,
  }));
  mesh.renderOrder = order;
  mesh.frustumCulled = false;
  return mesh;
}

function drop(mesh) {
  for (const child of [...mesh.children]) drop(child);
  mesh.removeFromParent();
  mesh.geometry.dispose();
  mesh.material.map?.dispose();
  mesh.material.dispose();
}

// Push angles apart until none are closer than APART, moving each as little as possible.
export function spread(angles) {
  const out = [...angles];
  const gap = Math.min(APART, (2 * Math.PI) / out.length);
  for (let round = 0; round < 60; round++) {
    let moved = false;
    for (let a = 0; a < out.length; a++) for (let b = a + 1; b < out.length; b++) {
      const between = Math.atan2(Math.sin(out[b] - out[a]), Math.cos(out[b] - out[a]));
      const short = gap - Math.abs(between);
      if (short < 1e-3) continue;
      const way = between < 0 ? -1 : 1;
      out[a] -= (way * short) / 2;
      out[b] += (way * short) / 2;
      moved = true;
    }
    if (!moved) break;
  }
  return out;
}

export class Travel {
  constructor(scene, rig, camera, hands, onGo) {
    this.rig = rig;
    this.camera = camera;
    this.hands = hands;
    this.onGo = onGo; // gets the number of the place that was chosen
    this.markers = []; // { to, spot, name, position }
    this.group = new THREE.Group();
    scene.add(this.group);
    this.beam = part(new THREE.BoxGeometry(0.003, 0.003, 1).translate(0, 0, -0.5), 903, { color: BLUE, opacity: 0.7 });
    this.beam.visible = false;
    rig.add(this.beam);
    this.held = true; // whether the trigger was down last time
    this.began = null;
    this.pinch = null; // a pinch that began on a marker: { side, to }
    this.shown = 0; // seconds since the viewer sat down

    this.dark = 0;
    this.wanted = 0;
    this.waiting = []; // told when the fade has finished
    // Covers each eye's whole view, wherever the head is.
    this.cover = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      uniforms: { dark: { value: 0 } },
      vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader: "uniform float dark; void main() { gl_FragColor = vec4(0.0, 0.0, 0.0, dark); }",
      transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
    }));
    this.cover.renderOrder = 950; // after the markers, before the menu
    this.cover.frustumCulled = false;
    this.cover.visible = false;
    scene.add(this.cover);
  }

  // The places that can be reached from the open one: [{ to, name, position }], or none.
  use(markers) {
    this.clear();
    this.markers = markers.map(({ to, name, position }) => {
      const spot = part(new THREE.RingGeometry(0.028, 0.045, 32), 901, { color: BLUE, opacity: SOFT });
      spot.add(part(new THREE.RingGeometry(0.022, 0.051, 32), 900, { color: 0x10151a, opacity: 0.45 })); // so it shows on a bright scene
      const words = part(new THREE.PlaneGeometry(LABEL.metres, (LABEL.metres * LABEL.h) / LABEL.w).translate(0, 0.11, 0), 902, { map: label(name) });
      this.group.add(spot, words);
      return { to, position, spot, name: words };
    });
  }

  clear() {
    for (const { spot, name } of this.markers) { drop(spot); drop(name); }
    this.markers = [];
    this.pinch = null;
    this.beam.visible = false;
  }

  // Put the markers around the seat that is in use.
  around({ position: [x, y, z] }) {
    const angles = spread(this.markers.map(({ position: p }) => Math.atan2(p[0] - x, p[2] - z)));
    this.markers.forEach(({ spot, name }, i) => {
      spot.position.set(x + AWAY * Math.sin(angles[i]), y + HEIGHT, z + AWAY * Math.cos(angles[i]));
      name.position.copy(spot.position);
    });
    this.shown = 0;
  }

  // Go dark and say where to, or come back. Resolves when done.
  fade(dark, name) {
    this.wanted = dark ? 1 : 0;
    if (dark) {
      if (this.note) drop(this.note);
      this.note = part(new THREE.PlaneGeometry(0.8, (0.8 * LABEL.h) / LABEL.w), 951, { map: label(`${name}…`, false), opacity: 0 });
      this.note.position.set(0, -0.05, -1.6);
      this.camera.add(this.note);
    }
    return new Promise((done) => this.waiting.push(done));
  }

  stepFade(dt) {
    const step = Math.min(dt, 0.05) / FADE;
    this.dark += Math.max(-step, Math.min(step, this.wanted - this.dark));
    this.cover.visible = this.dark > 0;
    this.cover.material.uniforms.dark.value = this.dark;
    if (this.note) {
      this.note.material.opacity = this.dark;
      if (this.dark === 0) { drop(this.note); this.note = null; }
    }
    if (this.dark === this.wanted) for (const done of this.waiting.splice(0)) done();
  }

  // The marker nearest to where a ray points, and how far off it is. The ray is in the scene.
  nearest(ray) {
    let best = null;
    for (const marker of this.markers) {
      const to = marker.spot.position.clone().sub(ray.origin);
      const off = to.angleTo(ray.direction);
      if (!best || off < best.off) best = { marker, off, far: to.length() };
    }
    return best;
  }

  // Call every frame. `allowed` is false while the menu is open or a scene is opening, and `hidden` is
  // true while a flat window has focus.
  update(dt, eye, { frame, space, session, allowed, hidden }) {
    this.stepFade(dt);
    this.shown += dt;
    this.group.visible = !hidden;
    this.beam.visible = false;
    const rays = session ? this.rays(frame, space, session) : [];
    const trigger = [...session?.inputSources ?? []].find((s) => s.handedness === "right" && s.gamepad && !isHand(s))
      ?.gamepad.buttons[0]?.pressed ?? false;
    const pulled = trigger && !this.held;
    this.held = trigger;
    const { pinching } = this.hands;
    const began = this.began; // the hand that was pinching last time
    this.began = pinching.size ? [...pinching][0] : null;
    if (!this.markers.length) return;

    const near = new Map(); // marker -> how close something points to it
    let aimed = null, go = null;
    if (allowed && !hidden) for (const { side, hand, matrix, ray } of rays) {
      const at = this.nearest(ray);
      near.set(at.marker, Math.min(at.off, near.get(at.marker) ?? Infinity));
      if (at.off > HIT) continue;
      if (!aimed || at.off < aimed.off) aimed = { ...at, matrix };
      if (!hand) { if (pulled) go = at.marker.to; continue; }
      // By hand it's the end of the pinch that chooses, because both hands pinching opens the menu.
      if (pinching.has(side)) {
        // A pinch that began elsewhere and was dragged onto a marker doesn't count.
        if (began !== side && !this.pinch) this.pinch = { side, to: at.marker.to };
      } else if (this.pinch?.side === side && this.pinch.to === at.marker.to) go = at.marker.to;
    }
    if (!allowed || hidden || pinching.size > 1) this.pinch = null;
    else if (this.pinch && !pinching.has(this.pinch.side)) this.pinch = null;

    if (aimed) {
      this.beam.visible = true;
      aimed.matrix.decompose(this.beam.position, this.beam.quaternion, new THREE.Vector3());
      this.beam.scale.z = aimed.far;
    }
    for (const marker of this.markers) {
      const { spot, name } = marker;
      const on = marker === aimed?.marker;
      spot.rotation.y = name.rotation.y = Math.atan2(eye.x - spot.position.x, eye.z - spot.position.z);
      spot.material.opacity = on ? 1 : SOFT;
      spot.scale.setScalar(on ? 1.4 : 1);
      const wanted = on || !session || this.shown < NAMES_FOR || (near.get(marker) ?? Infinity) < HINT ? 1 : 0;
      const step = Math.min(dt, 0.1) * 4;
      name.material.opacity += Math.max(-step, Math.min(step, wanted - name.material.opacity));
      name.visible = name.material.opacity > 0;
    }
    if (go !== null) { this.pinch = null; this.onGo(go); }
  }

  // Where the right controller, or each hand, points.
  rays(frame, space, session) {
    const rays = [];
    this.rig.updateMatrixWorld();
    for (const s of session.inputSources) {
      const hand = isHand(s);
      if (!hand && !(s.handedness === "right" && s.gamepad)) continue;
      const pose = frame?.getPose(s.targetRaySpace, space);
      if (!pose || !this.markers.length) continue;
      const matrix = new THREE.Matrix4().fromArray(pose.transform.matrix);
      const ray = new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1)).applyMatrix4(matrix).applyMatrix4(this.rig.matrixWorld);
      rays.push({ side: s.handedness, hand, matrix, ray });
    }
    return rays;
  }

  // For the page: a click at x, y, each from -1 to 1.
  click(x, y) {
    const caster = new THREE.Raycaster();
    caster.setFromCamera(new THREE.Vector2(x, y), this.camera);
    const at = this.markers.length ? this.nearest(caster.ray) : null;
    if (at && at.off < HIT) this.onGo(at.marker.to);
  }
}
