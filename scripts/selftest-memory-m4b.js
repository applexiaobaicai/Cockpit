'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：M4b
//  1) 断言 1（memory.json v2 读写回归）：
//     - legacy v1（条目只有 level/role/text）加载不抛错、refs 缺省为空数组（使用处 e.refs || []）、
//       且不凭空新增字段 → 保存 → 再加载往返一致；
//     - 带 refs=[fragA] 的 v2 条目（含 hits/lastHitAt/rawWeight/emphasisCount/updatedAt/id）
//       保存 → 再加载往返一致；
//  2) 断言 2（激活提权）：引用某碎片的长期记忆条目，在该碎片被激活（memory-integration._activateByCues
//     → memory-store.activate → orchestrator.onFragmentsActivated）后 rawWeight 单调不减，
//     且严格大于未关联任何激活碎片的同权重条目；
//  3) 断言 3（同预算淘汰顺序）：同一预算下，受已激活碎片 refs 加持的条目比无 refs 的同等条目更晚被淡化；
//  4) 断言 4（预算硬约束）：淘汰后 Σ (JSON.stringify(entry).length + 1) ≤ MEMORY_CONTEXT_CHARS（8000）。
// 用法：node scripts/selftest-memory-m4b.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ms = require(path.join(ROOT, 'electron/lib/memory-store.js'));
const { rawWeight } = ms;
const orch = require(path.join(ROOT, 'electron/lib/orchestrator.js'));

const LIMIT = 8000; // 与 orchestrator.js 的 MEMORY_CONTEXT_CHARS 一致（本用例只读不改该常量）
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-mem-m4b-'));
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
// 键序无关的条目规范化（用于往返一致性比较）
const canon = (e) => JSON.stringify(Object.keys(e).sort().map((k) => [k, e[k]]));

(async () => {
  const origConductorsDir = orch.conductorsDir;
  const conductorsTmp = path.join(tmpRoot, 'conductors');
  orch.conductorsDir = conductorsTmp;

  // ================= 1. memory.json v2 读写回归 =================
  console.log('\n=== 1. memory.json v2 读写回归（legacy v1 + 带 refs 的 v2）===');

  // ---- 1a. legacy v1：只有 level/role/text ----
  const legacyCid = 'cond_m4b_legacy';
  const legacyDir = path.join(conductorsTmp, legacyCid);
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'memory.json'), JSON.stringify({
    schema: 1, folded: 4, faded: 2, updatedAt: 111,
    entries: [
      { level: 1, role: 'user', text: '旧记忆一' },
      { level: 2, role: 'assistant', text: '旧记忆二' },
    ],
  }), 'utf8');
  let legacyErr = null;
  const cLegacy = { id: legacyCid };
  try {
    orch.loadConductorMemory(cLegacy);
  } catch (e) {
    legacyErr = e;
  }
  ok('legacy memory.json（仅 level/role/text）加载不抛错',
    !legacyErr, legacyErr ? String((legacyErr && legacyErr.stack) || legacyErr).split('\n')[0] : 'no-throw');
  const legacyEntries = (cLegacy.memory && cLegacy.memory.entries) || [];
  ok('legacy 加载出 2 条记忆', legacyEntries.length === 2, `n=${legacyEntries.length}`);
  ok('legacy 条目 refs 缺省为空数组（e.refs || [] 为空，且未凭空新增 refs 字段）',
    legacyEntries.length === 2 &&
    legacyEntries.every((e) => Array.isArray(e.refs || []) && (e.refs || []).length === 0) &&
    legacyEntries.every((e) => !('refs' in e)),
    JSON.stringify(legacyEntries.map((e) => Object.keys(e))));
  ok('legacy 条目字段保持 level/role/text（既有 M4a 行为不变）',
    legacyEntries.every((e) => Object.keys(e).sort().join(',') === 'level,role,text'),
    JSON.stringify(legacyEntries.map((e) => Object.keys(e).sort().join(','))));
  orch.saveConductorMemory(cLegacy);
  const cLegacy2 = { id: legacyCid };
  orch.loadConductorMemory(cLegacy2);
  ok('legacy 保存 → 再加载往返一致',
    JSON.stringify(legacyEntries.map(canon)) === JSON.stringify(cLegacy2.memory.entries.map(canon)),
    canon(cLegacy2.memory.entries[1] || {}));

  // ---- 1b. v2：带 refs 的条目（含 id/hits/lastHitAt/rawWeight/emphasisCount/updatedAt）----
  const v2Cid = 'cond_m4b_v2';
  const v2Dir = path.join(conductorsTmp, v2Cid);
  fs.mkdirSync(v2Dir, { recursive: true });
  const v2Raw = {
    schema: 2, folded: 7, faded: 3, updatedAt: 222,
    entries: [
      {
        id: 'mem_001', level: 2, role: 'user', text: '带 refs 的长期记忆',
        refs: ['fragA'], emphasisCount: 1, hits: 3,
        lastHitAt: 1700000000000, rawWeight: 1.25, updatedAt: 1700000000000,
      },
      {
        id: 'mem_002', level: 1, role: 'assistant', text: '无 refs 的长期记忆',
        refs: [], emphasisCount: 0, hits: 0,
        lastHitAt: null, rawWeight: 0.5, updatedAt: 1700000000000,
      },
    ],
  };
  fs.writeFileSync(path.join(v2Dir, 'memory.json'), JSON.stringify(v2Raw), 'utf8');
  let v2Err = null;
  const cV2 = { id: v2Cid };
  try {
    orch.loadConductorMemory(cV2);
  } catch (e) {
    v2Err = e;
  }
  ok('v2 memory.json（含 refs/hits/lastHitAt/rawWeight）加载不抛错',
    !v2Err, v2Err ? String((v2Err && v2Err.stack) || v2Err).split('\n')[0] : 'no-throw');
  const v2Entries = (cV2.memory && cV2.memory.entries) || [];
  ok('refs=[fragA] 加载后保留', v2Entries.length === 2 &&
    JSON.stringify(v2Entries[0].refs) === JSON.stringify(['fragA']), JSON.stringify(v2Entries[0] && v2Entries[0].refs));
  ok('refs=[] 与 lastHitAt=null 原样保留（不混淆为缺省）',
    JSON.stringify(v2Entries[1].refs) === JSON.stringify([]) && v2Entries[1].lastHitAt === null,
    JSON.stringify(v2Entries[1]));
  ok('v2 条目其他字段保留（id/hits/emphasisCount/lastHitAt/rawWeight/updatedAt）',
    v2Entries[0].id === 'mem_001' && v2Entries[0].hits === 3 && v2Entries[0].emphasisCount === 1 &&
    v2Entries[0].lastHitAt === 1700000000000 && v2Entries[0].rawWeight === 1.25 && v2Entries[0].updatedAt === 1700000000000,
    canon(v2Entries[0]));
  ok('v2 文件读回 schema=2、folded/faded 保留', cV2.memory.schema === 2 && cV2.memory.folded === 7 && cV2.memory.faded === 3,
    `schema=${cV2.memory.schema} folded=${cV2.memory.folded} faded=${cV2.memory.faded}`);
  orch.saveConductorMemory(cV2);
  const cV2b = { id: v2Cid };
  orch.loadConductorMemory(cV2b);
  ok('v2 保存 → 再加载往返一致（含 refs）',
    JSON.stringify(v2Entries.map(canon)) === JSON.stringify(cV2b.memory.entries.map(canon)),
    canon(cV2b.memory.entries[0] || {}));
  ok('v2 往返后 refs 仍指向 fragA',
    JSON.stringify((cV2b.memory.entries[0] || {}).refs) === JSON.stringify(['fragA']));

  // ================= 2. 激活提权（refs + activate → rawWeight 提升）=================
  console.log('\n=== 2. 激活提权：refs 关联碎片被激活 → 关联长期记忆条目权重提升 ===');
  const CID = 'cond_m4b_refs';
  const integ = orch.memoryFor(CID);
  const st = integ && typeof integ._store === 'function' ? integ._store() : null;
  ok('memoryFor/_store 可用（碎片库就绪）', !!st);
  st.createTaskFragment(
    { id: 'run_ref1', title: '碎片引用回归', project: '/p/m4b' },
    { title: '碎片引用回归', project: '/p/m4b', prompt: '碎片引用回归 prompt 约束' },
  );
  const frag = st.getFragmentByTaskId('run_ref1');
  const fragId = frag && frag.id;
  ok('碎片已创建（frag_run_ref1）', fragId === 'frag_run_ref1', String(fragId));

  const t0 = Date.now();
  const TEXT_LINK = big('关联记忆-', 4000);
  const TEXT_FREE = big('无关联记忆-', 4000);
  const cond = {
    id: CID,
    name: 'm4b',
    messages: [],
    memory: {
      schema: 2, folded: 0, faded: 0, updatedAt: t0,
      entries: [
        // 顺序：关联条目在前（若等权，按原顺序会先被淡化 → 便于验证提权改变了淘汰结果）
        { id: 'm_link', level: 2, role: 'user', text: TEXT_LINK, refs: [fragId], hits: 0, emphasisCount: 0, lastHitAt: null, updatedAt: t0 },
        { id: 'm_free', level: 2, role: 'assistant', text: TEXT_FREE, hits: 0, emphasisCount: 0, lastHitAt: null, updatedAt: t0 },
      ],
    },
  };
  orch.conductors = new Map([[CID, cond]]);
  orch.conductorId = CID;

  const beforeW = {
    link: rawWeight(cond.memory.entries[0], t0, {}),
    free: rawWeight(cond.memory.entries[1], t0, {}),
  };
  ok('用例前置：激活前两条权重相等（同等级/同命中/同新旧）',
    Math.abs(beforeW.link - beforeW.free) < 1e-9, `link=${beforeW.link} free=${beforeW.free}`);

  const act1 = integ.callbackActivation({ id: 'run_ref1', fragmentId: fragId, project: '/p/m4b' },
    { reason: 'callback', turnId: 'cb_m4b_1' });
  ok('碎片确被激活（activatedIds 含 fragId）',
    Array.isArray(act1.activatedIds) && act1.activatedIds.includes(fragId), JSON.stringify(act1.activatedIds));
  const eLink1 = cond.memory.entries.find((e) => e.id === 'm_link');
  const eFree1 = cond.memory.entries.find((e) => e.id === 'm_free');
  ok('关联条目 hits +1、lastHitAt 更新（激活即提权）',
    !!eLink1 && eLink1.hits === 1 && typeof eLink1.lastHitAt === 'number', JSON.stringify(eLink1 && { hits: eLink1.hits, lastHitAt: eLink1.lastHitAt }));
  ok('未关联任何激活碎片的条目未被提权（hits 仍 0）', !!eFree1 && (eFree1.hits || 0) === 0);
  const t1 = Date.now();
  const wLink1 = rawWeight(eLink1, t1, {});
  const wFree1 = rawWeight(eFree1, t1, {});
  ok('关联条目 rawWeight 严格大于同权未关联条目', wLink1 > wFree1, `link=${wLink1} free=${wFree1}`);
  ok('关联条目 rawWeight 单调不减（≥ 激活前）', wLink1 >= beforeW.link, `${beforeW.link} → ${wLink1}`);

  integ.callbackActivation({ id: 'run_ref1', fragmentId: fragId, project: '/p/m4b' },
    { reason: 'callback', turnId: 'cb_m4b_2' });
  const eLink2 = cond.memory.entries.find((e) => e.id === 'm_link');
  const t2 = Date.now();
  const wLink2 = rawWeight(eLink2, t2, {});
  ok('再次激活（新 turnId）hits=2 且 rawWeight 继续单调不减',
    eLink2.hits === 2 && wLink2 >= wLink1, `hits=${eLink2.hits} ${wLink1} → ${wLink2}`);
  const memFile = orch.conductorMemoryFile(CID);
  const savedText = fs.readFileSync(memFile, 'utf8');
  const savedMem = JSON.parse(savedText);
  const savedLink = (savedMem.entries || []).find((e) => e.id === 'm_link') || {};
  ok('提权结果已落盘 memory.json（refs/hits/lastHitAt 持久化）',
    JSON.stringify(savedLink.refs) === JSON.stringify([fragId]) && savedLink.hits === 2 && typeof savedLink.lastHitAt === 'number',
    JSON.stringify({ refs: savedLink.refs, hits: savedLink.hits, lastHitAt: savedLink.lastHitAt }));

  // 落盘 → 重新加载：refs + hits 不丢（v2 白名单打通）
  const cReload = { id: CID };
  orch.loadConductorMemory(cReload);
  const reloadedLink = (cReload.memory.entries || []).find((e) => e.id === 'm_link') || {};
  ok('落盘后重新加载：refs/hits 不丢、权重仍高于未关联条目',
    JSON.stringify(reloadedLink.refs) === JSON.stringify([fragId]) && reloadedLink.hits === 2 &&
    rawWeight(reloadedLink, t2, {}) > rawWeight((cReload.memory.entries || []).find((e) => e.id === 'm_free'), t2, {}),
    canon(reloadedLink));

  // ================= 3. 同预算淘汰顺序 + 预算硬约束 =================
  console.log('\n=== 3. applyMemoryBudget：refs 加持条目更晚被淘汰 + 预算硬约束 ===');
  const mkBud = (zeroBoost) => ({
    id: 'cond_m4b_budget',
    memory: {
      schema: 2, folded: 0, faded: 0, updatedAt: t2,
      entries: [eLink2, eFree1].map((src) => {
        const e = {
          id: src.id, level: 2, role: src.role, text: src.text,
          hits: zeroBoost ? 0 : src.hits,
          lastHitAt: zeroBoost ? null : src.lastHitAt,
          // 统一新旧程度（同一 updatedAt），让权重差异只来自激活提权（hits/lastHitAt）
          updatedAt: t2,
        };
        if (Array.isArray(src.refs)) e.refs = src.refs;
        return e;
      }),
    },
  });
  const cBud = mkBud(false);
  const budBefore = totalOf(cBud.memory.entries);
  ok('用例前置：初始总长 > MEMORY_CONTEXT_CHARS', budBefore > LIMIT, `total=${budBefore}`);
  const mBud = orch.applyMemoryBudget(cBud);
  const keptIds = (mBud.entries || []).map((e) => e.id);
  ok('受已激活碎片 refs 加持的条目被保留、同权无 refs 条目被淡化（更晚被淘汰）',
    keptIds.includes('m_link') && !keptIds.includes('m_free') && mBud.faded === 1,
    `kept=${keptIds.join(',')} faded=${mBud.faded}`);
  ok('淘汰后 Σ (JSON.stringify(entry).length + 1) ≤ MEMORY_CONTEXT_CHARS（8000）',
    totalOf(mBud.entries) <= LIMIT, `total=${totalOf(mBud.entries)} ≤ ${LIMIT}`);

  const cBudCtrl = mkBud(true);
  const mCtrl = orch.applyMemoryBudget(cBudCtrl);
  const ctrlKept = (mCtrl.entries || []).map((e) => e.id);
  ok('对照：去掉激活提权后等权按原顺序淡化 → m_link（排在前）先被淘汰',
    !ctrlKept.includes('m_link') && ctrlKept.includes('m_free') && mCtrl.faded === 1,
    `kept=${ctrlKept.join(',')} faded=${mCtrl.faded}`);
  ok('对照同样满足预算硬约束', totalOf(mCtrl.entries) <= LIMIT, `total=${totalOf(mCtrl.entries)}`);

  // ================= 收尾 =================
  try { orch.conductorsDir = origConductorsDir; } catch { /* ignore */ }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  ok('临时目录已清理', !fs.existsSync(tmpRoot));
  ok('测试全程未写入真实 ~/.cockpit', !path.resolve(tmpRoot).startsWith(path.join(os.homedir(), '.cockpit')));
  console.log(`\nM4b 自测结果：PASS=${pass} FAIL=${fail}，退出码 ${fail ? 1 : 0}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error('SELFTEST FAILED:', (e && e.stack) || e);
  process.exit(1);
});
