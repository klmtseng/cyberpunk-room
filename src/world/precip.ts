/**
 * src/world/precip.ts — GPU rain / snow outside the window wall.
 *
 * Ported from hakoniwa/core/precip.js (our own project, MIT). Same technique:
 * a zero-CPU instanced quad whose position is a pure function of
 * (seed, time, anchor) — no per-frame JS loop, no buffer re-upload — and a
 * per-particle threshold so density fades continuously (amount 0.37 draws 37%
 * of the particles).
 *
 * Key difference from hakoniwa: there the wrap box follows the camera and has
 * no occlusion, which here would rain *inside the loft*. In this port every
 * layer wraps inside a FIXED world-space box (uBoxMin .. uBoxMin + uBox) that
 * lies entirely outside the window wall (z = +7). The camera is never an input
 * to particle position, so "no particle indoors" holds by construction:
 *
 *     centre      = mod(p - uBoxMin, uBox) + uBoxMin   ∈ [uBoxMin, uBoxMin + uBox)
 *     quad vertex = centre + axis·(len·y) + side·(width·x),  y∈[0,1], x∈[-½,½]
 *
 * with |axis| = |side| = 1 (view matrix is rigid), so every vertex has
 *     z ≥ uBoxMin.z − len − width/2.
 * `minReachableZ()` below computes exactly that bound; precip.test.ts asserts it
 * is ≥ 7.3 for every layer after update() and also samples the JS-isomorphic
 * wrap (`particleCentre`) over all instances.
 *
 * Two layers per kind: a dense NEAR slab right behind the glass (reads as
 * density from the window) and a sparse, larger-streak FAR volume over the
 * city. Both fade by camera distance so box edges never show a hard cut.
 */
import * as THREE from 'three';

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

/** The wrap line — shared verbatim by the shader and the unit test. */
export const WRAP_GLSL = 'p = mod(p - uBoxMin, uBox) + uBoxMin;';

export const VERT = /* glsl */`
  uniform float uTime, uAmount, uSpeed, uLen, uWidth, uWobble, uDrift;
  uniform float uFadeNear, uFadeFar;
  uniform vec3 uBox, uBoxMin;
  uniform vec2 uWind;
  attribute vec4 aSeed;
  varying float vAlpha;
  varying vec2 vUv;
  void main() {
    vUv = position.xy + vec2(0.5, 0.0);
    if (aSeed.w >= uAmount) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vAlpha = 0.0; return; }
    float spd = uSpeed * (0.75 + 0.5 * fract(aSeed.w * 97.13));
    vec3 p = aSeed.xyz * uBox;
    p.y -= uTime * spd;
    p.x += uTime * uWind.x * uDrift + sin(uTime * 1.3 + aSeed.x * 40.0) * uWobble;
    p.z += uTime * uWind.y * uDrift + cos(uTime * 1.1 + aSeed.z * 37.0) * uWobble;
    ${WRAP_GLSL}
    vec3 axis = normalize(vec3(uWind.x * uDrift, -spd, uWind.y * uDrift));
    vec4 mv = viewMatrix * vec4(p, 1.0);
    vec3 axisV = normalize((viewMatrix * vec4(axis, 0.0)).xyz);
    vec3 side = cross(axisV, normalize(-mv.xyz));
    side = length(side) > 1e-4 ? normalize(side) : vec3(1.0, 0.0, 0.0);
    vec3 v = mv.xyz + axisV * (position.y * uLen) + side * (position.x * uWidth);
    gl_Position = projectionMatrix * vec4(v, 1.0);
    float d = length(mv.xyz);
    // distance fade (hides box edges) + soft fade near the box's y faces
    vec3 q = (p - uBoxMin) / uBox;
    float edge = smoothstep(0.0, 0.08, q.y) * smoothstep(1.0, 0.92, q.y);
    vAlpha = (1.0 - smoothstep(uFadeNear, uFadeFar, d)) * smoothstep(0.3, 1.2, d) * edge;
  }`;

const FRAG = /* glsl */`
  uniform vec3 uColor;
  uniform float uOpacity, uRound;
  varying float vAlpha;
  varying vec2 vUv;
  void main() {
    float a = vAlpha * uOpacity;
    if (uRound > 0.5) {
      vec2 q = vUv - vec2(0.5);
      a *= 1.0 - smoothstep(0.25, 0.5, length(q));
    } else {
      a *= (1.0 - abs(vUv.x - 0.5) * 1.6) * smoothstep(0.0, 0.35, vUv.y);
    }
    if (a < 0.01) discard;
    gl_FragColor = vec4(uColor, a);
  }`;

export interface LayerParams {
  count: number;          // at quality 1
  seed: number;
  speed: number; len: number; width: number; wobble: number; drift: number;
  boxMin: [number, number, number];
  box: [number, number, number];
  fade: [number, number]; // camera-distance fade start/end
  color: number; opacity: number; round: boolean;
}

/** Window wall is z = +7; the glass sits at 6.98. Nothing may reach z < 7.3. */
export const WINDOW_Z_LIMIT = 7.3;

// Neon night: desaturated steel-blue streaks at low opacity pick up the city
// glow behind them instead of reading as white glow sticks.
export const LAYERS: Record<'rainNear' | 'rainFar' | 'snowNear' | 'snowFar', LayerParams> = {
  rainNear: {
    count: 15000, seed: 0x5eed01, speed: 17, len: 0.75, width: 0.014, wobble: 0, drift: 2.2,
    boxMin: [-24, -18, 8.2], box: [48, 40, 10], fade: [7, 11.5],
    color: 0x9fb8d8, opacity: 0.5, round: false,
  },
  rainFar: {
    count: 26000, seed: 0x5eed03, speed: 20, len: 2.6, width: 0.07, wobble: 0, drift: 2.2,
    boxMin: [-90, -70, 13], box: [180, 140, 77], fade: [45, 80],
    color: 0x7c93b8, opacity: 0.22, round: false,
  },
  snowNear: {
    count: 6000, seed: 0x5eed02, speed: 1.2, len: 0.06, width: 0.06, wobble: 0.35, drift: 0.7,
    boxMin: [-24, -18, 7.8], box: [48, 40, 10], fade: [7, 11.5],
    color: 0xe6ecf6, opacity: 0.85, round: true,
  },
  snowFar: {
    count: 12000, seed: 0x5eed04, speed: 1.6, len: 0.22, width: 0.22, wobble: 0.6, drift: 0.7,
    boxMin: [-90, -70, 13], box: [180, 140, 77], fade: [40, 75],
    color: 0xc9d3e6, opacity: 0.6, round: true,
  },
};

export interface PrecipLayer {
  name: string;
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  params: LayerParams;
  seeds: Float32Array;
}

function makeLayer(scene: THREE.Scene, name: string, params: LayerParams, quality: number): PrecipLayer {
  const count = Math.max(1, Math.round(params.count * quality));
  const base = new THREE.PlaneGeometry(1, 1, 1, 1);
  base.translate(0, 0.5, 0);           // y in [0,1] along the streak
  const geo = new THREE.InstancedBufferGeometry();
  geo.index = base.index;
  geo.setAttribute('position', base.getAttribute('position'));
  const rnd = lcg(params.seed);
  const seeds = new Float32Array(count * 4);
  for (let i = 0; i < count * 4; i++) seeds[i] = rnd();
  geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
  geo.instanceCount = count;
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 }, uAmount: { value: 0 },
      uSpeed: { value: params.speed }, uLen: { value: params.len }, uWidth: { value: params.width },
      uWobble: { value: params.wobble }, uDrift: { value: params.drift },
      uFadeNear: { value: params.fade[0] }, uFadeFar: { value: params.fade[1] },
      uBox: { value: new THREE.Vector3(...params.box) },
      uBoxMin: { value: new THREE.Vector3(...params.boxMin) },
      uWind: { value: new THREE.Vector2(0.55, -0.2) },
      uColor: { value: new THREE.Color(params.color) },
      uOpacity: { value: params.opacity },
      uRound: { value: params.round ? 1 : 0 },
    },
    vertexShader: VERT, fragmentShader: FRAG,
    transparent: true, depthWrite: false, depthTest: true,
    side: THREE.DoubleSide, fog: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.name = name;
  mesh.renderOrder = 10;
  mesh.visible = false;
  scene.add(mesh);
  return { name, mesh, mat, params, seeds };
}

export interface PrecipState { rain: number; snow: number }

export interface Precip {
  layers: PrecipLayer[];
  /** t = sim time (s); state = target amounts in [0,1]; dt for the density ease.
   *  `camera` is accepted (main.ts passes the real one) but deliberately NOT an
   *  input to particle position — that is what keeps precipitation outdoors.
   *  precip.test.ts drives update() with in-room cameras to catch a regression
   *  that re-anchors the wrap box to the camera (hakoniwa behaviour). */
  update: (t: number, dt: number, state: PrecipState, camera?: THREE.Camera) => void;
  /** current eased amounts (for tests / debugging) */
  amounts: () => PrecipState;
}

export function createPrecip(scene: THREE.Scene, { quality = 1 }: { quality?: number } = {}): Precip {
  const L = LAYERS;
  const layers = [
    makeLayer(scene, 'PrecipRainNear', L.rainNear, quality),
    makeLayer(scene, 'PrecipRainFar', L.rainFar, quality),
    makeLayer(scene, 'PrecipSnowNear', L.snowNear, quality),
    makeLayer(scene, 'PrecipSnowFar', L.snowFar, quality),
  ];
  const cur: PrecipState = { rain: 0, snow: 0 };
  let first = true;
  const update = (t: number, dt: number, s: PrecipState, _camera?: THREE.Camera) => {
    // ease density so weather changes thin/thicken instead of popping
    const k = first ? 1 : 1 - Math.exp(-dt * 2.5);
    first = false;
    cur.rain += (s.rain - cur.rain) * k;
    cur.snow += (s.snow - cur.snow) * k;
    for (const layer of layers) {
      const amt = layer.name.startsWith('PrecipRain') ? cur.rain : cur.snow;
      const u = layer.mat.uniforms;
      u.uTime.value = t;
      u.uAmount.value = amt;
      layer.mesh.visible = amt > 0.002;
    }
  };
  return { layers, update, amounts: () => ({ ...cur }) };
}

// ---------------------------------------------------------------------------
// JS isomorphs of the vertex shader (for the headless containment test)

const fract = (x: number) => x - Math.floor(x);
const glslMod = (x: number, y: number) => x - y * Math.floor(x / y);

/** Particle centre for instance seed (sx,sy,sz,sw) at time t, reading the
 *  layer's live uniforms — mirrors VERT line for line up to WRAP_GLSL. */
export function particleCentre(u: Record<string, THREE.IUniform>, seed: ArrayLike<number>, t: number): [number, number, number] {
  const box = u.uBox.value as THREE.Vector3;
  const bmin = u.uBoxMin.value as THREE.Vector3;
  const wind = u.uWind.value as THREE.Vector2;
  const drift = u.uDrift.value as number, wob = u.uWobble.value as number;
  const spd = (u.uSpeed.value as number) * (0.75 + 0.5 * fract(seed[3] * 97.13));
  let x = seed[0] * box.x, y = seed[1] * box.y, z = seed[2] * box.z;
  y -= t * spd;
  x += t * wind.x * drift + Math.sin(t * 1.3 + seed[0] * 40) * wob;
  z += t * wind.y * drift + Math.cos(t * 1.1 + seed[2] * 37) * wob;
  x = glslMod(x - bmin.x, box.x) + bmin.x;
  y = glslMod(y - bmin.y, box.y) + bmin.y;
  z = glslMod(z - bmin.z, box.z) + bmin.z;
  return [x, y, z];
}

/** Analytic lower bound on the world z of any vertex of any particle of the layer. */
export function minReachableZ(u: Record<string, THREE.IUniform>): number {
  const bmin = u.uBoxMin.value as THREE.Vector3;
  return bmin.z - (u.uLen.value as number) - 0.5 * (u.uWidth.value as number);
}
