// Hand tracking: which hands are pinching, the gestures that open the menu, and walking by thumb.
// The headset turns a pinch into a "select" event and gives each hand a pointing ray. The positions of
// the fingers are only used to see that a curled hand has opened. The Quest browser also recognises Meta's thumb gestures and
// the left hand's menu pinch, and gives them as buttons of the hand. Their order is from
// https://github.com/immersive-web/webxr-input-profiles (profiles/oculus/oculus-hand.json).
import * as THREE from "three";

const HOLD = 700; // milliseconds that both hands have to pinch to open the menu
const GESTURES = { 4: "menu", 5: "left", 6: "right", 7: "forward", 8: "backward", 9: "tap" };
const WALK_FOR = 15000; // milliseconds that swipes keep working after a thumb tap or the last swipe
const STEP = 0.75; // metres for a swipe along the ground
const RISE = 0.25; // metres for a swipe of the right hand, up or down
const OPEN = 400; // milliseconds that a hand has to be open to turn its swipes off
const GLIDE = 200; // milliseconds that a step takes
const TURN = THREE.MathUtils.degToRad(45); // for a swipe of the left hand to the side
const IN_VIEW = Math.cos(THREE.MathUtils.degToRad(60)); // of where the head faces; a lap is further down

// Without the hand-tracking feature a hand can come as a plain pointer, named only by its profile.
export const isHand = (source) => Boolean(source.hand) || (source.profiles ?? []).some((p) => /\bhand\b/.test(p));

// How straight the last three fingers are: 1 is straight, a fist is under a half. Null if they can't be seen.
function straightness(hand, frame, space) {
  let sum = 0;
  for (const finger of ["middle", "ring", "pinky"]) {
    const at = [];
    for (const part of ["phalanx-proximal", "phalanx-intermediate", "phalanx-distal", "tip"]) {
      const joint = hand?.get(`${finger}-finger-${part}`);
      const p = joint && frame?.getJointPose?.(joint, space)?.transform.position;
      if (!p) return null;
      at.push(new THREE.Vector3(p.x, p.y, p.z));
    }
    sum += at[0].distanceTo(at[3]) / (at[0].distanceTo(at[1]) + at[1].distanceTo(at[2]) + at[2].distanceTo(at[3]));
  }
  return sum / 3;
}

export class Hands {
  constructor(rig) {
    this.rig = rig;
    this.pinching = new Set(); // "left", "right"
    this.pinches = []; // which hands began to pinch since the menu last asked
    this.since = null; // when both began, or null
    this.done = false; // this pinch has opened the menu already
    this.held = {}; // which gesture buttons were down last time, for each hand
    this.gestures = null; // whether the browser has them; null until a hand has been seen
    this.walking = {}; // hands whose swipes move the viewer: { until, curled, open }
    this.steps = []; // under way: { along, start, done }
    // A spot on each hand grows while the pinch of both is held, to show that it was noticed.
    // Smaller ones show that swipes are on.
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
    this.held = {};
    this.stopWalking();
    for (const spot of this.spots) spot.visible = false;
  }

  stopWalking() {
    this.walking = {};
    this.steps = [];
  }

  // The gestures that began since the last frame, as [hand, gesture].
  begun(session) {
    const now = [];
    for (const s of session.inputSources) {
      if (!isHand(s) || !s.gamepad) continue;
      this.gestures = s.gamepad.buttons.length > 9;
      const before = this.held[s.handedness];
      const held = this.held[s.handedness] = {};
      for (const [i, name] of Object.entries(GESTURES)) {
        held[name] = s.gamepad.buttons[i]?.pressed ?? false;
        // One that was down already when the hand appeared doesn't count.
        if (held[name] && before && !before[name]) now.push([s.handedness, name]);
      }
    }
    return now;
  }

  // Call every VR frame, before opens(). True when the left hand asked for the menu.
  // A thumb tap turns that hand's swipes on, so that fidgeting or holding a cup doesn't move the
  // viewer. Opening the hand turns them off.
  move(frame, space, session, camera, allowed) {
    const begun = this.begun(session);
    const now = performance.now();
    if (!allowed) this.stopWalking();
    for (const [side, walk] of Object.entries(this.walking)) {
      const source = [...session.inputSources].find((s) => s.handedness === side && isHand(s));
      const straight = straightness(source?.hand, frame, space);
      if (straight !== null && straight < 0.85) walk.curled = true; // a tap with an open hand is fine too
      if (straight === null || straight < 0.92) walk.open = null;
      else if (walk.curled) walk.open ??= now;
      if (now > walk.until || (walk.open !== null && now - walk.open > OPEN)) delete this.walking[side];
    }
    if (allowed) for (const [side, name] of begun) {
      if (name === "menu" || (name !== "tap" && !this.walking[side])) continue;
      this.walking[side] ??= { curled: false, open: null };
      this.walking[side].until = now + WALK_FOR;
      if (name === "tap") continue;
      const sideways = name === "left" || name === "right";
      const sign = name === "forward" || name === "right" ? 1 : -1;
      if (side === "left" && sideways) { this.turn(camera, -sign * TURN); continue; }
      // The left hand walks, and the right hand goes up, down and sideways.
      const along = new THREE.Vector3(0, sign * RISE, 0);
      if (side === "left" || sideways) {
        along.set(sideways ? 1 : 0, 0, sideways ? 0 : -1).applyQuaternion(camera.quaternion).setY(0);
        if (along.lengthSq() < 1e-6) continue; // looking straight up or down
        along.normalize().applyQuaternion(this.rig.quaternion).multiplyScalar(sign * STEP);
      }
      this.steps.push({ along, start: now, done: 0 });
    }
    for (const step of this.steps) {
      const t = Math.min(1, (now - step.start) / GLIDE);
      const done = t * (2 - t); // slows down at the end
      this.rig.position.addScaledVector(step.along, done - step.done);
      step.done = done;
    }
    this.steps = this.steps.filter((step) => step.done < 1);
    return begun.some(([, name]) => name === "menu");
  }

  // Turn around the head, not around the middle of the room.
  turn(camera, angle) {
    const head = () => camera.position.clone().applyQuaternion(this.rig.quaternion);
    const before = head();
    this.rig.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), angle));
    this.rig.position.add(before).sub(head());
  }

  takePinches() { return this.pinches.splice(0); }

  // Call every VR frame. True once, when both hands have pinched in view for long enough.
  opens(frame, space, session, camera, allowed) {
    const ahead = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    const seen = ["left", "right"].map((side, i) => {
      if (!this.walking[side] && !this.pinching.has(side)) return false;
      const source = [...session.inputSources].find((s) => s.handedness === side && isHand(s));
      const pose = source && frame?.getPose(source.targetRaySpace, space);
      if (!pose) return false;
      const { x, y, z } = pose.transform.position;
      this.spots[i].position.set(x, y, z);
      return true;
    });
    const both = allowed && ["left", "right"].every((side, i) => seen[i] && this.pinching.has(side)
      && this.spots[i].position.clone().sub(camera.position).normalize().dot(ahead) > IN_VIEW);
    if (!both) this.since = null;
    if (!this.pinching.size) this.done = false;
    const now = performance.now();
    if (both && !this.done) this.since ??= now;
    const held = this.since === null ? 0 : (now - this.since) / HOLD;
    this.spots.forEach((spot, i) => {
      spot.visible = seen[i] && held < 1 && (held > 0 || Boolean(this.walking[["left", "right"][i]]));
      spot.scale.setScalar(0.3 + 0.7 * held);
    });
    if (held < 1) return false;
    this.since = null;
    this.done = true;
    return true;
  }
}
