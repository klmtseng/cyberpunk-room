#!/usr/bin/env python3
"""
tools/perf/lcd_shots.py — screenshots + share-URL check for the window LCD (device 'windowDisplay').

Reuses measure.py's deterministic harness (seeded Math.random, virtual time, driven rAF,
fixed camera pose). Own vite on 5192 (never touches 5180/5190/5191). Weather off so the
rain film/streaks don't hide the panel. Every pose is shot twice in the same page:
display 'off' first, then 'water' after a 2.5 s (virtual) fade-in.

    python3 tools/perf/lcd_shots.py                 # -> docs/perf/lcd/<pose>_{off,on}.png + shots.json
    python3 tools/perf/lcd_shots.py --out /tmp/x --only closeup

shots.json: per shot the lifecycle stats (content created/renders, panel alive), the
#room= restore check, and console errors. Last line: RESULT lcd_shots: PASS|FAIL.
"""
import argparse, base64, json, os, signal, subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
import measure as M  # noqa: E402
from precip_shots import token, boot  # noqa: E402

ROOT = M.ROOT
PORT = 5192

POSES = {
    # A-stage window_city pose (1.4 m from the glass, looking slightly down at the city)
    'window_city': M.VIEWS['window_city'],
    # living area, ~6 m back, whole window wall in frame
    'interior_to_window': {'pos': [0.8, 1.7, 1.0], 'yaw': 3.14159265 - 0.12, 'pitch': 0.10},
    # 25 cm from the panel, looking straight at it: pixel grid / sub-pixels readable
    'closeup': {'pos': [0.9, 1.75, 6.72], 'yaw': 3.14159265, 'pitch': 0.0},
    # grazing view along the glass: polariser fade
    'oblique': {'pos': [3.2, 1.7, 6.2], 'yaw': 3.14159265 - 1.2, 'pitch': 0.05},
}

STATS_JS = '() => window.neon.windowDisplay.stats()'


def wait_content(page, limit=60):
    """The water module is a dynamic import: it resolves between evaluate() calls, not inside a
    synchronous step() loop, so step single frames until the content exists."""
    t0 = time.time()
    while not page.evaluate('() => (window.__perf.step(1, 1000/60, null),'
                            ' window.neon.windowDisplay.stats().contentAlive)'):
        if time.time() - t0 > limit:
            return False
        time.sleep(0.1)
    return True


def main():
    # a `timeout` SIGTERM must still run the finally-blocks below (vite + browser shutdown)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default=str(ROOT / 'docs' / 'perf' / 'lcd'))
    ap.add_argument('--only', action='append', choices=sorted(POSES))
    ap.add_argument('--skip-restore', action='store_true', help='skip the #room= restore check')
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    poses = {k: v for k, v in POSES.items() if not args.only or k in args.only}

    vite = subprocess.Popen(['npx', 'vite', '--port', str(PORT), '--strictPort', '--host', '127.0.0.1'],
                            cwd=ROOT, stdout=open('/tmp/lcd-vite.log', 'w'), stderr=subprocess.STDOUT,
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
                    pg.on('console', lambda m: errs.append(m.text[:300])
                          if m.type == 'error' and 'Cross-Origin Request Blocked' not in m.text else None)
                    pg.on('pageerror', lambda e: errs.append(f'pageerror: {e}'[:300]))
                    return pg

                # share URL: a token carrying windowDisplay=water restores the display
                res['restore'] = {'ok': True, 'skipped': True}
                if not args.skip_restore:
                    page = new_page()
                    boot(page, base, '#room=' + token({'weather': 'off', 'windowDisplay': 'water'}))
                    wait_content(page)
                    page.evaluate('() => window.__perf.step(30, 1000/60, null)')
                    got = page.evaluate('() => window.neon.windowDisplay.get()')
                    st = page.evaluate(STATS_JS)
                    page.close()
                    res['restore'] = {'want': 'water', 'got': got, 'stats': st,
                                      'ok': got == 'water' and st['contentCreated'] == 1 and st['panelAlive']}
                    print(f'restore: got={got} stats={st}', flush=True)

                page = new_page()
                boot(page, base)
                page.evaluate("() => window.neon.setWeather('off')")
                page.evaluate('() => window.__perf.step(20, 0, null)')
                for name, pose in poses.items():
                    page.evaluate(M.SETUP_VIEW_JS, pose)
                    for mode, tag in (('off', 'off'), ('water', 'on')):
                        page.evaluate(f"() => window.neon.windowDisplay.set('{mode}')")
                        if mode != 'off':
                            wait_content(page)
                        # 2.5 s virtual at 60 Hz: past the 2.2 s fade-in / 1.4 s fade-out
                        page.evaluate('() => window.__perf.step(150, 1000/60, null)')
                        png = base64.b64decode(page.evaluate(M.SHOT_JS).split(',')[1])
                        (out / f'{name}_{tag}.png').write_bytes(png)
                        st = page.evaluate(STATS_JS)
                        res['shots'][f'{name}_{tag}'] = {'pose': pose, 'mode': mode, 'stats': st}
                        print(f'shot {name}_{tag}: {st}', flush=True)
                    page.evaluate("() => window.neon.windowDisplay.set('off')")
                    page.evaluate('() => window.__perf.step(90, 1000/60, null)')
            finally:
                browser.close()
    finally:
        os.killpg(vite.pid, 15)
        try:
            vite.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(vite.pid, 9)
    # runs can be split per pose (--only) and accumulate into one shots.json
    prev_path = out / 'shots.json'
    merged = res
    if prev_path.exists():
        prev = json.loads(prev_path.read_text())
        merged = {'shots': {**prev.get('shots', {}), **res['shots']},
                  'restore': res['restore'] if not res['restore'].get('skipped') else prev.get('restore', res['restore']),
                  'console_errors': res['console_errors']}
    prev_path.write_text(json.dumps(merged, indent=2, ensure_ascii=False) + '\n')
    offs_clean = all(not s['stats']['contentAlive'] and not s['stats']['panelAlive']
                     for k, s in res['shots'].items() if k.endswith('_off'))
    ons_live = all(s['stats']['contentAlive'] and s['stats']['panelAlive']
                   for k, s in res['shots'].items() if k.endswith('_on'))
    ok = res['restore']['ok'] and offs_clean and ons_live and not res['console_errors']
    print('console errors:', len(res['console_errors']))
    for e in res['console_errors'][:10]:
        print('  ', e)
    print(f'restore ok={res["restore"]["ok"]} off-shots torn down={offs_clean} on-shots live={ons_live}')
    print('RESULT lcd_shots:', 'PASS' if ok else 'FAIL')
    sys.exit(0 if ok else 1)


if __name__ == '__main__':
    main()
