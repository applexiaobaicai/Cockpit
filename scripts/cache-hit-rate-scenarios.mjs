#!/usr/bin/env node
// 只读统计：Cockpit run 缓存命中率的场景分布
// 口径：denom = Σinput + ΣcacheRead + ΣcacheWrite，hitRate = ΣcacheRead / denom
// 不修改任何数据文件，结果输出到 stdout。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const RUNS_DIR = process.env.COCKPIT_RUNS_DIR || path.join(HOME, '.cockpit', 'orchestrator');
const LOGS_DIR = path.join(RUNS_DIR, 'logs');
const DEV_DECK =
  process.env.COCKPIT_DEV_DECK ||
  [
    path.join(HOME, 'Library', 'Application Support', 'Cockpit', 'devdeck.json'),
    path.join(HOME, '.config', 'Cockpit', 'devdeck.json'),
  ].find((p) => fs.existsSync(p));

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

function pct(x, digits = 2) {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—';
  return (x * 100).toFixed(digits) + '%';
}

function pp(x, digits = 1) {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—';
  return (x >= 0 ? '+' : '') + (x * 100).toFixed(digits) + 'pp';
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
  return { input, output, reasoning, cacheRead, cacheWrite };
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

function summarizeRaw(steps) {
  if (!steps.length) return null;
  const agg = { steps: steps.length, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  for (const s of steps) {
    agg.input += s.input;
    agg.output += s.output;
    agg.reasoning += s.reasoning;
    agg.cacheRead += s.cacheRead;
    agg.cacheWrite += s.cacheWrite;
  }
  const denom = agg.input + agg.cacheRead + agg.cacheWrite;
  agg.cacheHitRate = denom > 0 ? round6(agg.cacheRead / denom) : null;
  agg.writeAsHitRate = denom > 0 ? round6((agg.cacheRead + agg.cacheWrite) / denom) : null;
  return agg;
}

function stepRate(s) {
  const denom = s.input + s.cacheRead + s.cacheWrite;
  return denom > 0 ? s.cacheRead / denom : null;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function stats(values) {
  const clean = values.filter((v) => v !== null && v !== undefined && Number.isFinite(v));
  if (!clean.length) return { n: 0 };
  const s = clean.slice().sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    median: percentile(s, 0.5),
    mean: sum / s.length,
    p25: percentile(s, 0.25),
    p75: percentile(s, 0.75),
    min: s[0],
    max: s[s.length - 1],
  };
}

function bucketOf(h) {
  if (h < 0.3) return 'lt30';
  if (h <= 0.7) return '30_70';
  if (h <= 0.9) return '70_90';
  if (h <= 0.95) return '90_95';
  return 'gt95';
}

const BUCKET_LABELS = [
  ['lt30', '<30%'],
  ['30_70', '30%–70%（含两端）'],
  ['70_90', '70%–90%（不含 70%，含 90%）'],
  ['90_95', '90%–95%（不含 90%，含 95%）'],
  ['gt95', '>95%'],
];

function mdTable(headers, rows) {
  const cell = (v) => String(v ?? '').replace(/\|/g, '\\|');
  const out = [];
  out.push('| ' + headers.map(cell).join(' | ') + ' |');
  out.push('| ' + headers.map(() => '---').join(' | ') + ' |');
  for (const r of rows) out.push('| ' + r.map(cell).join(' | ') + ' |');
  return out.join('\n');
}

// ---------- 加载数据 ----------
if (!DEV_DECK) {
  console.error('未找到 devdeck.json');
  process.exit(1);
}
const rawData = JSON.parse(fs.readFileSync(DEV_DECK, 'utf8'));
const allRuns = (rawData.orchestrator && rawData.orchestrator.runs) || [];
const runsWithUsage = allRuns.filter((r) => r.usage && r.usage.cacheHitRate !== null && r.usage.cacheHitRate !== undefined);
const runsWithoutUsage = allRuns.filter((r) => !(r.usage && r.usage.cacheHitRate !== null && r.usage.cacheHitRate !== undefined));

// 解析每个 run 的日志，做独立重算校验
let logChecked = 0;
let logMatched = 0;
let logMissing = 0;
const mismatchSamples = [];
for (const r of runsWithUsage) {
  const logPath = path.join(LOGS_DIR, `${r.id}.log`);
  if (!fs.existsSync(logPath)) {
    logMissing++;
    r.stepsDetail = null;
    continue;
  }
  const steps = parseStepsFromText(fs.readFileSync(logPath, 'utf8'));
  const manual = summarizeRaw(steps);
  if (!manual) {
    logMissing++;
    r.stepsDetail = null;
    continue;
  }
  logChecked++;
  const fields = ['steps', 'input', 'cacheRead', 'cacheWrite', 'cacheHitRate'];
  const bad = fields.filter((f) => manual[f] !== r.usage[f]);
  if (!bad.length) logMatched++;
  else if (mismatchSamples.length < 5) mismatchSamples.push({ id: r.id, bad, manual, stored: r.usage });
  r.stepsDetail = steps;
  r.manual = manual;

  // run 级指标（用重算值以保持一致；校验一致时等价）
  r.hit = manual.cacheHitRate;
  r.writeHit = manual.writeAsHitRate;
}

// 只保留有日志、可重算的 run（正常应等于 runsWithUsage）
const runs = runsWithUsage.filter((r) => r.manual && Number.isFinite(r.hit));
const N = runs.length;

// 按 startedAt 排序后判定派发类型
const ordered = runs.slice().sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0) || String(a.id).localeCompare(String(b.id)));
const sessionSeen = new Map();
for (const r of ordered) {
  if (!r.sessionId) {
    r.dispatch = '无 sessionId';
    r.dispatchSub = '无 sessionId';
    r.reuseIndex = null;
    continue;
  }
  const prev = sessionSeen.get(r.sessionId) || 0;
  sessionSeen.set(r.sessionId, prev + 1);
  r.reuseIndex = prev + 1;
  r.dispatch = prev === 0 ? '新派发' : '复用已有 session';
  r.dispatchSub = prev === 0 ? '新派发' : prev === 1 ? '复用-第2次' : '复用-第3次及以上';
}

function stepBucket(steps) {
  if (steps <= 1) return '1 步';
  if (steps <= 4) return '2–4 步';
  if (steps <= 9) return '5–9 步';
  if (steps <= 19) return '10–19 步';
  return '20+ 步';
}
const STEP_BUCKETS = ['1 步', '2–4 步', '5–9 步', '10–19 步', '20+ 步'];
for (const r of runs) {
  r.stepBucket = stepBucket(r.usage.steps);
}

function scenarioRow(label, subset) {
  const hits = subset.map((r) => r.hit);
  const writes = subset.map((r) => r.writeHit);
  const st = stats(hits);
  const wt = stats(writes);
  const gt90 = subset.filter((r) => r.hit > 0.9).length;
  const small = subset.length < 10 ? '⚠ N<10' : '';
  return [
    label,
    subset.length,
    pct(st.median),
    pct(st.mean),
    `${pct(st.p25)} – ${pct(st.p75)}`,
    `${pct(st.min)} – ${pct(st.max)}`,
    subset.length ? `${gt90}/${subset.length} (${pct(gt90 / subset.length)})` : '—',
    pct(wt.median),
    small,
  ];
}

console.log('# 缓存命中率场景分析（只读重算）');
console.log('');
console.log(`- devdeck: ${DEV_DECK}`);
console.log(`- logs: ${LOGS_DIR}`);
console.log(`- 快照时间: ${new Date().toISOString()}`);
console.log(`- 全部 run: ${allRuns.length}；带 usage: ${runsWithUsage.length}；无 usage: ${runsWithoutUsage.length}；参与统计: ${N}`);
console.log(`- 日志重算校验: 检查 ${logChecked}，字段完全一致 ${logMatched}，缺日志/无 step ${logMissing}，不一致 ${logChecked - logMatched}`);
if (mismatchSamples.length) console.log('- 不一致样例: ' + JSON.stringify(mismatchSamples));
console.log('');

// 无 usage 明细
const noUsageBy = {};
for (const r of runsWithoutUsage) {
  const k = `${r.status} / ${r.tool} / ${r.sessionId ? '有sessionId' : '无sessionId'}`;
  noUsageBy[k] = (noUsageBy[k] || 0) + 1;
}
console.log('无 usage 的 run 分布: ' + JSON.stringify(noUsageBy));
console.log('');

// ---------- 总体分布 ----------
console.log('## 总体分布（run 级，N=' + N + '）');
console.log('');
const overall = stats(runs.map((r) => r.hit));
const overallWrite = stats(runs.map((r) => r.writeHit));
console.log(
  mdTable(
    ['指标', '数值'],
    [
      ['样本数 N', overall.n],
      ['中位数', pct(overall.median)],
      ['均值', pct(overall.mean)],
      ['P25', pct(overall.p25)],
      ['P75', pct(overall.p75)],
      ['最小', pct(overall.min)],
      ['最大', pct(overall.max)],
      ['write 视作命中中位数', pct(overallWrite.median)],
      ['write 视作命中均值', pct(overallWrite.mean)],
      ['cacheWrite > 0 的 run 数', runs.filter((r) => r.manual.cacheWrite > 0).length],
    ],
  ),
);
console.log('');
const bucketCounts = {};
for (const [k] of BUCKET_LABELS) bucketCounts[k] = 0;
for (const r of runs) bucketCounts[bucketOf(r.hit)]++;
const bucketRows = BUCKET_LABELS.map(([k, label]) => [label, bucketCounts[k], pct(bucketCounts[k] / N)]);
const gt90 = runs.filter((r) => r.hit > 0.9).length;
const gt95 = bucketCounts.gt95;
bucketRows.push(['>90%（累计口径 = 90–95% + >95%）', gt90, pct(gt90 / N)]);
bucketRows.push(['>95%（累计口径）', gt95, pct(gt95 / N)]);
console.log(mdTable(['分档', 'run 数', '占比'], bucketRows));
console.log('');

// ---------- 按场景主表 ----------
console.log('## 按场景主表（run 级；A–D 每个维度各自 N 加总 = ' + N + '）');
console.log('');
const SCENARIO_HEADERS = ['维度', '场景', 'N', '中位数', '均值', '典型区间 P25–P75', '最小–最大', '>90% 占比', 'write视作命中中位数', '备注'];
const mainRows = [];

function addDimension(dim, defs) {
  let sum = 0;
  for (const [label, filter] of defs) {
    const subset = runs.filter(filter);
    sum += subset.length;
    const row = scenarioRow(label, subset);
    mainRows.push([dim, ...row]);
  }
  if (sum !== N) mainRows.push([dim, `（校验：合计 ${sum} ≠ ${N}）`, '', '', '', '', '', '', '', '']);
}

addDimension('步数', STEP_BUCKETS.map((b) => [b, (r) => r.stepBucket === b]));
addDimension('派发', [
  ['新派发（session 首次运行）', (r) => r.dispatchSub === '新派发'],
  ['复用-第2次', (r) => r.dispatchSub === '复用-第2次'],
  ['复用-第3次及以上', (r) => r.dispatchSub === '复用-第3次及以上'],
  ['无 sessionId', (r) => r.dispatchSub === '无 sessionId'],
]);
addDimension('状态', [
  ['done', (r) => r.status === 'done'],
  ['aborted', (r) => r.status === 'aborted'],
  ['error', (r) => r.status === 'error'],
  ['running', (r) => r.status === 'running'],
]);
addDimension('工具', [
  ['opencode', (r) => r.tool === 'opencode'],
  ['claude', (r) => r.tool === 'claude'],
  ['其他', (r) => r.tool !== 'opencode' && r.tool !== 'claude'],
]);
console.log(mdTable(SCENARIO_HEADERS, mainRows));
console.log('');

// 合并的新派发 vs 复用视图（方便直接引用）
console.log('### 派发方式合并视图');
console.log('');
const dispatchRows = [
  scenarioRow('新派发（session 首次运行）', runs.filter((r) => r.dispatchSub === '新派发')),
  scenarioRow('复用已有 session（第2次+）', runs.filter((r) => r.dispatch === '复用已有 session')),
  scenarioRow('无 sessionId', runs.filter((r) => r.dispatch === '无 sessionId')),
];
console.log(mdTable(SCENARIO_HEADERS.slice(1), dispatchRows));
console.log('');

// ---------- 附加切面（重叠） ----------
console.log('## 附加切面（与上面的维度重叠，不参与 N 加总）');
console.log('');
const overlayDefs = [
  ['长会话稳定态：run 步数 ≥10', (r) => r.usage.steps >= 10],
  ['长会话稳定态：run 步数 ≥20', (r) => r.usage.steps >= 20],
  ['单步 run（1 步）', (r) => r.usage.steps === 1],
];
const overlayRows = overlayDefs.map(([label, f]) => ['附加', ...scenarioRow(label, runs.filter(f))]);
console.log(mdTable(SCENARIO_HEADERS, overlayRows));
console.log('');

// ---------- 步骤级（冷启动 vs 后续步骤） ----------
console.log('## 步骤级（step 级；不参与 run 级 N 加总）');
console.log('');
const stepSamples = [];
const firstRuns = [];
const pairedDeltas = [];
const restAll = [];
const restLong10 = [];
const restLong20 = [];
const firstLong20 = [];
for (const r of runs) {
  const steps = r.stepsDetail;
  if (!steps || !steps.length) continue;
  const rates = steps.map(stepRate);
  if (rates[0] !== null) {
    stepSamples.push({ kind: '第 1 步（全部 run）', rate: rates[0], run: r });
    firstRuns.push(rates[0]);
  }
  const rest = rates.slice(1).filter((x) => x !== null);
  for (const x of rest) {
    stepSamples.push({ kind: '后续步骤（第 2 步起，全部）', rate: x, run: r });
    restAll.push(x);
  }
  if (r.usage.steps >= 10) restLong10.push(...rest);
  if (r.usage.steps >= 20) {
    restLong20.push(...rest);
    if (rates[0] !== null) firstLong20.push(rates[0]);
  }
  if (rates[0] !== null && rest.length) {
    pairedDeltas.push(rest.reduce((a, b) => a + b, 0) / rest.length - rates[0]);
  }
}
function stepRow(label, values) {
  const st = stats(values);
  return [label, st.n, pct(st.median), pct(st.mean), pct(st.p25), pct(st.p75), `${pct(st.min)} – ${pct(st.max)}`];
}
const stepRows = [
  stepRow('第 1 步（全部 run 的首步）', firstRuns),
  ...STEP_BUCKETS.map((b) => {
    const vals = [];
    for (const r of runs) {
      if (r.stepBucket !== b || !r.stepsDetail || !r.stepsDetail.length) continue;
      const x = stepRate(r.stepsDetail[0]);
      if (x !== null) vals.push(x);
    }
    return stepRow(`第 1 步（${b} run 的首步）`, vals);
  }),
  stepRow('后续步骤（第 2 步起，全部 run）', restAll),
  stepRow('后续步骤（≥10 步 run）', restLong10),
  stepRow('后续步骤（≥20 步 run）', restLong20),
];
console.log(mdTable(['步骤场景', '样本步数 N', '中位数', '均值', 'P25', 'P75', '最小–最大'], stepRows));
console.log('');
const pd = stats(pairedDeltas);
const improved = pairedDeltas.filter((d) => d > 0).length;
const declined = pairedDeltas.filter((d) => d < 0).length;
console.log(
  `逐 run 配对（后续步骤均值 − 首步命中率）：N=${pd.n} 个 run（仅 ≥2 步），中位数 ${pp(pd.median)}，均值 ${pp(pd.mean)}；` +
    `改善 ${improved} 个、下降 ${declined} 个、持平 ${pd.n - improved - declined} 个。`,
);
console.log('');

// ---------- 低命中构成 ----------
console.log('## 低命中 run 构成（<30%）');
console.log('');
const low = runs.filter((r) => r.hit < 0.3);
const high = runs.filter((r) => r.hit > 0.95);
function comp(list, keyFn) {
  const m = {};
  for (const r of list) m[keyFn(r)] = (m[keyFn(r)] || 0) + 1;
  return m;
}
console.log(`- <30%：N=${low.length}（${pct(low.length / N)}）；步数构成 ${JSON.stringify(comp(low, (r) => r.stepBucket))}；派发构成 ${JSON.stringify(comp(low, (r) => r.dispatch))}；状态构成 ${JSON.stringify(comp(low, (r) => r.status))}`);
console.log(`- >95%：N=${high.length}（${pct(high.length / N)}）；步数构成 ${JSON.stringify(comp(high, (r) => r.stepBucket))}；派发构成 ${JSON.stringify(comp(high, (r) => r.dispatch))}`);
console.log('- 最低 10 个 run：');
for (const r of runs.slice().sort((a, b) => a.hit - b.hit).slice(0, 10)) {
  console.log(`  - ${r.id} | ${pct(r.hit)} | ${r.usage.steps}步 | ${r.status} | ${r.dispatch} | ${String(r.title || '').slice(0, 40)}`);
}
console.log('');

// ---------- 其他诊断 ----------
console.log('## 其他诊断');
console.log('');
const single = runs.filter((r) => r.usage.steps === 1);
const singleNew = single.filter((r) => r.dispatchSub === '新派发');
const singleReuse = single.filter((r) => r.dispatch === '复用已有 session');
console.log(
  `- 单步 run 共 ${single.length}：新派发 ${singleNew.length}（中位数 ${pct(stats(singleNew.map((r) => r.hit)).median)}，均值 ${pct(stats(singleNew.map((r) => r.hit)).mean)}），` +
    `复用 ${singleReuse.length}（中位数 ${pct(stats(singleReuse.map((r) => r.hit)).median)}，均值 ${pct(stats(singleReuse.map((r) => r.hit)).mean)}），` +
    `无 sessionId ${single.length - singleNew.length - singleReuse.length}`,
);
const reuse = runs.filter((r) => r.dispatch === '复用已有 session');
const reuseImprove = [];
const bySession = new Map();
for (const r of ordered) {
  if (!r.sessionId) continue;
  if (!bySession.has(r.sessionId)) bySession.set(r.sessionId, []);
  bySession.get(r.sessionId).push(r);
}
for (const [, list] of bySession) {
  for (let i = 1; i < list.length; i++) {
    reuseImprove.push({ prev: list[i - 1], cur: list[i], delta: list[i].hit - list[i - 1].hit });
  }
}
console.log(
  `- 同 session 连续两次派发：${reuseImprove.length} 对，命中率上升 ${reuseImprove.filter((p) => p.delta > 0).length} 对，` +
    `下降 ${reuseImprove.filter((p) => p.delta < 0).length} 对，中位变化 ${pp(stats(reuseImprove.map((p) => p.delta)).median)}，均值变化 ${pp(stats(reuseImprove.map((p) => p.delta)).mean)}`,
);
const reuseLow = reuse.filter((r) => r.hit < 0.3);
console.log(
  `- 复用 session 中仍有 ${reuseLow.length} 个 <30%：${reuseLow.map((r) => `${r.id}(${pct(r.hit)},${r.usage.steps}步,${r.title || ''})`).join('; ') || '无'}`,
);
const smallGroups = [
  ['error', runs.filter((r) => r.status === 'error').length],
  ['aborted', runs.filter((r) => r.status === 'aborted').length],
  ['复用-第3次及以上', runs.filter((r) => r.dispatchSub === '复用-第3次及以上').length],
  ['claude', runs.filter((r) => r.tool === 'claude').length],
  ['running', runs.filter((r) => r.status === 'running').length],
];
console.log('- 小样本组（N<10）: ' + smallGroups.filter(([, n]) => n < 10).map(([k, n]) => `${k}=${n}`).join('，'));
console.log('- 全部含 cacheWrite>0 的 run: ' + runs.filter((r) => r.manual.cacheWrite > 0).length);
console.log('- 全量日志重算与 usage 一致: ' + (logChecked === logMatched ? `是（${logMatched}/${logChecked}）` : `否（${logMatched}/${logChecked}）`));
