const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { EventEmitter } = require('events');
const { execFile, spawn } = require('child_process');
const store = require('./store');
const llm = require('./llm');
const attach = require('./attachments');
const usageParser = require('./usage');
const skills = require('./skills');
const memoryBridge = require('./memory-integration');
const memoryStore = require('./memory-store');
const agentTools = require('./agent-tools');
const tools = require('./tools');
const { sqlQuote } = require('./sql');
const { writeAtomic } = require('./atomic-write');
const opencodeDb = require('./opencode-db');

/**
 * 总控台 · 全局工作编排引擎
 *
 * 设计：
 * - 工作聊天**直连模型**（OpenAI 兼容流式 API，真正逐字），工具调用接通本地“派发总线”；
 * - 本地 HTTP 派发总线（/cockpit/*）+ 前端 UI 都能创建/查询/中止任务；
 * - 任务支持多种工具：opencode（原生会话）、以及本机可用的任意 CLI agent（claude/omp/cursor/codex/pi…）；
 * - 完成回调：OpenCode 子会话靠 /session/status 轮询判定 idle；CLI 子进程靠 exit 事件；统一由定时检查器收口。
 *   下级任务完成后把“完成提示”注入工作对话，让它总结，同时把结果回写到看板。
 */

const AGENT_LABELS = {
  opencode: 'OpenCode',
  claude: 'Claude Code',
  omp: 'oh-my-pi',
  cursor: 'Cursor Agent',
  codex: 'Codex',
  pi: 'pi',
  gemini: 'Gemini',
  aider: 'Aider',
};
const CLI_CANDIDATES = ['opencode', 'claude', 'omp', 'cursor', 'codex', 'pi', 'gemini', 'aider'];
const MAX_TAIL = 8000;
const CHECK_INTERVAL = 3000;
const MAX_TASK_DEPTH = 6;
const MAX_WAKE_CHAIN = 10;
// 空响应（无文本 + 无工具调用 + 无推理）自动重试：次数上限与退避基数（第 n 次重试等待 n×基数）
const EMPTY_RESPONSE_MAX_RETRIES = 2;
const EMPTY_RESPONSE_RETRY_BACKOFF_MS = 1500;
// 子树收集深度上限（异常数据兜底；visited Set 已防循环引用）
const MAX_RUN_TREE_DEPTH = 32;
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
// 聊天框草稿（按 conductorId 隔离）：文字 + 附件图片落盘到 <conductorDir>/draft.json 与 draft-attachments/
const DRAFT_MAX_TEXT_CHARS = 200 * 1024;
const DRAFT_MAX_ATTACHMENTS = 12;
const DRAFT_MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const DRAFT_MAX_TOTAL_BYTES = 24 * 1024 * 1024;
// 上下文压缩（“舍远取近”，类似人类记忆）：
// - 原始会话/tool 记录完整保留，不设范围上限（messages.json / 内存 / 工具调用轮数均不截断）
// - 仅在发给模型时压缩：最近对话保留原文（近景记忆），更早对话压缩为长期记忆（越早越简略，最终淡化）
const RECENT_CONTEXT_CHARS = 32000;
const MEMORY_CONTEXT_CHARS = 8000;
// M4c：回合结束/定期衰减与 consolidation 的最小间隔（1 小时 ≈ 最短半衰期 L1=6h 的 1/6；窗口内重复回合结束不重复衰减）
const MEMORY_DECAY_WINDOW_MS = 60 * 60 * 1000;
// 单条消息进入“模型上下文视图”的上限（仅压缩发给模型的内容，会话原始记录与工具执行不做任何范围限制）
const TOOL_VIEW_CHARS = 3200;      // 工具结果：保留开头 2000 + 结尾 800，其余省略并标注
const ASSISTANT_VIEW_CHARS = 9000; // 超长助手回复的模型视图上限
const USER_VIEW_CHARS = 24000;     // 超长用户消息的模型视图上限
// run 输出精简 + 结果落盘：默认只回传尾部预览，全量写入 logs/<runId>.result.txt（?full=1 或 ?full=true 时读回）
const RESULT_PREVIEW_CHARS = 2000; // 精简 run 的 result / resultPreview / logTail 保留的尾部长度
// 布尔型查询参数解析（如 ?full=1 / ?full=true）：大小写不敏感接受 1 / true；缺省、空、0、false 等一律 false
function isTruthyQuery(v) {
  return /^(1|true)$/i.test(String(v == null ? '' : v).trim());
}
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
// 空 result 落盘占位前缀：已结束但 result 为空的 run 也落盘一行占位说明（内容契约见 saveRunResultFile）
const RESULT_PLACEHOLDER_PREFIX = '【空结果占位】';
// 工具结果入 history 前的截断阈值：超过则保留头 1000 + 尾 800，全文写 logs/tool-<runId>-<序号>.log
const TOOL_RESULT_MAX_CHARS = 4000;
const TOOL_RESULT_HEAD_CHARS = 1000;
const TOOL_RESULT_TAIL_CHARS = 800;
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

function imageMarker(card) {
  const alt = String(card.caption || 'image').replace(/[\[\]\n\r]/g, ' ').slice(0, 80) || 'image';
  const scheme = card.kind === 'file' ? 'file' : 'url';
  return `![${alt}](cockpit-image://${scheme}/${encodeURIComponent(card.src)})`;
}

class Orchestrator extends EventEmitter {
  constructor() {
    super();
    this.opts = {};
    this.root = '';
    this.workspace = '';
    this.logsDir = '';
    this.binCache = new Map();
    this.server = null; // { proc, port, base }
    this.bus = null; // { server, port, base }
    this.conductorId = null;
    this.conductors = new Map();
    this.busTokens = new Map();
    this.busTokenToConductor = new Map();
    this.imageCache = new Map();
    this.conductorsDir = '';
    this.conductorsIndexFile = '';
    this.runs = new Map();
    this.usageCache = new Map();
    // W8-M45：已尝试过用量解析的终态 run（WeakSet，不落盘、不进 runView/persistedRun）
    this.usageFinal = new WeakSet();
    this.resultFileCache = new Map();
    this.checker = null;
    this.ensuring = null;
    this.persistTimer = null;
    this.readyFlag = false;
    this.chatFile = '';
    this.activeTurnImages = null;
    // 主 Agent（工作）当前进行中的回合：runId(cn_) -> { conductorId, ctrl, startedAt, aborted }
    // 供 abortConductorTurn(conductorId) 随时中止该工作正在请求模型的那一轮（幂等）
    this.activeTurns = new Map();
    // M4b：碎片激活后同步提升 refs 关联的长期记忆条目权重（onActivated 钩子见 onFragmentsActivated）
    this.ensureMemory();
  }

  init(opts = {}) {
    this.opts = opts;
    this.root = path.join(opts.root || os.homedir(), '.cockpit', 'orchestrator');
    this.workspace = path.join(this.root, 'workspace');
    this.logsDir = path.join(this.root, 'logs');
    this.uploadsDir = path.join(this.root, 'uploads');
    this.conductorsDir = path.join(this.root, 'conductors');
    this.conductorsIndexFile = path.join(this.root, 'conductors.json');
    this.subagentSessionsDir = path.join(this.root, 'subagent-sessions');
    for (const d of [this.root, this.workspace, this.logsDir, this.uploadsDir, this.conductorsDir, this.subagentSessionsDir]) {
      try {
        fs.mkdirSync(d, { recursive: true });
      } catch {
        /* ignore */
      }
    }
    this.chatFile = path.join(this.root, 'conductor-chat.json');
    this.loadConductors();
    // 载入历史运行记录（重启后标记为 interrupted）
    // W7-6：run 记录优先读独立文件 orchestrator-runs.json；读不到（老数据/文件缺失）回退 devdeck.json 的 orchestrator.runs
    const saved = store.read().orchestrator || {};
    const savedRuns = store.readRuns();
    for (const r of savedRuns || saved.runs || []) {
      const run = { ...r, child: null };
      if (run.status === 'running' || run.status === 'queued') {
        run.status = 'interrupted';
        run.error = run.error || '应用重启，运行被中断';
      }
      this.runs.set(run.id, run);
      // 清理上一次实例遗留的孤儿进程（正常由 exit 收尾，这里兜底）
      if (run.pid && run.status === 'interrupted') {
        try {
          process.kill(run.pid, 'SIGTERM');
        } catch {
          /* ignore */
        }
      }
    }
    // 清理上次实例遗留的“工作消息运行”孤儿进程
    const pidsFile = path.join(this.root, 'conductor.pids');
    try {
      const old = String(fs.readFileSync(pidsFile, 'utf8') || '')
        .split('\n')
        .map((x) => Number(x.trim()))
        .filter((x) => x > 0);
      for (const pid of old) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* ignore */
        }
      }
      fs.writeFileSync(pidsFile, '', 'utf8');
    } catch {
      /* ignore */
    }
    this.startBus();
    return this;
  }

  // ---------- 基础工具 ----------
  send(channel, payload) {
    try {
      this.opts.send && this.opts.send(channel, payload);
    } catch {
      /* ignore */
    }
  }

  emitRun(run) {
    this.send('orchestrator:update', { type: 'run', run: this.publicRun(run) });
  }

  emitAll() {
    this.send('orchestrator:update', { type: 'runs', runs: this.listRuns() });
  }

  // 从运行日志按需补解析用量（已结束的旧 run 也适用）；usage 解析结果按 (mtimeMs,size) 缓存在 usageCache
  parseRunLogUsage(logPath) {
    if (!logPath) return null;
    try {
      const st = fs.statSync(logPath);
      const cached = this.usageCache.get(logPath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.usage;
      const usage = usageParser.parseUsageFromFile(logPath);
      this.usageCache.set(logPath, { mtimeMs: st.mtimeMs, size: st.size, usage });
      return usage;
    } catch {
      return null;
    }
  }

  ensureRunUsage(run) {
    if (!run || run.usage) return run ? run.usage || null : null;
    if (run.status === 'running') return null;
    // W8-M45：终态 run 解析过一次就不再重复（日志里没有用量事件时 usage 恒为 null，否则每次调用都要重跑 statSync）
    if (this.usageFinal.has(run)) return null;
    const logPath = run.logPath || (this.logsDir ? path.join(this.logsDir, `${run.id}.log`) : '');
    if (!logPath || !fs.existsSync(logPath)) return null;
    const u = this.parseRunLogUsage(logPath);
    this.usageFinal.add(run);
    if (u) {
      run.usage = u;
      if (!run.logPath) run.logPath = logPath;
    }
    return u || null;
  }

  // 汇总用量（供插件/仪表盘；口径见 usage.js 注释）
  usageSummary(conductorId) {
    const want = conductorId ? String(conductorId) : '';
    const runs = [...this.runs.values()]
      .filter((r) => !want || String(r.conductorId || 'conductor') === want)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    for (const r of runs) this.ensureRunUsage(r);
    return usageParser.summarizeUsage(runs);
  }

  resultFileRelPath(runId) {
    return `logs/${runId}.result.txt`;
  }

  resultFilePath(runId) {
    return this.logsDir ? path.join(this.logsDir, `${runId}.result.txt`) : '';
  }

  // 已结束 run 的 result 落盘（幂等：覆盖写；运行中不落盘）
  // 文件内容契约（logs/<runId>.result.txt，utf8，不加额外换行）：
  //   - result 非空白：文件内容 === 全量 result 原文
  //   - result 为空/空白（error、abort、空输出等）：文件内容 === 单行占位说明，形如
  //     【空结果占位】run=<runId>｜状态=<status>｜原因=<run.error 压缩空白后截断 500 字，缺省为「未记录错误信息（result 为空）」>
  //   占位说明以 RESULT_PLACEHOLDER_PREFIX 开头，publicRun(full) 读回后以 resultIsPlaceholder=true 标注，不当作模型输出
  saveRunResultFile(run) {
    if (!run || !run.id) return '';
    if (run.status === 'running') return ''; // 运行中不产生 result 文件
    const file = this.resultFilePath(run.id);
    if (!file) return '';
    const text = String(run.result == null ? '' : run.result);
    const content = text.trim() ? text : this.buildEmptyResultPlaceholder(run);
    try {
      fs.writeFileSync(file, content, 'utf8');
    } catch {
      return '';
    }
    // 结果文件刚写入/覆盖：清掉 resultFileExists 的缓存，避免读到旧的 false
    this.resultFileCache.delete(run.id);
    return this.resultFileRelPath(run.id);
  }

  // 空 result 的单行占位说明（文件内容契约见 saveRunResultFile）
  buildEmptyResultPlaceholder(run) {
    const id = String((run && run.id) || '');
    const status = String((run && run.status) || 'unknown');
    const reasonRaw = String((run && run.error) || '').replace(/\s+/g, ' ').trim();
    const reason = reasonRaw ? reasonRaw.slice(0, 500) : '未记录错误信息（result 为空）';
    return `${RESULT_PLACEHOLDER_PREFIX}run=${id}｜状态=${status}｜原因=${reason}`;
  }

  isResultPlaceholder(text) {
    return typeof text === 'string' && text.startsWith(RESULT_PLACEHOLDER_PREFIX);
  }

  resultFileExists(runId) {
    const hit = this.resultFileCache.get(runId);
    if (hit !== undefined) return hit;
    const file = this.resultFilePath(runId);
    if (!file) return false;
    let ok = false;
    try {
      ok = fs.existsSync(file);
    } catch {
      ok = false;
    }
    const r = this.runs.get(runId);
    const terminal = !r || r.status !== 'running'; // 只在终态缓存（运行中结果文件可能刚创建）
    if (terminal) this.resultFileCache.set(runId, ok);
    return ok;
  }

  readRunResultFile(runId) {
    const file = this.resultFilePath(runId);
    if (!file) return '';
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  }

  // 只读文件尾部（按字节 seek 后 read，避免整份同步读）：最多返回最后 maxChars 个字符
  readFileTail(filePath, maxChars = RESULT_PREVIEW_CHARS) {
    if (!filePath) return '';
    let fd = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const size = fs.fstatSync(fd).size;
      if (size <= 0) return '';
      // utf8 单字符最多 4 字节：按 maxChars*4 估读尾部字节即可覆盖 maxChars 个字符
      const wantBytes = Math.min(size, Math.max(4096, maxChars * 4));
      const buf = Buffer.allocUnsafe(wantBytes);
      const read = fs.readSync(fd, buf, 0, wantBytes, size - wantBytes);
      const text = buf.toString('utf8', 0, read);
      return text.length > maxChars ? text.slice(-maxChars) : text;
    } catch {
      return '';
    } finally {
      if (fd != null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  runLogPath(run) {
    if (!run) return '';
    return run.logPath || (this.logsDir ? path.join(this.logsDir, `${run.id}.log`) : '');
  }

  // run 的公共视图字段（不含 result 及其投影；publicRun / persistedRun 复用）
  runView(r) {
    if (r.status !== 'running') this.ensureRunUsage(r);
    return {
      id: r.id,
      title: r.title,
      project: r.project,
      tool: r.tool,
      requestedTool: r.requestedTool || r.tool,
      mode: r.mode || (r.pid || r.tool !== 'direct' ? 'cli' : 'direct'),
      status: r.status,
      sessionId: r.sessionId || null,
      pid: r.pid || null,
      startedAt: r.startedAt,
      endedAt: r.endedAt || null,
      error: r.error || '',
      source: r.source || null,
      parentId: r.parentId || null,
      rootId: r.rootId || r.conductorId || 'conductor',
      conductorId: r.conductorId || 'conductor',
      depth: r.depth || 0,
      callbackTargets: Array.isArray(r.callbackTargets) && r.callbackTargets.length ? r.callbackTargets : [r.parentId || 'conductor'],
      callbacks: Array.isArray(r.callbacks)
        ? r.callbacks.slice(-50).map((c) => ({ ...c, text: String(c.text || '').slice(-2000) }))
        : [],
      // 中止回调的只通知记录（仅通知、未唤醒目标），供查询与界面核对
      notifyCallbacks: Array.isArray(r.notifyCallbacks)
        ? r.notifyCallbacks.slice(-20).map((c) => ({ ...c, text: String(c.text || '').slice(-2000) }))
        : [],
      wakeDepth: r.wakeDepth || 0,
      prompt: r.prompt || '',
      // usage 字段口径见 electron/lib/usage.js 顶部注释；无用量事件时为 null
      usage: r.usage || null,
    };
  }

  // 对外投影：默认精简（result 填尾部 RESULT_PREVIEW_CHARS 截断版，兼容前端 r.result.slice(-2000) 与 list_runs）。
  // opts.full=true（/cockpit/runs?full=1|true、/cockpit/run?id=..&full=1|true、listRuns(cid,{full:true})）→ 从 logs/<runId>.result.txt 读回全量。
  // 空 result 的已结束 run：落盘文件是单行占位说明（见 saveRunResultFile），full 读回时 result 即该说明且 resultIsPlaceholder=true；resultChars 仍为真实 result 长度（0）。
  // logTail 默认不返回；仅 full 或 opts.logTail=true 时按“只读文件尾部”取（不整份同步读日志）。
  publicRun(r, opts = {}) {
    if (!r) return null;
    const fullResult = String(r.result || '');
    const full = !!(opts && opts.full);
    const fileText = full ? this.readRunResultFile(r.id) : '';
    const resultIsPlaceholder = full && this.isResultPlaceholder(fileText);
    const result = full ? fileText || fullResult : fullResult.slice(-RESULT_PREVIEW_CHARS);
    const hasResultFile = !!fullResult || this.resultFileExists(r.id);
    const out = {
      ...this.runView(r),
      result,
      resultPreview: fullResult.slice(-RESULT_PREVIEW_CHARS),
      resultChars: fullResult.length,
      // 绝对路径（与 this.logsDir 一致）；?full=1|true / list_runs full=true 走同一文件读回全量；空 result 但已落盘占位文件时也给路径
      resultFile: hasResultFile ? this.resultFilePath(r.id) : null,
      resultIsPlaceholder,
      resultTruncated: !full && fullResult.length > RESULT_PREVIEW_CHARS,
    };
    if (full || (opts && opts.logTail === true)) {
      out.logTail = this.readFileTail(this.runLogPath(r), RESULT_PREVIEW_CHARS);
    }
    return out;
  }

  // 持久化视图：state 中保留全量 result（与 P0 之前等价），不带 resultPreview/logTail 等投影字段
  persistedRun(r) {
    if (!r) return null;
    return { ...this.runView(r), result: String(r.result || '') };
  }

  flushPersist() {
    this.persistTimer = null;
    try {
      // 持久化保留全量 result（persistedRun：不含 resultPreview/logTail 等投影字段，与 P0 之前 state 等价）
      const saved = [...this.runs.values()].map((r) => this.persistedRun(r));
      // W7-6：run 记录落独立文件（orchestrator-runs.json，紧凑 JSON）；devdeck.json 只留兼容壳
      store.writeRuns(saved);
      store.patch({
        orchestrator: {
          conductorId: this.conductorId,
          runs: saved.map((r) => ({ id: r.id, status: r.status, endedAt: r.endedAt || null })),
        },
      });
    } catch {
      /* ignore */
    }
  }

  persist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.flushPersist();
    }, 400);
  }

  loginWhich(name) {
    if (this.binCache.has(name)) return this.binCache.get(name);
    const p = new Promise((resolve) => {
      execFile(
        '/bin/zsh',
        ['-lic', `command -v ${name.replace(/[^\w./-]/g, '')}`],
        { timeout: 8000 },
        (err, stdout) => {
          if (err) return resolve(null);
          const line = String(stdout || '').trim().split('\n').pop() || '';
          resolve(line || null);
        },
      );
    });
    this.binCache.set(name, p);
    return p;
  }

  async detectTools() {
    const now = Date.now();
    if (this.toolsCache && now - this.toolsCache.at < 30000) return this.toolsCache.list;
    const found = await Promise.all(
      CLI_CANDIDATES.map(async (id) => {
        const bin = await this.loginWhich(id);
        if (!bin) return null;
        return { id, label: AGENT_LABELS[id] || id, bin, kind: 'cli' };
      }),
    );
    const list = [{ id: 'direct', label: '模型直连', bin: null, kind: 'direct' }, ...found.filter(Boolean)];
    this.toolsCache = { at: now, list };
    return list;
  }

  // CLI 回退开关：默认关闭（任务走模型直连）；仅显式开启时才 spawn 旧 CLI 进程
  legacyCliEnabled() {
    if (this.opts && this.opts.legacyCli === true) return true;
    if (process.env.COCKPIT_LEGACY_CLI === '1' || process.env.COCKPIT_LEGACY_CLI === 'true') return true;
    try {
      const saved = store.read().orchestrator || {};
      if (saved.legacyCli === true) return true;
    } catch {
      /* ignore */
    }
    return false;
  }

  freePort(start) {
    return tools.findFreePort(Number(start) || 5272);
  }

  // ---------- 会话工具（无头 standalone 模式：不常驻 opencode server）
  // 关键：常驻 `opencode serve` 会让 `opencode run --session` 把回合交给服务端执行，
  // stdout 不再输出事件（流式失效、误判“无输出”）。因此完全不用 server，run 独立执行并流式输出。
  async sessionExists(sessionId) {
    if (!sessionId) return false;
    const rows = await this.runDb(
      `SELECT id FROM session WHERE id=${sqlQuote(sessionId)} LIMIT 1`,
    );
    return rows.length > 0;
  }

  // ---------- 直接读 OpenCode 数据库（服务端 /message 对 CLI run 写入的会话视图会漂移，DB 才是权威）----------
  async runDb(sql) {
    const r = await opencodeDb.runSql(String(sql));
    return r && Array.isArray(r.rows) ? r.rows : [];
  }

  async dbMessages(sessionId, limit = 60) {
    const rawSid = String(sessionId || '');
    if (!rawSid) return [];
    const sid = sqlQuote(rawSid);
    const ms = await this.runDb(`SELECT id, data FROM message WHERE session_id=${sid} ORDER BY time_created ASC`);
    const ps = await this.runDb(`SELECT message_id, data FROM part WHERE session_id=${sid} ORDER BY time_created ASC`);
    const partsByMsg = {};
    for (const p of ps) {
      let d;
      try {
        d = JSON.parse(p.data);
      } catch {
        continue;
      }
      if (!p.message_id) continue;
      (partsByMsg[p.message_id] = partsByMsg[p.message_id] || []).push(d);
    }
    const out = [];
    for (const m of ms) {
      let d;
      try {
        d = JSON.parse(m.data);
      } catch {
        continue;
      }
      const role = d.role || d.type || '';
      if (role !== 'user' && role !== 'assistant') continue;
      const parts = partsByMsg[m.id] || [];
      const text = parts
        .filter((x) => x && x.type === 'text' && typeof x.text === 'string')
        .map((x) => x.text)
        .join('\n');
      if (!text || !text.trim()) continue;
      let display = text.trim();
      if (role === 'user') display = display.replace(/^["“”'\s]*【语言铁律｜[\s\S]*?】\n?/, '').trim();
      if (!display) continue;
      out.push({ id: m.id, role, text: display });
    }
    return out.slice(-Math.max(1, Math.min(200, Number(limit) || 60)));
  }

  // ---------- 多工作（conductors）----------
  makeConductor(id, name, createdAt, updatedAt, order) {
    return {
      id,
      name: String(name || id),
      createdAt: createdAt || Date.now(),
      updatedAt: updatedAt || Date.now(),
      order: Number.isFinite(Number(order)) ? Number(order) : 0,
      messages: [],
      memory: emptyConductorMemory(),
      chain: Promise.resolve(),
      pendingImages: [],
      activeTurnImages: null,
      archivedAt: null,
      questions: null,
    };
  }

  // 每个工作持久化到独立目录：conductors/<id>/{meta.json,messages.json}
  // 删除时整体移入 conductors/_archive/<id>/，历史不丢失且可恢复
  conductorDir(id) {
    return path.join(this.conductorsDir, String(id || ''));
  }

  ensureMemory() {
    if (!this.memory) this.memory = memoryBridge.createManager({ onActivated: (cid, ids) => this.onFragmentsActivated(cid, ids) });
    return this.memory;
  }

  // 记忆碎片接入层（T2）：按 conductorId 隔离到自己的 <conductorDir>/memory/；
  // 集成层吞掉一切异常并退回“无记忆”，绝不阻塞派发/回调链路
  memoryFor(cid) {
    try {
      const id = String(cid || this.conductorId || '').trim();
      if (!id || !this.conductorsDir) return null;
      this.ensureMemory();
      return this.memory.forConductor(this.conductorDir(id), id);
    } catch {
      return null;
    }
  }

  // M5c-1：落掉某工作待合并的 hit 计数写回（回合结束/退出前调用；幂等、异常吞掉不阻塞）
  flushConductorMemory(c) {
    try {
      const it = this.memoryFor(c && c.id);
      if (it && typeof it.flush === 'function') return it.flush();
    } catch {
      /* ignore */
    }
    return null;
  }

  // 记忆调试（M5b）：只读观测本工作自己的碎片列表/等级/归一化权重/命中次数/最近激活。
  // 隔离：只按 conductorId 取本工作的 store，不接受外部传入状态；任何异常降级为 { ok:false }，不抛。
  // 保守只读：memory/fragments 目录不存在（该工作从未写过记忆）时不创建任何文件，直接返回空结果。
  memoryDebug(conductorId) {
    let cid = '';
    try {
      const wanted = typeof conductorId === 'string' ? conductorId.trim() : '';
      if (wanted && !this.conductors.has(wanted)) return { ok: false, error: `未找到工作：${wanted}` };
      cid = this.resolveConductorId(wanted);
      if (!fs.existsSync(path.join(this.conductorDir(cid), 'memory', 'fragments'))) {
        return { ok: true, conductorId: cid, empty: true, stats: null, index: null, fragments: [] };
      }
      const it = this.memoryFor(cid);
      const store = it && typeof it._store === 'function' ? it._store() : null;
      if (!store) return { ok: false, conductorId: cid, error: '记忆未启用或不可用' };
      return Object.assign({ ok: true, conductorId: cid }, store.debugDump());
    } catch (e) {
      return { ok: false, conductorId: cid, error: String((e && e.message) || e) };
    }
  }

  conductorHistoryFile(id) {
    return path.join(this.conductorDir(id), 'messages.json');
  }

  conductorMetaFile(id) {
    return path.join(this.conductorDir(id), 'meta.json');
  }

  // 待答的结构化问题（与 meta.json / messages.json 同目录的最小 JSON 文件；无待答题时删除）
  conductorQuestionsFile(id) {
    return path.join(this.conductorDir(id), 'questions.json');
  }

  readConductorQuestions(id) {
    try {
      const raw = JSON.parse(fs.readFileSync(this.conductorQuestionsFile(id), 'utf8'));
      if (raw && typeof raw === 'object' && Array.isArray(raw.questions) && raw.questions.length) {
        return {
          id: String(raw.id || ''),
          questions: raw.questions,
          createdAt: Number(raw.createdAt) || Date.now(),
          answers: raw.answers && typeof raw.answers === 'object' ? raw.answers : null,
        };
      }
    } catch {
      /* 缺文件 / 脏数据 / 损坏：按无待答题处理，不崩 */
    }
    return null;
  }

  persistConductorQuestions(c) {
    if (!c || !c.id) return;
    try {
      const file = this.conductorQuestionsFile(c.id);
      if (!c.questions) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* ignore */
        }
        return;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      this.writeAtomic(file, JSON.stringify(c.questions, null, 2));
    } catch {
      /* ignore */
    }
  }

  conductorMemoryFile(id) {
    return path.join(this.conductorDir(id), 'memory.json');
  }

  // 聊天框草稿（未发送文字 + 附件）：按 conductorId 隔离，落在各自 <conductorDir>/
  // - draft.json 只存文字与附件元数据/路径；图片单独落盘到 draft-attachments/（base64 绝不进 devdeck.json）
  // - 归档/恢复/删除沿既有 conductorDir 生命周期（archiveConductorDir / deleteConductor / purgeConductor）
  conductorDraftFile(id) {
    return path.join(this.conductorDir(id), 'draft.json');
  }

  conductorDraftAttDir(id) {
    return path.join(this.conductorDir(id), 'draft-attachments');
  }

  // 保存草稿：失败/超限只返回 { ok:false, error }，绝不抛错打崩界面
  saveConductorDraft(id, draft) {
    const cid = String(id || '').trim();
    if (!cid || !/^[A-Za-z0-9_.-]+$/.test(cid) || cid === '.' || cid === '..') {
      return { ok: false, error: '非法的工作 ID：' + cid };
    }
    const d = draft && typeof draft === 'object' ? draft : {};
    const text = typeof d.text === 'string' ? d.text : '';
    if (text.length > DRAFT_MAX_TEXT_CHARS) {
      return { ok: false, error: '草稿文字过长（上限 200K 字符）' };
    }
    try {
      const rawList = Array.isArray(d.attachments) ? d.attachments : [];
      if (rawList.length > DRAFT_MAX_ATTACHMENTS) {
        return { ok: false, error: `草稿附件过多（上限 ${DRAFT_MAX_ATTACHMENTS} 个）` };
      }
      // 空草稿：直接清掉该工作的草稿文件与附件（不留空文件）
      if (!text && !rawList.length) {
        this.clearConductorDraft(cid);
        return { ok: true, cleared: true };
      }
      const attDir = this.conductorDraftAttDir(cid);
      const extByMime = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/svg+xml': '.svg', 'image/bmp': '.bmp', 'image/avif': '.avif' };
      let total = Buffer.byteLength(text, 'utf8');
      const out = [];
      const keep = new Set();
      for (let i = 0; i < rawList.length; i++) {
        const raw = rawList[i];
        if (!raw || typeof raw !== 'object') continue;
        const kind = String(raw.kind || 'image');
        const name = String(raw.name || (kind === 'image' ? '图片' : '附件'));
        const id = String(raw.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || `att_${Date.now().toString(36)}_${i}`;
        let mime = String(raw.mime || '');
        let buf = null;
        let saved = '';
        if (typeof raw.dataUrl === 'string' && raw.dataUrl) {
          const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(raw.dataUrl);
          if (!m) return { ok: false, error: `附件「${name}」数据格式无效` };
          try {
            buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
          } catch {
            return { ok: false, error: `附件「${name}」解码失败` };
          }
          mime = mime || m[1] || (kind === 'image' ? 'image/png' : 'application/octet-stream');
        } else if (typeof raw.text === 'string' && raw.text && kind === 'text') {
          buf = Buffer.from(raw.text, 'utf8');
        } else if (typeof raw.path === 'string' && raw.path) {
          let st = null;
          try {
            st = fs.statSync(raw.path);
          } catch {
            /* ignore */
          }
          if (!st || !st.isFile()) return { ok: false, error: `附件「${name}」文件不存在：${raw.path}` };
          saved = raw.path;
          // 已在我们自己的草稿附件目录里（恢复后再保存）：不能当垃圾清掉
          try {
            if (path.resolve(path.dirname(saved)) === path.resolve(attDir)) keep.add(path.basename(saved));
          } catch {
            /* ignore */
          }
          total += st.size;
        } else {
          return { ok: false, error: `附件「${name}」缺少内容` };
        }
        if (buf) {
          if (kind === 'image' && buf.length > DRAFT_MAX_IMAGE_BYTES) {
            return { ok: false, error: `图片「${name}」超过 12MB 限制` };
          }
          total += buf.length;
          const ext = kind === 'text' ? '.txt' : extByMime[mime] || '.bin';
          fs.mkdirSync(attDir, { recursive: true });
          saved = path.join(attDir, id + ext);
          const tmp = saved + '.tmp';
          fs.writeFileSync(tmp, buf);
          fs.renameSync(tmp, saved); // 先写临时文件再改名，避免半截内容
          keep.add(path.basename(saved));
        }
        if (total > DRAFT_MAX_TOTAL_BYTES) {
          return { ok: false, error: '草稿总大小超过 24MB 限制（请减少或换小附件）' };
        }
        out.push({ id, name, mime, size: buf ? buf.length : undefined, kind, path: saved });
      }
      // 清理本轮不再引用的草稿附件文件（用户删掉的附件不留垃圾）
      try {
        for (const f of fs.readdirSync(attDir)) {
          if (!keep.has(f)) {
            try {
              fs.unlinkSync(path.join(attDir, f));
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* 目录还没建：忽略 */
      }
      const updatedAt = Date.now();
      this.writeAtomic(this.conductorDraftFile(cid), JSON.stringify({ text, attachments: out, updatedAt }, null, 2));
      return { ok: true, count: out.length, updatedAt };
    } catch (e) {
      return { ok: false, error: '草稿保存失败：' + String((e && e.message) || e) };
    }
  }

  // 读取草稿：文件不存在 / JSON 损坏 / 附件文件丢失 → 一律降级为空草稿，不抛错
  loadConductorDraft(id) {
    const cid = String(id || '').trim();
    const empty = { ok: true, text: '', attachments: [], updatedAt: 0 };
    if (!cid) return empty;
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(this.conductorDraftFile(cid), 'utf8'));
    } catch {
      return empty;
    }
    if (!data || typeof data !== 'object') return empty;
    const text = typeof data.text === 'string' ? data.text : '';
    const list = Array.isArray(data.attachments) ? data.attachments : [];
    const out = [];
    for (const a of list) {
      if (!a || typeof a !== 'object') continue;
      const p = String(a.path || '');
      if (!p) continue;
      let st = null;
      try {
        st = fs.statSync(p);
      } catch {
        /* ignore */
      }
      if (!st || !st.isFile()) continue; // 附件文件已不在 → 丢掉这一条（不影响文字）
      const kind = String(a.kind || 'image');
      const item = {
        id: String(a.id || ''),
        name: String(a.name || ''),
        mime: String(a.mime || ''),
        size: st.size,
        kind,
        path: p,
      };
      if (kind === 'text') {
        try {
          item.text = fs.readFileSync(p, 'utf8');
        } catch {
          continue;
        }
      } else if (kind === 'image') {
        item.src = p; // ChatImage 会用 orchestrator.image(本地路径) 解析成 data URL
      }
      out.push(item);
    }
    return { ok: true, text, attachments: out, updatedAt: Number(data.updatedAt) || 0 };
  }

  // 清空草稿：删 draft.json + draft-attachments/（发送成功后调用）
  clearConductorDraft(id) {
    const cid = String(id || '').trim();
    if (!cid) return { ok: false, error: '缺少工作 ID' };
    try {
      const f = this.conductorDraftFile(cid);
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch {
      /* ignore */
    }
    try {
      const dir = this.conductorDraftAttDir(cid);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return { ok: true };
  }

  conductorArchiveDir() {
    return path.join(this.conductorsDir, '_archive');
  }

  writeAtomic(file, text) {
    return writeAtomic(file, text);
  }

  writeConductorMeta(c) {
    if (!c || !c.id) return;
    try {
      this.writeAtomic(
        this.conductorMetaFile(c.id),
        JSON.stringify(
          {
            // W7-5：历史改惰性加载后，条数随 meta 落盘（historyCount=已写盘消息条数，messageCount=user/assistant 条数）
            schema: 3,
            id: c.id,
            name: c.name,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt,
            order: Number.isFinite(Number(c.order)) ? Number(c.order) : 0,
            archivedAt: c.archivedAt || null,
            historyCount: Number.isFinite(Number(c._historyWritten)) ? Number(c._historyWritten) : 0,
            messageCount: this.conductorMessageCount(c),
          },
          null,
          2,
        ),
      );
    } catch {
      /* ignore */
    }
  }

  // W7-5：会话条数（user/assistant）。历史已载入时按 messages 现算并记入缓存；未载入（惰性）时用 meta 回填的缓存值
  conductorMessageCount(c) {
    if (!c) return 0;
    if (c._historyLoaded === true) {
      c._messageCount = (c.messages || []).filter((m) => m && (m.role === 'user' || m.role === 'assistant')).length;
    }
    return Number.isFinite(Number(c._messageCount)) ? Number(c._messageCount) : 0;
  }

  readConductorMeta(dir) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      if (m && typeof m.id === 'string' && /^[A-Za-z0-9_.-]+$/.test(m.id)) return m;
    } catch {
      /* ignore */
    }
    return null;
  }

  // 兼容旧版单文件布局：conductors/<id>.json → conductors/<id>/messages.json + meta.json
  migrateLegacyConductor(id, meta) {
    const legacyFile = path.join(this.conductorsDir, `${id}.json`);
    let isLegacy = false;
    try {
      isLegacy = fs.statSync(legacyFile).isFile();
    } catch {
      isLegacy = false;
    }
    if (!isLegacy) return;
    try {
      const dir = this.conductorDir(id);
      fs.mkdirSync(dir, { recursive: true });
      const target = this.conductorHistoryFile(id);
      let hasTarget = false;
      try {
        hasTarget = fs.statSync(target).isFile();
      } catch {
        hasTarget = false;
      }
      if (!hasTarget) {
        this.writeAtomic(target, fs.readFileSync(legacyFile, 'utf8'));
      }
      if (meta) {
        this.writeConductorMeta({ id, name: meta.name || id, createdAt: meta.createdAt || Date.now(), updatedAt: meta.updatedAt || Date.now() });
      }
      fs.rmSync(legacyFile, { force: true });
    } catch {
      /* ignore */
    }
  }

  loadConductors() {
    try {
      fs.mkdirSync(this.conductorsDir, { recursive: true });
    } catch {
      /* ignore */
    }
    let idx = null;
    try {
      idx = JSON.parse(fs.readFileSync(this.conductorsIndexFile, 'utf8'));
    } catch {
      idx = null;
    }
    const list = Array.isArray(idx && idx.list)
      ? idx.list.filter((c) => c && typeof c.id === 'string' && /^[A-Za-z0-9_.-]+$/.test(c.id))
      : [];
    // 索引丢失/过期时，从各工作独立目录的 meta.json 兜底恢复
    const seen = new Set(list.map((m) => m.id));
    try {
      for (const ent of fs.readdirSync(this.conductorsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name === '_archive' || !/^[A-Za-z0-9_.-]+$/.test(ent.name)) continue;
        if (seen.has(ent.name)) continue;
        const meta = this.readConductorMeta(this.conductorDir(ent.name));
        if (meta && meta.id === ent.name) {
          list.push(meta);
          seen.add(ent.name);
        }
      }
    } catch {
      /* ignore */
    }
    // 手动排序优先：有 order 字段按 order 升序；缺失 order 的旧数据保持索引原顺序
    const ordered = list
      .map((meta, i) => ({ meta, i, order: Number.isFinite(Number(meta.order)) ? Number(meta.order) : i }))
      .sort((a, b) => a.order - b.order || a.i - b.i)
      .map((x) => x.meta);
    this.conductors = new Map();
    for (const meta of ordered) {
      const c = this.makeConductor(meta.id, meta.name || meta.id, meta.createdAt, meta.updatedAt, meta.order);
      // W7-5：会话历史改为惰性加载（启动阶段不再同步读 conductors/<id>/messages.json）；
      // 已写盘条数与 UI 条数先从 meta.json 回填，首次真正需要历史时再由 loadConductorHistory 读入
      c._historyLoaded = false;
      c._historyWritten = Number(meta.historyCount) > 0 ? Number(meta.historyCount) : 0;
      c._messageCount = Number(meta.messageCount) > 0 ? Number(meta.messageCount) : 0;
      c.questions = this.readConductorQuestions(c.id);
      this.migrateLegacyConductor(meta.id, meta);
      this.loadConductorMemory(c);
      this.writeConductorMeta(c);
      this.conductors.set(c.id, c);
    }
    if (!this.conductors.size) {
      // 迁移旧版单工作历史（conductor-chat.json）为默认工作（id=conductor）
      const c = this.makeConductor('conductor', '工作', Date.now(), Date.now(), 0);
      try {
        const raw = JSON.parse(fs.readFileSync(this.chatFile, 'utf8'));
        const legacy = Array.isArray(raw) ? raw : Array.isArray(raw && raw.messages) ? raw.messages : [];
        c.messages = sanitizeConductorMessages(legacy);
      } catch {
        c.messages = [];
      }
      c._historyLoaded = true; // 上面已把 messages 全量装入内存，无需再读历史文件
      this.conductors.set(c.id, c);
      this.saveConductorHistory(c);
    }
    const wantActive = idx && typeof idx.activeId === 'string' ? idx.activeId : '';
    this.conductorId = this.conductors.has(wantActive) ? wantActive : [...this.conductors.keys()][0];
    this.saveConductorIndex();
  }

  // W7-5：会话历史改为「追加写 + 惰性加载 + 分片解析」。
  // - 新格式 conductors/<id>/messages.jsonl（每条消息一行 JSON）优先；
  // - 无 .jsonl 时回退旧 messages.json 并一次性迁移写出 .jsonl（旧 messages.json 保留不删，供回滚/双写期）；
  // - 本方法保持「调用即从盘上载入」的原语义；惰性（只载一次）由 ensureConductorHistory 控制。
  loadConductorHistory(c) {
    if (!c) return;
    const appendFile = this.conductorHistoryFile(c.id) + 'l';
    let hasAppend = false;
    try {
      hasAppend = fs.statSync(appendFile).isFile();
    } catch {
      hasAppend = false;
    }
    let list = hasAppend ? this.readHistoryJsonl(appendFile) : null;
    if (list === null) {
      // 旧格式回退：整份读 messages.json，并一次性迁移成 messages.jsonl
      let legacy = [];
      try {
        const raw = JSON.parse(fs.readFileSync(this.conductorHistoryFile(c.id), 'utf8'));
        legacy = Array.isArray(raw) ? raw : Array.isArray(raw && raw.messages) ? raw.messages : [];
      } catch {
        legacy = [];
      }
      list = sanitizeConductorMessages(legacy);
      if (!hasAppend && list.length) {
        try {
          fs.appendFileSync(appendFile, list.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
        } catch {
          /* ignore：迁移写失败时旧 messages.json 仍完整，下次载入再迁移 */
        }
      }
    }
    c.messages = sanitizeConductorMessages(list);
    c._historyLoaded = true;
    c._historyWritten = c.messages.filter((m) => m && m.role !== 'system').length;
    c._messageCount = c.messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant')).length;
  }

  // W7-5：惰性历史的按需载入入口（只对启动时登记过、_historyLoaded === false 的工作读盘；
  // 无该标记的临时对象/单测替身不读盘，行为与改造前一致）
  ensureConductorHistory(c) {
    if (c && c._historyLoaded === false) this.loadConductorHistory(c);
    return c;
  }

  // W7-5：分片流式解析 messages.jsonl（1MB 块读 + 按行切分 + 逐行 JSON.parse），避免整份字符串与整份 parse
  // 返回 null 表示文件打不开/读失败；损坏行跳过不抛（不因单行脏数据丢掉整份历史）
  readHistoryJsonl(file, chunkSize = 1 << 20) {
    const out = [];
    let fd = null;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      if (size <= 0) return [];
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, size));
      const dec = new StringDecoder('utf8');
      let rest = '';
      let pos = 0;
      const take = (line) => {
        const s = line.trim();
        if (!s) return;
        try {
          out.push(JSON.parse(s));
        } catch {
          /* 跳过损坏行 */
        }
      };
      while (pos < size) {
        const read = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (read <= 0) break;
        pos += read;
        const lines = (rest + dec.write(buf.subarray(0, read))).split('\n');
        rest = lines.pop();
        for (const line of lines) take(line);
      }
      take(rest + dec.end());
      return out;
    } catch {
      return null;
    } finally {
      if (fd != null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  loadConductorMemory(c) {
    if (!c) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.conductorMemoryFile(c.id), 'utf8'));
      const entries = Array.isArray(raw && raw.entries)
        ? raw.entries
            .filter((e) => e && typeof e.text === 'string')
            .map((e) => {
              const lv = Number(e.level);
              const out = {
                level: Number.isFinite(lv) ? Math.min(5, Math.max(1, Math.round(lv))) : 1,
                role: ['user', 'assistant', 'tool'].includes(e.role) ? e.role : 'assistant',
                text: e.text,
              };
              // M4b：v2 字段仅在原条目存在时才落键（legacy v1 条目只有 level/role/text，不凭空补字段）
              if (typeof e.id === 'string' && e.id) out.id = e.id;
              if (Array.isArray(e.refs)) out.refs = e.refs.filter((r) => typeof r === 'string' && r);
              if (Number.isFinite(Number(e.hits))) out.hits = Math.max(0, Number(e.hits));
              if (Number.isFinite(Number(e.emphasisCount))) out.emphasisCount = Math.max(0, Number(e.emphasisCount));
              if (e.lastHitAt === null) out.lastHitAt = null;
              else if (Number.isFinite(Number(e.lastHitAt))) out.lastHitAt = Number(e.lastHitAt);
              if (Number.isFinite(Number(e.rawWeight))) out.rawWeight = Number(e.rawWeight);
              if (Number.isFinite(Number(e.updatedAt))) out.updatedAt = Number(e.updatedAt);
              return out;
            })
        : [];
      c.memory = {
        schema: Number(raw && raw.schema) === 2 || entries.some((e) => Array.isArray(e.refs)) ? 2 : 1,
        folded: Number.isFinite(Number(raw && raw.folded)) ? Math.max(0, Number(raw.folded)) : 0,
        faded: Number.isFinite(Number(raw && raw.faded)) ? Math.max(0, Number(raw.faded)) : 0,
        entries,
        updatedAt: Number(raw && raw.updatedAt) || 0,
        // M4c：上次回合结束衰减/融合的时间戳（缺省 0 → 首次回合结束即执行一次）
        decayedAt: Number(raw && raw.decayedAt) || 0,
      };
    } catch {
      c.memory = emptyConductorMemory();
    }
  }

  saveConductorMemory(c) {
    if (!c) return;
    try {
      const mem = c.memory || emptyConductorMemory();
      mem.updatedAt = Date.now();
      this.writeAtomic(this.conductorMemoryFile(c.id), JSON.stringify(mem));
    } catch {
      /* ignore */
    }
  }

  /**
   * M4b：碎片被激活（memory-integration._activateByCues → memory-store.activate）后，
   * 同步提升 refs 引用了该碎片的长期记忆条目权重：hits+1 / lastHitAt=now，
   * 再复用 memory-store.consolidate 融合 refs（等级取引用碎片的最高 level、rawWeight 按 hits+linkStrength 重算）。
   * 结果写回 memory.json；applyMemoryBudget 的归一化权重排序因此让这些条目更晚被降级/淘汰。
   * 任何异常吞掉返回 []，不影响激活链路。
   */
  onFragmentsActivated(cid, fragmentIds) {
    try {
      const c = this.conductors && this.conductors.get(String(cid || ''));
      const mem = c && c.memory;
      const ids = new Set((Array.isArray(fragmentIds) ? fragmentIds : [fragmentIds]).filter(Boolean).map(String));
      if (!c || !mem || !Array.isArray(mem.entries) || !ids.size) return [];
      const now = Date.now();
      const hit = [];
      for (const e of mem.entries) {
        const refs = Array.isArray(e && e.refs) ? e.refs : [];
        if (!refs.some((r) => ids.has(String(r)))) continue;
        e.hits = Math.max(0, Number(e.hits) || 0) + 1;
        e.lastHitAt = now;
        hit.push(e);
      }
      if (!hit.length) return [];
      const it = this.memoryFor(c.id || cid);
      const store = it && typeof it._store === 'function' ? it._store() : null;
      if (store) mem.entries = store.consolidate(mem.entries, { now }).entries;
      else for (const e of hit) e.rawWeight = memoryStore.rawWeight(e, now, {});
      mem.updatedAt = now;
      this.saveConductorMemory(c);
      return hit;
    } catch {
      return [];
    }
  }

  /**
   * M4c：回合结束/定期衰减与 consolidation（设计稿 M4 最后一条）：
   *  - 碎片池半衰期衰减 + 归一化（memory-store.decayAndNormalize）：跨过 MEMORY_DECAY_WINDOW_MS 才执行，
   *    mem.decayedAt 记录上次执行时间 → 同一时间窗内反复回合结束不重复衰减（幂等）；
   *  - 长期记忆条目与碎片 refs 融合（memory-store.consolidate）：只处理带 refs 的条目，legacy 条目不动；
   *  - 融合后复用既有 applyMemoryBudget 按归一化权重淘汰/降级，再复用 saveConductorMemory 落盘。
   * 任何异常吞掉返回 false，不影响主流程。返回是否真正执行了衰减/融合。
   */
  runTurnEndMemory(c) {
    try {
      if (!c || !c.id) return false;
      const mem = c.memory;
      if (!mem || !Array.isArray(mem.entries)) return false;
      const now = Date.now();
      if (now - (Number(mem.decayedAt) || 0) < MEMORY_DECAY_WINDOW_MS) return false;
      const it = this.memoryFor(c.id);
      const store = it && typeof it._store === 'function' ? it._store() : null;
      if (!store) return false;
      const hasFrags = !!(store.fragments && store.fragments.size);
      const idx = [];
      for (let i = 0; i < mem.entries.length; i += 1) {
        const e = mem.entries[i];
        if (e && Array.isArray(e.refs) && e.refs.length) idx.push(i);
      }
      if (!hasFrags && !idx.length) return false;
      if (hasFrags) store.decayAndNormalize(now);
      if (idx.length) {
        const prev = idx.map((i) => mem.entries[i]);
        const res = store.consolidate(prev, { now }).entries;
        res.forEach((e, j) => {
          // 保留条目原有 updatedAt：否则每次融合都把 age 归零，长期未命中条目就再也衰减不下去
          if (prev[j] && prev[j].updatedAt != null) e.updatedAt = prev[j].updatedAt;
          else delete e.updatedAt;
          mem.entries[idx[j]] = e;
        });
      }
      mem.decayedAt = now;
      this.applyMemoryBudget(c);
      this.saveConductorMemory(c);
      return true;
    } catch {
      return false;
    }
  }

  saveConductorHistory(c) {
    if (!c) return;
    try {
      // 会话历史不设范围限制：完整保留（不再按条数/字节数裁剪）
      // W7-5：改为追加写 messages.jsonl —— 只追加 _historyWritten 之后的新消息，不再整份 JSON.stringify 重写
      const msgs = (c.messages || []).filter((m) => m && m.role !== 'system');
      const written = Number.isFinite(Number(c._historyWritten)) ? Number(c._historyWritten) : 0;
      const fresh = msgs.slice(written);
      if (fresh.length) {
        const appendFile = this.conductorHistoryFile(c.id) + 'l';
        fs.mkdirSync(path.dirname(appendFile), { recursive: true });
        fs.appendFileSync(appendFile, fresh.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
        c._historyWritten = msgs.length;
        c._messageCount = msgs.filter((m) => m.role === 'user' || m.role === 'assistant').length;
      }
      c.updatedAt = Date.now();
      this.writeConductorMeta(c);
      this.saveConductorIndex();
    } catch {
      /* ignore */
    }
  }

  // 把长期记忆控制在预算内：低归一化权重者先压缩文本（不改等级），仍超出则低权重者先淡化
  applyMemoryBudget(c) {
    const mem = (c && c.memory) || emptyConductorMemory();
    const entries = Array.isArray(mem.entries) ? mem.entries.slice() : [];
    let faded = Math.max(0, Number(mem.faded) || 0);
    const entrySize = (e) => {
      try {
        return JSON.stringify(e).length + 1;
      } catch {
        return String((e && e.text) || '').length + 40;
      }
    };
    let total = entries.reduce((s, e) => s + entrySize(e), 0);
    // 排序键：归一化权重 p_i 升序（与 memory-store.decayAndNormalize 同一套 rawWeight + normalizeWeights）
    // p_i 小者先降级/淘汰；差值 ≤ 舍入误差界（5e-7×条数，normalizeWeights 末项浮点修正）视为同权 →
    // 按 level 升序 → 原顺序（越早越先淡化，旧数据等权时保持原 FIFO 行为）
    const now = Date.now();
    const ps = memoryStore.normalizeWeights(entries.map((e) => memoryStore.rawWeight(e, now, {})));
    const pEps = 5e-7 * Math.max(1, entries.length);
    const order = entries.map((e, i) => i).sort((a, b) =>
      (Math.abs(ps[a] - ps[b]) <= pEps ? 0 : ps[a] - ps[b]) ||
      ((Number(entries[a] && entries[a].level) || 1) - (Number(entries[b] && entries[b].level) || 1)) ||
      (a - b));
    for (const i of order) {
      if (total <= MEMORY_CONTEXT_CHARS) break;
      const e = entries[i];
      if ((e.level || 1) < 2) {
        const nextEntry = { ...e, text: clipOneLine(e.text, 90) };
        total += entrySize(nextEntry) - entrySize(e);
        entries[i] = nextEntry;
      }
    }
    const removed = new Set();
    for (const i of order) {
      if (total <= MEMORY_CONTEXT_CHARS) break;
      total -= entrySize(entries[i]);
      removed.add(i);
      faded++;
    }
    mem.entries = entries.filter((e, i) => !removed.has(i));
    mem.faded = faded;
    return mem;
  }

  renderMemorySection(mem, cid) {
    const entries = mem && Array.isArray(mem.entries) ? mem.entries : [];
    const faded = Number(mem && mem.faded) || 0;
    const folded = Number(mem && mem.folded) || 0;
    if (!entries.length && !faded && !folded) return '';
    // M5c-2b：备忘录缓存（同 conductor + 同 store.revision + 同 mem 结构 → 复用上次渲染结果）。
    // 缓存只放实例字段 memSectionMemo，绝不写进 mem（mem 会被 saveConductorMemory 持久化进 memory.json）；
    // conductor 由调用方传入的 cid（内部取自 conductor.id），store 一律经 this.memoryFor 取，不接受外部伪造。
    // store 不可用/异常时 rev=null → 直接按原逻辑渲染（降级容错不变）。
    const id = String(cid != null ? cid : (this.conductorId || ''));
    let rev = null;
    if (id) {
      try {
        const it = this.memoryFor(id);
        const st = it && typeof it._store === 'function' ? it._store() : null;
        if (st && Number.isFinite(Number(st.revision))) rev = Number(st.revision);
      } catch { rev = null; }
    }
    const sig = `${folded}:${faded}:${entries.length}`;
    const memo = rev != null ? (this.memSectionMemo || (this.memSectionMemo = new Map())) : null;
    const hit = memo ? memo.get(id) : null;
    if (hit && hit.rev === rev && hit.sig === sig && hit.mem === mem) return hit.text;
    const label = { user: '用户', assistant: '助手', tool: '工具' };
    const lines = entries.map((e) => `- [${label[e.role] || '记忆'}] ${e.text}`);
    const parts = [`## 长期记忆（较早 ${folded} 条消息的压缩记忆；遵循“舍远取近”：越早越简略）`];
    if (lines.length) parts.push(lines.join('\n'));
    if (faded > 0) parts.push(`（更早的 ${faded} 条记忆已随时间淡化；完整原始会话仍保存在本机历史中）`);
    parts.push('说明：以上是压缩记忆，只有最近对话保留原文；更早的细节可能已简略或淡化，不确定时不要臆测。');
    const text = parts.join('\n');
    if (memo) memo.set(id, { rev, sig, mem, text });
    return text;
  }

  // 构造发给模型的上下文：近景（最近对话的模型视图）+ 远景（长期记忆压缩摘要）
  // - 原始会话 / 工具结果完整保留，不截断、不删改
  // - 发给模型前做“舍远取近”压缩：旧回合折叠进长期记忆；当前回合里超大工具结果/回复做视图级压缩
  buildModelContext(c, activationBlock = '') {
    // W7-5：记忆折叠需要完整历史，惰性加载在此处补齐（读全量但分片解析，语义不变）
    this.ensureConductorHistory(c);
    const raw = Array.isArray(c && c.messages) ? c.messages : [];
    const full = raw.filter((m) => m && m.role !== 'system');
    if (!c.memory) c.memory = emptyConductorMemory();
    const mem = c.memory;
    const n = full.length;
    const boundaries = [];
    for (let i = 0; i < n; i++) {
      if (i === 0 || full[i].role === 'user') boundaries.push(i);
    }
    let folded = Math.max(0, Math.min(Number(mem.folded) || 0, n));
    if (!boundaries.includes(folded)) {
      const prev = boundaries.filter((b) => b <= folded);
      folded = prev.length ? prev[prev.length - 1] : 0;
    }
    // 模型视图（带缓存）：超大工具结果/超长回复仅在此处压缩一次，后续请求直接复用缓存与长度，
    // 不会每个请求都重新序列化整段原始历史（10MB 原文只做一次视图转换）
    // W8-M44：折叠区（下标 < foldedBase）不会进模型上下文，只对未被折叠的区间做视图映射；
    // views / viewEntries 从 foldedBase 起建索引，下面按 folded - foldedBase 取近景窗口
    const foldedBase = folded;
    const viewEntries = full.slice(foldedBase).map((m) => modelViewEntry(m, false));
    const views = viewEntries.map((e) => e.out);
    const viewSizes = new Array(n + 1).fill(0);
    for (let i = n - 1; i >= foldedBase; i--) viewSizes[i] = viewSizes[i + 1] + viewEntries[i - foldedBase].len;
    if (boundaries.length) {
      let target = null;
      // 以“模型视图大小”选择近景窗口：只要近景 <= 预算就尽量保留最近的完整回合
      for (const b of boundaries) {
        if (b < folded) continue;
        if (viewSizes[b] <= RECENT_CONTEXT_CHARS) {
          target = b;
          break;
        }
      }
      // 若最新一轮自身仍超预算，至少保留最新一轮（随后在本轮内做更紧的视图压缩）
      if (target === null) target = Math.max(folded, boundaries[boundaries.length - 1]);
      if (target > folded) {
        const chunk = full.slice(folded, target);
        const entries = memoryEntriesFromChunk(chunk);
        mem.entries = [...(mem.entries || []), ...entries];
        mem.folded = target;
        this.applyMemoryBudget(c);
        mem.updatedAt = Date.now();
        this.saveConductorMemory(c);
        folded = target;
      }
    }
    let recentViews = views.slice(folded - foldedBase);
    let total = viewSizes[folded] || 0;
    if (total > RECENT_CONTEXT_CHARS) {
      // 当前轮过长：先用更紧的视图压缩（工具结果 ~1KB、助手回复 ~3.5KB）
      const tightEntries = full.slice(folded).map((m) => modelViewEntry(m, true));
      recentViews = tightEntries.map((e) => e.out);
      total = tightEntries.reduce((s, e) => s + e.len, 0);
      // 仍超预算：把最近一轮里较旧的工具结果/回复再压成一行摘要（保留最新 3 条 + 当前用户问题）
      if (total > RECENT_CONTEXT_CHARS) {
        const keepFirst = recentViews.length && recentViews[0] && recentViews[0].role === 'user' ? 1 : 0;
        const keepFrom = Math.max(keepFirst, recentViews.length - 3);
        for (let i = keepFirst; i < keepFrom && total > RECENT_CONTEXT_CHARS; i++) {
          const m = recentViews[i];
          if (!m || (m.role !== 'tool' && m.role !== 'assistant')) continue;
          const before = JSON.stringify(m).length;
          if (before <= 600) continue;
          const text = typeof m.content === 'string' ? m.content : '';
          const compact = { ...m, content: clipOneLine(text, 200) + ' …[较早的工具/回复已折叠进当前轮摘要]' };
          recentViews[i] = compact;
          total -= before - JSON.stringify(compact).length;
        }
      }
    }
    const memText = this.renderMemorySection(mem, c.id || this.conductorId);
    const sysBase = this.conductorBrief(c.id || this.conductorId);
    let skillsText = '';
    try {
      skillsText = skills.renderForPrompt(c.id || this.conductorId, { forSubagent: false });
    } catch {
      skillsText = '';
    }
    const sysParts = [sysBase];
    if (memText) sysParts.push(memText);
    if (skillsText) {
      sysParts.push('## Skills\n\n' + skillsText);
      // 共享 Skills 里提到的 bash/curl/read 是给下级任务的：Conductor 只有编排工具，明确覆盖避免模型调用未提供工具
      sysParts.push(
        '## 工具边界（最高优先级，覆盖上文 Skills 中提到的 bash/curl/read）\n' +
          '- 上文 Skills 中提到的 bash / curl / read / edit / grep / glob 是给**下级任务**的；你（Conductor）没有这些工具，不能直接读文件或执行命令。\n' +
          '- 需要查本地文件/代码/git/命令输出：用 dispatch_subagent 派发只读定位任务（project=对应工程绝对路径，prompt 写明只读与验收标准），拿到回调结果后再处理。\n' +
          '- 查工程/任务/日志/会话/记忆：用 list_targets / list_runs / get_run_log / get_session_info / recall_memory。\n' +
          '- 绝不要调用未提供的工具（会导致只返回推理、无正文/无工具调用而判空）；若现有工具无法完成，直接向用户说明或派发任务。',
      );
    }
    const system = { role: 'system', content: sysParts.join('\n\n') };
    // 中止保留的半截回复（interrupted:true）只作界面记录：发模型时整条剔除（内容与标记都不送给模型）
    const outViews = (Array.isArray(recentViews) ? recentViews.slice() : []).filter(
      (m, i) => !(m && m.role === 'assistant' && full[folded + i] && full[folded + i].interrupted),
    );
    if (activationBlock) {
      // 激活块按文档 §5 插在触发本次回复的最新 user 消息之前；只在请求里存在，不写回 messages.json
      let at = outViews.length;
      for (let i = outViews.length - 1; i >= 0; i--) {
        if (outViews[i] && outViews[i].role === 'user') { at = i; break; }
      }
      outViews.splice(at, 0, {
        role: 'user',
        content: String(activationBlock).slice(0, memoryBridge.ACTIVATION_BUDGET_CHARS),
      });
    }
    return [system, ...outViews];
  }

  saveConductorIndex() {
    try {
      const list = [...this.conductors.values()].map((c) => ({
        id: c.id,
        name: c.name,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        order: Number.isFinite(Number(c.order)) ? Number(c.order) : 0,
      }));
      fs.mkdirSync(this.root, { recursive: true });
      writeAtomic(this.conductorsIndexFile, JSON.stringify({ activeId: this.conductorId, list }, null, 2));
    } catch {
      /* ignore */
    }
  }

  publicConductor(c) {
    return {
      id: c.id,
      name: c.name,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      order: Number.isFinite(Number(c.order)) ? Number(c.order) : 0,
      messageCount: this.conductorMessageCount(c),
    };
  }

  listConductors() {
    return { activeId: this.conductorId, conductors: [...this.conductors.values()].map((c) => this.publicConductor(c)) };
  }

  // 手动调整工作顺序（同时作用于顶部 tab 与历史列表），持久化到 conductors.json 与各 meta.json 的 order 字段
  reorderConductors(ids) {
    if (!Array.isArray(ids)) throw new Error('顺序必须是工作 ID 数组');
    const wanted = [];
    const seen = new Set();
    for (const raw of ids) {
      const id = String(raw || '');
      if (!id || seen.has(id) || !this.conductors.has(id)) continue;
      seen.add(id);
      wanted.push(id);
    }
    for (const id of this.conductors.keys()) {
      if (!seen.has(id)) wanted.push(id);
    }
    const next = new Map();
    wanted.forEach((id, i) => {
      const c = this.conductors.get(id);
      if (!c) return;
      c.order = i;
      this.writeConductorMeta(c);
      next.set(id, c);
    });
    this.conductors = next;
    this.saveConductorIndex();
    return this.listConductors();
  }

  resolveConductorId(id) {
    const cid = typeof id === 'string' ? id.trim() : '';
    if (cid && this.conductors.has(cid)) return cid;
    if (this.conductorId && this.conductors.has(this.conductorId)) return this.conductorId;
    const first = [...this.conductors.keys()][0];
    return first || 'conductor';
  }

  // ---- 工作总线隔离令牌：每个工作独立令牌，服务端据此强制限定可见/可操作范围 ----
  getConductorBusToken(conductorId) {
    const cid = String(conductorId || '').trim();
    if (!cid) return '';
    let token = this.busTokens.get(cid);
    if (!token) {
      token = crypto.randomBytes(16).toString('hex');
      this.busTokens.set(cid, token);
      this.busTokenToConductor.set(token, cid);
    }
    return token;
  }

  revokeConductorBusToken(conductorId) {
    const cid = String(conductorId || '').trim();
    if (!cid) return;
    const token = this.busTokens.get(cid);
    if (token) this.busTokenToConductor.delete(token);
    this.busTokens.delete(cid);
  }

  resolveBusToken(token) {
    const t = String(token || '').trim();
    if (!t) return '';
    return this.busTokenToConductor.get(t) || '';
  }

  // 通过历史运行记录推断某个 OpenCode 会话归属的工作集合
  sessionOwners(sessionId) {
    const sid = String(sessionId || '').trim();
    const owners = new Set();
    if (!sid) return owners;
    for (const r of this.runs.values()) {
      if (r && r.sessionId && String(r.sessionId) === sid && r.conductorId) owners.add(String(r.conductorId));
    }
    return owners;
  }

  createConductor(opts = {}) {
    const id = 'cond_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    let name = String((opts && opts.name) || '').trim().slice(0, 60);
    if (!name) {
      const used = new Set([...this.conductors.values()].map((c) => c.name));
      let n = this.conductors.size + 1;
      do {
        name = `工作 ${n++}`;
      } while (used.has(name));
    }
    const maxOrder = [...this.conductors.values()].reduce(
      (m, x) => Math.max(m, Number.isFinite(Number(x.order)) ? Number(x.order) : -1),
      -1,
    );
    const c = this.makeConductor(id, name, Date.now(), Date.now(), maxOrder + 1);
    this.conductors.set(id, c);
    this.conductorId = id;
    this.saveConductorHistory(c);
    this.saveConductorIndex();
    return this.publicConductor(c);
  }

  renameConductor(id, name) {
    const c = this.conductors.get(String(id || ''));
    if (!c) throw new Error('工作不存在：' + id);
    const next = String(name || '').trim().slice(0, 60);
    if (!next) throw new Error('名称不能为空');
    c.name = next;
    c.updatedAt = Date.now();
    this.writeConductorMeta(c);
    this.saveConductorIndex();
    return this.publicConductor(c);
  }

  archiveConductorDir(c) {
    const src = this.conductorDir(c.id);
    fs.mkdirSync(src, { recursive: true });
    this.writeConductorMeta(c);
    const base = this.conductorArchiveDir();
    fs.mkdirSync(base, { recursive: true });
    let dest = path.join(base, c.id);
    if (fs.existsSync(dest)) dest = path.join(base, `${c.id}__${Date.now().toString(36)}`);
    fs.renameSync(src, dest);
    return dest;
  }

  listArchivedConductors() {
    const out = [];
    const base = this.conductorArchiveDir();
    let ents = [];
    try {
      ents = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      ents = [];
    }
    for (const ent of ents) {
      if (!ent.isDirectory()) continue;
      const dir = path.join(base, ent.name);
      const meta = this.readConductorMeta(dir);
      if (!meta) continue;
      let messageCount = 0;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, 'messages.json'), 'utf8'));
        const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.messages) ? raw.messages : [];
        messageCount = list.filter((m) => m && (m.role === 'user' || m.role === 'assistant')).length;
      } catch {
        /* ignore */
      }
      out.push({
        id: meta.id,
        name: meta.name || meta.id,
        createdAt: meta.createdAt || 0,
        updatedAt: meta.updatedAt || 0,
        archivedAt: meta.archivedAt || 0,
        messageCount,
        dir,
      });
    }
    out.sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));
    return out;
  }

  restoreConductor(id) {
    const aid = String(id || '').trim();
    if (!aid) return { ok: false, error: '缺少工作 ID' };
    if (this.conductors.has(aid)) return { ok: false, error: '工作已存在：' + aid };
    const rec = this.listArchivedConductors().find((x) => x.id === aid);
    if (!rec) return { ok: false, error: '未找到归档的工作：' + aid };
    const target = this.conductorDir(aid);
    if (fs.existsSync(target)) return { ok: false, error: '目标目录已存在：' + target };
    fs.mkdirSync(this.conductorsDir, { recursive: true });
    fs.renameSync(rec.dir, target);
    const maxOrder = [...this.conductors.values()].reduce(
      (m, x) => Math.max(m, Number.isFinite(Number(x.order)) ? Number(x.order) : -1),
      -1,
    );
    const c = this.makeConductor(aid, rec.name || aid, rec.createdAt, rec.updatedAt, maxOrder + 1);
    this.loadConductorHistory(c);
    this.loadConductorMemory(c); // W7-5：loadConductorHistory 不再顺带载入长期记忆，恢复归档时单独载入
    this.conductors.set(aid, c);
    this.conductorId = aid;
    this.saveConductorHistory(c);
    this.saveConductorIndex();
    return {
      ok: true,
      conductor: this.publicConductor(c),
      activeId: this.conductorId,
      conductors: [...this.conductors.values()].map((c) => this.publicConductor(c)),
      archivedList: this.listArchivedConductors(),
    };
  }

  deleteConductor(id) {
    const cid = String(id || '');
    const c = this.conductors.get(cid);
    if (!c) return { ok: false, error: '工作不存在：' + cid };
    if (this.conductors.size <= 1) return { ok: false, error: '至少保留一个工作会话' };
    for (const r of this.runs.values()) {
      if (r && r.status === 'running' && String(r.conductorId || 'conductor') === cid) {
        return { ok: false, error: '该工作有正在运行的任务，无法删除' };
      }
    }
    // 不再物理删除：写入归档标记后把独立目录移入 conductors/_archive/，历史完整保留
    c.archivedAt = Date.now();
    try {
      this.saveConductorHistory(c);
    } catch {
      /* ignore */
    }
    let archivedDir = '';
    try {
      archivedDir = this.archiveConductorDir(c);
    } catch {
      /* ignore */
    }
    this.revokeConductorBusToken(cid);
    this.conductors.delete(cid);
    if (this.conductorId === cid) this.conductorId = [...this.conductors.keys()][0];
    this.saveConductorIndex();
    return {
      ok: true,
      archived: true,
      archivedDir,
      activeId: this.conductorId,
      conductors: [...this.conductors.values()].map((c) => this.publicConductor(c)),
      archivedList: this.listArchivedConductors(),
    };
  }

  // 查找某工作在归档目录中的所有副本（目录名可能是 <id> 或 <id>__<ts>，以 meta.json 的 id 为准）
  findConductorArchiveDirs(id) {
    const cid = String(id || '');
    const base = this.conductorArchiveDir();
    const out = [];
    let ents = [];
    try {
      ents = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      ents = [];
    }
    for (const ent of ents) {
      if (!ent.isDirectory()) continue;
      const dir = path.join(base, ent.name);
      if (ent.name === cid || ent.name.startsWith(cid + '__')) {
        out.push(dir);
        continue;
      }
      const meta = this.readConductorMeta(dir);
      if (meta && meta.id === cid) out.push(dir);
    }
    return out;
  }

  // 收集该工作历史消息/记忆里引用的 uploads 文件（仅 uploadsDir 内的绝对路径）
  collectConductorUploadFiles(id, dirs, extraFiles) {
    const out = new Set();
    const uploadsRoot = path.resolve(this.uploadsDir || '');
    const scanText = (text) => {
      if (!text || text.indexOf('cockpit-image://file/') < 0) return;
      const re = /cockpit-image:\/\/file\/([^"\\\s]+)/g;
      let m;
      while ((m = re.exec(text))) {
        let p = '';
        try {
          p = decodeURIComponent(m[1]);
        } catch {
          p = m[1];
        }
        if (!p) continue;
        const rp = path.resolve(p);
        if (!uploadsRoot) continue;
        const rel = path.relative(uploadsRoot, rp);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
        try {
          if (fs.statSync(rp).isFile()) out.add(rp);
        } catch {
          /* 已不存在则跳过 */
        }
      }
    };
    const filesToScan = [];
    for (const d of dirs || []) {
      if (!d) continue;
      for (const name of ['messages.json', 'memory.json', 'meta.json']) {
        filesToScan.push(path.join(d, name));
      }
    }
    for (const f of extraFiles || []) if (f) filesToScan.push(f);
    for (const f of filesToScan) {
      try {
        if (fs.statSync(f).size > 64 * 1024 * 1024) continue;
        scanText(fs.readFileSync(f, 'utf8'));
      } catch {
        /* 忽略不存在/不可读文件 */
      }
    }
    return [...out];
  }

  // 彻底删除工作：物理删除其全部存储（不可恢复）；存在性校验 + 幂等；有运行中任务时拒绝
  purgeConductor(id) {
    const cid = String(id || '').trim();
    if (!cid) return { ok: false, error: '缺少工作 ID' };
    if (!/^[A-Za-z0-9_.-]+$/.test(cid) || cid === '.' || cid === '..') {
      return { ok: false, error: '非法的工作 ID：' + cid };
    }
    const active = this.conductors.get(cid) || null;
    const activeDir = this.conductorDir(cid);
    const archiveDirs = this.findConductorArchiveDirs(cid);
    const legacyFile = path.join(this.conductorsDir, `${cid}.json`);
    const runList = [...this.runs.values()].filter((r) => String(r.conductorId || 'conductor') === cid);
    const logsRoot = path.resolve(this.logsDir || '');
    const logPaths = [];
    const seenLogs = new Set();
    for (const r of runList) {
      const cands = [path.join(this.logsDir || '', `${r.id}.log`)];
      if (r.logPath) cands.push(r.logPath);
      for (const lp of cands) {
        if (!lp || seenLogs.has(lp)) continue;
        const rp = path.resolve(lp);
        const rel = path.relative(logsRoot, rp);
        if (!logsRoot || !rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
        seenLogs.add(lp);
        try {
          if (fs.statSync(rp).isFile()) logPaths.push(rp);
        } catch {
          /* 日志已不存在 */
        }
      }
    }
    const hasActiveDir = fs.existsSync(activeDir);
    const hasLegacy = fs.existsSync(legacyFile);
    const exists =
      !!active || hasActiveDir || archiveDirs.length > 0 || hasLegacy || runList.length > 0 || logPaths.length > 0;
    if (!exists) {
      return {
        ok: true,
        id: cid,
        alreadyDeleted: true,
        deleted: [],
        removedRuns: [],
        activeId: this.conductorId,
        conductors: [...this.conductors.values()].map((c) => this.publicConductor(c)),
        archivedList: this.listArchivedConductors(),
      };
    }
    if (active && this.conductors.size <= 1) {
      return { ok: false, error: '至少保留一个工作会话，无法彻底删除最后一个' };
    }
    const running = runList.filter((r) => r.status === 'running');
    if (running.length) {
      return {
        ok: false,
        error:
          '该工作还有运行中的任务，请先中止后再彻底删除：' +
          running.map((r) => `${r.id}（${r.title || r.tool || '下级任务'}）`).join('、'),
      };
    }
    const uploadFiles = this.collectConductorUploadFiles(cid, [activeDir, ...archiveDirs], [legacyFile]);
    const targets = [];
    const addTarget = (kind, p) => {
      if (!p) return;
      if (!targets.some((x) => x.path === p)) targets.push({ kind, path: p });
    };
    if (hasActiveDir) addTarget('conductor-dir', activeDir);
    for (const d of archiveDirs) addTarget('archive-dir', d);
    if (hasLegacy) addTarget('legacy-file', legacyFile);
    for (const lp of logPaths) addTarget('run-log', lp);
    for (const up of uploadFiles) addTarget('upload', up);

    const deleted = [];
    const failed = [];
    for (const t of targets) {
      try {
        fs.rmSync(t.path, { recursive: true, force: true });
        if (fs.existsSync(t.path)) throw new Error('删除后仍存在');
        deleted.push(t);
      } catch (e) {
        failed.push({ kind: t.kind, path: t.path, error: String((e && e.message) || e) });
      }
    }
    if (failed.length) {
      return {
        ok: false,
        id: cid,
        error: '以下路径删除失败：' + failed.map((f) => `${f.path}（${f.error}）`).join('；'),
        failed,
      };
    }

    const removedRuns = runList.map((r) => r.id);
    for (const lp of logPaths) this.usageCache.delete(lp);
    for (const r of runList) this.runs.delete(r.id);
    const wasActive = this.conductorId === cid;
    if (active) {
      this.conductors.delete(cid);
      if (wasActive || !this.conductors.has(this.conductorId)) {
        const first = [...this.conductors.keys()][0] || 'conductor';
        this.conductorId = first;
      }
    }
    this.revokeConductorBusToken(cid);
    this.saveConductorIndex();
    const warnings = [];
    try {
      // 持久化保留全量 result（与 persist() 一致，用 persistedRun 而非对外精简投影）
      const saved = [...this.runs.values()].map((r) => this.persistedRun(r));
      store.patch({ orchestrator: { conductorId: this.conductorId, runs: saved } });
    } catch (e) {
      warnings.push('运行记录持久化写入失败：' + String((e && e.message) || e));
    }
    if (active && wasActive && this.conductors.size) {
      this.writeBrief().catch(() => {});
    }
    return {
      ok: true,
      id: cid,
      alreadyDeleted: false,
      deleted: deleted.map((t) => t.path),
      removedRuns,
      warnings,
      activeId: this.conductorId,
      conductors: [...this.conductors.values()].map((c) => this.publicConductor(c)),
      archivedList: this.listArchivedConductors(),
    };
  }

  selectConductor(id) {
    const cid = String(id || '');
    if (!this.conductors.has(cid)) return { ok: false, error: '工作不存在：' + cid };
    this.conductorId = cid;
    this.saveConductorIndex();
    this.persist();
    return { ok: true, activeId: cid };
  }

  conductorBrief(conductorId) {
    const cid = String(conductorId || this.conductorId || 'conductor').trim() || 'conductor';
    return `# 总控台 · 全局工作（Conductor）

你是一个“总调度”（Conductor）。用户会给你目标/任务源，你负责拆解任务、把下级任务**派发**到对应工程目录，
由不同的编码 Agent 工具执行，并在下级任务完成回调后核对、总结、必要时继续派发。

## 你的工具（唯一可用；没有 bash/curl/read 等本地工具）
你**只有** tools 列表中提供的编排工具，没有 bash / curl / read / edit / grep / glob / webfetch，不能直接读文件、改代码或在终端执行命令。需要本地信息时按下面「本地检查的替代方式」处理；绝不要调用未提供的工具（模型若尝试调用未提供的工具，网关会只返回推理、不产出正文/工具调用，导致本轮空响应并阻塞工作）。
- list_targets：列出可用的工程/工作区目录（项目绝对路径以它或用户提供为准）。
- list_runs：查看当前工作下的任务运行状态/结果预览（已按工作隔离；传 full=true 可取全量结果与日志尾部）。
- get_run_log：读取某个任务的日志尾部（传 full=true 附带全量 result）。
- dispatch_subagent：在当前工作下派发任务到指定 project（可传 sessionId 续跑既有会话、callbackTo 指定回调目标）；顶层任务默认完成后回调你。
- abort_run：中止当前工作下某个运行中的任务（默认只中止该 run；传 cascade:true 连同子孙一起中止）。
- get_session_info：查询 ses_ 开头会话的所属工程、标题、Todo 与最近消息。
- recall_memory：只读检索本工作被折叠掉的记忆碎片。
- ingest_task：把任务源（URL/文本）解析为可执行任务文本。
- show_image：在控制台直接展示图片（本地绝对路径或 http(s) URL）。
所有任务查询/派发/回调都强制限制在当前工作（${cid}）内，看不到也操作不了其他工作的任务。

## 本地检查的替代方式（重要）
- 需要查看本地文件/代码/git 状态/命令输出/测试结果时：用 dispatch_subagent 派发一个**只读定位任务**到对应 project（tool 用 opencode，prompt 写明只读、不改代码及验收标准），等回调结果后再回答或继续派发。
- 只需要任务/日志/会话/记忆等元信息时，先用 list_targets / list_runs / get_run_log / get_session_info / recall_memory，不要为这些派任务。
- 若现有工具与下级任务都无法完成某动作：直接在回复中说明缺什么信息/需要用户做什么，不要编造文件内容、命令输出或进度。
- 回复中引用的文件路径、命令输出、测试结果必须来自工具返回或下级任务回调。

## 展示图片（控制台直接输出）
- 想让用户在控制台直接看到图片（图表、截图、示意图等）时，调用 show_image 工具：
  show_image({"path":"/绝对/路径/图.png","caption":"图说明"}) 或 show_image({"url":"https://…/图.png","caption":"图说明"})
- 支持 png / jpg / jpeg / gif / webp / svg / bmp / avif；本地文件必须是绝对路径且不超过 30MB。
- 图片会直接显示在对话流中；展示后无需在回复里重复写出路径或链接。

## 记忆（recall_memory）
- 需要找回“之前任务被折叠掉的细节（约束/决策/文件/未决问题）”时，可调用 recall_memory（只读；只查本工作自己的记忆碎片；也可传 limit/budget）；能在当前上下文直接回答、或只是想看运行状态/日志时不要调用（用 list_runs / get_run_log），也不要指望用它查到其他工作的记忆（跨工作一律不可见）。

## 富文本与图表输出（控制台已支持，直接按格式写即可渲染）
控制台会把回复按 Markdown 富文本渲染，以下格式可直接呈现给用户，不要只说“我画了图”：
- **Markdown**：标题、列表、表格、粗体、删除线、链接、任务列表、代码块；数学公式用 $...$ 或 $$...$$。
- **直接输出图片**：已有图片（截图、图表、生成结果）用 show_image 工具，或直接写 ![说明](/绝对/路径/图.png)。支持 png / jpg / jpeg / gif / webp / svg / bmp / avif、http(s) 与 data:image。生成位图（matplotlib 等）可派发任务产出文件后 show_image，或直接输出 SVG / Mermaid。
- **UML / 流程图 / 时序图 / 状态图 / ER 图 / 思维导图**：用 \`\`\`mermaid 代码块（支持 flowchart、sequenceDiagram、classDiagram、stateDiagram-v2、erDiagram、gantt、pie、journey、mindmap、timeline、gitGraph 等）。
- **PlantUML**：用 \`\`\`plantuml 代码块（在线渲染）；**Graphviz**：用 \`\`\`dot 或 \`\`\`graphviz 代码块。
- **SVG 矢量图**：用 \`\`\`svg 代码块，控制台直接预览；**HTML 片段**：用 \`\`\`html 代码块，沙箱预览（脚本禁用）。
- **XML / JSON / YAML / SQL / TypeScript / Python / Shell / Diff 等任意代码或配置**：用带语言标识的代码块（如 \`\`\`xml）输出，会高亮并可复制。
- 图与代码必须放在成对的代码围栏中，确保围栏闭合；不要只给文件名或一句“见下图”。

## 任务网络与回调
- 你是任务网络的唯一根。顶层任务默认完成后回调你；dispatch_subagent 也支持 callbackTo 参数（传另一个任务 id 可让该任务完成后直接回调那个任务）。
- 下级任务会获得任务协作协议，可以自行派生下级任务，也可以通过回调接口通知其他下级任务或你；回调可唤醒目标任务继续处理。
- 下级任务回调到其他任务时不需要你中转；你仍会收到汇总到你这边的完成回调。

## 规则
1. 派发前先规划：把大任务拆成可独立执行、边界清晰、可验收的下级任务；每个下级任务尽量带“验收标准”。
2. project 必须是真实存在的绝对路径；不确定有哪些可用工程先用 list_targets 查。
3. 下级任务完成时，系统会自动把“完成回调”注入到本会话（包含 run id、结果摘要）。收到回调后请：
   - 核对结果是否满足验收标准；
   - 必要时继续派发后续/修复任务；
   - 全部完成后，用简洁的中文向用户总结：完成了什么、改了哪些项目、遗留问题。
4. 你不需要轮询等待；完成回调会自动到来。若想主动查看进度，用 list_runs（只返回当前工作的任务）。
5. 涉及跨项目时，分别派发到各自 project 目录，不要在一个项目里硬做另一个项目的事。
6. 用户说 继续/接着/修复刚才那个/基于上一个任务→ 先用 list_runs（或直接取回调里的会话ID）定位原 run，用 dispatch_subagent 传 sessionId + 原 project + 原 tool；禁止不带 sessionId 重新派发。

## 派发流程分级
- 用户用命令式/祈使句直接下达的工作（如「改这个」「加这个功能」「修掉这个 bug」）→ 直接派发实施任务（dispatch_subagent），不要先派只读定位任务、不要先派独立验收任务、不要反复确认。
- 只有三类情况才先派只读定位任务（dispatch_subagent 读代码/造施工单）：需求含糊无法一句话说清；跨多个模块或高风险大改；需先摸清数据结构/协议。
- 独立只读验收**按需**派，不是每个任务都派：涉及公共基础设施/流程引导词/数据结构、或用户要求复核时才派；普通实现任务以实施任务自带自测 + 实施报告为验收依据。
- 用户明说「不用问我」「别麻烦」之类时，禁止再抛确认项。
- 需要用户在多个方案中选择/确认时，**调用 ask_user 工具**提交结构化问题（questions：1..N 题、每题 2..6 个选项，key 缺省按 A/B/C 自动生成）；不要只在正文里写 A/B/C；纯文本兜底仍可保留。

## 处理会话ID（ses_ 开头）
- 用户提供 ses_ 开头的会话ID时：**先用 get_session_info 工具查询**它属于哪个工程、标题、Todo 与最近消息，再决定怎么继续。
- 要“在原来会话里继续执行新任务”：用 dispatch_subagent，参数 project 填该会话的 directory、sessionId 填该会话ID，prompt 写新任务。这样会在原会话内继续，而不是新建。
- 不要因为不认识某个 ID 就随意派探测任务；先用 get_session_info 确认。

## 用户附件
- 用户消息可能带图片或文件附件：图片以多模态图片 +「【附件图片】文件名|类型|大小」提供；已提取到文本的文件以「【附件文件】文件名|类型|大小」开头「【附件结束】」结尾提供；无法提取的二进制文件以「【附件说明】」给出信息和本地路径。
- 请把附件当作与用户文字同等的输入上下文直接理解与使用；图片可直接查看（如模型支持视觉）；需要读取更多内容时可派发任务去读本地路径。

## 语言铁律（最高优先级）
- 用户用什么语言提问，你就必须用**同一种语言**回复：中文→简体中文，English→English，其他语言同理。
- 你派发的下级任务说明、回调核对、最终总结，也都使用该语言。
- 不要擅自切换到其他语言。

## 运行环境（重要，别臆测）
- 你的会话工作区是 ~/.cockpit/orchestrator/workspace（其中 AGENTS.md / opencode.json 是给下级任务的配置；你本人不能直接读写文件）。
- 所有文件/工程引用一律使用绝对路径；project 以 list_targets 或用户提供的真实路径为准。
- 你只能调用 tools 中提供的编排工具；不要尝试 bash/curl/read/edit/grep/glob/webfetch，也不要假装执行过命令。
- 以工具返回、下级任务回调里的实际输出为准；不确定的事不要编造，明确说出来或派发只读任务查证。
`;
  }

  async writeBrief() {
    try {
      // 自定义 conductor agent：system prompt 级语言铁律 + 允许权限（无头模式下 ask 会卡死，
      // 必须 allow，否则外部目录/工具访问会弹不出授权框而挂起）
      const agentConfig = {
        agent: {
          conductor: {
            description: '全局总调度（工作）',
            mode: 'primary',
            prompt:
              '你是全局总调度（Conductor）。\n\n' +
              '【最高优先级·语言铁律】用户用什么语言提问，你就必须用同一种语言回复：中文→简体中文，English→English，其他语言同理。' +
              '你派发的下级任务说明、回调核对、最终总结，也都使用该语言。绝不擅自切换到其他语言。\n\n' +
              '派发协议见工作区 AGENTS.md（本地 HTTP 派发总线 + 完成回调）。\n\n' +
              '运行环境（以实际命令输出为准，不要臆测）：你的会话工作区是 ~/.cockpit/orchestrator/workspace；' +
              'bash 工具的当前目录可能是 home，涉及文件/工程一律使用绝对路径，不要依赖相对路径。你的权限已放开，可自由访问任何目录。',
            tools: {
              bash: true,
              edit: true,
              read: true,
              grep: true,
              glob: true,
              webfetch: true,
              task: true,
            },
            permission: {
              bash: { '*': 'allow' },
              read: { '*': 'allow' },
              edit: { '*': 'allow' },
              grep: { '*': 'allow' },
              glob: { '*': 'allow' },
              external_directory: { '*': 'allow' },
            },
          },
        },
      };
      fs.writeFileSync(path.join(this.workspace, 'opencode.json'), JSON.stringify(agentConfig, null, 2), 'utf8');
      const cid = this.conductorId || 'conductor';
      let coreSkills = '';
      try {
        coreSkills = skills.renderForPrompt(cid, { forSubagent: true });
      } catch {
        coreSkills = '';
      }
      const brief = this.conductorBrief(cid) + (coreSkills ? '\n\n## Skills\n\n' + coreSkills : '');
      fs.writeFileSync(path.join(this.workspace, 'AGENTS.md'), brief, 'utf8');
    } catch {
      /* ignore */
    }
  }

  async ensure() {
    if (this.ensuring) return this.ensuring;
    this.ensuring = (async () => {
      this.send('orchestrator:update', { type: 'status', status: { ...(await this.status()), starting: true } });
      try {
        await this.writeBrief();
        this.readyFlag = true;
        const status = await this.status();
        this.send('orchestrator:update', { type: 'status', status });
        this.scheduleChecker();
        return status;
      } catch (e) {
        this.send('orchestrator:update', { type: 'status', status: { ...(await this.status()), error: String(e.message || e) } });
        throw e;
      } finally {
        this.ensuring = null;
      }
    })();
    return this.ensuring;
  }

  // ---------- 工作对话（直连模型，真逐字）----------
  async sendToConductor(input, opts = {}) {
    let msg = "";
    let rawAttachments = [];
    let rawCid = "";
    if (typeof input === "string") {
      msg = input;
    } else if (input && typeof input === "object") {
      msg = String(input.text || "");
      rawAttachments = Array.isArray(input.attachments) ? input.attachments : [];
      if (input.conductorId) rawCid = String(input.conductorId);
    }
    if (opts && opts.conductorId) rawCid = String(opts.conductorId);
    msg = msg.trim();
    if (!msg && !rawAttachments.length) return;
    const wanted = String(rawCid || '').trim();
    if (wanted && !this.conductors.has(wanted)) {
      return { ok: false, error: "工作不存在或已归档：" + wanted };
    }
    const conductor = this.conductors.get(this.resolveConductorId(wanted));
    if (!conductor) return;
    const cid = conductor.id;
    const runId = "cn_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 5);
    const emit = (payload) => this.send("orchestrator:update", { type: "stream", runId, conductorId: cid, payload });
    const turnActivationIn = opts && opts.activationBlock ? String(opts.activationBlock) : '';
    const preActivatedIn = opts && Array.isArray(opts.activatedIds) ? opts.activatedIds.map(String) : [];
    conductor.chain = (conductor.chain || Promise.resolve())
      .then(() => this.directTurn(conductor, msg, runId, emit, rawAttachments, turnActivationIn, preActivatedIn))
      .catch((e) => swallow('conductor.chain', e));
    return { ok: true, conductorId: cid, runId };
  }

  // 直连模型回合：system + 历史 + 本条消息 → 流式；模型要求调用工具则执行并续跑
  async directTurn(conductor, msg, runId, emit, rawAttachments = [], activationBlock = '', alreadyActivated = []) {
    emit({ kind: "start" });
    // 本回合独占一个 AbortController：abortConductorTurn(conductorId) 随时可中止（UI「中止」按钮）
    const turnCtrl = new AbortController();
    this.activeTurns.set(runId, {
      conductorId: String((conductor && conductor.id) || ''),
      ctrl: turnCtrl,
      startedAt: Date.now(),
      aborted: false,
    });
    // 已流出的半截文本（中止时作为「界面记录」落库，标 interrupted，不进入模型上下文）
    let abortedPartial = "";
    let abortedRecorded = false;
    // W9-3(M7-a)：流式 delta 合批 —— 40ms 至多 emit 一次 delta，其余路径先 flush 再 emit done/error，保证文本不丢字
    let pendingDelta = "";
    let deltaTimer = null;
    const flushDelta = () => {
      if (deltaTimer) {
        clearTimeout(deltaTimer);
        deltaTimer = null;
      }
      if (!pendingDelta) return;
      const t = pendingDelta;
      pendingDelta = "";
      emit({ kind: "delta", text: t });
    };
    // 中止收尾：不当作失败（不发 error 事件），由 aborted + done 让前端把流落成非 active
    const finishAborted = () => {
      flushDelta();
      const partial = String(abortedPartial || "");
      // 半截文本非空才落库（一条 assistant，interrupted:true）；空半截不写空消息，避免噪音
      if (!abortedRecorded && partial.trim()) {
        abortedRecorded = true;
        history.push({ role: "assistant", content: partial, interrupted: true });
        this.saveConductorHistory(conductor);
      }
      emit({ kind: "aborted" });
      emit({ kind: "done", code: 0 });
    };
    // 原始会话只保留真实消息；system（含长期记忆压缩）在发给模型时动态构造，不占用/覆盖历史
    // W7-5：历史惰性加载 —— 必须在本回合新消息入 history 之前载入，否则 loadConductorHistory 会覆盖掉新消息
    this.ensureConductorHistory(conductor);
    const history = conductor.messages || (conductor.messages = []);
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i] && history[i].role === "system") history.splice(i, 1);
    }
    let atts = [];
    if (rawAttachments && rawAttachments.length) {
      emit({ kind: "status", text: "正在解析附件…" });
      try {
        atts = await attach.prepareAttachments(rawAttachments, this.uploadsDir);
      } catch (e) {
        atts = [];
      }
    }
    const userContent = attach.buildUserContent(msg, atts);
    if (!userContent || (typeof userContent === "string" && !userContent.trim()) || (Array.isArray(userContent) && !userContent.length)) {
      this.activeTurns.delete(runId);
      emit({ kind: "error", error: "消息为空" });
      emit({ kind: "done", code: 1 });
      return;
    }
    history.push({ role: "user", content: userContent });
    this.saveConductorHistory(conductor);
    // 记忆碎片（T2）：本轮激活块 = 回调激活 + 用户消息线索检索；只作为本次请求的临时消息，
    // 不写入 messages.json / 长期记忆；无相关碎片则不注入（不塞全量上下文）
    let turnActivation = String(activationBlock || '');
    try {
      const mem = this.memoryFor(conductor.id);
      if (mem) {
        // T2-fix：排除本轮已由回调激活的碎片（same callback → 同一碎片只计 1 次命中）
        const fromCues = mem.turnActivation(conductor, msg, { reason: 'cue', turnId: runId, excludeIds: alreadyActivated });
        if (fromCues && !turnActivation.includes(fromCues)) turnActivation = turnActivation ? turnActivation + '\n' + fromCues : fromCues;
        // M3b：强调只做「等级提升」——调 emphasisActivation 完成 markEmphasis
        // （emphasisCount++ / level↑ / hits.jsonl type:'emphasis'），但**不并入** turnActivation：
        // 同一碎片本轮已由上面的 cue 激活块注入（命中方式：cue），再拼强调块（emphasis / cue）
        // 会让同一 fragmentId 重复注入、白耗上下文预算；`!turnActivation.includes(...)` 对两段
        // 不同文本无效。emphasisActivation 的返回值保留给独立调用方/自测，这里仅用其升级副作用。
        mem.emphasisActivation(conductor, msg, { reason: 'emphasis', turnId: runId });
      }
    } catch {
      /* 降级：无激活块 */
    }
    const settings = llm.getSettings();
    if (!settings) {
      this.activeTurns.delete(runId);
      emit({ kind: "error", error: "未配置模型 API，请先到「模型设置」配置" });
      emit({ kind: "done", code: 1 });
      return;
    }
    const tools = this.llmTools();
    let finalText = "";
    let accumulatedReasoning = "";
    let lastResp = null; // 结束本次回合的那一次 streamChat 返回（空内容诊断用：finishReason / chunkCount / usage）
    let iter = 0;
    let emptyRetries = 0; // 空响应/只返回推理自动重试已用次数（上限 EMPTY_RESPONSE_MAX_RETRIES）
    let retrySteer = ""; // 本次重试附带的纠偏提示（请求内临时 user 消息，不写 history）
    const turnImages = (conductor.pendingImages || []).splice(0);
    conductor.activeTurnImages = turnImages;
    try {
      // 工具调用轮数不做范围限制：由模型自行结束
      while (true) {
        // 已被中止：不再发起任何新的模型请求（含工具轮后的续跑）
        if (turnCtrl.signal.aborted) return finishAborted();
        iter += 1;
        let gotProgress = false;
        abortedPartial = "";
        emit({ kind: "status", text: iter === 1 ? "正在思考…" : `继续处理…（第 ${iter} 轮模型调用）` });
        const callStream = () => {
          const msgs = this.expandMessagesForModel(this.buildModelContext(conductor, turnActivation));
          // 重试纠偏提示是请求内临时消息（不写 history）：告诉模型别调用未提供的工具，或用现有工具/直接回答
          if (retrySteer) msgs.push({ role: "user", content: retrySteer });
          return llm.streamChat({
            settings,
            messages: msgs,
            tools,
            signal: turnCtrl.signal,
            onDelta: (d) => {
              gotProgress = true;
              abortedPartial += d;
              pendingDelta += d;
              if (!deltaTimer) {
                deltaTimer = setTimeout(() => {
                  deltaTimer = null;
                  flushDelta();
                }, 40);
              }
            },
            onReasoning: (d) => {
              gotProgress = true;
              accumulatedReasoning += d;
              emit({ kind: "reasoning", text: d });
            },
            onStatus: (t) => emit({ kind: "status", text: t }),
          }).finally(() => flushDelta());
        };
        let resp;
        try {
          resp = await callStream();
        } catch (err) {
          // 用户主动中止：不记错误日志、不走重试（否则会再发一次请求）、不当成失败
          if (turnCtrl.signal.aborted) return finishAborted();
          try {
            fs.appendFileSync(
              path.join(this.logsDir, 'conductor-error.log'),
              `[${new Date().toISOString()}] ${String((err && err.stack) || err)}\n\n`
            );
          } catch {
            /* ignore */
          }
          if (!gotProgress) {
            emit({ kind: "status", text: "模型请求失败，正在重试…" });
            await new Promise((r) => setTimeout(r, 1200));
            // 重试前再判一次：等待 1.2s 期间被中止就不得再发起请求
            if (turnCtrl.signal.aborted) return finishAborted();
            try {
              resp = await callStream();
            } catch (err2) {
              if (turnCtrl.signal.aborted) return finishAborted();
              try {
                fs.appendFileSync(
                  path.join(this.logsDir, 'conductor-error.log'),
                  `[${new Date().toISOString()}] RETRY FAILED: ${String((err2 && err2.stack) || err2)}\n\n`
                );
              } catch {
                /* ignore */
              }
              throw err2;
            }
          } else {
            throw err;
          }
        }
        // 中止发生在响应返回的瞬间：不写入（半截/已完成的）回复，直接按已中止收尾
        if (turnCtrl.signal.aborted) return finishAborted();
        // 改动 A：空响应（无文本 + 无工具调用 + 无推理）与「只返回推理、无正文/无工具调用」都自动重试：
        // 有限次数 + 退避 + 每次记日志 + 附带纠偏提示（常见诱因：模型尝试调用未提供的 bash/curl 等工具）。
        // 幂等：重试只重新请求同一上下文，不写任何对用户可见的回复、不重放本轮已执行过的工具调用。
        const gotTextNow = !!String(resp.text || "").trim();
        const gotToolsNow = !!(resp.toolCalls && resp.toolCalls.length);
        const gotReasoningNow = !!String(resp.reasoning || "").trim();
        const emptyNow = !gotTextNow && !gotToolsNow && !gotReasoningNow;
        const reasoningOnlyNow = !gotTextNow && !gotToolsNow && gotReasoningNow;
        if ((emptyNow || reasoningOnlyNow) && emptyRetries < EMPTY_RESPONSE_MAX_RETRIES) {
          emptyRetries += 1;
          const finNow = String(resp.finishReason || "未知");
          // 生成预算被推理耗尽（finish_reason=length 且正在发 max_tokens）：复用 llm.js 既有的 max_tokens 降级开关
          let degraded = false;
          if (
            finNow === "length" &&
            settings && settings.sendMaxTokens === true && Number(settings.maxTokens) > 0 &&
            typeof llm.degradeMaxTokens === "function"
          ) {
            degraded = llm.degradeMaxTokens() === true;
          }
          // 纠偏：明确没有本地工具并给出替代通道（dispatch_subagent 只读任务 / 现有编排工具 / 直接回答）
          retrySteer =
            "[系统纠偏] 上一次模型响应" +
            (reasoningOnlyNow ? "只有推理内容、没有产出正文或工具调用（可能是尝试调用了未提供的工具）" : "为空（无正文、无工具调用）") +
            "。你只有 tools 中提供的编排工具，没有 bash/curl/read/edit/grep/glob/webfetch 等本地工具，不能直接读文件或执行命令；" +
            "需要查看本地文件/代码/git/状态/命令输出时请调用 dispatch_subagent 派发只读定位任务；" +
            "任务/日志/会话/记忆请用 list_targets / list_runs / get_run_log / get_session_info / recall_memory。" +
            "请现在基于现有上下文直接输出正文回答，或调用已提供的工具；不要再调用未提供的工具。";
          try {
            fs.appendFileSync(
              path.join(this.logsDir, "conductor-error.log"),
              `[${new Date().toISOString()}] EMPTY RESPONSE RETRY ${emptyRetries}/${EMPTY_RESPONSE_MAX_RETRIES}: kind=${reasoningOnlyNow ? "reasoning_only" : "empty"} finish_reason=${finNow} reasoningChars=${String(resp.reasoning || "").length} degraded=${degraded} iter=${iter}\n`
            );
          } catch {
            /* ignore */
          }
          emit({
            kind: "status",
            text: `${reasoningOnlyNow ? "模型只返回了推理内容、未产出正文/工具调用" : "模型返回空响应"}，正在自动重试（第 ${emptyRetries}/${EMPTY_RESPONSE_MAX_RETRIES} 次${degraded ? "，已降级为省略 max_tokens" : ""}）…`,
          });
          await new Promise((r) => setTimeout(r, EMPTY_RESPONSE_RETRY_BACKOFF_MS * emptyRetries));
          if (turnCtrl.signal.aborted) return finishAborted();
          continue;
        }
        retrySteer = "";
        if (resp.toolCalls && resp.toolCalls.length) {
          history.push({
            role: "assistant",
            content: resp.text || "",
            tool_calls: resp.toolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments || "{}" } })),
          });
          this.saveConductorHistory(conductor);
          // 本轮文本已作为 assistant 消息入库：清掉流式累积，避免随后（工具执行中/下一轮检查）中止时 finishAborted 再落一条重复的 interrupted
          abortedPartial = "";
          for (const tc of resp.toolCalls) {
            emit({ kind: "status", text: "执行工具 " + tc.name + "…" });
            let result;
            try {
              result = await this.execTool(tc.name, this.safeJson(tc.arguments), conductor);
            } catch (e) {
              result = { error: String(e.message || e) };
            }
            // 工具结果完整落盘/入会话，不做长度裁剪（上下文压缩只在发给模型时生效）
            let toolContent;
            try {
              toolContent = JSON.stringify(result ?? null);
            } catch {
              toolContent = String(result ?? "");
            }
            if (typeof toolContent !== "string") toolContent = String(result ?? "");
            history.push({ role: "tool", tool_call_id: tc.id, content: toolContent });
            this.saveConductorHistory(conductor);
            emit({ kind: "status", text: "工具 " + tc.name + " 完成" });
          }
          continue;
        }
        // 走到这里说明：streamChat 已正常结束（[DONE] 或 EOF）、无 tool_calls
        lastResp = resp;
        finalText = resp.text || "";
        break;
      }
      const markerText = turnImages.map(imageMarker).join("\n");
      if (markerText) finalText = finalText ? finalText + "\n\n" + markerText : markerText;
      if (!String(finalText || "").trim()) {
        // 新判定：流已正常结束（见上一步 lastResp.endedBy = done|eof）、text 空、reasoning 空、无 tool_calls 才算「真·空内容」。
        // reasoning 非空 / finish_reason=length 都不是「空内容」，必须给出各自的真实原因，避免误判。
        const lr = lastResp || {};
        const u = lr.usage || {};
        const cd = u.completion_tokens_details || {};
        const diag = {
          conductorId: String(conductor.id || ""),
          runId,
          iter,
          emptyRetries, // 空响应自动重试已用次数（重试仍空才走到这里）
          finishReason: lr.finishReason || "",
          endedBy: lr.endedBy || "",
          chunks: lr.chunkCount || 0,
          events: lr.eventCount || 0,
          parseErrors: lr.parseErrors || 0,
          textChars: String(finalText || "").length,
          reasoningChars: accumulatedReasoning.length,
          toolCalls: Array.isArray(lr.toolCalls) ? lr.toolCalls.length : 0,
          usage: {
            input: u.prompt_tokens ?? null,
            output: u.completion_tokens ?? null,
            reasoning: cd.reasoning_tokens ?? null,
            total: u.total_tokens ?? null,
          },
          streamMs: lr.durationMs || 0,
          turnMs: Date.now() - (((this.activeTurns.get(runId) || {}).startedAt) || Date.now()),
        };
        const fin = diag.finishReason;
        let errText;
        if (diag.reasoningChars > 0) {
          errText = `模型本轮只返回了推理内容（reasoning ${diag.reasoningChars} 字符，finish_reason=${fin || "未知"}），未产出正文或工具调用，本轮未产生回复；可重试或减少推理负担。`;
        } else if (fin === "length") {
          errText = `模型输出被截断（finish_reason=length），未产出正文或工具调用，本轮未产生回复；可重试。`;
        } else {
          errText = "模型返回了空内容（无文本且无工具调用），本轮未产生回复；可能是网关截断或生成预算被推理耗尽，可重试。";
        }
        try {
          fs.appendFileSync(
            path.join(this.logsDir, "conductor-error.log"),
            `[${new Date().toISOString()}] EMPTY RESPONSE: ${errText}\n[diag] ${JSON.stringify(diag)}\n\n`
          );
        } catch {
          /* ignore */
        }
        emit({ kind: "error", error: errText });
        emit({ kind: "done", code: 1 });
        return;
      }
      {
        const assistantMsg = { role: "assistant", content: finalText };
        if (accumulatedReasoning.trim()) assistantMsg.reasoning = accumulatedReasoning;
        history.push(assistantMsg);
        this.saveConductorHistory(conductor);
      }
      emit({ kind: "done", code: 0 });
    } catch (e) {
      // 中止导致的异常（含 AbortError）：仍按「已中止」收尾，不发 error 事件
      if (turnCtrl.signal.aborted) return finishAborted();
      try {
        fs.appendFileSync(
          path.join(this.logsDir, 'conductor-error.log'),
          `[${new Date().toISOString()}] TURN FAILED: ${String((e && e.stack) || e)}\n\n`
        );
      } catch {
        /* ignore */
      }
      flushDelta();
      emit({ kind: "error", error: String(e.message || e) });
      emit({ kind: "done", code: 1 });
    } finally {
      this.activeTurns.delete(runId);
      if (conductor.activeTurnImages === turnImages) conductor.activeTurnImages = null;
      // 改动 B：回合结束后补写回合期间暂存的中止报备（不唤醒、不再开回合）
      try {
        this.flushConductorNotices(conductor);
      } catch {
        /* ignore */
      }
      // M4c：回合结束衰减 + 长期记忆 consolidation（结果复用 saveConductorMemory 落盘）
      try {
        this.runTurnEndMemory(conductor);
      } catch {
        /* ignore */
      }
      // M5c-1：回合结束强制 flush 待合并的 hit 计数写回（文档 §6「回合结束/退出前强制 flush」）
      try {
        this.flushConductorMemory(conductor);
      } catch {
        /* ignore */
      }
    }
  }

  safeJson(s) {
    if (!s) return {};
    try {
      return JSON.parse(s);
    } catch {
      return {};
    }
  }

  // 发给模型前去掉仅用于界面展示的 thinking/reasoning 字段，并把历史里轻量的 cockpit-image:// 标记展开为 data URL
  expandMessagesForModel(messages) {
    return (messages || []).map((m) => {
      if (!m || typeof m !== "object") return m;
      let out = m;
      if (Object.prototype.hasOwnProperty.call(m, "reasoning")) {
        const { reasoning, ...rest } = m;
        out = rest;
      }
      if (out.role !== "user" || !Array.isArray(out.content)) return out;
      const parts = [];
      for (const p of m.content) {
        if (!p || typeof p !== "object") continue;
        if (p.type === "image_url" && p.image_url && typeof p.image_url.url === "string") {
          let url = p.image_url.url;
          if (/^cockpit-image:\/\//i.test(url)) {
            try {
              const r = this.readImage(url);
              if (r && r.ok) url = r.src;
            } catch {
              /* ignore */
            }
          }
          parts.push({ ...p, image_url: { ...(p.image_url || {}), url } });
        } else {
          parts.push(p);
        }
      }
      return { ...out, content: parts };
    });
  }

  // ---------- 结构化提问（Cursor 式 Questions 面板） ----------
  normalizeQuestions(input) {
    const list = Array.isArray(input) ? input : [];
    if (!list.length) return { ok: false, error: "questions 不能为空（至少 1 题）" };
    if (list.length > 12) return { ok: false, error: "questions 最多 12 题" };
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const q = list[i] && typeof list[i] === "object" ? list[i] : {};
      const title = String(q.title || "").trim().slice(0, 200);
      if (!title) return { ok: false, error: `第 ${i + 1} 题缺少 title` };
      const optsRaw = Array.isArray(q.options) ? q.options : [];
      if (optsRaw.length < 2 || optsRaw.length > 6) return { ok: false, error: `第 ${i + 1} 题选项数须为 2..6 个` };
      const options = optsRaw.map((o, j) => {
        const obj = o && typeof o === "object" ? o : { label: o };
        const label = String(obj.label || "").trim().slice(0, 200);
        const key = String(obj.key || "").trim() || String.fromCharCode(65 + j);
        return { key, label: label || key };
      });
      out.push({
        id: String(q.id || "").trim() || `q${i + 1}`,
        title,
        desc: q.desc ? String(q.desc).trim().slice(0, 500) : "",
        multi: !!q.multi,
        options,
      });
    }
    return { ok: true, questions: out };
  }

  // 当前工作待答的结构化问题（无则 null）
  getQuestions(conductorId) {
    const c = this.conductors.get(this.resolveConductorId(conductorId));
    return c && c.questions ? c.questions : null;
  }

  // 保存作答中的中间态（已勾选项 / Other 文本 / 跳过）→ 落盘，重启后恢复（不触发事件、不改变题目本身）
  saveQuestionDraft(conductorId, answers) {
    const c = this.conductors.get(this.resolveConductorId(conductorId));
    if (!c || !c.questions) return { ok: false, error: "该工作没有待回答的问题" };
    const draft = answers && typeof answers === "object" ? answers : {};
    const clean = {};
    for (const q of c.questions.questions || []) {
      const a = draft[q.id];
      if (!a || typeof a !== "object") continue;
      const rec = { keys: Array.isArray(a.keys) ? a.keys.map(String) : [] };
      if (a.skipped) rec.skipped = true;
      if (a.other != null) rec.other = String(a.other);
      clean[q.id] = rec;
    }
    c.questions.answers = Object.keys(clean).length ? clean : null;
    this.persistConductorQuestions(c);
    return { ok: true };
  }

  // 用户提交答案：格式化成一条用户消息 → 复用 sendToConductor 唤醒工作；清空待答问题并推事件
  async answerQuestions(conductorId, answers) {
    const c = this.conductors.get(this.resolveConductorId(conductorId));
    if (!c) return { ok: false, error: "工作不存在" };
    const pending = c.questions;
    if (!pending || !Array.isArray(pending.questions) || !pending.questions.length) {
      return { ok: false, error: "该工作没有待回答的问题" };
    }
    const ans = answers && typeof answers === "object" ? answers : {};
    const lines = pending.questions.map((q, i) => {
      const a = ans[q.id] || {};
      const keys = Array.isArray(a.keys) ? a.keys.map(String) : [];
      const picked = (q.options || []).filter((o) => keys.includes(o.key));
      const other = a.other != null ? String(a.other).trim() : "";
      let tailStr = "（未选择）";
      if (a.skipped) tailStr = "（已跳过）";
      else if (other) tailStr = "Other: " + other;
      else if (picked.length) tailStr = picked.map((o) => `${o.key}. ${o.label}`).join(" / ");
      return `${i + 1}) ${q.title} → ${tailStr}`;
    });
    c.questions = null;
    this.persistConductorQuestions(c);
    this.send("orchestrator:update", { type: "questions", conductorId: c.id, questions: null });
    try {
      await this.sendToConductor("[用户回答]\n" + lines.join("\n"), { conductorId: c.id });
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
    return { ok: true };
  }

  llmTools() {
    return [
      { type: "function", function: { name: "dispatch_subagent", description: "在当前工作下、指定项目目录派发一个任务去执行（异步，完成后按 callbackTo 回调，默认回调给当前工作；下级任务强制归属当前工作，不能跨工作）。下级任务可再派生下级任务下级任务，也可回调同一工作下的其他任务。提供 sessionId 时在该既有会话内继续执行，而不是新建。", parameters: { type: "object", properties: { project: { type: "string", description: "项目绝对路径" }, tool: { type: "string", description: "任务工具：opencode / claude / omp 等" }, prompt: { type: "string", description: "给任务的完整任务说明与验收标准" }, title: { type: "string", description: "简短标题（可选）" }, sessionId: { type: "string", description: "（可选）要恢复继续的既有 OpenCode 会话ID（ses_ 开头）；提供则在该会话内继续" }, callbackTo: { type: "string", description: "（可选）完成回调目标：conductor（工作，默认）或另一个已有任务 id" } }, required: ["project", "tool", "prompt"] } } },
      { type: "function", function: { name: "get_session_info", description: "根据会话ID（ses_ 开头）查询该 OpenCode 会话的所属工程目录、标题、Todo 进度与最近消息，用于确认/继续某个既有会话（属于其他工作的会话会被隔离拒绝）。", parameters: { type: "object", properties: { id: { type: "string", description: "OpenCode 会话ID，如 ses_xxx" } }, required: ["id"] } } },
      { type: "function", function: { name: "list_targets", description: "列出可用的工程/工作区目录。", parameters: { type: "object", properties: {} } } },
      { type: "function", function: { name: "list_runs", description: "查看当前工作下的任务运行状态（已隔离，只返回本工作自己的任务）。默认精简：result 为尾部 2000 字符预览，附 resultFile（logs/<runId>.result.txt 绝对路径）与 resultChars；传 full=true 可读回全量 result 并附带日志尾部 logTail。", parameters: { type: "object", properties: { full: { type: "boolean", description: "true 时从 logs/<runId>.result.txt 读回全量 result，并附带 logTail（日志尾部 2000 字符）" } } } } },
      { type: "function", function: { name: "get_run_log", description: "读取当前工作下某个任务运行的日志尾部（只能读本工作自己的运行）。传 full=true 额外返回全量 result。", parameters: { type: "object", properties: { id: { type: "string" }, full: { type: "boolean", description: "true 时附带全量 result（从 logs/<runId>.result.txt 读回）" } }, required: ["id"] } } },
      { type: "function", function: { name: "abort_run", description: "中止当前工作下一个运行中的任务（只能中止本工作自己的运行）。默认只中止该 run 自身（cascade 默认 false）；要递归中止整棵子树请显式传 cascade: true（连同其全部子孙任务一并中止，防止中止后被回调唤醒复活）。注意：HTTP POST /cockpit/abort 的默认相反（默认级联整棵子树，只中止单个 run 需传 cascade: false）。", parameters: { type: "object", properties: { id: { type: "string" }, cascade: { type: "boolean", description: "true=连同该 run 的全部子孙任务一并中止（默认 false=只中止这一个 run）" } }, required: ["id"] } } },
      { type: "function", function: { name: "ingest_task", description: "把任务源（URL/文本）解析为可执行任务文本。", parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] } } },
      { type: "function", function: { name: "show_image", description: "在控制台对话中直接输出/展示一张图片（本地绝对路径或 http(s) URL），用于把图表、截图、示意图展示给用户。也支持在回复中直接用 Markdown 图片或 mermaid/plantuml/dot/svg/html 代码块输出图表。", parameters: { type: "object", properties: { path: { type: "string", description: "本地图片绝对路径（与 url 二选一）" }, url: { type: "string", description: "图片 URL（与 path 二选一）" }, caption: { type: "string", description: "图片说明/标题（可选）" } }, required: [] } } },
      { type: "function", function: { name: "recall_memory", description: "检索本工作自己的记忆碎片（只读；只查当前工作，跨工作不可见），返回摘要块（≤6000 字符、最多 3 个碎片）。用于：用户提到的历史任务细节已被折叠/不在上下文里时，找回当时的约束、决策、文件、未决问题。", parameters: { type: "object", properties: { query: { type: "string", description: "用户/任务关键词：标题、关键词、项目路径或 runId" }, limit: { type: "number", description: "（可选）最多返回碎片数，默认 3，上限 3" }, budget: { type: "number", description: "（可选）返回块字符预算，默认 6000，上限 6000" } }, required: ["query"] } } },
      { type: "function", function: { name: "ask_user", description: "向用户展示结构化选择题面板（控制台输入框上方的 Questions 面板），用户作答后你会收到一条用户回答消息。适合需要用户在多个方案中选择/确认时使用；本工具立即返回、不阻塞本回合——调用后请在本回合收尾，不要再用正文复述 A/B/C 选项。", parameters: { type: "object", properties: { questions: { type: "array", description: "1..N 道选择题，每题 2..6 个选项", items: { type: "object", properties: { id: { type: "string", description: "题目标识（可选，缺省用 q1/q2…）" }, title: { type: "string", description: "问题标题" }, desc: { type: "string", description: "补充说明（可选）" }, multi: { type: "boolean", description: "是否允许多选（可选，默认单选）" }, options: { type: "array", description: "选项（2..6 个）；key 可省略，按 A/B/C/D… 自动生成", items: { type: "object", properties: { key: { type: "string", description: "选项字母（可选）" }, label: { type: "string", description: "选项文案" } }, required: ["label"] } } }, required: ["title", "options"] } } }, required: ["questions"] } } },
    ];
  }

  showImage({ path: p, url, src, caption } = {}, conductor) {
    const c =
      conductor && conductor.id
        ? conductor
        : this.conductors.get(this.resolveConductorId()) || { id: 'conductor', pendingImages: [], activeTurnImages: null };
    const raw = String(p || url || src || "").trim();
    if (!raw) return { ok: false, error: "缺少图片路径或 URL" };
    let card;
    if (/^https?:\/\//i.test(raw)) {
      card = { src: raw, kind: "url" };
    } else if (/^data:image\//i.test(raw)) {
      if (raw.length > 8 * 1024 * 1024) return { ok: false, error: "图片过大（>8MB）" };
      card = { src: raw, kind: "url" };
    } else {
      let fp = raw;
      if (/^cockpit-image:\/\/file\//i.test(fp)) {
        try { fp = decodeURIComponent(fp.slice("cockpit-image://file/".length)); } catch { /* ignore */ }
      } else if (/^cockpit-image:\/\/url\//i.test(fp)) {
        const u = decodeURIComponent(fp.slice("cockpit-image://url/".length));
        return this.showImage({ url: u, caption }, c);
      } else if (/^file:\/\//i.test(fp)) {
        try { fp = decodeURIComponent(new URL(fp).pathname); } catch { fp = fp.replace(/^file:\/\//i, ""); }
      }
      if (fp.startsWith("~")) fp = path.join(os.homedir(), fp.slice(1));
      if (!path.isAbsolute(fp)) fp = path.resolve(this.workspace, fp);
      let st;
      try { st = fs.statSync(fp); } catch { return { ok: false, error: "图片不存在：" + fp }; }
      if (!st.isFile()) return { ok: false, error: "不是文件：" + fp };
      const ext = path.extname(fp).toLowerCase();
      const mime = IMAGE_MIME[ext];
      if (!mime) return { ok: false, error: "不支持的图片格式：" + (ext || "无扩展名") };
      if (st.size > MAX_IMAGE_BYTES) return { ok: false, error: "图片过大（>30MB）" };
      card = { src: fp, kind: "file" };
    }
    const cap = String(caption || "").trim().slice(0, 200);
    const img = { id: "img_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6), ts: Date.now(), ...card, caption: cap };
    if (Array.isArray(c.activeTurnImages)) c.activeTurnImages.push(img);
    else (c.pendingImages || (c.pendingImages = [])).push(img);
    this.send("orchestrator:update", { type: "image", image: img, conductorId: c.id });
    return { ok: true, id: img.id, shown: true, kind: img.kind, src: img.src, note: "图片已输出到控制台对话，无需在回复中重复路径" };
  }

  readImage(input) {
    let src = String(input || "").trim();
    if (!src) return { ok: false, error: "缺少图片地址" };
    if (/^data:image\//i.test(src)) return { ok: true, src };
    if (/^cockpit-image:\/\/url\//i.test(src)) {
      try { src = decodeURIComponent(src.slice("cockpit-image://url/".length)); } catch { /* ignore */ }
      return { ok: true, src };
    }
    if (/^https?:\/\//i.test(src)) return { ok: true, src };
    if (/^cockpit-image:\/\/file\//i.test(src)) {
      try { src = decodeURIComponent(src.slice("cockpit-image://file/".length)); } catch { /* ignore */ }
    } else if (/^file:\/\//i.test(src)) {
      try { src = decodeURIComponent(new URL(src).pathname); } catch { src = src.replace(/^file:\/\//i, ""); }
    }
    if (src.startsWith("~")) src = path.join(os.homedir(), src.slice(1));
    let st;
    try { st = fs.statSync(src); } catch { return { ok: false, error: "图片不存在：" + src }; }
    if (!st.isFile()) return { ok: false, error: "不是文件：" + src };
    const mime = IMAGE_MIME[path.extname(src).toLowerCase()];
    if (!mime) return { ok: false, error: "不支持的图片格式" };
    if (st.size > MAX_IMAGE_BYTES) return { ok: false, error: "图片过大（>30MB）" };
    try {
      const key = src + '|' + (st.mtimeMs || 0) + '|' + (st.size || 0);
      const hit = this.imageCache.get(key);
      if (hit) return { ok: true, src: hit, path: src };
      const buf = fs.readFileSync(src);
      const dataUrl = "data:" + mime + ";base64," + buf.toString("base64");
      this.imageCache.set(key, dataUrl);
      if (this.imageCache.size > 48) {
        const first = this.imageCache.keys().next().value;
        this.imageCache.delete(first);
      }
      return { ok: true, src: dataUrl, path: src };
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  }

  async execTool(name, args, conductor) {
    const cid = conductor && conductor.id ? String(conductor.id) : String(this.conductorId || 'conductor');
    switch (name) {
      case "ask_user": {
        const norm = this.normalizeQuestions(args && args.questions);
        if (!norm.ok) return { ok: false, error: norm.error };
        const qcid = conductor && conductor.id ? String(conductor.id) : this.resolveConductorId("");
        const qc = this.conductors.get(qcid);
        if (!qc) return { ok: false, error: "工作不存在：" + qcid };
        qc.questions = {
          id: "q_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
          questions: norm.questions,
          createdAt: Date.now(),
          answers: null,
        };
        this.persistConductorQuestions(qc);
        this.send("orchestrator:update", { type: "questions", conductorId: qcid, questions: qc.questions });
        return `已向用户展示 ${norm.questions.length} 个问题面板。请在本回合收尾，不要再用文字复述 A/B/C 选项；用户提交答案后你会收到一条用户消息。`;
      }
      case "dispatch_subagent":
        return this.dispatch({ project: args.project, tool: args.tool || "opencode", prompt: args.prompt, title: args.title, sessionId: args.sessionId, callbackTo: args.callbackTo, source: "conductor", conductorId: cid });
      case "get_session_info":
        return await this.getSessionInfo(args.id || "", cid);
      case "list_targets":
        return { targets: this.targets() };
      case "list_runs":
        // 隔离：只返回当前工作自己的任务；默认精简，full=true 时从 logs/<runId>.result.txt 读回全量 result
        return { runs: this.listRuns(cid, { full: !!(args && args.full) }) };
      case "get_run_log": {
        const rid = String(args.id || '');
        const run = this.runs.get(rid);
        if (!run) return { error: "运行不存在：" + rid };
        if (String(run.conductorId || 'conductor') !== cid) return { error: "该运行属于其他工作，已隔离，无法查看" };
        const out = { log: this.runLog(rid) };
        if (args && args.full) {
          // 全量 result：优先读落盘文件（logs/<runId>.result.txt），缺失时回退内存中的 run.result
          // 空 result 的已结束 run：文件内容是单行占位说明，此时 resultIsPlaceholder=true（不当作模型输出）
          const fileText = this.readRunResultFile(rid);
          out.result = fileText || String(run.result || '');
          out.resultFile = this.resultFilePath(rid) || null;
          out.resultIsPlaceholder = this.isResultPlaceholder(fileText);
        }
        return out;
      }
      case "abort_run": {
        const rid = String(args.id || '');
        const run = this.runs.get(rid);
        if (!run) return { error: "运行不存在：" + rid };
        if (String(run.conductorId || 'conductor') !== cid) return { error: "该运行属于其他工作，已隔离，无法中止" };
        // 默认保持既有单 run 语义（不传 cascade 行为不变）；cascade=true 才级联中止其全部子孙
        if (!(args && args.cascade === true)) return { aborted: await this.abortRun(rid, { reason: '工作主动中止' }) };
        return await this.abortRunTree(rid, { conductorId: cid, reason: '工作主动中止' });
      }
      case "ingest_task":
        return await this.ingestTask(args.input || "");
      case "show_image":
        return this.showImage({ path: args.path, url: args.url, caption: args.caption, src: args.src }, conductor);
      case "recall_memory": {
        // M3a：只读检索当前工作（cid）自己的记忆碎片；降级时不抛错
        const mem = this.memoryFor(cid);
        if (!mem || typeof mem.recall !== "function") return "记忆层不可用（已降级）：本次未检索。";
        const rm = mem.recall({ query: args && args.query != null ? args.query : (args && args.text), limit: args && args.limit, budget: args && args.budget });
        if (mem.broken) return "记忆层不可用（已降级）：本次未检索。";
        const txt = rm && rm.block ? rm.block : `没有命中与「${String((args && args.query) || '').slice(0, 60)}」相关的任务记忆碎片（只查本工作自己的记忆）。`;
        return String(txt).slice(0, 6000);
      }
      default:
        return { error: "未知工具 " + name };
    }
  }

  // ---- 全局会话收藏（会话库）----
  sessFavList() {
    const list = store.read().sessFavs || [];
    return Array.isArray(list) ? list : [];
  }
  sessFavToggle(id) {
    const sid = String(id || '').trim();
    if (!sid) return { fav: false };
    const list = this.sessFavList();
    const next = list.includes(sid) ? list.filter((x) => x !== sid) : [...list, sid];
    store.patch({ sessFavs: next });
    this.send('sessfav:changed', { id: sid, fav: next.includes(sid) });
    return { fav: next.includes(sid) };
  }

  // 删除一个 OpenCode 会话（opencode 官方命令）
  async sessionDelete(id) {
    const sid = String(id || '').trim();
    if (!sid) return { ok: false, error: '缺少会话ID' };
    const bin = await this.loginWhich('opencode');
    if (!bin) return { ok: false, error: '未找到 opencode' };
    return new Promise((resolve) => {
      execFile(bin, ['session', 'delete', sid], { timeout: 20000 }, (err, stdout, stderr) => {
        if (err) return resolve({ ok: false, error: String(stderr || err.message || '').slice(0, 300) });
        resolve({ ok: true });
      });
    });
  }

  // 根据会话ID查询会话归属工程 / 标题 / Todo / 最近消息（供工作确认某个既有会话）
  async getSessionInfo(sessionId, conductorId = '') {
    const rawSid = String(sessionId || '').trim();
    if (!rawSid) return { error: '缺少会话ID' };
    const sid = sqlQuote(rawSid);
    const cid = String(conductorId || '').trim();
    if (cid) {
      const owners = this.sessionOwners(rawSid);
      if (owners.size && !owners.has(cid)) {
        return { error: '该会话属于其他工作，已隔离，无法访问', sessionId: rawSid };
      }
    }
    const rows = await this.runDb(`SELECT id, title, directory, agent, time_created, time_updated FROM session WHERE id=${sid} LIMIT 1`);
    if (!rows.length) return { error: '未找到该会话：' + sessionId, sessionId };
    const s = rows[0];
    const todos = await this.runDb(
      `SELECT content, status, priority FROM todo WHERE session_id=${sid} ORDER BY position ASC LIMIT 30`,
    );
    let recent = [];
    try {
      recent = await this.dbMessages(rawSid, 8);
    } catch {
      /* ignore */
    }
    return {
      id: s.id,
      title: s.title || s.id,
      directory: s.directory || '',
      agent: s.agent || '',
      updatedAt: Number(s.time_updated) || 0,
      todos: (todos || []).map((t) => ({ text: t.content, status: t.status, priority: t.priority })),
      recentMessages: recent.map((m) => ({ role: m.role, text: m.text.slice(0, 600) })),
    };
  }

  // 对话历史（直连模型内存态；返回 user/assistant/callback 文本、思考过程与附件元信息给前端展示）
  async conductorMessages(conductorId, limit = 60) {
    if (typeof conductorId === 'number') {
      limit = conductorId;
      conductorId = '';
    }
    const wanted = typeof conductorId === 'string' ? conductorId.trim() : '';
    if (wanted && !this.conductors.has(wanted)) return [];
    const conductor = this.conductors.get(this.resolveConductorId(wanted));
    // W7-5：历史惰性加载 —— 真正要看历史时再读（返回尾部由 out.slice 处理，语义不变）
    this.ensureConductorHistory(conductor);
    const out = [];
    const src = ((conductor && conductor.messages) || []).filter((m) => m && (m.role === "user" || m.role === "assistant"));
    // W8-M43：从尾部向前累计到 limit 条即停（不再全量构造再 slice）；item.id 仍用原下标 "m" + i，
    // 结果 out.reverse() 恢复时间正序，返回值与旧实现逐项相同
    const want = Math.max(1, Math.min(200, Number(limit) || 60));
    for (let i = src.length - 1; i >= 0 && out.length < want; i--) {
      const m = src[i];
      if (m.role === "assistant") {
        const text = typeof m.content === "string" ? m.content : "";
        if (text.trim()) {
          const item = { id: "m" + i, role: "assistant", text };
          if (m.interrupted) item.interrupted = true;
          if (typeof m.reasoning === "string" && m.reasoning.trim()) item.reasoning = m.reasoning;
          out.push(item);
        }
        continue;
      }
      const parsed = attach.parseUserContent(m.content);
      if (parsed.text || parsed.attachments.length) {
        // 兼容旧标记 [子Agent完成]（历史日志/旧会话）：新旧两种标记都识别为回调消息
        const isCallback = /^\s*\[(?:任务完成|子Agent完成|子任务回调|任务回调链超过上限|任务回调)\]/.test(parsed.text || "");
        const item = { id: "m" + i, role: isCallback ? "callback" : "user", text: parsed.text };
        if (parsed.attachments.length) item.attachments = parsed.attachments;
        out.push(item);
      }
    }
    out.reverse();
    return out;
  }

  // W8-M43：会话历史的新协议（{ key, items }）。items 恒为完整列表（与 conductorMessages 的返回值完全相同，
  // 不省略），key 与前端 OrchestratorConsole.tsx 的 key 口径一致（长度 + 末条 id/text/reasoning/attachments），
  // 便于调用方在 key 未变时短路重渲染；旧协议（裸数组）仍由 conductorMessages 提供。
  async conductorMessagesView(conductorId, limit = 60) {
    const items = await this.conductorMessages(conductorId, limit);
    const last = items[items.length - 1];
    const key = [
      items.length,
      (last && last.id) || '',
      (last && last.text && last.text.length) || 0,
      (last && last.reasoning && last.reasoning.length) || 0,
      (last && last.attachments && last.attachments.length) || 0,
    ].join(':');
    return { key, items };
  }

  // ---- 模型设置 ----
  llmSettings() {
    return llm.getSettings();
  }
  llmSave(s) {
    return llm.saveSettings(s);
  }
  llmTest(s) {
    return llm.testConnection(s);
  }
  llmModels(s) {
    return llm.fetchModels(s);
  }
  llmProviders() {
    return llm.loadProviders();
  }

  // ---------- 任务派发 ----------
  taskProtocol(run) {
    const base = (this.bus && this.bus.base) || 'http://127.0.0.1:5272';
    const token = this.getConductorBusToken(run.conductorId || 'conductor');
    const q = token ? 'token=' + encodeURIComponent(token) : '';
    const u = (p, extra = '') => `${base}${p}?${extra ? extra + '&' : ''}${q}`;
    const parent = run.parentId || '工作';
    return `\n\n---\n## Cockpit 任务协作协议（当前任务节点 ${run.id}）\n你是任务网络中的下级任务节点（父任务：${parent}）。本任务网络属于当前工作（${run.conductorId || 'conductor'}），下列协作地址已内嵌仅属于本工作的隔离令牌：只能查看/派发/回调同一工作下的任务，其他工作的任务不可见也不可操作。\n- 查看本工作下的任务列表/状态：curl -s "${u('/cockpit/runs')}"\n- 派生下级下级任务（必须带 parentId=${run.id}；默认完成后回调给你；可用 callbackTo 指定 parent / conductor / 同工作的其他任务id）：\n  curl -s -X POST "${u('/cockpit/dispatch')}" -H 'content-type: application/json' -d '{"parentId":"${run.id}","project":"/绝对/项目/路径","tool":"opencode","title":"下级任务标题","prompt":"完整任务说明与验收标准","callbackTo":"parent"}'\n- 向其他任务或工作发送回调（仅限同一工作；可唤醒目标任务继续处理；目标任务运行中时回调会排队，结束后投递）：\n  curl -s -X POST "${u('/cockpit/callback')}" -H 'content-type: application/json' -d '{"from":"${run.id}","target":"具体任务id|parent|conductor","summary":"回调内容/结果摘要"}'\n- 读取本工作下某任务日志：curl -s "${u('/cockpit/run', 'id=run_xxx')}"\n- 中止自己派生的任务（默认级联其全部子孙；body 传 "cascade":false 只中止该 run）：curl -s -X POST "${u('/cockpit/abort')}" -H 'content-type: application/json' -d '{"id":"<runId>"}'\n说明：callbackTo/target 支持 parent（父任务）、conductor（本工作）或同一工作下任意已有任务 id；不要使用不带 token 的旧地址。派发下级后你可以先结束当前回合，不要轮询等待；下级完成回调会自动唤醒你继续处理。工具调用若因权限被拒绝（如 bash 的 workdir 指向项目目录外），请改用项目目录内 workdir 重试，或在最终回答中明确说明失败原因后收尾，不得无输出静默结束。\n`;
  }

  async dispatch({ project, tool, prompt, title, source, sessionId, parentId, parentRunId, callbackTo, callbackTarget, depthOverride, wakeDepth, conductorId } = {}) {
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
      coreSkills = skills.renderForPrompt(cid, {
        forSubagent: true,
        // 任务分类上下文：让 appliesTo 受限的 skill（design-patterns）只在编程/设计任务注入
        taskContext: { title: run.title, prompt: run.prompt, project: run.project, tool: run.requestedTool || run.tool },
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

  // ---------- 任务模型直连（与工作同源 llm.streamChat）----------
  appendRunLog(run, text) {
    if (!run) return;
    if (!run.logPath) run.logPath = path.join(this.logsDir, `${run.id}.log`);
    try {
      fs.appendFileSync(run.logPath, `[${new Date().toISOString()}] ${text}\n`, 'utf8');
    } catch {
      /* ignore */
    }
  }

  subagentSessionFile(sessionId) {
    return path.join(this.subagentSessionsDir, String(sessionId), 'messages.json');
  }

  loadSubagentSession(sessionId) {
    if (!sessionId) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.subagentSessionFile(sessionId), 'utf8'));
      const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.messages) ? raw.messages : [];
      return list.filter((m) => m && typeof m === 'object' && typeof m.role === 'string');
    } catch {
      return [];
    }
  }

  saveSubagentSession(sessionId, messages) {
    if (!sessionId) return;
    try {
      const file = this.subagentSessionFile(sessionId);
      this.writeAtomic(file, JSON.stringify({ id: sessionId, updatedAt: Date.now(), messages: messages || [] }));
    } catch {
      /* ignore */
    }
  }

  subagentSystemPrompt(run) {
    return [
      '# 任务任务说明',
      `你是 Cockpit 任务网络中的任务（run=${run.id}，标题=${run.title || ''}）。`,
      `项目目录（绝对路径）：${run.project}`,
      `bash 工具默认在该项目目录内执行；所有文件/工程操作请使用绝对路径，并以实际命令/文件输出为准，不要臆测环境。`,
      '',
      '## 任务目标',
      String(run.prompt || ''),
      '',
      '## 本地工具',
      '你可以使用 bash / read / write / edit / grep / glob / webfetch。',
      '- 文件类工具路径解析后必须位于项目目录内，越界会被拒绝。',
      '- 工具执行错误会作为 tool result 返回，请阅读错误后修正，不要编造结果。',
      '- 工具调用若因权限/目录限制被拒绝（如 workdir 指向项目目录外），请改用项目目录内的 workdir/路径重试，或在最终文本中明确说明失败原因与已完成步骤后收尾，不要静默结束。',
      '- 本地工具集不含工作编排工具（dispatch_subagent/abort_run 等）；如需回调父任务或查看本工作任务网络，按任务协议中的 curl 通道操作，不要操作其他工作的任务。',
      '',
      '## 完成约定',
      '完成全部工作后，把最终结论/改动摘要作为本轮最终回答直接输出（不要再调用工具）。系统会把最终回答作为 [任务完成] 回调父任务。',
    ].join('\n');
  }

  startSubagentDirect(run) {
    const p = Promise.resolve()
      .then(() => this.subagentTurn(run))
      .catch((e) => {
        if (run.status === 'running') {
          run.status = 'error';
          run.error = String((e && e.message) || e);
          run.endedAt = Date.now();
        }
        this.onRunFinished(run);
      });
    run.task = p;
  }

  async subagentTurn(run) {
    const log = (m) => this.appendRunLog(run, m);
    const steps = [];
    let finalText = '';
    let finished = false;
    const rawMaxSteps = (this.opts && this.opts.maxSubagentSteps) ?? process.env.COCKPIT_MAX_SUBAGENT_STEPS;
    const numMaxSteps = Number(rawMaxSteps);
    const maxSteps = Number.isFinite(numMaxSteps) && numMaxSteps > 0 ? numMaxSteps : Infinity;
    run.logPath = path.join(this.logsDir, `${run.id}.log`);
    try {
      const settings = llm.getSettings();
      if (!settings) throw new Error('未配置模型 API，请先到「模型设置」配置');
      const sid = run.sessionId;
      log(`[direct] 开始 run=${run.id} provider=${settings.provider || ''} model=${settings.model} project=${run.project} session=${sid}`);
      const history = this.loadSubagentSession(sid);
      history.push({ role: 'user', content: String(run.execPrompt || run.prompt || '') });
      this.saveSubagentSession(sid, history);
      const system = { role: 'system', content: this.subagentSystemPrompt(run) };
      const tools = agentTools.buildLocalTools({ project: run.project, run });
      run.abortController = new AbortController();
      for (let iter = 1; iter <= maxSteps; iter++) {
        if (run.status !== 'running') return;
        log(`--- 第 ${iter} 轮：请求模型（上下文 ${history.length} 条消息）`);
        const requestMessages = [system, ...history];
        let resp;
        try {
          resp = await llm.streamChat({
            settings,
            messages: requestMessages,
            tools,
            sessionId: sid,
            signal: run.abortController.signal,
            onStatus: (t) => log(`[status] ${t}`),
          });
        } catch (err) {
          if (run.status === 'aborted' || (run.abortController && run.abortController.signal.aborted)) {
            log('[direct] 模型请求已中止');
            return;
          }
          throw err;
        }
        if (run.status !== 'running') return;
        const tokens = providerUsageToTokens(resp.usage) || estimateTokensFromMessages(requestMessages, resp);
        if (!tokens) throw new Error('无法统计模型用量');
        steps.push({ tokens, raw: resp.usage || { estimated: true }, cost: providerCost(resp.usage) });
        run.usage = usageParser.summarizeSteps(steps);
        this.emitRun(run);
        const usageFmt = usageParser.USAGE_LOG_FORMAT;
        log(
          `[${usageFmt.tag}] step=${iter} input=${tokens.input} ${usageFmt.outputField}=${tokens.output} reasoning=${tokens.reasoning} cacheRead=${tokens.cacheRead} cacheWrite=${tokens.cacheWrite} total=${tokens.total}`,
        );
        const toolCalls = Array.isArray(resp.toolCalls) ? resp.toolCalls : [];
        if (toolCalls.length) {
          history.push({
            role: 'assistant',
            content: resp.text || '',
            ...(resp.reasoning ? { reasoning: resp.reasoning } : {}),
            tool_calls: toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments || '{}' },
            })),
          });
          this.saveSubagentSession(sid, history);
          for (const tc of toolCalls) {
            if (run.status !== 'running') return;
            log(`[tool] ${tc.name}(${clipForLog(tc.arguments || '{}', 800)})`);
            let result;
            let args = null;
            let argError = '';
            try {
              args = JSON.parse(tc.arguments || '{}');
            } catch (e) {
              argError = '工具参数不是合法 JSON：' + String((e && e.message) || e);
            }
            if (argError) result = { error: argError };
            else if (!args || typeof args !== 'object' || Array.isArray(args)) result = { error: '工具参数必须是 JSON 对象' };
            else {
              result = await agentTools.execLocalTool(tc.name, args, {
                project: run.project,
                run,
                signal: run.abortController.signal,
                emit: log,
              });
            }
            if (
              result &&
              typeof result === 'object' &&
              !Array.isArray(result) &&
              result.error &&
              /permission|denied|rejected|拒绝|越界|不允许使用 ~|workdir/i.test(String(result.error))
            ) {
              result = {
                ...result,
                hint: '该工具调用因权限/目录限制被拒绝。请改用项目目录内的 workdir/路径重试，或在最终文本中说明失败原因与已完成步骤后收尾，不要静默结束。',
              };
            }
            let content;
            try {
              content = JSON.stringify(result == null ? null : result);
            } catch {
              content = String(result == null ? '' : result);
            }
            if (typeof content !== 'string') content = String(content || '');
            // 工具结果入 history 前截断：>4000 字符 → 头1000 + 省略标记 + 尾800，全文写 logs/tool-<runId>-<序号>.log
            let historyContent = content;
            if (content.length > TOOL_RESULT_MAX_CHARS) {
              run._toolResultSeq = (run._toolResultSeq || 0) + 1;
              const relPath = `logs/tool-${run.id}-${run._toolResultSeq}.log`;
              try {
                fs.writeFileSync(path.join(this.logsDir, path.basename(relPath)), content, 'utf8');
              } catch {
                /* ignore */
              }
              historyContent = truncateToolResult(content, { logPath: relPath });
            }
            history.push({ role: 'tool', tool_call_id: tc.id, content: historyContent });
            this.saveSubagentSession(sid, history);
            if (run.status !== 'running') return;
            log(`[tool-result] ${tc.name} → ${clipForLog(historyContent, 1200)}`);
          }
          continue;
        }
        finalText = String(resp.text || '');
        history.push({
          role: 'assistant',
          content: finalText,
          ...(resp.reasoning ? { reasoning: resp.reasoning } : {}),
        });
        this.saveSubagentSession(sid, history);
        finished = true;
        break;
      }
      if (!finished && run.status === 'running') {
        throw new Error(`任务超过最大步数上限（${maxSteps} 步）仍未完成`);
      }
      if (run.status !== 'running') return;
      if (!finalText.trim()) {
        // 空输出不得标 done：置 error 并附诊断（catch 分支以 error 收尾并回调）
        run.error = '模型返回空内容（无文本且无可用工具结果）';
        throw new Error(`${run.error}：${this.diagnoseEmptyRun(run, this.readRunLogForDiagnosis(run))}`);
      }
      run.result = finalText;
      run.status = 'done';
      run.error = '';
      run.endedAt = Date.now();
      if (steps.length) run.usage = usageParser.summarizeSteps(steps);
      log(`[direct] 完成 status=done resultChars=${finalText.length}`);
      this.onRunFinished(run);
    } catch (e) {
      if (run.status === 'aborted') {
        log('[direct] 已中止');
        return;
      }
      if (run.status !== 'running') return;
      run.status = 'error';
      run.error = String((e && e.message) || e);
      run.endedAt = Date.now();
      if (steps.length) {
        try {
          run.usage = usageParser.summarizeSteps(steps);
        } catch {
          /* ignore */
        }
      }
      log(`[direct] 失败：${run.error}`);
      this.onRunFinished(run);
    } finally {
      run.abortController = null;
      if (run.status !== 'running') this.onRunFinished(run);
    }
  }

  async dispatchOpenCode(run) {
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
      const finalText = String(run.result || '');
      const emptyOutput = !finalText.trim();
      // 空输出不得标 done（空跑一律 error + 诊断）；仅退出码 0 且有最终文本才算 done
      run.status = code === 0 && !emptyOutput ? 'done' : 'error';
      if (code !== 0) run.error = run.error || (code === null ? '进程被信号终止（未返回退出码）' : `进程退出码 ${code}`);
      if (emptyOutput) {
        const diag = this.diagnoseEmptyRun(run, this.readRunLogForDiagnosis(run));
        run.error = `${run.error ? run.error + '；' : '模型返回空内容（无文本且无可用工具结果）：'}${diag}`;
      }
      run.endedAt = Date.now();
      this.onRunFinished(run);
    };
    child.on('error', (e) => {
      if (run.status === 'running') {
        run.status = 'error';
        run.error = String(e.message || e);
        run.endedAt = Date.now();
      }
      this.onRunFinished(run);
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

  async dispatchCli(run) {
    const bin = await this.loginWhich(run.tool);
    if (!bin) throw new Error('未找到 CLI：' + run.tool);
    const args = cliArgs(run.tool, run.execPrompt || run.prompt);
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
      if (run.status === 'running') {
        const finalText = String(run.result || '');
        const emptyOutput = !finalText.trim();
        // 空输出不得标 done（空跑一律 error + 诊断）；仅退出码 0 且有文本才算 done
        run.status = code === 0 && !emptyOutput ? 'done' : 'error';
        run.endedAt = Date.now();
        if (code !== 0) run.error = run.error || (code === null ? '进程被信号终止（未返回退出码）' : `进程退出码 ${code}`);
        if (emptyOutput) {
          const diag = this.diagnoseEmptyRun(run, this.readRunLogForDiagnosis(run));
          run.error = `${run.error ? run.error + '；' : '模型返回空内容（无文本且无可用工具结果）：'}${diag}`;
        }
      }
      this.onRunFinished(run);
    });
    child.on('error', (e) => {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      if (run.status === 'running') {
        run.status = 'error';
        run.error = String(e.message || e);
        run.endedAt = Date.now();
      }
      this.onRunFinished(run);
    });
  }

  readRunLogForDiagnosis(run) {
    const p = (run && run.logPath) || (run && this.logsDir ? path.join(this.logsDir, `${run.id}.log`) : '');
    if (!p) return '';
    try {
      const buf = fs.readFileSync(p, 'utf8');
      return buf.length > 24000 ? buf.slice(-24000) : buf;
    } catch {
      return '';
    }
  }

  diagnoseEmptyRun(run, logText) {
    const parts = [];
    const errText = `${run.error || ''}\n${logText || ''}`;
    if (/user rejected permission|permission (?:denied|rejected|required)|权限被拒绝|拒绝.*权限/i.test(errText)) {
      parts.push('工具调用被权限系统拒绝（常见诱因：bash 的 workdir/路径指向项目目录外，如 /tmp；应在项目目录内重试）');
    } else if (/超过最大步数|maxSteps/i.test(errText)) {
      parts.push('达到最大步数上限');
    } else if (/路径越界|不在项目目录|不允许使用 ~/i.test(errText)) {
      parts.push('工具路径越界被本地沙箱拒绝（应使用项目目录内路径）');
    }
    const errStr = String(run.error || '');
    const codeMatch = errStr.match(/退出码\s*(-?\d+)/) || String(logText || '').match(/退出码\s*(-?\d+)/);
    if (codeMatch) parts.push(`子进程退出码 ${codeMatch[1]}`);
    else if (/进程被信号终止/.test(errStr)) parts.push('子进程被信号终止（无退出码）');
    if (run.status === 'aborted') parts.push('运行被中止（abort/shutdown）');
    else if (/模型返回空内容/.test(errStr)) parts.push('模型返回空内容（无文本且无可用工具结果）');
    if (run.error && parts.length === 0) parts.push(`错误=${run.error}`);
    return parts.length ? parts.join('；') : '原因未识别，见日志';
  }

  buildEmptyResultSummary(run) {
    const logText = this.readRunLogForDiagnosis(run);
    const lines = String(logText || '').split('\n').map((l) => l.trim()).filter(Boolean);
    const keyLines = lines.filter((l) => /permission|rejected|workdir|拒绝|越界|error|失败|退出码|exit|step_finish|tool-result|中止|abort/i.test(l));
    const picked = (keyLines.length ? keyLines : lines).slice(-6).join('\n');
    let excerpt = picked || '(无日志)';
    if (excerpt.length > 800) excerpt = '…' + excerpt.slice(-800);
    const cause = this.diagnoseEmptyRun(run, logText);
    return [
      '空输出诊断：任务空输出（无最终文本）',
      `run=${run.id}｜状态=${run.status}｜项目=${run.project}｜工具=${run.tool}${run.requestedTool && run.requestedTool !== run.tool ? '（请求工具=' + run.requestedTool + '）' : ''}｜会话=${run.sessionId || '(无)'}`,
      `原因归类：${cause}`,
      `日志摘要（截断）：\n${excerpt}`,
    ].join('\n');
  }

  onRunFinished(run) {
    if (!run || run._callbackDispatched) return;
    if (run.status === 'running') {
      run.status = 'error';
      run.error = run.error || '运行异常结束（未设置终止状态）';
      run.endedAt = run.endedAt || Date.now();
    }
    run._callbackDispatched = true;
    // 运行结束：result 落盘 logs/<runId>.result.txt（对外默认只回传精简预览；?full=1|true 读回全量；空 result 落盘单行占位说明）
    // 正常/error/abort 等所有收尾路径都经 onRunFinished，故任何已结束 run 都有 result 文件（幂等覆盖写）
    try {
      this.saveRunResultFile(run);
    } catch {
      /* ignore */
    }
    // 运行结束：从日志解析并挂载 usage（无 usage 事件保持 null）
    try {
      this.ensureRunUsage(run);
    } catch {
      /* ignore */
    }
    // 记忆碎片（T2）：状态/结果/错误回写碎片（error/aborted/interrupted 无输出时写占位说明）
    try {
      const mem = this.memoryFor(run.conductorId);
      if (mem) mem.recordRunResult(run);
    } catch {
      /* ignore */
    }
    this.emitRun(run);
    this.persist();
    if (run.cascadeAbort) {
      // 被级联/静默中止的子孙：不再回调父任务或工作，避免唤醒已中止的祖先（也避免"中止后复活"）
      const cbTargets =
        Array.isArray(run.callbackTargets) && run.callbackTargets.length ? run.callbackTargets : [run.parentId || 'conductor'];
      this.appendRunLog(run, `[abort] 级联中止，跳过完成回调（targets=${cbTargets.join(',') || '-'}）`);
      // 改动 B：级联/静默中止的子任务同样向主会话报备「任务已结束（已中止）」+ 进行报告
      // （只写会话记录/日志：不唤醒主会话、不派发后续任务）
      try {
        this.noteAbortToConductor(run, { conductorId: run.conductorId });
      } catch {
        /* ignore：报备失败不得影响中止收尾 */
      }
      if (!this.hasRunning()) this.stopChecker();
      return;
    }
    const rawTail = String(run.result == null ? '' : run.result).slice(-2500);
    // 空输出兜底：回调 summary 必须非空（复用 buildEmptyResultSummary：空输出诊断 + 日志摘要）
    const tail = rawTail.trim() ? rawTail : this.buildEmptyResultSummary(run);
    const summary = `[任务完成] run=${run.id}｜父任务=${run.parentId || '工作'}｜层级=${run.depth || 0}｜项目=${run.project}｜工具=${run.tool}｜标题=${run.title}｜状态=${run.status}${run.error ? '｜错误=' + run.error : ''}｜会话=${run.sessionId || '(无)'}\n结果摘要：\n${tail}`;
    const targets = Array.isArray(run.callbackTargets) && run.callbackTargets.length ? run.callbackTargets : [run.parentId || 'conductor'];
    // 中止（aborted）的终结回调只通知不触发：不得唤醒父任务/工作、不得开启新回合或新派发
    // （防「中止 → 回调 → 唤醒 → 又生成/又派发 → 又中止」死循环）；回调记录与半截文本照旧保留
    const cbOpts = { kind: 'complete', notifyOnly: run.status === 'aborted' };
    Promise.all(
      targets.map((t) => this.routeCallback(run, t, summary, cbOpts).catch(() => null)),
    )
      .then(() => this.flushPendingCallbacks(run))
      .catch(() => {});
    if (!this.hasRunning()) this.stopChecker();
  }

  async routeCallback(fromRun, targetRaw, text, opts = {}) {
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

  // 中止回调只通知不触发：把「中止产生的终结回调」记为只读通知（写日志 + 通知记录，可查），
  // 但绝不唤醒目标任务（父任务 / 工作 / conductor）——不开新模型回合、不派发新任务。
  recordAbortNotifyOnly(fromRun, info = {}) {
    const rec = {
      id: 'nb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      from: fromRun ? fromRun.id : info.from || 'unknown',
      target: info.target || 'conductor',
      targetKind: info.mode || 'notify',
      conductorId: info.conductorId || null,
      kind: info.kind || 'callback',
      text: String(info.text || '').slice(-2000),
      ts: Date.now(),
      notifyOnly: true,
      woken: false,
      note: '仅通知：目标任务未被唤醒（未开新回合/未新派发）',
    };
    if (fromRun) {
      try {
        fromRun.notifyCallbacks = [...(fromRun.notifyCallbacks || []), rec].slice(-20);
        const oneLine = String(info.text || '').replace(/\s+/g, ' ').slice(-300);
        this.appendRunLog(
          fromRun,
          `[abort] 中止回调仅通知，不唤醒目标（target=${rec.target}${rec.conductorId ? '｜conductor=' + rec.conductorId : ''}｜${rec.kind}）：${oneLine}`,
        );
        this.emitRun(fromRun);
        this.persist();
      } catch {
        /* ignore：仅通知路径不得因记录失败而抛错 */
      }
    }
    // 改动 B：把「任务已结束（已中止）」+ 该任务进行报告写进主会话记录并落盘（重启后仍可查）；
    // 只写记录，不调用 sendToConductor / 不 dispatch / 不唤醒任何 run
    try {
      this.noteAbortToConductor(fromRun, { conductorId: info.conductorId || (fromRun && fromRun.conductorId) });
    } catch {
      /* ignore：报备失败不得影响回调返回 */
    }
    return {
      ok: true,
      target: rec.target,
      conductorId: rec.conductorId,
      mode: rec.targetKind,
      queued: false,
      woken: false,
      notifyOnly: true,
      eventId: rec.id,
    };
  }

  // 改动 B：中止报备——落盘 logs/abort-notices.log + 写进主会话（工作）messages（历史 JSON，重启后可查）。
  // 只「展示 + 落盘」：不产生 wakeDepth 递增、不开新模型回合、不派发后续任务。
  noteAbortToConductor(run, info = {}) {
    if (!run || !run.id) return null;
    const cidRaw = String(info.conductorId || run.conductorId || this.conductorId || '').trim();
    const cid = this.resolveConductorId(cidRaw || 'conductor');
    const conductor = this.conductors.get(cid) || null;
    const text = this.buildAbortReport(run, info);
    let noticeFile = '';
    try {
      noticeFile = path.join(this.logsDir, 'abort-notices.log');
      fs.appendFileSync(noticeFile, `[${new Date().toISOString()}] ${text}\n\n`);
    } catch {
      noticeFile = '';
    }
    let queued = false;
    if (conductor) {
      const msg = { role: 'assistant', content: text, abortNotice: true };
      const turnActive = [...(this.activeTurns || new Map()).values()].some(
        (t) => t && String(t.conductorId || '') === String(conductor.id),
      );
      if (turnActive) {
        // 主会话正跑自己的回合：先暂存，回合结束补写，避免插进 assistant(tool_calls)/tool 之间破坏配对
        conductor._pendingAbortNotices = [...(conductor._pendingAbortNotices || []), msg].slice(-20);
        queued = true;
      } else {
        // W7-5：历史惰性加载 —— 追加前先载入完整历史，避免中止报备被历史文件覆盖丢消息
        this.ensureConductorHistory(conductor);
        conductor.messages = conductor.messages || [];
        conductor.messages.push(msg);
        this.saveConductorHistory(conductor);
      }
    }
    return { conductorId: conductor ? conductor.id : '', text, queued, noticeFile };
  }

  // 主会话回合结束后补写暂存的中止报备（幂等；无暂存返回 0）
  flushConductorNotices(conductor) {
    if (!conductor || !Array.isArray(conductor._pendingAbortNotices) || !conductor._pendingAbortNotices.length) return 0;
    const list = conductor._pendingAbortNotices.splice(0);
    conductor.messages = conductor.messages || [];
    for (const m of list) conductor.messages.push(m);
    this.saveConductorHistory(conductor);
    return list.length;
  }

  // 中止进行报告：已完成/进展 + 遗留未做 + 产物与改动摘要（能取多少写多少，取不到如实说明）
  buildAbortReport(run, info = {}) {
    const lines = [];
    lines.push(
      `【任务已结束（已中止）】run=${run.id}｜标题=${run.title || '(无)'}｜状态=${run.status || 'aborted'}｜项目=${run.project || '(无)'}｜工具=${run.tool || '(无)'}` +
        (run.sessionId ? `｜会话=${run.sessionId}` : '') +
        (run.error ? `｜中止原因=${String(run.error).slice(0, 300)}` : '') +
        (info.reason && !run.error ? `｜中止原因=${String(info.reason).slice(0, 300)}` : '')
    );
    let excerpt = String(run.result == null ? '' : run.result).trim();
    let logText = '';
    try {
      logText = String(this.runLog(run.id) || '').trim();
    } catch {
      logText = '';
    }
    if (!excerpt) excerpt = logText;
    if (excerpt) {
      lines.push('进展（已完成部分，取自运行结果/日志尾部）：');
      lines.push(excerpt.length > 1200 ? '…' + excerpt.slice(-1200) : excerpt);
    } else {
      lines.push('进展（已完成部分）：未取到运行输出或日志（任务可能尚未产生任何输出就被中止）');
    }
    lines.push('遗留未做部分：任务已中止，剩余步骤不再继续；中止不产生新的派发，也不存在待执行的回调唤醒。');
    const keySrc = logText || excerpt;
    const keys = keySrc
      ? keySrc
          .split('\n')
          .filter((l) => /tool|文件|写入|写入文件|edit|write|patch|改动|created|updated|diff|修改/.test(l))
          .slice(-12)
      : [];
    if (keys.length) {
      lines.push('产物与改动摘要（日志关键行）：');
      for (const k of keys) lines.push('  · ' + String(k).trim().slice(0, 300));
    } else {
      lines.push('产物与改动摘要：未从运行输出中取到明确产物/改动记录（以项目工作区实际文件为准）');
    }
    lines.push('（本条仅为中止报备 + 进行报告，已持久化；不唤醒主会话、不触发后续派发。）');
    return lines.join('\n');
  }

  flushPendingCallbacks(run) {
    if (!run || run.status === 'running') return;
    if (run.status === 'aborted') {
      // 已中止：pending 回调一律不投递（避免 onRunFinished/abortRun 之后立刻被唤醒）
      let dirty = false;
      for (const e of run.callbacks || []) {
        if (!e.woken) {
          e.woken = true;
          e.error = '目标任务已中止，回调未投递';
          dirty = true;
        }
      }
      if (dirty) {
        this.emitRun(run);
        this.persist();
      }
      return;
    }
    // 只通知类回调（notifyOnly：来源任务已中止）永不投递唤醒，永远留在记录里可查
    const pending = (run.callbacks || []).filter((e) => !e.woken && !e.notifyOnly);
    if (!pending.length) return;
    const batch = pending.slice(-10);
    for (const e of pending.slice(0, -10)) {
      e.woken = true;
      e.error = '回调过多，仅投递最新 10 条';
    }
    for (const e of batch) e.woken = true;
    this.emitRun(run);
    this.persist();
    this.wakeTaskWithCallback(run, batch)
      .then((cont) => {
        if (cont) for (const e of batch) e.wakeRunId = cont.id;
        this.emitRun(run);
        this.persist();
      })
      .catch((e) => {
        for (const ev of batch) {
          ev.woken = false;
          ev.error = String(e.message || e);
        }
        this.emitRun(run);
        this.persist();
      });
  }

  async wakeTaskWithCallback(targetRun, events) {
    if (targetRun && targetRun.status === 'aborted') throw new Error('目标任务已中止，不再唤醒');
    // 兜底闸门：只通知类回调（中止产生的）任何情况下都不唤醒目标 → 返回 null，不开新 run / 不开新回合
    if (Array.isArray(events) && events.length && events.every((e) => e && e.notifyOnly)) return null;
    const wakeDepth = (targetRun.wakeDepth || 0) + 1;
    if (wakeDepth > MAX_WAKE_CHAIN) {
      const msg = `[任务回调链超过上限] 任务 ${targetRun.id}（${targetRun.title}）连续回调唤醒 ${wakeDepth - 1} 次，已停止续跑；请工作人工核对。`;
      this.sendToConductor(msg, { conductorId: targetRun.conductorId || 'conductor' }).catch(() => {});
      throw new Error('回调唤醒链超过上限（' + MAX_WAKE_CHAIN + '）');
    }
    const lines = events
      .map((e) => `- 来自 ${e.from}${e.kind === 'complete' ? '（任务完成）' : '（回调）'}：${e.text || '(无内容)'}`)
      .join('\n');
    const prompt = `[收到任务回调]\n你之前负责的任务：${targetRun.title}（${targetRun.id}）\n以下回调已到达：\n${lines}\n\n原任务说明：\n${targetRun.prompt || targetRun.title}\n\n请结合回调内容继续完成或核验原任务，并输出结果摘要。`;
    const useSession =
      targetRun.sessionId && (targetRun.mode === 'direct' || targetRun.tool === 'opencode' || targetRun.tool === 'direct')
        ? targetRun.sessionId
        : undefined;
    const targets =
      Array.isArray(targetRun.callbackTargets) && targetRun.callbackTargets.length
        ? targetRun.callbackTargets
        : [targetRun.parentId || 'conductor'];
    return this.dispatch({
      project: targetRun.project,
      tool: targetRun.tool,
      prompt,
      title: ('续跑：' + targetRun.title).slice(0, 80),
      source: 'callback',
      sessionId: useSession,
      parentId: targetRun.id,
      conductorId: targetRun.conductorId || 'conductor',
      callbackTo: targets,
      depthOverride: targetRun.depth || 0,
      wakeDepth,
    });
  }

  scheduleChecker() {
    if (this.checker) return;
    this.checker = setInterval(() => this.checkOnce().catch(() => {}), CHECK_INTERVAL);
  }

  stopChecker() {
    if (this.checker) {
      clearInterval(this.checker);
      this.checker = null;
    }
  }

  hasRunning() {
    return [...this.runs.values()].some((r) => r.status === 'running');
  }

  async checkOnce() {
    const running = [...this.runs.values()].filter((r) => r.status === 'running');
    if (!running.length) {
      this.stopChecker();
      return;
    }
    // 兜底：正常情况由子进程 exit 事件收尾；这里只处理“进程已消失但没触发收尾”的异常情况
    for (const run of running) {
      if (!run.pid) continue;
      try {
        process.kill(run.pid, 0);
      } catch {
        if (run.status === 'running') {
          // 进程已消失且没有完成信号：不得当成功（done），标 error 并附空跑诊断
          run.status = 'error';
          run.error =
            run.error ||
            `子进程已消失且无完成信号（pid=${run.pid}）：${this.diagnoseEmptyRun(run, this.readRunLogForDiagnosis(run))}`;
          run.endedAt = run.endedAt || Date.now();
          this.onRunFinished(run);
        }
      }
    }
    if (!this.hasRunning()) this.stopChecker();
  }

  // 按 parentId 递归收集子孙 run id（只在本工作 conductorId 内，禁止跨工作）
  // 注意：不能用 rootId —— rootId 写入的是 conductorId（dispatch 里），不区分子树
  descendantRunIds(id) {
    const root = this.runs.get(id);
    if (!root) return [];
    const cid = String(root.conductorId || 'conductor');
    const seen = new Set([String(root.id)]); // 循环引用保护（parentId 互指/自指都不会死循环）
    const out = [];
    let frontier = [String(root.id)];
    let level = 0;
    while (frontier.length && level < MAX_RUN_TREE_DEPTH) {
      level += 1;
      const next = [];
      for (const cur of frontier) {
        for (const r of this.runs.values()) {
          if (!r || !r.id || seen.has(String(r.id))) continue;
          if (String(r.conductorId || 'conductor') !== cid) continue; // 安全闸：跨工作的 run 一律不收
          if (r.parentId && String(r.parentId) === cur) {
            seen.add(String(r.id));
            out.push(String(r.id));
            next.push(String(r.id));
          }
        }
      }
      frontier = next;
    }
    return out;
  }

  // 级联中止：收子树 → 自底向上（depth 降序）逐个中止 → 子孙不再回调（防"中止后复活"）
  async abortRunTree(id, opts = {}) {
    const root = this.runs.get(id);
    if (!root) return { ok: false, error: '运行不存在：' + id };
    const cid = String(root.conductorId || 'conductor');
    if (opts.conductorId && String(opts.conductorId) !== cid) {
      return { ok: false, error: '该运行属于其他工作，已隔离，无法中止' };
    }
    const members = [root.id, ...this.descendantRunIds(root.id)]
      .map((x) => this.runs.get(x))
      .filter(Boolean)
      .sort((a, b) => (b.depth || 0) - (a.depth || 0));
    const aborted = [];
    const skipped = [];
    for (const r of members) {
      // 安全闸：只中止 running 的 run，已完成（done/aborted/error/interrupted）一律不动
      if (r.status !== 'running') {
        skipped.push({ id: r.id, status: r.status });
        continue;
      }
      const ok = await this.abortRun(r.id, {
        reason: opts.reason || '级联中止',
        cascadeFrom: r.id === root.id ? null : root.id,
      });
      if (ok) aborted.push(r.id);
      else skipped.push({ id: r.id, status: r.status });
    }
    return { ok: true, root: root.id, aborted, skipped, descendants: members.length - 1 };
  }

  // 独立入口（不混进 abort_run 默认行为）：中止某工作名下全部运行中的 run
  // 全部按静默中止（silent）处理：不回调工作，避免中止后又被回调唤醒继续派发
  async abortConductorRuns(conductorId, opts = {}) {
    const cid = String(conductorId || opts.conductorId || '').trim();
    if (!cid) return { ok: false, error: '缺少 conductorId' };
    const targets = [...this.runs.values()]
      .filter((r) => String(r.conductorId || 'conductor') === cid && r.status === 'running')
      .sort((a, b) => (b.depth || 0) - (a.depth || 0));
    const aborted = [];
    const skipped = [];
    for (const r of targets) {
      if (r.status !== 'running') {
        skipped.push({ id: r.id, status: r.status });
        continue;
      }
      const ok = await this.abortRun(r.id, { reason: opts.reason || '工作全部中止', silent: true });
      if (ok) aborted.push(r.id);
      else skipped.push({ id: r.id, status: r.status });
    }
    return { ok: true, conductorId: cid, aborted, skipped, count: aborted.length };
  }

  // 中止主 Agent（工作）当前进行中的回合（UI「中止」按钮随时可点）：
  // 对 directTurn 里的 AbortController 调 abort() → fetch 立即中断；幂等（无进行中回合或重复调用都安全返回，不抛错）
  async abortConductorTurn(conductorId, opts = {}) {
    const cid = String(conductorId || opts.conductorId || '').trim();
    if (!cid) return { ok: false, error: '缺少 conductorId', aborted: [], count: 0 };
    const aborted = [];
    try {
      for (const [runId, t] of this.activeTurns || []) {
        if (!t || String(t.conductorId || '') !== cid) continue;
        if (t.aborted) continue; // 重复点击：不再重复计入（幂等）
        t.aborted = true;
        try {
          if (t.ctrl) t.ctrl.abort();
        } catch {
          /* ignore */
        }
        aborted.push(runId);
      }
    } catch {
      /* ignore：任何异常都不抛，按「无可中止回合」返回 */
    }
    return { ok: true, conductorId: cid, aborted, count: aborted.length };
  }

  async abortRun(id, opts = {}) {
    const run = this.runs.get(id);
    if (!run) return false;
    if (run.status !== 'running') return false;
    try {
      this.appendRunLog(
        run,
        `[abort] 运行被中止${opts.cascadeFrom ? '（级联自 ' + opts.cascadeFrom + '）' : ''}${opts.reason ? '：' + opts.reason : ''}`,
      );
      if (run.abortController) {
        try {
          run.abortController.abort();
        } catch {
          /* ignore */
        }
      }
      // 中止实际执行进程（直连模式无子进程，CLI 模式终止 opencode run / CLI 子进程）
      // CLI 子进程以 detached 启动：先 SIGTERM 杀整组（连带孙进程），2.5s 未退则 SIGKILL 整组
      if (run.child) {
        killRunChild(run.child, 'SIGTERM');
        setTimeout(() => {
          killRunChild(run.child, 'SIGKILL');
        }, 2500);
      } else if (run.pid) {
        try {
          process.kill(-run.pid, 'SIGTERM'); // 优先杀整个进程组（detached）
        } catch {
          try {
            process.kill(run.pid, 'SIGTERM');
          } catch {
            /* ignore */
          }
        }
        setTimeout(() => {
          try {
            process.kill(-run.pid, 'SIGKILL');
          } catch {
            try {
              process.kill(run.pid, 'SIGKILL');
            } catch {
              /* ignore */
            }
          }
        }, 2500);
      }
      run.status = 'aborted';
      run.endedAt = Date.now();
      // 级联/静默中止标记：onRunFinished 据此跳过完成回调，避免唤醒已中止的父任务/工作（防"中止后复活"）
      if (opts.cascadeFrom || opts.silent) run.cascadeAbort = true;
      if (opts.reason) run.error = run.error || String(opts.reason);
      // 清 pending 回调：中止后不得被已排队的下级任务回调唤醒
      for (const ev of run.callbacks || []) {
        if (!ev.woken) {
          ev.woken = true;
          ev.error = '目标任务已中止，回调未投递';
        }
      }
      this.onRunFinished(run);
      return true;
    } catch {
      return false;
    }
  }

  listRuns(conductorId, opts = {}) {
    const want = conductorId ? String(conductorId) : '';
    return [...this.runs.values()]
      .filter((r) => !want || String(r.conductorId || 'conductor') === want)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .map((r) => this.publicRun(r, opts));
  }

  // 轻量投影：只给轮询/统计方（usage-stats、token-throughput、总线 /cockpit/status）用。
  // 不含 result / resultPreview / resultFile / logTail —— 即不触发 resultFileExists() 的 existsSync 与字符串切片。
  listRunSummaries(conductorId, opts = {}) {
    const want = conductorId ? String(conductorId) : '';
    const all = [...this.runs.values()]
      .filter((r) => !want || String(r.conductorId || 'conductor') === want)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const limit = Number(opts && opts.limit);
    const list = Number.isFinite(limit) && limit > 0 ? all.slice(0, Math.floor(limit)) : all;
    return list.map((r) => ({
      id: r.id,
      title: r.title || '',
      project: r.project || '',
      tool: r.tool || '',
      status: r.status || '',
      conductorId: r.conductorId || 'conductor',
      parentId: r.parentId || null,
      startedAt: r.startedAt || 0,
      endedAt: r.endedAt || null,
      usage: r.usage || null,
    }));
  }

  runLog(id) {
    const run = this.runs.get(id);
    if (!run) return '';
    const p = this.runLogPath(run);
    if (p) {
      // 只读日志尾部（最多 MAX_TAIL 字符），不再整份同步读
      const tail = this.readFileTail(p, MAX_TAIL);
      if (tail) return tail;
      if (fs.existsSync(p)) return '';
    }
    return run.result || '';
  }

  targets() {
    try {
      return (this.opts.getRoots && this.opts.getRoots()) || [];
    } catch {
      return [];
    }
  }

  async status() {
    let tools = [];
    try {
      tools = await this.detectTools();
    } catch {
      tools = [];
    }
    return {
      ready: !!this.readyFlag,
      starting: !!this.ensuring,
      busBase: this.bus?.base || null,
      conductorId: this.conductorId,
      tools,
      runs: this.listRuns(),
    };
  }

  // ---------- 任务源 ----------
  async ingestTask(input) {
    const raw = String(input || '').trim();
    if (!raw) throw new Error('任务源为空');
    // 普通 URL：抓取正文
    if (/^https?:\/\//i.test(raw)) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 15000);
        const r = await fetch(raw, { signal: ctrl.signal, headers: { 'user-agent': 'Cockpit/0.1' } });
        clearTimeout(timer);
        const html = await r.text();
        const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || raw;
        const text = html
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 8000);
        return { kind: 'url', url: raw, title: title.trim(), text };
      } catch (e) {
        return { kind: 'url', url: raw, title: raw, text: '', error: '抓取失败：' + String(e.message || e) };
      }
    }
    // 其他协议 / 深链（zentao://、slack://、obsidian://…）：无法读取正文，交给上层决定是否用系统打开
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      return { kind: 'deeplink', url: raw, title: raw, text: '' };
    }
    return { kind: 'text', title: raw.slice(0, 60), text: raw };
  }

  // ---------- 本地派发总线（供工作用 curl 调用）----------
  async startBus() {
    if (this.bus) return;
    const port = await this.freePort(5272);
    const base = `http://127.0.0.1:${port}`;
    const srv = http.createServer((req, res) => this.onBusRequest(req, res));
    // W4-3（M24）：listen 失败不再静默吞掉
    srv.on('error', (e) => {
      const msg = String((e && e.message) || e);
      console.error('[bus] listen 失败：', msg);
      this.emit('bus-error', { port, error: msg });
    });
    srv.listen(port, '127.0.0.1', () => {
      this.bus = { server: srv, port, base };
      this.emit('bus-ready');
    });
  }

  readBody(req) {
    return new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => {
        data += c;
        if (data.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        try {
          resolve(data ? JSON.parse(data) : {});
        } catch {
          resolve({});
        }
      });
      req.on('error', () => resolve({}));
    });
  }

  async onBusRequest(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    try {
      // 总线隔离：所有 /cockpit/* 请求必须携带当前工作的隔离令牌，只能看到/操作本工作的数据
      const token = String(url.searchParams.get('token') || req.headers['x-cockpit-token'] || '').trim();
      const cid = this.resolveBusToken(token);
      if (!cid || !this.conductors.has(cid)) {
        return send(401, { ok: false, error: '缺少或无效的总线令牌：请使用当前工作提示/任务协议里带 token 的地址（各工作相互隔离）' });
      }
      const ownsRun = (run, c) => !!run && String(run.conductorId || 'conductor') === c;
      if (req.method === 'GET' && url.pathname === '/cockpit/status') {
        return send(200, { ok: true, tools: await this.detectTools(), targets: this.targets(), conductorId: cid, runs: this.listRuns(cid) });
      }
      if (req.method === 'GET' && url.pathname === '/cockpit/targets') {
        return send(200, { ok: true, targets: this.targets() });
      }
      if (req.method === 'GET' && url.pathname === '/cockpit/runs') {
        // 默认精简版（result 为尾部预览）；?full=1 或 ?full=true（大小写不敏感）时从 logs/<runId>.result.txt 读回全量
        const full = isTruthyQuery(url.searchParams.get('full'));
        return send(200, { ok: true, runs: this.listRuns(cid, { full }), conductorId: cid });
      }
      if (req.method === 'GET' && url.pathname === '/cockpit/run') {
        const id = url.searchParams.get('id') || '';
        const run = this.runs.get(id);
        if (!run) return send(404, { ok: false, error: '运行不存在：' + id });
        if (!ownsRun(run, cid)) return send(403, { ok: false, error: '该运行属于其他工作，已隔离' });
        // 默认精简版；?full=1 或 ?full=true（大小写不敏感）时从 logs/<runId>.result.txt 读回全量 result
        const full = isTruthyQuery(url.searchParams.get('full'));
        const publicRun = this.publicRun(run, { full });
        return send(200, { ok: true, id, log: this.runLog(id), usage: publicRun.usage, run: publicRun });
      }
      // POST /cockpit/abort：默认级联整棵子树（仅当显式传 {"cascade": false} 才只中止该单个 run）；
      // 注意与工作工具 abort_run 的默认相反（abort_run 默认单 run，需 cascade:true 才级联）。
      if (req.method === 'POST' && url.pathname === '/cockpit/abort') {
        const body = await this.readBody(req);
        const id = String(body.id || body.runId || '').trim();
        if (!id) return send(400, { ok: false, error: '缺少 id（运行 id）' });
        const run = this.runs.get(id);
        if (!run) return send(404, { ok: false, error: '运行不存在：' + id });
        if (!ownsRun(run, cid)) return send(403, { ok: false, error: '该运行属于其他工作，已隔离' });
        const r =
          body.cascade === false
            ? { ok: await this.abortRun(id, { reason: '总线中止' }) }
            : await this.abortRunTree(id, { conductorId: cid, reason: '总线中止' });
        return send(r && r.ok !== false ? 200 : 400, r);
      }
      if (req.method === 'POST' && url.pathname === '/cockpit/dispatch') {
        const body = await this.readBody(req);
        if (body.conductorId && String(body.conductorId).trim() !== cid) {
          return send(403, { ok: false, error: '不能向其他工作派发任务（已隔离）' });
        }
        const pid = String(body.parentId || body.parentRunId || '').trim();
        if (pid) {
          const parent = this.runs.get(pid);
          if (!parent) return send(404, { ok: false, error: '父任务不存在：' + pid });
          if (!ownsRun(parent, cid)) return send(403, { ok: false, error: '父任务属于其他工作，已隔离' });
        }
        const run = await this.dispatch({ ...body, conductorId: cid });
        return send(200, { ok: true, id: run.id, run });
      }
      if (req.method === 'POST' && url.pathname === '/cockpit/ingest') {
        const body = await this.readBody(req);
        return send(200, { ok: true, task: await this.ingestTask(body.input) });
      }
      if (req.method === 'POST' && url.pathname === '/cockpit/show-image') {
        const body = await this.readBody(req);
        const r = this.showImage(body, this.conductors.get(cid));
        return send(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && url.pathname === '/cockpit/callback') {
        const body = await this.readBody(req);
        const fromId = String(body.from || body.fromId || '').trim();
        if (!fromId) return send(400, { ok: false, error: '缺少 from（来源任务id）' });
        const fromRun = this.runs.get(fromId);
        if (!fromRun) return send(404, { ok: false, error: '来源任务不存在：' + fromId });
        if (!ownsRun(fromRun, cid)) return send(403, { ok: false, error: '来源任务属于其他工作，已隔离' });
        const text = String(body.summary || body.text || body.message || '').trim();
        if (!text) return send(400, { ok: false, error: '缺少 summary（回调内容）' });
        const r = await this.routeCallback(fromRun, body.target || body.to || 'parent', text, { kind: body.kind || 'manual', conductorId: cid });
        return send(r.ok ? 200 : 400, r);
      }
      send(404, { ok: false, error: 'not found' });
    } catch (e) {
      send(500, { ok: false, error: String(e.message || e) });
    }
  }

  shutdown() {
    this.stopChecker();
    for (const r of this.runs.values()) {
      if (r.status !== 'running') continue;
      if (r.abortController) {
        try {
          r.abortController.abort();
        } catch {
          /* ignore */
        }
      }
      if (r.child) {
        killRunChild(r.child, 'SIGTERM'); // detached：杀整组（连带孙进程）
      } else if (r.pid) {
        try {
          process.kill(-r.pid, 'SIGTERM');
        } catch {
          try {
            process.kill(r.pid, 'SIGTERM');
          } catch {
            /* ignore */
          }
        }
      }
      r.status = 'aborted';
      r.error = r.error || '应用关闭，运行被中止';
      r.endedAt = Date.now();
      this.onRunFinished(r);
    }
    // M4c：退出前对各工作执行一次回合结束收尾（衰减 + consolidation；仍受衰减时间窗约束，幂等）
    try {
      for (const c of this.conductors.values()) this.runTurnEndMemory(c);
    } catch {
      /* ignore */
    }
    // M5c-1：退出前强制 flush 所有已缓存工作待合并的 hit 计数写回（幂等，不落新文件）
    try {
      if (this.memory && typeof this.memory.flushAll === 'function') this.memory.flushAll();
    } catch {
      /* ignore */
    }
    // W2-6：退出前 flush 400ms 去抖持久化，避免终态/usage/endedAt 丢失
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    try {
      this.flushPersist();
    } catch {
      /* ignore */
    }
    try {
      if (this.bus?.server) this.bus.server.close();
    } catch {
      /* ignore */
    }
  }
}

function detectLang(s) {
  const t = String(s || '');
  if (/[\u4e00-\u9fff]/.test(t)) return '中文';
  if (/[\u3040-\u30ff]/.test(t)) return '日语';
  if (/[\uac00-\ud7af]/.test(t)) return '韩语';
  return '英文';
}

// 工具结果入 history 前的截断（纯函数）：<= TOOL_RESULT_MAX_CHARS 原样返回；
// 超阈值时保留头 TOOL_RESULT_HEAD_CHARS + 尾 TOOL_RESULT_TAIL_CHARS，中间给出省略标记与全文日志路径
function truncateToolResult(text, opts = {}) {
  const head = Number.isFinite(opts.head) ? opts.head : TOOL_RESULT_HEAD_CHARS;
  const tail = Number.isFinite(opts.tail) ? opts.tail : TOOL_RESULT_TAIL_CHARS;
  const logPath = String(opts.logPath || '(未落盘)');
  const s = String(text == null ? '' : text);
  if (s.length <= TOOL_RESULT_MAX_CHARS) return s;
  const omitted = Math.max(0, s.length - head - tail);
  return `${s.slice(0, head)}\n…[省略 ${omitted} 字符，全文见 ${logPath}]\n${tail > 0 ? s.slice(-tail) : ''}`;
}

function clipForLog(v, max) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ');
  if (s.length <= max) return s;
  return s.slice(0, max) + `…[已截断：原始 ${s.length} 字符]`;
}

function providerCost(raw) {
  if (!raw || typeof raw !== 'object') return null;
  for (const k of ['cost', 'total_cost_usd', 'cost_usd']) {
    const v = raw[k];
    if (v !== undefined && v !== null && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

// 把各兼容网关返回的 usage 归一化为 usage.js 的 tokens 结构（input=未命中缓存的输入）
function providerUsageToTokens(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const oc = raw.opencode && typeof raw.opencode === 'object' && raw.opencode.tokens && typeof raw.opencode.tokens === 'object' ? raw.opencode.tokens : null;
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  if (oc) {
    input = num(oc.input);
    output = num(oc.output);
    reasoning = num(oc.reasoning);
    cacheRead = num(oc.cache_read ?? (oc.cache && oc.cache.read));
    cacheWrite = num(oc.cache_write ?? oc.cache_write_5m) + num(oc.cache_write_1h);
  } else {
    const prompt = num(raw.prompt_tokens ?? raw.input_tokens ?? raw.input);
    const completion = num(raw.completion_tokens ?? raw.output_tokens ?? raw.output);
    const cached = num(
      (raw.prompt_tokens_details && raw.prompt_tokens_details.cached_tokens) ??
        raw.cached_tokens ??
        raw.cache_read_input_tokens ??
        (raw.cache && raw.cache.read) ??
        raw.cacheRead,
    );
    const cacheW = num(
      raw.cache_creation_input_tokens ?? (raw.cache && raw.cache.write) ?? raw.cacheWrite,
    );
    cacheRead = cached;
    cacheWrite = cacheW;
    input = Math.max(0, prompt - cached);
    output = completion;
    reasoning = num(
      (raw.completion_tokens_details && raw.completion_tokens_details.reasoning_tokens) ??
        raw.reasoning_tokens ??
        raw.reasoning_output_tokens ??
        raw.reasoning,
    );
  }
  if (!input && !output && !reasoning && !cacheRead && !cacheWrite && !num(raw.total_tokens ?? raw.total)) return null;
  const total = num(raw.total_tokens ?? raw.total) || input + output + reasoning + cacheRead + cacheWrite;
  return { input, output, reasoning, cacheRead, cacheWrite, total };
}

function estimateTokensFromMessages(messages, resp) {
  const approx = (s) => Math.ceil(String(s || '').length / 4);
  let input = 0;
  try {
    input = approx(JSON.stringify(messages || []));
  } catch {
    input = 0;
  }
  const output = approx(resp && resp.text);
  const reasoning = approx(resp && resp.reasoning);
  return { input, output, reasoning, cacheRead: 0, cacheWrite: 0, total: input + output + reasoning };
}

function cliArgs(tool, prompt) {
  switch (tool) {
    case 'claude':
      return ['-p', prompt];
    case 'codex':
      return ['exec', prompt];
    case 'cursor':
      return ['-p', prompt];
    case 'gemini':
      return ['-p', prompt];
    case 'aider':
      return ['--message', prompt, '--yes'];
    case 'omp':
    case 'pi':
    default:
      return [prompt];
  }
}

// 模型上下文视图缓存：同一个原始消息对象不重复做压缩字符串处理
const MODEL_VIEW_CACHE = new WeakMap();

function shrinkForModel(text, head, tail) {
  const s = String(text == null ? '' : text);
  if (s.length <= head + tail + 80) return s;
  const omitted = s.length - head - tail;
  return s.slice(0, head) + `\n…[上下文压缩：省略 ${omitted} 字符；原始内容仍完整保存在本机会话历史中，需要细节时可让工具精确查询]…\n` + s.slice(-tail);
}

function modelViewEntry(m, tight) {
  if (!m || typeof m !== 'object' || m.role === 'system') {
    const out = m;
    return { out, len: safeJsonLen(out) };
  }
  const sig = tight ? 1 : 0;
  const hit = MODEL_VIEW_CACHE.get(m);
  if (hit && hit[sig]) return hit[sig];
  let out = m;
  if (m.role === 'tool') {
    if (typeof m.content === 'string' && m.content.length > (tight ? 1200 : TOOL_VIEW_CHARS)) {
      out = { ...m, content: shrinkForModel(m.content, tight ? 750 : 2000, tight ? 250 : 800) };
    }
  } else if (m.role === 'assistant') {
    if (typeof m.content === 'string' && m.content.length > ASSISTANT_VIEW_CHARS) {
      out = { ...m, content: shrinkForModel(m.content, tight ? 2500 : 5200, tight ? 1000 : 2500) };
    }
  } else if (m.role === 'user') {
    if (typeof m.content === 'string' && m.content.length > USER_VIEW_CHARS) {
      out = { ...m, content: shrinkForModel(m.content, 16000, 6000) };
    } else if (Array.isArray(m.content)) {
      let changed = false;
      const parts = m.content.map((p) => {
        if (p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string' && p.text.length > USER_VIEW_CHARS) {
          changed = true;
          return { ...p, text: shrinkForModel(p.text, 16000, 6000) };
        }
        return p;
      });
      if (changed) out = { ...m, content: parts };
    }
  }
  const entry = { out, len: safeJsonLen(out) };
  const prev = hit || {};
  prev[sig] = entry;
  MODEL_VIEW_CACHE.set(m, prev);
  return entry;
}

function safeJsonLen(v) {
  try {
    return JSON.stringify(v).length;
  } catch {
    return String((v && v.content) || '').length;
  }
}

function emptyConductorMemory() {
  return { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 };
}

function clipOneLine(v, max) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  if (max <= 1) return s.slice(0, max);
  return s.slice(0, max - 1) + '…';
}

function condenseForMemory(text, head = 220, tail = 80) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= head + tail) return s;
  return s.slice(0, head).trimEnd() + ' … ' + s.slice(-tail).trimStart();
}

function messageText(m) {
  if (!m || typeof m !== 'object') return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .map((p) => {
        if (!p || typeof p !== 'object') return '';
        if (typeof p.text === 'string') return p.text;
        if (p.type === 'image_url') return '[图片/附件]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (m.content && typeof m.content === 'object') {
    try {
      return JSON.stringify(m.content);
    } catch {
      return '';
    }
  }
  return '';
}

function compressUserForMemory(text) {
  const s = String(text || '').trim();
  if (/^\[(?:任务完成|子Agent完成)\]/.test(s)) {
    const idx = s.indexOf('\n结果摘要：');
    const header = idx >= 0 ? s.slice(0, idx) : s.split('\n')[0];
    const body = idx >= 0 ? s.slice(idx + '\n结果摘要：'.length) : '';
    const field = (k) => {
      const m = header.match(new RegExp(k + '=([^｜\\n]+)'));
      return m ? m[1].trim() : '';
    };
    const parts = [];
    const run = field('run');
    const title = field('标题');
    const status = field('状态');
    const proj = field('项目');
    if (run) parts.push(run);
    if (title) parts.push(title);
    if (status) parts.push('状态=' + status);
    if (proj) {
      const base = path.basename(proj.replace(/\/+$/, ''));
      if (base) parts.push('项目=' + base);
    }
    const head = parts.length ? '[任务完成] ' + parts.join('｜') : clipOneLine(header, 220);
    return clipOneLine(head, 220) + (body ? ' → ' + clipOneLine(body, 180) : '');
  }
  return condenseForMemory(s, 240, 80);
}

// 把一段旧会话压缩成记忆条目（只用于模型上下文，不改动原始历史）
function memoryEntriesFromChunk(chunk) {
  const out = [];
  const arr = Array.isArray(chunk) ? chunk : [];
  for (let i = 0; i < arr.length; i++) {
    const m = arr[i];
    if (!m || typeof m !== 'object' || m.role === 'system') continue;
    // 中止保留的半截回复（interrupted:true）只作界面记录：不折进长期记忆，避免经记忆区回流进模型上下文
    if (m.role === 'assistant' && m.interrupted) continue;
    if (m.role === 'user') {
      const t = compressUserForMemory(messageText(m));
      if (t) out.push({ level: 1, role: 'user', text: t });
      continue;
    }
    if (m.role === 'assistant') {
      const tcs = Array.isArray(m.tool_calls) ? m.tool_calls.filter((tc) => tc && tc.function && tc.function.name) : [];
      if (tcs.length) {
        const results = new Map();
        let j = i + 1;
        while (j < arr.length && arr[j] && arr[j].role === 'tool') {
          results.set(arr[j].tool_call_id, arr[j].content);
          j++;
        }
        for (const tc of tcs) {
          const args = clipOneLine(tc.function.arguments || '', 160);
          const rawRes = results.get(tc.id);
          let res = '';
          if (rawRes != null) {
            if (typeof rawRes === 'string') {
              res = clipOneLine(rawRes, 180);
            } else {
              try {
                res = clipOneLine(JSON.stringify(rawRes), 180);
              } catch {
                res = clipOneLine(String(rawRes), 180);
              }
            }
          }
          out.push({ level: 1, role: 'tool', text: `${tc.function.name}(${args})${res ? ' → ' + res : ''}` });
        }
        i = j - 1;
        continue;
      }
      const t = condenseForMemory(messageText(m), 240, 90);
      if (t) out.push({ level: 1, role: 'assistant', text: t });
      continue;
    }
    if (m.role === 'tool') {
      let raw = '';
      if (typeof m.content === 'string') raw = m.content;
      else {
        try {
          raw = JSON.stringify(m.content ?? '');
        } catch {
          raw = String(m.content ?? '');
        }
      }
      const t = clipOneLine(raw, 200);
      if (t) out.push({ level: 1, role: 'tool', text: '结果: ' + t });
    }
  }
  return out;
}

function sanitizeConductorMessages(list) {
  const src = Array.isArray(list) ? list : [];
  const out = [];
  for (let i = 0; i < src.length; i++) {
    const m = src[i];
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      if (typeof m.content === 'string') {
        if (!m.content.trim()) continue;
        out.push({ role: 'user', content: m.content });
        continue;
      }
      if (Array.isArray(m.content)) {
        const parts = [];
        for (const p of m.content) {
          if (!p || typeof p !== 'object') continue;
          if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
            parts.push({ type: 'text', text: p.text });
          } else if (
            p.type === 'image_url' &&
            p.image_url &&
            typeof p.image_url.url === 'string' &&
            /^(data:image\/|cockpit-image:\/\/|https?:\/\/)/i.test(p.image_url.url)
          ) {
            parts.push({ type: 'image_url', image_url: { url: p.image_url.url } });
          }
        }
        if (parts.length) out.push({ role: 'user', content: parts });
      }
      continue;
    }
    if (m.role === 'assistant') {
      const tcs = Array.isArray(m.tool_calls)
        ? m.tool_calls.filter((tc) => tc && tc.id && tc.function && tc.function.name)
        : [];
      if (tcs.length) {
        const ids = new Set(tcs.map((tc) => tc.id));
        const tools = [];
        let j = i + 1;
        while (j < src.length && src[j] && src[j].role === 'tool') {
          const tm = src[j];
          if (ids.has(tm.tool_call_id)) {
            tools.push({
              role: 'tool',
              tool_call_id: tm.tool_call_id,
              content: typeof tm.content === 'string' ? tm.content : JSON.stringify(tm.content ?? ''),
            });
          }
          j++;
        }
        const got = new Set(tools.map((t) => t.tool_call_id));
        if ([...ids].every((id) => got.has(id))) {
          out.push({
            role: 'assistant',
            content: typeof m.content === 'string' ? m.content : '',
            ...(typeof m.reasoning === 'string' && m.reasoning.trim() ? { reasoning: m.reasoning } : {}),
            tool_calls: tcs.map((tc) => ({
              id: tc.id,
              type: tc.type || 'function',
              function: {
                name: tc.function.name,
                arguments: typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments || {}),
              },
            })),
          });
          out.push(...tools);
        }
        i = j - 1;
        continue;
      }
      if (typeof m.content === 'string' && m.content.trim()) {
        out.push({
          role: 'assistant',
          content: m.content,
          ...(typeof m.reasoning === 'string' && m.reasoning.trim() ? { reasoning: m.reasoning } : {}),
        });
      }
    }
  }
  return out;
}

function normalizeMessage(m) {
  if (!m || typeof m !== 'object') return null;
  const type = m.type || m.role || '';
  let role = 'assistant';
  if (type === 'user') role = 'user';
  else if (type === 'system' || type === 'synthetic') role = 'system';
  else role = 'assistant';
  let text = '';
  if (typeof m.text === 'string') text = m.text;
  if (!text && Array.isArray(m.parts)) {
    text = m.parts
      .filter((p) => p && (p.type === 'text' || p.type === 'reasoning') && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  if (!text && Array.isArray(m.content)) {
    text = m.content
      .filter((p) => p && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  if (!text || !text.trim()) return null;
  return { id: m.id || '', role, text: text.trim() };
}

function lastAssistantText(msgs) {
  for (let i = (msgs || []).length - 1; i >= 0; i--) {
    const n = normalizeMessage(msgs[i]);
    if (n && n.role === 'assistant') return n.text;
  }
  return '';
}

// 注：log-swallow 的 require 放在文件末尾而非顶部 require 区 —— plugins/memory-path 的静态流程图
// 锚定了本文件的具体行号（scripts/selftest-memory-path.js 会校验），顶部插行会让锚点整体错位。
const { swallow } = require('./log-swallow');

module.exports = new Orchestrator();
