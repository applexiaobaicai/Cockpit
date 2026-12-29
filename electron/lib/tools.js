const { execFile } = require('child_process');
const os = require('os');
const net = require('net');
const fs = require('fs');
const path = require('path');

function runShell(cmd, cwd, timeout = 60000) {
  return new Promise((resolve) => {
    execFile('/bin/zsh', ['-lic', cmd], { cwd, timeout, maxBuffer: 1024 * 1024 * 8 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code || 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

/** 直接调用 git（不走 login shell），适合高频轮询 */
function runGit(args, cwd, timeout = 8000) {
  const bin = fs.existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git';
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, timeout, maxBuffer: 1024 * 1024 * 4 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code || 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function gitOut(r) {
  return String((r.stdout || '') + (r.stderr || '')).trim();
}

async function systemCheck() {
  const bins = [
    ['node', 'node -v'],
    ['pnpm', 'pnpm -v'],
    ['npm', 'npm -v'],
    ['java', 'java -version 2>&1'],
    ['mvn', 'mvn -v 2>&1 | head -1'],
    ['git', 'git --version'],
    ['expect', 'which expect'],
    ['psql', 'psql --version'],
    ['redis', 'redis-server --version'],
    ['docker', 'docker --version'],
    ['ssh', 'ssh -V 2>&1'],
  ];
  const result = {};
  await Promise.all(
    bins.map(async ([name, cmd]) => {
      const r = await runShell(cmd, os.homedir(), 15000);
      const line = (r.stdout || r.stderr || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '';
      result[name] = { ok: r.code === 0 && !!line, version: line };
    }),
  );
  return result;
}

function listPortHolders(port) {
  const n = Number(port);
  return new Promise((resolve) => {
    if (!n || n < 1 || n > 65535) return resolve({ port: n || port, holders: [], inUse: false });
    execFile('/usr/sbin/lsof', ['-nP', `-iTCP:${n}`, '-sTCP:LISTEN'], { timeout: 4000 }, (_err, stdout) => {
      const holders = [];
      const seen = new Set();
      for (const line of String(stdout || '').split(/\r?\n/)) {
        if (!line.trim() || /^COMMAND\s+PID/.test(line)) continue;
        const parts = line.trim().split(/\s+/);
        const name = parts[0] || '';
        const pid = Number(parts[1]);
        if (!pid || seen.has(pid)) continue;
        seen.add(pid);
        holders.push({ pid, process: name });
      }
      resolve({ port: n, holders, inUse: holders.length > 0 });
    });
  });
}

function checkPort(port) {
  return listPortHolders(port).then((r) => {
    const first = r.holders[0] || {};
    return {
      port: r.port,
      inUse: r.inUse,
      pid: first.pid || null,
      process: first.process || null,
      holders: r.holders,
    };
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function tryKill(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function freePort(port) {
  const n = Number(port);
  if (!n || n < 1 || n > 65535) throw new Error('无效端口');
  const selfPid = process.pid;
  const selfPpid = process.ppid;
  const first = await listPortHolders(n);
  const killed = [];
  const skipped = [];
  const targets = first.holders.filter((h) => {
    if (h.pid === selfPid || h.pid === selfPpid || h.pid <= 1) {
      skipped.push({ ...h, reason: '保护进程' });
      return false;
    }
    return true;
  });
  for (const h of targets) {
    try { process.kill(-h.pid, 'SIGTERM'); } catch { /* ignore */ }
    tryKill(h.pid, 'SIGTERM');
    killed.push(h);
  }
  await sleep(450);
  let after = await listPortHolders(n);
  for (const h of after.holders) {
    if (h.pid === selfPid || h.pid === selfPpid || h.pid <= 1) continue;
    try { process.kill(-h.pid, 'SIGKILL'); } catch { /* ignore */ }
    tryKill(h.pid, 'SIGKILL');
  }
  await sleep(250);
  after = await listPortHolders(n);
  return {
    ok: !after.inUse,
    port: n,
    killed,
    skipped,
    stillInUse: after.inUse,
    remaining: after.holders,
  };
}

async function findFreePort(start, maxTries = 40) {
  const base = Number(start) || 0;
  if (base < 1) return base;
  for (let i = 0; i < maxTries; i++) {
    const p = base + i;
    if (p > 65535) break;
    const r = await checkPort(p);
    if (!r.inUse) return p;
  }
  return Math.min(base + maxTries, 65535);
}

function withPort(command, port) {
  const n = Number(port);
  if (!command || !n) return command;
  if (/--port\s+\d+/.test(command)) return command.replace(/--port\s+\d+/, `--port ${n}`);
  if (/-Dserver\.port=\d+/.test(command)) return command.replace(/-Dserver\.port=\d+/, `-Dserver.port=${n}`);
  if (/\bjava\b/.test(command)) return command.replace(/\bjava\b/, `java -Dserver.port=${n}`);
  if (/spring-boot:run/.test(command)) return command.replace(/(spring-boot:run)/, `-Dserver.port=${n} $1`);
  if (/\b(pnpm|npm|yarn|npx|vite)\b/.test(command)) {
    if (/\s--\s/.test(command)) return `${command} --port ${n}`;
    return `${command} -- --port ${n}`;
  }
  return command;
}

function httpHealth(url, timeout = 5000) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const req = require('http').request(
        { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', timeout },
        (res) => {
          res.resume();
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 500, status: res.statusCode });
        },
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => resolve({ ok: false, error: e.message }));
      req.end();
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

function resolveGitDir(dir) {
  if (!dir) return dir;
  try {
    const start = path.resolve(dir);
    if (!fs.existsSync(start)) return dir;
    if (fs.existsSync(path.join(start, '.git'))) return start;
    for (const sub of ['web', 'frontend']) {
      if (fs.existsSync(path.join(start, sub, '.git'))) return path.join(start, sub);
    }
    // 终端 cwd 可能是仓库内的子目录（如 web/、backend/）：沿父目录向上找最近的仓库根，
    // 与 git / VSCode 的仓库发现行为一致，避免子目录下被判定为「非仓库」。
    let cur = path.dirname(start);
    while (cur && cur !== path.dirname(cur)) {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
      cur = path.dirname(cur);
    }
  } catch {
    /* ignore */
  }
  return dir;
}

/** 读取单个工程当前分支（自动兼容 git 位于 web/ 等子目录的情况） */
async function gitBranch(dir) {
  if (!dir) return null;
  const r = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], resolveGitDir(dir));
  const b = (r.stdout || '').trim();
  return b && b !== 'HEAD' ? b : null;
}

/** 批量读取多个工程的分支 */
async function gitBranches(dirs) {
  const out = {};
  await Promise.all(
    (Array.isArray(dirs) ? dirs : []).map(async (d) => {
      out[d] = await gitBranch(d);
    }),
  );
  return out;
}

async function gitStatus(dir) {
  const [branch, status] = await Promise.all([
    runShell('git rev-parse --abbrev-ref HEAD 2>/dev/null', dir),
    runShell('git status --porcelain 2>/dev/null', dir),
  ]);
  return { branch: branch.stdout.trim(), changes: status.stdout.split(/\r?\n/).filter(Boolean), isRepo: !!branch.stdout.trim() };
}
async function gitPull(dir) {
  return runShell('git pull 2>&1', dir, 120000);
}
async function gitCommit(dir, message, addAll = true) {
  if (addAll) await runShell('git add -A', dir);
  return runShell(`git commit -m ${JSON.stringify(message)} 2>&1`, dir, 60000);
}

/** 分支全量信息：当前分支、本地/远端分支、脏工作区 */
async function gitRefs(dir) {
  if (!dir) return { isRepo: false, current: null, dirty: 0, local: [], remote: [] };
  const gd = resolveGitDir(dir);
  if (!fs.existsSync(path.join(gd, '.git'))) {
    return { isRepo: false, gitDir: gd, current: null, dirty: 0, local: [], remote: [] };
  }
  const [head, status, local, remote] = await Promise.all([
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], gd),
    runGit(['status', '--porcelain'], gd),
    runGit(['branch', '--format=%(refname:short)\t%(upstream:short)\t%(upstream:track)\t%(HEAD)'], gd),
    runGit(['branch', '-r', '--format=%(refname:short)'], gd),
  ]);
  const branch = (head.stdout || '').trim();
  const localBranches = (local.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\r$/, ''))
    .filter(Boolean)
    .map((line) => {
      const [name, upstream, track, flag] = line.split('\t');
      return { name, upstream: upstream || '', track: track || '', current: flag === '*' };
    });
  const remoteBranches = (remote.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((n) => n && n.includes('/') && !/\/HEAD$/.test(n))
    .map((n) => {
      const i = n.indexOf('/');
      return { name: n, remote: i > 0 ? n.slice(0, i) : '', branch: i > 0 ? n.slice(i + 1) : n };
    });
  const changes = (status.stdout || '').split(/\r?\n/).filter(Boolean);
  return {
    isRepo: true,
    gitDir: gd,
    current: branch && branch !== 'HEAD' ? branch : null,
    detached: branch === 'HEAD',
    dirty: changes.length,
    changes: changes.slice(0, 200),
    local: localBranches,
    remote: remoteBranches,
  };
}

function gitResult(r, dir) {
  return { ok: r.code === 0, code: r.code, out: gitOut(r), gitDir: dir };
}

/** 切换分支；remote 形式的 origin/xxx 会自动建跟踪分支 */
async function gitCheckout(dir, branch, force = false) {
  if (!branch) throw new Error('缺少分支名');
  const gd = resolveGitDir(dir);
  const args = ['checkout'];
  if (force) args.push('-f');
  args.push(branch);
  let r = await runGit(args, gd, 90000);
  if (r.code !== 0 && /^[^/]+\/.+/.test(branch)) {
    const local = branch.replace(/^[^/]+\//, '');
    const r2 = await runGit(['checkout', '-b', local, '--track', branch], gd, 90000);
    if (r2.code === 0) r = r2;
  }
  return gitResult(r, gd);
}

async function gitCreateBranch(dir, name, from) {
  const n = String(name || '').trim();
  if (!n || /[\s~^:?*[\\]/.test(n)) throw new Error('非法分支名');
  const gd = resolveGitDir(dir);
  const args = ['checkout', '-b', n];
  if (from) args.push(from);
  return gitResult(await runGit(args, gd, 60000), gd);
}

async function gitDeleteBranch(dir, name, force = true) {
  const n = String(name || '').trim();
  if (!n) throw new Error('缺少分支名');
  const gd = resolveGitDir(dir);
  return gitResult(await runGit(['branch', force ? '-D' : '-d', n], gd, 60000), gd);
}

async function gitFetch(dir) {
  const gd = resolveGitDir(dir);
  return gitResult(await runGit(['fetch', '--all', '--prune'], gd, 180000), gd);
}

/** 非登录、非交互 shell，避免污染输出 */
function runSh(cmd, cwd, timeout = 120000) {
  return new Promise((resolve) => {
    execFile('/bin/zsh', ['-c', cmd], { cwd, timeout, maxBuffer: 1024 * 1024 * 8 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code || 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

/** 提交历史（供侧栏 git history 使用） */
async function gitLog(dir, limit = 60) {
  const gd = resolveGitDir(dir);
  const n = Math.min(Math.max(Number(limit) || 60, 1), 300);
  const r = await runGit(
    ['log', `-n${n}`, '--date=format:%Y-%m-%d %H:%M', '--pretty=format:%h%x1f%an%x1f%ad%x1f%s%x1f%d'],
    gd,
    30000,
  );
  if (r.code !== 0) return { ok: false, out: gitOut(r), commits: [] };
  const commits = (r.stdout || '')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash, author, date, subject, refs] = line.split('\x1f');
      return { hash, author, date, subject, refs: String(refs || '').trim() };
    });
  return { ok: true, out: '', commits };
}

/** 供全屏 diff 审阅：某文件 HEAD 版本 vs 工作区版本 */
async function gitDiffPair(dir, file) {
  const gd = resolveGitDir(dir);
  const abs = path.isAbsolute(file) ? file : path.join(gd, file);
  const rel = path.relative(gd, abs);
  let original = '';
  const r = await runGit(['show', `HEAD:${rel}`], gd, 30000);
  if (r.code === 0) original = r.stdout;
  let modified = '';
  let exists = true;
  try {
    modified = fs.readFileSync(abs, 'utf8');
  } catch {
    exists = false;
  }
  return { ok: true, file: rel, abs, original, modified, exists };
}

/** 从某个目录逐级向上查找相对路径，返回命中的绝对路径与所在工程根目录 */
function findUpFrom(startDir, rel, maxUp = 20) {
  let dir = path.resolve(startDir);
  for (let i = 0; i <= maxUp; i++) {
    const p = path.join(dir, rel);
    if (fs.existsSync(p)) return { path: p, dir };
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const ESLINT_EXT = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.vue']);
const TS_EXT = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);

/**
 * 定位文件所属工程的 eslint：从文件所在目录向上找最近的 node_modules/.bin/eslint。
 * 返回 bin 与本工程根目录（即 cwd），与 VSCode/Cursor 的解析方式一致。
 */
function resolveEslint(abs) {
  const found = findUpFrom(path.dirname(abs), path.join('node_modules', '.bin', 'eslint'));
  if (!found) return null;
  return { bin: found.path, root: found.dir };
}

function parseEslintJson(text) {
  const messages = [];
  const start = text.indexOf('[');
  if (start < 0) return messages;
  const arr = JSON.parse(text.slice(start));
  for (const f of arr) {
    for (const m of f.messages || []) {
      messages.push({
        line: m.line || 1,
        column: m.column || 1,
        endLine: m.endLine || m.line || 1,
        endColumn: m.endColumn || m.column || 1,
        severity: m.severity === 2 ? 'error' : 'warning',
        message: m.message || '',
        rule: m.ruleId || '',
        source: 'eslint',
      });
    }
    if (f.fatal) {
      const line = f.line || 1;
      const col = f.column || 1;
      messages.push({ line, column: col, endLine: line, endColumn: col + 1, severity: 'error', message: f.message || 'ESLint 致命错误', rule: '', source: 'eslint' });
    }
  }
  return messages;
}

/** tsc 全工程诊断缓存：tsconfigPath -> { mtime, at, byFile } */
const TSC_CACHE = new Map();

/**
 * 用工程自带 tsc 对文件做类型检查（等价 VSCode/Cursor 的 TS 诊断）。
 * 取文件最近的 tsconfig.json，整工程检查一次后按文件缓存，命中缓存可即时返回。
 */
async function tscDiagnostics(abs) {
  if (!TS_EXT.has(path.extname(abs).toLowerCase())) return [];
  const tsconfig = findUpFrom(path.dirname(abs), 'tsconfig.json');
  const tsc = findUpFrom(path.dirname(abs), path.join('node_modules', '.bin', 'tsc'));
  if (!tsconfig || !tsc) return [];
  let tsconfigMtime = 0;
  let targetMtime = 0;
  try {
    tsconfigMtime = fs.statSync(tsconfig.path).mtimeMs;
    targetMtime = fs.statSync(abs).mtimeMs;
  } catch {
    return [];
  }
  const cached = TSC_CACHE.get(tsconfig.path);
  // 命中条件：同一 tsconfig、且上次编译发生在本文件最近一次修改之后（避免改完还拿旧结果）
  const fresh =
    cached &&
    cached.tsconfigMtime === tsconfigMtime &&
    cached.at >= targetMtime &&
    Date.now() - cached.at < 10 * 60 * 1000;
  let byFile;
  if (fresh) {
    byFile = cached.byFile;
  } else {
    const r = await runSh(
      `${JSON.stringify(tsc.path)} --noEmit --pretty false -p ${JSON.stringify(tsconfig.path)}`,
      tsconfig.dir,
      300000,
    );
    byFile = new Map();
    for (const line of String(r.stdout || '').split(/\r?\n/)) {
      const m = line.match(/^(.*?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/);
      if (!m) continue;
      const fileAbs = path.resolve(tsconfig.dir, m[1]);
      const item = {
        line: Number(m[2]),
        column: Number(m[3]),
        endLine: Number(m[2]),
        endColumn: Number(m[3]) + 1,
        severity: m[4] === 'warning' ? 'warning' : 'error',
        message: m[6],
        rule: m[5],
        source: 'typescript',
      };
      const list = byFile.get(fileAbs) || [];
      list.push(item);
      byFile.set(fileAbs, list);
    }
    TSC_CACHE.set(tsconfig.path, { tsconfigMtime, at: Date.now(), byFile });
  }
  return byFile.get(path.resolve(abs)) || [];
}

/**
 * 对单个文件做完整校验（供审阅弹窗标注）：
 *  - ESLint：解析出文件所属工程，用正确的 cwd + 相对路径运行（兼容 monorepo / web、backend 子包）
 *  - TypeScript：用最近的 tsconfig 做类型检查，合并 TS 诊断
 * 返回统一结构的 messages，便于前端统一渲染 marker 与问题列表。
 */
async function lintFile(dir, file) {
  const gd = resolveGitDir(dir);
  const abs = path.isAbsolute(file) ? file : path.join(gd, file);
  if (!fs.existsSync(abs)) {
    return { ok: false, error: '文件不存在或已删除：' + abs, messages: [] };
  }
  const ext = path.extname(abs).toLowerCase();

  let eslintErr = null;
  let eslintSkipped = false;
  const eslintPromise = (async () => {
    if (!ESLINT_EXT.has(ext)) {
      eslintSkipped = true;
      return [];
    }
    const es = resolveEslint(abs);
    if (!es) {
      eslintErr = '该工程未安装 ESLint（未找到 node_modules/.bin/eslint）';
      return [];
    }
    const rel = path.relative(es.root, abs) || path.basename(abs);
    const r = await runSh(`${JSON.stringify(es.bin)} --format json --no-color ${JSON.stringify(rel)}`, es.root, 180000);
    const text = String(r.stdout || '').trim();
    if (!text) {
      if (r.code === 0) return [];
      eslintErr = (r.stderr || 'ESLint 无输出').trim().slice(0, 500);
      return [];
    }
    try {
      return parseEslintJson(text);
    } catch (e) {
      eslintErr = '解析 ESLint 输出失败：' + (e.message || e);
      return [];
    }
  })().catch((e) => {
    eslintErr = 'ESLint 执行失败：' + (e?.message || e);
    return [];
  });

  const tscPromise = tscDiagnostics(abs).catch(() => []);

  const [eslintMsgs, tscMsgs] = await Promise.all([eslintPromise, tscPromise]);
  const messages = [...eslintMsgs, ...tscMsgs];
  return {
    ok: !eslintErr,
    error: eslintErr,
    messages,
    sources: {
      eslint: eslintSkipped ? 'skipped' : eslintErr ? 'failed' : 'ok',
      typescript: TS_EXT.has(ext) ? 'ok' : 'skipped',
    },
  };
}

/** 在仓库目录直接执行 git 命令 */
/** 文件首个改动所在的「新文件行号」，用于精准跳转 */
async function gitChangedLine(dir, file) {
  const gd = resolveGitDir(dir);
  const pick = (text) => {
    const m = String(text || '').match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    return m ? Number(m[1]) || 1 : 0;
  };
  const [un, st] = await Promise.all([
    runGit(['diff', '-U0', '--', file], gd, 20000),
    runGit(['diff', '--cached', '-U0', '--', file], gd, 20000),
  ]);
  return pick(st.stdout) || pick(un.stdout) || 1;
}

/** 单文件改动 diff（含暂存 + 未暂存） */
async function gitDiffFile(dir, file) {
  const gd = resolveGitDir(dir);
  const [un, st] = await Promise.all([
    runGit(['diff', '--', file], gd, 30000),
    runGit(['diff', '--cached', '--', file], gd, 30000),
  ]);
  const status = await runGit(['status', '--porcelain', '--', file], gd, 10000);
  if (String(status.stdout || '').startsWith('??')) {
    let content = '';
    try {
      content = fs.readFileSync(path.join(gd, file), 'utf8');
    } catch {
      content = '';
    }
    const lines = content.split(/\r?\n/).slice(0, 400);
    return { ok: true, diff: '', untracked: true, preview: lines.join('\n') };
  }
  const diff = [st.stdout, un.stdout].filter(Boolean).join('\n');
  return { ok: true, diff, untracked: false, preview: '' };
}

/** 在编辑器中打开到指定文件:行:列（VS Code / Cursor 走 URL scheme，IDEA 走 open） */
async function openInEditorAt(target, file, line, col, editorId) {
  const ed = EDITORS.find((e) => e.id === editorId) || EDITORS[0];
  const abs = path.isAbsolute(file) ? file : path.join(target || '', file);
  const l = Number(line) > 0 ? Number(line) : 1;
  const c = Number(col) > 0 ? Number(col) : 1;
  // 优先用 CLI 的 goto（复用已打开窗口并定位到行）
  const cli = editorCli(ed);
  if (cli) {
    return runShell(`${JSON.stringify(cli)} -g ${JSON.stringify(`${abs}:${l}:${c}`)}`, os.homedir(), 15000);
  }
  let url;
  if (ed.id === 'idea') {
    url = `idea://open?file=${encodeURIComponent(abs)}&line=${l}`;
  } else {
    url = `${ed.id}://file/${encodeURI(abs.replace(/^\/+/, ''))}:${l}:${c}`;
  }
  return runShell(`open ${JSON.stringify(url)}`, os.homedir(), 15000);
}

async function gitExec(dir, command) {
  const cmd = String(command || '').trim();
  if (!cmd) throw new Error('命令为空');
  if (!/^git(\s|$)/.test(cmd)) throw new Error('仅支持 git 命令');
  const gd = resolveGitDir(dir);
  const r = await runSh(cmd, gd, 120000);
  return { ok: r.code === 0, code: r.code, out: gitOut(r) };
}

const EDITORS = [
  {
    id: 'cursor',
    name: 'Cursor',
    app: 'Cursor',
    cli: '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
  },
  {
    id: 'vscode',
    name: 'VS Code',
    app: 'Visual Studio Code',
    cli: '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
  },
  {
    id: 'idea',
    name: 'IntelliJ IDEA',
    app: 'IntelliJ IDEA',
    cli: '/Applications/IntelliJ IDEA.app/Contents/MacOS/idea',
  },
];
function listEditors() {
  return EDITORS.filter((e) => fs.existsSync(`/Applications/${e.app}.app`) || fs.existsSync(path.join(os.homedir(), 'Applications', `${e.app}.app`)));
}
function editorCli(ed) {
  return ed && ed.cli && fs.existsSync(ed.cli) ? ed.cli : null;
}
/**
 * 打开目录到编辑器：
 * 优先用编辑器自带 CLI（`cursor <dir>` / `code <dir>`），
 * 对「已经用该编辑器打开的目录」会直接唤起原窗口，不会重复打开。
 */
function openInEditor(dir, editorId) {
  const ed = EDITORS.find((e) => e.id === editorId) || EDITORS[0];
  const cli = editorCli(ed);
  if (cli) return runShell(`${JSON.stringify(cli)} ${JSON.stringify(dir)}`, os.homedir(), 15000);
  return runShell(`open -a ${JSON.stringify(ed.app)} ${JSON.stringify(dir)}`, os.homedir(), 15000);
}
function openInFinder(dir) {
  return runShell(`open ${JSON.stringify(dir)}`, os.homedir(), 15000);
}
function openInTerminal(dir) {
  return runShell(`open -a Terminal ${JSON.stringify(dir)}`, os.homedir(), 15000);
}

/** 用系统「终端.app」打开并执行命令（命令可选），在目标目录下、加载用户登录 shell 环境 */
function openInTerminalRun(dir, command) {
  const cd = dir ? `cd ${JSON.stringify(dir)}` : '';
  const full = [cd, command].filter(Boolean).join(' && ');
  const script = `tell application "Terminal"\n  activate\n  do script ${JSON.stringify(full)}\nend tell`;
  return runShell(`osascript -e ${JSON.stringify(script)}`, os.homedir(), 15000);
}

async function cleanCaches(dir, kinds) {
  const targets = [];
  const push = (p) => targets.push(p);
  for (const k of kinds) {
    if (k === 'node_modules') {
      push(path.join(dir, 'node_modules'));
      push(path.join(dir, 'web', 'node_modules'));
    }
    if (k === 'target') {
      push(path.join(dir, 'target'));
      push(path.join(dir, 'backend', 'target'));
      push(path.join(dir, 'backend', 'apps', 'full', 'target'));
    }
    if (k === 'dist') {
      push(path.join(dir, 'dist'));
      push(path.join(dir, 'web', 'dist'));
    }
  }
  const removed = [];
  for (const t of targets) {
    if (fs.existsSync(t)) {
      const r = await runShell(`rm -rf ${JSON.stringify(t)}`, os.homedir(), 120000);
      removed.push({ path: t, ok: r.code === 0 });
    }
  }
  return removed;
}

function lanIPs() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) out.push({ iface: name, ip: info.address });
    }
  }
  return out;
}

/* ---------------- oh-my-pi (omp) 会话扫描（供收藏 / 恢复会话） ---------------- */

function ompSessionsRoot() {
  return path.join(os.homedir(), '.omp', 'agent', 'sessions');
}

/** 解析单个 omp 会话 jsonl 的头部，取 session id / cwd / 标题 */
function parseOmpSessionFile(file) {
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      text = buf.slice(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  let id = '';
  let cwd = '';
  let title = '';
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let obj;
    try {
      obj = JSON.parse(s);
    } catch {
      break; // 末尾可能是被截断的半行，前面有效行已足够
    }
    if (obj.type === 'session') {
      if (obj.id) id = String(obj.id);
      if (obj.cwd) cwd = String(obj.cwd);
    } else if (obj.type === 'title' && typeof obj.title === 'string' && obj.title) {
      title = obj.title;
    }
    if (id && title) break;
  }
  if (!id) return null;
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    /* ignore */
  }
  return { id, cwd, title, path: file, mtime };
}

/** 会话 cwd 是否属于该工程：自身、子目录，或（浅层）父目录 */
function ompCwdMatches(sessionCwd, projectDir) {
  if (!sessionCwd || !projectDir) return false;
  const a = path.resolve(sessionCwd);
  const b = path.resolve(projectDir);
  if (a === b) return true;
  if (a.startsWith(b + path.sep)) return true;
  // 会话开在父目录、工程是其子路径时也纳入（最多向上两级）
  let cur = b;
  for (let i = 0; i < 2; i++) {
    const next = path.dirname(cur);
    if (!next || next === cur || next === '/' || next === os.homedir()) break;
    if (a === next) return true;
    cur = next;
  }
  return false;
}

/** 解析结果按 mtime+size 缓存：文件未变就不重读头部，避免整目录每次都被读一遍 */
const ompParseCache = new Map();
function parseOmpSessionFileCached(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  const hit = ompParseCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.parsed;
  const parsed = parseOmpSessionFile(file);
  ompParseCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  return parsed;
}

/**
 * 列出某个工程下的 omp 会话（按修改时间倒序）。
 * omp 会话存于 ~/.omp/agent/sessions/<slug>/<ts>_<uuid>.jsonl，
 * 目录 slug 与 cwd 的换算规则不稳定，这里扫描后按会话内 cwd 与工程目录归属匹配
 * （含工程根、子目录，与 OpenCode 扫描口径接近）。
 */
async function ompSessions(dir) {
  if (!dir) return { ok: false, sessions: [] };
  const root = ompSessionsRoot();
  let slugDirs = [];
  try {
    slugDirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(root, e.name));
  } catch {
    return { ok: true, sessions: [] };
  }
  const target = path.resolve(dir);
  const out = [];
  for (const slugDir of slugDirs) {
    let files = [];
    try {
      files = fs.readdirSync(slugDir).filter((f) => f.endsWith('.jsonl') && !f.startsWith('.'));
    } catch {
      continue;
    }
    for (const f of files) {
      const parsed = parseOmpSessionFileCached(path.join(slugDir, f));
      if (!parsed) continue;
      if (ompCwdMatches(parsed.cwd, target)) out.push(parsed);
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return { ok: true, sessions: out.slice(0, 100) };
}

module.exports = {
  runShell,
  systemCheck,
  checkPort,
  listPortHolders,
  freePort,
  findFreePort,
  withPort,
  httpHealth,
  gitBranch,
  gitBranches,
  gitStatus,
  gitPull,
  gitCommit,
  gitRefs,
  gitCheckout,
  gitCreateBranch,
  gitDeleteBranch,
  gitFetch,
  gitLog,
  gitExec,
  gitChangedLine,
  gitDiffFile,
  gitDiffPair,
  lintFile,
  openInEditorAt,
  runSh,
  listEditors,
  openInEditor,
  openInFinder,
  openInTerminal,
  openInTerminalRun,
  cleanCaches,
  lanIPs,
  ompSessions,
};
