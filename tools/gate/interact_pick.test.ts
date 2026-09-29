// interact_pick.test.ts — 迴歸:大互動範圍包住的小物件必須點得到
//
// 背景:吧檯的互動 proxy 是一個大盒子,吧檯燈籠坐在它裡面;射線永遠先打到盒子,
// 燈籠在房間裡按 E 永遠點不到(只剩終端機能切)。pickTarget 的規則:
// 後面的命中點若落在目前選中物件的包圍盒內、且自身更小,就改選它。
//
// Run: npm run test:interact-pick
import * as THREE from 'three';
import { pickTarget, type Interactable } from '../../src/player/interact_pick.ts';

let pass = 0, fail = 0;
function ok(cond: boolean, msg: string): void {
  if (cond) pass++; else { fail++; console.error('  ✗ FAIL:', msg); }
}

const scene = new THREE.Scene();
const mesh = (geo: THREE.BufferGeometry, x: number, y: number, z: number, name: string) => {
  const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
  m.position.set(x, y, z); m.name = name; scene.add(m); m.updateMatrixWorld(true); return m;
};
const target = (object: THREE.Object3D, maxDist = 2.6): Interactable =>
  ({ object, prompt: object.name, maxDist, onUse: () => {} });

// ray from +z toward origin at y=0.45
const ray = new THREE.Raycaster(new THREE.Vector3(0, 0.45, 2), new THREE.Vector3(0, 0, -1));
const cast = (targets: Interactable[]) => {
  const hits = ray.intersectObjects(targets.map((t) => t.object), false);
  return pickTarget(hits, targets)?.object.name ?? null;
};

// bar counter proxy (2 × 1 × 1 box) enclosing a lantern (r = 0.1) on its top
const bar = mesh(new THREE.BoxGeometry(2, 1, 1), 0, 0, 0, 'bar');
const lantern = mesh(new THREE.SphereGeometry(0.1, 12, 8), 0, 0.45, 0, 'lantern');
ok(cast([target(bar), target(lantern)]) === 'lantern', 'nested small target inside the bar volume wins');
ok(cast([target(lantern), target(bar)]) === 'lantern', 'registration order does not matter');

// control: when the ray misses the nested prop, the enclosing volume is still picked
lantern.position.set(0.8, 0.45, 0); lantern.updateMatrixWorld(true);
ok(cast([target(bar), target(lantern)]) === 'bar', 'enclosing volume still picked when the prop is not on the ray');

// control: a small object BEHIND the box (outside it) must not steal the pick
lantern.position.set(0, 0.45, -1.0); lantern.updateMatrixWorld(true);
ok(cast([target(bar), target(lantern)]) === 'bar', 'object behind (not inside) the nearest target does not win');

// preserved behaviour: nearest target out of range → nothing, even if a nested one is in range
lantern.position.set(0, 0.45, 0); lantern.updateMatrixWorld(true);
ok(cast([target(bar, 1.0), target(lantern)]) === null, 'nearest hit out of range → null (unchanged semantics)');

// preserved behaviour: two separate objects → nearest wins
const near = mesh(new THREE.SphereGeometry(0.1, 12, 8), 0, 0.45, 1.2, 'near');
ok(cast([target(bar), target(lantern), target(near)]) === 'near', 'separate nearer object wins as before');

// nested but out of its own range → keep the enclosing volume
scene.remove(near);
ok(cast([target(bar), target(lantern, 1.0)]) === 'bar', 'nested target beyond its own maxDist is skipped');

ok(pickTarget([], []) === null, 'no hits → null');

console.log(`interact_pick: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
