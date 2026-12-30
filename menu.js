// The scene list and settings inside VR: a panel in front of the viewer, used by pointing the right
// controller and pulling its trigger, or by pointing either hand and pinching. It hangs in the rig, so it stays put as the scene changes.
import * as THREE from "three";
import { isHand } from "./hands.js";

const WIDTH = 1200; // pixels
const HEIGHT = 1162;
const METRES = 1.2 / WIDTH; // size of a pixel
const DISTANCE = 1.3;
const STEADY = 40; // milliseconds over which a hand's pointing is smoothed
const REACH = 3; // length of the pointer when it isn't on the panel
const ACROSS = 3;
const PER_PAGE = 6;
const CARD = { w: 368, h: 334, gap: 18, top: 104, picture: 230 };
const FONT = "system-ui, sans-serif";

export function facts({ splats, bytes, places }) {
  const size = bytes && (bytes < 1e7 ? (bytes / 1e6).toFixed(1) : Math.round(bytes / 1e6));
  return [places ? `${places} places` : splats && `${splats.toLocaleString()} splats`, size && `${size} MB`].filter(Boolean).join(" · ");
}

export class Menu {
  // `getState` gives { entries, current, loading, progress, message, looks: [{ label, on, act }],
  // settings: [{ label, act }] }.
  constructor(rig, hands, { getState, onPick, onExit }) {
    this.rig = rig;
    this.hands = hands;
    this.side = "right"; // the hand that points: the last one to pinch
    this.getState = getState;
    this.onPick = onPick;
    this.onExit = onExit;
    this.page = 0;
    this.pictures = new Map(); // entry -> ImageBitmap, for the page on show
    this.targets = []; // what can be pointed at: { x, y, w, h, act }
    this.held = true; // whether the trigger was down last time

    this.canvas = document.createElement("canvas");
    this.canvas.width = this.canvas.height = 0;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    // Drawn after the splats and on top of them.
    const part = (geometry, order, options) => {
      const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        transparent: true, depthTest: false, depthWrite: false, toneMapped: false, ...options,
      }));
      mesh.renderOrder = order;
      mesh.frustumCulled = false;
      return mesh;
    };
    this.panel = part(new THREE.PlaneGeometry(WIDTH * METRES, HEIGHT * METRES), 1000, { map: this.texture });
    this.glow = part(new THREE.PlaneGeometry(1, 1), 1001, { color: 0x9fd0ff, opacity: 0.22 });
    this.panel.add(this.glow);
    this.beam = part(new THREE.BoxGeometry(0.003, 0.003, 1).translate(0, 0, -0.5), 1002, { color: 0x9fd0ff, opacity: 0.7 });
    this.dot = part(new THREE.CircleGeometry(0.008, 16), 1003, { color: 0xffffff });
    this.panel.add(this.dot);
  }

  get isOpen() { return this.panel.parent !== null; }

  // Put it in front of the head, level, wherever the head is facing.
  open(camera) {
    const ahead = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion).setY(0);
    if (ahead.lengthSq() < 1e-6) ahead.set(0, 0, -1); // looking straight up or down
    this.panel.position.copy(camera.position).addScaledVector(ahead.normalize(), DISTANCE);
    this.panel.position.y -= 0.1;
    this.panel.rotation.set(0, Math.atan2(-ahead.x, -ahead.z), 0);
    this.canvas.width = WIDTH;
    this.canvas.height = HEIGHT;
    const { entries, current } = this.getState();
    this.page = Math.max(0, Math.floor(entries.indexOf(current) / PER_PAGE));
    this.held = true; // a trigger that is already down doesn't count
    this.hands.takePinches(); // nor does the pinch that opened it
    this.steady = null;
    this.glow.visible = this.dot.visible = this.beam.visible = false;
    this.rig.add(this.panel, this.beam);
    this.changed();
  }

  close() {
    this.rig.remove(this.panel, this.beam);
    this.texture.dispose();
    this.canvas.width = this.canvas.height = 0;
    for (const bitmap of this.pictures.values()) bitmap?.close();
    this.pictures.clear();
  }

  toggle(camera) { if (this.isOpen) this.close(); else this.open(camera); }

  changed() { this.dirty = true; }

  // Call every VR frame.
  update(frame, space, session) {
    if (!this.isOpen) return;
    if (this.dirty) { this.dirty = false; this.draw(); }
    const { ray, pulled } = this.pointer(frame, space, session);
    this.beam.visible = Boolean(ray);
    if (!ray) this.dot.visible = false;
    const at = ray && this.aim(ray);
    const target = at && this.targets.find((t) => at.x >= t.x && at.x < t.x + t.w && at.y >= t.y && at.y < t.y + t.h);
    this.glow.visible = Boolean(target);
    if (!target) return;
    this.glow.scale.set(target.w * METRES, target.h * METRES, 1);
    this.glow.position.set((target.x + target.w / 2 - WIDTH / 2) * METRES, (HEIGHT / 2 - target.y - target.h / 2) * METRES, 0);
    if (pulled) target.act();
  }

  // What is pointing, as a matrix, and whether it chose something just now.
  pointer(frame, space, session) {
    const sources = [...session.inputSources];
    const poseOf = (source) => source && frame?.getPose(source.targetRaySpace, space);
    const matrix = (pose) => new THREE.Matrix4().fromArray(pose.transform.matrix);
    const pinches = this.hands.takePinches();
    const controller = sources.find((s) => s.handedness === "right" && s.gamepad && !isHand(s));
    const down = controller?.gamepad.buttons[0]?.pressed ?? false;
    const pulled = down && !this.held;
    this.held = down;
    if (controller) {
      const pose = poseOf(controller);
      return { ray: pose && matrix(pose), pulled };
    }
    const poses = {};
    for (const s of sources) if (isHand(s)) poses[s.handedness] = poseOf(s);
    const other = this.side === "right" ? "left" : "right";
    let chose = pinches.includes(this.side);
    // The other hand's first pinch only makes it the one that points, since its beam wasn't on show.
    if (!chose && poses[other] && (pinches.includes(other) || !poses[this.side])) {
      this.side = other;
      this.steady = null;
      chose = false;
    }
    const pose = poses[this.side];
    if (!pose) { this.steady = null; return { ray: null, pulled: false }; }
    return { ray: this.smooth(matrix(pose)), pulled: chose };
  }

  // Hands tremble, and pinching nudges the ray.
  smooth(hand) {
    const now = performance.now();
    const position = new THREE.Vector3(), turn = new THREE.Quaternion(), scale = new THREE.Vector3();
    hand.decompose(position, turn, scale);
    if (!this.steady) this.steady = { position, turn };
    else {
      const part = 1 - Math.exp((this.steady.at - now) / STEADY);
      this.steady.position.lerp(position, part);
      this.steady.turn.slerp(turn, part);
    }
    this.steady.at = now;
    return hand.compose(this.steady.position, this.steady.turn, scale);
  }

  // Where the controller or hand points on the panel, in pixels, or null. Also places the beam and dot.
  aim(hand) {
    hand.decompose(this.beam.position, this.beam.quaternion, new THREE.Vector3());
    this.panel.updateMatrix();
    const ray = new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1))
      .applyMatrix4(hand).applyMatrix4(this.panel.matrix.clone().invert());
    const far = -ray.origin.z / ray.direction.z;
    const p = ray.at(far, new THREE.Vector3());
    const at = { x: p.x / METRES + WIDTH / 2, y: HEIGHT / 2 - p.y / METRES };
    const on = ray.origin.z > 0 && far > 0 && at.x >= 0 && at.x < WIDTH && at.y >= 0 && at.y < HEIGHT;
    this.dot.visible = on;
    this.dot.position.copy(p);
    this.beam.scale.z = on ? far : REACH;
    return on ? at : null;
  }

  draw() {
    const { entries, current, loading, progress, message, looks, settings, version } = this.getState();
    const g = this.canvas.getContext("2d");
    this.targets = [];
    const box = (x, y, w, h, colour, radius = 14) => {
      g.fillStyle = colour;
      g.beginPath();
      g.roundRect(x, y, w, h, radius);
      g.fill();
    };
    const text = (words, x, y, size, width, { colour = "#eef1f4", weight = 400, align = "left" } = {}) => {
      g.font = `${weight} ${size}px ${FONT}`;
      g.fillStyle = colour;
      g.textAlign = align;
      let line = words;
      while (line && g.measureText(line).width > width) line = `${line.replace(/…$/, "").slice(0, -1)}…`;
      g.fillText(line, x, y);
    };
    const button = (label, x, y, w, act, on = true, chosen = false) => {
      box(x, y, w, 64, !on ? "#262e36" : chosen ? "#2f5f8a" : "#3a4550");
      text(label, x + w / 2, y + 42, 28, w - 16, { align: "center", colour: on ? undefined : "#8b96a1" });
      if (on) this.targets.push({ x, y, w, h: 64, act });
    };

    g.clearRect(0, 0, WIDTH, HEIGHT);
    box(0, 0, WIDTH, HEIGHT, "#1b2026f2", 32);
    text("Scenes", 30, 68, 42, 300, { weight: 600 });
    text(`Viewer version: ${version}`, WIDTH - 210, 62, 23, 600, { colour: "#b9c3cd", align: "right" });
    button("Close", WIDTH - 180, 20, 150, () => this.close());

    const pages = Math.max(1, Math.ceil(entries.length / PER_PAGE));
    this.page = Math.min(this.page, pages - 1);
    const shown = entries.slice(this.page * PER_PAGE, (this.page + 1) * PER_PAGE);
    this.loadPictures(shown);
    shown.forEach((entry, i) => {
      const x = 30 + (i % ACROSS) * (CARD.w + CARD.gap);
      const y = CARD.top + Math.floor(i / ACROSS) * (CARD.h + CARD.gap);
      const open = entry === current;
      box(x, y, CARD.w, CARD.h, open ? "#2f5f8a" : "#2b333c");
      const picture = this.pictures.get(entry);
      g.save();
      g.beginPath();
      g.roundRect(x, y, CARD.w, CARD.picture, [14, 14, 0, 0]);
      g.clip();
      if (picture) {
        const k = Math.max(CARD.w / picture.width, CARD.picture / picture.height);
        g.drawImage(picture, x + (CARD.w - picture.width * k) / 2, y + (CARD.picture - picture.height * k) / 2,
          picture.width * k, picture.height * k);
      } else {
        g.fillStyle = "#4a5764";
        g.fillRect(x, y, CARD.w, CARD.picture);
        text("No picture yet", x + CARD.w / 2, y + CARD.picture / 2 + 8, 24, CARD.w, { colour: "#b9c3cd", align: "center" });
      }
      g.restore();
      const { creator, licence } = entry.credit ?? {};
      const by = [creator && `by ${creator}`, licence && `(${licence})`].filter(Boolean).join(" ");
      text(entry.name + (open ? " (open)" : ""), x + 14, y + CARD.picture + 36, 29, CARD.w - 28, { weight: 600 });
      text(facts(entry), x + 14, y + CARD.picture + 66, 23, CARD.w - 28, { colour: "#d5dce3" });
      text(by, x + 14, y + CARD.picture + 94, 21, CARD.w - 28, { colour: "#d5dce3" });
      if (!loading) this.targets.push({ x, y, w: CARD.w, h: CARD.h, act: () => this.onPick(entry) });
    });

    const turn = (by) => () => { this.page += by; this.changed(); };
    if (this.page > 0) button("Back", 30, 820, 150, turn(-1));
    if (this.page < pages - 1) button("More", WIDTH - 180, 820, 150, turn(1));
    text(message, WIDTH / 2, 850, 27, 760, { align: "center" });
    if (loading) {
      box(WIDTH / 2 - 300, 866, 600, 12, "#3a4550", 6);
      if (progress > 0) box(WIDTH / 2 - 300, 866, Math.max(12, 600 * progress), 12, "#9fd0ff", 6);
    }
    const usable = Boolean(current && !loading);
    looks.forEach(({ label, act, on }, i) => button(label, 30 + i * 231, 902, 216, act, usable, on));
    const across = settings.length > 6 ? 4 : 3; // a scene with several places has one more
    const wide = (WIDTH - 60 - 15 * (across - 1)) / across;
    settings.forEach(({ label, act }, i) => button(label, 30 + (i % across) * (wide + 15), 984 + Math.floor(i / across) * 82, wide, act, usable));
    button("Exit VR", 200, 20, 170, this.onExit); // far from Close, so that neither is hit by mistake
    this.texture.needsUpdate = true;
  }

  // Keep only the pictures on show, and draw again when new ones are ready.
  loadPictures(shown) {
    for (const [entry, bitmap] of this.pictures) {
      if (shown.includes(entry) && (bitmap === null || bitmap.from === entry.picture)) continue;
      bitmap?.close();
      this.pictures.delete(entry);
    }
    for (const entry of shown) {
      const { picture } = entry;
      if (!picture || this.pictures.has(entry)) continue;
      this.pictures.set(entry, null); // on its way
      createImageBitmap(picture, { resizeWidth: CARD.w, resizeQuality: "high" }).then((bitmap) => {
        if (this.pictures.get(entry) !== null) { bitmap.close(); return; } // the menu closed or moved on
        bitmap.from = picture;
        this.pictures.set(entry, bitmap);
        this.changed();
      }).catch((e) => console.warn("picture", e)); // it stays without one
    }
  }
}
