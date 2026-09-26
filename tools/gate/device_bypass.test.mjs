// device_bypass.test.mjs — 迴歸:已註冊進 RoomState 的裝置,不得被繞過 store 直接改
//
// 背景:E 鍵與終端機 GameAPI 曾直接呼叫 props.curtain.toggle() 等,store 值不跟著變,
// echo-guard 讓之後的 set() 在過期值上 no-op,#room= 分享出去的狀態失真。
//
// 做法(靜態):從 src/main.ts 的每個 registerDevice({...apply...}) 取出 apply 內碰到的
// `props.<name>`,再掃 src/ 全部 .ts,凡 `props.<name>.<mutator>(` 出現在 apply 以外 → FAIL。
// 另跑兩個控制組證明檢查有鑑別力:乾淨樣本必須 PASS、含繞過的樣本必須被抓到。
//
// Run: node tools/gate/device_bypass.test.mjs [path/to/main.ts]

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;
const MUTATORS = ['toggle', 'cycle', 'set', 'setChannel', 'advance', 'next'];

/** registerDevice 區塊 → { id, props:Set<name>, applyLines:Set<lineNo> } */
function parseDevices(src) {
  const lines = src.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/\bregisterDevice\(\{/.test(lines[i])) continue;
    let depth = 0, j = i;
    const block = [];
    for (; j < lines.length; j++) {
      block.push(j);
      for (const ch of lines[j]) { if (ch === '{') depth++; else if (ch === '}') depth--; }
      if (depth <= 0 && j > i) break;
    }
    const text = block.map((k) => lines[k]).join('\n');
    const id = (text.match(/id:\s*'([^']+)'/) ?? [])[1];
    const names = new Set([...text.matchAll(/props\.(\w+)\./g)].map((m) => m[1]));
    out.push({ id, props: names, applyLines: new Set(block) });
    i = j;
  }
  return out;
}

/** 回傳違規清單 [{file, line, text, device}] */
function findBypasses(files, devices) {
  const guarded = new Map(); // propName → deviceId
  for (const d of devices) for (const p of d.props) guarded.set(p, d.id);
  const allowed = new Set(devices.flatMap((d) => [...d.applyLines]));
  const hits = [];
  const re = new RegExp(`props\\.(\\w+)\\.(${MUTATORS.join('|')})\\(`, 'g');
  for (const { file, src, isMain } of files) {
    src.split('\n').forEach((ln, k) => {
      if (isMain && allowed.has(k)) return;
      for (const m of ln.matchAll(re)) {
        if (guarded.has(m[1])) hits.push({ file, line: k + 1, text: ln.trim(), device: guarded.get(m[1]) });
      }
    });
  }
  return hits;
}

function walk(dir) {
  const r = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) r.push(...walk(p));
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) r.push(p);
  }
  return r;
}

let fail = 0;
const ok = (cond, msg) => { if (!cond) { fail++; console.error('  ✗ FAIL:', msg); } else console.log('  ✓', msg); };

// ── 控制組:證明檢查能分辨乾淨與繞過 ─────────────────────────────────────────
const FIXTURE_DEV = `registerDevice({
  id: 'curtain', value: false, states: [false, true],
  apply: (v) => props.curtain.set(v as boolean),
});`;
{
  const clean = FIXTURE_DEV + `\nconst c = roomState.advance('curtain');`;
  const dirty = FIXTURE_DEV + `\nconst c = props.curtain.toggle();`;
  const dc = parseDevices(clean), dd = parseDevices(dirty);
  ok(dc.length === 1 && dc[0].id === 'curtain' && dc[0].props.has('curtain'), 'parser 從 registerDevice 取出 id 與 props 名');
  ok(findBypasses([{ file: 'clean', src: clean, isMain: true }], dc).length === 0, '正對照:只走 store 的樣本 0 違規');
  ok(findBypasses([{ file: 'dirty', src: dirty, isMain: true }], dd).length === 1, '負對照:直接 toggle 的樣本被抓到 1 筆');
}

// ── 受測物 ─────────────────────────────────────────────────────────────────
const mainPath = process.argv[2] ?? join(ROOT, 'src/main.ts');
const mainSrc = readFileSync(mainPath, 'utf8');
const devices = parseDevices(mainSrc);
const ids = devices.map((d) => d.id);
console.log(`  registered devices: ${ids.join(', ')}`);
ok(devices.length >= 7, `至少解析出 7 個已註冊裝置(實得 ${devices.length})——少了代表 parser 失明`);

const files = walk(join(ROOT, 'src'))
  .filter((p) => p !== join(ROOT, 'src/main.ts'))
  .map((p) => ({ file: relative(ROOT, p), src: readFileSync(p, 'utf8'), isMain: false }));
files.push({ file: relative(ROOT, mainPath) || mainPath, src: mainSrc, isMain: true });
const hits = findBypasses(files, devices);
for (const h of hits) console.error(`    ${h.file}:${h.line} [${h.device}] ${h.text}`);
ok(hits.length === 0, `已註冊裝置沒有繞過 RoomState 的直接改動(違規 ${hits.length} 筆)`);

console.log(fail === 0 ? 'RESULT device_bypass: PASS' : `RESULT device_bypass: FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
