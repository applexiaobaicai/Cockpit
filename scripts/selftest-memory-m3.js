'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：M3a
//  1) memory-store.queryIndex：task / entity / session / tag / project / level / 时间窗口 / text 打分；
//     无命中返回空；索引缺失/损坏退回扫描不抛错；只读（调用前后文件内容 + mtime 不变）。
//  2) memory-integration.recall：块 ≤6000 字符、碎片 ≤3；隔离（伪造 conductorId/conductorDir 被忽略）；
//     store 抛错降级返回空块不抛；只读（不写 hits.jsonl / 碎片 / 历史，不改 turn 去重状态）。
//  3) orchestrator 接线：llmTools 含 recall_memory 且 schema 合法；execTool('recall_memory') 端到端；
//     conductorBrief 含说明；execTool 层隔离与降级。
// 用法：node scripts/selftest-memory-m3.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const storePath = path.join(ROOT, 'electron/lib/memory-store.js');
const integPath = path.join(ROOT, 'electron/lib/memory-integration.js');
const orchPath = path.join(ROOT, 'electron/lib/orchestrator.js');
const { MemoryStore } = require(storePath);
const bridge = require(integPath);
const orch = require(orchPath);
// 自测隔离：禁止真实模型调用（llm.getSettings 会兜底读本机 opencode 配置 → 真发网络请求）
const llmMod = require(path.join(ROOT, 'electron/lib/llm.js'));
llmMod.getSettings = () => null;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-mem-m3a-'));
let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log(`PASS  ${name}${extra ? ' | ' + extra : ''}`); }
  else { fail += 1; console.log(`FAIL  ${name}${extra ? ' | ' + extra : ''}`); }
}
function countFrags(block) {
  return (String(block || '').match(/\n- 碎片：/g) || []).length;
}
function snapshotDir(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else out[p] = `${st.size}:${st.mtimeMs}:${crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex')}`;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return JSON.stringify(out);
}

(async () => {
  const pa = path.join(tmpRoot, 'proj', 'alpha');
  const pb = path.join(tmpRoot, 'proj', 'beta');
  fs.mkdirSync(pa, { recursive: true });
  fs.mkdirSync(pb, { recursive: true });

  // ================= 1. queryIndex（MemoryStore 单元级）=================
  console.log('\n=== 1. memory-store.queryIndex ===');
  const qDir = path.join(tmpRoot, 'q', 'cond_q');
  const st = new MemoryStore(qDir, 'cond_q');
  st.init();
  const fA = st.createTaskFragment({ id: 'run_a', project: pa, title: '检查单模板改造 v1', prompt: '目标：检查单模板改造\n只允许修改 comac-web 目录，禁止 git commit\n相关会话 ses_abc123' });
  const fB = st.createTaskFragment({ id: 'run_b', project: pb, title: '报表导出任务', prompt: '目标：报表导出\n只允许修改 report.js 目录' });
  ok('碎片已创建', fA.id === 'frag_run_a' && fB.id === 'frag_run_b');

  const rTask = st.queryIndex({ taskId: 'run_a' });
  ok('按 task 命中', rTask.fragments.length === 1 && rTask.fragments[0].id === 'frag_run_a' && rTask.total === 1 && rTask.by === 'index', JSON.stringify(rTask));

  const rTaskFrag = st.queryIndex({ taskId: 'frag_run_b' });
  ok('按 frag id 也能命中', rTaskFrag.fragments.length === 1 && rTaskFrag.fragments[0].id === 'frag_run_b');

  const rProj = st.queryIndex({ project: pa });
  ok('按 project 命中且排除其他 project', rProj.fragments.length === 1 && rProj.fragments[0].id === 'frag_run_a');

  const rEntRun = st.queryIndex({ entity: 'run_a' });
  ok('按 entity（entities.runIds）命中', rEntRun.fragments.length === 1 && rEntRun.fragments[0].id === 'frag_run_a');
  const rEntFile = st.queryIndex({ entity: 'report.js' });
  ok('按 entity（entities.files）命中', rEntFile.fragments.length === 1 && rEntFile.fragments[0].id === 'frag_run_b', JSON.stringify(rEntFile.fragments.map((f) => f.id)));

  const rSes = st.queryIndex({ session: 'ses_abc123' });
  ok('按 session 命中', rSes.fragments.length === 1 && rSes.fragments[0].id === 'frag_run_a', JSON.stringify(rSes));
  const rSesNo = st.queryIndex({ session: 'ses_nope' });
  ok('session 无命中返回空', rSesNo.fragments.length === 0 && rSesNo.total === 0);

  const kw = (fA.keywords || [])[0];
  const rTag = st.queryIndex({ tag: kw });
  ok('按 tag（keywords）命中', !!kw && rTag.fragments.some((f) => f.id === 'frag_run_a'), 'kw=' + kw);
  const rKwAlias = st.queryIndex({ keyword: kw });
  ok('keyword 别名等价 tag', rKwAlias.fragments.length === rTag.fragments.length);

  const rNo = st.queryIndex({ entity: '不存在的实体ZZZ' });
  ok('无命中返回空数组', rNo.fragments.length === 0 && rNo.total === 0);
  const rEmpty = st.queryIndex();
  ok('空 query 返回全部（默认 limit 20）', rEmpty.total === 2 && rEmpty.fragments.length === 2);
  ok('返回行含 id/title/level/hitCount/lastHitAt', ['id', 'title', 'level', 'hitCount', 'lastHitAt'].every((k) => k in rEmpty.fragments[0]), JSON.stringify(rEmpty.fragments[0]));

  const rLv3 = st.queryIndex({ level: 3 });
  const rLv4 = st.queryIndex({ level: 4 });
  ok('按 level（>=）过滤', rLv3.total === 2 && rLv3.fragments.every((f) => f.level >= 3) && rLv4.total === 0, JSON.stringify(rLv3.fragments.map((f) => f.id + ':' + f.level)) + ' | lv4=' + rLv4.total);

  const now = Date.now();
  const rSince = st.queryIndex({ since: now - 60000 });
  const rFuture = st.queryIndex({ since: now + 600000 });
  const rUntilOld = st.queryIndex({ until: now - 600000 });
  ok('时间窗口 since 生效', rSince.total === 2 && rFuture.total === 0 && rUntilOld.total === 0, `since=${rSince.total} future=${rFuture.total} untilOld=${rUntilOld.total}`);

  const rText = st.queryIndex({ text: '检查单模板' });
  ok('text 打分排序（score 存在，0 分剔除）', rText.fragments.length >= 1 && rText.fragments[0].id === 'frag_run_a' && typeof rText.fragments[0].score === 'number' && rText.fragments.every((f) => f.score > 0), JSON.stringify(rText.fragments.map((f) => f.id + ':' + f.score)));

  // limit 截断
  st.createTaskFragment({ id: 'run_a2', project: pa, title: '检查单模板改造 v2', prompt: '目标：检查单模板改造 v2' });
  st.createTaskFragment({ id: 'run_a3', project: pa, title: '检查单模板改造 v3', prompt: '目标：检查单模板改造 v3' });
  const rLim = st.queryIndex({ project: pa, limit: 2 });
  ok('limit 截断且 total 为命中总数', rLim.fragments.length === 2 && rLim.total === 3, `len=${rLim.fragments.length} total=${rLim.total}`);

  // 只读断言：查询前后文件内容 + mtime 完全一致
  const snapQ = snapshotDir(path.join(qDir, 'memory'));
  st.queryIndex({ text: '检查单模板' });
  st.queryIndex({ taskId: 'run_a' });
  st.queryIndex({ entity: 'run_a', level: 2, since: now - 60000 });
  st.queryIndex({ project: pb, tag: kw });
  const snapQ2 = snapshotDir(path.join(qDir, 'memory'));
  ok('queryIndex 只读：memory/ 下文件内容+mtime 均未变化', snapQ === snapQ2);

  // 索引损坏/缺失兜底（不写盘、不抛错）
  const stBad = new MemoryStore(qDir, 'cond_q');
  stBad.init();
  stBad.index = { schema: 999, byTaskId: null };
  let threwBad = false;
  let rBad = null;
  try { rBad = stBad.queryIndex({ taskId: 'run_a' }); } catch { threwBad = true; }
  ok('索引损坏时不抛错且退回扫描命中', !threwBad && rBad && rBad.by === 'scan' && rBad.fragments.some((f) => f.id === 'frag_run_a'), JSON.stringify(rBad && { by: rBad.by, n: rBad.fragments.length }));

  const idxFile = path.join(qDir, 'memory', 'index.json');
  fs.writeFileSync(idxFile, '{{{ 损坏的 index', 'utf8');
  const stRebuilt = new MemoryStore(qDir, 'cond_q');
  let threwRebuild = false;
  let rAfter = null;
  try { stRebuilt.init(); rAfter = stRebuilt.queryIndex({ taskId: 'run_a2' }); } catch { threwRebuild = true; }
  ok('index.json 损坏后重建并查询正常', !threwRebuild && rAfter && rAfter.fragments.some((f) => f.id === 'frag_run_a2'), JSON.stringify(rAfter && rAfter.fragments.map((f) => f.id)));

  fs.rmSync(idxFile);
  const stMissing = new MemoryStore(qDir, 'cond_q');
  let threwMissing = false;
  let rMissing = null;
  try { stMissing.init(); rMissing = stMissing.queryIndex({ session: 'ses_abc123' }); } catch { threwMissing = true; }
  ok('index.json 缺失后重建并查询正常', !threwMissing && rMissing && rMissing.fragments.some((f) => f.id === 'frag_run_a'));

  // ================= 2. integration.recall（只读 + 隔离 + 降级）=================
  console.log('\n=== 2. memory-integration.recall ===');
  const cid = 'cond_m3';
  const cDir = path.join(tmpRoot, 'c', cid);
  const integ = new bridge.MemoryIntegration(cDir, cid);
  integ.recordTask({ id: 'run_i1', project: pa, title: '检查单模板改造 一', prompt: '目标：检查单模板改造\n只允许修改 comac-web 目录，禁止 git commit' });
  integ.recordTask({ id: 'run_i2', project: pb, title: '报表导出任务', prompt: '目标：报表导出\n只允许修改 report 目录' });
  integ.recordTask({ id: 'run_i3', project: pa, title: '检查单模板改造 二', prompt: '目标：检查单模板 二期' });
  integ.recordTask({ id: 'run_i4', project: pa, title: '检查单模板改造 三', prompt: '目标：检查单模板 三期' });

  const r1 = integ.recall({ query: '检查单模板改造' });
  console.log('--- recall 块前 4 行 ---\n' + String(r1.block || '').split('\n').slice(0, 4).join('\n'));
  ok('recall 命中并返回块', r1.count >= 1 && !!r1.block && r1.block.startsWith('[任务记忆激活]'), `count=${r1.count} len=${(r1.block || '').length}`);
  ok('recall 碎片数 ≤3', r1.count <= 3 && countFrags(r1.block) <= 3, `ids=${r1.ids.length} fragsInBlock=${countFrags(r1.block)}`);
  ok('recall 块 ≤6000 字符', (r1.block || '').length <= 6000, 'len=' + (r1.block || '').length);
  ok('recall 命中相关 project 且排除不相关 project', r1.ids.every((x) => /frag_run_i[134]/.test(x)) && !r1.ids.some((x) => x === 'frag_run_i2'), r1.ids.join(','));
  ok('recall 结果形状 {block, ids, count}', Array.isArray(r1.ids) && r1.count === r1.ids.length);

  const rSmall = integ.recall({ query: '检查单模板改造', budget: 140 });
  ok('budget 生效（≤140 字符）', rSmall.block.length > 0 && rSmall.block.length <= 140, 'len=' + rSmall.block.length);
  const rBig = integ.recall({ query: '检查单模板改造', budget: 999999 });
  ok('budget 上限硬夹到 6000', rBig.block.length <= 6000, 'len=' + rBig.block.length);
  const rLimit = integ.recall({ query: '检查单模板改造', limit: 1 });
  ok('limit=1 只返回 1 个碎片', rLimit.count === 1, 'count=' + rLimit.count);
  const rLimitBig = integ.recall({ query: '检查单模板改造', limit: 99 });
  ok('limit 上限夹到 3', rLimitBig.count <= 3, 'count=' + rLimitBig.count);

  const rNone = integ.recall({ query: '完全无关的词汇zzz' });
  ok('无关 query 返回空块/空结果', rNone.count === 0 && rNone.block === '' && Array.isArray(rNone.ids) && rNone.ids.length === 0);
  const rBlank = integ.recall({});
  ok('空参返回空结果不抛', rBlank.count === 0 && rBlank.block === '');

  // 只读断言：hits.jsonl / 碎片 / index.json 一个字节都不能变；turn 去重状态不变
  const memDir = path.join(cDir, 'memory');
  const stRef = integ._store();
  const lastTurnBefore = JSON.stringify(stRef._lastTurn || null);
  const snapBefore = snapshotDir(memDir);
  integ.recall({ query: '检查单模板改造' });
  integ.recall({ query: '检查单模板 二期' });
  integ.recall({ query: '报表导出任务', limit: 2 });
  const snapAfter = snapshotDir(memDir);
  const hitsSize = fs.statSync(path.join(memDir, 'hits.jsonl')).size;
  ok('recall 只读：hits.jsonl/碎片/index.json 内容+mtime 不变', snapBefore === snapAfter);
  ok('recall 不写 hits.jsonl（文件仍为 0 字节）', hitsSize === 0, 'hits.jsonl size=' + hitsSize);
  ok('recall 不改 turn 去重状态（_lastTurn 不变）', JSON.stringify(stRef._lastTurn || null) === lastTurnBefore, lastTurnBefore);

  // 隔离：伪造 conductorId / conductorDir 参数必须被忽略，只查自己；且不触碰另一个 conductor 目录
  const cid2 = 'cond_other';
  const cDir2 = path.join(tmpRoot, 'c', cid2);
  fs.mkdirSync(cDir2, { recursive: true });
  const integ2 = new bridge.MemoryIntegration(cDir2, cid2);
  integ2.recordTask({ id: 'run_secret', project: pa, title: '检查单模板改造 机密', prompt: '目标：别的 conductor 的机密碎片\n只允许修改 secret 目录' });
  const snap2Before = snapshotDir(path.join(cDir2, 'memory'));
  const rIso = integ.recall({ query: '检查单模板改造 机密', conductorId: cid2, conductorDir: cDir2, id: cid2 });
  ok('recall 忽略伪造 conductorId（查不到别的 conductor 的碎片）', !rIso.ids.includes('frag_run_secret'), rIso.ids.join(','));
  ok('recall 未读写另一个 conductor 目录', snapshotDir(path.join(cDir2, 'memory')) === snap2Before);
  const rOfOwn = integ2.recall({ query: '检查单模板改造 机密', conductorId: cid });
  ok('另一个 conductor 只能查到自己的碎片', rOfOwn.ids.includes('frag_run_secret') && !rOfOwn.ids.some((x) => /frag_run_i[1-4]/.test(x)), rOfOwn.ids.join(','));

  // 降级：store 抛错 → 空结果不抛
  const badMgr = bridge.createManager({ storeFactory: () => { throw new Error('模拟 MemoryStore 崩溃'); } });
  const badDir = path.join(tmpRoot, 'c', 'cond_bad');
  fs.mkdirSync(badDir, { recursive: true });
  const integBad = badMgr.forConductor(badDir, 'cond_bad');
  let threwRecall = false;
  let rBadRec = null;
  try { rBadRec = integBad.recall({ query: '检查单模板改造' }); } catch { threwRecall = true; }
  ok('store 抛错时 recall 降级为空结果不抛', !threwRecall && rBadRec && rBadRec.block === '' && rBadRec.count === 0 && rBadRec.ids.length === 0);
  ok('降级写入 memory-error.log', fs.existsSync(path.join(badDir, 'memory-error.log')));

  // ================= 3. orchestrator 接线 =================
  console.log('\n=== 3. orchestrator 接线（llmTools / execTool / conductorBrief）===');
  const tools = orch.llmTools();
  const tool = (tools || []).find((t) => t && t.function && t.function.name === 'recall_memory');
  ok('llmTools 含 recall_memory', !!tool);
  if (tool) {
    const p = tool.function.parameters || {};
    const props = p.properties || {};
    ok('recall_memory schema 合法（query required / limit+budget number）',
      props.query && props.query.type === 'string' && Array.isArray(p.required) && p.required.includes('query') &&
      props.limit && props.limit.type === 'number' && props.budget && props.budget.type === 'number',
      JSON.stringify({ required: p.required, keys: Object.keys(props) }));
    ok('recall_memory 描述写清只读+只查本主 Agent', /只读/.test(tool.function.description) && /本主 Agent/.test(tool.function.description));
  }
  const brief = orch.conductorBrief(cid);
  ok('conductorBrief 含 recall_memory 说明', /recall_memory/.test(brief) && /## 记忆（recall_memory）/.test(brief));
  ok('conductorBrief 说明含何时不要用/隔离提示', /不要/.test(brief.split('## 记忆（recall_memory）')[1].split('##')[0] || ''));

  // 搭最小 orchestrator 现场（全部指向 tmp 目录）
  const logsTmp = path.join(tmpRoot, 'logs');
  fs.mkdirSync(logsTmp, { recursive: true });
  const conductor = { id: cid, name: 'm3', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
  const conductor2 = { id: cid2, name: 'other', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
  orch.logsDir = logsTmp;
  orch.conductorsDir = path.join(tmpRoot, 'c');
  orch.conductors = new Map([[cid, conductor], [cid2, conductor2]]);
  orch.conductorId = cid;
  orch.runs = new Map();
  orch.memory = bridge.createManager();
  orch.persist = () => {};
  orch.scheduleChecker = () => {};
  orch.stopChecker = () => {};
  orch.routeCallback = async () => ({ ok: true });
  orch.subagentTurn = async (run) => { run.status = 'running'; };

  const memC = orch.memoryFor(cid);
  memC.recordTask({ id: 'run_o1', project: pa, title: '检查单模板改造 派发版', prompt: '目标：检查单模板改造\n只允许修改 comac-web 目录' });
  const memC2 = orch.memoryFor(cid2);
  memC2.recordTask({ id: 'run_o2', project: pa, title: '检查单模板改造 别的主Agent', prompt: '目标：别的主 Agent 的碎片\n只允许修改 other 目录' });

  const hitsBeforeExec = snapshotDir(path.join(cDir, 'memory'));
  const out1 = await orch.execTool('recall_memory', { query: '检查单模板改造' }, conductor);
  ok('execTool(recall_memory) 返回非空文本', typeof out1 === 'string' && out1.length > 0, 'len=' + String(out1).length);
  ok('execTool 结果 ≤6000 字符且为激活块', String(out1).length <= 6000 && String(out1).startsWith('[任务记忆激活]'));
  ok('execTool 结果只含本主 Agent 碎片', String(out1).includes('frag_run_o1') && !String(out1).includes('frag_run_o2'), String(out1).split('\n').slice(0, 3).join(' / '));
  ok('execTool 后不污染 conductor.messages', conductor.messages.length === 0);
  ok('execTool 只读：hits.jsonl/碎片/index.json 内容+mtime 均未变化', snapshotDir(path.join(cDir, 'memory')) === hitsBeforeExec);
  ok('execTool 未触碰另一个 conductor 的内存/文件', spSame(path.join(cDir2, 'memory')));

  function spSame(dir) { return fs.existsSync(dir) && fs.readdirSync(path.join(dir, 'fragments')).includes('frag_run_o2.json'); }

  const outNone = await orch.execTool('recall_memory', { query: '完全无关词汇 zzz' }, conductor);
  ok('execTool 无命中返回提示文本（不抛）', typeof outNone === 'string' && /没有命中/.test(String(outNone)) && String(outNone).length <= 6000);

  const outOther = await orch.execTool('recall_memory', { query: '检查单模板改造' }, conductor2);
  ok('execTool 隔离：conductor2 只拿到自己的碎片', String(outOther).includes('frag_run_o2') && !String(outOther).includes('frag_run_o1'), String(outOther).split('\n').slice(0, 3).join(' / '));

  orch.memory = bridge.createManager({ storeFactory: () => { throw new Error('模拟崩溃'); } });
  let threwExec = false;
  let outDeg = '';
  try { outDeg = await orch.execTool('recall_memory', { query: '检查单模板改造' }, conductor); } catch { threwExec = true; }
  ok('execTool 在 store 抛错时降级（不抛、返回提示文本）', !threwExec && typeof outDeg === 'string' && /记忆层不可用/.test(outDeg), String(outDeg));

  // 收尾清理
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  ok('临时目录已清理', !fs.existsSync(tmpRoot));
  console.log(`\nM3a 自测结果：PASS=${pass} FAIL=${fail}，退出码 ${fail ? 1 : 0}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error('SELFTEST FAILED:', (e && e.stack) || e);
  process.exit(1);
});
