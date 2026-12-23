const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const MAX_LOGS = 4000;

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

class ProcManager extends EventEmitter {
  constructor() {
    super();
    this.procs = new Map();
    this.seq = 0;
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
    this.stop(id);
    setTimeout(() => this.start(opts), 1500);
    return opts;
  }

  stopAll() {
    for (const id of this.procs.keys()) this.stop(id);
  }
}

module.exports = new ProcManager();
