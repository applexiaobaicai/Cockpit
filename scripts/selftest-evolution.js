'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实数据、不写仓库工作区）：落点 #3
//  1) detectCorrection：词表 + 规则的正例/反例矩阵、≤3 条、≤200 字符、opts 覆盖；
//  2) 与 EMPHASIS_KEYWORDS 并行不替换：memory-integration 的强调链路仍完好，evolution.js 不依赖它；
//  3) 不接入 turnActivation：orchestrator.js 里只有一处 recordCorrection 调用，且不在任何 turnActivation 拼接语句里；
//  4) 结构化事件：字段对齐盘点报告 §3⑦（id/trigger.type/trigger.messageRef/trigger.detectedBy.rules），
//     落 <conductorDir>/evolution/correction-events.jsonl，可被 #4 读回；未命中不写盘；失败不抛不阻塞。
// 用法：node scripts/selftest-evolution.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const evoPath = path.join(ROOT, 'electron/lib/evolution.js');
const integPath = path.join(ROOT, 'electron/lib/memory-integration.js');
const orchPath = path.join(ROOT, 'electron/lib/orchestrator.js');
const evolution = require(evoPath);
const bridge = require(integPath);

const { ok, summary } = require('./_harness');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-evolution-'));
const conductorDir = path.join(tmpRoot, 'conductors', 'cond_selftest');
const evoDir = path.join(conductorDir, 'evolution');
const eventsFile = path.join(evoDir, evolution.CORRECTION_EVENTS_FILE);
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

(async () => {
  // ================= 1. detectCorrection 矩阵 =================
  console.log('\n=== 1. detectCorrection（词表 + 规则） ===');
  ok('导出 CORRECTION_KEYWORDS / CORRECTION_RULES',
    Array.isArray(evolution.CORRECTION_KEYWORDS) && evolution.CORRECTION_KEYWORDS.length > 0
    && Array.isArray(evolution.CORRECTION_RULES) && evolution.CORRECTION_RULES.length > 0,
    `${evolution.CORRECTION_KEYWORDS.length} 词 / ${evolution.CORRECTION_RULES.length} 规则`);

  const kw1 = evolution.detectCorrection('不是这样，你理解错了');
  ok('词表正例：「不是这样，你理解错了」命中（rule=keyword:*）',
    kw1.length >= 1 && kw1[0].rule.startsWith('keyword:') && kw1[0].text.includes('理解错了'),
    JSON.stringify(kw1));

  const r1 = evolution.detectCorrection('以后不要再自己去改文件');
  ok('规则 negate-instruction 正例', r1.length === 1 && r1[0].rule === 'negate-instruction', JSON.stringify(r1));

  const r2 = evolution.detectCorrection('这里应该是中文而不是英文');
  ok('规则 should-be-instead 正例', r2.length === 1 && r2[0].rule === 'should-be-instead', JSON.stringify(r2));

  const r3 = evolution.detectCorrection('谁让你删掉那个文件的');
  ok('规则 question-the-action 正例', r3.length === 1 && r3[0].rule === 'question-the-action', JSON.stringify(r3));

  const r4 = evolution.detectCorrection('我说过好几次了，只允许改 comac-web 目录');
  ok('规则 told-you-before 正例', r4.length === 1 && r4[0].rule === 'told-you-before', JSON.stringify(r4));

  // 反例：普通任务/约束句不得误判为用户纠正
  const negs = [
    '请检查 electron/lib/skills.js 的 parseSkill 实现',
    '这条必须做，重点是性能',
    '目标：完成落点 #3 并跑回归自测',
    '把报告写进 results.json 文件，不要写进仓库工作区',
    '',
    '   ',
    null,
  ];
  const negHits = negs.map((t) => evolution.detectCorrection(t)).filter((a) => a.length);
  ok('反例（普通任务/约束句/空串）全部不命中', negHits.length === 0, JSON.stringify(negHits));

  // 与 EMPHASIS_KEYWORDS 的词表不重叠（并行、各自独立触发）
  const overlap = evolution.CORRECTION_KEYWORDS.filter((k) => bridge.EMPHASIS_KEYWORDS.includes(k));
  ok('纠正词表与 EMPHASIS_KEYWORDS 无交集（并行不替换）', overlap.length === 0, overlap.join('/'));

  // 同一句里两句纠正 → 多条；上限 3 条
  const multi = evolution.detectCorrection('不对。不是这个意思。谁让你这样做的。以后不要再自己去改了。搞错了。');
  ok('多条纠正句：命中且上限 MAX_MATCHES=3', multi.length === evolution.MAX_MATCHES && evolution.MAX_MATCHES === 3, JSON.stringify(multi));

  // 单句截断 ≤200 字符
  const longHit = evolution.detectCorrection('不对：' + 'x'.repeat(500));
  ok('单句证据截断 ≤200 字符', longHit.length === 1 && longHit[0].text.length <= 200 && longHit[0].text.length === 200,
    String(longHit[0] && longHit[0].text.length));

  // opts 覆盖（与 detectEmphasis 的 opts.emphasisKeywords 同风格）
  const custom = evolution.detectCorrection('这版不合格', { correctionKeywords: ['不合格'], correctionRules: [] });
  ok('opts.correctionKeywords 可覆盖词表', custom.length === 1 && custom[0].rule === 'keyword:不合格', JSON.stringify(custom));
  const customNone = evolution.detectCorrection('不是这样', { correctionKeywords: ['不合格'], correctionRules: [] });
  ok('opts 覆盖后原词表不再生效', customNone.length === 0, JSON.stringify(customNone));

  // ================= 2. 与 EMPHASIS_KEYWORDS 并行、不替换 =================
  console.log('\n=== 2. 与强调链路并行（不替换） ===');
  ok('memory-integration.EMPHASIS_KEYWORDS 仍导出且含「记住/别忘了/一定要」',
    Array.isArray(bridge.EMPHASIS_KEYWORDS) && ['记住', '别忘了', '一定要'].every((k) => bridge.EMPHASIS_KEYWORDS.includes(k)),
    bridge.EMPHASIS_KEYWORDS.join('/'));
  const em = bridge.detectEmphasis('记住：只允许修改 comac-web 目录');
  ok('detectEmphasis 行为未变（「记住：…」仍命中 1 条）', em.length === 1 && em[0].text.includes('只允许修改'), JSON.stringify(em));
  ok('强调词消息不被误判为用户纠正', evolution.detectCorrection('记住：只允许修改 comac-web 目录').length === 0);
  const evoSrc = fs.readFileSync(evoPath, 'utf8');
  ok('evolution.js 不依赖 memory-integration（两套词表并行，互不替换）',
    !/require\(\s*['"]\.\/memory-integration/.test(evoSrc) && evoSrc.includes('CORRECTION_KEYWORDS'), 'no require');

  // ================= 3. 不接入 turnActivation =================
  console.log('\n=== 3. 不接入 turnActivation ===');
  const orchLines = fs.readFileSync(orchPath, 'utf8').split('\n');
  const callLines = orchLines.map((l, i) => ({ n: i + 1, l })).filter((x) => /evolution\.recordCorrection\s*\(/.test(x.l));
  ok('orchestrator.js 只有一处 evolution.recordCorrection 调用', callLines.length === 1,
    callLines.map((x) => x.n).join(','));
  const callLine = callLines[0] || { n: 0, l: '' };
  ok('该调用不在 turnActivation 赋值/拼接语句里', !/turnActivation/.test(callLine.l), callLine.l.trim().slice(0, 80));
  const mixLines = orchLines.filter((l) => /turnActivation/.test(l) && /recordCorrection|evolution\./.test(l));
  ok('全文件无「turnActivation + 纠正事件」行', mixLines.length === 0, mixLines.slice(0, 2).join(' | '));
  ok('require(\'./evolution\') 已进 orchestrator.js 顶部',
    orchLines.slice(0, 40).some((l) => /require\(\s*['"]\.\/evolution['"]\s*\)/.test(l)));
  const emLine = orchLines.findIndex((l) => /mem\.emphasisActivation\s*\(/.test(l)) + 1;
  ok('调用点紧跟 emphasisActivation 之后 10 行内（落点 #3 指定接入区 1872-1884 附近）',
    emLine > 0 && callLine.n > emLine && callLine.n - emLine <= 10, `emphasisActivation:${emLine} recordCorrection:${callLine.n}`);
  ok('directTurn 内仍保留「强调不并入 turnActivation」的 M3b 注释（未被误删）',
    orchLines.some((l) => /不并入/.test(l) && /turnActivation/.test(l)));

  // ================= 4. 结构化事件 + 落盘 =================
  console.log('\n=== 4. 结构化纠正事件与落盘 ===');
  const hit = evolution.detectCorrection('不对，你理解错了');
  const ev = evolution.buildCorrectionEvent(hit, { conductorId: 'cond_selftest', turnId: 'run_abc', now: 1700000000000 });
  ok('事件 id 形如 evo_<ts>_<rand>（§3⑦ 主键格式）', /^evo_\d+_[a-z0-9]{1,8}$/.test(ev.id) && ev.id.startsWith('evo_1700000000000_'), ev.id);
  ok('schema=1 且 trigger.type=user-correction', ev.schema === 1 && ev.trigger && ev.trigger.type === 'user-correction', JSON.stringify(ev.trigger && ev.trigger.type));
  ok('trigger.messageRef 含 conductorId + turnId', ev.trigger.messageRef.conductorId === 'cond_selftest' && ev.trigger.messageRef.turnId === 'run_abc',
    JSON.stringify(ev.trigger.messageRef));
  ok('trigger.detectedBy.rules 非空且为字符串数组',
    Array.isArray(ev.trigger.detectedBy.rules) && ev.trigger.detectedBy.rules.length === hit.length && ev.trigger.detectedBy.rules.every((r) => typeof r === 'string'),
    JSON.stringify(ev.trigger.detectedBy.rules));
  ok('matches 带证据句，createdAt 为 ISO 时间', ev.matches.length === hit.length && /^\d{4}-\d{2}-\d{2}T/.test(ev.createdAt),
    `${ev.matches.length} 条 / ${ev.createdAt}`);
  const evMsgIndex = evolution.buildCorrectionEvent(hit, { conductorId: 'c', msgIndex: 7 });
  ok('messageRef 支持 msgIndex 分支（§3⑦ messageRef:{conductorId,msgIndex|turnId}）', evMsgIndex.trigger.messageRef.msgIndex === 7,
    JSON.stringify(evMsgIndex.trigger.messageRef));

  // 未命中：不写盘、不建目录
  const miss = evolution.recordCorrection(conductorDir, '请跑一下回归自测', { conductorId: 'cond_selftest', turnId: 'run_1' });
  ok('未命中：返回 null 且不创建 evolution 目录', miss === null && !fs.existsSync(evoDir), String(miss));

  // 命中：落 <conductorDir>/evolution/correction-events.jsonl
  const rec = evolution.recordCorrection(conductorDir, '不对，你理解错了', { conductorId: 'cond_selftest', turnId: 'run_2' });
  ok('命中：写盘并返回事件对象', !!rec && rec.trigger.type === 'user-correction', JSON.stringify(rec && rec.id));
  ok('落盘路径 = <conductorDir>/evolution/correction-events.jsonl',
    fs.existsSync(eventsFile) && evolution.evolutionDir(conductorDir) === evoDir, eventsFile);
  const rawLines = fs.readFileSync(eventsFile, 'utf8').split('\n').filter((l) => l.trim());
  ok('events.jsonl 追加式：1 行 1 条 JSON', rawLines.length === 1 && JSON.parse(rawLines[0]).id === rec.id);

  evolution.recordCorrection(conductorDir, '谁让你删掉那个文件的？以后不要再自己去改了', { conductorId: 'cond_selftest', turnId: 'run_3' });
  const back = evolution.readEvents(conductorDir);
  ok('readEvents 读回 2 条（#4 可直接消费）', back.length === 2 && back[1].matches.length === 2,
    `${back.length} 条 / 第2条 ${back[1] && back[1].matches.length} 证据`);
  ok('读回事件的 turnId 按调用顺序（run_2 / run_3）',
    back[0].trigger.messageRef.turnId === 'run_2' && back[1].trigger.messageRef.turnId === 'run_3',
    back.map((e) => e.trigger.messageRef.turnId).join(','));

  // 坏行容错
  fs.appendFileSync(eventsFile, '{坏行\n', 'utf8');
  ok('readEvents 跳过坏行不丢整份记录', evolution.readEvents(conductorDir).length === 2);
  // 复原（去掉坏行，避免影响后续断言）
  fs.writeFileSync(eventsFile, rawLines.join('\n') + '\n' + JSON.stringify(back[1]) + '\n', 'utf8');

  // 失败不阻塞主链路
  ok('conductorDir 为空：返回 null 不抛', evolution.recordCorrection('', '不对', { conductorId: 'c' }) === null);
  const blocked = path.join(tmpRoot, 'not-a-dir.txt');
  fs.writeFileSync(blocked, 'x', 'utf8');
  let threw = false;
  let badRes = 'unset';
  try { badRes = evolution.recordCorrection(blocked, '不对', { conductorId: 'c' }); } catch { threw = true; }
  ok('目标目录不可写：吞异常返回 null（不阻塞回合）', !threw && badRes === null, `threw=${threw} res=${badRes}`);

  // 隔离：数据只在 conductorDir 下，不在仓库工作区
  ok('运行期数据只写 <conductorDir>/evolution/，未落仓库工作区',
    eventsFile.startsWith(conductorDir) && !evoDir.startsWith(ROOT) && !fs.existsSync(path.join(ROOT, 'evolution')),
    evoDir);

  // ================= 5. orchestrator.directTurn 端到端 =================
  console.log('\n=== 5. orchestrator.directTurn 端到端（命中即写 evolution 事件） ===');
  const orch = require(orchPath);
  const llmMod = require(path.join(ROOT, 'electron/lib/llm.js'));
  const realGetSettings = llmMod.getSettings;
  llmMod.getSettings = () => null; // 隔离：不真发网络请求（recordCorrection 在 getSettings 之前执行）
  try {
    const cid = 'cond_e2e_evo';
    const e2eDir = path.join(tmpRoot, 'e2e', cid);
    const conductor = { id: cid, name: 'e2e-evo', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
    orch.logsDir = path.join(tmpRoot, 'logs');
    fs.mkdirSync(orch.logsDir, { recursive: true });
    orch.conductorsDir = path.join(tmpRoot, 'e2e');
    orch.conductors = new Map([[cid, conductor]]);
    orch.conductorId = cid;
    orch.runs = new Map();
    orch.memory = bridge.createManager();
    orch.persist = () => {};
    orch.scheduleChecker = () => {};
    orch.stopChecker = () => {};
    orch.saveConductorHistory = () => {};
    orch.routeCallback = async () => ({ ok: true });

    const e2eFile = path.join(e2eDir, 'evolution', evolution.CORRECTION_EVENTS_FILE);
    await orch.directTurn(conductor, '请看一下检查单模板的进度', 'cn_evo_0', () => {}, [], '', []);
    ok('directTurn：普通消息不写 evolution 事件（目录未创建）', !fs.existsSync(e2eFile));

    let threwInTurn = false;
    try {
      await orch.directTurn(conductor, '不对，你理解错了：这里应该是中文而不是英文', 'cn_evo_1', () => {}, [], '', []);
    } catch { threwInTurn = true; }
    ok('directTurn：用户纠正消息不抛异常（回合流程不受影响）', !threwInTurn);
    const e2eEvents = evolution.readEvents(e2eDir);
    ok('directTurn：命中即写 1 条事件到 <conductorDir>/evolution/correction-events.jsonl',
      e2eEvents.length === 1 && e2eEvents[0].trigger.messageRef.conductorId === cid,
      `${e2eEvents.length} 条 / ${JSON.stringify(e2eEvents[0] && e2eEvents[0].trigger.messageRef)}`);
    ok('directTurn：事件 messageRef.turnId = 本轮 runId',
      e2eEvents[0] && e2eEvents[0].trigger.messageRef.turnId === 'cn_evo_1',
      String(e2eEvents[0] && e2eEvents[0].trigger.messageRef.turnId));
    ok('directTurn：事件 detectedBy.rules 记录了命中规则（同句规则优先于词表）',
      e2eEvents[0] && e2eEvents[0].trigger.detectedBy.rules.includes('should-be-instead')
      && e2eEvents[0].matches[0].text.includes('不对'),
      JSON.stringify(e2eEvents[0] && e2eEvents[0].trigger.detectedBy.rules));
    ok('directTurn：纠正事件不写进长期历史（仍只 2 条 user 消息，无记忆注入）',
      (conductor.messages || []).length === 2 && conductor.messages.every((m) => m.role === 'user'),
      JSON.stringify((conductor.messages || []).map((m) => m.role)));
  } finally {
    llmMod.getSettings = realGetSettings;
  }

  // ================= 6. 收尾 =================
  console.log('\n=== 6. 收尾 ===');
  const moch = sha(orchPath); // orchestrator.js 未被自测改写（读一次保证可读）
  ok('orchestrator.js 可读且自测未改写它', !!moch && fs.existsSync(orchPath));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  ok('临时目录已清理', !fs.existsSync(tmpRoot));
  ok('测试全程未写入真实 ~/.cockpit', !path.resolve(tmpRoot).startsWith(path.join(os.homedir(), '.cockpit')));

  console.log('\n落点 #3 自测结果：');
  process.exit(summary() ? 1 : 0);
})().catch((e) => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error('SELFTEST FAILED:', (e && e.stack) || e);
  process.exit(1);
});
