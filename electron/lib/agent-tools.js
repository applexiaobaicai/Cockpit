const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

/**
 * 任务本地工具集（与工作同源的文件/命令能力）
 * - 只暴露编码任务所需工具，不包含 dispatch_subagent 等工作编排工具
 * - 文件类工具强制沙箱：解析为绝对路径后必须仍位于 project 目录内（含符号链接校验）
 * - 所有错误以 { error } 形式返回，不抛出异常，便于作为 tool result 回灌模型
 */

const MAX_BASH_OUTPUT = 64 * 1024;
const MAX_READ_LINES = 2000;
// W8-M17：单文件「较大」提醒阈值（16MB，取自施工单原文）；只用于附加提醒文案，不做任何拦截
const MAX_READ_BYTES = 16 * 1024 * 1024;
const MAX_GLOB_FILES = 500;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WEBFETCH_CHARS = 20000;

function toolDef(name, description, properties, required) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties: properties || {}, required: required || [] },
    },
  };
}

function buildLocalTools(ctx = {}) {
  const project = String((ctx && ctx.project) || '');
  return [
    toolDef(
      'bash',
      `在项目目录（${project || '当前项目'}）下执行 shell 命令，返回退出码、stdout、stderr；有超时与输出截断。`,
      {
        command: { type: 'string', description: '要执行的 shell 命令' },
        timeoutMs: { type: 'number', description: '超时毫秒数（可选，默认 120000）' },
      },
      ['command'],
    ),
    toolDef(
      'read',
      '读取项目目录内的文本文件，支持 offset（起始行，1 起）与 limit（行数），返回带行号的内容。',
      {
        path: { type: 'string', description: '文件路径（项目内相对路径或项目内绝对路径）' },
        offset: { type: 'number', description: '起始行号（可选，默认 1）' },
        limit: { type: 'number', description: '最多读取行数（可选，默认 2000）' },
      },
      ['path'],
    ),
    toolDef(
      'write',
      '覆盖写入项目目录内的文件（自动创建父目录），返回写入字节数。',
      {
        path: { type: 'string', description: '文件路径（项目内）' },
        content: { type: 'string', description: '完整文件内容' },
      },
      ['path', 'content'],
    ),
    toolDef(
      'edit',
      '在项目目录内的文件中按 oldString → newString 精确替换；默认要求 oldString 唯一匹配，replaceAll=true 时全部替换。',
      {
        path: { type: 'string', description: '文件路径（项目内）' },
        oldString: { type: 'string', description: '要被替换的原文（默认必须唯一出现）' },
        newString: { type: 'string', description: '替换后的新文本' },
        replaceAll: { type: 'boolean', description: '是否替换所有匹配（可选，默认 false）' },
      },
      ['path', 'oldString', 'newString'],
    ),
    toolDef(
      'grep',
      '在项目目录内按正则表达式搜索文本内容，返回匹配的文件、行号与行内容。',
      {
        pattern: { type: 'string', description: '正则表达式' },
        path: { type: 'string', description: '限定搜索的子路径（可选，默认项目根）' },
        include: { type: 'string', description: '文件名 glob 过滤，如 *.js（可选）' },
        maxResults: { type: 'number', description: '最多返回匹配数（可选，默认 100）' },
      },
      ['pattern'],
    ),
    toolDef(
      'glob',
      '在项目目录内按 glob 模式列出文件，支持 *、**、?。',
      {
        pattern: { type: 'string', description: 'glob 模式，如 src/**/*.ts' },
        path: { type: 'string', description: '限定起始子目录（可选，默认项目根）' },
      },
      ['pattern'],
    ),
    toolDef(
      'webfetch',
      '抓取 http(s) URL 的文本内容（超时与长度截断）。',
      {
        url: { type: 'string', description: 'http(s) URL' },
        timeoutMs: { type: 'number', description: '超时毫秒数（可选，默认 30000）' },
      },
      ['url'],
    ),
  ];
}

function isWithin(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function resolveInProject(project, input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) throw new Error('缺少 path 参数');
  if (raw.startsWith('~')) throw new Error(`不允许使用 ~ 路径：${raw}（请使用项目目录内路径）`);
  const base = path.resolve(String(project || ''));
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);
  if (!isWithin(base, abs)) throw new Error(`路径越界：${raw} 不在项目目录 ${base} 内`);
  let baseReal = base;
  try {
    baseReal = fs.realpathSync(base);
  } catch {
    /* ignore */
  }
  let cur = abs;
  const suffix = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(path.basename(cur));
    cur = parent;
  }
  let realCur = cur;
  try {
    realCur = fs.realpathSync(cur);
  } catch {
    /* ignore */
  }
  const realTarget = suffix.length ? path.join(realCur, ...suffix) : realCur;
  if (!isWithin(baseReal, realTarget)) {
    throw new Error(`路径越界（符号链接解析后）：${raw} 不在项目目录 ${base} 内`);
  }
  return abs;
}

function clip(s, max) {
  const t = String(s == null ? '' : s);
  if (t.length <= max) return t;
  return t.slice(0, max) + `…[已截断：原始 ${t.length} 字符]`;
}

function globToRegExp(pattern) {
  let s = String(pattern || '')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '');
  let re = '^';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '*') {
      if (s[i + 1] === '*') {
        i++;
        if (s[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '[') {
      const end = s.indexOf(']', i + 1);
      if (end > i + 1) {
        let cls = s.slice(i + 1, end);
        if (cls[0] === '!') cls = '^' + cls.slice(1);
        re += '[' + cls.replace(/\\/g, '\\\\') + ']';
        i = end;
      } else {
        re += '\\[';
      }
    } else if ('.+^${}()|[]\\'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  re += '$';
  return new RegExp(re);
}

function walkFiles(root, opts = {}) {
  const skip = new Set(opts.skipDirs || ['.git', 'node_modules']);
  const maxFiles = Math.max(1, Number(opts.maxFiles) || 5000);
  const out = [];
  const stack = [root];
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (out.length >= maxFiles) break;
      if (ent.isSymbolicLink()) continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!skip.has(ent.name)) stack.push(p);
      } else if (ent.isFile()) {
        out.push(p);
      }
    }
  }
  return out;
}

function relPosix(root, p) {
  return path.relative(root, p).split(path.sep).join('/');
}

function runBash(args, ctx) {
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command) return Promise.resolve({ error: '缺少 command 参数' });
  const cwd = path.resolve(String(ctx.project || ''));
  const timeoutMs = Math.max(1000, Math.min(30 * 60 * 1000, Number(args.timeoutMs) || 120000));
  const signal = ctx.signal;
  if (signal && signal.aborted) return Promise.resolve({ error: '已中止，未执行命令' });
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('/bin/zsh', ['-lc', command], {
        cwd,
        env: { ...process.env, PWD: cwd },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true, // W4-2（M26）：独立进程组：中止时 process.kill(-pid) 连带杀孙进程
      });
    } catch (e) {
      resolve({ error: String((e && e.message) || e) });
      return;
    }
    const outState = { chunks: [], bytes: 0, total: 0, truncated: false };
    const errState = { chunks: [], bytes: 0, total: 0, truncated: false };
    const collect = (buf, st) => {
      st.total += buf.length;
      if (st.bytes >= MAX_BASH_OUTPUT) {
        st.truncated = true;
        return;
      }
      const take = Math.min(buf.length, MAX_BASH_OUTPUT - st.bytes);
      st.chunks.push(buf.subarray(0, take));
      st.bytes += take;
      if (take < buf.length) st.truncated = true;
    };
    const decode = (st) => {
      let text = Buffer.concat(st.chunks).toString('utf8');
      if (st.truncated) {
        text += `\n…[输出已截断：原始 ${st.total} 字节，仅保留前 ${MAX_BASH_OUTPUT} 字节]`;
      }
      return text;
    };
    child.stdout && child.stdout.on('data', (b) => collect(b, outState));
    child.stderr && child.stderr.on('data', (b) => collect(b, errState));
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(payload);
    };
    // W4-2（M26）：杀整个进程组（含孙进程），失败时回退到只杀子进程
    const killGroup = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* ignore */
        }
      }
    };
    const killChild = () => {
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), 1000);
      if (killTimer.unref) killTimer.unref();
    };
    const onAbort = () => killChild();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    if (timer.unref) timer.unref();
    child.on('error', (e) => {
      finish({ error: String((e && e.message) || e) });
    });
    child.on('close', (code, sig) => {
      finish({
        exitCode: code,
        signal: sig || null,
        timedOut,
        stdout: decode(outState),
        stderr: decode(errState),
        stdoutTruncated: outState.truncated,
        stderrTruncated: errState.truncated,
      });
    });
  });
}

function readFileTool(args, ctx) {
  const project = path.resolve(String(ctx.project || ''));
  const abs = resolveInProject(project, args.path);
  const st = fs.statSync(abs);
  if (!st.isFile()) return { error: `不是文件：${abs}` };
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) return { error: `看起来是二进制文件，无法按文本读取：${abs}` };
  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const offset = Math.max(1, Math.floor(Number(args.offset) || 1));
  const limit = Math.max(1, Math.min(5000, Math.floor(Number(args.limit) || MAX_READ_LINES)));
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const numbered = slice.map((l, i) => `${offset + i}: ${l}`).join('\n');
  const truncated = offset - 1 + limit < totalLines;
  return {
    ok: true,
    path: abs,
    relative: relPosix(project, abs),
    offset,
    limit,
    totalLines,
    truncated,
    content: numbered + (truncated ? `\n…[仅显示 ${offset}-${offset + slice.length - 1} 行，共 ${totalLines} 行]` : ''),
    // W8-M17：文件较大时只附加提醒文案（不改变成功路径、不拦截：ok/content 与旧行为完全一致）
    ...(st.size > MAX_READ_BYTES
      ? {
          hint: `文件较大（${st.size} 字节，超过 ${MAX_READ_BYTES} 字节 / 16MB 提醒阈值）：本次仍按 offset/limit 正常读取，未做拦截；建议改用更小的 offset/limit 分段读取，或用 grep 工具定位后再读，避免占用过多上下文。`,
        }
      : {}),
  };
}

function writeFileTool(args, ctx) {
  const project = path.resolve(String(ctx.project || ''));
  const abs = resolveInProject(project, args.path);
  if (typeof args.content !== 'string') return { error: '缺少 content 参数（必须为字符串）' };
  const existed = fs.existsSync(abs);
  const before = existed ? fs.statSync(abs).size : 0;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, args.content, 'utf8');
  return {
    ok: true,
    path: abs,
    relative: relPosix(project, abs),
    created: !existed,
    bytesBefore: before,
    bytesAfter: Buffer.byteLength(args.content, 'utf8'),
  };
}

function countOccurrences(hay, needle) {
  let count = 0;
  let idx = 0;
  while ((idx = hay.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
    if (count > 100000) break;
  }
  return count;
}

function editFileTool(args, ctx) {
  const project = path.resolve(String(ctx.project || ''));
  const abs = resolveInProject(project, args.path);
  if (typeof args.oldString !== 'string' || !args.oldString) return { error: 'oldString 必须是非空字符串' };
  if (typeof args.newString !== 'string') return { error: '缺少 newString 参数（必须为字符串）' };
  if (args.oldString === args.newString) return { error: 'oldString 与 newString 相同，无需替换' };
  const st = fs.statSync(abs);
  if (!st.isFile()) return { error: `不是文件：${abs}` };
  const before = fs.readFileSync(abs, 'utf8');
  const count = countOccurrences(before, args.oldString);
  if (count === 0) return { error: `未找到 oldString（文件：${abs}）` };
  const replaceAll = args.replaceAll === true;
  if (!replaceAll && count > 1) {
    return { error: `oldString 在文件中出现 ${count} 次，不唯一；请提供更多上下文或设置 replaceAll=true` };
  }
  const after = replaceAll ? before.split(args.oldString).join(args.newString) : before.replace(args.oldString, () => args.newString);
  fs.writeFileSync(abs, after, 'utf8');
  return {
    ok: true,
    path: abs,
    relative: relPosix(project, abs),
    replaced: replaceAll ? count : 1,
    bytesBefore: Buffer.byteLength(before, 'utf8'),
    bytesAfter: Buffer.byteLength(after, 'utf8'),
  };
}

function grepTool(args, ctx) {
  const project = path.resolve(String(ctx.project || ''));
  if (typeof args.pattern !== 'string' || !args.pattern) return { error: '缺少 pattern 参数' };
  let re;
  try {
    re = new RegExp(args.pattern);
  } catch (e) {
    return { error: `正则表达式无效：${String((e && e.message) || e)}` };
  }
  const target = args.path ? resolveInProject(project, args.path) : project;
  let includeRe = null;
  if (typeof args.include === 'string' && args.include.trim()) {
    try {
      includeRe = globToRegExp(args.include.trim());
    } catch {
      includeRe = null;
    }
  }
  const maxResults = Math.max(1, Math.min(MAX_GREP_MATCHES, Math.floor(Number(args.maxResults) || 100)));
  let st;
  try {
    st = fs.statSync(target);
  } catch {
    return { error: `路径不存在：${args.path || target}` };
  }
  const files = st.isFile() ? [target] : walkFiles(target, { maxFiles: 5000 });
  const matches = [];
  let truncated = false;
  for (const file of files) {
    if (matches.length >= maxResults) {
      truncated = true;
      break;
    }
    const rel = relPosix(project, file);
    if (includeRe && !includeRe.test(rel) && !includeRe.test(path.basename(rel))) continue;
    let fst;
    try {
      fst = fs.statSync(file);
    } catch {
      continue;
    }
    if (!fst.isFile() || fst.size > MAX_GREP_FILE_BYTES) continue;
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      if (re.test(lines[i])) {
        matches.push({ file: rel, line: i + 1, text: clip(lines[i], 400) });
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
      }
    }
  }
  return { ok: true, pattern: args.pattern, count: matches.length, truncated, matches };
}

function globTool(args, ctx) {
  const project = path.resolve(String(ctx.project || ''));
  const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : '';
  if (!pattern) return { error: '缺少 pattern 参数' };
  let re;
  try {
    re = globToRegExp(pattern);
  } catch (e) {
    return { error: `glob 模式无效：${String((e && e.message) || e)}` };
  }
  const target = args.path ? resolveInProject(project, args.path) : project;
  let st;
  try {
    st = fs.statSync(target);
  } catch {
    return { error: `路径不存在：${args.path || target}` };
  }
  const files = st.isFile() ? [target] : walkFiles(target, { maxFiles: 10000 });
  const root = st.isFile() ? path.dirname(target) : target;
  const matchBase = !pattern.includes('/');
  const out = [];
  let truncated = false;
  for (const file of files) {
    const rel = relPosix(root, file);
    if (re.test(rel) || (matchBase && re.test(path.basename(rel)))) {
      out.push(relPosix(project, file));
      if (out.length >= MAX_GLOB_FILES) {
        truncated = true;
        break;
      }
    }
  }
  out.sort();
  return { ok: true, pattern, root: relPosix(project, root) || '.', count: out.length, truncated, files: out };
}

async function webfetchTool(args, ctx) {
  const url = typeof args.url === 'string' ? args.url.trim() : '';
  if (!/^https?:\/\//i.test(url)) return { error: '仅支持 http(s) URL' };
  const timeoutMs = Math.max(1000, Math.min(120000, Number(args.timeoutMs) || 30000));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (ctx.signal) {
    if (ctx.signal.aborted) ctrl.abort();
    else ctx.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const r = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'user-agent': 'Cockpit/0.1 (subagent webfetch)' },
    });
    const full = await r.text();
    const truncated = full.length > MAX_WEBFETCH_CHARS;
    return {
      ok: r.ok,
      status: r.status,
      url: r.url || url,
      contentType: r.headers.get('content-type') || '',
      length: full.length,
      truncated,
      text: truncated ? full.slice(0, MAX_WEBFETCH_CHARS) + `\n…[内容已截断：原始 ${full.length} 字符]` : full,
    };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
    if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
  }
}

async function execLocalTool(name, args, ctx = {}) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (ctx.signal && ctx.signal.aborted) return { error: '任务已中止' };
  try {
    switch (name) {
      case 'bash':
        return await runBash(a, ctx);
      case 'read':
        return readFileTool(a, ctx);
      case 'write':
        return writeFileTool(a, ctx);
      case 'edit':
        return editFileTool(a, ctx);
      case 'grep':
        return grepTool(a, ctx);
      case 'glob':
        return globTool(a, ctx);
      case 'webfetch':
        return await webfetchTool(a, ctx);
      default:
        return { error: `未知工具：${name}（任务仅可使用本地工具：bash/read/write/edit/grep/glob/webfetch）` };
    }
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

module.exports = {
  buildLocalTools,
  execLocalTool,
  TOOL_NAMES: ['bash', 'read', 'write', 'edit', 'grep', 'glob', 'webfetch'],
  _internal: { resolveInProject, globToRegExp, walkFiles, MAX_BASH_OUTPUT, MAX_WEBFETCH_CHARS },
};
