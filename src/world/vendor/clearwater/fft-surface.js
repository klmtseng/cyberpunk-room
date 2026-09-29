// Vendored into cyberpunk-room 2026-09-30 from threejs-water-kit/src/clearwater/fft-surface.js (unmodified below this
// line). Upstream: github.com/Aureliengmz/clearwater @ 4bc8261, MIT (c) 2026 Lumaris — see ./LICENSE.
// fft-surface.js — Tessendorf-style FFT water surface on the GPU (three.js port).
// Output: a tileable RGBA16F texture with mipmaps:
//   .r = h (m)   .g = dh/dx   .b = dh/dz   .a = |grad h|^2   (mip average of .a = E[s^2] -> LEAN variance)
//
// Ported from Aureliengmz/clearwater index.html:127-229 (MIT, Copyright (c) 2026 Lumaris, commit 4bc8261).
// The spectrum is hand-shaped (log-gaussian peak + short-wave tail + swell band, / k^4) and then
// normalised to a target RMS *slope*, because caustics and glints only depend on slope.
import * as THREE from 'three';
import { FullscreenPass, floatRT, withState, canRenderFloat32 } from './gpu-pass.js';

function mulberry(a) {
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

export const FFT_SURFACE_DEFAULTS = {
  size: 256,            // N (power of two). Mobile: 128
  patch: 4.6,           // L, metres per tile
  targetSlope: 0.078,   // RMS slope the whole spectrum is scaled to
  windDir: [0.8, 0.6],
  peakWavelength: 0.62, // m
  cutWavelength: 0.045, // m
  swellWavelength: 1.6, // m
  loopSeconds: 60,      // quantise dispersion so the animation loops; 0 = off
  seed: 7,
  fftType: 'auto',      // 'auto' | 'float' | 'half' — intermediate FFT precision
};

export class FFTSurface {
  constructor(renderer, options = {}) {
    const o = { ...FFT_SURFACE_DEFAULTS, ...options };
    this.options = o;
    this.renderer = renderer;
    const N = o.size;
    const LOGN = Math.round(Math.log2(N));
    if (1 << LOGN !== N) throw new Error('FFTSurface: size must be a power of two');
    this.size = N; this.logN = LOGN; this.patch = o.patch;

    const fftType = o.fftType === 'half' ? THREE.HalfFloatType
      : o.fftType === 'float' ? THREE.FloatType
      : (canRenderFloat32(renderer) ? THREE.FloatType : THREE.HalfFloatType);
    this.fftA = floatRT(N, N, { type: fftType, filter: THREE.NearestFilter, wrap: THREE.RepeatWrapping });
    this.fftB = floatRT(N, N, { type: fftType, filter: THREE.NearestFilter, wrap: THREE.RepeatWrapping });
    const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    this.target = floatRT(N, N, { type: THREE.HalfFloatType, wrap: THREE.RepeatWrapping, mip: true, anisotropy: aniso });

    this.h0 = this._buildH0();

    const f = (x) => x.toFixed(1);
    this.specPass = new FullscreenPass(/* glsl */`
uniform sampler2D uH0; uniform float uT, uL, uLoop;
vec2 cmul(vec2 a, vec2 b){ return vec2(a.x*b.x-a.y*b.y, a.x*b.y+a.y*b.x); }
void main(){
  ivec2 id = ivec2(gl_FragCoord.xy);
  vec4 s = texelFetch(uH0, id, 0);
  vec2 n = vec2(id); n -= step(${f(N / 2)}, n) * ${f(N)};
  vec2 k = 6.28318530718*n/uL; float kl = length(k);
  float w = sqrt(9.81*kl + 7.4e-5*kl*kl*kl);
  if (uLoop > 0.0){ float w0 = 6.28318530718/uLoop; w = floor(w/w0)*w0; }
  float c = cos(w*uT), sn = sin(w*uT);
  vec2 H = cmul(s.xy, vec2(c,sn)) + cmul(s.zw, vec2(c,-sn));
  vec2 C1 = H - k.x*H;                    // h + i*dh/dx
  vec2 C2 = vec2(-k.y*H.y, k.y*H.x);      // dh/dz
  o = vec4(C1, C2);
}`, { uH0: { value: this.h0 }, uT: { value: 0 }, uL: { value: o.patch }, uLoop: { value: o.loopSeconds } });

    this.fftPass = new FullscreenPass(/* glsl */`
uniform sampler2D uSrc; uniform int uP, uHoriz;
vec2 cmul(vec2 a, vec2 b){ return vec2(a.x*b.x-a.y*b.y, a.x*b.y+a.y*b.x); }
void main(){
  ivec2 id = ivec2(gl_FragCoord.xy);
  int j = uHoriz==1 ? id.x : id.y;
  int k = j & (uP-1);
  int i = ((j - (j & (2*uP-1))) >> 1) + k;
  bool y1 = (j & uP) != 0;
  ivec2 a = uHoriz==1 ? ivec2(i, id.y) : ivec2(id.x, i);
  ivec2 b = uHoriz==1 ? ivec2(i+${N / 2}, id.y) : ivec2(id.x, i+${N / 2});
  vec4 x0 = texelFetch(uSrc, a, 0), x1 = texelFetch(uSrc, b, 0);
  float ang = 3.14159265359*float(k)/float(uP);
  vec2 w = vec2(cos(ang), sin(ang));
  vec4 wx = vec4(cmul(w,x1.xy), cmul(w,x1.zw));
  o = y1 ? x0-wx : x0+wx;
}`, { uSrc: { value: null }, uP: { value: 1 }, uHoriz: { value: 1 } });

    this.resolvePass = new FullscreenPass(/* glsl */`
uniform sampler2D uSrc;
void main(){
  vec4 s = texelFetch(uSrc, ivec2(gl_FragCoord.xy), 0);
  vec2 sl = vec2(s.y, s.z);
  o = vec4(s.x, sl, dot(sl,sl));
}`, { uSrc: { value: null } });
  }

  _buildH0() {
    const o = this.options, N = this.size, L = o.patch;
    const rnd = mulberry(o.seed);
    const gauss = () => { let u = 0, v = 0; while (!u) u = rnd(); v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    const kp = 2 * Math.PI / o.peakWavelength, kcut = 2 * Math.PI / o.cutWavelength, ksw = 2 * Math.PI / o.swellWavelength;
    const wl = Math.hypot(o.windDir[0], o.windDir[1]) || 1;
    const wd = [o.windDir[0] / wl, o.windDir[1] / wl];
    const re = new Float32Array(N * N), im = new Float32Array(N * N);
    let s2 = 0;
    for (let m = 0; m < N; m++) for (let n = 0; n < N; n++) {
      const nx = n < N / 2 ? n : n - N, nz = m < N / 2 ? m : m - N;
      const kx = 2 * Math.PI * nx / L, kz = 2 * Math.PI * nz / L, k = Math.hypot(kx, kz);
      let P = 0;
      if (k > 1e-6) {
        const lk = Math.log(k / kp);
        const bump = Math.exp(-0.5 * (lk / 0.36) ** 2);
        const tail = 0.035 * Math.exp(-((kp / k) ** 2)) * Math.exp(-((k / kcut) ** 2));
        const swell = 0.35 * Math.exp(-0.5 * (Math.log(k / ksw) / 0.3) ** 2);
        const c = (kx * wd[0] + kz * wd[1]) / k;
        const spread = (0.3 + 0.7 * c * c) * (c < 0 ? 0.35 : 1);
        P = (bump + tail + swell) * spread / (k * k * k * k);
      }
      const a = Math.sqrt(P / 2);
      const i = m * N + n; re[i] = gauss() * a; im[i] = gauss() * a;
      s2 += 2 * k * k * (re[i] * re[i] + im[i] * im[i]);
    }
    const sc = o.targetSlope / Math.sqrt(s2);
    const data = new Float32Array(N * N * 4);
    for (let m = 0; m < N; m++) for (let n = 0; n < N; n++) {
      const i = m * N + n, j = ((N - m) % N) * N + ((N - n) % N);
      data[i * 4] = re[i] * sc; data[i * 4 + 1] = im[i] * sc; data[i * 4 + 2] = re[j] * sc; data[i * 4 + 3] = -im[j] * sc;
    }
    const t = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.FloatType);
    t.minFilter = t.magFilter = THREE.NearestFilter;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    return t;
  }

  /** The surface texture: RGBA16F (h, dh/dx, dh/dz, |grad h|^2), RepeatWrapping, mipmapped. */
  get texture() { return this.target.texture; }

  /** Evaluate the spectrum at `time` seconds: 1 spectrum + 2*log2(N) FFT + 1 resolve pass. */
  update(time) {
    const r = this.renderer;
    withState(r, () => {
      this.specPass.uniforms.uT.value = time;
      this.specPass.render(r, this.fftA);
      let src = this.fftA, dst = this.fftB;
      const u = this.fftPass.uniforms;
      for (let horiz = 1; horiz >= 0; horiz--) for (let s = 0; s < this.logN; s++) {
        u.uSrc.value = src.texture; u.uP.value = 1 << s; u.uHoriz.value = horiz;
        this.fftPass.render(r, dst);
        [src, dst] = [dst, src];
      }
      this.resolvePass.uniforms.uSrc.value = src.texture;
      this.resolvePass.render(r, this.target); // three regenerates the mip chain after this render
    });
  }

  dispose() {
    for (const x of [this.fftA, this.fftB, this.target, this.h0, this.specPass, this.fftPass, this.resolvePass]) x.dispose();
  }
}

/**
 * GLSL chunk to sample an FFTSurface texture the way clearwater does (index.html:396-404, 437-460):
 * base tile + a rotated/scaled second layer (de-tiling) + a distance-faded third layer.
 *   float cwSurfHeight(sampler2D s, vec2 xz, float L)            -> height of layers 1+2
 *   vec3  cwSurfSlopeVar(sampler2D s, vec2 xz, float L, float dist) -> (dh/dx, dh/dz, sub-pixel slope variance)
 *   vec4  cwTexBSpline(sampler2D t, vec2 uv)                      -> cubic B-spline filtered fetch (4 taps)
 */
export const FFT_SURFACE_SAMPLE = /* glsl */`
vec4 cwTexBSpline(sampler2D t, vec2 uv){
  vec2 ts = vec2(textureSize(t,0)); vec2 p = uv*ts - 0.5; vec2 f = fract(p); p = floor(p);
  vec2 f2 = f*f, f3 = f2*f;
  vec2 w0 = (-f3 + 3.0*f2 - 3.0*f + 1.0)/6.0, w1 = (3.0*f3 - 6.0*f2 + 4.0)/6.0;
  vec2 w2 = (-3.0*f3 + 3.0*f2 + 3.0*f + 1.0)/6.0, w3 = f3/6.0;
  vec2 g0 = w0+w1, g1 = w2+w3; vec2 h0 = (w1/g0 - 0.5 + p)/ts, h1 = (w3/g1 + 1.5 + p)/ts;
  return (texture(t, vec2(h0.x,h0.y))*g0.x + texture(t, vec2(h1.x,h0.y))*g1.x)*g0.y
       + (texture(t, vec2(h0.x,h1.y))*g0.x + texture(t, vec2(h1.x,h1.y))*g1.x)*g1.y;
}
const mat2 CW_M  = mat2(0.8, -0.6, 0.6, 0.8);
const mat2 CW_M2 = mat2(0.28, 0.96, -0.96, 0.28);
const float CW_SC = 0.41, CW_WB = 0.10;
float cwSurfHeight(sampler2D s, vec2 xz, float L){
  vec4 A = texture(s, xz/L);
  vec4 B = texture(s, (CW_M*xz)/(L*CW_SC) + 0.37);
  return A.x + CW_WB*CW_SC*B.x;
}
vec3 cwSurfSlopeVar(sampler2D s, vec2 xz, float L, float dist){
  vec4 A = cwTexBSpline(s, xz/L);
  vec4 B = cwTexBSpline(s, (CW_M*xz)/(L*CW_SC) + 0.37);
  vec2 slope = A.yz + CW_WB*(transpose(CW_M)*B.yz);
  vec4 Cm = texture(s, (CW_M2*xz)/(L*0.13) + 0.71);
  slope += 0.13*exp(-dist*0.18)*(transpose(CW_M2)*Cm.yz);
  float var = max(A.w - dot(A.yz,A.yz), 0.0) + CW_WB*CW_WB*max(B.w - dot(B.yz,B.yz), 0.0);
  return vec3(slope, var);
}
`;
