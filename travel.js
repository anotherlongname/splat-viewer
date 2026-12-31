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
const LABEL = { w: 1024, h: 224, metres: 0.6 };
const BLUE = 0x9fd0ff;
const SOFT = 0.75; // opacity of a marker that isn't pointed at
const BAR = { long: 0.5, thick: 0.014 }; // metres
// How long each step of a journey takes, in seconds: reading, unpacking, sorting. After the first
// journey the device's own times are used.
const TIMES = "splat-viewer-journey";
const GUESS = [0.2, 1.5, 0.5];

function label(words, box = true) {
  const canvas = document.createElement("canvas");
  canvas.width = LABEL.w;
  canvas.height = LABEL.h;
  const g = canvas.getContext("2d");
  let size = 104;
  do g.font = `600 ${size}px system-ui, sans-serif`; while (g.measureText(words).width > LABEL.w - 120 && --size > 40);
  const wide = Math.min(LABEL.w, g.measureText(words).width + 120);
  if (box) {
    g.fillStyle = "#1b2026d9";
    g.beginPath();
    g.roundRect((LABEL.w - wide) / 2, 16, wide, LABEL.h - 32, 80);
    g.fill();
  }
  g.fillStyle = "#eef1f4";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(words, LABEL.w / 2, LABEL.h / 2 + 4);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

// The picture has no antialiasing, which would cost too much with splats. So these shaders soften
// their own edges, over the width of one pixel. That costs next to nothing.
const PLANE = "varying vec2 at; void main() { at = uv - 0.5; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }";
const EDGE = "float inside(float d, float px) { return clamp(0.5 + d / px, 0.0, 1.0); }\n"; // d: how far inside the edge
const RING = 0.056; // metres from the middle of a marker to the edge of its plane

const ringShader = {
  uniforms: { color: { value: new THREE.Color(BLUE) } },
  vertexShader: PLANE,
  fragmentShader: `${EDGE}
    uniform vec3 color; uniform float opacity; varying vec2 at;
    void main() {
      float r = length(at) * ${2 * RING}, px = max(fwidth(r), 1e-5);
      float blue = inside(r - 0.028, px) * inside(0.045 - r, px) * opacity;
      float dark = inside(r - 0.022, px) * inside(0.051 - r, px) * 0.45; // so it shows on a bright scene
      float a = blue + dark * (1.0 - blue);
      if (a <= 0.0) discard;
      gl_FragColor = vec4(mix(vec3(0.007), color, blue / a), a);
      #include <colorspace_fragment>
    }`,
};

// The bias picks a sharper copy of the words than the graphics chip would.
const wordShader = (map) => ({
  uniforms: { map: { value: map } },
  vertexShader: PLANE,
  fragmentShader: `
    uniform sampler2D map; uniform float opacity; varying vec2 at;
    void main() {
      gl_FragColor = texture2D(map, at + 0.5, -0.75);
      gl_FragColor.a *= opacity;
      #include <colorspace_fragment>
    }`,
});

// A strip from the hand to 1 m ahead, turned to face each eye.
const beamShader = {
  uniforms: { color: { value: new THREE.Color(BLUE) } },
  side: THREE.DoubleSide,
  vertexShader: `
    varying float across;
    void main() {
      vec3 a = (modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz, b = (modelViewMatrix * vec4(0.0, 0.0, -1.0, 1.0)).xyz;
      vec3 p = mix(a, b, position.y + 0.5);
      across = position.x * 0.015;
      gl_Position = projectionMatrix * vec4(p + normalize(cross(b - a, p)) * across, 1.0);
    }`,
  fragmentShader: `${EDGE}
    uniform vec3 color; uniform float opacity; varying float across;
    void main() {
      gl_FragColor = vec4(color, opacity * inside(0.0015 - abs(across), max(fwidth(across), 1e-5)));
      #include <colorspace_fragment>
    }`,
};

const barShader = {
  uniforms: { color: { value: new THREE.Color(BLUE) }, done: { value: 0 } },
  vertexShader: PLANE,
  fragmentShader: `${EDGE}
    uniform vec3 color; uniform float opacity, done; varying vec2 at;
    void main() {
      vec2 p = at * vec2(${BAR.long + 0.02}, ${BAR.thick + 0.02});
      float px = max(fwidth(p.y), 1e-5), end = ${BAR.thick / 2};
      float d = end - length(vec2(max(abs(p.x) - ${BAR.long / 2} + end, 0.0), p.y));
      float full = done > 0.0 ? inside((done - 0.5) * ${BAR.long} - p.x, px) : 0.0;
      gl_FragColor = vec4(mix(vec3(0.05), color, full), opacity * inside(d, px));
      #include <colorspace_fragment>
    }`,
};

// Splats leave no depth to hide things with, so everything here is drawn on top of them.
function part(geometry, order, shader, opacity) {
  const mesh = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
    transparent: true, depthTest: false, depthWrite: false, toneMapped: false, ...shader,
    uniforms: { ...shader.uniforms, opacity: { value: opacity } }, // the rest are shared by every mesh
  }));
  mesh.renderOrder = order;
  mesh.frustumCulled = false;
  return mesh;
}
const setOpacity = (mesh, opacity) => { mesh.material.uniforms.opacity.value = opacity; };
const opacityOf = (mesh) => mesh.material.uniforms.opacity.value;

function drop(mesh) {
  for (const child of [...mesh.children]) drop(child);
  mesh.removeFromParent();
  mesh.geometry.dispose();
  mesh.material.uniforms.map?.value.dispose();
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
    this.beam = part(new THREE.PlaneGeometry(1, 1), 903, beamShader, 0.7);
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
      const spot = part(new THREE.PlaneGeometry(2 * RING, 2 * RING), 901, ringShader, SOFT);
      const words = part(new THREE.PlaneGeometry(LABEL.metres, (LABEL.metres * LABEL.h) / LABEL.w).translate(0, 0.145, 0), 902, wordShader(label(name)), 1);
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
      this.note = part(new THREE.PlaneGeometry(0.8, (0.8 * LABEL.h) / LABEL.w), 951, wordShader(label(`${name}…`, false)), 0);
      this.note.position.set(0, -0.05, -1.6);
      this.bar = part(new THREE.PlaneGeometry(BAR.long + 0.02, BAR.thick + 0.02), 952, barShader, 0);
      this.bar.position.y = -0.12;
      this.note.add(this.bar);
      this.camera.add(this.note);
      this.begin();
    }
    return new Promise((done) => this.waiting.push(done));
  }

  // The bar under the name. Nothing says how far unpacking or sorting has got, so within a step it
  // moves at the pace of the last journey, and slows down rather than claim a step that isn't done.
  begin() {
    let times;
    try { times = JSON.parse(localStorage.getItem(TIMES)); } catch { /* the guess will do */ }
    if (!(Array.isArray(times) && times.length === GUESS.length && times.every((t) => t > 0 && t < 60))) times = GUESS;
    this.trip = { times, took: [], step: -1, since: 0, done: 0 };
    this.bar.material.uniforms.done.value = 0;
  }

  // The journey has reached a step: 0 reading, 1 unpacking, 2 sorting, 3 there.
  reach(step) {
    const { trip } = this;
    if (!trip || step <= trip.step) return; // going back to the old place after a failure
    const now = performance.now();
    if (trip.step >= 0) trip.took.push((now - trip.since) / 1000);
    trip.step = step;
    trip.since = now;
    if (step < GUESS.length || trip.took.length < GUESS.length) return;
    try { localStorage.setItem(TIMES, JSON.stringify(trip.took.map((t) => Math.max(0.01, t)))); } catch { /* the guess will do */ }
  }

  stepBar(dt) {
    const { times, step, since } = this.trip;
    if (step < 0) return;
    const all = times.reduce((a, b) => a + b);
    let wanted = 1;
    if (step < times.length) {
      const x = (performance.now() - since) / 1000 / times[step];
      const share = x < 0.8 ? x : 1 - 0.2 * Math.exp(-(x - 0.8) / 0.2);
      wanted = (times.slice(0, step).reduce((a, b) => a + b, 0) + share * times[step]) / all;
    }
    // Catch up smoothly, and never go back.
    this.trip.done += Math.max(0, wanted - this.trip.done) * Math.min(1, Math.min(dt, 0.1) * 15);
    this.bar.material.uniforms.done.value = this.trip.done;
  }

  stepFade(dt) {
    const step = Math.min(dt, 0.05) / FADE;
    this.dark += Math.max(-step, Math.min(step, this.wanted - this.dark));
    this.cover.visible = this.dark > 0;
    this.cover.material.uniforms.dark.value = this.dark;
    if (this.note) {
      setOpacity(this.note, this.dark);
      setOpacity(this.bar, this.dark);
      this.stepBar(dt);
      if (this.dark === 0) { drop(this.note); this.note = this.bar = this.trip = null; }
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
      setOpacity(spot, on ? 1 : SOFT);
      spot.scale.setScalar(on ? 1.4 : 1);
      const wanted = on || !session || this.shown < NAMES_FOR || (near.get(marker) ?? Infinity) < HINT ? 1 : 0;
      const step = Math.min(dt, 0.1) * 4;
      setOpacity(name, opacityOf(name) + Math.max(-step, Math.min(step, wanted - opacityOf(name))));
      name.visible = opacityOf(name) > 0;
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
