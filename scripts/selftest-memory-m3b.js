'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：M3b
//  1) memory-integration.detectEmphasis：强调关键词正例/反例矩阵、≤3 条、≤200 字符、opts 关键词覆盖；
//  2) emphasisActivation：强调关键词 → markEmphasis（emphasisCount++ / level↑、hits.jsonl type:'emphasis'）；
//     重复事实（同句再发 / 同消息重复）→ 不新增 fact 只 emphasisCount++；
//     无强调词 / 未知目标不写盘；store 抛错降级不抛；跨主 Agent 隔离；recall 只读语义不回退；
//  3) orchestrator.directTurn 端到端：用户消息含强调 → 碎片等级/emphasisCount 提升 + hits.jsonl 含 emphasis；
//  4) activate 共现 links 强化：同轮 ≥2 碎片互加 coactivated link（weight += 0.1，上限 1.0）、同轮去重不重复累加。
// 用法：node scripts/selftest-memory-m3b.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const storePath = path.join(ROOT, 'electron/lib/memory-store.js');
const integPath = path.join(ROOT, 'electron/lib/memory-integration.js');
const orchPath = path.join(ROOT, 'electron/lib/orchestrator.js');
const bridge = require(integPath);
const orch = require(orchPath);
// 自测隔离：禁止真实模型调用（getSettings 兜底读本机配置会真发网络请求）
const llmMod = require(path.join(ROOT, 'electron/lib/llm.js'));
llmMod.getSettings = () => null;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-mem-m3b-'));
let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log(`PASS  ${name}${extra ? ' | ' + extra : ''}`); }
  else { fail += 1; console.log(`FAIL  ${name}${extra ? ' | ' + extra : ''}`); }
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
function readHits(memDir) {
  const f = path.join(memDir, 'hits.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

(async () => {
  const pa = path.join(tmpRoot, 'proj', 'alpha');
  const pb = path.join(tmpRoot, 'proj', 'beta');
  fs.mkdirSync(pa, { recursive: true });
  fs.mkdirSync(pb, { recursive: true });

  // ================= 1. detectEmphasis 矩阵 =================
  console.log('\n=== 1. memory-integration.detectEmphasis ===');
  ok('导出 EMPHASIS_KEYWORDS 且含「记住/别忘了/一定要/反复强调」',
    Array.isArray(bridge.EMPHASIS_KEYWORDS) && ['记住', '别忘了', '一定要', '反复强调'].every((k) => bridge.EMPHASIS_KEYWORDS.includes(k)),
    bridge.EMPHASIS_KEYWORDS.join('/'));
  const d1 = bridge.detectEmphasis('记住：只允许修改 comac-web 目录');
  ok('正例「记住：…」命中 1 条', d1.length === 1 && d1[0].text.includes('只允许修改'), JSON.stringify(d1));
  ok('正例「别忘了…」命中', bridge.detectEmphasis('别忘了保留旧接口兼容').length === 1);
  ok('正例「一定要…」命中', bridge.detectEmphasis('今天一定要跑完整测试').length === 1);
  ok('正例「反复强调 + 多句」命中 ≤3 条',
    bridge.detectEmphasis('反复强调：a 字段不能删。一定要跑测试。切记不要提交。务必检查目录。').length === 3 &&
    bridge.detectEmphasis('反复强调：a 字段不能删。一定要跑测试。').length === 2);
  ok('反例：普通消息不命中', bridge.detectEmphasis('看看检查单模板改造的进度如何').length === 0);
  ok('反例：空/空白消息不命中', bridge.detectEmphasis('  \n ').length === 0 && bridge.detectEmphasis(null).length === 0);
  const long = '记住：' + '甲'.repeat(600);
  const dLong = bridge.detectEmphasis(long);
  ok('超长强调句截断到 ≤200 字符', dLong.length === 1 && dLong[0].text.length <= 200, 'len=' + dLong[0].text.length);
  ok('opts 关键词覆盖（自定义词表替换默认词表）',
    bridge.detectEmphasis('请务必核对目录', ['务必']).length === 1 && bridge.detectEmphasis('记住：核对目录', ['务必']).length === 0);
  // 修复 2（收紧词表）：移除过宽的「必须/重点」，保留专指强调词
  ok('词表收紧：EMPHASIS_KEYWORDS 不含「必须/重点」，保留专指词',
    !bridge.EMPHASIS_KEYWORDS.includes('必须') && !bridge.EMPHASIS_KEYWORDS.includes('重点') &&
    ['记住', '一定要', '务必', '反复强调'].every((k) => bridge.EMPHASIS_KEYWORDS.includes(k)),
    bridge.EMPHASIS_KEYWORDS.join('/'));
  ok('反例（收紧）：普通约束句「这条必须做」「重点是性能」不触发强调',
    bridge.detectEmphasis('这条必须做').length === 0 &&
    bridge.detectEmphasis('重点是性能').length === 0 &&
    bridge.detectEmphasis('必须保证全部通过。重点是退出码为 0').length === 0);

  // ================= 2. emphasisActivation（store 层 + 降级 + 隔离） =================
  console.log('\n=== 2. memory-integration.emphasisActivation ===');
  const cid = 'cond_b';
  const cDir = path.join(tmpRoot, 'c', cid);
  const memDir = path.join(cDir, 'memory');
  const integ = new bridge.MemoryIntegration(cDir, cid);
  integ.recordTask({ id: 'run_e1', project: pa, title: '检查单模板改造', prompt: '目标：检查单模板改造\n只允许修改 comac-web 目录' });
  const store = integ._store();
  const conductor = { id: cid, name: 'm3b', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };

  const f0 = store.getFragmentByTaskId('run_e1');
  const lv0 = f0.stats.level;
  const em0 = Number(f0.stats.emphasisCount || 0);
  const hits0 = readHits(memDir).length;

  // 2.1 强调关键词命中
  const m1 = '记住：只允许修改 comac-web 目录';
  const blk1 = integ.emphasisActivation(conductor, m1, { reason: 'emphasis', turnId: 't1', now: 1700000000000 });
  const f1 = store.getFragmentByTaskId('run_e1');
  const fact1 = (f1.facts || []).find((f) => f.text === m1);
  ok('强调命中：返回激活块且含目标碎片', typeof blk1 === 'string' && blk1.startsWith('[任务记忆激活]') && blk1.includes('frag_run_e1'), (blk1.split('\n')[1] || '').slice(0, 80));
  ok('强调命中：碎片 stats.emphasisCount 0→1', em0 === 0 && f1.stats.emphasisCount === 1, `before=${em0} after=${f1.stats.emphasisCount}`);
  ok('强调命中：碎片 stats.level +1（封顶 5）', f1.stats.level === Math.min(5, lv0 + 1), `before=L${lv0} after=L${f1.stats.level}`);
  ok('强调命中：新增强调 fact（kind=emphasis / emphasisCount=1）', !!fact1 && fact1.kind === 'emphasis' && fact1.emphasisCount === 1, JSON.stringify(fact1 && { id: fact1.id, lv: fact1.level, ec: fact1.emphasisCount }));
  const hits1 = readHits(memDir);
  const last1 = hits1[hits1.length - 1];
  ok('强调命中：hits.jsonl 新增 type=emphasis 记录', hits1.length === hits0 + 1 && last1 && last1.type === 'emphasis' && last1.fragmentId === 'frag_run_e1' && last1.text === m1, JSON.stringify(last1 && { type: last1.type, frag: last1.fragmentId, lv: last1.level, ec: last1.emphasisCount }));
  ok('强调命中：落盘（重新建 store 能读到）', (() => {
    const s2 = new (require(storePath).MemoryStore)(cDir, cid);
    s2.init();
    const g = s2.getFragmentByTaskId('run_e1');
    return g && g.stats.emphasisCount === 1 && g.stats.level === f1.stats.level && (g.facts || []).some((f) => f.text === m1);
  })());

  // 2.2 重复事实（同句再发）：不新增 fact，只 emphasisCount++
  const factsBefore = f1.facts.length;
  const blk2 = integ.emphasisActivation(conductor, m1, { reason: 'emphasis', turnId: 't2', now: 1700000001000 });
  const f2 = store.getFragmentByTaskId('run_e1');
  const fact2 = (f2.facts || []).find((f) => f.text === m1);
  ok('重复事实：facts 不新增同文 fact', f2.facts.length === factsBefore && (f2.facts || []).filter((f) => f.text === m1).length === 1, `facts ${factsBefore}→${f2.facts.length}`);
  ok('重复事实：fact.emphasisCount 1→2 / stats.emphasisCount 1→2 / level 再 +1',
    fact2.emphasisCount === 2 && f2.stats.emphasisCount === 2 && f2.stats.level === Math.min(5, f1.stats.level + 1),
    `ec=${fact2.emphasisCount} statsEc=${f2.stats.emphasisCount} L=${f2.stats.level}`);
  ok('重复事实：仍写 hits.jsonl type=emphasis', blk2 !== '' && readHits(memDir)[readHits(memDir).length - 1].type === 'emphasis');

  // 2.3 同一条消息里重复同一句 → 第二条走 factId，仍只一条 fact
  const dup = '别忘了：只允许修改 comac-web 目录；别忘了：只允许修改 comac-web 目录';
  const emBefore = f2.stats.emphasisCount;
  const factsBefore3 = store.getFragmentByTaskId('run_e1').facts.length;
  integ.emphasisActivation(conductor, dup, { reason: 'emphasis', turnId: 't3', now: 1700000002000 });
  const f3 = store.getFragmentByTaskId('run_e1');
  const txt = '别忘了：只允许修改 comac-web 目录';
  ok('同消息重复事实：只新增 1 条 fact，fact.emphasisCount=2',
    f3.facts.length === factsBefore3 + 1 && f3.facts.filter((f) => f.text === txt).length === 1 && f3.facts.find((f) => f.text === txt).emphasisCount === 2,
    `facts +${f3.facts.length - factsBefore3}`);
  ok('同消息重复事实：stats.emphasisCount 累加 2', f3.stats.emphasisCount === emBefore + 2, `${emBefore}→${f3.stats.emphasisCount}`);

  // 2.4 无强调词 → 不写盘
  const snapA = snapshotDir(memDir);
  const blkNone = integ.emphasisActivation(conductor, '看看检查单模板改造的进度', { reason: 'emphasis', turnId: 't4', now: 1700000003000 });
  ok('无强调词：返回空块且整目录（hits/碎片/index）不变', blkNone === '' && snapshotDir(memDir) === snapA);

  // 2.5 未知目标 → 不写盘不抛（用自定义关键词表隔离，避免“记住”一词命中已有 fact）
  const cidKw = 'cond_kw';
  const cDirKw = path.join(tmpRoot, 'c', cidKw);
  const integKw = new bridge.MemoryIntegration(cDirKw, cidKw, { emphasisKeywords: ['危言耸听'] });
  integKw.recordTask({ id: 'run_k1', project: pa, title: '检查单模板改造 自定义词表', prompt: '目标：检查单模板改造\n只允许修改 comac-web 目录' });
  const snapKw = snapshotDir(path.join(cDirKw, 'memory'));
  const blkUnknown = integKw.emphasisActivation({ id: cidKw }, '危言耸听：丙丁戊己庚辛壬癸', { reason: 'emphasis', turnId: 't5', now: 1700000004000 });
  ok('无相关目标碎片：不写盘不抛', blkUnknown === '' && snapshotDir(path.join(cDirKw, 'memory')) === snapKw);
  ok('markEmphasis 未知目标返回 null', store.markEmphasis('frag_nope', { text: 'x' }) === null);

  // 2.6 跨主 Agent 隔离：另一个 conductor 的碎片不被提升
  const cid2 = 'cond_other';
  const cDir2 = path.join(tmpRoot, 'c', cid2);
  const integ2 = new bridge.MemoryIntegration(cDir2, cid2);
  integ2.recordTask({ id: 'run_secret', project: pb, title: '机密别的任务', prompt: '目标：机密别的任务\n只允许修改 other 目录，记住 other 保留' });
  const snap2 = snapshotDir(path.join(cDir2, 'memory'));
  const sOther = integ2._store();
  const gOtherBefore = sOther.getFragmentByTaskId('run_secret');
  const lvOtherBefore = gOtherBefore.stats.level;
  integ.emphasisActivation(conductor, '记住：只允许修改 other 目录', { reason: 'emphasis', turnId: 't6', now: 1700000005000 });
  ok('跨主 Agent 隔离：未触碰另一个 conductor 目录', snapshotDir(path.join(cDir2, 'memory')) === snap2);
  const gOther = sOther.getFragmentByTaskId('run_secret');
  ok('跨主 Agent 隔离：别的 conductor 碎片 emphasisCount 仍为 0 且等级不变',
    Number(gOther.stats.emphasisCount || 0) === 0 && gOther.stats.level === lvOtherBefore,
    `ec=${gOther.stats.emphasisCount} L${lvOtherBefore}→L${gOther.stats.level}`);

  // 2.7 store 抛错 → 降级不抛
  const badMgr = bridge.createManager({ storeFactory: () => { throw new Error('模拟 MemoryStore 崩溃'); } });
  const badDir = path.join(tmpRoot, 'c', 'cond_bad');
  fs.mkdirSync(badDir, { recursive: true });
  const integBad = badMgr.forConductor(badDir, 'cond_bad');
  let threw = false;
  let outBad = 'x';
  try { outBad = integBad.emphasisActivation({ id: 'cond_bad' }, '记住：只允许修改 comac-web 目录'); } catch { threw = true; }
  ok('store 抛错时 emphasisActivation 降级返回空串不抛', !threw && outBad === '');
  ok('降级写入 memory-error.log', fs.existsSync(path.join(badDir, 'memory-error.log')));

  // 2.8 recall 只读语义不回退（M3a）
  const snapR = snapshotDir(memDir);
  const rec = integ.recall({ query: '检查单模板改造' });
  ok('M3a recall 仍只读（不改 hits/碎片/index）', !!rec && rec.count >= 1 && snapshotDir(memDir) === snapR);

  // ================= 3. orchestrator.directTurn 端到端 =================
  console.log('\n=== 3. orchestrator.directTurn 端到端（强调 → 等级/emphasisCount↑ + hits.jsonl）===');
  const cid3 = 'cond_e2e';
  const cDir3 = path.join(tmpRoot, 'c', cid3);
  const conductor3 = { id: cid3, name: 'e2e', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
  const logsTmp = path.join(tmpRoot, 'logs');
  fs.mkdirSync(logsTmp, { recursive: true });
  orch.logsDir = logsTmp;
  orch.conductorsDir = path.join(tmpRoot, 'c');
  orch.conductors = new Map([[cid3, conductor3]]);
  orch.conductorId = cid3;
  orch.runs = new Map();
  orch.memory = bridge.createManager();
  orch.persist = () => {};
  orch.scheduleChecker = () => {};
  orch.stopChecker = () => {};
  orch.routeCallback = async () => ({ ok: true });
  orch.subagentTurn = async (run) => { run.status = 'running'; };
  orch.saveConductorHistory = () => {};

  const mem3 = orch.memoryFor(cid3);
  mem3.recordTask({ id: 'run_d1', project: pa, title: '检查单模板改造 端到端', prompt: '目标：检查单模板改造\n只允许修改 comac-web 目录' });
  const st3 = mem3._store();
  const fBefore = st3.getFragmentByTaskId('run_d1');
  const L0 = fBefore.stats.level;
  const events = [];
  await orch.directTurn(conductor3, '记住了：一定要保留 comac-web 目录 的旧接口兼容', 'cn_test1', (p) => events.push(p), [], '', []);
  const fAfter = st3.getFragmentByTaskId('run_d1');
  const e2eHits = readHits(path.join(cDir3, 'memory'));
  const emHit = e2eHits.filter((h) => h && h.type === 'emphasis' && h.fragmentId === 'frag_run_d1');
  ok('directTurn：用户消息含强调词 → 碎片 emphasisCount≥1 且 level 提升',
    fAfter.stats.emphasisCount >= 1 && fAfter.stats.level === Math.min(5, L0 + 1),
    `ec=${fAfter.stats.emphasisCount} L${L0}→L${fAfter.stats.level}`);
  ok('directTurn：hits.jsonl 含 type=emphasis 记录', emHit.length >= 1 && emHit[emHit.length - 1].source === 'user_emphasis', JSON.stringify(emHit[emHit.length - 1] && { type: emHit[emHit.length - 1].type, text: emHit[emHit.length - 1].text, lv: emHit[emHit.length - 1].level }));
  ok('directTurn：消息仍只写 1 条 user 历史（未写记忆注入到长期历史）', (conductor3.messages || []).length === 1 && conductor3.messages[0].role === 'user');

  // 无强调词真实回合：不新增 emphasis 记录
  const emCountBefore = emHit.length;
  await orch.directTurn(conductor3, '继续看一下检查单模板改造的进度', 'cn_test2', () => {}, [], '', []);
  const emHit2 = readHits(path.join(cDir3, 'memory')).filter((h) => h && h.type === 'emphasis');
  ok('directTurn：无强调词消息不产生 emphasis 记录', emHit2.length === emCountBefore, `emphasis hits ${emCountBefore}→${emHit2.length}`);

  // 修复 1：强调只做「等级提升」，不再把 emphasis 块并入 turnActivation（同一 fragmentId 不重复注入）
  const cid4 = 'cond_e2e_dedup';
  const cDir4 = path.join(tmpRoot, 'c', cid4);
  const conductor4 = { id: cid4, name: 'e2e-dedup', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
  orch.conductors.set(cid4, conductor4);
  orch.conductorId = cid4;
  const mem4 = orch.memoryFor(cid4);
  mem4.recordTask({ id: 'run_d2', project: pa, title: '检查单模板改造 去重', prompt: '目标：检查单模板改造\n只允许修改 comac-web 目录' });
  const st4 = mem4._store();
  const L0b = st4.getFragmentByTaskId('run_d2').stats.level;
  const activations = [];
  const origBuildCtx = orch.buildModelContext;
  const origGetSettings = llmMod.getSettings;
  const origStreamChat = llmMod.streamChat;
  orch.buildModelContext = function (c, act) {
    activations.push(String(act || ''));
    return [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }];
  };
  llmMod.getSettings = () => ({ provider: 'mock', model: 'mock' });
  llmMod.streamChat = async () => ({ text: 'ok', toolCalls: [] });
  try {
    await orch.directTurn(conductor4, '记住：只允许修改 comac-web 目录', 'cn_test3', () => {}, [], '', []);
  } finally {
    orch.buildModelContext = origBuildCtx;
    llmMod.getSettings = origGetSettings;
    llmMod.streamChat = origStreamChat;
    orch.conductorId = cid3;
  }
  const fAfter4 = st4.getFragmentByTaskId('run_d2');
  const turnAct1 = activations[0] || '';
  const cntD2 = turnAct1.split('frag_run_d2').length - 1;
  ok('修复1：directTurn 的 turnActivation 中同一 fragmentId 只出现一次',
    turnAct1.includes('[任务记忆激活]') && cntD2 === 1, `frag_run_d2 出现 ${cntD2} 次 | activationLen=${turnAct1.length}`);
  ok('修复1：强调升级仍照常发生（emphasisCount≥1 且 level +1）',
    fAfter4.stats.emphasisCount >= 1 && fAfter4.stats.level === Math.min(5, L0b + 1),
    `ec=${fAfter4.stats.emphasisCount} L${L0b}→L${fAfter4.stats.level}`);
  ok('修复1：turnActivation 不含 emphasis 专属标注（无二次注入块）',
    !/命中方式：[^\n]*emphasis/.test(turnAct1), (turnAct1.split('\n').find((l) => l.includes('命中方式')) || '(无)').slice(0, 60));

  // ================= 4. 共现 links 强化（同轮 ≥2 碎片互加 weight，上限 1.0）=================
  console.log('\n=== 4. memory-store.activate 共现 links 强化 ===');
  const linkDir = path.join(tmpRoot, 'l', 'cond_link');
  const linkInteg = new bridge.MemoryIntegration(linkDir, 'cond_link');
  linkInteg.recordTask({ id: 'run_l1', project: path.join(tmpRoot, 'proj'), title: '共现碎片甲' });
  linkInteg.recordTask({ id: 'run_l2', project: path.join(tmpRoot, 'proj'), title: '共现碎片乙' });
  const linkStore = linkInteg._store();
  const l1Id = linkStore.getFragmentByTaskId('run_l1').id;
  const l2Id = linkStore.getFragmentByTaskId('run_l2').id;
  const linkOf = (id, target) => ((linkStore.getFragmentById(id).links || []).find((l) => l.target === target) || null);
  const lNow = Date.now();
  // 4.1 同轮同时激活 2 个碎片 → 双向生成 coactivated link，weight = defaultLinkWeight(0.5) + coactivationBoost(0.1)
  linkStore.activate([l1Id, l2Id], { turnId: 'turn:link1', now: lNow });
  const ab1 = linkOf(l1Id, l2Id);
  const ba1 = linkOf(l2Id, l1Id);
  ok('同轮共现：双向生成 relation=coactivated 的 link 且 weight=0.5+0.1=0.6',
    !!ab1 && !!ba1 && ab1.relation === 'coactivated' && ba1.relation === 'coactivated' &&
    Math.abs(ab1.weight - 0.6) < 1e-9 && Math.abs(ba1.weight - 0.6) < 1e-9,
    JSON.stringify({ ab: ab1, ba: ba1 }));
  // 4.2 同轮去重：同 turnId 再激活不重复累加 weight
  linkStore.activate([l1Id, l2Id], { turnId: 'turn:link1', now: lNow + 1 });
  const ab2 = linkOf(l1Id, l2Id);
  ok('同轮去重：同一 turnId 再激活不重复累加 weight（仍 0.6）',
    !!ab2 && Math.abs(ab2.weight - 0.6) < 1e-9, JSON.stringify(ab2));
  // 4.3 跨轮反复共现 → weight 递增并封顶 1.0
  for (let t = 0; t < 12; t++) linkStore.activate([l1Id, l2Id], { turnId: `turn:link_cap${t}`, now: lNow + 10 + t });
  const abCap = linkOf(l1Id, l2Id);
  const baCap = linkOf(l2Id, l1Id);
  ok('反复共现：weight 封顶 1.0 不超过 maxLinkWeight',
    !!abCap && !!baCap && abCap.weight === 1.0 && baCap.weight === 1.0,
    JSON.stringify({ ab: abCap && abCap.weight, ba: baCap && baCap.weight }));

  // 收尾清理
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  ok('临时目录已清理', !fs.existsSync(tmpRoot));
  ok('测试全程未写入真实 ~/.cockpit', !path.resolve(tmpRoot).startsWith(path.join(os.homedir(), '.cockpit')));
  console.log(`\nM3b 自测结果：PASS=${pass} FAIL=${fail}，退出码 ${fail ? 1 : 0}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error('SELFTEST FAILED:', (e && e.stack) || e);
  process.exit(1);
});
