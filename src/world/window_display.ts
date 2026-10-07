// window_display.ts — "unlit transparent LCD" laminated into the window glass.
//
// Optical model: transmission modulation, not emission. A transparent LCD has
// no backlight; each pixel only decides how much of the light already coming
// through the glass (the city) gets through, and in which colour. So the panel
// is drawn with a MULTIPLY-style blend over whatever is behind it:
//
//     out = dst * T  +  T * a
//           ^^^^^^^     ^^^^^ faint ambient reflection off the panel: a is a
//           city light   per-pixel weight (in alpha) that follows the content's
//           filtered     open pixels, so the caustic net stays barely legible in
//                        the dark gaps between towers where there is nothing
//                        behind the glass to filter
//
//   T  = per-channel transmittance from the content colour C (display-referred):
//        T_lc = floor + (1-floor) * C^2.2   → dark/saturated pixels absorb,
//        bright pixels are nearly clear; floor > 0 = the low contrast of a real
//        unlit panel; × a faint polariser tint (greenish-grey).
//   Polariser: contrast collapses at grazing view angles (content fades).
//   Near field: RGB sub-pixel stripes + black-matrix gaps, faded out by the
//   screen-space size of a pixel (fwidth) so distant views don't moiré.
//
// Lifecycle (the perf contract): mode 'off' at boot creates NOTHING — no
// content simulation, no render target, no panel mesh. The first switch to a
// content mode builds them lazily; switching off freezes the content (no more
// simulation) and fades the panel out, then disposes everything.

import * as THREE from 'three';
import type { LcdContent } from './lcd_water_sim';

export const WINDOW_DISPLAY_MODES = ['off', 'water'] as const;
export type WindowDisplayMode = (typeof WINDOW_DISPLAY_MODES)[number];

export interface WindowDisplayOptions {
  /** where the panel mesh goes once built (the scene; see entity for why not the room group) */
  parent: THREE.Object3D;
  /** panel centre (world) and size (m); the panel faces -z (into the room) */
  center: THREE.Vector3;
  width: number;
  height: number;
  /** content factory — a dynamic import of lcd_water_sim in the app (so the water code,
   *  and its import-time side effects, only load once the display is first switched on),
   *  a counting fake in tests. May return the content or a promise of it. */
  makeContent: (mode: Exclude<WindowDisplayMode, 'off'>) => LcdContent | Promise<LcdContent>;
  /** content frame rate cap (Hz). Default 30. */
  contentFps?: number;
  /** physical pixel pitch of the panel (m). Default 7 mm. */
  pixelPitch?: number;
}

export interface WindowDisplayStats {
  contentCreated: number;
  contentRenders: number;
  contentAlive: boolean;
  panelAlive: boolean;
  fade: number;
}

export interface WindowDisplay {
  set(mode: WindowDisplayMode): void;
  mode(): WindowDisplayMode;
  update(dt: number, t: number): void;
  stats(): WindowDisplayStats;
  dispose(): void;
}

const FADE_IN_S = 2.2;    // slow wake of the liquid crystal
const FADE_OUT_S = 1.4;
const AMBIENT = 0.10;      // reflection weight (HDR units) of a fully open pixel at full fade

const VS = /* glsl */`
varying vec2 vUv;
varying vec3 vWorld;
void main(){
  vUv = uv;
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const FS = /* glsl */`
uniform sampler2D uContent;
uniform float uFade;       // 0 = panel clear (off), 1 = full content
uniform vec2 uRes;         // physical pixels across the panel
uniform vec3 uNormal;      // panel normal (world), points into the room
uniform float uFloor;      // transmittance of a fully "dark" pixel (low contrast)
uniform vec3 uTint;        // polariser/colour-filter tint of the open state
uniform vec2 uLevels;      // drive black/white points on the content
uniform float uAmbient;    // reflection weight (see header)
varying vec2 vUv;
varying vec3 vWorld;
void main(){
  vec2 p = vUv * uRes;
  vec2 cell = floor(p), f = fract(p);
  float px = max(fwidth(p.x), fwidth(p.y));          // panel pixels per screen pixel
  float gridCell = 1.0 - smoothstep(0.12, 0.30, px); // black matrix once a pixel is >~4 screen px
  float gridSub  = 1.0 - smoothstep(0.07, 0.15, px); // RGB stripes once a sub-pixel is >~2-5 screen px

  // content: pixel-centre sampling up close (hard pixels), smooth far away
  vec3 cS = texture2D(uContent, vUv).rgb;
  vec3 cQ = texture2D(uContent, (cell + 0.5) / uRes).rgb;
  vec3 C = mix(cS, cQ, gridCell);

  // panel drive levels: stretch the content so the caustic net opens the
  // crystal fully and the water between it closes down (otherwise a mostly
  // bright image just dims the city evenly and nothing reads)
  C = clamp((C - uLevels.x) / (uLevels.y - uLevels.x), 0.0, 1.0);
  // liquid-crystal transmittance (drive -> linear light)
  vec3 T = uFloor + (1.0 - uFloor) * pow(C, vec3(1.3));
  T *= uTint;

  // polariser: contrast collapses at grazing angles
  vec3 V = normalize(cameraPosition - vWorld);
  float cosT = abs(dot(V, uNormal));
  float ang = mix(0.22, 1.0, smoothstep(0.18, 0.80, cosT));

  // near field: sub-pixel stripes (own band passes, others leak) + black matrix
  float sx = fract(f.x * 3.0); float si = floor(f.x * 3.0);
  vec3 own = vec3(si < 0.5 ? 1.0 : 0.0, (si > 0.5 && si < 1.5) ? 1.0 : 0.0, si > 1.5 ? 1.0 : 0.0);
  vec3 stripe = mix(vec3(0.45), vec3(1.0), own) * 1.35;
  float bm = smoothstep(0.0, 0.10, sx) * smoothstep(1.0, 0.90, sx);
  float bmCell = smoothstep(0.0, 0.07, f.y) * smoothstep(1.0, 0.93, f.y);
  vec3 near = mix(vec3(1.0), stripe * mix(1.0, bm, 0.8), gridSub) * mix(1.0, bmCell * 0.85 + 0.15, gridCell);

  float k = uFade * ang;
  vec3 Tout = mix(vec3(1.0), clamp(T * near, 0.0, 1.0), k);
  float open = dot(C, vec3(0.3, 0.55, 0.15));
  float refl = uAmbient * k * open * open * open;   // cubic: the bright net reflects, the water between barely
  gl_FragColor = vec4(Tout, refl);
}`;

export function createWindowDisplay(o: WindowDisplayOptions): WindowDisplay {
  const fps = o.contentFps ?? 30;
  const pitch = o.pixelPitch ?? 0.007;
  let current: WindowDisplayMode = 'off';
  let content: LcdContent | null = null;
  let panel: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> | null = null;
  let fade = 0;
  let acc = Infinity;       // render the first content frame immediately
  const st = { contentCreated: 0, contentRenders: 0 };
  let pending = false;      // async content still loading
  let failed = false;       // content factory threw/rejected: stay dark, don't retry every frame

  const buildPanel = (tex: THREE.Texture) => {
    const mat = new THREE.ShaderMaterial({
      vertexShader: VS, fragmentShader: FS,
      uniforms: {
        uContent: { value: tex },
        uFade: { value: 0 },
        uRes: { value: new THREE.Vector2(Math.round(o.width / pitch), Math.round(o.height / pitch)) },
        uNormal: { value: new THREE.Vector3(0, 0, -1) },
        uFloor: { value: 0.55 },
        uTint: { value: new THREE.Vector3(0.90, 0.97, 0.98) },
        uLevels: { value: new THREE.Vector2(0.30, 0.92) },
        uAmbient: { value: AMBIENT },
      },
      transparent: true, depthWrite: false, depthTest: true,
      // out = src.rgb * src.a + dst * src.rgb  (transmission multiply + faint reflection)
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
      blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.SrcColorFactor,
      blendEquationAlpha: THREE.AddEquation, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
      fog: false, toneMapped: false,
    });
    const m = new THREE.Mesh(new THREE.PlaneGeometry(o.width, o.height), mat);
    m.rotation.y = Math.PI;                 // face the room (-z)
    m.position.copy(o.center);
    m.renderOrder = 11;                     // after everything outside the glass (city scanlines 2, rain/snow 10), before the rain film (12)
    m.name = 'WindowLCD';
    m.frustumCulled = true;
    m.raycast = () => {};                   // never steals E-press / editor picks from the window
    o.parent.add(m);
    return m;
  };

  const teardown = () => {
    if (panel) {
      o.parent.remove(panel);
      panel.geometry.dispose();
      panel.material.dispose();
      panel = null;
    }
    if (content) { content.dispose(); content = null; }
  };

  const adopt = (c: LcdContent) => { content = c; acc = Infinity; };
  /** true once content + panel exist; false while the content is still loading */
  const ensureBuilt = (mode: WindowDisplayMode): boolean => {
    if (!content) {
      if (pending || failed) return false;
      const made = o.makeContent(mode === 'off' ? 'water' : mode);
      st.contentCreated++;
      if (made instanceof Promise) {
        pending = true;
        made.then((c) => {
          pending = false;
          // switched off before it finished loading and nothing is on screen: drop it
          if (current === 'off' && !panel) c.dispose(); else adopt(c);
        }, (err) => {
          pending = false; failed = true;
          console.warn('[windowDisplay] content failed to load', err);
        });
        return false;
      }
      adopt(made);
    }
    if (!panel) panel = buildPanel(content!.texture);
    return true;
  };

  return {
    // apply() target: only records the mode. Building happens on the next
    // frame in update(), so a #room= restore before the renderer is warm is free.
    set(mode) {
      if (WINDOW_DISPLAY_MODES.includes(mode)) current = mode;
    },
    mode: () => current,
    update(dt, t) {
      // THE off contract: display off and fully torn down → no simulation, no
      // render target, no mesh. Everything below this line costs GPU time.
      if (current === 'off' && !panel) return;
      if (!ensureBuilt(current)) return;
      const target = current === 'off' ? 0 : 1;
      if (fade < target) fade = Math.min(1, fade + dt / FADE_IN_S);
      else if (fade > target) fade = Math.max(0, fade - dt / FADE_OUT_S);
      if (current === 'off' && fade <= 0) { teardown(); return; }
      // content only animates while on; switching off freezes the last frame
      if (current !== 'off') {
        acc += dt;
        if (acc >= 1 / fps) {
          acc = acc === Infinity ? 0 : acc % (1 / fps);
          content!.render(t);
          st.contentRenders++;
        }
      }
      const e = fade * fade * (3 - 2 * fade);   // smoothstep ease
      panel!.material.uniforms.uFade.value = e;
    },
    stats: () => ({
      contentCreated: st.contentCreated, contentRenders: st.contentRenders,
      contentAlive: content !== null, panelAlive: panel !== null, fade,
    }),
    dispose: teardown,
  };
}
