'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据、不发真实模型请求）：
// 改动 A —— 模型返回空响应（无文本 + 无工具调用 + 无推理）时自动重试：
//   有限次数（EMPTY_RESPONSE_MAX_RETRIES=2）+ 退避 + 每次记日志；重试仍空则明确报错（保留「可重试」语义）；
//   幂等：不重复执行已完成的工具调用、不重复追加对用户可见的回复；
//   生成预算被推理耗尽（finish_reason=length 且发送 max_tokens）时复用 llm.degradeMaxTokens 降级开关。
// 改动 B —— 只返回推理（无正文/无工具调用）也自动重试，并在重试请求中附加临时纠偏提示；
//   conductorBrief / 工具边界不再声明不存在的 bash/curl/read，并给出替代通道（list_runs/dispatch_subagent 只读任务等）。
// 用法：node scripts/selftest-empty-response-retry.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const orch = require(path.join(ROOT, 'electron/lib/orchestrator.js'));
const llmMod = require(path.join(ROOT, 'electron/lib/llm.js'));
const skillsMod = require(path.join(ROOT, 'electron/lib/skills.js'));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-empty-retry-'));
function cleanupTmp() {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
const { ok: harnessOk, summary } = require('./_harness');
function ok(name, cond, extra) {
  assert(cond, `FAIL: ${name}${extra ? ' | ' + extra : ''}`);
  harnessOk(name, cond, extra);
}

(async () => {
  const CID = 'cond_empty_retry';
  const logsTmp = path.join(tmpRoot, 'logs');
  const condRoot = path.join(tmpRoot, 'conductors');
  fs.mkdirSync(logsTmp, { recursive: true });
  fs.mkdirSync(condRoot, { recursive: true });

  orch.logsDir = logsTmp;
  orch.conductorsDir = condRoot;
  orch.runs = new Map();
  orch.memory = null;
  orch.activeTurns = new Map();
  orch.persist = () => {};
  orch.emitRun = () => {};
  orch.emit = () => {};
  orch.send = () => {};
  orch.scheduleChecker = () => {};
  orch.stopChecker = () => {};

  const conductor = { id: CID, name: 'A', messages: [], pendingImages: [], memory: null };
  orch.conductors = new Map([[CID, conductor]]);
  orch.conductorId = CID;

  const realGetSettings = llmMod.getSettings;
  const realStreamChat = llmMod.streamChat;
  const emptyResp = { text: '', reasoning: '', toolCalls: [], usage: null, finishReason: 'stop', endedBy: 'done', chunkCount: 0, eventCount: 1, parseErrors: 0, durationMs: 1 };

  // ---------- 0. 工具声明与替代通道（不再声明不存在的 bash/curl/read） ----------
  console.log('\n=== 0. conductorBrief 工具边界与替代通道 ===');
  {
    const brief = orch.conductorBrief(CID);
    ok('brief 不再声称用 bash curl 调总线', !/curl\s+-s|用 bash 的 curl|bash 的 curl/.test(brief), brief.slice(0, 200));
    ok('brief 不再声称有 bash/read 工具或权限放开', !/bash 工具的当前目录|权限已放开|bash\/read\/edit/.test(brief.replace(/没有 bash \/ curl \/ read \/ edit \/ grep \/ glob \/ webfetch/g, '')));
    ok('brief 明确只有编排工具、没有 bash/read', /没有 bash \/ curl \/ read/.test(brief) && /dispatch_subagent/.test(brief));
    ok('brief 给出本地检查的替代通道', /## 本地检查的替代方式/.test(brief) && /只读定位任务/.test(brief) && /list_runs/.test(brief) && /get_run_log/.test(brief));
    // 注入 Skills 后，末尾的工具边界覆盖 Skills 里的 bash/curl 说法
    skillsMod.init({ coreDir: path.join(ROOT, 'skills'), conductorSkillsDir: () => path.join(tmpRoot, 'no-skills'), send: () => {} });
    conductor.messages = [];
    const ctx = orch.buildModelContext(conductor, '');
    const sys = ctx[0].content;
    const tail = sys.slice(sys.lastIndexOf('## 工具边界'));
    ok('buildModelContext 在 Skills 之后追加工具边界覆盖', /## 技能|## Skills/.test(sys) && /## 工具边界/.test(sys) && /是给\*\*下级任务\*\*的/.test(tail) && /dispatch_subagent/.test(tail));
  }

  // ---------- 1. 一直空响应：重试 2 次后明确报错 ----------
  console.log('\n=== 1. 空响应自动重试（重试仍空 → 明确报错，不静默结束）===');
  {
    conductor.messages = [];
    llmMod.getSettings = () => ({ baseURL: 'http://127.0.0.1:1/v1', model: 'stub-empty', apiKey: '' });
    let streamCalls = 0;
    llmMod.streamChat = async () => {
      streamCalls += 1;
      return { ...emptyResp };
    };
    const events = [];
    const t0 = Date.now();
    await orch.directTurn(conductor, '帮我查一下', 'cn_empty_1', (p) => events.push(p));
    const elapsed = Date.now() - t0;
    ok('空响应自动重试 2 次 → 模型共请求 3 次（1 首次 + 2 重试）', streamCalls === 3, 'calls=' + streamCalls);
    ok('每次重试都有退避等待（1.5s + 3.0s ≈ 4.5s）', elapsed >= 4000, 'elapsed=' + elapsed + 'ms');
    const retryStatus = events.filter((e) => e.kind === 'status' && /自动重试/.test(String(e.text || '')));
    ok('每次重试都发出可见状态（含重试次数）', retryStatus.length === 2 && /1\/2/.test(retryStatus[0].text) && /2\/2/.test(retryStatus[1].text), JSON.stringify(retryStatus.map((e) => e.text)));
    const errs = events.filter((e) => e.kind === 'error');
    ok('重试仍空 → 明确报错（保留「可重试」语义）', errs.length === 1 && /空内容/.test(errs[0].error) && /可重试/.test(errs[0].error), errs[0] && errs[0].error);
    ok('收尾 done(code=1)（不静默成功）', events.some((e) => e.kind === 'done' && e.code === 1), JSON.stringify(events.filter((e) => e.kind === 'done')));
    ok('不写入任何对用户可见的回复（历史只剩本轮 user）', conductor.messages.length === 1 && conductor.messages[0].role === 'user', JSON.stringify(conductor.messages.map((m) => m.role)));
    const logText = fs.readFileSync(path.join(logsTmp, 'conductor-error.log'), 'utf8');
    ok('每次重试都记日志（EMPTY RESPONSE RETRY 1/2、2/2）', (logText.match(/EMPTY RESPONSE RETRY/g) || []).length === 2 && /EMPTY RESPONSE RETRY 2\/2/.test(logText));
    ok('最终报错也记日志且带重试次数 diag', /EMPTY RESPONSE:/.test(logText) && /"emptyRetries":2/.test(logText));
  }

  // ---------- 2. 空响应后重试成功：只追加 1 条回复 ----------
  console.log('\n=== 2. 空响应后重试成功（只追加一条可见回复）===');
  {
    conductor.messages = [];
    llmMod.getSettings = () => ({ baseURL: 'http://127.0.0.1:1/v1', model: 'stub-empty-then-ok', apiKey: '' });
    let streamCalls = 0;
    llmMod.streamChat = async () => {
      streamCalls += 1;
      if (streamCalls === 1) return { ...emptyResp };
      return { text: '这是重试后的正式回复', reasoning: '', toolCalls: [], usage: null, finishReason: 'stop', endedBy: 'done', chunkCount: 3, eventCount: 4, parseErrors: 0, durationMs: 1 };
    };
    const events = [];
    await orch.directTurn(conductor, '再试一次', 'cn_empty_2', (p) => events.push(p));
    ok('空响应 1 次 → 自动重试 1 次（共请求 2 次）', streamCalls === 2, 'calls=' + streamCalls);
    ok('重试成功：发出 done(code=0) 且无 error 事件', events.some((e) => e.kind === 'done' && e.code === 0) && !events.some((e) => e.kind === 'error'), JSON.stringify(events.filter((e) => e.kind === 'error')));
    const assistants = conductor.messages.filter((m) => m.role === 'assistant');
    ok('只追加 1 条 assistant 回复（不重复追加）', assistants.length === 1 && assistants[0].content === '这是重试后的正式回复', JSON.stringify(assistants));
    ok('历史顺序为 user → assistant', conductor.messages.length === 2 && conductor.messages[0].role === 'user' && conductor.messages[1].role === 'assistant');
  }

  // ---------- 3. 幂等：已执行的工具调用不因空响应重试被重放 ----------
  console.log('\n=== 3. 幂等：重试不重复执行已完成的工具调用 ===');
  {
    conductor.messages = [];
    llmMod.getSettings = () => ({ baseURL: 'http://127.0.0.1:1/v1', model: 'stub-tool-then-empty', apiKey: '' });
    let streamCalls = 0;
    llmMod.streamChat = async () => {
      streamCalls += 1;
      if (streamCalls === 1) {
        return {
          text: '',
          reasoning: '',
          toolCalls: [{ id: 'tc_1', name: 'stub_tool', arguments: '{}' }],
          usage: null,
          finishReason: 'tool_calls',
          endedBy: 'done',
          chunkCount: 2,
          eventCount: 3,
          parseErrors: 0,
          durationMs: 1,
        };
      }
      if (streamCalls === 2) return { ...emptyResp };
      return { text: '工具已执行，结论如下', reasoning: '', toolCalls: [], usage: null, finishReason: 'stop', endedBy: 'done', chunkCount: 3, eventCount: 4, parseErrors: 0, durationMs: 1 };
    };
    const realExecTool = orch.execTool;
    let toolCalls = 0;
    orch.execTool = async () => {
      toolCalls += 1;
      return { ok: true, data: 'tool-result' };
    };
    const events = [];
    await orch.directTurn(conductor, '调用工具', 'cn_empty_3', (p) => events.push(p));
    orch.execTool = realExecTool;
    ok('模型共请求 3 次（工具轮 + 空响应 + 重试）', streamCalls === 3, 'calls=' + streamCalls);
    ok('工具只执行 1 次（空响应重试不重放已完成工具调用）', toolCalls === 1, 'toolCalls=' + toolCalls);
    const roles = conductor.messages.map((m) => m.role);
    ok('历史结构正确：user → assistant(tool_calls) → tool → assistant', roles.join(',') === 'user,assistant,tool,assistant', roles.join(','));
    const assistantTexts = conductor.messages.filter((m) => m.role === 'assistant' && String(m.content || '').trim());
    ok('只追加 1 条可见 assistant 文本', assistantTexts.length === 1 && assistantTexts[0].content === '工具已执行，结论如下', JSON.stringify(assistantTexts.map((m) => m.content)));
    ok('重试成功收尾 done(code=0)、无 error 事件', events.some((e) => e.kind === 'done' && e.code === 0) && !events.some((e) => e.kind === 'error'));
  }

  // ---------- 4. 生成预算被耗尽（finish_reason=length + 正在发 max_tokens）→ 复用 max_tokens 降级开关 ----------
  console.log('\n=== 4. finish_reason=length 且启用 max_tokens：复用 llm.degradeMaxTokens 降级 ===');
  {
    conductor.messages = [];
    llmMod.getSettings = () => ({ baseURL: 'http://127.0.0.1:1/v1', model: 'stub-length', apiKey: '', sendMaxTokens: true, maxTokens: 512 });
    let streamCalls = 0;
    llmMod.streamChat = async () => {
      streamCalls += 1;
      return { ...emptyResp, finishReason: 'length' };
    };
    const realDegrade = llmMod.degradeMaxTokens;
    let degradeCalls = 0;
    let degradedOnce = false;
    llmMod.degradeMaxTokens = () => {
      degradeCalls += 1;
      if (degradedOnce) return false; // 与真实实现一致：本进程内一次性开关
      degradedOnce = true;
      return true;
    };
    const events = [];
    await orch.directTurn(conductor, '长任务', 'cn_empty_4', (p) => events.push(p));
    llmMod.degradeMaxTokens = realDegrade;
    ok('重试时调用既有的 llm.degradeMaxTokens（不新造第二套降级）', degradeCalls === 2, 'degradeCalls=' + degradeCalls);
    const retryStatuses = events.filter((e) => e.kind === 'status' && /自动重试/.test(String(e.text || '')));
    ok(
      '只有第一次重试说明已降级（一次性开关），第二次不再降级',
      /已降级为省略 max_tokens/.test(String(retryStatuses[0] && retryStatuses[0].text)) && !/已降级为省略 max_tokens/.test(String(retryStatuses[1] && retryStatuses[1].text)),
      JSON.stringify(retryStatuses.map((e) => e.text)),
    );
    const errs = events.filter((e) => e.kind === 'error');
    ok('重试仍空 → 报错文案按 finish_reason=length 给出截断原因', errs.length === 1 && /被截断（finish_reason=length）/.test(errs[0].error), errs[0] && errs[0].error);
    ok('模型共请求 3 次（1 首次 + 2 重试）', streamCalls === 3, 'calls=' + streamCalls);
  }

  // ---------- 5. 只返回推理内容（finish_reason=stop）也自动重试，重试仍失败走推理归因 ----------
  console.log('\n=== 5. 只返回推理内容也自动重试（附纠偏提示，仍失败走推理归因）===');
  {
    conductor.messages = [];
    llmMod.getSettings = () => ({ baseURL: 'http://127.0.0.1:1/v1', model: 'stub-reasoning', apiKey: '' });
    let streamCalls = 0;
    const seenMessages = [];
    llmMod.streamChat = async (o) => {
      streamCalls += 1;
      seenMessages.push((o.messages || []).slice());
      if (o && typeof o.onReasoning === 'function') o.onReasoning('我在思考…');
      return { text: '', reasoning: '我在思考…', toolCalls: [], usage: null, finishReason: 'stop', endedBy: 'done', chunkCount: 2, eventCount: 3, parseErrors: 0, durationMs: 1 };
    };
    const events = [];
    await orch.directTurn(conductor, '想一想', 'cn_empty_5', (p) => events.push(p));
    ok('只返回推理也自动重试 2 次 → 模型共请求 3 次（1 首次 + 2 重试）', streamCalls === 3, 'calls=' + streamCalls);
    ok('首次请求不附带纠偏提示', !seenMessages[0].some((m) => /\[系统纠偏\]/.test(String(m.content || ''))));
    ok(
      '重试请求附带临时纠偏提示（无 bash 等本地工具 + dispatch_subagent 替代通道）',
      seenMessages[1] && seenMessages[2] &&
        seenMessages[1].some((m) => /\[系统纠偏\]/.test(String(m.content || '')) && /bash/.test(String(m.content || '')) && /dispatch_subagent/.test(String(m.content || ''))) &&
        seenMessages[2].some((m) => /\[系统纠偏\]/.test(String(m.content || ''))),
    );
    ok('纠偏提示是请求内临时消息，不写入 history', conductor.messages.length === 1 && conductor.messages[0].role === 'user', JSON.stringify(conductor.messages.map((m) => m.role)));
    const retryStatus = events.filter((e) => e.kind === 'status' && /正在自动重试/.test(String(e.text || '')));
    ok('重试状态明确说明「只返回了推理内容」', retryStatus.length === 2 && retryStatus.every((e) => /只返回了推理内容/.test(String(e.text || ''))), JSON.stringify(retryStatus.map((e) => e.text)));
    const errs = events.filter((e) => e.kind === 'error');
    ok('重试仍只有推理 → 报错归因为「只返回了推理内容」', errs.length === 1 && /只返回了推理内容/.test(errs[0].error), errs[0] && errs[0].error);
    const logText = fs.readFileSync(path.join(logsTmp, 'conductor-error.log'), 'utf8');
    ok('重试日志记录 kind=reasoning_only', /EMPTY RESPONSE RETRY 1\/2: kind=reasoning_only/.test(logText) && /EMPTY RESPONSE RETRY 2\/2: kind=reasoning_only/.test(logText));
  }

  // ---------- 6. 只返回推理 1 次后重试成功：只追加 1 条回复 ----------
  console.log('\n=== 6. 只返回推理 1 次后重试成功 ===');
  {
    conductor.messages = [];
    llmMod.getSettings = () => ({ baseURL: 'http://127.0.0.1:1/v1', model: 'stub-reasoning-then-ok', apiKey: '' });
    let streamCalls = 0;
    llmMod.streamChat = async () => {
      streamCalls += 1;
      if (streamCalls === 1) return { text: '', reasoning: '我先想想…', toolCalls: [], usage: null, finishReason: 'stop', endedBy: 'done', chunkCount: 2, eventCount: 3, parseErrors: 0, durationMs: 1 };
      return { text: '这是纠偏重试后的正式回复', reasoning: '', toolCalls: [], usage: null, finishReason: 'stop', endedBy: 'done', chunkCount: 3, eventCount: 4, parseErrors: 0, durationMs: 1 };
    };
    const events = [];
    await orch.directTurn(conductor, '再想想', 'cn_empty_6', (p) => events.push(p));
    ok('只返回推理 1 次 → 自动重试 1 次（共请求 2 次）', streamCalls === 2, 'calls=' + streamCalls);
    ok('重试成功：发出 done(code=0) 且无 error 事件', events.some((e) => e.kind === 'done' && e.code === 0) && !events.some((e) => e.kind === 'error'));
    const assistants = conductor.messages.filter((m) => m.role === 'assistant');
    ok('只追加 1 条 assistant 回复', assistants.length === 1 && assistants[0].content === '这是纠偏重试后的正式回复', JSON.stringify(assistants));
  }

  llmMod.getSettings = realGetSettings;
  llmMod.streamChat = realStreamChat;
  console.log('\n全部通过：');
  summary();
})()
  .then(() => {
    cleanupTmp();
    process.exit(0);
  })
  .catch((e) => {
    cleanupTmp();
    console.error('FAILED:', e && e.stack ? e.stack : e);
    process.exit(1);
  });
