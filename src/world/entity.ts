// Entity contract — one declaration per interactive thing in the room.
//
// Before this, adding an object meant hand-wiring ~10 places in main.ts
// (scene.add, interact.add, per-frame update, GameAPI adapter, ...) and the
// result still missed RoomState (so #room= sharing ignored it) and the
// placement audit. An Entity describes itself once; the host does the wiring:
//
//   root      → added to the scene and exposed via roots() (audit, floor plan)
//   device    → registered in RoomState under the entity id, so it is shared,
//               restored from #room= (even when mounted late/async), and every
//               change goes through the store
//   interact  → E-press target; default action = use(id) (advance the device)
//   onUsed    → feedback for a user-initiated change (flash, sfx). NOT called
//               on restore/sync — apply() is the only scene writer
//   update    → per-frame tick, driven by host.update()

import type * as THREE from 'three';
import type { DeviceDef, StateValue } from '../state/room_state';

/** who asked for the change — lets feedback differ (toast vs terminal text) */
export type UseSource = 'interact' | 'api';

export interface Entity {
  /** stable id — also the RoomState key in share URLs; don't rename casually */
  id: string;
  root: THREE.Object3D;
  device?: Omit<DeviceDef, 'id'>;
  interact?: {
    hit: THREE.Object3D;
    /** re-evaluated each time the target is acquired, so it can track state */
    prompt: () => string;
    range?: number;
    /** override the default action (use(id)); needed for device-less entities */
    onUse?: () => void;
  };
  onUsed?: (value: StateValue, source: UseSource) => void;
  update?: (dt: number, t: number) => void;
}

export interface EntityHostDeps {
  scene: THREE.Object3D;
  addInteract: (hit: THREE.Object3D, prompt: () => string, onUse: () => void, range?: number) => void;
  registerDevice: (def: DeviceDef) => void;
  advance: (id: string) => StateValue | undefined;
  /** shared list the placement audit / floor plan scan; mounted roots are appended */
  worldGroups?: THREE.Object3D[];
}

export interface EntityHost {
  mount(e: Entity): void;
  /** mount an async-built entity; a failed load warns and leaves the room running */
  mountAsync(p: Promise<Entity>, label: string): Promise<void>;
  /** user-initiated "next state" for a device entity; undefined if not (yet) mounted */
  use(id: string, source?: UseSource): StateValue | undefined;
  has(id: string): boolean;
  roots(): THREE.Object3D[];
  update(dt: number, t: number): void;
}

export function createEntityHost(deps: EntityHostDeps): EntityHost {
  const entities = new Map<string, Entity>();
  const rootList: THREE.Object3D[] = [];
  const ticking: Entity[] = [];

  const use = (id: string, source: UseSource = 'api'): StateValue | undefined => {
    const e = entities.get(id);
    if (!e || !e.device) return undefined;
    const v = deps.advance(id);
    if (v !== undefined) e.onUsed?.(v, source);
    return v;
  };

  const mount = (e: Entity): void => {
    if (entities.has(e.id)) throw new Error(`EntityHost: duplicate entity id "${e.id}"`);
    if (e.interact && !e.device && !e.interact.onUse) {
      throw new Error(`EntityHost: "${e.id}" is interactive but has neither a device nor onUse`);
    }
    entities.set(e.id, e);
    deps.scene.add(e.root);
    rootList.push(e.root);
    deps.worldGroups?.push(e.root);
    if (e.device) deps.registerDevice({ ...e.device, id: e.id });
    if (e.interact) {
      const act = e.interact.onUse ?? (() => { use(e.id, 'interact'); });
      deps.addInteract(e.interact.hit, e.interact.prompt, act, e.interact.range);
    }
    if (e.update) ticking.push(e);
  };

  return {
    mount,
    async mountAsync(p, label) {
      try {
        mount(await p);
      } catch (err) {
        console.warn(`[${label}] load failed`, err);
      }
    },
    use,
    has: (id) => entities.has(id),
    roots: () => rootList,
    update(dt, t) {
      for (const e of ticking) e.update!(dt, t);
    },
  };
}
