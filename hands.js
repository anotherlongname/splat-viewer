// Hand tracking: which hands are pinching, and the gesture that opens the menu.
// The headset turns a pinch into a "select" event and gives each hand a pointing ray, so the
// positions of the fingers aren't needed.
import * as THREE from "three";

const HOLD = 700; // milliseconds that both hands have to pinch to open the menu
const IN_VIEW = Math.cos(THREE.MathUtils.degToRad(60)); // of where the head faces; a lap is further down

// Without the hand-tracking feature a hand can come as a plain pointer, named only by its profile.
export const isHand = (source) => Boolean(source.hand) || (source.profiles ?? []).some((p) => /\bhand\b/.test(p));

export class Hands {
  constructor(rig) {
    this.rig = rig;
    this.pinching = new Set(); // "left", "right"
    this.pinches = []; // which hands began to pinch since the menu last asked
    this.since = null; // when both began, or null
    this.done = false; // this pinch has opened the menu already
    // A spot on each hand grows while the gesture is held, to show that it was noticed.
    this.spots = ["left", "right"].map(() => {
      const spot = new THREE.Mesh(new THREE.SphereGeometry(0.012, 16, 12), new THREE.MeshBasicMaterial({
        color: 0x9fd0ff, transparent: true, opacity: 0.85, depthTest: false, depthWrite: false, toneMapped: false,
      }));
      spot.renderOrder = 1004;
      spot.frustumCulled = false;
      spot.visible = false;
      rig.add(spot);
      return spot;
    });
  }

  listen(session) {
    this.reset();
    session.addEventListener("selectstart", ({ inputSource: s }) => {
      if (!isHand(s)) return;
      this.pinching.add(s.handedness);
      this.pinches.push(s.handedness);
    });
    session.addEventListener("selectend", ({ inputSource: s }) => { this.pinching.delete(s.handedness); });
  }

  // A window taking focus can swallow the end of a pinch.
  reset() {
    this.pinching.clear();
    this.pinches = [];
    this.since = null;
    this.done = false;
    for (const spot of this.spots) spot.visible = false;
  }

  takePinches() { return this.pinches.splice(0); }

  // Call every VR frame. True once, when both hands have pinched in view for long enough.
  opens(frame, space, session, camera, allowed) {
    const ahead = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    const both = allowed && ["left", "right"].every((side, i) => {
      const source = this.pinching.has(side) && [...session.inputSources].find((s) => s.handedness === side && isHand(s));
      const pose = source && frame?.getPose(source.targetRaySpace, space);
      if (!pose) return false;
      const { x, y, z } = pose.transform.position;
      this.spots[i].position.set(x, y, z);
      return this.spots[i].position.clone().sub(camera.position).normalize().dot(ahead) > IN_VIEW;
    });
    if (!both) this.since = null;
    if (!this.pinching.size) this.done = false;
    const now = performance.now();
    if (both && !this.done) this.since ??= now;
    const held = this.since === null ? 0 : (now - this.since) / HOLD;
    for (const spot of this.spots) {
      spot.visible = held > 0 && held < 1;
      spot.scale.setScalar(0.3 + 0.7 * held);
    }
    if (held < 1) return false;
    this.since = null;
    this.done = true;
    return true;
  }
}
