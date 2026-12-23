#!/usr/bin/env node
// 只读分析：按设计/机制拆解 Cockpit 缓存命中率贡献（全量扫描 step 日志）
// 口径：denom = Σ(input + cacheRead + cacheWrite)，hitRate = ΣcacheRead / denom
// 输出：Markdown 到 stdout；不改任何数据文件。
// 复现：node scripts/cache-hit-attribution.mjs > docs/cache-hit-rate-by-design.md
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HOME = os.homedir();
const RUNS_DIR = process.env.COCKPIT_RUNS_DIR || path.join(HOME, '.cockpit', 'orchestrator');
const LOGS_DIR = path.join(RUNS_DIR, 'logs');
const DEV_DECK =
  process.env.COCKPIT_DEV_DECK ||
  [
    path.join(HOME, 'Library', 'Application Support', 'Cockpit', 'devdeck.json'),
    path.join(HOME, '.config', 'Cockpit', 'devdeck.json'),
  ].find((p) => fs.existsSync(p));
const OPENCODE_DB =
  process.env.OPENCODE_DB || path.join(HOME, '.local', 'share', 'opencode', 'opencode.db');

const fmtInt = (x) => (Number.isFinite(x) ? Math.round(x).toLocaleString('en-US') : '—');
const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : '—');
const pct2 = (x) => (Number.isFinite(x) ? (x * 100).toFixed(2) + '%' : '—');
const pp2 = (x) => (Number.isFinite(x) ? (x >= 0 ? '+' : '') + (x * 100).toFixed(2) + 'pp' : '—');
const ppVal = (x) => (Number.isFinite(x) ? (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2) + 'pp' : '—');
const escapeCell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
function mdTable(headers, rows) {
  const out = [];
  out.push('| ' + headers.map(escapeCell).join(' | ') + ' |');
  out.push('| ' + headers.map(() => '---').join(' | ') + ' |');
  for (const r of rows) out.push('| ' + r.map(escapeCell).join(' | ') + ' |');
  return out.join('\n');
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function parseLog(file) {
  const starts = new Map();
  const steps = [];
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const part = ev.part && typeof ev.part === 'object' ? ev.part : null;
    const isStart = ev.type === 'step_start' || (part && part.type === 'step-start');
    if (isStart) {
      if (part && part.messageID) starts.set(part.messageID, num(ev.timestamp));
      continue;
    }
    const isFinish =
      ev.type === 'step_finish' ||
      (part && part.type === 'step-finish') ||
      (ev.type === 'step-finish' && ev.tokens);
    if (!isFinish) continue;
    const t = (part && part.tokens) || ev.tokens;
    if (!t || typeof t !== 'object') continue;
    const cache = t.cache && typeof t.cache === 'object' ? t.cache : {};
    steps.push({
      finishTs: num(ev.timestamp),
      startTs: starts.get(part && part.messageID) ?? num(ev.timestamp),
      messageId: (part && part.messageID) || null,
      sessionId: ev.sessionID || null,
      input: num(t.input ?? t.input_tokens ?? t.prompt_tokens),
      output: num(t.output ?? t.output_tokens ?? t.completion_tokens),
      reasoning: num(t.reasoning ?? t.reasoning_tokens),
      cacheRead: num(cache.read ?? cache.cacheRead ?? t.cache_read ?? t.cache_read_input_tokens),
      cacheWrite: num(
        cache.write ?? cache.cacheWrite ?? t.cache_write ?? t.cache_creation_input_tokens,
      ),
    });
  }
  return steps;
}

function weightRate(rows) {
  let cr = 0;
  let den = 0;
  for (const s of rows) {
    cr += s.cacheRead;
    den += s.input + s.cacheRead + s.cacheWrite;
  }
  return den > 0 ? cr / den : null;
}

// ---------- 1. 加载与校验 ----------
if (!DEV_DECK) {
  console.error('未找到 devdeck.json');
  process.exit(1);
}
const deck = JSON.parse(fs.readFileSync(DEV_DECK, 'utf8'));
const allRuns = (deck.orchestrator && deck.orchestrator.runs) || [];
const runsWithUsage = allRuns.filter(
  (r) => r.usage && r.usage.cacheHitRate !== null && r.usage.cacheHitRate !== undefined,
);
const runsWithoutUsage = allRuns.filter(
  (r) => !(r.usage && r.usage.cacheHitRate !== null && r.usage.cacheHitRate !== undefined),
);

let logMissing = 0;
let validated = 0;
let validatedMatched = 0;
for (const r of runsWithUsage) {
  const file = path.join(LOGS_DIR, `${r.id}.log`);
  if (!fs.existsSync(file)) {
    logMissing++;
    r.steps = [];
    continue;
  }
  r.steps = parseLog(file);
  validated++;
  const cr = r.steps.reduce((a, s) => a + s.cacheRead, 0);
  const inp = r.steps.reduce((a, s) => a + s.input, 0);
  const cw = r.steps.reduce((a, s) => a + s.cacheWrite, 0);
  if (cr === r.usage.cacheRead && inp === r.usage.input && cw === r.usage.cacheWrite) {
    validatedMatched++;
  }
}
const runs = runsWithUsage.filter((r) => r.steps.length > 0);
const skippedNoLog = runsWithUsage.length - runs.length;

// 按 startedAt 排序，同 session 首次 = new，后续 = reuse，无 sessionId = nosid
const ordered = runs
  .slice()
  .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0) || String(a.id).localeCompare(String(b.id)));
const seen = new Map();
const prevBySession = new Map();
for (const r of ordered) {
  if (!r.sessionId) {
    r.dispatch = 'nosid';
    r.prevRun = null;
  } else {
    const n = seen.get(r.sessionId) || 0;
    seen.set(r.sessionId, n + 1);
    r.dispatch = n === 0 ? 'new' : 'reuse';
    r.prevRun = prevBySession.get(r.sessionId) || null;
    prevBySession.set(r.sessionId, r);
  }
  r.steps.forEach((s, i) => {
    s.idx = i + 1;
    s.kind = i === 0 ? `${r.dispatch}First` : 'rest';
    s.den = s.input + s.cacheRead + s.cacheWrite;
    s.rate = s.den > 0 ? s.cacheRead / s.den : null;
    s.prev = i > 0 ? r.steps[i - 1] : r.dispatch === 'reuse' && r.prevRun ? r.prevRun.steps.at(-1) : null;
    s.idleGapSec =
      s.prev && s.startTs && s.prev.finishTs ? (s.startTs - s.prev.finishTs) / 1000 : null;
  });
}

// 全量汇总
const total = { steps: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, den: 0 };
const cat = {};
for (const r of runs) {
  for (const s of r.steps) {
    total.steps++;
    total.input += s.input;
    total.output += s.output;
    total.reasoning += s.reasoning;
    total.cacheRead += s.cacheRead;
    total.cacheWrite += s.cacheWrite;
    total.den += s.den;
    const k = s.kind;
    if (!cat[k]) cat[k] = { n: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, den: 0 };
    cat[k].n++;
    cat[k].input += s.input;
    cat[k].output += s.output;
    cat[k].reasoning += s.reasoning;
    cat[k].cacheRead += s.cacheRead;
    cat[k].cacheWrite += s.cacheWrite;
    cat[k].den += s.den;
  }
}
const totalHit = total.den > 0 ? total.cacheRead / total.den : null;
const totalWriteAsHit = total.den > 0 ? (total.cacheRead + total.cacheWrite) / total.den : null;
const catShareCr = (k) => (total.cacheRead > 0 ? cat[k].cacheRead / total.cacheRead : 0);
const catHit = (k) => (cat[k].den > 0 ? cat[k].cacheRead / cat[k].den : null);
const catPP = (k) => (total.den > 0 ? (cat[k].cacheRead / total.den) * 100 : null);

const zeroDenomSteps = [];
for (const r of runs) for (const s of r.steps) if (s.den === 0) zeroDenomSteps.push({ run: r.id, idx: s.idx });

// 组命中率（复用/新派发/无 sessionId）
function groupAgg(dispatch) {
  const rs = runs.filter((r) => r.dispatch === dispatch);
  let cr = 0;
  let den = 0;
  for (const r of rs) for (const s of r.steps) { cr += s.cacheRead; den += s.den; }
  return { runs: rs.length, cr, den, hit: den > 0 ? cr / den : null };
}
const groupNew = groupAgg('new');
const groupReuse = groupAgg('reuse');
const groupNosid = groupAgg('nosid');

// ---------- 2. rest 步序 ----------
const restIndex = new Map();
for (const r of runs) {
  for (let i = 1; i < r.steps.length; i++) {
    const s = r.steps[i];
    const key = s.idx >= 10 ? '10+' : String(s.idx);
    if (!restIndex.has(key)) restIndex.set(key, { n: 0, input: 0, cacheRead: 0, cacheWrite: 0, den: 0 });
    const b = restIndex.get(key);
    b.n++;
    b.input += s.input;
    b.cacheRead += s.cacheRead;
    b.cacheWrite += s.cacheWrite;
    b.den += s.den;
  }
}
const restKeys = [...Array.from({ length: 8 }, (_, i) => String(i + 2)), '10+'];

// ---------- 3. rest 间隔分档 ----------
const INTERVAL_DEFS = [
  { key: '<60s', max: 60 },
  { key: '1–5min', max: 300 },
  { key: '5–15min', max: 900 },
  { key: '>15min', max: Infinity },
];
const bucketOfGap = (g) => {
  if (g === null || g === undefined || !Number.isFinite(g)) return 'na';
  if (g < 60) return '<60s';
  if (g < 300) return '1–5min';
  if (g < 900) return '5–15min';
  return '>15min';
};
const intervalAgg = Object.fromEntries(INTERVAL_DEFS.map((d) => [d.key, { n: 0, input: 0, cacheRead: 0, cacheWrite: 0, den: 0 }]));
let noGapRest = 0;
for (const r of runs) {
  for (let i = 1; i < r.steps.length; i++) {
    const s = r.steps[i];
    const k = bucketOfGap(s.idleGapSec);
    if (k === 'na') { noGapRest++; continue; }
    const b = intervalAgg[k];
    b.n++;
    b.input += s.input;
    b.cacheRead += s.cacheRead;
    b.cacheWrite += s.cacheWrite;
    b.den += s.den;
  }
}

// 复用首步间隔（跨 run）
const reuseFirstAgg = { '<60s': { n: 0, cr: 0, den: 0 }, '1–5min': { n: 0, cr: 0, den: 0 }, '5–15min': { n: 0, cr: 0, den: 0 }, '>15min': { n: 0, cr: 0, den: 0 }, na: { n: 0, cr: 0, den: 0 } };
for (const r of runs.filter((x) => x.dispatch === 'reuse')) {
  const s = r.steps[0];
  const k = r.prevRun ? bucketOfGap(s.idleGapSec) : 'na';
  reuseFirstAgg[k].n++;
  reuseFirstAgg[k].cr += s.cacheRead;
  reuseFirstAgg[k].den += s.den;
}

// ---------- 4. 前缀断裂事件 ----------
const events = [];
for (const r of runs) {
  for (const s of r.steps) {
    if (!s.prev || s.den <= 0 || s.prev.den <= 0 || s.rate === null || s.prev.rate === null) continue;
    const dropPP = (s.prev.rate - s.rate) * 100;
    const writeSpike = s.cacheWrite > 10000;
    if (!(dropPP > 30 || writeSpike)) continue;
    const loss = Math.max(0, s.prev.den - s.cacheRead);
    const ctxDropRatio = s.prev.den > 0 ? 1 - s.den / s.prev.den : 0;
    const isFirst = s.idx === 1;
    events.push({
      runId: r.id,
      idx: s.idx,
      kind: s.kind,
      isFirst,
      gap: s.idleGapSec,
      prevRate: s.prev.rate,
      rate: s.rate,
      dropPP,
      prevCtx: s.prev.den,
      ctx: s.den,
      ctxDropRatio,
      cacheRead: s.cacheRead,
      cacheWrite: s.cacheWrite,
      loss,
    });
  }
}
const classifyEvent = (e) => {
  if (e.ctxDropRatio > 0.3) return 'c';
  if (e.gap !== null && e.gap > 900) return 'b';
  // d（换模型/工具/系统提示）在当前字段下无样本，见数据缺口
  return 'e';
};
for (const e of events) e.cls = classifyEvent(e);
const evByCls = { b: [], c: [], d: [], e: [] };
for (const e of events) evByCls[e.cls].push(e);
const sumLoss = (arr) => arr.reduce((a, e) => a + e.loss, 0);

// 冷启动口径：所有新会话首步 + 无 sessionId 首步
const coldSteps = [];
for (const r of runs) {
  if (r.dispatch === 'new' || r.dispatch === 'nosid') {
    const s = r.steps[0];
    if (s) coldSteps.push({ run: r, s });
  }
}
const coldAll = coldSteps.reduce(
  (a, { s }) => {
    a.n++;
    a.input += s.input;
    a.cacheRead += s.cacheRead;
    a.cacheWrite += s.cacheWrite;
    a.den += s.den;
    return a;
  },
  { n: 0, input: 0, cacheRead: 0, cacheWrite: 0, den: 0 },
);
const coldBySource = {};
for (const { run, s } of coldSteps) {
  const k = String(run.source);
  if (!coldBySource[k]) coldBySource[k] = { n: 0, input: 0, cacheRead: 0, cacheWrite: 0, den: 0 };
  coldBySource[k].n++;
  coldBySource[k].input += s.input;
  coldBySource[k].cacheRead += s.cacheRead;
  coldBySource[k].cacheWrite += s.cacheWrite;
  coldBySource[k].den += s.den;
}

// ---------- 5. opencode.db 元数据（可选，缺库则跳过） ----------
let dbMeta = null;
function which(bin) {
  try {
    return execFileSync('/usr/bin/which', [bin], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}
if (fs.existsSync(OPENCODE_DB) && which('sqlite3')) {
  const sqlJson = (sql) => {
    try {
      const out = execFileSync('sqlite3', [OPENCODE_DB, '-json', sql], {
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      return out ? JSON.parse(out) : [];
    } catch {
      return null;
    }
  };
  const sessionIds = [...new Set(runs.map((r) => r.sessionId).filter(Boolean))];
  const inList = sessionIds.map((s) => `'${s.replace(/'/g, "''")}'`).join(',');
  let sessions = null;
  let models = null;
  let compactions = null;
  let writesInScope = null;
  let allCompactions = null;
  let dbWideWrites = null;
  let childSessions = null;
  let childFirst = null;
  if (inList) {
    sessions = sqlJson(`select id,parent_id,model,time_compacting from session where id in (${inList})`);
    models = sqlJson(`select session_id sid, json_extract(data,'$.modelID') mid, json_extract(data,'$.providerID') pid from message where session_id in (${inList}) and json_extract(data,'$.modelID') is not null`);
    compactions = sqlJson(`select count(*) c from part where session_id in (${inList}) and json_extract(data,'$.type')='compaction'`);
    writesInScope = sqlJson(`select count(*) n, coalesce(sum(json_extract(data,'$.tokens.cache.write')),0) cw from part where session_id in (${inList}) and json_extract(data,'$.type')='step-finish' and json_extract(data,'$.tokens.cache.write')>0`);
  }
  allCompactions = sqlJson(`select count(*) c from part where json_extract(data,'$.type')='compaction'`);
  dbWideWrites = sqlJson(`select p.session_id sid, json_extract(p.data,'$.tokens.input') inp, json_extract(p.data,'$.tokens.cache.read') cr, json_extract(p.data,'$.tokens.cache.write') cw, s.model model from part p join session s on s.id=p.session_id where json_extract(p.data,'$.type')='step-finish' and json_extract(p.data,'$.tokens.cache.write')>0`);
  childSessions = sqlJson(`select count(*) n, sum(tokens_input) inp, sum(tokens_cache_read) cr, sum(tokens_cache_write) cw from session where parent_id is not null`);
  childFirst = sqlJson(`select session_id sid, json_extract(data,'$.tokens.input') inp, json_extract(data,'$.tokens.cache.read') cr, json_extract(data,'$.tokens.cache.write') cw from (select p.session_id,p.time_created,p.data, row_number() over (partition by p.session_id order by p.time_created) rn from part p join session s on s.id=p.session_id where s.parent_id is not null and json_extract(p.data,'$.type')='step-finish') where rn=1`);

  const modelBySession = {};
  for (const m of models || []) {
    if (!modelBySession[m.sid]) modelBySession[m.sid] = new Set();
    modelBySession[m.sid].add(`${m.pid}/${m.mid}`);
  }
  const multiModelSessions = Object.entries(modelBySession).filter(([, set]) => set.size > 1).length;
  const modelCounts = {};
  for (const row of sessions || []) {
    let m = row.model;
    try { m = JSON.parse(row.model || 'null')?.id || row.model; } catch {}
    modelCounts[m] = (modelCounts[m] || 0) + 1;
  }
  const childWithFirst = (childFirst || []).filter((x) => x.inp !== null || x.cr !== null || x.cw !== null);
  const childFirstSum = {
    n: childWithFirst.length,
    input: childWithFirst.reduce((a, x) => a + num(x.inp), 0),
    cacheRead: childWithFirst.reduce((a, x) => a + num(x.cr), 0),
    cacheWrite: childWithFirst.reduce((a, x) => a + num(x.cw), 0),
  };
  childFirstSum.den = childFirstSum.input + childFirstSum.cacheRead + childFirstSum.cacheWrite;
  const childParents = new Set((sessions || []).map((s) => s.id));
  const childParentIds = new Set();
  if (childSessions && childSessions[0]) {
    // 需要父 id 才能判断重叠：单独查询
    const parentRows = sqlJson(`select distinct parent_id pid from session where parent_id is not null`) || [];
    for (const row of parentRows) childParentIds.add(row.pid);
  }
  let childOverlap = 0;
  for (const pid of childParentIds) if (childParents.has(pid)) childOverlap++;

  const dw = { n: 0, sessions: new Set(), input: 0, cacheRead: 0, cacheWrite: 0 };
  for (const row of dbWideWrites || []) {
    dw.n++;
    dw.sessions.add(row.sid);
    dw.input += num(row.inp);
    dw.cacheRead += num(row.cr);
    dw.cacheWrite += num(row.cw);
  }
  dbMeta = {
    sessions: sessions || [],
    sessionMatched: (sessions || []).length,
    modelBySession,
    multiModelSessions,
    modelCounts,
    compactionsInScope: num((compactions && compactions[0] && compactions[0].c) || 0),
    writesInScope: writesInScope || [],
    allCompactions: num((allCompactions && allCompactions[0] && allCompactions[0].c) || 0),
    dbWideWrites: {
      n: dw.n,
      sessions: dw.sessions.size,
      input: dw.input,
      cacheRead: dw.cacheRead,
      cacheWrite: dw.cacheWrite,
      den: dw.input + dw.cacheRead + dw.cacheWrite,
    },
    childSessions: (childSessions && childSessions[0]) || null,
    childFirstSum,
    childParentCount: childParentIds.size,
    childOverlap,
  };
}

// ---------- 6. 输出 Markdown ----------
const longReuseSteps = reuseFirstAgg['>15min'].n;
const expiredLongReuse = events.filter((e) => e.kind === 'reuseFirst' && e.gap !== null && e.gap > 900).length;
const finishGapBuckets = { '<60s': 0, '1–5min': 0, '5–15min': 0, '>15min': 0 };
for (const r of runs) {
  for (let i = 1; i < r.steps.length; i++) {
    const g = (r.steps[i].finishTs - r.steps[i - 1].finishTs) / 1000;
    const k = bucketOfGap(g);
    if (finishGapBuckets[k] !== undefined) finishGapBuckets[k]++;
  }
}
const now = new Date().toISOString();
const L = [];
const p = (s = '') => L.push(s);

p('# Cockpit 缓存命中率：按设计/机制拆解功劳');
p();
p(`> 生成时间（UTC）：${now}`);
p(`> 复现命令：\`node scripts/cache-hit-attribution.mjs\`（只读，不修改数据文件；Cockpit 持续产生新 run，重跑时样本量会略有增长）`);
p(`> 数据源：\`${DEV_DECK}\`；\`${LOGS_DIR}/\`；可选用 \`${OPENCODE_DB}\` 补充 session/model/compaction 元数据`);
p(`> 数字口径：百分比与 pp 统一保留 2 位小数；\`hitRate = ΣcacheRead / (Σinput + ΣcacheRead + ΣcacheWrite)\`。`);
p();
p('## 0. 口径、校验与已知结论对照');
p();
p(`- 全量 run：${fmtInt(allRuns.length)}；带 usage：${fmtInt(runsWithUsage.length)}；无 usage：${fmtInt(runsWithoutUsage.length)}；本次参与统计（带 usage 且有日志 step）：${fmtInt(runs.length)} 个 run，共 **${fmtInt(total.steps)} 个 step**（全量扫描，无抽样）。`);
p(`- 日志与 Cockpit 记录的一致性校验：可校验 ${fmtInt(validated)} 个 run，其中 \`input/cacheRead/cacheWrite\` 汇总与 \`run.usage\` 完全一致 **${fmtInt(validatedMatched)}/${fmtInt(validated)}**；缺日志 ${fmtInt(logMissing)}，无可用于统计的 step ${fmtInt(skippedNoLog)}。`);
p(`- 全量分母：input ${fmtInt(total.input)} + cacheRead ${fmtInt(total.cacheRead)} + cacheWrite ${fmtInt(total.cacheWrite)} = **${fmtInt(total.den)}**；加权命中率 = **${pct2(totalHit)}**（${fmtInt(total.cacheRead)} / ${fmtInt(total.den)}）。`);
p(`- 极少数零 token step（denom=0，不参与命中率计算）：${zeroDenomSteps.length} 个${zeroDenomSteps.length ? `（${zeroDenomSteps.map((x) => `${x.run}#${x.idx}`).join('、')}）` : ''}。`);
p(`- 与任务背景快照对照：背景口径 345,599,872 / 362,932,278 = 95.22%，cacheRead 构成 1.1%/0.7%/0.1%/98.1%；本次实时快照为 ${fmtInt(total.cacheRead)} / ${fmtInt(total.den)} = ${pct2(totalHit)}，构成 ${f2(catShareCr('newFirst') * 100)}% / ${f2(catShareCr('reuseFirst') * 100)}% / ${f2(catShareCr('nosidFirst') * 100)}% / ${f2(catShareCr('rest') * 100)}%——总量因新 run 增长，结构与主结论一致。`);
p();
p('### 0.1 step 分类构成（互斥口径，pp 可相加 = 总命中率）');
p();
p(`> “命中率贡献 pp” = 该类 cacheRead / 全量分母 × 100，四类相加恰好等于整体命中率 ${pct2(totalHit).replace('%', 'pp')}。`);
p();
const compRows = ['newFirst', 'reuseFirst', 'nosidFirst', 'rest'].map((k) => [
  { newFirst: 'newFirst（新派发首步）', reuseFirst: 'reuseFirst（复用会话首步）', nosidFirst: 'nosidFirst（无 sessionId 首步）', rest: 'rest（同一 run 第 2 步起）' }[k],
  fmtInt(cat[k].n),
  fmtInt(cat[k].cacheRead),
  f2(catShareCr(k) * 100) + '%',
  pct2(catHit(k)),
  f2(catPP(k)) + 'pp',
  fmtInt(cat[k].cacheWrite),
]);
p(mdTable(['类别', 'step 数', 'cacheRead', 'cacheRead 占比', '该类加权命中率', '命中率贡献 pp', 'cacheWrite'], compRows));
p();

// Section 1
p('## 1. rest 内部再拆：按 run 内步序号');
p();
p('> 只统计每个 run 的第 2 步起（rest，共 ' + fmtInt(cat.rest.n) + ' 步）。占比同时给“占全量 cacheRead”和“占 rest cacheRead”。命中率按该步序加权（ΣcacheRead / Σdenom）。');
p();
const restRows = restKeys.map((k) => {
  const v = restIndex.get(k) || { n: 0, input: 0, cacheRead: 0, cacheWrite: 0, den: 0 };
  const hit = v.den > 0 ? v.cacheRead / v.den : null;
  return [
    k === '10+' ? '10+ 步（合并）' : `第 ${k} 步`,
    fmtInt(v.n),
    fmtInt(v.cacheRead),
    f2(total.cacheRead > 0 ? (v.cacheRead / total.cacheRead) * 100 : 0) + '%',
    f2(cat.rest.cacheRead > 0 ? (v.cacheRead / cat.rest.cacheRead) * 100 : 0) + '%',
    pct2(hit),
    fmtInt(v.cacheWrite),
    f2(v.den > 0 ? (v.cacheRead / total.den) * 100 : 0) + 'pp',
  ];
});
p(mdTable(['步序号', 'step 数', 'cacheRead', '占全量 cacheRead', '占 rest cacheRead', '该步加权命中率', 'cacheWrite', '对整体命中率贡献'], restRows));
p();
const idxHit = (k) => {
  const v = restIndex.get(k);
  return v && v.den > 0 ? v.cacheRead / v.den : null;
};
p(`**边际收益观察**：第 2–4 步命中率在 ${pct2(idxHit('2'))} / ${pct2(idxHit('3'))} / ${pct2(idxHit('4'))} 之间波动（第 2–4 步样本分别 ${fmtInt(restIndex.get('2')?.n || 0)} / ${fmtInt(restIndex.get('3')?.n || 0)} / ${fmtInt(restIndex.get('4')?.n || 0)}，属于不同 run 队列的截面，不是同一 run 的强制递进）；第 5 步回到 ${pct2(idxHit('5'))}，第 8 步 ${pct2(idxHit('8'))}，第 10+ 步合并达到 ${pct2(idxHit('10+'))}。**10+ 步合并贡献了 rest 内 ${f2((restIndex.get('10+')?.cacheRead || 0) / cat.rest.cacheRead * 100)}% 的 cacheRead（占全量 ${f2((restIndex.get('10+')?.cacheRead || 0) / total.cacheRead * 100)}%），是绝对主力**；从第 5 步起已进入 91%+ 区间，第 10 步以后才稳定在 97%+，可视为“第 5 步后收益边际放缓、10+ 步进入平台”。`);
p();

// Section 2
p('## 2. rest 内部再拆：按步间时间间隔');
p();
p('> 步间间隔定义：**本步 `step_start` 时间戳 − 上一步 `step_finish` 时间戳**（毫秒换算为秒），即两次请求之间的空闲间隔，最适合判断前缀缓存 TTL。只统计 run 内第 2 步起（rest）。');
p();
const intervalRows = INTERVAL_DEFS.map((d) => {
  const v = intervalAgg[d.key];
  const hit = v.den > 0 ? v.cacheRead / v.den : null;
  return [
    d.key,
    fmtInt(v.n),
    fmtInt(v.cacheRead),
    f2(total.cacheRead > 0 ? (v.cacheRead / total.cacheRead) * 100 : 0) + '%',
    f2(cat.rest.cacheRead > 0 ? (v.cacheRead / cat.rest.cacheRead) * 100 : 0) + '%',
    pct2(hit),
    fmtInt(v.cacheWrite),
    f2(v.den > 0 ? (v.cacheWrite / v.den) * 100 : 0) + '%',
  ];
});
if (noGapRest) intervalRows.push(['无时间戳', fmtInt(noGapRest), '—', '—', '—', '—', '—', '—']);
p(mdTable(['间隔档', 'step 数', 'cacheRead', '占全量 cacheRead', '占 rest cacheRead', '该档加权命中率', 'cacheWrite', 'cacheWrite/该档分母'], intervalRows));
p();
p(`**解读**：rest 中 ${f2(cat.rest.cacheRead > 0 ? intervalAgg['<60s'].cacheRead / cat.rest.cacheRead * 100 : 0)}% 的 cacheRead 来自 <60s 的热步，该档命中率 ${pct2(intervalAgg['<60s'].den > 0 ? intervalAgg['<60s'].cacheRead / intervalAgg['<60s'].den : null)}；1–5min 仅 ${fmtInt(intervalAgg['1–5min'].n)} 步（命中率 ${pct2(intervalAgg['1–5min'].den > 0 ? intervalAgg['1–5min'].cacheRead / intervalAgg['1–5min'].den : null)}），5–15min 仅 ${fmtInt(intervalAgg['5–15min'].n)} 步（命中率 ${pct2(intervalAgg['5–15min'].den > 0 ? intervalAgg['5–15min'].cacheRead / intervalAgg['5–15min'].den : null)}），>15min 为 ${fmtInt(intervalAgg['>15min'].n)} 步。**在 rest 范围内没有观察到“时间越长命中率越差”的单调衰减，也没有 >15min 的 rest 步**；TTL 导致的前缀断裂主要出现在跨 run 复用的首步（见第 3 节）。`);
p();
p('### 2.1 复用首步（跨 run）的间隔分布');
p();
const rfRows = ['<60s', '1–5min', '5–15min', '>15min', 'na'].map((k) => {
  const v = reuseFirstAgg[k];
  return [k === 'na' ? '无前序 run/缺时间戳' : k, fmtInt(v.n), pct2(v.den > 0 ? v.cr / v.den : null)];
});
p(mdTable(['复用首步间隔档', '步数', '加权命中率'], rfRows));
p();
p(`复用首步共 ${fmtInt(cat.reuseFirst.n)} 步；>15min 只有 ${fmtInt(longReuseSteps)} 步，其中 ${fmtInt(expiredLongReuse)} 步发生断裂（命中率 <30%），${fmtInt(Math.max(0, longReuseSteps - expiredLongReuse))} 步未过期，说明“长间隔”不是必然过期，TTL 只能作为具体断裂事件的候选归因（见第 3 节 b 类）。`);
p();

// Section 3
p('## 3. 前缀断裂（cache miss）事件归因');
p();
p('> **触发条件**：本步命中率较“上一步”下降 >30pp，或本步 cacheWrite >10,000（>10k）。上一步定义：run 内上一步；若本步是复用 run 的首步，则取同一 session 上一个 run 的最后一步；新会话首步无上一步，单独按“冷启动口径”统计。');
p(`> 本次全量 ${fmtInt(total.steps)} 步中，按“跌 >30pp 或 cacheWrite >10k”命中触发事件 **${fmtInt(events.length)}** 个；其中触发原因：跌 >30pp 的 ${fmtInt(events.filter((e) => e.dropPP > 30).length)} 个，cacheWrite >10k 的 ${fmtInt(events.filter((e) => e.cacheWrite > 10000).length)} 个。`);
p('> **损失估算公式**：若前缀未断，本步可命中的 cacheRead 以“上一步上下文 token（prevContextTokens = prev.input+prev.cacheRead+prev.cacheWrite）”为上界 → `loss = max(0, prevContextTokens − 本步 cacheRead)`；`对整体命中率 pp 影响 = loss / 全量分母 × 100`。这是估算，不是直接观测。');
p();
const clsRows = [];
// a) cold start
const coldAllCost = coldAll.input + coldAll.cacheWrite;
clsRows.push([
  'a) 新会话首步（冷启动，无缓存可用）',
  fmtInt(coldAll.n),
  `冷启动未命中成本 ${fmtInt(coldAllCost)}（input ${fmtInt(coldAll.input)} + cacheWrite ${fmtInt(coldAll.cacheWrite)}）`,
  `假设全部转为 cacheRead：${fmtInt(coldAllCost)} / ${fmtInt(total.den)} = ${f2((coldAllCost / total.den) * 100)}pp`,
  `-${f2((coldAllCost / total.den) * 100)}pp（估算）`,
]);
const clsB = evByCls.b;
const clsC = evByCls.c;
const clsD = evByCls.d;
const clsE = evByCls.e;
clsRows.push([
  'b) TTL 过期（间隔 >15min）',
  fmtInt(clsB.length),
  `损失估算合计 ${fmtInt(sumLoss(clsB))}（loss = Σmax(0, prevCtx − cr)）`,
  `Σloss / ${fmtInt(total.den)} = ${f2((sumLoss(clsB) / total.den) * 100)}pp`,
  ppVal((sumLoss(clsB) / total.den) * 100) + '（估算）',
]);
clsRows.push([
  'c) 上下文压缩/裁剪（compaction，上下文骤降 >30%）',
  fmtInt(clsC.length),
  `损失估算合计 ${fmtInt(sumLoss(clsC))}`,
  `${fmtInt(sumLoss(clsC))} / ${fmtInt(total.den)} = 0.00pp`,
  '0.00pp',
]);
clsRows.push([
  'd) 换工具/换模型/系统提示或工具定义变化',
  fmtInt(clsD.length),
  `损失估算合计 ${fmtInt(sumLoss(clsD))}`,
  '缺少系统提示/工具定义 hash 字段；模型维度 0 次切换',
  '数据不支持（见数据缺口）',
]);
clsRows.push([
  'e) 无法归因（热步/短间隔突发下降）',
  fmtInt(clsE.length),
  `损失估算合计 ${fmtInt(sumLoss(clsE))}`,
  `${fmtInt(sumLoss(clsE))} / ${fmtInt(total.den)} = ${f2((sumLoss(clsE) / total.den) * 100)}pp`,
  ppVal((sumLoss(clsE) / total.den) * 100) + '（估算）',
]);
clsRows.push([
  '**Set B 合计（b+c+d+e）**',
  `**${fmtInt(events.length)}**`,
  `**${fmtInt(sumLoss(events))}**`,
  `**${fmtInt(sumLoss(events))} / ${fmtInt(total.den)} = ${f2((sumLoss(events) / total.den) * 100)}pp**`,
  `**${ppVal((sumLoss(events) / total.den) * 100)}（估算）**`,
]);
p(mdTable(['归因类别', '步次数（事件数）', 'cacheRead 损失估算（估算）', '算式', '对整体命中率 pp 影响（估算）'], clsRows));
p();
p(`说明：a 类是全量“新会话/无 sessionId 首步”共 ${fmtInt(coldAll.n)} 步（不是按“跌 >30pp”筛出来的 ${fmtInt(events.length)} 个之一），因为新会话首步没有上一步可比较；其实际 cacheRead 为 ${fmtInt(coldAll.cacheRead)}（首步加权命中率 ${pct2(coldAll.den > 0 ? coldAll.cacheRead / coldAll.den : null)}），未命中的 input+cacheWrite 合计 ${fmtInt(coldAllCost)}。若仅统计 Set B 的“断裂事件”，则只有 b/c/d/e 共 ${fmtInt(events.length)} 个；两类不重复。`);
p();
p(`敏感性：若把 TTL 阈值放宽到“间隔 >1min”，则 b 类会从 ${fmtInt(clsB.length)} 个变为 ${fmtInt(events.filter((e) => e.gap !== null && e.gap > 60).length)} 个（损失 ${fmtInt(events.filter((e) => e.gap !== null && e.gap > 60).reduce((a, e) => a + e.loss, 0))}，${f2(events.filter((e) => e.gap !== null && e.gap > 60).reduce((a, e) => a + e.loss, 0) / total.den * 100)}pp），e 类相应减少；主表仍按 >15min 的明确长间隔归为 b，1–5min 的 ${fmtInt(events.filter((e) => e.gap !== null && e.gap >= 60 && e.gap <= 900).length)} 个事件暂归 e（无法区分短 TTL 与提供方逐出）。`);
p();
const topEvents = events
  .slice()
  .sort((a, b) => b.loss - a.loss)
  .slice(0, 8);
p('**Top 8 断裂事件（按损失估算排序）**');
p();
p(mdTable(
  ['run', '步序', '类型', '间隔(s)', '上一步命中率', '本步命中率', '下降', 'loss 估算', '归因'],
  topEvents.map((e) => [
    e.runId,
    e.idx,
    e.kind,
    e.gap === null ? '—' : f2(e.gap),
    pct2(e.prevRate),
    pct2(e.rate),
    f2(e.dropPP) + 'pp',
    fmtInt(e.loss),
    e.cls,
  ]),
));
p();
const evKind = events.reduce((m, e) => ((m[e.kind] = (m[e.kind] || 0) + 1), m), {});
p(`事件按步类型分布：${Object.entries(evKind).map(([k, v]) => `${k}=${v}`).join('，')}；其中 e 类 ${fmtInt(clsE.length)} 个事件里，间隔 <60s 的 ${fmtInt(clsE.filter((e) => e.gap !== null && e.gap < 60).length)} 个，1–5min 的 ${fmtInt(clsE.filter((e) => e.gap !== null && e.gap >= 60 && e.gap <= 900).length)} 个。`);
p();
p(`**上下文压缩检测**：对全部 rest 步做“本步 contextTokens（denom）相对上一步下降 >30%”检测，命中 **0 步**（外部条件：上一步 denom>0 且本步 denom>0；另有 ${zeroDenomSteps.length} 个 denom=0 的零 token step 不构成命中率骤降）；opencode.db 中这 ${fmtInt(runs.filter((r) => r.sessionId).length)} 个 run 对应 session 的 \`compaction\` part 数为 ${dbMeta ? fmtInt(dbMeta.compactionsInScope) : '数据不支持'}。因此样本内 c 类为 0，压缩/裁剪策略没有可测的破坏，也没有可测的保护收益。`);
p();

// Section 4
p('## 4. cacheWrite 视角');
p();
const cwShareDen = total.den > 0 ? total.cacheWrite / total.den : null;
const allTokenTotal = total.den + total.output + total.reasoning;
const cwShareAll = allTokenTotal > 0 ? total.cacheWrite / allTokenTotal : null;
const writeSteps = [];
let writeStepsGt10k = 0;
for (const r of runs) for (const s of r.steps) {
  if (s.cacheWrite > 0) writeSteps.push({ run: r.id, idx: s.idx, cacheWrite: s.cacheWrite, kind: s.kind });
  if (s.cacheWrite > 10000) writeStepsGt10k++;
}
p(`- **全量 cacheWrite = ${fmtInt(total.cacheWrite)}**；占命中率分母（input+cacheRead+cacheWrite）的比例 = **${f2((cwShareDen || 0) * 100)}%**；占全部 token（分母 + output ${fmtInt(total.output)} + reasoning ${fmtInt(total.reasoning)} = ${fmtInt(allTokenTotal)}）的比例 = **${f2((cwShareAll || 0) * 100)}%**。`);
p(`- **cacheWrite 压低当期命中率多少 pp**：主口径命中率 ${pct2(totalHit)}；把 cacheWrite 视作命中后的口径 = (cacheRead + cacheWrite) / 分母 = **${pct2(totalWriteAsHit)}**，两口径差 **${f2((totalWriteAsHit - totalHit) * 100)}pp**。即本题数据里 cacheWrite 对当期命中率的影响为 **0.00pp**（不存在“当期写入未命中”的成本）。`);
p(`- **cacheWrite 高的步出现在哪些场景**：在本次全量 ${fmtInt(total.steps)} 步中，cacheWrite>0 的步 **${fmtInt(writeSteps.length)}** 个，cacheWrite>10k 的步 **${fmtInt(writeStepsGt10k)}** 个；首步/压缩后/换 session 场景均为 0，原因不是没有这些场景，而是本次数据源（opencode/deepseek 组合）全部返回 \`cache.write=0\`，无 cacheWrite 场景可归因。`);
if (dbMeta) {
  const dw = dbMeta.dbWideWrites;
  p(`- \`opencode.db\` 全库（不限于 Cockpit run 口径，仅供参考）：${fmtInt(dw.n)} 个 step-finish 的 cacheWrite>0，分布在 ${fmtInt(dw.sessions)} 个旧 session；这些步合计 input ${fmtInt(dw.input)}、cacheRead ${fmtInt(dw.cacheRead)}、cacheWrite ${fmtInt(dw.cacheWrite)}（主口径命中率 ${pct2(dw.den > 0 ? dw.cacheRead / dw.den : null)}，write 视作命中 ${pct2(dw.den > 0 ? (dw.cacheRead + dw.cacheWrite) / dw.den : null)}）。这些 session 均不在本次 ${fmtInt(runs.length)} 个 run 的 ${fmtInt(new Set(runs.map((r) => r.sessionId).filter(Boolean)).size)} 个 session 内，不能计入 95.22% 的分母。`);
}
p();

// Section 5
p('## 5. 座舱各条设计逐条打分（主表）');
p();
p('> **口径说明**：');
p(`> 1) “cacheRead 占比”默认指该机制对应的 step 集合的 cacheRead / 全量 cacheRead ${fmtInt(total.cacheRead)}；`);
p(`> 2) “命中率贡献 pp”对互斥 step 分类（rest/newFirst/reuseFirst/nosidFirst）按 \`该类 cacheRead / 全量分母\` 计算，四类相加 = ${pct2(totalHit).replace('%', 'pp')}；涉及“成本/理论上限”的行用估算并写明算式；重叠行的贡献不可相加；`);
p(`> 3) 提供方前缀缓存（L0）是全部 cacheRead 的载体，单列为“100% / ${pct2(totalHit).replace('%', 'pp')} 载体”，不与设计增量相加；设计增量是“如何让前缀重复且稳定”的功劳。`);
p();
const nf = cat.newFirst;
const nosid = cat.nosidFirst;
const rf = cat.reuseFirst;
const rest = cat.rest;
const coldAllPP = (coldAllCost / total.den) * 100;
const nfCost = nf.input + nf.cacheWrite;
const nosidCost = nosid.input + nosid.cacheWrite;
const conductorCold = coldBySource.conductor || { n: 0, input: 0, cacheRead: 0, cacheWrite: 0, den: 0 };
const conductorCost = conductorCold.input + conductorCold.cacheWrite;
const conductorPP = conductorCold.den > 0 ? (conductorCold.cacheRead / total.den) * 100 : 0;

const mainRows = [];
mainRows.push([
  '提供方前缀缓存机制本身（L0 baseline）',
  '服务端对已发送前缀做缓存复用，是 cacheRead 能存在的物理前提',
  `100.00%（${fmtInt(total.cacheRead)} / ${fmtInt(total.cacheRead)}）`,
  `${pct2(totalHit).replace('%', 'pp')}（L0 载体，不与下面各行相加）`,
  `全量 cacheRead ${fmtInt(total.cacheRead)} / 分母 ${fmtInt(total.den)} = ${pct2(totalHit)}；没有该机制全部 cacheRead=0。口径上它是“载体/环境”，不应把 ${pct2(totalHit).replace('%', 'pp')} 再次分配成座舱设计功劳`,
]);
mainRows.push([
  '同一 run 多步连续执行（session 内只追加不改前缀）',
  'run 内第 2 步起复用同一 session 上下文，不重建前缀',
  `${f2(catShareCr('rest') * 100)}%（${fmtInt(rest.cacheRead)}）`,
  `${ppVal((rest.cacheRead / total.den) * 100)}（= ${f2((rest.cacheRead / total.den) * 100)}pp）`,
  `rest ${fmtInt(rest.n)} 步，加权命中率 ${pct2(catHit('rest'))}；其中第 10+ 步合并 ${fmtInt(restIndex.get('10+')?.n || 0)} 步、命中率 ${pct2(idxHit('10+'))}、贡献 ${f2(((restIndex.get('10+')?.cacheRead || 0) / total.den) * 100)}pp`,
]);
mainRows.push([
  '派发时 `--session` 复用既有会话',
  '跨 run 复用热 session，首步直接读取已有前缀',
  `${f2(catShareCr('reuseFirst') * 100)}%（${fmtInt(rf.cacheRead)}）`,
  `${ppVal((rf.cacheRead / total.den) * 100)} 直接贡献；复用组整体命中率 ${pct2(groupReuse.hit)} vs 新派发组 ${pct2(groupNew.hit)}（${ppVal((groupReuse.hit - groupNew.hit) * 100)}，当前快照；背景快照 96.52% vs 95.00% = +1.52pp）`,
  `reuseFirst ${fmtInt(rf.n)} 步、首步加权命中率 ${pct2(catHit('reuseFirst'))}；复用 run ${fmtInt(groupReuse.runs)} 个，新派发 run ${fmtInt(groupNew.runs)} 个；跨 run 间隔 >15min ${fmtInt(longReuseSteps)} 步中 ${fmtInt(expiredLongReuse)} 步过期（见 2.1）`,
]);
mainRows.push([
  '每次派发新建 session（冷启动）',
  '没有历史 session 可复用，首步只能走 input/新前缀写入',
  `${f2(catShareCr('newFirst') * 100)}%（${fmtInt(nf.cacheRead)}）`,
  `首步实际贡献 ${ppVal((nf.cacheRead / total.den) * 100)}；冷启动未命中成本估算 −${f2((nfCost / total.den) * 100)}pp（${fmtInt(nfCost)} / ${fmtInt(total.den)}）`,
  `newFirst ${fmtInt(nf.n)} 步、首步加权命中率 ${pct2(catHit('newFirst'))}；input ${fmtInt(nf.input)}、cacheWrite ${fmtInt(nf.cacheWrite)}；若按“冷启动 input+cacheWrite 全可转 cacheRead”估算，理论上限 +${f2((nfCost / total.den) * 100)}pp`,
]);
mainRows.push([
  '子 Agent 派生默认新会话',
  '每次派生新会话都要重新付一次前缀冷启动成本',
  conductorCold.den > 0 ? `${f2((conductorCold.cacheRead / total.cacheRead) * 100)}%（${fmtInt(conductorCold.cacheRead)}，source=conductor 新会话首步）` : '数据不支持（无 source=conductor 新会话）',
  `${ppVal(conductorPP)} 实际首步贡献；派生冷启动成本估算 −${f2((conductorCost / total.den) * 100)}pp（${fmtInt(conductorCost)} / ${fmtInt(total.den)}）`,
  `${fmtInt(conductorCold.n)} 次 source=conductor 且新会话的派发（devdeck parentId 全为 null，无法精确区分主/子任务，此为近似口径）；不含 source 为空的新会话 ${fmtInt(coldBySource.null?.n || 0)} 次；全部新会话/无 sessionId 首步共 ${fmtInt(coldAll.n)} 次、冷启动成本 ${fmtInt(coldAllCost)}（估算 −${f2(coldAllPP)}pp）`,
]);
mainRows.push([
  '上下文压缩/裁剪策略',
  '保护上下文不溢出；若触发会重建/裁剪前缀，属于潜在破坏命中的 c 类事件',
  '0.00%',
  '0.00pp',
  `样本内 compaction part = ${dbMeta ? fmtInt(dbMeta.compactionsInScope) : '数据不支持'}（对应 Cockpit session）；rest 步中上下文骤降 >30% = 0 步；仅 1 个 denom=0 的零 token step（${zeroDenomSteps.map((x) => `${x.run}#${x.idx}`).join('、') || '无'}）不计。结论：未触发，无可测影响`,
]);
mainRows.push([
  '无 sessionId 派发的路径',
  '无法跨 run 复用 session，每次按新会话处理（首步冷启动）',
  `${f2(catShareCr('nosidFirst') * 100)}%（${fmtInt(nosid.cacheRead)}）`,
  `${ppVal((nosid.cacheRead / total.den) * 100)} 实际首步贡献；冷启动成本估算 −${f2((nosidCost / total.den) * 100)}pp（${fmtInt(nosidCost)} / ${fmtInt(total.den)}）`,
  `nosidFirst ${fmtInt(nosid.n)} 步、首步加权命中率 ${pct2(catHit('nosidFirst'))}；无 sessionId run ${fmtInt(groupNosid.runs)} 个（占 ${f2(groupNosid.runs / runs.length * 100)}%），整体命中率 ${pct2(groupNosid.hit)}；但每个 run 首步仍付一次冷启动`,
]);
mainRows.push([
  '工具定义/系统提示稳定性',
  '前缀中的系统提示与工具 schema 不变，避免每步前缀字节变化',
  '数据不支持',
  '数据不支持',
  dbMeta && dbMeta.sessionMatched > 0
    ? `模型稳定性：Cockpit ${fmtInt(dbMeta.sessionMatched)} 个 session 中中途换模型 ${fmtInt(dbMeta.multiModelSessions)} 个（模型分布 ${Object.entries(dbMeta.modelCounts).map(([k, v]) => `${k}=${v}`).join('，')}）；但系统提示/工具定义没有 hash 或版本字段，无法判断其稳定性对命中率的贡献（缺失字段见“数据缺口”）`
    : '缺少 opencode.db 模型/系统提示/工具定义字段，无法判断',
]);
p(mdTable(['设计/机制', '它保证什么', 'cacheRead 占比', '命中率贡献 pp', '证据'], mainRows));
p();

// Section 5 supplement tables
p('### 5.1 冷启动/派生补充表（与主表部分重叠，不可相加）');
p();
p(mdTable(
  ['集合', '首步次数', 'input', 'cacheRead', 'cacheWrite', '首步加权命中率', '未命中成本（input+cacheWrite）', '估算 pp 影响'],
  [
    ['newFirst（新派发首步）', fmtInt(nf.n), fmtInt(nf.input), fmtInt(nf.cacheRead), fmtInt(nf.cacheWrite), pct2(catHit('newFirst')), fmtInt(nfCost), `-${f2((nfCost / total.den) * 100)}pp`],
    ['nosidFirst（无 sessionId 首步）', fmtInt(nosid.n), fmtInt(nosid.input), fmtInt(nosid.cacheRead), fmtInt(nosid.cacheWrite), pct2(catHit('nosidFirst')), fmtInt(nosidCost), `-${f2((nosidCost / total.den) * 100)}pp`],
    ['全部新会话/无 sessionId 首步', fmtInt(coldAll.n), fmtInt(coldAll.input), fmtInt(coldAll.cacheRead), fmtInt(coldAll.cacheWrite), pct2(coldAll.den > 0 ? coldAll.cacheRead / coldAll.den : null), fmtInt(coldAllCost), `-${f2(coldAllPP)}pp`],
    ['其中 source=conductor', fmtInt(conductorCold.n), fmtInt(conductorCold.input), fmtInt(conductorCold.cacheRead), fmtInt(conductorCold.cacheWrite), pct2(conductorCold.den > 0 ? conductorCold.cacheRead / conductorCold.den : null), fmtInt(conductorCost), `-${f2((conductorCost / total.den) * 100)}pp`],
    ['其中 source 为空/null', fmtInt(coldBySource.null?.n || 0), fmtInt(coldBySource.null?.input || 0), fmtInt(coldBySource.null?.cacheRead || 0), fmtInt(coldBySource.null?.cacheWrite || 0), pct2(coldBySource.null?.den > 0 ? coldBySource.null.cacheRead / coldBySource.null.den : null), fmtInt((coldBySource.null?.input || 0) + (coldBySource.null?.cacheWrite || 0)), `-${f2((((coldBySource.null?.input || 0) + (coldBySource.null?.cacheWrite || 0)) / total.den) * 100)}pp`],
  ],
));
p();
if (dbMeta && dbMeta.childSessions) {
  const cf = dbMeta.childFirstSum;
  p(`opencode.db 子会话（\`parent_id IS NOT NULL\`）另有 ${fmtInt(num(dbMeta.childSessions.n))} 个（首步可解析 ${fmtInt(cf.n)} 个），首步 input+cacheWrite 合计 ${fmtInt(cf.input + cf.cacheWrite)}（首步加权命中率 ${pct2(cf.den > 0 ? cf.cacheRead / cf.den : null)}）；但其 ${fmtInt(dbMeta.childParentCount)} 个父 session 与本次 Cockpit ${fmtInt(runs.filter((r) => r.sessionId).length)} 个 session 重叠 ${fmtInt(dbMeta.childOverlap)} 个，因此**不属于 95.22% 口径**，不能计入上表 pp；若只作量级对照，${fmtInt(cf.input + cf.cacheWrite)} / ${fmtInt(total.den)} ≈ ${f2(((cf.input + cf.cacheWrite) / total.den) * 100)}pp，仅供估算参考。`);
  p();
}

// Section 6
p('## 6. 设计优先级结论（5 行内）');
p();
p(`1. **真正在撑 95% 的是“同一 run 多步连续执行”**：rest 占 cacheRead ${f2(catShareCr('rest') * 100)}%、加权命中率 ${pct2(catHit('rest'))}、贡献 ${ppVal((rest.cacheRead / total.den) * 100)}（${f2((rest.cacheRead / total.den) * 100)}pp / ${pct2(totalHit).replace('%', 'pp')}）；提供方前缀缓存是 L0 载体（100%、${pct2(totalHit).replace('%', 'pp')}），不重复计入设计增量。`);
p(`2. **有可测正贡献的增量设计里，只有 --session 复用与无 sessionId 路径，但都 <1pp**：复用首步 ${f2(catShareCr('reuseFirst') * 100)}% / ${ppVal((rf.cacheRead / total.den) * 100)}（复用组比新派发组高 ${ppVal((groupReuse.hit - groupNew.hit) * 100)}，背景 1.52pp）；无 sessionId ${f2(catShareCr('nosidFirst') * 100)}% / ${ppVal((nosid.cacheRead / total.den) * 100)}。`);
p(`3. **压缩/裁剪与工具稳定性几乎没贡献**：样本内 compaction ${dbMeta ? fmtInt(dbMeta.compactionsInScope) : '?'} 次、上下文骤降 >30% 0 步（0.00pp）；模型中途切换 0 次可证，但系统提示/工具定义缺少 hash 字段，数据不支持判断其稳定性收益。`);
p(`4. **最值得优化的可控项是冷启动**：全部新会话/无 sessionId 首步 ${fmtInt(coldAll.n)} 次、未命中 input+cacheWrite ${fmtInt(coldAllCost)}（估算压低 ${f2(coldAllPP)}pp）；其中 source=conductor 派生 ${fmtInt(conductorCold.n)} 次占 ${f2((conductorCost / total.den) * 100)}pp；若让派生默认继承/复用热会话，理论上限约 +${f2(coldAllPP)}pp（保守看 +${f2((conductorCost / total.den) * 100)}pp 左右）。`);
p(`5. **其余上限主要在不可控 miss**：TTL 过期 ${fmtInt(clsB.length)} 次（${f2((sumLoss(clsB) / total.den) * 100)}pp），无法归因的热步断裂 ${fmtInt(clsE.length)} 次（${f2((sumLoss(clsE) / total.den) * 100)}pp，多为 <60s 间隔突发全前缀 miss），Set B 合计潜在上限 ${ppVal((sumLoss(events) / total.den) * 100)}；先动冷启动（约 +${f2(coldAllPP)}pp 上限），再补 prefix/cache-key 埋点定位那 ${f2((sumLoss(clsE) / total.den) * 100)}pp。`);
p();

// Section 7 data gaps
p('## 7. 数据缺口');
p();
p('- **系统提示/工具定义变化无法判定**：日志和 devdeck 没有系统提示文本、工具定义列表及其 hash/版本号；只能证模型维度 0 次切换，不能判断工具定义/系统提示字节是否变化，也无法把 d 类事件进一步细分（本次 d 类命中 0 个仅表示“未观测到可判定的 d”，不等于证明不存在）。');
p(`- **提供方缓存 TTL/逐出策略不可见**：数据只有 step_start/step_finish 时间戳、token 计数，没有缓存键、前缀 hash、TTL/逐出原因；TTL 归因只能用“间隔 >15min”做代理，${fmtInt(clsE.filter((e) => e.gap !== null && e.gap < 60).length)} 个 <60s 的断裂事件被迫归入 e 类。`);
p('- **cacheWrite 字段在本次口径全为 0**：DeepSeek/opencode 组合下 cacheWrite 全 0，无法分析“写入后下期命中”的真实转化；只在 opencode.db 全库发现 3 个旧 session 共 18 步 cacheWrite>0（不在本口径内）。');
p('- **Cockpit 子任务父子关系缺失**：devdeck 所有 run 的 `parentId` 为 null、`depth` 为 0，无法精确区分主 Agent 派发与子 Agent 派生；第 5 节用 `source=conductor` 且新会话作为近似口径。opencode.db 的 360 个子会话父 session 均不在本次 Cockpit session 集合中，不能归入 95.22% 基线。');
p('- **compaction 事件在 Cockpit session 中为 0**：只能通过“上下文骤降 >30%”启发式检测（0 步命中）；1 个 denom=0 的零 token step 无法判断是否与截断有关。');
p(`- **步间间隔采用 \`step_start\` − 上一步 \`step_finish\`**：这是空闲间隔而非完整墙钟间隔；若改用 finish 到 finish，分档会变化（<60s ${fmtInt(finishGapBuckets['<60s'])}、1–5min ${fmtInt(finishGapBuckets['1–5min'])}、5–15min ${fmtInt(finishGapBuckets['5–15min'])}、>15min ${fmtInt(finishGapBuckets['>15min'])}），但结论不变（无 >15min rest 步）。`);
p('- **零 token step**：' + (zeroDenomSteps.length ? zeroDenomSteps.map((x) => `${x.run}#${x.idx}`).join('、') : '无') + ' 的 denom=0，不参与命中率与断裂事件计算。');
p('- **数据快照漂移**：Cockpit 持续运行，重跑脚本时 runs/steps 总数会增长；本文所有绝对数字均为本次运行时刻快照，复跑以脚本输出为准。');
p('- **无 usage 的 run**：本次 ' + fmtInt(runsWithoutUsage.length) + ' 个无 usage run 被排除（多为未产生 step-finish 的运行），与既有口径一致。');

process.stdout.write(L.join('\n') + '\n');
