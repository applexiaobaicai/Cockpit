'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实数据）：
// M5c-1（docs :393）FragmentStore L2 LRU（容量 64）+ hit 计数写回合并（200ms debounce）+ flush 策略与触发点。
// 用法：node scripts/selftest-memory-m5c.js
// 说明：6-9 节留给 M5c-2（docs :394 激活块/系统记忆文本小缓存 + 索引内存化），本轮留空标注。
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const storePath = path.join(ROOT, 'electron/lib/memory-store.js');
const integPath = path.join(ROOT, 'electron/lib/memory-integration.js');
const orchPath = path.join(ROOT, 'electron/lib/orchestrator.js');
const lib = require(storePath);
const bridge = require(integPath);
const orch = require(orchPath);
const { MemoryStore, DEFAULT_OPTS } = lib;

let pass = 0;
function ok(name, cond, extra) {
  assert(cond, `FAIL: ${name}${extra ? ' | ' + extra : ''}`);
  pass += 1;
  console.log(`PASS  ${name}${extra ? '  [' + extra + ']' : ''}`);
}
function eq(name, got, exp) { ok(name, JSON.stringify(got) === JSON.stringify(exp), `got=${JSON.stringify(got)} exp=${JSON.stringify(exp)}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-memory-m5c-'));

(async () => {
  // ================= 1. 常量与接线 =================
  console.log('\n=== 1. 常量与接线（LRU 容量 / debounce / flush 触发点） ===');
  eq('DEFAULT_OPTS.lruSize === 64（docs :428 碎片 LRU 容量）', DEFAULT_OPTS.lruSize, 64);
  eq('DEFAULT_OPTS.hitDebounceMs === 200（docs :429 hits 写回 debounce）', DEFAULT_OPTS.hitDebounceMs, 200);
  const storeSrc = fs.readFileSync(storePath, 'utf8');
  ok('memory-store 具备 flush/_markHitDirty/_flushDirty/_scheduleFlush',
    ['flush() {', '_markHitDirty(frag)', '_flushDirty(limit)', '_scheduleFlush()'].every((k) => storeSrc.includes(k)));
  ok('memory-store 未新增 process.on(exit)/signal 全局钩子', !/process\.on\(\s*['"](exit|SIGINT|SIGTERM|SIGBREAK)/.test(storeSrc));
  const integSrc = fs.readFileSync(integPath, 'utf8');
  ok('memory-integration 具备 flush()/flushAll() 且淘汰时先 flush',
    integSrc.includes('flush() {') && integSrc.includes('flushAll() {') && /evicted\.flush\(\)/.test(integSrc));
  ok('memory-integration 未新增 process.on(exit)/signal 全局钩子', !/process\.on\(\s*['"](exit|SIGINT|SIGTERM|SIGBREAK)/.test(integSrc));
  const orchSrc = fs.readFileSync(orchPath, 'utf8');
  ok('orchestrator 接线：flushConductorMemory 定义 + 回合结束调用 + shutdown flushAll',
    /flushConductorMemory\(c\) \{/.test(orchSrc) && /flushConductorMemory\(conductor\)/.test(orchSrc) && /this\.memory\.flushAll\(\)/.test(orchSrc));

  // ================= 2. L2 LRU：容量 64 + 访问序 + 淘汰顺序 =================
  console.log('\n=== 2. L2 LRU：容量 64 / 访问序 / 淘汰顺序 ===');
  const lruDir = path.join(tmpRoot, 'c', 'cond_lru');
  const stLru = new MemoryStore(lruDir, 'cond_lru', { hitLevelThresholds: [50, 80, 100] });
  stLru.init();
  for (let i = 0; i < 70; i += 1) {
    stLru.createTaskFragment({ id: `run_l${i}`, project: '/p/lru' }, { title: `LRU 碎片 ${i}`, project: '/p/lru', prompt: '目标：只读定位' });
  }
  const lru1 = stLru.stats().lru;
  ok('LRU 容量 = 64（创建 70 个碎片后仍 64 条）', lru1.length === 64, `len=${lru1.length}`);
  ok('LRU 最近访问在前（最新 = frag_run_l69）', lru1[0] === 'frag_run_l69');
  ok('LRU 淘汰最旧 6 条（l0..l5 不在列表，l6 仍在）',
    ['frag_run_l0', 'frag_run_l1', 'frag_run_l2', 'frag_run_l3', 'frag_run_l4', 'frag_run_l5'].every((id) => !lru1.includes(id)) && lru1.includes('frag_run_l6'));
  const lastBefore = lru1[lru1.length - 1];
  stLru.getFragmentById('frag_run_l10');
  const lru2 = stLru.stats().lru;
  ok('访问 frag_run_l10 → 提到最前（重排不重复、容量仍 64、次序确定）',
    lru2[0] === 'frag_run_l10' && lru2.length === 64 && lru2[lru2.length - 1] === lastBefore &&
    lru2.filter((id) => id === 'frag_run_l10').length === 1 && lru2[1] === 'frag_run_l69',
    `last=${lastBefore} head=${lru2[0]} second=${lru2[1]}`);
  ok('LRU 不淘汰内存碎片对象（设计稿未写明；本实现最保守：fragments 仍全量 70）', stLru.stats().fragments === 70);

  // ================= 3. hit 计数写回合并 + flush 幂等 =================
  console.log('\n=== 3. hit 计数写回合并（200ms 内多次普通 hit 只写盘 1 次）+ flush 幂等 ===');
  const mergeDir = path.join(tmpRoot, 'c', 'cond_merge');
  const stMerge = new MemoryStore(mergeDir, 'cond_merge', { hitLevelThresholds: [50, 80, 100] });
  stMerge.init();
  stMerge.createTaskFragment({ id: 'run_m1', project: '/p/merge' }, { title: '合并测试', project: '/p/merge', prompt: '目标：只读定位' });
  const fragFile = path.join(mergeDir, 'memory', 'fragments', 'frag_run_m1.json');
  const hitsFile = path.join(mergeDir, 'memory', 'hits.jsonl');
  const diskHit = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).stats.hitCount;
  const hitsLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).length;
  // monkey-patch 写盘计数（只统计本碎片文件的 writeFileSync/renameSync）
  const origWrite = fs.writeFileSync;
  const origRename = fs.renameSync;
  let writeCalls = 0;
  let renameCalls = 0;
  fs.writeFileSync = function (file, ...rest) {
    if (String(file).includes('frag_run_m1.json')) writeCalls += 1;
    return origWrite.call(fs, file, ...rest);
  };
  fs.renameSync = function (from, to) {
    if (String(to).includes('frag_run_m1.json')) renameCalls += 1;
    return origRename.call(fs, from, to);
  };
  try {
    const h0 = hitsLines(hitsFile);
    for (let i = 1; i <= 5; i += 1) stMerge.activate(['frag_run_m1'], { turnId: `t${i}`, reason: 'cue' });
    ok('5 次普通 hit：碎片文件 0 次写盘（尚未 flush/debounce）', writeCalls === 0 && renameCalls === 0, `w=${writeCalls} r=${renameCalls}`);
    ok('5 次普通 hit：内存 hitCount=5 / dirty=1', stMerge.getFragmentById('frag_run_m1').stats.hitCount === 5 && stMerge.stats().dirty === 1, JSON.stringify({ h: stMerge.getFragmentById('frag_run_m1').stats.hitCount, d: stMerge.stats().dirty }));
    ok('hits.jsonl 仍逐事件同步 append（5 行，未合并/未异步）', hitsLines(hitsFile) - h0 === 5, `delta=${hitsLines(hitsFile) - h0}`);
    ok('debounce 未到期前磁盘仍是旧值（内存态领先磁盘 ≤200ms）', diskHit(fragFile) === 0, `disk=${diskHit(fragFile)}`);
    const stOther = new MemoryStore(mergeDir, 'cond_merge', { hitLevelThresholds: [50, 80, 100] });
    stOther.init();
    ok('dirty 未 flush 时新实例（另一进程视角）读盘读到旧 hitCount=0（文档化行为）', stOther.getFragmentById('frag_run_m1').stats.hitCount === 0);
    const r1 = stMerge.flush();
    ok('flush()：5 次 hit 合并为 1 次写盘', r1.flushed === 1 && r1.ok === true && writeCalls === 1 && renameCalls === 1, JSON.stringify({ r1, writeCalls, renameCalls }));
    ok('flush() 后磁盘 hitCount 与内存一致 = 5', diskHit(fragFile) === 5 && stMerge.getFragmentById('frag_run_m1').stats.hitCount === 5);
    ok('flush() 后 dirty 清空', stMerge.stats().dirty === 0);
    const mtime1 = fs.statSync(fragFile).mtimeMs;
    const r2 = stMerge.flush();
    ok('flush() 幂等：第二次 flushed=0、不再写盘、mtime 不变',
      r2.flushed === 0 && writeCalls === 1 && renameCalls === 1 && fs.statSync(fragFile).mtimeMs === mtime1, JSON.stringify(r2));
    const sM = stMerge.stats();
    ok('stats() additive 新字段（flushes/flushedIds/flushSkipped/flushErrors/revision）',
      sM.flushes === 1 && sM.flushedIds === 1 && sM.flushSkipped === 0 && sM.flushErrors === 0 && sM.revision > 0, JSON.stringify(sM));
  } finally {
    fs.writeFileSync = origWrite;
    fs.renameSync = origRename;
  }

  console.log('\n=== 3b. 默认阈值：普通 hit 不写盘、跨阈值升级立即落盘 ===');
  const strDir = path.join(tmpRoot, 'c', 'cond_struct');
  const stStr = new MemoryStore(strDir, 'cond_struct');
  stStr.init();
  stStr.createTaskFragment({ id: 'run_s1', project: '/p/struct' }, { title: '升级测试', project: '/p/struct', prompt: '目标：只读定位' });
  const sFile = path.join(strDir, 'memory', 'fragments', 'frag_run_s1.json');
  const lv0 = stStr.getFragmentById('frag_run_s1').stats.level;
  stStr.activate(['frag_run_s1'], { turnId: 'u1' });
  ok('默认阈值：第 1 次 hit 未跨阈值 → 不立即落盘（dirty=1、磁盘 0）', diskHit(sFile) === 0 && stStr.stats().dirty === 1, JSON.stringify({ d: diskHit(sFile), dirty: stStr.stats().dirty }));
  stStr.activate(['frag_run_s1'], { turnId: 'u2' });
  const sDisk = JSON.parse(fs.readFileSync(sFile, 'utf8')).stats;
  ok('第 2 次 hit 跨阈值 → 升级并立即落盘（hitCount=2、level+1）', sDisk.hitCount === 2 && sDisk.level === lv0 + 1, JSON.stringify({ hit: sDisk.hitCount, lv: sDisk.level, lv0 }));
  ok('升级落盘同时清空 dirty（把积压的普通 hit 一并合并）', stStr.stats().dirty === 0);

  // ================= 4. debounce 到期自动落盘 =================
  console.log('\n=== 4. debounce（200ms）到期自动落盘 ===');
  const dbDir = path.join(tmpRoot, 'c', 'cond_debounce');
  const stDb = new MemoryStore(dbDir, 'cond_debounce', { hitLevelThresholds: [50, 80, 100] });
  stDb.init();
  stDb.createTaskFragment({ id: 'run_d1', project: '/p/db' }, { title: 'debounce 测试', project: '/p/db', prompt: '目标：只读定位' });
  const dFile = path.join(dbDir, 'memory', 'fragments', 'frag_run_d1.json');
  stDb.activate(['frag_run_d1'], { turnId: 'd1' });
  stDb.activate(['frag_run_d1'], { turnId: 'd2' });
  ok('debounce 期间磁盘未变（dirty=1）', diskHit(dFile) === 0 && stDb.stats().dirty === 1);
  await sleep(280);
  ok('200ms 后自动落盘（hitCount=2）且 dirty 清空', diskHit(dFile) === 2 && stDb.stats().dirty === 0 && stDb.stats().flushes >= 1, JSON.stringify({ disk: diskHit(dFile), dirty: stDb.stats().dirty, flushes: stDb.stats().flushes }));

  // ================= 5. 降级/守卫/容量/隔离/触发点 =================
  console.log('\n=== 5. 失败降级不抛错 / stamp 守卫 / dirty 容量 / 隔离 / flush 触发点 ===');
  // 5.1 注入写盘抛错 → 不抛、hit 仍计入内存、dirty 保留
  const failDir = path.join(tmpRoot, 'c', 'cond_fail');
  const stFail = new MemoryStore(failDir, 'cond_fail', { hitLevelThresholds: [50, 80, 100] });
  stFail.init();
  stFail.createTaskFragment({ id: 'run_f1', project: '/p/fail' }, { title: '失败降级', project: '/p/fail', prompt: '目标：只读定位' });
  const fFile = path.join(failDir, 'memory', 'fragments', 'frag_run_f1.json');
  const acted = stFail.activate(['frag_run_f1'], { turnId: 'f1' });
  ok('注入前：hit 已计入内存（activate 返回 hitCount=1、dirty=1）', acted[0].hitCount === 1 && stFail.stats().dirty === 1);
  let threwFlush = false;
  let rf = null;
  const origRename2 = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (String(to).includes('frag_run_f1.json')) throw new Error('注入写盘失败');
    return origRename2.call(fs, from, to);
  };
  try { rf = stFail.flush(); } catch { threwFlush = true; } finally { fs.renameSync = origRename2; }
  ok('注入写盘抛错：flush() 不抛错，返回 ok:false/flushed:0/errors>=1', threwFlush === false && !!rf && rf.flushed === 0 && rf.ok === false && rf.errors >= 1, JSON.stringify(rf));
  ok('失败降级：dirty 保留、flushErrors 计数、内存 hitCount 仍=1',
    stFail.stats().dirty === 1 && stFail.stats().flushErrors === 1 && stFail.getFragmentById('frag_run_f1').stats.hitCount === 1,
    JSON.stringify({ dirty: stFail.stats().dirty, err: stFail.stats().flushErrors }));
  ok('失败降级：磁盘仍为旧值（未写坏碎片文件）', diskHit(fFile) === 0);
  const rf2 = stFail.flush();
  ok('恢复后再 flush() 成功落盘 hitCount=1', rf2.flushed === 1 && rf2.ok === true && diskHit(fFile) === 1, JSON.stringify(rf2));

  // 5.2 stamp 守卫：磁盘被外部改动 → 不覆盖
  const stampDir = path.join(tmpRoot, 'c', 'cond_stamp');
  const stStamp = new MemoryStore(stampDir, 'cond_stamp', { hitLevelThresholds: [50, 80, 100] });
  stStamp.init();
  stStamp.createTaskFragment({ id: 'run_p1', project: '/p/stamp' }, { title: 'stamp 测试', project: '/p/stamp', prompt: '目标：只读定位' });
  const pFile = path.join(stampDir, 'memory', 'fragments', 'frag_run_p1.json');
  stStamp.activate(['frag_run_p1'], { turnId: 'p1' });
  const external = JSON.parse(fs.readFileSync(pFile, 'utf8'));
  external.title = '外部进程改写（不应被覆盖）';
  fs.writeFileSync(pFile, JSON.stringify(external, null, 2), 'utf8');
  const rs = stStamp.flush();
  ok('外部改动后 flush() 跳过覆盖（skipped=1、flushed=0）', rs.skipped === 1 && rs.flushed === 0, JSON.stringify(rs));
  ok('外部内容未被覆盖（title 保持外部值）', JSON.parse(fs.readFileSync(pFile, 'utf8')).title === '外部进程改写（不应被覆盖）');
  ok('flushSkipped 计数 + dirty 不堆积', stStamp.stats().flushSkipped === 1 && stStamp.stats().dirty === 0);

  // 5.3 dirty 写回窗口受 lruSize(64) 约束
  const capDir = path.join(tmpRoot, 'c', 'cond_cap');
  const stCap = new MemoryStore(capDir, 'cond_cap');
  stCap.init();
  for (let i = 0; i < 65; i += 1) {
    stCap.createTaskFragment({ id: `run_c${i}`, project: '/p/cap' }, { title: `容量 ${i}`, project: '/p/cap', prompt: '目标：只读定位' });
  }
  for (let i = 0; i < 65; i += 1) stCap.activate([`frag_run_c${i}`], { turnId: `cap_${i}` });
  const capDiskHit = (i) => JSON.parse(fs.readFileSync(path.join(capDir, 'memory', 'fragments', `frag_run_c${i}.json`), 'utf8')).stats.hitCount;
  ok('dirty 超 lruSize=64 → 立即落最旧 1 条（dirty=64、c0 已落盘=1）', stCap.stats().dirty === 64 && capDiskHit(0) === 1, JSON.stringify({ dirty: stCap.stats().dirty, c0: capDiskHit(0) }));
  ok('最新一条仍在 dirty 未写盘（c64 磁盘=0）', capDiskHit(64) === 0);

  // 5.4 隔离：按 conductor 目录分开，不共享 dirty/lru/hits
  const isoA = path.join(tmpRoot, 'c', 'cond_iso_a');
  const isoB = path.join(tmpRoot, 'c', 'cond_iso_b');
  const stA = new MemoryStore(isoA, 'cond_iso_a', { hitLevelThresholds: [50, 80, 100] });
  const stB = new MemoryStore(isoB, 'cond_iso_b', { hitLevelThresholds: [50, 80, 100] });
  stA.init();
  stB.init();
  stA.createTaskFragment({ id: 'run_iso', project: '/p/iso' }, { title: '隔离 A', project: '/p/iso', prompt: '目标：只读定位' });
  stB.createTaskFragment({ id: 'run_iso', project: '/p/iso' }, { title: '隔离 B', project: '/p/iso', prompt: '目标：只读定位' });
  stA.activate(['frag_run_iso'], { turnId: 'ia1' });
  ok('A 的 hit 不影响 B（B dirty=0、磁盘 hitCount=0）',
    stA.stats().dirty === 1 && stB.stats().dirty === 0 && diskHit(path.join(isoB, 'memory', 'fragments', 'frag_run_iso.json')) === 0);
  ok('A/B 的 lru 各自独立', stA.stats().lru.length === 1 && stB.stats().lru.length === 1);
  stA.flush();
  ok('flush A 只写 A 目录（A 磁盘=1、B hits.jsonl 仍 0 字节）',
    diskHit(path.join(isoA, 'memory', 'fragments', 'frag_run_iso.json')) === 1 && fs.statSync(path.join(isoB, 'memory', 'hits.jsonl')).size === 0);

  // 5.5 MemoryManager：flushAll / reset 前 flush
  const mgr = bridge.createManager();
  const mgDir = path.join(tmpRoot, 'c', 'cond_mgr');
  const itM = mgr.forConductor(mgDir, 'cond_mgr');
  itM.recordTask({ id: 'run_g1', project: '/p/mgr', title: '管理器 flush', prompt: '目标：只读定位' });
  const itMStore = itM._store();
  const mgFile = path.join(mgDir, 'memory', 'fragments', 'frag_run_g1.json');
  itMStore.activate(['frag_run_g1'], { turnId: 'g1' });
  ok('MemoryManager：hit 后 dirty=1、磁盘未变', itMStore.stats().dirty === 1 && diskHit(mgFile) === 0);
  const ra = mgr.flushAll();
  ok('flushAll() 落盘（flushed>=1、磁盘 hitCount=1）', ra.flushed >= 1 && diskHit(mgFile) === 1, JSON.stringify(ra));
  itMStore.activate(['frag_run_g1'], { turnId: 'g2' }); // 第 2 次 hit 跨阈值 → 升级立即落盘
  itMStore.activate(['frag_run_g1'], { turnId: 'g3' }); // 第 3 次 hit 普通 → 合并待写
  ok('reset 前：dirty=1、磁盘仍=2', itMStore.stats().dirty === 1 && diskHit(mgFile) === 2, JSON.stringify({ dirty: itMStore.stats().dirty, disk: diskHit(mgFile) }));
  mgr.reset();
  ok('reset() 前自动 flush（磁盘 hitCount=3）', diskHit(mgFile) === 3);

  // 5.6 orchestrator.flushConductorMemory（回合结束/退出前触发点）
  const origDir = orch.conductorsDir;
  const origConds = orch.conductors;
  const origCid = orch.conductorId;
  const origMgr = orch.memory;
  const orchDir = path.join(tmpRoot, 'conductors');
  const ocid = 'cond_m5c';
  const ocond = { id: ocid, name: 'm5c', messages: [], memory: { schema: 2, entries: [], updatedAt: 0 } };
  orch.conductorsDir = orchDir;
  orch.conductors = new Map([[ocid, ocond]]);
  orch.conductorId = ocid;
  orch.memory = bridge.createManager();
  try {
    const itO = orch.memoryFor(ocid);
    const stO = itO && typeof itO._store === 'function' ? itO._store() : null;
    ok('orchestrator.memoryFor → store 可用', !!stO);
    stO.createTaskFragment({ id: 'run_o1', project: '/p/o' }, { title: '接线', project: '/p/o', prompt: '目标：只读定位' });
    const oFile = path.join(orchDir, ocid, 'memory', 'fragments', 'frag_run_o1.json');
    stO.activate(['frag_run_o1'], { turnId: 'o1' });
    ok('orchestrator：未 flush 前 dirty=1、磁盘 hitCount=0', stO.stats().dirty === 1 && diskHit(oFile) === 0);
    const rfO = orch.flushConductorMemory(ocond);
    ok('flushConductorMemory 落盘（flushed=1、磁盘 hitCount=1）', !!rfO && rfO.flushed === 1 && diskHit(oFile) === 1, JSON.stringify(rfO));
    stO.activate(['frag_run_o1'], { turnId: 'o2' }); // 升级立即落盘
    stO.activate(['frag_run_o1'], { turnId: 'o3' }); // 普通 hit → dirty
    ok('回合结束前再次 dirty=1、磁盘=2', stO.stats().dirty === 1 && diskHit(oFile) === 2);
    orch.memory.flushAll();
    ok('shutdown 路径 flushAll 落盘（磁盘 hitCount=3）', diskHit(oFile) === 3);
  } finally {
    orch.conductorsDir = origDir;
    orch.conductors = origConds;
    orch.conductorId = origCid;
    orch.memory = origMgr;
  }

  // ================= 6. 激活块小缓存（M5c-2b：taskActivation 缓存 key 含 store.revision） =================
  console.log('\n=== 6. taskActivation 激活块缓存（key 含 store.revision） ===');
  const taDir = path.join(tmpRoot, 'c', 'cond_ta');
  const itTa = bridge.createManager().forConductor(taDir, 'cond_ta');
  itTa.recordTask({ id: 'run_ta1', project: '/p/ta', title: 'TA 前置任务', prompt: '目标：只读定位' });
  const stTa = itTa._store();
  const taHitsFile = path.join(taDir, 'memory', 'hits.jsonl');
  const taHits = () => { try { return fs.readFileSync(taHitsFile, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
  const taRun = { id: 'run_ta2', project: '/p/ta' };
  const ta1 = itTa.taskActivation(taRun, { reason: 'dispatch', turnId: 'ta:1' });
  ok('首次 taskActivation 返回非空激活块（含相关碎片标题）', ta1.includes('TA 前置任务'), `len=${ta1.length} rev=${stTa.revision}`);
  const ta2 = itTa.taskActivation(taRun, { reason: 'dispatch', turnId: 'ta:1' }); // 同轮去重 → revision 不变 → 新块写入缓存
  const taLinesBeforeHit = taHits();
  const taRevBeforeHit = stTa.revision;
  const ta3 = itTa.taskActivation(taRun, { reason: 'dispatch', turnId: 'ta:1' });
  ok('同 revision 再调 → 命中缓存（同一字符串、不再写 hits.jsonl、revision 不变）',
    ta3 === ta2 && taHits() === taLinesBeforeHit && stTa.revision === taRevBeforeHit,
    JSON.stringify({ same: ta3 === ta2, lines: [taLinesBeforeHit, taHits()], rev: [taRevBeforeHit, stTa.revision] }));
  ok('激活块缓存 key 带 revision（blocks 里有 ...:r<revision> 键）',
    [...itTa.blocks.keys()].some((k) => k.startsWith('task:cond_ta:run_ta2:') && k.endsWith(`:r${stTa.revision}`)),
    [...itTa.blocks.keys()].join(' | '));
  stTa.createTaskFragment({ id: 'run_ta3', project: '/p/ta' }, { title: 'TA 新增碎片', project: '/p/ta', prompt: '目标：只读定位' });
  const taRevAfterAdd = stTa.revision;
  const ta4 = itTa.taskActivation(taRun, { reason: 'dispatch', turnId: 'ta:1' });
  ok('store.revision 变化后 taskActivation 重算（不再命中旧文本、块含新碎片）',
    taRevAfterAdd > taRevBeforeHit && ta4 !== ta2 && ta4.includes('TA 新增碎片') && taHits() > taLinesBeforeHit,
    JSON.stringify({ rev: [taRevBeforeHit, taRevAfterAdd], hits: taHits(), hasNew: ta4.includes('TA 新增碎片') }));

  // ================= 7. recall() 系统记忆文本块小缓存（key 含入参 + store.revision） =================
  console.log('\n=== 7. recall() 系统记忆文本块缓存（同 revision 命中 / revision 变化失效） ===');
  const origQueryIndex = stTa.queryIndex.bind(stTa);
  let qCalls = 0;
  stTa.queryIndex = (...a) => { qCalls += 1; return origQueryIndex(...a); };
  try {
    const taHitsBeforeRecall = taHits();
    const taTurnBeforeRecall = JSON.stringify(stTa._lastTurn || null);
    const r1 = itTa.recall({ query: 'TA 前置任务', limit: 2 });
    ok('recall 首次返回非空块（[任务记忆激活]）', r1.count >= 1 && r1.block.startsWith('[任务记忆激活]'), `count=${r1.count} len=${r1.block.length}`);
    const r2 = itTa.recall({ query: 'TA 前置任务', limit: 2 });
    ok('同入参 + 同 revision → recall 缓存命中（同一块文本、未再走 store.queryIndex）',
      qCalls === 1 && r2.block === r1.block && JSON.stringify(r2.ids) === JSON.stringify(r1.ids),
      JSON.stringify({ qCalls, same: r2.block === r1.block }));
    const rLimit = itTa.recall({ query: 'TA 前置任务', limit: 1 });
    ok('limit 不同 → 独立缓存键（重新查、count=1）', rLimit.count === 1 && qCalls === 2, `qCalls=${qCalls} count=${rLimit.count}`);
    stTa.createTaskFragment({ id: 'run_ta4', project: '/p/ta' }, { title: 'TA 缓存测试四', project: '/p/ta', prompt: '目标：只读定位' });
    const taRevAfterAdd2 = stTa.revision;
    const r3 = itTa.recall({ query: 'TA 前置任务', limit: 2 });
    ok('store.revision 变化后 recall 缓存失效并重算（重新走 store.queryIndex）',
      qCalls === 3 && taRevAfterAdd2 > taRevAfterAdd && r3.block.startsWith('[任务记忆激活]'),
      JSON.stringify({ qCalls, rev: [taRevAfterAdd, taRevAfterAdd2] }));
    ok('recall 缓存不改只读语义（hits.jsonl 行数不变 / _lastTurn 去重状态不变）',
      taHits() === taHitsBeforeRecall && JSON.stringify(stTa._lastTurn || null) === taTurnBeforeRecall,
      JSON.stringify({ hits: [taHitsBeforeRecall, taHits()], turn: taTurnBeforeRecall }));
  } finally {
    delete stTa.queryIndex;
  }

  // ================= 8. renderMemorySection 备忘录（M5c-2b：revision 失效 / 缓存不进 mem） =================
  console.log('\n=== 8. renderMemorySection 备忘录（revision 失效、缓存不写进 mem） ===');
  const memoDir = path.join(tmpRoot, 'conductors_memo');
  const mcid = 'cond_memo';
  const mcond = {
    id: mcid,
    name: 'memo',
    messages: [],
    memory: { schema: 2, entries: [{ id: 'm1', role: 'user', text: '第一条记忆', level: 3, hits: 0, refs: [], updatedAt: 0 }], folded: 2, faded: 1, updatedAt: 0 },
  };
  orch.conductorsDir = memoDir;
  orch.conductors = new Map([[mcid, mcond]]);
  orch.conductorId = mcid;
  orch.memory = bridge.createManager();
  try {
    const itMemo = orch.memoryFor(mcid);
    const stMemo = itMemo && typeof itMemo._store === 'function' ? itMemo._store() : null;
    ok('orchestrator.memoryFor → 备忘录取 revision 的 store 可用', !!stMemo);
    const memKeysBefore = Object.keys(mcond.memory).sort().join(',');
    const sec1 = orch.renderMemorySection(mcond.memory, mcid);
    ok('renderMemorySection 渲染出记忆段（含条目与折叠数）', sec1.includes('第一条记忆') && sec1.includes('较早 2 条'), `len=${sec1.length}`);
    ok('renderMemorySection 未往 mem 写缓存字段（mem 键集不变）',
      Object.keys(mcond.memory).sort().join(',') === memKeysBefore, Object.keys(mcond.memory).join(','));
    const memoEntry = orch.memSectionMemo && orch.memSectionMemo.get(mcid);
    ok('备忘录落在 orchestrator 实例字段并记录 store.revision',
      !!memoEntry && memoEntry.rev === stMemo.revision, JSON.stringify(memoEntry && { rev: memoEntry.rev, sig: memoEntry.sig }));
    orch.saveConductorMemory(mcond);
    const memJson = JSON.parse(fs.readFileSync(path.join(memoDir, mcid, 'memory.json'), 'utf8'));
    ok('memory.json 无新增缓存字段（无 memo/cache/rev/sig 等键）',
      !Object.keys(memJson).some((k) => /memo|cache|rev|sig/i.test(k)), Object.keys(memJson).join(','));
    mcond.memory.entries[0].text = '第一条记忆（已改）';
    const sec2 = orch.renderMemorySection(mcond.memory, mcid);
    ok('同 conductor + 同 revision + 同 mem 结构 → 备忘录命中（复用上次渲染结果）', sec2 === sec1, `same=${sec2 === sec1}`);
    stMemo.createTaskFragment({ id: 'run_memo1', project: '/p/memo' }, { title: '备忘录碎片', project: '/p/memo', prompt: '目标：只读定位' });
    const memoRev2 = stMemo.revision;
    const sec3 = orch.renderMemorySection(mcond.memory, mcid);
    ok('store.revision 变化 → 备忘录失效并刷新（反映 mem 最新内容）',
      memoRev2 > memoEntry.rev && sec3 !== sec1 && sec3.includes('第一条记忆（已改）') && orch.memSectionMemo.get(mcid).rev === memoRev2,
      JSON.stringify({ rev: [memoEntry.rev, memoRev2] }));
    orch.conductorsDir = '';
    let secDeg = '';
    let threwDeg = false;
    try { secDeg = orch.renderMemorySection(mcond.memory, mcid); } catch { threwDeg = true; }
    ok('store 不可用时降级渲染（不抛错、仍返回原文本）', !threwDeg && secDeg === sec3, `same=${secDeg === sec3}`);
  } finally {
    orch.conductorsDir = origDir;
    orch.conductors = origConds;
    orch.conductorId = origCid;
    orch.memory = origMgr;
    if (orch.memSectionMemo) orch.memSectionMemo.clear();
  }

  // ================= 9. 索引内存化（M5c-2a：已加载短路 / {force:true} / loadCount / revision） =================
  console.log('\n=== 9. 索引内存化（M5c-2a：_loaded 短路 / {force:true} / loadCount / revision）===');
  const idxDir = path.join(tmpRoot, 'c', 'cond_idx');
  const stIdx = new MemoryStore(idxDir, 'cond_idx', { hitLevelThresholds: [50, 80, 100] });
  ok('init 前：_loaded=false、loadCount=0、stats().loadCount=0',
    stIdx._loaded === false && stIdx.loadCount === 0 && stIdx.stats().loadCount === 0,
    JSON.stringify({ loaded: stIdx._loaded, lc: stIdx.loadCount, s: stIdx.stats().loadCount }));
  {
    const origRead = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = function (file, ...rest) { reads += 1; return origRead.call(fs, file, ...rest); };
    try {
      stIdx.init();
      ok('首次 init()：全量 load 1 次（readFileSync ≥1；_loaded=true、loadCount=1、stats().loadCount=1）',
        stIdx._loaded === true && stIdx.loadCount === 1 && stIdx.stats().loadCount === 1 && reads >= 1,
        JSON.stringify({ reads, lc: stIdx.loadCount }));
      const rev1 = stIdx.stats().revision;
      reads = 0;
      stIdx.init();
      ok('再次 init()（无 force）：已加载短路 → 0 次 readFileSync、loadCount 仍 1、revision 不变',
        reads === 0 && stIdx.loadCount === 1 && stIdx.stats().revision === rev1,
        JSON.stringify({ reads, lc: stIdx.loadCount, rev: stIdx.stats().revision, rev1 }));
      reads = 0;
      stIdx.load();
      ok('再次 load()（无 force）：同样短路 → 0 次 readFileSync、loadCount 仍 1',
        reads === 0 && stIdx.loadCount === 1, JSON.stringify({ reads, lc: stIdx.loadCount }));

      stIdx.createTaskFragment({ id: 'run_i1', project: '/p/idx' }, { title: '索引测试', project: '/p/idx', prompt: '目标：只读定位' });
      ok('createTaskFragment 后：索引已更新（byTaskId 含 frag_run_i1）、index.json 已落盘',
        stIdx.stats().index.byTaskId >= 1 && fs.existsSync(path.join(idxDir, 'memory', 'index.json')));
      const ext = JSON.parse(fs.readFileSync(path.join(idxDir, 'memory', 'fragments', 'frag_run_i1.json'), 'utf8'));
      ext.id = 'frag_run_ext'; ext.taskId = 'run_ext'; ext.title = '外部进程写入';
      fs.writeFileSync(path.join(idxDir, 'memory', 'fragments', 'frag_run_ext.json'), JSON.stringify(ext, null, 2));
      stIdx.init();
      ok('外部写入碎片后无 force init()：不重读（getFragmentById 查不到 frag_run_ext）',
        stIdx.getFragmentById('frag_run_ext') === null && stIdx.loadCount === 1);
      const rev2 = stIdx.stats().revision;
      reads = 0;
      stIdx.init({ force: true });
      ok('init({force:true})：强制重读 → loadCount=2、能读到外部碎片 frag_run_ext、revision 严格增长',
        stIdx.loadCount === 2 && stIdx.stats().loadCount === 2 && !!stIdx.getFragmentById('frag_run_ext') && stIdx.stats().revision > rev2,
        JSON.stringify({ lc: stIdx.loadCount, rev: stIdx.stats().revision, rev2, reads }));
      reads = 0;
      stIdx.load({ force: true });
      ok('load({force:true})：同样可重读（loadCount=3）', stIdx.loadCount === 3 && stIdx.stats().loadCount === 3, JSON.stringify({ lc: stIdx.loadCount }));
      const rev3 = stIdx.stats().revision;
      stIdx.rebuildIndex();
      ok('rebuildIndex()：推进 revision（缓存失效）且 byTaskId 覆盖全部碎片',
        stIdx.stats().revision > rev3 && Object.keys(stIdx.index.byTaskId).length === stIdx.fragments.size,
        JSON.stringify({ rev: stIdx.stats().revision, rev3, byTask: stIdx.stats().index.byTaskId, n: stIdx.fragments.size }));
      // 隔离不回归：conductorId 不符的碎片文件在 force 重载时仍被拒绝（不计入 fragments、计入 corrupt）
      ext.id = 'frag_run_other'; ext.taskId = 'run_other'; ext.conductorId = 'cond_other';
      fs.writeFileSync(path.join(idxDir, 'memory', 'fragments', 'frag_run_other.json'), JSON.stringify(ext, null, 2));
      stIdx.load({ force: true });
      ok('隔离：force 重载时 conductorId 不符的碎片被拒（getFragmentById=null、corrupt≥1）',
        stIdx.getFragmentById('frag_run_other') === null && stIdx.stats().corrupt >= 1,
        JSON.stringify({ corrupt: stIdx.stats().corrupt }));
    } finally {
      fs.readFileSync = origRead;
    }
  }

  // ================= 清理与隔离 =================
  console.log('\n=== 清理与隔离 ===');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  ok('临时目录已清理', !fs.existsSync(tmpRoot));
  ok('测试数据只落 os.tmpdir()（未触碰 ~/.cockpit）',
    path.resolve(tmpRoot).startsWith(path.resolve(os.tmpdir())) && !path.resolve(tmpRoot).startsWith(path.join(os.homedir(), '.cockpit')));

  console.log(`\n全部通过：${pass} 项断言 PASS`);
})().catch((e) => {
  console.error('自测异常：', e && e.stack ? e.stack : e);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exitCode = 1;
});
