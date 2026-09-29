/**
 * precip.test.ts — headless proof that GPU rain/snow can never enter the loft.
 *
 * Method (both, per layer, after the real createPrecip()/update() call path
 * with the camera placed at several points INSIDE the room):
 *   A. analytic: every quad vertex is centre + axis·len·y + side·width·x with
 *      unit axis/side, and centre ∈ [uBoxMin, uBoxMin+uBox) by the mod wrap,
 *      so z ≥ uBoxMin.z − len − width/2 (minReachableZ). Must be ≥ 7.3.
 *   B. sampling: the JS isomorph of the shader wrap (particleCentre) is
 *      evaluated for EVERY instance seed at many times (incl. large t); each
 *      centre minus the worst-case extrusion must be ≥ 7.3.
 *   C. structural: the shader really contains WRAP_GLSL (the line the isomorph
 *      mirrors) and references no camera-derived term for position.
 * Run: node --experimental-strip-types src/world/precip.test.ts
 */
import * as THREE from 'three';
import { createPrecip, particleCentre, minReachableZ, VERT, WRAP_GLSL, WINDOW_Z_LIMIT } from './precip.ts';

let pass = 0, fail = 0;
const ok = (c: boolean, msg: string) => { if (c) pass++; else { fail++; console.log('FAIL', msg); } };

// C. structural
ok(VERT.includes(WRAP_GLSL), 'shader contains the wrap line mirrored by particleCentre');
ok(!/uCam|cameraPosition/.test(VERT), 'shader position has no camera term');

const cams = [
  new THREE.Vector3(0, 1.7, 5.6),   // at the window (measure.py window_city)
  new THREE.Vector3(1.5, 1.7, 3.5), // interior view
  new THREE.Vector3(-5, 5, -6),     // back corner, mezzanine height
  new THREE.Vector3(5.5, 0.5, 6.8), // pressed against the glass
];
const times = [0, 0.37, 1, 7.3, 60, 613.2, 3600.5, 86400.25];

for (const quality of [0.3, 1, 1.5]) {
  const scene = new THREE.Scene();
  const precip = createPrecip(scene, { quality });
  for (const pos of cams) {
    const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.05, 2000);
    cam.position.copy(pos);
    cam.updateMatrixWorld();
    for (const state of [{ rain: 1, snow: 0 }, { rain: 0, snow: 1 }]) {
      for (const t of times) {
        precip.update(t, 1 / 60, state, cam);
        for (const layer of precip.layers) {
          const u = layer.mat.uniforms;
          const zBound = minReachableZ(u);
          ok(zBound >= WINDOW_Z_LIMIT,
            `A q=${quality} cam=${pos.toArray()} t=${t} ${layer.name}: minReachableZ ${zBound.toFixed(3)} < ${WINDOW_Z_LIMIT}`);
          const ext = (u.uLen.value as number) + 0.5 * (u.uWidth.value as number);
          const n = layer.seeds.length / 4;
          let minZ = Infinity;
          for (let i = 0; i < n; i++) {
            const c = particleCentre(u, layer.seeds.subarray(i * 4, i * 4 + 4), t);
            if (c[2] - ext < minZ) minZ = c[2] - ext;
          }
          ok(minZ >= WINDOW_Z_LIMIT,
            `B q=${quality} cam=${pos.toArray()} t=${t} ${layer.name}: sampled min vertex z ${minZ.toFixed(3)} < ${WINDOW_Z_LIMIT}`);
        }
      }
    }
  }
  // low quality must actually be fewer particles than high
  if (quality === 0.3) {
    const lowTotal = precip.layers.reduce((s, l) => s + l.seeds.length / 4, 0);
    const hi = createPrecip(new THREE.Scene(), { quality: 1 });
    const hiTotal = hi.layers.reduce((s, l) => s + l.seeds.length / 4, 0);
    ok(lowTotal < hiTotal * 0.5, `low quality particle total ${lowTotal} not < half of high ${hiTotal}`);
  }
}

// density semantics: off → nothing visible; snow → rain layers hidden
{
  const precip = createPrecip(new THREE.Scene(), { quality: 1 });
  precip.update(0, 1 / 60, { rain: 0, snow: 0 });
  ok(precip.layers.every((l) => !l.mesh.visible), 'off → all layers hidden');
  for (let i = 0; i < 300; i++) precip.update(i / 60, 1 / 60, { rain: 0, snow: 1 });
  ok(precip.layers.filter((l) => l.name.startsWith('PrecipRain')).every((l) => !l.mesh.visible),
    'snow (after ease) → rain layers hidden');
  ok(precip.layers.filter((l) => l.name.startsWith('PrecipSnow')).every((l) => l.mesh.visible),
    'snow → snow layers visible');
}

console.log(`precip containment: ${pass} passed, ${fail} failed`);
console.log(fail === 0 ? 'RESULT precip_containment: PASS' : 'RESULT precip_containment: FAIL');
if (fail) process.exit(1);
