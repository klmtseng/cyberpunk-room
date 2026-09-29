// lcd_water_sim.ts — the window LCD's "shallows" content: clearwater FFT water +
// caustics rendered from a slowly drifting top-down camera into a small RGBA8
// render target (display-referred 0..1, i.e. what an LCD would be *driven* with).
//
// Cost when on: FFT 128² (1 spectrum + 14 FFT + 1 resolve passes), caustics grid
// 128² × 9 instances into 512², one 512×228 shading pass. The caller throttles
// render() (window_display.ts, default 30 fps). Nothing here exists until the
// display is switched on: window_display.ts constructs this lazily and disposes
// it after fading out.
//
// Water optics, caustics and FFT: src/world/vendor/clearwater (MIT, Lumaris).
// The seabed here is procedural (no pebble texture) to keep the repo asset-free.

import * as THREE from 'three';
import { FFTSurface, FFT_SURFACE_SAMPLE } from './vendor/clearwater/fft-surface.js';
import { CausticsBaker } from './vendor/clearwater/caustics-baker.js';
import {
  CW_NOISE, FRESNEL_DIELECTRIC, GLINT_LEAN_BECKMANN, WATER_OPTICS, CAUSTIC_SAMPLE,
} from './vendor/clearwater/shallow-water-shading.js';
import { FullscreenPass, withState } from './vendor/clearwater/gpu-pass.js';

/** What window_display.ts needs from a content source (a fake one in tests). */
export interface LcdContent {
  readonly texture: THREE.Texture;
  /** render one content frame for time t (seconds) */
  render(t: number): void;
  dispose(): void;
}

const L = 4.6;          // FFT patch (m)
const DEPTH = 1.25;     // caustics receiver depth (m) ≈ mean bed depth below
const SUN_EL = 58 * Math.PI / 180, SUN_AZ = 20 * Math.PI / 180;   // high sun: dense caustics, top-down

export function createWaterContent(renderer: THREE.WebGLRenderer, width = 512, height = 228): LcdContent {
  // clearwater's mobile preset (CLEARWATER_MOBILE): FFT 128, caustics grid 128 / 512² / no dispersion
  const surf = new FFTSurface(renderer, { patch: L, size: 128 });
  const caus = new CausticsBaker(renderer, { grid: 128, resolution: 512, dispersion: false });
  const sun = new THREE.Vector3(
    Math.sin(SUN_AZ) * Math.cos(SUN_EL), Math.sin(SUN_EL), -Math.cos(SUN_AZ) * Math.cos(SUN_EL));

  const target = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.UnsignedByteType, format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    generateMipmaps: false, depthBuffer: false, stencilBuffer: false,
  });

  const pass = new FullscreenPass(
    CW_NOISE + FRESNEL_DIELECTRIC + GLINT_LEAN_BECKMANN + WATER_OPTICS + CAUSTIC_SAMPLE + FFT_SURFACE_SAMPLE + /* glsl */`
uniform sampler2D uSurf, uCaus;
uniform vec3 uCam, uSun;
uniform vec2 uCausShift, uAspectTan;
uniform float uL, uTime, uPitch;
const float IOR = 1.3335;
const vec3 SUNR = vec3(1.0, 0.92, 0.78) * 6.0;

// overcast-ish sky for the Fresnel reflection (camera never sees the horizon)
vec3 skyRefl(vec3 d){ return mix(vec3(0.55,0.68,0.80), vec3(0.16,0.34,0.62), pow(clamp(d.y,0.,1.), 0.5)); }

float floorDepth(vec2 xz){
  return 1.25 + 0.45*(cwVnoise(xz*0.22)-0.5) + 0.15*(cwVnoise(xz*0.9+7.0)-0.5);
}
// procedural bed: sand ripples with scattered rounded pebbles (replaces upstream's pebble JPEG)
vec3 bed(vec2 x, out float hgt){
  vec2 p = x*2.2; vec2 g = floor(p), f = fract(p);
  float best = 0.0; vec2 bid = g;
  for (int j=-1;j<=1;j++) for (int i=-1;i<=1;i++){
    vec2 o = vec2(float(i), float(j)); vec2 id = g+o;
    if (cwHash12(id+1.7) > 0.30) continue;                 // ~30% of cells hold a pebble
    vec2 c = o + 0.25 + 0.5*vec2(cwHash12(id), cwHash12(id+7.3)) - f;
    vec2 ax = vec2(0.9 + 0.5*cwHash12(id+2.2), 0.7 + 0.4*cwHash12(id+5.1));
    float r = length(c*ax) / (0.16 + 0.14*cwHash12(id+4.4));
    float m = smoothstep(1.0, 0.82, r + 0.08*(cwVnoise(x*9.0)-0.5));
    if (m > best){ best = m; bid = id; }
  }
  float h1 = cwHash12(bid+3.1), h2 = cwHash12(bid+9.2);
  vec3 sc = mix(vec3(0.22,0.21,0.19), vec3(0.58,0.54,0.46), h1) * mix(vec3(1.0), vec3(0.8,0.92,1.0), h2);
  sc *= 0.85 + 0.25*cwVnoise(x*30.0);
  float marks = 0.5 + 0.5*sin(dot(x, vec2(0.93,0.37))*13.0 + 3.0*cwVnoise(x*0.8));
  vec3 sand = vec3(0.62,0.60,0.53) * (0.8 + 0.18*cwVnoise(x*40.0) + 0.14*marks);
  float weed = smoothstep(0.6, 0.85, cwVnoise(x*0.3 + 11.0));
  vec3 alb = mix(sand, sc, best);
  alb = mix(alb, alb*vec3(0.45,0.6,0.35), weed*0.7);
  hgt = mix(0.38 + 0.08*marks, 0.35 + 0.45*best, best);
  return alb*alb*1.3;
}
vec3 aces(vec3 x){ const float a=2.51,b=0.03,c=2.43,d=0.59,e=0.14; return clamp((x*(a*x+b))/(x*(c*x+d)+e),0.,1.); }

void main(){
  vec2 ndc = vUv*2.0-1.0;
  float cp = cos(uPitch), sp = sin(uPitch);
  vec3 F = vec3(0.0, sp, cp);             // forward (pitch < 0 looks down)
  vec3 U = vec3(0.0, cp, -sp);
  vec3 R = vec3(1.0, 0.0, 0.0);
  vec3 wd = normalize(F + ndc.x*uAspectTan.x*R + ndc.y*uAspectTan.y*U);
  wd.y = min(wd.y, -0.05); wd = normalize(wd);

  float t = -uCam.y / wd.y; vec2 xz = uCam.xz + wd.xz*t;
  for (int i=0;i<2;i++){ xz = uCam.xz + wd.xz*t; t = (cwSurfHeight(uSurf, xz, uL) - uCam.y) / wd.y; }
  vec3 P = uCam + wd*t;
  vec3 sv = cwSurfSlopeVar(uSurf, P.xz, uL, t);
  vec3 n = normalize(vec3(-sv.x, 1.0, -sv.y));
  vec3 v = -wd;
  float nv = max(dot(n, v), 0.02);
  float Fr = fresnelDielectric(nv, IOR);
  vec3 rr = reflect(wd, n); rr.y = abs(rr.y);
  vec3 refl = skyRefl(rr);
  vec3 spec = sunGlint(n, v, uSun, sv.z, SUNR, IOR);

  vec3 tr = refract(wd, n, 1.0/IOR);
  float fy = -floorDepth(P.xz); float s = (fy - P.y)/tr.y; vec3 FP = P + tr*s;
  for (int i=0;i<2;i++){ fy = -floorDepth(FP.xz); s = (fy - P.y)/tr.y; FP = P + tr*s; }
  s = max(s, 0.0);

  float hgt; vec3 alb = bed(FP.xz, hgt);
  vec3 sunT = refract(-uSun, vec3(0,1,0), 1.0/IOR);
  float Ts = 1.0 - fresnelDielectric(uSun.y, IOR);
  float depthHere = max(P.y - FP.y, 0.0);
  vec3 cs = sampleCaustics(uCaus, FP.xz, uCausShift, uL, hgt, sunT);
  float ao = mix(0.6, 1.0, smoothstep(0.08, 0.42, hgt));
  vec3 Lfloor = alb/3.14159265359 * floorIrradiance(cs, depthHere, sunT, Ts, ao, CW_SIGMA_A, CW_SIGMA_S, SUNR, CW_SKY_IRR);
  vec3 under = waterColumn(Lfloor, s, depthHere, sunT, tr, Ts, CW_SIGMA_A, CW_SIGMA_S, SUNR, CW_SKY_IRR);

  vec3 col = Fr*refl + (1.0-Fr)*under + spec;
  // display-referred output (same grade as the clearwater demo's final pass, no grain)
  vec3 c = aces(col*0.62);
  float lum = dot(c, vec3(0.2126,0.7152,0.0722));
  c = mix(vec3(lum), c, 1.25);                 // a bit more saturated: the tint is the point
  o = vec4(pow(c, vec3(1.0/2.2)), 1.0);
}`,
    {
      uSurf: { value: surf.texture }, uCaus: { value: caus.texture },
      uCam: { value: new THREE.Vector3(0, 1.4, 0) }, uSun: { value: sun },
      uCausShift: { value: caus.shift },
      // horizontal/vertical tan(half-fov): 2.245:1 panel aspect, ~30° vertical half-fov
      uAspectTan: { value: new THREE.Vector2(Math.tan(30 * Math.PI / 180) * (width / height), Math.tan(30 * Math.PI / 180)) },
      uL: { value: L }, uTime: { value: 0 }, uPitch: { value: -1.2 },
    },
  );

  return {
    texture: target.texture,
    render(t: number) {
      surf.update(t * 0.8);
      caus.update({ surface: surf.texture, patch: L, depth: DEPTH, sunDir: sun });
      const u = pass.uniforms;
      // slow drift over the bed so the scene breathes instead of looping in place
      (u.uCam.value as THREE.Vector3).set(0.9 * Math.sin(t * 0.021), 3.0, -0.06 * t);
      u.uTime.value = t;
      withState(renderer, () => pass.render(renderer, target));
    },
    dispose() {
      surf.dispose(); caus.dispose(); pass.dispose(); target.dispose();
    },
  };
}
