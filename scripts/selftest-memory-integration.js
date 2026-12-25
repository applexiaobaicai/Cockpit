'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：
// 记忆碎片接入层 electron/lib/memory-integration.js + orchestrator 接入点（T2）。
// 覆盖：相关性甄别注入 / 不相关 project 碎片被淘汰 / 预算与 3 碎片上限 /
//       命中升级 + hits.jsonl 埋点 / 失败与中断路径占位 / MemoryStore 抛错降级不中断 /
//       conductor 隔离 / 主 Agent 回合激活块（临时消息、不写历史）。
// 用法：node scripts/selftest-memory-integration.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const memPath = path.join(ROOT, 'electron/lib/memory-integration.js');
const orchPath = path.join(ROOT, 'electron/lib/orchestrator.js');
const bridge = require(memPath);
const buildTurnCuesProbe = bridge.buildTurnCues;
const orch = require(orchPath);
// 自测隔离：禁止真实模型调用。llm.getSettings() 在有本机 opencode 配置时会返回真实设置，
// 让 directTurn 真发网络请求（非确定性、且会真的触发工具/dispatch）。这里固定为 null，
// 只走到「本轮激活块计算 → 未配置模型提前返回」这一步。
const llmMod = require(path.join(ROOT, 'electron/lib/llm.js'));
llmMod.getSettings = () => null;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-mem-integ-t2-'));
// 成功/失败两条出口共用同一清理逻辑，避免成功路径残留临时目录。
function cleanupTmp() {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
let pass = 0;
function ok(name, cond, extra) {
  assert(cond, `FAIL: ${name}${extra ? ' | ' + extra : ''}`);
  pass += 1;
  console.log(`PASS  ${name}${extra ? ' | ' + extra : ''}`);
}
function countFrags(block) {
  return (String(block || '').match(/- 碎片：/g) || []).length;
}
function readFrag(conductorDir, fragId) {
  return JSON.parse(fs.readFileSync(path.join(conductorDir, 'memory', 'fragments', `${fragId}.json`), 'utf8'));
}

(async () => {
  const projAlpha = path.join(tmpRoot, 'proj', 'alpha');
  const projBeta = path.join(tmpRoot, 'proj', 'beta');
  fs.mkdirSync(projAlpha, { recursive: true });
  fs.mkdirSync(projBeta, { recursive: true });
  const CID = 'cond_t2';
  const condDir = path.join(tmpRoot, 'conductors', CID);
  fs.mkdirSync(condDir, { recursive: true });

  // ---------- 1. 纯函数 / 线索构建 ----------
  console.log('\n=== 1. 线索构建 / 开关 ===');
  ok('memoryEnabled 默认开启', bridge.memoryEnabled() === true);
  ok('memoryEnabled 可显式关闭', bridge.memoryEnabled({ enabled: false }) === false);
  const toks = bridge.tokenize('检查单模板改造 v2 fix-abc');
  ok('tokenize 中英文混合 + 过滤泛词', toks.includes('检查') === false && toks.includes('检查单模板改造') && toks.includes('fix-abc'), toks.slice(0, 6).join(','));
  const cues = bridge.buildTaskCues({ id: 'run_x', project: projAlpha, title: '检查单模板', prompt: '目标：检查单模板 只允许修改 目录' });
  ok('buildTaskCues 含 project/runId/标题关键词', cues.includes(projAlpha) && cues.includes('run_x') && cues.includes('检查单模板'), cues.slice(0, 4).join(','));
  ok('buildTaskCues 不含 prompt 泛词', !cues.includes('目标') && !cues.includes('目录'));
  const tcues = bridge.buildTurnCues('继续 run_abc123 的检查单模板');
  ok('buildTurnCues 提取 runId 与中文词', tcues.includes('run_abc123') && tcues.includes('检查单模板'), tcues.slice(0, 4).join(','));

  // ---------- 2. 相关性甄别：相关碎片注入 / 不相关 project 淘汰 ----------
  console.log('\n=== 2. 相关性甄别（project / title 关键词 / runId）===');
  const integ = new bridge.MemoryIntegration(condDir, CID);
  const runA = { id: 'run_a1', project: projAlpha, title: '检查单模板改造 v1', prompt: '目标：检查单模板改造\n只允许修改 comac-web 目录，禁止 git commit\n验收标准：三页原型一致' };
  const runB = { id: 'run_b1', project: projBeta, title: '报表导出任务', prompt: '目标：报表导出\n只允许修改 report 目录' };
  const runC = { id: 'run_c1', project: projAlpha, title: '检查单模板 v2', prompt: '目标：检查单模板二期，签核页签补充' };
  ok('recordTask A 建碎片', !!integ.recordTask(runA) && runA.fragmentId === 'frag_run_a1', runA.fragmentId);
  ok('recordTask B 建碎片', !!integ.recordTask(runB) && runB.fragmentId === 'frag_run_b1');
  ok('recordTask C 建碎片', !!integ.recordTask(runC) && runC.fragmentId === 'frag_run_c1');
  const blockFromC = integ.taskActivation(runC, { reason: 'dispatch' });
  console.log('--- C 任务激活块 ---\n' + blockFromC);
  ok('激活块头部正确', blockFromC.startsWith('[任务记忆激活]'));
  ok('同 project + 标题关键词的 A 碎片被注入', blockFromC.includes('frag_run_a1'));
  ok('不相关 project 的 B 碎片被淘汰', !blockFromC.includes('frag_run_b1'));
  ok('任务自身碎片不回灌', !blockFromC.includes('frag_run_c1'));
  ok('A 的约束事实进入激活块', blockFromC.includes('只允许修改 comac-web 目录'));

  // 纯内容词重叠（match=1.0）不得作为注入依据：只在“结果事实”里出现、不在标题/关键词/project/runId 的词
  const projDelta = path.join(tmpRoot, 'proj', 'delta');
  const projEps = path.join(tmpRoot, 'proj', 'epsilon');
  fs.mkdirSync(projDelta, { recursive: true });
  fs.mkdirSync(projEps, { recursive: true });
  const runDelta = { id: 'run_delta1', project: projDelta, title: '数据校对', prompt: '目标：数据校对' };
  ok('创建内容型任务', !!integ.recordTask(runDelta));
  integ._store().updateFragmentResult('run_delta1', { result: '产物清单：UniqueTokenZeta 文件已生成' });
  const runEps = { id: 'run_eps1', project: projEps, title: 'UniqueTokenZeta 复核', prompt: '目标：复核 UniqueTokenZeta' };
  integ.recordTask(runEps);
  const blockCt = integ.taskActivation(runEps, { reason: 'dispatch' });
  ok('仅内容重叠（match=1.0）不注入任何碎片', blockCt === '', JSON.stringify(blockCt));

  // ---------- 3. 3 碎片上限 + 字符预算 ----------
  console.log('\n=== 3. 最多 3 碎片 / ≤6000 字符预算 ===');
  const condDirCap = path.join(tmpRoot, 'conductors', 'cond_cap');
  const integCap = new bridge.MemoryIntegration(condDirCap, 'cond_cap');
  const projCap = path.join(tmpRoot, 'proj', 'cap');
  fs.mkdirSync(projCap, { recursive: true });
  for (let i = 1; i <= 4; i++) {
    integCap.recordTask({
      id: `run_cap${i}`,
      project: projCap,
      title: `预算测试-模板引擎 ${i}`,
      prompt: `目标：预算测试-模板引擎 第${i}版\n只允许修改 cap${i} 目录\n验收标准：${'验收要点'.repeat(10)}`,
    });
  }
  const probeCap = { id: 'run_cap_probe', project: projCap, title: '预算测试-模板引擎 汇总', prompt: '目标：预算测试-模板引擎 汇总' };
  integCap.recordTask(probeCap);
  const blockCap = integCap.taskActivation(probeCap, { reason: 'dispatch' });
  console.log('--- 上限测试激活块头部 ---\n' + blockCap.split('\n').slice(0, 4).join('\n'));
  ok('激活碎片数 ≥1 且 ≤3', countFrags(blockCap) >= 1 && countFrags(blockCap) <= 3, 'count=' + countFrags(blockCap));
  ok('激活块 ≤ 6000 字符', blockCap.length <= 6000, 'len=' + blockCap.length);

  const condDirSmall = path.join(tmpRoot, 'conductors', 'cond_small');
  const integSmall = new bridge.MemoryIntegration(condDirSmall, 'cond_small', { budgetChars: 700 });
  for (let i = 1; i <= 3; i++) {
    integSmall.recordTask({
      id: `run_small${i}`,
      project: projCap,
      title: `小预算-模板引擎 ${i}`,
      prompt: Array.from({ length: 6 }, (_, k) => `只允许修改 small${i}-${k} 目录 ${'很长的约束内容'.repeat(12)}`).join('\n'),
    });
  }
  const probeSmall = { id: 'run_small_probe', project: projCap, title: '小预算-模板引擎 汇总', prompt: '目标：小预算-模板引擎 汇总' };
  integSmall.recordTask(probeSmall);
  const blockSmall = integSmall.taskActivation(probeSmall, { reason: 'dispatch' });
  ok('小预算激活块非空且 ≤ 700 字符', blockSmall.length > 0 && blockSmall.length <= 700, 'len=' + blockSmall.length);

  // ---------- 4. 命中升级 + hits.jsonl 埋点 ----------
  console.log('\n=== 4. 命中升级 + hits.jsonl 埋点 ===');
  const condDirHit = path.join(tmpRoot, 'conductors', 'cond_hit');
  const integHit = new bridge.MemoryIntegration(condDirHit, 'cond_hit');
  const projHit = path.join(tmpRoot, 'proj', 'hit');
  fs.mkdirSync(projHit, { recursive: true });
  const runF = { id: 'run_f1', project: projHit, title: '模板引擎升级', prompt: '目标：模板引擎升级\n只允许改动 foo 目录' };
  integHit.recordTask(runF);
  const lv0 = readFrag(condDirHit, 'frag_run_f1').stats.level;
  ok('初始等级来自约束事实（L3）', lv0 === 3, 'level=' + lv0);
  const g1 = { id: 'run_g1', project: projHit, title: '模板引擎升级 复核', prompt: '目标：复核模板引擎升级' };
  integHit.recordTask(g1);
  const b1 = integHit.taskActivation(g1, { reason: 'dispatch' });
  ok('第 1 次命中生效', b1.includes('frag_run_f1'));
  const g2 = { id: 'run_g2', project: projHit, title: '模板引擎升级 再复核', prompt: '目标：再复核模板引擎升级' };
  integHit.recordTask(g2);
  const b2 = integHit.taskActivation(g2, { reason: 'dispatch' });
  ok('第 2 次命中生效', b2.includes('frag_run_f1'));
  const fragF = readFrag(condDirHit, 'frag_run_f1');
  ok('命中计数累计到 2', fragF.stats.hitCount === 2, 'hitCount=' + fragF.stats.hitCount);
  ok('命中达阈值(2) → 等级 +1', fragF.stats.level === lv0 + 1, `level=${fragF.stats.level}`);
  const hitsLines = fs.readFileSync(path.join(condDirHit, 'memory', 'hits.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const actLines = hitsLines.filter((h) => h.type === 'activate' && h.fragmentId === 'frag_run_f1');
  const retLines = hitsLines.filter((h) => h.type === 'retrieve');
  ok('hits.jsonl 记录 activate 埋点', actLines.length >= 2, 'activate=' + actLines.length);
  ok('hits.jsonl 记录 retrieve 埋点', retLines.length >= 2, 'retrieve=' + retLines.length);
  ok('hits 埋点带 conductorId（隔离）', actLines.every((h) => h.conductorId === 'cond_hit'));

  // ---------- 5. orchestrator 接入：dispatch 建碎片 + 甄别注入 + 失败/中断占位 ----------
  console.log('\n=== 5. orchestrator 接入（dispatch / onRunFinished）===');
  const logsTmp = path.join(tmpRoot, 'logs');
  fs.mkdirSync(logsTmp, { recursive: true });
  const conductor = { id: CID, name: 't2', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
  orch.logsDir = logsTmp;
  orch.conductorsDir = path.join(tmpRoot, 'conductors');
  orch.conductors = new Map([[CID, conductor]]);
  orch.conductorId = CID;
  orch.runs = new Map();
  orch.memory = bridge.createManager();
  orch.persist = () => {};
  orch.scheduleChecker = () => {};
  orch.stopChecker = () => {};
  orch.routeCallback = async () => ({ ok: true }); // 自测不唤醒主 Agent 模型
  orch.subagentTurn = async (run) => { run.status = 'running'; }; // 不调真实模型

  const runD = await orch.dispatch({
    project: projAlpha,
    tool: 'direct',
    title: '检查单模板改造 v3',
    prompt: '目标：检查单模板改造 v3\n只允许修改 comac-web 目录\n验收标准：三页原型一致',
    conductorId: CID,
  });
  const liveD = orch.runs.get(runD.id);
  ok('dispatch 仍返回 run（协议不变）', !!liveD && String(runD.id).startsWith('run_'));
  ok('dispatch 建了碎片并挂到 run', liveD.fragmentId === `frag_${runD.id}` && liveD.fragmentTaskId === runD.id, String(liveD.fragmentId));
  ok('碎片落盘在 <conductorDir>/memory/fragments', fs.existsSync(path.join(condDir, 'memory', 'fragments', `frag_${runD.id}.json`)));
  ok('execPrompt 注入相关激活块（alpha + 标题关键词）', /\[任务记忆激活\]/.test(liveD.execPrompt) && liveD.execPrompt.includes('frag_run_a1'));
  ok('execPrompt 未注入不相关 project 的碎片', !liveD.execPrompt.includes('frag_run_b1'));
  ok('execPrompt 仍以原 prompt 开头（既有语义不变）', liveD.execPrompt.startsWith(liveD.prompt));

  liveD.status = 'done';
  liveD.result = '已完成：改写了 3 个 vue 文件';
  liveD.endedAt = Date.now();
  orch.onRunFinished(liveD);
  ok('result 文件落盘（既有行为不变）', fs.readFileSync(orch.resultFilePath(liveD.id), 'utf8') === liveD.result);
  const fragD = readFrag(condDir, `frag_${liveD.id}`);
  ok('done 结果写回碎片 facts', (fragD.facts || []).some((f) => /已完成：改写了 3 个 vue 文件/.test(f.text)));
  ok('done 后碎片统计/摘要更新', fragD.stats.updatedAt >= fragD.stats.createdAt && fragD.facts.length >= 2 && !!fragD.summary, 'facts=' + fragD.facts.length);

  // 失败路径（error + 空输出）→ result 占位 + 碎片错误事实
  const runErr = await orch.dispatch({ project: projBeta, tool: 'direct', title: '报表导出任务 v2', prompt: '目标：报表导出\n只允许修改 report 目录', conductorId: CID });
  const liveErr = orch.runs.get(runErr.id);
  ok('beta 任务注入 beta 相关碎片、排除 alpha 碎片', liveErr.execPrompt.includes('frag_run_b1') && !liveErr.execPrompt.includes('frag_run_a1'));
  liveErr.status = 'error';
  liveErr.error = 'fetch failed';
  liveErr.result = '';
  liveErr.endedAt = Date.now();
  orch.onRunFinished(liveErr);
  const errFile = fs.readFileSync(orch.resultFilePath(liveErr.id), 'utf8');
  ok('error 空输出仍写 result 占位（既有行为）', errFile.startsWith('【空结果占位】'), errFile.slice(0, 40));
  const fragErr = readFrag(condDir, `frag_${liveErr.id}`);
  ok('error 路径碎片写入错误事实占位', (fragErr.facts || []).some((f) => /\[error\] fetch failed/.test(f.text)));

  // 中断路径（aborted + 空输出）
  const runAb = await orch.dispatch({ project: projAlpha, tool: 'direct', title: '检查单模板改造 v4', prompt: '目标：检查单模板改造 v4', conductorId: CID });
  const liveAb = orch.runs.get(runAb.id);
  liveAb.status = 'aborted';
  liveAb.result = '';
  liveAb.endedAt = Date.now();
  orch.onRunFinished(liveAb);
  const abFile = fs.readFileSync(orch.resultFilePath(liveAb.id), 'utf8');
  ok('aborted 空输出仍写 result 占位（既有行为）', abFile.startsWith('【空结果占位】'));
  const fragAb = readFrag(condDir, `frag_${liveAb.id}`);
  ok('aborted 路径碎片写入中断占位事实', (fragAb.facts || []).some((f) => /aborted/.test(f.text)));

  // 续跑/回调唤醒：不重复建碎片，只挂靠
  const runResume = await orch.dispatch({
    project: projAlpha,
    tool: 'direct',
    title: '检查单模板改造 v3 续跑',
    prompt: '继续：检查单模板改造 v3，补充单测',
    conductorId: CID,
    source: 'callback',
    parentId: liveD.id,
  });
  const liveResume = orch.runs.get(runResume.id);
  ok('续跑不新建碎片，挂靠原碎片', liveResume.fragmentId === liveD.fragmentId, String(liveResume.fragmentId));
  ok('续跑无新碎片文件', !fs.existsSync(path.join(condDir, 'memory', 'fragments', `frag_${runResume.id}.json`)));
  ok('唤醒 prompt 注入原任务碎片上下文', /\[任务记忆激活\]/.test(liveResume.execPrompt) && liveResume.execPrompt.includes(`frag_${liveD.id}`));

  // ---------- 6. 隔离：只写当前 conductorDir ----------
  console.log('\n=== 6. conductor 隔离 ===');
  const idx = JSON.parse(fs.readFileSync(path.join(condDir, 'memory', 'index.json'), 'utf8'));
  const fragsInIdx = Object.values(idx.byTaskId || {});
  ok('index.json 仅含本 conductor 碎片', fragsInIdx.length > 0 && fragsInIdx.every((f) => fs.existsSync(path.join(condDir, 'memory', 'fragments', `${f}.json`))), 'n=' + fragsInIdx.length);
  ok('碎片文件 conductorId 一致', fragD.conductorId === CID && fragErr.conductorId === CID);
  ok('未跨目录写入其他 conductor', !fs.existsSync(path.join(tmpRoot, 'conductors', 'cond_cap', 'memory', 'fragments', 'frag_run_a1.json')));
  const integSrc = fs.readFileSync(memPath, 'utf8');
  ok('接入模块不硬编码 ~/.cockpit（无 os.homedir）', !integSrc.includes('os.homedir') && !integSrc.includes('path.join(os'));

  // ---------- 7. MemoryStore 抛错 → 降级不中断派发 ----------
  console.log('\n=== 7. 降级：MemoryStore 抛错不阻塞派发/回调 ===');
  const badMgr = bridge.createManager({
    storeFactory: () => {
      throw new Error('模拟 MemoryStore 构造崩溃');
    },
  });
  const badDir = path.join(tmpRoot, 'conductors', 'cond_bad');
  fs.mkdirSync(badDir, { recursive: true });
  const integBad = badMgr.forConductor(badDir, 'cond_bad');
  const badRun = { id: 'run_bad1', project: projAlpha, title: '检查单模板', prompt: '目标：坏存储' };
  ok('构造崩溃 → recordTask 返回 null 不抛', integBad.recordTask(badRun) === null);
  ok('构造崩溃 → taskActivation 返回空块', integBad.taskActivation(badRun) === '');
  ok('构造崩溃 → recordRunResult 返回 null', integBad.recordRunResult({ ...badRun, status: 'error', error: 'x' }) === null);
  ok('降级错误写入 memory-error.log', fs.existsSync(path.join(badDir, 'memory-error.log')));

  const fileDir = path.join(tmpRoot, 'conductors', 'cond_file');
  fs.mkdirSync(fileDir, { recursive: true });
  fs.writeFileSync(path.join(fileDir, 'memory'), 'not a dir', 'utf8'); // <conductorDir>/memory 被普通文件占用
  const integFile = new bridge.MemoryIntegration(fileDir, 'cond_file');
  const fRun = { id: 'run_file1', project: projAlpha, title: '检查单模板', prompt: '目标：不可写目录' };
  ok('目录不可写 → recordTask 返回 null 不抛', integFile.recordTask(fRun) === null);

  orch.memory = bridge.createManager({
    storeFactory: () => {
      throw new Error('模拟 MemoryStore 崩溃');
    },
  });
  const runDeg = await orch.dispatch({ project: projAlpha, tool: 'direct', title: '检查单模板降级派发', prompt: '目标：降级派发测试', conductorId: CID });
  const liveDeg = orch.runs.get(runDeg.id);
  ok('MemoryStore 抛错时派发仍成功', !!liveDeg && String(runDeg.id).startsWith('run_'));
  ok('降级时不注入激活块且 prompt 完整', !/\[任务记忆激活\]/.test(liveDeg.execPrompt) && liveDeg.execPrompt.startsWith(liveDeg.prompt));
  liveDeg.status = 'error';
  liveDeg.error = 'boom';
  liveDeg.result = '';
  liveDeg.endedAt = Date.now();
  orch.onRunFinished(liveDeg);
  ok('降级时 error 结果占位照常落盘', fs.readFileSync(orch.resultFilePath(liveDeg.id), 'utf8').startsWith('【空结果占位】'));

  // ---------- 8. 主 Agent 回合激活块（临时消息、不写历史）----------
  console.log('\n=== 8. 主 Agent 回合激活（buildModelContext 临时消息）===');
  orch.memory = bridge.createManager(); // 恢复真实存储
  const integTurn = orch.memoryFor(CID);
  ok('orchestrator 能按 conductorId 取到接入层', !!integTurn && integTurn.conductorDir === condDir);
  const hitTurn = integTurn.turnActivation(conductor, '继续 检查单模板 那个任务');
  ok('用户消息命中相关碎片', !!hitTurn && hitTurn.includes(liveD.fragmentId), hitTurn.slice(0, 80));
  ok('命中块不含不相关 project 碎片', !hitTurn.includes('frag_run_b1'));
  const noTurn = integTurn.turnActivation(conductor, '你好');
  ok('无关消息不注入任何碎片', noTurn === '', JSON.stringify(noTurn));
  conductor.messages = [
    { role: 'user', content: '早先的问题' },
    { role: 'assistant', content: '早先的回答' },
    { role: 'user', content: '现在的问题' },
  ];
  const before = conductor.messages.length;
  const ctx = orch.buildModelContext(conductor, hitTurn);
  const actIdx = ctx.findIndex((m) => m && typeof m.content === 'string' && m.content.startsWith('[任务记忆激活]'));
  ok('buildModelContext 注入激活块', actIdx > 0);
  ok('激活块位于最新 user 消息之前', actIdx === ctx.length - 2 && ctx[ctx.length - 1].content === '现在的问题', `actIdx=${actIdx} len=${ctx.length}`);
  ok('激活块 ≤ 6000 字符', ctx[actIdx].content.length <= 6000, 'len=' + ctx[actIdx].content.length);
  ok('激活块不写入历史 messages', conductor.messages.length === before && conductor.messages.every((m) => !String(m.content).includes('[任务记忆激活]')));
  const ctxNo = orch.buildModelContext(conductor, '');
  ok('无激活块时上下文与原行为一致', ctxNo.length === before + 1 && !JSON.stringify(ctxNo).includes('[任务记忆激活]'));

  // ---------- 9. T2-fix：一次回调只让目标碎片命中 +1（不重复计）；真实用户消息仍正常 +1 ----------
  console.log('\n=== 9. T2-fix 回调去重（一次回调 hitCount 恰 +1）===');
  orch.routeCallback = Object.getPrototypeOf(orch).routeCallback; // 恢复真实回调链路（前面为隔离而 stub）
  const fragPath = path.join(condDir, 'memory', 'fragments', `${liveD.fragmentId}.json`);
  const hitsPath = path.join(condDir, 'memory', 'hits.jsonl');
  const actLinesOf = (fragId) =>
    fs.readFileSync(hitsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      .filter((h) => h.type === 'activate' && h.fragmentId === fragId);
  const hitCountOf = (fragId) => JSON.parse(fs.readFileSync(path.join(condDir, 'memory', 'fragments', `${fragId}.json`), 'utf8')).stats.hitCount;

  const cbRun = {
    id: 'run_cb_target',
    project: projAlpha,
    title: '检查单模板改造 v3',
    prompt: '检查单模板改造 v3',
    conductorId: CID,
    fragmentId: liveD.fragmentId,
    fragmentTaskId: liveD.fragmentTaskId,
    endedAt: Date.now(),
  };
  const h0 = hitCountOf(liveD.fragmentId);
  const a0 = actLinesOf(liveD.fragmentId).length;
  await orch.routeCallback(
    cbRun,
    'conductor',
    `[子Agent完成] run=${cbRun.id}｜标题=检查单模板改造 v3｜状态=done\n结果摘要：\n检查单模板改造 v3 已完成`,
    { kind: 'complete' },
  );
  if (conductor.chain) await conductor.chain.catch(() => {});
  const h1 = hitCountOf(liveD.fragmentId);
  const acts = actLinesOf(liveD.fragmentId);
  ok('一次回调目标碎片 hitCount 恰 +1（不再 +2）', h1 - h0 === 1, `before=${h0} after=${h1} acts=${acts.map((a) => a.turnId + '/' + a.reason).join(',')}`);
  ok('一次回调只产生 1 条 activate 埋点', acts.length - a0 === 1, `before=${a0} after=${acts.length}`);
  ok('该 activate 来自回调激活（turnId=cb:…）', String(acts[acts.length - 1].turnId).startsWith('cb:'), String(acts[acts.length - 1].turnId));
  ok('回调消息中的 run=<id> 不再参与 turn 线索检索', buildTurnCuesProbe('\\[子Agent完成\\] run=run_cb_target｜标题=x').every((c) => !/^run_cb_target$/.test(c)), buildTurnCuesProbe('[子Agent完成] run=run_cb_target｜标题=x').slice(0, 4).join(','));

  // 真实用户新消息（非回调）仍能激活并计数 +1
  const integTurn2 = orch.memoryFor(CID);
  const h2 = hitCountOf(liveD.fragmentId);
  const userBlock = integTurn2.turnActivation(conductor, '继续 检查单模板 那个任务');
  const h3 = hitCountOf(liveD.fragmentId);
  ok('真实用户新消息仍能激活并 +1（功能未改没）', !!userBlock && h3 - h2 === 1, `before=${h2} after=${h3}`);
  ok('该 activate 来自 turn 线索（turnId=turn:…）', String(actLinesOf(liveD.fragmentId).slice(-1)[0].turnId).startsWith('turn:'), String(actLinesOf(liveD.fragmentId).slice(-1)[0].turnId));

  // ---------- 10. 端到端：折叠旧回合 → 回调命中 → buildModelContext 出现原约束/决策 ----------
  console.log('\n=== 10. 端到端：折叠→回调→上下文出现原约束/决策 ===');
  const cidFold = 'cond_fold_e2e';
  const foldDir = path.join(tmpRoot, 'conductors', cidFold);
  fs.mkdirSync(foldDir, { recursive: true });
  const conductorFold = { id: cidFold, name: 'fold', messages: [], memory: { schema: 2, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
  orch.conductors.set(cidFold, conductorFold);
  orch.memoryFor(cidFold).recordTask({ id: 'run_fold_1', project: projAlpha, title: '折叠端到端 v1', prompt: '目标：折叠端到端 v1\n只允许修改 comac-web 目录\n决策：保留旧接口兼容层' });
  // 旧回合（含原约束）使整体模型视图超 32000 字符、最近一轮仍在预算内 → 旧回合被折叠进长期记忆
  conductorFold.messages = [
    { role: 'user', content: '旧回合约束：只允许修改 legacy-pay 目录，禁止改公共层' },
    { role: 'assistant', content: '已确认旧回合约束。' + '乙'.repeat(8000) },
    { role: 'user', content: '第二轮问题：继续推进' },
    { role: 'assistant', content: '第二轮回答。' + '丙'.repeat(8000) },
    { role: 'user', content: '当前回合：' + '甲'.repeat(34000) },
  ];
  const ctxFold = orch.buildModelContext(conductorFold, '');
  const sysFold = String((ctxFold[0] && ctxFold[0].content) || '');
  ok('折叠：旧回合被折进长期记忆（folded>0 且 entries 非空）', Number(conductorFold.memory.folded) > 0 && (conductorFold.memory.entries || []).length > 0, `folded=${conductorFold.memory.folded} entries=${(conductorFold.memory.entries || []).length}`);
  ok('折叠：system 长期记忆段出现原约束文本（且不含碎片约束——后者只能来自回调激活块）', /长期记忆/.test(sysFold) && sysFold.includes('legacy-pay') && !sysFold.includes('只允许修改 comac-web 目录'));
  ok('折叠：原约束已不在近景消息（确被折叠，非原文残留）', !JSON.stringify(ctxFold.slice(1)).includes('legacy-pay'));
  // 真实回调链路：routeCallback → 回调激活块 → directTurn → buildModelContext → 发给模型的消息
  const origGetSettings = llmMod.getSettings;
  const origStreamChat = llmMod.streamChat;
  let sentMsgs = null;
  llmMod.getSettings = () => ({ provider: 'mock', model: 'mock' });
  llmMod.streamChat = async (req) => { sentMsgs = req.messages; return { text: 'ok', toolCalls: [] }; };
  const foldHitBefore = readFrag(foldDir, 'frag_run_fold_1').stats.hitCount;
  try {
    await orch.routeCallback(
      { id: 'run_fold_1', project: projAlpha, title: '折叠端到端 v1', conductorId: cidFold, fragmentId: 'frag_run_fold_1', fragmentTaskId: 'run_fold_1', endedAt: Date.now() },
      'conductor',
      '[子Agent完成] run=run_fold_1｜标题=折叠端到端 v1｜状态=done\n结果摘要：\n折叠端到端 v1 已完成',
      { kind: 'complete' },
    );
    if (conductorFold.chain) await conductorFold.chain.catch(() => {});
  } finally {
    llmMod.getSettings = origGetSettings;
    llmMod.streamChat = origStreamChat;
  }
  const sentFlat = JSON.stringify(sentMsgs || []);
  const actFoldMsg = (sentMsgs || []).find((m) => m && typeof m.content === 'string' && m.content.startsWith('[任务记忆激活]'));
  ok('回调命中：目标碎片 hitCount 恰 +1', readFrag(foldDir, 'frag_run_fold_1').stats.hitCount - foldHitBefore === 1, `before=${foldHitBefore}`);
  ok('端到端：发给模型的上下文出现原约束（只允许修改 comac-web 目录）', sentFlat.includes('只允许修改 comac-web 目录'));
  ok('端到端：发给模型的上下文出现原决策（保留旧接口兼容层）', sentFlat.includes('保留旧接口兼容层'));
  ok('端到端：折叠的原约束也在请求内，且激活块 ≤6000 字符语义不变', sentFlat.includes('legacy-pay') && !!actFoldMsg && actFoldMsg.content.length <= 6000, actFoldMsg ? `actLen=${actFoldMsg.content.length}` : 'no-activation-block');

  console.log(`\n全部通过：${pass} 项断言 PASS，退出码 0`);
  cleanupTmp();
  process.exit(0);
})().catch((e) => {
  cleanupTmp();
  console.error('SELFTEST FAILED:', (e && e.stack) || e);
  process.exit(1);
});
