// Extras that make a scene a place to sit in: background sound, looks, lamps, and seats.
import * as THREE from "three";
import { Fireflies } from "./fireflies.js";
import { isHand } from "./hands.js";
import { LOOKS, MISTS, addMist, addSaturation } from "./looks.js";
import { SplatEdit, SplatEditRgbaBlendMode, SplatEditSdf, SplatEditSdfType } from "@sparkjsdev/spark";

const FADE_SECONDS = 4;
const BLACK = new THREE.Color(0);
const PLACED = 1.6; // extra volume for a sound with a place, as distance makes it fainter

// The look and mist of the open scene, and its lamps.
export class Ambience {
  constructor(scene, spark, mesh, settings) {
    this.scene = scene;
    this.mesh = mesh;
    this.saturation = addSaturation(mesh);
    this.mistUniforms = addMist(spark.material);
    // Splats are trained against black, so dark ones are often left half see-through. Outdoors the sky
    // belongs behind them; indoors it shows through as a white haze.
    this.indoor = settings.indoor === true;
    this.look = LOOKS[0];
    this.mist = MISTS[0];
    // What shows now, which is between two looks while fading.
    this.now = { tint: new THREE.Color(), sky: new THREE.Color(), saturation: 1, lamps: 0, mist: 0 };
    this.fireflies = new Fireflies(scene, mesh);
    this.firefliesOn = true; // in the looks that have them
    this.done = 1; // how much of the fade has passed
    this.lamps = (settings.lamps ?? []).map((lamp) => {
      const sdf = new SplatEditSdf({
        type: SplatEditSdfType.SPHERE, radius: lamp.radius, color: new THREE.Color(1, 1, 1), opacity: 1,
      });
      sdf.position.fromArray(lamp.position);
      const edit = new SplatEdit({
        rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY, softEdge: lamp.soft, sdfs: [sdf],
      });
      edit.add(sdf);
      return { edit, sdf, color: new THREE.Color().setRGB(...lamp.color, THREE.LinearSRGBColorSpace) };
    });
  }

  set(look, mist, instant = false) {
    this.look = look;
    this.mist = mist;
    this.from = { ...this.now, tint: this.now.tint.clone(), sky: this.now.sky.clone() };
    this.done = 0;
    this.fading = true;
    if (instant) { this.done = 1; this.apply(); this.fading = false; }
  }

  // `eye` is where the head is in the scene.
  update(dt, eye) {
    this.fireflies.update(dt, eye, this.firefliesOn ? this.look.fireflies : 0, this.now.mist);
    if (!this.fading) return;
    // Still fading for a frame after the last change, or background quality would never show it.
    if (this.done === 1) { this.fading = false; return; }
    this.done = Math.min(1, this.done + Math.min(dt, 0.1) / FADE_SECONDS);
    this.apply();
  }

  // Take the lamps out of the scene, and let go of the splats.
  close() {
    for (const { edit } of this.lamps) this.scene.remove(edit);
    this.lamps = [];
    this.fireflies.close();
    this.mesh = undefined;
    this.fading = false;
  }

  apply() {
    const { now, from, look } = this;
    const k = THREE.MathUtils.smoothstep(this.done, 0, 1);
    now.tint.lerpColors(from.tint, look.tint, k);
    now.sky.lerpColors(from.sky, look.sky, k);
    now.saturation = THREE.MathUtils.lerp(from.saturation, look.saturation, k);
    now.lamps = THREE.MathUtils.lerp(from.lamps, look.lamps, k);
    now.mist = THREE.MathUtils.lerp(from.mist, this.mist.density, k);
    this.mesh.recolor = now.tint.clone();
    this.saturation.value = now.saturation;
    this.mesh.updateVersion();
    this.scene.background.copy(this.indoor ? BLACK : now.sky);
    if (this.mistUniforms) {
      // Splat colours are already as the screen shows them, so the sky's must be too.
      const { r, g, b } = now.sky.getRGB({}, THREE.SRGBColorSpace);
      this.mistUniforms.mistColor.value.set(r, g, b);
      this.mistUniforms.mistDensity.value = now.mist;
    }
    for (const { edit, sdf, color } of this.lamps) {
      // Up to full strength they fade in; past that they only get brighter, against a darker look.
      sdf.color.setRGB(1, 1, 1, THREE.LinearSRGBColorSpace).lerp(color, Math.min(1, now.lamps))
        .multiplyScalar(Math.max(1, now.lamps));
      // Lamps cost a little on every splat, so they are only present when lit.
      if (now.lamps > 0 && !edit.parent) this.scene.add(edit);
      if (now.lamps === 0 && edit.parent) this.scene.remove(edit);
    }
  }
}

export class Sound {
  constructor() {
    this.names = {};
    this.on = true;
    this.mode = "day";
    this.volume = 0.5;
    this.tracks = {};
    this.failed = false;
  }

  // Change to another scene's sounds. One AudioContext serves them all, because a new one
  // could need another click before it plays.
  // `places` says where in the scene a sound comes from; one without a place is all around.
  // Tracks that release() kept go on playing.
  use(names = {}, read, places = {}) {
    this.places = places; // { day, evening } -> [x, y, z]
    this.names = names; // { day, evening } -> sound name
    this.read = read; // gives the file's bytes for a sound name
    this.failed = false;
    this.refresh();
  }

  // Decoded sound is large (about 70 MB for three minutes), so it must go with its scene.
  release() {
    for (const { gain, source, from } of Object.values(this.tracks)) {
      source?.stop();
      source?.disconnect();
      gain.disconnect();
      from?.disconnect();
    }
    this.tracks = {};
    this.names = {};
    this.read = undefined;
  }

  // Browsers only allow sound after a click, so this is called from one.
  unlock() {
    if (!this.ctx) this.ctx = new AudioContext({ latencyHint: "playback" });
    if (this.ctx.state === "suspended") this.ctx.resume();
    this.refresh();
  }

  async load(mode) {
    const track = { gain: this.ctx.createGain() };
    track.gain.gain.value = 0;
    const place = this.places[mode];
    if (place) {
      // One channel only: the two sides of a stereo recording would each stay in their own ear, and
      // sound as if they were everywhere. Full strength within 2 m, a quarter of it 7 m away.
      track.gain.channelCount = 1;
      track.gain.channelCountMode = "explicit";
      const from = track.from = new PannerNode(this.ctx, {
        panningModel: "HRTF", distanceModel: "inverse", refDistance: 2, rolloffFactor: 1.2,
        positionX: place[0], positionY: place[1], positionZ: place[2],
      });
      track.gain.connect(from).connect(this.ctx.destination);
    } else track.gain.connect(this.ctx.destination);
    this.tracks[mode] = track;
    const gone = () => this.tracks[mode] !== track; // the scene changed while this was loading
    const file = await this.read(this.names[mode]);
    if (gone()) return;
    if (!file) { this.failed = true; return; }
    const buffer = await this.ctx.decodeAudioData(file);
    if (gone()) return;
    const source = track.source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true; // the files are prepared so the end runs into the start
    source.connect(track.gain);
    source.start();
  }

  // Call every frame with the head, so that a sound with a place stays there as the head turns.
  hear(camera) {
    if (!this.ctx || !Object.values(this.tracks).some((t) => t.from)) return;
    const { listener } = this.ctx;
    const now = {
      position: camera.getWorldPosition(new THREE.Vector3()),
      forward: camera.getWorldDirection(new THREE.Vector3()),
      up: new THREE.Vector3(0, 1, 0).applyQuaternion(camera.getWorldQuaternion(new THREE.Quaternion())),
    };
    for (const [name, v] of Object.entries(now)) {
      for (const axis of ["x", "y", "z"]) listener[`${name}${axis.toUpperCase()}`].value = v[axis];
    }
  }

  set(mode, on = this.on) { this.mode = mode; this.on = on; this.refresh(); }

  refresh() {
    if (!this.ctx) return;
    if (this.on && this.names[this.mode] && !this.tracks[this.mode]) {
      this.load(this.mode).catch((e) => { this.failed = true; console.error("sound", e); });
    }
    for (const [mode, track] of Object.entries(this.tracks)) {
      track.gain.gain.setTargetAtTime(this.on && mode === this.mode ? this.volume * (track.from ? PLACED : 1) : 0, this.ctx.currentTime, 1.2);
    }
  }
}

// Find a seat by { index, name }, by name, or by its number counting from 1.
export function findSeat(seats, want) {
  if (want == null) return 0;
  if (typeof want === "object") {
    if (seats[want.index]?.name === want.name) return want.index;
    want = want.name; // the seats have been rearranged since
  }
  const named = seats.findIndex((s) => String(s.name).toLowerCase() === String(want).toLowerCase());
  if (named >= 0) return named;
  return seats[Number(want) - 1] ? Number(want) - 1 : 0;
}

// Move the rig so the viewer's head is over the seat, facing the right way.
export function sitAt(rig, camera, seat) {
  camera.updateMatrix();
  const look = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
  const yaw = Math.atan2(-look.x, -look.z);
  const facing = THREE.MathUtils.degToRad(seat.facing) - yaw;
  rig.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), facing);
  const head = new THREE.Vector3(camera.position.x, 0, camera.position.z).applyQuaternion(rig.quaternion);
  rig.position.fromArray(seat.position).sub(head);
}

// Report a button only at the moment it is pressed.
export class Buttons {
  constructor() { this.held = {}; }
  pressed(session) {
    const now = [];
    for (const source of session?.inputSources ?? []) {
      if (!source.gamepad || isHand(source)) continue;
      const names = source.handedness === "right" ? { 1: "rightGrip", 4: "A", 5: "B" } : { 4: "X", 5: "Y" };
      for (const [index, name] of Object.entries(names)) {
        const down = source.gamepad.buttons[index]?.pressed ?? false;
        if (down && !this.held[name]) now.push(name);
        this.held[name] = down;
      }
    }
    return now;
  }
}
