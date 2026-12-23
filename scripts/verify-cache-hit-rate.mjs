#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const usageLib = require('../electron/lib/usage.js');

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
const HAS_DB = fs.existsSync(OPENCODE_DB) && which('sqlite3');

function which(bin) {
  try {
    return execFileSync('/usr/bin/which', [bin], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

function pct(x) {
  if (x === null || x === undefined) return '—';
  return (x * 100).toFixed(2) + '%';
}

function rawTokensFromEvent(ev) {
  const part = ev && ev.part && typeof ev.part === 'object' ? ev.part : null;
  const isStep =
    ev.type === 'step_finish' ||
    (part && part.type === 'step-finish') ||
    (ev.type === 'step-finish' && ev.tokens);
  if (!isStep) return null;
  const t = (part && part.tokens) || ev.tokens;
  if (!t || typeof t !== 'object') return null;
  const cache = t.cache && typeof t.cache === 'object' ? t.cache : {};
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const input = num(t.input ?? t.input_tokens ?? t.prompt_tokens);
  const output = num(t.output ?? t.output_tokens ?? t.completion_tokens);
  const reasoning = num(t.reasoning ?? t.reasoning_tokens);
  const cacheRead = num(cache.read ?? cache.cacheRead ?? t.cache_read ?? t.cache_read_input_tokens);
  const cacheWrite = num(
    cache.write ?? cache.cacheWrite ?? t.cache_write ?? t.cache_creation_input_tokens,
  );
  const totalRaw = t.total ?? t.total_tokens;
  const total =
    totalRaw !== undefined && Number.isFinite(Number(totalRaw))
      ? num(totalRaw)
      : input + output + reasoning + cacheRead + cacheWrite;
  return { input, output, reasoning, cacheRead, cacheWrite, total };
}

function summarizeRaw(steps) {
  if (!steps.length) return null;
  const agg = { steps: steps.length, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  for (const s of steps) {
    agg.input += s.input;
    agg.output += s.output;
    agg.reasoning += s.reasoning;
    agg.cacheRead += s.cacheRead;
    agg.cacheWrite += s.cacheWrite;
    agg.total += s.total;
  }
  const last = steps[steps.length - 1];
  const contextTokens = last.input + last.cacheRead + last.cacheWrite;
  const denom = agg.input + agg.cacheRead + agg.cacheWrite;
  const cacheHitRate = denom > 0 ? round6(agg.cacheRead / denom) : null;
  return { ...agg, contextTokens, cacheHitRate };
}

function parseStepsFromText(text) {
  const steps = [];
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const t = rawTokensFromEvent(ev);
    if (t) steps.push(t);
  }
  return steps;
}

function loadRuns() {
  if (!DEV_DECK) return [];
  const data = JSON.parse(fs.readFileSync(DEV_DECK, 'utf8'));
  return (data.orchestrator && data.orchestrator.runs) || [];
}

function queryDbWithParam(sessionId) {
  if (!HAS_DB) return null;
  try {
    const out = execFileSync(
      'sqlite3',
      [
        OPENCODE_DB,
        `select data from part where session_id='${sessionId.replace(/'/g, "''")}' and data like '%step-finish%' order by time_created`,
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const steps = [];
    for (const line of out.split('\n')) {
      if (!line.trim()) continue;
      try {
        const t = rawTokensFromEvent(JSON.parse(line));
        if (t) steps.push(t);
      } catch {
        /* skip */
      }
    }
    return steps.length ? steps : null;
  } catch {
    return null;
  }
}

function printTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(String(h).length, ...rows.map((r) => String(r[i] ?? '').length)));
  const fmt = (r) => r.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ');
  console.log(fmt(headers));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(fmt(r));
}

const runs = loadRuns();
console.log('== 数据源 ==');
console.log('devdeck:', DEV_DECK || '未找到');
console.log('logs   :', LOGS_DIR);
console.log('sqlite :', HAS_DB ? OPENCODE_DB : '不可用/不存在');
console.log('runs   :', runs.length);

const runIds = new Set(runs.map((r) => r.id));
const selected = [
  'run_mxzyfvvk_u7lz',
  'run_mxy0hs1m_023z',
  'run_mxy0j2j1_72y8',
  'run_mxkhnubg_pdsx',
  'run_mxzw09yf_tygf',
  'run_mxx3thoi_5hyv',
].filter((id) => runIds.has(id));
for (const r of runs) {
  if (selected.length >= 8) break;
  if (r.usage && r.status === 'done' && !selected.includes(r.id)) selected.push(r.id);
}

console.log('\n== 表1：Cockpit run 原始日志（独立重算） vs 记录值 ==');
const table1 = [];
let allChecked = 0;
let allMatched = 0;
const mismatches = [];
for (const r of runs) {
  if (!r.usage) continue;
  const logPath = path.join(LOGS_DIR, `${r.id}.log`);
  if (!fs.existsSync(logPath)) continue;
  const manual = summarizeRaw(parseStepsFromText(fs.readFileSync(logPath, 'utf8')));
  if (!manual) continue;
  allChecked++;
  const fields = ['steps', 'input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'total', 'contextTokens', 'cacheHitRate'];
  const bad = fields.filter((f) => manual[f] !== r.usage[f]);
  if (bad.length === 0) allMatched++;
  else if (mismatches.length < 10) mismatches.push({ id: r.id, bad, manual, stored: r.usage });
  if (selected.includes(r.id)) {
    table1.push([
      r.id,
      r.sessionId || '(无)',
      r.status,
      manual.steps,
      manual.input,
      manual.cacheRead,
      manual.cacheWrite,
      pct(manual.cacheHitRate),
      pct(r.usage.cacheHitRate),
      bad.length === 0 ? '一致' : `不一致(${bad.join(',')})`,
    ]);
  }
}
printTable(
  ['run', 'session', 'status', 'steps', 'input', 'cacheRead', 'cacheWrite', '手算命中率', 'cockpit记录', '是否一致'],
  table1,
);
console.log(`全量核对：${allChecked} 个带 usage 的 run，一致 ${allMatched}，不一致 ${allChecked - allMatched}`);
if (mismatches.length) console.log('不一致样例：', JSON.stringify(mismatches.map((m) => ({ id: m.id, bad: m.bad })), null, 2));

console.log('\n== 表2：opencode.db 原始 session（独立重算） vs Cockpit 同会话记录 ==');
const table2 = [];
if (HAS_DB) {
  const bySession = new Map();
  for (const r of runs) {
    if (!r.sessionId) continue;
    if (!bySession.has(r.sessionId)) bySession.set(r.sessionId, []);
    bySession.get(r.sessionId).push(r);
  }
  const dbSessions = [
    'ses_d5dae50ecffetf8ZJeX2QkOe05',
    'ses_d5dac6c33ffe0lq1NHsvT7VXvc',
    'ses_d5dab8620ffejz4OUQa57C1FeA',
  ];
  for (const [sid, list] of bySession) {
    if (dbSessions.length >= 6) break;
    if (list.length !== 1) continue;
    const r = list[0];
    if (!r.usage || r.status === 'running' || !r.usage.steps) continue;
    if (!dbSessions.includes(sid)) dbSessions.push(sid);
  }
  for (const sid of [...new Set(dbSessions)]) {
    const steps = queryDbWithParam(sid);
    if (!steps) continue;
    const manual = summarizeRaw(steps);
    const list = bySession.get(sid) || [];
    const r = list.length === 1 ? list[0] : null;
    const stored = r && r.usage ? r : null;
    if (!stored) continue;
    const matched = ['steps', 'input', 'cacheRead', 'cacheWrite', 'cacheHitRate', 'contextTokens'].every(
      (f) => manual[f] === stored.usage[f],
    );
    const label = matched
      ? '一致'
      : manual.steps !== stored.usage.steps
        ? '口径差异(会话含多次run)'
        : '不一致';
    table2.push([
      sid,
      stored.id,
      manual.steps,
      manual.input,
      manual.cacheRead,
      manual.cacheWrite,
      pct(manual.cacheHitRate),
      pct(stored.usage.cacheHitRate),
      label,
    ]);
  }
  printTable(
    ['session', 'run', 'steps', 'input', 'cacheRead', 'cacheWrite', '手算命中率', 'cockpit记录', '是否一致'],
    table2,
  );
} else {
  console.log('sqlite3 或 opencode.db 不可用，跳过');
}

console.log('\n== 表3：同一 opencode 会话连续多次派发（Cockpit 记录） ==');
const bySession = new Map();
for (const r of runs) {
  if (!r.sessionId || !r.usage) continue;
  if (!bySession.has(r.sessionId)) bySession.set(r.sessionId, []);
  bySession.get(r.sessionId).push(r);
}
const pairs = [];
for (const [sid, list] of bySession) {
  const ordered = list.slice().sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  if (ordered.length < 2) continue;
  for (let i = 1; i < ordered.length; i++) {
    const a = ordered[i - 1];
    const b = ordered[i];
    if (a.usage.cacheHitRate === null || b.usage.cacheHitRate === null) continue;
    pairs.push({ sid, a, b, delta: b.usage.cacheHitRate - a.usage.cacheHitRate });
  }
}
const rise = pairs.filter((p) => p.delta > 0);
const avgDelta = pairs.length ? pairs.reduce((s, p) => s + p.delta, 0) / pairs.length : 0;
console.log(`共享会话的连续派发对：${pairs.length} 对，其中上升 ${rise.length} 对，平均变化 ${pct(avgDelta)}`);
for (const p of pairs.slice().sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta)).slice(0, 8)) {
  console.log(
    `${p.sid} | ${p.a.id}(${p.a.usage.steps}步, ${pct(p.a.usage.cacheHitRate)}) -> ${p.b.id}(${p.b.usage.steps}步, ${pct(p.b.usage.cacheHitRate)}) | Δ=${pct(p.delta)}`,
  );
}
const risingExamples = pairs
  .filter((p) => p.delta > 0)
  .sort((x, y) => y.delta - x.delta)
  .slice(0, 5);
console.log('典型上升样例：');
for (const p of risingExamples) {
  console.log(
    `${p.a.id} ${pct(p.a.usage.cacheHitRate)} -> ${p.b.id} ${pct(p.b.usage.cacheHitRate)} (Δ=${pct(p.delta)})`,
  );
}

console.log('\n== 表4：含 cacheWrite 的真实会话（opencode.db）口径对比 ==');
const writeSessions = ['ses_28ee8abcbffei5PN9UuQxPcRT0', 'ses_28abdfe3affehF96wO7lSBvkNA', 'ses_25228a336ffea5h0VUlG2X52uD'];
const table4 = [];
for (const sid of writeSessions) {
  const steps = queryDbWithParam(sid);
  if (!steps) continue;
  const m = summarizeRaw(steps);
  const current = m.input + m.cacheRead + m.cacheWrite > 0 ? round6(m.cacheRead / (m.input + m.cacheRead + m.cacheWrite)) : null;
  const excludeWrite = m.input + m.cacheRead > 0 ? round6(m.cacheRead / (m.input + m.cacheRead)) : null;
  const writeAsHit = m.input + m.cacheRead + m.cacheWrite > 0 ? round6((m.cacheRead + m.cacheWrite) / (m.input + m.cacheRead + m.cacheWrite)) : null;
  table4.push([sid, m.steps, m.input, m.cacheRead, m.cacheWrite, pct(current), pct(excludeWrite), pct(writeAsHit)]);
}
printTable(['session', 'steps', 'input', 'cacheRead', 'cacheWrite', '现行(含write分母)', '分母剔除write', 'write视作命中'], table4);

console.log('\n== 边界场景 ==');
const writeSessionsSteps = writeSessions.map((sid) => ({ sid, steps: queryDbWithParam(sid) })).filter((x) => x.steps);
for (const { sid, steps } of writeSessionsSteps) {
  const first = steps[0];
  const firstDen = first.input + first.cacheRead + first.cacheWrite;
  const firstHit = firstDen > 0 ? round6(first.cacheRead / firstDen) : null;
  console.log(
    `首步冷启动 ${sid}: input=${first.input}, read=${first.cacheRead}, write=${first.cacheWrite} -> 现行命中率=${pct(firstHit)}` +
      ` (若write视为命中: ${pct(firstDen > 0 ? round6((first.cacheRead + first.cacheWrite) / firstDen) : null)})`,
  );
  const zeroRead = steps.find((s) => s.cacheRead === 0 && s.cacheWrite > 0 && s.input + s.cacheRead + s.cacheWrite > 0);
  if (zeroRead) {
    const d = zeroRead.input + zeroRead.cacheRead + zeroRead.cacheWrite;
    console.log(
      `  read=0/write>0 单步: input=${zeroRead.input}, read=${zeroRead.cacheRead}, write=${zeroRead.cacheWrite} -> 现行命中率=${pct(round6(zeroRead.cacheRead / d))} (write视作命中=${pct(round6(zeroRead.cacheWrite / d))})`,
    );
  }
}

const noUsage = runs.filter((r) => !r.usage);
const noUsageByStatus = noUsage.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {});
const withUsage = runs.filter((r) => r.usage);
const abortedWith = withUsage.filter((r) => r.status === 'aborted');
console.log(
  `无 usage 的 run：${noUsage.length} 个，状态分布 ${JSON.stringify(noUsageByStatus)} -> usage=null，UI fmtPct(null) 显示 "—"（非 NaN/0）`,
);
console.log(
  `aborted 且带 usage 的 run：${abortedWith.length} 个（按已完成 step 计算），示例：` +
    abortedWith
      .slice(0, 3)
      .map((r) => `${r.id}: steps=${r.usage.steps}, hit=${pct(r.usage.cacheHitRate)}`)
      .join('; '),
);
const synthetic = usageLib.summarizeSteps([]);
const onlyTotal = usageLib.normalizeTokens({ total: 100 });
const missingFieldsSum = usageLib.summarizeSteps([{ tokens: onlyTotal, raw: { total: 100 }, cost: null }]);
console.log(
  `合成边界（electron/lib/usage.js 实测）：summarizeSteps([]) = ${JSON.stringify(synthetic)}；` +
    `normalizeTokens({total:100}) = ${JSON.stringify(onlyTotal)}；` +
    `summarizeSteps([only total]) = ${JSON.stringify({ steps: missingFieldsSum.steps, contextTokens: missingFieldsSum.contextTokens, cacheHitRate: missingFieldsSum.cacheHitRate })}`,
);
const truncatedAborted = runs.find((r) => r.status === 'aborted' && r.usage && r.usage.steps > 0);
console.log(
  `截断日志（aborted 中途）：仍按已有 step 产出 usage（非 null），如 ${truncatedAborted ? truncatedAborted.id : '无'}`,
);

const totalRuns = runs.length;
const writeRuns = withUsage.filter((r) => r.usage.cacheWrite > 0).length;
console.log(
  `\n汇总：总 run ${totalRuns}，带 usage ${withUsage.length}，无 usage ${noUsage.length}，cockpit run 中 cacheWrite>0 的数量 ${writeRuns}`,
);
if (allChecked !== allMatched) process.exitCode = 1;
