const fs = require('fs');
const path = require('path');
const taskTypes = require('./task-types');

/**
 * Skills 机制
 *
 * 存储布局：
 * - 核心 skills：<coreDir>/<id>/SKILL.md（随 Git 版本化，所有工作与任务共享）
 * - 工作私有 skills：<conductorDir>/skills/<id>/SKILL.md（仅当前工作可见）
 *
 * SKILL.md 格式：YAML-ish frontmatter + Markdown 正文
 * ---
 * id: my-skill            # 必须等于目录名，字符集 [a-z0-9-_]
 * name: 技能名称
 * description: 一行描述
 * enabled: true
 * order: 100
 * tags: [a, b]
 * appliesTo: all          # 可选：适用范围（省略/all=全部任务；或逗号分隔 code,design）
 * version/source/priority/appliesToTask/triggers/promotedFrom  # 可选扩展字段，缺省不写出（见 EXT_KEYS）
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
    if ((key === 'tags' || key === 'triggers') && !val) {
      fields[key] = [];
      listKey = key;
      continue;
    }
    if (key === 'tags' || key === 'triggers') {
      fields[key] = parseTagsVal(val);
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
  // appliesTo（可选）：适用范围，'all'（默认）或逗号分隔类型集合（如 code,design）
  const appliesTo = normalizeAppliesTo(fields.appliesto);
  // 扩展字段（可选，落点 #2）：缺省一律不产出键，保证既有 SKILL.md 序列化后零变化
  const ext = pickExtFields(
    {
      version: fields.version,
      source: fields.source,
      priority: fields.priority,
      triggers: fields.triggers,
      appliesToTask: fields.appliestotask,
      promotedFrom: fields.promotedfrom,
    },
    warn
  );
  const content = body.replace(/^\r?\n+/, '').replace(/\s+$/, '');
  return { skill: { id: dirId, name, description, enabled, order, tags, appliesTo, ...ext, content }, warn, hasFm };
}

// appliesTo 归一化：省略 / 空 / all / * → 'all'；否则小写、去重、逗号连接的集合（如 'code,design'）
function normalizeAppliesTo(v) {
  const s = String(v ?? '').trim();
  if (!s) return 'all';
  const parts = s
    .split(/[,，\s]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length || parts.includes('all') || parts.includes('*')) return 'all';
  return [...new Set(parts)].join(',');
}

// 扩展 front-matter 字段白名单（全部可选、缺省不写）：
// version / source / priority / triggers / appliesToTask / promotedFrom
// 注：草案中的 scope 与运行时 scope(core|private) 同名冲突（readSkillsDir/save/toggle 都以 scope 传运行域），
// 按盘点报告 §3② 的「建议改名 appliesToTask」实现，避免保存时把 core/private 写进 front-matter。
const EXT_KEYS = ['version', 'source', 'priority', 'triggers', 'appliesToTask', 'promotedFrom'];

// 归一化扩展字段：只保留有效值，缺省/非法 → 不产出键（非法数字记 warn）
function pickExtFields(obj, warn) {
  const out = {};
  const src = obj && typeof obj === 'object' ? obj : {};
  const num = (key) => {
    const v = src[key];
    if (v === undefined || v === null || String(v).trim() === '') return undefined;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    if (warn) warn.push(`${key} 值非法（${v}），已忽略`);
    return undefined;
  };
  const str = (key) => {
    const v = src[key];
    return v === undefined || v === null ? '' : String(v).replace(/[\r\n]+/g, ' ').trim();
  };
  const version = num('version');
  if (version !== undefined) out.version = version;
  const source = str('source');
  if (source) out.source = source;
  const appliesToTask = str('appliesToTask').toLowerCase();
  if (appliesToTask) out.appliesToTask = appliesToTask;
  const priority = num('priority');
  if (priority !== undefined) out.priority = priority;
  let triggers = [];
  if (Array.isArray(src.triggers)) triggers = src.triggers.map((x) => String(x).trim()).filter(Boolean);
  else if (src.triggers !== undefined) triggers = parseTagsVal(src.triggers);
  if (triggers.length) out.triggers = triggers;
  const promotedFrom = str('promotedFrom');
  if (promotedFrom) out.promotedFrom = promotedFrom;
  return out;
}

function serializeSkill(skill) {
  const tags = Array.isArray(skill.tags) ? skill.tags : [];
  const appliesTo = normalizeAppliesTo(skill.appliesTo);
  const ext = pickExtFields(skill);
  const lines = [
    '---',
    `id: ${skill.id}`,
    `name: ${skill.name}`,
    `description: ${skill.description}`,
    `enabled: ${skill.enabled ? 'true' : 'false'}`,
    `order: ${skill.order}`,
    `tags: [${tags.map((t) => JSON.stringify(String(t))).join(', ')}]`,
  ];
  // 仅在非 'all' 时写出 appliesTo，保持既有 skill 文件内容不变（avoid 无意义改写）
  if (appliesTo !== 'all') lines.push(`appliesTo: ${appliesTo}`);
  // 扩展字段：仅在存在时写出（缺省不写，既有 SKILL.md 内容零变化）
  if (ext.version !== undefined) lines.push(`version: ${ext.version}`);
  if (ext.source) lines.push(`source: ${ext.source}`);
  if (ext.appliesToTask) lines.push(`appliesToTask: ${ext.appliesToTask}`);
  if (ext.priority !== undefined) lines.push(`priority: ${ext.priority}`);
  if (ext.triggers) lines.push(`triggers: [${ext.triggers.map((t) => JSON.stringify(String(t))).join(', ')}]`);
  if (ext.promotedFrom) lines.push(`promotedFrom: ${ext.promotedFrom}`);
  lines.push('---', '', skill.content || '');
  return lines.join('\n');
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

// ===== frontmatter 元数据行级别的就地改写（P1-b / 落点 #4 专用，正文严格字节级保全）=====
// 语义：只改/补 EXT_KEYS 白名单内的 YAML 元数据行（version / promotedFrom 等），
// 闭合 `---` 及其后的全部正文按原字节输出；缺 frontmatter 一律拒绝（不猜、不补结构）。
function splitFrontmatter(text) {
  const src = String(text == null ? '' : text);
  const rest = src.startsWith('\uFEFF') ? src.slice(1) : src;
  const m = /^---[ \t]*(\r?\n)/.exec(rest);
  if (!m) return null;
  const nl = m[1];
  const fmStart = m[0].length;
  const re = /[^\r\n]*(?:\r?\n|$)/g;
  re.lastIndex = fmStart;
  let mm;
  while ((mm = re.exec(rest))) {
    if (mm[0] === '') break;
    const line = mm[0].replace(/\r?\n$/, '');
    if (/^---[ \t]*$/.test(line)) return { fmStart, closeStart: mm.index, fmText: rest.slice(fmStart, mm.index), nl };
    if (!/\r?\n$/.test(mm[0])) break;
  }
  return { error: 'frontmatter 未闭合' };
}

function formatMetaLineValue(key, v) {
  if (key === 'triggers') {
    const list = Array.isArray(v) ? v : String(v == null ? '' : v).split(',').map((x) => x.trim()).filter(Boolean);
    return `[${list.map((t) => JSON.stringify(String(t))).join(', ')}]`;
  }
  return String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
}

/**
 * 只改/补 frontmatter 元数据行，正文原样保留。
 * @param {string} text SKILL.md 原文
 * @param {object} meta 只取 EXT_KEYS 内的键（其它键忽略）；空值 = 不写出
 * @returns {{ok:boolean, changed?:boolean, text?:string, error?:string}}
 */
function applyFrontmatterMeta(text, meta) {
  const parts = splitFrontmatter(text);
  if (!parts) return { ok: false, error: '缺少 YAML frontmatter（拒绝改写）' };
  if (parts.error) return { ok: false, error: parts.error };
  const src = String(text == null ? '' : text);
  const bom = src.startsWith('\uFEFF') ? '\uFEFF' : '';
  const rest = bom ? src.slice(1) : src;
  const nl = parts.nl;
  const rawLines = parts.fmText.length ? parts.fmText.split(/\r?\n/) : [];
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const wanted = {};
  for (const k of EXT_KEYS) {
    if (!meta || meta[k] === undefined || meta[k] === null) continue;
    const val = formatMetaLineValue(k, meta[k]);
    if (val !== '') wanted[k.toLowerCase()] = { key: k, val }; // 空值 = 不写出（沿用「缺省不写」惯例）
  }
  if (!Object.keys(wanted).length) return { ok: true, changed: false, text: src };
  const pending = new Map(Object.entries(wanted));
  const lines = [];
  let changed = false;
  for (const line of rawLines) {
    const m = /^([A-Za-z0-9_-]+)(\s*:\s*)(.*)$/.exec(line);
    const key = m ? m[1].toLowerCase() : '';
    if (m && pending.has(key)) {
      const item = pending.get(key);
      const next = `${m[1]}: ${item.val}`; // 保留原键名大小写，只改值
      if (next !== line) changed = true;
      lines.push(next);
      pending.delete(key);
      continue;
    }
    lines.push(line);
  }
  for (const [k, item] of pending) {
    lines.push(`${item.key}: ${item.val}`); // 新增行用规范键名（与 skills.js serializeSkill 一致）
    changed = true;
  }
  if (!changed) return { ok: true, changed: false, text: src };
  const head = rest.slice(0, parts.fmStart);
  const tail = rest.slice(parts.closeStart); // 闭合 `---` 及其后正文：原字节保留
  const fmText = lines.length ? lines.map((l) => l + nl).join('') : '';
  return { ok: true, changed: true, text: bom + head + fmText + tail };
}

/** 读 frontmatter 的键值（键小写、值未去引号；用于判断 version / promotedFrom 等元数据） */
function readFrontmatterMeta(text) {
  const parts = splitFrontmatter(text);
  if (!parts || parts.error) return {};
  const meta = {};
  for (const line of parts.fmText.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    meta[m[1].toLowerCase()] = m[2].trim();
  }
  return meta;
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

// ===== 任务类型分类器（纯函数，除登记表落盘副作用外无 IO） =====
// appliesTo 语义：'all'（默认，所有任务注入）或逗号分隔类型集合（如 'code,design'）；
// 类型：code=编程/实现类任务，design=设计/架构类任务。
// 判定顺序（固定）：
//   a. 显式覆盖优先：title/prompt 中出现稳定标注
//      `【任务类型：X】`（全/半角冒号均可）或独占一行的 `Task-Type: X` / `appliesTo: X` / `任务类型: X`
//      → 直接采用 X 作为任务类型（code/编程/代码/开发 → code；design/设计/架构 → design；
//        doc/文档/只读/盘点/none/无 → 非编程非设计；all/全部 → code+design）；
//   b. 强正信号：命中编程/设计动作关键词（实现、修复、重构、新增…函数/接口/组件/页面、报错、单测、
//      selftest、脚本、schema、迁移、编译、构建、API、bug、性能、数据结构、架构、模块拆分…）→ 注入；
//   c. 强负信号且无强正信号：只读盘点、调研、核对、报告、总结、文案、翻译、文档整理、存档、提交、推送、
//      回调核对… → 不注入；
//   d. 都不命中（不确定）→ 保守默认：注入（宁多勿漏，避免真编程任务被误杀）。
// 只看 title + prompt 前 TASK_TEXT_LIMIT 字符；大小写不敏感；中英文关键词都覆盖。
const TASK_TEXT_LIMIT = 3000;

const TASK_TYPE_WORDS = {
  code: ['code', 'coding', 'programming', 'develop', '编程', '代码', '开发', '编码'],
  design: ['design', 'architecture', 'arch', '设计', '架构', '方案'],
  all: ['all', '*', '全部', '任意', 'both'],
  none: ['none', 'doc', 'docs', 'document', 'readonly', 'read-only', 'no', '文档', '只读', '盘点', '报告', '总结', '无'],
};

const TASK_POSITIVE_CODE = [
  /实现/, /修复/, /重构/, /重写/, /改写/, /编写/, /编码/, /写代码/, /改代码/, /修改代码/, /落地/,
  /新增.{0,6}(函数|方法|接口|组件|页面|字段|文件|模块|路由|表|类)/i,
  /(加|添加|补充).{0,4}(函数|方法|接口|组件|页面|字段|配置项|路由)/,
  /报错|异常|崩溃|\bbug\b/i,
  /单测|单元测试|selftest|集成测试|回归测试/i,
  /脚本/, /schema|迁移|migrat/i, /编译|构建|打包|\bbuild\b/i,
  /(调用|接入|新增|修改|迁移|联调|实现).{0,6}\bapi\b|\bapi\b.{0,6}(接入|实现|调用|改造)/i,
  /性能(优化|问题|瓶颈|调优)/, /数据结构/, /模块拆分|拆分模块/, /落盘|写入文件|写入磁盘|数据库|落库/,
  /\belectron\b|\bnode\b|typescript|javascript|python|\bsql\b|\bvue\b|\breact\b/i,
];

const TASK_POSITIVE_DESIGN = [
  /架构(设计|调整|重构|改造|方案)/, /(设计|重构).{0,2}(模式|方案|架构)/,
  /(页面|交互|界面|\bui\b|组件|接口|表结构|数据结构|目录结构|系统|模块|方案)设计/i,
  /原型|线框图|布局设计/, /模块拆分|拆分模块/, /重构/,
];

const TASK_NEGATIVE = [
  /只读/, /盘点/, /调研/, /核对/, /报告/, /总结/, /文案/, /翻译/, /文档整理|整理文档/,
  /存档|归档/, /提交|推送|\bpush\b/i, /回调核对/, /梳理/, /清单/, /说明/, /概览|综述/, /验收/,
];

function parseTaskTypesLabel(label) {
  const s = String(label || '').trim().toLowerCase();
  if (!s) return null;
  const types = new Set();
  let sawNone = false;
  for (const [type, words] of Object.entries(TASK_TYPE_WORDS)) {
    if (!words.some((w) => s.includes(w))) continue;
    if (type === 'all') {
      types.add('code');
      types.add('design');
    } else if (type === 'none') sawNone = true;
    else types.add(type);
  }
  if (types.size) return [...types];
  if (sawNone) return [];
  return null; // 标注内容不认识 → 当作没标注，继续走 b/c/d
}

function explicitTaskTypes(text) {
  const m1 = /【\s*任务类型\s*[:：]\s*([^】]{1,40})】/.exec(text);
  if (m1) {
    const r = parseTaskTypesLabel(m1[1]);
    if (r) return r;
  }
  const m2 = /(?:^|\n)\s*(?:task-type|tasktype|appliesto|任务类型)\s*[:：]\s*([^\n]{1,40})/i.exec(text);
  if (m2) {
    const r = parseTaskTypesLabel(m2[1]);
    if (r) return r;
  }
  return null;
}

// 去掉被否定的动作短语（如「不要修改代码」「禁止改动」「无需实现」），避免它们被当成编程正信号
function stripNegatedActions(text) {
  return String(text || '').replace(
    /(不要|不得|禁止|不许|勿|无需|不需要|不必|不)\s*(修改|改动|改|实现|新增|删除|编写|写入|落地|重构|修复|编码)[^\n，。；,.;]{0,16}/g,
    ' ',
  );
}

// 落点 #6：工作级任务类型登记表（<conductorDir>/task-types.json）优先命中。
// 语义安全（选项 b）：只接受 code/design/all/none 子集，出现任何其它登记类型（如 ops）→ 整体回退内置规则，
// 保证登记出来的字符串绝不流入 skillMatchesTask 改变既有 appliesTo 语义。
const REGISTRY_TYPES = new Set(['code', 'design', 'all', 'none']);

function registryTypes(conductorDir, raw) {
  const dir = String(conductorDir || '').trim();
  if (!dir) return null;
  const read = taskTypes.readTaskTypes(dir);
  if (!read.ok) return null;
  const table = read.data.types;
  if (!table || typeof table !== 'object') return null;
  const lower = String(raw || '').toLowerCase();
  const matched = [];
  for (const [type, entry] of Object.entries(table)) {
    if (!entry || typeof entry !== 'object') continue;
    const words = []
      .concat(Array.isArray(entry.zh) ? entry.zh : [], Array.isArray(entry.en) ? entry.en : [])
      .map((w) => String(w).trim().toLowerCase())
      .filter(Boolean);
    if (!words.length) continue;
    if (words.some((w) => lower.includes(w))) matched.push(String(type));
  }
  if (!matched.length) return null; // 无命中 → 与无登记表等价
  if (matched.some((t) => !REGISTRY_TYPES.has(t))) return null; // 子集外 → 回退内置规则
  const types = [];
  for (const t of matched) {
    if (t === 'none') continue;
    if (t === 'all') {
      for (const x of ['code', 'design']) if (!types.includes(x)) types.push(x);
    } else if (!types.includes(t)) types.push(t);
  }
  return { types, reason: 'registry' };
}

// 返回 { types: ['code'|'design'...], reason: 'explicit'|'positive'|'negative'|'registry'|'default-uncertain', uncertain? }
function classifyTaskType(taskContext) {
  const c = taskContext && typeof taskContext === 'object' ? taskContext : {};
  const raw = (String(c.title || '') + '\n' + String(c.prompt || '')).slice(0, TASK_TEXT_LIMIT);
  const registered = registryTypes(c.conductorDir, raw);
  if (registered) return registered;
  const explicit = explicitTaskTypes(raw);
  if (explicit) return { types: explicit, reason: 'explicit' };
  const rawPos = stripNegatedActions(raw);
  const pos = [];
  if (TASK_POSITIVE_CODE.some((re) => re.test(rawPos))) pos.push('code');
  if (TASK_POSITIVE_DESIGN.some((re) => re.test(rawPos))) pos.push('design');
  if (pos.length) return { types: pos, reason: 'positive' };
  if (TASK_NEGATIVE.some((re) => re.test(raw))) return { types: [], reason: 'negative' };
  const uncertain = { types: ['code', 'design'], reason: 'default-uncertain', uncertain: true };
  // 落点 #6：唯一回退终点登记未匹配任务（fire-and-forget：忽略返回值、吞咽一切异常，
  // 绝不改变上面的返回结构；conductorDir 为空 → 直接跳过，不建目录、不写文件）
  try {
    if (c.conductorDir) {
      taskTypes.recordUnmatched({
        conductorDir: c.conductorDir,
        text: raw,
      });
    }
  } catch {
    /* 写盘失败（目录不可写/磁盘异常）→ 静默忽略，不影响分类结果 */
  }
  return uncertain;
}

// 按 applyTo 判断该 skill 是否应注入给此任务（纯函数）
function skillMatchesTask(appliesTo, taskContext) {
  const norm = normalizeAppliesTo(appliesTo);
  if (norm === 'all') return true;
  const set = new Set(norm.split(','));
  const cls = classifyTaskType(taskContext);
  if (cls.uncertain) return true; // d. 不确定 → 保守默认注入
  return cls.types.some((t) => set.has(t));
}

// 技能包打分（落点 #5 P2-b，纯函数）：priority（排序权重，缺省 0）+ triggers 在任务文本/keywords 中的命中条数。
// 结果只用于 renderForPrompt 的 Top-K 选包排序；全 0 分时由既有 cmpSkill 兜底 → 既有 10 个 SKILL.md 注入顺序不变。
// taskContext.keywords 由调用方复用 memory-store 的关键词抽取（dispatch.js 调用点）。
function scoreSkill(skill, taskContext) {
  const s = skill && typeof skill === 'object' ? skill : {};
  const prio = Number(s.priority);
  const score = Number.isFinite(prio) && prio > 0 ? prio : 0;
  const triggers = Array.isArray(s.triggers) ? s.triggers.map((t) => String(t).trim().toLowerCase()).filter(Boolean) : [];
  if (!triggers.length) return score;
  const c = taskContext && typeof taskContext === 'object' ? taskContext : {};
  const kw = Array.isArray(c.keywords) ? c.keywords.map((x) => String(x)) : [];
  const text = [String(c.title || ''), String(c.prompt || ''), kw.join(' ')].join('\n').toLowerCase();
  if (!text.trim()) return score;
  let hits = 0;
  for (const t of new Set(triggers)) if (text.includes(t)) hits += 1;
  return score + hits;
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
      if (!resolver) throw new Error('未配置工作私有 skills 目录');
      const cid = String(conductorId || '');
      if (!validConductorId(cid)) throw new Error('非法的工作 ID：' + cid);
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
      if (!validConductorId(cid)) warn.push('private: 非法的工作 ID');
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
    // appliesTo：控制台表单（SkillsCenter）不带该字段 → 保存时从磁盘旧文件继承，避免静默丢字段；
    // 显式传 'all' 可清空回默认（省略 / 空串 视为未传 → 继承）
    let appliesToRaw = skill.appliesTo;
    if (appliesToRaw === undefined || appliesToRaw === null || appliesToRaw === '') {
      try {
        const prevFile = path.join(dir, oldId && oldId !== id ? oldId : id, SKILL_FILE);
        if (fs.existsSync(prevFile)) {
          const prev = parseSkill(fs.readFileSync(prevFile, 'utf8'), oldId && oldId !== id ? oldId : id);
          if (prev && prev.skill && prev.skill.appliesTo) appliesToRaw = prev.skill.appliesTo;
        }
      } catch {
        /* ignore */
      }
    }
    const appliesTo = normalizeAppliesTo(appliesToRaw);
    // 扩展字段（落点 #2）：SkillsCenter 表单不带这些字段 → 缺省时从磁盘旧文件继承，避免静默丢字段；
    // 显式传空值可清除（key 存在即视为显式）
    const ext = pickExtFields(skill);
    try {
      const prevFile = path.join(dir, oldId && oldId !== id ? oldId : id, SKILL_FILE);
      if (fs.existsSync(prevFile)) {
        const prevExt = pickExtFields(parseSkill(fs.readFileSync(prevFile, 'utf8'), oldId && oldId !== id ? oldId : id).skill);
        for (const k of EXT_KEYS) if (!(k in skill) && prevExt[k] !== undefined) ext[k] = prevExt[k];
      }
    } catch {
      /* ignore */
    }
    const normalized = { id, name, description, enabled, order, tags, appliesTo, ...ext, content };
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
    // 下级任务 + 有 taskContext 时按 appliesTo 过滤（design-patterns 只在编程/设计任务注入）；
    // 不带 taskContext 或非 forSubagent（工作自身 brief / AGENTS.md）保持原样全量注入
    if (forSubagent && opts.taskContext) {
      items = items.filter((s) => skillMatchesTask(s.appliesTo, opts.taskContext));
    }
    if (!items.length) return '';
    // 选包排序（落点 #5 P2-b）：按 scoreSkill 降序挑包，同分退回既有 cmpSkill；
    // 全 0 分（既有 10 个 SKILL.md 无 triggers/priority）→ 结果与 cmpSkill 原序逐条一致。
    // Top-K：仅在显式传 opts.topK（正整数）时截断，缺省不截断（既有注入行为不变）。
    const scored = items.map((s) => ({
      s,
      score: scoreSkill(s, opts.taskContext),
    }));
    scored.sort((a, b) => b.score - a.score || cmpSkill(a.s, b.s));
    const topK = Number(opts.topK);
    const picked = Number.isFinite(topK) && topK > 0 ? scored.slice(0, Math.floor(topK)) : scored;
    items = picked.map((x) => x.s);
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
  // 任务类型分类器（纯函数，供 selftest 与外部复用）
  classifyTaskType,
  skillMatchesTask,
  normalizeAppliesTo,
  // 登记表只读匹配（落点 #6：memory-store.taskTypesOf 复用同一口径，消除两链路不一致）
  registryTypes,
  // 技能包选包打分（落点 #5 P2-b；纯函数）
  scoreSkill,
  // frontmatter 元数据行改写（落点 #4 复用；只改 EXT_KEYS 白名单行，正文零改动）
  EXT_KEYS,
  splitFrontmatter,
  readFrontmatterMeta,
  applyFrontmatterMeta,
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
