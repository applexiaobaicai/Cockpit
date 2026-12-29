/**
 * Token 吞吐量插件（实时，只读运行日志）
 *
 * 动作：
 * - getThroughput({ conductorId?, window?: 5 | 15 | 60 }) →
 *   {
 *     nowTokensPerSec,                    // 选定窗口的全局当前吞吐（output tokens/s）
 *     windowSec,                          // 生效窗口（5/15/60，默认 15）
 *     windows: { w5, w15, w60 },          // 三个窗口的 tokens/s
 *     activeRuns: [{ runId, title, status, tokensPerSec, outputTokens, lastUsageAt }],
 *     series: [{ ts, tokensPerSec }],     // 最近 60s，2s 粒度（30 点），ts 为桶起点毫秒
 *     granularityMs: 2000,
 *     idle,                               // 选定窗口内没有任何 usage 行 → true，此时 nowTokensPerSec = 0
 *     conductorId, at,
 *   }
 *
 * 口径（唯一数据源：运行日志里带时间戳的 [usage] 行，写入点 electron/lib/orchestrator.js 的 [usage] 日志行；标签/字段名由宿主经 ctx.usageFormat 下发）：
 *   [2026-12-24T06:07:46.752Z] [usage] step=1 input=40531 output=276 reasoning=87 cacheRead=0 cacheWrite=0 total=40807
 * - tokens/s 按 **output**（模型每秒产出的 token）计：窗口内 output 之和 / 窗口秒数；
 *   total 含 input/cache 读取（上下文灌入），不等于"产出"，故不采用。
 * - 只统计本工作 / conductor 自己的 runs：runs 一律经 ctx.runs(conductorId) 取（conductorId 来自 payload，
 *   缺省回退读 conductors.json 的 activeId，再回退 'conductor'；不传空串去扫全部 conductor 的 runs）。
 * - 只读日志文件：不改 orchestrator；只注册一个 2s 的轻量 tick 推送定时器（不读文件、不算数据），每次 handler 调用按 (ino, size, mtime) 增量读（只读新追加的字节），
 *   首次最多回读文件尾部 2MB。
 * - 边界：日志轮转（inode 变化）/截断（size 变小）→ 重置缓存重读；空文件、缺文件、提前结束的残缺行、字段不全的
 *   `[usage]` 行一律跳过；任何异常都不外抛（降级为 idle 空态）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const WINDOWS = [5, 15, 60];
const DEFAULT_WINDOW = 15;
const SERIES_MS = 60 * 1000;
const GRANULARITY_MS = 2000;
const PUSH_INTERVAL_MS = 2000; // 推送 tick 间隔（面板/头部改由插件推送驱动）
const RETENTION_MS = 10 * 60 * 1000; // 事件缓存保留时长（最近 10 分钟）
const RECENT_RUN_MS = 60 * 1000; // 非 running 的 run：开始/结束在 60s 内才纳入候选
const MAX_FIRST_READ = 2 * 1024 * 1024; // 首次打开日志最多回读尾部 2MB
const MAX_READ_PER_CALL = 4 * 1024 * 1024; // 单次调用最多读取字节数
const READ_CHUNK = 256 * 1024;

// 行首锚定：仅匹配 appendRunLog 写入的 "[<ISO 时间戳>] [<usageFormat.tag>] ..." 行；
// 不会误命中工具结果/JSON 行里出现的 "[usage]" 字样（那些行以 "[<ISO>] [tool-result]" 或 "{" 开头）。
// 标签与产出字段名的真值由宿主经 ctx.usageFormat 下发（activate 时按它重建下面两个正则，缺省用默认值）。
let USAGE_LINE_RE = /^\[([^\]]{10,40})\]\s+\[usage\]\s+(.*)$/;
const STEP_RE = /\bstep=\d+/;
let OUTPUT_RE = /\boutput=(-?\d+(?:\.\d+)?)/;

/** logPath -> { ino, offset, skipHead, events: [{ ts, output }], seenSize, seenMtime } */
const logCache = new Map();

function round1(n) {
  return Math.round(n * 10) / 10;
}

function parseUsageLine(line) {
  const s = String(line || '').trim();
  if (!s || s[0] !== '[') return null;
  const m = USAGE_LINE_RE.exec(s);
  if (!m) return null;
  const ts = Date.parse(m[1]);
  if (!Number.isFinite(ts)) return null;
  const rest = m[2] || '';
  if (!STEP_RE.test(rest)) return null;
  const om = OUTPUT_RE.exec(rest);
  if (!om) return null;
  const output = Number(om[1]);
  if (!Number.isFinite(output) || output < 0) return null;
  return { ts, output };
}

/**
 * 增量读取一个运行日志里的 usage 事件；任何 IO / 解析问题都返回已有缓存（或 null），不抛异常。
 */
function scanLog(logPath, now) {
  let st;
  try {
    st = fs.statSync(logPath);
  } catch {
    logCache.delete(logPath);
    return null;
  }
  if (!st.isFile()) return null;

  let c = logCache.get(logPath);
  if (!c) {
    const start = st.size > MAX_FIRST_READ ? st.size - MAX_FIRST_READ : 0;
    c = { ino: st.ino, offset: start, skipHead: start > 0, events: [], seenSize: -1, seenMtime: -1 };
    logCache.set(logPath, c);
  }
  // 轮转 / 截断：inode 变了或文件变小 → 重置缓存重读
  if (c.ino !== st.ino || st.size < c.offset) {
    c.ino = st.ino;
    c.offset = 0;
    c.skipHead = false;
    c.events = [];
    c.seenSize = -1;
    c.seenMtime = -1;
  }

  if (st.size !== c.seenSize || st.mtimeMs !== c.seenMtime) {
    let fd = null;
    try {
      fd = fs.openSync(logPath, 'r');
      let budget = MAX_READ_PER_CALL;
      while (c.offset < st.size && budget > 0) {
        const want = Math.min(st.size - c.offset, READ_CHUNK, budget);
        const buf = Buffer.alloc(want);
        const n = fs.readSync(fd, buf, 0, want, c.offset);
        if (n <= 0) break;
        budget -= n;
        const slice = buf.subarray(0, n);
        let startIdx = 0;
        if (c.skipHead) {
          // 首次从文件中段开始读：丢弃到第一个换行为止的半行
          const nl = slice.indexOf(0x0a);
          if (nl === -1) {
            c.offset += n;
            continue;
          }
          startIdx = nl + 1;
          c.skipHead = false;
        }
        const lastNl = slice.lastIndexOf(0x0a);
        if (lastNl < startIdx) {
          // 本块内没有完整行（超长行）：保守跳过，避免死循环
          c.offset += n;
          continue;
        }
        const complete = slice.subarray(startIdx, lastNl + 1);
        // 只消费到最后一个换行：未写完的半行留到下次（换行是 ASCII 边界，UTF-8 多字节安全）
        c.offset += lastNl + 1;
        for (const raw of complete.toString('utf8').split('\n')) {
          const ev = parseUsageLine(raw);
          if (ev) c.events.push(ev);
        }
      }
    } catch {
      /* 读失败：保留已有缓存 */
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
    c.seenSize = st.size;
    c.seenMtime = st.mtimeMs;
  }

  // 丢弃过期事件
  const cutoff = now - RETENTION_MS;
  if (c.events.length && c.events[0].ts < cutoff) {
    c.events = c.events.filter((e) => e.ts >= cutoff);
  }
  return c.events;
}

function sumOutput(events, now, sec) {
  const from = now - sec * 1000;
  let out = 0;
  for (const e of events) {
    if (e.ts > from && e.ts <= now) out += e.output;
  }
  return out;
}

function hasEventInWindow(events, now, sec) {
  const from = now - sec * 1000;
  for (const e of events) {
    if (e.ts > from && e.ts <= now) return true;
  }
  return false;
}

function lastEventAt(events) {
  let last = null;
  for (const e of events) {
    if (last === null || e.ts > last) last = e.ts;
  }
  return last;
}

// 工作根目录：由宿主 ctx.orchestratorRoot() 注入（缺省回退 ~/.cockpit/orchestrator）
let HOST_ORCH_ROOT = '';

// 宿主 ctx 引用（activate 时注入）：主路径走 ctx.logsDir()/ctx.activeConductorId()，旧宿主无这两个方法时回退磁盘布局
let HOST_CTX = null;

function defaultOrchRoot() {
  return HOST_ORCH_ROOT || path.join(os.homedir(), '.cockpit', 'orchestrator');
}

function readActiveConductorId() {
  try {
    const f = path.join(defaultOrchRoot(), 'conductors.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (j && j.activeId) return String(j.activeId);
  } catch {
    /* ignore */
  }
  return '';
}

function resolveConductorId(payload) {
  const given = payload && payload.conductorId !== undefined && payload.conductorId !== null ? String(payload.conductorId).trim() : '';
  if (given) return given;
  if (HOST_CTX && typeof HOST_CTX.activeConductorId === 'function') {
    const v = HOST_CTX.activeConductorId();
    if (v) return String(v);
  }
  return readActiveConductorId() || 'conductor';
}

/**
 * 日志目录：优先由 run.resultFile 反推（publicRun 的 resultFile = <logsDir>/<runId>.result.txt，orchestrator.js:227-229），
 * 其次取宿主 ctx.logsDir()，再回退 orchestrator 默认 logs 目录（orchestrator.js:113-114）。
 */
function resolveLogsDir(runs) {
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r) continue;
    const rf = typeof r.resultFile === 'string' ? r.resultFile : '';
    if (rf) return path.dirname(rf);
    const lp = typeof r.logPath === 'string' ? r.logPath : '';
    if (lp) return path.dirname(lp);
  }
  if (HOST_CTX && typeof HOST_CTX.logsDir === 'function') {
    const d = HOST_CTX.logsDir();
    if (d) return d;
  }
  return path.join(defaultOrchRoot(), 'logs');
}

function logPathFor(run, logsDir) {
  const direct = run && typeof run.logPath === 'string' ? run.logPath : '';
  if (direct) return direct;
  const id = run && run.id ? String(run.id) : '';
  if (!id || /[\\/]/.test(id)) return '';
  return logsDir ? path.join(logsDir, `${id}.log`) : '';
}

function emptyResult(payload) {
  const w = Number(payload && payload.window);
  const windowSec = WINDOWS.includes(w) ? w : DEFAULT_WINDOW;
  return {
    nowTokensPerSec: 0,
    windowSec,
    windows: { w5: 0, w15: 0, w60: 0 },
    activeRuns: [],
    series: [],
    granularityMs: GRANULARITY_MS,
    idle: true,
    conductorId: '',
    at: Date.now(),
  };
}

function buildResult(payload, runsOf) {
  const now = Date.now();
  const opts = payload && typeof payload === 'object' ? payload : {};
  const w = Number(opts.window);
  const windowSec = WINDOWS.includes(w) ? w : DEFAULT_WINDOW;
  const conductorId = resolveConductorId(opts);

  let runs = [];
  try {
    const list = runsOf(conductorId);
    runs = Array.isArray(list) ? list : [];
  } catch {
    runs = [];
  }
  const logsDir = resolveLogsDir(runs);

  // 候选 run：正在运行，或开始/结束在最近 60s 内（其余 run 不可能贡献窗口内事件）
  const perRun = [];
  for (const r of runs) {
    if (!r || !r.id) continue;
    const status = String(r.status || '');
    const running = status === 'running';
    const startedAt = Number(r.startedAt) || 0;
    const endedAt = Number(r.endedAt) || 0;
    const recent = (endedAt && now - endedAt <= RECENT_RUN_MS) || (startedAt && now - startedAt <= RECENT_RUN_MS);
    if (!running && !recent) continue;
    const lp = logPathFor(r, logsDir);
    if (!lp) continue;
    const events = scanLog(lp, now) || [];
    perRun.push({
      run: r,
      running,
      status: status || (running ? 'running' : 'done'),
      events,
      lastUsageAt: lastEventAt(events),
    });
  }

  const allEvents = [];
  for (const pr of perRun) {
    for (const e of pr.events) allEvents.push(e);
  }

  const windows = {};
  for (const sec of WINDOWS) windows['w' + sec] = round1(sumOutput(allEvents, now, sec) / sec);
  const anyInWindow = hasEventInWindow(allEvents, now, windowSec);
  const idle = !anyInWindow;
  const nowTokensPerSec = idle ? 0 : windows['w' + windowSec];

  const activeRuns = [];
  for (const pr of perRun) {
    const recentlyUsed = pr.lastUsageAt !== null && now - pr.lastUsageAt <= RECENT_RUN_MS;
    if (!pr.running && !recentlyUsed) continue;
    const outputTokens = sumOutput(pr.events, now, windowSec);
    activeRuns.push({
      runId: String(pr.run.id),
      title: String(pr.run.title || ''),
      status: pr.status,
      tokensPerSec: round1(outputTokens / windowSec),
      outputTokens,
      lastUsageAt: pr.lastUsageAt,
    });
  }
  activeRuns.sort((a, b) => {
    const ar = a.status === 'running' ? 1 : 0;
    const br = b.status === 'running' ? 1 : 0;
    if (ar !== br) return br - ar;
    if (b.tokensPerSec !== a.tokensPerSec) return b.tokensPerSec - a.tokensPerSec;
    return (b.lastUsageAt || 0) - (a.lastUsageAt || 0);
  });

  // 近 60s 序列：2s 一个桶，桶边界对齐到 GRANULARITY_MS 的整数倍
  const buckets = Math.round(SERIES_MS / GRANULARITY_MS);
  const end = Math.floor(now / GRANULARITY_MS) * GRANULARITY_MS;
  const start = end - buckets * GRANULARITY_MS;
  const sums = new Array(buckets).fill(0);
  for (const e of allEvents) {
    if (e.ts <= start || e.ts > end) continue;
    let i = Math.floor((e.ts - start) / GRANULARITY_MS);
    if (i < 0) i = 0;
    if (i >= buckets) i = buckets - 1;
    sums[i] += e.output;
  }
  const series = [];
  for (let i = 0; i < buckets; i++) {
    series.push({ ts: start + i * GRANULARITY_MS, tokensPerSec: round1(sums[i] / (GRANULARITY_MS / 1000)) });
  }

  return {
    nowTokensPerSec,
    windowSec,
    windows,
    activeRuns,
    series,
    granularityMs: GRANULARITY_MS,
    idle,
    conductorId,
    at: now,
  };
}

module.exports.activate = function activate(ctx) {
  // 宿主 ctx 引用：日志目录与活跃工作 id 主路径走 ctx（旧宿主无对应方法时回退磁盘布局）
  HOST_CTX = ctx || null;
  // 宿主下发的数据根 / [usage] 行格式（缺省则沿用本文件默认值）
  const hostRoot = ctx && typeof ctx.orchestratorRoot === 'function' ? ctx.orchestratorRoot() : '';
  if (hostRoot) HOST_ORCH_ROOT = String(hostRoot);
  const fmt = (ctx && ctx.usageFormat) || {};
  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  USAGE_LINE_RE = new RegExp('^\\[([^\\]]{10,40})\\]\\s+\\[' + esc(fmt.tag || 'usage') + '\\]\\s+(.*)$');
  OUTPUT_RE = new RegExp('\\b' + esc(fmt.outputField || 'output') + '=(-?\\d+(?:\\.\\d+)?)');

  const runsOf = (conductorId) => {
    try {
      // 优先用宿主的轻量投影（不含 result/resultFile，不触发 existsSync）；旧宿主无该方法时回退 ctx.runs
      const list =
        ctx && typeof ctx.runsSummary === 'function'
          ? ctx.runsSummary(conductorId)
          : ctx && typeof ctx.runs === 'function'
            ? ctx.runs(conductorId)
            : [];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };

  ctx.handle('getThroughput', (payload) => {
    try {
      return buildResult(payload, runsOf);
    } catch (e) {
      try {
        if (ctx && typeof ctx.log === 'function') ctx.log('getThroughput failed:', (e && e.message) || e);
      } catch {
        /* ignore */
      }
      return emptyResult(payload);
    }
  });

  // 推送通道：每 PUSH_INTERVAL_MS 发一次轻量 tick（不读文件、不算数据），渲染侧收到后自行 getThroughput 取数。
  // 旧宿主不提供 ctx.emit 时不注册定时器（无消费者，且避免定时器阻止进程退出）。
  let pushTimer = null;
  if (ctx && typeof ctx.emit === 'function') {
    pushTimer = setInterval(() => {
      try {
        ctx.emit({ type: 'tick' });
      } catch {
        /* ignore */
      }
    }, PUSH_INTERVAL_MS);
  }

  if (ctx && typeof ctx.log === 'function') ctx.log('token-throughput plugin activated');
  return function deactivate() {
    if (pushTimer) clearInterval(pushTimer);
    logCache.clear();
    try {
      if (ctx && typeof ctx.log === 'function') ctx.log('token-throughput plugin deactivated');
    } catch {
      /* ignore */
    }
  };
};
