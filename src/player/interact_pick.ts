// Target selection for the center-screen interaction raycast. Kept free of
// DOM and class syntax so the headless gate (tools/gate/interact_pick.test.ts)
// can import it under node --experimental-strip-types.
import * as THREE from 'three';

export interface Interactable {
  object: THREE.Object3D;
  /** a function is re-evaluated whenever the target is acquired (stateful labels) */
  prompt: string | (() => string);
  maxDist: number;
  onUse: () => void;
}

const _boxA = new THREE.Box3();
const _boxB = new THREE.Box3();
const _size = new THREE.Vector3();
const boxVolume = (b: THREE.Box3): number => { b.getSize(_size); return _size.x * _size.y * _size.z; };

/**
 * Choose the interactable for a sorted ray-hit list. Normally the nearest
 * in-range hit wins — but a big trigger volume (e.g. the bar counter proxy)
 * can enclose a small prop that sits on it (the bar lantern). The ray always
 * enters the big box first, so the prop would be unreachable. Rule: a later
 * in-range hit replaces the current pick when its hit point lies inside the
 * current pick's world box and its own box is smaller (nested target wins).
 */
export function pickTarget(
  hits: readonly THREE.Intersection[],
  targets: readonly Interactable[],
): Interactable | null {
  let best: Interactable | null = null;
  let bestVol = Infinity;
  for (const hit of hits) {
    const t = targets.find((x) => x.object === hit.object);
    if (!best) {
      // nearest hit decides as before: out of range (or unknown) → nothing targeted
      if (!t || hit.distance > t.maxDist) return null;
      best = t;
      bestVol = boxVolume(_boxA.setFromObject(best.object));
      continue;
    }
    if (!_boxA.setFromObject(best.object).containsPoint(hit.point)) break; // left the enclosing volume
    if (!t || hit.distance > t.maxDist) continue;
    const vol = boxVolume(_boxB.setFromObject(t.object));
    if (vol < bestVol) { best = t; bestVol = vol; }
  }
  return best;
}
