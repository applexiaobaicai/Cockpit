'use strict';
/**
 * Cockpit 记忆碎片存储层（计划：docs/cockpit-memory-fragmentation-plan.md §2 / §3.1 / §3.2）
 * 纯 Node（CommonJS），不 require electron；只做“存储层 + 纯函数”，不做编排集成（orchestrator 由 T2/T3 接入）。
 *
 * 落盘路径（严格按文档 §2.1）：
 *   <conductorDir>/memory/index.json          索引 schema:3 {byTaskId, byParent, byProject, byKeyword, byEntity, byType, byFile, byError}
 *   <conductorDir>/memory/fragments/frag_<runId>.json   任务记忆碎片（schema:2）
 *   <conductorDir>/memory/hits.jsonl          检索/激活/强调 审计（每行一条 JSON）
 *   <conductorDir>/memory.json                长期记忆（T2 负责读写；本模块 consolidate() 只做纯融合计算，不写该文件）
 *   <conductorDir>/library/                   记忆图书馆（落点 #7：hitCount>10 晋升，见 electron/lib/library.js）
 * 所有写入均为原子写（写 *.tmp 再 fs.renameSync）；单文件损坏跳过并计数，不抛异常。
 *
 * 导出清单：
 *   class MemoryStore
 *     new MemoryStore(conductorDir, conductorId, opts)
 *     init() / load() / rebuildIndex() / persistIndex()
 *     createTaskFragment(run, { prompt, title, project, parentFragmentId, contextSlice })
 *     getFragmentByTaskId(taskId) / getFragmentById(id)
 *     updateFragmentResult(taskId, patch)
 *     linkFragments(fromId, toId, relation, weight)
 *     retrieveCues(cues, { limit, minScore, turnId })
 *     activate(ids, { cue, turnId, reason })
 *     markEmphasis(target, { text, source, factId })
 *     buildActivationBlock(activated, { budgetChars })
 *     decayAndNormalize(now)
 *     evictByBudget(entries, budgetChars)
 *     consolidate(memoryEntries, { now })
 *     stats() / debugDump()
 *   纯函数： levelFactor(level) / halfLife(level) / rawWeight(memory, now, ctx)
 *           normalizeWeights(items) / recencyDecay(ageTurnsOrHours, level, opts) / cueMatchScore(fragment, cue)
 *   常量：   SCHEMA / LEVEL_FACTORS / HALF_LIFE / DEFAULT_OPTS
 */
const fs = require('fs');
const path = require('path');
const library = require('./library');
const taskTypes = require('./task-types');

const SCHEMA = 2;          // 碎片 schema（保持 2，旧碎片兼容）
const INDEX_SCHEMA = 3;    // index.json schema（#8：2→3）
const BYTYPE_REBUILD_BACKOFF_MS = 5000; // byType 重建失败后的退避窗口（同签名窗口内不重试）

// L1..L5 等级系数（文档 §3.2）
const LEVEL_FACTORS = [1, 1.7, 2.9, 5.0, 8.5];
// L1..L5 半衰期（文档：按回合或按小时统一，数值相同；本实现 ms 时间戳按小时，显式回合数按回合）
const HALF_LIFE = [6, 12, 24, 48, 96];

// 默认参数（全部照文档 §3.2 / §3.3 / §11 取值，可由 opts 覆盖）
const DEFAULT_OPTS = {
  alpha: 0.6,            // hits 项 ln(1+hits) 系数
  beta: 0.5,             // emphasis 系数
  gamma: 0.3,            // linkStrength 系数
  linkMatchFactor: 0.2,  // cueScore 中共现 link 加成
  minLevel: 1,
  maxLevel: 5,
  baseWeight: 1,
  topK: 3,               // retrieveCues Top-K
  minScore: 0.8,         // retrieveCues 阈值
  maxActivations: 3,     // 激活块最多碎片数
  budgetChars: 6000,     // 激活块预算
  hitLevelThresholds: [2, 5, 10], // 命中升级阈值
  dormantDecay: 0.25,    // 衰减因子低于此值 → status=dormant
  archivedDecay: 0.05,   // 更低 → archived
  lruSize: 64,
  hitDebounceMs: 200,
  defaultLinkWeight: 0.5,
  coactivationBoost: 0.1,
  maxLinkWeight: 1.0,
  // 命中评分 match_i（文档 §3.3）
  matchWeights: { runId: 3.0, project: 2.0, keyword: 1.5, content: 1.0 },
};

const INDEX_KEYS = ['byTaskId', 'byParent', 'byProject', 'byKeyword', 'byEntity', 'byType', 'byFile', 'byError'];

function clamp(n, lo, hi) { n = Number(n); if (!Number.isFinite(n)) n = lo; return Math.min(hi, Math.max(lo, n)); }
function round(n, dp) { const p = Math.pow(10, dp == null ? 6 : dp); return Math.round(Number(n) * p) / p; }
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : (d || 0); }
function clampLevel(level, maxLevel) { return clamp(Math.round(num(level, 1)), 1, maxLevel || 5); }

/** f(level)：L1..L5 = [1, 1.7, 2.9, 5.0, 8.5]（越界自动收敛到 [1,5]） */
function levelFactor(level) {
  const lv = clampLevel(level, 5);
  return LEVEL_FACTORS[lv - 1];
}

/** 半衰期：L1..L5 = [6, 12, 24, 48, 96]（回合或小时） */
function halfLife(level) {
  const lv = clampLevel(level, 5);
  return HALF_LIFE[lv - 1];
}

/**
 * 时间衰减 r(age, level) = 0.5 ^ (age / halfLife(level))
 * opts.unit: 'hours' | 'ms'（毫秒，内部折算为小时）| 默认按回合数
 */
function recencyDecay(age, level, opts) {
  const o = opts || {};
  let a = Math.max(0, num(age, 0));
  if (o.unit === 'ms') a = a / 3600000;
  else if (o.unit === 'hours') { /* 已是小时 */ }
  const hl = halfLife(level);
  return round(Math.pow(0.5, a / hl), 6);
}

/** 碎片/条目的 linkStrength：links[] 中最大 weight，收敛到 [0,1] */
function linkStrengthOf(m) {
  const links = Array.isArray(m && m.links) ? m.links : [];
  let max = 0;
  for (const l of links) {
    const w = num(l && (l.weight != null ? l.weight : l.strength), 0);
    if (w > max) max = w;
  }
  return clamp(max, 0, 1);
}

/**
 * rawWeight(memory, now, ctx)
 * raw = base × f(level) × (1 + α·ln(1+hits)) × (1 + β·emphasis) × r(age, level) × (1 + γ·linkStrength)
 * memory 可为碎片 stats、事实或长期记忆条目；ctx 可传 { ageTurns | ageHours, linkStrength, base, alpha, beta, gamma }
 */
function rawWeight(memory, now, ctx) {
  const m = memory || {};
  const st = m.stats || {};
  const c = ctx || {};
  const level = clampLevel(m.level != null ? m.level : (st.level != null ? st.level : 1), 5);
  const hits = num(m.hits != null ? m.hits : (m.hitCount != null ? m.hitCount : st.hitCount), 0);
  const emphasis = num(m.emphasisCount != null ? m.emphasisCount : st.emphasisCount, 0);
  const base = num(m.base != null ? m.base : c.base, DEFAULT_OPTS.baseWeight);
  const alpha = num(c.alpha, DEFAULT_OPTS.alpha);
  const beta = num(c.beta, DEFAULT_OPTS.beta);
  const gamma = num(c.gamma, DEFAULT_OPTS.gamma);
  let age, unit;
  if (c.ageTurns != null) { age = num(c.ageTurns, 0); unit = 'turns'; }
  else if (c.ageHours != null) { age = num(c.ageHours, 0); unit = 'hours'; }
  else {
    const nowMs = num(now, Date.now());
    const ts = num(st.lastHitAt != null ? st.lastHitAt : (st.updatedAt != null ? st.updatedAt : (st.createdAt != null ? st.createdAt : (m.lastHitAt != null ? m.lastHitAt : (m.updatedAt != null ? m.updatedAt : m.createdAt)))), nowMs);
    age = Math.max(0, (nowMs - ts) / 3600000);
    unit = 'hours';
  }
  const linkStrength = clamp(c.linkStrength != null ? num(c.linkStrength, 0) : linkStrengthOf(m), 0, 1);
  const decay = recencyDecay(age, level, { unit });
  const w = base * levelFactor(level) * (1 + alpha * Math.log(1 + Math.max(0, hits))) * (1 + beta * Math.max(0, emphasis)) * decay * (1 + gamma * linkStrength);
  return round(w, 6);
}

/**
 * normalizeWeights(items) -> p_i[]
 * items 可为 number[] 或对象数组（取 rawWeight / raw / weight）；p_i = raw_i / Σraw_j。
 * 全 0 或负 → 均匀分布；确定性修正最后一项，使 Σp = 1（浮点误差内）。
 */
function normalizeWeights(items) {
  const arr = Array.isArray(items) ? items : [];
  const n = arr.length;
  if (!n) return [];
  const raws = arr.map((it) => {
    if (typeof it === 'number') return it > 0 ? it : 0;
    if (!it || typeof it !== 'object') return 0;
    const v = it.rawWeight != null ? it.rawWeight : (it.raw != null ? it.raw : it.weight);
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? x : 0;
  });
  const sum = raws.reduce((a, b) => a + b, 0);
  if (sum <= 0) {
    const units = raws.map(() => round(1 / n, 6));
    const acc0 = units.slice(0, n - 1).reduce((a, b) => a + b, 0);
    const last0 = round(1 - acc0, 6);
    return units.slice(0, n - 1).concat([last0 < 0 ? 0 : last0]);
  }
  const ps = [];
  let acc = 0;
  for (let i = 0; i < n - 1; i++) { const p = round(raws[i] / sum, 6); ps.push(p); acc += p; }
  const last = round(1 - acc, 6);
  ps.push(last < 0 ? 0 : last);
  return ps;
}

// ---------------- 内部工具（非导出） ----------------

/** 原子写：写 <file>.tmp-<pid>-<rand> 再 renameSync */
function atomicWrite(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function emptyIndex() {
  return { schema: INDEX_SCHEMA, byTaskId: {}, byParent: {}, byProject: {}, byKeyword: {}, byEntity: {}, byType: {}, byFile: {}, byError: {} };
}

/** 校验 index.json 是否满足当前 INDEX_SCHEMA(=3) 及全部 INDEX_KEYS；旧 schema(≤2) 或缺键返回 false，由 load() 自动触发 rebuildIndex() 重建为 schema 3，读查询期则退回 scan，不抛错 */
function isValidIndex(idx) {
  if (!idx || typeof idx !== 'object') return false;
  if (idx.schema !== INDEX_SCHEMA) return false;
  for (const k of INDEX_KEYS) {
    const v = idx[k];
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  }
  return true;
}

function normalizeIndex(idx) {
  const out = emptyIndex();
  for (const k of INDEX_KEYS) {
    const src = (idx && idx[k]) || {};
    for (const key of Object.keys(src)) out[k][key] = src[key];
  }
  return out;
}

function uniq(arr) { return Array.from(new Set(arr.filter((x) => typeof x === 'string' && x.trim()).map((s) => s.trim()))); }

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'todo', 'http', 'https', 'com', 'www']);

/** 关键词抽取：中文 2-6 字片段 + 英文/标识符词；确定性、无模型 */
function extractKeywords(text, extra) {
  const src = String(text || '');
  const out = [];
  const en = src.match(/[A-Za-z_][A-Za-z0-9_.\-/]{2,}/g) || [];
  for (const w of en) {
    const low = w.toLowerCase();
    if (low.length < 3 || STOP_WORDS.has(low)) continue;
    out.push(w);
  }
  const zh = src.match(/[\u4e00-\u9fa5]{2,6}/g) || [];
  for (const w of zh) out.push(w);
  return uniq(out.concat(extra || [])).slice(0, 24);
}

/** 错误签名（#8）：归一化 error 首行/栈顶帧 → 稳定可索引串；无输入返回 '' */
function normalizeErrorText(line) {
  return String(line || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\[error\]\s*/i, '')
    .replace(/[A-Za-z]:\\[^\s():]+|\/[^\s():]+/g, (m) => { const p = m.split(/[\\/]/).filter(Boolean); return p.length ? p[p.length - 1] : m; })
    .replace(/run_[A-Za-z0-9_]+/g, 'run_#')
    .replace(/ses_[A-Za-z0-9_]+/g, 'ses_#')
    .replace(/frag_[A-Za-z0-9_]+/g, 'frag_#')
    .replace(/0x[0-9a-fA-F]+/g, '#')
    .replace(/\b\d+(?:\.\d+)?\b/g, '#')
    .trim();
}

function errorSignature(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return '';
  const msg = lines.find((l) => !/^at\s/.test(l)) || lines[0];
  const frame = lines.find((l) => /^at\s/.test(l)) || '';
  const a = normalizeErrorText(msg);
  if (!a) return '';
  const b = frame ? normalizeErrorText(frame) : '';
  return (b ? `${a} @ ${b}` : a).slice(0, 160);
}

function looksLikeErrorLine(line) {
  return /^\[error\]\s*\S/i.test(line)
    || /^(?:Uncaught\s+)?[A-Z][A-Za-z0-9_$.]*(?:Error|Exception)\b/.test(line)
    || /(?:^|[\s:])[A-Z][A-Za-z0-9_$.]*(?:Error|Exception)\s*:/.test(line);
}

function extractErrorSignatures(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length && out.length < 8; i++) {
    const L = lines[i].trim();
    if (!L || !looksLikeErrorLine(L)) continue;
    let block = L;
    for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
      const N = lines[j].trim();
      if (!N) break;
      if (/^at\s/.test(N)) { block += `\n${N}`; break; }
      break;
    }
    const sig = errorSignature(block);
    if (sig && !out.includes(sig)) out.push(sig);
  }
  return out;
}

/** 实体抽取：runId / 文件路径 / 符号 / 会话ID / 错误签名 */
function extractEntities(text, runId) {
  const src = String(text || '');
  const runIds = uniq([].concat(runId || [], src.match(/run_[A-Za-z0-9_]+/g) || []));
  const files = uniq(src.match(/[\w./@\-]+\.(?:js|jsx|ts|tsx|vue|json|md|css|scss|html|yml|yaml|py|go|java|rs|sql)\b/g) || []).slice(0, 24);
  const symbols = uniq(src.match(/\b[A-Z][A-Za-z0-9]{3,}(?:[A-Z][A-Za-z0-9]+)*\b/g) || []).slice(0, 24);
  const sessions = uniq(src.match(/ses_[A-Za-z0-9_]+/g) || []);
  const errors = extractErrorSignatures(src);
  return { runIds, files, symbols, sessions, errors };
}

function taskTypesOf(frag, conductorDir) {
  try {
    const { classifyTaskType, registryTypes } = require('./skills');
    const title = (frag && frag.title) || '';
    const summary = (frag && frag.summary) || '';
    // 落点 #6：登记表优先，口径一致到登记表规则层（复用同一个 registryTypes：子集校验 + 未命中/读表异常返回 null）；
    // 文本窗口仍受 summary 400 字限制（frag.summary 由 prompt.slice(0,400) 而来），
    // 极端情况（登记词只出现在 prompt 第 400 字之后）仍可能与 renderForPrompt 不一致。
    // 只读：不经 classifyTaskType（它会在 default-uncertain 时 recordUnmatched 写盘），故此处直接读登记表。
    try {
      const reg = registryTypes(conductorDir, `${title}\n${summary}`);
      if (reg && Array.isArray(reg.types)) return reg.types;
    } catch { /* 读表异常 → 回退内置启发式 */ }
    const cls = classifyTaskType({ title, prompt: summary });
    return Array.isArray(cls && cls.types) ? cls.types : [];
  } catch { return []; }
}

function errorKeysOf(frag) {
  const ent = (frag && frag.entities) || {};
  const base = Array.isArray(ent.errors) ? ent.errors.slice() : [];
  if (frag && frag.error) {
    const sig = errorSignature(frag.error);
    if (sig) base.push(sig);
  }
  const out = [];
  for (const s of base) {
    if (!s) continue;
    out.push(s);
    const at = s.indexOf(' @ ');
    if (at > 0) out.push(s.slice(0, at));
  }
  return uniq(out);
}

/** 从 prompt/contextSlice 确定性抽取事实（约束/目标/决策/未决） */
function extractFacts(text, contextSlice, now) {
  const facts = [];
  const lines = String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  let idx = 0;
  const push = (kind, level, body) => {
    idx += 1;
    facts.push({ id: `fact_${idx}`, kind, text: body.slice(0, 400), source: { msgStart: null, msgEnd: null }, level, emphasisCount: 0, hits: 0, lastHitAt: null, createdAt: now, updatedAt: now });
  };
  for (const line of lines) {
    if (facts.length >= 24) break;
    if (/铁律|不可违反|最高优先级/.test(line)) push('constraint', 5, line);
    else if (/只允许|不要|禁止|必须|不允许|不得|only |do not|never |must /i.test(line)) push('constraint', 3, line);
    else if (/验收|验收标准|标准|acceptance/i.test(line)) push('goal', 3, line);
    else if (/目标|范围|task|任务[:：]/i.test(line)) push('goal', 2, line);
    else if (/决定|决策|采用|使用|decided|use /i.test(line)) push('decision', 3, line);
    else if (/待确认|未决|TODO|open question|待补/i.test(line)) push('open_question', 2, line);
  }
  if (!facts.filter((f) => f.kind === 'goal').length) push('goal', 2, String(text || '').trim().slice(0, 200) || '（无 prompt 摘要）');
  const cs = contextSlice && Array.isArray(contextSlice.facts) ? contextSlice.facts : [];
  for (const f of cs) {
    if (facts.length >= 32) break;
    if (f && f.text) push(f.kind || 'result', clampLevel(f.level, 5), String(f.text));
  }
  if (contextSlice && contextSlice.result && facts.length < 32) push('result', 2, String(contextSlice.result).slice(0, 300));
  return facts;
}

/** 单条 cue 对碎片的 match_i（文档 §3.3）：runId 3.0 / project 2.0 / 标题关键词 1.5 / 内容重叠 1.0 */
function cueMatchScore(fragment, cue, matchWeights) {
  const mw = matchWeights || DEFAULT_OPTS.matchWeights;
  const f = fragment || {};
  const raw = typeof cue === 'string' ? cue : (cue && (cue.cue != null ? cue.cue : cue.text)) || '';
  const q = String(raw).trim();
  if (!q) return 0;
  const ql = q.toLowerCase();
  const taskIds = [f.taskId, f.id, (f.entities && f.entities.runIds) || []].flat().filter(Boolean).map((s) => String(s).toLowerCase());
  if (taskIds.includes(ql) || (f.id && String(f.id).toLowerCase() === ql)) return mw.runId;
  const project = String(f.project || '').toLowerCase();
  if (project && (project === ql || project.startsWith(ql) || ql.startsWith(project))) return mw.project;
  const title = String(f.title || '').toLowerCase();
  const kws = (Array.isArray(f.keywords) ? f.keywords : []).map((k) => String(k).toLowerCase());
  if (title.includes(ql)) return mw.keyword;
  for (const k of kws) { if (k && (k === ql || k.includes(ql) || ql.includes(k))) return mw.keyword; }
  const blob = [f.summary || '', ...(Array.isArray(f.facts) ? f.facts.map((x) => x && x.text) : [])].join('\n').toLowerCase();
  if (blob.includes(ql)) return mw.content;
  // 词级重叠（英文词 / 中文 2 字片段）
  const tokens = ql.split(/[\s,;:，。；]+/).filter((t) => t.length >= 2);
  for (const t of tokens) { if (blob.includes(t) || title.includes(t)) return mw.content; }
  return 0;
}

// ---------------- MemoryStore ----------------

class MemoryStore {
  constructor(conductorDir, conductorId, opts) {
    if (!conductorDir) throw new Error('MemoryStore: conductorDir required');
    if (!conductorId) throw new Error('MemoryStore: conductorId required');
    this.conductorDir = path.resolve(conductorDir);
    this.conductorId = String(conductorId);
    this.opts = Object.assign({}, DEFAULT_OPTS, opts || {});
    this.memoryDir = path.join(this.conductorDir, 'memory');
    this.fragmentsDir = path.join(this.memoryDir, 'fragments');
    this.indexFile = path.join(this.memoryDir, 'index.json');
    this.hitsFile = path.join(this.memoryDir, 'hits.jsonl');
    this.memoryFile = path.join(this.conductorDir, 'memory.json');
    this.index = emptyIndex();
    this.fragments = new Map();   // id -> fragment
    this.lru = [];                // 最近访问碎片 id（L2 热缓存）
    this.corruptCount = 0;
    this.hitsLines = 0;
    this._lastTurn = { turnId: null, ids: new Set() };
    // M5c-1：hit 计数写回合并（文档 §6 L3：普通 hit 计数 200ms debounce 合并；LRU 上限 opts.lruSize=64）
    this.dirty = new Map();       // id -> 碎片对象（待写回队列，按最近写入排序）
    this._flushTimer = null;
    this.diskStamps = new Map();  // id -> `${mtimeMs}:${size}`（写回前比对，防覆盖外部改动）
    this.revision = 0;            // 状态修订号：每次落盘/入队/load/重建索引 +1（含 hit 计数/结构变化；上层缓存 key 直接使用）
    this.flushCount = 0;          // flush 批次数
    this.flushedIds = 0;          // 累计写回的碎片数
    this.flushSkipped = 0;        // 因磁盘被外部改动而放弃覆盖的碎片数
    this.flushErrors = 0;         // 写回失败次数
    this._loaded = false;         // 已加载短路标记：为 true 后 init()/load() 默认不再全量读盘（需重读传 { force: true }）
    this.loadCount = 0;           // 完整 load() 次数（观测：确认跳过重复读盘；memoryDebug 观测的是本进程内存态）
    // 落点 #6：byType 依赖登记表（task-types.json）。记录 rebuildIndex 时的登记表签名（`mtimeMs:size`，读不到则 null），
    // queryIndex 走索引前比对，签名变化则重建，避免登记表事后变更导致 byType/queryIndex({type}) 返回陈旧结果。
    this._byTypeRegistrySig = null;
    this._rebuilding = false;     // re-entrancy 保护：rebuildIndex 内部会调 taskTypesOf → 读登记表
    this._byTypeRebuildFailedSig = null; // 上次重建失败的登记表签名（退避判定用）
    this._byTypeRebuildFailedAt = 0;     // 上次重建失败时间戳；窗口内同签名不再重试（仅时间戳比较，无定时器）
  }

  // ---- 生命周期 ----

  init(options) {
    // 索引内存化：已加载则短路（不重复建目录/读 index.json 与全量碎片）；要强制重读传 { force: true }
    if (this._loaded && !(options && options.force)) return this;
    fs.mkdirSync(this.fragmentsDir, { recursive: true });
    if (!fs.existsSync(this.hitsFile)) atomicWrite(this.hitsFile, '');
    this.load(options);
    return this;
  }

  /**
   * 加载：扫描 fragments/（跳过损坏并计数）→ 读 index.json，损坏/缺失/失配则 rebuildIndex()
   * 索引内存化：已加载（_loaded）默认短路不再读盘；外部改动磁盘后需重读传 { force: true }。
   */
  load(options) {
    if (this._loaded && !(options && options.force)) return this;
    try { this.flush(); } catch { /* 写回失败不阻塞加载 */ } // M5c-1：先落掉待合并的 hit 计数再全量重载
    this.fragments = new Map();
    this.corruptCount = 0;
    this.hitsLines = this._countHitsLines();
    let names = [];
    try { names = fs.readdirSync(this.fragmentsDir).filter((n) => n.endsWith('.json')); } catch { names = []; }
    for (const name of names) {
      const file = path.join(this.fragmentsDir, name);
      try {
        const frag = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!frag || typeof frag !== 'object' || !frag.id || !frag.taskId || frag.schema !== SCHEMA) { this.corruptCount += 1; continue; }
        if (frag.conductorId !== this.conductorId) { this.corruptCount += 1; continue; } // 隔离：跨工作碎片拒绝加载
        frag.stats = Object.assign({ createdAt: Date.now(), updatedAt: Date.now(), hitCount: 0, lastHitAt: null, level: 1, rawWeight: 1, status: 'active' }, frag.stats || {});
        this.fragments.set(frag.id, frag);
        this.diskStamps.set(frag.id, this._stampOf(file)); // M5c-1：记录读入时的磁盘指纹
      } catch { this.corruptCount += 1; }
    }
    let idx = null;
    try { idx = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')); } catch { idx = null; }
    if (!isValidIndex(idx) || !this._indexMatchesFragments(idx)) {
      this.rebuildIndex();
    } else {
      this.index = normalizeIndex(idx);
    }
    this._loaded = true;
    this.loadCount += 1;
    this.revision += 1; // 重载（含外部改动）后推进修订号，让上层缓存（激活块/检索）失效
    this._byTypeRegistrySig = this._registrySig(); // 复用 disk index 时也补记签名，内存 byType 自身可信
    return this;
  }

  _indexMatchesFragments(idx) {
    const byId = idx && idx.byTaskId ? idx.byTaskId : {};
    const mapped = new Set(Object.values(byId));
    for (const id of this.fragments.keys()) if (!mapped.has(id)) return false;
    for (const id of mapped) if (!this.fragments.has(id)) return false;
    return true;
  }

  _countHitsLines() {
    try {
      const raw = fs.readFileSync(this.hitsFile, 'utf8');
      return raw.split('\n').filter((l) => l.trim()).length;
    } catch { return 0; }
  }

  /** 扫描 fragments 重建索引（内存 + 原子写回 index.json） */
  rebuildIndex() {
    const idx = emptyIndex();
    const add = (map, key, id) => { if (key == null || key === '') return; const k = String(key); if (!map[k]) map[k] = []; if (!map[k].includes(id)) map[k].push(id); };
    const ids = Array.from(this.fragments.keys()).sort();
    for (const id of ids) {
      const f = this.fragments.get(id);
      idx.byTaskId[f.taskId] = f.id;
      if (f.parentTaskId) add(idx.byParent, f.parentTaskId, f.id);
      if (f.project) add(idx.byProject, f.project, f.id);
      for (const k of (Array.isArray(f.keywords) ? f.keywords : [])) add(idx.byKeyword, k, f.id);
      const ent = f.entities || {};
      for (const list of [ent.runIds, ent.files, ent.symbols, ent.sessions]) {
        for (const e of (Array.isArray(list) ? list : [])) add(idx.byEntity, e, f.id);
      }
      for (const t of taskTypesOf(f, this.conductorDir)) add(idx.byType, t, f.id);
      for (const fp of (Array.isArray(ent.files) ? ent.files : [])) add(idx.byFile, fp, f.id);
      for (const s of errorKeysOf(f)) add(idx.byError, s, f.id);
    }
    this.index = idx;
    this.persistIndex();
    this.revision += 1; // 索引重建视图变化 → 推进修订号，上层缓存失效
    this._byTypeRegistrySig = this._registrySig();
    return this.index;
  }

  /** 登记表签名（`mtimeMs:size`）；文件缺失/stat 失败 → null（表示「无登记表」这一稳定态） */
  _registrySig() {
    try {
      const file = taskTypes.taskTypesFile(this.conductorDir);
      if (!file) return null;
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  /** byType 新鲜度检查：登记表签名变化则重建索引；相同立即返回。re-entrancy 保护期内直接跳过（rebuildIndex 内会读登记表） */
  _ensureByTypeFresh() {
    if (this._rebuilding) return;
    let sig = null;
    try {
      sig = this._registrySig();
    } catch {
      return; // 签名读取失败 → 不重建，按现有结果返回
    }
    if (sig === this._byTypeRegistrySig) return;
    // 退避：上次重建失败且登记表签名未变 → 窗口内不再重试，避免每次查询都重建并尝试写盘
    if (sig === this._byTypeRebuildFailedSig && Date.now() - this._byTypeRebuildFailedAt < BYTYPE_REBUILD_BACKOFF_MS) return;
    this._rebuilding = true;
    try {
      this.rebuildIndex();
      this._byTypeRebuildFailedSig = null;
      this._byTypeRebuildFailedAt = 0;
    } catch {
      /* 重建失败 → 保留现有索引，记录失败签名进入退避窗口，不抛错 */
      this._byTypeRebuildFailedSig = sig;
      this._byTypeRebuildFailedAt = Date.now();
    } finally {
      this._rebuilding = false;
    }
  }

  persistIndex() {
    this.index.schema = INDEX_SCHEMA;
    atomicWrite(this.indexFile, JSON.stringify(this.index, null, 2));
    return this.index;
  }

  // ---- 索引维护 ----

  _indexAdd(frag) {
    const idx = this.index;
    idx.byTaskId[frag.taskId] = frag.id;
    const add = (map, key, id) => { if (key == null || key === '') return; const k = String(key); if (!map[k]) map[k] = []; if (!map[k].includes(id)) map[k].push(id); };
    if (frag.parentTaskId) add(idx.byParent, frag.parentTaskId, frag.id);
    if (frag.project) add(idx.byProject, frag.project, frag.id);
    for (const k of (frag.keywords || [])) add(idx.byKeyword, k, frag.id);
    const ent = frag.entities || {};
    for (const list of [ent.runIds, ent.files, ent.symbols, ent.sessions]) for (const e of (list || [])) add(idx.byEntity, e, frag.id);
    for (const t of taskTypesOf(frag, this.conductorDir)) add(idx.byType, t, frag.id);
    for (const fp of (ent.files || [])) add(idx.byFile, fp, frag.id);
    for (const s of errorKeysOf(frag)) add(idx.byError, s, frag.id);
  }

  _indexRemove(frag) {
    const idx = this.index;
    if (idx.byTaskId[frag.taskId] === frag.id) delete idx.byTaskId[frag.taskId];
    const rm = (map, key, id) => { if (!map || !map[key]) return; map[key] = map[key].filter((x) => x !== id); if (!map[key].length) delete map[key]; };
    const rmAll = (map, id) => { if (!map) return; for (const k of Object.keys(map)) rm(map, k, id); };
    if (frag.parentTaskId) rm(idx.byParent, frag.parentTaskId, frag.id);
    if (frag.project) rm(idx.byProject, frag.project, frag.id);
    for (const k of (frag.keywords || [])) rm(idx.byKeyword, k, frag.id);
    const ent = frag.entities || {};
    for (const list of [ent.runIds, ent.files, ent.symbols, ent.sessions]) for (const e of (list || [])) rm(idx.byEntity, e, frag.id);
    for (const fp of (ent.files || [])) rm(idx.byFile, fp, frag.id);
    rmAll(idx.byType, frag.id);
    rmAll(idx.byError, frag.id);
  }

  _fragmentFile(id) { return path.join(this.fragmentsDir, `${id}.json`); }

  _persistFragment(frag) {
    const file = this._fragmentFile(frag.id);
    atomicWrite(file, JSON.stringify(frag, null, 2));
    this.dirty.delete(frag.id); // 已落盘 → 移出待写回队列
    this.diskStamps.set(frag.id, this._stampOf(file));
    this.revision += 1;
    return frag;
  }

  // ---- M5c-1：hit 计数写回合并（debounce）+ flush 策略 ----

  _stampOf(file) {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch { return ''; }
  }

  /** 标记碎片 stats 待写回：同一碎片多次普通 hit 合并为一次写盘（超过 lruSize 立即写最旧 1 条） */
  _markHitDirty(frag) {
    this.dirty.delete(frag.id);
    this.dirty.set(frag.id, frag);
    this.revision += 1;
    if (this.dirty.size > this.opts.lruSize) this._flushDirty(1);
    this._scheduleFlush();
    return frag;
  }

  _scheduleFlush() {
    if (this._flushTimer) return;
    const ms = Math.max(0, num(this.opts.hitDebounceMs, 200));
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      try { this._flushDirty(); } catch { /* 写回失败不抛 */ }
    }, ms);
    if (this._flushTimer && typeof this._flushTimer.unref === 'function') this._flushTimer.unref();
  }

  _cancelFlush() {
    if (!this._flushTimer) return;
    try { clearTimeout(this._flushTimer); } catch { /* ignore */ }
    this._flushTimer = null;
  }

  /**
   * 立即写回全部待合并的 hit 计数（幂等、不抛错）。
   * - 磁盘指纹与入队时不一致（被外部改动/删除）→ 放弃覆盖并计数（flushSkipped），不读脏数据；
   * - 写盘失败 → 保留在 dirty 下次再试，flushErrors++，绝不抛。
   * 返回 { flushed, skipped, errors, ok }
   */
  flush() {
    try {
      this._cancelFlush();
      return this._flushDirty();
    } catch {
      this.flushErrors += 1;
      return { flushed: 0, skipped: 0, errors: this.flushErrors, ok: false };
    }
  }

  _flushDirty(limit) {
    const ids = Array.from(this.dirty.keys());
    const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : ids.length;
    let flushed = 0; let skipped = 0; let failed = 0;
    for (const id of ids.slice(0, max)) {
      const frag = this.dirty.get(id);
      if (!frag) { this.dirty.delete(id); continue; }
      const written = this.diskStamps.get(id);
      if (written != null && this._stampOf(this._fragmentFile(id)) !== written) {
        this.dirty.delete(id);
        this.flushSkipped += 1;
        skipped += 1;
        continue;
      }
      try {
        this._persistFragment(frag);
        flushed += 1;
      } catch {
        this.flushErrors += 1;
        failed += 1;
        break; // 保留 dirty，下次 flush 再试
      }
    }
    if (flushed) { this.flushCount += 1; this.flushedIds += flushed; }
    return { flushed, skipped, errors: this.flushErrors, ok: failed === 0 };
  }

  _touchLru(id) {
    const i = this.lru.indexOf(id);
    if (i >= 0) this.lru.splice(i, 1);
    this.lru.unshift(id);
    if (this.lru.length > this.opts.lruSize) this.lru.length = this.opts.lruSize;
  }

  // ---- 碎片 CRUD ----

  /**
   * 创建任务碎片：run 可为 run 对象（含 id/taskId/parentTaskId/rootTaskId）或 runId 字符串
   * opts: { prompt, title, project, parentFragmentId, contextSlice }
   */
  createTaskFragment(run, info) {
    const o = info || {};
    const runObj = run && typeof run === 'object' ? run : { id: String(run || '') };
    const taskId = runObj.taskId || runObj.id || runObj.runId || (typeof run === 'string' ? run : '');
    if (!taskId) throw new Error('createTaskFragment: taskId required');
    const id = `frag_${taskId}`;
    const now = num(o.now, Date.now());
    const parentFrag = o.parentFragmentId ? this._findFragment(o.parentFragmentId) : null;
    const parentTaskId = parentFrag ? parentFrag.taskId : (runObj.parentTaskId || o.parentTaskId || null);
    const rootTaskId = runObj.rootTaskId || (parentFrag ? parentFrag.rootTaskId : taskId);
    const project = o.project || runObj.project || (parentFrag ? parentFrag.project : '') || '';
    const title = o.title || runObj.title || (o.prompt ? String(o.prompt).split(/\r?\n/)[0].slice(0, 80) : taskId);
    const prompt = String(o.prompt || runObj.prompt || '');
    const keywords = extractKeywords(`${title}\n${prompt}`, o.keywords || []);
    const entities = extractEntities(`${title}\n${prompt}`, taskId);
    if (project) entities.files = uniq(entities.files.concat([]));
    const facts = extractFacts(prompt, o.contextSlice, now);
    const links = [];
    if (parentFrag) links.push({ target: parentFrag.id, relation: 'parent', weight: this.opts.defaultLinkWeight });
    const maxFactLevel = facts.reduce((m, f) => Math.max(m, num(f.level, 1)), 1);
    const frag = {
      schema: SCHEMA,
      id,
      conductorId: this.conductorId,
      taskId,
      rootTaskId,
      parentTaskId,
      project,
      title,
      kind: 'task',
      summary: (o.contextSlice && o.contextSlice.summary) || prompt.slice(0, 400),
      keywords,
      entities,
      facts,
      links,
      stats: { createdAt: now, updatedAt: now, hitCount: 0, lastHitAt: null, level: clampLevel(maxFactLevel, this.opts.maxLevel), emphasisCount: 0, rawWeight: 0, normalizedWeight: 0, status: 'active' },
    };
    frag.stats.rawWeight = rawWeight(frag.stats, now, { linkStrength: linkStrengthOf(frag) });
    if (this.fragments.has(id)) { this._indexRemove(this.fragments.get(id)); this.fragments.delete(id); }
    this.fragments.set(id, frag);
    this._touchLru(id);
    this._persistFragment(frag);
    this._indexAdd(frag);
    this.persistIndex();
    return frag;
  }

  _findFragment(ref) {
    if (!ref) return null;
    if (this.fragments.has(ref)) return this.fragments.get(ref);
    const direct = this.fragments.get(`frag_${ref}`);
    if (direct) return direct;
    const byTask = this.index.byTaskId && this.index.byTaskId[ref];
    if (byTask && this.fragments.has(byTask)) return this.fragments.get(byTask);
    return null;
  }

  getFragmentById(id) {
    const frag = this._findFragment(id);
    if (frag) this._touchLru(frag.id);
    return frag || null;
  }

  getFragmentByTaskId(taskId) {
    if (!taskId) return null;
    const byTask = this.index.byTaskId && this.index.byTaskId[taskId];
    let frag = byTask ? this.fragments.get(byTask) : this.fragments.get(`frag_${taskId}`);
    if (!frag) {
      // 索引缺失时兜底读盘一次
      try {
        const file = this._fragmentFile(`frag_${taskId}`);
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && parsed.id && parsed.conductorId === this.conductorId) { frag = parsed; this.fragments.set(parsed.id, parsed); }
      } catch { /* miss */ }
    }
    if (frag) this._touchLru(frag.id);
    return frag || null;
  }

  /** 回写运行结果：patch = { status, result, error, runId, summary, facts } */
  updateFragmentResult(taskId, patch) {
    const p = patch || {};
    const frag = this.getFragmentByTaskId(taskId);
    if (!frag) return null;
    const now = num(p.now, Date.now());
    const RESERVED = new Set(['active', 'dormant', 'archived']);
    if (p.status && RESERVED.has(p.status)) frag.stats.status = p.status;
    else if (p.status === 'error' || p.error) frag.stats.status = 'active';
    if (p.result != null || p.error != null) {
      const text = p.error ? `[error] ${String(p.error)}` : String(p.result == null ? '' : p.result);
      const factId = `fact_${(frag.facts || []).length + 1}`;
      frag.facts = Array.isArray(frag.facts) ? frag.facts : [];
      frag.facts.push({ id: factId, kind: p.error ? 'open_question' : 'result', text: text.slice(0, 400), source: { runId: p.runId || frag.taskId }, level: p.error ? 2 : 2, emphasisCount: 0, hits: 0, lastHitAt: null, createdAt: now, updatedAt: now });
      frag.summary = text.slice(0, 400) || frag.summary;
      if (p.error) frag.error = String(p.error).slice(0, 400);
    }
    if (p.summary) frag.summary = String(p.summary).slice(0, 400);
    if (Array.isArray(p.keywords)) frag.keywords = uniq((frag.keywords || []).concat(p.keywords));
    frag.stats.updatedAt = now;
    this._recomputeLevel(frag, now);
    this._persistFragment(frag);
    this._indexRemove(frag); this._indexAdd(frag); this.persistIndex();
    return frag;
  }

  /** 碎片间关联：fromId/toId 可为 frag id 或 taskId；relation 默认 'related' */
  linkFragments(fromId, toId, relation, weight) {
    const from = this._findFragment(fromId);
    const to = this._findFragment(toId);
    if (!from || !to || from.id === to.id) return null;
    const rel = relation || 'related';
    const w = clamp(num(weight, this.opts.defaultLinkWeight), 0, this.opts.maxLinkWeight);
    from.links = Array.isArray(from.links) ? from.links : [];
    const existing = from.links.find((l) => l.target === to.id && l.relation === rel);
    if (existing) existing.weight = clamp(Math.max(num(existing.weight, 0), w), 0, this.opts.maxLinkWeight);
    else from.links.push({ target: to.id, relation: rel, weight: w });
    from.stats.updatedAt = Date.now();
    this._recomputeLevel(from, from.stats.updatedAt);
    this._persistFragment(from);
    return from.links.find((l) => l.target === to.id && l.relation === rel);
  }

  /**
   * 等级重算（单调递增）：level = factMax + 已跨过的命中阈值数（2/5/10 各 +1），封顶 maxLevel。
   * 文档 §3.2：命中阈值 2/5/10 → level + 1；emphasisCount ≥ 1 → level + 1（由 markEmphasis 对事实 level+1 体现，factMax 随之抬升）。
   */
  _recomputeLevel(frag, now) {
    const st = frag.stats;
    const thresholds = (this.opts.hitLevelThresholds || DEFAULT_OPTS.hitLevelThresholds).slice().sort((a, b) => a - b);
    const factMax = (frag.facts || []).reduce((m, f) => Math.max(m, num(f.level, 1)), 1);
    let level = factMax;
    for (const t of thresholds) if (num(st.hitCount, 0) >= t) level += 1;
    level = Math.max(num(st.level, 1), level);
    st.level = clampLevel(level, this.opts.maxLevel);
    st.rawWeight = rawWeight(st, num(now, Date.now()), { linkStrength: linkStrengthOf(frag) });
    return st.level;
  }

  _appendHit(event) {
    const rec = Object.assign({ ts: Date.now(), conductorId: this.conductorId }, event);
    try {
      fs.appendFileSync(this.hitsFile, `${JSON.stringify(rec)}\n`, 'utf8');
      this.hitsLines += 1;
    } catch { /* 审计失败不阻塞 */ }
    return rec;
  }

  // ---- 索引查询（M3a：只读，不写盘、不改状态、不写 hits.jsonl）----
  // 例外：登记表（task-types.json）签名变更时会重建索引并落盘（persistIndex + revision+1），其余情况不写盘、不改状态。

  /**
   * 只读索引查询。
   * query = {
   *   taskId?: string,                  // byTaskId（runId / taskId / frag id）
   *   entity?: string,                  // byEntity（entities.runIds|files|symbols|sessions，也匹配 keywords）
   *   session?: string,                 // entities.sessions（ses_xxx）
   *   tag?: string | keyword?: string,  // byKeyword（碎片 keywords）
   *   project?: string,                 // byProject
   *   type?: string,                    // byType（任务类型，如 code / design）
   *   file?: string,                    // byFile（entities.files）
   *   error?: string,                   // byError（错误签名：归一化首行/栈顶帧）
   *   level?: number,                   // 最低等级（stats.level >= level）
   *   since?: number|string, until?: number|string, // 时间窗口（stats.lastHitAt ?? stats.updatedAt，ms 或可解析时间串）
   *   text?: string,                    // 可选：用 cueMatchScore 打分（score 字段，0 分剔除）
   *   limit?: number,                   // 默认 20，上限 200
   * }
   * 返回 { fragments: [{ id, taskId, title, project, level, hitCount, lastHitAt, updatedAt, score? }], total, by }
   * index.json 缺失/损坏/与碎片不一致时退回扫描内存中的 fragments（纯内存，不写 index.json），不抛错。
   * 例外：登记表签名变更会重建索引并落盘（persistIndex + revision+1）；其余情况如上述不写盘、不改状态。
   */
  queryIndex(query) {
    const o = query && typeof query === 'object' ? query : {};
    const S = (v) => (v == null ? '' : String(v).trim());
    const N = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
    const when = (v) => {
      if (v == null || v === '') return null;
      const n = Number(v);
      if (Number.isFinite(n)) return n;
      const t = Date.parse(String(v));
      return Number.isFinite(t) ? t : null;
    };
    const taskId = S(o.taskId != null ? o.taskId : o.task);
    const entity = S(o.entity);
    const session = S(o.session);
    const tag = S(o.tag != null ? o.tag : o.keyword);
    const project = S(o.project);
    const type = S(o.type);
    const file = S(o.file);
    const errorRaw = S(o.error);
    const errorNorm = errorRaw ? (errorSignature(errorRaw) || errorRaw) : '';
    const text = S(o.text != null ? o.text : o.query);
    const minLevel = o.level != null && Number.isFinite(Number(o.level)) ? Math.round(Number(o.level)) : null;
    const since = when(o.since);
    const until = when(o.until);
    const limit = Math.max(1, Math.min(200, Math.floor(N(o.limit, 20))));
    try {
      let by = 'index';
      // 落点 #6：byType 依赖登记表，走索引前先确认登记表未变更（签名变了才重建，不变则零开销）
      this._ensureByTypeFresh();
      let idx = this.index;
      if (!isValidIndex(idx) || (typeof this._indexMatchesFragments === 'function' && !this._indexMatchesFragments(idx))) {
        by = 'scan';
        idx = null;
      }
      // 用索引先缩小候选（任一索引维度无命中即空）；索引异常一律退回全量扫描
      let cand = null;
      if (idx) {
        const asArr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
        const lower = (m, key) => {
          if (!m) return undefined;
          if (Object.prototype.hasOwnProperty.call(m, key)) return m[key];
          const k = key.toLowerCase();
          for (const kk of Object.keys(m)) if (kk.toLowerCase() === k) return m[kk];
          return undefined;
        };
        const dims = [];
        if (taskId) dims.push(asArr(idx.byTaskId[taskId] || idx.byTaskId[taskId.replace(/^frag_/, '')] || idx.byTaskId[`frag_${taskId}`]));
        if (project) dims.push(asArr(lower(idx.byProject, project)));
        if (tag) dims.push(asArr(lower(idx.byKeyword, tag)));
        if (entity) dims.push(asArr(lower(idx.byEntity, entity)));
        if (session) dims.push(asArr(lower(idx.byEntity, session)));
        if (type) dims.push(asArr(lower(idx.byType, type)));
        if (file) dims.push(asArr(lower(idx.byFile, file)));
        if (errorNorm) dims.push(asArr(lower(idx.byError, errorNorm)));
        if (dims.length) {
          cand = new Set(dims[0].map(String));
          for (let i = 1; i < dims.length; i++) {
            const s = new Set(dims[i].map(String));
            cand = new Set([...cand].filter((x) => s.has(x)));
          }
          if (!cand.size) return { fragments: [], total: 0, by };
        }
      }
      const eqi = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
      const inc = (arr, key) => Array.isArray(arr) && arr.some((x) => eqi(x, key));
      const matched = [];
      for (const frag of this.fragments.values()) {
        if (cand && !cand.has(frag.id)) continue;
        const st = frag.stats || {};
        const ent = frag.entities || {};
        if (taskId && !(eqi(frag.taskId, taskId) || eqi(frag.id, taskId) || eqi(frag.id, `frag_${taskId}`))) continue;
        if (project && !eqi(frag.project, project)) continue;
        if (tag && !inc(frag.keywords, tag) && !inc(frag.tags, tag)) continue;
        if (entity && !(inc(ent.runIds, entity) || inc(ent.files, entity) || inc(ent.symbols, entity) || inc(ent.sessions, entity) || inc(frag.keywords, entity))) continue;
        if (session && !inc(ent.sessions, session)) continue;
        if (type && !inc(taskTypesOf(frag, this.conductorDir), type)) continue;
        if (file && !inc(ent.files, file)) continue;
        if (errorNorm && !inc(errorKeysOf(frag), errorNorm)) continue;
        if (minLevel != null && num(st.level, 1) < minLevel) continue;
        const t = num(st.lastHitAt != null ? st.lastHitAt : st.updatedAt, 0);
        if (since != null && t < since) continue;
        if (until != null && t > until) continue;
        let score;
        if (text) {
          score = round(cueMatchScore(frag, text, this.opts.matchWeights), 6);
          if (!(score > 0)) continue;
        }
        matched.push({ frag, score, t });
      }
      matched.sort((a, b) => (text ? (b.score - a.score) || (b.t - a.t) : b.t - a.t) || String(a.frag.id).localeCompare(String(b.frag.id)));
      const fragments = matched.slice(0, limit).map(({ frag, score }) => {
        const st = frag.stats || {};
        const row = {
          id: frag.id,
          taskId: frag.taskId,
          title: frag.title || '',
          project: frag.project || '',
          level: num(st.level, 1),
          hitCount: num(st.hitCount, 0),
          lastHitAt: st.lastHitAt != null ? st.lastHitAt : null,
          updatedAt: num(st.updatedAt, 0),
        };
        if (text) row.score = score;
        return row;
      });
      return { fragments, total: matched.length, by };
    } catch {
      return { fragments: [], total: 0, by: 'scan' };
    }
  }

  // ---- 检索 / 激活 / 强调 ----

  /**
   * 线索检索：cueScore = match × p × recencyBoost × (1 + 0.2·linkMatch)
   * cues: string[] 或 [{ cue }]；opts: { limit = topK, minScore = 0.8, turnId }
   * 返回按 score 降序的结果数组；每次调用追加 1 条 hits.jsonl 审计（type: 'retrieve'）
   */
  retrieveCues(cues, options) {
    const o = options || {};
    const list = (Array.isArray(cues) ? cues : [cues]).map((c) => (typeof c === 'string' ? c : (c && (c.cue != null ? c.cue : c.text)) || '')).map((s) => String(s).trim()).filter(Boolean);
    const limit = Math.max(1, Math.floor(num(o.limit, this.opts.topK)));
    const minScore = num(o.minScore, this.opts.minScore);
    const now = num(o.now, Date.now());
    const matchWeights = this.opts.matchWeights;
    const cands = [];
    for (const frag of this.fragments.values()) {
      let best = 0; let bestCue = '';
      for (const cue of list) {
        const m = cueMatchScore(frag, cue, matchWeights);
        if (m > best) { best = m; bestCue = cue; }
      }
      if (best > 0) cands.push({ frag, match: best, cue: bestCue });
    }
    const candIds = new Set(cands.map((c) => c.frag.id));
    const ps = normalizeWeights(cands.map((c) => c.frag.stats.rawWeight));
    const scored = cands.map((c, i) => {
      const st = c.frag.stats;
      const ageHours = Math.max(0, (now - num(st.lastHitAt != null ? st.lastHitAt : st.updatedAt, now)) / 3600000);
      const recencyBoost = Math.max(0.1, recencyDecay(ageHours, st.level, { unit: 'hours' }));
      const linkMatch = (c.frag.links || []).some((l) => candIds.has(l.target)) ? 1 : 0;
      const score = round(c.match * ps[i] * recencyBoost * (1 + this.opts.linkMatchFactor * linkMatch), 6);
      return { fragmentId: c.frag.id, taskId: c.frag.taskId, id: c.frag.id, score, match: c.match, p: ps[i], recencyBoost, linkMatch, cue: c.cue, level: st.level, title: c.frag.title, fragment: c.frag };
    });
    scored.sort((a, b) => (b.score - a.score) || a.fragmentId.localeCompare(b.fragmentId));
    const hits = scored.filter((s) => s.score >= minScore).slice(0, limit);
    this._appendHit({ type: 'retrieve', cues: list, limit, minScore, candidates: scored.length, hitIds: hits.map((h) => h.fragmentId), scores: hits.map((h) => round(h.score, 4)), turnId: o.turnId || null });
    return hits;
  }

  /**
   * 激活碎片：hitCount++ / lastHitAt=now / 等级重算 / rawWeight 重算 / 持久化 / hits.jsonl 审计
   * 同轮（turnId 相同）同碎片只计 1 次命中；同轮激活 ≥2 个碎片时互相 links.weight += 0.1（上限 1.0）
   */
  activate(ids, options) {
    const o = options || {};
    const now = num(o.now, Date.now());
    const turnId = o.turnId != null ? String(o.turnId) : null;
    const list = (Array.isArray(ids) ? ids : [ids]).map((it) => {
      if (it == null) return null;
      if (typeof it === 'string') return { ref: it, meta: {} };
      return { ref: it.fragmentId || it.id || it.taskId || (it.fragment && it.fragment.id), meta: it };
    }).filter(Boolean);
    if (turnId && this._lastTurn.turnId !== turnId) this._lastTurn = { turnId, ids: new Set() };
    const out = [];
    const touched = [];
    let structural = false; // M5c-1：是否发生升级/复活（需立即落盘）
    for (const item of list) {
      const frag = this._findFragment(item.ref);
      if (!frag) continue;
      const key = frag.id;
      const dup = turnId && this._lastTurn.turnId === turnId && this._lastTurn.ids.has(key);
      if (!dup) {
        if (turnId) this._lastTurn.ids.add(key);
        const wasLevel = frag.stats.level;
        const wasStatus = frag.stats.status;
        frag.stats.hitCount = num(frag.stats.hitCount, 0) + 1;
        frag.stats.lastHitAt = now;
        frag.stats.updatedAt = now;
        if (frag.stats.status === 'dormant' || frag.stats.status === 'archived') frag.stats.status = 'active';
        this._recomputeLevel(frag, now);
        // M5c-1：升级/复活立即落盘（文档 §6）；普通 hit 计数走 200ms debounce 合并写回
        if (frag.stats.level !== wasLevel || frag.stats.status !== wasStatus) {
          this._persistFragment(frag);
          structural = true;
        } else {
          this._markHitDirty(frag);
        }
        this._touchLru(frag.id);
        this._appendHit({ type: 'activate', fragmentId: frag.id, taskId: frag.taskId, cue: o.cue != null ? o.cue : (item.meta.cue != null ? item.meta.cue : null), turnId, reason: o.reason || item.meta.reason || 'manual', hitCount: frag.stats.hitCount, level: frag.stats.level, rawWeight: frag.stats.rawWeight, deduped: false });
        touched.push(frag);
      } else {
        this._appendHit({ type: 'activate', fragmentId: frag.id, taskId: frag.taskId, cue: o.cue != null ? o.cue : null, turnId, reason: o.reason || 'manual', hitCount: frag.stats.hitCount, level: frag.stats.level, rawWeight: frag.stats.rawWeight, deduped: true });
      }
      out.push({ fragmentId: frag.id, taskId: frag.taskId, hitCount: frag.stats.hitCount, level: frag.stats.level, rawWeight: frag.stats.rawWeight, status: frag.stats.status, deduped: !!dup, cue: o.cue != null ? o.cue : null, reason: o.reason || 'manual', fragment: frag });
    }
    // 共激活强化
    if (touched.length >= 2) {
      for (let i = 0; i < touched.length; i++) {
        for (let j = 0; j < touched.length; j++) {
          if (i === j) continue;
          const a = touched[i]; const b = touched[j];
          a.links = Array.isArray(a.links) ? a.links : [];
          const ex = a.links.find((l) => l.target === b.id);
          if (ex) ex.weight = clamp(num(ex.weight, 0) + this.opts.coactivationBoost, 0, this.opts.maxLinkWeight);
          else a.links.push({ target: b.id, relation: 'coactivated', weight: clamp(this.opts.defaultLinkWeight + this.opts.coactivationBoost, 0, this.opts.maxLinkWeight) });
        }
      }
      for (const f of touched) { this._recomputeLevel(f, now); this._persistFragment(f); }
    }
    // M5c-1：出现升级/复活时把积压的普通 hit 计数一并合并落盘（文档 §6「升级/回调命中立即落盘」）
    if (structural) this.flush();
    // 落点 #7：hitCount > 10 且未 promoted → 晋升 library 节点（独立门控，与上面等级升级并行）
    this._promoteToLibrary(touched, now, turnId);
    return out;
  }

  /**
   * 落点 #7：晋升判定（hitCount > 10 且未 promoted）。
   * 只处理本轮真实计数的碎片（touched，不含同轮 deduped），因此同轮重复 activate 不会产生晋升；
   * 不改等级相关常量与逻辑（maxLevel 仍为 5），只置 promoted 标记并写 <conductorDir>/library/。
   * 所有写盘失败已被 library.js 捕获，这里再兜一层 try，绝不打断 activate() 主流程与返回值。
   */
  _promoteToLibrary(frags, now, turnId) {
    const list = Array.isArray(frags) ? frags : [];
    for (const frag of list) {
      try {
        const res = library.promoteFragment(this.conductorDir, this.conductorId, frag, { now, turnId });
        if (!res || !res.promoted) continue;
        frag.promoted = true;
        frag.promotedAt = num(now, Date.now());
        frag.libraryNodeId = res.nodeId;
        this._persistFragment(frag);
        if (res.hitAppended) this.hitsLines += 1; // 与 library.js 写入的 promote 审计行保持计数一致
      } catch { /* 晋升失败不阻塞激活 */ }
    }
  }

  /**
   * 显式强调 / 重复事实：target = fragId | taskId | { fragmentId, factId }
   * 命中已有事实（factId 或 text 相同）→ 该事实 emphasisCount++ / level+1；否则追加新事实（L3 起）；
   * 碎片 stats.emphasisCount++ → _recomputeLevel（emphasis ≥ 1 → level + 1，封顶 5）→ 落盘。
   */
  markEmphasis(target, info) {
    const o = info || {};
    const ref = target && typeof target === 'object' ? (target.fragmentId || target.id || target.taskId) : target;
    const frag = this._findFragment(ref);
    if (!frag) return null;
    const now = num(o.now, Date.now());
    const text = o.text != null ? String(o.text) : '';
    frag.facts = Array.isArray(frag.facts) ? frag.facts : [];
    let fact = null;
    if (o.factId || target && typeof target === 'object' && target.factId) fact = frag.facts.find((f) => f.id === (o.factId || target.factId));
    if (!fact && text) fact = frag.facts.find((f) => f.text === text);
    if (fact) {
      fact.emphasisCount = num(fact.emphasisCount, 0) + 1;
      fact.level = clampLevel(Math.max(num(fact.level, 1), num(frag.stats.level, 1)) + 1, this.opts.maxLevel);
      fact.updatedAt = now;
    } else {
      const factId = `fact_${frag.facts.length + 1}`;
      const autoLevel = Math.min(this.opts.maxLevel, num(frag.stats.level, 1) + 1);
      fact = { id: factId, kind: o.kind || 'emphasis', text: (text || '（强调）').slice(0, 400), source: o.source != null ? o.source : null, level: clampLevel(num(o.level, autoLevel), this.opts.maxLevel), emphasisCount: 1, hits: 0, lastHitAt: null, createdAt: now, updatedAt: now };
      frag.facts.push(fact);
    }
    frag.stats.emphasisCount = num(frag.stats.emphasisCount, 0) + 1;
    frag.stats.updatedAt = now;
    this._recomputeLevel(frag, now);
    this._persistFragment(frag);
    this._appendHit({ type: 'emphasis', fragmentId: frag.id, taskId: frag.taskId, factId: fact.id, text: fact.text, source: o.source != null ? o.source : null, emphasisCount: frag.stats.emphasisCount, level: frag.stats.level, rawWeight: frag.stats.rawWeight });
    return { fragmentId: frag.id, taskId: frag.taskId, fact, level: frag.stats.level, emphasisCount: frag.stats.emphasisCount, rawWeight: frag.stats.rawWeight, fragment: frag };
  }

  /**
   * 生成注入模型上下文的“任务记忆激活”块（文档 §5 格式），硬性受 budgetChars 限制（默认 6000）。
   * 超预算时按 facts 优先级截断：L3+ 优先保留；最后再硬截断到 budgetChars。
   */
  buildActivationBlock(activated, options) {
    const o = options || {};
    const budget = Math.max(0, Math.floor(num(o.budgetChars, this.opts.budgetChars)));
    const maxFrags = this.opts.maxActivations;
    const items = (Array.isArray(activated) ? activated : [activated]).map((it) => {
      if (!it) return null;
      const frag = it.fragment || this._findFragment(it.fragmentId || it.id || it.taskId || it);
      return frag ? { frag, cue: it.cue != null ? it.cue : null, reason: it.reason != null ? it.reason : null } : null;
    }).filter(Boolean).slice(0, maxFrags);
    if (!items.length || budget <= 0) return '';
    const lines = ['[任务记忆激活]'];
    const joinLen = () => lines.join('\n').length;
    const pushIf = (line) => { const cand = lines.concat([line]).join('\n'); if (cand.length <= budget) { lines.push(line); return true; } return false; };
    for (const { frag, cue, reason } of items) {
      const how = [];
      if (reason) how.push(String(reason));
      if (cue) how.push(`cue(${String(cue).slice(0, 60)})`);
      if (!pushIf(`- 命中方式：${how.length ? how.join(' / ') : 'manual'}`)) break;
      pushIf(`- 碎片：${frag.id}｜标题：${String(frag.title || '').slice(0, 80)}｜等级 L${frag.stats.level}｜命中 ${frag.stats.hitCount} 次`);
      if (!pushIf('- 关键记忆：')) break;
      const facts = (frag.facts || []).slice().sort((a, b) => (num(b.level, 1) - num(a.level, 1)) || (num(b.emphasisCount, 0) - num(a.emphasisCount, 0)) || String(a.id).localeCompare(String(b.id)));
      const hi = facts.filter((f) => num(f.level, 1) >= 3);
      const lo = facts.filter((f) => num(f.level, 1) < 3);
      let added = 0;
      for (const f of hi.concat(lo)) {
        if (added >= 12) break;
        const line = `  · [L${num(f.level, 1)} ${f.kind || 'fact'}] ${String(f.text || '').slice(0, 200)}`;
        if (!pushIf(line)) break;
        added += 1;
      }
      if (frag.summary) pushIf(`- 上次结果摘要：${String(frag.summary).replace(/\s+/g, ' ').slice(0, 300)}`);
    }
    let block = lines.join('\n');
    if (block.length > budget) block = block.slice(0, budget);
    return block;
  }

  // ---- 衰减 / 归一化 / 淘汰 / 融合 ----

  /**
   * 半衰期衰减 + 池内归一化：
   *  - rawWeight 按当前 now 重算（半衰期 L1..L5 = 6/12/24/48/96 小时）
   *  - 衰减因子 < dormantDecay(0.25) → dormant；< archivedDecay(0.05) → archived（只降不升）
   *  - 全部碎片作为候选池做 normalizeWeights → stats.normalizedWeight
   * 返回按 normalizedWeight 降序（同权按 id 升序）的确定性列表。
   */
  decayAndNormalize(now) {
    const nowMs = num(now, Date.now());
    const list = Array.from(this.fragments.values());
    for (const frag of list) {
      const st = frag.stats;
      const lastActive = num(st.lastHitAt != null ? st.lastHitAt : st.updatedAt, nowMs);
      const ageHours = Math.max(0, (nowMs - lastActive) / 3600000);
      const decay = recencyDecay(ageHours, st.level, { unit: 'hours' });
      st.rawWeight = rawWeight(st, nowMs, { linkStrength: linkStrengthOf(frag) });
      if (st.status !== 'archived' && decay < this.opts.archivedDecay) st.status = 'archived';
      else if (st.status === 'active' && decay < this.opts.dormantDecay) st.status = 'dormant';
      st.updatedAt = st.updatedAt || nowMs;
    }
    const ps = normalizeWeights(list.map((f) => f.stats.rawWeight));
    const out = list.map((frag, i) => {
      // 派生字段：仅供 debugDump/stats 观测与本次返回排序（= normalizeWeights(rawWeight) 的归一化结果），
      // 不作为权重计算输入；阈值/淘汰决策一律回到 rawWeight 计算
      frag.stats.normalizedWeight = ps[i];
      this._persistFragment(frag);
      return { fragmentId: frag.id, taskId: frag.taskId, level: frag.stats.level, status: frag.stats.status, rawWeight: frag.stats.rawWeight, normalizedWeight: ps[i] };
    });
    out.sort((a, b) => (b.normalizedWeight - a.normalizedWeight) || a.fragmentId.localeCompare(b.fragmentId));
    return out;
  }

  /**
   * 按预算淘汰（文档 §3.2）：归一化权重 p_i 升序 → 先降级（level-1 + 文本压缩为一半）→ 仍超预算再淡化（移出上下文，元数据保留）。
   * 排序键：p_i 升序 → level 升序 → id 升序（确定性，可复现；高等级更晚被淘汰）。
   * entries: [{ id, rawWeight|raw|weight, level, chars|size|text|summary }]，budgetChars: 预算字符数
   * 返回 { budgetChars, totalChars, p, downgraded, evicted, kept }，不写盘（落点由 T2 的 applyMemoryBudget 调用）。
   */
  evictByBudget(entries, budgetChars) {
    const list = (Array.isArray(entries) ? entries : []).map((e, i) => {
      const raw = e && typeof e === 'object' ? e : {};
      const rawW = num(raw.rawWeight != null ? raw.rawWeight : (raw.raw != null ? raw.raw : (raw.weight != null ? raw.weight : (raw.stats && raw.stats.rawWeight))), 1);
      const level = clampLevel(raw.level != null ? raw.level : (raw.stats && raw.stats.level), this.opts.maxLevel);
      const text = typeof raw.text === 'string' ? raw.text : (typeof raw.summary === 'string' ? raw.summary : '');
      const chars = Math.max(0, Math.floor(num(raw.chars != null ? raw.chars : (raw.size != null ? raw.size : text.length), 0)));
      return { id: String(raw.id != null ? raw.id : `entry_${i}`), rawWeight: rawW > 0 ? rawW : 0, level, chars, text };
    });
    const budget = Math.max(0, Math.floor(num(budgetChars, this.opts.budgetChars)));
    const ps = normalizeWeights(list.map((e) => e.rawWeight));
    const pMap = {};
    list.forEach((e, i) => { pMap[e.id] = ps[i]; });
    let total = list.reduce((s, e) => s + e.chars, 0);
    const order = list.slice().sort((a, b) => (num(pMap[a.id]) - num(pMap[b.id])) || (a.level - b.level) || a.id.localeCompare(b.id));
    const downgraded = [];
    const evicted = [];
    // 第 1 轮：降级（低 p 先降级；高等级 p 大 → 更晚降级）
    for (const e of order) {
      if (total <= budget) break;
      if (e.level > 1 && e.chars > 0) {
        const fromLevel = e.level;
        const fromChars = e.chars;
        e.level = Math.max(1, e.level - 1);
        e.chars = Math.floor(e.chars / 2);
        if (e.text) e.text = e.text.slice(0, e.chars);
        total -= (fromChars - e.chars);
        downgraded.push({ id: e.id, fromLevel, toLevel: e.level, fromChars, toChars: e.chars });
      }
    }
    // 第 2 轮：淡化（仍超预算时按 p 升序移出上下文，元数据保留）
    for (const e of order) {
      if (total <= budget) break;
      if (e.chars > 0) {
        total -= e.chars;
        e.chars = 0;
        e.text = '';
        evicted.push(e.id);
      }
    }
    const kept = list.filter((e) => e.chars > 0).map((e) => ({ id: e.id, level: e.level, chars: e.chars, rawWeight: e.rawWeight, p: pMap[e.id] }));
    return { budgetChars: budget, totalChars: total, p: pMap, downgraded, evicted, kept, entries: list };
  }

  /**
   * 长期记忆条目与碎片 refs 融合（纯计算，不读写 memory.json；落点由 T2 的 load/saveConductorMemory 调用）：
   *  - entry.refs 指向本 store 的碎片 → 补 entry.level = max(entry.level, 引用碎片最高 level)
   *  - entry.rawWeight 按碎片 linkStrength 重算；返回 { entries, merged, missingRefs }
   */
  consolidate(memoryEntries, options) {
    const o = options || {};
    const now = num(o.now, Date.now());
    const merged = [];
    const missingRefs = [];
    const entries = (Array.isArray(memoryEntries) ? memoryEntries : []).map((src) => {
      const e = Object.assign({}, src);
      const refs = Array.isArray(e.refs) ? e.refs : [];
      const prevLevel = e.level;
      const prevLinked = JSON.stringify(src.linkedFragments || null);
      e.refs = refs;
      const frags = [];
      for (const r of refs) {
        const f = this._findFragment(r);
        if (f) frags.push(f); else missingRefs.push(r);
      }
      if (frags.length) {
        const maxLevel = frags.reduce((m, f) => Math.max(m, num(f.stats && f.stats.level, 1)), 1);
        e.level = clampLevel(Math.max(num(e.level, 1), maxLevel), this.opts.maxLevel);
        e.linkedFragments = frags.map((f) => ({ id: f.id, taskId: f.taskId, title: f.title, level: f.stats.level }));
        const linkStrength = Math.max(...frags.map((f) => linkStrengthOf(f)));
        e.rawWeight = rawWeight({ level: e.level, hits: num(e.hits, 0), emphasisCount: num(e.emphasisCount, 0), lastHitAt: e.lastHitAt || null, updatedAt: e.updatedAt || now, createdAt: e.createdAt || now }, now, { linkStrength });
        merged.push(e.id || e.refs[0]);
      } else if (e.rawWeight == null) {
        e.rawWeight = rawWeight({ level: num(e.level, 1), hits: num(e.hits, 0), emphasisCount: num(e.emphasisCount, 0), lastHitAt: e.lastHitAt || null, updatedAt: e.updatedAt || now, createdAt: e.createdAt || now }, now, {});
      }
      // 仅当实质内容（level / refs 融合出的 linkedFragments）真的变化时才刷新 updatedAt；
      // rawWeight 属派生字段，不算内容变化（否则每次融合都把 age 归零，长期条目永不衰减）
      if (e.level !== prevLevel || JSON.stringify(e.linkedFragments || null) !== prevLinked) e.updatedAt = now;
      return e;
    });
    return { entries, merged, missingRefs };
  }

  // ---- 观测 ----

  stats() {
    const idx = this.index || emptyIndex();
    const count = (m) => Object.keys(m || {}).length;
    let hits = 0; let totalHits = 0;
    for (const f of this.fragments.values()) { totalHits += num(f.stats.hitCount, 0); }
    return {
      conductorId: this.conductorId,
      conductorDir: this.conductorDir,
      memoryDir: this.memoryDir,
      fragments: this.fragments.size,
      corrupt: this.corruptCount,
      hitsLines: this.hitsLines,
      totalHits,
      index: { byTaskId: count(idx.byTaskId), byParent: count(idx.byParent), byProject: count(idx.byProject), byKeyword: count(idx.byKeyword), byEntity: count(idx.byEntity), byType: count(idx.byType), byFile: count(idx.byFile), byError: count(idx.byError) },
      lru: this.lru.slice(),
      // M5c-1：写回合并/flush 观测（additive）
      dirty: this.dirty.size,
      flushes: this.flushCount,
      flushedIds: this.flushedIds,
      flushSkipped: this.flushSkipped,
      flushErrors: this.flushErrors,
      revision: this.revision,
      loadCount: this.loadCount, // M5c-2a：完整 load() 次数（已加载短路不增）
    };
  }

  debugDump() {
    const frags = Array.from(this.fragments.values()).map((f) => ({
      id: f.id, taskId: f.taskId, parentTaskId: f.parentTaskId, rootTaskId: f.rootTaskId, project: f.project, title: f.title,
      level: f.stats.level, status: f.stats.status, hitCount: f.stats.hitCount, emphasisCount: num(f.stats.emphasisCount, 0),
      rawWeight: f.stats.rawWeight, normalizedWeight: f.stats.normalizedWeight, lastHitAt: f.stats.lastHitAt,
      // 派生字段（不落盘、不迁移）：「最近激活」= max(lastHitAt, updatedAt)；updatedAt 覆盖 emphasis/合并等不写 lastHitAt 的激活路径
      lastActiveAt: Math.max(num(f.stats.lastHitAt, 0), num(f.stats.updatedAt, 0)),
      keywords: f.keywords, facts: (f.facts || []).map((x) => ({ id: x.id, kind: x.kind, level: x.level, text: x.text })), links: f.links,
    }));
    return { stats: this.stats(), index: this.index, fragments: frags };
  }
}

module.exports = {
  MemoryStore,
  levelFactor,
  halfLife,
  rawWeight,
  normalizeWeights,
  recencyDecay,
  cueMatchScore,
  errorSignature,
  extractEntities,
  extractKeywords,
  // 任务类型（落点 #6：登记表优先 + 内置回退，memory-store 侧唯一口径，供 selftest 断言）
  taskTypesOf,
  SCHEMA,
  INDEX_SCHEMA,
  LEVEL_FACTORS,
  HALF_LIFE,
  DEFAULT_OPTS,
};
