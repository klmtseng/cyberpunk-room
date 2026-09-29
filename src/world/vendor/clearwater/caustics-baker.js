// Vendored into cyberpunk-room 2026-09-30 from threejs-water-kit/src/clearwater/caustics-baker.js (unmodified below this
// line). Upstream: github.com/Aureliengmz/clearwater @ 4bc8261, MIT (c) 2026 Lumaris — see ./LICENSE.
// caustics-baker.js — refracted-grid caustics with physically based energy (three.js port).
// A G×G grid of surface points refracts the sun ray down to a plane at `depth`; each vertex lands at its
// hit point in the caustics texture, and the fragment shader measures (source area / landed area) with
// dFdx/dFdy — the energy focusing ratio. Flat water = 1.0 everywhere, focused light > 1 (clamped at 40).
// Additive blending, 9 instances wrap the torus so the result tiles seamlessly.
// Dispersion: three draws with IOR 1.3315 / 1.3335 / 1.3365 into R / G / B; the whole pattern is
// registered by the green flat-surface refraction shift (`shift`) so only coloured fringes remain.
//
// Ported from Aureliengmz/clearwater index.html:283-340 (MIT, Copyright (c) 2026 Lumaris, commit 4bc8261).
import * as THREE from 'three';
import { floatRT, withState, PASS_CAMERA } from './gpu-pass.js';

export const CAUSTICS_DEFAULTS = {
  resolution: 1024,      // C, texture size. Mobile: 512
  grid: 256,             // G, refracted grid resolution. Mobile: 128
  dispersion: true,      // false = one draw, same energy written to R,G,B. Mobile: false
  iors: [1.3315, 1.3335, 1.3365],
  maxIntensity: 40.0,
};

const CAUS_VS = /* glsl */`
precision highp float; precision highp sampler2D;
in vec3 position;               // grid uv in .xy
uniform sampler2D uSurf; uniform float uL, uDepth, uIor; uniform vec3 uSun; uniform vec2 uShift;
out vec2 vSrc;
void main(){
  vec2 aUV = position.xy;
  ivec2 off = ivec2(gl_InstanceID % 3 - 1, gl_InstanceID / 3 - 1);
  vec4 s = textureLod(uSurf, aUV, 0.0);
  vec3 n = normalize(vec3(-s.y, 1.0, -s.z));
  vec3 r = refract(-uSun, n, 1.0/uIor);
  vec3 P = vec3(aUV.x*uL, s.x, aUV.y*uL);
  vec3 F = P + r*((-uDepth - s.x)/r.y);
  vSrc = aUV*uL;
  vec2 c = (F.xz - uShift)/uL + vec2(off);
  gl_Position = vec4(c*2.0-1.0, 0.0, 1.0);
}`;
const CAUS_FS = /* glsl */`
precision highp float;
in vec2 vSrc; out vec4 o; uniform float uNorm, uMax; uniform vec4 uMask;
void main(){
  vec2 a = dFdx(vSrc), b = dFdy(vSrc);
  float area = abs(a.x*b.y - a.y*b.x);
  float I = min(area*uNorm, uMax);
  o = vec4(I) * uMask;       // uMask replaces gl.colorMask (additive blend => equivalent)
}`;

export class CausticsBaker {
  constructor(renderer, options = {}) {
    const o = { ...CAUSTICS_DEFAULTS, ...options };
    this.options = o; this.renderer = renderer;
    const C = o.resolution, G = o.grid;
    const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    this.target = floatRT(C, C, { type: THREE.HalfFloatType, wrap: THREE.RepeatWrapping, mip: true, anisotropy: aniso });
    this.shift = new THREE.Vector2();

    const geo = new THREE.InstancedBufferGeometry();
    const v = new Float32Array((G + 1) * (G + 1) * 3); let k = 0;
    for (let j = 0; j <= G; j++) for (let i = 0; i <= G; i++) { v[k++] = i / G; v[k++] = j / G; v[k++] = 0; }
    const idx = new Uint32Array(G * G * 6); k = 0;
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      const a = j * (G + 1) + i, b = a + 1, c = a + G + 1, d = c + 1;
      idx[k++] = a; idx[k++] = b; idx[k++] = c; idx[k++] = b; idx[k++] = d; idx[k++] = c;
    }
    geo.setAttribute('position', new THREE.BufferAttribute(v, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.instanceCount = 9;
    this.geometry = geo;

    this.scene = new THREE.Scene();
    this.materials = [];
    const channels = o.dispersion
      ? [[o.iors[0], [1, 0, 0, 0]], [o.iors[1], [0, 1, 0, 0]], [o.iors[2], [0, 0, 1, 0]]]
      : [[o.iors[1], [1, 1, 1, 0]]];
    for (const [ior, mask] of channels) {
      const m = new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3, vertexShader: CAUS_VS, fragmentShader: CAUS_FS,
        uniforms: {
          uSurf: { value: null }, uL: { value: 4.6 }, uDepth: { value: 1.6 }, uIor: { value: ior },
          uSun: { value: new THREE.Vector3(0, 1, 0) }, uShift: { value: this.shift },
          uNorm: { value: 1 }, uMax: { value: o.maxIntensity }, uMask: { value: new THREE.Vector4(...mask) },
        },
        blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
        blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
        blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
        depthTest: false, depthWrite: false, side: THREE.DoubleSide, transparent: false, forceSinglePass: true,
      });
      const mesh = new THREE.Mesh(geo, m);
      mesh.frustumCulled = false;
      this.scene.add(mesh);
      this.materials.push(m);
    }
  }

  /** RGBA16F caustics energy, RepeatWrapping, mipmapped; flat water = 1.0. Tile size = `patch` metres. */
  get texture() { return this.target.texture; }

  /**
   * @param {object} p
   * @param {THREE.Texture} p.surface  texture with (h, dh/dx, dh/dz) in .rgb (FFTSurface.texture, or any baked height field)
   * @param {number} p.patch           metres covered by one tile of `surface`
   * @param {number} p.depth           depth of the receiving plane (m, positive)
   * @param {THREE.Vector3} p.sunDir   unit vector pointing TO the sun
   */
  update({ surface, patch = 4.6, depth = 1.6, sunDir }) {
    const C = this.options.resolution;
    const iorG = this.options.iors[1];
    // flat-surface green refraction shift keeps the pattern registered (index.html:330-334)
    const sy = sunDir.y, sinI = Math.sqrt(Math.max(0, 1 - sy * sy)), sinT = sinI / iorG, cosT = Math.sqrt(1 - sinT * sinT);
    const hd = Math.hypot(sunDir.x, sunDir.z) || 1, tanT = sinT / cosT;
    this.shift.set(-sunDir.x / hd * depth * tanT, -sunDir.z / hd * depth * tanT);
    for (const m of this.materials) {
      const u = m.uniforms;
      u.uSurf.value = surface; u.uL.value = patch; u.uDepth.value = depth;
      u.uSun.value.copy(sunDir); u.uNorm.value = (C / patch) * (C / patch);
      m.uniformsNeedUpdate = true;
    }
    this.patch = patch;
    const r = this.renderer;
    withState(r, () => {
      r.setRenderTarget(this.target);
      r.setClearColor(0x000000, 0);
      r.clear(true, false, false);
      r.render(this.scene, PASS_CAMERA);   // mip chain regenerated by three after this render
    });
  }

  dispose() { this.target.dispose(); this.geometry.dispose(); for (const m of this.materials) m.dispose(); }
}
