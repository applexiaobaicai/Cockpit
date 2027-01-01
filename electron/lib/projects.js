const fs = require('fs');
const path = require('path');
const { readJSON } = require('./fsutil');
const projectManifest = require('./project-manifest');

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readNodeVersion(dir) {
  for (const f of ['.nvmrc', '.node-version']) {
    const t = readText(path.join(dir, f));
    if (t) return t.trim().replace(/^v/, '');
  }
  return null;
}

/** 从 JS 文本中提取某个 `const NAME = { ... }` 的对象字面量 */
function extractObject(text, varName) {
  const idx = text.search(new RegExp('\\b' + varName + '\\b'));
  if (idx < 0) return null;
  const start = text.indexOf('{', idx);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let quote = '';
  let lineComment = false;
  let blockComment = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (lineComment) {
      if (c === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (c === '*' && n === '/') {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === quote) inStr = false;
      continue;
    }
    if (c === '/' && n === '/') {
      lineComment = true;
      i++;
      continue;
    }
    if (c === '/' && n === '*') {
      blockComment = true;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      inStr = true;
      quote = c;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function findFrontendDir(dir) {
  if (exists(path.join(dir, 'package.json'))) return dir;
  if (exists(path.join(dir, 'web', 'package.json'))) return path.join(dir, 'web');
  return null;
}

function findBackendDir(dir) {
  if (exists(path.join(dir, 'pom.xml')) || exists(path.join(dir, 'build.gradle'))) return dir;
  if (exists(path.join(dir, 'backend', 'pom.xml'))) return path.join(dir, 'backend');
  return null;
}

function detectProject(dir) {
  // 清单型（脚本型）项目：根目录有 cockpit.project.json 即算项目，不看 git / package.json
  if (projectManifest.hasManifest(dir)) return projectManifest.detectManifestProject(dir);
  const pkgPath = path.join(dir, 'package.json');
  const pkg = readJSON(pkgPath);
  const frontendDir = findFrontendDir(dir);
  const backendDir = findBackendDir(dir);
  if (!frontendDir && !backendDir) return null;

  const fpkg = frontendDir && frontendDir !== dir ? readJSON(path.join(frontendDir, 'package.json')) : pkg;
  const name = (pkg && (pkg.name || path.basename(dir))) || path.basename(dir);
  const type = frontendDir && backendDir ? 'fullstack' : backendDir ? 'backend' : 'frontend';

  const nodeVersion = readNodeVersion(frontendDir || dir) || readNodeVersion(dir) || (fpkg && fpkg.engines && fpkg.engines.node) || null;
  const packageManager = (fpkg && fpkg.packageManager) || (pkg && pkg.packageManager) || 'pnpm';

  return {
    id: dir,
    name,
    dir,
    type,
    frontendDir,
    backendDir,
    nodeVersion,
    packageManager,
    scripts: fpkg && fpkg.scripts ? Object.keys(fpkg.scripts) : [],
    git: exists(path.join(dir, '.git')) || (frontendDir && exists(path.join(frontendDir, '.git'))),
  };
}

/* ---------------- 可在编辑器中打开的“独立项目根” ---------------- */

const ROOT_MARKERS = [
  'package.json',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'go.mod',
  'Cargo.toml',
  'pyproject.toml',
  'requirements.txt',
];

function looksLikeRoot(p) {
  return ROOT_MARKERS.some((m) => exists(path.join(p, m)));
}

function readWorkspaceGlobs(dir) {
  const globs = [];
  const pkg = readJSON(path.join(dir, 'package.json'));
  if (pkg && Array.isArray(pkg.workspaces)) globs.push(...pkg.workspaces);
  const yaml = readText(path.join(dir, 'pnpm-workspace.yaml'));
  if (yaml) {
    for (const line of yaml.split(/\r?\n/)) {
      const m = line.match(/^\s*-\s*['"]?([^'"#]+?)['"]?\s*$/);
      if (m) globs.push(m[1].trim());
    }
  }
  const lerna = readJSON(path.join(dir, 'lerna.json'));
  if (lerna && Array.isArray(lerna.packages)) globs.push(...lerna.packages);
  return globs;
}

function expandGlob(dir, glob) {
  const out = [];
  if (!glob.includes('*')) {
    const p = path.join(dir, glob);
    if (exists(p)) out.push(p);
    return out;
  }
  const parts = String(glob).split('/');
  const starIdx = parts.findIndex((x) => x.includes('*'));
  if (starIdx < 0) return out;
  const base = path.join(dir, ...parts.slice(0, starIdx));
  const rest = parts.slice(starIdx + 1);
  let names = [];
  try {
    names = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
      .map((e) => e.name);
  } catch {
    return out;
  }
  for (const n of names) out.push(path.join(base, n, ...rest));
  return out;
}

/** 返回这个工程可独立打开的目录清单（根 / 前端 / 后端 / 子包 / workspace 包） */
function listOpenTargets(dir) {
  if (!dir) return [];
  const rootResolved = path.resolve(dir);
  const out = [];
  const seen = new Set();
  const push = (p, label) => {
    if (!p) return;
    let rp;
    try {
      rp = path.resolve(p);
    } catch {
      return;
    }
    if (seen.has(rp) || !exists(rp)) return;
    seen.add(rp);
    out.push({ path: rp, label: label || path.basename(rp) || rp, isRoot: rp === rootResolved });
  };

  push(dir, '项目根目录');
  const fe = findFrontendDir(dir);
  if (fe && path.resolve(fe) !== rootResolved) push(fe, `前端 · ${path.basename(fe)}`);
  const be = findBackendDir(dir);
  if (be && path.resolve(be) !== rootResolved) push(be, `后端 · ${path.basename(be)}`);

  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const sub = path.join(dir, e.name);
      if (looksLikeRoot(sub)) push(sub, e.name);
    }
  } catch {
    /* ignore */
  }

  for (const g of readWorkspaceGlobs(dir)) {
    for (const p of expandGlob(dir, g)) {
      if (looksLikeRoot(p)) push(p, path.relative(dir, p) || path.basename(p));
    }
  }

  return out.slice(0, 30);
}

// 二层清单子项目探测的防爆上限：只探一层目录的直接子目录，不递归更下层。
const NESTED_MAX_CHILDREN = 50; // 每个一层目录最多检查的子目录数
const NESTED_TOTAL_BUDGET = 200; // 一次 scanRoot 内二层探测的总检查预算
const NESTED_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'run', 'cache', 'tmp', 'logs', 'coverage']);

// 一层目录自身不是项目时，探它的直接子目录里带 cockpit.project.json 清单的项目。
// 识别/解析沿用 detectProject → project-manifest（不另造解析），命中预算上限只留痕不报错。
function scanNestedManifests(dir, budget) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  let checked = 0;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith('.') || NESTED_SKIP_DIRS.has(e.name)) continue;
    if (checked >= NESTED_MAX_CHILDREN || budget.left <= 0) {
      budget.truncated += 1;
      break;
    }
    checked += 1;
    budget.left -= 1;
    const child = path.join(dir, e.name);
    if (!projectManifest.hasManifest(child)) continue;
    const p = detectProject(child);
    if (p) out.push(p);
  }
  return out;
}

function scanRoot(root) {
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const projects = [];
  const nestedBudget = { left: NESTED_TOTAL_BUDGET, truncated: 0 };
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const dir = path.join(root, e.name);
    const p = detectProject(dir);
    if (p) projects.push(p);
    else for (const q of scanNestedManifests(dir, nestedBudget)) projects.push(q);
  }
  if (nestedBudget.truncated > 0) {
    console.warn(
      `[ws:scan] ${root} 二层清单探测达到上限（总预算 ${NESTED_TOTAL_BUDGET} / 单目录 ${NESTED_MAX_CHILDREN}），已跳过 ${nestedBudget.truncated} 个一层目录`,
    );
  }
  return projects;
}

function scanRoots(roots) {
  const out = [];
  for (const root of roots) {
    out.push({ root, projects: scanRoot(root) });
  }
  return out;
}

/* ---------------- 目录级聚合扫描（任意目录 → 该子树下所有清单型项目） ---------------- */

// 递归深度上限（dir 自身算 0 层，最多再往下 3 层）、跳过重型/运行期目录、
// 单次检查条目与命中条目都有上限；超限只置 truncated 标记，不抛错。
const AGG_MAX_DEPTH = 3;
const AGG_MAX_ENTRIES = 2000;
const AGG_MAX_ITEMS = 50;
const AGG_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'vendor', 'logs', 'mysql-data', 'tmp', 'run', 'runtime', 'conf',
  'dist', 'build', 'cache', 'coverage', 'target', 'out',
]);

// 广度优先找 dir 自身及其子目录里的 cockpit.project.json（自身排第一组）。
// 识别/解析沿用 detectProject → project-manifest；每项带 manifestDir（真实清单目录）。
function scanManifestsUnder(dir) {
  const started = Date.now();
  const base = String(dir || '').trim();
  const out = { dir: base, items: [], scanned: 0, truncated: false, elapsedMs: 0, error: null };
  if (!base || !path.isAbsolute(base)) {
    out.error = '路径必须是绝对路径';
    out.elapsedMs = Date.now() - started;
    return out;
  }
  let st = null;
  try {
    st = fs.statSync(base);
  } catch {
    /* 目录不存在 */
  }
  if (!st || !st.isDirectory()) {
    out.error = '目录不存在';
    out.elapsedMs = Date.now() - started;
    return out;
  }
  const queue = [{ dir: base, depth: 0 }];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    if (projectManifest.hasManifest(cur.dir)) {
      const p = detectProject(cur.dir);
      if (p) {
        if (out.items.length >= AGG_MAX_ITEMS) {
          out.truncated = true;
          break;
        }
        // manifestDir=真实清单目录；services/actions 是 manifestServices/manifestActions 的同值别名
        out.items.push({ ...p, manifestDir: cur.dir, services: p.manifestServices || [], actions: p.manifestActions || [] });
      }
    }
    if (cur.depth >= AGG_MAX_DEPTH) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith('.') || AGG_SKIP_DIRS.has(e.name)) continue;
      if (out.scanned >= AGG_MAX_ENTRIES) {
        out.truncated = true;
        break;
      }
      out.scanned += 1;
      queue.push({ dir: path.join(cur.dir, e.name), depth: cur.depth + 1 });
    }
  }
  out.elapsedMs = Date.now() - started;
  return out;
}

/* ---------------- 前端 env 配置 (local.mjs / env.local.mjs) ---------------- */

function frontendConfigPaths(frontendDir) {
  return {
    local: path.join(frontendDir, 'config', 'local.mjs'),
    envLocal: path.join(frontendDir, 'config', 'env.local.mjs'),
  };
}

// W8-M49：localConfig 只按「字面量」解析，不执行工作区里的任意代码。
// 做法：把对象字面量转成严格 JSON 文本（去注释、标识符/数字键补双引号、单引号字符串转双引号、去尾逗号），
// 再交给 JSON.parse；遇到函数/表达式/模板字符串/变量引用等非字面量内容一律抛错（调用方按“解析 localConfig 失败”处理）。
function literalObjectToJson(src) {
  const s = String(src == null ? '' : src);
  let i = 0;
  const fail = (msg) => {
    throw new Error(msg);
  };
  const skip = () => {
    for (;;) {
      const c = s[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\uFEFF') {
        i++;
        continue;
      }
      if (c === '/' && s[i + 1] === '/') {
        while (i < s.length && s[i] !== '\n') i++;
        continue;
      }
      if (c === '/' && s[i + 1] === '*') {
        const end = s.indexOf('*/', i + 2);
        if (end < 0) fail('注释未闭合');
        i = end + 2;
        continue;
      }
      return;
    }
  };
  // 读一个字符串字面量（单引号/双引号），返回解码后的值
  const readString = () => {
    const quote = s[i];
    i++;
    let val = '';
    while (i < s.length) {
      const c = s[i];
      if (c === '\n') fail('字符串未闭合');
      if (c === quote) {
        i++;
        return val;
      }
      if (c !== '\\') {
        val += c;
        i++;
        continue;
      }
      const e = s[i + 1];
      i += 2;
      if (e === 'n') val += '\n';
      else if (e === 't') val += '\t';
      else if (e === 'r') val += '\r';
      else if (e === 'b') val += '\b';
      else if (e === 'f') val += '\f';
      else if (e === 'v') val += '\v';
      else if (e === 'x') {
        val += String.fromCharCode(parseInt(s.substr(i, 2), 16));
        i += 2;
      } else if (e === 'u') {
        val += String.fromCharCode(parseInt(s.substr(i, 4), 16));
        i += 4;
      } else if (e === '\n') {
        /* 续行 */
      } else val += e;
    }
    return fail('字符串未闭合');
  };
  const readKey = () => {
    skip();
    const c = s[i];
    if (c === "'" || c === '"') return readString();
    const m = /^(?:-?\d+(?:\.\d+)?|[A-Za-z_$][\w$]*)/.exec(s.slice(i));
    if (!m) return fail('对象键不是字面量');
    i += m[0].length;
    return m[0];
  };
  const readValue = () => {
    skip();
    const c = s[i];
    if (c === undefined) return fail('内容不完整');
    if (c === '{') {
      i++;
      return '{' + readObject() + '}';
    }
    if (c === '[') {
      i++;
      return '[' + readArray() + ']';
    }
    if (c === "'" || c === '"') return JSON.stringify(readString());
    if (c === '`') return fail('不支持模板字符串');
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[A-Za-z_$][\w$]*)/.exec(s.slice(i));
    if (!m) return fail('不支持的表达式');
    const tok = m[0];
    i += tok.length;
    if (tok === 'true' || tok === 'false' || tok === 'null') return tok;
    if (/^-?\d/.test(tok)) return String(Number(tok));
    return fail('不支持的引用：' + tok);
  };
  const readObject = () => {
    const parts = [];
    for (;;) {
      skip();
      if (s[i] === '}') {
        i++;
        return parts.join(',');
      }
      if (s[i] === undefined) fail('对象未闭合');
      const key = readKey();
      skip();
      if (s[i] !== ':') fail('缺少冒号');
      i++;
      parts.push(JSON.stringify(key) + ':' + readValue());
      skip();
      if (s[i] === ',') {
        i++;
        continue;
      }
      if (s[i] === '}') {
        i++;
        return parts.join(',');
      }
      fail('对象内容不合法');
    }
  };
  const readArray = () => {
    const parts = [];
    for (;;) {
      skip();
      if (s[i] === ']') {
        i++;
        return parts.join(',');
      }
      if (s[i] === undefined) fail('数组未闭合');
      parts.push(readValue());
      skip();
      if (s[i] === ',') {
        i++;
        continue;
      }
      if (s[i] === ']') {
        i++;
        return parts.join(',');
      }
      fail('数组内容不合法');
    }
  };
  const json = readValue();
  skip();
  if (i < s.length) fail('字面量之后还有多余内容');
  return json;
}

function readFrontendConfig(frontendDir) {
  if (!frontendDir) return null;
  const { local, envLocal } = frontendConfigPaths(frontendDir);
  const text = readText(local);
  if (!text) return { available: false, path: local };
  const objText = extractObject(text, 'localConfig');
  let envs = [];
  if (objText) {
    try {
      const obj = JSON.parse(literalObjectToJson(objText));
      envs = Object.entries(obj).map(([key, val]) => ({ key, ...val }));
    } catch (e) {
      return { available: true, path: local, error: '解析 localConfig 失败: ' + e.message, envs: [] };
    }
  }
  const envText = readText(envLocal) || '';
  const m = envText.match(/server_env\s*=\s*['"]([^'"]+)['"]/);
  return { available: true, path: local, envLocalPath: envLocal, envs, serverEnv: m ? m[1] : null };
}

function writeServerEnv(frontendDir, envName) {
  const { envLocal } = frontendConfigPaths(frontendDir);
  fs.mkdirSync(path.dirname(envLocal), { recursive: true });
  fs.writeFileSync(envLocal, `export const server_env = '${envName}';\n`, 'utf8');
  return true;
}

/** JS 源码单引号字符串字面量转义（写 local.mjs 用）：反斜杠转义单引号 */
function jsStringLiteral(value) {
  return `'${String(value).replace(/'/g, "\\'")}'`;
}

function writeFrontendEnvField(frontendDir, envName, key, value) {
  const { local } = frontendConfigPaths(frontendDir);
  const text = readText(local);
  if (!text) throw new Error('local.mjs 不存在');
  const fullObj = extractObject(text, 'localConfig');
  if (!fullObj) throw new Error('未找到 localConfig');
  const envObj = extractObject(fullObj, envName);
  if (!envObj) throw new Error('未找到环境 ' + envName);
  const re = new RegExp('(\\b' + key + '\\s*:\\s*)([\'"`])([^\'"`]*)\\2');
  if (!re.test(envObj)) throw new Error('未找到字段 ' + key);
  const rawValue = typeof value === 'boolean' ? String(value) : jsStringLiteral(value);
  const replaced = envObj.replace(re, () => `${key}: ${rawValue}`);
  const newText = text.replace(fullObj, fullObj.replace(envObj, replaced));
  const backup = local + '.devdeck.bak';
  if (!exists(backup)) fs.writeFileSync(backup, text, 'utf8');
  fs.writeFileSync(local, newText, 'utf8');
  return true;
}

/* ---------------- 后端 env 配置 (application-*.yml) ---------------- */

function backendResources(backendDir) {
  const candidates = [
    path.join(backendDir, 'apps', 'full', 'src', 'main', 'resources'),
    path.join(backendDir, 'src', 'main', 'resources'),
  ];
  for (const c of candidates) if (exists(c)) return c;
  return null;
}

function listBackendProfiles(backendDir) {
  const res = backendResources(backendDir);
  if (!res) return { available: false };
  const files = fs.readdirSync(res).filter((f) => /^application.*\.ya?ml$/.test(f));
  return {
    available: true,
    resources: res,
    profiles: files.map((f) => ({ file: f, profile: f.replace(/^application-?/, '').replace(/\.ya?ml$/, '') || 'default' })),
  };
}

function getByPath(obj, p) {
  return p.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

function parseYamlFlat(text) {
  // 极简缩进解析：仅取 key: value（不做数组/多行）
  const map = {};
  const stack = [];
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    if (/^\s*#/.test(raw) || !raw.trim()) continue;
    const m = raw.match(/^(\s*)([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const indent = m[1].length;
    const key = m[2];
    let val = m[3].trim();
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const pathArr = stack.map((s) => s.key).concat(key);
    if (val === '' || val.startsWith('@')) {
      stack.push({ indent, key });
      continue;
    }
    val = val.replace(/^["']|["']$/g, '');
    map[pathArr.join('.')] = val;
  }
  return map;
}

const BACKEND_KEYS = [
  'spring.datasource.url',
  'spring.datasource.username',
  'spring.datasource.password',
  'spring.data.redis.host',
  'spring.data.redis.port',
  'spring.data.redis.password',
  'spring.data.redis.database',
  'server.port',
  'auth.enabled',
];

function readBackendProfile(backendDir, fileName) {
  const res = backendResources(backendDir);
  if (!res) return null;
  const file = path.join(res, fileName);
  const text = readText(file);
  if (text == null) return null;
  const baseText = fileName === 'application.yml' ? null : readText(path.join(res, 'application.yml'));
  const merged = { ...(baseText ? parseYamlFlat(baseText) : {}), ...parseYamlFlat(text) };
  const values = {};
  for (const k of BACKEND_KEYS) values[k] = merged[k] ?? '';
  return { file, values };
}

/** YAML 单引号标量转义（写 application-*.yml 用）：单引号翻倍 */
function yamlSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function writeBackendField(backendDir, fileName, key, value) {
  const res = backendResources(backendDir);
  const file = path.join(res, fileName);
  const text = readText(file);
  if (text == null) throw new Error('文件不存在');
  const lines = text.split(/\r?\n/);
  const keyTail = key.split('.').pop();
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)([A-Za-z0-9_.-]+)\s*:\s*.*$/);
    if (m && m[2] === keyTail) {
      const indent = m[1];
      const isBool = /^(true|false)$/i.test(String(value));
      const isNum = /^-?\d+$/.test(String(value));
      const v = isBool || isNum ? String(value) : yamlSingleQuote(value);
      lines[i] = `${indent}${keyTail}: ${v}`;
      replaced = true;
      break;
    }
  }
  if (!replaced) throw new Error('未找到键 ' + keyTail + '（请手动确认文件结构）');
  const backup = file + '.devdeck.bak';
  if (!exists(backup)) fs.writeFileSync(backup, text, 'utf8');
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  return true;
}

function backupOnce(file, text) {
  const b = file + '.devdeck.bak';
  if (!exists(b)) fs.writeFileSync(b, text, 'utf8');
}

function addFrontendEnv(frontendDir, env) {
  if (!env || !env.key || !/^[A-Za-z0-9_-]+$/.test(env.key)) throw new Error('环境名只能包含字母数字下划线短横线');
  const { local } = frontendConfigPaths(frontendDir);
  const text = readText(local);
  if (text == null) throw new Error('local.mjs 不存在');
  const objText = extractObject(text, 'localConfig');
  if (!objText) throw new Error('未找到 localConfig');
  if (new RegExp('(^|[^A-Za-z0-9_])' + env.key + '\\s*:').test(objText)) throw new Error('环境已存在：' + env.key);
  const inner = objText.slice(1, -1);
  const sep = /,\s*$/.test(inner) ? '' : ',';
  const addition = `${sep}\n  ${env.key}: {\n    url: '${env.url || ''}',\n    openapiUrl: '${env.openapiUrl || ''}',\n    clientId: '${env.clientId || 'ae2-1'}',\n    mock: ${!!env.mock},\n    needLogin: ${!!env.needLogin},\n  },\n`;
  const newObj = '{' + inner + addition + '}';
  backupOnce(local, text);
  fs.writeFileSync(local, text.replace(objText, newObj), 'utf8');
  return true;
}

function deleteFrontendEnv(frontendDir, envName) {
  const { local } = frontendConfigPaths(frontendDir);
  const text = readText(local);
  if (text == null) throw new Error('local.mjs 不存在');
  const objText = extractObject(text, 'localConfig');
  if (!objText) throw new Error('未找到 localConfig');
  const keyRe = new RegExp('(^|[\\s,{])' + envName + '\\s*:');
  const km = objText.match(keyRe);
  if (!km) throw new Error('未找到环境：' + envName);
  const keyStart = km.index + km[1].length;
  const envObj = extractObject(objText, envName);
  if (!envObj) throw new Error('未找到环境：' + envName);
  const objStart = objText.indexOf(envObj, keyStart);
  let start = objText.lastIndexOf('\n', keyStart);
  if (start < 0) start = keyStart;
  let end = objStart + envObj.length;
  while (objText[end] === ',' || objText[end] === ' ' || objText[end] === '\t') end++;
  const newObj = objText.slice(0, start) + objText.slice(end);
  backupOnce(local, text);
  fs.writeFileSync(local, text.replace(objText, newObj), 'utf8');
  return true;
}

function addBackendProfile(backendDir, name) {
  if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error('名称只能包含字母数字下划线短横线');
  const res = backendResources(backendDir);
  if (!res) throw new Error('未找到后端 resources 目录');
  const target = path.join(res, `application-${name}.yml`);
  if (exists(target)) throw new Error('已存在：application-' + name + '.yml');
  const tmpl = ['application-local.yml', 'application-test.yml', 'application.yml'].find((f) => exists(path.join(res, f)));
  const content = tmpl ? readText(path.join(res, tmpl)) : 'spring:\n  datasource:\n    url: \n    username: \n    password: \n';
  fs.writeFileSync(target, content, 'utf8');
  return `application-${name}.yml`;
}

/* ---------------- 工程内脚本发现（脚本页签） ---------------- */

const SCRIPT_EXT = new Set(['.sh', '.bash', '.zsh', '.command']);
const SCRIPT_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'target', 'coverage', '.next', '.nuxt',
  'out', 'release', '.cache', '.turbo', '.vite', '__pycache__', 'venv', '.venv',
]);

/**
 * 扫描工程内的脚本文件，按所在目录分组。
 * 返回 { ok, root, groups: [{ dir, rel, scripts: [{ name, path, rel, executable }] }] }
 */
function listScripts(dir, maxDepth = 5, maxFiles = 300) {
  if (!dir) return { ok: false, root: '', groups: [] };
  const root = path.resolve(dir);
  const byDir = new Map();
  let count = 0;

  const walk = (d, depth) => {
    if (count >= maxFiles || depth > maxDepth) return;
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (count >= maxFiles) break;
      if (e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (SCRIPT_SKIP_DIRS.has(e.name)) continue;
        walk(full, depth + 1);
      } else if (e.isFile()) {
        if (!SCRIPT_EXT.has(path.extname(e.name).toLowerCase())) continue;
        let executable = false;
        try {
          fs.accessSync(full, fs.constants.X_OK);
          executable = true;
        } catch {
          /* ignore */
        }
        const key = path.dirname(full);
        if (!byDir.has(key)) byDir.set(key, []);
        byDir.get(key).push({ name: e.name, path: full, rel: path.relative(root, full), executable });
        count++;
      }
    }
  };
  walk(root, 0);

  const groups = [...byDir.entries()]
    .map(([dirAbs, scripts]) => ({
      dir: dirAbs,
      rel: path.relative(root, dirAbs) || '.',
      scripts: scripts.sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  return { ok: true, root, groups };
}

module.exports = {
  scanRoots,
  scanRoot,
  scanManifestsUnder,
  detectProject,
  listOpenTargets,
  readFrontendConfig,
  writeServerEnv,
  writeFrontendEnvField,
  addFrontendEnv,
  deleteFrontendEnv,
  listBackendProfiles,
  readBackendProfile,
  writeBackendField,
  addBackendProfile,
  backendResources,
  frontendConfigPaths,
  listScripts,
};
