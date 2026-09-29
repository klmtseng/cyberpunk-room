// Vendored into cyberpunk-room 2026-09-30 from threejs-water-kit/src/clearwater/shallow-water-shading.js (unmodified below this
// line). Upstream: github.com/Aureliengmz/clearwater @ 4bc8261, MIT (c) 2026 Lumaris — see ./LICENSE.
// shallow-water-shading.js — GLSL chunks (plain strings) for physically based shallow water.
// Paste them into any three.js ShaderMaterial / RawShaderMaterial (GLSL3; `textureGrad`, `fwidth` and
// `transpose` are used). All identifiers are prefixed or specific enough not to clash with three's chunks.
//
// Ported from Aureliengmz/clearwater index.html:357-362, 364-367, 405-430, 472-529
// (MIT, Copyright (c) 2026 Lumaris, commit 4bc8261).
//
// Chunk            | provides                                                          | needs
// -----------------|-------------------------------------------------------------------|-----------------
// CW_NOISE         | cwHash12, cwVnoise, cwFbm2                                        | -
// FRESNEL_DIELECTRIC | fresnelDielectric(cosI, ior)  exact s/p-averaged, not Schlick   | -
// GLINT_LEAN_BECKMANN | sunGlint(n, v, l, slopeVar, sunRadiance, ior)                  | FRESNEL_DIELECTRIC
// WATER_OPTICS     | CW_SIGMA_A/S defaults, floorIrradiance(...), waterColumn(...)      | -
// CAUSTIC_SAMPLE   | sampleCaustics(...), rippleLens(...)                               | -
// TEXTURE_NO_TILE  | textureNoTile(t, uv, noiseXZ), textureNoTileH(..., out lumHeight)  | CW_NOISE
//
// Convenience: SHALLOW_WATER_ALL = all of the above in dependency order.

export const CW_NOISE = /* glsl */`
#ifndef CW_PI
#define CW_PI 3.14159265359
#endif
float cwHash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*.1031); p3 += dot(p3, p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
float cwVnoise(vec2 p){ vec2 i=floor(p), f=fract(p); vec2 u=f*f*(3.-2.*f);
  return mix(mix(cwHash12(i),cwHash12(i+vec2(1,0)),u.x), mix(cwHash12(i+vec2(0,1)),cwHash12(i+vec2(1,1)),u.x), u.y); }
float cwFbm2(vec2 p){ float v=0., a=0.5; for(int i=0;i<4;i++){ v+=a*cwVnoise(p); p=p*2.03+17.1; a*=0.5; } return v; }
`;

/** Exact dielectric Fresnel (unpolarised average of s and p). cosI = dot(n, v). */
export const FRESNEL_DIELECTRIC = /* glsl */`
float fresnelDielectric(float ci, float n){
  ci = clamp(ci, 0.0, 1.0);
  float st2 = (1.0-ci*ci)/(n*n); if (st2 >= 1.0) return 1.0;
  float ct = sqrt(1.0-st2);
  float rs = (ci - n*ct)/(ci + n*ct), rp = (n*ci - ct)/(n*ci + ct);
  return 0.5*(rs*rs + rp*rp);
}
`;

/**
 * Sun glint: Beckmann NDF (no GGX long tail => crisp glints) + Smith visibility + exact Fresnel,
 * roughness widened by LEAN slope variance so distant water turns into a soft band instead of aliasing.
 * slopeVar: sub-pixel slope variance (FFT_SURFACE_SAMPLE's cwSurfSlopeVar().z). Returns radiance.
 */
export const GLINT_LEAN_BECKMANN = /* glsl */`
vec3 sunGlint(vec3 n, vec3 v, vec3 l, float slopeVar, vec3 sunRadiance, float ior){
  float a2 = 0.00012 + 1.2*slopeVar;
  vec3 h = normalize(v + l);
  float nv = max(dot(n,v), 1e-4);
  float nh = max(dot(n,h),0.0), nl = max(dot(n,l),0.0);
  float c2 = max(nh*nh, 1e-4); float tan2 = (1.0-c2)/c2;
  float D = exp(-tan2/a2)/(3.14159265359*a2*c2*c2);
  float Vis = 0.5/(nl*sqrt(nv*nv*(1.0-a2)+a2) + nv*sqrt(nl*nl*(1.0-a2)+a2) + 1e-5);
  float Fh = fresnelDielectric(max(dot(h,v),0.0), ior);
  return sunRadiance * min(D*Vis*Fh*nl, 12000.0);
}
`;

/**
 * Per-channel absorption / scattering water column (clear coastal water defaults, 1/m).
 *  floorIrradiance(caus, depthHere, sunT, Ts, ao, sigmaA, sigmaS, sunRadiance, skyIrr)
 *     -> irradiance reaching the floor: sun (attenuated along the slanted refracted path, times caustics)
 *        + sky (attenuated). Multiply by albedo/PI for floor radiance.
 *  waterColumn(floorRadiance, viewPath, depthHere, sunT, viewRefr, Ts, sigmaA, sigmaS, sunRadiance, skyIrr)
 *     -> radiance leaving the water column toward the eye: floor * exp(-sigmaT*viewPath)
 *        + single scattering with a Henyey-Greenstein phase (g = 0.8).
 *  sunT = refract(-sunDir, up, 1/ior) (points down); Ts = 1 - fresnelDielectric(sunDir.y, ior);
 *  viewRefr = refracted view ray (points down); depthHere = water depth above the floor point (m).
 */
export const WATER_OPTICS = /* glsl */`
const vec3 CW_SIGMA_A = vec3(0.40, 0.074, 0.088);
const vec3 CW_SIGMA_S = vec3(0.028, 0.052, 0.068);
const vec3 CW_SKY_IRR = vec3(0.62, 0.70, 0.78) * 3.14159265359 * 0.22;
vec3 floorIrradiance(vec3 caus, float depthHere, vec3 sunT, float Ts, float ao, vec3 sigmaA, vec3 sigmaS, vec3 sunRadiance, vec3 skyIrr){
  vec3 sigmaT = sigmaA + sigmaS;
  vec3 Esun = sunRadiance * Ts * exp(-sigmaT*depthHere/(-sunT.y)) * caus * (-sunT.y) * mix(0.75, 1.0, ao);
  vec3 Esky = skyIrr * exp(-(sigmaA + 0.4*sigmaS)*depthHere*1.25) * ao;
  return Esun + Esky;
}
vec3 waterColumn(vec3 floorRadiance, float viewPath, float depthHere, vec3 sunT, vec3 viewRefr, float Ts, vec3 sigmaA, vec3 sigmaS, vec3 sunRadiance, vec3 skyIrr){
  vec3 sigmaT = sigmaA + sigmaS;
  vec3 Tv = exp(-sigmaT*viewPath);
  float cosS = dot(sunT, -viewRefr);
  float g = 0.8; float ph = (1.0-g*g)/(4.0*3.14159265359*pow(1.0+g*g-2.0*g*cosS, 1.5));
  vec3 Lmid = sunRadiance*Ts*exp(-sigmaT*depthHere*0.5/(-sunT.y))*(ph+0.02) + skyIrr*exp(-sigmaA*depthHere*0.6)/(4.0*3.14159265359);
  vec3 Lin = sigmaS/sigmaT * Lmid * (1.0 - Tv) * 3.2;
  return floorRadiance*Tv + Lin;
}
`;

/**
 * Caustics lookup for a floor point (world xz). Use it in a seabed material (real geometry) or a
 * raymarched floor. `shift` = CausticsBaker.shift, `L` = the baker's patch size.
 * reliefH: pseudo-height of the floor detail in [0,1] (0.35 = neutral); nudges the lookup along the sun
 * path so the light net "climbs" onto stones. mip bias 1.0 softens it like the original.
 *  rippleLens(): multiplier from RippleSim's laplacian where the sun ray entered (ripples focus light).
 */
export const CAUSTIC_SAMPLE = /* glsl */`
vec3 sampleCaustics(sampler2D c, vec2 floorXZ, vec2 shift, float L, float reliefH, vec3 sunT){
  vec2 cuv = (floorXZ - shift + sunT.xz/(-sunT.y)*(reliefH-0.35)*0.05)/L;
  return texture(c, cuv, 1.0).rgb;
}
float rippleLens(sampler2D rip, vec2 floorXZ, float depthHere, vec3 sunT, vec2 ripCenter, float ripSize){
  vec2 S = floorXZ - sunT.xz*depthHere/(-sunT.y);
  float lap = texture(rip, (S - ripCenter)/ripSize + 0.5).a;
  return clamp(1.0/(1.0 + 0.12*depthHere*lap), 0.45, 3.0);
}
`;

/**
 * Inigo Quilez-style texture repetition breaker: a value-noise picks one of 8 offsets per cell and
 * blends two neighbouring choices, biased by their luminance difference.
 *  textureNoTile(t, uv, noiseXZ)                 -> colour
 *  textureNoTileH(t, uv, noiseXZ, out lumHeight) -> colour + coarse luminance usable as pseudo-height
 * noiseXZ drives the variation (e.g. world xz * 0.85). Uses textureGrad so mips stay correct.
 */
export const TEXTURE_NO_TILE = /* glsl */`
vec3 textureNoTileH(sampler2D t, vec2 uv, vec2 noiseXZ, out float lumHeight){
  vec2 dx = dFdx(uv), dy = dFdy(uv);
  float k = cwVnoise(noiseXZ);
  float l = k*8.0; float ia = floor(l), f = fract(l);
  vec2 oa = sin(vec2(3.0,7.0)*ia), ob = sin(vec2(3.0,7.0)*(ia+1.0));
  vec3 a = textureGrad(t, uv+oa, dx, dy).rgb, b = textureGrad(t, uv+ob, dx, dy).rgb;
  float s = dot(a-b, vec3(1));
  float m = smoothstep(0.2, 0.8, f - 0.1*s);
  vec3 ca = textureGrad(t, uv+oa, dx*6.0, dy*6.0).rgb, cb = textureGrad(t, uv+ob, dx*6.0, dy*6.0).rgb;
  lumHeight = dot(mix(ca,cb,m), vec3(0.3,0.55,0.15));
  return mix(a, b, m);
}
vec3 textureNoTile(sampler2D t, vec2 uv, vec2 noiseXZ){ float h; return textureNoTileH(t, uv, noiseXZ, h); }
`;

export const SHALLOW_WATER_ALL = CW_NOISE + FRESNEL_DIELECTRIC + GLINT_LEAN_BECKMANN + WATER_OPTICS + CAUSTIC_SAMPLE + TEXTURE_NO_TILE;
