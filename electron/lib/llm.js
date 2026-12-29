const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./store');
const { readJSON } = require('./fsutil');

/**
 * 直连模型客户端（OpenAI 兼容 Chat Completions + 流式）。
 * - 设置来源：优先 store.llm（总控台「模型设置」面板），否则自动从 opencode 配置读取默认 provider。
 * - 流式：解析 SSE 逐 token delta，真正逐字。
 * - 工具调用：返回 tool_calls，由上层（orchestrator）执行并续跑。
 */

function openCodeConfigPath() {
  for (const p of [
    path.join(os.homedir(), '.config/opencode/opencode.json'),
    path.join(os.homedir(), '.config/opencode/opencode.jsonc'),
    path.join(os.homedir(), '.config/opencode/config.json'),
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function parseJsonLoose(text) {
  try {
    return JSON.parse(text);
  } catch {
    /* try stripping comments/trailing commas */
  }
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const nx = text[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && nx === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && nx === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  out = out.replace(/,(\s*[}\]])/g, '$1');
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

function expandEnv(value) {
  return String(value || '').replace(/\{env:([^}]+)\}/g, (_, name) => process.env[name] || '');
}

/** opencode 内置 provider（models.json 目录不可用时的兜底）：baseURL + 免费模型 */
const OPENCODE_BUILTIN_PROVIDERS = [
  {
    id: 'opencode',
    name: 'OpenCode',
    baseURL: 'https://opencode.ai/inference/openai/v1',
    env: ['OPENCODE_API_KEY'],
    models: [
      'big-pickle',
      'deepseek-v4.1-flash-free',
      'flint-v1.1-free',
      'hy4-flash-free',
      'iceman-free',
      'mimo-v2.6-flash-free',
      'muse-ember-1.1-free',
      'nemotron-3.5-lightning-free',
      'nemotron-3.5-super-vl-free',
      'subq-savant-1.4-free',
      'tidepool-alpha-free',
    ],
  },
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    baseURL: 'https://opencode.ai/inference/go/openai/v1',
    env: ['OPENCODE_API_KEY'],
    models: [],
  },
];

/** 读取 opencode 本地模型目录（包含所有内置 provider 及其模型） */
function loadOpenCodeModelCatalog() {
  for (const p of [
    path.join(os.homedir(), '.cache/opencode/models.json'),
    path.join(os.homedir(), '.local/share/opencode/cache/models.json'),
  ]) {
    const d = readJSON(p);
    if (d && typeof d === 'object') return d;
  }
  return {};
}

/** 读取 opencode 登录凭据：auth.json 优先，account.json 兜底 */
function loadOpenCodeAuth() {
  const out = {};
  const auth = readJSON(path.join(os.homedir(), '.local/share/opencode/auth.json')) || readJSON(path.join(os.homedir(), '.config/opencode/auth.json'));
  if (auth && typeof auth === 'object') {
    for (const [id, v] of Object.entries(auth)) {
      const key = v && (typeof v.key === 'string' ? v.key : v.credential && v.credential.key);
      if (key) out[id] = key;
    }
  }
  const account = readJSON(path.join(os.homedir(), '.local/share/opencode/account.json'));
  if (account && account.accounts && account.active && typeof account.active === 'object') {
    for (const [id, accountId] of Object.entries(account.active)) {
      if (out[id]) continue;
      const acc = account.accounts[accountId];
      const key = acc && acc.credential && acc.credential.key;
      if (key) out[id] = key;
    }
  }
  return out;
}

/** 解析 opencode 配置中的默认模型（支持字符串与对象两种写法） */
function configDefaultModel(cfg) {
  if (!cfg || !cfg.model) return null;
  if (typeof cfg.model === 'string') {
    const m = cfg.model.match(/^([^/]+)\/([^#]+)(?:#.*)?$/);
    if (m) return { provider: m[1], model: m[2] };
  } else if (typeof cfg.model === 'object' && cfg.model.providerID && cfg.model.model) {
    return { provider: String(cfg.model.providerID), model: String(cfg.model.model) };
  }
  return null;
}

/** 从 opencode 配置 + 本地模型目录 + 登录凭据读取所有可用 provider */
function loadProviders() {
  const out = [];
  const seen = new Set();
  const add = (prov) => {
    if (!prov || !prov.id || seen.has(prov.id)) return;
    seen.add(prov.id);
    out.push(prov);
  };

  let cfg = null;
  const cfgPath = openCodeConfigPath();
  if (cfgPath) cfg = parseJsonLoose(fs.readFileSync(cfgPath, 'utf8')) || null;
  const catalog = loadOpenCodeModelCatalog();
  const auth = loadOpenCodeAuth();
  const cfgDef = configDefaultModel(cfg);

  try {
    if (cfg) {
      const merged = new Map();
      const legacy = cfg.provider && typeof cfg.provider === 'object' ? cfg.provider : {};
      const modern = cfg.providers && typeof cfg.providers === 'object' ? cfg.providers : {};
      for (const [id, v] of Object.entries(legacy)) merged.set(id, { v, modern: false });
      for (const [id, v] of Object.entries(modern)) merged.set(id, { v, modern: true });
      for (const [id, { v, modern }] of merged.entries()) {
        if (!v || typeof v !== 'object') continue;
        const opts = !modern && v.options && typeof v.options === 'object' ? v.options : {};
        const settings = v.settings && typeof v.settings === 'object' ? v.settings : {};
        const baseURL = String(settings.baseURL || opts.baseURL || v.baseURL || '').replace(/\/+$/, '');
        if (!baseURL) continue;
        const cat = catalog[id] && typeof catalog[id] === 'object' ? catalog[id] : {};
        const cfgModels = v.models && typeof v.models === 'object' ? Object.keys(v.models) : [];
        const catModels = cat.models && typeof cat.models === 'object' ? Object.keys(cat.models) : [];
        const models = [...new Set([...catModels, ...cfgModels])];
        let apiKey = expandEnv(settings.apiKey || opts.apiKey || v.apiKey || '');
        if (!apiKey) apiKey = auth[id] || '';
        add({
          id,
          name: (v.name && String(v.name)) || cat.name || id,
          baseURL,
          apiKey,
          models,
          defaultModel: cfgDef && cfgDef.provider === id ? cfgDef.model : '',
        });
      }
    }
  } catch {
    /* ignore */
  }

  // 内置 provider（opencode / opencode-go）及已登录的 OpenAI 兼容 provider
  const builtinMap = new Map(OPENCODE_BUILTIN_PROVIDERS.map((x) => [x.id, x]));
  const ids = [...new Set([...builtinMap.keys(), ...Object.keys(auth)])];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const cat = catalog[id] && typeof catalog[id] === 'object' ? catalog[id] : {};
    const fallback = builtinMap.get(id);
    const baseURL = String(cat.api || (cat.provider && cat.provider.api) || (fallback && fallback.baseURL) || '').replace(/\/+$/, '');
    if (!baseURL) continue;
    const isBuiltin = builtinMap.has(id);
    const npm = cat.npm || '';
    if (!isBuiltin && npm && npm !== '@ai-sdk/openai-compatible') continue;
    const envNames = Array.isArray(cat.env) ? cat.env : (fallback && fallback.env) || [];
    let apiKey = '';
    for (const n of envNames) {
      if (process.env[n]) {
        apiKey = process.env[n];
        break;
      }
    }
    if (!apiKey) apiKey = auth[id] || '';
    const catModels = cat.models && typeof cat.models === 'object' ? Object.keys(cat.models) : [];
    const models = catModels.length ? catModels.slice().sort() : fallback && fallback.models ? fallback.models.slice() : [];
    add({
      id,
      name: cat.name || (fallback && fallback.name) || id,
      baseURL,
      apiKey,
      models,
      defaultModel: cfgDef && cfgDef.provider === id ? cfgDef.model : '',
    });
  }
  return out;
}

function getSettings() {
  const saved = store.read().llm || {};
  // 有 baseURL 即采用（apiKey 可空：opencode 免费模型无需鉴权）
  if (saved.baseURL) return { ...saved, apiKey: saved.apiKey || '' };
  // 自动兜底：优先 opencode 配置中的默认 provider，其次内置 opencode-go
  const provs = loadProviders();
  const def =
    provs.find((p) => p.defaultModel) ||
    provs.find((p) => p.id === 'modelverse-company') ||
    provs.find((p) => p.id !== 'opencode' && p.id !== 'opencode-go' && p.id !== 'opencode') ||
    provs.find((p) => p.id === 'opencode-go') ||
    provs[0];
  if (def) {
    return {
      provider: def.id,
      baseURL: def.baseURL,
      apiKey: def.apiKey || '',
      model: saved.model || def.defaultModel || (def.models[0] || ''),
      temperature: 0.7,
    };
  }
  return null;
}

function saveSettings(s) {
  store.patch({ llm: s || {} });
  return getSettings();
}

async function fetchModels(settings) {
  const s = settings || getSettings();
  if (!s || !s.baseURL) return { ok: false, error: '未配置 baseURL', models: [] };
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    const r = await fetch(`${s.baseURL.replace(/\/+$/, '')}/models`, {
      method: 'GET',
      headers: s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {},
      signal: ctrl.signal,
    });
    clearTimeout(t);
    const text = await r.text();
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}: ${text.slice(0, 200)}`, models: [] };
    let models = [];
    try {
      const d = JSON.parse(text);
      models = (d.data || []).map((m) => (typeof m === 'string' ? m : m.id || m.model || '')).filter(Boolean);
    } catch {
      /* ignore */
    }
    return { ok: true, models, baseURL: s.baseURL };
  } catch (e) {
    return { ok: false, error: String(e.message || e), models: [] };
  }
}

async function testConnection(settings) {
  const r = await fetchModels(settings);
  return r;
}

function pickReasoningDelta(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of ['reasoning_content', 'reasoning', 'thinking']) {
    const v = obj[k];
    if (typeof v === 'string' && v) return v;
    if (v && typeof v === 'object' && typeof v.text === 'string' && v.text) return v.text;
  }
  return '';
}

/**
 * 流式 Chat Completions。
 * @param {object} o { settings, messages, tools, onDelta(deltaText), onReasoning(deltaText), onStatus(text), signal }
 * @returns {Promise<{text:string, reasoning:string, toolCalls:Array<{id,name,arguments:string}>}>}
 */
// max_tokens 降级开关：网关 4xx 明确提示 max_tokens 不可用后，本进程内一次性降级为「省略该字段」
let maxTokensDegraded = false;

// 供编排层复用同一降级开关：空响应/截断疑似「生成预算被推理耗尽」时，本进程内一次性省略 max_tokens
function degradeMaxTokens() {
  if (maxTokensDegraded) return false;
  maxTokensDegraded = true;
  return true;
}

/**
 * 流式 Chat Completions。
 * @param {object} o { settings, messages, tools, onDelta(deltaText), onReasoning(deltaText), onStatus(text), signal, timeoutMs, noUsage }
 * @returns {Promise<{text:string, reasoning:string, toolCalls:Array<{id,name,arguments:string}>, usage:object|null,
 *   finishReason:string, endedBy:'done'|'eof', chunkCount:number, eventCount:number, parseErrors:number, durationMs:number}>}
 * 约定：只有流正常结束（收到 data: [DONE] 或读流 EOF）才 resolve；中途读流异常/超时/被中止/事件解析全失败一律 throw（err.reason = timeout|abort|parse_error|stream_error）。
 */
async function streamChat(o = {}) {
  const s = o.settings || getSettings();
  if (!s || !s.baseURL || !s.model) throw new Error('未配置模型 API（请先到「模型设置」选择模型）');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs || 120000);
  let onOuterAbort = null;
  if (o.signal) {
    if (o.signal.aborted) ctrl.abort();
    else {
      // W8-M48：保留 handler 引用，finally 里摘除（正常结束未触发时 { once: true } 不会自动移除）
      onOuterAbort = () => ctrl.abort();
      o.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  const startedAt = Date.now();
  const body = {
    model: s.model,
    messages: o.messages || [],
    stream: true,
    temperature: Number(s.temperature ?? 0.7),
  };
  // 注意：默认**不**发送 max_tokens（见报告「需要用户拍板的冲突」）。
  // 需要启用时设 settings.sendMaxTokens = true：优先取 settings.maxTokens，4xx 明确拒绝则一次性降级省略。
  const useMaxTokens = s.sendMaxTokens === true && !maxTokensDegraded && Number(s.maxTokens) > 0;
  if (useMaxTokens) body.max_tokens = Math.floor(Number(s.maxTokens));
  if (!o.noUsage) body.stream_options = { include_usage: true };
  if (o.tools && o.tools.length) body.tools = o.tools;
  try {
    const sessionId = o.sessionId || s.sessionId || 'ses_cockpit_conductor';
    const url = `${s.baseURL.replace(/\/+$/, '')}/chat/completions`;
    const send = () =>
      fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-opencode-session': String(sessionId),
          ...(s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    let resp = await send();
    if (!resp.ok) {
      const err = await resp.text().catch(() => '');
      // max_tokens 被网关明确拒绝（4xx 且提示该字段）：一次性降级为省略该字段后重发
      if (body.max_tokens && resp.status >= 400 && resp.status < 500 && /max_tokens/i.test(err)) {
        maxTokensDegraded = true;
        delete body.max_tokens;
        resp = await send();
        if (!resp.ok) {
          const err2 = await resp.text().catch(() => '');
          throw new Error(`模型 API HTTP ${resp.status}: ${err2.slice(0, 300)}`);
        }
      } else {
        throw new Error(`模型 API HTTP ${resp.status}: ${err.slice(0, 300)}`);
      }
    }
    o.onStatus && o.onStatus('模型已响应，等待输出…');
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let text = '';
    let reasoning = '';
    let usage = null;
    let finishReason = '';
    let chunkCount = 0; // 携带 choices[0]（delta/message）的事件数
    let eventCount = 0; // 解析成功的 JSON 事件数（含仅带 usage 的收尾帧）
    let parseErrors = 0; // JSON 解析失败被丢弃的行数
    let endedBy = '';
    const toolCalls = [];
    const toolMap = new Map(); // index -> {id,name,arguments}
    const done = () => {
      for (const tc of toolMap.values()) if (tc.id) toolCalls.push({ id: tc.id, name: tc.name, arguments: tc.arguments || '' });
    };
    // 中断/超时/解析失败的统一出口：必须抛错（带原因与已收到的量），绝不能静默返回半截结果
    const interrupted = (e, phase) => {
      const userAborted = !!(o.signal && o.signal.aborted);
      const reason = userAborted ? 'abort' : ctrl.signal.aborted ? 'timeout' : phase === 'parse' ? 'parse_error' : 'stream_error';
      const err = new Error(
        `流被中断（原因：${reason}）；已收 ${eventCount} 个事件 / text ${text.length} 字符 / reasoning ${reasoning.length} 字符，已耗时 ${Date.now() - startedAt}ms。原始错误：${String((e && e.message) || e || '未知')}`
      );
      err.reason = reason;
      err.cause = e;
      err.partial = { text, reasoning, usage, finishReason, eventCount, chunkCount };
      return err;
    };
    // 吸收一个事件对象：delta 与 message 两种形态都收；reasoning / content 分别累计，互不因对方为空而提前结束
    const absorb = (j) => {
      if (!j || typeof j !== 'object') return;
      // 网关把错误包在事件体里（额度/上游错误）：必须抛出，不能当成"空内容"
      const eobj = j.error || (j.type === 'error' ? j : null);
      if (eobj) {
        const msg = typeof eobj === 'string' ? eobj : eobj.message || eobj.type || JSON.stringify(eobj);
        const err = new Error(`模型网关错误：${msg}`);
        err.reason = 'gateway_error';
        throw err;
      }
      eventCount += 1;
      if (j.usage && typeof j.usage === 'object') usage = j.usage;
      const ch = Array.isArray(j.choices) ? j.choices[0] : null;
      if (!ch) return; // 例如只带 usage 的收尾帧，正常跳过
      if (ch.finish_reason) finishReason = String(ch.finish_reason);
      const delta = ch.delta || ch.message; // delta=流式；message=忽略 stream 的网关
      if (!delta) return;
      chunkCount += 1;
      const reasoningChunk = pickReasoningDelta(delta) || pickReasoningDelta(j);
      if (reasoningChunk) {
        reasoning += reasoningChunk;
        o.onReasoning && o.onReasoning(reasoningChunk);
      }
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        o.onDelta && o.onDelta(delta.content);
      }
      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const cur = toolMap.get(tc.index) || { id: '', name: '', arguments: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function && tc.function.name) cur.name += tc.function.name;
          if (tc.function && tc.function.arguments) cur.arguments += tc.function.arguments;
          toolMap.set(tc.index, cur);
        }
      }
    };
    // 处理一行 SSE 文本；返回 true 表示遇到 data: [DONE]
    const handleLine = (rawLine) => {
      const line = String(rawLine || '').trim();
      if (!line) return false;
      if (line.startsWith(':')) return false; // SSE 注释/心跳（: keep-alive）
      if (!line.startsWith('data:')) {
        // 网关可能直接返回 JSON 包（非 SSE，如免费额度用完或忽略 stream）
        if (!line.startsWith('{')) return false;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          parseErrors += 1;
          return false;
        }
        absorb(e);
        return false;
      }
      const data = line.slice(5).trim();
      if (!data) return false;
      if (data === '[DONE]') return true;
      let j;
      try {
        j = JSON.parse(data);
      } catch {
        parseErrors += 1;
        return false;
      }
      absorb(j);
      return false;
    };
    while (true) {
      let step;
      try {
        step = await reader.read();
      } catch (e) {
        throw interrupted(e, 'read');
      }
      if (step.done) {
        endedBy = 'eof';
        break;
      }
      buf += dec.decode(step.value, { stream: true });
      let i;
      let sawDone = false;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (handleLine(line)) {
          sawDone = true;
          break;
        }
      }
      if (sawDone) {
        endedBy = 'done';
        break;
      }
    }
    // 流已正常结束：把残留缓冲（最后一行可能没有换行符）与解码器尾部一起处理完，避免最后一条事件被吞导致 text 空 → 误判空内容
    if (endedBy === 'eof') {
      const tailStr = buf + dec.decode();
      buf = '';
      if (tailStr.trim()) {
        for (const rawLine of tailStr.split('\n')) {
          if (handleLine(rawLine)) break;
        }
      }
    }
    done();
    // 有事件解析失败且一个字都没收到：这不是"空内容"，是流被解析错误破坏
    if (parseErrors > 0 && !text && !reasoning && !toolCalls.length) {
      const err = new Error(
        `流被中断（原因：parse_error）；${parseErrors} 个事件 JSON 解析失败且未收到任何内容（事件 ${eventCount} 个，finish_reason=${finishReason || '无'}，耗时 ${Date.now() - startedAt}ms）`
      );
      err.reason = 'parse_error';
      throw err;
    }
    return {
      text,
      reasoning,
      toolCalls,
      usage,
      finishReason,
      endedBy,
      chunkCount,
      eventCount,
      parseErrors,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
    if (onOuterAbort) { try { o.signal.removeEventListener('abort', onOuterAbort); } catch { /* ignore */ } }
  }
}

module.exports = { loadProviders, getSettings, saveSettings, testConnection, fetchModels, streamChat, degradeMaxTokens };
