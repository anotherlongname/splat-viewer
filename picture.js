// A small picture of the open scene for the scene list, made the first time the scene is shown.
import * as THREE from "three";

const WIDTH = 480;
const HEIGHT = 300;
const NEAR_SEAT = 1; // metres

// The splats are sorted by distance from where the head last was, so the picture is taken from
// exactly there. Wait until the sort on show is of this scene, with the viewer at the seat.
export function canTakePicture(spark, mesh, seat) {
  const { display, current, sortedCenter: from } = spark;
  return spark.activeSplats > 0 && !spark.sorting && display === current
    && display.mapping.some((m) => m.node === mesh)
    && Math.hypot(from.x - seat.position[0], from.z - seat.position[2]) < NEAR_SEAT;
}

// Call it between frames, not during one. Works with VR running or not.
export async function takePicture(renderer, scene, spark, seat) {
  const camera = new THREE.PerspectiveCamera(65, WIDTH / HEIGHT, 0.05, 500);
  camera.position.copy(spark.sortedCenter);
  camera.rotation.y = THREE.MathUtils.degToRad(seat.facing);
  const target = new THREE.WebGLRenderTarget(WIDTH, HEIGHT, {
    colorSpace: THREE.SRGBColorSpace, internalFormat: "RGBA8", // or the chip would convert the colours again
  });
  target.isXRRenderTarget = true; // three.js and Spark then use the same colours as in the headset

  const before = { target: renderer.getRenderTarget(), xr: renderer.xr.enabled, update: spark.autoUpdate };
  const pixels = new Uint8Array(WIDTH * HEIGHT * 4);
  let read;
  try {
    renderer.xr.enabled = false; // or it would draw both eyes
    spark.autoUpdate = false; // and Spark would re-sort for this camera
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    read = renderer.readRenderTargetPixelsAsync(target, 0, 0, WIDTH, HEIGHT, pixels);
  } finally {
    renderer.setRenderTarget(before.target);
    renderer.xr.enabled = before.xr;
    spark.autoUpdate = before.update;
  }
  try { await read; } finally { target.dispose(); }

  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const image = new ImageData(WIDTH, HEIGHT);
  for (let y = 0; y < HEIGHT; y++) { // WebGL's rows run from the bottom up
    image.data.set(pixels.subarray((HEIGHT - 1 - y) * WIDTH * 4, (HEIGHT - y) * WIDTH * 4), y * WIDTH * 4);
  }
  for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
  canvas.getContext("2d").putImageData(image, 0, 0);
  const picture = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.82));
  if (!picture) throw new Error("The picture couldn't be made.");
  return picture;
}
