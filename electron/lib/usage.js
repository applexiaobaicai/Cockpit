const fs = require('fs');

/**
 * 任务输出日志用量解析（纯函数 + 文件缓存，无 Electron 依赖，便于独立测试）
 *
 * 指标口径（对外字段稳定）：
 * - steps:      解析到的用量事件（step）数量
 * - input:      所有 step 的 input tokens 之和（未命中缓存、新进入模型的输入）
 * - output:     所有 step 的输出 tokens 之和
 * - reasoning:  所有 step 的推理 tokens 之和
 * - cacheRead:  所有 step 的缓存读取 tokens 之和
 * - cacheWrite: 所有 step 的缓存写入 tokens 之和
 * - total:      所有 step 的 tokens.total 之和（无 total 时按 input+output+reasoning+cacheRead+cacheWrite 计算）
 * - contextTokens: 当前上下文 tokens = **最近一次** step 的 (input + cache.read + cache.write)
 *                  （即该步进入模型的总输入，代表运行结束时上下文占用）
 * - cacheHitRate:  缓存命中率 = cacheRead / (input + cacheRead + cacheWrite)（聚合口径；分母为 0 时为 null）
 * - lastStepTokens: 最近一次 step 的原始 tokens 对象（原样保留，便于核对）
 * - cost:       仅当日志事件带 cost/total_cost_usd 时返回，为其总和
 *
 * 无任何 usage/step_finish 事件 → 返回 null（不伪造 0）。
 *
 * 支持格式：
 * - opencode: 每行 JSON，{"type":"step_finish","part":{"tokens":{total,input,output,reasoning,cache:{write,read}}}}
 * - claude:   JSON 行 type=result 的 usage / total_cost_usd（优先），或 type=assistant 的 message.usage
 * - 通用:     type=usage / token_usage 或 part.type=step-finish 且带 tokens/usage
 */

// 运行日志里 [usage] 行的格式唯一真值：写入点 electron/lib/orchestrator.js 的 [usage] 日志行；
// 读取方（插件）经 ctx.usageFormat 取这份格式，勿各自硬编码标签/字段名。
const USAGE_LOG_FORMAT = {
  tag: 'usage', // 行内方括号标签
  outputField: 'output', // 产出 token 的字段名（tokens/s 口径按它统计）
};

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function firstDef(...vals) {
  for (const v of vals) {
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function isTokenObject(t) {
  if (!t || typeof t !== 'object') return false;
  const keys = [
    'total',
    'total_tokens',
    'input',
    'input_tokens',
    'prompt_tokens',
    'output',
    'output_tokens',
    'completion_tokens',
    'reasoning',
    'reasoning_tokens',
    'reasoning_output_tokens',
    'cache',
    'cache_read',
    'cache_write',
    'cacheRead',
    'cacheWrite',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
  ];
  return keys.some((k) => Object.prototype.hasOwnProperty.call(t, k));
}

// 把不同工具的 tokens 结构归一化为 { input, output, reasoning, cacheRead, cacheWrite, total }
function normalizeTokens(raw) {
  if (!isTokenObject(raw)) return null;
  const cache = raw.cache && typeof raw.cache === 'object' ? raw.cache : {};
  const input = toNum(firstDef(raw.input, raw.input_tokens, raw.prompt_tokens));
  const output = toNum(firstDef(raw.output, raw.output_tokens, raw.completion_tokens));
  const reasoning = toNum(firstDef(raw.reasoning, raw.reasoning_tokens, raw.reasoning_output_tokens));
  const cacheRead = toNum(
    firstDef(cache.read, cache.cacheRead, raw.cache_read, raw.cacheRead, raw.cache_read_input_tokens),
  );
  const cacheWrite = toNum(
    firstDef(cache.write, cache.cacheWrite, raw.cache_write, raw.cacheWrite, raw.cache_creation_input_tokens),
  );
  const rawTotal = firstDef(raw.total, raw.total_tokens);
  const total = rawTotal !== undefined ? toNum(rawTotal) : input + output + reasoning + cacheRead + cacheWrite;
  return { input, output, reasoning, cacheRead, cacheWrite, total };
}

function round(x, digits) {
  const p = Math.pow(10, digits);
  return Math.round(x * p) / p;
}

function summarizeSteps(steps) {
  if (!steps.length) return null;
  const agg = { steps: steps.length, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let cost = 0;
  let hasCost = false;
  for (const s of steps) {
    const t = s.tokens;
    agg.input += t.input;
    agg.output += t.output;
    agg.reasoning += t.reasoning;
    agg.cacheRead += t.cacheRead;
    agg.cacheWrite += t.cacheWrite;
    agg.total += t.total;
    if (s.cost !== null && s.cost !== undefined && Number.isFinite(Number(s.cost))) {
      cost += Number(s.cost);
      hasCost = true;
    }
  }
  const last = steps[steps.length - 1];
  const contextTokens = last.tokens.input + last.tokens.cacheRead + last.tokens.cacheWrite;
  const denom = agg.input + agg.cacheRead + agg.cacheWrite;
  const cacheHitRate = denom > 0 ? round(agg.cacheRead / denom, 6) : null;
  const out = {
    steps: agg.steps,
    input: agg.input,
    output: agg.output,
    reasoning: agg.reasoning,
    cacheRead: agg.cacheRead,
    cacheWrite: agg.cacheWrite,
    total: agg.total,
    contextTokens,
    cacheHitRate,
    lastStepTokens: last.raw,
  };
  if (hasCost) out.cost = round(cost, 6);
  return out;
}

/**
 * 解析日志文本中的用量信息。返回 usage 对象；无用量事件返回 null。
 */
function parseUsageFromText(text) {
  const src = String(text || '');
  if (!src) return null;

  const opencodeSteps = [];
  const claudeAssistantSteps = [];
  let claudeResult = null;
  const genericSteps = [];

  for (const rawLine of src.split('\n')) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;

    const type = String(ev.type || '');

    // opencode: step_finish 事件
    if (type === 'step_finish' || (ev.part && ev.part.type === 'step-finish')) {
      const rawTokens = (ev.part && ev.part.tokens) || ev.tokens;
      const tokens = normalizeTokens(rawTokens);
      if (tokens) {
        opencodeSteps.push({ tokens, raw: rawTokens, cost: firstDef(ev.cost, ev.part && ev.part.cost) });
      }
      continue;
    }

    // claude: result 事件（聚合结果，带 usage + total_cost_usd）
    if (type === 'result') {
      if (isTokenObject(ev.usage)) {
        const tokens = normalizeTokens(ev.usage);
        if (tokens) {
          const cost = firstDef(ev.total_cost_usd, ev.cost_usd, ev.cost);
          claudeResult = { tokens, raw: ev.usage, cost: cost === undefined ? null : cost };
        }
      }
      continue;
    }

    // claude: assistant 消息事件
    if (type === 'assistant') {
      const rawUsage = ev.message && ev.message.usage;
      if (isTokenObject(rawUsage)) {
        const tokens = normalizeTokens(rawUsage);
        if (tokens) claudeAssistantSteps.push({ tokens, raw: rawUsage, cost: null });
      }
      continue;
    }

    // 通用: type=usage/token_usage
    if (type === 'usage' || type === 'token_usage') {
      const rawTokens = ev.usage || ev.tokens || ev.part;
      const tokens = normalizeTokens(rawTokens);
      if (tokens) {
        genericSteps.push({ tokens, raw: rawTokens, cost: firstDef(ev.cost, ev.total_cost_usd) });
      }
      continue;
    }
  }

  if (opencodeSteps.length) return summarizeSteps(opencodeSteps);
  if (claudeResult) return summarizeSteps([claudeResult]);
  if (claudeAssistantSteps.length) return summarizeSteps(claudeAssistantSteps);
  if (genericSteps.length) return summarizeSteps(genericSteps);
  return null;
}

// 按 (mtimeMs, size) 缓存解析结果，避免重复读取大日志
const fileCache = new Map();

function parseUsageFromFile(logPath) {
  if (!logPath) return null;
  try {
    const st = fs.statSync(logPath);
    const cached = fileCache.get(logPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.usage;
    const text = fs.readFileSync(logPath, 'utf8');
    const usage = parseUsageFromText(text);
    fileCache.set(logPath, { mtimeMs: st.mtimeMs, size: st.size, usage });
    return usage;
  } catch {
    return null;
  }
}

/**
 * 汇总多个 run 的 usage（供插件/全局统计使用）。
 * - 各 tokens 字段为所有带 usage 的 run 的聚合值
 * - cacheHitRate = 聚合 cacheRead / (聚合 input + cacheRead + cacheWrite)
 * - contextTokens = 各 run 最终上下文的 contextTokens 之和
 * - latestContextTokens = 最近一个带 usage 的 run 的 contextTokens
 */
function summarizeUsage(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const usages = [];
  let withUsage = 0;
  let latest = null;
  let latestAt = -Infinity;
  for (const r of list) {
    const u = r && r.usage;
    if (!u) continue;
    withUsage += 1;
    usages.push(u);
    const at = Number(r.endedAt || r.startedAt || 0);
    if (at >= latestAt) {
      latestAt = at;
      latest = u;
    }
  }
  const sum = { steps: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, contextTokens: 0 };
  let cost = 0;
  let hasCost = false;
  for (const u of usages) {
    sum.steps += toNum(u.steps);
    sum.input += toNum(u.input);
    sum.output += toNum(u.output);
    sum.reasoning += toNum(u.reasoning);
    sum.cacheRead += toNum(u.cacheRead);
    sum.cacheWrite += toNum(u.cacheWrite);
    sum.total += toNum(u.total);
    sum.contextTokens += toNum(u.contextTokens);
    if (u.cost !== undefined && u.cost !== null) {
      cost += Number(u.cost) || 0;
      hasCost = true;
    }
  }
  const denom = sum.input + sum.cacheRead + sum.cacheWrite;
  const out = {
    runs: list.length,
    runsWithUsage: withUsage,
    runsWithoutUsage: list.length - withUsage,
    steps: sum.steps,
    input: sum.input,
    output: sum.output,
    reasoning: sum.reasoning,
    cacheRead: sum.cacheRead,
    cacheWrite: sum.cacheWrite,
    total: sum.total,
    contextTokens: sum.contextTokens,
    latestContextTokens: latest ? latest.contextTokens : null,
    cacheHitRate: denom > 0 ? round(sum.cacheRead / denom, 6) : null,
  };
  if (hasCost) out.cost = round(cost, 6);
  return out;
}

module.exports = {
  parseUsageFromText,
  parseUsageFromFile,
  summarizeSteps,
  summarizeUsage,
  normalizeTokens,
  USAGE_LOG_FORMAT,
};
