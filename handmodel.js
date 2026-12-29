// Virtual hands that follow the tracked fingers. The shape is worked out here, once: rounded bones
// melted into one smooth skin. Each frame it is bent to where the headset says the joints are, using
// only their positions, so it takes on the size of the wearer's own hand.
import * as THREE from "three";

// A flat right hand, palm down, fingers ahead, in metres: [x, y, z, thickness].
const WRIST = [0, 0, 0, 0.0165];
const FINGERS = {
  thumb: [[-0.022, -0.01, -0.024, 0.0138], [-0.045, -0.018, -0.056, 0.0127], [-0.062, -0.02, -0.086, 0.0113], [-0.074, -0.021, -0.11, 0.0088]],
  index: [[-0.026, 0, -0.096, 0.0112], [-0.031, 0, -0.135, 0.0099], [-0.034, 0, -0.16, 0.009], [-0.036, 0, -0.181, 0.0075]],
  middle: [[-0.003, 0.002, -0.1, 0.0114], [-0.003, 0.002, -0.144, 0.0101], [-0.003, 0.002, -0.172, 0.0092], [-0.003, 0.002, -0.194, 0.0077]],
  ring: [[0.018, 0, -0.094, 0.0108], [0.022, 0, -0.134, 0.0095], [0.025, 0, -0.16, 0.0087], [0.027, 0, -0.182, 0.0073]],
  pinky: [[0.036, -0.004, -0.083, 0.0098], [0.044, -0.004, -0.114, 0.0084], [0.049, -0.004, -0.133, 0.0077], [0.053, -0.004, -0.153, 0.0065]],
};
// The palm and the start of the forearm, as lines from one [x, y, z, thickness] to another.
const PALM = [
  [[-0.012, -0.001, 0.07, 0.0175], [-0.01, 0, 0, 0.0155]], [[0.012, -0.001, 0.07, 0.0175], [0.01, 0, 0, 0.0155]], // forearm
  [[-0.012, 0, 0, 0.0145], FINGERS.index[0]], [[-0.004, 0.001, 0, 0.0145], FINGERS.middle[0]],
  [[0.005, 0.001, 0, 0.0145], FINGERS.ring[0]], [[0.012, -0.001, 0, 0.014], FINGERS.pinky[0]],
  [[-0.01, -0.004, -0.004, 0.0135], FINGERS.thumb[0]],
  [[-0.016, -0.009, -0.024, 0.0125], [-0.03, -0.009, -0.052, 0.0125]], // the pad below the thumb
  [[0.016, -0.008, -0.02, 0.0115], [0.029, -0.006, -0.058, 0.0105]], // and the one across from it
];
const PARTS = ["phalanx-proximal", "phalanx-intermediate", "phalanx-distal", "tip"];
const THUMB_PARTS = ["metacarpal", "phalanx-proximal", "phalanx-distal", "tip"];
const NAMES = Object.keys(FINGERS);
const JOINTS = ["wrist", ...NAMES.flatMap((f) => (f === "thumb" ? THUMB_PARTS.map((p) => `thumb-${p}`) : PARTS.map((p) => `${f}-finger-${p}`)))];
const KNUCKLE = { index: 5, middle: 9, pinky: 17 }; // places in JOINTS
// Bone b runs from joint FROM[b] to joint b + 1. Four to a finger, the first one from the wrist.
const BONES = 20;
const FROM = Array.from({ length: BONES }, (_, b) => (b % 4 ? b : 0));
const GRID = 0.0036; // metres between the points the shape is worked out from

const AHEAD = new THREE.Vector3(0, 0, -1);
const flat = [WRIST, ...Object.values(FINGERS).flat()];
const rest = flat.map(([x, y, z]) => new THREE.Vector3(x, y, z));

const melt = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; };

// Distance from a point to bone b's middle line. Leaves how thick the bone is there in `thick`.
let thick = 0;
const line = (a, end) => {
  const d = end.map((v, i) => v - a[i]);
  return [...a, ...d, d[0] ** 2 + d[1] ** 2 + d[2] ** 2];
};
const LINES = FROM.map((from, b) => line(flat[from], flat[b + 1]));
const PALM_LINES = PALM.map(([a, end]) => line(a, end));
function toBone(x, y, z, l) {
  const px = x - l[0], py = y - l[1], pz = z - l[2];
  const t = Math.min(1, Math.max(0, (px * l[4] + py * l[5] + pz * l[6]) / l[8]));
  const ex = px - t * l[4], ey = py - t * l[5], ez = pz - t * l[6];
  thick = l[3] + l[7] * t;
  return Math.sqrt(ex * ex + ey * ey + ez * ez);
}

// How far a point is outside the skin.
function skin(x, y, z) {
  let palm = 1, all = 1;
  for (const l of PALM_LINES) palm = melt(palm, toBone(x, y, z, l) - thick, 0.008);
  for (let f = 0; f < BONES; f += 4) {
    let finger = 1;
    // Hardly melted: melting bones that lie in line makes a knob at every joint.
    for (let b = f + 1; b < f + 4; b++) finger = melt(finger, toBone(x, y, z, LINES[b]) - thick, 0.0008);
    all = melt(all, finger, 0.003); // fingers stay apart
  }
  return melt(all, palm, 0.01);
}

function slope(x, y, z) {
  const e = 0.0005; // four corners of a small tetrahedron are enough
  const a = skin(x + e, y - e, z - e), b = skin(x - e, y - e, z + e), c = skin(x - e, y + e, z - e), d = skin(x + e, y + e, z + e);
  return new THREE.Vector3(a - b - c + d, c + d - a - b, b + d - a - c).normalize();
}

// The skin as triangles (surface nets), each corner tied to the bones it moves with.
function makeShape() {
  const low = [-0.096, -0.044, -0.212], size = [0.17, 0.07, 0.274].map((s) => Math.ceil(s / GRID));
  const [nx, ny, nz] = size;
  const at = (i, j, k) => i + nx * (j + ny * k);
  const far = new Float32Array(nx * ny * nz);
  // In blocks of 4 x 4 x 4, as most are too far from the skin to need more than one look.
  const B = 4, reach = (Math.sqrt(3) * B * GRID) / 2 + 0.003;
  const point = (i, j, k) => skin(low[0] + i * GRID, low[1] + j * GRID, low[2] + k * GRID);
  for (let K = 0; K < nz; K += B) for (let J = 0; J < ny; J += B) for (let I = 0; I < nx; I += B) {
    const middle = point(I + 1.5, J + 1.5, K + 1.5);
    for (let k = K; k < Math.min(K + B, nz); k++) for (let j = J; j < Math.min(J + B, ny); j++) for (let i = I; i < Math.min(I + B, nx); i++) {
      far[at(i, j, k)] = Math.abs(middle) > reach ? middle : point(i, j, k);
    }
  }
  const corner = new Int32Array(far.length).fill(-1);
  const position = [], normal = [], index = [], bones = [], weights = [];
  const EDGES = [];
  for (let a = 0; a < 8; a++) for (const bit of [1, 2, 4]) if (!(a & bit)) EDGES.push([a, a | bit]);
  const offset = (c) => [c & 1, (c >> 1) & 1, c >> 2];
  for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const sum = [0, 0, 0];
    let n = 0;
    for (const [a, b] of EDGES) {
      const p = offset(a), q = offset(b);
      const u = far[at(i + p[0], j + p[1], k + p[2])], v = far[at(i + q[0], j + q[1], k + q[2])];
      if ((u < 0) === (v < 0)) continue;
      const t = u / (u - v);
      for (let c = 0; c < 3; c++) sum[c] += p[c] + (q[c] - p[c]) * t;
      n++;
    }
    if (!n) continue;
    const p = new THREE.Vector3(...[i, j, k].map((g, c) => low[c] + (g + sum[c] / n) * GRID));
    p.addScaledVector(slope(p.x, p.y, p.z), -skin(p.x, p.y, p.z)); // onto the skin
    corner[at(i, j, k)] = position.length / 3;
    position.push(p.x, p.y, p.z);
    normal.push(...slope(p.x, p.y, p.z));
    tie(p, bones, weights);
  }
  // Four corners meet around every line of the grid that goes through the skin.
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const inside = far[at(i, j, k)] < 0;
    for (const [end, a, b] of [[at(i + 1, j, k), nx, nx * ny], [at(i, j + 1, k), nx * ny, 1], [at(i, j, k + 1), 1, nx]]) {
      if ((far[end] < 0) === inside) continue;
      const o = at(i, j, k);
      const [p, q, r, s] = [o - a - b, o - b, o, o - a].map((c) => corner[c]);
      index.push(...(inside ? [p, q, r, p, r, s] : [p, r, q, p, s, r]));
    }
  }
  return { position, normal, index, bones, weights };
}

// The four bones that hold a point most: those of the nearest finger, and the palm. Towards the
// forearm the middle one takes over, as bones fanning out from the wrist would spread it like a skirt.
function tie(p, bones, weights) {
  const near = Array.from({ length: BONES }, (_, b) => { const d = toBone(p.x, p.y, p.z, LINES[b]); return { b, off: d - thick, d: d / thick }; });
  const finger = near.reduce((a, c) => (c.b % 4 && c.off < a.off ? c : a), { off: 1 }).b >> 2;
  const arm = THREE.MathUtils.smoothstep(p.z, -0.045, -0.002);
  const held = near.filter(({ b }) => b >> 2 === finger || b % 4 === 0)
    .map(({ b, d }) => ({ b, w: Math.max(d, 0.35) ** -5 * (1 - arm) + (b === KNUCKLE.middle - 1 ? arm * 400 : 0) }))
    .sort((a, c) => c.w - a.w).slice(0, 4);
  const sum = held.reduce((a, { w }) => a + w, 0);
  bones.push(...held.map(({ b }) => b));
  weights.push(...held.map(({ w }) => w / sum));
}

const VERTEX = `
  uniform mat4 bones[${BONES}];
  attribute vec4 bone;
  attribute vec4 weight;
  varying vec3 vNormal, vUp, vEye;
  varying float vCuff;
  void main() {
    vCuff = position.z;
    mat4 m = bones[int(bone.x)] * weight.x + bones[int(bone.y)] * weight.y + bones[int(bone.z)] * weight.z + bones[int(bone.w)] * weight.w;
    vec4 seen = modelViewMatrix * (m * vec4(position, 1.0));
    vNormal = normalMatrix * (mat3(m) * normal);
    vUp = normalize(normalMatrix * vec3(0.0, 1.0, 0.0));
    vEye = -seen.xyz;
    gl_Position = projectionMatrix * seen;
  }`;
// The scene can only cover what is drawn solid, and only what is drawn on top of it can be blended
// with it. So the first drawing leaves out the last pixel of the outline and the fading wrist, and
// the second draws those, part see-through. That smooths the edges without the cost of antialiasing.
const FRAGMENT = `
  uniform vec3 colour;
  uniform float opacity;
  uniform bool onTop;
  varying vec3 vNormal, vUp, vEye;
  varying float vCuff;
  void main() {
    vec3 n = normalize(vNormal);
    float facing = max(dot(n, normalize(vEye)), 0.0);
    float turned = facing * facing;
    float edge = clamp((turned - 0.02) / clamp(fwidth(turned) * 1.5, 0.0001, 0.25), 0.0, 1.0); // capped, or thin fingers would vanish
    float cover = edge * (1.0 - smoothstep(0.004, 0.05, vCuff));
    if (onTop ? cover <= 0.0 : cover < 1.0) discard;
    float up = 0.5 + 0.5 * dot(n, vUp);
    vec3 light = mix(vec3(0.4, 0.38, 0.42), vec3(1.05, 1.06, 1.08), up) * (0.3 + 0.7 * turned);
    vec3 rim = vec3(0.26, 0.29, 0.33) * pow(1.0 - facing, 4.0) * (0.3 + 0.7 * up);
    gl_FragColor = vec4(colour * (light + rim), cover < 1.0 ? cover : opacity);
    #include <colorspace_fragment>
  }`;
const GHOST = 0.3; // how strongly a hand shows where the scene hides it

// Reused, so that bending the hands leaves no garbage to collect while VR runs.
const X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3(), SCALE = new THREE.Vector3();
const TURN = new THREE.Quaternion(), BASIS = new THREE.Matrix4();

// How the palm lies: ahead from the wrist to the knuckles, and across from the index to the little finger.
function palmOf(at, mirrored, out) {
  Z.copy(at[0]).addScaledVector(at[KNUCKLE.index], -0.5).addScaledVector(at[KNUCKLE.pinky], -0.5).normalize();
  X.copy(at[KNUCKLE.pinky]).sub(at[KNUCKLE.index]).multiplyScalar(mirrored ? -1 : 1);
  X.addScaledVector(Z, -X.dot(Z)).normalize();
  return out.setFromRotationMatrix(BASIS.makeBasis(X, Y.crossVectors(Z, X), Z));
}

class HandModel {
  constructor(shape, mirrored, uniforms) {
    this.mirrored = mirrored;
    this.group = new THREE.Group();
    this.group.visible = false;
    this.rest = rest.map((p) => new THREE.Vector3(mirrored ? -p.x : p.x, p.y, p.z));
    this.at = this.rest.map((p) => p.clone());
    this.bones = this.measureRest();
    this.palm = new THREE.Quaternion();
    this.turns = this.bones.map(() => new THREE.Quaternion());
    this.matrices = Array.from({ length: BONES }, () => new THREE.Matrix4());

    const g = new THREE.BufferGeometry();
    const mirror = (list) => new Float32Array(mirrored ? list.map((v, i) => (i % 3 ? v : -v)) : list);
    g.setAttribute("position", new THREE.BufferAttribute(mirror(shape.position), 3));
    g.setAttribute("normal", new THREE.BufferAttribute(mirror(shape.normal), 3));
    g.setAttribute("bone", new THREE.BufferAttribute(new Uint8Array(shape.bones), 4));
    g.setAttribute("weight", new THREE.BufferAttribute(new Float32Array(shape.weights), 4));
    const index = new Uint16Array(shape.index);
    if (mirrored) for (let i = 0; i < index.length; i += 3) [index[i], index[i + 1]] = [index[i + 1], index[i]];
    g.setIndex(new THREE.BufferAttribute(index, 1));
    // Drawn twice: before the splats, so that the scene can cover it, and again on top, faintly.
    this.parts = [[-1, 1], [1003.5, GHOST]].map(([order, opacity]) => {
      const part = new THREE.Mesh(g, new THREE.ShaderMaterial({
        vertexShader: VERTEX, fragmentShader: FRAGMENT, transparent: true, depthWrite: true, toneMapped: false,
        uniforms: { ...uniforms, bones: { value: this.matrices }, opacity: { value: opacity }, onTop: { value: order > 0 } },
      }));
      part.renderOrder = order; // the second is above the menu, so that a pointing hand isn't behind it
      part.frustumCulled = false;
      this.group.add(part);
      return part;
    });
  }

  // Each bone of the flat hand, as seen from the bone before it (or the palm, for the first).
  measureRest() {
    const palm = palmOf(this.rest, this.mirrored, new THREE.Quaternion());
    const turns = [];
    return this.rest.slice(1).map((end, b) => {
      const start = this.rest[FROM[b]];
      const way = end.clone().sub(start);
      const length = way.length();
      const back = (b % 4 ? turns[b - 1] : palm).clone().invert();
      way.divideScalar(length).applyQuaternion(back);
      const turn = new THREE.Quaternion().setFromUnitVectors(AHEAD, way); // from the bone before it
      turns.push((b % 4 ? turns[b - 1] : palm).clone().multiply(turn));
      // From the flat hand to the bone lying along -z from the middle.
      const undo = new THREE.Matrix4().makeRotationFromQuaternion(turns[b].clone().invert())
        .multiply(new THREE.Matrix4().makeTranslation(-start.x, -start.y, -start.z));
      return { way, length, turn, undo };
    });
  }

  // Bend the skin to the joints in `at`. Every bone turns from the one before it by the smallest
  // turn that points it the right way, so it never twists.
  bend() {
    const { at, bones, turns } = this;
    palmOf(at, this.mirrored, this.palm);
    const middle = KNUCKLE.middle - 1; // the bone from the wrist to the middle knuckle
    const size = THREE.MathUtils.clamp(at[0].distanceTo(at[middle + 1]) / bones[middle].length, 0.6, 1.6);
    for (let b = 0; b < BONES; b++) {
      const bone = bones[b], before = b % 4 ? turns[b - 1] : this.palm;
      X.copy(at[b + 1]).sub(at[FROM[b]]);
      const length = X.length();
      if (length > 0.004) X.divideScalar(length).applyQuaternion(TURN.copy(before).invert());
      else X.copy(bone.way); // too short to tell its direction
      turns[b].copy(before).multiply(TURN.setFromUnitVectors(bone.way, X)).multiply(bone.turn);
      SCALE.set(size, size, THREE.MathUtils.clamp(length / bone.length, 0.4, 2.2));
      this.matrices[b].compose(at[FROM[b]], turns[b], SCALE).multiply(bone.undo);
    }
  }
}

export class VirtualHands {
  constructor(rig) {
    this.rig = rig;
    this.colour = { value: new THREE.Color() };
    this.poses = new Float32Array(16 * JOINTS.length);
    this.joints = new WeakMap(); // a tracked hand -> its joints, in the order of JOINTS
    this.on = true;
    try { this.on = localStorage.getItem("splat-viewer-hands") !== "off"; } catch { /* storage is blocked */ }
  }

  toggle() {
    this.on = !this.on;
    if (!this.on) this.hide();
    try { localStorage.setItem("splat-viewer-hands", this.on ? "on" : "off"); } catch { /* it's on again next time */ }
  }

  // Making the shape takes a moment, so it's done while the page is idle, or at the latest as VR starts.
  prepare() {
    if (this.models) return;
    const shape = makeShape();
    this.models = { left: new HandModel(shape, true, { colour: this.colour }), right: new HandModel(shape, false, { colour: this.colour }) };
    this.rig.add(this.models.left.group, this.models.right.group);
  }

  hide() { for (const model of Object.values(this.models ?? {})) model.group.visible = false; }

  // Call every VR frame. `tint` is the light of the scene's look.
  update(frame, space, session, tint, menuOpen) {
    if (!this.models) return;
    this.hide();
    if (!this.on || !frame?.fillPoses) return;
    this.colour.value.setRGB(0.4, 0.48, 0.59);
    // Never darker than this, or hands couldn't be seen at night.
    if (tint) { const c = this.colour.value; c.r *= Math.max(tint.r, 0.2); c.g *= Math.max(tint.g, 0.22); c.b *= Math.max(tint.b, 0.3); }
    for (const { hand, handedness } of session.inputSources) {
      const model = hand && this.models[handedness];
      if (!model || !this.read(hand, frame, space, model.at)) continue;
      model.bend();
      model.parts[1].material.uniforms.opacity.value = menuOpen ? 1 : GHOST;
      model.group.visible = true;
    }
  }

  // The joints' positions, or false if the hand can't be seen.
  read(hand, frame, space, at) {
    let joints = this.joints.get(hand);
    if (!joints) this.joints.set(hand, joints = JOINTS.map((name) => hand.get(name)));
    if (joints.includes(undefined) || !frame.fillPoses(joints, space, this.poses)) return false;
    let sum = 0;
    for (let i = 0; i < at.length; i++) { at[i].fromArray(this.poses, i * 16 + 12); sum += at[i].x + at[i].y + at[i].z; }
    return Number.isFinite(sum);
  }
}
