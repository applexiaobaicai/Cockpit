const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');

const MAX_BUFFER = 300000;

/**
 * 可用的编码 Agent：kind -> { launch, title, bin }
 * 新增 agent 只需在这里加一行，前端按钮也只读这份约定。
 * - opencode: OpenCode（opencode CLI）
 * - omp: oh-my-pi（https://github.com/can1357/oh-my-pi，CLI 为 omp）
 * - pi: pi-coding-agent（辅助）
 */
const AGENT_SPECS = {
  opencode: { launch: 'opencode', title: 'OpenCode', bin: 'opencode' },
  omp: { launch: 'omp', title: 'oh-my-pi', bin: 'omp' },
  pi: { launch: 'pi', title: 'pi', bin: 'pi' },
};

/** 用登录 shell 检查命令是否可用（含 nvm/别名/函数），与 pty 会话的 PATH 一致 */
function checkAgentBin(bin) {
  const safe = String(bin || '').replace(/[^\w./-]/g, '');
  if (!safe) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('/bin/zsh', ['-lic', `command -v ${safe}`], { timeout: 8000 }, (err) => {
      // 只看退出码：command -v 找到返回 0，找不到返回非 0（避免 login shell 横幅干扰）
      resolve(!err);
    });
  });
}

let ptyLib = null;

/**
 * node-pty 的 prebuilds 在 pnpm 安装后可能丢失执行位，
 * 导致 spawn 时报 "posix_spawnp failed."，这里做一次自愈。
 */
function healSpawnHelper(root) {
  for (const base of [path.join(root, 'prebuilds'), path.join(root, 'build', 'Release')]) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const d of dirs) {
      let helper = path.join(base, d);
      try {
        if (fs.statSync(helper).isDirectory()) helper = path.join(helper, 'spawn-helper');
        if (!fs.existsSync(helper) || !/spawn-helper$/.test(helper)) continue;
        const mode = fs.statSync(helper).mode;
        if (!(mode & 0o111)) fs.chmodSync(helper, mode | 0o755);
      } catch {
        /* ignore */
      }
    }
  }
}

function loadPty() {
  if (ptyLib) return ptyLib;
  let root = '';
  try {
    root = path.dirname(require.resolve('node-pty/package.json'));
  } catch {
    root = path.join(path.dirname(require.resolve('node-pty')), '..');
  }
  healSpawnHelper(root);
  ptyLib = require('node-pty');
  return ptyLib;
}

/** 若是恢复会话启动，记录 opencode session id（从 launch 里解析 --session <id>） */
function deriveOpenCodeSessionId(opts = {}) {
  if (opts.opencodeSessionId) return String(opts.opencodeSessionId);
  const m = String(opts.launch || '').match(/--session\s+"?([A-Za-z0-9_-]+)"?/);
  return m ? m[1] : null;
}

class PtyManager extends EventEmitter {
  constructor() {
    super();
    this.sessions = new Map();
    this.seq = 0;
  }

  info(s) {
    return {
      id: s.id,
      title: s.title,
      kind: s.kind,
      project: s.project,
      cwd: s.cwd,
      status: s.status,
      pid: s.pid,
      createdAt: s.createdAt,
      exitCode: s.exitCode,
      opencodeSessionId: s.opencodeSessionId || null,
    };
  }

  list(project) {
    return [...this.sessions.values()]
      .filter((s) => !project || s.project === project)
      .map((s) => this.info(s));
  }

  buffer(id) {
    const s = this.sessions.get(id);
    return s ? s.bufferChunks.join('') : '';
  }

  // W9-5(M16)：输出缓冲改分段累积（超 MAX_BUFFER 按整段 shift()），避免每个 chunk 都整段复制 300KB
  appendBuffer(s, data) {
    if (!data) return;
    s.bufferChunks.push(data);
    s.bufferLen += data.length;
    while (s.bufferLen > MAX_BUFFER && s.bufferChunks.length > 1) {
      s.bufferLen -= s.bufferChunks.shift().length;
    }
    if (s.bufferLen > MAX_BUFFER) {
      const keep = s.bufferChunks[0].slice(-MAX_BUFFER);
      s.bufferChunks[0] = keep;
      s.bufferLen = keep.length;
    }
  }

  create(opts = {}) {
    const pty = loadPty();
    const cwd = opts.cwd || os.homedir();
    const cols = Math.max(20, Number(opts.cols) || 80);
    const rows = Math.max(5, Number(opts.rows) || 24);
    const shell = process.env.SHELL || '/bin/zsh';
    const requested = String(opts.kind || '');
    const agent = AGENT_SPECS[requested] || null;
    const kind = agent ? requested : 'shell';
    const id = `pty-${Date.now().toString(36)}-${++this.seq}`;
    const proc = pty.spawn(shell, ['-l'], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        LANG: process.env.LANG || 'zh_CN.UTF-8',
        ...(opts.env || {}),
      },
    });
    const s = {
      id,
      title: opts.title || (agent ? agent.title : 'Shell'),
      kind,
      project: opts.project || '',
      cwd,
      status: 'running',
      pid: proc.pid,
      createdAt: Date.now(),
      exitCode: null,
      bufferChunks: [],
      bufferLen: 0,
      proc,
      launch: opts.launch || (agent ? agent.launch : ''),
      agentBin: agent ? agent.bin : '',
      isAgent: !!agent,
      opencodeSessionId: deriveOpenCodeSessionId(opts),
    };
    this.sessions.set(id, s);

    // W9-5(M16)：PTY 输出 16ms 合批后再 emit（降低 pty:data IPC 频率）；退出/提示前必须先 flush，保证顺序
    let pending = '';
    let flushTimer = null;
    const flushData = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!pending) return;
      const d = pending;
      pending = '';
      this.emit('data', { id, data: d });
    };
    s.flushData = flushData;
    proc.onData((data) => {
      this.appendBuffer(s, data);
      pending += data;
      if (!flushTimer) flushTimer = setTimeout(flushData, 16);
    });
    proc.onExit(({ exitCode, signal }) => {
      s.status = 'exited';
      s.exitCode = exitCode;
      const tail = `\r\n\x1b[2m[会话结束 code=${exitCode}${signal ? ' signal=' + signal : ''}]\x1b[0m\r\n`;
      flushData();
      this.appendBuffer(s, tail);
      this.emit('data', { id, data: tail });
      this.emit('exit', { id, exitCode, signal });
      this.emit('update', this.info(s));
    });

    // 登录 shell 加载完 PATH/nvm 后才注入启动命令：
    // 等输出静默再写入，避免提示符未就绪时首个字符被吃掉
    if (s.launch) this.scheduleLaunch(s, opts);

    this.emit('update', this.info(s));
    return this.info(s);
  }

  /**
   * 在登录 shell 提示符就绪后再注入启动命令。
   * 先等 minDelay，之后每次输出都会重置 idle 计时；输出静默 idleMs 即写入。
   */
  scheduleLaunch(s, opts = {}) {
    const proc = s.proc;
    const minDelay = Math.max(300, Number(opts.launchDelay) || 700);
    const idleMs = Math.max(200, Number(opts.idleMs) || 300);
    const maxDelay = Math.max(minDelay + 2000, 5000);
    const start = Date.now();
    let fired = false;
    let idleTimer = null;
    const fire = async () => {
      if (fired) return;
      fired = true;
      clearTimeout(fireTimer);
      if (idleTimer) clearTimeout(idleTimer);
      try {
        sub.dispose();
      } catch {
        /* ignore */
      }
      if (s.status !== 'running') return;
      let cmd = String(s.launch || '');
      if (s.isAgent && cmd) {
        const cols = Math.max(20, (s.proc && s.proc.cols) || 80);
        const rows = Math.max(5, (s.proc && s.proc.rows) || 24);
        const bin = s.agentBin || cmd.trim().split(/\s+/)[0];
        const ok = await checkAgentBin(bin);
        if (s.status !== 'running') return;
        if (!ok) {
          // 命令不在 PATH：不注入任何 shell 命令（避免在终端回显一长串），直接给一段干净提示
          const msg =
            `\r\n\x1b[33m[未找到 ${bin}]\x1b[0m 请先安装 ${s.title} 并确保它在 PATH 中。\r\n` +
            `\x1b[2m安装后确认 \`${bin} --version\` 可用，再点上方「重开」。\x1b[0m\r\n\r\n`;
          this.appendBuffer(s, msg);
          if (s.flushData) s.flushData();
          this.emit('data', { id: s.id, data: msg });
          return;
        }
        // 编码 Agent：最右列碰上自折行(DECAWM)时会折到下一行左侧，表现为竖条花屏。
        // 启动前关闭自折行；用当前 PTY 尺寸导出 COLUMNS/LINES，减少首屏按错误宽度排版。
        cmd = `printf '\\033[?7l'; export COLUMNS=${cols} LINES=${rows}; ${cmd}`;
      }
      try {
        proc.write(cmd + '\r');
      } catch {
        /* ignore */
      }
    };
    const sub = proc.onData(() => {
      if (fired || Date.now() - start < minDelay) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(fire, idleMs);
    });
    const fireTimer = setTimeout(fire, maxDelay);
  }

  rename(id, title) {
    const s = this.sessions.get(id);
    if (!s) return false;
    const t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    s.title = t || s.title;
    this.emit('update', this.info(s));
    return true;
  }

  write(id, data) {
    const s = this.sessions.get(id);
    if (s && s.status === 'running') {
      try {
        s.proc.write(data);
      } catch {
        /* ignore */
      }
    }
  }

  resize(id, cols, rows) {
    const s = this.sessions.get(id);
    if (s && s.status === 'running') {
      try {
        s.proc.resize(Math.max(20, cols | 0), Math.max(5, rows | 0));
      } catch {
        /* ignore */
      }
    }
  }

  kill(id) {
    const s = this.sessions.get(id);
    if (!s || s.status !== 'running') return false;
    s.status = 'stopping';
    this.emit('update', this.info(s));
    try {
      s.proc.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      if (s.status === 'running' || s.status === 'stopping') {
        try {
          s.proc.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }, 3000);
    return true;
  }

  remove(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    if (s.status === 'running') this.kill(id);
    this.sessions.delete(id);
    this.emit('removed', { id });
    return true;
  }

  killAll() {
    for (const s of this.sessions.values()) {
      try {
        s.proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = new PtyManager();
