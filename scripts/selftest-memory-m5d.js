'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：
// M6-a：补齐 docs/cockpit-memory-fragmentation-plan.md §10:413 / :414 缺失的断言。
// 覆盖 7 条：① 30×600KB 当前轮 + 3 碎片饱和激活块的非 system 段 ≤48000 字符；
//   ② 同场景 system 段 ≤16000 字符；③ 折叠 61 条进长期记忆后请求体比未折叠小；
//   ④ 激活块长度与工具结果长度解耦（1KB→600KB 不变）；⑤ 视图缓存命中返回同一 message 引用且期间 0 次 JSON.stringify；
//   ⑥ saveConductorHistory 前后 messages.json 字节完全相同且条目数 = 输入非 system 消息数；
//   ⑦ 长期记忆写盘后 memory/ 增长、messages.json 字节与 mtime 不变。
// 阈值来源：RECENT_CONTEXT_CHARS 32000 + ACTIVATION_BUDGET_CHARS 6000 + JSON 开销（①）；
//   skills.js MAX_PROMPT_CHARS 16000 + conductorBrief 固定串（②）；orchestrator.js:1144-1149（⑥）。
// 用法：node scripts/selftest-memory-m5d.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const bridge = require(path.join(ROOT, 'electron/lib/memory-integration.js'));
const orch = require(path.join(ROOT, 'electron/lib/orchestrator.js'));
const skills = require(path.join(ROOT, 'electron/lib/skills.js'));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-mem-m6a-'));
let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
    console.log(`PASS  ${name}${extra ? ' | ' + extra : ''}`);
  } else {
    fail += 1;
    console.log(`FAIL  ${name}${extra ? ' | ' + extra : ''}`);
  }
}
function cleanupTmp() {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
function dirBytes(dir) {
  let total = 0;
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) total += dirBytes(p);
      else total += fs.statSync(p).size;
    }
  } catch {
    /* ignore */
  }
  return total;
}

const CID = 'cond_m6a';
const condDir = path.join(tmpRoot, 'conductors', CID);
const CUE = '继续 预算饱和测试 检查单模板改造 那个任务';
const BIG_TOOL = 'x'.repeat(600 * 1024);
const LIMIT_NON_SYSTEM = 48000; // RECENT_CONTEXT_CHARS 32000 + ACTIVATION_BUDGET_CHARS 6000 + JSON 开销
const LIMIT_SYSTEM = 16000; // skills.js:33 MAX_PROMPT_CHARS + conductorBrief 固定串

// 构造 30 条工具结果的单轮消息（首条 user 为唯一回合边界，不会被折叠）
function openTurnMsgs(toolChars) {
  const tool = 'x'.repeat(toolChars);
  const arr = [{ role: 'user', content: '请批量扫描 30 个模块的检查单模板改造点' }];
  for (let i = 0; i < 30; i++) {
    arr.push({ role: 'assistant', content: `调用工具读取模块 ${i}` });
    arr.push({ role: 'tool', content: tool });
  }
  return arr;
}
function mkConductor(id, messages) {
  return { id, name: id, messages, memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
}

(async () => {
  fs.mkdirSync(condDir, { recursive: true });
  const projAlpha = path.join(tmpRoot, 'proj', 'alpha');
  fs.mkdirSync(projAlpha, { recursive: true });
  const logsTmp = path.join(tmpRoot, 'logs');
  fs.mkdirSync(logsTmp, { recursive: true });

  // 与 memory-integration 自测一致的隔离桩：不写真实目录、不调真实模型
  orch.logsDir = logsTmp;
  orch.conductorsDir = path.join(tmpRoot, 'conductors');
  orch.conductorId = CID;
  orch.memory = bridge.createManager();
  orch.persist = () => {};
  orch.scheduleChecker = () => {};
  orch.stopChecker = () => {};
  orch.routeCallback = async () => ({ ok: true });
  orch.subagentTurn = async (run) => {
    run.status = 'running';
  };
  const baseConductor = mkConductor(CID, []);
  orch.conductors = new Map([[CID, baseConductor]]);
  // skills 用仓库 core skills（只读）+ tmpdir 私有目录，保证 system 段与线上同构
  skills.init({
    coreDir: path.join(ROOT, 'skills'),
    conductorSkillsDir: (cid) => path.join(orch.conductorDir(cid), 'skills'),
    send: () => {},
  });

  // 造 3 个相关碎片（激活块吃满 3 碎片上限；超长 prompt 让激活块尽量接近预算上限）
  for (let i = 0; i < 3; i++) {
    await orch.dispatch({
      project: projAlpha,
      tool: 'direct',
      title: `100KB 预算饱和测试 检查单模板改造 ${i + 1}`,
      prompt: '目标：请求体预算饱和测试 检查单模板改造\n' + '约束：只允许修改 alpha 目录，必须先跑单测再提交。'.repeat(1200),
      conductorId: CID,
    });
  }
  const integ = orch.memory.forConductor(condDir, CID);

  // 统一的上下文度量：system 段 / 非 system 段（JSON 字符数）/ 激活块
  function ctxOf(label, msgs, cue) {
    const c = mkConductor(`${CID}_${label}`, msgs);
    orch.conductors.set(c.id, c);
    const act = cue ? integ.turnActivation(c, cue) : '';
    const ctx = orch.buildModelContext(c, act);
    const sys = ctx[0];
    const actMsg = ctx.find((m) => typeof m.content === 'string' && m.content.startsWith('[任务记忆激活]'));
    return {
      c,
      actLen: act.length,
      actMsgLen: actMsg ? actMsg.content.length : 0,
      sysChars: sys.content.length,
      nonSysChars: JSON.stringify(ctx.slice(1)).length,
      bodyChars: JSON.stringify(ctx).length,
      ctx,
    };
  }

  // ================= ① 30×600KB 当前轮 + 饱和激活块：非 system 段 ≤ 48000 字符 =================
  const open = ctxOf('open', openTurnMsgs(600 * 1024), CUE);
  ok(
    '30×600KB 当前轮 + 3 碎片饱和激活块：buildModelContext 非 system 段字符数 ≤ 48000',
    open.actLen > 0 && open.nonSysChars <= LIMIT_NON_SYSTEM,
    `nonSystem=${open.nonSysChars} actBlock=${open.actMsgLen} views=${open.ctx.length - 1}`,
  );

  // ================= ② 同场景 system 段 ≤ 16000 字符 =================
  ok(
    '同场景 system 段字符数 ≤ 16000（conductorBrief + skills 全文 + 长期记忆段）',
    open.sysChars > 0 && open.sysChars <= LIMIT_SYSTEM,
    `system=${open.sysChars} skillChars=${skills.renderForPrompt(CID, { forSubagent: false }).length}`,
  );

  // ================= ③ 折叠 61 条进长期记忆后请求体（含 system）小于未折叠场景 =================
  const closed = ctxOf('closed', openTurnMsgs(600 * 1024).concat([{ role: 'user', content: CUE }]), CUE);
  ok(
    '折叠 61 条进长期记忆后，请求体（含 system）字符数 < 未折叠场景',
    Number(closed.c.memory.folded) === 61 && closed.bodyChars < open.bodyChars,
    `folded=${closed.c.memory.folded} entries=${(closed.c.memory.entries || []).length} body ${open.bodyChars}→${closed.bodyChars}`,
  );

  // ================= ④ 激活块长度与工具结果长度解耦（工具结果 1KB → 600KB 不变） =================
  const dec1k = ctxOf('dec1k', openTurnMsgs(1024), CUE);
  ok(
    '激活块长度与工具结果长度解耦：工具结果 1KB → 600KB，激活块字符数不变',
    dec1k.actLen > 0 && dec1k.actLen === open.actLen && dec1k.actMsgLen === open.actMsgLen,
    `act 1KB=${dec1k.actLen} 600KB=${open.actLen} 块内=${dec1k.actMsgLen}/${open.actMsgLen} 非system ${dec1k.nonSysChars}→${open.nonSysChars}`,
  );

  // ================= ⑤ 视图缓存命中：同一 message 引用 + 期间 JSON.stringify 0 次 =================
  // 单回合边界 + 单条 600KB 工具结果（tight 压缩后未超 32000，不走再压缩分支 → 应全程命中缓存）
  const c5 = mkConductor(`${CID}_cache`, [
    { role: 'user', content: '扫描 30 个模块的检查单模板改造点' },
    { role: 'tool', content: BIG_TOOL },
    { role: 'assistant', content: '已完成扫描。'.repeat(20) },
  ]);
  orch.conductors.set(c5.id, c5);
  const a5 = orch.buildModelContext(c5, '');
  const toolIdx = a5.findIndex((m) => m && m.role === 'tool');
  const origStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = function patched(...args) {
    stringifyCalls += 1;
    return origStringify.apply(JSON, args);
  };
  let b5;
  try {
    b5 = orch.buildModelContext(c5, '');
  } finally {
    JSON.stringify = origStringify;
  }
  ok(
    '视图缓存命中：二次 buildModelContext 返回同一 message 引用（===）且期间 JSON.stringify 调用 0 次',
    toolIdx > 0 && !!b5[toolIdx] && a5[toolIdx] === b5[toolIdx] && stringifyCalls === 0,
    `toolIdx=${toolIdx} sameRef=${!!b5[toolIdx] && a5[toolIdx] === b5[toolIdx]} stringifyCalls=${stringifyCalls} toolViewLen=${(a5[toolIdx] || {}).content ? a5[toolIdx].content.length : 0}`,
  );

  // ================= ⑥ saveConductorHistory 前后 messages.json 字节完全相同 =================
  // 注意：orchestrator.js:1148 会过滤 role==='system'，构造用例只放非 system 消息
  const c6 = mkConductor(`${CID}_hist`, [
    { role: 'user', content: '历史保全 检查单模板 改造' },
    { role: 'tool', content: BIG_TOOL },
    { role: 'assistant', content: '已读取 30 个模块。' },
    { role: 'user', content: CUE },
  ]);
  orch.conductors.set(c6.id, c6);
  orch.saveConductorHistory(c6);
  const histFile = orch.conductorHistoryFile(c6.id);
  const histBefore = fs.readFileSync(histFile);
  const act6 = integ.turnActivation(c6, CUE);
  orch.buildModelContext(c6, act6); // 触发折叠/记忆写盘/memory.json 写入
  orch.saveConductorHistory(c6);
  const histAfter = fs.readFileSync(histFile);
  const parsedHist = JSON.parse(histAfter.toString('utf8'));
  const sameContent =
    parsedHist.length === c6.messages.length &&
    parsedHist.every((m, i) => m.role === c6.messages[i].role && m.content === c6.messages[i].content);
  ok(
    'saveConductorHistory 前后 messages.json 字节完全相同（Buffer.compare === 0）且条目数 = 输入非 system 消息数',
    Buffer.compare(histBefore, histAfter) === 0 && sameContent,
    `bytes ${histBefore.length}→${histAfter.length} cmp=${Buffer.compare(histBefore, histAfter)} entries=${parsedHist.length}`,
  );

  // ================= ⑦ 长期记忆写盘后 memory/ 增长，但 messages.json 字节与 mtime 不变 =================
  const memDir = path.join(condDir, 'memory');
  const mem0 = dirBytes(memDir);
  const stat0 = fs.statSync(histFile);
  const bytes0 = fs.readFileSync(histFile);
  c6.memory.entries.push({
    id: 'e_m6a',
    level: 2,
    role: 'constraint',
    text: '约束：' + '只允许修改 alpha 目录，必须先跑单测再提交。'.repeat(400),
    refs: [],
    hits: 0,
    emphasisCount: 0,
    lastHitAt: null,
    rawWeight: 1,
    updatedAt: Date.now(),
  });
  orch.saveConductorMemory(c6); // 写 memory/memory.json
  integ.turnActivation(c6, CUE); // 写 memory/hits.jsonl 等
  const mem1 = dirBytes(memDir);
  const stat1 = fs.statSync(histFile);
  const bytes1 = fs.readFileSync(histFile);
  ok(
    '长期记忆写盘后 memory/ 目录增长，但 messages.json 字节与 mtime 不变',
    mem1 > mem0 && Buffer.compare(bytes0, bytes1) === 0 && stat1.mtimeMs === stat0.mtimeMs,
    `memory/ ${mem0}→${mem1} messages.json ${bytes0.length}→${bytes1.length} mtime ${stat0.mtimeMs}→${stat1.mtimeMs}`,
  );

  console.log(`\nM6-a 自测结果：PASS=${pass} FAIL=${fail}，退出码 ${fail ? 1 : 0}`);
  cleanupTmp();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('自测异常：', (e && e.stack) || e);
  cleanupTmp();
  process.exit(1);
});
