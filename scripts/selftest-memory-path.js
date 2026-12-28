'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实运行数据）：记忆路径可视化插件 plugins/memory-path/
//  1) manifest 与示例插件 plugins/scheduler/plugin.json 同构（id/name/version/description/main/panel.component），main.js 存在；
//  2) PluginManager 能发现并加载该插件（list 里有 memory-path，call 能取到 handler 结果）；
//  3) 三个视图的数据接口：getFlow（静态流程图，代码锚点真实存在）/ getChain（调用链，按 turnId 分组）/
//     getTimeline（单碎片时间线）/ getRecallCalls（recall_memory 真实字符数）/ getState / getConductor；
//  4) 字符数口径：recall_memory 走真值（charsSource=recorded），自动注入激活块一律 injectedChars=null + unrecorded；
//  5) 只读：所有接口调用前后 fixture 目录树（含目录本身、大小、mtime）逐项不变，无新文件/新目录；
//  6) 缺失数据显式标记：无 memory/ 的工作返回 hasMemory:false / hitsLines:null 等，不编造数字。
// 用法：node scripts/selftest-memory-path.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-memory-path-'));
const { ok, summary } = require('./_harness');
// 目录树快照：目录本身也计入（空目录被新建也能发现）
function snapshotTree(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) { out[p + '/'] = 'dir'; walk(p); }
      else out[p] = `${st.size}:${st.mtimeMs}`;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return JSON.stringify(out);
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}
function writeJson(file, obj) {
  write(file, JSON.stringify(obj, null, 2));
}

(async () => {
  // ================= 1. manifest 与示例插件同构 =================
  console.log('\n=== 1. plugin.json 与 scheduler 示例同构 ===');
  const mfPath = path.join(ROOT, 'plugins/memory-path/plugin.json');
  const schedPath = path.join(ROOT, 'plugins/scheduler/plugin.json');
  let mf = null;
  let sched = null;
  try { mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')); } catch { mf = null; }
  try { sched = JSON.parse(fs.readFileSync(schedPath, 'utf8')); } catch { sched = null; }
  ok('plugins/memory-path/plugin.json 存在且可解析', !!mf);
  ok('manifest.id=memory-path / 有 name、description', !!mf && mf.id === 'memory-path' && !!mf.name && !!mf.description);
  ok('manifest.main 指向存在的主文件', !!mf && mf.main === 'main.js' && fs.existsSync(path.join(ROOT, 'plugins/memory-path/main.js')));
  ok('manifest.panel.component=memory-path 且 panel 结构同 scheduler（component+title）',
    !!mf && mf.panel && mf.panel.component === 'memory-path' && !!mf.panel.title && !!sched && !!sched.panel && !!sched.panel.component);
  ok('manifest 字段集合覆盖 scheduler 示例的全部顶层键',
    !!mf && !!sched && Object.keys(sched).every((k) => k in mf), mf ? Object.keys(mf).join(',') : '');

  // ================= 2. PluginManager 发现与加载 =================
  console.log('\n=== 2. PluginManager 发现 / 加载 / ctx.handle ===');
  const pluginDataRoot = path.join(tmpRoot, 'plugin-data');
  fs.mkdirSync(pluginDataRoot, { recursive: true });
  // 只启用 memory-path：其余内置插件在 state.json 里标为 disabled（避免它们在自测里起定时器）
  writeJson(path.join(pluginDataRoot, 'state.json'), { disabled: ['scheduler', 'token-throughput', 'usage-stats'] });

  // fixture 记忆数据根（用环境变量把插件指向临时目录，隔离真实 ~/.cockpit）
  const ficRoot = path.join(tmpRoot, 'orch');
  const condA = path.join(ficRoot, 'conductors', 'cond_a');
  const condB = path.join(ficRoot, 'conductors', 'cond_b');
  writeJson(path.join(ficRoot, 'conductors.json'), {
    activeId: 'cond_a',
    list: [{ id: 'cond_a', name: '工作A' }, { id: 'cond_b', name: '工作B' }],
  });
  const recallResult = '[任务记忆激活]\n- 命中方式：recall_memory / cue(测试碎片)\n- 碎片：frag_run_a1｜标题：测试碎片｜等级 L3｜命中 3 次';
  writeJson(path.join(condA, 'memory', 'fragments', 'frag_run_a1.json'), {
    schema: 2,
    id: 'frag_run_a1',
    conductorId: 'cond_a',
    taskId: 'run_a1',
    rootTaskId: 'run_a1',
    parentTaskId: null,
    project: '/tmp/project',
    title: '测试碎片',
    kind: 'task',
    summary: '摘要',
    keywords: ['测试'],
    entities: { runIds: ['run_a1'], files: [], symbols: [], sessions: [] },
    facts: [{ id: 'fact_1', kind: 'goal', level: 3, text: '测试目标', emphasisCount: 1, hits: 1 }],
    links: [{ target: 'frag_run_a0', relation: 'parent', weight: 0.5 }],
    stats: { createdAt: 1000, updatedAt: 5000, hitCount: 3, lastHitAt: 4000, level: 3, rawWeight: 2.5, normalizedWeight: 0.5, status: 'active', emphasisCount: 1 },
  });
  writeJson(path.join(condA, 'memory', 'index.json'), {
    schema: 2,
    byTaskId: { run_a1: 'frag_run_a1' },
    byParent: {},
    byProject: { '/tmp/project': ['frag_run_a1'] },
    byKeyword: { 测试: ['frag_run_a1'] },
    byEntity: { run_a1: ['frag_run_a1'] },
  });
  write(path.join(condA, 'memory', 'hits.jsonl'), [
    JSON.stringify({ ts: 1100, conductorId: 'cond_a', type: 'retrieve', cues: ['测试'], limit: 10, minScore: 0.05, candidates: 1, hitIds: ['frag_run_a1'], scores: [0.9], turnId: 'cn_t1' }),
    JSON.stringify({ ts: 1200, conductorId: 'cond_a', type: 'activate', fragmentId: 'frag_run_a1', taskId: 'run_a1', cue: '测试', turnId: 'cn_t1', reason: 'cue', hitCount: 1, level: 2, rawWeight: 1.2, deduped: false }),
    JSON.stringify({ ts: 1300, conductorId: 'cond_a', type: 'emphasis', fragmentId: 'frag_run_a1', taskId: 'run_a1', factId: 'fact_1', text: '记住这个', source: 'user_emphasis', emphasisCount: 1, level: 3, rawWeight: 2.5 }),
    JSON.stringify({ ts: 1400, conductorId: 'cond_a', type: 'activate', fragmentId: 'frag_run_a1', taskId: 'run_a1', cue: '派发', turnId: 'dispatch:run_a1', reason: 'dispatch', hitCount: 2, level: 3, rawWeight: 2.5, deduped: false }),
    JSON.stringify({ ts: 1500, conductorId: 'cond_a', type: 'activate', fragmentId: 'frag_run_a1', taskId: 'run_a1', cue: '派发', turnId: 'dispatch:run_a1', reason: 'dispatch', hitCount: 2, level: 3, rawWeight: 2.5, deduped: true }),
    'not-json-line',
  ].join('\n') + '\n');
  writeJson(path.join(condA, 'memory.json'), { schema: 1, folded: 2, faded: 1, entries: [{ level: 2, role: 'tool', text: 'x' }], updatedAt: 1, decayedAt: 1 });
  // messages.json 由 orchestrator.js:1195 `JSON.stringify(msgs)` 落盘 → 紧凑无空白，fixture 照此格式写
  write(path.join(condA, 'messages.json'), JSON.stringify([
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_aaa', type: 'function', function: { name: 'recall_memory', arguments: '{"query": "测试碎片"}' } }] },
    { role: 'tool', tool_call_id: 'call_aaa', content: recallResult },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_bbb', type: 'function', function: { name: 'list_runs', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_bbb', content: '{"runs":[]}' },
  ]));
  fs.mkdirSync(condB, { recursive: true }); // 该工作从未写过记忆：不应被创建任何文件

  process.env.COCKPIT_ORCHESTRATOR_ROOT = ficRoot;
  const plugins = require(path.join(ROOT, 'electron/lib/plugins.js'));
  plugins.init({
    builtinDir: path.join(ROOT, 'plugins'),
    userDir: path.join(tmpRoot, 'no-user-plugins'),
    dataRoot: pluginDataRoot,
    send: () => {},
    orchestrator: null,
    llm: null,
  });
  const listed = plugins.list();
  const mine = listed.find((p) => p.id === 'memory-path');
  ok('plugins.list() 里发现 memory-path 插件', !!mine, `discovered=${listed.map((p) => p.id).join(',')}`);
  ok('memory-path manifest 带 panel.component=memory-path', !!mine && !!mine.panel && mine.panel.component === 'memory-path');
  ok('memory-path 没有加载错误', !!mine && mine.loaded === true && !mine.error, mine ? `error=${mine.error || '(空)'}` : '');

  const before = snapshotTree(ficRoot);

  const st = await plugins.call('memory-path', 'getState', {});
  ok('getState 返回 ok + 两个工作（含无记忆的工作）', !!st && st.ok === true && st.conductors.length === 2, st ? JSON.stringify(st.totals) : '');
  const a = st.conductors.find((c) => c.id === 'cond_a');
  const b = st.conductors.find((c) => c.id === 'cond_b');
  ok('cond_a：碎片 1 / hits 行数 5（含 1 行坏 JSON 但行数照算）/ 长期记忆 1 条',
    !!a && a.fragments === 1 && a.hitsLines === 6 && a.memoryEntries === 1, a ? JSON.stringify(a) : '');
  ok('cond_b（无 memory/）：hasMemory=false、hitsLines=null、memoryEntries=null（显式缺失，不编造）',
    !!b && b.hasMemory === false && b.hitsLines === null && b.memoryEntries === null && b.fragments === 0, b ? JSON.stringify(b) : '');

  const cond = await plugins.call('memory-path', 'getConductor', { conductorId: 'cond_a' });
  ok('getConductor：状态/等级分布 + index 桶计数', !!cond && cond.ok === true && cond.statusDist.active === 1 && cond.levelDist['3'] === 1 &&
    cond.index.counts.byKeyword === 1, cond ? JSON.stringify(cond.index) : '');
  ok('getConductor：损坏行被计数而不是崩（corrupt=1）', !!cond && cond.hits.corrupt === 1 && cond.hits.lines === 6);
  ok('getConductor：非法 conductorId 被拒绝（不读盘不抛错）', (await plugins.call('memory-path', 'getConductor', { conductorId: '../../etc' })).ok === false);

  // ================= 3. 视图 A：调用链 =================
  console.log('\n=== 3. 视图 A 会话调用链（hits.jsonl 按 turnId 分组）===');
  const chain = await plugins.call('memory-path', 'getChain', { conductorId: 'cond_a', limit: 10 });
  ok('getChain：3 个 turnId 分组（cn_t1 / dispatch:run_a1 / 无 turnId 的 emphasis）',
    !!chain && chain.ok === true && chain.turnCount === 3, chain ? `turnCount=${chain.turnCount}` : '');
  const tCue = chain.turns.find((t) => t.turnId === 'cn_t1');
  const tDispatch = chain.turns.find((t) => t.turnId === 'dispatch:run_a1');
  ok('cn_t1 → kind=cue，含 1 条 retrieve + 1 条 activate（带碎片标题）',
    !!tCue && tCue.kind === 'cue' && tCue.retrieves.length === 1 && tCue.activates.length === 1 && tCue.activates[0].fragmentTitle === '测试碎片',
    tCue ? JSON.stringify(tCue.activates[0]).slice(0, 160) : '');
  ok('dispatch:run_a1 → kind=dispatch、runId 解析为 run_a1、2 条 activate（其中 1 条 deduped）',
    !!tDispatch && tDispatch.kind === 'dispatch' && tDispatch.runId === 'run_a1' && tDispatch.activates.length === 2 &&
    tDispatch.activates.filter((x) => x.deduped).length === 1);
  ok('口径：自动注入激活块 injectedChars=null + injectedCharsSource=unrecorded + budgetChars=6000',
    tCue.activates.every((x) => x.injectedChars === null && x.injectedCharsSource === 'unrecorded' && x.budgetChars === 6000));
  ok('getChain 自述口径 notes 指向 orchestrator.js:1378（不落盘）',
    Array.isArray(chain.notes) && chain.notes.join('').includes('orchestrator.js:1378'));

  // ================= 3b. 视图 A 关系图：轮次 → 碎片（getChainGraph） =================
  console.log('\n=== 3b. 视图 A 关系图（getChainGraph：轮次→碎片 node-link）===');
  const g = await plugins.call('memory-path', 'getChainGraph', { conductorId: 'cond_a' });
  const gRounds = (g.nodes || []).filter((n) => n.kind === 'round');
  const gFrags = (g.nodes || []).filter((n) => n.kind === 'fragment');
  ok('getChainGraph：3 个轮次节点（含 1 个仅 emphasis 的孤立轮次）+ 1 个碎片节点 + 2 条边（节点 id 唯一、边端点都在节点里）',
    !!g && g.ok === true && gRounds.length === 3 && gFrags.length === 1 && g.edges.length === 2 &&
    new Set(g.nodes.map((n) => n.id)).size === g.nodes.length &&
    g.edges.every((e) => g.nodes.some((n) => n.id === e.from) && g.nodes.some((n) => n.id === e.to)),
    g ? `nodes=${g.nodes.length} edges=${g.edges.length}` : '');
  const gf = gFrags[0] || {};
  ok('碎片节点数值来自 fragments/*.json（hitCount=3 / level=3 / status=active / 文件存在）',
    gf.fragmentId === 'frag_run_a1' && gf.hitCount === 3 && gf.level === 3 && gf.status === 'active' && gf.hasFragmentFile === true &&
    typeof gf.source === 'string' && gf.source.includes('fragments/frag_run_a1.json'), JSON.stringify({ hitCount: gf.hitCount, level: gf.level, status: gf.status }));
  ok('碎片节点窗口内激活计数来自 hits.jsonl（windowActivations=3、windowDeduped=1）',
    gf.windowActivations === 3 && gf.windowDeduped === 1, `win=${gf.windowActivations} dedup=${gf.windowDeduped}`);
  const grCue = gRounds.find((n) => n.turnId === 'cn_t1') || {};
  const grDis = gRounds.find((n) => n.turnId === 'dispatch:run_a1') || {};
  ok('轮次节点数值来自 hits.jsonl（cn_t1：1 激活/1 检索；dispatch:run_a1：2 激活且 kind=dispatch runId=run_a1）',
    grCue.activations === 1 && grCue.retrieves === 1 && grCue.turnKind === 'cue' &&
    grDis.activations === 2 && grDis.turnKind === 'dispatch' && grDis.runId === 'run_a1' && grDis.epoch === '任务派发');
  const eDis = g.edges.find((e) => e.to === 'frag:frag_run_a1' && e.from === 'turn:dispatch:run_a1') || {};
  const eCue = g.edges.find((e) => e.from === 'turn:cn_t1') || {};
  ok('边权＝同轮同碎片的 activate 条数（dispatch 边 activations=2 / deduped=1 / hitsCounted=1；cue 边 activations=1）',
    eDis.activations === 2 && eDis.deduped === 1 && eDis.hitsCounted === 1 && eDis.hitCountAt === 2 && eDis.levelAt === 3 &&
    eCue.activations === 1 && eCue.allDeduped === false && (eCue.reasons || []).includes('cue'),
    JSON.stringify({ a: eDis.activations, d: eDis.deduped, h: eDis.hitCountAt }));
  ok('未记录标注：轮次节点与边的 injectedChars=null + injectedCharsSource=unrecorded；meta.unrecorded 指向 orchestrator.js:1378',
    gRounds.every((n) => n.injectedChars === null && n.injectedCharsSource === 'unrecorded' && n.budgetChars === 6000) &&
    g.edges.every((e) => e.injectedChars === null && e.injectedCharsSource === 'unrecorded') &&
    (g.meta.unrecorded || []).length >= 2 && g.meta.unrecorded.join('').includes('orchestrator.js:1378'));
  const enc = g.meta.encodings || {};
  ok('meta.encodings 声明了每条视觉通道 ← 字段 + 尺度（线性 / 对数）+ 来源文件',
    !!enc.roundNodeRadius && enc.roundNodeRadius.scale === 'linear' && enc.roundNodeRadius.source === 'memory/hits.jsonl' &&
    !!enc.fragmentNodeRadius && enc.fragmentNodeRadius.scale === 'log(1+x)' && enc.fragmentNodeRadius.source.includes('memory/fragments/') &&
    !!enc.nodeColor && enc.nodeColor.field === 'nodes[].status' && (enc.nodeColor.categories || []).join(',') === 'active,dormant,archived' &&
    !!enc.edgeWidth && enc.edgeWidth.field.includes('edges[].activations') && !!enc.edgeDashed && enc.edgeDashed.source.includes('injectedChars'));
  const g1 = await plugins.call('memory-path', 'getChainGraph', { conductorId: 'cond_a', limit: 1 });
  ok('未截断时 truncated=false 且 truncatedReasons 为空；limit=1 时截断为 1/3 且显式列出原因',
    g.meta.truncated === false && (g.meta.truncatedReasons || []).length === 0 &&
    g.meta.rounds.shown === 3 && g.meta.rounds.total === 3 &&
    g1.meta.truncated === true && g1.meta.rounds.shown === 1 && (g1.meta.truncatedReasons || [])[0].includes('1 / 共 3') &&
    1 + ((g1.nodes || []).filter((n) => n.kind === 'fragment').length) === g1.nodes.length && g1.edges.length === 1,
    JSON.stringify(g1.meta.truncatedReasons));
  const gB = await plugins.call('memory-path', 'getChainGraph', { conductorId: 'cond_b' });
  ok('无 memory/ 的工作 → 空图（nodes=0/edges=0/meta.empty=true），不编造节点',
    !!gB && gB.ok === true && (gB.nodes || []).length === 0 && (gB.edges || []).length === 0 && gB.meta.empty === true);
  ok('非法 conductorId → ok:false（不读盘不抛错）',
    (await plugins.call('memory-path', 'getChainGraph', { conductorId: '../etc' })).ok === false);

  // ================= 3c. 指标：节省（估算）+ 效率（实测）+ prompt cache（独立） =================
  console.log('\n=== 3c. 指标 getMetrics（tokens 换算 / 去重节省 / unrecorded 不瞎算）===');
  const m0 = await plugins.call('memory-path', 'getMetrics', { conductorId: 'cond_a' });
  const he = (m0 && m0.B && m0.B.hitEfficiency) || {};
  ok('getMetrics 实测计数：激活 3 条 / deduped 1 条 / 碎片 hitCount 合计 3 / 强调 1',
    !!m0 && m0.ok === true && he.activateCount.value === 3 && he.dedupedCount.value === 1 &&
    he.fragmentHitCountSum.value === 3 && he.emphasisCountSum.value === 1,
    m0 ? `activate=${he.activateCount.value} deduped=${he.dedupedCount.value} hitSum=${he.fragmentHitCountSum.value}` : '');
  ok('tokens 换算系数显式（2 字符 ≈ 1 token，且写明是估算）',
    m0.tokensFactor.charsPerToken === 2 && /2 字符/.test(m0.tokensFactor.note) && /估算/.test(m0.tokensFactor.note),
    m0.tokensFactor.note);
  ok('未扫描 recall → 不瞎算：recall 字符 null、估算节省 tokens null、去重基准 source=none',
    m0.A.recallInjection.available === false && m0.A.recallInjection.chars === null && m0.A.recallInjection.tokensEst === null &&
    m0.A.summary.estimatedSavedTokens.value === null && m0.A.dedupe.baseline.source === 'none' && m0.A.dedupe.dedupedCharsEst === null,
    JSON.stringify({ recall: m0.A.recallInjection.tokensEst, saved: m0.A.summary.estimatedSavedTokens.value, base: m0.A.dedupe.baseline.source }));
  ok('自动注入：unrecorded + 只给预算上限（3 次 × 6000 = 18000），并写明「上限不是实测」',
    m0.A.autoInjection.recorded === false && m0.A.autoInjection.injectedChars === null &&
    m0.A.autoInjection.injectedCharsSource === 'unrecorded' && m0.A.autoInjection.upperBoundChars === 18000 &&
    /上限/.test(m0.A.autoInjection.upperBoundNote) && /不是实测/.test(m0.A.autoInjection.upperBoundNote),
    JSON.stringify(m0.A.autoInjection.upperBoundChars));
  ok('窗口统计（fixture ts 在 1970 → 窗口内 0 条）：窗口激活数 0、命中率 null 且分母说明写明',
    he.windowActivateCount.value === 0 && he.activationHitRate.value === null && /分母/.test(he.activationHitRate.denominatorNote));
  ok('检索命中率分母写清：Σ|hitIds| 1 / Σcandidates 1 = 1，denominatorNote 指向 candidates',
    he.retrievalHitRate.value === 1 && he.retrievalHitRate.numerator === 1 && he.retrievalHitRate.denominator === 1 &&
    /candidates/.test(he.retrievalHitRate.denominatorNote));

  const m1 = await plugins.call('memory-path', 'getMetrics', { conductorId: 'cond_a', includeRecall: true });
  ok('includeRecall：recall 实测字符 79（charsSource=recorded）→ tokens 估算 = 79/2 = 39.5',
    m1.A.recallInjection.available === true && m1.A.recallInjection.charsSource === 'recorded' &&
    m1.A.recallInjection.chars.sum === 79 && m1.A.recallInjection.tokensEst === 39.5,
    JSON.stringify({ sum: m1.A.recallInjection.chars && m1.A.recallInjection.chars.sum, t: m1.A.recallInjection.tokensEst }));
  ok('去重节省计算：1 次去重 × 实测均值基准 79 字符 = 79 字符 → 39.5 tokens（标估算 + 基准来源）',
    m1.A.dedupe.baseline.source === 'recall_mean' && m1.A.dedupe.baseline.chars === 79 &&
    m1.A.dedupe.dedupedCharsEst === 79 && m1.A.dedupe.dedupedTokensEst === 39.5 &&
    /recall_memory/.test(m1.A.dedupe.baseline.note), JSON.stringify(m1.A.dedupe.baseline));
  ok('汇总：累计估算节省 tokens = 39.5 + 39.5 = 79，且 breakdown 分列两项',
    m1.A.summary.estimatedSavedTokens.value === 79 && m1.A.summary.estimatedSavedTokens.breakdown.recallTokensEst === 39.5 &&
    m1.A.summary.estimatedSavedTokens.breakdown.dedupeTokensEst === 39.5 && m1.A.summary.dedupedCount.value === 1);
  ok('每次检索平均/最大字符数（实测）：均值 79 / 最大 79，n=1',
    m1.B.charsPerAccess.recall.mean === 79 && m1.B.charsPerAccess.recall.max === 79 && m1.B.charsPerAccess.recall.count === 1 &&
    m1.B.charsPerAccess.autoInjection.mean === null && m1.B.charsPerAccess.autoInjection.charsSource === 'unrecorded');
  ok('prompt cache：orchestrator 未就绪 → available=false、data=null、note 非空（不编造命中率）',
    m1.promptCache.available === false && m1.promptCache.data === null && !!m1.promptCache.note &&
    /非记忆注入节省/.test(m1.promptCache.label), m1.promptCache.note);
  ok('未记录项清单非空且提到自动注入字符数 + orchestrator.js:1378',
    Array.isArray(m1.unrecorded) && m1.unrecorded.length >= 3 && m1.unrecorded.join('').includes('orchestrator.js:1378'));
  ok('非法 conductorId → ok:false（不读盘不抛错）',
    (await plugins.call('memory-path', 'getMetrics', { conductorId: '../etc' })).ok === false);

  // ---- 第二 fixture（近 24h 时间戳）+ mock ctx.usageSummary：验证窗口与 prompt cache 透传 ----
  const ficRoot2 = path.join(tmpRoot, 'orch2');
  const nowMs = Date.now();
  const recall2 = 'R'.repeat(100);
  writeJson(path.join(ficRoot2, 'conductors.json'), { activeId: 'cond_c', list: [{ id: 'cond_c', name: '工作C' }] });
  writeJson(path.join(ficRoot2, 'conductors', 'cond_c', 'memory', 'fragments', 'frag_x.json'), {
    schema: 2, id: 'frag_x', taskId: 'run_x', title: '窗口碎片',
    stats: { createdAt: nowMs - 86400000, updatedAt: nowMs - 600000, hitCount: 3, lastHitAt: nowMs - 600000, level: 2, rawWeight: 1, normalizedWeight: 1, status: 'active', emphasisCount: 0 },
  });
  write(path.join(ficRoot2, 'conductors', 'cond_c', 'memory', 'hits.jsonl'), [
    JSON.stringify({ ts: nowMs - 3600000, conductorId: 'cond_c', type: 'activate', fragmentId: 'frag_x', taskId: 'run_x', cue: 'c1', turnId: 'cn_a', reason: 'cue', hitCount: 1, level: 2, rawWeight: 1, deduped: false }),
    JSON.stringify({ ts: nowMs - 1800000, conductorId: 'cond_c', type: 'activate', fragmentId: 'frag_x', taskId: 'run_x', cue: 'c1', turnId: 'cn_a', reason: 'cue', hitCount: 2, level: 2, rawWeight: 1, deduped: true }),
    JSON.stringify({ ts: nowMs - 900000, conductorId: 'cond_c', type: 'activate', fragmentId: 'frag_x', taskId: 'run_x', cue: 'c2', turnId: 'cn_b', reason: 'cue', hitCount: 3, level: 2, rawWeight: 1, deduped: false }),
  ].join('\n') + '\n');
  write(path.join(ficRoot2, 'conductors', 'cond_c', 'messages.json'), JSON.stringify([
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_ccc', type: 'function', function: { name: 'recall_memory', arguments: '{"query": "窗口"}' } }] },
    { role: 'tool', tool_call_id: 'call_ccc', content: recall2 },
  ]));
  const snap2Before = snapshotTree(ficRoot2);
  process.env.COCKPIT_ORCHESTRATOR_ROOT = ficRoot2;
  const pluginMod = require(path.join(ROOT, 'plugins/memory-path/main.js'));
  const mockHandlers = {};
  const mockUsage = { runs: 10, runsWithUsage: 8, steps: 20, input: 1000, output: 0, reasoning: 0, cacheRead: 9000, cacheWrite: 0, cacheHitRate: 0.9, contextTokens: 0, latestContextTokens: 500 };
  pluginMod.activate({
    id: 'memory-path', manifest: {}, dataDir: tmpRoot, log: () => {}, handle: (a, f) => { mockHandlers[a] = f; },
    emit: () => {}, providers: () => [], llmSettings: () => null, sendToConductor: () => {}, dispatch: () => {}, runs: () => [],
    usageSummary: () => mockUsage,
  });
  const m2 = mockHandlers.getMetrics({ conductorId: 'cond_c', includeRecall: true });
  const he2 = m2.B.hitEfficiency;
  ok('窗口（近 24h）：激活 3 条 / 去重 1 条 / 激活命中率 2/3=0.6667（分母=窗口 activate 数）',
    he2.windowActivateCount.value === 3 && he2.windowDedupedCount.value === 1 &&
    he2.activationHitRate.value === 0.6667 && he2.activationHitRate.denominator === 3 && he2.activationHitRate.numerator === 2,
    JSON.stringify({ v: he2.activationHitRate.value, d: he2.activationHitRate.denominator }));
  ok('窗口估算节省：去重 1 次 × 实测均值 100 字符 = 100 字符 → 50 tokens；累计 = 50(recall) + 50(去重) = 100',
    m2.A.dedupe.baseline.chars === 100 && m2.A.dedupe.windowDedupedCharsEst === 100 && m2.A.dedupe.windowDedupedTokensEst === 50 &&
    m2.A.summary.windowEstimatedSavedTokens.value === 50 && m2.A.summary.estimatedSavedTokens.value === 100,
    JSON.stringify({ win: m2.A.summary.windowEstimatedSavedTokens.value, all: m2.A.summary.estimatedSavedTokens.value }));
  ok('prompt cache 透传 ctx.usageSummary：cacheHitRate=0.9、分母=input+cacheRead+cacheWrite=10000，且标注非记忆注入节省',
    m2.promptCache.available === true && m2.promptCache.data.cacheHitRate === 0.9 &&
    m2.promptCache.data.denominator === 10000 && m2.promptCache.data.cacheRead === 9000 &&
    /非记忆注入节省/.test(m2.promptCache.label) && /usage.js/.test(m2.promptCache.data.denominatorNote));
  ok('prompt cache 缺失 usage（runsWithUsage=0）→ available=false 不编造',
    (() => {
      const h3 = {};
      pluginMod.activate({
        id: 'memory-path', manifest: {}, dataDir: tmpRoot, log: () => {}, handle: (a, f) => { h3[a] = f; },
        emit: () => {}, providers: () => [], llmSettings: () => null, sendToConductor: () => {}, dispatch: () => {}, runs: () => [],
        usageSummary: () => ({ runs: 3, runsWithUsage: 0, input: 0, cacheRead: 0, cacheWrite: 0, cacheHitRate: null }),
      });
      const m = h3.getMetrics({ conductorId: 'cond_c' });
      return m.promptCache.available === false && m.promptCache.data === null && /runsWithUsage=0/.test(m.promptCache.note);
    })());
  ok('第二 fixture 目录树在 getMetrics 前后完全一致（只读）', snap2Before === snapshotTree(ficRoot2));
  process.env.COCKPIT_ORCHESTRATOR_ROOT = ficRoot;

  // ---- 第三 fixture：跨块边界记录必须被计入（防 scanRecallCalls 丢记录回归）----
  // scanEnd = CHUNK(4MB) - OVERLAP(512KB) = 3.5MB；本 fixture 造两处跨界：
  //   (1) call_aaa「调用记录本身」跨过第一处 scanEnd：CALL_MARK 在 3669971 < 3670016，arguments 串尾在 3670026
  //   (2) call_aaa 的 tool 结果跨过第二处 scanEnd（文件坐标 7864320 = 8MB-512KB）：tool 标记在 7864275
  const ficRoot3 = path.join(tmpRoot, 'orch3');
  const bigPad = 'A'.repeat(3669847);
  const bigPad2 = 'C'.repeat(4194214);
  const bigRes = 'B'.repeat(1024 * 1024);
  writeJson(path.join(ficRoot3, 'conductors.json'), { activeId: 'cond_t', list: [{ id: 'cond_t', name: '跨块' }] });
  fs.mkdirSync(path.join(ficRoot3, 'conductors', 'cond_t', 'memory', 'fragments'), { recursive: true });
  write(path.join(ficRoot3, 'conductors', 'cond_t', 'messages.json'), JSON.stringify([
    { role: 'user', content: bigPad },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_aaa', type: 'function', function: { name: 'recall_memory', arguments: '{"query":"q1"}' } }] },
    { role: 'user', content: bigPad2 },
    { role: 'tool', tool_call_id: 'call_aaa', content: bigRes },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_bbb', type: 'function', function: { name: 'recall_memory', arguments: '{"query":"q2"}' } }] },
    { role: 'tool', tool_call_id: 'call_bbb', content: '[任务记忆激活] short' },
  ]));
  const snap3Before = snapshotTree(ficRoot3);
  process.env.COCKPIT_ORCHESTRATOR_ROOT = ficRoot3;
  const rBig = await plugins.call('memory-path', 'getRecallCalls', { conductorId: 'cond_t' });
  const byId = (id) => (rBig.calls || []).find((c) => c.toolCallId === id) || {};
  ok('跨块截断：跨过 scanEnd 的那条记录被计入（call_aaa 字符数 = 1048576，不是 null）',
    rBig.callCount === 2 && rBig.matched === 2 && byId('call_aaa').resultChars === bigRes.length &&
    byId('call_aaa').charsSource === 'recorded' && byId('call_bbb').resultChars === 14,
    JSON.stringify({ a: byId('call_aaa').resultChars, b: byId('call_bbb').resultChars }));
  ok('跨块截断：scannedFully=true、boundaryRetries≥1、droppedRecords=0（携带重扫不丢记录）',
    rBig.scannedFully === true && rBig.boundaryRetries >= 1 && rBig.droppedRecords === 0,
    JSON.stringify({ scannedFully: rBig.scannedFully, retries: rBig.boundaryRetries, dropped: rBig.droppedRecords }));
  ok('调用记录跨块：id 前缀被带入重扫 → 没有 toolCallId 为空的调用记录（旧逻辑该条会退化成 ""）',
    rBig.calls.length === 2 && rBig.calls.every((c) => c.toolCallId === 'call_aaa' || c.toolCallId === 'call_bbb') &&
    byId('call_aaa').query === 'q1',
    JSON.stringify(rBig.calls.map((c) => c.toolCallId)));
  ok('调用记录跨块：call_aaa 仍与自己的 tool 结果配对（计入 matched、字符数 1048576、charsSource=recorded）',
    byId('call_aaa').charsSource === 'recorded' && byId('call_aaa').resultChars === bigRes.length,
    JSON.stringify({ src: byId('call_aaa').charsSource, chars: byId('call_aaa').resultChars }));
  ok('调用记录跨块：携带重扫不重复计数（callCount=2、call_aaa 仅 1 条、boundaryRetries=2、droppedRecords=0）',
    rBig.callCount === 2 && rBig.calls.filter((c) => c.toolCallId === 'call_aaa').length === 1 &&
    rBig.boundaryRetries === 2 && rBig.droppedRecords === 0,
    JSON.stringify({ callCount: rBig.callCount, retries: rBig.boundaryRetries, dropped: rBig.droppedRecords }));
  const mBig = await plugins.call('memory-path', 'getMetrics', { conductorId: 'cond_t', includeRecall: true });
  ok('跨块截断：A1 合计字符把跨块那条算进去（1048576+14=1048590）、tokens=524295，且 metrics 透出 scannedFully=true',
    mBig.A.recallInjection.chars.sum === bigRes.length + 14 && mBig.A.recallInjection.tokensEst === (bigRes.length + 14) / 2 &&
    mBig.A.recallInjection.scannedFully === true && mBig.A.recallInjection.available === true,
    JSON.stringify({ sum: mBig.A.recallInjection.chars.sum, t: mBig.A.recallInjection.tokensEst }));
  ok('第三 fixture 目录树在扫描前后完全一致（只读）', snap3Before === snapshotTree(ficRoot3));
  process.env.COCKPIT_ORCHESTRATOR_ROOT = ficRoot;

  console.log('\n=== 4. 视图 A 补充：recall_memory 真值字符数（scan messages.json）===');
  const rc = await plugins.call('memory-path', 'getRecallCalls', { conductorId: 'cond_a' });
  ok('getRecallCalls：只认 recall_memory（1 次），list_runs 不计', !!rc && rc.ok === true && rc.callCount === 1 && rc.matched === 1,
    rc ? `callCount=${rc.callCount} matched=${rc.matched}` : '');
  ok('query 解析正确', rc.calls[0].query === '测试碎片');
  ok('结果块字符数 = messages.json 里 role:tool 的 content 长度（真值，非估算）',
    rc.calls[0].resultChars === recallResult.length && rc.calls[0].charsSource === 'recorded',
    `got=${rc.calls[0].resultChars} expect=${recallResult.length}`);
  ok('charsStats 统计到 min=median=max=真值', rc.charsStats.count === 1 && rc.charsStats.max === recallResult.length);
  const rcB = await plugins.call('memory-path', 'getRecallCalls', { conductorId: 'cond_b' });
  ok('无 messages.json 的工作 → ok:false + note（不编造数字）', rcB.ok === false && !!rcB.note && rcB.calls.length === 0, rcB.note);

  // ================= 5. 视图 B：单碎片时间线 =================
  console.log('\n=== 5. 视图 B 单碎片时间线（创建→命中→升级→折叠）===');
  const tl = await plugins.call('memory-path', 'getTimeline', { conductorId: 'cond_a', fragmentId: 'frag_run_a1' });
  const kinds = tl.events.map((e) => e.kind);
  ok('getTimeline：事件按时间升序、首条是 create', !!tl && tl.ok === true && kinds[0] === 'create' && tl.events[0].ts === 1000);
  ok('时间线覆盖 retrieve → activate → emphasis → activate → 同级不升级 → 同轮去重',
    kinds.includes('retrieve') && kinds.filter((k) => k === 'activate').length === 2 &&
    kinds.includes('emphasis') && kinds.includes('activate-deduped'), kinds.join(','));
  ok('升级只有 1 次：L2→L3（emphasis 后 level 变 3，dispatch 时已是 L3）',
    kinds.filter((k) => k === 'upgrade').length === 1 && tl.events.some((e) => e.kind === 'upgrade' && /L2 → L3/.test(e.label)));
  ok('未记录项显式标注：折叠时刻 + 每次注入字符数', tl.unrecorded.length === 2 &&
    tl.unrecorded.some((u) => /折叠/.test(u.field)) && tl.unrecorded.some((u) => /注入/.test(u.field)));
  ok('事件来源可追溯（hits.jsonl / fragments/*.json 字段）',
    tl.events.every((e) => typeof e.source === 'string' && e.source.length > 0) &&
    tl.events.some((e) => e.source.includes('stats.createdAt')));
  ok('派生值 nextLevelAt 明确标「推导」', tl.nextLevelAt && tl.nextLevelAt.hitCount === 5 && /推导/.test(tl.nextLevelAt.note),
    JSON.stringify(tl.nextLevelAt));
  ok('不存在的碎片 → ok:false（不抛错）', (await plugins.call('memory-path', 'getTimeline', { conductorId: 'cond_a', fragmentId: 'frag_nope' })).ok === false);

  // ================= 6. 视图 C：静态流程图 =================
  console.log('\n=== 6. 视图 C 静态流程图（代码事实锚点可校验）===');
  const flow = await plugins.call('memory-path', 'getFlow', {});
  ok('getFlow：节点 ≥10、边 ≥8', !!flow && flow.ok === true && flow.nodes.length >= 10 && flow.edges.length >= 8,
    flow ? `nodes=${flow.nodes.length} edges=${flow.edges.length}` : '');
  ok('每条边的两端都是已定义节点', flow.edges.every((e) => flow.nodes.some((n) => n.id === e.from) && flow.nodes.some((n) => n.id === e.to)));
  let anchors = 0;
  const bad = [];
  const located = [];
  for (const n of flow.nodes) {
    for (const ev of n.evidence || []) {
      anchors += 1;
      const lines = fs.readFileSync(path.join(ROOT, ev.file), 'utf8').split('\n');
      // 符号名必须在目标文件里唯一命中 1 行（不再比对硬编码行号）
      const hits = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].includes(ev.symbol)) hits.push(i + 1);
      }
      if (hits.length !== 1) { bad.push(`${n.id} ${ev.file} symbol=${JSON.stringify(ev.symbol)} hits=${hits.length}`); continue; }
      // 插件返回的 line 必须是检索得到的实际行号
      if (ev.line !== hits[0]) { bad.push(`${n.id} ${ev.file}:${ev.line} 与检索行号 ${hits[0]} 不一致`); continue; }
      located.push(`${n.id} ${ev.file}:${ev.line}`);
    }
  }
  ok(`全部 ${anchors} 个代码锚点可按符号名唯一定位（symbol 命中 1 行，line 为检索结果）`,
    anchors === 29 && bad.length === 0, (bad.length ? bad.join(' ; ') : '已定位: ' + located.join(' | ')));
  ok('流程图明确列出「未记录」数据缺口（注入字符数 / 折叠时刻）',
    Array.isArray(flow.unrecorded) && flow.unrecorded.length === 2 && flow.unrecorded.join('').includes('orchestrator.js:1378'));
  ok('预算口径与 memory-store.js 常量一致（6000 字符 / 3 碎片 / 阈值 [2,5,10]）',
    flow.budget.activationBudgetChars === 6000 && flow.budget.maxActivatedFragments === 3 &&
    JSON.stringify(flow.budget.hitLevelThresholds) === '[2,5,10]');
  const memDefaults = require(path.join(ROOT, 'electron/lib/memory-store.js')).DEFAULT_OPTS;
  const probeCtx = plugins.makeCtx({ id: 'memory-path' }).ctx;
  ok('ctx.memoryConstants() = 宿主 memory-store.DEFAULT_OPTS（单一真值，插件不再自持副本）',
    probeCtx.memoryConstants().budgetChars === memDefaults.budgetChars &&
    probeCtx.memoryConstants().maxActivations === memDefaults.maxActivations &&
    JSON.stringify(probeCtx.memoryConstants().hitLevelThresholds) === JSON.stringify(memDefaults.hitLevelThresholds));
  ok('ctx.orchestratorRoot() 给绝对路径 + ctx.usageFormat 给 [usage] 行标签/产出字段',
    typeof probeCtx.orchestratorRoot === 'function' && path.isAbsolute(probeCtx.orchestratorRoot()) &&
    !!probeCtx.usageFormat && probeCtx.usageFormat.tag === 'usage' && probeCtx.usageFormat.outputField === 'output');

  // ================= 7. 只读校验 =================
  console.log('\n=== 7. 只读校验（fixture 目录树逐项不变）===');
  const after = snapshotTree(ficRoot);
  ok('全部接口调用后 fixture 目录树完全一致（无新文件/无改大小/mtime）', before === after);
  ok('从未写过记忆的工作 cond_b 仍是空目录（没被创建 memory/ 等）', fs.readdirSync(condB).length === 0);
  ok('测试全程未触碰真实 ~/.cockpit/orchestrator（已用 COCKPIT_ORCHESTRATOR_ROOT 隔离）',
    path.resolve(ficRoot).startsWith(path.resolve(tmpRoot)));

  // ================= 8. 清理与隔离 =================
  console.log('\n=== 8. 清理与隔离 ===');
  delete process.env.COCKPIT_ORCHESTRATOR_ROOT;
  await plugins.shutdown();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  ok('临时目录已清理', !fs.existsSync(tmpRoot));

  process.exit(summary() ? 1 : 0);
})().catch((e) => {
  console.error('自测异常：', e && e.stack ? e.stack : e);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
