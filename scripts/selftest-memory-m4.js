'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：M4a
//  1) memory-store.decayAndNormalize：rawWeight → 归一化权重（Σ=1、按 normalizedWeight 降序单调）；
//  2) orchestrator.applyMemoryBudget：淘汰/降级排序键改为归一化权重（低权重先降级/淘汰、高等级高权重后淘汰）；
//  3) 输出总长仍 ≤ MEMORY_CONTEXT_CHARS（8000）；
//  4) 旧 memory.json（entries 只有 level/role/text，无 rawWeight/hits/lastHitAt 等新字段）不抛异常、仍能正常淘汰。
// 用法：node scripts/selftest-memory-m4.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const storePath = path.join(ROOT, 'electron/lib/memory-store.js');
const orchPath = path.join(ROOT, 'electron/lib/orchestrator.js');
const ms = require(storePath);
const { MemoryStore, rawWeight, normalizeWeights } = ms;
const orch = require(orchPath);

const LIMIT = 8000; // 与 orchestrator.js 的 MEMORY_CONTEXT_CHARS 一致（本用例只读不改该常量）
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-mem-m4-'));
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

(async () => {
  // ================= 1. decayAndNormalize：归一化权重 Σ=1 且顺序单调 =================
  console.log('\n=== 1. memory-store.decayAndNormalize（Σ=1 / 降序单调）===');
  const normDir = path.join(tmpRoot, 'norm', 'cond_m4_norm');
  const st = new MemoryStore(normDir, 'cond_m4_norm');
  st.init();
  const now = Date.now();
  for (const [runId, title] of [['run_a', '高权重'], ['run_b', '中权重'], ['run_c', '低权重']]) {
    st.createTaskFragment({ id: runId, title, project: '/p/m4' }, { title, project: '/p/m4', prompt: `${title}碎片` });
  }
  const fA = st.getFragmentByTaskId('run_a');
  const fB = st.getFragmentByTaskId('run_b');
  const fC = st.getFragmentByTaskId('run_c');
  Object.assign(fA.stats, { level: 5, hitCount: 10, lastHitAt: now });
  Object.assign(fB.stats, { level: 3, hitCount: 2, lastHitAt: now });
  Object.assign(fC.stats, { level: 1, hitCount: 0, lastHitAt: now });
  const norm = st.decayAndNormalize(now);
  const sumP = norm.reduce((s, x) => s + x.normalizedWeight, 0);
  ok('decayAndNormalize 输出 Σ normalizedWeight = 1（浮点误差内）',
    norm.length === 3 && Math.abs(sumP - 1) <= 1e-6, `Σ=${sumP}`);
  let mono = true;
  for (let i = 1; i < norm.length; i++) {
    if (norm[i - 1].normalizedWeight < norm[i].normalizedWeight) mono = false;
  }
  ok('正常化权重降序单调（non-increasing）', mono, norm.map((x) => `${x.fragmentId}:${x.normalizedWeight}`).join(' '));
  ok('高等级高命中排前、低权重排后', norm[0].fragmentId === 'frag_run_a' && norm[norm.length - 1].fragmentId === 'frag_run_c',
    `${norm[0].fragmentId} .. ${norm[norm.length - 1].fragmentId}`);
  const rawSum = norm.reduce((s, x) => s + x.rawWeight, 0);
  ok('normalizedWeight = rawWeight / Σraw 且与 normalizeWeights 一致',
    norm.every((x, i) => Math.abs(x.normalizedWeight - Math.round((x.rawWeight / rawSum) * 1e6) / 1e6) <= 1e-5) &&
    JSON.stringify(normalizeWeights(norm.map((x) => x.rawWeight))) === JSON.stringify(norm.map((x) => x.normalizedWeight)),
    `rawSum=${rawSum}`);

  // ================= 2. applyMemoryBudget：淘汰按归一化权重升序（低权重先淘汰）=================
  console.log('\n=== 2. orchestrator.applyMemoryBudget（排序键=归一化权重）===');
  // 注意：高权重项放在数组头、低权重放在尾（旧 FIFO 会先淘汰头部高权重项）
  //   entries 全为 level 2（不可再降级）→ 只能淘汰；淘汰顺序即「归一化权重升序」
  const cA = {
    id: 'cond_m4_evict',
    memory: {
      schema: 1, folded: 0, faded: 0, updatedAt: now,
      entries: [
        { id: 'e_hi', level: 2, role: 'user', hits: 9, emphasisCount: 2, lastHitAt: now, text: big('高权重-', 2800) },
        { id: 'e_mid', level: 2, role: 'assistant', hits: 1, lastHitAt: now, text: big('中权重-', 2800) },
        { id: 'e_lo', level: 2, role: 'tool', hits: 0, lastHitAt: now, text: big('低权重-', 2800) },
      ],
    },
  };
  const beforeEvict = totalOf(cA.memory.entries);
  const rawBefore = cA.memory.entries.map((e) => rawWeight(e, now, {}));
  ok('用例前置：初始总长 > MEMORY_CONTEXT_CHARS', beforeEvict > LIMIT, `total=${beforeEvict}`);
  const mA = orch.applyMemoryBudget(cA);
  const keptA = mA.entries.map((e) => e.id);
  ok('全 level2 无法降级 → 淘汰最低权重项 e_lo（而非数组头部 e_hi）',
    mA.faded === 1 && keptA.includes('e_hi') && keptA.includes('e_mid') && !keptA.includes('e_lo'),
    `faded=${mA.faded} kept=${keptA.join(',')} raw=${rawBefore.map((x) => x.toFixed(3)).join('/')}`);
  ok('高权重项 e_hi 未被淘汰', mA.entries.some((e) => e.id === 'e_hi') && mA.entries.some((e) => e.id === 'e_mid'), 'e_hi,e_mid 保留');
  ok('输出总长 ≤ MEMORY_CONTEXT_CHARS', totalOf(mA.entries) <= LIMIT, `total=${totalOf(mA.entries)}`);

  // 场景 B：降级顺序也按归一化权重（低权重先降级 level1→2 压缩文本）
  const cB = {
    id: 'cond_m4_downgrade',
    memory: {
      schema: 1, folded: 0, faded: 0, updatedAt: now,
      entries: [
        { id: 'd_hi', level: 1, role: 'user', hits: 12, emphasisCount: 3, lastHitAt: now, text: big('高权重头-', 4500) },
        { id: 'd_lo', level: 1, role: 'tool', hits: 0, lastHitAt: now, text: big('低权重尾-', 4500) },
      ],
    },
  };
  ok('用例前置：B 初始总长 > MEMORY_CONTEXT_CHARS', totalOf(cB.memory.entries) > LIMIT, `total=${totalOf(cB.memory.entries)}`);
  const mB = orch.applyMemoryBudget(cB);
  const hiB = mB.entries.find((e) => e.id === 'd_hi');
  const loB = mB.entries.find((e) => e.id === 'd_lo');
  ok('降级先动低权重项（d_lo → level2 且文本压缩到 ≤90），高权重项保持原样',
    !!hiB && !!loB && loB.level === 2 && loB.text.length <= 90 && hiB.level === 1 && hiB.text.length > 1000,
    `hi(L${hiB && hiB.level},len=${hiB && hiB.text.length}) lo(L${loB && loB.level},len=${loB && loB.text.length})`);
  ok('B：无淘汰（faded=0）且总长 ≤ MEMORY_CONTEXT_CHARS',
    mB.faded === 0 && totalOf(mB.entries) <= LIMIT, `faded=${mB.faded} total=${totalOf(mB.entries)}`);

  // 场景 C：多条混合权重 → 被淘汰集合是排序后的最低权重前缀，且总长必 ≤ 上限
  const many = [];
  for (let i = 0; i < 10; i++) {
    many.push({ id: `m_${i}`, level: 2, role: i % 2 ? 'assistant' : 'user', hits: i * 2, lastHitAt: now, text: big(`条目${i}-`, 1200) });
  }
  const cC = { id: 'cond_m4_many', memory: { schema: 1, folded: 0, faded: 0, updatedAt: now, entries: many } };
  const rawC = many.map((e) => rawWeight(e, now, {}));
  const totalC0 = totalOf(many);
  const mC = orch.applyMemoryBudget(cC);
  const keptC = mC.entries.map((e) => e.id);
  const evictedWeights = many.filter((e) => !keptC.includes(e.id)).map((e) => rawWeight(e, now, {}));
  const keptWeights = many.filter((e) => keptC.includes(e.id)).map((e) => rawWeight(e, now, {}));
  ok('C：10 条超预算 → 总长 ≤ MEMORY_CONTEXT_CHARS 且确有淘汰',
    totalC0 > LIMIT && mC.faded > 0 && totalOf(mC.entries) <= LIMIT,
    `before=${totalC0} after=${totalOf(mC.entries)} faded=${mC.faded}`);
  ok('C：被淘汰者的权重全部 ≤ 被保留者的权重（淘汰集合=最低权重前缀）',
    evictedWeights.length > 0 && Math.max(...evictedWeights) <= Math.min(...keptWeights) + 1e-9,
    `maxEvicted=${Math.max(...evictedWeights).toFixed(3)} minKept=${Math.min(...keptWeights).toFixed(3)}`);
  ok('C：保留项保持原相对顺序（渲染顺序不乱）',
    keptC.every((id, i) => i === 0 || Number(id.slice(2)) > Number(keptC[i - 1].slice(2))), keptC.join(','));

  // ================= 4. 旧数据（legacy memory.json）容错 =================
  console.log('\n=== 4. 旧 memory.json 容错（entries 无 rawWeight/hits/lastHitAt 等新字段）===');
  const origConductorsDir = orch.conductorsDir;
  const conductorsTmp = path.join(tmpRoot, 'conductors');
  const legacyCid = 'cond_m4_legacy';
  const legacyDir = path.join(conductorsTmp, legacyCid);
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyRaw = {
    schema: 1, folded: 0, faded: 0, updatedAt: 0,
    entries: Array.from({ length: 6 }, (_, i) => ({ level: 2, role: 'user', text: big(`旧记忆${i}-`, 1600) })),
  };
  fs.writeFileSync(path.join(legacyDir, 'memory.json'), JSON.stringify(legacyRaw));
  orch.conductorsDir = conductorsTmp;
  let legacyErr = null;
  let cLegacy = { id: legacyCid };
  let mLegacy = null;
  try {
    orch.loadConductorMemory(cLegacy);
    mLegacy = orch.applyMemoryBudget(cLegacy);
  } catch (e) {
    legacyErr = e;
  }
  orch.conductorsDir = origConductorsDir;
  ok('旧 memory.json 加载 + applyMemoryBudget 不抛异常',
    !legacyErr, legacyErr ? String((legacyErr && legacyErr.stack) || legacyErr).split('\n')[0] : 'no-throw');
  const legacyEntries = (mLegacy && mLegacy.entries) || [];
  ok('旧数据无新字段也能正常淘汰（faded>0、条数减少）',
    !!mLegacy && mLegacy.faded > 0 && legacyEntries.length < 6,
    `faded=${mLegacy && mLegacy.faded} kept=${legacyEntries.length}/6`);
  ok('旧数据等权按原顺序淡化（保留尾部 4 条旧记忆文本）',
    legacyEntries.length === 4 && legacyEntries.every((e, i) => /旧记忆[2-5]-/.test(e.text) && e.text.length > 1000),
    legacyEntries.map((e) => e.text.slice(0, 5)).join(','));
  ok('旧数据淘汰后总长仍 ≤ MEMORY_CONTEXT_CHARS',
    !!mLegacy && totalOf(legacyEntries) <= LIMIT, `total=${totalOf(legacyEntries)}`);
  ok('旧数据条目未凭空新增新字段（仍只有 level/role/text）',
    legacyEntries.every((e) => Object.keys(e).sort().join(',') === 'level,role,text'),
    JSON.stringify(legacyEntries.map((e) => Object.keys(e))));

  // 收尾清理
  try { orch.conductorsDir = origConductorsDir; } catch { /* ignore */ }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  ok('临时目录已清理', !fs.existsSync(tmpRoot));
  ok('测试全程未写入真实 ~/.cockpit', !path.resolve(tmpRoot).startsWith(path.join(os.homedir(), '.cockpit')));
  console.log(`\nM4a 自测结果：PASS=${pass} FAIL=${fail}，退出码 ${fail ? 1 : 0}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error('SELFTEST FAILED:', (e && e.stack) || e);
  process.exit(1);
});
