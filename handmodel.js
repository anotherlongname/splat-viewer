// Virtual hands that follow the tracked fingers. The models are the WebXR project's generic hands
// (hands/, MIT licence). Their bones have the names and directions of the joints a headset reports,
// so each frame every bone is put exactly where its joint is.
import * as THREE from "three";

const GHOST = 0.3; // how strongly a hand shows where the scene hides it

const VERTEX = (bones) => `
  uniform mat4 bones[${bones}];
  uniform mat4 fromWrist;
  attribute vec4 bone;
  attribute vec4 weight;
  varying vec3 vNormal, vUp, vEye;
  varying float vBack, vEnd;
  void main() {
    vBack = (fromWrist * vec4(position, 1.0)).z;
    vEnd = normalize(mat3(fromWrist) * normal).z;
    mat4 m = bones[int(bone.x)] * weight.x + bones[int(bone.y)] * weight.y + bones[int(bone.z)] * weight.z + bones[int(bone.w)] * weight.w;
    vec4 seen = modelViewMatrix * (m * vec4(position, 1.0));
    vNormal = normalMatrix * (mat3(m) * normal);
    vUp = normalize(normalMatrix * vec3(0.0, 1.0, 0.0));
    vEye = -seen.xyz;
    gl_Position = projectionMatrix * seen;
  }`;
// Every pixel of the hand is solid. Leaving out the outline to soften it showed as gaps between fingers.
const FRAGMENT = `
  uniform vec3 colour;
  uniform float opacity;
  varying vec3 vNormal, vUp, vEye;
  varying float vBack, vEnd; // metres behind the wrist, and how much the surface faces the arm
  void main() {
    vec3 n = normalize(vNormal), eye = normalize(vEye);
    float facing = clamp(dot(n, eye), 0.0, 1.0);
    float up = 0.5 + 0.5 * dot(n, vUp);
    float light = (0.35 + 0.75 * up) * (0.25 + 0.75 * facing);
    float sheen = 0.25 * pow(max(dot(n, normalize(eye + vUp)), 0.0), 12.0);
    float rim = 0.5 * pow(1.0 - facing, 4.0) * up;
    // Drawn as gloves, with a cuff and a dark opening, as the plain cut-off wrist looked grim.
    float cuff = smoothstep(0.007, 0.008, vBack);
    float opening = step(-0.01, vBack) * step(0.9, vEnd);
    vec3 cloth = colour * (light + sheen + rim) * mix(1.0, 0.45, cuff);
    gl_FragColor = vec4(mix(cloth, colour * 0.06, opening), opacity);
    #include <colorspace_fragment>
  }`;

// The parts of a .glb file that a hand needs: its one mesh, and the bones with their names.
function readModel(buffer) {
  const view = new DataView(buffer);
  const length = view.getUint32(12, true);
  const file = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, length)));
  const KINDS = { 5121: Uint8Array, 5123: Uint16Array, 5126: Float32Array }, SIZES = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
  const read = (i) => {
    const { bufferView, byteOffset = 0, componentType, type, count } = file.accessors[i];
    const Kind = KINDS[componentType];
    const start = 28 + length + (file.bufferViews[bufferView].byteOffset ?? 0) + byteOffset;
    return new Kind(buffer.slice(start, start + count * SIZES[type] * Kind.BYTES_PER_ELEMENT));
  };
  const { attributes, indices } = file.meshes[0].primitives[0];
  const skin = file.skins[0];
  const undo = read(skin.inverseBindMatrices);
  return {
    position: read(attributes.POSITION), normal: read(attributes.NORMAL), index: read(indices),
    bone: read(attributes.JOINTS_0), weight: read(attributes.WEIGHTS_0),
    names: skin.joints.map((i) => file.nodes[i].name),
    undo: skin.joints.map((_, i) => new THREE.Matrix4().fromArray(undo, i * 16)), // from the model to a bone
  };
}

// Reused, so that moving the hands leaves no garbage to collect while VR runs.
const A = new THREE.Vector3(), B = new THREE.Vector3(), SIZE = new THREE.Matrix4();

class HandModel {
  constructor(model, colour) {
    this.names = model.names;
    this.undo = model.undo;
    this.matrices = model.undo.map(() => new THREE.Matrix4());
    this.poses = new Float32Array(16 * model.names.length);
    this.joints = new WeakMap(); // a tracked hand -> its joints, in the order of the bones
    this.wrist = model.names.indexOf("wrist");
    this.knuckle = model.names.indexOf("middle-finger-phalanx-proximal");
    const place = (b) => new THREE.Vector3().setFromMatrixPosition(model.undo[b].clone().invert());
    this.palm = place(this.wrist).distanceTo(place(this.knuckle));
    this.group = new THREE.Group();
    this.group.visible = false;

    const g = new THREE.BufferGeometry();
    for (const [name, size] of [["position", 3], ["normal", 3], ["bone", 4], ["weight", 4]]) g.setAttribute(name, new THREE.BufferAttribute(model[name], size));
    g.setIndex(new THREE.BufferAttribute(model.index, 1));
    // Drawn twice: before the splats, so that the scene can cover it, and again on top, faintly.
    this.parts = [[-1, 1], [1003.5, GHOST]].map(([order, opacity]) => {
      const part = new THREE.Mesh(g, new THREE.ShaderMaterial({
        vertexShader: VERTEX(model.names.length), fragmentShader: FRAGMENT, transparent: true, depthWrite: true, toneMapped: false,
        uniforms: { colour, bones: { value: this.matrices }, fromWrist: { value: model.undo[this.wrist] }, opacity: { value: opacity } },
      }));
      part.renderOrder = order; // the second is above the menu, so that a pointing hand isn't behind it
      part.frustumCulled = false;
      this.group.add(part);
      return part;
    });
  }

  // Get the joints of a tracked hand, or false if it can't be seen.
  read(hand, frame, space) {
    let joints = this.joints.get(hand);
    if (!joints) this.joints.set(hand, joints = this.names.map((name) => hand.get(name)));
    return !joints.includes(undefined) && frame.fillPoses(joints, space, this.poses) && this.poses.every(Number.isFinite);
  }

  // Put every bone at its joint. The whole model takes on the size of the wearer's palm.
  bend() {
    const { poses, matrices } = this;
    const measured = A.fromArray(poses, this.wrist * 16 + 12).distanceTo(B.fromArray(poses, this.knuckle * 16 + 12)) / this.palm;
    const size = THREE.MathUtils.clamp(measured, 0.7, 1.4);
    SIZE.makeScale(size, size, size);
    for (let b = 0; b < matrices.length; b++) matrices[b].fromArray(poses, b * 16).multiply(SIZE).multiply(this.undo[b]);
  }
}

export class VirtualHands {
  constructor(rig) {
    this.rig = rig;
    this.colour = { value: new THREE.Color() };
    this.on = true;
    try { this.on = localStorage.getItem("splat-viewer-hands") !== "off"; } catch { /* storage is blocked */ }
  }

  toggle() {
    this.on = !this.on;
    if (!this.on) this.hide();
    try { localStorage.setItem("splat-viewer-hands", this.on ? "on" : "off"); } catch { /* it's on again next time */ }
  }

  // Loaded while the page is idle, or at the latest as VR starts. Without the files there are just no hands.
  prepare() {
    return (this.loading ??= Promise.all(["left", "right"].map(async (side) => {
      const answer = await fetch(new URL(`./hands/${side}.glb`, import.meta.url));
      if (!answer.ok) throw new Error(`${side}.glb: ${answer.status}`);
      return new HandModel(readModel(await answer.arrayBuffer()), this.colour);
    })).then(([left, right]) => {
      this.models = { left, right };
      this.rig.add(left.group, right.group);
    }).catch((e) => { console.warn("No virtual hands:", e); this.loading = null; }));
  }

  hide() { for (const model of Object.values(this.models ?? {})) model.group.visible = false; }

  // Call every VR frame. `tint` is the light of the scene's look.
  update(frame, space, session, tint, menuOpen) {
    if (!this.models) return;
    this.hide();
    if (!this.on || !frame?.fillPoses) return;
    this.colour.value.setRGB(0.12, 0.145, 0.19);
    // Never darker than this, or hands couldn't be seen at night.
    if (tint) { const c = this.colour.value; c.r *= Math.max(tint.r, 0.3); c.g *= Math.max(tint.g, 0.32); c.b *= Math.max(tint.b, 0.4); }
    for (const { hand, handedness } of session.inputSources) {
      const model = hand && this.models[handedness];
      if (!model || !model.read(hand, frame, space)) continue;
      model.bend();
      model.parts[1].material.uniforms.opacity.value = menuOpen ? 1 : GHOST;
      model.group.visible = true;
    }
  }
}
