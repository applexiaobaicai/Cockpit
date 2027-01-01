'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实数据）：
// 记忆碎片存储层 electron/lib/memory-store.js 的纯函数 + 落盘/索引/重建/检索/激活/强调/归一化/淘汰/激活块/融合。
// 用法：node scripts/selftest-memory-store.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const libPath = path.join(ROOT, 'electron/lib/memory-store.js');
const src = fs.readFileSync(libPath, 'utf8');
const lib = require(libPath);
const { MemoryStore, levelFactor, halfLife, rawWeight, normalizeWeights, recencyDecay, cueMatchScore, SCHEMA } = lib;

const { ok: harnessOk, summary } = require('./_harness');
function ok(name, cond, extra) {
  assert(cond, `FAIL: ${name}${extra ? ' | ' + extra : ''}`);
  harnessOk(name, cond, extra);
}
function eq(name, got, exp) { ok(name, JSON.stringify(got) === JSON.stringify(exp), `got=${JSON.stringify(got)} exp=${JSON.stringify(exp)}`); }
function approx(name, got, exp, eps) { ok(name, Math.abs(got - exp) <= (eps == null ? 1e-6 : eps), `got=${got} exp=${exp}`); }

// ---------- 0. 源码约束：不 require electron ----------
ok('源码不含 require(electron)', !/require\(\s*['"]electron['"]\s*\)/.test(src));
ok('导出清单完整', ['MemoryStore', 'levelFactor', 'halfLife', 'rawWeight', 'normalizeWeights', 'recencyDecay', 'cueMatchScore', 'SCHEMA'].every((k) => lib[k] != null));
eq('SCHEMA === 2', SCHEMA, 2);

// ---------- 1. 纯函数边界用例 ----------
console.log('\n=== 1. 纯函数：levelFactor / halfLife / recencyDecay / rawWeight / normalizeWeights ===');
eq('levelFactor(1..5) 照文档取值', [1, 2, 3, 4, 5].map(levelFactor), [1, 1.7, 2.9, 5.0, 8.5]);
eq('levelFactor 越界收敛', [0, -3, 6, 99].map(levelFactor), [1, 1, 8.5, 8.5]);
ok('levelFactor 单调递增', [1, 2, 3, 4, 5].every((l, i, a) => i === 0 || levelFactor(l) > levelFactor(a[i - 1])));
eq('halfLife(1..5) 照文档取值', [1, 2, 3, 4, 5].map(halfLife), [6, 12, 24, 48, 96]);

approx('recencyDecay(0) === 1', recencyDecay(0, 1), 1);
approx('recencyDecay(半衰期) === 0.5', recencyDecay(halfLife(3), 3), 0.5);
approx('recencyDecay ms 单位换算', recencyDecay(halfLife(1) * 3600000, 1, { unit: 'ms' }), 0.5);
approx('recencyDecay 负值收敛为 0 龄', recencyDecay(-100, 2), 1);
ok('recencyDecay 随龄单调下降', recencyDecay(1, 2) > recencyDecay(5, 2) && recencyDecay(5, 2) > recencyDecay(50, 2));
ok('recencyDecay 高等级半衰期更长', recencyDecay(10, 5) > recencyDecay(10, 1));

const rwBase = rawWeight({ level: 1, hits: 0, emphasisCount: 0, links: [] }, 1000, { ageHours: 0 });
approx('rawWeight 零命中零强调零龄 = levelFactor(1)', rwBase, 1);
approx('rawWeight 等级项可精确预测', rawWeight({ level: 3, hits: 0, emphasisCount: 0 }, 1000, { ageHours: 0 }), 2.9);
const rwHits = rawWeight({ level: 1, hits: 3, emphasisCount: 0 }, 1000, { ageHours: 0 });
approx('rawWeight hits 项 1+0.6·ln(1+hits)', rwHits, +(1 + 0.6 * Math.log(4)).toFixed(6), 1e-6);
ok('rawWeight 随 hits / emphasis / level / linkStrength 单调递增', (() => {
  const a = rawWeight({ level: 1, hits: 0, emphasisCount: 0 }, 0, { ageHours: 0 });
  const b = rawWeight({ level: 1, hits: 5, emphasisCount: 0 }, 0, { ageHours: 0 });
  const c = rawWeight({ level: 1, hits: 5, emphasisCount: 2 }, 0, { ageHours: 0 });
  const d = rawWeight({ level: 3, hits: 5, emphasisCount: 2 }, 0, { ageHours: 0 });
  const e = rawWeight({ level: 3, hits: 5, emphasisCount: 2 }, 0, { ageHours: 0, linkStrength: 1 });
  return a < b && b < c && c < d && d < e;
})());
ok('rawWeight 随年龄递减（半衰期衰减）', rawWeight({ level: 2, hits: 0, emphasisCount: 0 }, 0, { ageHours: 24 }) < rawWeight({ level: 2, hits: 0, emphasisCount: 0 }, 0, { ageHours: 1 }));
ok('rawWeight 永不返回负/NaN', rawWeight({}, 0, { ageHours: -5 }) > 0 && Number.isFinite(rawWeight(null, 0, null)));

eq('normalizeWeights([]) === []', normalizeWeights([]), []);
eq('normalizeWeights 全 0 → 均匀分布', normalizeWeights([0, 0, 0]), [0.333333, 0.333333, 0.333334]);
const nw = normalizeWeights([1, 3]);
ok('normalizeWeights p_i = raw_i / Σraw', Math.abs(nw[0] - 0.25) < 1e-9 && Math.abs(nw[1] - 0.75) < 1e-9);
const nwSum = normalizeWeights([1, 2.9, 8.5, 0.37]).reduce((a, b) => a + b, 0);
approx('normalizeWeights 求和 = 1', nwSum, 1, 1e-9);
const nwObj = normalizeWeights([{ rawWeight: 1, id: 'a' }, { rawWeight: 1.7, id: 'b' }]);
ok('normalizeWeights 支持对象数组且顺序保持', nwObj[0] < nwObj[1] && Math.abs(nwObj[0] + nwObj[1] - 1) < 1e-9);
ok('cueMatchScore 权重分级：runId 3.0 > project 2.0 > 关键词 1.5 > 内容 1.0', (() => {
  const f = { id: 'frag_run_abc', taskId: 'run_abc', project: '/p/x', title: '检查单模板改造', keywords: ['检查单', '签出'], summary: '同步链路细节', facts: [], entities: { runIds: ['run_abc'] } };
  return cueMatchScore(f, 'run_abc') === 3.0 && cueMatchScore(f, '/p/x') === 2.0 && cueMatchScore(f, '检查单模板') === 1.5 && cueMatchScore(f, '同步链路') === 1.0 && cueMatchScore(f, '完全无关词') === 0;
})());

// ---------- 2. 落盘结构 / 索引 / 重启读回 ----------
console.log('\n=== 2. 创建碎片 → 落盘 → index.json 五种索引 → 重启读回 ===');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-memory-selftest-'));
const conductorId = 'cond_selftest_1';
const conductorDir = path.join(tmpRoot, conductorId);
const memoryDir = path.join(conductorDir, 'memory');
const store = new MemoryStore(conductorDir, conductorId);
store.init();

const PROJECT_A = '/abs/proj/comac-web';
const fragA = store.createTaskFragment({ id: 'run_a1', title: '检查单模板页改造 v1', project: PROJECT_A }, {
  title: '检查单模板页改造 v1',
  project: PROJECT_A,
  prompt: '只允许修改 comac-web 目录，不要 git commit\n决策：使用 CheckItemTable 组件重写 packages/comac-dar/src/views/checklist.vue\n目标：检查单模板改造',
});
ok('碎片 id = frag_<runId>', fragA.id === 'frag_run_a1', fragA.id);
ok('碎片 schema=2 且 conductorId 正确', fragA.schema === 2 && fragA.conductorId === conductorId);
ok('碎片落盘到 memory/fragments/frag_<runId>.json', fs.existsSync(path.join(memoryDir, 'fragments', 'frag_run_a1.json')));
ok('index.json 落盘', fs.existsSync(path.join(memoryDir, 'index.json')));
ok('hits.jsonl 落盘', fs.existsSync(path.join(memoryDir, 'hits.jsonl')));
ok('未创建/改动 memory.json（长期记忆由 T2 负责）', !fs.existsSync(path.join(conductorDir, 'memory.json')));
const idxDisk = JSON.parse(fs.readFileSync(path.join(memoryDir, 'index.json'), 'utf8'));
eq('index.schema = 3', idxDisk.schema, 3);
eq('byTaskId 命中', idxDisk.byTaskId.run_a1, 'frag_run_a1');
ok('byProject 命中', (idxDisk.byProject[PROJECT_A] || []).includes('frag_run_a1'));
ok('byKeyword 命中（关键词来自标题/prompt）', Object.keys(idxDisk.byKeyword).length > 0 && Object.values(idxDisk.byKeyword).some((ids) => ids.includes('frag_run_a1')));
ok('byEntity 命中（runId / 文件 / 符号）', ['run_a1', 'CheckItemTable', 'packages/comac-dar/src/views/checklist.vue'].some((e) => (idxDisk.byEntity[e] || []).includes('frag_run_a1')));
ok('碎片 facts 抽取到约束/决策（level≥3）', fragA.facts.some((f) => f.kind === 'constraint' && f.level >= 3) && fragA.facts.some((f) => f.kind === 'decision'));

const fragB = store.createTaskFragment({ id: 'run_b1', parentTaskId: 'run_a1', rootTaskId: 'run_a1' }, {
  parentFragmentId: 'frag_run_a1', title: '子任务：样式回归', project: PROJECT_A, prompt: '目标：回归样式\n只允许修改 style 目录',
});
ok('子碎片继承 parentTaskId/rootTaskId', fragB.parentTaskId === 'run_a1' && fragB.rootTaskId === 'run_a1');
ok('byParent 命中', (store.index.byParent.run_a1 || []).includes('frag_run_b1'));
ok('links 含 parent 关系', (fragB.links || []).some((l) => l.target === 'frag_run_a1' && l.relation === 'parent'));

const fragC = store.createTaskFragment({ id: 'run_c1', title: '数据同步调研', project: '/abs/proj/api' }, {
  title: '数据同步调研', project: '/abs/proj/api', prompt: '数据同步调研\n目标：梳理数据同步链路',
});
ok('普通碎片初始 level = 目标事实等级 2', fragC.stats.level === 2, `level=${fragC.stats.level}`);
ok('碎片 stats 字段齐全', ['createdAt', 'updatedAt', 'hitCount', 'lastHitAt', 'level', 'rawWeight', 'status'].every((k) => k in fragC.stats));
ok('碎片实体字段齐全', ['runIds', 'files', 'symbols', 'sessions'].every((k) => Array.isArray(fragC.entities[k])));

// 原子写验证：fragments 目录下不应残留 *.tmp
ok('原子写无残留 tmp 文件', fs.readdirSync(path.join(memoryDir, 'fragments')).every((n) => !n.includes('.tmp')) && fs.readdirSync(memoryDir).every((n) => !n.includes('.tmp')));

// 新实例重启读回
const store2 = new MemoryStore(conductorDir, conductorId);
store2.init();
const backA = store2.getFragmentByTaskId('run_a1');
ok('新实例 getFragmentByTaskId 读回碎片', !!backA && backA.title === '检查单模板页改造 v1' && backA.project === PROJECT_A);
ok('新实例读回 facts/level/stats', backA.facts.length === fragA.facts.length && backA.stats.level === fragA.stats.level && backA.stats.rawWeight === fragA.stats.rawWeight);
ok('新实例 stats().fragments=3, corrupt=0', store2.stats().fragments === 3 && store2.stats().corrupt === 0, JSON.stringify(store2.stats()));
ok('新实例 index 五种索引均读回', ['byTaskId', 'byParent', 'byProject', 'byKeyword', 'byEntity'].every((k) => store2.stats().index[k] > 0), JSON.stringify(store2.stats().index));
ok('新实例不重复建碎片（幂等 load）', store2.stats().fragments === store.stats().fragments);

// ---------- 3. updateFragmentResult ----------
console.log('\n=== 3. updateFragmentResult 更新 stats/summary 并落盘 ===');
const updated = store2.updateFragmentResult('run_a1', { status: 'done', result: '检查单模板改造完成，产物 checklist.vue', runId: 'run_a1' });
ok('updateFragmentResult 返回更新后的碎片', !!updated && updated.summary.includes('检查单模板改造完成'));
ok('结果事实已追加（kind=result）', updated.facts.some((f) => f.kind === 'result'));
ok('stats.updatedAt 已刷新', updated.stats.updatedAt >= updated.stats.createdAt);
const diskA = JSON.parse(fs.readFileSync(path.join(memoryDir, 'fragments', 'frag_run_a1.json'), 'utf8'));
ok('结果已原子落盘', diskA.summary.includes('检查单模板改造完成') && diskA.facts.some((f) => f.kind === 'result'));
const idxAfterUpdate = JSON.parse(fs.readFileSync(path.join(memoryDir, 'index.json'), 'utf8'));
ok('更新后索引未丢', idxAfterUpdate.byTaskId.run_a1 === 'frag_run_a1' && idxAfterUpdate.byProject[PROJECT_A].includes('frag_run_a1'));
eq('updateFragmentResult 未知 taskId 返回 null', store2.updateFragmentResult('run_nope', { status: 'done' }), null);

// ---------- 4. rebuildIndex：删 index.json / 写坏 index.json ----------
console.log('\n=== 4. rebuildIndex：index.json 缺失或损坏自动重建 ===');
const indexPath = path.join(memoryDir, 'index.json');
fs.unlinkSync(indexPath);
const store3 = new MemoryStore(conductorDir, conductorId);
store3.init();
ok('删除 index.json 后 load 自动重建文件', fs.existsSync(indexPath));
const rebuilt1 = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
ok('重建索引八种索引齐全', rebuilt1.schema === 3 && rebuilt1.byTaskId.run_a1 === 'frag_run_a1' && rebuilt1.byTaskId.run_b1 === 'frag_run_b1' && rebuilt1.byTaskId.run_c1 === 'frag_run_c1'
  && (rebuilt1.byParent.run_a1 || []).includes('frag_run_b1') && (rebuilt1.byProject[PROJECT_A] || []).length === 2
  && Object.keys(rebuilt1.byKeyword).length > 0 && Object.keys(rebuilt1.byEntity).length > 0
  && rebuilt1.byType && rebuilt1.byFile && rebuilt1.byError);

fs.writeFileSync(indexPath, '{ this is not json ', 'utf8');
const store4 = new MemoryStore(conductorDir, conductorId);
store4.init();
const rebuilt2 = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
ok('坏 JSON 索引 → load 不抛异常并重建', store4.stats().fragments === 3 && rebuilt2.byTaskId.run_c1 === 'frag_run_c1');
ok('重建后 retrieveCues 可用', store4.retrieveCues(['数据同步链路'], { minScore: 0.1, limit: 3 }).length >= 1);

fs.writeFileSync(indexPath, JSON.stringify({ schema: 2, byTaskId: { run_a1: 'frag_run_a1' } }), 'utf8'); // 结构缺失
const store5 = new MemoryStore(conductorDir, conductorId);
store5.init();
const rebuilt3 = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
ok('索引结构缺失（缺 byParent 等）→ 判定无效并重建', ['byTaskId', 'byParent', 'byProject', 'byKeyword', 'byEntity'].every((k) => rebuilt3[k] && typeof rebuilt3[k] === 'object') && rebuilt3.byTaskId.run_b1 === 'frag_run_b1');

// 显式调用 rebuildIndex()
store5.fragments.delete('frag_run_b1');
const reIdx = store5.rebuildIndex();
ok('rebuildIndex() 以内存碎片集合为准', !reIdx.byTaskId.run_b1 && reIdx.byTaskId.run_a1 === 'frag_run_a1' && reIdx.byTaskId.run_c1 === 'frag_run_c1');
const reIdxDisk = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
ok('rebuildIndex 结果已原子持久化（磁盘 index.json 仅含内存中 2 个碎片）', Object.keys(reIdxDisk.byTaskId).length === 2 && !reIdxDisk.byTaskId.run_b1);
const storeMain = new MemoryStore(conductorDir, conductorId);
storeMain.init();
ok('重新加载后由 fragments/ 复原完整索引', storeMain.stats().fragments === 3 && storeMain.stats().index.byTaskId === 3);

// ---------- 5. 单个碎片损坏 ----------
console.log('\n=== 5. 单碎片损坏：跳过 + stats().corrupt 计数，不崩 ===');
const cond2 = path.join(tmpRoot, 'cond_selftest_corrupt');
const s2 = new MemoryStore(cond2, 'cond_selftest_corrupt');
s2.init();
s2.createTaskFragment({ id: 'run_ok' }, { title: '正常碎片', project: '/p/ok', prompt: '目标：正常落盘' });
s2.createTaskFragment({ id: 'run_bad' }, { title: '将被写坏', project: '/p/ok', prompt: '目标：损坏测试' });
fs.writeFileSync(path.join(cond2, 'memory', 'fragments', 'frag_run_bad.json'), '{"schema":2, "id": "frag_run_bad",  <<truncated', 'utf8');
// 跨主 Agent 的碎片文件（隔离校验）
fs.writeFileSync(path.join(cond2, 'memory', 'fragments', 'frag_run_foreign.json'), JSON.stringify({ schema: 2, id: 'frag_run_foreign', conductorId: 'cond_other', taskId: 'run_foreign', stats: {} }), 'utf8');
let s3 = null; let loadError = null;
try { s3 = new MemoryStore(cond2, 'cond_selftest_corrupt'); s3.init(); } catch (e) { loadError = e; }
ok('加载含损坏碎片时不抛异常', !loadError, loadError ? String(loadError.message) : '');
ok('损坏 + 跨主 Agent 碎片计入 stats().corrupt', s3.stats().corrupt >= 2, `corrupt=${s3.stats().corrupt}`);
ok('正常碎片仍可读回', !!s3.getFragmentByTaskId('run_ok') && s3.getFragmentByTaskId('run_bad') === null);
ok('跨主 Agent 碎片被拒绝加载', s3.getFragmentByTaskId('run_foreign') === null);
ok('损坏碎片对应索引项被重建清除', s3.stats().index.byTaskId === 1, JSON.stringify(s3.stats().index));

// ---------- 6. retrieveCues：Top-K + minScore + hits.jsonl ----------
console.log('\n=== 6. retrieveCues：命中评分排序 / Top-K / minScore / hits.jsonl 审计 ===');
const condR = path.join(tmpRoot, 'cond_selftest_rank');
const storeR = new MemoryStore(condR, 'cond_selftest_rank');
storeR.init();
storeR.createTaskFragment({ id: 'run_hi', title: '数据同步链路重构', project: '/p/sync' }, { title: '数据同步链路重构', project: '/p/sync', prompt: '数据同步链路重构\n目标：梳理同步链路\n只允许修改 sync 目录' });
storeR.createTaskFragment({ id: 'run_lo', title: '样式回归', project: '/p/ui' }, { title: '样式回归', project: '/p/ui', prompt: '样式回归\n目标：回归样式' });
storeR.createTaskFragment({ id: 'run_mid', title: '发布脚本整理', project: '/p/sync' }, { title: '发布脚本整理', project: '/p/sync', prompt: '发布脚本整理\n目标：整理发布脚本' });
const hitsFileR = path.join(condR, 'memory', 'hits.jsonl');
const lineCount = () => fs.readFileSync(hitsFileR, 'utf8').split('\n').filter((l) => l.trim()).length;
const h0 = lineCount();
const ranked = storeR.retrieveCues(['run_hi', 'run_lo', 'run_mid'], { minScore: 0 });
ok('retrieveCues 返回 3 个候选', ranked.length === 3, `got=${ranked.length}`);
ok('高分（高等级）碎片排第一', ranked[0].fragmentId === 'frag_run_hi' && ranked[0].score > ranked[1].score);
ok('分数降序且同分按 id 升序（确定性）', ranked[1].score === ranked[2].score ? ranked[1].fragmentId < ranked[2].fragmentId : ranked[1].score > ranked[2].score);
ok('runId 精确匹配 match = 3.0（得分 = match×p×recencyBoost）', ranked[0].match === 3.0 && Math.abs(ranked[0].score - ranked[0].match * ranked[0].p * ranked[0].recencyBoost * (1 + 0.2 * ranked[0].linkMatch)) < 1e-4);
eq('一次 retrieveCues 追加 1 行 hits.jsonl 审计', lineCount() - h0, 1);
eq('stats().hitsLines 与磁盘行数一致', storeR.stats().hitsLines, lineCount());
const top2 = storeR.retrieveCues(['run_hi', 'run_lo', 'run_mid'], { minScore: 0, limit: 2 });
ok('limit=2 生效（Top-K）', top2.length === 2 && top2[0].fragmentId === 'frag_run_hi');
const hiOnly = storeR.retrieveCues(['run_hi', 'run_lo', 'run_mid'], { minScore: 1.0 });
ok('minScore=1.0 生效只留高分碎片', hiOnly.length === 1 && hiOnly[0].fragmentId === 'frag_run_hi', `got=${hiOnly.map((x) => x.fragmentId + ':' + x.score).join(',')}`);
ok('默认 minScore=0.8 / topK=3 来自文档取值', storeR.opts.minScore === 0.8 && storeR.opts.topK === 3);
eq('无命中线索返回 []', storeR.retrieveCues(['完全无关的线索']).length, 0);
const kwHit = storeR.retrieveCues(['样式回归'], { minScore: 0.8 });
ok('关键词/标题命中（match=1.5）且阈值生效', kwHit.length === 1 && kwHit[0].fragmentId === 'frag_run_lo' && kwHit[0].match === 1.5, JSON.stringify(kwHit.map((x) => ({ id: x.fragmentId, m: x.match, s: x.score }))));
const projHit = storeR.retrieveCues(['/p/sync'], { minScore: 0 });
ok('project 路径命中（match=2.0）', projHit.length === 2 && projHit.every((x) => x.match === 2.0));

// ---------- 7. activate：命中强化、同轮去重、升级、共激活、持久化 ----------
console.log('\n=== 7. activate：命中强化 / 同轮去重 / 等级升级 / 共激活 / 持久化 ===');
const loFrag = () => storeR.getFragmentByTaskId('run_lo');
ok('激活前 run_lo: hitCount=0 level=2', loFrag().stats.hitCount === 0 && loFrag().stats.level === 2);
const hA = lineCount();
const act1 = storeR.activate(['frag_run_lo'], { cue: '样式回归', turnId: 'turn_1', reason: 'cue' });
ok('activate 1 次：hitCount=1，未达阈值 level 仍为 2', act1.length === 1 && act1[0].hitCount === 1 && act1[0].level === 2, JSON.stringify(act1.map((a) => ({ h: a.hitCount, l: a.level }))));
eq('activate 追加 1 行 hits.jsonl（type=activate）', lineCount() - hA, 1);
const actDup = storeR.activate(['frag_run_lo'], { cue: '样式回归', turnId: 'turn_1', reason: 'cue' });
ok('同轮同碎片只计 1 次命中（deduped=true）', actDup[0].deduped === true && loFrag().stats.hitCount === 1);
const act2 = storeR.activate(['frag_run_lo'], { turnId: 'turn_2', reason: 'callback' });
ok('命中达到阈值 2 → level +1（2→3）', act2[0].hitCount === 2 && act2[0].level === 3, JSON.stringify({ h: act2[0].hitCount, l: act2[0].level }));
const act3 = storeR.activate(['frag_run_lo'], { turnId: 'turn_3' });
ok('命中 3 次未跨 5 阈值 → level 仍 3', act3[0].hitCount === 3 && act3[0].level === 3);
for (const t of ['turn_4', 'turn_5']) storeR.activate(['frag_run_lo'], { turnId: t });
ok('命中 5 次 → level +1（3→4）', loFrag().stats.hitCount === 5 && loFrag().stats.level === 4, `hit=${loFrag().stats.hitCount} lv=${loFrag().stats.level}`);
const storeR2 = new MemoryStore(condR, 'cond_selftest_rank');
storeR2.init();
const loBack = storeR2.getFragmentByTaskId('run_lo');
ok('重启后 hitCount/level/lastHitAt/rawWeight 完整恢复', loBack.stats.hitCount === 5 && loBack.stats.level === 4 && typeof loBack.stats.lastHitAt === 'number' && loBack.stats.rawWeight > 1);
ok('重启后 rawWeight 已随 hits/level 提升（> 初始 1.7）', loBack.stats.rawWeight > 1.7 * 3, `raw=${loBack.stats.rawWeight}`);
const hitsJsonl = fs.readFileSync(hitsFileR, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
ok('hits.jsonl 每行是合法 JSON 且带 conductorId/type', hitsJsonl.every((r) => r.conductorId === 'cond_selftest_rank' && typeof r.type === 'string'));
const co = storeR.activate(['frag_run_lo', 'frag_run_mid'], { turnId: 'turn_co', reason: 'co' });
ok('同轮激活 2 个碎片 → 共激活链接 +0.1（0.5→0.6）', (() => {
  const f = storeR.getFragmentByTaskId('run_lo');
  const l = (f.links || []).find((x) => x.target === 'frag_run_mid' && x.relation === 'coactivated');
  return !!l && Math.abs(l.weight - 0.6) < 1e-9;
})(), JSON.stringify((storeR.getFragmentByTaskId('run_lo').links || [])));
eq('activate 未知碎片返回 []', storeR.activate(['frag_does_not_exist']).length, 0);

// ---------- 8. markEmphasis：强调提级并持久化 ----------
console.log('\n=== 8. markEmphasis：显式强调 → level+1 并持久化 ===');
const midBefore = storeR.getFragmentByTaskId('run_mid');
const midLv0 = midBefore.stats.level;
const em1 = storeR.markEmphasis('frag_run_mid', { text: '必须保留旧接口兼容', source: 'user' });
ok('强调新增事实并提级（level+1）', em1.fact.emphasisCount === 1 && em1.level === midLv0 + 1, `before=${midLv0} after=${em1.level}`);
const em2 = storeR.markEmphasis('frag_run_mid', { text: '必须保留旧接口兼容', source: 'user' });
ok('同一事实再次强调 → 复用事实 + 继续提级（封顶 5）', em2.fact.id === em1.fact.id && em2.fact.emphasisCount === 2 && em2.level === Math.min(5, midLv0 + 2), `lv=${em2.level}`);
const em3 = storeR.markEmphasis('frag_run_mid', { factId: em1.fact.id, text: '必须保留旧接口兼容' });
ok('按 factId 强调同一事实', em3.fact.id === em1.fact.id && em3.fact.emphasisCount === 3);
ok('等级封顶 5', storeR.markEmphasis('frag_run_mid', { text: '再强调一次' }).level <= 5 && storeR.getFragmentByTaskId('run_mid').stats.level <= 5);
const storeR3 = new MemoryStore(condR, 'cond_selftest_rank');
storeR3.init();
const midBack = storeR3.getFragmentByTaskId('run_mid');
ok('强调后的 level/emphasisCount/facts 已落盘', midBack.stats.level >= 4 && midBack.facts.some((f) => f.text === '必须保留旧接口兼容' && f.emphasisCount >= 3));
eq('markEmphasis 未知目标返回 null', storeR.markEmphasis('frag_nope', { text: 'x' }), null);

// ---------- 9. decayAndNormalize ----------
console.log('\n=== 9. decayAndNormalize：半衰期衰减 + 归一化（Σ=1，顺序确定） ===');
const condD = path.join(tmpRoot, 'cond_selftest_decay');
const storeD = new MemoryStore(condD, 'cond_selftest_decay');
storeD.init();
storeD.createTaskFragment({ id: 'run_d_hi', title: '架构决策：检查单模板', project: '/p/d' }, { title: '架构决策：检查单模板', project: '/p/d', prompt: '只允许修改 comac-web 目录\n目标：重写模板页' });
storeD.createTaskFragment({ id: 'run_d_lo', title: '日常日志', project: '/p/d' }, { title: '日常日志', project: '/p/d', prompt: '目标：记录日志' });
storeD.createTaskFragment({ id: 'run_d_mid', title: '联调记录', project: '/p/d' }, { title: '联调记录', project: '/p/d', prompt: '目标：联调' });
const nowD = Date.now();
const norm1 = storeD.decayAndNormalize(nowD);
approx('decayAndNormalize 归一化权重总和 = 1', norm1.reduce((s, x) => s + x.normalizedWeight, 0), 1, 1e-6);
ok('归一化权重降序排列', norm1.every((x, i, a) => i === 0 || a[i - 1].normalizedWeight >= x.normalizedWeight));
ok('高等级碎片（L3 约束）归一化权重最高', norm1[0].fragmentId === 'frag_run_d_hi' && norm1[0].normalizedWeight > norm1[norm1.length - 1].normalizedWeight, JSON.stringify(norm1.map((x) => [x.fragmentId, x.level, x.rawWeight, x.normalizedWeight])));
const norm2 = storeD.decayAndNormalize(nowD);
eq('同一 now 重复调用顺序/数值完全可复现', norm2.map((x) => [x.fragmentId, x.normalizedWeight]), norm1.map((x) => [x.fragmentId, x.normalizedWeight]));
const later30h = storeD.decayAndNormalize(nowD + 30 * 3600 * 1000);
const byId = (arr, id) => arr.find((x) => x.fragmentId === id);
ok('30h 后 L2 碎片 decay<0.25 → dormant，L3 仍 active', byId(later30h, 'frag_run_d_lo').status === 'dormant' && byId(later30h, 'frag_run_d_hi').status === 'active', JSON.stringify(later30h.map((x) => [x.fragmentId, x.status])));
const later100d = storeD.decayAndNormalize(nowD + 100 * 24 * 3600 * 1000);
ok('100 天后全部 archived（半衰期衰减，元数据保留）', later100d.every((x) => x.status === 'archived') && storeD.stats().fragments === 3);
approx('衰减后归一化权重总和仍为 1', later100d.reduce((s, x) => s + x.normalizedWeight, 0), 1, 1e-6);
ok('高等级在极长衰减后仍比低等级权重大或相等', byId(later100d, 'frag_run_d_hi').rawWeight >= byId(later100d, 'frag_run_d_lo').rawWeight);
const storeD2 = new MemoryStore(condD, 'cond_selftest_decay');
storeD2.init();
ok('衰减后的 rawWeight/normalizedWeight/status 已落盘', storeD2.getFragmentByTaskId('run_d_hi').stats.status === 'archived' && typeof storeD2.getFragmentByTaskId('run_d_hi').stats.normalizedWeight === 'number');

// ---------- 10. evictByBudget ----------
console.log('\n=== 10. evictByBudget：先降级后淘汰、高等级更晚淘汰、顺序可复现 ===');
const entriesA = [
  { id: 'mem_l1', rawWeight: 1, level: 1, chars: 400 },
  { id: 'mem_l3', rawWeight: 2.9, level: 3, chars: 400 },
  { id: 'mem_l5', rawWeight: 8.5, level: 5, chars: 400 },
];
const evA1 = storeD.evictByBudget(entriesA, 900); // 1200 → 需减 300：只降级，不淘汰
eq('预算 900：先降级（低 p 先降）不淘汰', [evA1.downgraded.map((d) => d.id), evA1.evicted], [['mem_l3', 'mem_l5'], []]);
ok('降级后总字符 ≤ 预算且高等级仍保留', evA1.totalChars <= 900 && evA1.kept.some((k) => k.id === 'mem_l5') && evA1.kept.every((k) => k.chars > 0));
ok('等级 1 条目无法再降级（level 保持 1）', evA1.entries.find((e) => e.id === 'mem_l1').level === 1);
const evA2 = storeD.evictByBudget(entriesA, 500); // 先降级（l3、l5 各半）→ 再淡化最低 p（l1）
eq('预算 500：两轮降级后淘汰最低 p（mem_l1）', [evA2.downgraded.map((d) => d.id), evA2.evicted], [['mem_l3', 'mem_l5'], ['mem_l1']]);
ok('淘汰后总字符 ≤ 预算', evA2.totalChars <= 500);
ok('留下的条目等级低于原等级（先降级后淘汰）', evA2.kept.every((k) => k.level < entriesA.find((e) => e.id === k.id).level));
const evA3 = storeD.evictByBudget(entriesA, 500);
eq('同输入重复调用结果完全一致（确定性）', [evA3.downgraded, evA3.evicted, evA3.totalChars], [evA2.downgraded, evA2.evicted, evA2.totalChars]);
const evHi = storeD.evictByBudget([{ id: 'low', rawWeight: 1, level: 3, chars: 400 }, { id: 'high', rawWeight: 5, level: 5, chars: 400 }], 200);
eq('同预算下低等级先被淘汰、高等级保留', evHi.evicted, ['low']);
ok('高等级条目仍在上下文（chars>0）', evHi.kept.length === 1 && evHi.kept[0].id === 'high' && evHi.kept[0].chars > 0);
const evText = storeD.evictByBudget([{ id: 't1', rawWeight: 1, level: 4, text: 'a'.repeat(100) }, { id: 't2', rawWeight: 3, level: 4, text: 'b'.repeat(100) }], 120);
ok('条目可用 text/summary 推断字符数并截断文本', evText.downgraded.length >= 1 && evText.entries.some((e) => e.chars === 0 || e.text.length === e.chars));
eq('空条目数组返回安全结果', storeD.evictByBudget([], 100).kept.length, 0);
eq('预算足够时不降级不淘汰', [storeD.evictByBudget(entriesA, 5000).downgraded.length, storeD.evictByBudget(entriesA, 5000).evicted.length], [0, 0]);

// ---------- 11. buildActivationBlock ----------
console.log('\n=== 11. buildActivationBlock：文档格式 + budgetChars 硬截断 ===');
const rHi = storeR3.getFragmentByTaskId('run_hi');
const rLo = storeR3.getFragmentByTaskId('run_lo');
const rMid = storeR3.getFragmentByTaskId('run_mid');
const actList = [
  { fragmentId: 'frag_run_mid', reason: 'callback(run_mid)', cue: 'run_mid' },
  { fragmentId: 'frag_run_hi', reason: 'cue', cue: '数据同步链路重构' },
  { fragmentId: 'frag_run_lo', reason: 'cue', cue: '样式回归' },
];
const block = storeR3.buildActivationBlock(actList, { budgetChars: 6000 });
ok('激活块以 [任务记忆激活] 开头且含格式行', block.startsWith('[任务记忆激活]') && /命中方式/.test(block) && /碎片：frag_run_/.test(block) && /关键记忆：/.test(block) && /\[\s*· \[L\d /.test(block.replace(/\n/g, '')) || /  · \[L\d /.test(block));
ok('激活块含 L3 约束事实与标题/等级/命中次数', block.includes('只允许修改') && /等级 L\d｜命中 \d+ 次/.test(block));
ok('激活块长度 ≤ budgetChars(6000)', block.length <= 6000, `len=${block.length}`);
const blockSmall = storeR3.buildActivationBlock(actList, { budgetChars: 160 });
ok('budgetChars=160 硬截断不超预算', blockSmall.length <= 160 && blockSmall.startsWith('[任务记忆激活]'), `len=${blockSmall.length}`);
const blockTiny = storeR3.buildActivationBlock(actList, { budgetChars: 10 });
ok('极小预算 budgetChars=10 也不超预算', blockTiny.length <= 10, `len=${blockTiny.length}`);
eq('空激活列表返回空串', storeR3.buildActivationBlock([], { budgetChars: 6000 }), '');
const four = storeR3.buildActivationBlock(actList.concat([{ fragmentId: 'frag_run_d_hi' }]), { budgetChars: 6000 });
ok('默认最多激活 3 个碎片（maxActivations=3）', (four.match(/^- 碎片：/gm) || []).length <= 3 && !four.includes('frag_run_d_hi'));
const hiIdx = block.indexOf('只允许修改');
const loFactIdx = block.indexOf('目标：梳理同步链路');
ok('L3+ 约束事实排在 L2 目标事实之前（优先级）', hiIdx >= 0 && (loFactIdx < 0 || hiIdx < loFactIdx), `hiIdx=${hiIdx} loIdx=${loFactIdx}`);

// ---------- 12. consolidate + stats/debugDump ----------
console.log('\n=== 12. consolidate（长期记忆 refs 融合，不写 memory.json）+ stats/debugDump ===');
const con = storeR3.consolidate([
  { id: 'mem_1', level: 1, hits: 2, emphasisCount: 0, refs: ['frag_run_hi'], text: '旧长期记忆条目' },
  { id: 'mem_2', level: 2, hits: 0, emphasisCount: 0, refs: ['frag_run_missing'] },
  { id: 'mem_3', level: 2, refs: [] },
]);
const m1 = con.entries.find((e) => e.id === 'mem_1');
ok('consolidate 合并 refs 碎片并抬升等级', con.merged.includes('mem_1') && m1.level >= rHi.stats.level && Array.isArray(m1.linkedFragments) && m1.linkedFragments[0].id === 'frag_run_hi');
ok('consolidate 给出 rawWeight 与 updatedAt', typeof m1.rawWeight === 'number' && m1.rawWeight > 0 && typeof m1.updatedAt === 'number');
ok('缺失 refs 记入 missingRefs 不抛错', con.missingRefs.includes('frag_run_missing'));
ok('consolidate 不创建/写入 memory.json（落点由 T2 负责）', !fs.existsSync(path.join(condR, 'memory.json')));
ok('stats() 字段齐全', ['conductorId', 'memoryDir', 'fragments', 'corrupt', 'hitsLines', 'index'].every((k) => k in storeR3.stats()));
const dump = storeR3.debugDump();
ok('debugDump 暴露碎片等级/权重/命中/事实', dump.fragments.length === 3 && dump.fragments.every((f) => 'level' in f && 'rawWeight' in f && 'hitCount' in f && Array.isArray(f.facts)));

// ---------- 收尾清理 ----------
const beforeCleanup = fs.existsSync(tmpRoot);
fs.rmSync(tmpRoot, { recursive: true, force: true });
ok('临时目录已清理（未触碰 ~/.cockpit）', beforeCleanup && !fs.existsSync(tmpRoot), tmpRoot);
ok('测试全程未写入真实 ~/.cockpit', !tmpRoot.startsWith(path.join(os.homedir(), '.cockpit')));

console.log('\n全部通过：');
summary();
