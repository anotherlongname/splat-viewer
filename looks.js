// Looks (time of day and weather) and distance mist for any scene. The light in a splat is baked
// in, so these recolour it: they set a mood, but can't move the sun or its shadows.
import * as THREE from "three";
import { dyno } from "@sparkjsdev/spark";

// Colours are multiplied by the tint. `lamps` is how strongly a scene's lamps shine, and `sound`
// which of its sounds plays. `fireflies` is how bright they are. Dusk is the evening mode that was tuned on the headset.
const look = (id, name, tint, sky, saturation, lamps, sound, fireflies = 0) => ({
  id, name, tint: new THREE.Color(...tint), sky: new THREE.Color(sky), saturation, lamps, sound, fireflies,
});
export const LOOKS = [
  look("day", "Day", [1, 1, 1], 0xaec6d8, 1, 0, "day"),
  look("golden", "Golden hour", [1, 0.86, 0.65], 0xe6c9a2, 1.08, 0, "day"),
  look("dusk", "Dusk", [0.3, 0.34, 0.5], 0x141d30, 1, 1, "evening", 0.7),
  look("night", "Night", [0.13, 0.16, 0.27], 0x070b16, 0.35, 1.7, "evening", 0.88),
  look("overcast", "Overcast", [0.76, 0.8, 0.84], 0xa9b0b5, 0.5, 0, "day"),
];
// `density` is how much of what is left each metre hides, beyond MIST_START.
export const MISTS = [
  { id: "off", name: "Mist off", density: 0 },
  { id: "light", name: "Light mist", density: 0.02 },
  { id: "thick", name: "Thick mist", density: 0.07 },
];
const MIST_START = 3; // metres; anything closer stays clear

// Scenes used to remember only { evening }, and links still can say light=evening.
export const findLook = ({ look, evening } = {}) =>
  LOOKS.find((l) => l.id === look) ?? LOOKS.find((l) => l.id === (evening ? "dusk" : "day"));
export const findMist = (id) => MISTS.find((m) => m.id === id) ?? MISTS[0];
export const after = (list, item) => list[(list.indexOf(item) + 1) % list.length];

// Mist is worked out as splats are drawn, from the eye, so it needs no re-sorting as the head
// moves and holds still in background quality.
export function addMist(material) {
  const place = "vRgba = rgba;"; // once in Spark 2.4's vertex shader, where viewCenter is known
  const parts = material.vertexShader.split(place);
  if (parts.length !== 2) { console.warn("Mist isn't available: Spark's shader has changed."); return undefined; }
  const uniforms = { mistDensity: { value: 0 }, mistColor: { value: new THREE.Vector3() } };
  material.vertexShader = parts.join(`${place}
    if (mistDensity > 0.0) {
      float hidden = 1.0 - exp(-mistDensity * max(0.0, length(viewCenter) - ${MIST_START.toFixed(1)}));
      vRgba.rgb = mix(vRgba.rgb, mistColor, hidden);
    }`).replace("void main()", "uniform float mistDensity;\nuniform vec3 mistColor;\nvoid main()");
  Object.assign(material.uniforms, uniforms);
  material.needsUpdate = true;
  return uniforms;
}

// Colour strength can't be a tint, so it goes in as Spark prepares the splats, before the lamps.
export function addSaturation(mesh) {
  const amount = dyno.dynoFloat(1);
  mesh.objectModifier = dyno.dynoBlock({ gsplat: dyno.Gsplat }, { gsplat: dyno.Gsplat }, ({ gsplat }) => {
    const changed = new dyno.Dyno({
      inTypes: { gsplat: dyno.Gsplat, amount: "float" },
      outTypes: { gsplat: dyno.Gsplat },
      statements: ({ inputs, outputs }) => dyno.unindentLines(`
        ${outputs.gsplat} = ${inputs.gsplat};
        float grey = dot(${inputs.gsplat}.rgba.rgb, vec3(0.299, 0.587, 0.114));
        ${outputs.gsplat}.rgba.rgb = max(vec3(0.0), mix(vec3(grey), ${inputs.gsplat}.rgba.rgb, ${inputs.amount}));
      `),
    });
    return { gsplat: changed.apply({ gsplat, amount }).gsplat };
  });
  mesh.updateGenerator();
  return amount;
}
