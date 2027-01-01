// W12-3(M8)：orchestrator.js 的对话上下文一线外迁（buildModelContext / sendToConductor）。
// 约定：本文件导出的方法以 `this = Orchestrator 实例` 调用（orchestrator.js 保留同名转发方法，签名/返回值不变）。
// 方法体与随行私有助手（模型视图压缩 / 记忆条目压缩）从 orchestrator.js 原样搬出，未改一字。
const path = require('path');
const memoryBridge = require('../memory-integration');
const skills = require('../skills');
const evolution = require('../evolution');
const { swallow } = require('../log-swallow');

// 上下文压缩（“舍远取近”，类似人类记忆）：
// - 原始会话/tool 记录完整保留，不设范围上限（messages.json / 内存 / 工具调用轮数均不截断）
// - 仅在发给模型时压缩：最近对话保留原文（近景记忆），更早对话压缩为长期记忆（越早越简略，最终淡化）
const RECENT_CONTEXT_CHARS = 32000;
// 单条消息进入“模型上下文视图”的上限（仅压缩发给模型的内容，会话原始记录与工具执行不做任何范围限制）
const TOOL_VIEW_CHARS = 3200;      // 工具结果：保留开头 2000 + 结尾 800，其余省略并标注
const ASSISTANT_VIEW_CHARS = 9000; // 超长助手回复的模型视图上限
const USER_VIEW_CHARS = 24000;     // 超长用户消息的模型视图上限

function buildModelContext(c, activationBlock = '') {
  // W7-5：记忆折叠需要完整历史，惰性加载在此处补齐（读全量但分片解析，语义不变）
  this.ensureConductorHistory(c);
  const raw = Array.isArray(c && c.messages) ? c.messages : [];
  const full = raw.filter((m) => m && m.role !== 'system');
  if (!c.memory) c.memory = emptyConductorMemory();
  const mem = c.memory;
  const n = full.length;
  const boundaries = [];
  for (let i = 0; i < n; i++) {
    if (i === 0 || full[i].role === 'user') boundaries.push(i);
  }
  let folded = Math.max(0, Math.min(Number(mem.folded) || 0, n));
  if (!boundaries.includes(folded)) {
    const prev = boundaries.filter((b) => b <= folded);
    folded = prev.length ? prev[prev.length - 1] : 0;
  }
  // 模型视图（带缓存）：超大工具结果/超长回复仅在此处压缩一次，后续请求直接复用缓存与长度，
  // 不会每个请求都重新序列化整段原始历史（10MB 原文只做一次视图转换）
  // W8-M44：折叠区（下标 < foldedBase）不会进模型上下文，只对未被折叠的区间做视图映射；
  // views / viewEntries 从 foldedBase 起建索引，下面按 folded - foldedBase 取近景窗口
  const foldedBase = folded;
  const viewEntries = full.slice(foldedBase).map((m) => modelViewEntry(m, false));
  const views = viewEntries.map((e) => e.out);
  const viewSizes = new Array(n + 1).fill(0);
  for (let i = n - 1; i >= foldedBase; i--) viewSizes[i] = viewSizes[i + 1] + viewEntries[i - foldedBase].len;
  if (boundaries.length) {
    let target = null;
    // 以“模型视图大小”选择近景窗口：只要近景 <= 预算就尽量保留最近的完整回合
    for (const b of boundaries) {
      if (b < folded) continue;
      if (viewSizes[b] <= RECENT_CONTEXT_CHARS) {
        target = b;
        break;
      }
    }
    // 若最新一轮自身仍超预算，至少保留最新一轮（随后在本轮内做更紧的视图压缩）
    if (target === null) target = Math.max(folded, boundaries[boundaries.length - 1]);
    if (target > folded) {
      const chunk = full.slice(folded, target);
      const entries = memoryEntriesFromChunk(chunk);
      mem.entries = [...(mem.entries || []), ...entries];
      mem.folded = target;
      this.applyMemoryBudget(c);
      mem.updatedAt = Date.now();
      this.saveConductorMemory(c);
      folded = target;
    }
  }
  let recentViews = views.slice(folded - foldedBase);
  let total = viewSizes[folded] || 0;
  if (total > RECENT_CONTEXT_CHARS) {
    // 当前轮过长：先用更紧的视图压缩（工具结果 ~1KB、助手回复 ~3.5KB）
    const tightEntries = full.slice(folded).map((m) => modelViewEntry(m, true));
    recentViews = tightEntries.map((e) => e.out);
    total = tightEntries.reduce((s, e) => s + e.len, 0);
    // 仍超预算：把最近一轮里较旧的工具结果/回复再压成一行摘要（保留最新 3 条 + 当前用户问题）
    if (total > RECENT_CONTEXT_CHARS) {
      const keepFirst = recentViews.length && recentViews[0] && recentViews[0].role === 'user' ? 1 : 0;
      const keepFrom = Math.max(keepFirst, recentViews.length - 3);
      for (let i = keepFirst; i < keepFrom && total > RECENT_CONTEXT_CHARS; i++) {
        const m = recentViews[i];
        if (!m || (m.role !== 'tool' && m.role !== 'assistant')) continue;
        const before = JSON.stringify(m).length;
        if (before <= 600) continue;
        const text = typeof m.content === 'string' ? m.content : '';
        const compact = { ...m, content: clipOneLine(text, 200) + ' …[较早的工具/回复已折叠进当前轮摘要]' };
        recentViews[i] = compact;
        total -= before - JSON.stringify(compact).length;
      }
    }
  }
  const memText = this.renderMemorySection(mem, c.id || this.conductorId);
  const sysBase = this.conductorBrief(c.id || this.conductorId);
  let skillsText = '';
  try {
    skillsText = skills.renderForPrompt(c.id || this.conductorId, { forSubagent: false });
  } catch {
    skillsText = '';
  }
  const sysParts = [sysBase];
  if (memText) sysParts.push(memText);
  // P1-b（落点 #4）：进化摘要只读自 <conductorDir>/evolution/，无数据时返回 ''（既有注入零变化）
  try {
    const cid = c.id || this.conductorId;
    const evolutionText = evolution.renderEvolutionHint(this.conductorDir(cid));
    if (evolutionText) sysParts.push(evolutionText);
  } catch {
    /* 降级：无进化摘要 */
  }
  if (skillsText) {
    sysParts.push('## Skills\n\n' + skillsText);
    // 共享 Skills 里提到的 bash/curl/read 是给下级任务的：Conductor 只有编排工具，明确覆盖避免模型调用未提供工具
    sysParts.push(
      '## 工具边界（最高优先级，覆盖上文 Skills 中提到的 bash/curl/read）\n' +
        '- 上文 Skills 中提到的 bash / curl / read / edit / grep / glob 是给**下级任务**的；你（Conductor）没有这些工具，不能直接读文件或执行命令。\n' +
        '- 需要查本地文件/代码/git/命令输出：用 dispatch_subagent 派发只读定位任务（project=对应工程绝对路径，prompt 写明只读与验收标准），拿到回调结果后再处理。\n' +
        '- 查工程/任务/日志/会话/记忆：用 list_targets / list_runs / get_run_log / get_session_info / recall_memory。\n' +
        '- 绝不要调用未提供的工具（会导致只返回推理、无正文/无工具调用而判空）；若现有工具无法完成，直接向用户说明或派发任务。',
    );
  }
  const system = { role: 'system', content: sysParts.join('\n\n') };
  // 中止保留的半截回复（interrupted:true）只作界面记录：发模型时整条剔除（内容与标记都不送给模型）
  const outViews = (Array.isArray(recentViews) ? recentViews.slice() : []).filter(
    (m, i) => !(m && m.role === 'assistant' && full[folded + i] && full[folded + i].interrupted),
  );
  if (activationBlock) {
    // 激活块按文档 §5 插在触发本次回复的最新 user 消息之前；只在请求里存在，不写回 messages.json
    let at = outViews.length;
    for (let i = outViews.length - 1; i >= 0; i--) {
      if (outViews[i] && outViews[i].role === 'user') { at = i; break; }
    }
    outViews.splice(at, 0, {
      role: 'user',
      content: String(activationBlock).slice(0, memoryBridge.ACTIVATION_BUDGET_CHARS),
    });
  }
  return [system, ...outViews];
}

async function sendToConductor(input, opts = {}) {
  let msg = "";
  let rawAttachments = [];
  let rawCid = "";
  if (typeof input === "string") {
    msg = input;
  } else if (input && typeof input === "object") {
    msg = String(input.text || "");
    rawAttachments = Array.isArray(input.attachments) ? input.attachments : [];
    if (input.conductorId) rawCid = String(input.conductorId);
  }
  if (opts && opts.conductorId) rawCid = String(opts.conductorId);
  msg = msg.trim();
  if (!msg && !rawAttachments.length) return;
  const wanted = String(rawCid || '').trim();
  if (wanted && !this.conductors.has(wanted)) {
    return { ok: false, error: "工作不存在或已归档：" + wanted };
  }
  const conductor = this.conductors.get(this.resolveConductorId(wanted));
  if (!conductor) return;
  const cid = conductor.id;
  const runId = "cn_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 5);
  const emit = (payload) => this.send("orchestrator:update", { type: "stream", runId, conductorId: cid, payload });
  const turnActivationIn = opts && opts.activationBlock ? String(opts.activationBlock) : '';
  const preActivatedIn = opts && Array.isArray(opts.activatedIds) ? opts.activatedIds.map(String) : [];
  conductor.chain = (conductor.chain || Promise.resolve())
    .then(() => this.directTurn(conductor, msg, runId, emit, rawAttachments, turnActivationIn, preActivatedIn))
    .catch((e) => swallow('conductor.chain', e));
  return { ok: true, conductorId: cid, runId };
}

// 模型上下文视图缓存：同一个原始消息对象不重复做压缩字符串处理
const MODEL_VIEW_CACHE = new WeakMap();

function shrinkForModel(text, head, tail) {
  const s = String(text == null ? '' : text);
  if (s.length <= head + tail + 80) return s;
  const omitted = s.length - head - tail;
  return s.slice(0, head) + `\n…[上下文压缩：省略 ${omitted} 字符；原始内容仍完整保存在本机会话历史中，需要细节时可让工具精确查询]…\n` + s.slice(-tail);
}

function modelViewEntry(m, tight) {
  if (!m || typeof m !== 'object' || m.role === 'system') {
    const out = m;
    return { out, len: safeJsonLen(out) };
  }
  const sig = tight ? 1 : 0;
  const hit = MODEL_VIEW_CACHE.get(m);
  if (hit && hit[sig]) return hit[sig];
  let out = m;
  if (m.role === 'tool') {
    if (typeof m.content === 'string' && m.content.length > (tight ? 1200 : TOOL_VIEW_CHARS)) {
      out = { ...m, content: shrinkForModel(m.content, tight ? 750 : 2000, tight ? 250 : 800) };
    }
  } else if (m.role === 'assistant') {
    if (typeof m.content === 'string' && m.content.length > ASSISTANT_VIEW_CHARS) {
      out = { ...m, content: shrinkForModel(m.content, tight ? 2500 : 5200, tight ? 1000 : 2500) };
    }
  } else if (m.role === 'user') {
    if (typeof m.content === 'string' && m.content.length > USER_VIEW_CHARS) {
      out = { ...m, content: shrinkForModel(m.content, 16000, 6000) };
    } else if (Array.isArray(m.content)) {
      let changed = false;
      const parts = m.content.map((p) => {
        if (p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string' && p.text.length > USER_VIEW_CHARS) {
          changed = true;
          return { ...p, text: shrinkForModel(p.text, 16000, 6000) };
        }
        return p;
      });
      if (changed) out = { ...m, content: parts };
    }
  }
  const entry = { out, len: safeJsonLen(out) };
  const prev = hit || {};
  prev[sig] = entry;
  MODEL_VIEW_CACHE.set(m, prev);
  return entry;
}

function safeJsonLen(v) {
  try {
    return JSON.stringify(v).length;
  } catch {
    return String((v && v.content) || '').length;
  }
}

function emptyConductorMemory() {
  return { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 };
}

function clipOneLine(v, max) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  if (max <= 1) return s.slice(0, max);
  return s.slice(0, max - 1) + '…';
}

function condenseForMemory(text, head = 220, tail = 80) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= head + tail) return s;
  return s.slice(0, head).trimEnd() + ' … ' + s.slice(-tail).trimStart();
}

function messageText(m) {
  if (!m || typeof m !== 'object') return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .map((p) => {
        if (!p || typeof p !== 'object') return '';
        if (typeof p.text === 'string') return p.text;
        if (p.type === 'image_url') return '[图片/附件]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (m.content && typeof m.content === 'object') {
    try {
      return JSON.stringify(m.content);
    } catch {
      return '';
    }
  }
  return '';
}

function compressUserForMemory(text) {
  const s = String(text || '').trim();
  if (/^\[(?:任务完成|子Agent完成)\]/.test(s)) {
    const idx = s.indexOf('\n结果摘要：');
    const header = idx >= 0 ? s.slice(0, idx) : s.split('\n')[0];
    const body = idx >= 0 ? s.slice(idx + '\n结果摘要：'.length) : '';
    const field = (k) => {
      const m = header.match(new RegExp(k + '=([^｜\\n]+)'));
      return m ? m[1].trim() : '';
    };
    const parts = [];
    const run = field('run');
    const title = field('标题');
    const status = field('状态');
    const proj = field('项目');
    if (run) parts.push(run);
    if (title) parts.push(title);
    if (status) parts.push('状态=' + status);
    if (proj) {
      const base = path.basename(proj.replace(/\/+$/, ''));
      if (base) parts.push('项目=' + base);
    }
    const head = parts.length ? '[任务完成] ' + parts.join('｜') : clipOneLine(header, 220);
    return clipOneLine(head, 220) + (body ? ' → ' + clipOneLine(body, 180) : '');
  }
  return condenseForMemory(s, 240, 80);
}

// 把一段旧会话压缩成记忆条目（只用于模型上下文，不改动原始历史）
function memoryEntriesFromChunk(chunk) {
  const out = [];
  const arr = Array.isArray(chunk) ? chunk : [];
  for (let i = 0; i < arr.length; i++) {
    const m = arr[i];
    if (!m || typeof m !== 'object' || m.role === 'system') continue;
    // 中止保留的半截回复（interrupted:true）只作界面记录：不折进长期记忆，避免经记忆区回流进模型上下文
    if (m.role === 'assistant' && m.interrupted) continue;
    if (m.role === 'user') {
      const t = compressUserForMemory(messageText(m));
      if (t) out.push({ level: 1, role: 'user', text: t });
      continue;
    }
    if (m.role === 'assistant') {
      const tcs = Array.isArray(m.tool_calls) ? m.tool_calls.filter((tc) => tc && tc.function && tc.function.name) : [];
      if (tcs.length) {
        const results = new Map();
        let j = i + 1;
        while (j < arr.length && arr[j] && arr[j].role === 'tool') {
          results.set(arr[j].tool_call_id, arr[j].content);
          j++;
        }
        for (const tc of tcs) {
          const args = clipOneLine(tc.function.arguments || '', 160);
          const rawRes = results.get(tc.id);
          let res = '';
          if (rawRes != null) {
            if (typeof rawRes === 'string') {
              res = clipOneLine(rawRes, 180);
            } else {
              try {
                res = clipOneLine(JSON.stringify(rawRes), 180);
              } catch {
                res = clipOneLine(String(rawRes), 180);
              }
            }
          }
          out.push({ level: 1, role: 'tool', text: `${tc.function.name}(${args})${res ? ' → ' + res : ''}` });
        }
        i = j - 1;
        continue;
      }
      const t = condenseForMemory(messageText(m), 240, 90);
      if (t) out.push({ level: 1, role: 'assistant', text: t });
      continue;
    }
    if (m.role === 'tool') {
      let raw = '';
      if (typeof m.content === 'string') raw = m.content;
      else {
        try {
          raw = JSON.stringify(m.content ?? '');
        } catch {
          raw = String(m.content ?? '');
        }
      }
      const t = clipOneLine(raw, 200);
      if (t) out.push({ level: 1, role: 'tool', text: '结果: ' + t });
    }
  }
  return out;
}

module.exports = { buildModelContext, sendToConductor, clipOneLine, emptyConductorMemory };
