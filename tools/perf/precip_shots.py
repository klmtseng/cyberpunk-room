#!/usr/bin/env python3
"""
tools/perf/precip_shots.py — screenshots + share-URL check for GPU rain/snow.

Reuses measure.py's deterministic harness (seeded Math.random, virtual time,
driven rAF, fixed camera pose). Own vite on 5191 (never touches 5180/5190).
Outputs docs/perf/precip/<name>.png and shots.json (weather restore checks,
console errors, indoor-particle audit).
"""
import base64, json, os, subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
import measure as M  # noqa: E402

ROOT = M.ROOT
PORT = 5191
OUT = ROOT / 'docs' / 'perf' / 'precip'

WIN = M.VIEWS['window_city']
# standing mid-room looking at the window wall (glass, sill, couch zone in view)
INDOOR_TO_WINDOW = {'pos': [-1.5, 1.7, -2.5], 'yaw': 3.14159265 + 0.12, 'pitch': 0.02}
SHOTS = [
    ('window_light', WIN, 'light'),
    ('window_heavy', WIN, 'heavy'),
    ('window_snow', WIN, 'snow'),
    ('indoor_heavy', INDOOR_TO_WINDOW, 'heavy'),
]

AUDIT_JS = r"""
() => {
  // every visible precip layer: its fixed wrap box + reachable-z bound
  const out = [];
  window.neon.ctx.scene.traverse((o) => {
    if (!o.name.startsWith('Precip')) return;
    const u = o.material.uniforms;
    out.push({ name: o.name, visible: o.visible, amount: u.uAmount.value,
      instances: o.geometry.instanceCount,
      boxMinZ: u.uBoxMin.value.z,
      minReachableZ: u.uBoxMin.value.z - u.uLen.value - 0.5 * u.uWidth.value });
  });
  return out;
}
"""


def token(snap):
    return base64.urlsafe_b64encode(json.dumps(snap, separators=(',', ':')).encode()).decode().rstrip('=')


def boot(page, base, hash_=''):
    page.goto(f'{base}/?preset=high{hash_}', wait_until='load', timeout=120000)
    t0 = time.time()
    while not page.evaluate('() => !!(window.neon && window.neon.ctx)'):
        page.evaluate('() => window.__perf && window.__perf.step(1, 0, null)')
        if time.time() - t0 > 150:
            raise SystemExit('boot timeout')
        time.sleep(0.1)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    vite = subprocess.Popen(['npx', 'vite', '--port', str(PORT), '--strictPort', '--host', '127.0.0.1'],
                            cwd=ROOT, stdout=open('/tmp/precip-vite.log', 'w'), stderr=subprocess.STDOUT,
                            start_new_session=True)
    for _ in range(120):
        if M.port_open(PORT):
            break
        time.sleep(0.25)
    else:
        raise SystemExit('vite did not start')
    base = f'http://127.0.0.1:{PORT}'
    res = {'shots': {}, 'restore': {}, 'console_errors': []}
    try:
        with sync_playwright() as p:
            browser = p.firefox.launch(headless=True)
            try:
                errs = res['console_errors']

                def new_page():
                    pg = browser.new_page(viewport={'width': 1280, 'height': 720})
                    pg.add_init_script(M.INIT_JS)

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
                    pg.route('**/*', route)
                    # external requests are aborted on purpose -> ignore their CORS noise
                    pg.on('console', lambda m: errs.append(m.text[:300])
                          if m.type == 'error' and 'Cross-Origin Request Blocked' not in m.text else None)
                    pg.on('pageerror', lambda e: errs.append(f'pageerror: {e}'[:300]))
                    return pg

                # share-URL restore: legacy token (pre-snow) and a snow token
                for name, snap in [('legacy_heavy', {'weather': 'heavy'}), ('legacy_off', {'weather': 'off'}),
                                   ('snow', {'weather': 'snow'})]:
                    page = new_page()  # fresh document per token (hash-only goto does not reload)
                    boot(page, base, '#room=' + token(snap))
                    page.evaluate('() => window.__perf.step(30, 1000/60, null)')
                    got = page.evaluate('() => window.neon.getWeather()')
                    page.close()
                    res['restore'][name] = {'want': snap['weather'], 'got': got, 'ok': got == snap['weather']}
                    print(f'restore {name}: want={snap["weather"]} got={got}', flush=True)

                page = new_page()
                boot(page, base)
                page.evaluate('() => window.__perf.step(20, 0, null)')
                for name, view, weather in SHOTS:
                    page.evaluate(f"() => window.neon.setWeather('{weather}')")
                    page.evaluate(M.SETUP_VIEW_JS, view)
                    page.evaluate('() => window.__perf.step(240, 1000/60, null)')
                    png = base64.b64decode(page.evaluate(M.SHOT_JS).split(',')[1])
                    (OUT / f'{name}.png').write_bytes(png)
                    audit = page.evaluate(AUDIT_JS)
                    res['shots'][name] = {'pose': view, 'weather': weather, 'layers': audit}
                    print(f'shot {name}: ' + ', '.join(f"{a['name']} vis={a['visible']} amt={a['amount']:.2f} "
                                                        f"minZ={a['minReachableZ']:.2f}" for a in audit), flush=True)
            finally:
                browser.close()
    finally:
        os.killpg(vite.pid, 15)
        try:
            vite.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(vite.pid, 9)
    (OUT / 'shots.json').write_text(json.dumps(res, indent=2, ensure_ascii=False) + '\n')
    ok = all(r['ok'] for r in res['restore'].values())
    print('console errors:', len(res['console_errors']))
    for e in res['console_errors'][:10]:
        print('  ', e)
    print('RESULT precip_shots:', 'PASS' if ok and not res['console_errors'] else 'FAIL')
    sys.exit(0 if ok and not res['console_errors'] else 1)


if __name__ == '__main__':
    main()
