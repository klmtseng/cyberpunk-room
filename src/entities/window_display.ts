// Window LCD as an Entity (contract: src/world/entity.ts, template: lanterns.ts).
//
// The whole window glass carries an unlit transparent LCD (src/world/window_display.ts):
// it tints/filters the city light instead of glowing. A small wall switch by the
// right edge of the window cycles it off → water (clearwater shallows) → off.
// Device id 'windowDisplay' — in #room= share tokens; default 'off'.
//
// Why the LCD panel is NOT under this entity's root: it is a laminate inside the
// window-wall slab, and the entity root goes into the placement audit (worldGroups),
// where an 11.9 m plane in the front-wall slab is a WALL-NEW finding. The panel is
// parented to the scene and only exists while the display is on; the root is the
// switch, which is an ordinary wall-mounted prop.

import * as THREE from 'three';
import type { Entity } from '../world/entity';
import { createWindowDisplay, WINDOW_DISPLAY_MODES, type WindowDisplayMode, type WindowDisplayStats } from '../world/window_display';
import type { LcdContent } from '../world/lcd_water_sim';
import { t } from '../lib/i18n';

export interface WindowDisplayFx {
  flash: (msg: string) => void;
  blip: (freq: number) => void;
}

export interface WindowDisplayDeps {
  renderer: THREE.WebGLRenderer;
  /** parent for the LCD panel (the scene) */
  scene: THREE.Object3D;
  /** the window glass plane — the panel copies its size and sits just inside it */
  windowPlane: THREE.Mesh;
  fx: WindowDisplayFx;
  /** tests inject a counting fake; the app uses the clearwater shallows */
  makeContent?: (mode: Exclude<WindowDisplayMode, 'off'>) => LcdContent | Promise<LcdContent>;
}

export function windowDisplayEntity(d: WindowDisplayDeps): { entity: Entity; stats: () => WindowDisplayStats } {
  const geo = d.windowPlane.geometry as THREE.PlaneGeometry;
  const center = new THREE.Vector3();
  d.windowPlane.getWorldPosition(center);
  // 8 mm inside the glass (room side), behind the mullion faces (z = D/2 - 0.06) so the
  // steel frame still occludes it, in front of nothing else: the rain film is 7 mm further in
  center.z -= 0.008;
  const lcd = createWindowDisplay({
    parent: d.scene,
    center,
    width: geo.parameters.width,
    height: geo.parameters.height,
    // dynamic import: the water module (and the vendored clearwater code, which builds a
    // three.js camera at import time and so draws from Math.random) loads on first use only
    makeContent: d.makeContent
      ?? (() => import('../world/lcd_water_sim').then((m) => m.createWaterContent(d.renderer))),
  });

  // wall switch: right wall (inner face x = 5.875), 45 cm in from the window, hand height
  const root = new THREE.Group();
  root.name = 'WindowDisplaySwitch';
  const plate = new THREE.Mesh(
    new THREE.BoxGeometry(0.014, 0.13, 0.085),
    new THREE.MeshStandardMaterial({ color: 0x1a1d26, roughness: 0.4, metalness: 0.7 }),
  );
  plate.name = 'WindowDisplaySwitchPlate';
  const led = new THREE.Mesh(
    new THREE.BoxGeometry(0.006, 0.05, 0.012),
    new THREE.MeshStandardMaterial({ color: 0x05060a, emissive: 0x401810, emissiveIntensity: 1.6 }),
  );
  led.position.x = -0.009;              // proud of the plate, facing the room (-x)
  root.add(plate, led);
  root.position.fromArray([5.866, 1.25, 6.52]);

  const ledMat = led.material;
  const promptFor = (): string =>
    lcd.mode() === 'off' ? t('prompt.windowDisplay.off') : t('prompt.windowDisplay.on');

  const entity: Entity = {
    id: 'windowDisplay',
    root,
    device: {
      value: 'off', states: [...WINDOW_DISPLAY_MODES],
      apply: (v) => lcd.set(v as WindowDisplayMode),
    },
    interact: { hit: plate, range: 2.2, prompt: promptFor },
    onUsed: (v, source) => {
      d.fx.blip(v === 'off' ? 520 : 760);
      if (source === 'interact') {
        d.fx.flash(v === 'off' ? t('flash.windowDisplay.off') : t('flash.windowDisplay.water'));
      }
    },
    update: (dt, time) => {
      lcd.update(dt, time);
      // switch LED mirrors the device value (teal = content on, dim amber = off)
      ledMat.emissive.setHex(lcd.mode() === 'off' ? 0x401810 : 0x18c8b0);
    },
  };
  return { entity, stats: () => lcd.stats() };
}
