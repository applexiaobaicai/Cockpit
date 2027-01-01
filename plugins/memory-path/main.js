'use strict';
/**
 * 记忆路径可视化插件（只读）
 *
 * 数据来源（全部只读；不创建目录、不写文件、不调用 memory-store 的任何写方法）：
 *   <root>/conductors/<cid>/memory/hits.jsonl            命中/激活/强调审计（memory-store.js:305,680-687）
 *   <root>/conductors/<cid>/memory/fragments/frag_*.json  任务记忆碎片（memory-store.js:303,562-578）
 *   <root>/conductors/<cid>/memory.json                   长期记忆摘要（orchestrator.js:724）
 *   <root>/conductors/<cid>/messages.json                 会话（仅取 recall_memory 的工具调用与结果长度）
 *   <root>/conductors.json                                工作列表 {activeId, list:[{id,name}]}
 *   root 默认 ~/.cockpit/orchestrator（orchestrator.js:148-150）；可用环境变量 COCKPIT_ORCHESTRATOR_ROOT 覆盖（自测用）
 *
 * 字符数口径（已定稿）：
 *   recall_memory 工具结果块 → 真实字符数（messages.json 里 role:"tool" 的 content，
 *     UTF-16 长度，与 orchestrator.js:2656 `String(txt).slice(0, 6000)` 同一量纲）→ charsSource: 'recorded'
 *   自动注入的激活块（cue 轮次 / dispatch / 回调）→ 从不落盘（orchestrator.js:1378）→
 *     injectedChars: null, injectedCharsSource: 'unrecorded'，只另给预算上限 budgetChars（memory-store.js:55）
 *   折叠/归档（dormant/archived）发生时刻 → 无审计事件、无时间戳，只知当前 status/updatedAt
 *     → 不产出事件节点，记在返回值的 unrecorded[] 清单（{field, reason, current}）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// 与 memory-store.js:55,56 的口径常量（下列是缺省值；真值由宿主经 ctx.memoryConstants() 下发）
let ACTIVATION_BUDGET_CHARS = 6000;
let MAX_ACTIVATED_FRAGMENTS = 3;
let HIT_LEVEL_THRESHOLDS = [2, 5, 10]; // memory-store.js:56 hitLevelThresholds
let MAX_LEVEL = 5; // memory-store.js DEFAULT_OPTS.maxLevel（等级封顶，流程图文案由它派生）

const MAX_HITS_BYTES = 16 * 1024 * 1024; // 单份 hits.jsonl 读取上限（超出只读尾部并标 truncated）
const MAX_MSG_BYTES = 640 * 1024 * 1024; // messages.json 扫描上限（超出直接跳过并说明）
const MSG_CHUNK = 4 * 1024 * 1024;
const MSG_OVERLAP = 512 * 1024;

let HOST_ORCH_ROOT = ''; // 宿主经 ctx.orchestratorRoot() 注入（缺省仍回退 ~/.cockpit/orchestrator）

function orchRoot() {
  const env = String(process.env.COCKPIT_ORCHESTRATOR_ROOT || '').trim();
  return env || HOST_ORCH_ROOT || path.join(os.homedir(), '.cockpit', 'orchestrator');
}

function conductorsDir() {
  return path.join(orchRoot(), 'conductors');
}

// 只接受安全 id（防路径穿越）：字母数字 _ . -
function safeId(v) {
  const s = String(v == null ? '' : v).trim();
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(s) ? s : '';
}

function conductorDir(cid) {
  const id = safeId(cid);
  if (!id || id.startsWith('_')) return '';
  return path.join(conductorsDir(), id);
}

function memoryDir(cid) {
  const dir = conductorDir(cid);
  return dir ? path.join(dir, 'memory') : '';
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readTextSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function statSafe(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

/* --------------------------------- 数据读取 --------------------------------- */

// 工作索引：conductors.json → {activeId, list:[{id,name}]}
function conductorIndex() {
  const raw = readJsonSafe(path.join(orchRoot(), 'conductors.json'));
  const list = raw && Array.isArray(raw.list) ? raw.list : [];
  const names = new Map();
  for (const it of list) {
    const id = safeId(it && it.id);
    if (id) names.set(id, String((it && it.name) || id));
  }
  return { names, activeId: safeId(raw && raw.activeId) };
}

function conductorIds() {
  const idx = conductorIndex();
  const set = new Set(idx.names.keys());
  try {
    for (const ent of fs.readdirSync(conductorsDir(), { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const id = safeId(ent.name);
      if (id && !id.startsWith('_')) set.add(id);
    }
  } catch {
    /* 目录不存在：按空处理，不创建 */
  }
  return { ids: [...set].sort(), idx };
}

function parseHitLines(lines) {
  const records = [];
  let corrupt = 0;
  for (const line of lines) {
    const t = String(line || '').trim();
    if (!t) continue;
    try {
      const r = JSON.parse(t);
      if (r && typeof r === 'object') records.push(r);
      else corrupt += 1;
    } catch {
      corrupt += 1;
    }
  }
  return { records, corrupt };
}

// 只读 hits.jsonl（无轮转；优先整读，整读失败时才回退到 16MB 尾部只读并显式标 truncated）
function loadHits(cid) {
  const file = path.join(memoryDir(cid), 'hits.jsonl');
  const st = statSafe(file);
  if (!st) {
    return { ok: false, exists: false, file, bytes: null, lines: null, truncated: false, corrupt: 0, records: [], note: 'hits.jsonl 不存在（该工作尚无命中审计）' };
  }
  const full = readTextSafe(file);
  if (full != null) {
    const raw = full.split('\n').filter((l) => l.trim());
    const { records, corrupt } = parseHitLines(raw);
    return { ok: true, exists: true, file, bytes: st.size, lines: raw.length, truncated: false, corrupt, records, note: '' };
  }
  const readLen = Math.min(st.size, MAX_HITS_BYTES);
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(readLen);
      fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
      const text = buf.toString('utf8');
      const body = text.slice(text.indexOf('\n') + 1); // 丢掉可能被截断的首行
      const { records, corrupt } = parseHitLines(body.split('\n'));
      return { ok: true, exists: true, file, bytes: st.size, lines: null, truncated: true, corrupt, records, note: '文件超过读取上限，仅读尾部；lines 未统计' };
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return { ok: false, exists: true, file, bytes: st.size, lines: null, truncated: false, corrupt: 0, records: [], note: 'hits.jsonl 读取失败：' + String((e && e.message) || e) };
  }
}

function loadFragments(cid) {
  const dir = path.join(memoryDir(cid), 'fragments');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    names = [];
  }
  const list = [];
  let corrupt = 0;
  for (const n of names) {
    const f = readJsonSafe(path.join(dir, n));
    if (!f || typeof f !== 'object' || !f.id) {
      corrupt += 1;
      continue;
    }
    list.push(f);
  }
  return { dir, list, corrupt };
}

function sumFragment(f) {
  const st = f.stats || {};
  return {
    id: String(f.id || ''),
    taskId: String(f.taskId || ''),
    title: String(f.title || ''),
    project: String(f.project || ''),
    kind: String(f.kind || ''),
    level: Number.isFinite(Number(st.level)) ? Number(st.level) : null,
    status: String(st.status || '') || null,
    hitCount: Number.isFinite(Number(st.hitCount)) ? Number(st.hitCount) : null,
    emphasisCount: Number.isFinite(Number(st.emphasisCount)) ? Number(st.emphasisCount) : null,
    lastHitAt: Number.isFinite(Number(st.lastHitAt)) ? Number(st.lastHitAt) : null,
    createdAt: Number.isFinite(Number(st.createdAt)) ? Number(st.createdAt) : null,
    updatedAt: Number.isFinite(Number(st.updatedAt)) ? Number(st.updatedAt) : null,
    rawWeight: Number.isFinite(Number(st.rawWeight)) ? Number(st.rawWeight) : null,
    normalizedWeight: Number.isFinite(Number(st.normalizedWeight)) ? Number(st.normalizedWeight) : null,
    facts: Array.isArray(f.facts) ? f.facts.length : null,
    links: Array.isArray(f.links) ? f.links.length : null,
  };
}

function distOf(list, key) {
  const out = {};
  for (const it of list) {
    const k = it[key] == null || it[key] === '' ? '(空)' : String(it[key]);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/* --------------------------------- 视图 A：调用链 --------------------------------- */

function turnKind(turnId) {
  const t = String(turnId || '');
  if (!t) return 'unknown';
  if (t.startsWith('cb:')) return 'callback';
  if (t.startsWith('dispatch:')) return 'dispatch';
  if (t.startsWith('turn:')) return 'turn';
  return 'cue';
}

function turnRunId(turnId) {
  const t = String(turnId || '');
  if (t.startsWith('cb:')) return t.slice(3);
  if (t.startsWith('dispatch:')) return t.slice(9);
  return null;
}

function buildChain(cid, limit) {
  const hits = loadHits(cid);
  const frags = loadFragments(cid);
  const titleById = new Map(frags.list.map((f) => [String(f.id), String(f.title || '')]));
  const turns = new Map();
  for (const r of hits.records) {
    const turnId = String(r.turnId == null ? '' : r.turnId);
    const key = turnId || '(无 turnId)';
    if (!turns.has(key)) {
      turns.set(key, { turnId: key, kind: turnKind(turnId), runId: turnRunId(turnId), firstTs: null, lastTs: null, activates: [], retrieves: [], emphasis: [], other: 0 });
    }
    const t = turns.get(key);
    const ts = Number.isFinite(Number(r.ts)) ? Number(r.ts) : null;
    if (ts != null) {
      if (t.firstTs == null || ts < t.firstTs) t.firstTs = ts;
      if (t.lastTs == null || ts > t.lastTs) t.lastTs = ts;
    }
    if (r.type === 'activate') {
      t.activates.push({
        ts,
        fragmentId: String(r.fragmentId || ''),
        fragmentTitle: titleById.get(String(r.fragmentId || '')) || '',
        taskId: String(r.taskId || ''),
        cue: r.cue == null ? null : String(r.cue),
        reason: r.reason == null ? null : String(r.reason),
        hitCount: Number.isFinite(Number(r.hitCount)) ? Number(r.hitCount) : null,
        level: Number.isFinite(Number(r.level)) ? Number(r.level) : null,
        deduped: r.deduped === true,
        // 自动注入块从不落盘（orchestrator.js:1378）：字符数无记录，只给预算上限
        injectedChars: null,
        injectedCharsSource: 'unrecorded',
        budgetChars: ACTIVATION_BUDGET_CHARS,
      });
    } else if (r.type === 'retrieve') {
      t.retrieves.push({
        ts,
        cues: Array.isArray(r.cues) ? r.cues.slice(0, 12) : [],
        limit: Number.isFinite(Number(r.limit)) ? Number(r.limit) : null,
        minScore: Number.isFinite(Number(r.minScore)) ? Number(r.minScore) : null,
        candidates: Number.isFinite(Number(r.candidates)) ? Number(r.candidates) : null,
        hitIds: Array.isArray(r.hitIds) ? r.hitIds.map(String) : [],
        scores: Array.isArray(r.scores) ? r.scores.map(Number) : [],
      });
    } else if (r.type === 'emphasis') {
      t.emphasis.push({
        ts,
        fragmentId: String(r.fragmentId || ''),
        factId: r.factId == null ? null : String(r.factId),
        text: r.text == null ? null : String(r.text).slice(0, 200),
        source: r.source == null ? null : String(r.source),
        emphasisCount: Number.isFinite(Number(r.emphasisCount)) ? Number(r.emphasisCount) : null,
        level: Number.isFinite(Number(r.level)) ? Number(r.level) : null,
      });
    } else {
      t.other += 1;
    }
  }
  const max = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 40));
  const all = [...turns.values()].sort((a, b) => (Number(b.lastTs) || 0) - (Number(a.lastTs) || 0));
  return {
    ok: true,
    conductorId: safeId(cid),
    hitsMeta: { file: hits.file, exists: hits.exists, bytes: hits.bytes, lines: hits.lines, truncated: hits.truncated, corrupt: hits.corrupt, note: hits.note },
    turnCount: all.length,
    turns: all.slice(0, max),
    truncated: all.length > max,
    budgetChars: ACTIVATION_BUDGET_CHARS,
    notes: [
      '自动注入的激活块（cue 轮次 / dispatch / 回调）从未落盘，字符数一律 injectedCharsSource=unrecorded（electron/lib/orchestrator.js:1378）',
      'recall_memory 是只读检索，不写 hits.jsonl（electron/lib/memory-integration.js:451-459），其调用点走「recall_memory 工具调用」扫描',
    ],
  };
}

/* --------------------------- 关系图：轮次 → 碎片（node-link） --------------------------- */

function intInRange(v, dflt, lo, hi) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}

/**
 * 调用链关系图（只读）：
 *   节点 kind='round'    ← hits.jsonl 按 turnId 聚合（最近 limit 个轮次）
 *   节点 kind='fragment' ← 窗口内被激活的碎片，按窗口内激活次数取 Top-K；
 *                          level/status/hitCountCurrent 取自 memory/fragments/frag_*.json
 *   边 round→fragment    ← 同一 turnId 下该碎片的 activate 记录条数与去重条数
 * 视觉编码字段都在 meta.encodings 里声明（面板图例直接读它，避免两处不一致）。
 */
function buildChainGraph(cid, opts) {
  const o = opts || {};
  const maxRounds = intInRange(o.limit, 12, 1, 30);
  const maxFrags = intInRange(o.maxFragments, 12, 1, 30);
  const hits = loadHits(cid);
  const frags = loadFragments(cid);
  const fragFileById = new Map(frags.list.map((f) => [String(f.id), f]));
  const chain = buildChain(cid, maxRounds);
  const roundsIn = chain.turns || [];

  // 全量激活过的碎片集合（用于「共 M」与截断说明，不受窗口影响）
  const allActivated = new Set();
  for (const r of hits.records) {
    if (r.type === 'activate' && r.fragmentId) allActivated.add(String(r.fragmentId));
  }

  // 窗口内按碎片聚合（只用窗口内真实 activate 记录）
  const agg = new Map();
  for (const t of roundsIn) {
    for (const a of t.activates) {
      const key = a.fragmentId || '(未知碎片)';
      let e = agg.get(key);
      if (!e) {
        e = { fragmentId: key, activations: 0, deduped: 0, lastTs: null, hitCountAtLast: null, levelAtLast: null, reasons: new Set() };
        agg.set(key, e);
      }
      e.activations += 1;
      if (a.deduped) e.deduped += 1;
      if (a.ts != null && (e.lastTs == null || a.ts > e.lastTs)) e.lastTs = a.ts;
      if (a.hitCount != null) e.hitCountAtLast = e.hitCountAtLast == null ? a.hitCount : Math.max(e.hitCountAtLast, a.hitCount);
      if (a.level != null) e.levelAtLast = e.levelAtLast == null ? a.level : Math.max(e.levelAtLast, a.level);
      if (a.reason) e.reasons.add(String(a.reason));
    }
  }
  const litFrags = [...agg.values()].sort(
    (x, y) => y.activations - x.activations || (y.hitCountAtLast || 0) - (x.hitCountAtLast || 0) || String(x.fragmentId).localeCompare(String(y.fragmentId)),
  );
  const shownFrags = litFrags.slice(0, maxFrags);
  const shownSet = new Set(shownFrags.map((f) => f.fragmentId));

  const nodes = [];
  for (const t of roundsIn) {
    const ids = new Set(t.activates.map((a) => a.fragmentId));
    nodes.push({
      id: 'turn:' + t.turnId,
      kind: 'round',
      label: t.turnId,
      turnId: t.turnId,
      turnKind: t.kind,
      runId: t.runId || null,
      firstTs: t.firstTs,
      lastTs: t.lastTs,
      epoch: t.kind === 'callback' ? '回调唤醒' : t.kind === 'dispatch' ? '任务派发' : t.kind === 'turn' ? '会话回合' : t.kind === 'cue' ? '线索激活' : '未分类',
      activations: t.activates.length,
      retrieves: t.retrieves.length,
      emphasis: t.emphasis.length,
      fragmentCount: ids.size,
      // 该轮注入字符数未落盘 → 显式未记录（只给预算上限）
      injectedChars: null,
      injectedCharsSource: 'unrecorded',
      budgetChars: ACTIVATION_BUDGET_CHARS,
      source: 'memory/hits.jsonl（type=retrieve|activate|emphasis，按 turnId 分组）',
    });
  }
  for (const f of shownFrags) {
    const file = fragFileById.get(f.fragmentId) || null;
    const fs2 = (file && file.stats) || {};
    const hasFile = !!file;
    nodes.push({
      id: 'frag:' + f.fragmentId,
      kind: 'fragment',
      label: hasFile ? String(file.title || f.fragmentId) : f.fragmentId,
      fragmentId: f.fragmentId,
      taskId: hasFile ? String(file.taskId || '') : '',
      title: hasFile ? String(file.title || '') : '',
      level: Number.isFinite(Number(fs2.level)) ? Number(fs2.level) : f.levelAtLast,
      status: fs2.status == null ? null : String(fs2.status),
      hitCount: Number.isFinite(Number(fs2.hitCount)) ? Number(fs2.hitCount) : f.hitCountAtLast,
      hitCountAtLastActivation: f.hitCountAtLast,
      lastHitAt: Number.isFinite(Number(fs2.lastHitAt)) ? Number(fs2.lastHitAt) : f.lastTs,
      emphasisCount: Number.isFinite(Number(fs2.emphasisCount)) ? Number(fs2.emphasisCount) : null,
      normalizedWeight: Number.isFinite(Number(fs2.normalizedWeight)) ? Number(fs2.normalizedWeight) : null,
      windowActivations: f.activations,
      windowDeduped: f.deduped,
      reasons: [...f.reasons],
      hasFragmentFile: hasFile,
      source: hasFile
        ? 'memory/fragments/' + f.fragmentId + '.json（stats）+ memory/hits.jsonl（窗口内 activate）'
        : 'memory/hits.jsonl（碎片文件缺失，仅用审计记录）',
    });
  }

  const edges = [];
  for (const t of roundsIn) {
    const perFrag = new Map();
    for (const a of t.activates) {
      const key = a.fragmentId || '(未知碎片)';
      if (!shownSet.has(key)) continue;
      let e = perFrag.get(key);
      if (!e) {
        e = { activations: 0, deduped: 0, hitCountAt: null, levelAt: null, cues: [], reasons: [] };
        perFrag.set(key, e);
      }
      e.activations += 1;
      if (a.deduped) e.deduped += 1;
      if (a.hitCount != null) e.hitCountAt = e.hitCountAt == null ? a.hitCount : Math.max(e.hitCountAt, a.hitCount);
      if (a.level != null) e.levelAt = e.levelAt == null ? a.level : Math.max(e.levelAt, a.level);
      if (a.cue && !e.cues.includes(a.cue)) e.cues.push(String(a.cue).slice(0, 80));
      if (a.reason && !e.reasons.includes(a.reason)) e.reasons.push(String(a.reason));
    }
    for (const [fragId, e] of perFrag) {
      edges.push({
        id: 'e:' + t.turnId + '->' + fragId,
        from: 'turn:' + t.turnId,
        to: 'frag:' + fragId,
        activations: e.activations,
        deduped: e.deduped,
        hitsCounted: e.activations - e.deduped,
        hitCountAt: e.hitCountAt,
        levelAt: e.levelAt,
        cues: e.cues.slice(0, 3),
        reasons: e.reasons,
        allDeduped: e.deduped === e.activations,
        // 边上的注入字符数：自动注入块从不落盘 → 未记录（画面用虚线表达）
        injectedChars: null,
        injectedCharsSource: 'unrecorded',
        source: 'memory/hits.jsonl（同 turnId 的 activate 记录条数）',
      });
    }
  }

  const roundsShown = roundsIn.length;
  const roundsTotal = chain.turnCount || 0;
  const truncated = roundsTotal > roundsShown || litFrags.length > shownFrags.length;
  const reasons = [];
  if (roundsTotal > roundsShown) reasons.push(`轮次只画最近 ${roundsShown} / 共 ${roundsTotal} 个（limit=${maxRounds}）`);
  if (litFrags.length > shownFrags.length) reasons.push(`碎片只画窗口内激活次数 Top-${shownFrags.length} / 共 ${litFrags.length} 个（maxFragments=${maxFrags}）`);

  return {
    ok: true,
    conductorId: safeId(cid),
    generatedAt: Date.now(),
    nodes,
    edges,
    meta: {
      rounds: { shown: roundsShown, total: roundsTotal },
      fragments: { shown: shownFrags.length, totalActivatedAllTime: allActivated.size, knownFragmentFiles: frags.list.length },
      truncated,
      truncatedReasons: reasons,
      limits: { maxRounds, maxFragments: maxFrags },
      empty: nodes.length === 0 || edges.length === 0,
      hitsMeta: chain.hitsMeta,
      budgetChars: ACTIVATION_BUDGET_CHARS,
      // 视觉编码声明（面板图例直接读这里，保证「图例 ↔ 真实字段」同源）
      encodings: {
        roundNodeRadius: { field: 'nodes[].activations（该轮 activate 记录条数）', scale: 'linear', source: 'memory/hits.jsonl' },
        fragmentNodeRadius: { field: 'nodes[].hitCount（碎片累计命中）', scale: 'log(1+x)', source: 'memory/fragments/frag_*.json stats.hitCount（缺失时用 hits.jsonl hitCountAtLastActivation）' },
        nodeColor: { field: 'nodes[].status', categories: ['active', 'dormant', 'archived'], source: 'memory/fragments/frag_*.json stats.status' },
        nodeLabel: { field: 'nodes[].level（碎片）', source: 'memory/fragments/frag_*.json stats.level' },
        edgeWidth: { field: 'edges[].activations（同 turnId 同碎片的 activate 条数）', scale: 'linear', source: 'memory/hits.jsonl' },
        edgeOpacity: { field: 'edges[].activations', scale: 'linear', source: 'memory/hits.jsonl' },
        edgeDashed: { meaning: '未记录：本次注入字符数无记录（自动注入块从不落盘，electron/lib/orchestrator.js:1378）', field: 'edges[].injectedChars === null', source: 'memory/hits.jsonl（缺 injectedChars 字段）' },
        edgeDotted: { meaning: '仅同轮去重激活（不计命中）', field: 'edges[].allDeduped === true', source: 'memory/hits.jsonl deduped' },
      },
      unrecorded: [
        '每轮的注入字符数（injectedChars=null）：自动注入的激活块从不落盘（electron/lib/orchestrator.js:1378），仅有预算上限 6000 字符',
        'recall_memory 的调用不计入 hits.jsonl（只读，electron/lib/memory-integration.js:451-459），故不出现在本关系图',
      ],
      notes: chain.notes,
    },
  };
}

/* ------------------------------ messages.json 扫描 ------------------------------ */

// 在 buf 里从 start（指向 JSON 字符串第一个内容字节）向后走，返回结束引号的下标；找不到返回 -1
function scanJsonStringEnd(buf, start) {
  let i = start;
  const n = buf.length;
  while (i < n) {
    const b = buf[i];
    if (b === 0x5c) {
      i += 2;
      continue;
    }
    if (b === 0x22) return i;
    i += 1;
  }
  return -1;
}

// rawStart 指向字符串内容首字节，rawEnd 指向结束引号；解析时把起始引号一起带上
function decodeRawString(buf, rawStart, rawEnd) {
  try {
    const txt = buf.slice(Math.max(0, rawStart - 1), rawEnd + 1).toString('utf8');
    const v = JSON.parse(txt);
    return typeof v === 'string' ? v : '';
  } catch {
    return null;
  }
}

/**
 * 流式只读扫描 messages.json：
 *   1) 找出所有 recall_memory 的 function 调用（id + arguments）
 *   2) 找出所有 role:"tool" 结果（tool_call_id → content 字符数），按 id 配对
 * 返回 { ok, bytes, calls:[{toolCallId, query, limit, budget, resultChars, charsSource, resultHead}] }
 */
// recall_memory 结果块字符数汇总（真值，仅统计 charsSource=recorded 的调用）
function charsStatsOf(list) {
  const vals = list.map((c) => c.resultChars).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!vals.length) return { count: 0, min: null, median: null, max: null, sum: null, mean: null };
  const sum = vals.reduce((s, v) => s + v, 0);
  return {
    count: vals.length,
    min: vals[0],
    median: vals[Math.floor(vals.length / 2)],
    max: vals[vals.length - 1],
    sum,
    mean: Math.round((sum / vals.length) * 100) / 100,
  };
}

function scanRecallCalls(cid) {
  const file = path.join(conductorDir(cid), 'messages.json');
  const st = statSafe(file);
  if (!st) return { ok: false, file, bytes: null, calls: [], note: 'messages.json 不存在' };
  if (st.size > MAX_MSG_BYTES) {
    return { ok: false, file, bytes: st.size, calls: [], note: 'messages.json 超过扫描上限（' + MAX_MSG_BYTES + ' 字节），已跳过' };
  }
  const CALL_MARK = Buffer.from('"name":"recall_memory","arguments":"', 'utf8');
  const TOOL_MARK = Buffer.from('"role":"tool","tool_call_id":"', 'utf8');
  const CONTENT_MARK = Buffer.from('","content":"', 'utf8');
  const ID_MARK = Buffer.from('{"id":"', 'utf8');

  const calls = [];
  const callIndex = new Map();
  const seenCall = new Set(); // 携带重扫时按 id/参数去重，避免同一条被记两次
  const results = new Map();
  let boundaryRetries = 0; // 跨块边界携带重扫次数（不丢记录，仅统计）
  let droppedRecords = 0; // 真正丢掉的记录数（只可能出现在文件末尾被截断的畸形字符串）
  let buf = Buffer.alloc(0);
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    for (let pos = 0; pos < st.size; pos += MSG_CHUNK) {
      const len = Math.min(MSG_CHUNK, st.size - pos);
      const chunk = Buffer.allocUnsafe(len);
      fs.readSync(fd, chunk, 0, len, pos);
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const isLast = pos + len >= st.size;
      const scanEnd = isLast ? buf.length : Math.max(0, buf.length - MSG_OVERLAP);
      // carryFrom：本轮结束后缓冲要从哪里保留。默认 scanEnd；若某条记录跨过 scanEnd，
      // 就把起点前移该记录起点，下一轮重扫它（否则这一条会被整条丢弃）。
      let carryFrom = scanEnd;
      let p = 0;
      // ---- recall_memory 调用 ----
      while (true) {
        const at = buf.indexOf(CALL_MARK, p);
        if (at < 0 || at >= scanEnd) break;
        const rawStart = at + CALL_MARK.length;
        const rawEnd = scanJsonStringEnd(buf, rawStart);
        if (rawEnd < 0 || rawEnd > scanEnd) {
          if (isLast) droppedRecords += 1;
          else {
            // 切在「调用记录本身」上时，回扫起点必须退到本记录的 {"id":" 前缀，
            // 否则下一轮 lastIndexOf(ID_MARK, at) 取不到 id，这条调用与结果配不上（漏计）
            const recIdAt = buf.lastIndexOf(ID_MARK, at);
            carryFrom = Math.min(carryFrom, recIdAt >= 0 ? recIdAt : at);
            boundaryRetries += 1;
          }
          break;
        }
        // 往前找本次调用的 id
        const idAt = buf.lastIndexOf(ID_MARK, at);
        let id = '';
        if (idAt >= 0) {
          const idStart = idAt + ID_MARK.length;
          const idEnd = buf.indexOf(0x22, idStart);
          if (idEnd > idStart && idEnd < at) id = buf.slice(idStart, idEnd).toString('utf8');
        }
        const argText = decodeRawString(buf, rawStart, rawEnd) || '';
        let args = {};
        try {
          args = JSON.parse(argText);
        } catch {
          args = {};
        }
        const rec = {
          toolCallId: id,
          query: args && args.query != null ? String(args.query) : '',
          limit: args && Number.isFinite(Number(args.limit)) ? Number(args.limit) : null,
          budget: args && Number.isFinite(Number(args.budget)) ? Number(args.budget) : null,
        };
        const callKey = id || 'args:' + argText;
        if (!seenCall.has(callKey)) {
          seenCall.add(callKey);
          calls.push(rec);
        }
        if (id) callIndex.set(id, rec);
        p = rawEnd + 1;
      }
      // ---- tool 结果 ----
      p = 0;
      while (true) {
        const at = buf.indexOf(TOOL_MARK, p);
        if (at < 0 || at >= scanEnd) break;
        const idStart = at + TOOL_MARK.length;
        const idEnd = buf.indexOf(0x22, idStart);
        if (idEnd < 0 || idEnd > scanEnd) {
          if (isLast) droppedRecords += 1;
          else {
            carryFrom = Math.min(carryFrom, at);
            boundaryRetries += 1;
          }
          break;
        }
        const id = buf.slice(idStart, idEnd).toString('utf8');
        const cm = buf.slice(idEnd, idEnd + CONTENT_MARK.length);
        if (!cm.equals(CONTENT_MARK)) {
          p = idEnd + 1;
          continue;
        }
        const rawStart = idEnd + CONTENT_MARK.length;
        const rawEnd = scanJsonStringEnd(buf, rawStart);
        if (rawEnd < 0 || rawEnd > scanEnd) {
          if (isLast) droppedRecords += 1;
          else {
            carryFrom = Math.min(carryFrom, at);
            boundaryRetries += 1;
          }
          break;
        }
        const content = decodeRawString(buf, rawStart, rawEnd);
        results.set(id, {
          chars: content == null ? null : content.length,
          head: content == null ? '' : content.slice(0, 120),
          charsSource: content == null ? 'unrecorded' : 'recorded',
        });
        p = rawEnd + 1;
      }
      if (!isLast) buf = buf.slice(carryFrom);
    }
  } catch (e) {
    return { ok: false, file, bytes: st.size, calls: [], note: 'messages.json 扫描失败：' + String((e && e.message) || e) };
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  const outCalls = calls.map((c) => {
    const r = results.get(c.toolCallId) || null;
    const recChars = c.budget != null ? Math.min(ACTIVATION_BUDGET_CHARS, Math.max(0, c.budget)) : ACTIVATION_BUDGET_CHARS;
    return {
      toolCallId: c.toolCallId,
      query: c.query,
      limit: c.limit,
      budget: c.budget,
      resultChars: r ? r.chars : null,
      charsSource: r ? r.charsSource : 'unrecorded',
      resultHead: r ? r.head : '',
      budgetUpperBound: recChars,
    };
  });
  return {
    ok: true,
    file,
    bytes: st.size,
    scannedFully: droppedRecords === 0,
    boundaryRetries,
    droppedRecords,
    callCount: outCalls.length,
    matched: outCalls.filter((c) => c.charsSource === 'recorded').length,
    charsStats: charsStatsOf(outCalls),
    calls: outCalls.slice(0, 200),
    note: droppedRecords
      ? '文件末尾有 ' + droppedRecords + ' 条记录字符串未闭合，已丢失（scannedFully=false）'
      : boundaryRetries
        ? '跨块边界记录已携带重扫 ' + boundaryRetries + ' 次（无丢失）'
        : '',
  };
}

/* ------------------------------ 视图 B：单碎片时间线 ------------------------------ */

function buildTimeline(cid, fragmentId) {
  const fid = safeId(fragmentId) || String(fragmentId || '').trim();
  if (!fid) return { ok: false, error: '缺少 fragmentId' };
  const file = path.join(memoryDir(cid), 'fragments', fid + '.json');
  const frag = readJsonSafe(file);
  if (!frag) return { ok: false, error: '碎片不存在或无法解析：' + fid };
  const st = frag.stats || {};
  const hits = loadHits(cid);
  const fragKey = String(frag.id);
  // retrieve 记录没有 fragmentId 字段（只有 hitIds 数组），单独按 hitIds 认领
  const mine = hits.records.filter((r) => {
    if (String(r.fragmentId || '') === fragKey) return true;
    if (r.type === 'retrieve' && Array.isArray(r.hitIds) && r.hitIds.map(String).includes(fragKey)) return true;
    return false;
  });
  mine.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));

  const events = [];
  events.push({
    ts: Number.isFinite(Number(st.createdAt)) ? Number(st.createdAt) : null,
    kind: 'create',
    label: '创建碎片（写入 fragments/' + fragKey + '.json）',
    detail: 'taskId=' + String(frag.taskId || '') + ' · 初始等级未单独记录（stats.level 为当前值 L' + String(Number(st.level) || 1) + '）',
    source: 'fragments/' + fragKey + '.json stats.createdAt',
    charsSource: null,
    injectedChars: null,
  });
  // 等级变化：只在 hits 事件里能看出前后差，故按时间升序累进比较
  let curLevel = null;
  const bumpLevel = (lv, ts, source) => {
    if (lv == null) return;
    if (curLevel == null) {
      curLevel = lv;
      return;
    }
    if (lv > curLevel) {
      events.push({
        ts,
        kind: 'upgrade',
        label: '等级升级 L' + curLevel + ' → L' + lv,
        detail: '升级阈值 hitLevelThresholds=' + JSON.stringify(HIT_LEVEL_THRESHOLDS) + '（memory-store.js:56）',
        source,
        charsSource: null,
        injectedChars: null,
      });
      curLevel = lv;
    }
  };
  for (const r of mine) {
    const ts = Number.isFinite(Number(r.ts)) ? Number(r.ts) : null;
    if (r.type === 'retrieve') {
      events.push({
        ts,
        kind: 'retrieve',
        label: '成为召回候选（retrieve 命中）',
        detail: 'cues=' + JSON.stringify((Array.isArray(r.cues) ? r.cues : []).slice(0, 5)) + ' · turnId=' + String(r.turnId == null ? '' : r.turnId),
        source: 'hits.jsonl type=retrieve（hitIds 含本碎片）',
        charsSource: null,
        injectedChars: null,
      });
      continue;
    }
    if (r.type === 'emphasis') {
      const lv = Number.isFinite(Number(r.level)) ? Number(r.level) : null;
      events.push({
        ts,
        kind: 'emphasis',
        label: '被用户强调（emphasisCount=' + String(r.emphasisCount == null ? '?' : r.emphasisCount) + '）',
        detail: String(r.text == null ? '' : r.text).slice(0, 200) + (lv != null ? ' · L' + lv : ''),
        source: 'hits.jsonl type=emphasis',
        charsSource: null,
        injectedChars: null,
      });
      bumpLevel(lv, ts, 'hits.jsonl type=emphasis（前后 level 差）');
      continue;
    }
    if (r.type === 'activate') {
      const lv = Number.isFinite(Number(r.level)) ? Number(r.level) : null;
      const deduped = r.deduped === true;
      events.push({
        ts,
        kind: deduped ? 'activate-deduped' : 'activate',
        label: deduped ? '同轮重复激活（不计命中）' : '被激活（命中）',
        detail:
          'reason=' + String(r.reason == null ? '' : r.reason) +
          ' · cue=' + String(r.cue == null ? '' : r.cue).slice(0, 80) +
          ' · hitCount=' + String(r.hitCount == null ? '?' : r.hitCount) +
          ' · L' + String(lv == null ? '?' : lv) +
          ' · turnId=' + String(r.turnId == null ? '' : r.turnId),
        source: 'hits.jsonl type=activate',
        // 自动注入块字符数未落盘（orchestrator.js:1378）
        injectedChars: null,
        injectedCharsSource: 'unrecorded',
        budgetChars: ACTIVATION_BUDGET_CHARS,
        level: lv,
      });
      if (!deduped) bumpLevel(lv, ts, 'hits.jsonl type=activate（前后 level 差）');
      continue;
    }
  }
  events.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));

  const hitCount = Number.isFinite(Number(st.hitCount)) ? Number(st.hitCount) : null;
  const level = Number.isFinite(Number(st.level)) ? Number(st.level) : null;
  let nextThreshold = null;
  if (hitCount != null) {
    nextThreshold = HIT_LEVEL_THRESHOLDS.find((t) => t > hitCount);
    if (nextThreshold === undefined) nextThreshold = null;
  }
  return {
    ok: true,
    conductorId: safeId(cid),
    file: 'fragments/' + String(frag.id) + '.json',
    fragment: {
      id: String(frag.id || ''),
      taskId: String(frag.taskId || ''),
      title: String(frag.title || ''),
      project: String(frag.project || ''),
      level,
      status: st.status == null ? null : String(st.status),
      hitCount,
      emphasisCount: Number.isFinite(Number(st.emphasisCount)) ? Number(st.emphasisCount) : null,
      lastHitAt: Number.isFinite(Number(st.lastHitAt)) ? Number(st.lastHitAt) : null,
      createdAt: Number.isFinite(Number(st.createdAt)) ? Number(st.createdAt) : null,
      updatedAt: Number.isFinite(Number(st.updatedAt)) ? Number(st.updatedAt) : null,
      rawWeight: Number.isFinite(Number(st.rawWeight)) ? Number(st.rawWeight) : null,
      normalizedWeight: Number.isFinite(Number(st.normalizedWeight)) ? Number(st.normalizedWeight) : null,
      facts: (Array.isArray(frag.facts) ? frag.facts : []).slice(0, 12).map((x) => ({ id: String(x.id || ''), kind: String(x.kind || ''), level: Number(x.level) || null, text: String(x.text || '').slice(0, 200) })),
      links: (Array.isArray(frag.links) ? frag.links : []).slice(0, 12).map((x) => ({ target: String(x.target || ''), relation: String(x.relation || ''), weight: Number(x.weight) })),
    },
    eventCount: events.length,
    events,
    nextLevelAt: nextThreshold == null ? null : { hitCount: nextThreshold, note: '按 memory-store.js:56 hitLevelThresholds 推导（派生值）' },
    hitsMeta: { lines: hits.lines, truncated: hits.truncated, corrupt: hits.corrupt },
    unrecorded: [
      { field: '折叠/归档发生时刻', reason: 'decayAndNormalize 只改 status、不写 hits 审计（memory-store.js:994-1023）', current: { status: st.status == null ? null : String(st.status), updatedAt: Number.isFinite(Number(st.updatedAt)) ? Number(st.updatedAt) : null } },
      { field: '每次激活实际注入的字符数', reason: '激活块只在请求内存在、不写回任何文件（electron/lib/orchestrator.js:1378）', current: { injectedChars: null, budgetChars: ACTIVATION_BUDGET_CHARS } },
    ],
  };
}

/* --------------------------------- 视图 C：流程图 --------------------------------- */

// 静态调度流程图：全部节点/边都标出代码事实锚点（file + symbol，行号由符号名检索得出），selftest 逐条校验锚点真实存在

// 工程根（本文件在 plugins/memory-path/ 下）：锚点里的 file 相对工程根
const ANCHOR_ROOT = path.join(__dirname, '..', '..');

// 锚点只存 symbol（目标文件里唯一的一行代码片段）；行号每次由检索得出，目标文件上方增删行不会再让锚点失效
function locateAnchorLines(file, symbol) {
  try {
    const lines = fs.readFileSync(path.join(ANCHOR_ROOT, file), 'utf8').split('\n');
    const hits = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (symbol && lines[i].includes(symbol)) hits.push(i + 1);
    }
    return hits;
  } catch {
    return [];
  }
}

function flowSpec() {
  const nodes = [
    { id: 'task', label: '新任务建碎片', detail: 'frag_<taskId>.json 落盘 + index.json 更新', evidence: [{ file: 'electron/lib/memory-store.js', symbol: 'createTaskFragment(run, info) {', hint: 'createTaskFragment' }] },
    { id: 'cue', label: '线索抽取（cue）', detail: '任务线索 / 用户消息线索 / 强调检测', evidence: [{ file: 'electron/lib/memory-integration.js', symbol: 'function buildTaskCues(run) {', hint: 'buildTaskCues' }, { file: 'electron/lib/memory-integration.js', symbol: 'function buildTurnCues(msg) {', hint: 'buildTurnCues' }, { file: 'electron/lib/memory-integration.js', symbol: 'function detectEmphasis(msg, keywords) {', hint: 'detectEmphasis' }] },
    { id: 'retrieve', label: '检索 Top-K', detail: 'cueScore = match × p × recency × link 加成', evidence: [{ file: 'electron/lib/memory-store.js', symbol: 'retrieveCues(cues, options) {', hint: 'retrieveCues' }] },
    { id: 'screen', label: '相关性甄别', detail: 'match 阈值过滤 + 排除已激活 + 截到 maxActivations=3', evidence: [{ file: 'electron/lib/memory-integration.js', symbol: 'const screened = hits', hint: 'screened' }] },
    { id: 'activate', label: '激活（命中）', detail: 'hitCount++ / lastHitAt / 同轮去重 / dormant→active 复活', evidence: [{ file: 'electron/lib/memory-store.js', symbol: 'activate(ids, options) {', hint: 'activate(' }, { file: 'electron/lib/memory-store.js', symbol: 'frag.stats.hitCount = num(frag.stats.hitCount, 0) + 1;', hint: 'hitCount' }, { file: 'electron/lib/memory-store.js', symbol: "if (frag.stats.status === 'dormant' || frag.stats.status === 'archived') frag.stats.status = 'active';", hint: "'active'" }] },
    { id: 'upgrade', label: '等级升级 L1→L' + String(MAX_LEVEL), detail: '命中/强调阈值触发，weight 随等级放大', evidence: [{ file: 'electron/lib/memory-store.js', symbol: '_recomputeLevel(frag, now) {', hint: '_recomputeLevel' }, { file: 'electron/lib/memory-store.js', symbol: 'hitLevelThresholds: [2, 5, 10], // 命中升级阈值', hint: 'hitLevelThresholds' }] },
    { id: 'link', label: '共现 links', detail: '同轮多碎片互相加权（上限 1.0）', evidence: [{ file: 'electron/lib/memory-store.js', symbol: 'linkFragments(fromId, toId, relation, weight) {', hint: 'linkFragments' }] },
    { id: 'audit', label: 'hits.jsonl 审计', detail: '每行一条 JSON：retrieve / activate / emphasis', evidence: [{ file: 'electron/lib/memory-store.js', symbol: '_appendHit(event) {', hint: '_appendHit' }, { file: 'electron/lib/memory-store.js', symbol: "this._appendHit({ type: 'activate', fragmentId: frag.id, taskId: frag.taskId, cue: o.cue != null ? o.cue : (item.meta.cue", hint: "'activate'" }] },
    { id: 'block', label: '激活块拼装', detail: '≤6000 字符 · ≤3 碎片 · ≤12 条 fact', evidence: [{ file: 'electron/lib/memory-store.js', symbol: 'buildActivationBlock(activated, options) {', hint: 'buildActivationBlock' }, { file: 'electron/lib/memory-store.js', symbol: 'budgetChars: 6000,     // 激活块预算', hint: 'budgetChars' }] },
    { id: 'injectTask', label: '注入下级任务提示词', detail: '拼进 run.execPrompt（该字段不持久化）', evidence: [{ file: 'electron/lib/orchestrator/dispatch.js', symbol: 'run.execPrompt =', hint: 'run.execPrompt' }, { file: 'electron/lib/orchestrator.js', symbol: 'persistedRun(r) {', hint: 'persistedRun' }] },
    { id: 'injectTurn', label: '注入主会话请求', detail: '插在最新 user 消息前，从不写回 messages.json', evidence: [{ file: 'electron/lib/orchestrator/conversation.js', symbol: 'if (activationBlock) {', hint: 'activationBlock' }, { file: 'electron/lib/orchestrator/conversation.js', symbol: '// 激活块按文档 §5 插在触发本次回复的最新 user 消息之前；只在请求里存在，不写回 messages.json', hint: '不写回' }] },
    { id: 'recall', label: 'recall_memory（只读）', detail: '不写 hits.jsonl、不改 hitCount', evidence: [{ file: 'electron/lib/orchestrator.js', symbol: 'case "recall_memory": {', hint: 'recall_memory' }, { file: 'electron/lib/memory-integration.js', symbol: 'recall(opts) {', hint: 'recall(opts)' }] },
    { id: 'query', label: '只读索引查询', detail: 'queryIndex 不落盘', evidence: [{ file: 'electron/lib/memory-store.js', symbol: 'queryIndex(query) {', hint: 'queryIndex' }] },
    { id: 'fold', label: '回合结束折叠/衰减', detail: '半衰期衰减 + 池内归一化', evidence: [{ file: 'electron/lib/orchestrator.js', symbol: 'runTurnEndMemory(c) {', hint: 'runTurnEndMemory' }, { file: 'electron/lib/memory-store.js', symbol: 'decayAndNormalize(now) {', hint: 'decayAndNormalize' }] },
    { id: 'archive', label: '休眠/归档', detail: 'active → dormant → archived（只降不升）', evidence: [{ file: 'electron/lib/memory-store.js', symbol: 'decayAndNormalize(now) {', hint: 'decayAndNormalize' }] },
    { id: 'consolidate', label: '长期记忆融合', detail: '带 refs 的条目与碎片融合', evidence: [{ file: 'electron/lib/memory-store.js', symbol: 'consolidate(memoryEntries, options) {', hint: 'consolidate' }] },
    { id: 'budget', label: '预算淘汰 + 落盘', detail: '按归一化权重降级/淘汰，写 memory.json', evidence: [{ file: 'electron/lib/orchestrator.js', symbol: 'applyMemoryBudget(c) {', hint: 'applyMemoryBudget' }, { file: 'electron/lib/orchestrator.js', symbol: "return path.join(this.conductorDir(id), 'memory.json');", hint: 'memory.json' }] },
  ];
  // 证据锚点：symbol → 检索得到的实际行号（唯一命中才算定位成功，否则 line=null）
  for (const n of nodes) {
    n.evidence = (n.evidence || []).map((ev) => {
      const hits = locateAnchorLines(ev.file, ev.symbol);
      return { file: ev.file, symbol: ev.symbol, line: hits.length === 1 ? hits[0] : null, hint: ev.hint };
    });
  }
  const edges = [
    { from: 'task', to: 'cue', label: '任务标题/项目作线索' },
    { from: 'cue', to: 'retrieve' },
    { from: 'retrieve', to: 'screen' },
    { from: 'screen', to: 'activate' },
    { from: 'activate', to: 'upgrade', label: '阈值达成' },
    { from: 'activate', to: 'link', label: '同轮多碎片' },
    { from: 'activate', to: 'audit' },
    { from: 'screen', to: 'block' },
    { from: 'block', to: 'injectTask', label: 'dispatch / 唤醒' },
    { from: 'block', to: 'injectTurn', label: 'cue 轮次 / 回调' },
    { from: 'recall', to: 'query' },
    { from: 'query', to: 'block' },
    { from: 'activate', to: 'fold', label: '回合结束' },
    { from: 'fold', to: 'archive' },
    { from: 'fold', to: 'consolidate' },
    { from: 'consolidate', to: 'budget' },
  ];
  return {
    ok: true,
    source: 'code-facts',
    nodes,
    edges,
    budget: { activationBudgetChars: ACTIVATION_BUDGET_CHARS, maxActivatedFragments: MAX_ACTIVATED_FRAGMENTS, hitLevelThresholds: HIT_LEVEL_THRESHOLDS, evidence: 'electron/lib/memory-store.js:44-66' },
    unrecorded: [
      '自动注入激活块的实际字符数（只存在预算上限；orchestrator.js:1378 明确不落盘）',
      'dormant/archived 状态迁移时刻（decayAndNormalize 只改 status，不写审计）',
    ],
  };
}

/* ---------------------- 指标：记忆缓存节省与效率（只读） ---------------------- */

// tokens 换算显式系数：tokens ≈ 字符数 / CHARS_PER_TOKEN（仅在 UI/接口上标注「估算」）
const CHARS_PER_TOKEN = 2;
const DEFAULT_METRICS_WINDOW_HOURS = 24;

function r2(n) {
  return Math.round(Number(n) * 100) / 100;
}
function r4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

/**
 * 只读指标聚合：
 *  A 组「记忆缓存带来的 token 节省」= 估算，全部显式带系数与基准；
 *     实测部分只有 recall_memory 的工具结果字符数（messages.json）与 hits.jsonl 的 deduped 计数；
 *     自动注入的激活块字符数从不落盘（orchestrator.js:1378）→ 一律 unrecorded，只给预算上限。
 *  B 组「效率提升」= 实测计数 + 显式分母。
 *  promptCache = LLM 侧 usage（ctx.usageSummary），单独一块，不与 A 组混算。
 */
function buildMetrics(cid, opts, usage) {
  const o = opts || {};
  const windowHours = intInRange(o.windowHours, DEFAULT_METRICS_WINDOW_HOURS, 1, 720);
  const now = Date.now();
  const fromTs = now - windowHours * 3600 * 1000;
  const hits = loadHits(cid);
  const frags = loadFragments(cid);

  const actAll = hits.records.filter((r) => r.type === 'activate');
  const actWin = actAll.filter((r) => Number(r.ts) >= fromTs);
  const dedAll = actAll.filter((r) => r.deduped === true);
  const dedWin = actWin.filter((r) => r.deduped === true);
  const retrAll = hits.records.filter((r) => r.type === 'retrieve');
  const retrWin = retrAll.filter((r) => Number(r.ts) >= fromTs);
  const emphAll = hits.records.filter((r) => r.type === 'emphasis');
  const candSum = (list) => list.reduce((s, r) => s + (Number(r.candidates) || 0), 0);
  const hitIdsSum = (list) => list.reduce((s, r) => s + (Array.isArray(r.hitIds) ? r.hitIds.length : 0), 0);
  const withHit = (list) => list.filter((r) => Array.isArray(r.hitIds) && r.hitIds.length > 0).length;

  // 碎片侧实测（memory/fragments/frag_*.json stats）
  let fragHitSum = 0;
  let fragEmphSum = 0;
  for (const f of frags.list) {
    const st = f.stats || {};
    fragHitSum += Number.isFinite(Number(st.hitCount)) ? Number(st.hitCount) : 0;
    fragEmphSum += Number.isFinite(Number(st.emphasisCount)) ? Number(st.emphasisCount) : 0;
  }

  // ---- recall_memory 实测字符数（按需扫描 messages.json；不扫描则显式 unrecorded）----
  let recallBlock;
  if (o.includeRecall) {
    const r = scanRecallCalls(cid);
    if (r.ok && r.matched > 0) {
      recallBlock = { available: true, scanned: true, scannedFully: r.scannedFully !== false, count: r.matched, callCount: r.callCount, chars: r.charsStats, charsSource: 'recorded', note: r.note || '' };
    } else {
      recallBlock = {
        available: false, scanned: true, scannedFully: r.ok ? r.scannedFully !== false : false, count: r.ok ? r.matched : null, callCount: r.ok ? r.callCount : null, chars: null,
        charsSource: 'unrecorded', note: r.ok ? '未取到带字符数的 recall_memory 结果' : (r.note || 'messages.json 扫描失败'),
      };
    }
  } else {
    recallBlock = {
      available: false, scanned: false, scannedFully: true, count: null, callCount: null, chars: null, charsSource: 'unrecorded',
      note: '未扫描 messages.json（点「扫描 recall_memory 并重算」后给出实测字符数；不扫描就不估算）',
    };
  }

  const recallSum = recallBlock.available && recallBlock.chars ? Number(recallBlock.chars.sum) : null;
  const recallMean = recallBlock.available && recallBlock.chars ? Number(recallBlock.chars.mean) : null;
  const recallTokensEst = recallSum == null ? null : r2(recallSum / CHARS_PER_TOKEN);

  // ---- 去重省下的重复注入（次数实测 × 单次字符基准）----
  let baseline = { source: 'none', chars: null, note: '无实测字符基准（未扫描 recall_memory）；不用预算上限冒充实测值，故不估算' };
  if (recallMean != null) {
    baseline = {
      source: 'recall_mean',
      chars: recallMean,
      note: '基准＝recall_memory 工具结果块实测平均字符数（' + recallBlock.chars.count + ' 次实测的算术平均，charSource=recorded）',
    };
  }
  const dedCharsEst = baseline.chars == null ? null : r2(dedAll.length * baseline.chars);
  const dedTokensEst = dedCharsEst == null ? null : r2(dedCharsEst / CHARS_PER_TOKEN);
  const dedWinCharsEst = baseline.chars == null ? null : r2(dedWin.length * baseline.chars);
  const dedWinTokensEst = dedWinCharsEst == null ? null : r2(dedWinCharsEst / CHARS_PER_TOKEN);
  const savedTokensEst = recallTokensEst == null && dedTokensEst == null ? null : r2((recallTokensEst || 0) + (dedTokensEst || 0));

  // ---- prompt cache（LLM 侧 usage，来源 ctx.usageSummary → usage.js summarizeUsage）----
  const promptCache = {
    label: 'LLM 侧 prompt cache（非记忆注入节省，独立统计）',
    source: 'ctx.usageSummary(conductorId) → electron/lib/usage.js summarizeUsage',
    available: false,
    note: '',
    data: null,
  };
  if (usage && typeof usage === 'object') {
    const withUsage = Number(usage.runsWithUsage) || 0;
    const cacheRead = Number(usage.cacheRead) || 0;
    const input = Number(usage.input) || 0;
    const cacheWrite = Number(usage.cacheWrite) || 0;
    const denom = input + cacheRead + cacheWrite;
    if (withUsage > 0 && denom > 0) {
      promptCache.available = true;
      promptCache.data = {
        runs: usage.runs == null ? null : Number(usage.runs),
        runsWithUsage: withUsage,
        steps: usage.steps == null ? null : Number(usage.steps),
        input,
        cacheRead,
        cacheWrite,
        cacheHitRate: usage.cacheHitRate == null ? null : Number(usage.cacheHitRate),
        denominator: denom,
        denominatorNote: 'cacheHitRate = cacheRead / (input + cacheRead + cacheWrite)（electron/lib/usage.js:108-109,222）',
        contextTokens: usage.contextTokens == null ? null : Number(usage.contextTokens),
        latestContextTokens: usage.latestContextTokens == null ? null : Number(usage.latestContextTokens),
      };
    } else {
      promptCache.note = '该工作尚无带 usage 的 run（runsWithUsage=' + withUsage + '）；取不到真实用量，不展示任何数字';
    }
  } else {
    promptCache.note = 'orchestrator 未就绪或未提供 usageSummary → 取不到真实用量，不展示任何数字';
  }

  const candAll = candSum(retrAll);
  const candWin = candSum(retrWin);

  return {
    ok: true,
    conductorId: safeId(cid),
    generatedAt: now,
    window: {
      hours: windowHours,
      fromTs,
      definition: '近 ' + windowHours + ' 小时，按 hits.jsonl 各记录的 ts 过滤；recall_memory 结果块无时间戳 → 不计入窗口',
    },
    tokensFactor: { charsPerToken: CHARS_PER_TOKEN, note: '按 ' + CHARS_PER_TOKEN + ' 字符 ≈ 1 token 估算（未用真实 tokenizer 校准，仅量级参考）' },

    // ============ A 组：token 节省（估算） ============
    A: {
      recallInjection: {
        caliber: '实测字符 → 估算 tokens',
        charsSource: recallBlock.charsSource,
        available: recallBlock.available,
        scanned: recallBlock.scanned,
        scannedFully: recallBlock.scannedFully,
        count: recallBlock.count,
        chars: recallBlock.chars ? { sum: recallBlock.chars.sum, mean: recallBlock.chars.mean, min: recallBlock.chars.min, median: recallBlock.chars.median, max: recallBlock.chars.max } : null,
        tokensEst: recallTokensEst,
        tokensEstNote: recallTokensEst == null ? '字符数未测得 → 不估算' : '估算：' + recallBlock.chars.sum + ' 字符 / ' + CHARS_PER_TOKEN + ' 字符每 token',
        source: 'messages.json 里 recall_memory 的 role:"tool" 结果块长度（实测）+ hits.jsonl 不计 recall',
        note: recallBlock.note,
      },
      autoInjection: {
        caliber: 'unrecorded（只有预算上限）',
        recorded: false,
        injectedChars: null,
        injectedCharsSource: 'unrecorded',
        count: actAll.length,
        windowCount: actWin.length,
        budgetCharsPerInjection: ACTIVATION_BUDGET_CHARS,
        upperBoundChars: actAll.length * ACTIVATION_BUDGET_CHARS,
        upperBoundNote: '上限 = activate 次数 × ' + ACTIVATION_BUDGET_CHARS + ' 字符（budget）；不是实测值，不当作节省',
        source: 'hits.jsonl type=activate 的条数 × memory-store.js:55 budgetChars；字符数本身从不落盘（orchestrator.js:1378）',
      },
      dedupe: {
        caliber: '次数实测 × 单次字符（估算）',
        count: dedAll.length,
        windowCount: dedWin.length,
        sourceCount: 'hits.jsonl type=activate 且 deduped=true 的记录条数',
        baseline,
        dedupedCharsEst: dedCharsEst,
        dedupedTokensEst: dedTokensEst,
        windowDedupedCharsEst: dedWinCharsEst,
        windowDedupedTokensEst: dedWinTokensEst,
        note:
          (dedAll.length === 0
            ? '本工作 hits.jsonl 中没有 deduped=true 的记录（实测 0 次）→ 去重节省为 0，属正常而非去重失效：'
            : '') +
          '去重仅在同 turnId 内同一碎片被重复激活时触发（memory-store.js:886-888 的 dup 分支写 deduped=true），跨轮次不触发',
      },
      summary: {
        estimatedSavedTokens: {
          value: savedTokensEst,
          caliber: '估算（' + CHARS_PER_TOKEN + ' 字符 ≈ 1 token）',
          breakdown: { recallTokensEst, dedupeTokensEst: dedTokensEst },
          note: savedTokensEst == null ? '无任何实测字符基准 → 不给出估算' : '= recall_memory 实测字符 tokens + 去重估算 tokens',
        },
        dedupedCount: { value: dedAll.length, caliber: '实测', source: 'hits.jsonl deduped=true' },
        windowEstimatedSavedTokens: {
          value: dedWinTokensEst,
          caliber: '估算（窗口内去重部分）',
          recallPart: 'unrecorded',
          note:
            '窗口 ' + windowHours + 'h 内去重 ' + dedWin.length + ' 次 × ' + (baseline.chars == null ? '无基准' : baseline.chars + ' 字符') +
            '；窗口内 recall_memory 部分无时间戳 → unrecorded，不计入',
        },
      },
    },

    // ============ B 组：效率（实测计数） ============
    B: {
      hitEfficiency: {
        fragmentHitCountSum: { value: fragHitSum, caliber: '实测', source: 'memory/fragments/frag_*.json stats.hitCount 之和（' + frags.list.length + ' 个碎片）' },
        emphasisCountSum: { value: fragEmphSum, caliber: '实测', source: 'memory/fragments/frag_*.json stats.emphasisCount 之和' },
        activateCount: { value: actAll.length, caliber: '实测', source: 'memory/hits.jsonl type=activate 记录数' },
        dedupedCount: { value: dedAll.length, caliber: '实测', source: 'memory/hits.jsonl deduped=true' },
        windowActivateCount: { value: actWin.length, caliber: '实测', source: '近 ' + windowHours + 'h 的 activate 记录数' },
        windowDedupedCount: { value: dedWin.length, caliber: '实测', source: '近 ' + windowHours + 'h 的 deduped=true 记录数' },
        activationHitRate: {
          value: actWin.length ? r4((actWin.length - dedWin.length) / actWin.length) : null,
          numerator: actWin.length - dedWin.length,
          denominator: actWin.length,
          denominatorNote: '分母＝窗口内 activate 记录数；分子＝其中 deduped=false 的条数',
          caliber: '实测',
          source: 'memory/hits.jsonl',
        },
        retrievalHitRate: {
          value: candAll > 0 ? r4(hitIdsSum(retrAll) / candAll) : null,
          numerator: hitIdsSum(retrAll),
          denominator: candAll,
          denominatorNote: '分母＝Σcandidates（retrieve 记录的候选碎片数之和 = match>0 的候选碎片数，memory-store.js:841 candidates: scored.length）；分子＝Σ|hitIds|',
          caliber: '实测',
          source: 'memory/hits.jsonl type=retrieve',
        },
        retrievalHitRateInWindow: {
          value: candWin > 0 ? r4(hitIdsSum(retrWin) / candWin) : null,
          numerator: hitIdsSum(retrWin),
          denominator: candWin,
          denominatorNote: '同上，但只统计近 ' + windowHours + 'h 的 retrieve 记录（' + retrWin.length + ' 条）',
          caliber: '实测',
          source: 'memory/hits.jsonl type=retrieve',
        },
        retrievalWithHitRate: {
          value: retrAll.length ? r4(withHit(retrAll) / retrAll.length) : null,
          numerator: withHit(retrAll),
          denominator: retrAll.length,
          denominatorNote: '分母＝retrieve 记录条数；分子＝hitIds 非空的 retrieve 条数（「一次检索至少命中一个」的比例）',
          caliber: '实测',
          source: 'memory/hits.jsonl type=retrieve',
        },
      },
      charsPerAccess: {
        caliber: '实测（仅 recall_memory 有实测字符数）',
        recall: recallBlock.available && recallBlock.chars
          ? {
              count: recallBlock.chars.count,
              mean: recallBlock.chars.mean,
              min: recallBlock.chars.min,
              median: recallBlock.chars.median,
              max: recallBlock.chars.max,
              source: 'messages.json role:"tool" 结果块长度（实测）',
            }
          : { count: null, mean: null, min: null, median: null, max: null, source: '未扫描 messages.json（unrecorded）' },
        autoInjection: {
          recorded: false,
          mean: null,
          max: null,
          charsSource: 'unrecorded',
          note: '自动注入激活块字符数从不落盘（orchestrator.js:1378）→ 平均/最大单次字符数无实测值；只有预算上限 ' + ACTIVATION_BUDGET_CHARS,
        },
      },
    },

    promptCache,
    hitsMeta: { file: hits.file, exists: hits.exists, bytes: hits.bytes, lines: hits.lines, truncated: hits.truncated, corrupt: hits.corrupt, note: hits.note },
    unrecorded: [
      '自动注入激活块的实际字符数（每次）：orchestrator.js:1378 明确不落盘 → 只用 budgetChars=' + ACTIVATION_BUDGET_CHARS + ' 呈现上限',
      'recall_memory 结果块的调用时间戳：messages.json 未与本目录审计关联 → 无法计入时间窗口',
      '折叠/归档（dormant/archived）发生时刻：decayAndNormalize 只改 status，无审计事件',
    ],
  };
}

/* --------------------------------- 插件入口 --------------------------------- */

function summariseConductor(id, name) {
  const dir = conductorDir(id);
  const md = path.join(dir, 'memory');
  const fragDir = path.join(md, 'fragments');
  let fragments = 0;
  try {
    fragments = fs.readdirSync(fragDir).filter((n) => n.endsWith('.json')).length;
  } catch {
    fragments = 0;
  }
  const hitsFile = path.join(md, 'hits.jsonl');
  const hitsStat = statSafe(hitsFile);
  let hitsLines = null;
  if (hitsStat) {
    const text = readTextSafe(hitsFile);
    hitsLines = text == null ? null : text.split('\n').filter((l) => l.trim()).length;
  }
  const mem = readJsonSafe(path.join(dir, 'memory.json'));
  const msgStat = statSafe(path.join(dir, 'messages.json'));
  return {
    id,
    name: name || id,
    hasMemory: !!statSafe(md),
    fragments,
    hitsLines,
    hitsBytes: hitsStat ? hitsStat.size : null,
    messagesBytes: msgStat ? msgStat.size : null,
    memoryEntries: mem && Array.isArray(mem.entries) ? mem.entries.length : null,
    folded: mem && Number.isFinite(Number(mem.folded)) ? Number(mem.folded) : null,
    faded: mem && Number.isFinite(Number(mem.faded)) ? Number(mem.faded) : null,
  };
}

module.exports.activate = function activate(ctx) {
  // 宿主下发的数据根 / 记忆口径常量（缺省则沿用本文件默认值）
  const hostRoot = ctx && typeof ctx.orchestratorRoot === 'function' ? ctx.orchestratorRoot() : '';
  if (hostRoot) HOST_ORCH_ROOT = String(hostRoot);
  const mc = (ctx && typeof ctx.memoryConstants === 'function' && ctx.memoryConstants()) || {};
  if (mc.budgetChars != null && Number.isFinite(Number(mc.budgetChars))) ACTIVATION_BUDGET_CHARS = Number(mc.budgetChars);
  if (mc.maxActivations != null && Number.isFinite(Number(mc.maxActivations))) MAX_ACTIVATED_FRAGMENTS = Number(mc.maxActivations);
  if (Array.isArray(mc.hitLevelThresholds)) HIT_LEVEL_THRESHOLDS = mc.hitLevelThresholds.slice();
  if (mc.maxLevel != null && Number.isFinite(Number(mc.maxLevel))) MAX_LEVEL = Number(mc.maxLevel);

  ctx.log('memory-path 插件已加载（只读）');

  // 概览：所有工作 + 各工作数据量（缺失一律 null，不编造）
  ctx.handle('getState', () => {
    const { ids, idx } = conductorIds();
    const conductors = ids.map((id) => summariseConductor(id, idx.names.get(id)));
    return {
      ok: true,
      root: orchRoot(),
      conductorsDir: conductorsDir(),
      activeId: idx.activeId || null,
      generatedAt: Date.now(),
      conductors,
      totals: {
        conductors: conductors.length,
        withMemory: conductors.filter((c) => c.hasMemory).length,
        fragments: conductors.reduce((s, c) => s + (c.fragments || 0), 0),
        hitsLines: conductors.reduce((s, c) => s + (c.hitsLines || 0), 0),
      },
      note: '全部数据来自只读读盘；缺失字段为 null',
    };
  });

  // 单个工作：碎片列表 + 状态/等级分布 + hits 汇总
  ctx.handle('getConductor', (payload) => {
    const cid = safeId(payload && payload.conductorId);
    if (!cid || !conductorDir(cid)) return { ok: false, error: '无效的 conductorId' };
    const frags = loadFragments(cid);
    const hits = loadHits(cid);
    const sums = frags.list.map(sumFragment).sort((a, b) => (Number(b.lastHitAt) || 0) - (Number(a.lastHitAt) || 0));
    const byType = {};
    const byReason = {};
    for (const r of hits.records) {
      byType[String(r.type || '(空)')] = (byType[String(r.type || '(空)')] || 0) + 1;
      if (r.type === 'activate') byReason[String(r.reason || '(空)')] = (byReason[String(r.reason || '(空)')] || 0) + 1;
    }
    const idx = readJsonSafe(path.join(memoryDir(cid), 'index.json'));
    const idxKeys = idx && typeof idx === 'object' ? Object.keys(idx).filter((k) => k !== 'schema') : [];
    const idxCounts = {};
    for (const k of idxKeys) if (idx[k] && typeof idx[k] === 'object') idxCounts[k] = Object.keys(idx[k]).length;
    return {
      ok: true,
      conductorId: cid,
      fragments: sums,
      fragmentCount: sums.length,
      corruptFragments: frags.corrupt,
      statusDist: distOf(sums, 'status'),
      levelDist: distOf(sums, 'level'),
      hits: { file: hits.file, exists: hits.exists, bytes: hits.bytes, lines: hits.lines, truncated: hits.truncated, corrupt: hits.corrupt, byType, byReason, note: hits.note },
      index: { schema: idx && idx.schema != null ? idx.schema : null, keys: idxKeys, counts: idxCounts },
    };
  });

  // 视图 A：会话/任务调用链
  ctx.handle('getChain', (payload) => {
    const cid = safeId(payload && payload.conductorId);
    if (!cid || !conductorDir(cid)) return { ok: false, error: '无效的 conductorId' };
    return buildChain(cid, payload && payload.limit);
  });

  // 视图 A 关系图：轮次 → 碎片 的 node-link 图数据
  ctx.handle('getChainGraph', (payload) => {
    const cid = safeId(payload && payload.conductorId);
    if (!cid || !conductorDir(cid)) return { ok: false, error: '无效的 conductorId' };
    return buildChainGraph(cid, payload || {});
  });

  // 视图 A 补充：recall_memory 工具调用（真值字符数）
  ctx.handle('getRecallCalls', (payload) => {
    const cid = safeId(payload && payload.conductorId);
    if (!cid || !conductorDir(cid)) return { ok: false, error: '无效的 conductorId' };
    return scanRecallCalls(cid);
  });

  // 视图 B：单碎片时间线
  ctx.handle('getTimeline', (payload) => {
    const cid = safeId(payload && payload.conductorId);
    if (!cid || !conductorDir(cid)) return { ok: false, error: '无效的 conductorId' };
    return buildTimeline(cid, payload && payload.fragmentId);
  });

  // 视图 C：静态调度流程图
  ctx.handle('getFlow', () => flowSpec());

  // 指标：记忆缓存节省（估算）+ 效率（实测）+ LLM 侧 prompt cache（独立）
  ctx.handle('getMetrics', (payload) => {
    const cid = safeId(payload && payload.conductorId);
    if (!cid || !conductorDir(cid)) return { ok: false, error: '无效的 conductorId' };
    let usage = null;
    try {
      usage = typeof ctx.usageSummary === 'function' ? ctx.usageSummary(cid) : null;
    } catch {
      usage = null;
    }
    return buildMetrics(cid, payload || {}, usage);
  });

  return function deactivate() {
    ctx.log('memory-path 插件已停用');
  };
};

// 供离线自测直接复用（不改插件加载路径）
module.exports.__test = { flowSpec, buildChain, buildTimeline, scanRecallCalls, summariseConductor, safeId };
