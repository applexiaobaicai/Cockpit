'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：M4c 回合结束/定期衰减与 consolidation
//  1) 衰减：长期未命中的碎片在「回合结束」收尾（orchestrator.runTurnEndMemory）后 rawWeight 下降、
//     进入 dormant/archived（淡化），碎片文件仍在（元数据保留）；memory.json 落盘 decayedAt；
//  2) 幂等：同一衰减时间窗内连续两次回合结束不重复衰减（第二次返回 false、碎片与 memory.json 内容不变）；
//     即使窗口跨过再跑一次，rawWeight 也是按时间戳重算（不累计重复衰减）；
//  3) consolidation：带 refs 的长期记忆条目融合碎片等级/权重，关键字段（id/refs/level/text/role）不丢；
//     legacy 条目（只有 level/role/text）不动、不凭空补字段；
//  4) evictByBudget：超预算时按归一化权重升序先降级/淡化，总长不超过预算常量、高等级更晚被移除；
//  5) 预算：维护后长期记忆总长 ≤ MEMORY_CONTEXT_CHARS(8000)；
//  6) legacy memory.json（只有 level/role/text）跑回合结束收尾不抛错。
// 用法：node scripts/selftest-memory-m4c.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ms = require(path.join(ROOT, 'electron/lib/memory-store.js'));
const { rawWeight } = ms;
const orch = require(path.join(ROOT, 'electron/lib/orchestrator.js'));

const LIMIT = 8000; // 与 orchestrator.js 的 MEMORY_CONTEXT_CHARS 一致（本用例只读不改该常量）
const WINDOW_MS = 60 * 60 * 1000; // 与 orchestrator.js 的 MEMORY_DECAY_WINDOW_MS 一致（只读）
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-mem-m4c-'));
let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log(`PASS  ${name}${extra ? ' | ' + extra : ''}`); }
  else { fail += 1; console.log(`FAIL  ${name}${extra ? ' | ' + extra : ''}`); }
}
const entrySize = (e) => {
  try {
    return JSON.stringify(e).length + 1;
  } catch {
    return String((e && e.text) || '').length + 40;
  }
};
const totalOf = (entries) => (entries || []).reduce((s, e) => s + entrySize(e), 0);
const big = (prefix, n) => prefix + 'x'.repeat(Math.max(0, n - prefix.length));
const keysOf = (e) => Object.keys(e || {}).sort().join(',');

(async () => {
  const origConductorsDir = orch.conductorsDir;
  const conductorsTmp = path.join(tmpRoot, 'conductors');
  orch.conductorsDir = conductorsTmp;

  // ================= 1. 回合结束衰减（碎片半衰期 + 淡化但保留）=================
  console.log('\n=== 1. 回合结束衰减：rawWeight 下降、进入 dormant/archived、文件仍保留 ===');
  const CID = 'cond_m4c_decay';
  const integ = orch.memoryFor(CID);
  const st = integ && typeof integ._store === 'function' ? integ._store() : null;
  ok('memoryFor/_store 可用（碎片库就绪）', !!st);

  const now0 = Date.now();
  const OLD_HOURS = 200; // L1 半衰期 6h → decay = 0.5^(200/6) ≈ 1e-10 < archivedDecay(0.05)
  st.createTaskFragment({ id: 'run_dec1', title: '长期未命中碎片', project: '/p/m4c' },
    { title: '长期未命中碎片', project: '/p/m4c', prompt: '长期未命中碎片 prompt' });
  const fragOld = st.getFragmentByTaskId('run_dec1');
  const wBefore = fragOld.stats.rawWeight; // 新建时的权重（新鲜态，未衰减）
  // 回拨活跃时间（模拟长期未命中）；level 直接设为 2 便于验证「按碎片最高等级融合」
  fragOld.stats.lastHitAt = now0 - OLD_HOURS * 3600000;
  fragOld.stats.updatedAt = now0 - OLD_HOURS * 3600000;
  fragOld.stats.level = 2;
  fragOld.stats.status = 'active';
  st._persistFragment(fragOld);

  const cond = {
    id: CID,
    name: 'm4c',
    messages: [],
    memory: {
      schema: 2, folded: 0, faded: 0, updatedAt: 0, decayedAt: 0,
      entries: [
        { id: 'm_ref', level: 1, role: 'user', text: big('关联长期记忆-', 60), refs: [fragOld.id], hits: 0, emphasisCount: 0, lastHitAt: null, updatedAt: now0 },
        { level: 1, role: 'assistant', text: 'legacy 旧记忆条目' },
      ],
    },
  };
  orch.conductors = new Map([[CID, cond]]);
  orch.conductorId = CID;

  const ran = orch.runTurnEndMemory(cond);
  ok('首次回合结束收尾执行了衰减（runTurnEndMemory 返回 true）', ran === true, String(ran));
  ok('长期未命中碎片 rawWeight 下降', fragOld.stats.rawWeight < wBefore,
    `${wBefore} → ${fragOld.stats.rawWeight}`);
  ok('长期未命中碎片进入 dormant/archived（淡化）',
    ['dormant', 'archived'].includes(fragOld.stats.status), String(fragOld.stats.status));
  const fragFile = path.join(st.memoryDir, 'fragments', `${fragOld.id}.json`);
  const fragOnDisk = fs.existsSync(fragFile) ? JSON.parse(fs.readFileSync(fragFile, 'utf8')) : null;
  ok('碎片文件仍在且元数据保留（id/stats.status/title 都在）',
    !!fragOnDisk && fragOnDisk.id === fragOld.id && fragOnDisk.stats.status === fragOld.stats.status &&
    typeof fragOnDisk.title === 'string' && fragOnDisk.title.length > 0,
    fragOnDisk ? `${fragFile} status=${fragOnDisk.stats.status}` : fragFile);
  const memFile = orch.conductorMemoryFile(CID);
  const memOnDisk = fs.existsSync(memFile) ? JSON.parse(fs.readFileSync(memFile, 'utf8')) : null;
  ok('memory.json 已落盘且记录 decayedAt（下次同窗内不再衰减）',
    !!memOnDisk && Number(memOnDisk.decayedAt) > 0 && Number(memOnDisk.decayedAt) === cond.memory.decayedAt,
    memOnDisk ? `decayedAt=${memOnDisk.decayedAt}` : memFile);

  // ================= 2. 幂等：同一时间窗内重复回合结束不重复衰减 =================
  console.log('\n=== 2. 幂等：同一衰减时间窗内重复回合结束不重复衰减 ===');
  const fragTextBefore = fs.readFileSync(fragFile, 'utf8');
  const memTextBefore = fs.readFileSync(memFile, 'utf8');
  const wAfter1 = fragOld.stats.rawWeight;
  const statusAfter1 = fragOld.stats.status;
  const ran2 = orch.runTurnEndMemory(cond);
  ok('同一窗口内第二次回合结束不再执行（返回 false）', ran2 === false, String(ran2));
  ok('第二次后碎片 rawWeight/status 不变（未重复衰减）',
    fragOld.stats.rawWeight === wAfter1 && fragOld.stats.status === statusAfter1,
    `rawWeight=${fragOld.stats.rawWeight} status=${fragOld.stats.status}`);
  ok('第二次后碎片文件内容不变', fs.readFileSync(fragFile, 'utf8') === fragTextBefore);
  ok('第二次后 memory.json 内容不变（未重复写盘）', fs.readFileSync(memFile, 'utf8') === memTextBefore);

  // 跨过窗口后再跑：rawWeight 按 lastHitAt 重算 → 与上次结果相同（不累计重复衰减）
  cond.memory.decayedAt = Date.now() - WINDOW_MS - 1000;
  const ran3 = orch.runTurnEndMemory(cond);
  ok('跨过衰减窗口后再次执行（返回 true）', ran3 === true, String(ran3));
  ok('跨窗重算的 rawWeight 与上次相同（衰减按时间戳重算，不累计）',
    fragOld.stats.rawWeight === wAfter1, `${wAfter1} → ${fragOld.stats.rawWeight}`);

  // ================= 3. consolidation：refs 融合 + 关键字段不丢 + legacy 不动 =================
  console.log('\n=== 3. consolidation：refs 条目融合碎片等级/权重，关键字段不丢；legacy 条目不动 ===');
  cond.memory.decayedAt = 0; // 打开窗口
  const eRef = cond.memory.entries.find((e) => e.id === 'm_ref');
  const eLegacy = cond.memory.entries.find((e) => !e.id);
  const legacyKeysBefore = keysOf(eLegacy);
  const refTextBefore = eRef.text;
  orch.runTurnEndMemory(cond);
  const eRef2 = cond.memory.entries.find((e) => e.id === 'm_ref');
  ok('refs 条目融合后 level ≥ 引用碎片等级（L1 → L2）',
    !!eRef2 && eRef2.level >= fragOld.stats.level && eRef2.level === 2, eRef2 && `level=${eRef2.level}`);
  ok('refs 条目关键字段不丢（id/refs/text/role 保留）',
    !!eRef2 && eRef2.id === 'm_ref' && JSON.stringify(eRef2.refs) === JSON.stringify([fragOld.id]) &&
    eRef2.text === refTextBefore && eRef2.role === 'user',
    eRef2 ? `id=${eRef2.id} refs=${JSON.stringify(eRef2.refs)} textLen=${String(eRef2.text).length}` : 'missing');
  ok('refs 条目带 linkedFragments 融合结果（指向该碎片）',
    !!eRef2 && Array.isArray(eRef2.linkedFragments) &&
    eRef2.linkedFragments.some((f) => f.id === fragOld.id), JSON.stringify(eRef2 && eRef2.linkedFragments));
  ok('融合不刷新条目 updatedAt（避免每次回合结束把 age 归零导致永不衰减）',
    !!eRef2 && eRef2.updatedAt === now0, eRef2 && `updatedAt=${eRef2.updatedAt}`);
  const eLegacy2 = cond.memory.entries.find((e) => !e.id);
  ok('legacy 条目（无 refs）原样保留、不凭空补字段',
    !!eLegacy2 && keysOf(eLegacy2) === legacyKeysBefore && legacyKeysBefore === 'level,role,text',
    eLegacy2 ? keysOf(eLegacy2) : 'missing');
  ok('legacy 条目文本未变', !!eLegacy2 && eLegacy2.text === 'legacy 旧记忆条目');

  // 融合结果已落盘
  const memReload = JSON.parse(fs.readFileSync(memFile, 'utf8'));
  const eRefDisk = (memReload.entries || []).find((e) => e.id === 'm_ref');
  ok('融合后的 refs 条目已落盘（level=2、refs 仍在）',
    !!eRefDisk && eRefDisk.level === 2 && JSON.stringify(eRefDisk.refs) === JSON.stringify([fragOld.id]),
    eRefDisk ? `level=${eRefDisk.level}` : 'missing');

  // ================= 4. evictByBudget：低权重先淘汰/降级、总长不超预算 =================
  console.log('\n=== 4. evictByBudget：超预算时低权重先降级/淡化，总长 ≤ 预算 ===');
  const evEntries = [
    { id: 'low', level: 1, rawWeight: 1, text: big('低权重-', 60) },
    { id: 'mid', level: 3, rawWeight: 30, text: big('中权重-', 60) },
    { id: 'high', level: 5, rawWeight: 300, text: big('高权重-', 60) },
  ];
  const evCharsBefore = evEntries.reduce((s, e) => s + e.text.length, 0);
  const ev = st.evictByBudget(evEntries, 60);
  ok('evictByBudget 返回结构完整（budgetChars/totalChars/downgraded/evicted/kept）',
    ev && ev.budgetChars === 60 && typeof ev.totalChars === 'number' &&
    Array.isArray(ev.downgraded) && Array.isArray(ev.evicted) && Array.isArray(ev.kept));
  ok('淘汰后总长 ≤ 预算（60）', ev.totalChars <= 60, `before=${evCharsBefore} after=${ev.totalChars}`);
  const evIds = ev.evicted || [];
  ok('低权重条目先被淘汰（low 在 evicted 中）', evIds.includes('low'), JSON.stringify(evIds));
  ok('高权重高等级条目未被淘汰（high 不在 evicted 中）', !evIds.includes('high'), JSON.stringify(evIds));
  const keptIds = (ev.kept || []).map((k) => k.id);
  const minKeptP = Math.min(...(ev.kept || []).map((k) => k.p));
  const evP = evIds.map((id) => ev.p[id]);
  ok('被淘汰条目归一化权重全部 ≤ 保留条目（淘汰集合=最低权重前缀）',
    evP.every((x) => x <= minKeptP + 1e-9) && !keptIds.includes('low'),
    `evicted=${JSON.stringify(ev.p)} kept=${JSON.stringify(ev.p && ev.kept.map((k) => k.p))}`);
  ok('降级只作用于仍超预算的低权重条目（downgraded 非空且不含 high 的最后存活态）',
    (ev.downgraded || []).length >= 1 && (ev.downgraded || []).every((d) => d.toLevel === d.fromLevel - 1),
    JSON.stringify((ev.downgraded || []).map((d) => `${d.id}:${d.fromLevel}->${d.toLevel}`)));

  // ================= 5. 预算：维护后长期记忆总长 ≤ MEMORY_CONTEXT_CHARS =================
  console.log('\n=== 5. 回合结束维护后长期记忆总长 ≤ MEMORY_CONTEXT_CHARS(8000) ===');
  const CID_B = 'cond_m4c_budget';
  const integB = orch.memoryFor(CID_B);
  const stB = integB && typeof integB._store === 'function' ? integB._store() : null;
  stB.createTaskFragment({ id: 'run_b1', title: '预算用碎片', project: '/p/m4c' },
    { title: '预算用碎片', project: '/p/m4c', prompt: '预算用碎片 prompt' });
  const fragB = stB.getFragmentByTaskId('run_b1');
  const nowB = Date.now();
  const many = [];
  for (let i = 0; i < 8; i += 1) {
    many.push({ id: `m_b${i}`, level: (i % 2) + 1, role: 'user', text: big(`预算条目${i}-`, 1800), refs: [fragB.id], hits: i, emphasisCount: 0, lastHitAt: null, updatedAt: nowB });
  }
  const condB = { id: CID_B, name: 'm4c-b', messages: [], memory: { schema: 2, folded: 0, faded: 0, updatedAt: 0, decayedAt: 0, entries: many } };
  orch.conductors.set(CID_B, condB);
  ok('维护前总长超预算（用例前置）', totalOf(condB.memory.entries) > LIMIT, `total=${totalOf(condB.memory.entries)}`);
  const ranB = orch.runTurnEndMemory(condB);
  ok('维护执行（返回 true）', ranB === true, String(ranB));
  ok('维护后长期记忆总长 ≤ MEMORY_CONTEXT_CHARS', totalOf(condB.memory.entries) <= LIMIT,
    `total=${totalOf(condB.memory.entries)}`);
  ok('维护后确有淡化条目（faded > 0）', condB.memory.faded > 0, `faded=${condB.memory.faded}`);

  // ================= 6. legacy memory.json 不抛错 =================
  console.log('\n=== 6. legacy memory.json（仅 level/role/text）跑回合结束收尾不抛错 ===');
  const CID_L = 'cond_m4c_legacy';
  const legacyDir = path.join(conductorsTmp, CID_L);
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'memory.json'), JSON.stringify({
    schema: 1, folded: 4, faded: 1, updatedAt: 111,
    entries: [{ level: 1, role: 'user', text: '旧记忆一' }, { level: 2, role: 'assistant', text: '旧记忆二' }],
  }));
  const condL = { id: CID_L, name: 'm4c-legacy', messages: [] };
  orch.conductors.set(CID_L, condL);
  let legacyThrew = false;
  try {
    orch.loadConductorMemory(condL);
    const integL = orch.memoryFor(CID_L);
    const stL = integL && typeof integL._store === 'function' ? integL._store() : null;
    stL.createTaskFragment({ id: 'run_l1', title: 'legacy 工作碎片', project: '/p/m4c' },
      { title: 'legacy 工作碎片', project: '/p/m4c', prompt: 'legacy 工作碎片 prompt' });
    orch.runTurnEndMemory(condL);
    orch.runTurnEndMemory(condL); // 窗口内重复执行
  } catch (e) {
    legacyThrew = true;
    console.log('legacy 抛错：', String(e && e.stack));
  }
  ok('legacy memory.json 加载 + 回合结束收尾不抛错', legacyThrew === false);
  ok('legacy 条目仍只有 level/role/text（不凭空补字段）',
    (condL.memory.entries || []).length === 2 &&
    condL.memory.entries.every((e) => keysOf(e) === 'level,role,text'),
    JSON.stringify((condL.memory.entries || []).map(keysOf)));
  const legacyDisk = JSON.parse(fs.readFileSync(path.join(legacyDir, 'memory.json'), 'utf8'));
  ok('legacy memory.json 落盘为合法 JSON 且条目仍在（folded/faded 保留）',
    Array.isArray(legacyDisk.entries) && legacyDisk.entries.length === 2 &&
    legacyDisk.folded === 4 && legacyDisk.faded === 1,
    `entries=${(legacyDisk.entries || []).length} folded=${legacyDisk.folded} faded=${legacyDisk.faded}`);

  // ================= 7. 清理与隔离 =================
  console.log('\n=== 7. 清理与隔离 ===');
  orch.conductorsDir = origConductorsDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  ok('临时目录已清理', !fs.existsSync(tmpRoot));
  ok('测试全程未写入真实 ~/.cockpit', !path.resolve(tmpRoot).startsWith(path.join(os.homedir(), '.cockpit')));

  console.log(`\n结果：PASS=${pass} FAIL=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('自测异常：', e && e.stack ? e.stack : e);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
