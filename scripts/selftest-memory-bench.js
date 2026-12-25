'use strict';
// 离线基准脚本（纯 node，不启动 Electron、不读写 ~/.cockpit 真实运行数据）：
// M5d（docs :397）记忆碎片「性能与体积」基准。全部数据只落在 os.tmpdir() 临时目录，结束（含异常路径）强制清理。
// 只调用现有导出 API（electron/lib/memory-store.js / memory-integration.js / orchestrator.js 的只读用法），不改任何生产代码。
//
// 测什么（5 个场景）：
//   1. 索引加载：全新 MemoryStore.init()（读 index.json + 全量碎片）、已加载短路 init()、rebuildIndex()、load({force:true}) 的耗时与 heapUsed 前后差；
//   2. 体积：index.json / fragments/*.json / hits.jsonl / memory.json 字节数，以及「字节 / 碎片条数」均值；
//   3. taskActivation（激活块）：冷（缓存未命中：retrieveCues + activate + buildActivationBlock）vs 热（同 key 直接吃缓存）；
//   4. recall()（系统记忆文本块）：热（缓存命中）vs 冷（不同 query：queryIndex + buildActivationBlock）；
//   5. renderMemorySection（备忘录）：热（同 mem 对象命中缓存）vs 冷（每次新 mem 对象重算）。
//
// 怎么跑：node scripts/selftest-memory-bench.js
// 默认规模（整脚本 < 60s，可用环境变量覆盖）：
//   BENCH_FRAGMENTS=200   生成的碎片条数（索引加载 / 体积规模）
//   BENCH_ITERS=200       热路径迭代次数
//   BENCH_COLD=20         冷路径迭代次数（不同 key / 不同 mem 对象）
//   BENCH_MEM_ENTRIES=200 memory.json 里的长期记忆条目数
// 输出：中文对齐表格 + 末尾一行机器可读 JSON（前缀 `BENCH_JSON: `）便于后续对比。
// 退出码：正常跑完 0（宽松合理性断言失败只打印 FAIL 并在汇总里计 FAIL 数，不中断）；仅结构性失败（如建不了临时目录）非 0。
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { MemoryStore } = require(path.join(ROOT, 'electron/lib/memory-store.js'));
const bridge = require(path.join(ROOT, 'electron/lib/memory-integration.js'));
const orch = require(path.join(ROOT, 'electron/lib/orchestrator.js'));

function num(v, d) { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : d; }
const N = num(process.env.BENCH_FRAGMENTS, 200);
const ITERS = num(process.env.BENCH_ITERS, 200);
const COLD = num(process.env.BENCH_COLD, 20);
const MEM_ENTRIES = num(process.env.BENCH_MEM_ENTRIES, 200);

const ns = () => process.hrtime.bigint();
const msOf = (t0) => Number(ns() - t0) / 1e6;
const r3 = (v) => Math.round(v * 1000) / 1000;        // ms 三位小数
const r4 = (v) => Math.round(v * 1e4) / 1e4;          // ms/次 四位小数
const kb = (b) => `${(b / 1024).toFixed(1)} KB`;

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log(`PASS  ${name}${extra ? ' | ' + extra : ''}`); }
  else { fail += 1; console.log(`FAIL  ${name}${extra ? ' | ' + extra : ''}`); }
}

// ---- 中文对齐表格（CJK 字符按 2 宽计算）----
const rows = [];
function addRow(scene, scale, ms, note) { rows.push([scene, scale, ms, note]); }
function dw(s) { let n = 0; for (const ch of String(s)) n += /[\u1100-\uffff]/.test(ch) ? 2 : 1; return n; }
function pad(s, width) { const t = String(s); return t + ' '.repeat(Math.max(0, width - dw(t))); }
function printTable() {
  const head = ['场景', '规模', '耗时ms', '备注'];
  const all = [head].concat(rows);
  const widths = head.map((_, i) => Math.max(...all.map((r) => dw(r[i]))));
  const line = (r) => `| ${r.map((c, i) => pad(c, widths[i])).join(' | ')} |`;
  const sep = `| ${widths.map((w) => '-'.repeat(w)).join(' | ')} |`;
  console.log('\n=== M5d 记忆碎片基准结果 ===');
  console.log(line(head));
  console.log(sep);
  for (const r of rows) console.log(line(r));
}

const tmpPrefix = path.join(os.tmpdir(), 'cockpit-memory-bench-');
let tmpRoot = '';
let gen = null;
let stTa = null;
const metrics = { node: process.version, scale: { fragments: N, iters: ITERS, cold: COLD, memEntries: MEM_ENTRIES } };
const origOrch = { conductorsDir: orch.conductorsDir, conductors: orch.conductors, conductorId: orch.conductorId, memory: orch.memory };

function cleanup() {
  try { if (stTa) stTa.flush(); } catch { /* ignore */ }
  try { if (gen) gen.flush(); } catch { /* ignore */ }
  orch.conductorsDir = origOrch.conductorsDir;
  orch.conductors = origOrch.conductors;
  orch.conductorId = origOrch.conductorId;
  orch.memory = origOrch.memory;
  try { if (orch.memSectionMemo) orch.memSectionMemo.clear(); } catch { /* ignore */ }
  try { if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

// 碎片编号补零（mod001 不包含 mod011 子串，避免 cue 词级碰撞把候选池冲大 → score 被摊薄过滤）；
// 每组 project 最多 ~20 个碎片，保证 project 线索归一化后的 p 值不至于把 score 压到 minScore 以下。
const mid = (i) => String(i).padStart(3, '0');
const GROUPS = Math.max(10, Math.ceil(N / 20));
const hitsLines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
function spy(obj, names) {
  const counts = {};
  const restores = [];
  for (const name of names) {
    const orig = obj[name];
    counts[name] = 0;
    if (typeof orig !== 'function') continue;
    obj[name] = function (...a) { counts[name] += 1; return orig.apply(this, a); };
    restores.push(() => { obj[name] = orig; });
  }
  return { counts, restore: () => restores.forEach((f) => f()) };
}

function main() {
  // 结构性失败 1：临时目录建不出来 → 非 0 退出
  try { tmpRoot = fs.mkdtempSync(tmpPrefix); } catch (e) {
    console.error('结构性失败：无法创建临时目录：', (e && e.stack) || e);
    process.exitCode = 1;
    return;
  }

  const tStart = ns();
  const baseDir = path.join(tmpRoot, 'base', 'cond_bench');

  // ================= 0. 造数据（N 条碎片，只写临时目录） =================
  gen = new MemoryStore(baseDir, 'cond_bench');
  gen.init();
  const tGen = ns();
  for (let i = 0; i < N; i += 1) {
    const p = `/p/bench${i % GROUPS}`;
    gen.createTaskFragment(
      { id: `run_bench_${i}`, project: p },
      {
        title: `基准碎片 ${i} 模块 mod${mid(i)} 定位`,
        project: p,
        prompt: `目标：在 ${p} 实现模块 mod${mid(i)} 的定位与验证；关键词 benchkw${mid(i % 10)} 相关说明。`,
        contextSlice: { summary: `模块 mod${mid(i)} 定位摘要（基准数据）` },
      },
    );
  }
  gen.flush();
  const genMs = msOf(tGen);
  addRow('准备：生成碎片', `${N} 条`, r3(genMs), `每条 1 次 fragment 落盘 + index 重写；均值 ${r4(genMs / N)} ms/条`);
  metrics.generateMs = r3(genMs);

  // ================= 1. 索引加载（耗时 + heapUsed 差） =================
  const stLoad = new MemoryStore(baseDir, 'cond_bench');
  const heap0 = process.memoryUsage().heapUsed;
  const t1 = ns();
  stLoad.init();                               // 全量：读 index.json + 全部 fragment 文件
  const initMs = msOf(t1);
  const heap1 = process.memoryUsage().heapUsed;
  const t2 = ns();
  stLoad.init();                               // 已加载短路（M5c-2a）：不再读盘
  const initAgainMs = msOf(t2);
  const t3 = ns();
  stLoad.rebuildIndex();                       // 索引重建 + 写 index.json
  const rebuildMs = msOf(t3);
  const t4 = ns();
  stLoad.load({ force: true });                // 强制全量重载
  const forceMs = msOf(t4);
  const heap2 = process.memoryUsage().heapUsed;
  const heapDeltaMb = (heap2 - heap0) / 1048576;
  const initHeapMb = (heap1 - heap0) / 1048576;

  addRow('索引加载 load()（首次）', `${N} 碎片`, r3(initMs), `heap ${initHeapMb >= 0 ? '+' : ''}${initHeapMb.toFixed(2)} MB（未强制 GC，GC 触发时可为负）；loadCount=${stLoad.stats().loadCount}`);
  addRow('索引加载 init()（已加载短路）', `${N} 碎片`, r3(initAgainMs), 'M5c-2a _loaded 短路，不读盘');
  addRow('索引 rebuildIndex()', `${N} 碎片`, r3(rebuildMs), '重建内存索引 + 写 index.json');
  addRow('索引 load({force:true})', `${N} 碎片`, r3(forceMs), '强制全量重读（含 flush）');
  ok('索引加载：碎片数与索引条目齐全', stLoad.fragments.size === N && stLoad.index.byTaskId && Object.keys(stLoad.index.byTaskId).length === N,
    JSON.stringify({ frags: stLoad.fragments.size, byTaskId: Object.keys(stLoad.index.byTaskId || {}).length }));
  ok('索引内存化：已加载短路不重复读盘（loadCount=2：init + force）', stLoad.stats().loadCount === 2, `loadCount=${stLoad.stats().loadCount}`);
  ok('索引加载：短路 init() 不慢于首次全量 init()（宽松）', initAgainMs <= initMs * 1.5 + 0.05,
    JSON.stringify({ first: r4(initMs), again: r4(initAgainMs) }));
  metrics.index = {
    initMs: r3(initMs), initAgainMs: r3(initAgainMs), rebuildMs: r3(rebuildMs), forceMs: r3(forceMs),
    heapInitDeltaMb: r4(initHeapMb), heapTotalDeltaMb: r4(heapDeltaMb),
  };

  // ================= 2. 体积（字节 / 碎片） =================
  const memDir = path.join(baseDir, 'memory');
  const indexBytes = fs.statSync(path.join(memDir, 'index.json')).size;
  const fragDir = path.join(memDir, 'fragments');
  const fragFiles = fs.readdirSync(fragDir).filter((n) => n.endsWith('.json'));
  const fragBytes = fragFiles.reduce((s, n) => s + fs.statSync(path.join(fragDir, n)).size, 0);
  const hitsBytes = fs.statSync(path.join(memDir, 'hits.jsonl')).size;

  // memory.json 由 orchestrator.saveConductorMemory 落盘（store 只声明路径不写）
  const memoCondDir = path.join(tmpRoot, 's_memo_cond');
  const cid = 'cond_bench';
  const memEntries = [];
  for (let i = 0; i < MEM_ENTRIES; i += 1) {
    memEntries.push({
      id: `m${i}`,
      role: i % 2 ? 'assistant' : 'user',
      text: `长期记忆条目 ${i}：模块 mod${mid(i % N)} 的结论摘要（基准数据，用于体积与渲染耗时测量）`,
      level: 3,
      hits: 2,
      refs: [`frag_run_bench_${i % N}`],
      updatedAt: 0,
    });
  }
  const mcond = { id: cid, name: 'bench', messages: [], memory: { schema: 2, entries: memEntries, folded: 120, faded: 30, updatedAt: 0 } };
  orch.conductorsDir = memoCondDir;
  orch.conductors = new Map([[cid, mcond]]);
  orch.conductorId = cid;
  orch.memory = bridge.createManager();
  if (orch.memSectionMemo) orch.memSectionMemo.clear();
  orch.saveConductorMemory(mcond);
  const memFile = path.join(memoCondDir, cid, 'memory.json');
  const memoryBytes = fs.statSync(memFile).size;

  addRow('体积 index.json', `${N} 碎片`, '—', `${kb(indexBytes)}（${Math.round(indexBytes / Math.max(1, N))} B/碎片）`);
  addRow('体积 fragments/*.json', `${fragFiles.length} 个文件`, '—', `${kb(fragBytes)}（${Math.round(fragBytes / Math.max(1, fragFiles.length))} B/碎片）`);
  addRow('体积 hits.jsonl（生成阶段）', `${hitsLines(path.join(memDir, 'hits.jsonl'))} 行`, '—', `${kb(hitsBytes)}（生成阶段未激活）`);
  addRow('体积 memory.json', `${MEM_ENTRIES} 条长期记忆`, '—', `${kb(memoryBytes)}（${Math.round(memoryBytes / Math.max(1, MEM_ENTRIES))} B/条）`);
  ok('体积：碎片文件数 = N 且 index.json 非空', fragFiles.length === N && indexBytes > 0, JSON.stringify({ files: fragFiles.length, indexBytes }));
  metrics.size = {
    indexBytes, fragBytes, fragFiles: fragFiles.length, hitsBytes, memoryBytes, memEntries: MEM_ENTRIES,
    indexBytesPerFragment: Math.round(indexBytes / Math.max(1, N)),
    fragBytesPerFragment: Math.round(fragBytes / Math.max(1, fragFiles.length)),
  };

  // ================= 3. taskActivation 冷 / 热 =================
  const taDir = path.join(tmpRoot, 's_ta', 'cond_bench');
  fs.cpSync(baseDir, taDir, { recursive: true });
  const itTa = bridge.createManager().forConductor(taDir, 'cond_bench');
  stTa = itTa._store();
  const taRun = { id: 'run_bench_3', project: `/p/bench${3 % GROUPS}`, title: `mod${mid(3)} tk${mid(3)}` };
  // 预热：写缓存直到 store.revision 稳定（首次激活会推进 revision → 缓存 key 变化一次，属正常；
  // 稳定后再测热路径，才测得到“纯缓存命中”）
  let taWarm = '';
  let taPrevRev = -1;
  for (let w = 0; w < 5; w += 1) {
    taWarm = itTa.taskActivation(taRun, { reason: 'dispatch', turnId: 'bench:ta' });
    if (stTa.revision === taPrevRev) break;
    taPrevRev = stTa.revision;
  }
  const taHitsFile = path.join(taDir, 'memory', 'hits.jsonl');
  const taHitsBefore = hitsLines(taHitsFile);
  const spTa = spy(stTa, ['retrieveCues', 'queryIndex', 'activate', 'buildActivationBlock']);
  const tTaHot = ns();
  for (let i = 1; i < ITERS; i += 1) itTa.taskActivation(taRun, { reason: 'dispatch', turnId: 'bench:ta' });
  const taHotMs = msOf(tTaHot);
  const taSpy = JSON.parse(JSON.stringify(spTa.counts));
  spTa.restore();
  const taHitsAfter = hitsLines(taHitsFile);
  const coldTaRuns = Array.from({ length: COLD }, (_, i) => ({
    id: `run_cold_${i}`, project: `/p/bench${i % GROUPS}`, title: `mod${mid(i % N)} tk${mid(i % N)}`,
  }));
  let taColdNonEmpty = 0;
  const tTaCold = ns();
  for (let i = 0; i < COLD; i += 1) {
    if (itTa.taskActivation(coldTaRuns[i], { reason: 'dispatch', turnId: `bench:cold:${i}` })) taColdNonEmpty += 1;
  }
  const taColdMs = msOf(tTaCold);
  const taHotPer = taHotMs / Math.max(1, ITERS - 1);
  const taColdPer = taColdMs / Math.max(1, COLD);

  addRow('taskActivation 热（缓存命中）', `${ITERS - 1} 次`, r3(taHotMs), `均值 ${r4(taHotPer)} ms/次；store 查询 ${Object.values(taSpy).reduce((a, b) => a + b, 0)} 次`);
  addRow('taskActivation 冷（缓存未命中）', `${COLD} 次`, r3(taColdMs), `均值 ${r4(taColdPer)} ms/次；非空块 ${taColdNonEmpty}/${COLD}`);
  ok('taskActivation 预热返回非空激活块（数据可匹配）', !!taWarm, `len=${String(taWarm || '').length}`);
  ok('taskActivation 热路径不再触发 store 查询（retrieveCues/queryIndex/activate/buildActivationBlock = 0）',
    Object.values(taSpy).every((v) => v === 0), JSON.stringify(taSpy));
  ok('taskActivation 热路径只读（hits.jsonl 行数不变）', taHitsAfter === taHitsBefore, JSON.stringify({ before: taHitsBefore, after: taHitsAfter }));
  ok('taskActivation 冷路径多数返回非空块（≥80%，否则冷耗时不可比）', taColdNonEmpty >= Math.ceil(COLD * 0.8), `${taColdNonEmpty}/${COLD}`);
  ok('taskActivation 热耗时 ≤ 冷耗时 × 1.5 + 0.05ms（宽松）', taHotPer <= taColdPer * 1.5 + 0.05,
    JSON.stringify({ hotPerMs: r4(taHotPer), coldPerMs: r4(taColdPer) }));
  addRow('体积 hits.jsonl（激活后）', `${hitsLines(taHitsFile)} 行`, '—', `${kb(fs.statSync(taHitsFile).size)}（预热+冷路径审计写入）`);
  metrics.taskActivation = { warmLen: String(taWarm || '').length, hotMs: r3(taHotMs), hotPerMs: r4(taHotPer), coldMs: r3(taColdMs), coldPerMs: r4(taColdPer), coldNonEmpty: taColdNonEmpty, hotStoreCalls: taSpy };

  // ================= 4. recall() 系统记忆文本块 冷 / 热 =================
  const rcDir = path.join(tmpRoot, 's_recall', 'cond_bench');
  fs.cpSync(baseDir, rcDir, { recursive: true });
  const itRc = bridge.createManager().forConductor(rcDir, 'cond_bench');
  const stRc = itRc._store();
  const rcQuery = `mod${mid(3)} 定位`;
  const rcWarm = itRc.recall({ query: rcQuery, limit: 2 });
  const spRc = spy(stRc, ['queryIndex', 'buildActivationBlock', 'retrieveCues', 'activate']);
  const tRcHot = ns();
  for (let i = 1; i < ITERS; i += 1) itRc.recall({ query: rcQuery, limit: 2 });
  const rcHotMs = msOf(tRcHot);
  const rcSpy = JSON.parse(JSON.stringify(spRc.counts));
  spRc.restore();
  const coldQueries = Array.from({ length: COLD }, (_, i) => (
    i < N ? `mod${mid(i)} 定位` : `mod${mid(i % N)} 定位 (${i})`
  ));
  let rcColdNonEmpty = 0;
  const tRcCold = ns();
  for (let i = 0; i < COLD; i += 1) {
    if (itRc.recall({ query: coldQueries[i], limit: 2 }).block) rcColdNonEmpty += 1;
  }
  const rcColdMs = msOf(tRcCold);
  const rcHotPer = rcHotMs / Math.max(1, ITERS - 1);
  const rcColdPer = rcColdMs / Math.max(1, COLD);

  addRow('recall 热（缓存命中）', `${ITERS - 1} 次`, r3(rcHotMs), `均值 ${r4(rcHotPer)} ms/次；store 查询 ${Object.values(rcSpy).reduce((a, b) => a + b, 0)} 次`);
  addRow('recall 冷（缓存未命中）', `${COLD} 次`, r3(rcColdMs), `均值 ${r4(rcColdPer)} ms/次；非空块 ${rcColdNonEmpty}/${COLD}`);
  ok('recall 预热返回非空文本块（含碎片标题关键词）', !!(rcWarm && rcWarm.block), JSON.stringify({ count: rcWarm && rcWarm.count, len: rcWarm && rcWarm.block && rcWarm.block.length }));
  ok('recall 热路径不再触发 store 查询（queryIndex/buildActivationBlock/retrieveCues/activate = 0）',
    Object.values(rcSpy).every((v) => v === 0), JSON.stringify(rcSpy));
  ok('recall 冷路径多数返回非空块（≥80%）', rcColdNonEmpty >= Math.ceil(COLD * 0.8), `${rcColdNonEmpty}/${COLD}`);
  ok('recall 热耗时 ≤ 冷耗时 × 1.5 + 0.05ms（宽松）', rcHotPer <= rcColdPer * 1.5 + 0.05,
    JSON.stringify({ hotPerMs: r4(rcHotPer), coldPerMs: r4(rcColdPer) }));
  metrics.recall = { hotMs: r3(rcHotMs), hotPerMs: r4(rcHotPer), coldMs: r3(rcColdMs), coldPerMs: r4(rcColdPer), coldNonEmpty: rcColdNonEmpty, hotStoreCalls: rcSpy };

  // ================= 5. renderMemorySection 备忘录 冷 / 热 =================
  const itMemo = orch.memoryFor(cid);
  const stMemo = itMemo && typeof itMemo._store === 'function' ? itMemo._store() : null;
  const secWarm = orch.renderMemorySection(mcond.memory, cid);   // 预热：写备忘录
  const tMemoHot = ns();
  for (let i = 1; i < ITERS; i += 1) orch.renderMemorySection(mcond.memory, cid);
  const memoHotMs = msOf(tMemoHot);
  const coldMems = Array.from({ length: COLD }, () => JSON.parse(JSON.stringify(mcond.memory)));
  const tMemoCold = ns();
  for (let i = 0; i < COLD; i += 1) orch.renderMemorySection(coldMems[i], cid);
  const memoColdMs = msOf(tMemoCold);
  const memoHotPer = memoHotMs / Math.max(1, ITERS - 1);
  const memoColdPer = memoColdMs / Math.max(1, COLD);

  addRow('renderMemorySection 热（备忘录命中）', `${ITERS - 1} 次`, r3(memoHotMs), `均值 ${r4(memoHotPer)} ms/次；${MEM_ENTRIES} 条长期记忆`);
  addRow('renderMemorySection 冷（未命中重算）', `${COLD} 次`, r3(memoColdMs), `均值 ${r4(memoColdPer)} ms/次；每次新 mem 对象`);
  ok('renderMemorySection 渲染出记忆段（含条目与折叠数）', secWarm.includes('长期记忆') && secWarm.includes('较早 120 条'), `len=${secWarm.length}`);
  ok('renderMemorySection 备忘录记录 store.revision', !!(stMemo && orch.memSectionMemo && orch.memSectionMemo.get(cid) && orch.memSectionMemo.get(cid).rev === stMemo.revision),
    JSON.stringify({ rev: stMemo && stMemo.revision }));
  ok('renderMemorySection 热耗时 ≤ 冷耗时 × 1.5 + 0.05ms（宽松）', memoHotPer <= memoColdPer * 1.5 + 0.05,
    JSON.stringify({ hotPerMs: r4(memoHotPer), coldPerMs: r4(memoColdPer) }));
  metrics.renderMemorySection = { hotMs: r3(memoHotMs), hotPerMs: r4(memoHotPer), coldMs: r3(memoColdMs), coldPerMs: r4(memoColdPer), entries: MEM_ENTRIES };

  // ================= 清理与隔离 =================
  cleanup();
  ok('临时目录已清理', !fs.existsSync(tmpRoot));
  ok('数据只落 os.tmpdir()（未触碰 ~/.cockpit）',
    path.resolve(tmpRoot).startsWith(path.resolve(os.tmpdir())) && !path.resolve(tmpRoot).startsWith(path.join(os.homedir(), '.cockpit')),
    tmpRoot);

  const totalMs = msOf(tStart);
  addRow('汇总', '—', r3(totalMs), `断言 PASS ${pass} / FAIL ${fail}；详见下方 BENCH_JSON`);
  metrics.asserts = { pass, fail };
  metrics.totalMs = r3(totalMs);
  printTable();
  console.log(`\n汇总：PASS ${pass} / FAIL ${fail}，总耗时 ${r3(totalMs)} ms（失败仅提示，不影响退出码）`);
  console.log(`BENCH_JSON: ${JSON.stringify(metrics)}`);
}

try {
  main();
} catch (e) {
  console.error('基准脚本异常（结构性失败）：', (e && e.stack) || e);
  cleanup();
  process.exitCode = 1;
}
