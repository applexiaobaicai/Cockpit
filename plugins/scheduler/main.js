const fs = require('fs');
const path = require('path');

const MAX_RUNS = 200;
const TICK_MS = 15000;

function nowMs() {
  return Date.now();
}

function makeId(prefix) {
  return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
}

function isFreeModelId(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return false;
  return /(^|[-_/])free($|[-_/])/.test(m) || /:free$/.test(m) || /-free$/.test(m);
}

function clampInt(v, min, max, fallback) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function publicRun(r) {
  if (!r) return null;
  return {
    id: r.id,
    jobId: r.jobId,
    jobName: r.jobName,
    type: r.type,
    triggeredBy: r.triggeredBy,
    startedAt: r.startedAt,
    endedAt: r.endedAt || null,
    status: r.status,
    summary: r.summary || '',
    details: Array.isArray(r.details) ? r.details : [],
  };
}

function publicJob(j, extra = {}) {
  return {
    id: j.id,
    name: j.name,
    type: j.type,
    enabled: !!j.enabled,
    scheduleMode: j.scheduleMode || 'manual',
    intervalMin: Number(j.intervalMin) || 60,
    maxTargets: Number(j.maxTargets) || 3,
    prompt: j.prompt || '',
    createdAt: j.createdAt || 0,
    nextRunAt: j.nextRunAt || null,
    lastRunAt: j.lastRunAt || null,
    lastStatus: j.lastStatus || '',
    ...extra,
  };
}

module.exports.activate = function activate(ctx) {
  const stateFile = path.join(ctx.dataDir, 'state.json');
  const activeRuns = new Map(); // jobId -> runId
  let timer = null;
  let closed = false;

  function defaultFarmJob() {
    return {
      id: 'free-model-farm',
      name: '薅免费模型羊毛',
      type: 'free-model-farm',
      enabled: false,
      scheduleMode: 'manual',
      intervalMin: 60,
      maxTargets: 1,
      prompt: '这是一次免费额度保活调用，请只回复：ok',
      createdAt: nowMs(),
      nextRunAt: null,
      lastRunAt: null,
      lastStatus: '',
    };
  }

  function seedState() {
    return { schema: 2, initialized: true, jobs: [defaultFarmJob()], runs: [], cursor: 0, targetStats: {} };
  }

  function loadState() {
    try {
      if (!fs.existsSync(stateFile)) return seedState();
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const st = {
        schema: Number(raw.schema) || 1,
        initialized: !!raw.initialized,
        jobs: Array.isArray(raw.jobs) ? raw.jobs : [],
        runs: Array.isArray(raw.runs) ? raw.runs : [],
        cursor: Number(raw.cursor) || 0,
        targetStats: raw.targetStats && typeof raw.targetStats === 'object' ? raw.targetStats : {},
      };
      if (!st.initialized && !st.jobs.length) st.jobs.push(defaultFarmJob());
      st.initialized = true;
      let changed = false;
      if (st.schema < 2) {
        if (!st.jobs.some((j) => j && j.id === 'free-model-farm')) {
          st.jobs.unshift(defaultFarmJob());
        }
        st.schema = 2;
        changed = true;
      }
      for (const r of st.runs) {
        if (r && r.status === 'running') {
          r.status = 'error';
          r.endedAt = r.endedAt || nowMs();
          r.summary = r.summary && r.summary !== '执行中…' ? r.summary : '应用重启，执行被中断';
          changed = true;
        }
      }
      for (const j of st.jobs) {
        if (j && j.enabled && j.scheduleMode === 'interval' && !j.nextRunAt) {
          j.nextRunAt = nowMs() + Math.max(1, Number(j.intervalMin) || 60) * 60000;
          changed = true;
        }
      }
      if (changed) writeState(st);
      return st;
    } catch {
      return seedState();
    }
  }

  let state = loadState();

  function writeState(next) {
    state = next || state;
    try {
      fs.mkdirSync(ctx.dataDir, { recursive: true });
      const tmp = stateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, stateFile);
    } catch (e) {
      ctx.log('persist failed', e && e.message);
    }
  }

  function targetKey(t) {
    return String(t.providerId || '') + '|' + String(t.model || '');
  }

  function statOf(t) {
    const k = targetKey(t);
    const s = state.targetStats && state.targetStats[k];
    return s && typeof s === 'object' ? s : {};
  }

  function isCooling(t, now) {
    const s = statOf(t);
    return Number(s.cooldownUntil) > (now || nowMs());
  }

  function cooldownFor(result) {
    const now = nowMs();
    const status = Number(result.status) || 0;
    if (status === 429) {
      const d = new Date(now);
      d.setUTCHours(24, 0, 0, 0);
      return d.getTime();
    }
    if (status === 403) return now + 24 * 3600 * 1000;
    if (status === 400 || status === 404) return now + 12 * 3600 * 1000;
    return now + 5 * 60 * 1000;
  }

  function recordTargetResult(t, result) {
    if (!state.targetStats || typeof state.targetStats !== 'object') state.targetStats = {};
    const k = targetKey(t);
    const prev = state.targetStats[k] && typeof state.targetStats[k] === 'object' ? state.targetStats[k] : {};
    const now = nowMs();
    if (result.ok) {
      state.targetStats[k] = {
        lastOkAt: now,
        lastFailAt: prev.lastFailAt || 0,
        okCount: (Number(prev.okCount) || 0) + 1,
        failCount: Number(prev.failCount) || 0,
        cooldownUntil: 0,
        lastError: '',
      };
    } else {
      state.targetStats[k] = {
        lastOkAt: prev.lastOkAt || 0,
        lastFailAt: now,
        okCount: Number(prev.okCount) || 0,
        failCount: (Number(prev.failCount) || 0) + 1,
        cooldownUntil: cooldownFor(result),
        lastError: String(result.error || '').slice(0, 200),
      };
    }
    const keys = Object.keys(state.targetStats);
    if (keys.length > 500) {
      for (const old of keys.slice(0, keys.length - 500)) delete state.targetStats[old];
    }
  }

  function latestRun(jobId) {
    for (let i = state.runs.length - 1; i >= 0; i--) {
      if (state.runs[i] && state.runs[i].jobId === jobId) return state.runs[i];
    }
    return null;
  }

  function allFreeTargets() {
    const out = [];
    const seen = new Set();
    const add = (t) => {
      if (!t || !t.baseURL || !t.model || !isFreeModelId(t.model)) return;
      const key = String(t.providerId || '') + '|' + String(t.model) + '|' + String(t.baseURL);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(t);
    };
    let providers = [];
    try {
      providers = ctx.providers() || [];
    } catch {
      providers = [];
    }
    const freeCount = {};
    for (const p of providers) {
      if (!p || !p.baseURL) continue;
      freeCount[p.id || 'provider'] = (Array.isArray(p.models) ? p.models : []).filter((m) => isFreeModelId(m)).length;
    }
    for (const p of providers) {
      if (!p || !p.baseURL) continue;
      for (const model of Array.isArray(p.models) ? p.models : []) {
        if (!isFreeModelId(model)) continue;
        add({ providerId: p.id || 'provider', providerName: p.name || p.id || 'provider', baseURL: p.baseURL, apiKey: p.apiKey || '', model, freeCount: freeCount[p.id || 'provider'] || 1 });
      }
    }
    try {
      const cur = ctx.llmSettings();
      if (cur && cur.baseURL && cur.model && isFreeModelId(cur.model)) {
        add({ providerId: cur.provider || 'cockpit', providerName: cur.provider || 'cockpit', baseURL: cur.baseURL, apiKey: cur.apiKey || '', model: cur.model, freeCount: 1 });
      }
    } catch {
      /* ignore */
    }
    return out;
  }

  const liveModelCache = new Map(); // baseURL -> { at, ids: Set<string> | null }

  async function liveModelIds(target) {
    const base = String(target.baseURL || '').replace(/\/+$/, '');
    if (!base) return null;
    const cached = liveModelCache.get(base);
    if (cached && nowMs() - cached.at < 5 * 60 * 1000) {
      if (cached.pending) return cached.pending;
      return cached.ids;
    }
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 10000);
    const headers = {};
    if (target.apiKey) headers.authorization = 'Bearer ' + target.apiKey;
    const p = (async () => {
      try {
        const resp = await fetch(base + '/models', { headers, signal: ctrl.signal });
        if (!resp.ok) return null;
        const data = await resp.json();
        const ids = Array.isArray(data && data.data) ? data.data.map((x) => x && x.id).filter(Boolean) : null;
        return ids && ids.length ? new Set(ids) : null;
      } catch {
        return null;
      } finally {
        clearTimeout(to);
      }
    })();
    liveModelCache.set(base, { at: nowMs(), ids: null, pending: p });
    const ids = await p;
    liveModelCache.set(base, { at: nowMs(), ids, pending: null });
    return ids;
  }

  async function filterLiveCandidates(candidates) {
    const groups = new Map();
    for (const t of candidates) {
      const base = String(t.baseURL || '').replace(/\/+$/, '');
      if (!groups.has(base)) groups.set(base, []);
      groups.get(base).push(t);
    }
    const keep = [];
    for (const [base, list] of groups.entries()) {
      const ids = await liveModelIds(list[0]);
      if (!ids) {
        keep.push(...list);
        continue;
      }
      const live = list.filter((t) => ids.has(t.model));
      keep.push(...(live.length ? live : list));
    }
    const order = new Map(candidates.map((t, i) => [targetKey(t), i]));
    keep.sort((a, b) => (order.get(targetKey(a)) ?? 0) - (order.get(targetKey(b)) ?? 0));
    return keep;
  }

  function pickCandidates() {
    const now = nowMs();
    const all = allFreeTargets();
    const info = all.map((t) => ({ ...t, _stat: statOf(t) }));
    const candidates = info.filter((t) => !(Number(t._stat.cooldownUntil) > now));
    const cooling = info.filter((t) => Number(t._stat.cooldownUntil) > now);
    candidates.sort((a, b) => {
      const ao = Number(a._stat.lastOkAt) || 0;
      const bo = Number(b._stat.lastOkAt) || 0;
      if (!!ao !== !!bo) return bo ? 1 : -1; // 最近成功过的优先复用
      if (ao && bo && ao !== bo) return bo - ao;
      const af = Number(a.freeCount) || 9999;
      const bf = Number(b.freeCount) || 9999;
      if (af !== bf) return af - bf;
      if (String(a.providerId) !== String(b.providerId)) return String(a.providerId).localeCompare(String(b.providerId));
      return String(a.model).localeCompare(String(b.model));
    });
    return { candidates, cooling, total: all.length };
  }

  async function callFreeTarget(target, prompt, sessionId) {
    const t0 = nowMs();
    const base = String(target.baseURL || '').replace(/\/+$/, '');
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 30000);
    try {
      const body = {
        model: target.model,
        messages: [{ role: 'user', content: prompt || '请只回复：ok' }],
        max_tokens: 32,
        stream: false,
      };
      const headers = {
        'content-type': 'application/json',
        'x-opencode-session': 'ses_cockpit_scheduler_' + (sessionId || 'run'),
      };
      if (target.apiKey) headers.authorization = 'Bearer ' + target.apiKey;
      const resp = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await resp.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        /* ignore */
      }
      if (!resp.ok) {
        return { ok: false, status: resp.status, ms: nowMs() - t0, error: (text || 'HTTP ' + resp.status).slice(0, 300) };
      }
      const msg = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message : null;
      const content = msg ? (typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((x) => (x && x.text) || '').join('') : JSON.stringify(msg.content || '')) : '';
      return {
        ok: true,
        status: resp.status,
        ms: nowMs() - t0,
        preview: String(content || '').trim().slice(0, 240),
        usage: data && data.usage ? data.usage : null,
        model: (data && data.model) || target.model,
      };
    } catch (e) {
      return { ok: false, status: 0, ms: nowMs() - t0, error: String((e && e.message) || e).slice(0, 300) };
    } finally {
      clearTimeout(to);
    }
  }

  function emitRun(run) {
    ctx.emit({ type: 'run', run: publicRun(run) });
  }

  function emitState() {
    ctx.emit({ type: 'state' });
  }

  async function runFreeModelFarm(job, run) {
    const goal = clampInt(job.maxTargets, 1, 20, 1);
    const { candidates: rawCandidates, cooling, total } = pickCandidates();
    if (!rawCandidates.length) {
      run.status = 'error';
      run.summary = total
        ? `全部 ${total} 个免费模型都在冷却中（${cooling.length} 个），稍后再试`
        : '没有发现可用的免费模型（检查 provider 配置或免费模型列表）';
      run.details = [];
      return;
    }
    const candidates = await filterLiveCandidates(rawCandidates);
    const attemptsMax = Math.min(candidates.length, Math.max(goal * 3, 8));
    run.details = [];
    writeState(state);
    emitRun(run);
    emitState();

    let next = 0;
    let attempted = 0;
    let okCount = 0;
    const concurrency = Math.min(2, attemptsMax);
    const worker = async () => {
      while (true) {
        if (okCount >= goal || attempted >= attemptsMax) return;
        const idx = next++;
        if (idx >= candidates.length) return;
        attempted++;
        const target = candidates[idx];
        const detail = {
          kind: 'free-model',
          providerId: target.providerId,
          model: target.model,
          state: 'running',
          ok: null,
          status: null,
          ms: null,
          preview: '',
          error: '',
          usage: null,
        };
        run.details.push(detail);
        emitRun(run);
        emitState();
        const r = await callFreeTarget(target, job.prompt || '请只回复：ok', run.id);
        detail.ok = !!r.ok;
        detail.state = r.ok ? 'done' : 'error';
        detail.status = r.status || null;
        detail.ms = r.ms || 0;
        detail.preview = r.preview || '';
        detail.error = r.error || '';
        detail.usage = r.usage || null;
        if (r.model) detail.servedModel = r.model;
        recordTargetResult(target, r);
        if (r.ok) okCount++;
        writeState(state);
        emitRun(run);
        emitState();
        if (r.ok && okCount >= goal) return;
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));

    const attemptedCount = run.details.length;
    const failCount = attemptedCount - okCount;
    run.status = okCount >= goal ? 'done' : okCount > 0 ? 'partial' : 'error';
    const okModels = run.details.filter((d) => d.ok).map((d) => d.model).slice(0, 3);
    run.summary =
      `免费模型成功 ${okCount}/${goal}` +
      (attemptedCount > goal || failCount ? `（共尝试 ${attemptedCount} 个，失败 ${failCount} 个）` : '') +
      (okModels.length ? `：${okModels.join('、')}` : '') +
      ` · 免费池 ${total} 个，冷却中 ${cooling.length} 个`;
  }

  async function runConductorTask(job, run) {
    const prompt = String(job.prompt || '').trim();
    if (!prompt) {
      run.status = 'error';
      run.summary = '任务内容为空';
      return;
    }
    await ctx.sendToConductor(prompt);
    run.details = [{ kind: 'conductor-task', prompt: prompt.slice(0, 1000) }];
    run.status = 'done';
    run.summary = '已生成任务并提交给主 Agent';
  }

  async function triggerJob(id, triggeredBy) {
    const job = state.jobs.find((j) => j.id === id);
    if (!job) throw new Error('任务不存在：' + id);
    if (!closed) {
      const existingRunId = activeRuns.get(id);
      if (existingRunId) {
        throw new Error('任务正在执行中（' + existingRunId + '）');
      }
    }
    const run = {
      id: makeId('sr'),
      jobId: job.id,
      jobName: job.name,
      type: job.type,
      triggeredBy: triggeredBy || 'manual',
      startedAt: nowMs(),
      endedAt: null,
      status: 'running',
      summary: '执行中…',
      details: [],
    };
    state.runs.push(run);
    if (state.runs.length > MAX_RUNS) state.runs = state.runs.slice(-MAX_RUNS);
    activeRuns.set(id, run.id);
    job.lastRunAt = run.startedAt;
    job.lastStatus = 'running';
    writeState(state);
    emitRun(run);
    emitState();

    (async () => {
      try {
        if (job.type === 'free-model-farm') await runFreeModelFarm(job, run);
        else if (job.type === 'conductor-task') await runConductorTask(job, run);
        else throw new Error('不支持的定时任务类型：' + job.type);
      } catch (e) {
        run.status = 'error';
        run.summary = '执行失败：' + String((e && e.message) || e).slice(0, 300);
      } finally {
        run.endedAt = nowMs();
        activeRuns.delete(id);
        job.lastRunAt = run.startedAt;
        job.lastStatus = run.status;
        writeState(state);
        emitRun(run);
        emitState();
      }
    })();

    return publicRun(run);
  }

  function upsertJob(payload = {}) {
    const p = payload && typeof payload === 'object' ? payload : {};
    let job = p.id ? state.jobs.find((j) => j.id === p.id) : null;
    const isNew = !job;
    if (!job) {
      const id = String(p.id || makeId('job')).trim();
      job = {
        id,
        name: '新定时任务',
        type: 'conductor-task',
        enabled: false,
        scheduleMode: 'manual',
        intervalMin: 60,
        maxTargets: 1,
        prompt: '',
        createdAt: nowMs(),
        nextRunAt: null,
        lastRunAt: null,
        lastStatus: '',
      };
      state.jobs.push(job);
    }
    if (p.name !== undefined) job.name = String(p.name || '未命名任务').slice(0, 80);
    if (p.type !== undefined) {
      if (!['free-model-farm', 'conductor-task'].includes(p.type)) throw new Error('不支持的任务类型：' + p.type);
      job.type = p.type;
    }
    if (p.prompt !== undefined) job.prompt = String(p.prompt || '').slice(0, 4000);
    if (p.maxTargets !== undefined) job.maxTargets = clampInt(p.maxTargets, 1, 20, 1);
    let intervalChanged = false;
    if (p.intervalMin !== undefined) {
      const v = clampInt(p.intervalMin, 1, 10080, 60);
      if (v !== job.intervalMin) intervalChanged = true;
      job.intervalMin = v;
    }
    let modeChanged = false;
    if (p.scheduleMode !== undefined) {
      if (!['manual', 'interval'].includes(p.scheduleMode)) throw new Error('不支持的调度模式：' + p.scheduleMode);
      if (p.scheduleMode !== job.scheduleMode) modeChanged = true;
      job.scheduleMode = p.scheduleMode;
    }
    if (p.enabled !== undefined) job.enabled = !!p.enabled;
    if (job.scheduleMode === 'manual') {
      job.enabled = false;
      job.nextRunAt = null;
    } else if (job.enabled) {
      const intervalMs = Math.max(1, Number(job.intervalMin) || 60) * 60000;
      if (isNew || modeChanged || intervalChanged || !job.nextRunAt || job.nextRunAt <= 0) {
        job.nextRunAt = nowMs() + intervalMs;
      }
    } else {
      job.nextRunAt = null;
    }
    writeState(state);
    emitState();
    return publicJob(job, { running: activeRuns.has(job.id), intervalMs: Math.max(1, Number(job.intervalMin) || 60) * 60000 });
  }

  function deleteJob(id) {
    if (activeRuns.has(id)) throw new Error('任务正在执行中，暂不能删除');
    const idx = state.jobs.findIndex((j) => j.id === id);
    if (idx < 0) throw new Error('任务不存在：' + id);
    state.jobs.splice(idx, 1);
    writeState(state);
    emitState();
    return { ok: true };
  }

  function clearRuns() {
    state.runs = state.runs.filter((r) => r && r.status === 'running');
    writeState(state);
    emitState();
    return { ok: true };
  }

  function buildState() {
    const jobs = state.jobs.map((j) =>
      publicJob(j, {
        running: activeRuns.has(j.id),
        intervalMs: Math.max(1, Number(j.intervalMin) || 60) * 60000,
      })
    );
    const all = allFreeTargets();
    const now = nowMs();
    const available = all.filter((t) => !isCooling(t, now));
    const list = available.length ? available : all;
    return {
      jobs,
      runs: state.runs
        .slice()
        .reverse()
        .slice(0, 80)
        .map(publicRun),
      freeTargets: {
        total: all.length,
        available: available.length,
        cooling: all.length - available.length,
        preview: list.slice(0, 30).map((t) => ({ providerId: t.providerId, model: t.model })),
      },
      serverTime: now,
    };
  }

  function tick() {
    if (closed) return;
    const now = nowMs();
    let changed = false;
    for (const job of state.jobs) {
      if (!job || !job.enabled || job.scheduleMode !== 'interval') continue;
      const intervalMs = Math.max(1, Number(job.intervalMin) || 60) * 60000;
      if (!job.nextRunAt) {
        job.nextRunAt = now + intervalMs;
        changed = true;
        continue;
      }
      if (now >= job.nextRunAt && !activeRuns.has(job.id)) {
        job.nextRunAt = now + intervalMs;
        changed = true;
        triggerJob(job.id, 'schedule').catch((e) => ctx.log('scheduled trigger failed', e && e.message));
      }
    }
    if (changed) writeState(state);
  }

  ctx.handle('getState', () => buildState());
  ctx.handle('runJob', async (payload) => {
    const id = String((payload && payload.id) || '').trim();
    if (!id) throw new Error('缺少任务 id');
    const run = await triggerJob(id, 'manual');
    return { ok: true, runId: run.id, run };
  });
  ctx.handle('saveJob', (payload) => upsertJob(payload));
  ctx.handle('deleteJob', (payload) => deleteJob(String((payload && payload.id) || '')));
  ctx.handle('clearRuns', () => clearRuns());
  ctx.handle('refreshTargets', () => {
    emitState();
    return buildState().freeTargets;
  });

  timer = setInterval(tick, TICK_MS);
  tick();
  writeState(state);
  ctx.log('scheduler plugin activated; jobs=' + state.jobs.length + ', runs=' + state.runs.length);

  return function deactivate() {
    closed = true;
    if (timer) clearInterval(timer);
    timer = null;
    ctx.log('scheduler plugin deactivated');
  };
};
