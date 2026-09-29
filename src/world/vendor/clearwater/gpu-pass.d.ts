// Type declarations for the vendored gpu-pass.js (hand-written; JS stays unmodified).
import type * as THREE from 'three';
export const FULLSCREEN_VS: string;
export const FRAG_HEAD: string;
export class FullscreenPass {
  constructor(fragmentShader: string, uniforms?: Record<string, THREE.IUniform>, opts?: THREE.ShaderMaterialParameters);
  material: THREE.RawShaderMaterial;
  mesh: THREE.Mesh;
  scene: THREE.Scene;
  uniforms: Record<string, THREE.IUniform>;
  render(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget | null): void;
  dispose(): void;
}
export const PASS_CAMERA: THREE.OrthographicCamera;
export function withState(renderer: THREE.WebGLRenderer, fn: () => void): void;
export function canRenderFloat32(renderer: THREE.WebGLRenderer): boolean;
export function canRenderFloat16(renderer: THREE.WebGLRenderer): boolean;
export function floatRT(w: number, h: number, o?: {
  type?: THREE.TextureDataType; filter?: THREE.MagnificationTextureFilter; wrap?: THREE.Wrapping; mip?: boolean; anisotropy?: number;
}): THREE.WebGLRenderTarget;
export function looksMobile(): boolean;
