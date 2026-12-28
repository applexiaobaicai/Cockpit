const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const store = require('./store');

function tclEscape(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

class TunnelManager extends EventEmitter {
  constructor() {
    super();
    this.tunnels = new Map();
    this.seq = 0;
  }

  info(t) {
    return { id: t.id, name: t.name, cfg: t.cfg, status: t.status, pid: t.pid };
  }

  saved() {
    const s = store.read();
    return Array.isArray(s.tunnels) ? s.tunnels : [];
  }

  saveConfig(cfg) {
    const list = this.saved();
    const idx = list.findIndex((x) => x.id === cfg.id);
    const next = idx >= 0 ? list.map((x, i) => (i === idx ? { ...cfg } : x)) : [...list, { ...cfg }];
    store.patch({ tunnels: next });
  }

  deleteConfig(id) {
    store.patch({ tunnels: this.saved().filter((x) => x.id !== id) });
  }

  /** 已保存的隧道（未运行的返回 status=stopped），再合并运行中的临时实例 */
  list() {
    const out = [];
    const seen = new Set();
    for (const cfg of this.saved()) {
      const live = cfg.id ? this.tunnels.get(cfg.id) : null;
      if (live) {
        out.push(this.info(live));
        seen.add(cfg.id);
      } else {
        out.push({
          id: cfg.id,
          name: cfg.name || `${cfg.localPort}→${cfg.remoteHost}:${cfg.remotePort}`,
          cfg,
          status: 'stopped',
          pid: null,
        });
      }
    }
    for (const t of this.tunnels.values()) if (!seen.has(t.id)) out.push(this.info(t));
    return out;
  }

  start(cfg) {
    const id = cfg.id || `t${++this.seq}`;
    const existing = this.tunnels.get(id);
    if (existing && existing.status === 'running') return this.info(existing);

    const merged = { ...cfg, id };
    const { sshHost, sshPort = 22, sshUser = 'root', sshPassword = '', localPort, remoteHost, remotePort, name } = merged;
    if (!sshHost || !localPort || !remoteHost || !remotePort) throw new Error('隧道配置不完整');

    const script = `#!/usr/bin/expect -f
set timeout 30
spawn ssh -N -o StrictHostKeyChecking=accept-new -o PreferredAuthentications=password -o PubkeyAuthentication=no -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -p ${sshPort} -L 127.0.0.1:${localPort}:${remoteHost}:${remotePort} ${sshUser}@${sshHost}
expect {
  -re "(P|p)assword:" { send "${tclEscape(sshPassword)}\\r" }
  timeout { exit 2 }
}
set timeout -1
expect eof
`;
    const file = path.join(os.tmpdir(), `devdeck-tunnel-${id}.exp`);
    fs.writeFileSync(file, script, { mode: 0o600 });

    const child = spawn('/usr/bin/expect', [file], { detached: true });
    const t = { id, name: name || `${localPort}→${remoteHost}:${remotePort}`, cfg: merged, status: 'running', pid: child.pid, file };
    this.tunnels.set(id, t);
    this.saveConfig(merged);
    const onData = (b) => {
      const s = b.toString();
      for (const line of s.split(/\r?\n/)) if (line.length) this.emit('log', { id, line });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      t.status = 'stopped';
      t.exitCode = code;
      try { fs.unlinkSync(t.file); } catch { /* ignore */ }
      this.emit('update', this.info(t));
    });
    this.emit('update', this.info(t));
    return this.info(t);
  }

  stop(id) {
    const t = this.tunnels.get(id);
    if (!t) return;
    try {
      process.kill(-t.pid, 'SIGTERM');
    } catch {}
    setTimeout(() => {
      try {
        process.kill(-t.pid, 'SIGKILL');
      } catch {}
    }, 2000);
    try {
      fs.unlinkSync(t.file);
    } catch {}
    t.status = 'stopped';
    this.emit('update', this.info(t));
  }

  remove(id) {
    this.stop(id);
    this.tunnels.delete(id);
    this.deleteConfig(id);
  }

  /** 应用启动时自动拉起已保存的隧道 */
  autoStart() {
    for (const cfg of this.saved()) {
      try {
        this.start(cfg);
      } catch (e) {
        this.emit('log', { id: cfg.id, line: `[自动启动失败] ${e.message || e}` });
      }
    }
  }
}

module.exports = new TunnelManager();
