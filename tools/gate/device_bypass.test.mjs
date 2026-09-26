// device_bypass.test.mjs — 迴歸:已註冊進 RoomState 的裝置,不得被繞過 store 直接改
//
// 背景:E 鍵與終端機 GameAPI 曾直接呼叫 props.curtain.toggle() 等,store 值不跟著變,
// echo-guard 讓之後的 set() 在過期值上 no-op,#room= 分享出去的狀態失真。
//
// 規則全部 fail-closed(v2,冷審打穿 v1 的 8 種逃逸寫法後重寫):
//  R1 props 裝置:main.ts 每個 registerDevice 的 apply 碰到的 `props.<name>` 為受守物件。
//     apply 以外,只准以 `props.<name>.<member>` 使用 READS 白名單裡的成員;
//     其餘成員(含 cycleChannel 等新方法)、裸引用/別名/`?.`/解構/`props['x']` 一律 FAIL。
//  R2 原始 applier:apply 內呼叫的裸函式(applyWeather/applyMood)與賦值的變數(moodIdx),
//     在 apply 與其宣告行以外被呼叫/賦值 → FAIL。
//  R3 Entity(src/entities/*.ts):builder handle 的 `.toggle(`/`.cycle(` 一律 FAIL,
//     `.set(` 只准出現在 `apply:` 行 —— 狀態改動只能經 host.use() → store → apply。
//  另印出每個裝置實際被哪條規則守住;任何裝置零守衛 → FAIL(v1 曾把兩個零守衛裝置算進門檻)。
//
// Run: node tools/gate/device_bypass.test.mjs [path/to/main.ts]

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;

// 受守 props 在 apply 以外可用的成員。新增成員要在這裡**有意識地**登記——
// 會改變裝置狀態值的方法永遠不准進來(改動請走 roomState)。
// tv 的 cast/stopCast/cycleHoloTint 是投影覆蓋與色調,不屬於 'tv' 裝置的頻道值。
const READS = {
  curtain: ['panel', 'amount'],
  counterPendants: ['hit', 'isOn'],
  neonSign: ['mesh', 'light', 'names'],
  holo: ['base', 'names'],
  tv: ['mesh', 'screen', 'channelNames', 'isCasting', 'cast', 'stopCast', 'cycleHoloTint'],
};

function blockEnd(lines, i) {
  let depth = 0;
  for (let j = i; j < lines.length; j++) {
    for (const ch of lines[j]) { if (ch === '{') depth++; else if (ch === '}') depth--; }
    if (depth <= 0 && j > i) return j;
  }
  return lines.length - 1;
}

/** registerDevice 區塊 → { id, props, appliers, vars, lines } */
function parseDevices(src) {
  const lines = src.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/\bregisterDevice\(\{/.test(lines[i])) continue;
    const j = blockEnd(lines, i);
    const blockLines = [];
    for (let k = i; k <= j; k++) blockLines.push(k);
    const text = blockLines.map((k) => lines[k]).join('\n');
    const id = (text.match(/id:\s*'([^']+)'/) ?? [])[1];
    const apply = text.slice(text.indexOf('apply:'));
    const props = new Set([...apply.matchAll(/props\.(\w+)/g)].map((m) => m[1]));
    const appliers = new Set([...apply.matchAll(/(?<![\w.])([a-z]\w*)\(/g)].map((m) => m[1])
      .filter((n) => !['if', 'apply', 'String', 'Number', 'Boolean'].includes(n)));
    const vars = new Set([...apply.matchAll(/(?<![\w.])([a-zA-Z_]\w*)\s*=(?![=>])/g)].map((m) => m[1])
      .filter((v) => !new RegExp(`\\b(const|let|var)\\s+${v}\\b`).test(apply)));
    out.push({ id, props, appliers, vars, lines: new Set(blockLines) });
    i = j;
  }
  return out;
}

/** 回傳 { hits:[{file,line,rule,text}], guards: Map<deviceId, string[]> } */
function scan(files, devices) {
  const guarded = new Map();
  for (const d of devices) for (const p of d.props) guarded.set(p, d.id);
  const allowedLines = new Set(devices.flatMap((d) => [...d.lines]));
  const appliers = new Map(), vars = new Map();
  for (const d of devices) {
    for (const a of d.appliers) appliers.set(a, d.id);
    for (const v of d.vars) vars.set(v, d.id);
  }
  const guards = new Map(devices.map((d) => [d.id, [
    ...[...d.props].map((p) => `props.${p}`), ...d.appliers, ...[...d.vars].map((v) => `${v}=`),
  ]]));
  const hits = [];
  const hit = (file, k, rule, ln) => hits.push({ file, line: k + 1, rule, text: ln.trim() });
  const names = [...guarded.keys()].join('|') || '(?!)';
  for (const { file, src, isMain, isEntity } of files) {
    src.split('\n').forEach((ln, k) => {
      if (/^\s*\/\//.test(ln)) return; // comment line
      if (isEntity) {
        if (/\.(toggle|cycle)\(/.test(ln)) hit(file, k, 'R3 entity handle mutator', ln);
        if (/\.set\(/.test(ln) && !/\bapply:/.test(ln)) hit(file, k, 'R3 entity .set outside apply', ln);
        return;
      }
      if (isMain && allowedLines.has(k)) return;
      // R1: every reference to a guarded prop must be props.<name>.<READ member>
      for (const m of ln.matchAll(new RegExp(`props\\s*(\\?\\.|\\.)\\s*(${names})\\b(\\s*\\?\\.|\\s*\\.)?\\s*(\\w*)`, 'g'))) {
        const [, , name, dot, member] = m;
        if (!dot || dot.includes('?') || !READS[name]?.includes(member)) {
          hit(file, k, `R1 props.${name}${dot ?? ''}${member ?? ''} not in READS`, ln);
        }
      }
      if (/props\s*\[/.test(ln)) hit(file, k, 'R1 bracket access on props', ln);
      if (/\}\s*=\s*props\b/.test(ln)) hit(file, k, 'R1 destructuring props', ln);
      if (!isMain) return;
      // R2: raw appliers / state vars owned by a device's apply
      for (const [a] of appliers) {
        const decl = new RegExp(`\\b(const|let|function)\\s+${a}\\b`);
        if (new RegExp(`(?<![\\w.])${a}\\(`).test(ln) && !decl.test(ln)) hit(file, k, `R2 raw applier ${a}()`, ln);
      }
      for (const [v] of vars) {
        if (new RegExp(`(?<![\\w.])${v}\\s*=(?![=>])`).test(ln) && !/\b(let|const)\s/.test(ln)) {
          hit(file, k, `R2 write to ${v}`, ln);
        }
      }
    });
  }
  return { hits, guards };
}

function walk(dir) {
  const r = [];
  if (!existsSync(dir)) return r;
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) r.push(...walk(p));
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) r.push(p);
  }
  return r;
}

let fail = 0;
const ok = (cond, msg) => { if (!cond) { fail++; console.error('  ✗ FAIL:', msg); } else console.log('  ✓', msg); };

// ── 控制組:乾淨樣本必須 0 違規;每種已知逃逸寫法必須各自被抓到 ─────────────
const FIX = `registerDevice({
  id: 'curtain', value: false, states: [false, true],
  apply: (v) => props.curtain.set(v as boolean),
});
registerDevice({
  id: 'mood', value: 'a', states: ['a', 'b'],
  apply: (v) => { const i = MOODS.findIndex((m) => m.name === v); if (i >= 0) { moodIdx = i; applyMood(); } },
});
let moodIdx = 0;
const applyMood = () => {};`;
{
  const clean = FIX + `\nconst c = roomState.advance('curtain');\nconst a = props.curtain.amount();\ninteract.add(props.curtain.panel, 'x', () => {});`;
  const d = parseDevices(clean);
  ok(d.length === 2 && d[0].props.has('curtain') && d[1].appliers.has('applyMood') && d[1].vars.has('moodIdx'),
    'parser 取出 props / applier / 狀態變數');
  ok(scan([{ file: 'clean', src: clean, isMain: true }], d).hits.length === 0, '正對照:只走 store、只讀白名單成員 → 0 違規');
  const ESCAPES = {
    'direct toggle': 'props.curtain.toggle();',
    'unlisted mutator': 'props.curtain.cycleChannel();',
    'optional chain': 'props.curtain?.toggle();',
    'alias': 'const c = props.curtain; c.toggle();',
    'destructure': 'const { curtain } = props; curtain.toggle();',
    'bracket': "props['curtain'].toggle();",
    'raw applier': 'applyMood();',
    'state var write': 'moodIdx = 1;',
  };
  for (const [name, line] of Object.entries(ESCAPES)) {
    const src = FIX + '\n' + line;
    ok(scan([{ file: name, src, isMain: true }], parseDevices(src)).hits.length >= 1, `負對照:${name} 被抓到`);
  }
  const ent = (body) => [{ file: 'ent', src: body, isMain: false, isEntity: true }];
  ok(scan(ent("    onUse: () => l.toggle(),"), d).hits.length === 1, '負對照:entity 內 handle.toggle() 被抓到');
  ok(scan(ent("      apply: (v) => l.set(v as LanternLevelLabel),"), d).hits.length === 0, '正對照:entity 的 .set 在 apply 行 → 放行');
  ok(scan(ent("    onUsed: () => l.set('off'),"), d).hits.length === 1, '負對照:entity 的 .set 在 apply 外被抓到');
}

// ── 受測物 ─────────────────────────────────────────────────────────────────
const mainPath = process.argv[2] ?? join(ROOT, 'src/main.ts');
const mainSrc = readFileSync(mainPath, 'utf8');
const devices = parseDevices(mainSrc);
const files = walk(join(ROOT, 'src'))
  .filter((p) => p !== join(ROOT, 'src/main.ts'))
  .map((p) => ({
    file: relative(ROOT, p), src: readFileSync(p, 'utf8'), isMain: false,
    isEntity: p.startsWith(join(ROOT, 'src/entities')),
  }));
files.push({ file: relative(ROOT, mainPath) || mainPath, src: mainSrc, isMain: true });
const { hits, guards } = scan(files, devices);
for (const [id, g] of guards) console.log(`  guard ${id}: ${g.join(', ') || '(none)'}`);
const unguarded = [...guards].filter(([, g]) => g.length === 0).map(([id]) => id);
ok(devices.length >= 7, `至少解析出 7 個 main.ts 裝置(實得 ${devices.length})`);
ok(unguarded.length === 0, `每個裝置都至少有一條守衛(零守衛:${unguarded.join(', ') || '無'})`);
const entityFiles = files.filter((f) => f.isEntity).length;
ok(entityFiles >= 1, `R3 掃到 src/entities 下的實體檔(${entityFiles} 支)——0 代表目錄搬了而 R3 失明`);
for (const h of hits) console.error(`    ${h.file}:${h.line} [${h.rule}] ${h.text}`);
ok(hits.length === 0, `沒有繞過 RoomState 的改動(違規 ${hits.length} 筆)`);

console.log(fail === 0 ? 'RESULT device_bypass: PASS' : `RESULT device_bypass: FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
