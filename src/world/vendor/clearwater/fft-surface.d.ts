// Type declarations for the vendored fft-surface.js (hand-written; JS stays unmodified).
import type * as THREE from 'three';
export interface FFTSurfaceOptions {
  size?: number; patch?: number; targetSlope?: number; windDir?: [number, number];
  peakWavelength?: number; cutWavelength?: number; swellWavelength?: number;
  loopSeconds?: number; seed?: number; fftType?: 'auto' | 'float' | 'half';
}
export const FFT_SURFACE_DEFAULTS: Required<FFTSurfaceOptions>;
export class FFTSurface {
  constructor(renderer: THREE.WebGLRenderer, options?: FFTSurfaceOptions);
  readonly texture: THREE.Texture;
  readonly size: number;
  readonly patch: number;
  update(time: number): void;
  dispose(): void;
}
export const FFT_SURFACE_SAMPLE: string;
