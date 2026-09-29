// Vendored into cyberpunk-room 2026-09-30 from threejs-water-kit/src/clearwater/gpu-pass.js (unmodified below this
// line). Upstream: github.com/Aureliengmz/clearwater @ 4bc8261, MIT (c) 2026 Lumaris — see ./LICENSE.
// gpu-pass.js — tiny helpers shared by the clearwater modules (fullscreen passes, float RT picking,
// renderer state save/restore). Part of threejs-water-kit/src/clearwater.
// Ported from Aureliengmz/clearwater (MIT, Copyright (c) 2026 Lumaris, commit 4bc8261) — see ./LICENSE.
import * as THREE from 'three';

/** Vertex shader for a single fullscreen triangle; gives vUv in [0,1]. */
export const FULLSCREEN_VS = /* glsl */`
precision highp float;
in vec3 position;
out vec2 vUv;
void main(){ vUv = position.xy*0.5+0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

/** Standard fragment header (GLSL3, highp). */
export const FRAG_HEAD = /* glsl */`
precision highp float; precision highp sampler2D; precision highp int;
in vec2 vUv; out vec4 o;
`;

let _triGeo = null;
function fullscreenTriangle() {
  if (_triGeo) return _triGeo;
  _triGeo = new THREE.BufferGeometry();
  _triGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  return _triGeo;
}

/** A fullscreen pass: one RawShaderMaterial drawn over the whole bound target. */
export class FullscreenPass {
  constructor(fragmentShader, uniforms = {}, opts = {}) {
    this.material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VS,
      fragmentShader: FRAG_HEAD + fragmentShader,
      uniforms,
      depthTest: false,
      depthWrite: false,
      ...opts,
    });
    this.mesh = new THREE.Mesh(fullscreenTriangle(), this.material);
    this.mesh.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.mesh);
    this.uniforms = this.material.uniforms;
  }
  /** Render into `target` (null = canvas). Caller manages state (see withState). */
  render(renderer, target) {
    this.material.uniformsNeedUpdate = true;
    renderer.setRenderTarget(target);
    renderer.render(this.scene, PASS_CAMERA);
  }
  dispose() { this.material.dispose(); }
}

export const PASS_CAMERA = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

const _c = new THREE.Color();
/** Run fn with autoClear off, then restore render target / autoClear / clear colour. */
export function withState(renderer, fn) {
  const rt = renderer.getRenderTarget();
  const ac = renderer.autoClear;
  renderer.getClearColor(_c); const ca = renderer.getClearAlpha();
  const col = _c.clone();
  renderer.autoClear = false;
  try { fn(); } finally {
    renderer.setRenderTarget(rt);
    renderer.autoClear = ac;
    renderer.setClearColor(col, ca);
  }
}

/** Can this renderer render into 32-bit float colour targets? */
export function canRenderFloat32(renderer) {
  return renderer.extensions.has('EXT_color_buffer_float');
}
/** Can this renderer render into 16-bit float colour targets? */
export function canRenderFloat16(renderer) {
  return renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float');
}

/** Float render target helper. */
export function floatRT(w, h, { type = THREE.HalfFloatType, filter = THREE.LinearFilter, wrap = THREE.ClampToEdgeWrapping, mip = false, anisotropy = 1 } = {}) {
  const rt = new THREE.WebGLRenderTarget(w, h, {
    type, format: THREE.RGBAFormat,
    minFilter: mip ? THREE.LinearMipmapLinearFilter : filter,
    magFilter: filter,
    wrapS: wrap, wrapT: wrap,
    generateMipmaps: mip,
    depthBuffer: false, stencilBuffer: false,
  });
  rt.texture.anisotropy = anisotropy;
  return rt;
}

/**
 * Rough "is this a phone/tablet GPU" guess. Only a heuristic; pass explicit options when you know better.
 */
export function looksMobile() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua));
}
