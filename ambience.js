// Extras that make a scene a place to sit in: background sound, evening light, and seats.
import * as THREE from "three";
import { isHand } from "./hands.js";
import { SplatEdit, SplatEditRgbaBlendMode, SplatEditSdf, SplatEditSdfType } from "@sparkjsdev/spark";

const DAY = { tint: new THREE.Color(1, 1, 1), sky: new THREE.Color(0xaec6d8) };
// Colours are multiplied by the tint, so this darkens everything and leans it blue.
const EVENING = { tint: new THREE.Color(0.3, 0.34, 0.5), sky: new THREE.Color(0x141d30) };
const FADE_SECONDS = 4;

export class Ambience {
  constructor(scene, mesh, settings) {
    this.scene = scene;
    this.mesh = mesh;
    this.target = 0; // 0 = day, 1 = evening
    this.level = 0;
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

  get evening() { return this.target === 1; }
  get fading() { return this.level !== this.target; }

  setEvening(on, instant = false) {
    this.target = on ? 1 : 0;
    if (instant) { this.level = this.target; this.apply(); }
  }

  update(dt) {
    if (this.level === this.target) return;
    const step = Math.min(dt, 0.1) / FADE_SECONDS;
    this.level += THREE.MathUtils.clamp(this.target - this.level, -step, step);
    if (Math.abs(this.level - this.target) < 1e-4) this.level = this.target;
    this.apply();
  }

  // Take the lamps out of the scene, and let go of the splats.
  close() {
    for (const { edit } of this.lamps) this.scene.remove(edit);
    this.lamps = [];
    this.mesh = undefined;
    this.level = this.target;
  }

  apply() {
    const k = THREE.MathUtils.smoothstep(this.level, 0, 1);
    this.mesh.recolor = DAY.tint.clone().lerp(EVENING.tint, k);
    this.scene.background.copy(DAY.sky).lerp(EVENING.sky, k);
    for (const { edit, sdf, color } of this.lamps) {
      sdf.color.setRGB(1, 1, 1, THREE.LinearSRGBColorSpace).lerp(color, k);
      // Lamps cost a little on every splat, so they are only present in the evening.
      if (k > 0 && !edit.parent) this.scene.add(edit);
      if (k === 0 && edit.parent) this.scene.remove(edit);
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
  use(names = {}, read) {
    this.names = names; // { day, evening } -> sound name
    this.read = read; // gives the file's bytes for a sound name
    this.failed = false;
    this.refresh();
  }

  // Decoded sound is large (about 70 MB for three minutes), so it must go with its scene.
  release() {
    for (const { gain, source } of Object.values(this.tracks)) {
      source?.stop();
      source?.disconnect();
      gain.disconnect();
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
    track.gain.connect(this.ctx.destination);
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

  set(mode, on = this.on) { this.mode = mode; this.on = on; this.refresh(); }

  refresh() {
    if (!this.ctx) return;
    if (this.on && this.names[this.mode] && !this.tracks[this.mode]) {
      this.load(this.mode).catch((e) => { this.failed = true; console.error("sound", e); });
    }
    for (const [mode, track] of Object.entries(this.tracks)) {
      track.gain.gain.setTargetAtTime(this.on && mode === this.mode ? this.volume : 0, this.ctx.currentTime, 1.2);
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
