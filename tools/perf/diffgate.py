#!/usr/bin/env python3
"""
tools/perf/diffgate.py — 確定性截圖比對閘門(A 階段)

    python3 tools/perf/diffgate.py --view window_city BASE.png CAND.png
    python3 tools/perf/diffgate.py --all docs/perf/<base_label> docs/perf/<cand_label>

量什麼:兩張同視角截圖轉灰階(Pillow 'L'),逐像素 |a-b| > 10 的像素佔比。
門檻(寫死,A 階段凍結後不得修改——某項改動沒過就回退該改動,不調門檻):
    window_city ≤ 5%     interior ≤ 2%
防空基準:基準圖灰階標準差 < 5 或 候選圖 < 5 直接 FAIL(全黑/全白 buffer 不能拿來當 PASS 的依據)。
尺寸不同直接 FAIL。

exit code:0 = 全部 PASS;1 = 任一 FAIL;2 = 用法/檔案錯誤。
最後一行一定是總判決:`DIFFGATE: PASS` 或 `DIFFGATE: FAIL (...)`。
"""
import argparse
import json
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

PIXEL_DELTA = 10
THRESHOLDS = {'window_city': 0.05, 'interior': 0.02}   # frozen 2026-09-29 — do not edit
MIN_STDDEV = 5.0


def compare(view, a_path, b_path):
    a = Image.open(a_path).convert('L')
    b = Image.open(b_path).convert('L')
    rec = {'view': view, 'base': str(a_path), 'cand': str(b_path),
           'threshold': THRESHOLDS[view], 'pixel_delta': PIXEL_DELTA}
    if a.size != b.size:
        rec.update(verdict='FAIL', reason=f'size mismatch {a.size} vs {b.size}')
        return rec
    sa, sb = ImageStat.Stat(a).stddev[0], ImageStat.Stat(b).stddev[0]
    rec['base_stddev'] = round(sa, 2)
    rec['cand_stddev'] = round(sb, 2)
    diff = ImageChops.difference(a, b)
    hist = diff.histogram()
    over = sum(hist[PIXEL_DELTA + 1:])
    total = a.size[0] * a.size[1]
    ratio = over / total
    rec['diff_pixels'] = over
    rec['total_pixels'] = total
    rec['diff_ratio'] = round(ratio, 6)
    rec['max_delta'] = max(i for i, c in enumerate(hist) if c) if any(hist) else 0
    if sa < MIN_STDDEV or sb < MIN_STDDEV:
        rec.update(verdict='FAIL', reason=f'degenerate image (stddev base={sa:.2f} cand={sb:.2f} < {MIN_STDDEV})')
    elif ratio > THRESHOLDS[view]:
        rec.update(verdict='FAIL', reason=f'diff_ratio {ratio:.4%} > {THRESHOLDS[view]:.0%}')
    else:
        rec.update(verdict='PASS', reason=f'diff_ratio {ratio:.4%} <= {THRESHOLDS[view]:.0%}')
    return rec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--view', choices=sorted(THRESHOLDS))
    ap.add_argument('--all', action='store_true', help='args are two label dirs; compare every view')
    ap.add_argument('--json', help='write records to this JSON file')
    ap.add_argument('a')
    ap.add_argument('b')
    args = ap.parse_args()
    pairs = []
    if args.all:
        for v in sorted(THRESHOLDS):
            pairs.append((v, Path(args.a) / f'{v}.png', Path(args.b) / f'{v}.png'))
    elif args.view:
        pairs.append((args.view, Path(args.a), Path(args.b)))
    else:
        print('need --view or --all', file=sys.stderr)
        print('DIFFGATE: FAIL (usage)')
        return 2
    recs = []
    for v, a, b in pairs:
        if not a.exists() or not b.exists():
            print(f'missing file: {a if not a.exists() else b}', file=sys.stderr)
            print('DIFFGATE: FAIL (missing file)')
            return 2
        r = compare(v, a, b)
        recs.append(r)
        print(f"{r['verdict']}  {v:12s} diff={r.get('diff_ratio', 'n/a')} "
              f"thr={r['threshold']} base_sd={r.get('base_stddev')} cand_sd={r.get('cand_stddev')} "
              f"— {r['reason']}")
    if args.json:
        Path(args.json).parent.mkdir(parents=True, exist_ok=True)
        Path(args.json).write_text(json.dumps(recs, indent=2) + '\n')
    fails = [r['view'] for r in recs if r['verdict'] != 'PASS']
    if fails:
        print(f'DIFFGATE: FAIL ({", ".join(fails)})')
        return 1
    print('DIFFGATE: PASS')
    return 0


if __name__ == '__main__':
    sys.exit(main())
