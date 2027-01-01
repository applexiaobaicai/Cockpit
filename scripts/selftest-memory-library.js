'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：落点 #7 —— hitCount>10 晋升 library 节点
//  1) 阈值边界：hitCount=10 不晋升；第 11 次命中 → <tmp>/library/nodes/<fragId>.json + promotions.jsonl 1 行
//     + edges.jsonl 含 derived_from 边 + hits.jsonl 含 1 条 type:'promote'；
//  2) 幂等：再激活 3 次 → promotions.jsonl 仍 1 行、promote 事件仍 1 条；
//  3) 同轮（同 turnId）重复 activate 不计命中、不产生任何晋升；
//  4) 只读兼容：新建 store 重新 init → 重放 promotions.jsonl 建索引，不重复晋升（即使碎片上没有 promoted 标记）；
//  5) 全部落 os.tmpdir()，仓库根不得出现 library/、nodes/、edges.jsonl、promotions.jsonl；
//  6) 写盘失败（monkey-patch fs.appendFileSync 抛错）不影响 activate 返回、不抛错。
// 用法：node scripts/selftest-memory-library.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const libPath = path.join(ROOT, 'electron/lib/memory-store.js');
const libraryPath = path.join(ROOT, 'electron/lib/library.js');
const { MemoryStore } = require(libPath);
const library = require(libraryPath);
const { ok: harnessOk, summary } = require('./_harness');

function ok(name, cond, extra) {
  assert(cond, `FAIL: ${name}${extra ? ' | ' + extra : ''}`);
  harnessOk(name, cond, extra);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-memory-library-'));
const condDir = path.join(tmpRoot, 'cond_lib');
const CID = 'cond_selftest_library';

const promotionsFile = path.join(condDir, 'library', 'promotions.jsonl');
const edgesFile = path.join(condDir, 'library', 'edges.jsonl');
const nodeFile = path.join(condDir, 'library', 'nodes', 'frag_run_lib.json');
const hitsFile = path.join(condDir, 'memory', 'hits.jsonl');

const lines = (file) => {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()); } catch { return []; }
};
const jsonl = (file) => lines(file).map((l) => JSON.parse(l));
const promoteEvents = () => jsonl(hitsFile).filter((r) => r.type === 'promote');

const store = new MemoryStore(condDir, CID);
store.init();
store.createTaskFragment(
  { id: 'run_lib', title: '图书馆晋升测试', project: '/p/lib' },
  { title: '图书馆晋升测试', project: '/p/lib', prompt: '图书馆晋升测试\n目标：命中 11 次后晋升为 library 节点' },
);

// ---------- 1. 阈值边界 + 首次晋升 ----------
console.log('\n=== 1. hitCount>10 首次晋升（nodes/promotions/edges/hits 双写）===');
for (let i = 1; i <= 10; i += 1) store.activate(['frag_run_lib'], { turnId: `turn_${i}`, reason: 'cue' });
const at10 = store.getFragmentByTaskId('run_lib');
ok('hitCount=10 时不晋升（阈值严格大于 10）',
  at10.stats.hitCount === 10 && !at10.promoted && !fs.existsSync(promotionsFile) && !fs.existsSync(nodeFile),
  JSON.stringify({ hit: at10.stats.hitCount, promoted: !!at10.promoted, promo: fs.existsSync(promotionsFile) }));
const act11 = store.activate(['frag_run_lib'], { turnId: 'turn_11', reason: 'cue' });
const fragAfter = store.getFragmentByTaskId('run_lib');
ok('第 11 次命中：activate 返回值结构不变（fragmentId/hitCount/level/deduped/fragment）',
  act11.length === 1 && act11[0].fragmentId === 'frag_run_lib' && act11[0].hitCount === 11 && act11[0].deduped === false &&
  'level' in act11[0] && 'fragment' in act11[0], JSON.stringify(Object.keys(act11[0] || {})));
ok('hitCount=11 晋升：<tmp>/library/nodes/<fragId>.json 存在且为 library 节点',
  fs.existsSync(nodeFile) && (() => { const n = JSON.parse(fs.readFileSync(nodeFile, 'utf8')); return n.schema === 1 && /^kn_/.test(n.id) && n.derivedFrom.fragments.includes('frag_run_lib') && n.promotedBy === 'hitCount>10' && n.hitsAtPromotion === 11 && n.sourceFragment.fragmentId === 'frag_run_lib'; })(),
  path.relative(tmpRoot, nodeFile));
ok('promotions.jsonl 恰 1 行（含 fragmentId/nodeId/promotedAt/promotedBy）',
  lines(promotionsFile).length === 1 && (() => { const r = jsonl(promotionsFile)[0]; return r.fragmentId === 'frag_run_lib' && /^kn_/.test(r.nodeId) && r.promotedBy === 'hitCount>10' && r.hitsAtPromotion === 11 && Number.isFinite(Number(r.promotedAt)); })(),
  `lines=${lines(promotionsFile).length}`);
ok('edges.jsonl 含 derived_from 边（node → 碎片）',
  (() => { const es = jsonl(edgesFile); const e = es.find((x) => x.type === 'derived_from' && x.to === 'frag_run_lib'); return es.length === 1 && !!e && /^ed_/.test(e.id) && /^kn_/.test(e.from) && e.weight === 1 && e.createdBy === 'memory-library'; })(),
  `lines=${lines(edgesFile).length}`);
ok("hits.jsonl 含 1 条 type:'promote'（字段沿用 _appendHit 结构：ts/conductorId/fragmentId/taskId/hitCount/level）",
  promoteEvents().length === 1 && (() => { const p = promoteEvents()[0]; return p.conductorId === CID && p.fragmentId === 'frag_run_lib' && p.taskId === 'run_lib' && p.hitCount === 11 && Number.isFinite(Number(p.ts)) && Number.isFinite(Number(p.level)); })(),
  `promote=${promoteEvents().length}`);
ok('stats().hitsLines 与磁盘行数一致（promote 审计行计入）',
  store.stats().hitsLines === lines(hitsFile).length, JSON.stringify({ stats: store.stats().hitsLines, disk: lines(hitsFile).length }));
ok('碎片带 promoted 标记且已落盘（promotedAt / libraryNodeId）',
  fragAfter.promoted === true && fragAfter.libraryNodeId === JSON.parse(fs.readFileSync(nodeFile, 'utf8')).id &&
  JSON.parse(fs.readFileSync(path.join(condDir, 'memory', 'fragments', 'frag_run_lib.json'), 'utf8')).promoted === true);

// ---------- 2. 幂等：再激活 3 次 ----------
console.log('\n=== 2. 幂等：再激活 3 次仍只有 1 次晋升 ===');
for (const t of ['turn_12', 'turn_13', 'turn_14']) store.activate(['frag_run_lib'], { turnId: t, reason: 'cue' });
const dup = store.getFragmentByTaskId('run_lib');
ok('再激活 3 次：hitCount=14 但 promotions.jsonl 仍 1 行', dup.stats.hitCount === 14 && lines(promotionsFile).length === 1,
  JSON.stringify({ hit: dup.stats.hitCount, lines: lines(promotionsFile).length }));
ok("再激活 3 次：hits.jsonl 的 promote 事件仍 1 条", promoteEvents().length === 1, `promote=${promoteEvents().length}`);
ok('再激活 3 次：edges.jsonl 仍只有 1 条 derived_from 边、nodes/ 只有 1 个节点',
  jsonl(edgesFile).length === 1 && fs.readdirSync(path.join(condDir, 'library', 'nodes')).filter((n) => n.endsWith('.json')).length === 1);

// ---------- 3. 同轮重复 activate 不产生任何晋升 ----------
console.log('\n=== 3. 同轮（同 turnId）重复 activate 不产生晋升 ===');
const condTurn = path.join(tmpRoot, 'cond_turn');
const stTurn = new MemoryStore(condTurn, 'cond_turn');
stTurn.init();
stTurn.createTaskFragment({ id: 'run_turn', title: '同轮去重', project: '/p/t' }, { title: '同轮去重', project: '/p/t', prompt: '同轮去重\n目标：同轮重复激活不晋升' });
for (let i = 1; i <= 5; i += 1) stTurn.activate(['frag_run_turn'], { turnId: `pre_${i}` });
const before4 = stTurn.getFragmentByTaskId('run_turn').stats.hitCount;
for (let i = 0; i < 20; i += 1) stTurn.activate(['frag_run_turn'], { turnId: 'same_turn' });
const turnFrag = stTurn.getFragmentByTaskId('run_turn');
ok('同轮 20 次重复 activate：hitCount 只 +1（去重），无晋升',
  before4 === 5 && turnFrag.stats.hitCount === 6 && !turnFrag.promoted &&
  !fs.existsSync(path.join(condTurn, 'library', 'promotions.jsonl')) && !fs.existsSync(path.join(condTurn, 'library', 'nodes')),
  JSON.stringify({ before: before4, after: turnFrag.stats.hitCount, promoted: !!turnFrag.promoted }));
const promoBeforeTurn = promoteEvents().length;
store.activate(['frag_run_lib'], { turnId: 'turn_14', reason: 'cue' }); // 已晋升碎片的同轮重复激活
ok('已晋升碎片同轮重复 activate：promote 事件数不变、promotions 仍 1 行',
  promoteEvents().length === promoBeforeTurn && lines(promotionsFile).length === 1);

// ---------- 4. 新建 store 重新 init：重放 JSONL 建索引，不重复晋升 ----------
console.log('\n=== 4. 只读兼容：新建 store 重新 init 不重复晋升（重放 promotions.jsonl）===');
// 先去掉了碎片磁盘上的 promoted 标记，确保「不重复晋升」靠的是 JSONL 重放而不是标记
store.flush(); // 普通 hit 计数是 200ms 合并写回，这里显式落盘再读盘
const fragDiskFile = path.join(condDir, 'memory', 'fragments', 'frag_run_lib.json');
const diskFrag = JSON.parse(fs.readFileSync(fragDiskFile, 'utf8'));
delete diskFrag.promoted; delete diskFrag.promotedAt; delete diskFrag.libraryNodeId;
fs.writeFileSync(fragDiskFile, JSON.stringify(diskFrag, null, 2), 'utf8');
ok('前置：磁盘碎片已无 promoted 标记', !JSON.parse(fs.readFileSync(fragDiskFile, 'utf8')).promoted);

const store2 = new MemoryStore(condDir, CID);
store2.init();
ok('新 store 能读到同一碎片（hitCount 已落盘）', !!store2.getFragmentByTaskId('run_lib') && store2.getFragmentByTaskId('run_lib').stats.hitCount === 14);
ok('promotionIndex 重放 JSONL 含该碎片', library.promotionIndex(condDir).has('frag_run_lib'));
for (const t of ['turn_15', 'turn_16']) store2.activate(['frag_run_lib'], { turnId: t, reason: 'cue' });
ok('新建 store 再激活 2 次：promotions.jsonl 仍 1 行（重放索引拦住重复晋升）',
  lines(promotionsFile).length === 1, `lines=${lines(promotionsFile).length}`);
ok('新建 store 再激活 2 次：promote 事件仍 1 条、nodes/ 仍 1 个节点',
  promoteEvents().length === 1 && fs.readdirSync(path.join(condDir, 'library', 'nodes')).length === 1);

// ---------- 5. 落盘位置：全部在 os.tmpdir()，仓库内无运行期数据 ----------
console.log('\n=== 5. 落盘位置（tmpdir）与仓库零新增 ===');
ok('全部数据落在 os.tmpdir() 下', [condDir, promotionsFile, nodeFile, edgesFile, hitsFile].every((p) => p.startsWith(os.tmpdir())),
  tmpRoot);
ok('library 根即 <conductorDir>/library（非 <conductorDir>/memory/library）',
  library.libraryDir(condDir) === path.join(condDir, 'library') && library.nodesDir(condDir) === path.join(condDir, 'library', 'nodes'));
const repoPaths = ['library', 'nodes', 'memory', 'edges.jsonl', 'promotions.jsonl'].map((n) => path.join(ROOT, n));
ok('仓库根不存在 library/ 等运行期数据路径', repoPaths.every((p) => !fs.existsSync(p)),
  repoPaths.filter((p) => fs.existsSync(p)).join(','));

// ---------- 6. 写盘失败不影响 activate ----------
console.log('\n=== 6. 写盘失败（fs.appendFileSync 抛错）不影响 activate ===');
const condFail = path.join(tmpRoot, 'cond_fail');
const stFail = new MemoryStore(condFail, 'cond_fail');
stFail.init();
stFail.createTaskFragment({ id: 'run_fail', title: '写盘失败', project: '/p/f' }, { title: '写盘失败', project: '/p/f', prompt: '写盘失败\n目标：晋升写盘失败不影响激活' });
for (let i = 1; i <= 10; i += 1) stFail.activate(['frag_run_fail'], { turnId: `f_${i}` });
const origAppend = fs.appendFileSync;
fs.appendFileSync = () => { throw new Error('disk full (monkey-patch)'); };
let threw = null;
let failRes = null;
try { failRes = stFail.activate(['frag_run_fail'], { turnId: 'f_11' }); } catch (e) { threw = e; }
fs.appendFileSync = origAppend;
ok('写盘失败时 activate 不抛错且返回结构正常（hitCount=11）',
  !threw && Array.isArray(failRes) && failRes.length === 1 && failRes[0].hitCount === 11,
  threw ? String(threw.message) : JSON.stringify((failRes || []).map((r) => r.hitCount)));
ok('写盘失败时没有产生半截晋升记录（promotions.jsonl 不存在/为空、无节点文件）',
  lines(path.join(condFail, 'library', 'promotions.jsonl')).length === 0 &&
  !fs.existsSync(path.join(condFail, 'library', 'nodes', 'frag_run_fail.json')));
ok('写盘失败后内存态仍可用（碎片可读、hitCount=11）',
  stFail.getFragmentByTaskId('run_fail').stats.hitCount === 11 && !stFail.getFragmentByTaskId('run_fail').promoted);
// 恢复后同一碎片仍能正常晋升（失败不留下错误的「已晋升」状态）
const retry = stFail.activate(['frag_run_fail'], { turnId: 'f_12' });
ok('恢复写盘后再命中可正常晋升（失败未污染 promoted 状态）',
  retry.length === 1 && lines(path.join(condFail, 'library', 'promotions.jsonl')).length === 1 &&
  fs.existsSync(path.join(condFail, 'library', 'nodes', 'frag_run_fail.json')));

// ---------- 7. 插件侧文案口径（maxLevel 派生，显示仍为 L1→L5） ----------
console.log('\n=== 7. 插件侧 maxLevel 口径（L1→L5，不得变成 L6）===');
const pluginsMod = require(path.join(ROOT, 'electron/lib/plugins.js'));
const memStore = require(libPath);
const probeCtx = pluginsMod.makeCtx({ id: 'memory-path' }).ctx;
ok('ctx.memoryConstants().maxLevel = store 真实封顶值 5', probeCtx.memoryConstants().maxLevel === memStore.DEFAULT_OPTS.maxLevel && probeCtx.memoryConstants().maxLevel === 5,
  JSON.stringify({ plugin: probeCtx.memoryConstants().maxLevel, store: memStore.DEFAULT_OPTS.maxLevel }));
const flowMod = require(path.join(ROOT, 'plugins/memory-path/main.js'));
flowMod.activate(probeCtx);
const upgradeNode = flowMod.__test.flowSpec().nodes.find((n) => n.id === 'upgrade');
ok("流程图升级节点文案由 maxLevel 派生且显示为「等级升级 L1→L5」", !!upgradeNode && upgradeNode.label === '等级升级 L1→L5', upgradeNode && upgradeNode.label);

// ---------- 收尾清理 ----------
const beforeCleanup = fs.existsSync(tmpRoot);
fs.rmSync(tmpRoot, { recursive: true, force: true });
ok('临时目录已清理（未触碰 ~/.cockpit）', beforeCleanup && !fs.existsSync(tmpRoot), tmpRoot);

console.log('\n全部通过：');
summary();
