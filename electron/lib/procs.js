const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_LOGS = 4000;

// W4-1（M14）：detached 服务进程的 pid 登记表，供下次启动清理残留
// （照抄 orchestrator.js:181 的 conductor.pids 先例：同目录 ~/.cockpit/orchestrator/）
const PIDS_FILE = path.join(os.homedir(), '.cockpit', 'orchestrator', 'procs.pids');

function readPids() {
  try {
    return String(fs.readFileSync(PIDS_FILE, 'utf8') || '')
      .split('\n')
      .map((x) => Number(x.trim()))
      .filter((x) => x > 0);
  } catch {
    return [];
  }
}

function writePids(pids) {
  try {
    fs.mkdirSync(path.dirname(PIDS_FILE), { recursive: true });
    fs.writeFileSync(PIDS_FILE, pids.join('\n'), 'utf8');
  } catch {
    /* ignore */
  }
}

function addPid(pid) {
  if (!pid) return;
  const pids = readPids();
  if (pids.includes(pid)) return;
  pids.push(pid);
  writePids(pids);
}

function removePid(pid) {
  if (!pid) return;
  writePids(readPids().filter((x) => x !== pid));
}

function detectListenPort(line) {
  const s = String(line || '');
  const patterns = [
    /Local:\s+https?:\/\/[^\s:]+:(\d+)/i,
    /Network:\s+https?:\/\/[^\s:]+:(\d+)/i,
    /Tomcat started on port(?:s)?:\s*(\d+)/i,
    /Netty started on port\s+(\d+)/i,
    /started server on[^\d]{0,40}(\d{2,5})/i,
    /listening on(?: port)?\s+(\d{2,5})/i,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (!m) continue;
    const n = Number(m[1]);
    if (n > 0 && n < 65536) return n;
  }
  return null;
}

// W2-3：轮询 pid 存活，退出即 resolve（超时兜底），procs.js 内部与 main.js 共用
function waitForExit(pid, timeout = 6000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      if (!alive || Date.now() - t0 > timeout) return resolve();
      setTimeout(tick, 150);
    };
    tick();
  });
}

class ProcManager extends EventEmitter {
  constructor() {
    super();
    this.procs = new Map();
    this.seq = 0;
    // W4-1（M14）：清理上次实例遗留的服务进程（kill -9 / 崩溃时 before-quit 不触发，这里兜底）
    for (const pid of readPids()) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* ignore */
      }
    }
    writePids([]);
  }

  info(p) {
    return {
      id: p.id,
      name: p.name,
      project: p.project,
      service: p.service,
      cwd: p.cwd,
      command: p.command,
      port: p.port || null,
      status: p.status,
      pid: p.pid,
      startedAt: p.startedAt || null,
      exitCode: p.exitCode,
    };
  }

  list() {
    return [...this.procs.values()].map((p) => this.info(p));
  }

  get(id) {
    const p = this.procs.get(id);
    return p ? this.info(p) : null;
  }

  raw(id) {
    return this.procs.get(id) || null;
  }

  logs(id) {
    return this.procs.get(id)?.logs || [];
  }

  start(opts) {
    const id = opts.key || `p${++this.seq}`;
    const existing = this.procs.get(id);
    if (existing && existing.status === 'running') {
      return { ...this.info(existing), alreadyRunning: true };
    }
    const child = spawn('/bin/zsh', ['-lic', opts.command], {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}) },
      detached: true,
    });
    const p = {
      id,
      name: opts.name || id,
      project: opts.project || '',
      service: opts.service || '',
      cwd: opts.cwd,
      command: opts.command,
      port: opts.port,
      env: opts.env || {},
      pid: child.pid,
      status: 'running',
      startedAt: Date.now(),
      exitCode: null,
      logs: [],
    };
    this.procs.set(id, p);
    p.child = child; // W2-4：保留 ChildProcess 引用，供 stop 的回退 kill 分支使用（info() 是白名单，不外泄）
    addPid(p.pid); // W4-1（M14）：登记 pid，主进程被强杀后下次启动可清理

    const onData = (buf) => {
      const text = buf.toString();
      for (const line of text.split(/\r?\n/)) if (line.length) this.push(p, line);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => this.push(p, `[spawn 错误] ${err.message}`));
    child.on('exit', (code, signal) => {
      p.status = 'stopped';
      p.exitCode = code;
      removePid(p.pid); // W4-1（M14）：已退出的 pid 不再登记
      this.push(p, `\n[进程退出] code=${code} signal=${signal}`);
      this.emit('update', this.info(p));
    });

    this.push(p, `$ ${opts.command}`);
    this.push(p, `  cwd: ${opts.cwd}`);
    this.emit('update', this.info(p));
    this.emit('started', this.info(p));
    return { ...this.info(p), alreadyRunning: false };
  }

  push(p, line) {
    p.logs.push(line);
    if (p.logs.length > MAX_LOGS) p.logs.splice(0, p.logs.length - MAX_LOGS);
    this.emit('log', { id: p.id, line });
    const detected = detectListenPort(line);
    if (detected && Number(p.port) !== detected) {
      p.port = detected;
      if (p.env && typeof p.env === 'object') {
        p.env.PORT = String(detected);
        p.env.SERVER_PORT = String(detected);
      }
      this.emit('update', this.info(p));
    }
  }

  stop(id) {
    const p = this.procs.get(id);
    if (!p || p.status === 'stopped') return;
    p.status = 'stopping';
    this.emit('update', this.info(p));
    try {
      process.kill(-p.pid, 'SIGTERM');
    } catch {
      try {
        p.child?.kill('SIGTERM');
      } catch {}
    }
    setTimeout(() => {
      try {
        process.kill(-p.pid, 'SIGKILL');
      } catch {}
      removePid(p.pid); // W4-1（M14）：已发 SIGKILL，不再登记该 pid（正常路径由 exit 事件先摘除）
    }, 4000);
  }

  restart(id) {
    const p = this.procs.get(id);
    if (!p) return null;
    const opts = {
      key: id,
      name: p.name,
      project: p.project,
      service: p.service,
      cwd: p.cwd,
      command: p.command,
      port: p.port,
      env: p.env,
    };
    const oldPid = p.pid;
    this.stop(id);
    // W2-3：轮询旧 pid 存活，退出即启动（上限 6000ms > stop 里 4000ms 的 SIGKILL 宽限），避免 EADDRINUSE
    waitForExit(oldPid).then(() => this.start(opts));
    return opts;
  }

  stopAll() {
    for (const id of this.procs.keys()) this.stop(id);
  }
}

module.exports = new ProcManager();
module.exports.waitForExit = waitForExit;
