'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 与真实 userData）：W7 批次 · 数据模型瘦身
// 对应施工单 W7 §1.8 验收标准的可离线判定部分：
//  ① 启动阶段不再同步读 conductors/*/messages.json（fs.readFileSync 打点计数 = 0）；
//  ② plugins/usage-stats 的 getUsage 返回 runs 字段集合与 pickRun 逐字段一致（10 字段）；
//  ③ resultFileExists 的 existsSync 在连续 3 次 listRuns() 中每 run 只触发 1 次（终态 run，打点计数）；
//  ④ flushPersist() 单次写盘：run 记录进 orchestrator-runs.json（紧凑、无缩进），devdeck.json 只留兼容壳；
//  ⑤ 历史格式迁移可回滚：旧 messages.json 可被新代码读入并迁移成 messages.jsonl，messages.json 保留不删；
//  ⑥ listRunSummaries / ctx.runsSummary 轻量投影（W7-1/W7-4）。
// 用法：node scripts/selftest-w7-data-model.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { ok, summary } = require('./_harness');

const ROOT = path.join(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-w7-'));
const userData = path.join(tmpRoot, 'userData');
fs.mkdirSync(userData, { recursive: true });

// electron 只在 store.js 里用到 app.getPath('userData')：把 userData 指到临时目录后再 require
const origLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData } };
  return origLoad.apply(this, arguments);
};
const orch = require(path.join(ROOT, 'electron/lib/orchestrator.js'));
const store = require(path.join(ROOT, 'electron/lib/store.js'));
Module._load = origLoad;

const PICK_RUN_FIELDS = [
  'conductorId',
  'endedAt',
  'id',
  'parentId',
  'project',
  'startedAt',
  'status',
  'title',
  'tool',
  'usage',
];

function countExistsSync(onPath) {
  const real = fs.existsSync;
  const hits = [];
  fs.existsSync = function patched(p) {
    hits.push(String(p));
    return real.apply(fs, arguments);
  };
  return {
    hits,
    on: (frag) => hits.filter((p) => p.includes(frag)).length,
    restore: () => {
      fs.existsSync = real;
    },
  };
}

function mkRun(id, over = {}) {
  return {
    id,
    title: 'T ' + id,
    project: '/tmp/proj',
    tool: 'opencode',
    status: 'done',
    conductorId: 'c1',
    parentId: null,
    startedAt: 1000,
    endedAt: 2000,
    usage: null,
    result: '',
    child: null,
    ...over,
  };
}

(async () => {
  const logsTmp = path.join(tmpRoot, 'logs');
  fs.mkdirSync(logsTmp, { recursive: true });
  orch.logsDir = logsTmp;
  orch.conductorsDir = path.join(tmpRoot, 'conductors');
  fs.mkdirSync(orch.conductorsDir, { recursive: true });

  // ================= 1. W7-1：listRunSummaries 轻量投影 =================
  console.log('=== 1. W7-1 listRunSummaries（字段口径 / limit / 过滤 / 不触发 existsSync）===');
  {
    orch.runs = new Map([
      ['r1', mkRun('r1', { startedAt: 300, result: 'A'.repeat(5000), usage: { in: 1 } })],
      ['r2', mkRun('r2', { startedAt: 200, conductorId: 'c2' })],
      ['r3', mkRun('r3', { startedAt: 100 })],
    ]);
    const cnt = countExistsSync();
    const all = orch.listRunSummaries('');
    const cntAfter = cnt.on('result.txt');
    cnt.restore();

    ok('listRunSummaries 返回全部 3 条', all.length === 3);
    ok('按 startedAt 倒序（300/200/100）', all.map((r) => r.startedAt).join(',') === '300,200,100');
    ok(
      `字段集合 === pickRun 的 10 字段（${PICK_RUN_FIELDS.join('/')}）`,
      JSON.stringify(Object.keys(all[0]).sort()) === JSON.stringify(PICK_RUN_FIELDS),
      Object.keys(all[0]).join(','),
    );
    ok('不含 result/resultPreview/resultFile/logTail', !('result' in all[0]) && !('resultPreview' in all[0]) && !('resultFile' in all[0]) && !('logTail' in all[0]));
    ok('listRunSummaries 期间 existsSync 计数 = 0', cntAfter === 0, 'hits=' + cntAfter);
    const limited = orch.listRunSummaries('', { limit: 2 });
    ok('opts.limit 先切后投影：limit=2 → 2 条且等于倒序前 2 条', limited.length === 2 && limited[0].id === 'r1' && limited[1].id === 'r2');
    ok('conductorId 过滤只回本工作', orch.listRunSummaries('c2').length === 1 && orch.listRunSummaries('c2')[0].id === 'r2');
    const bare = orch.listRunSummaries('').find((r) => r.id === 'r2');
    ok('缺省值口径：parentId/endedAt/usage 缺省 null、空串补空串', bare.parentId === null && bare.usage === null && bare.title === 'T r2');
  }

  // ================= 2. W7-2：resultFileExists 缓存打点 =================
  console.log('\n=== 2. W7-2 resultFileExists 结果缓存（连续 3 次 listRuns 的 existsSync 计数）===');
  {
    // 终态 + result 为空 → publicRun 会调 resultFileExists；运行中 + result 为空 → 不缓存（施工单 W7-2 明示）
    orch.resultFileCache = new Map();
    orch.runs = new Map([
      ['t1', mkRun('t1', { status: 'done', result: '' })],
      ['t2', mkRun('t2', { status: 'error', result: '' })],
      ['t3', mkRun('t3', { status: 'aborted', result: '' })],
      ['t4', mkRun('t4', { status: 'done', result: '有结果，不走 existsSync' })],
      ['t5', mkRun('t5', { status: 'running', result: '' })],
    ]);
    const cnt = countExistsSync();
    for (let i = 0; i < 3; i++) orch.listRuns();
    const per = {};
    for (const id of ['t1', 't2', 't3', 't4', 't5']) per[id] = cnt.on(`${id}.result.txt`);
    cnt.restore();

    ok('连续 3 次 listRuns：终态空 result run 每 run 只触发 1 次 existsSync', per.t1 === 1 && per.t2 === 1 && per.t3 === 1, JSON.stringify(per));
    ok('result 非空的 run 不触发 existsSync（publicRun 短路，维持既有行为）', per.t4 === 0, JSON.stringify(per));
    ok('运行中 run 不缓存（3 次均触发，符合施工单 W7-2「运行中不缓存」）', per.t5 === 3, JSON.stringify(per));

    // 缓存失效点：saveRunResultFile 写入后清缓存
    const r6 = mkRun('t6', { status: 'done', result: '' });
    orch.runs.set('t6', r6);
    const before1 = orch.resultFileExists('t6');
    fs.writeFileSync(orch.resultFilePath('t6'), 'x', 'utf8');
    r6.result = '补写的 result';
    orch.saveRunResultFile(r6);
    const after1 = orch.resultFileExists('t6');
    ok('saveRunResultFile 后缓存被清（false → true）', before1 === false && after1 === true, `${before1}→${after1}`);
  }

  // ================= 3. W7-3/W7-4：插件吃轻量投影 =================
  console.log('\n=== 3. W7-3/W7-4 插件数据来源（ctx.runsSummary 优先，旧宿主回退 ctx.runs）===');
  {
    const usageStats = require(path.join(ROOT, 'plugins/usage-stats/main.js'));
    const tp = require(path.join(ROOT, 'plugins/token-throughput/main.js'));
    const summaryRows = [
      { id: 's1', title: 'S1', project: '/p', tool: 'opencode', status: 'done', conductorId: 'c1', parentId: null, startedAt: 10, endedAt: 20, usage: { totalTokens: 5 } },
      { id: 's2', title: 'S2', project: '/p', tool: 'opencode', status: 'done', conductorId: 'c1', parentId: null, startedAt: 30, endedAt: 40, usage: null },
    ];
    const fullRows = summaryRows.map((r) => ({ ...r, result: 'x'.repeat(3000), resultPreview: 'x', resultFile: '/tmp/x.result.txt' }));

    // 3.1 新宿主：有 runsSummary → 不调用 ctx.runs
    let callsSummary = 0;
    let callsRuns = 0;
    let handlers = {};
    usageStats.activate({
      handle: (a, fn) => {
        handlers[a] = fn;
      },
      log: () => {},
      runsSummary: () => {
        callsSummary += 1;
        return summaryRows;
      },
      runs: () => {
        callsRuns += 1;
        return fullRows;
      },
      usageSummary: () => null,
    });
    const res = handlers.getUsage({ conductorId: 'c1' });
    ok('usage-stats 走 ctx.runsSummary（runs 调用 0 次）', callsSummary === 1 && callsRuns === 0, `summary=${callsSummary} runs=${callsRuns}`);
    ok(
      'usage-stats getUsage 的 runs 字段集合 === pickRun 的 10 字段',
      res.runs.length === 2 && JSON.stringify(Object.keys(res.runs[0]).sort()) === JSON.stringify(PICK_RUN_FIELDS),
      Object.keys(res.runs[0]).join(','),
    );
    ok('usage-stats limit 切片语义不变（limit=1 → 1 条）', handlers.getUsage({ conductorId: 'c1', limit: 1 }).runs.length === 1);
    ok('usage-stats includeRuns=false 仍只回 summary', Object.keys(handlers.getUsage({ includeRuns: false })).join(',') === 'summary');

    // 3.2 旧宿主：无 runsSummary → 回退 ctx.runs
    callsSummary = 0;
    callsRuns = 0;
    handlers = {};
    usageStats.activate({
      handle: (a, fn) => {
        handlers[a] = fn;
      },
      log: () => {},
      runs: () => {
        callsRuns += 1;
        return fullRows;
      },
      usageSummary: () => null,
    });
    const resLegacy = handlers.getUsage({ conductorId: 'c1' });
    ok('旧宿主（无 runsSummary）回退 ctx.runs，字段集合不变', callsRuns === 1 && JSON.stringify(Object.keys(resLegacy.runs[0]).sort()) === JSON.stringify(PICK_RUN_FIELDS));

    // 3.3 token-throughput：有 runsSummary → 不调用 ctx.runs
    let tpSummary = 0;
    let tpRuns = 0;
    let tpHandlers = {};
    tp.activate({
      handle: (a, fn) => {
        tpHandlers[a] = fn;
      },
      log: () => {},
      orchestratorRoot: () => tmpRoot,
      usageFormat: { tag: 'usage', outputField: 'output' },
      runsSummary: () => {
        tpSummary += 1;
        return [];
      },
      runs: () => {
        tpRuns += 1;
        return [];
      },
    });
    tpHandlers.getThroughput({ window: 300 });
    ok('token-throughput 走 ctx.runsSummary（runs 调用 0 次）', tpSummary === 1 && tpRuns === 0, `summary=${tpSummary} runs=${tpRuns}`);

    // 3.4 旧宿主回退
    tpSummary = 0;
    tpRuns = 0;
    tpHandlers = {};
    tp.activate({
      handle: (a, fn) => {
        tpHandlers[a] = fn;
      },
      log: () => {},
      orchestratorRoot: () => tmpRoot,
      usageFormat: { tag: 'usage', outputField: 'output' },
      runs: () => {
        tpRuns += 1;
        return [];
      },
    });
    tpHandlers.getThroughput({ window: 300 });
    ok('旧宿主（无 runsSummary）回退 ctx.runs', tpRuns === 1 && tpSummary === 0, `summary=${tpSummary} runs=${tpRuns}`);

    // 3.5 W7-4：plugins.js 的 ctx 真接了 runsSummary → orchestrator.listRunSummaries，且 runs 语义未变
    const pm = require(path.join(ROOT, 'electron/lib/plugins.js'));
    pm.dataRoot = path.join(tmpRoot, 'plugin-data');
    pm.orchestrator = orch;
    const ctx = pm.makeCtx({ id: 'w7probe' }).ctx;
    ok('ctx.runsSummary 存在且接到 listRunSummaries', typeof ctx.runsSummary === 'function' && JSON.stringify(ctx.runsSummary('').map((r) => r.id)) === JSON.stringify(orch.listRunSummaries('').map((r) => r.id)));
    ok('ctx.runs 仍返回全量投影（语义未改，含 result 字段）', Array.isArray(ctx.runs('')) && 'result' in ctx.runs('')[0]);
  }

  // ================= 4. W7-6：run 记录分文件 + 去缩进 =================
  console.log('\n=== 4. W7-6 store.writeRuns/readRuns + flushPersist（devdeck 只留兼容壳）===');
  {
    ok('store.runsPath() = <userData>/orchestrator-runs.json', store.runsPath() === path.join(userData, 'orchestrator-runs.json'), store.runsPath());
    ok('文件不存在时 readRuns() 返回 null（供回退 devdeck）', store.readRuns() === null);

    orch.runs = new Map([
      ['p1', mkRun('p1', { conductorId: 'cX', result: 'R'.repeat(2000), endedAt: 111 })],
      ['p2', mkRun('p2', { conductorId: 'cY', result: 'Q'.repeat(1000), endedAt: 222 })],
    ]);
    orch.conductorId = 'cX';
    orch.flushPersist();

    const runsRaw = fs.readFileSync(store.runsPath(), 'utf8');
    const runsSaved = JSON.parse(runsRaw);
    ok('orchestrator-runs.json 写入 2 条 run（含全量 result）', runsSaved.length === 2 && runsSaved[0].result.length >= 1000);
    ok('run 记录文件是紧凑 JSON（无换行缩进）', !runsRaw.includes('\n'), 'bytes=' + Buffer.byteLength(runsRaw));

    const devRaw = fs.readFileSync(store.file(), 'utf8');
    const dev = JSON.parse(devRaw);
    const shell = (dev.orchestrator && dev.orchestrator.runs) || [];
    ok('devdeck.json 的 orchestrator.runs 只留 {id,status,endedAt} 兼容壳', shell.length === 2 && JSON.stringify(Object.keys(shell[0]).sort()) === JSON.stringify(['endedAt', 'id', 'status']), JSON.stringify(shell[0]));
    ok('devdeck.json 里不再有 run 的 result 字段', !devRaw.includes('R'.repeat(200)));
    ok('store.readRuns() 读回 2 条且含 result', (store.readRuns() || []).length === 2 && !!store.readRuns()[0].result);
  }

  // ================= 5. W7-5：历史追加写 / 惰性加载 / 迁移 / 回滚读回 =================
  console.log('\n=== 5. W7-5 会话历史（启动不同步读 messages.json / 追加写 / 迁移可回滚）===');
  {
    const cid = 'cond_w7';
    // init() 会把 opts.root 拼成 <root>/.cockpit/orchestrator（见 orchestrator.js init）
    const root = path.join(tmpRoot, 'orch-root');
    const orchRoot = path.join(root, '.cockpit', 'orchestrator');
    const cdir = path.join(orchRoot, 'conductors', cid);
    fs.mkdirSync(cdir, { recursive: true });
    const legacyMsgs = [
      { role: 'user', content: '第一条 用户消息' },
      { role: 'assistant', content: '第一条 助手回复' },
      { role: 'user', content: '第二条 用户消息' },
    ];
    const legacyFile = path.join(cdir, 'messages.json');
    const legacyRaw = JSON.stringify(legacyMsgs);
    fs.writeFileSync(legacyFile, legacyRaw, 'utf8');
    fs.writeFileSync(path.join(cdir, 'meta.json'), JSON.stringify({ schema: 2, id: cid, name: 'W7', createdAt: 1, updatedAt: 2, order: 0, archivedAt: null }, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(orchRoot, 'conductors.json'),
      JSON.stringify({ activeId: cid, list: [{ schema: 2, id: cid, name: 'W7', createdAt: 1, updatedAt: 2, order: 0, archivedAt: null }] }),
      'utf8',
    );

    // 5.1 启动阶段：init() 期间不读 conductors/*/messages.json
    const readHits = [];
    const realReadSync = fs.readFileSync;
    fs.readFileSync = function patched(p) {
      readHits.push(String(p));
      return realReadSync.apply(fs, arguments);
    };
    orch.init({ root });
    fs.readFileSync = realReadSync;
    const msgReads = readHits.filter((p) => /messages\.json$/.test(p));
    ok('orchestrator.init() 期间 fs.readFileSync 读 messages.json 计数 = 0', msgReads.length === 0, `readFileSync 总次数=${readHits.length}，messages.json=${msgReads.length}`);
    // init() 里的 startBus() 是 async（freePort 后 listen）：等一拍再关，避免留下监听句柄
    await new Promise((r) => setTimeout(r, 300));
    if (orch.bus && orch.bus.server) {
      try {
        if (typeof orch.bus.server.closeAllConnections === 'function') orch.bus.server.closeAllConnections();
        orch.bus.server.close();
      } catch {
        /* ignore */
      }
      orch.bus = null;
    }

    // 5.2 惰性标记 + meta 回填
    const c = orch.conductors.get(cid);
    ok('init 后工作对象 _historyLoaded === false（未同步读历史）', !!c && c._historyLoaded === false);
    ok('init 后 messages 为空数组（内存未装历史）', Array.isArray(c.messages) && c.messages.length === 0);

    // 5.3 首次需要历史时载入 + 一次性迁移写出 messages.jsonl
    const loaded = await orch.conductorMessages(cid, 10);
    const jsonl = legacyFile + 'l';
    ok('conductorMessages() 触发惰性载入，返回 3 条历史', loaded.length === 3, 'got=' + loaded.length);
    ok('迁移生成 messages.jsonl 且条数 = 原 messages.json 数组长度', fs.existsSync(jsonl) && fs.readFileSync(jsonl, 'utf8').trim().split('\n').length === legacyMsgs.length);
    ok('messages.json 保留不删且字节未变（回滚/双写期）', fs.readFileSync(legacyFile, 'utf8') === legacyRaw);
    ok('载入后 _historyLoaded === true 且 _historyWritten === 3', c._historyLoaded === true && c._historyWritten === 3, `loaded=${c._historyLoaded} written=${c._historyWritten}`);
    ok('publicConductor 的 messageCount 与 Memory 视图一致（3 条 user/assistant）', orch.listConductors().conductors.find((x) => x.id === cid).messageCount === 3);

    // 5.4 追加写：只追加新消息，不重写整份
    const beforeRaw = fs.readFileSync(jsonl, 'utf8');
    const beforeSize = fs.statSync(jsonl).size;
    c.messages.push({ role: 'user', content: '第三条 用户消息' });
    orch.saveConductorHistory(c);
    const afterRaw = fs.readFileSync(jsonl, 'utf8');
    ok('新增 1 条后 messages.jsonl 追加为 4 行且文件变大', afterRaw.trim().split('\n').length === 4 && fs.statSync(jsonl).size > beforeSize);
    ok('纯追加：追加后的文件以追加前内容为前缀（前 3 行逐字节未变）', afterRaw.startsWith(beforeRaw));
    ok('meta.json 记 schema 3 + historyCount 4', (() => {
      const m = JSON.parse(fs.readFileSync(path.join(cdir, 'meta.json'), 'utf8'));
      return m.schema === 3 && m.historyCount === 4 && m.messageCount === 4;
    })(), fs.readFileSync(path.join(cdir, 'meta.json'), 'utf8').replace(/\s+/g, ' '));

    // 5.5 重复保存不重复追加（_historyWritten 生效）
    orch.saveConductorHistory(c);
    orch.saveConductorHistory(c);
    ok('连续保存 2 次不产生重复行（仍 4 行）', fs.readFileSync(jsonl, 'utf8').trim().split('\n').length === 4);

    // 5.6 重新载入：条数与顺序一致
    orch.loadConductorHistory(c);
    ok('重新载入 messages.jsonl 后 4 条且顺序一致', c.messages.length === 4 && c.messages[3].content === '第三条 用户消息' && c.messages[0].content === '第一条 用户消息');

    // 5.7 回滚读回（附录 C：rm -f messages.jsonl 后旧代码只读 messages.json）
    const legacyCountBefore = JSON.parse(legacyRaw).length;
    fs.rmSync(jsonl, { force: true });
    const oldCodeRead = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    ok('回滚（删 messages.jsonl）后旧代码读 messages.json 条数一致（3 条）', oldCodeRead.length === legacyCountBefore && oldCodeRead.length === 3, 'got=' + oldCodeRead.length);
  }

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  const failed = summary();
  // 本脚本调用过 orch.init()（会起一个本地 HTTP 总线监听）：显式收尾，避免进程挂在监听句柄上
  process.exit(failed ? 1 : 0);
})();
