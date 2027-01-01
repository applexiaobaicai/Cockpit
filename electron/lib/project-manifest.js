const fs = require('fs');
const path = require('path');
const tools = require('./tools');

// 清单型（脚本型）项目：项目根放一份 cockpit.project.json 声明服务与交互型动作。
// 座舱侧只认这份清单格式，不内置任何具体项目的域名 / 端口 / 脚本名。
const MANIFEST_FILE = 'cockpit.project.json';
const DEFAULT_TYPE = 'script';

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function manifestPath(dir) {
  return path.join(dir, MANIFEST_FILE);
}

function hasManifest(dir) {
  return !!dir && exists(manifestPath(dir));
}

function within(base, abs) {
  return abs === base || abs.startsWith(base + path.sep);
}

/**
 * 读取动态端口文件（相对项目根）：内容为纯端口数字（允许首尾空白 / 末尾换行）。
 * 文件不存在、越界、内容非法一律返回 null（调用方按「端口未知」显示）。
 */
function readPortFile(dir, rel) {
  const p = String(rel || '').trim();
  if (!p) return null;
  const base = path.resolve(dir);
  const abs = path.resolve(base, p);
  if (!within(base, abs)) return null;
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
  const line = String(text).trim().split(/\r?\n/)[0].trim();
  if (!/^\d{1,5}$/.test(line)) return null;
  const n = Number(line);
  return n >= 1 && n <= 65535 ? n : null;
}

/**
 * 解析并校验 cockpit.project.json。
 * 返回 { parsed, ok, errors, warnings, file, manifest }：
 * - parsed=false：文件读不到 / 不是合法 JSON / 顶层不是对象，manifest=null（只带可读错误，不抛异常）；
 * - parsed=true：errors 里是字段级问题（对应字段被忽略或整条跳过），manifest 里是能用上的部分。
 */
function parseManifest(dir) {
  const errors = [];
  const warnings = [];
  const file = manifestPath(dir);
  const fail = (msg) => ({ parsed: false, ok: false, errors: [msg], warnings, file, manifest: null });

  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return fail(`读取 ${MANIFEST_FILE} 失败：${(e && e.message) || e}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return fail(`${MANIFEST_FILE} 不是合法 JSON：${(e && e.message) || e}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return fail(`${MANIFEST_FILE} 顶层必须是 JSON 对象`);
  }

  const base = path.resolve(dir);
  const isStr = (v) => typeof v === 'string' && v.trim() !== '';
  // 可选字符串字段：给了就必须是字符串，否则记录错误并当作未提供
  const optStr = (obj, field, at) => {
    const v = obj[field];
    if (v == null) return null;
    if (typeof v !== 'string') {
      errors.push(`${at}.${field} 必须是字符串`);
      return null;
    }
    const s = v.trim();
    return s || null;
  };

  let name = path.basename(base);
  if (data.name != null) {
    if (isStr(data.name)) name = data.name.trim();
    else errors.push('字段 name 必须是非空字符串');
  }
  let type = DEFAULT_TYPE;
  if (data.type != null) {
    if (isStr(data.type)) type = data.type.trim();
    else errors.push('字段 type 必须是非空字符串');
  }
  let needsHosts = false;
  if (data.needsHosts != null) {
    if (typeof data.needsHosts === 'boolean') needsHosts = data.needsHosts;
    else errors.push('字段 needsHosts 必须是布尔值');
  }
  const hint = optStr(data, 'hint', MANIFEST_FILE);

  /* ---------------- services ---------------- */
  const services = [];
  if (data.services == null) {
    errors.push('缺少 services 数组');
  } else if (!Array.isArray(data.services)) {
    errors.push('字段 services 必须是数组');
  } else {
    const seen = new Set();
    data.services.forEach((it, i) => {
      const at = `services[${i}]`;
      if (!it || typeof it !== 'object' || Array.isArray(it)) {
        errors.push(`${at} 必须是对象`);
        return;
      }
      const key = isStr(it.key) ? it.key.trim() : '';
      if (!key) {
        errors.push(`${at}.key 必填（非空字符串）`);
        return;
      }
      if (seen.has(key)) {
        errors.push(`${at}.key 重复：${key}`);
        return;
      }
      seen.add(key);
      const cwd = isStr(it.cwd) ? it.cwd.trim() : '';
      if (!cwd) {
        errors.push(`${at}.cwd 必填（绝对路径）`);
        return;
      }
      if (!path.isAbsolute(cwd)) {
        errors.push(`${at}.cwd 必须是绝对路径：${cwd}`);
        return;
      }
      let port = null;
      if (it.port != null) {
        const n = Number(it.port);
        if (Number.isInteger(n) && n >= 1 && n <= 65535) port = n;
        else errors.push(`${at}.port 必须是 1..65535 的整数`);
      }
      let portFile = null;
      if (it.portFile != null) {
        if (isStr(it.portFile)) {
          const pf = it.portFile.trim();
          if (path.isAbsolute(pf)) errors.push(`${at}.portFile 必须是相对项目根的路径：${pf}`);
          else portFile = pf;
        } else errors.push(`${at}.portFile 必须是字符串`);
      }
      const svc = {
        key,
        name: isStr(it.name) ? it.name.trim() : key,
        kind: isStr(it.kind) ? it.kind.trim() : 'service',
        cwd,
        start: optStr(it, 'start', at),
        stop: optStr(it, 'stop', at),
        status: optStr(it, 'status', at),
        port,
        portFile,
        hint: optStr(it, 'hint', at),
      };
      if (!svc.start && !svc.stop && !svc.status) {
        warnings.push(`${at}（${key}）没有声明 start / stop / status，面板只展示端口与提示`);
      }
      services.push(svc);
    });
  }

  /* ---------------- actions（交互型动作：面板只能在终端打开，不静默执行） ---------------- */
  const actions = [];
  if (data.actions != null) {
    if (!Array.isArray(data.actions)) errors.push('字段 actions 必须是数组');
    else {
      const seen = new Set();
      data.actions.forEach((it, i) => {
        const at = `actions[${i}]`;
        if (!it || typeof it !== 'object' || Array.isArray(it)) {
          errors.push(`${at} 必须是对象`);
          return;
        }
        const command = optStr(it, 'command', at);
        if (!command) {
          errors.push(`${at}.command 必填（在终端里要执行的命令）`);
          return;
        }
        const key = isStr(it.key) ? it.key.trim() : `action-${i + 1}`;
        if (seen.has(key)) {
          errors.push(`${at}.key 重复：${key}`);
          return;
        }
        seen.add(key);
        let cwd = base;
        if (it.cwd != null) {
          if (isStr(it.cwd) && path.isAbsolute(it.cwd.trim())) cwd = it.cwd.trim();
          else {
            errors.push(`${at}.cwd 必须是绝对路径`);
            return;
          }
        }
        actions.push({
          key,
          name: isStr(it.name) ? it.name.trim() : key,
          cwd,
          command,
          hint: optStr(it, 'hint', at),
        });
      });
    }
  }

  return {
    parsed: true,
    ok: errors.length === 0,
    errors,
    warnings,
    file,
    manifest: { name, type, needsHosts, hint, services, actions },
  };
}

/** 把清单里的服务落成面板可用的描述：端口优先取 portFile 实际值，取不到再退回固定 port */
function decorateService(dir, s) {
  const portFilePort = s.portFile ? readPortFile(dir, s.portFile) : null;
  return {
    key: s.key,
    name: s.name,
    kind: s.kind,
    cwd: s.cwd,
    command: s.start || '',
    start: s.start,
    stop: s.stop,
    status: s.status,
    port: portFilePort != null ? portFilePort : s.port,
    portFile: s.portFile,
    portFilePort,
    hint: s.hint,
    manifest: true,
    interactive: false,
  };
}

/**
 * 识别清单型项目（不要求是 git 仓库，也不依赖 package.json / pom.xml）。
 * 清单有问题时也返回项目对象（manifestErrors 带回可读错误），保证项目列表不因单个清单坏掉而崩。
 */
function detectManifestProject(dir) {
  const res = parseManifest(dir);
  const base = path.resolve(dir);
  const m = res.manifest;
  return {
    id: dir,
    name: m ? m.name : path.basename(base),
    dir,
    type: m ? m.type : DEFAULT_TYPE,
    manifest: true,
    manifestFile: res.file,
    manifestErrors: res.errors,
    manifestWarnings: res.warnings,
    needsHosts: m ? m.needsHosts : false,
    hint: m ? m.hint : null,
    manifestServices: m ? m.services.map((s) => decorateService(base, s)) : [],
    manifestActions: m ? m.actions : [],
    frontendDir: null,
    backendDir: null,
    nodeVersion: null,
    packageManager: null,
    scripts: [],
    git: exists(path.join(dir, '.git')),
  };
}

/**
 * 执行清单里某服务的 start / stop / status 命令：在服务声明的 cwd 下通过登录 shell 跑，
 * 跑完重新读一次端口（portFile 可能刚被脚本写入）。
 * 状态约定：status 命令退出码 0 = 运行中，非 0 = 未运行。
 * 只用于清单里的 start / stop / status —— 交互型动作（actions）不经过这里。
 */
async function runServiceAction(dir, key, action) {
  if (!hasManifest(dir)) throw new Error('不是清单型项目（缺少 cockpit.project.json）');
  if (!['start', 'stop', 'status'].includes(action)) throw new Error(`未知操作：${action}`);
  const res = parseManifest(dir);
  if (!res.manifest) throw new Error(res.errors.join('；') || '清单解析失败');
  const raw = res.manifest.services.find((s) => s.key === key);
  if (!raw) throw new Error(`清单里没有服务：${key}`);
  const label = action === 'start' ? '启动' : action === 'stop' ? '停止' : '状态探测';
  const cmd = raw[action];
  if (!cmd) throw new Error(`服务「${raw.name}」未声明${label}命令`);
  if (!exists(raw.cwd)) throw new Error(`工作目录不存在：${raw.cwd}`);
  const r = await tools.runShell(cmd, raw.cwd, action === 'status' ? 30000 : 300000);
  const output = [r.stdout, r.stderr].filter(Boolean).join('\n').trim().slice(-4000);
  const svc = decorateService(path.resolve(dir), raw);
  return {
    action,
    key,
    code: r.code,
    running: action === 'status' ? r.code === 0 : undefined,
    output,
    port: svc.port,
    service: svc,
  };
}

module.exports = {
  MANIFEST_FILE,
  manifestPath,
  hasManifest,
  readPortFile,
  parseManifest,
  detectManifestProject,
  runServiceAction,
};
