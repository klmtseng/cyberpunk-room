// Headless unit test for the Entity host. Run: node --experimental-strip-types
// src/world/entity.test.ts  — real RoomState, fake scene/interact (zero GPU).
//
// Guards the wiring contract the host exists for:
//  1. mount → root in scene + worldGroups, device registered under the entity id
//  2. E-press (captured onUse) → store advances → apply() → onUsed('interact')
//  3. use(id,'api') → same store path, onUsed gets 'api'; snapshot/encode carry it
//  4. late mount still restores a pending #room= value (restore, no onUsed)
//  5. use() before mount → undefined, no throw
//  6. duplicate id / interactive-without-action are rejected
//  7. update() ticks only entities that declare update
//  8. prompt is a live function (tracks state after a use)
import { RoomState, type DeviceDef, type StateValue } from '../state/room_state.ts';
import { createEntityHost, type Entity, type UseSource } from './entity.ts';

let pass = 0, fail = 0;
function ok(cond: boolean, msg: string) {
  if (cond) { pass++; } else { fail++; console.error('  ✗ FAIL:', msg); }
}
function throws(fn: () => void, msg: string) {
  let threw = false;
  try { fn(); } catch { threw = true; }
  ok(threw, msg);
}

// minimal stand-ins for THREE objects: the host only passes them through
const obj = (name: string) => ({ name }) as any;

function rig(pending: Record<string, StateValue> | null = null) {
  const rs = new RoomState();
  const sceneKids: any[] = [];
  const worldGroups: any[] = [];
  const targets: { hit: any; prompt: () => string; onUse: () => void; range?: number }[] = [];
  const registerDevice = (def: DeviceDef) => {
    rs.register(def);
    if (pending && def.id in pending) rs.set(def.id, pending[def.id], 'restore');
  };
  const host = createEntityHost({
    scene: { add: (o: any) => sceneKids.push(o) } as any,
    addInteract: (hit, prompt, onUse, range) => targets.push({ hit, prompt, onUse, range }),
    registerDevice,
    advance: (id) => rs.advance(id),
    get: (id) => rs.get(id),
    worldGroups,
  });
  return { rs, host, sceneKids, worldGroups, targets };
}

function lamp(id = 'lamp') {
  const applied: StateValue[] = [];
  const used: [StateValue, UseSource][] = [];
  const ticks: number[] = [];
  let state: StateValue = 'off';
  const hit = obj(`${id}Hit`);
  const e: Entity = {
    id, root: obj(`${id}Root`),
    device: { value: 'off', states: ['off', 'dim', 'bright'], apply: (v) => { state = v; applied.push(v); } },
    interact: { hit, range: 2.4, prompt: () => `lamp is ${String(state)}` },
    onUsed: (v, s) => used.push([v, s]),
    update: (dt) => ticks.push(dt),
  };
  return { e, applied, used, ticks, hit };
}

// 1. mount wiring
{
  const { rs, host, sceneKids, worldGroups, targets } = rig();
  const L = lamp();
  host.mount(L.e);
  ok(sceneKids.includes(L.e.root), 'root added to scene');
  ok(worldGroups.includes(L.e.root) && host.roots().includes(L.e.root), 'root visible to audit/floor plan');
  ok(rs.has('lamp') && rs.get('lamp') === 'off', 'device registered under entity id with default');
  ok(L.applied.length === 1 && L.applied[0] === 'off', 'register applied the default once');
  ok(targets.length === 1 && targets[0].hit === L.hit && targets[0].range === 2.4, 'interact target registered with range');

  // 2. E-press path
  targets[0].onUse();
  ok(rs.get('lamp') === 'dim', 'E-press advanced the store');
  ok(L.applied.at(-1) === 'dim', 'store applied new value to the scene');
  ok(L.used.length === 1 && L.used[0][0] === 'dim' && L.used[0][1] === 'interact', 'onUsed(dim, interact)');

  // 8. live prompt
  ok(targets[0].prompt() === 'lamp is dim', 'prompt function reflects current state');

  // 3. API path
  const v = host.use('lamp', 'api');
  ok(v === 'bright' && rs.get('lamp') === 'bright', 'use(api) advanced the store');
  ok(L.used.at(-1)![1] === 'api', 'onUsed receives api source');
  ok(rs.snapshot().lamp === 'bright', 'snapshot carries entity state');
  ok(RoomState.decode(rs.encode())?.lamp === 'bright', 'share token round-trips entity state');
  ok(host.use('lamp') === 'off', 'advance wraps');

  // 7. update
  host.update(0.016, 1);
  ok(L.ticks.length === 1 && L.ticks[0] === 0.016, 'update ticks entity');

  // 6. duplicates
  throws(() => host.mount(lamp().e), 'duplicate entity id rejected');
}

// 4. late mount restores pending share value without firing onUsed
{
  const { rs, host } = rig({ lamp: 'bright' });
  ok(host.use('lamp') === undefined, 'use() before mount → undefined');     // 5.
  const L = lamp();
  host.mount(L.e);
  ok(rs.get('lamp') === 'bright', 'late mount restored pending #room= value');
  ok(L.applied.at(-1) === 'bright', 'restore applied to the scene');
  ok(L.used.length === 0, 'restore does not fire onUsed');
}

// 6b. interactive entity with no way to act
{
  const { host } = rig();
  throws(() => host.mount({ id: 'mute', root: obj('r'), interact: { hit: obj('h'), prompt: () => '' } }),
    'interactive entity without device or onUse rejected');
  const acted: number[] = [];
  host.mount({ id: 'door', root: obj('d'), interact: { hit: obj('dh'), prompt: () => 'door', onUse: () => acted.push(1) } });
  ok(host.has('door') && host.use('door') === undefined, 'device-less entity: use() is a no-op');
}

// 9. rejected mounts leave no half-mounted trace (cold-review P1-3)
{
  const { rs, host, sceneKids, worldGroups, targets } = rig();
  rs.register({ id: 'curtain', value: false, states: [false, true], apply: () => {} }); // a main.ts device
  const clash = lamp('curtain');
  throws(() => host.mount(clash.e), 'entity id colliding with an existing device is rejected');
  ok(sceneKids.length === 0 && worldGroups.length === 0 && targets.length === 0 && !host.has('curtain'),
    'collision leaves nothing in scene / audit groups / interact / host');
  ok(host.use('curtain') === undefined && rs.get('curtain') === false, 'use() cannot drive the colliding main.ts device');

  const bad = lamp('bad'); bad.e.device!.value = 'nope';
  throws(() => host.mount(bad.e), 'default value outside states is rejected');
  ok(sceneKids.length === 0 && !host.has('bad'), 'bad default leaves no trace');
}

// 10. device + custom onUse would bypass the store (cold-review P2-5)
{
  const { host, sceneKids } = rig();
  const L = lamp('sneaky');
  L.e.interact!.onUse = () => {};
  throws(() => host.mount(L.e), 'device together with interact.onUse is rejected');
  ok(sceneKids.length === 0, 'rejected before any side effect');
}

// 11. free-scalar device (no states) + interact without onUse (cold-review P2-4)
{
  const { host } = rig();
  throws(() => host.mount({
    id: 'dimmer', root: obj('dm'), device: { value: 0.5, apply: () => {} },
    interact: { hit: obj('dmh'), prompt: () => 'dimmer' },
  }), 'interactive free-scalar device without onUse is rejected at mount, not at E-press');
}

// 12. onUsed only fires on an actual change (cold-review P2-8)
{
  const { host } = rig();
  const used: StateValue[] = [];
  host.mount({ id: 'solo', root: obj('s'), device: { value: 'on', states: ['on'], apply: () => {} }, onUsed: (v) => used.push(v) });
  host.use('solo');
  ok(used.length === 0, 'single-state device: use() does not fire onUsed');
}

// mountAsync: failed load warns, does not throw
{
  const { host } = rig();
  const warn = console.warn; let warned = 0;
  console.warn = () => { warned++; };
  await host.mountAsync(Promise.reject(new Error('404')), 'broken');
  console.warn = warn;
  ok(warned === 1 && !host.has('broken'), 'mountAsync swallows load failure with a warning');
}

console.log(`entity host: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
