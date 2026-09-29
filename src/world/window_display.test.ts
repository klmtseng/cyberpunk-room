// Headless test for the window LCD's perf contract. Run: npm run test:window-display
// (node --experimental-strip-types + tools/gate ts-loader / headless-globals; zero GPU).
//
// The content source (clearwater water sim + render targets) is injected as a
// counting fake, so "was the simulation / RT built or updated" is observable:
//  1. mounted, device 'off' (default): 5 s of frames → content never created,
//     never rendered, no panel mesh in the scene
//  2. E-press (host.use) → 'water': content created once, rendered at the 30 fps
//     cap (not every 60 Hz frame), panel in scene, fade rises
//  3. back to 'off': content stops rendering immediately, panel fades, then the
//     content is disposed and the panel removed; 5 more seconds → counters frozen
//  4. a #room= snapshot carrying 'water' restores on mount → built on first frame
//  5. terminal-style roomState.set('windowDisplay','off') behaves like the switch
//  6. async content (the app's dynamic import): nothing on screen until it resolves;
//     switched off while still loading → the late content is disposed, never shown
import * as THREE from 'three';
import { RoomState, type DeviceDef, type StateValue } from '../state/room_state.ts';
import { createEntityHost } from './entity.ts';
import { windowDisplayEntity } from '../entities/window_display.ts';
import type { LcdContent } from './lcd_water_sim.ts';

let pass = 0, fail = 0;
function ok(cond: boolean, msg: string) {
  if (cond) { pass++; console.log('  ✓', msg); } else { fail++; console.error('  ✗ FAIL:', msg); }
}

function rig(pending: Record<string, StateValue> | null = null, asyncContent = false) {
  const rs = new RoomState();
  const scene = new THREE.Scene();
  const uses: Array<() => void> = [];
  const counts = { created: 0, renders: 0, disposed: 0 };
  const fake = (): LcdContent => ({
    texture: new THREE.Texture(),
    render: () => { counts.renders++; },
    dispose: () => { counts.disposed++; },
  });
  const makeContent = (): LcdContent | Promise<LcdContent> => {
    counts.created++;
    return asyncContent ? Promise.resolve().then(fake) : fake();
  };
  const host = createEntityHost({
    scene,
    addInteract: (_hit, _prompt, onUse) => { uses.push(onUse); },
    registerDevice: (def: DeviceDef) => {
      rs.register(def);
      if (pending && def.id in pending) rs.set(def.id, pending[def.id], 'restore');
    },
    advance: (id) => rs.advance(id),
    get: (id) => rs.get(id),
  });
  const windowPlane = new THREE.Mesh(new THREE.PlaneGeometry(11.9, 5.3));
  windowPlane.position.fromArray([0, 3.05, 6.98]);
  const wd = windowDisplayEntity({
    renderer: {} as THREE.WebGLRenderer, scene, windowPlane,
    fx: { flash: () => {}, blip: () => {} }, makeContent,
  });
  host.mount(wd.entity);
  let time = 0;
  const frames = (n: number) => { for (let i = 0; i < n; i++) { time += 1 / 60; host.update(1 / 60, time); } };
  const panel = () => scene.getObjectByName('WindowLCD');
  return { rs, host, wd, counts, frames, panel, pressE: () => uses[0]() };
}

console.log('window_display: off contract');
{
  const r = rig();
  ok(r.rs.get('windowDisplay') === 'off', "device registered, default 'off'");
  r.frames(300);
  ok(r.counts.created === 0, `off for 5 s: content (water sim + RT) never created (created=${r.counts.created})`);
  ok(r.counts.renders === 0, `off for 5 s: content never rendered (renders=${r.counts.renders})`);
  ok(r.panel() === undefined, 'off: no LCD panel mesh in the scene');
  ok(r.wd.stats().contentAlive === false && r.wd.stats().panelAlive === false, 'stats agree: nothing alive');

  r.pressE();
  ok(r.rs.get('windowDisplay') === 'water', "E-press → store 'water'");
  r.frames(60);
  ok(r.counts.created === 1, `on: content created exactly once (created=${r.counts.created})`);
  ok(r.counts.renders >= 29 && r.counts.renders <= 31, `on: 1 s at 60 Hz renders ~30 content frames (30 fps cap) (renders=${r.counts.renders})`);
  ok(r.panel() !== undefined, 'on: LCD panel mesh in the scene');
  ok(r.wd.stats().fade > 0.4 && r.wd.stats().fade < 0.6, `on: slow fade-in (fade after 1 s=${r.wd.stats().fade.toFixed(2)})`);

  r.pressE();
  ok(r.rs.get('windowDisplay') === 'off', "E-press again → store 'off'");
  const rendersAtOff = r.counts.renders;
  r.frames(30);
  ok(r.counts.renders === rendersAtOff, `off: content stops rendering immediately (renders ${rendersAtOff}→${r.counts.renders})`);
  ok(r.panel() !== undefined, 'off: panel still fading out after 0.5 s');
  r.frames(120);
  ok(r.panel() === undefined && r.counts.disposed === 1, `off: after the fade the panel is removed and the content disposed (disposed=${r.counts.disposed})`);
  const snap = { ...r.counts };
  r.frames(300);
  ok(r.counts.created === snap.created && r.counts.renders === snap.renders, 'off again: 5 more seconds, counters frozen');
}

console.log('window_display: #room= restore + terminal set');
{
  const r = rig({ windowDisplay: 'water' });
  ok(r.rs.get('windowDisplay') === 'water', "restore: snapshot 'water' applied on mount");
  ok(r.counts.created === 0, 'restore: nothing built before the first frame');
  r.frames(1);
  ok(r.counts.created === 1 && r.counts.renders === 1, 'restore: built + first content frame on the first update');
  r.rs.set('windowDisplay', 'off');
  r.frames(200);
  ok(r.panel() === undefined && r.counts.renders === 1, "terminal set('off'): torn down, no further renders");
}

console.log('window_display: async content (dynamic import path)');
{
  const tick = () => new Promise((res) => setTimeout(res, 0));
  const r = rig(null, true);
  r.frames(120);
  ok(r.counts.created === 0, 'async: off → factory never called');
  r.rs.set('windowDisplay', 'water');
  r.frames(1);
  ok(r.counts.created === 1 && r.panel() === undefined, 'async: loading → factory called once, no panel yet');
  r.frames(5);
  ok(r.counts.created === 1, 'async: no duplicate factory calls while pending');
  await tick();
  r.frames(1);
  ok(r.panel() !== undefined && r.counts.renders === 1, 'async: resolved → panel + first content frame');

  const q = rig(null, true);
  q.rs.set('windowDisplay', 'water');
  q.frames(1);
  q.rs.set('windowDisplay', 'off');
  await tick();
  q.frames(60);
  ok(q.panel() === undefined && q.counts.disposed === 1 && q.counts.renders === 0,
    `async: switched off while loading → late content disposed, never rendered (disposed=${q.counts.disposed})`);
}

console.log(`window_display: ${pass} passed, ${fail} failed`);
console.log(fail === 0 ? 'RESULT window_display: PASS' : `RESULT window_display: FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
