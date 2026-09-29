# 窗外賽博朋克化 — A 階段報告(量測基線 + 三項省 GPU 改動)

日期 2026-09-29。所有數字皆出自 `docs/perf/<label>/metrics.json`(量測腳本實跑輸出),未經手改。

## 1. 量測方法

重跑指令(一條):

```
python3 tools/perf/measure.py --label <名稱>          # 輸出 docs/perf/<名稱>/metrics.json + 截圖
python3 tools/perf/diffgate.py --all docs/perf/<基線> docs/perf/<候選>   # 視覺閘門,exit 0=PASS
```

- 瀏覽器:Playwright 1.58 + headless Firefox 146。WebGL 回報 `Intel(R) HD Graphics, or similar`(真 GPU,非軟體光柵)。
- `?preset=high`、viewport 1280×720、pixelRatio 1、天氣 `off`(雨線會蓋住城市,讓閘門變鈍;雨不在 A 階段改動範圍)。
- 決定性:init script 取代 `Math.random`(固定種子 mulberry32)、`performance.now`/`Date` 改虛擬時間、接管 `requestAnimationFrame`——
  frame 只在腳本呼叫時跑,每幀 +1/60 s。開機等待期以 dt=0 步進(虛擬時間停在 0)。所有非本機請求(天氣/geo/Met 美術館 API)一律 abort,
  `/__beacon` 等 dev 端點在瀏覽器端攔截(不會寫 /tmp/neon-beacon*.json,也不會吃掉其他 session 的 neon-cam/shot 請求)。
- 鏡頭:包住 `composer.render`,每幀強制套固定姿勢(不改原始碼)。
  - `window_city`:pos (0, 1.7, 5.6)、yaw π、pitch −0.30(塔群+街谷+濕路 Reflector)
  - `interior`:pos (1.5, 1.7, 3.5)、yaw 0.35、pitch −0.12(背對窗)
- 每視角:暖機 60 幀 → 90 幀計時 → 1 幀 `renderer.info`(autoReset 關、整幀累計,含 Reflector 與後處理)→ 60 幀數貼圖上傳 → GPU timer → 2 幀後截 canvas(不含 DOM overlay)。
- 指標定義:
  - `cpu_ms`:rAF callback 實際耗時(JS 提交時間),90 幀中位數/p90。Firefox 計時精度約 0.5–1 ms。
  - `cpu+sync_ms`:callback 後 `readPixels` 1 px 強迫管線跑完的牆鐘——**GPU 代理量,不是 GPU 時間**。
  - GPU ms:`EXT_disjoint_timer_query_webgl2` **headless Firefox 未暴露 → 全部 unavailable**(沒有編數字)。

### 截圖可重現程度(同版本連跑兩次,baseline vs baseline_rep,commit 4cb7432)

| 視角 | 灰階差>10 佔比 | 任一通道有差的像素 | 最大差 |
|---|---|---|---|
| window_city | 0.0000% | 136 px(bbox 631,382–651,427,全像素 0.015%) | 2 |
| interior | 0.0000% | 0 px(bit-identical) | 0 |

## 2. 視覺閘門(tools/perf/diffgate.py)

灰階 |Δ|>10 的像素佔比;門檻寫死 `window_city ≤ 5%`、`interior ≤ 2%`,另擋灰階標準差 <5 的空圖。**門檻寫定後未修改。**

正負對照(先跑,再用):

| 對照 | window_city | interior | 總判決 / exit |
|---|---|---|---|
| 正:同版本連截兩次 | 0.0000% PASS | 0.0000% PASS | `DIFFGATE: PASS` / 0 |
| 負:City 整組隱藏 | 27.8574% FAIL | 0.0000% PASS | `DIFFGATE: FAIL (window_city)` / 1 |
| 負:所有 PointLight 50% | 5.5256% FAIL | 86.7299% FAIL | `DIFFGATE: FAIL (interior, window_city)` / 1 |

(隱藏城市不影響室內視角是預期;第二個負對照補上室內閘門的鑑別力。紀錄:`docs/perf/gate_baseline_vs_{rep,neg_hide_city,neg_dim_fixtures}.json`)

**閘門盲點(照實寫)**:濕路 Reflector 在 window_city 畫面上很淡——改動 b 在其區域(bbox 464,351–832,574)的最大灰階差只有 6,
低於 |Δ|>10 的判定線,所以此閘門**看不見** Reflector 內容的變化;b 的「觀感不變」只被弱驗證(見 §4)。

## 3. 基線(commit 4cb7432,label `baseline`;`baseline_rep` 數字一致)

| 指標 | window_city | interior |
|---|---|---|
| draw calls | 411 | 1181 |
| triangles | 104,450 | 104,788 |
| lines | 24 | 0 |
| programs(累計快取) | 73 | 77 |
| textures / geometries | 270 / 639 | 279 / 1053 |
| Reflector 鏡射渲染 draw calls / triangles | 104 / 52,880 | 未觸發(不在視錐) |
| 貼圖上傳 / 虛擬秒 | 284 | 10 |
| City 受光(Standard 等)實例數 / 不受光實例數 | 1136 / 1372 | 1136 / 1373 |
| shadowMap.enabled / 投影燈數 / castShadow mesh 數 | true / 1(moon)/ **0** | 同 |
| PointLight 數 | 25 | 25 |
| cpu_ms 中位數 (p90) | 61.0 (75) | 56.5 (71) |
| cpu+sync_ms 中位數 (p90) | 196.0 (211) | 121.0 (133) |
| GPU ms | unavailable | unavailable |

截圖:`docs/perf/baseline/window_city.png`、`docs/perf/baseline/interior.png`。

## 4. 三項改動與 delta

每項各自 commit,commit 後才量(metrics.json 內 `commit` 欄即該 commit、`src_dirty=false`)。閘門同時對 **基線(累計)** 與 **前一步** 比。

### a. 塔樓改不受光材質 — commit b993957(label `a_unlit_towers`)

`src/world/city.ts`:3 個塔材質(instanced 塔、裙樓、6 棟 hero 塔共用)由 `MeshStandardMaterial(emissiveMap×0.72)` 改為
`MeshBasicMaterial(map×0.72)`,保留 `emissiveIntensity` accessor,閃爍/停電程式不動。

| 指標 | 基線 | a | delta |
|---|---|---|---|
| City 受光實例數 | 1136 | 25 | −1111 |
| cpu+sync_ms 中位數 window | 196.0 | 123.5 | **−72.5 (−37%)** |
| cpu+sync_ms 中位數 interior | 121.0 | 120.0 | −1(雜訊內) |
| cpu_ms 中位數 window / interior | 61.0 / 56.5 | 59.5 / 57.0 | 雜訊內 |
| draw calls / triangles / programs | 411 / 104,450 / 73 | 同 | 0 |
| GPU ms | unavailable | unavailable | 不可得 |

閘門 vs 基線:window_city 0.1968% PASS、interior 0.0000% PASS → `DIFFGATE: PASS`,exit 0(`gate_baseline_vs_a.json`)。

### b. 濕路 Reflector 只畫發光層、每幀只畫一次、解析度減半 — commit e8a94a1(label `b_reflector_glow`)

`src/world/city.ts`:
1. 鏡射相機 `layers.set(CITY_GLOW_LAYER=5)`;`tagCityGlow()` 把 City 內不受光或帶 emissive 的物件加入該層(layer 0 保留,主相機不受影響);
   之後每 120 次鏡射重掃一次,接住非同步加入的物件。
2. **量測中發現**:室內玻璃有 `transmission>0`,three 每幀先跑 transmission pre-pass 渲染所有不透明物件,
   Reflector 的 `onBeforeRender` 因此被觸發兩次(同一相機),整個鏡射城市每幀畫兩遍。改為每次 `renderer.render()` 最多鏡射一次,第二次沿用同幀貼圖。
3. render target 256×128 → 128×64(ultra 512×256 → 256×128)。

| 指標 | a | b | delta |
|---|---|---|---|
| Reflector 鏡射 draw calls | 104 | 51 | **−53 (−51%)** |
| Reflector 鏡射 triangles | 52,880 | 26,224 | −26,656 |
| 整幀 draw calls window | 411 | 358 | −53 |
| 整幀 triangles window | 104,450 | 77,794 | −26,656 |
| programs(累計快取) window / interior | 73 / 77 | 88 / 92 | **+15(原因未查明;開機編譯成本,非每幀)** |
| cpu+sync_ms 中位數 window | 123.5 | 121.0 | −2.5(近雜訊) |
| cpu_ms 中位數 window | 59.5 | 56.0 | −3.5(近雜訊) |
| interior 各項 | — | 同 a | 0(Reflector 不在視錐) |

說明:鏡射 draw calls 減半幾乎全部來自「每幀只畫一次」;發光層只排除了少數受光無 emissive 的物件(高架軌道樑),
因為鏡射畫面裡的東西本來就幾乎全是發光物。未達研究文件「≤ 基線 25%」的參考目標(51/104 = 49%)。

閘門 vs 基線:window_city 0.1968% PASS、interior 0.0000% PASS → `DIFFGATE: PASS`,exit 0;vs a:兩視角皆 0.0000% → `DIFFGATE: PASS`,exit 0。
弱驗證提醒:見 §2 盲點——Reflector 區域的實際變化最大灰階差 6,閘門判不出。

### c. 陰影全 preset 關閉 — commit 80d441c(label `c_no_shadows`)

`src/engine/quality.ts`:ultra/high/medium 的 `enableShadows:true, shadowMapSize 4096/1024/512` → 全部 `false / 0`(low 本來就關)。
理由:場景 castShadow mesh 數 = 0(量測實證),moon 的陰影圖每幀畫空圖,所有受光片元卻仍做 PCFSoft 取樣且結果恆為「無陰影」。
lighting.ts/renderer.ts 的程式路徑保留,將來有投射者時可逐 preset 重開(舊值寫在 quality.ts 註解)。

| 指標 | b | c | delta |
|---|---|---|---|
| shadowMap.enabled / 投影燈數 | true / 1 | false / 0 | 關閉 |
| textures(記憶體) window / interior | 269 / 278 | 268 / 277 | −1(陰影圖) |
| cpu_ms 中位數 window / interior | 56.0 / 57.0 | 53.0 / 53.0 | −3 / −4(近雜訊) |
| cpu+sync_ms 中位數 window / interior | 121.0 / 120.0 | 119.5 / 120.0 | −1.5 / 0(雜訊內) |
| draw calls / triangles | 358 / 77,794 | 同 | 0(陰影 pass 無投射者,本來就 0 draw) |
| GPU ms | unavailable | unavailable | 不可得 |

閘門 vs 基線:window_city 0.1968% PASS、interior 0.0000% PASS → `DIFFGATE: PASS`,exit 0;vs b:兩視角皆 0.0000% → `DIFFGATE: PASS`,exit 0。

## 5. 總表(基線 → A 階段完成,window_city)

| 指標 | 基線 | c(累計) | 量到/不可得 |
|---|---|---|---|
| draw calls | 411 | 358 (−13%) | 量到 |
| triangles | 104,450 | 77,794 (−26%) | 量到 |
| Reflector 鏡射 draw calls | 104 | 51 (−51%) | 量到 |
| City 受光實例 | 1136 | 25 | 量到 |
| cpu+sync_ms 中位數(GPU 代理) | 196.0 | 119.5 (−39%) | 量到(代理量) |
| cpu_ms 中位數 | 61.0 | 53.0 | 量到(雜訊級) |
| GPU ms | — | — | **不可得**(timer query 未暴露) |
| 貼圖上傳/秒 | 284 | 284 | 量到(A 階段未處理 AdWall) |

改動 a 是唯一大幅影響 GPU 代理量的一項;b、c 在本機 Intel HD 上落在雜訊級(b 的 draw call/三角形減量是確定的)。
沒有任何改動被回退(三項閘門皆 PASS)。

## 6. 侷限

- 只量 `high` preset、單一 GPU(Intel HD,headless Firefox);別的硬體比例會不同。
- GPU 時間不可得;`cpu+sync_ms` 含 readback 往返,只適合同機前後對照,不可當絕對幀時間。
- 閘門對 Reflector 內容不靈敏(§2);b 的「觀感不變」只有弱證據。
- b 後 programs +15 的原因未查明(可能與鏡射改在 transmission pre-pass 內完成有關,未證實)。
- 起 5190 的 vite 時,Vite 以「config changed」重新最佳化 `node_modules/.vite` 依賴快取(與 5180 共用),可能讓 5180 頁面需重新整理一次。
