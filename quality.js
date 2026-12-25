// Two quality levels that can change while VR is running. "Immersive" is the full scene.
// "Background" leaves the headset room for a video or other flat window.
import * as THREE from "three";

const RESTORE_DELAY = 1500; // ms; stops quick focus changes flickering the quality

export class Quality {
  constructor(spark, { stdDev, background }) {
    this.spark = spark;
    this.full = { stdDev, viewScale: 1, splats: 0 }; // splats 0 = all of them
    this.light = background;
    this.background = false; // chosen by hand
    this.windowOpen = false; // a Quest menu or window has focus
    this.current = this.full;
    this.lodReady = false;
  }

  get active() { return this.background || this.windowOpen ? this.light : this.full; }

  // Merges splats into larger ones, on a worker, so fewer can be drawn without holes.
  // Spark would normally re-pick them whenever the head moves, which shows as flicker.
  // Instead they are picked once, evenly all round from the middle of the scene, and kept.
  async prepare(mesh, eye) {
    this.mesh = mesh;
    mesh.enableLod = false;
    await mesh.createLodSplats();
    const { spark } = this;
    spark.lodPosOverride = eye;
    spark.lodQuatOverride = new THREE.Quaternion();
    spark.coneFoveate = spark.behindFoveate = 1;
    spark.lodSplatCount = this.light.splats;
    mesh.enableLod = true;
    while (!spark.lodInstances.has(mesh)) await new Promise((done) => setTimeout(done, 50));
    spark.enableDriveLod = false;
    this.lodReady = true;
    this.apply();
  }

  setBackground(on) { this.background = on; this.apply(); }

  setWindowOpen(open) {
    clearTimeout(this.timer);
    if (open) { this.windowOpen = true; this.apply(); }
    else this.timer = setTimeout(() => { this.windowOpen = false; this.apply(); }, RESTORE_DELAY);
  }

  reset() { clearTimeout(this.timer); this.windowOpen = false; this.apply(); }

  apply() {
    const q = this.current = this.active;
    this.spark.maxStdDev = q.stdDev;
    if (this.lodReady) this.mesh.enableLod = q.splats > 0;
  }

  // The headset applies this to the next frame. Browsers without it ignore it.
  scaleViews(frame, space) {
    for (const view of frame?.getViewerPose(space)?.views ?? []) view.requestViewportScale?.(this.current.viewScale);
  }
}
