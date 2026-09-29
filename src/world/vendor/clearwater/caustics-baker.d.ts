// Type declarations for the vendored caustics-baker.js (hand-written; JS stays unmodified).
import type * as THREE from 'three';
export interface CausticsOptions {
  resolution?: number; grid?: number; dispersion?: boolean; iors?: [number, number, number]; maxIntensity?: number;
}
export const CAUSTICS_DEFAULTS: Required<CausticsOptions>;
export class CausticsBaker {
  constructor(renderer: THREE.WebGLRenderer, options?: CausticsOptions);
  readonly texture: THREE.Texture;
  readonly shift: THREE.Vector2;
  update(p: { surface: THREE.Texture; patch?: number; depth?: number; sunDir: THREE.Vector3 }): void;
  dispose(): void;
}
