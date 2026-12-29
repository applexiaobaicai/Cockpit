// W12-3(M8)：orchestrator.js 的 CLI/OpenCode 派发执行与回调路由外迁
// （dispatchOpenCode / dispatchCli / routeCallback + 随行助手 killRunChild / MAX_TAIL）。
// 注：`dispatch` 本体仍留在 orchestrator.js —— plugins/memory-path 与 scripts/selftest-skills-scope.js
// 用源码锚点断言它内部的两行（`run.execPrompt =` / `forSubagent: true, ... taskContext`），移动会打断这些断言。
// 约定：本文件导出的方法以 `this = Orchestrator 实例` 调用（orchestrator.js 保留同名转发方法，签名/返回值不变）。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const agentRegistry = require('../agent-registry');

const MAX_TAIL = 8000;
// 杀 run 的 CLI 子进程：子进程以 detached 启动（独立进程组），先杀整组（连带其派生的孙进程）再兼容杀进程本身
function killRunChild(child, signal) {
  if (!child) return;
  try {
    child.kill(signal);
  } catch {
    /* ignore */
  }
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    /* ignore */
  }
}

async function dispatchOpenCode(run) {
  const bin = await this.loginWhich('opencode');
  if (!bin) throw new Error('未找到 opencode');
  const logPath = path.join(this.logsDir, `${run.id}.log`);
  run.logPath = logPath;
  const fd = fs.openSync(logPath, 'a');
  const promptText = run.execPrompt || run.prompt;
  fs.writeSync(fd, `$ opencode run --format json --dir ${run.project}${run.resumeSessionId ? ' --session ' + run.resumeSessionId : ''}\n\n${promptText}\n\n`);
  // 支持“在原会话内继续”：提供了 resumeSessionId 就 --session 续跑；否则新建会话
  const args = run.resumeSessionId
    ? ['run', '--pure', '--session', run.resumeSessionId, '--format', 'json', promptText]
    : ['run', '--pure', '--format', 'json', promptText];
  const child = spawn(bin, args, {
    cwd: run.project,
    env: { ...process.env, PWD: run.project, COCKPIT_RUN_ID: run.id, COCKPIT_PARENT_RUN_ID: run.parentId || '', COCKPIT_BUS_BASE: (this.bus && this.bus.base) || '' },
    stdio: ['ignore', fd, fd],
    // 独立进程组（detached）：中止时 process.kill(-pid) 连带杀掉 CLI 派生的孙进程
    detached: true,
  });
  run.child = child;
  run.pid = child.pid;
  run.promptedAt = Date.now();
  this.emitRun(run);
  const finish = async (code) => {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    if (run.status !== 'running') {
      this.onRunFinished(run);
      return;
    }
    // 续跑已有会话直接用 resumeSessionId；新建会话则从日志解析会话 id
    let sid = run.resumeSessionId || null;
    if (!sid) {
      try {
        const log = fs.readFileSync(logPath, 'utf8');
        const m = log.match(/"sessionID":"(ses_[^"]+)"/);
        if (m) sid = m[1];
      } catch {
        /* ignore */
      }
    }
    let text = '';
    if (sid) {
      try {
        const msgs = await this.dbMessages(sid, 20);
        text = (msgs.filter((x) => x.role === 'assistant').pop() || {}).text || '';
      } catch {
        /* ignore */
      }
    }
    if (!text) {
      // 兜底：直接从运行日志的事件里取最后的 text
      try {
        const log = fs.readFileSync(logPath, 'utf8');
        for (const ln of log.split('\n')) {
          if (!ln.trim()) continue;
          let e;
          try {
            e = JSON.parse(ln);
          } catch {
            continue;
          }
          if (e.type === 'text' && e.part && e.part.type === 'text' && typeof e.part.text === 'string') text = e.part.text;
        }
      } catch {
        /* ignore */
      }
    }
    run.sessionId = sid;
    run.result = text || run.result;
    this.finishRunChild(run, code);
  };
  child.on('error', (e) => {
    this.finishRunChild(run, null, e);
  });
  child.on('exit', (code) => {
    finish(code).catch((e) => {
      if (run.status === 'running') {
        run.status = 'error';
        run.error = String((e && e.message) || e);
        run.endedAt = Date.now();
      }
      this.onRunFinished(run);
    });
  });
  // 超时保护：任务因权限询问/停滞挂住时终止并标记错误，避免永久卡在看板上
  const subTimer = setTimeout(() => {
    if (run.status !== 'running') return;
    run.status = 'error';
    run.error = '运行超时（30 分钟）已中止';
    run.endedAt = Date.now();
    killRunChild(child, 'SIGTERM'); // detached：杀整组（连带孙进程）
    setTimeout(() => {
      killRunChild(child, 'SIGKILL');
    }, 1500);
    this.onRunFinished(run);
  }, 30 * 60 * 1000);
  child.on('exit', () => clearTimeout(subTimer));
}

async function dispatchCli(run) {
  const bin = await this.loginWhich(run.tool);
  if (!bin) throw new Error('未找到 CLI：' + run.tool);
  const args = agentRegistry.cliArgsOf(run.tool, run.execPrompt || run.prompt);
  const logPath = path.join(this.logsDir, `${run.id}.log`);
  run.logPath = logPath;
  const fd = fs.openSync(logPath, 'a');
  fs.writeSync(fd, `$ ${bin} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}\n\n`);
  const child = spawn(bin, args, {
    cwd: run.project,
    env: { ...process.env, PWD: run.project, COCKPIT_RUN_ID: run.id, COCKPIT_PARENT_RUN_ID: run.parentId || '', COCKPIT_BUS_BASE: (this.bus && this.bus.base) || '' },
    stdio: ['ignore', fd, fd],
    // 独立进程组（detached）：中止时 process.kill(-pid) 连带杀掉 CLI 派生的孙进程
    detached: true,
  });
  run.child = child;
  run.pid = child.pid;
  this.emitRun(run);
  const capture = (buf) => {
    run.result = (run.result + buf.toString()).slice(-MAX_TAIL);
  };
  child.stdout && child.stdout.on('data', capture);
  child.stderr && child.stderr.on('data', capture);
  child.on('exit', (code) => {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    this.finishRunChild(run, code);
  });
  child.on('error', (e) => {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    this.finishRunChild(run, null, e);
  });
}

async function routeCallback(fromRun, targetRaw, text, opts = {}) {
  const fromId = fromRun ? fromRun.id : opts.from || 'unknown';
  const ownerRaw = String((fromRun && fromRun.conductorId) || opts.conductorId || '').trim();
  const ownerCid = ownerRaw && this.conductors.has(ownerRaw) ? ownerRaw : '';
  let target = String(targetRaw || '').trim();
  if (!target || target === 'parent') target = fromRun && fromRun.parentId ? fromRun.parentId : 'conductor';
  // 兼容旧别名 '主Agent'（历史日志/旧会话）
  if (target === 'main' || target === 'root' || target === '主Agent' || target === '工作') target = 'conductor';
  const clean = String(text || '').trim().slice(-4000);
  const isConductorTarget = target === 'conductor' || this.conductors.has(target);
  // 中止来源的回调只记录不触发：不唤醒工作（不开新回合、不触发新派发），只写通知记录 + 日志
  const notifyOnly = !!(opts.notifyOnly || (fromRun && fromRun.status === 'aborted'));
  if (isConductorTarget) {
    const cid = target === 'conductor' ? ownerCid || this.resolveConductorId(ownerRaw || 'conductor') : target;
    if (ownerCid && cid !== ownerCid) return { ok: false, error: '回调目标不属于同一工作，已隔离' };
    if (!this.conductors.has(cid)) return { ok: false, error: '工作不存在或已归档：' + cid };
    if (notifyOnly) {
      return this.recordAbortNotifyOnly(fromRun, {
        target: 'conductor',
        conductorId: cid,
        mode: 'conductor',
        kind: opts.kind || 'callback',
        text: clean,
      });
    }
    const msg =
      opts.kind === 'complete'
        ? `${clean || '[任务完成] ' + fromId + '（无输出）'}\n请核对验收标准；如未完成则继续派发，全部完成后向用户总结。若要继续该任务，请用 dispatch_subagent 并带上 sessionId=${fromRun && fromRun.sessionId ? fromRun.sessionId : '<上面的会话ID>'}、project=${fromRun && fromRun.project ? fromRun.project : '<原 project>'}、tool=${fromRun && fromRun.tool ? fromRun.tool : '<原 tool>'}，不要不带 sessionId 新建会话。`
        : `[子任务回调] 来自 ${fromId}${fromRun && fromRun.parentId ? '（父任务=' + fromRun.parentId + '）' : ''}\n${clean || '(无内容)'}\n请核对并按需决定后续动作。`;
    // 回调即激活线索：按 fromRun 命中碎片 → activate（命中升级 + hits.jsonl 埋点）→ 本轮激活块
    // T2-fix：把本轮已激活的碎片 id 随消息传给 directTurn，供 turn 线索检索去重（一次回调只计 1 次命中）
    let activationBlock = '';
    let activatedIds = [];
    try {
      const mem = this.memoryFor(cid);
      if (mem) {
        const act = mem.callbackActivation(fromRun, { reason: opts.kind === 'complete' ? 'callback(complete)' : 'callback' });
        activationBlock = (act && act.block) || '';
        activatedIds = act && Array.isArray(act.activatedIds) ? act.activatedIds : [];
      }
    } catch {
      activationBlock = '';
      activatedIds = [];
    }
    this.sendToConductor(msg, { conductorId: cid, activationBlock, activatedIds }).catch(() => {});
    return { ok: true, target: 'conductor', conductorId: cid, mode: 'conductor' };
  }
  const targetRun = this.runs.get(target);
  if (!targetRun) return { ok: false, error: '回调目标不存在：' + target };
  if (fromRun && targetRun.id === fromRun.id) return { ok: false, error: '不能回调自身' };
  if (ownerCid && String(targetRun.conductorId || 'conductor') !== ownerCid) {
    return { ok: false, error: '回调目标不属于同一工作，已隔离' };
  }
  if (targetRun.status === 'aborted') {
    // 已中止任务不得被任何回调唤醒（含手动 curl / 已完成子孙的回调），防"中止后复活"
    const dropped = {
      id: 'cb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      from: fromId,
      target: targetRun.id,
      kind: opts.kind || 'callback',
      text: clean.slice(-2000),
      ts: Date.now(),
      woken: true,
      wakeRunId: null,
      error: '目标任务已中止，回调丢弃',
    };
    targetRun.callbacks = [...(targetRun.callbacks || []), dropped].slice(-50);
    this.emitRun(targetRun);
    this.persist();
    return { ok: false, queued: false, target: targetRun.id, error: '目标任务已中止，回调丢弃' };
  }
  if (notifyOnly) {
    // 中止来源的回调只记录不触发：写进目标任务的回调记录（可查），但既不排队也不唤醒（不开新 run / 不开新回合）
    const rec = {
      id: 'cb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      from: fromId,
      target: targetRun.id,
      kind: opts.kind || 'callback',
      text: clean,
      ts: Date.now(),
      woken: true,
      wakeRunId: null,
      notifyOnly: true,
      error: '来源任务已中止，仅通知未唤醒',
    };
    targetRun.callbacks = [...(targetRun.callbacks || []), rec].slice(-50);
    this.emitRun(targetRun);
    this.persist();
    if (fromRun) {
      this.appendRunLog(
        fromRun,
        `[abort] 中止回调仅通知，不唤醒目标（target=${targetRun.id}｜${opts.kind || 'callback'}）`,
      );
      this.emitRun(fromRun);
      this.persist();
    }
    return { ok: true, target: targetRun.id, queued: false, woken: false, notifyOnly: true, eventId: rec.id };
  }
  const ev = {
    id: 'cb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
    from: fromId,
    target: targetRun.id,
    kind: opts.kind || 'callback',
    text: clean,
    ts: Date.now(),
    woken: false,
    wakeRunId: null,
  };
  targetRun.callbacks = [...(targetRun.callbacks || []), ev].slice(-50);
  this.emitRun(targetRun);
  this.persist();
  if (targetRun.status === 'running') {
    return { ok: true, target: targetRun.id, queued: true, eventId: ev.id };
  }
  ev.woken = true;
  this.emitRun(targetRun);
  this.persist();
  try {
    const cont = await this.wakeTaskWithCallback(targetRun, [ev]);
    if (cont) ev.wakeRunId = cont.id;
    this.emitRun(targetRun);
    this.persist();
    return { ok: true, target: targetRun.id, queued: false, wakeRunId: cont && cont.id, eventId: ev.id };
  } catch (e) {
    ev.woken = false;
    ev.error = String(e.message || e);
    this.emitRun(targetRun);
    this.persist();
    return { ok: false, target: targetRun.id, error: ev.error };
  }
}

module.exports = { dispatchOpenCode, dispatchCli, routeCallback, killRunChild, MAX_TAIL };
