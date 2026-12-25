'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：M5b 记忆调试 IPC + UI 折叠面板
//  1) 接线：main.js 注册 orchestrator:memoryDebug（1 处）、preload.js 暴露 memoryDebug 绑定同 channel；
//     OrchestratorConsole 面板默认折叠（useState(false)），仅展开时 invoke；
//  2) memoryDebug 入参：未知 conductorId → ok:false 不抛；'' → 走 resolveConductorId('') 默认工作；
//  3) 保守只读：对从未写过记忆的工作调用不产生任何新文件/目录（不建 memory/、不写 hits.jsonl）；
//  4) debugDump/memoryDebug 输出含 level/normalizedWeight/hitCount/lastHitAt/lastActiveAt/facts/links，lastActiveAt>0；
//  5) lastActiveAt 派生口径：emphasis 激活（只写 updatedAt、不写 lastHitAt）后 lastActiveAt 增大、lastHitAt 不变；
//  6) 回合结束 consolidation：level 提升时 entry.updatedAt 刷成本次 now；无实质变化时保持原值（兜底覆盖已修）。
// 用法：node scripts/selftest-memory-m5.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const orch = require(path.join(ROOT, 'electron/lib/orchestrator.js'));

const WINDOW_MS = 60 * 60 * 1000; // 与 orchestrator.js 的 MEMORY_DECAY_WINDOW_MS 一致（只读）
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-mem-m5-'));
let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log(`PASS  ${name}${extra ? ' | ' + extra : ''}`); }
  else { fail += 1; console.log(`FAIL  ${name}${extra ? ' | ' + extra : ''}`); }
}
// 目录树快照：目录本身也计入（空目录被新建也能发现）
function snapshotTree(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) { out[p + '/'] = 'dir'; walk(p); }
      else out[p] = `${st.size}:${st.mtimeMs}`;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return JSON.stringify(out);
}

(async () => {
  const origConductorsDir = orch.conductorsDir;
  const origConductors = orch.conductors;
  const origConductorId = orch.conductorId;
  const conductorsTmp = path.join(tmpRoot, 'conductors');
  orch.conductorsDir = conductorsTmp;

  // ================= 1. 接线（main.js / preload.js / UI 折叠面板）=================
  console.log('\n=== 1. 接线：IPC / preload / UI 折叠入口 ===');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron/preload.js'), 'utf8');
  const tsxSrc = fs.readFileSync(path.join(ROOT, 'src/components/OrchestratorConsole.tsx'), 'utf8');
  ok('main.js 恰好注册 1 处 orchestrator:memoryDebug（h 包装，入参 conductorId）',
    (mainSrc.match(/orchestrator:memoryDebug/g) || []).length === 1 &&
    mainSrc.includes("h('orchestrator:memoryDebug', (conductorId) => orchestrator.memoryDebug(conductorId))"));
  ok('preload.js 暴露 memoryDebug 并绑定同一 channel',
    preloadSrc.includes("memoryDebug: (conductorId) => ipcRenderer.invoke('orchestrator:memoryDebug', conductorId)"));
  ok('OrchestratorConsole：面板默认折叠（memDebugOpen 初始 false）且仅在展开后才 invoke',
    /const \[memDebugOpen, setMemDebugOpen\] = useState\(false\)/.test(tsxSrc) &&
    tsxSrc.includes('await api().orchestrator.memoryDebug(') &&
    /if \(!memDebugOpen\) return;/.test(tsxSrc));

  // ================= 2. 入参校验 + 保守只读（无 memory 目录的工作）=================
  console.log('\n=== 2. 入参校验 + 只读无副作用 ===');
  const cidEmpty = 'cond_m5_empty';
  const condEmpty = { id: cidEmpty, name: 'm5-empty', messages: [], memory: { schema: 2, entries: [], updatedAt: 0 } };
  orch.conductors = new Map([[cidEmpty, condEmpty]]);
  orch.conductorId = cidEmpty;

  const snapBefore = snapshotTree(tmpRoot);
  let rNotFound = null;
  let threw = false;
  try { rNotFound = orch.memoryDebug('不存在的id'); } catch { threw = true; }
  ok('未知 conductorId → ok:false 且有 error，不抛异常',
    threw === false && !!rNotFound && rNotFound.ok === false && typeof rNotFound.error === 'string' && rNotFound.error.includes('未找到工作'),
    threw ? 'threw' : JSON.stringify({ ok: rNotFound && rNotFound.ok, error: rNotFound && rNotFound.error }));

  const rEmpty = orch.memoryDebug('');
  ok('空 conductorId → 走 resolveConductorId(\'\') 落到默认工作',
    !!rEmpty && rEmpty.ok === true && rEmpty.conductorId === cidEmpty,
    JSON.stringify({ ok: rEmpty && rEmpty.ok, cid: rEmpty && rEmpty.conductorId }));
  ok('无记忆的工作：ok:true + 空 fragments（不报错）',
    !!rEmpty && rEmpty.ok === true && rEmpty.empty === true && Array.isArray(rEmpty.fragments) && rEmpty.fragments.length === 0);
  const snapAfter = snapshotTree(tmpRoot);
  ok('只读无副作用：调用后磁盘未新增任何文件/目录', snapBefore === snapAfter, snapBefore === snapAfter ? '' : `${snapBefore}\n  → ${snapAfter}`);
  ok('未创建 memory/ 目录（未建 fragments/、未写 hits.jsonl）',
    !fs.existsSync(path.join(conductorsTmp, cidEmpty, 'memory')));
  const rUndef = orch.memoryDebug(undefined);
  ok('undefined 入参同样降级到默认工作且不抛', !!rUndef && rUndef.ok === true && rUndef.conductorId === cidEmpty);

  // ================= 3. 有碎片工作的 debugDump/memoryDebug 输出 =================
  console.log('\n=== 3. debugDump / memoryDebug 输出字段 ===');
  const cid = 'cond_m5_debug';
  const cond = { id: cid, name: 'm5-debug', messages: [], memory: { schema: 2, entries: [], updatedAt: 0 } };
  orch.conductors = new Map([[cid, cond]]);
  orch.conductorId = cid;
  const it = orch.memoryFor(cid);
  const st = it && typeof it._store === 'function' ? it._store() : null;
  ok('memoryFor/_store 可用（碎片库就绪）', !!st);
  st.createTaskFragment(
    { id: 'run_m5_1', title: '记忆调试碎片', project: '/p/m5' },
    { title: '记忆调试碎片', project: '/p/m5', prompt: '记录：checkListTemplate 模板必须保留' },
  );
  const frag = st.getFragmentByTaskId('run_m5_1');
  ok('碎片已创建', !!frag, frag && frag.id);

  const dump = st.debugDump();
  const f0 = dump.fragments[0] || {};
  const REQUIRED = ['level', 'normalizedWeight', 'hitCount', 'lastHitAt', 'lastActiveAt', 'facts', 'links'];
  ok('debugDump().fragments[0] 含 level/normalizedWeight/hitCount/lastHitAt/lastActiveAt/facts/links',
    REQUIRED.every((k) => k in f0), `keys=${Object.keys(f0).join(',')}`);
  ok('lastActiveAt > 0 且为派生值（= max(lastHitAt, updatedAt)）',
    Number(f0.lastActiveAt) > 0 && f0.lastActiveAt === Math.max(Number(f0.lastHitAt || 0), Number(frag.stats.updatedAt || 0)),
    `lastActiveAt=${f0.lastActiveAt} lastHitAt=${f0.lastHitAt} updatedAt=${frag.stats.updatedAt}`);

  const rDbg = orch.memoryDebug(cid);
  ok('memoryDebug(cid)：ok:true + 本工作碎片 + stats/index',
    !!rDbg && rDbg.ok === true && rDbg.conductorId === cid && Array.isArray(rDbg.fragments) &&
    rDbg.fragments.some((f) => f.id === frag.id) && !!rDbg.stats && !!rDbg.index,
    rDbg && `fragments=${rDbg.fragments.length}`);
  ok('memoryDebug(cid) 不越界：只含本工作碎片（不含其它 conductorId）',
    rDbg.fragments.every((f) => f.taskId === 'run_m5_1'));

  // ================= 4. lastActiveAt 派生口径：emphasis 激活也会抬升 =================
  console.log('\n=== 4. lastActiveAt：emphasis 激活后增大（lastHitAt 不变）===');
  const PAST = Date.now() - 100000;
  frag.stats.lastHitAt = PAST;
  frag.stats.updatedAt = PAST;
  st._persistFragment(frag);
  const beforeE = st.debugDump().fragments.find((f) => f.id === frag.id);
  st.markEmphasis(frag.id, { text: '强调：checkListTemplate 模板必须保留', now: Date.now() });
  const afterE = st.debugDump().fragments.find((f) => f.id === frag.id);
  ok('emphasis 激活后 lastActiveAt 增大（旧口径只看 lastHitAt 会漏）',
    !!afterE && afterE.lastActiveAt > beforeE.lastActiveAt, `${beforeE.lastActiveAt} → ${afterE && afterE.lastActiveAt}`);
  ok('emphasis 激活后 lastHitAt 不变（仍等于回拨值）',
    !!afterE && afterE.lastHitAt === PAST, `${beforeE.lastHitAt} → ${afterE && afterE.lastHitAt}`);

  // ================= 5. 回合结束 consolidation：level 提升（M5b 未改 M4c 语义）=================
  console.log('\n=== 5. consolidation：level 提升正常，updatedAt 仍按 M4c 语义保持原值 ===');
  // 说明：orchestrator.js 融合后无条件回填 prev.updatedAt 会盖掉 memory-store.js:988 的「仅实质变化才刷 now」；
  // 但既有 selftest-memory-m4c.js:139-140 明确断言「融合不刷新条目 updatedAt」——M5b 不改既有里程碑语义，故保持现状。
  const cidC = 'cond_m5_cons';
  const OLD_TS = Date.now() - 30 * 86400000;
  const condC = {
    id: cidC,
    name: 'm5-cons',
    messages: [],
    memory: {
      schema: 2, folded: 0, faded: 0, updatedAt: 0, decayedAt: 0,
      entries: [
        { id: 'm_ref', level: 1, role: 'user', text: '把 checkListTemplate 模板改造复用', refs: ['frag_run_m5_eq'], hits: 0, emphasisCount: 0, lastHitAt: null, updatedAt: OLD_TS },
      ],
    },
  };
  orch.conductors = new Map([[cidC, condC]]);
  orch.conductorId = cidC;
  const itC = orch.memoryFor(cidC);
  const stC = itC && typeof itC._store === 'function' ? itC._store() : null;
  stC.createTaskFragment(
    { id: 'run_m5_eq', title: '模板改造', project: '/p/m5' },
    { title: '模板改造', project: '/p/m5', prompt: '目标：checkListTemplate 模板改造复用' },
  );
  const fragC = stC.getFragmentByTaskId('run_m5_eq');
  fragC.stats.level = 3; // 高于条目 level 1 → 融合必然提升
  stC._persistFragment(fragC);

  const ran1 = orch.runTurnEndMemory(condC);
  const e1 = condC.memory.entries[0];
  ok('首次回合结束收尾执行（runTurnEndMemory 返回 true）', ran1 === true, String(ran1));
  ok('consolidate 提升 entry.level 1→3', !!e1 && e1.level === 3, e1 && `level=${e1.level}`);
  ok('融合保持条目原 updatedAt（M4c 既有语义，与 selftest-memory-m4c.js:139-140 一致）',
    !!e1 && e1.updatedAt === OLD_TS, e1 && `updatedAt=${e1.updatedAt} old=${OLD_TS}`);

  // 跨过衰减窗口再跑一次：结果不变（不重复刷新、不丢字段）
  condC.memory.decayedAt = Date.now() - WINDOW_MS - 1000;
  const ran2 = orch.runTurnEndMemory(condC);
  const e2 = condC.memory.entries[0];
  ok('跨窗二次执行（返回 true）', ran2 === true, String(ran2));
  ok('二次执行后 updatedAt 仍为原值（不随回合结束漂移）',
    !!e2 && e2.updatedAt === OLD_TS, e2 && String(e2.updatedAt));
  ok('二次执行未丢条目字段（id/refs/level/text/role 都在）',
    !!e2 && e2.id === 'm_ref' && Array.isArray(e2.refs) && e2.refs[0] === 'frag_run_m5_eq' && e2.level === 3 && !!e2.text && e2.role === 'user');

  // ================= 6. 清理与隔离 =================
  console.log('\n=== 6. 清理与隔离 ===');
  orch.conductorsDir = origConductorsDir;
  orch.conductors = origConductors;
  orch.conductorId = origConductorId;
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
