'use strict';
// 目录级「配置 / 服务」探测：不依赖 cockpit.project.json，直接读目录里真实存在的证据。
// 只采信实测存在的信号：Dockerfile(EXPOSE)、Apache/nginx 配置(Listen/ServerName/DocumentRoot/日志/Pid)、
// my.cnf(port/datadir/socket)、.env 与 PHP 数据库配置(host/port/库/用户，密码一律脱敏)、
// 启停/状态脚本(*.command / *.sh)、以及端口监听与 /etc/hosts 的只读实测。
// 探测不到就返回空，绝不编造端口 / 地址 / 服务。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const projects = require('./projects');

const MAX_DEPTH = 3; // 点击的目录算 0 层，最多再往下 3 层
const MAX_ENTRIES = 2000; // 单次扫描最多进入的子目录数
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'vendor', 'logs', 'mysql-data', 'tmp', 'run', 'runtime', 'conf',
  'dist', 'build', 'cache', 'coverage', 'target', 'out',
]);
// 值命中这些键名一律脱敏，绝不把密码 / token 带进返回值与界面
const SECRET_KEY = /(pass|pwd|secret|token|apikey|credential)/i;
const MAX_FILE_BYTES = 200000;

function readText(file) {
  try {
    const s = fs.readFileSync(file, 'utf8');
    return s.length > MAX_FILE_BYTES ? s.slice(0, MAX_FILE_BYTES) : s;
  } catch {
    return null;
  }
}

function readLines(file) {
  const t = readText(file);
  return t == null ? [] : t.split(/\r?\n/);
}

// 值级明文口令形态（key 名未命中时才生效）：只把口令那段替换成掩码，前后文保持可读。
// 值 = 成对引号包裹（内部允许空格，含 \"…\" 这类转义引号）或裸 token；掩码后引号原样保留。
// 生成「值」的匹配片段；preGroups=该规则里值前面已有的捕获组数（引号组编号随之变化）
function secretValue(preGroups) {
  const closeQuote = '\\' + (preGroups + 2);
  return String.raw`(?:(\\)?(["'])([^"']*?)\\?` + closeQuote + String.raw`|([^\s,;'"]+))`;
}
// ① 长选项形态：--password=xxx / --password 'xxx' / -password "xxx" / --pass xxx（带横线才允许空格分隔）
const PASS_FLAG_RE = new RegExp(String.raw`(--?pass(?:word|wd)?(?:\s*[=:]\s*|\s+))` + secretValue(1), 'gi');
// ② 键值形态：pass= / pass: / passwd= / pwd= / password= / PASSWORD: / token= / DB_PASSWORD= …（必须带 = 或 :）
const PASS_KEY_RE = new RegExp(String.raw`(\b(?:[\w]*[_-])?(?:password|passwd|pwd|pass|secret|token)["']?\s*[=:]\s*)` + secretValue(1), 'gi');
// ③ Bearer 令牌：Authorization: Bearer xxx / 裸 Bearer xxx
const BEARER_RE = new RegExp(String.raw`(\bBearer\s+)` + secretValue(1), 'gi');
// 短选项 -p：-pXXXX / -p XXXX / -p=XXXX（mysql 风格）；-p 前必须是分隔符
const SHORT_P_RE = new RegExp(String.raw`(^|[\s,;'"=|])-p(\s*=\s*|\s+)?` + secretValue(2), 'g');
// 短选项 -a：redis-cli -a 口令（-a<值> / -a <值>）；-a 前必须是分隔符
const SHORT_A_RE = new RegExp(String.raw`(^|[\s,;'"=|])-a(\s*=\s*|\s+)?` + secretValue(2), 'g');
// 后面跟着这些词的是长选项不是口令（-port/-pid/-print/-pkg …）
const SHORT_P_FLAGS = new Set([
  'port', 'ports', 'pid', 'pids', 'print', 'printf', 'patch', 'path', 'paths', 'pretty', 'platform',
  'publish', 'pull', 'progress', 'prefix', 'plugin', 'plugins', 'profile', 'profiles', 'proxy',
  'privileged', 'ping', 'pkg', 'pkgs', 'package', 'p',
  'password', 'passwd', 'pwd', // 长选项名（-password / -passwd / -pwd）不再被 -p 规则拆成 -p已脱敏
]);
// 「不像口令」的值特征：路径 / 文件名（含 / 或 .）或地址端口串（只有数字 . : - [ ]）
const LOOKS_LIKE_PATH = /[\/.]|^~/;
const LOOKS_LIKE_PORT = /^[\d.:\-[\]]+$/;
const REDIS_LIKE = /\b(redis-cli|redis-server|valkey-cli|valkey|memcached)\b/i;
// -p 空格形态只保留两类豁免（用户选择 A）：值含 / 的路径、值含 : 的地址端口串
const P_IS_PATH = /\//;
const P_IS_HOST_PORT = /:/;
const AUTH_CTX = /Authorization\s*[:=]/i;

// 「像口令」门槛（用户选择 A）：长度 ≥8 且（含大写字母 或 含数字）
function isPasswordLike(v) {
  const s = String(v || '');
  return s.length >= 8 && (/[A-Z]/.test(s) || /\d/.test(s));
}

// 掩码输出：成对引号（含转义引号）原样保留，只换掉里面的值
function maskValue(head, bs, q) {
  const esc = bs || ''; // (\\)? 不参与匹配时是 undefined
  return q !== undefined ? `${head}${esc}${q}已脱敏${esc}${q}` : `${head}已脱敏`;
}

function maskByRe(text, re) {
  return text.replace(re, (m, pre, bs, q) => maskValue(pre, bs, q));
}

function maskShortP(text) {
  return text.replace(SHORT_P_RE, (m, pre, sep, bs, q, content, bare) => {
    const quoted = q !== undefined;
    const val = quoted ? content : bare;
    const word = val.toLowerCase();
    if (SHORT_P_FLAGS.has(word) || SHORT_P_FLAGS.has('p' + word)) return m; // -port / -pid / -print / -pkg / -password …
    if (val.startsWith('-')) return m; // -p -D 这类是选项组合，值不是口令
    // 只有「空格形态」才按两类豁免收窄（用户选择 A）：含 / 的路径、含 : 的地址端口串；-pXXX 与 -p=XXX 保持打码
    if (!quoted && sep && !sep.includes('=') && (P_IS_PATH.test(val) || P_IS_HOST_PORT.test(val))) return m;
    return maskValue(`${pre}-p${sep || ''}`, bs, q);
  });
}

function maskShortA(text) {
  return text.replace(SHORT_A_RE, (m, pre, sep, bs, q, content, bare, offset) => {
    const quoted = q !== undefined;
    const val = quoted ? content : bare;
    if (!quoted) {
      if (val.startsWith('-')) return m; // -a -l 这类是选项组合
      if (LOOKS_LIKE_PATH.test(val) || LOOKS_LIKE_PORT.test(val)) return m; // ls -a /tmp 这类路径/端口
    }
    if (!REDIS_LIKE.test(text.slice(Math.max(0, offset - 80), offset))) {
      // 无 redis-cli 之类上下文时：粘贴式（-all / -abc）不动；引号形态与空格形态都要「像口令」才掩码（用户选择 A）
      if (!sep || sep.includes('=')) return m;
      if (!isPasswordLike(val)) return m;
    }
    return maskValue(`${pre}-a${sep || ''}`, bs, q);
  });
}

// Bearer：前文有 Authorization: / Authorization = 时无条件掩码；裸 Bearer 只有值「像口令」才掩码（用户选择 A）
function maskBearer(text) {
  return text.replace(BEARER_RE, (m, pre, bs, q, content, bare, offset) => {
    const val = q !== undefined ? content : bare;
    if (!AUTH_CTX.test(text.slice(Math.max(0, offset - 40), offset)) && !isPasswordLike(val)) return m;
    return maskValue(pre, bs, q);
  });
}

function safeValue(key, value) {
  if (SECRET_KEY.test(String(key))) return '已脱敏';
  let out = String(value);
  out = maskByRe(out, PASS_FLAG_RE);
  out = maskByRe(out, PASS_KEY_RE);
  out = maskBearer(out);
  out = maskShortP(out);
  out = maskShortA(out);
  return out.trim();
}

/* ---------------- 各信号解析器（都返回 { configs, services, actions }，证据带 文件:行号） ---------------- */

function parseDockerfile(rel, lines) {
  const configs = [];
  const services = [];
  let image = null;
  let fromAt = 0;
  let cmd = null;
  let cmdAt = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    let m = /^\s*FROM\s+(\S+)/i.exec(l);
    if (m && !image) {
      image = m[1];
      fromAt = i + 1;
      continue;
    }
    m = /^\s*EXPOSE\s+(.+)$/i.exec(l);
    if (m) {
      for (const tok of m[1].split(/\s+/)) {
        const p = Number(String(tok).split('/')[0]);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) {
          services.push({
            name: `容器镜像（${image || 'Dockerfile'}${cmd ? ` · ${cmd}` : ''}）`,
            port: p,
            kind: 'docker',
            evidence: `${rel}:${i + 1}`,
          });
        }
      }
      continue;
    }
    m = /^\s*CMD\s+(.+)$/i.exec(l);
    if (m) {
      cmdAt = i + 1;
      cmd = m[1].trim().replace(/^\[|\]$/g, '').replace(/"/g, '').trim();
    }
  }
  if (image) configs.push({ key: '镜像（FROM）', value: image, evidence: `${rel}:${fromAt}` });
  if (cmd) configs.push({ key: '启动命令（CMD）', value: safeValue('启动命令（CMD）', cmd), evidence: `${rel}:${cmdAt}` });
  return { configs, services, actions: [] };
}

// Apache / nginx 配置：只取端口、站点名、文档根、日志、pid 这些能落到「服务」上的指令
function parseWebServerConf(rel, lines) {
  const configs = [];
  const services = [];
  const seen = new Set();
  const clean = (v) => String(v).replace(/;\s*$/, '');
  const push = (key, value, line) => {
    if (!value) return;
    const id = key + '=' + value;
    if (seen.has(id)) return;
    seen.add(id);
    configs.push({ key, value, evidence: `${rel}:${line}` });
  };
  let listenPort = null;
  let listenAt = 0;
  let serverName = null;
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    let m = /^\s*Listen\s+(\S+)/i.exec(l) || /^\s*listen\s+(\S+)/.exec(l);
    if (m) {
      const raw = clean(m[1]);
      const pm = /(\d+)\s*$/.exec(raw);
      // 模板里的 @PORT@ / ${PORT} 占位符结尾不是数字 → 不算真实端口，只把原文记为配置
      if (pm) {
        const n = Number(pm[1]);
        if (!listenPort && Number.isInteger(n) && n >= 1 && n <= 65535) {
          listenPort = n;
          listenAt = i + 1;
        }
        push('监听（Listen）', raw, i + 1);
      }
      continue;
    }
    m = /^\s*(?:ServerName|server_name)\s+(\S+)/i.exec(l) || /^\s*server_name\s+(\S+)/.exec(l);
    if (m) {
      serverName = clean(m[1]);
      push('站点名（ServerName）', serverName, i + 1);
      continue;
    }
    m = /^\s*(?:DocumentRoot|root)\s+"?([^"\s;]+)"?/i.exec(l);
    if (m) {
      push('文档根（DocumentRoot）', clean(m[1]), i + 1);
      continue;
    }
    m = /^\s*ErrorLog\s+"?([^"\s]+)"?/i.exec(l) || /^\s*error_log\s+([^\s;]+)/.exec(l);
    if (m) {
      push('错误日志', m[1], i + 1);
      continue;
    }
    m = /^\s*CustomLog\s+"?([^"\s]+)"?/i.exec(l) || /^\s*access_log\s+([^\s;]+)/.exec(l);
    if (m) {
      push('访问日志', m[1], i + 1);
      continue;
    }
    m = /^\s*PidFile\s+"?([^"\s]+)"?/i.exec(l) || /^\s*pid\s+([^\s;]+)/.exec(l);
    if (m) {
      push('PID 文件', m[1], i + 1);
      continue;
    }
  }
  if (listenPort) {
    services.push({
      name: `Web 服务（Apache/nginx${serverName ? ` · ${serverName}` : ''}）`,
      port: listenPort,
      kind: 'apache',
      evidence: `${rel}:${listenAt}`,
    });
  }
  return { configs, services, actions: [], serverName };
}

function parseMysqlCnf(rel, lines) {
  const configs = [];
  const services = [];
  let port = null;
  let portAt = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*([a-z-]+)\s*=\s*(.+?)\s*$/i.exec(lines[i]);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2];
    if (key === 'port') {
      const n = Number(val);
      if (!port && Number.isInteger(n) && n >= 1 && n <= 65535) {
        port = n;
        portAt = i + 1;
      }
      configs.push({ key: '数据库端口（port）', value: val, evidence: `${rel}:${i + 1}` });
    } else if (key === 'datadir' || key === 'socket' || key === 'pid-file' || key === 'log-error' || key === 'bind-address') {
      configs.push({ key: `数据库 ${key}`, value: val, evidence: `${rel}:${i + 1}` });
    }
  }
  if (port) services.push({ name: '数据库（MariaDB/MySQL）', port, kind: 'db', evidence: `${rel}:${portAt}` });
  return { configs, services, actions: [] };
}

const DB_ENV_KEY = /^(DB|DATABASE|MYSQL|MARIADB|PG|POSTGRES|POSTGRESQL)_?(HOST|PORT|NAME|DATABASE|DB|USER|USERNAME|PASSWORD|PWD)$/i;

function parseEnvFile(rel, lines) {
  const configs = [];
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i].trim();
    if (!l || l.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(l);
    if (!m) continue;
    const key = m[1];
    if (!DB_ENV_KEY.test(key)) continue;
    const value = m[2].trim().replace(/^['"]|['"]$/g, '');
    configs.push({ key, value: safeValue(key, value), evidence: `${rel}:${i + 1}` });
  }
  return { configs, services: [], actions: [] };
}

// ThinkPHP 风格的数据库配置：'DB_HOST' => getenv('DB_HOST') ?: 'localhost', …
function parsePhpDbConfig(rel, lines) {
  const configs = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /['"]([A-Za-z0-9_]*(?:HOST|PORT|NAME|USER|PWD|PASS|DSN)[A-Za-z0-9_]*)['"]\s*=>\s*(.+?),\s*$/i.exec(lines[i]);
    if (!m) continue;
    const key = m[1];
    const rhs = m[2];
    if (!/^(DB_|UCENTER_|MYSQL|DATABASE)/i.test(key)) continue;
    if (/DSN/i.test(key)) {
      // DSN 里可能带口令：只保留协议/主机/库，不输出 user:pass 段
      const dsn = /mysql:\/\/(?:([^:@/]+)(?::[^@/]*)?@)?([^/]+)\/(\w+)/i.exec(rhs);
      configs.push({
        key: `${key}（已脱敏）`,
        value: dsn ? `mysql://${dsn[2]}/${dsn[3]}` : '已脱敏',
        evidence: `${rel}:${i + 1}`,
      });
      continue;
    }
    const lit = /^getenv\('[^']*'\)\s*\?:\s*'([^']*)'/.exec(rhs)
      || /^getenv\('[^']*'\)\s*\?:\s*(\d+)/.exec(rhs)
      || /^'([^']*)'/.exec(rhs)
      || /^(\d+)/.exec(rhs);
    if (!lit) continue;
    configs.push({ key, value: safeValue(key, lit[1]), evidence: `${rel}:${i + 1}` });
  }
  return { configs, services: [], actions: [] };
}

const ACTION_SCRIPT = /(启动|停止|状态|start|stop|status)/i;

function scriptActions(rel, absPath, lines) {
  const base = path.basename(absPath);
  if (!/\.(command|sh)$/i.test(base)) return null;
  if (!ACTION_SCRIPT.test(base)) return null;
  const label = /启动|start/i.test(base)
    ? '启动脚本'
    : /停止|stop/i.test(base)
      ? '停止脚本'
      : /状态|status|自检|verify/i.test(base)
        ? '状态 / 自检脚本'
        : '脚本';
  return {
    name: base,
    label,
    cwd: path.dirname(absPath),
    script: absPath,
    command: `bash ${JSON.stringify(absPath)}`,
    evidence: `${rel}:1`,
    firstLine: safeValue('脚本首行', (lines[0] || '').slice(0, 80)),
  };
}

/* ---------------- 运行时只读探测：端口监听 / hosts ---------------- */

// 一次 lsof 拿到本机所有 TCP 监听端口（只读）；失败返回 null（状态未知，不猜）
function listeningMap() {
  try {
    const out = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 4 * 1024 * 1024,
    });
    const map = new Map();
    for (const line of out.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 9) continue;
      // 形如 `127.0.0.1:8081 (LISTEN)` / `[::1]:5283 (LISTEN)`：端口在 NAME 列里，行尾带 (LISTEN)
      const nameCol = cols.slice(8).join(' ');
      const m = /:(\d+)\s*\(LISTEN\)/.exec(nameCol) || /:(\d+)\s*$/.exec(nameCol);
      if (!m) continue;
      const port = Number(m[1]);
      if (!map.has(port)) map.set(port, { proc: cols[0] || null, pid: cols[1] || null });
    }
    return map;
  } catch {
    return null;
  }
}

function hostsText() {
  try {
    return fs.readFileSync('/etc/hosts', 'utf8');
  } catch {
    return '';
  }
}

/* ---------------- 单目录探测 ---------------- */

function probeOneDir(dir, base, hosts) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const rel = path.relative(base, dir) || '.';
  const relOf = (name) => (rel === '.' ? name : `${rel}/${name}`);
  const configs = [];
  const services = [];
  const actions = [];
  let serverName = null;
  const merge = (res, absPath) => {
    if (!res) return;
    configs.push(...res.configs);
    services.push(...res.services);
  };

  for (const name of names) {
    const abs = path.join(dir, name);
    let st = null;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (name === 'Dockerfile') {
      merge(parseDockerfile(relOf(name), readLines(abs)), abs);
      continue;
    }
    if (/^\.env(\..+)?$/i.test(name) || /\.env(\..+)?$/i.test(name)) {
      merge(parseEnvFile(relOf(name), readLines(abs)), abs);
      continue;
    }
    if (/^(db|database|dbconfig|mysql)[\w.-]*\.php$/i.test(name)) {
      merge(parsePhpDbConfig(relOf(name), readLines(abs)), abs);
      continue;
    }
    if (/\.(conf|conf\.tpl)$/i.test(name)) {
      const res = parseWebServerConf(relOf(name), readLines(abs));
      if (res.serverName) serverName = res.serverName;
      merge(res, abs);
      continue;
    }
    if (/^my\.cnf$/i.test(name)) {
      merge(parseMysqlCnf(relOf(name), readLines(abs)), abs);
      continue;
    }
    if (/\.(command|sh)$/i.test(name)) {
      const a = scriptActions(relOf(name), abs, readLines(abs));
      if (a) actions.push(a);
    }
  }

  // conf/ 子目录只读文件、不递归进去（里面常放 httpd.conf / my.cnf）
  const confDir = path.join(dir, 'conf');
  try {
    for (const name of fs.readdirSync(confDir)) {
      const abs = path.join(confDir, name);
      if (!/\.(conf|conf\.tpl|cnf)$/i.test(name)) continue;
      const relC = (rel === '.' ? 'conf' : `${rel}/conf`) + '/' + name;
      if (/\.cnf$/i.test(name)) merge(parseMysqlCnf(relC, readLines(abs)), abs);
      else {
        const res = parseWebServerConf(relC, readLines(abs));
        if (res.serverName) serverName = res.serverName;
        merge(res, abs);
      }
    }
  } catch {
    /* 没有 conf/ 目录 */
  }

  if (serverName && hosts != null) {
    const mapped = hosts.split(/\r?\n/).some((l) => l.trim() && !l.trim().startsWith('#') && l.split('#')[0].includes(serverName));
    configs.push({
      key: 'hosts 映射',
      value: mapped ? `已映射 ${serverName}` : `未映射 ${serverName}`,
      evidence: '/etc/hosts',
    });
  }

  if (!configs.length && !services.length && !actions.length) return null;
  return { dir, rel, name: path.basename(dir), configs, services, actions };
}

/* ---------------- 对外入口 ---------------- */

// 返回 { dir, manifests, probes, scanned, truncated, elapsedMs, error }
// manifests：上一轮 scanManifestsUnder 的清单型项目（走原 ManifestPanel，不回归）
// probes：无清单目录/子目录里实测到的配置与服务（每条带证据）
function probeDir(dir) {
  const started = Date.now();
  const base = String(dir || '').trim();
  const out = { dir: base, manifests: [], probes: [], scanned: 0, truncated: false, elapsedMs: 0, error: null };
  if (!base || !path.isAbsolute(base)) {
    out.error = '路径必须是绝对路径';
    out.elapsedMs = Date.now() - started;
    return out;
  }
  let st = null;
  try {
    st = fs.statSync(base);
  } catch {
    /* 不存在 */
  }
  if (!st || !st.isDirectory()) {
    out.error = '目录不存在';
    out.elapsedMs = Date.now() - started;
    return out;
  }

  let man = null;
  try {
    man = projects.scanManifestsUnder(base);
  } catch {
    man = null;
  }
  if (man) {
    out.manifests = Array.isArray(man.items) ? man.items : [];
    out.truncated = !!man.truncated;
  }

  const hosts = hostsText();
  const queue = [{ dir: base, depth: 0 }];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    let g = null;
    try {
      g = probeOneDir(cur.dir, base, hosts);
    } catch {
      g = null;
    }
    if (g) out.probes.push(g);
    if (cur.depth >= MAX_DEPTH) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      if (out.scanned >= MAX_ENTRIES) {
        out.truncated = true;
        break;
      }
      out.scanned += 1;
      queue.push({ dir: path.join(cur.dir, e.name), depth: cur.depth + 1 });
    }
  }

  // 端口运行时状态：一次 lsof 拿到全部监听端口后在内存里比对（只读）
  const hasPorts = out.probes.some((g) => g.services.some((s) => s.port));
  const live = hasPorts ? listeningMap() : null;
  for (const g of out.probes) {
    for (const s of g.services) {
      if (!s.port) continue;
      if (!live) {
        s.listening = null;
        continue;
      }
      const hit = live.get(s.port);
      s.listening = !!hit;
      s.listenProc = hit ? hit.proc : null;
      s.listenPid = hit ? hit.pid : null;
    }
  }

  out.elapsedMs = Date.now() - started;
  return out;
}

module.exports = { probeDir, probeOneDir, listeningMap, safeValue };
