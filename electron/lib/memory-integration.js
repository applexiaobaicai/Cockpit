'use strict';
/**
 * 记忆碎片接入层（T2）：把 MemoryStore（electron/lib/memory-store.js）接到 orchestrator 的
 * 派发 / 结果落盘 / 回调 / 工作回合上下文的必要节点上，单独成文件，避免继续撑大 orchestrator.js。
 *
 * 设计对应 docs/cockpit-memory-fragmentation-plan.md：
 *  - §3.3 检索：retrieveCues 打分（runId 3.0 / project 2.0 / 标题关键词 1.5 / 内容 1.0），Top-K 3；
 *  - §5 注入格式：buildActivationBlock（≤6000 字符、最多 3 碎片），只作为请求内临时消息，不写历史；
 *  - §4 集成点：dispatch 建碎片、onRunFinished 回写结果、routeCallback 命中激活、buildModelContext 注入；
 *  - 隔离：MemoryStore 构造在 <conductorDir> 下，conductorId 由调用方传入，绝不硬编码 ~/.cockpit；
 *  - 失败不阻塞：本模块所有公开方法都 try/catch 吞异常（写 memory-error.log），失败即退回“无注入/无记忆”。
 *
 * 甄别规则（用户硬要求：绝不把工作全量内容塞给下级任务）：
 *  1) cue 只取当前任务自己的 project / title / prompt 关键词 / runId；
 *  2) retrieveCues 命中后，再按 match_i 二次筛：只有 project(2.0) / runId(3.0) / 标题关键词(1.5)
 *     及以上的命中才允许注入，纯“内容词重叠”(1.0) 一律淘汰；
 *  3) 排除当前任务自身碎片（避免把任务本身当上下文回灌），最多 3 个、总长 ≤ budgetChars；
 *  4) 工作的 messages / memory.json 全量内容不进入注入块。
 */
const fs = require('fs');
const path = require('path');
const { MemoryStore, rawWeight, normalizeWeights } = require('./memory-store');

const ACTIVATION_BUDGET_CHARS = 6000; // 文档 §5 / §11
const MAX_ACTIVATED_FRAGMENTS = 3;    // 文档 §5 / §11
const RELEVANCE_MIN_MATCH = 1.5;      // 标题关键词级及以上才算“相关”（project 2.0 / runId 3.0）
const CUE_LIMIT = 10;                 // 单次检索最多送多少个 cue
const BLOCK_CACHE_MAX = 32;           // 激活块文本小缓存上限（防无限堆内存）
const STORE_CACHE_MAX = 16;           // 每 orchestrator 进程最多缓存的 conductor 存储器数
const RETRIEVE_MIN_SCORE = 0.05;      // 见下方说明：池内归一化后硬性 0.8 阈值会把唯一相关碎片也滤掉
// M3b 强调检测关键词表（文档 §3.2 只写「关键词 + 重复事实」未给词表；集中在此，opts.emphasisKeywords 可覆盖）
// 只保留“专指强调”的词：M3b 验收收紧——移除过宽的「必须」「重点」（普通约束句如“这条必须做”“重点是性能”
// 不算强调），避免误触发 markEmphasis 导致等级/命中虚高。
const EMPHASIS_KEYWORDS = ['记住', '牢记', '切记', '别忘了', '别忘记', '不要忘了', '一定要', '务必', '反复强调'];

// 泛词（对“相关性”没有区分度）：不进入线索，避免把无关任务当成相关碎片注入
const STOPWORDS = new Set([
  '目标', '任务', '验收', '标准', '验收标准', '要求', '说明', '内容', '只允许', '允许', '修改', '禁止',
  '必须', '目录', '文件', '代码', '实现', '完成', '测试', '通过', '检查', '处理', '继续', '相关',
  '需要', '可以', '以及', '然后', '这个', '那个', '问题', '注意', '输出', '结论', '摘要', '参数',
  '结果', '失败', '成功', '全部', '以下', '其中', '完整', '简短', '中文', '回复', '项目', '路径',
  '命令', '验证', '退出码', '报告', '最终', '补充', 'the', 'and', 'for', 'with', 'that', 'this',
  'from', 'file', 'files', 'test', 'tests', 'use', 'run', 'not', 'all', 'new',
]);

function isStopword(w) {
  const t = String(w || '').trim().toLowerCase();
  if (!t) return true;
  if (STOPWORDS.has(t)) return true;
  // 与泛词互为子串（如“检查”“标准”）也视为无区分度
  for (const sw of STOPWORDS) {
    if (sw.length >= 2 && (t === sw || sw.includes(t) && t.length <= 2)) return true;
  }
  return false;
}

function memoryEnabled(opts) {
  if (opts && opts.enabled != null) return !!opts.enabled;
  const env = process.env.MEMORY_FRAGMENTS_ENABLED;
  if (env == null || env === '') return true;
  return !/^(0|false|off|no)$/i.test(String(env).trim());
}

/** 关键词切分：英文词 + 中文整段与 2-gram（确定性、无模型调用） */
function tokenize(text, limit) {
  const s = String(text || '');
  const out = [];
  const seen = new Set();
  const add = (w) => {
    const t = String(w || '').trim().toLowerCase();
    if (!t || t.length < 2 || seen.has(t) || isStopword(t)) return;
    seen.add(t);
    out.push(t.slice(0, 32));
  };
  for (const w of s.match(/[A-Za-z0-9_.\-]{2,}/g) || []) add(w);
  for (const rawSeg of s.match(/[\u4e00-\u9fa5]{2,}/g) || []) {
    // 按虚词切段：避免“的检查单模板”把“检查单模板”粘成一整段而丢掉
    for (const seg of rawSeg.split(/[的了和与请把将被就都很还再又]/).filter((x) => x.length >= 2)) {
      if (seg.length <= 8) add(seg);
      for (let i = 0; i + 2 <= seg.length; i++) add(seg.slice(i, i + 2));
    }
  }
  return out.slice(0, limit || 12);
}

/**
 * 当前任务的线索：project 路径 + runId + 标题关键词（只取本任务自己的信息）。
 * 刻意不取 prompt 正文/泛词——prompt 里到处是“目标/只允许修改/目录”这类词，
 * 会把完全无关的任务也拉成“相关”，违反“绝不把工作全量内容塞给下级任务”。
 */
function buildTaskCues(run) {
  const r = run || {};
  const cues = [];
  if (r.project) cues.push(String(r.project));
  if (r.id) cues.push(String(r.id));
  if (r.title) cues.push(String(r.title).slice(0, 80));
  const toks = tokenize(String(r.title || ''), CUE_LIMIT);
  for (const t of toks) cues.push(t);
  const uniqCues = [];
  for (const c of cues) {
    const v = String(c || '').trim();
    if (v && v.length >= 2 && !uniqCues.includes(v)) uniqCues.push(v);
  }
  return uniqCues.slice(0, CUE_LIMIT);
}

/** 一轮工作消息的线索：首条任务消息/回调文本里的关键词与 run_xxx 标识 */
function buildTurnCues(msg) {
  // T2-fix（方案 B）：剔除系统生成的回调字段 `run=<runId>`——该 run 的激活已由 callbackActivation
  // 按 runId 精确完成，不再参与 turn 线索检索，避免同一回调把同一碎片再命中一次；
  // 真实用户消息里直接写 run_xxx 仍会被检索（功能不做没）。
  const text = String(msg || '').replace(/\brun\s*=\s*run_[A-Za-z0-9_]+/gi, ' ');
  const cues = [];
  for (const m of text.match(/run_[A-Za-z0-9_]+/g) || []) cues.push(m);
  for (const t of tokenize(text, CUE_LIMIT)) cues.push(t);
  const uniqCues = [];
  for (const c of cues) {
    const v = String(c || '').trim();
    if (v && v.length >= 2 && !uniqCues.includes(v)) uniqCues.push(v);
  }
  return uniqCues.slice(0, CUE_LIMIT);
}

/**
 * 强调检测（M3b）：把消息按句切分，含强调关键词的句子作为「被强调事实」（≤3 条、每条截断 200 字符）。
 * 不在本函数去重：重复事实（同句再出现）交给 markEmphasis 按 text 累加 emphasisCount。
 * @returns {Array<{text: string}>}
 */
function detectEmphasis(msg, keywords) {
  const text = String(msg || '');
  if (!text.trim()) return [];
  const list = Array.isArray(keywords) && keywords.length ? keywords : EMPHASIS_KEYWORDS;
  const kws = list.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean);
  if (!kws.length) return [];
  const out = [];
  for (const seg of text.split(/[\r\n。！!？?；;]+/)) {
    const s = seg.replace(/\s+/g, ' ').trim();
    if (!s) continue;
    const low = s.toLowerCase();
    if (!kws.some((k) => low.includes(k))) continue;
    out.push({ text: s.slice(0, 200) });
    if (out.length >= 3) break;
  }
  return out;
}

class MemoryIntegration {
  /**
   * @param {string} conductorDir 该工作的独立目录（orchestrator.conductorDir(id)）
   * @param {string} conductorId  工作 id（隔离键）
   * @param {object} opts { enabled, budgetChars, maxFragments, retrieveMinScore, relevanceMinMatch, storeFactory, storeOpts }
   */
  constructor(conductorDir, conductorId, opts) {
    this.conductorDir = String(conductorDir || '');
    this.conductorId = String(conductorId || '');
    this.opts = Object.assign({}, opts || {});
    this.enabled = memoryEnabled(this.opts) && !!this.conductorDir && !!this.conductorId;
    this.store = null;
    this.broken = false; // 初始化失败后熔断，避免每次派发都重复抛错
    this.blocks = new Map(); // 激活块文本小缓存（key → block），LRU 上限 BLOCK_CACHE_MAX
    this.errors = 0;
  }

  _fail(where, err) {
    this.errors += 1;
    try {
      const file = path.join(this.conductorDir || '.', 'memory-error.log');
      fs.appendFileSync(file, `[${new Date().toISOString()}] ${where}: ${String((err && err.stack) || err)}\n`, 'utf8');
    } catch {
      /* 日志失败也吞掉：记忆层不得影响主链路 */
    }
  }

  _store() {
    if (!this.enabled || this.broken) return null;
    if (this.store) return this.store;
    try {
      const factory = this.opts.storeFactory;
      const store =
        typeof factory === 'function'
          ? factory(this.conductorDir, this.conductorId, this.opts.storeOpts || {})
          : new MemoryStore(this.conductorDir, this.conductorId, this.opts.storeOpts || {});
      if (!store) throw new Error('MemoryStore 创建失败');
      if (typeof store.init === 'function') store.init(); // init() 内部已 load()
      else if (typeof store.load === 'function') store.load();
      this.store = store;
      return store;
    } catch (e) {
      this._fail('init', e);
      this.broken = true;
      return null;
    }
  }

  /** M5c-1：落掉本工作 store 里待合并的 hit 计数写回（幂等、不抛；异常记 memory-error.log） */
  flush() {
    try {
      const s = this.store;
      if (!s || typeof s.flush !== 'function') return { flushed: 0 };
      return s.flush();
    } catch (e) {
      this._fail('flush', e);
      return { flushed: 0 };
    }
  }

  _cacheGet(key) {
    if (!this.blocks.has(key)) return '';
    const v = this.blocks.get(key);
    this.blocks.delete(key);
    this.blocks.set(key, v);
    return v;
  }

  _cacheSet(key, value) {
    if (!value) return;
    if (this.blocks.has(key)) this.blocks.delete(key);
    this.blocks.set(key, value);
    while (this.blocks.size > BLOCK_CACHE_MAX) {
      const first = this.blocks.keys().next();
      if (first.done) break;
      this.blocks.delete(first.value);
    }
  }

  _budgetChars() {
    const b = Number(this.opts.budgetChars);
    return Number.isFinite(b) && b > 0 ? Math.floor(b) : ACTIVATION_BUDGET_CHARS;
  }

  _maxFragments() {
    const m = Number(this.opts.maxFragments);
    return Number.isFinite(m) && m > 0 ? Math.min(MAX_ACTIVATED_FRAGMENTS, Math.floor(m)) : MAX_ACTIVATED_FRAGMENTS;
  }

  /**
   * 派发新任务：为本任务建碎片（summary/facts/keywords/entities/stats 由 MemoryStore 抽取）。
   * 续跑/唤醒（resumeFromTaskId 有值）：不重复建碎片，只挂靠到原碎片。
   * 返回 { fragmentId, fragmentTaskId } 或 null；任何异常都吞掉返回 null。
   */
  recordTask(run, info) {
    const o = info || {};
    const store = this._store();
    if (!store || !run) return null;
    try {
      const resumeId = o.resumeFromTaskId ? String(o.resumeFromTaskId) : '';
      if (resumeId) {
        const frag = (store.getFragmentByTaskId && (store.getFragmentByTaskId(resumeId) || store.getFragmentById(resumeId))) || null;
        if (frag) {
          run.fragmentId = frag.id;
          run.fragmentTaskId = frag.taskId;
          return { fragmentId: frag.id, fragmentTaskId: frag.taskId, resumed: true };
        }
      }
      const frag = store.createTaskFragment(run, {
        prompt: run.prompt || '',
        title: run.title || '',
        project: run.project || '',
        parentFragmentId: o.parentFragmentId || undefined,
        contextSlice: o.contextSlice,
      });
      if (!frag) return null;
      run.fragmentId = frag.id;
      run.fragmentTaskId = frag.taskId;
      return { fragmentId: frag.id, fragmentTaskId: frag.taskId, resumed: false };
    } catch (e) {
      this._fail('recordTask', e);
      return null;
    }
  }

  /** 运行结束（含 error/aborted/interrupted 中断路径）：把状态/结果/错误写回碎片 */
  recordRunResult(run) {
    const store = this._store();
    if (!store || !run) return null;
    try {
      const taskId = run.fragmentTaskId || run.id;
      if (!taskId) return null;
      const status = String(run.status || '');
      const isFail = status && status !== 'done';
      const patch = { runId: run.id };
      if (isFail && !String(run.result || '').trim()) {
        // 中断/失败且无输出：写入占位说明，保证碎片里留下可回溯的收尾
        patch.error = run.error || `运行结束状态=${status}（无输出占位）`;
      } else if (isFail) {
        patch.error = run.error || `运行结束状态=${status}`;
      } else {
        patch.result = String(run.result || '').slice(0, 2000);
        if (!String(run.result || '').trim()) patch.summary = `（空输出占位）run=${run.id} 状态=${status}`;
      }
      return store.updateFragmentResult(taskId, patch);
    } catch (e) {
      this._fail('recordRunResult', e);
      return null;
    }
  }

  /**
   * 甄别 → 激活 → 生成激活块。
   * cues：线索列表；excludeIds：必须排除的碎片 id（例如任务自身碎片）。
   * 返回 { block, activated } —— 失败/无相关碎片时返回 { block: '', activated: [] }。
   */
  _activateByCues(cues, { reason, turnId, excludeIds, cue } = {}) {
    const store = this._store();
    const empty = { block: '', activated: [] };
    if (!store) return empty;
    const list = (Array.isArray(cues) ? cues : [cues]).filter((c) => c && String(c).trim());
    if (!list.length) return empty;
    try {
      // 注：MemoryStore.retrieveCues 的 cueScore 含“候选池内归一化权重 p_i”，多候选时天然量级很小；
      // 硬性 0.8 阈值会把唯一相关碎片也滤掉，故这里用低 minScore 取候选，再用 match_i ≥ RELEVANCE_MIN_MATCH
      // 做真正的“相关性甄别”（见文件头说明）。
      const minScore = Number.isFinite(Number(this.opts.retrieveMinScore)) ? Number(this.opts.retrieveMinScore) : RETRIEVE_MIN_SCORE;
      const minMatch = Number.isFinite(Number(this.opts.relevanceMinMatch)) ? Number(this.opts.relevanceMinMatch) : RELEVANCE_MIN_MATCH;
      const hits = store.retrieveCues(list, { limit: CUE_LIMIT, minScore, turnId }) || [];
      const excluded = new Set((excludeIds || []).filter(Boolean).map(String));
      const screened = hits
        .filter((h) => h && h.fragmentId && !excluded.has(String(h.fragmentId)))
        .filter((h) => Number(h.match) >= minMatch)
        .slice(0, this._maxFragments());
      if (!screened.length) return empty;
      const activated = store.activate(
        screened.map((h) => ({ fragmentId: h.fragmentId, cue: h.cue, reason: reason || 'cue' })),
        { cue: cue != null ? cue : (screened[0] && screened[0].cue) || null, turnId, reason: reason || 'cue' },
      ) || [];
      // M4b：激活后回调（orchestrator 用它同步提升 refs 引用这些碎片的长期记忆条目权重）；失败不影响激活
      if (activated.length && typeof this.opts.onActivated === 'function') {
        try {
          this.opts.onActivated(this.conductorId, activated.map((a) => a && a.fragmentId).filter(Boolean));
        } catch (e) {
          this._fail('onActivated', e);
        }
      }
      const block = store.buildActivationBlock(activated, { budgetChars: this._budgetChars() }) || '';
      return { block: String(block).slice(0, this._budgetChars()), activated };
    } catch (e) {
      this._fail('activateByCues', e);
      return empty;
    }
  }

  /** 派发/唤醒下级任务时的激活块：只注入与本任务相关的历史碎片（不含本任务自身碎片） */
  taskActivation(run, info) {
    const o = info || {};
    if (!this.enabled || !run) return '';
    try {
      const exclude = [];
      if (!o.includeOwnFragment && run.fragmentId) exclude.push(run.fragmentId);
      const cues = buildTaskCues(run);
      // M5c-2b：缓存 key 带 store.revision —— 索引/碎片状态变化后即失效，不再命中旧激活块文本
      const st = this._store();
      const rev = st && Number.isFinite(Number(st.revision)) ? Number(st.revision) : -1;
      const key = `task:${this.conductorId}:${run.id}:${run.project || ''}:${this._budgetChars()}:r${rev}`;
      const cached = this._cacheGet(key);
      if (cached) return cached;
      const { block } = this._activateByCues(cues, {
        reason: o.reason || 'dispatch',
        turnId: o.turnId || `dispatch:${run.id}`,
        excludeIds: exclude,
        cue: run.project || run.title || null,
      });
      this._cacheSet(key, block);
      return block;
    } catch (e) {
      this._fail('taskActivation', e);
      return '';
    }
  }

  /** 回调动作为激活线索：按 fromRun 的碎片激活（精确 runId 命中），返回激活块（给工作本轮用） */
  callbackActivation(fromRun, info) {
    const o = info || {};
    const empty = { block: '', activatedIds: [] };
    if (!this.enabled || !fromRun) return empty;
    try {
      const fragId = fromRun.fragmentId || (fromRun.id ? `frag_${fromRun.id}` : '');
      const cues = [String(fromRun.id || '')].filter(Boolean);
      if (fromRun.project) cues.push(String(fromRun.project));
      const { block, activated } = this._activateByCues(cues, {
        reason: o.reason || 'callback',
        turnId: o.turnId || `cb:${fromRun.id}`,
        excludeIds: o.excludeIds || [],
        cue: fromRun.id || fragId || null,
      });
      // T2-fix（方案 A）：把本轮已激活的碎片 id 一并返回，供 directTurn 的 turn 线索检索去重，
      // 避免同一次回调对同一碎片重复计命中（hitCount +2）。
      const activatedIds = (activated || []).map((a) => String((a && (a.fragmentId || a.id)) || '')).filter(Boolean);
      return { block: block || '', activatedIds };
    } catch (e) {
      this._fail('callbackActivation', e);
      return empty;
    }
  }

  /** 工作回合：用本轮消息关键词做线索检索（无关键词/无匹配 → 不注入） */
  turnActivation(conductor, msg, info) {
    const o = info || {};
    if (!this.enabled) return '';
    try {
      const cues = buildTurnCues(msg);
      if (!cues.length) return '';
      const { block } = this._activateByCues(cues, {
        reason: o.reason || 'cue',
        turnId: o.turnId || `turn:${Date.now().toString(36)}`,
        excludeIds: o.excludeIds || [],
        cue: cues[0],
      });
      return block;
    } catch (e) {
      this._fail('turnActivation', e);
      return '';
    }
  }

  /**
   * 为一段被强调文本找目标碎片：优先已含同文事实的碎片（重复事实），否则取 queryIndex 最相关的一个；
   * 找不到返回 null（调用方不写盘）。只读：queryIndex/getFragmentById 都不落盘。
   */
  _findEmphasisTarget(store, text) {
    let best = null;
    for (const tok of tokenize(text, 6)) {
      const res = store.queryIndex({ text: tok, limit: 5 });
      const rows = res && Array.isArray(res.fragments) ? res.fragments : [];
      for (const r of rows) {
        if (!r || !r.id || !(r.score == null || r.score > 0)) continue;
        const frag = typeof store.getFragmentById === 'function' ? store.getFragmentById(r.id) : null;
        if (frag && Array.isArray(frag.facts) && frag.facts.some((f) => f && String(f.text) === text)) {
          return { fragmentId: r.id, factId: null };
        }
        if (!best || Number(r.score) > Number(best.score)) best = { fragmentId: r.id, factId: null, score: Number(r.score) };
      }
    }
    return best;
  }

  /**
   * 工作回合强调检测（M3b）：用户消息含强调关键词 / 重复事实 → store.markEmphasis
   * （emphasisCount++、level↑ 封顶 maxLevel、写 hits.jsonl type:'emphasis'），返回激活块（无则 ''）。
   * 只在用户消息路径调用（不进 recall，保证 M3a 只读语义）；无强调词/无相关碎片 → 不写盘。
   */
  emphasisActivation(conductor, msg, info) {
    const o = info || {};
    if (!this.enabled) return '';
    try {
      const items = detectEmphasis(msg, this.opts.emphasisKeywords);
      if (!items.length) return '';
      const store = this._store();
      if (!store) return '';
      const done = new Map(); // 同一条消息内重复同一事实 → 走 { fragmentId, factId }
      const marked = [];
      for (const it of items) {
        let target = done.get(it.text);
        if (!target) {
          target = this._findEmphasisTarget(store, it.text);
          if (!target) continue;
        }
        const em = store.markEmphasis(target, { text: it.text, source: 'user_emphasis', now: o.now });
        if (!em) continue;
        done.set(it.text, { fragmentId: em.fragmentId, factId: em.fact.id });
        marked.push(em);
      }
      if (!marked.length) return '';
      return store.buildActivationBlock(
        marked.map((em) => ({ fragmentId: em.fragmentId, cue: String((em.fact && em.fact.text) || '').slice(0, 60), reason: o.reason || 'emphasis' })),
        { budgetChars: this._budgetChars() },
      ) || '';
    } catch (e) {
      this._fail('emphasis', e);
      return '';
    }
  }

  /**
   * 只读检索（recall_memory 工具用）：按 query/text 在本工作自己的碎片里找，
   * 返回与 T2 一致的“任务记忆激活”块 + 命中碎片 id。
   * - 隔离：只查 this.conductorDir / this.conductorId 的碎片，忽略入参里任何 conductorId/conductorDir；
   * - 只读：不调 store.activate / retrieveCues（不写 hits.jsonl、不改 hitCount/等级/去重状态），不写历史；
   * - 预算：block ≤ 6000 字符、碎片 ≤ 3（与 T2 一致）。
   * opts: { query | text, limit?, budget? } -> { block, ids, count }
   */
  recall(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const empty = { block: '', ids: [], count: 0 };
    const store = this._store();
    if (!store) return empty;
    try {
      const text = String(o.query != null ? o.query : (o.text != null ? o.text : '')).trim();
      if (!text) return empty;
      const cap = this._maxFragments();
      const wantLimit = Number(o.limit);
      const limit = Math.max(1, Math.min(cap, Number.isFinite(wantLimit) && wantLimit > 0 ? Math.floor(wantLimit) : cap));
      const wantBudget = Number(o.budget);
      const budget = Math.max(0, Math.min(ACTIVATION_BUDGET_CHARS, Number.isFinite(wantBudget) && wantBudget > 0 ? Math.floor(wantBudget) : this._budgetChars()));
      if (budget <= 0) return empty;
      // M5c-2b：系统记忆文本块小缓存（key 含全部影响输出的入参 + store.revision）；
      // 命中直接返回上次结果，只读语义不变（不写 hits.jsonl / 不动 _lastTurn 去重 / 不改 store 状态）
      const rev = Number.isFinite(Number(store.revision)) ? Number(store.revision) : -1;
      const key = `recall:${this.conductorId}:${limit}:${budget}:r${rev}:${text}`;
      const cached = this._cacheGet(key);
      if (cached && typeof cached === 'object' && Array.isArray(cached.ids)) return cached;
      // 只读索引查询：text 走 cueMatchScore 打分；不写盘、不写 hits、不触发 activate 去重
      const res = store.queryIndex({ text, limit });
      const rows = (res && Array.isArray(res.fragments) ? res.fragments : []).filter((f) => f && f.id && (f.score == null || f.score > 0)).slice(0, limit);
      if (!rows.length) {
        const none = { block: '', ids: [], count: 0 };
        this._cacheSet(key, none);
        return none;
      }
      const ids = rows.map((f) => String(f.id));
      const block = store.buildActivationBlock(
        ids.map((id) => ({ fragmentId: id, cue: text.slice(0, 60), reason: 'recall_memory' })),
        { budgetChars: budget },
      ) || '';
      const out = { block: String(block).slice(0, budget), ids, count: ids.length };
      this._cacheSet(key, out);
      return out;
    } catch (e) {
      this._fail('recall', e);
      return empty;
    }
  }
}

/** 每个 orchestrator 一个：按 conductorId 缓存 MemoryIntegration（LRU 上限 STORE_CACHE_MAX） */
class MemoryManager {
  constructor(opts) {
    this.opts = Object.assign({}, opts || {});
    this.byConductor = new Map();
  }

  forConductor(conductorDir, conductorId) {
    const cid = String(conductorId || '');
    if (!cid || !conductorDir) return null;
    const key = `${cid}::${conductorDir}`;
    if (this.byConductor.has(key)) {
      const it = this.byConductor.get(key);
      this.byConductor.delete(key);
      this.byConductor.set(key, it);
      return it;
    }
    const it = new MemoryIntegration(conductorDir, cid, this.opts);
    this.byConductor.set(key, it);
    while (this.byConductor.size > STORE_CACHE_MAX) {
      const first = this.byConductor.keys().next();
      if (first.done) break;
      const evicted = this.byConductor.get(first.value);
      // M5c-1：淘汰前先落掉待合并的 hit 计数写回，避免随实例丢弃
      try { if (evicted && typeof evicted.flush === 'function') evicted.flush(); } catch { /* ignore */ }
      this.byConductor.delete(first.value);
    }
    return it;
  }

  /** M5c-1：对所有已缓存的工作落掉待合并写回（回合结束/退出前可全量调用） */
  flushAll() {
    let flushed = 0;
    for (const it of this.byConductor.values()) {
      try {
        const r = it && typeof it.flush === 'function' ? it.flush() : null;
        if (r && Number.isFinite(Number(r.flushed))) flushed += Number(r.flushed);
      } catch { /* ignore */ }
    }
    return { flushed };
  }

  reset() {
    this.flushAll(); // M5c-1：清空前先落盘
    this.byConductor.clear();
  }
}

// 门面转发：权重计算（唯一真值 memory-store.rawWeight / normalizeWeights，参数口径不变）
function rawWeightOf(memory, now) {
  return rawWeight(memory, now, {});
}

function normalizeWeightsOf(items) {
  return normalizeWeights(items);
}

module.exports = {
  MemoryIntegration,
  MemoryManager,
  createManager: (opts) => new MemoryManager(opts),
  rawWeightOf,
  normalizeWeightsOf,
  buildTaskCues,
  buildTurnCues,
  detectEmphasis,
  tokenize,
  memoryEnabled,
  ACTIVATION_BUDGET_CHARS,
  MAX_ACTIVATED_FRAGMENTS,
  RELEVANCE_MIN_MATCH,
  EMPHASIS_KEYWORDS,
  BLOCK_CACHE_MAX,
  STORE_CACHE_MAX,
};
