#!/usr/bin/env python3
"""
tools/perf/measure.py — Neon Loft 窗景效能量測(A 階段基線工具)

一條指令重跑:
    python3 tools/perf/measure.py --label baseline

做什麼:
  * 若 127.0.0.1:5190 沒有 dev server,自己起一支 `vite --port 5190 --strictPort`,
    收工時關掉(已有人在 5190 監聽就直接用、不關)。絕不碰 5180。
  * Playwright + headless Firefox(本機 Chrome WebGL 不可靠)。
  * 決定性:init script 在任何模組執行前
      - 用 mulberry32 取代 Math.random(固定種子)
      - performance.now / Date / Date.now 改成虛擬時間 vt(Date 基準固定 2026-01-01T20:00Z)
      - 接管 requestAnimationFrame:frame 只在量測腳本呼叫 __perf.step() 時才跑,
        每步 vt 前進固定 dtMs(開機等待期 dt=0,虛擬時間停在 0)
    另外攔截所有非本機網路請求(天氣 API 等)與 /__beacon 等 dev 端點,
    讓外部狀態不影響畫面,也不會吃掉其他 session 放在 /tmp 的 neon-cam / shot 請求。
  * 固定 ?preset=high、viewport 1280x720、天氣 off(雨線會稀釋城市差異,讓閘門不靈敏)。
    `--weather heavy|light|snow` 可改量降水成本(預設仍是 off,既有量測行為不變)。
  * 每個視角:以包住 composer.render 的方式每幀強制套用固定鏡頭姿勢,然後量
      - renderer.info(draw calls / triangles / points / lines / programs / textures / geometries)
        (autoReset 關閉,整幀含 Reflector 與後處理 pass 累計)
      - WetRoadReflector 自己那次鏡射渲染佔的 draw calls / triangles
      - 每幀貼圖上傳次數(texImage2D / texSubImage2D / compressed* 呼叫數)
      - 每幀 JS CPU 時間(rAF callback 的實際耗時,多幀中位數)
      - 每幀 CPU+同步(callback 後 readPixels 1px 強迫 GPU 完成)的牆鐘時間——GPU 代理量
      - GPU ms:EXT_disjoint_timer_query_webgl2 可用才量,不可用記 "unavailable"
      - 截圖(canvas readback,不含 DOM overlay)
  * 輸出:docs/perf/<label>/metrics.json + <view>.png

截圖可重現程度:見 docs/perf/ 報告(同版本連跑兩次的像素差)。
"""
import argparse
import base64
import json
import os
import socket
import statistics
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PORT = 5190

# 固定視角(位置、yaw、pitch)。yaw=π 面向 +z(窗牆在 z=+7,城市在 z 70..520)。
VIEWS = {
    # 站在窗前稍微往下看:可見塔群、招牌、街谷與濕路 Reflector(z≈130, y=-150)
    'window_city': {'pos': [0.0, 1.7, 5.6], 'yaw': 3.14159265, 'pitch': -0.30},
    # 室內:背對窗戶看廚房/夾層方向,城市不在畫面內
    'interior': {'pos': [1.5, 1.7, 3.5], 'yaw': 0.35, 'pitch': -0.12},
}

INIT_JS = r"""
(() => {
  const realNow = performance.now.bind(performance);
  let s = 0x2f6b1c3d >>> 0;
  Math.random = function () {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let vt = 0; // virtual ms
  Object.defineProperty(performance, 'now', { value: () => vt, configurable: true });
  const RealDate = Date;
  const BASE = RealDate.UTC(2026, 0, 1, 20, 0, 0);
  class FDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(BASE + vt); else super(...a); }
    static now() { return BASE + vt; }
  }
  window.Date = FDate;
  const queue = [];
  let rafId = 1;
  window.requestAnimationFrame = (cb) => { const id = rafId++; queue.push([id, cb]); return id; };
  window.cancelAnimationFrame = (id) => {
    const i = queue.findIndex((q) => q[0] === id); if (i >= 0) queue.splice(i, 1);
  };
  // texture upload counter — wrapped on the prototype so it catches the app's context
  let uploads = 0;
  for (const P of [window.WebGL2RenderingContext && WebGL2RenderingContext.prototype]) {
    if (!P) continue;
    for (const fn of ['texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D',
                      'compressedTexImage2D', 'compressedTexSubImage2D', 'texStorage2D']) {
      const orig = P[fn];
      if (!orig) continue;
      P[fn] = function (...a) { if (fn !== 'texStorage2D') uploads++; return orig.apply(this, a); };
    }
  }
  window.__perf = {
    realNow,
    vt: () => vt,
    uploads: () => uploads,
    // run n frames advancing vt by dtMs each; returns per-frame callback real ms
    step(n, dtMs, sync) {
      const times = [], synced = [];
      const gl = sync ? sync() : null;
      const px = new Uint8Array(4);
      for (let k = 0; k < n; k++) {
        vt += dtMs;
        const q = queue.splice(0);
        const t0 = realNow();
        for (const [, cb] of q) cb(vt);
        const t1 = realNow();
        times.push(t1 - t0);
        if (gl) { gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); synced.push(realNow() - t0); }
      }
      return { times, synced };
    },
  };
})();
"""

SETUP_VIEW_JS = r"""
(view) => {
  const n = window.neon; const ctx = n.ctx;
  if (!window.__poseWrapped) {
    const orig = ctx.composer.render.bind(ctx.composer);
    ctx.composer.render = (d) => {
      const p = window.__pose;
      if (p) {
        ctx.camera.position.set(p.pos[0], p.pos[1], p.pos[2]);
        ctx.camera.rotation.set(p.pitch, p.yaw, 0, 'YXZ');
        ctx.camera.updateMatrixWorld();
      }
      return orig(d);
    };
    window.__poseWrapped = true;
  }
  window.__pose = view;
  return true;
}
"""

INFO_JS = r"""
() => {
  const ctx = window.neon.ctx; const r = ctx.renderer; const info = r.info;
  const refl = ctx.scene.getObjectByName('WetRoadReflector');
  let reflCalls = null, reflTris = null;
  let restore = null;
  if (refl) {
    const ob = refl.onBeforeRender;
    refl.onBeforeRender = function (...a) {
      const c0 = info.render.calls, t0 = info.render.triangles;
      ob.apply(this, a);
      reflCalls = (reflCalls || 0) + (info.render.calls - c0);
      reflTris = (reflTris || 0) + (info.render.triangles - t0);
    };
    restore = () => { refl.onBeforeRender = ob; };
  }
  info.autoReset = false;
  info.reset();
  const up0 = window.__perf.uploads();
  window.__perf.step(1, 1000 / 60, null);
  const up1 = window.__perf.uploads();
  const out = {
    draw_calls: info.render.calls, triangles: info.render.triangles,
    points: info.render.points, lines: info.render.lines,
    programs: info.programs ? info.programs.length : null,
    textures: info.memory.textures, geometries: info.memory.geometries,
    reflector_present: !!refl,
    reflector_draw_calls: reflCalls, reflector_triangles: reflTris,
    tex_uploads_this_frame: up1 - up0,
  };
  info.autoReset = true;
  if (restore) restore();
  // count lit (light-loop) materials among visible city meshes
  const city = ctx.scene.getObjectByName('City');
  let litMeshes = 0, litInstances = 0, unlitInstances = 0;
  if (city) city.traverse((o) => {
    if (!o.isMesh || !o.visible) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const lit = mats.some((m) => m && (m.isMeshStandardMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial));
    const cnt = o.isInstancedMesh ? o.count : 1;
    if (lit) { litMeshes++; litInstances += cnt; } else unlitInstances += cnt;
  });
  out.city_lit_meshes = litMeshes; out.city_lit_instances = litInstances;
  out.city_unlit_instances = unlitInstances;
  let casters = 0, receivers = 0;
  ctx.scene.traverse((o) => { if (o.isMesh && o.castShadow) casters++; if (o.isMesh && o.receiveShadow) receivers++; });
  let shadowLights = 0;
  ctx.scene.traverse((o) => { if (o.isLight && o.castShadow) shadowLights++; });
  let pointLights = 0; ctx.scene.traverse((o) => { if (o.isPointLight) pointLights++; });
  out.shadow_map_enabled = r.shadowMap.enabled;
  out.shadow_casting_lights = shadowLights; out.cast_shadow_meshes = casters;
  out.receive_shadow_meshes = receivers; out.point_lights = pointLights;
  return out;
}
"""

GPU_JS = r"""
async () => {
  const gl = window.neon.ctx.renderer.getContext();
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) return { available: false, reason: 'EXT_disjoint_timer_query_webgl2 not exposed' };
  const res = [];
  for (let k = 0; k < 12; k++) {
    const q = gl.createQuery();
    gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
    window.__perf.step(1, 1000 / 60, null);
    gl.endQuery(ext.TIME_ELAPSED_EXT);
    let ok = false;
    for (let w = 0; w < 200 && !ok; w++) {
      await new Promise((r) => setTimeout(r, 5));
      ok = gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE);
    }
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
    if (ok && !disjoint) res.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
    gl.deleteQuery(q);
  }
  if (!res.length) return { available: false, reason: 'queries never resolved / disjoint' };
  res.sort((a, b) => a - b);
  return { available: true, samples: res.length, median_ms: res[Math.floor(res.length / 2)] };
}
"""

SHOT_JS = r"""
() => {
  const c = window.neon.ctx.renderer.domElement;
  const c2 = document.createElement('canvas');
  c2.width = c.width; c2.height = c.height;
  const g = c2.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, c2.width, c2.height);
  g.drawImage(c, 0, 0);
  return c2.toDataURL('image/png');
}
"""


def port_open(port):
    with socket.socket() as s:
        s.settimeout(0.3)
        return s.connect_ex(('127.0.0.1', port)) == 0


def log(msg):
    print(f'[perf {time.strftime("%H:%M:%S")}] {msg}', flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--label', required=True, help='output subdir under docs/perf/')
    ap.add_argument('--preset', default='high')
    ap.add_argument('--timing-frames', type=int, default=90)
    ap.add_argument('--warmup-frames', type=int, default=60)
    ap.add_argument('--out', default=str(ROOT / 'docs' / 'perf'))
    ap.add_argument('--negative', choices=['hide_city', 'dim_fixtures'],
                    help='negative control for the diff gate: hide_city = City group invisible; '
                         'dim_fixtures = every PointLight at 50%% intensity')
    ap.add_argument('--weather', choices=['off', 'light', 'heavy', 'snow'], default='off',
                    help='weather state during measurement (default off = A-stage baseline '
                         'behaviour; use heavy/snow to measure precipitation cost)')
    ap.add_argument('--port', type=int, default=PORT,
                    help='dev-server port (default 5190; the script starts/stops its own vite if none is listening)')
    ap.add_argument('--lcd', choices=['off', 'water'],
                    help='window LCD device state during measurement (default: not touched, i.e. the '
                         'app default off; "water" also waits 2.5 s virtual for the fade-in)')
    args = ap.parse_args()
    port = args.port

    out_dir = Path(args.out) / args.label
    out_dir.mkdir(parents=True, exist_ok=True)

    vite = None
    if not port_open(port):
        log(f'starting vite on {port}')
        vite = subprocess.Popen(
            ['npx', 'vite', '--port', str(port), '--strictPort', '--host', '127.0.0.1'],
            cwd=ROOT, stdout=open('/tmp/perfA-vite.log', 'w'), stderr=subprocess.STDOUT,
            start_new_session=True)
        for _ in range(120):
            if port_open(port):
                break
            time.sleep(0.25)
        else:
            raise SystemExit('vite did not start')
    try:
        result = run(args, out_dir)
    finally:
        if vite is not None:
            os.killpg(vite.pid, 15)
            try:
                vite.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(vite.pid, 9)
            log('vite stopped')
    (out_dir / 'metrics.json').write_text(json.dumps(result, indent=2, ensure_ascii=False) + '\n')
    log(f'wrote {out_dir / "metrics.json"}')


def run(args, out_dir):
    base = f'http://127.0.0.1:{args.port}'
    commit = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=ROOT, capture_output=True,
                            text=True).stdout.strip()
    dirty = bool(subprocess.run(['git', 'status', '--porcelain', '--', 'src'], cwd=ROOT,
                                capture_output=True, text=True).stdout.strip())
    result = {'label': args.label, 'commit': commit, 'src_dirty': dirty, 'preset': args.preset,
              'viewport': [1280, 720], 'negative_control': args.negative, 'weather': args.weather, 'views': {}}
    with sync_playwright() as p:
        browser = p.firefox.launch(headless=True)
        try:
            page = browser.new_page(viewport={'width': 1280, 'height': 720})
            page.add_init_script(INIT_JS)

            def route(r):
                u = r.request.url
                if not u.startswith(base):
                    return r.abort()
                path = u[len(base):]
                if path.startswith('/__beacon'):
                    return r.fulfill(status=200, content_type='application/json',
                                     body='{"shot":false,"cam":null,"cmd":null}')
                if path.startswith('/__') and not path.startswith('/__vite'):
                    return r.fulfill(status=503, body='{}')
                return r.continue_()
            page.route('**/*', route)
            console = []
            page.on('console', lambda m: console.append(f'{m.type}: {m.text}'[:300]))
            page.on('pageerror', lambda e: console.append(f'pageerror: {e}'[:300]))

            log('loading page')
            page.goto(f'{base}/?preset={args.preset}', wait_until='load', timeout=120000)
            # boot: step dt=0 frames (virtual time frozen at 0) until the dev hook exists
            t0 = time.time()
            while not page.evaluate('() => !!(window.neon && window.neon.ctx)'):
                page.evaluate('() => window.__perf && window.__perf.step(1, 0, null)')
                if time.time() - t0 > 170:
                    raise SystemExit('boot timeout; console tail:\n' + '\n'.join(console[-20:]))
                time.sleep(0.1)
            log(f'neon hook ready after {time.time() - t0:.1f}s')
            page.evaluate(f"() => window.neon.setWeather('{args.weather}')")
            if args.lcd is not None:
                page.evaluate(f"() => window.neon.windowDisplay.set('{args.lcd}')")
                if args.lcd != 'off':
                    # the water module is a dynamic import: step single frames until it has loaded
                    t2 = time.time()
                    while not page.evaluate('() => (window.__perf.step(1, 1000/60, null),'
                                            ' window.neon.windowDisplay.stats().contentAlive)'):
                        if time.time() - t2 > 60:
                            raise SystemExit('window LCD content never loaded')
                        time.sleep(0.1)
                page.evaluate('() => window.__perf.step(150, 1000/60, null)')  # past the 2.2 s fade-in
                result['lcd'] = args.lcd
                result['lcd_stats_after_fade'] = page.evaluate('() => window.neon.windowDisplay.stats()')
                log(f'window LCD {args.lcd}: {result["lcd_stats_after_fade"]}')
            # let async image/texture loads settle: wait network idle, stepping dt=0 frames
            quiet = 0
            last = None
            t1 = time.time()
            while quiet < 6 and time.time() - t1 < 90:
                page.evaluate('() => window.__perf.step(2, 0, null)')
                n = page.evaluate("() => performance.getEntriesByType('resource')"
                                  ".filter((e) => !e.name.includes('/__')).length")
                quiet = quiet + 1 if n == last else 0
                last = n
                time.sleep(0.5)
            log(f'resources settled ({last} entries) after {time.time() - t1:.1f}s')
            gl_info = page.evaluate("""() => {
              const gl = window.neon.ctx.renderer.getContext();
              const d = gl.getExtension('WEBGL_debug_renderer_info');
              return { renderer: d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : 'masked',
                       vendor: d ? gl.getParameter(d.UNMASKED_VENDOR_WEBGL) : 'masked',
                       ua: navigator.userAgent };
            }""")
            result['gl'] = gl_info
            if args.negative == 'hide_city':
                page.evaluate("() => { window.neon.ctx.scene.getObjectByName('City').visible = false; }")
            elif args.negative == 'dim_fixtures':
                page.evaluate("() => { window.neon.ctx.scene.traverse((o) => {"
                              " if (o.isPointLight) { o.intensity *= 0.5; o.userData.__dim = true; } }); }")

            for name, view in VIEWS.items():
                log(f'view {name}')
                page.evaluate(SETUP_VIEW_JS, view)
                page.evaluate(f'() => window.__perf.step({args.warmup_frames}, 1000/60, null)')
                timing = page.evaluate(
                    f"() => window.__perf.step({args.timing_frames}, 1000/60, "
                    f"() => window.neon.ctx.renderer.getContext())")
                cpu = timing['times']
                syn = timing['synced']
                info = page.evaluate(INFO_JS)
                if args.lcd is not None:
                    # the LCD content renders at 30 fps: a single-frame renderer.info sample lands on
                    # either kind of frame, so also record a 2-frame total (= one content frame + one not)
                    info['two_frame_total'] = page.evaluate("""() => {
                      const info = window.neon.ctx.renderer.info; info.autoReset = false; info.reset();
                      window.__perf.step(2, 1000 / 60, null);
                      const r = { draw_calls: info.render.calls, triangles: info.render.triangles };
                      info.autoReset = true; return r; }""")
                up0 = page.evaluate('() => window.__perf.uploads()')
                page.evaluate('() => window.__perf.step(60, 1000/60, null)')
                up1 = page.evaluate('() => window.__perf.uploads()')
                gpu = page.evaluate(GPU_JS)
                # deterministic capture: fixed number of frames after the view setup sequence
                page.evaluate('() => window.__perf.step(2, 1000/60, null)')
                vt = page.evaluate('() => window.__perf.vt()')
                png = base64.b64decode(page.evaluate(SHOT_JS).split(',')[1])
                shot = out_dir / f'{name}.png'
                shot.write_bytes(png)
                result['views'][name] = {
                    'pose': view,
                    'virtual_time_ms_at_capture': vt,
                    'renderer_info': info,
                    'tex_uploads_per_sec_virtual': (up1 - up0),  # 60 frames = 1 virtual second
                    'cpu_frame_ms_median': round(statistics.median(cpu), 3),
                    'cpu_frame_ms_p90': round(sorted(cpu)[int(len(cpu) * 0.9)], 3),
                    'cpu_plus_sync_ms_median': round(statistics.median(syn), 3),
                    'cpu_plus_sync_ms_p90': round(sorted(syn)[int(len(syn) * 0.9)], 3),
                    'timing_frames': len(cpu),
                    'gpu_timer': gpu,
                    'screenshot': os.path.relpath(shot, ROOT),
                }
                log(f'  calls={info["draw_calls"]} tris={info["triangles"]} '
                    f'cpu_med={statistics.median(cpu):.2f}ms sync_med={statistics.median(syn):.2f}ms '
                    f'gpu={gpu.get("median_ms", "unavailable")}')
            result['console_tail'] = [c for c in console if 'error' in c.lower()][-15:]
        finally:
            browser.close()
            log('browser closed')
    return result


if __name__ == '__main__':
    main()
