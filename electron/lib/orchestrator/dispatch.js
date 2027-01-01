// W12-3(M8)：orchestrator.js 的派发一线外迁
// （dispatch / dispatchOpenCode / dispatchCli / routeCallback + 随行助手 killRunChild / MAX_TAIL / MAX_TASK_DEPTH）。
// 约定：本文件导出的方法以 `this = Orchestrator 实例` 调用（orchestrator.js 保留同名转发方法，签名/返回值不变）。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const agentRegistry = require('../agent-registry');
const skills = require('../skills');
const memoryStore = require('../memory-store');

const MAX_TAIL = 8000;
const MAX_TASK_DEPTH = 6;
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

async function dispatch({ project, tool, prompt, title, source, sessionId, parentId, parentRunId, callbackTo, callbackTarget, depthOverride, wakeDepth, conductorId } = {}) {
  const proj = String(project || '').trim();
  const txt = String(prompt || '').trim();
  const useTool = String(tool || 'direct').trim() || 'direct';
  const legacy = this.legacyCliEnabled();
  const directMode = !legacy || useTool === 'direct';
  if (!proj || !path.isAbsolute(proj)) throw new Error('project 必须是绝对路径');
  if (!txt) throw new Error('缺少 prompt');
  try {
    if (!fs.statSync(proj).isDirectory()) throw new Error('project 不是目录');
  } catch {
    throw new Error('project 目录不存在：' + proj);
  }
  if (!directMode) {
    const tools = await this.detectTools();
    if (!tools.find((t) => t.id === useTool)) throw new Error('工具不可用：' + useTool);
  }

  const pid = parentId || parentRunId || null;
  let parent = null;
  if (pid) {
    parent = this.runs.get(String(pid));
    if (!parent) throw new Error('父任务不存在：' + pid);
  }
  const depth = typeof depthOverride === 'number' ? depthOverride : parent ? (parent.depth || 0) + 1 : 0;
  if (depth > MAX_TASK_DEPTH) throw new Error('任务嵌套层级超过上限（' + MAX_TASK_DEPTH + ' 层）');
  // 隔离：下级任务强制归属父任务所在的工作，不能跨工作派发
  let cid = conductorId ? String(conductorId) : '';
  if (parent) {
    const pCid = String(parent.conductorId || 'conductor');
    if (cid && cid !== pCid) throw new Error('下级任务必须归属父任务所在的工作（已隔离）');
    cid = pCid;
  }
  if (cid) {
    if (!this.conductors.has(cid)) throw new Error('工作不存在或已归档：' + cid);
  } else {
    cid = this.resolveConductorId('');
  }
  const wantedSessionId = sessionId ? String(sessionId).trim() : '';
  if (wantedSessionId && (!/^[A-Za-z0-9_.-]+$/.test(wantedSessionId) || wantedSessionId === '.' || wantedSessionId === '..')) {
    throw new Error('sessionId 字符非法：' + wantedSessionId);
  }
  if (wantedSessionId) {
    const owners = this.sessionOwners(wantedSessionId);
    if (owners.size && !owners.has(cid)) throw new Error('该会话属于其他工作（已隔离），不能跨工作续跑');
  }

  const id = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const rawCb = callbackTo !== undefined && callbackTo !== null && callbackTo !== '' ? callbackTo : callbackTarget;
  let targets = Array.isArray(rawCb) ? rawCb.map((x) => String(x).trim()).filter(Boolean) : rawCb ? [String(rawCb).trim()] : [];
  if (!targets.length) targets = [parent ? parent.id : 'conductor'];
  targets = [...new Set(targets)].map((t) => {
    if (t === 'parent') return parent ? parent.id : 'conductor';
    // 兼容旧别名 '主Agent'（旧会话/旧日志里的回调目标写法）
    if (t === 'conductor' || t === 'main' || t === 'root' || t === '主Agent' || t === '工作') return 'conductor';
    if (t === id) throw new Error('回调目标不能是自身');
    const targetRun = this.runs.get(t);
    if (!targetRun) throw new Error('回调目标不存在：' + t);
    if (String(targetRun.conductorId || 'conductor') !== cid) throw new Error('回调目标不属于当前工作（已隔离）');
    return t;
  });

  const runSessionId = directMode
    ? wantedSessionId || `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    : wantedSessionId || null;
  const run = {
    id,
    title: String(title || txt.slice(0, 40) || '下级任务').slice(0, 80),
    project: proj,
    // 直连模式下 tool 统一为 direct（requestedTool 保留调用方原始值，如 opencode）；
    // 旧调用方传 tool:"opencode" 在默认直连模式下同样走模型直连，不再 spawn CLI。
    tool: directMode ? 'direct' : useTool,
    requestedTool: useTool,
    mode: directMode ? 'direct' : 'cli',
    prompt: txt,
    execPrompt: txt,
    source: source || null,
    parentId: parent ? parent.id : null,
    rootId: cid,
    conductorId: cid,
    depth,
    callbackTargets: targets,
    callbacks: [],
    wakeDepth: wakeDepth || 0,
    resumeSessionId: wantedSessionId || null,
    status: 'running',
    startedAt: Date.now(),
    endedAt: null,
    result: '',
    error: '',
    sessionId: runSessionId,
    pid: null,
    child: null,
    usage: null,
    abortController: null,
  };
  let coreSkills = '';
  try {
    // 选包关键词（落点 #5 P2-b）：复用 memory-store 的关键词抽取（与建碎片同一函数，不另造实现），
    // 供 skills.renderForPrompt 的 scoreSkill 按 SKILL.md triggers 排序用
    const taskKeywords = memoryStore.extractKeywords(`${run.title}\n${run.prompt}`, []);
    coreSkills = skills.renderForPrompt(cid, {
      forSubagent: true,
      // 任务分类上下文：让 appliesTo 受限的 skill（design-patterns）只在编程/设计任务注入；
      // conductorDir（落点 #6）：让 classifyTaskType 优先读本工作的 task-types.json 登记表
      taskContext: { title: run.title, prompt: run.prompt, project: run.project, tool: run.requestedTool || run.tool, keywords: taskKeywords, conductorDir: this.conductorDir(cid) },
    });
  } catch {
    coreSkills = '';
  }
  // 记忆碎片（T2）：新任务建碎片（续跑/回调唤醒只挂靠原碎片，不重复建）；
  // 上下文注入改为按任务相关性甄别出的激活块（project / runId / 标题关键词级匹配，
  // ≤6000 字符、最多 3 个碎片），不再把工作全量内容塞给下级任务
  let activationBlock = '';
  let isResumeRun = false;
  try {
    const mem = this.memoryFor(cid);
    if (mem) {
      isResumeRun = !!(source === 'callback' && parent && (parent.fragmentTaskId || parent.fragmentId));
      if (isResumeRun) mem.recordTask(run, { resumeFromTaskId: parent.fragmentTaskId || parent.fragmentId });
      else mem.recordTask(run, { parentFragmentId: parent ? parent.fragmentId : undefined });
      activationBlock = isResumeRun
        ? mem.taskActivation(run, { reason: 'wake', includeOwnFragment: true })
        : mem.taskActivation(run, { reason: 'dispatch' });
    }
  } catch {
    activationBlock = '';
  }
  run.execPrompt =
    txt +
    (coreSkills ? '\n\n---\n## Skills\n\n' + coreSkills : '') +
    (activationBlock ? '\n\n---\n' + activationBlock : '') +
    this.taskProtocol(run);
  this.runs.set(id, run);
  this.emitRun(run);
  this.persist();
  this.scheduleChecker();

  try {
    if (directMode) {
      this.startSubagentDirect(run);
    } else if (useTool === 'opencode') {
      await this.dispatchOpenCode(run);
    } else {
      await this.dispatchCli(run);
    }
  } catch (e) {
    run.status = 'error';
    run.error = String(e.message || e);
    run.endedAt = Date.now();
    this.onRunFinished(run);
    throw e;
  }
  return this.publicRun(run);
}

module.exports = { dispatch, dispatchOpenCode, dispatchCli, routeCallback, killRunChild, MAX_TAIL };
