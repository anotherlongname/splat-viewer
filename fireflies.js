// Fireflies that drift and blink around the viewer. Splats leave no depth behind to hide things
// with, so each firefly checks a coarse map of where the scene is solid, and only shows itself
// where nothing stands between it and the head. They never make Spark sort the splats again.
import * as THREE from "three";

const COUNT = 12;
const CELL = 0.2; // metres
const HALF = 20; // the map reaches this far from the middle of the scene
const LOW = -0.4, HIGH = 6;
const WIDE = Math.round((2 * HALF) / CELL);
const TALL = Math.round((HIGH - LOW) / CELL);
const SOLID = 40; // of the 255 that a cell's splats can add up to
const NEAR = 1.2, FAR = 9; // metres from the head
const WANDER = 0.45; // metres that one strays from its place
const COLOR = new THREE.Color(0.8, 1, 0.22);
const TURN = 2 * Math.PI;

const cellOf = (x, y, z) => {
  const [i, j, k] = [Math.floor((x + HALF) / CELL), Math.floor((y - LOW) / CELL), Math.floor((z + HALF) / CELL)];
  return i < 0 || j < 0 || k < 0 || i >= WIDE || j >= TALL || k >= WIDE ? -1 : (k * WIDE + i) * TALL + j;
};

export class Fireflies {
  constructor(scene, mesh) {
    this.scene = scene;
    this.mesh = mesh;
    this.map = null; // made when they are first wanted
    this.strength = 0;
    this.time = Math.random() * 100;
    this.flies = Array.from({ length: COUNT }, () => ({
      home: new THREE.Vector3(), at: new THREE.Vector3(), placed: false, clear: false, shown: 0,
      speed: 0.25 + 0.3 * Math.random(), offset: 100 * Math.random(), every: 4 + 5 * Math.random(),
    }));
  }

  // Go through the splats a few at a time, so that no frame has to wait long for it.
  async look() {
    this.looking = true;
    const { mesh } = this;
    mesh.updateMatrixWorld(true);
    const place = mesh.matrixWorld.clone();
    const size = place.getMaxScaleOnAxis();
    const splats = mesh.packedSplats ?? mesh.extSplats;
    const map = new Uint8Array(WIDE * WIDE * TALL);
    const p = new THREE.Vector3();
    const axes = [new THREE.Vector3(), new THREE.Vector3()];
    for (let i = 0; i < mesh.numSplats;) {
      const until = performance.now() + 2;
      for (; i < mesh.numSplats && performance.now() < until;) {
        for (const end = Math.min(i + 200, mesh.numSplats); i < end; i++) {
          const { center, scales, quaternion, opacity } = splats.getSplat(i);
          if (opacity < 0.1) continue;
          // A big flat splat, such as a piece of wall, fills more cells than the one in its middle.
          const long = ["x", "y", "z"].sort((a, b) => scales[b] - scales[a]).slice(0, 2);
          const steps = long.map((axis, n) => {
            const reach = Math.min(scales[axis] * size, 1.5);
            axes[n].set(0, 0, 0)[axis] = scales[axis] * Math.min(1, reach / (scales[axis] * size || 1));
            axes[n].applyQuaternion(quaternion);
            return Math.ceil(reach / CELL - 0.5);
          });
          const [a, b] = steps.map((s) => Math.max(0, s));
          for (let u = -a; u <= a; u++) for (let v = -b; v <= b; v++) {
            p.copy(center).addScaledVector(axes[0], a && u / a).addScaledVector(axes[1], b && v / b).applyMatrix4(place);
            const cell = cellOf(p.x, p.y, p.z);
            // Small faint splats count for little: a few specks in the air aren't a wall.
            if (cell >= 0) map[cell] = Math.min(255, map[cell] + 255 * opacity * Math.min(1, (scales[long[0]] * size) / 0.05) * 0.2);
          }
        }
      }
      await new Promise((done) => setTimeout(done, 6));
      if (this.mesh !== mesh) return; // the scene was closed
    }
    this.map = map;
    this.make();
  }

  make() {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    geometry.instanceCount = COUNT;
    this.spots = new THREE.InstancedBufferAttribute(new Float32Array(COUNT * 4), 4).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute("spot", this.spots); // place, and how bright
    this.glow = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
      uniforms: { color: { value: COLOR }, mist: { value: 0 } },
      vertexShader: `
        attribute vec4 spot;
        uniform float mist;
        varying vec2 across;
        varying float bright;
        void main() {
          vec4 at = viewMatrix * vec4(spot.xyz, 1.0);
          float away = length(at.xyz);
          across = position.xy;
          bright = spot.w * exp(-mist * max(0.0, away - 3.0));
          // Never less than a few pixels across, or it would shimmer.
          at.xy += position.xy * max(0.035, away * 0.011) * step(0.002, bright);
          gl_Position = projectionMatrix * at;
        }`,
      fragmentShader: `
        uniform vec3 color;
        varying vec2 across;
        varying float bright;
        void main() {
          float r = dot(across, across);
          if (r > 1.0) discard;
          float halo = (1.0 - r) * (1.0 - r);
          float core = smoothstep(0.09, 0.02, r);
          gl_FragColor = vec4((color * halo * 0.35 + mix(color, vec3(1.0), 0.45) * core) * bright, 1.0);
          #include <colorspace_fragment>
        }`,
      transparent: true, blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false, toneMapped: false,
    }));
    this.glow.renderOrder = 900; // after the splats, before the menu
    this.glow.frustumCulled = false;
  }

  solid(x, y, z) { const cell = cellOf(x, y, z); return cell < 0 || this.map[cell] >= SOLID; }

  // Whether nothing solid is between the head and there. Off the map counts as solid.
  sees(eye, to) {
    const steps = Math.ceil(eye.distanceTo(to) / (CELL / 2));
    for (let i = 3; i <= steps; i++) { // the first bit is the viewer's own place
      const k = i / steps;
      if (this.solid(eye.x + (to.x - eye.x) * k, eye.y + (to.y - eye.y) * k, eye.z + (to.z - eye.z) * k)) return false;
    }
    return true;
  }

  // Find a place for one: in the open, with room to drift, and in sight.
  settle(fly, eye) {
    const angle = TURN * Math.random();
    const away = Math.sqrt(NEAR ** 2 + Math.random() * (FAR ** 2 - NEAR ** 2)); // evenly over the ground
    const { home } = fly;
    home.set(eye.x + away * Math.cos(angle), 0.3 + Math.random() * (Math.max(2.2, eye.y + 0.4) - 0.3), eye.z + away * Math.sin(angle));
    for (const [x, y, z] of [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 0.5, 0], [0, -0.5, 0]]) {
      if (this.solid(home.x + x * WANDER, home.y + y * WANDER, home.z + z * WANDER)) return false;
    }
    return this.sees(eye, home);
  }

  // Call every frame. `strength` is 0 when they aren't wanted, and `mist` is its density.
  update(dt, eye, strength, mist) {
    const step = Math.min(dt, 0.1);
    this.strength += Math.max(-step, Math.min(step, strength - this.strength)); // a second to come and go
    if (this.strength <= 0) { this.glow?.removeFromParent(); return; }
    if (!this.map) {
      if (!this.looking) this.look().catch((e) => console.warn("Fireflies aren't available.", e));
      return;
    }
    if (!this.glow.parent) this.scene.add(this.glow);
    this.time += step;
    this.glow.material.uniforms.mist.value = mist;
    let tries = 12; // places to look at in one frame
    this.flies.forEach((fly, i) => {
      if (fly.placed && fly.shown <= 0 && (!fly.clear || fly.home.distanceTo(eye) > FAR + 1)) fly.placed = false;
      while (!fly.placed && tries-- > 0) fly.placed = fly.clear = this.settle(fly, eye);
      if (!fly.placed) { this.spots.setW(i, 0); return; }
      const t = this.time * fly.speed + fly.offset;
      fly.at.set(Math.sin(t * 1.3) + 0.4 * Math.sin(t * 3.1), 0.5 * Math.sin(t * 1.9 + 1) + 0.15 * Math.sin(t * 4.3), Math.cos(t * 1.1) + 0.4 * Math.cos(t * 2.7))
        .multiplyScalar(WANDER / 1.4).add(fly.home);
      fly.clear = !this.solid(fly.at.x, fly.at.y, fly.at.z) && this.sees(eye, fly.at);
      const wanted = fly.clear && fly.at.distanceTo(eye) < FAR + 1 ? 1 : 0;
      fly.shown = Math.max(0, Math.min(1, fly.shown + (wanted ? step * 1.5 : -step * 8)));
      // A glow that swells and dies away, then a dark spell.
      const pulse = Math.max(0, Math.sin((this.time / fly.every + fly.offset) * TURN)) ** 2;
      this.spots.setXYZW(i, fly.at.x, fly.at.y, fly.at.z, pulse * fly.shown * this.strength);
    });
    this.spots.needsUpdate = true;
  }

  close() {
    this.mesh = undefined;
    if (!this.glow) return;
    this.glow.removeFromParent();
    this.glow.geometry.dispose();
    this.glow.material.dispose();
  }
}
