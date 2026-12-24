const fs = require('fs');
const path = require('path');

/**
 * Skills 机制
 *
 * 存储布局：
 * - 核心 skills：<coreDir>/<id>/SKILL.md（随 Git 版本化，所有主 Agent 与子 Agent 共享）
 * - 主 Agent 私有 skills：<conductorDir>/skills/<id>/SKILL.md（仅当前主 Agent 可见）
 *
 * SKILL.md 格式：YAML-ish frontmatter + Markdown 正文
 * ---
 * id: my-skill            # 必须等于目录名，字符集 [a-z0-9-_]
 * name: 技能名称
 * description: 一行描述
 * enabled: true
 * order: 100
 * tags: [a, b]
 * ---
 * 正文（注入给模型的内容）
 *
 * 解析容错：frontmatter 缺失时使用默认值；坏文件跳过并记录 warn。
 * 不依赖任何第三方 YAML 库。
 */

const ID_RE = /^[a-z0-9-_]+$/;
const CONDUCTOR_RE = /^[A-Za-z0-9_.-]+$/;
const SKILL_FILE = 'SKILL.md';
const DEFAULT_ORDER = 100;
// 注入上限：单个 skill 正文最多 4000 字符；全部 skill 合计最多 16000 字符
const MAX_SKILL_BODY_CHARS = 4000;
const MAX_PROMPT_CHARS = 16000;

function validId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

function validConductorId(id) {
  return typeof id === 'string' && CONDUCTOR_RE.test(id) && id !== '.' && id !== '..';
}

function parseBool(v) {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return null;
}

function unquote(v) {
  let s = String(v ?? '').trim();
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    s = s.slice(1, -1);
    if (s.includes('\\')) s = s.replace(/\\(["\\])/g, '$1');
  }
  return s;
}

function parseTagsVal(v) {
  const s = String(v ?? '').trim();
  if (!s) return [];
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1);
    const parts = [];
    let cur = '';
    let quote = '';
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote) {
        if (ch === quote) quote = '';
        else cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ',') {
        parts.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    parts.push(cur);
    return parts.map((x) => x.trim()).filter(Boolean);
  }
  return s.split(',').map((x) => unquote(x)).filter(Boolean);
}

function parseSkill(raw, dirId) {
  const warn = [];
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  let fmText = '';
  let body = text;
  let hasFm = false;
  if (/^---[ \t]*\r?\n/.test(text)) {
    const lines = text.split(/\r?\n/);
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
      if (/^---[ \t]*$/.test(lines[i])) {
        end = i;
        break;
      }
    }
    if (end < 0) return { error: 'frontmatter 未闭合', warn };
    hasFm = true;
    fmText = lines.slice(1, end).join('\n');
    body = lines.slice(end + 1).join('\n');
  }
  const fields = {};
  let listKey = null;
  for (const line of fmText.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const lm = /^\s*-\s*(.*)$/.exec(line);
    if (lm) {
      if (listKey) {
        const item = unquote(lm[1]);
        if (item) {
          if (!Array.isArray(fields[listKey])) fields[listKey] = [];
          fields[listKey].push(item);
        }
      }
      continue;
    }
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) {
      listKey = null;
      continue;
    }
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'tags' && !val) {
      fields.tags = [];
      listKey = 'tags';
      continue;
    }
    if (key === 'tags') {
      fields.tags = parseTagsVal(val);
      listKey = null;
      continue;
    }
    listKey = null;
    fields[key] = unquote(val);
  }
  if (fields.id && fields.id !== dirId) {
    warn.push(`frontmatter id(${fields.id}) 与目录名 ${dirId} 不一致，已以目录名为准`);
  }
  const name = String(fields.name || dirId).replace(/\s+/g, ' ').trim() || dirId;
  const description = String(fields.description || '').replace(/[\r\n]+/g, ' ').trim();
  let enabled = true;
  if (fields.enabled !== undefined && fields.enabled !== '') {
    const b = parseBool(fields.enabled);
    if (b === null) warn.push(`enabled 值非法（${fields.enabled}），已按 true 处理`);
    else enabled = b;
  }
  let order = DEFAULT_ORDER;
  if (fields.order !== undefined && fields.order !== '') {
    const num = Number(fields.order);
    if (Number.isFinite(num)) order = num;
    else warn.push(`order 值非法（${fields.order}），已按 ${DEFAULT_ORDER} 处理`);
  }
  let tags = [];
  if (Array.isArray(fields.tags)) tags = fields.tags.map((x) => String(x).trim()).filter(Boolean);
  else if (fields.tags !== undefined) tags = parseTagsVal(fields.tags);
  const content = body.replace(/^\r?\n+/, '').replace(/\s+$/, '');
  return { skill: { id: dirId, name, description, enabled, order, tags, content }, warn, hasFm };
}

function serializeSkill(skill) {
  const tags = Array.isArray(skill.tags) ? skill.tags : [];
  return [
    '---',
    `id: ${skill.id}`,
    `name: ${skill.name}`,
    `description: ${skill.description}`,
    `enabled: ${skill.enabled ? 'true' : 'false'}`,
    `order: ${skill.order}`,
    `tags: [${tags.map((t) => JSON.stringify(String(t))).join(', ')}]`,
    '---',
    '',
    skill.content || '',
  ].join('\n');
}

function cmpSkill(a, b) {
  const d = Number(a.order) - Number(b.order);
  if (d !== 0) return d;
  return String(a.name).localeCompare(String(b.name));
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function readSkillsDir(dir, scope, out, warn) {
  let ents = [];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e && e.code !== 'ENOENT') warn.push(`${scope}: 读取目录失败：${e.message || e}`);
    return;
  }
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const id = ent.name;
    if (!validId(id)) {
      warn.push(`${scope}: 跳过非法目录名 ${id}（只允许 a-z0-9-_）`);
      continue;
    }
    const file = path.join(dir, id, SKILL_FILE);
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      warn.push(`${scope}:${id} 缺少或无法读取 ${SKILL_FILE}`);
      continue;
    }
    try {
      const parsed = parseSkill(raw, id);
      if (parsed.error) {
        warn.push(`${scope}:${id} ${parsed.error}`);
        continue;
      }
      for (const w of parsed.warn || []) warn.push(`${scope}:${id} ${w}`);
      out.push({ ...parsed.skill, scope });
    } catch (e) {
      warn.push(`${scope}:${id} 解析失败：${String((e && e.message) || e)}`);
    }
  }
}

function createSkills(options = {}) {
  const coreRoot = options.coreDir || '';
  const resolver =
    typeof options.conductorSkillsDir === 'function'
      ? options.conductorSkillsDir
      : options.conductorSkillsDir
        ? (cid) => path.join(options.conductorSkillsDir, String(cid))
        : null;
  const send = typeof options.send === 'function' ? options.send : null;
  const onCoreChange = typeof options.onCoreChange === 'function' ? options.onCoreChange : null;

  if (coreRoot) {
    try {
      fs.mkdirSync(coreRoot, { recursive: true });
    } catch {
      /* ignore */
    }
  }

  function dirFor(scope, conductorId) {
    if (scope === 'core') {
      if (!coreRoot) throw new Error('未配置核心 skills 目录');
      return coreRoot;
    }
    if (scope === 'private') {
      if (!resolver) throw new Error('未配置主 Agent 私有 skills 目录');
      const cid = String(conductorId || '');
      if (!validConductorId(cid)) throw new Error('非法的主 Agent ID：' + cid);
      return resolver(cid);
    }
    throw new Error('未知 scope：' + String(scope));
  }

  function list(conductorId) {
    const warn = [];
    const core = [];
    const priv = [];
    if (coreRoot) readSkillsDir(coreRoot, 'core', core, warn);
    else warn.push('core: 未配置核心 skills 目录');
    const cid = conductorId !== undefined && conductorId !== null ? String(conductorId).trim() : '';
    if (cid) {
      if (!validConductorId(cid)) warn.push('private: 非法的主 Agent ID');
      else if (resolver) readSkillsDir(resolver(cid), 'private', priv, warn);
    }
    core.sort(cmpSkill);
    priv.sort(cmpSkill);
    return { core, private: priv, warn };
  }

  function get(scope, conductorId, id) {
    try {
      if (!validId(String(id || ''))) return null;
      const dir = dirFor(scope, conductorId);
      const file = path.join(dir, String(id), SKILL_FILE);
      let raw;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch {
        return null;
      }
      const parsed = parseSkill(raw, String(id));
      if (parsed.error) return null;
      return { ...parsed.skill, scope };
    } catch {
      return null;
    }
  }

  function emitUpdate(scope, conductorId, action) {
    const cid = scope === 'private' ? String(conductorId) : '';
    if (send) {
      try {
        send('skills:update', { scope, conductorId: cid || null, action, list: list(cid) });
      } catch {
        /* ignore */
      }
    }
    if (scope === 'core' && onCoreChange) {
      try {
        const r = onCoreChange();
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch {
        /* ignore */
      }
    }
  }

  function save(payload = {}) {
    const scope = payload.scope;
    const conductorId = payload.conductorId;
    const skill = payload.skill && typeof payload.skill === 'object' ? payload.skill : payload;
    const dir = dirFor(scope, conductorId);
    const id = String(skill.id || '').trim();
    if (!validId(id)) throw new Error(`非法 skill id：${id || '(空)'}（只允许 a-z0-9-_）`);
    const oldId = payload.oldId !== undefined ? String(payload.oldId || '').trim() : skill.oldId !== undefined ? String(skill.oldId || '').trim() : '';
    if (oldId && oldId !== id) {
      if (!validId(oldId)) throw new Error(`非法旧 skill id：${oldId}`);
      const oldDir = path.join(dir, oldId);
      if (!fs.existsSync(path.join(oldDir, SKILL_FILE))) throw new Error(`要改名的源 skill 不存在：${oldId}`);
      const targetDir = path.join(dir, id);
      if (fs.existsSync(targetDir)) throw new Error(`目标 skill 已存在，禁止覆盖：${id}`);
    }
    const name = String(skill.name ?? id).replace(/[\r\n]+/g, ' ').trim() || id;
    const description = String(skill.description ?? '').replace(/[\r\n]+/g, ' ').trim();
    let enabled = true;
    if (skill.enabled !== undefined) {
      const b = parseBool(skill.enabled);
      enabled = b === null ? true : b;
    }
    let order = Number(skill.order);
    if (skill.order === undefined || skill.order === null || skill.order === '' || !Number.isFinite(order)) order = DEFAULT_ORDER;
    let tags = [];
    if (Array.isArray(skill.tags)) tags = skill.tags.map((x) => String(x).trim()).filter(Boolean);
    else if (typeof skill.tags === 'string') tags = parseTagsVal(skill.tags);
    const content = String(skill.content ?? '');
    const normalized = { id, name, description, enabled, order, tags, content };
    atomicWrite(path.join(dir, id, SKILL_FILE), serializeSkill(normalized));
    if (oldId && oldId !== id) {
      try {
        fs.rmSync(path.join(dir, oldId), { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    emitUpdate(scope, conductorId, oldId && oldId !== id ? 'rename' : 'save');
    return { ...normalized, scope };
  }

  function toggle(scope, conductorId, id, enabled) {
    const dir = dirFor(scope, conductorId);
    const sid = String(id || '');
    if (!validId(sid)) throw new Error(`非法 skill id：${sid || '(空)'}`);
    const file = path.join(dir, sid, SKILL_FILE);
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      throw new Error('skill 不存在：' + sid);
    }
    const parsed = parseSkill(raw, sid);
    if (parsed.error) throw new Error(`${sid} ${parsed.error}`);
    let next;
    if (enabled === undefined) next = !parsed.skill.enabled;
    else {
      const b = parseBool(enabled);
      next = b === null ? !!enabled : b;
    }
    const normalized = { ...parsed.skill, id: sid, enabled: next };
    atomicWrite(file, serializeSkill(normalized));
    emitUpdate(scope, conductorId, 'toggle');
    return { ...normalized, scope };
  }

  function remove(scope, conductorId, id) {
    const dir = dirFor(scope, conductorId);
    const sid = String(id || '');
    if (!validId(sid)) throw new Error(`非法 skill id：${sid || '(空)'}`);
    const target = path.join(dir, sid);
    if (!fs.existsSync(target)) throw new Error('skill 不存在：' + sid);
    fs.rmSync(target, { recursive: true, force: true });
    const cid = scope === 'private' ? String(conductorId) : null;
    emitUpdate(scope, conductorId, 'remove');
    return { ok: true, scope, conductorId: cid, id: sid };
  }

  function renderForPrompt(conductorId, opts = {}) {
    const forSubagent = !!opts.forSubagent;
    const warn = [];
    let items = [];
    if (coreRoot) readSkillsDir(coreRoot, 'core', items, warn);
    if (!forSubagent && resolver) {
      const cid = String(conductorId || '').trim();
      if (validConductorId(cid)) {
        const priv = [];
        readSkillsDir(resolver(cid), 'private', priv, warn);
        items = items.concat(priv);
      }
    }
    items = items.filter((s) => s && s.enabled).sort(cmpSkill);
    if (!items.length) return '';
    const parts = [];
    let total = 0;
    let omitted = 0;
    for (const s of items) {
      let content = String(s.content || '');
      let truncated = false;
      if (content.length > MAX_SKILL_BODY_CHARS) {
        content = content.slice(0, MAX_SKILL_BODY_CHARS);
        truncated = true;
      }
      const lines = [`### skill: ${s.name} (${s.id})`];
      if (s.description) lines.push(s.description);
      if (content) lines.push(content);
      if (truncated) lines.push(`…（${s.id} 正文已截断，仅保留前 ${MAX_SKILL_BODY_CHARS} 字符）`);
      const section = lines.join('\n');
      const add = parts.length ? 2 + section.length : section.length;
      if (total + add > MAX_PROMPT_CHARS) {
        omitted++;
        continue;
      }
      parts.push(section);
      total += add;
    }
    if (!parts.length) return '';
    let out = parts.join('\n\n');
    if (omitted > 0) out += `\n\n（另有 ${omitted} 个 skill 因总长度超过 ${MAX_PROMPT_CHARS} 字符上限未注入）`;
    return out;
  }

  return { list, get, save, toggle, remove, renderForPrompt, dirFor };
}

let instance = null;

function init(opts = {}) {
  instance = createSkills(opts);
  if (opts && opts.coreDir) {
    try {
      fs.mkdirSync(opts.coreDir, { recursive: true });
    } catch {
      /* ignore */
    }
  }
  return instance;
}

function current() {
  return instance;
}

module.exports = {
  createSkills,
  init,
  current,
  MAX_SKILL_BODY_CHARS,
  MAX_PROMPT_CHARS,
  list: (conductorId) => (instance ? instance.list(conductorId) : { core: [], private: [], warn: ['skills 尚未初始化'] }),
  get: (scope, conductorId, id) => (instance ? instance.get(scope, conductorId, id) : null),
  save: (payload) => {
    if (!instance) throw new Error('skills 尚未初始化');
    return instance.save(payload);
  },
  toggle: (scope, conductorId, id, enabled) => {
    if (!instance) throw new Error('skills 尚未初始化');
    return instance.toggle(scope, conductorId, id, enabled);
  },
  remove: (scope, conductorId, id) => {
    if (!instance) throw new Error('skills 尚未初始化');
    return instance.remove(scope, conductorId, id);
  },
  renderForPrompt: (conductorId, opts) => (instance ? instance.renderForPrompt(conductorId, opts) : ''),
};
