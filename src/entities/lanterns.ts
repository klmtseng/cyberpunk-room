// Turkish mosaic lanterns as Entities — the reference migration for the
// Entity contract (src/world/entity.ts). Copy this shape for new objects.
//
// Bar lantern: brass + mosaic glass on the bar/island, E toggles off↔bright.
// Desk lantern: bigger piece on the netrunner desk (texture stitched from the
// user's photos, tools/lantern/extract_desk_mosaic.py), cycles off→dim→bright.
// Both are Blender-built GLBs loaded async; the host mounts them late and
// RoomState still restores their #room= value on registration.

import * as THREE from 'three';
import { buildBarLantern, buildDeskLantern, type LanternLevelLabel } from '../world/lantern';
import type { Entity } from '../world/entity';
import { t } from '../lib/i18n';

export interface LanternFx {
  flash: (msg: string) => void;
  blip: (freq: number) => void;
}

export async function barLanternEntity(fx: LanternFx): Promise<Entity> {
  const l = await buildBarLantern(new THREE.Vector3(-1.72, 0.952, -4.32));
  return {
    id: 'barLantern',
    root: l.group,
    device: {
      // states come from the builder, so store and lantern can't disagree
      value: l.levels[0], states: l.levels,
      apply: (v) => l.set(v as LanternLevelLabel),
    },
    interact: {
      hit: l.hit, range: 2.4,
      prompt: () => (l.isOn() ? t('prompt.barLantern.on') : t('prompt.barLantern.off')),
    },
    onUsed: (v, source) => {
      fx.blip(820); fx.blip(640);
      if (source === 'interact') {
        fx.flash(v === 'bright' ? t('flash.barLantern.on') : t('flash.barLantern.off'));
      }
    },
    update: (dt) => l.update(dt),
  };
}

export async function deskLanternEntity(fx: LanternFx): Promise<Entity> {
  // desk top is at y=0.795; lamp sits on the right-front corner
  const l = await buildDeskLantern(new THREE.Vector3(5.85, 0.80, 2.95));
  const promptFor = (s: string): string =>
    s === 'off' ? t('prompt.deskLantern.off') : s === 'dim' ? t('prompt.deskLantern.dim') : t('prompt.deskLantern.bright');
  return {
    id: 'deskLantern',
    root: l.group,
    device: {
      value: l.levels[0], states: l.levels,
      apply: (v) => l.set(v as LanternLevelLabel),
    },
    interact: { hit: l.hit, range: 2.4, prompt: () => t('prompt.deskLantern') },
    onUsed: (v, source) => {
      fx.blip(880); fx.blip(660);
      if (source === 'interact') {
        const label = v === 'off' ? t('flash.deskLantern.off')
          : v === 'dim' ? t('flash.deskLantern.dim')
          : t('flash.deskLantern.bright');
        fx.flash(`${t('flash.deskLantern.prefix')} ${label},${t('flash.deskLantern.next')}${promptFor(String(v))}`);
      }
    },
    update: (dt) => l.update(dt),
  };
}
