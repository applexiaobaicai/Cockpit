'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：
// 级联终止 M4-1 —— descendantRunIds / abortRunTree / abortConductorRuns /
//   回调复活闸门（routeCallback / flushPendingCallbacks / wakeTaskWithCallback）/
//   abort_run 工具向后兼容 / 总线 POST /cockpit/abort 隔离 / 单 run 中止回归 /
//   主 Agent 当前回合中止（abortConductorTurn：传 signal、不重试、不报错、幂等、清理）。
// 用法：node scripts/selftest-abort-cascade.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const orch = require(path.join(ROOT, 'electron/lib/orchestrator.js'));
// 自测隔离：禁止真实模型调用（本文件不走到模型，但杜绝误触）
const llmMod = require(path.join(ROOT, 'electron/lib/llm.js'));
llmMod.getSettings = () => null;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-abort-cascade-'));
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
function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

(async () => {
  const CID = 'cond_abort_a';
  const CID2 = 'cond_abort_b';
  const logsTmp = path.join(tmpRoot, 'logs');
  const condRoot = path.join(tmpRoot, 'conductors');
  const projTmp = path.join(tmpRoot, 'proj');
  fs.mkdirSync(logsTmp, { recursive: true });
  fs.mkdirSync(condRoot, { recursive: true });
  fs.mkdirSync(projTmp, { recursive: true });

  const conductor = { id: CID, name: 'A', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
  const conductor2 = { id: CID2, name: 'B', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };

  // 单例打桩（全在 tmp 目录内，不写仓库、不写 ~/.cockpit）
  orch.logsDir = logsTmp;
  orch.conductorsDir = condRoot;
  orch.conductors = new Map([
    [CID, conductor],
    [CID2, conductor2],
  ]);
  orch.conductorId = CID;
  orch.runs = new Map();
  orch.memory = null;
  orch.persist = () => {};
  orch.emitRun = () => {};
  orch.scheduleChecker = () => {};
  orch.stopChecker = () => {};
  let cbCalls = 0;
  const realRouteCallback = orch.routeCallback.bind(orch);
  orch.routeCallback = async () => {
    cbCalls += 1;
    return { ok: true };
  };

  function mkRun(id, over = {}) {
    return {
      id,
      title: 'T ' + id,
      project: projTmp,
      tool: 'direct',
      status: 'running',
      sessionId: null,
      pid: null,
      startedAt: Date.now(),
      endedAt: null,
      result: '',
      error: '',
      parentId: null,
      rootId: CID,
      conductorId: CID,
      depth: 0,
      callbackTargets: [],
      callbacks: [],
      prompt: '',
      ...over,
    };
  }
  function addRun(id, over) {
    const r = mkRun(id, over);
    orch.runs.set(id, r);
    return r;
  }

  // ---------- 1. descendantRunIds：按 parentId 收集 + 隔离 + 循环保护 ----------
  console.log('\n=== 1. descendantRunIds（收集 / 隔离 / 循环保护 / 深度上限）===');
  const A = addRun('run_A', { depth: 0 });
  const B = addRun('run_B', { parentId: 'run_A', depth: 1 });
  const C = addRun('run_C', { parentId: 'run_B', depth: 2 });
  const D = addRun('run_D', { parentId: 'run_A', depth: 1 });
  const F = addRun('run_F', { parentId: 'run_A', depth: 1, status: 'done' });
  const G = addRun('run_G', { parentId: 'run_B', depth: 2, status: 'error', error: 'boom' });
  const X = addRun('run_X', { parentId: 'run_A', depth: 1, conductorId: CID2, rootId: CID2 });

  const ids = orch.descendantRunIds('run_A').slice().sort();
  ok(
    'descendantRunIds 收集全部子孙（B/C/D 与已完成 F/error G）',
    JSON.stringify(ids) === JSON.stringify(['run_B', 'run_C', 'run_D', 'run_F', 'run_G']),
    JSON.stringify(ids),
  );
  ok('descendantRunIds 不含自身', !ids.includes('run_A'));
  ok('隔离安全闸：跨主 Agent 的 run（同 parentId）不被收集', !ids.includes('run_X'));
  ok('descendantRunIds 未知 id 返回空', orch.descendantRunIds('run_nope').length === 0);

  addRun('run_S', { parentId: 'run_S', depth: 0 }); // 自指
  addRun('run_P1', { parentId: 'run_P2', depth: 0 });
  addRun('run_P2', { parentId: 'run_P1', depth: 1 });
  ok('自指 parentId 不死循环且不返回自身', orch.descendantRunIds('run_S').length === 0);
  const pp = orch.descendantRunIds('run_P1');
  ok('互相指向的 parentId 只收集一次（visited Set 保护）', pp.length === 1 && pp[0] === 'run_P2', JSON.stringify(pp));

  // 深度上限保护：40 层链 → 最多收 32 层
  let prev = null;
  for (let i = 0; i < 40; i += 1) {
    const id = 'run_ch' + i;
    addRun(id, { parentId: prev, depth: i });
    prev = id;
  }
  const chain = orch.descendantRunIds('run_ch0');
  ok('深度上限保护：40 层链最多收集 32 层', chain.length === 32, 'len=' + chain.length);

  // ---------- 2. abortRunTree：级联中止 + 不误杀 + 不复活 ----------
  console.log('\n=== 2. abortRunTree（级联 / 不误杀 / 无回调复活 / 日志留痕）===');
  A.callbacks = [
    { id: 'cb_pending', from: 'run_G', target: 'run_A', kind: 'callback', text: '排队中的回调', ts: Date.now(), woken: false },
  ];
  cbCalls = 0;
  const sizeBefore = orch.runs.size;
  const res = await orch.abortRunTree('run_A');
  ok('abortRunTree 返回 ok', res.ok === true && res.root === 'run_A', JSON.stringify(res).slice(0, 200));
  ok(
    '父 + 子 + 孙全部 status=aborted（A/B/C/D）',
    A.status === 'aborted' && B.status === 'aborted' && C.status === 'aborted' && D.status === 'aborted',
    [A.status, B.status, C.status, D.status].join(','),
  );
  ok(
    'aborted 列表 = 4 个运行中的（A/B/C/D），不含已完成',
    res.aborted.slice().sort().join(',') === 'run_A,run_B,run_C,run_D',
    res.aborted.join(','),
  );
  ok('已完成 done 子孙不被改写', F.status === 'done' && res.skipped.some((s) => s.id === 'run_F' && s.status === 'done'));
  ok('已 error 子孙不被改写', G.status === 'error' && res.skipped.some((s) => s.id === 'run_G' && s.status === 'error'));
  ok('跨主 Agent 的 run 未被触及', X.status === 'running');
  ok('子孙不回调（routeCallback 仅被根调用 1 次）', cbCalls === 1, 'calls=' + cbCalls);
  ok('runs.size 不增加（未唤醒出新 run）', orch.runs.size === sizeBefore, orch.runs.size + ' vs ' + sizeBefore);
  ok(
    'pending 回调被标记 woken=true 且写明未投递',
    A.callbacks.every((e) => e.woken === true) && A.callbacks[0].error === '目标任务已中止，回调未投递',
    String(A.callbacks[0].error),
  );
  const logA = fs.readFileSync(path.join(logsTmp, 'run_A.log'), 'utf8');
  const logB = fs.readFileSync(path.join(logsTmp, 'run_B.log'), 'utf8');
  ok('日志留痕：根 run 含 [abort] 运行被中止', logA.includes('[abort] 运行被中止'), logA.trim().split('\n')[0]);
  ok('日志留痕：子孙含「级联自 run_A」', logB.includes('级联自 run_A'));
  ok('日志留痕：子孙跳过完成回调', logB.includes('跳过完成回调'));
  ok(
    '已完成子孙 F 不产生 abort 日志（未动它）',
    !fs.existsSync(path.join(logsTmp, 'run_F.log')) || !fs.readFileSync(path.join(logsTmp, 'run_F.log'), 'utf8').includes('[abort]'),
  );
  await new Promise((r) => setTimeout(r, 150));
  ok('等待 150ms 后 runs.size 仍不变（无延迟复活）', orch.runs.size === sizeBefore);

  // ---------- 3. 回调复活闸门：routeCallback / wakeTaskWithCallback ----------
  console.log('\n=== 3. 回调复活闸门 ===');
  orch.routeCallback = realRouteCallback;
  const before3 = orch.runs.size;
  const rc = await orch.routeCallback(F, 'run_A', '我来把 A 唤醒');
  ok('routeCallback 对已中止目标返回丢弃', rc.ok === false && rc.error === '目标任务已中止，回调丢弃', JSON.stringify(rc));
  ok('丢弃回调后不产生新 run', orch.runs.size === before3);
  const rc2 = await orch.routeCallback(F, 'run_B', '回调一个已中止的子孙');
  ok('已中止的子孙同样被闸门挡住', rc2.ok === false && rc2.error === '目标任务已中止，回调丢弃', JSON.stringify(rc2));
  let wokeErr = '';
  try {
    await orch.wakeTaskWithCallback(A, [{ from: 'run_F', text: 'x' }]);
  } catch (e) {
    wokeErr = String(e.message || e);
  }
  ok('wakeTaskWithCallback 拒绝唤醒已中止任务', wokeErr === '目标任务已中止，不再唤醒', wokeErr);

  // ---------- 4. flushPendingCallbacks 不再投递已中止 run 的 pending ----------
  console.log('\n=== 4. flushPendingCallbacks（已中止不投递）===');
  A.callbacks.push({ id: 'cb_late', from: 'run_F', target: 'run_A', kind: 'callback', text: '迟到回调', ts: Date.now(), woken: false });
  orch.flushPendingCallbacks(A);
  const last = A.callbacks[A.callbacks.length - 1];
  ok('flushPendingCallbacks 把已中止 run 的 pending 标为未投递', last.woken === true && last.error === '目标任务已中止，回调未投递', String(last.error));
  ok('flushPendingCallbacks 对已中止 run 不触发唤醒（runs.size 不变）', orch.runs.size === before3);

  // ---------- 5. 单 run 中止回归（既有语义不变） ----------
  console.log('\n=== 5. 单 run 中止回归（abortRun 既有语义不变）===');
  orch.routeCallback = async () => {
    cbCalls += 1;
    return { ok: true };
  };
  const R1 = addRun('run_R1', { depth: 0 });
  const R2 = addRun('run_R2', { parentId: 'run_R1', depth: 1 });
  cbCalls = 0;
  const single = await orch.abortRun('run_R1');
  ok('abortRun 返回 true（既有返回值不变）', single === true);
  ok('abortRun 不级联：子 run 仍 running', R1.status === 'aborted' && R2.status === 'running');
  ok('abortRun 不传 reason 时不写 run.error（既有字段语义不变）', R1.error === '', String(R1.error));
  ok('abortRun 对已完成 run 返回 false 且不改写', (await orch.abortRun('run_F')) === false && F.status === 'done');
  ok('abortRun 对已中止 run 返回 false', (await orch.abortRun('run_R1')) === false);
  ok('单 run 中止仍走既有完成回调（routeCallback 调用 1 次）', cbCalls === 1, 'calls=' + cbCalls);

  // ---------- 6. abortConductorRuns（独立入口，静默中止） ----------
  console.log('\n=== 6. abortConductorRuns（整主 Agent，静默）===');
  orch.runs = new Map();
  const CM1 = addRun('run_CM1', { depth: 0 });
  const CM2 = addRun('run_CM2', { parentId: 'run_CM1', depth: 1 });
  const CM3 = addRun('run_CM3', { depth: 0, status: 'done' });
  const CM4 = addRun('run_CM4', { depth: 0, status: 'aborted' });
  const CN1 = addRun('run_CN1', { conductorId: CID2, rootId: CID2 });
  cbCalls = 0;
  const cr = await orch.abortConductorRuns(CID);
  ok('abortConductorRuns 中止本主 Agent 全部运行中 run', cr.ok === true && cr.count === 2 && cr.aborted.slice().sort().join(',') === 'run_CM1,run_CM2', JSON.stringify(cr));
  ok('abortConductorRuns 后状态全为 aborted', CM1.status === 'aborted' && CM2.status === 'aborted');
  ok('abortConductorRuns 不动 done / aborted', CM3.status === 'done' && CM4.status === 'aborted');
  ok('abortConductorRuns 不跨主 Agent（CID2 的 run 仍 running）', CN1.status === 'running');
  ok('abortConductorRuns 为静默中止（不回调主 Agent）', cbCalls === 0, 'calls=' + cbCalls);
  ok('abortConductorRuns 缺 conductorId 返回错误', (await orch.abortConductorRuns('')).ok === false);

  // ---------- 7. abort_run 工具向后兼容（默认不级联） ----------
  console.log('\n=== 7. abort_run 工具（默认不级联 / cascade=true 级联 / 隔离）===');
  orch.runs = new Map();
  const T1 = addRun('run_T1', { depth: 0 });
  const T2 = addRun('run_T2', { parentId: 'run_T1', depth: 1 });
  const T3 = addRun('run_T3', { conductorId: CID2, rootId: CID2, depth: 0 });
  const T6 = addRun('run_T6', { conductorId: CID2, rootId: CID2, parentId: 'run_T3', depth: 1 });
  const r1 = await orch.execTool('abort_run', { id: 'run_T1' }, conductor);
  ok('abort_run 不传 cascade：行为不变（只中止单个 run）', r1.aborted === true && T1.status === 'aborted' && T2.status === 'running', JSON.stringify(r1));
  const rIso = await orch.execTool('abort_run', { id: 'run_T3' }, conductor);
  ok('abort_run 跨主 Agent 被隔离拒绝', rIso.error === '该运行属于其他工作，已隔离，无法中止' && T3.status === 'running', JSON.stringify(rIso));
  const rIso2 = await orch.execTool('abort_run', { id: 'run_T3', cascade: true }, conductor);
  ok('abort_run cascade=true 跨主 Agent 仍被隔离', !!rIso2.error && T3.status === 'running' && T6.status === 'running');
  const T4 = addRun('run_T4', { depth: 0 });
  const T5 = addRun('run_T5', { parentId: 'run_T4', depth: 1 });
  const T7 = addRun('run_T7', { conductorId: CID2, rootId: CID2, parentId: 'run_T4', depth: 1 });
  const r2 = await orch.execTool('abort_run', { id: 'run_T4', cascade: true }, conductor);
  ok(
    'abort_run cascade=true 级联中止整棵子树',
    r2.ok === true && r2.aborted.slice().sort().join(',') === 'run_T4,run_T5' && T5.status === 'aborted',
    JSON.stringify(r2.aborted),
  );
  ok('级联中止不越权：挂在同 parentId 下的其他主 Agent run 不被中止', T7.status === 'running');

  // ---------- 8. 总线 POST /cockpit/abort（隔离 + 级联） ----------
  console.log('\n=== 8. 总线 POST /cockpit/abort ===');
  orch.runs = new Map();
  const H1 = addRun('run_H1', { depth: 0 });
  const H2 = addRun('run_H2', { parentId: 'run_H1', depth: 1 });
  const H3 = addRun('run_H3', { conductorId: CID2, rootId: CID2, depth: 0 });
  const TOKEN_A = 'tok_abort_a';
  const TOKEN_B = 'tok_abort_b';
  orch.busTokenToConductor = new Map([
    [TOKEN_A, CID],
    [TOKEN_B, CID2],
  ]);
  const srv = http.createServer((req, res) => orch.onBusRequest(req, res));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const post = (p, body) =>
    new Promise((resolve, reject) => {
      const data = JSON.stringify(body || {});
      const req = http.request(
        { host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
        (resx) => {
          let buf = '';
          resx.on('data', (c) => (buf += c));
          resx.on('end', () => resolve({ status: resx.statusCode, body: safeParse(buf) }));
        },
      );
      req.on('error', reject);
      req.end(data);
    });
  const noTok = await post('/cockpit/abort', { id: 'run_H1' });
  ok('无 token → 401', noTok.status === 401, String(noTok.status));
  const noId = await post(`/cockpit/abort?token=${TOKEN_A}`, {});
  ok('缺 id → 400', noId.status === 400 && noId.body.ok === false, JSON.stringify(noId.body));
  const cross = await post(`/cockpit/abort?token=${TOKEN_A}`, { id: 'run_H3' });
  ok('跨主 Agent 中止 → 403 已隔离', cross.status === 403 && /已隔离/.test(cross.body.error) && H3.status === 'running', JSON.stringify(cross.body));
  const okRes = await post(`/cockpit/abort?token=${TOKEN_A}`, { id: 'run_H1' });
  ok(
    'POST /cockpit/abort 默认级联子树 → 200 且 H1/H2 均 aborted',
    okRes.status === 200 && okRes.body.ok === true && H1.status === 'aborted' && H2.status === 'aborted',
    JSON.stringify(okRes.body.aborted || []),
  );
  const H4 = addRun('run_H4', { depth: 0 });
  const H5 = addRun('run_H5', { parentId: 'run_H4', depth: 1 });
  const singleHttp = await post(`/cockpit/abort?token=${TOKEN_A}`, { id: 'run_H4', cascade: false });
  ok('POST /cockpit/abort cascade=false → 仅单 run', singleHttp.status === 200 && H4.status === 'aborted' && H5.status === 'running', JSON.stringify(singleHttp.body));
  const miss = await post(`/cockpit/abort?token=${TOKEN_A}`, { id: 'run_nope' });
  ok('POST /cockpit/abort 未知 id → 404', miss.status === 404, String(miss.status));
  await new Promise((r) => srv.close(r));

  // ---------- 8. 主 Agent（工作）当前回合随时可中止：abortConductorTurn ----------
  console.log('\n=== 8. abortConductorTurn（主 Agent 回合可随时中止 / 不重试 / 不报错 / 幂等 / 清理）===');
  {
    const turnConductor = { id: CID, name: 'A', messages: [], pendingImages: [], memory: null };
    orch.conductors = new Map([
      [CID, turnConductor],
      [CID2, conductor2],
    ]);
    orch.conductorId = CID;
    orch.activeTurns = new Map();
    const events = [];
    const emit = (p) => events.push(p);
    let streamCalls = 0;
    let seenSignal = null;
    const realGetSettings = llmMod.getSettings;
    const realStreamChat = llmMod.streamChat;
    llmMod.getSettings = () => ({ baseURL: 'http://127.0.0.1:1/v1', model: 'fake-turn-model', apiKey: '' });
    // 假模型：挂起不返回（模拟「正在思考中 / 等待模型输出」），只有 signal 被 abort 才 reject
    llmMod.streamChat = (o) => {
      streamCalls += 1;
      seenSignal = o.signal;
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          const err = new Error('This operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (!o.signal) return;
        if (o.signal.aborted) onAbort();
        else o.signal.addEventListener('abort', onAbort, { once: true });
      });
    };
    const turnRunId = 'cn_test_turn_abort';
    const turnPromise = orch.directTurn(turnConductor, '你好', turnRunId, emit);
    await new Promise((r) => setTimeout(r, 40));
    ok('directTurn 把 signal 传给 llm.streamChat（可被 abort）', streamCalls === 1 && !!seenSignal && seenSignal.aborted === false, 'calls=' + streamCalls);
    ok('进行中的回合登记在 activeTurns', orch.activeTurns.has(turnRunId) && orch.activeTurns.get(turnRunId).conductorId === CID);
    const firstAbort = await orch.abortConductorTurn(CID, { reason: '用户中止当前回合' });
    ok('abortConductorTurn 命中该回合，返回 {ok, aborted, count}', firstAbort.ok === true && firstAbort.count === 1 && firstAbort.aborted[0] === turnRunId, JSON.stringify(firstAbort));
    ok('中止后 signal.aborted === true', seenSignal.aborted === true);
    const againAbort = await orch.abortConductorTurn(CID, { reason: '重复点击' });
    ok('③ 重复调用幂等：ok=true 且 aborted=[] 不抛错', againAbort.ok === true && againAbort.count === 0 && Array.isArray(againAbort.aborted), JSON.stringify(againAbort));
    await turnPromise;
    ok('① 中止后不再重试：模型调用次数=1', streamCalls === 1, 'calls=' + streamCalls);
    ok('② 不产生 error 事件（中止不当作失败）', !events.some((e) => e.kind === 'error'), JSON.stringify(events.filter((e) => e.kind === 'error')));
    ok('收尾事件为 aborted + done(code=0)', events.some((e) => e.kind === 'aborted') && events.some((e) => e.kind === 'done' && e.code === 0), JSON.stringify(events.slice(-3)));
    ok('不写入半截 assistant 消息（历史只剩本轮 user）', (turnConductor.messages || []).length === 1 && turnConductor.messages[0].role === 'user', JSON.stringify((turnConductor.messages || []).map((m) => m.role)));
    ok('④ activeTurns 已清理', orch.activeTurns.size === 0, 'size=' + orch.activeTurns.size);
    ok('activeTurnImages 已清理', turnConductor.activeTurnImages === null, String(turnConductor.activeTurnImages));
    const idle = await orch.abortConductorTurn(CID);
    ok('无进行中回合时调用安全返回 aborted=[]', idle.ok === true && idle.count === 0, JSON.stringify(idle));
    ok('缺 conductorId 返回 ok=false（不抛错）', (await orch.abortConductorTurn('')).ok === false);
    const otherCid = await orch.abortConductorTurn(CID2);
    ok('其他工作没有可中止回合（隔离）', otherCid.ok === true && otherCid.count === 0, JSON.stringify(otherCid));
    llmMod.getSettings = realGetSettings;
    llmMod.streamChat = realStreamChat;
  }

  // ---------- 9. 改动 B：中止回调只「报备 + 持久化」，不唤醒主会话、不派发 ----------
  console.log('\n=== 9. 中止报备（任务已结束（已中止）+ 进行报告 / 落盘 / 不唤醒不派发）===');
  {
    orch.routeCallback = realRouteCallback; // 恢复真实 routeCallback，走 notifyOnly 报备路径
    orch.stopChecker = () => {};
    orch.scheduleChecker = () => {};
    orch.persist = () => {};
    orch.emitRun = () => {};
    orch.activeTurns = new Map();
    const condAbort = { id: CID, name: 'A', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
    orch.conductors = new Map([[CID, condAbort]]);
    orch.conductorId = CID;
    orch.runs = new Map();
    let dispatchCalls = 0;
    orch.dispatch = async () => {
      dispatchCalls += 1;
      return { id: 'run_SHOULD_NOT_EXIST' };
    };
    const S1 = addRun('run_S1', { depth: 0, wakeDepth: 0, result: '已完成：改动 electron/lib/llm.js 并跑了自测' });
    fs.writeFileSync(path.join(logsTmp, 'run_S1.log'), '[step] 读取 electron/lib/llm.js\n[step] 写入文件 electron/lib/llm.js 完成\n[step] 执行 node scripts/selftest-*.js\n');
    const sizeBefore9 = orch.runs.size;
    await orch.abortRun('run_S1', { reason: '用户中止单 run' });
    await new Promise((r) => setTimeout(r, 80));
    const notices = (condAbort.messages || []).filter((m) => /【任务已结束（已中止）】/.test(String(m.content || '')));
    ok('中止后主会话收到「任务已结束（已中止）」报备（1 条）', notices.length === 1, JSON.stringify((condAbort.messages || []).map((m) => m.role + ':' + String(m.content).slice(0, 30))));
    const nt = notices[0] ? String(notices[0].content) : '';
    ok('报备列出 run/标题/状态/中止原因', /run=run_S1/.test(nt) && /状态=aborted/.test(nt) && /中止原因=用户中止单 run/.test(nt), nt.slice(0, 160));
    ok('进行报告含「进展（已完成部分）」+ 实际进展内容', /进展（已完成部分/.test(nt) && /已完成：改动 electron\/lib\/llm.js 并跑了自测/.test(nt));
    ok('进行报告含「遗留未做部分」', /遗留未做部分/.test(nt));
    ok('进行报告含「产物与改动摘要」（取自日志关键行）', /产物与改动摘要（日志关键行）/.test(nt) && /写入文件 electron\/lib\/llm\.js/.test(nt));
    // 持久化：主会话历史文件（重启后 loadConductorHistory 读回）；W7-5 起落盘格式为 messages.jsonl（每条消息一行 JSON）
    const histFile = path.join(condRoot, CID, 'messages.jsonl');
    const histRaw = fs.existsSync(histFile) ? fs.readFileSync(histFile, 'utf8') : '';
    ok('报备已落盘到主会话历史 messages.jsonl', histRaw.includes('【任务已结束（已中止）】') && histRaw.includes('run=run_S1'), histFile);
    const noticeLog = path.join(logsTmp, 'abort-notices.log');
    ok('报备同时落盘 logs/abort-notices.log', fs.existsSync(noticeLog) && fs.readFileSync(noticeLog, 'utf8').includes('run=run_S1'), noticeLog);
    condAbort.messages = [];
    orch.loadConductorHistory(condAbort);
    ok('模拟重启（清空内存后重新读盘）报备仍在', (condAbort.messages || []).some((m) => /【任务已结束（已中止）】/.test(String(m.content || '')) && /run=run_S1/.test(String(m.content || ''))));
    // 不唤醒 / 不派发
    ok('未产生 wakeDepth 递增（wakeDepth 仍为 0）', (S1.wakeDepth || 0) === 0, 'wakeDepth=' + S1.wakeDepth);
    ok('未产生新 run（runs.size 不变）', orch.runs.size === sizeBefore9, `before=${sizeBefore9} after=${orch.runs.size}`);
    ok('未调用 dispatch（无下一轮派发）', dispatchCalls === 0, 'dispatchCalls=' + dispatchCalls);
    ok('主会话未收到 [收到任务回调] 唤醒提示（无新回合）', !(condAbort.messages || []).some((m) => /\[收到任务回调\]/.test(String(m.content || ''))));
    // 级联中止：整棵子树每个被中止的 run 各一条报备，同样不唤醒不派发
    condAbort.messages = [];
    orch.runs = new Map();
    const C1 = addRun('run_C1', { depth: 0, wakeDepth: 0 });
    const C2 = addRun('run_C2', { parentId: 'run_C1', depth: 1, wakeDepth: 0 });
    const treeBefore = orch.runs.size;
    await orch.abortRunTree('run_C1', { conductorId: CID, reason: '用户中止整棵树' });
    await new Promise((r) => setTimeout(r, 80));
    const treeNotices = (condAbort.messages || []).filter((m) => /【任务已结束（已中止）】/.test(String(m.content || '')));
    ok('级联中止：根与子孙各一条报备（2 条）', treeNotices.length === 2 && treeNotices.some((m) => /run=run_C1/.test(m.content)) && treeNotices.some((m) => /run=run_C2/.test(m.content)), JSON.stringify(treeNotices.map((m) => String(m.content).slice(0, 24))));
    ok('级联中止：不产生新 run / 不 dispatch / 不唤醒', orch.runs.size === treeBefore && dispatchCalls === 0 && (C1.wakeDepth || 0) === 0 && (C2.wakeDepth || 0) === 0, `size=${orch.runs.size} dispatch=${dispatchCalls}`);
  }

  console.log('\n全部通过：');
  summary();
})()
  .then(() => {
    cleanupTmp();
    process.exit(0);
  })
  .catch((e) => {
    cleanupTmp();
    console.error('FAILED:', e && e.message ? e.message : e);
    process.exit(1);
  });
