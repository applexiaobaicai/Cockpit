'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实数据、不在仓库内产生 task-types.json）：
// 落点 #6 收尾两处修复：
//   A. task-types.readTaskTypes 进程级 mtime+size 缓存（命中/失效/容错等比无缓存逐字节一致）；
//   B. memory-store 登记表签名变化时自动重建索引（byType / queryIndex({type}) 不再陈旧，且读路径不每次全量重建）。
// 用法：node scripts/selftest-memory-index-fresh.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const tt = require(path.join(ROOT, 'electron/lib/task-types.js'));
const lib = require(path.join(ROOT, 'electron/lib/memory-store.js'));
const { MemoryStore } = lib;
const { ok: harnessOk, summary } = require('./_harness');

function ok(name, cond, extra) {
  assert(cond, `FAIL: ${name}${extra ? ' | ' + extra : ''}`);
  harnessOk(name, cond, extra);
}
function eq(name, got, exp) {
  ok(name, JSON.stringify(got) === JSON.stringify(exp), `got=${JSON.stringify(got)} exp=${JSON.stringify(exp)}`);
}

const FIXED_MS = 1700000000000; // 整毫秒 mtime：规避 APFS 纳秒→Date 毫秒截断导致 utimesSync 无法精确还原
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-index-fresh-'));
try {
  // ================= A. readTaskTypes mtime+size 缓存 =================
  const cacheDir = path.join(tmpRoot, 'cache', 'cond');
  const cacheFile = tt.taskTypesFile(cacheDir);
  tt.writeTaskTypes(cacheDir, { schema: 1, types: { code: { zh: ['AA'] } }, seen: {} });
  fs.utimesSync(cacheFile, new Date(FIXED_MS), new Date(FIXED_MS));

  // 1) 缓存命中：改写内容但保持 mtime+size 不变 → 第二次仍返回旧内容；_resetTaskTypesCache 后返回新内容
  const r1 = tt.readTaskTypes(cacheDir);
  const st1 = fs.statSync(cacheFile);
  const raw2 = fs.readFileSync(cacheFile, 'utf8').replace('"AA"', '"BB"'); // 同长度
  fs.writeFileSync(cacheFile, raw2);
  fs.utimesSync(cacheFile, new Date(FIXED_MS), new Date(FIXED_MS));
  const st2 = fs.statSync(cacheFile);
  ok('1) 前置：改写后 mtime+size 与首次相同', st1.mtimeMs === st2.mtimeMs && st1.size === st2.size, `${st1.mtimeMs}/${st1.size} vs ${st2.mtimeMs}/${st2.size}`);
  const r2 = tt.readTaskTypes(cacheDir);
  ok('1) 缓存命中：第二次返回旧内容（未被同名同长新内容覆盖）', r2.data.types.code.zh[0] === 'AA', JSON.stringify(r2.data.types));
  eq('1) 两次返回内容相等（缓存命中）', r2.data, r1.data);
  tt._resetTaskTypesCache();
  const r3 = tt.readTaskTypes(cacheDir);
  ok('1) _resetTaskTypesCache 后返回新内容', r3.data.types.code.zh[0] === 'BB', JSON.stringify(r3.data.types));

  // 2) mtime 变更即失效
  tt._resetTaskTypesCache();
  tt.readTaskTypes(cacheDir); // 让缓存记录当前 mtime/size
  const raw3 = fs.readFileSync(cacheFile, 'utf8').replace('"BB"', '"CC"'); // 同长度
  fs.writeFileSync(cacheFile, raw3);
  fs.utimesSync(cacheFile, new Date(FIXED_MS + 9000), new Date(FIXED_MS + 9000)); // mtime 变、size 不变
  ok('2) mtime 变更即失效：返回新内容', tt.readTaskTypes(cacheDir).data.types.code.zh[0] === 'CC');

  // 3) size 变更即失效（mtime 保持同整毫秒）
  tt._resetTaskTypesCache();
  const raw4 = fs.readFileSync(cacheFile, 'utf8').replace('"CC"', '"CCCC"'); // 长度变化
  fs.writeFileSync(cacheFile, raw4);
  fs.utimesSync(cacheFile, new Date(FIXED_MS + 9000), new Date(FIXED_MS + 9000)); // mtime 不变、size 变
  ok('3) size 变更即失效：返回新内容', tt.readTaskTypes(cacheDir).data.types.code.zh[0] === 'CCCC');

  // 4) stat 失败 / 文件不存在 / 非法 JSON → 与「无缓存路径」逐字节相同且不抛
  const ghostDir = path.join(tmpRoot, 'ghost', 'nope');
  let threw = false;
  let ghost = null;
  try { ghost = tt.readTaskTypes(ghostDir); } catch { threw = true; }
  ok('4) 文件不存在 → 不抛', !threw);
  eq('4) 文件不存在 → {ok:false,空结构}', ghost, { ok: false, data: { schema: 1, types: {}, seen: {} } });
  const solidFileDir = path.join(ROOT, 'package.json'); // conductorDir 指向文件 → ENOTDIR（既非目录也非期望结构）
  let enotdirOk = true;
  try { tt.readTaskTypes(solidFileDir); } catch { enotdirOk = false; }
  ok('4) stat 失败（ENOTDIR）→ 不抛', enotdirOk);
  fs.writeFileSync(cacheFile, '{ bad json', 'utf8');
  // 先让缓存里有该路径的旧成功态，再读损坏文件 → 与「无缓存路径」结果逐字节相同
  tt.readTaskTypes(cacheDir);
  let badOk = true;
  let badVal = null;
  try { badVal = tt.readTaskTypes(cacheDir); } catch { badOk = false; }
  ok('4) 非法 JSON → 不抛', badOk);
  tt._resetTaskTypesCache();
  const badNoCache = tt.readTaskTypes(cacheDir);
  eq('4) 非法 JSON：有缓存态与无缓存路径结果逐字节相同', badVal, badNoCache);
  eq('4) 非法 JSON 降级为空结构', badVal, { ok: false, data: { schema: 1, types: {}, seen: {} } });

  // ================= B. 登记表变更触发索引重建 =================
  const cid = 'cond_fresh';
  const cdir = path.join(tmpRoot, 'store', cid);
  const store = new MemoryStore(cdir, cid);
  store.init();
  store.createTaskFragment({ id: 'run_f1' }, { title: '只读盘点：文档整理', prompt: '只读核对，输出报告' });
  // 基线：无登记表 → byType 由内置启发式得 negative（空）
  eq('B0) 基线 byType 为空（negative）', (store.index.byType && Object.keys(store.index.byType)) || [], []);
  const q0 = store.queryIndex({ type: 'code' });
  eq('B0) queryIndex({type:code}) 基线 = 0 条', q0.total, 0);
  eq('B0) 返回形状不变（fragments/total/by）', Object.keys(q0).sort(), ['by', 'fragments', 'total'].sort());

  // 5) 索引陈旧修复：修改登记表让该碎片归入 code → 同一 store 再查必须 = 1（不手动 rebuildIndex）
  tt.writeTaskTypes(cdir, { schema: 1, types: { code: { zh: ['盘点'] } }, seen: {} });
  const q1 = store.queryIndex({ type: 'code' });
  ok('5) 登记表变更后 queryIndex({type:code}) = 1 条（自动重建，未手动 rebuildIndex）', q1.total === 1, `total=${q1.total} by=${q1.by}`);
  ok('5) 命中碎片 id 正确', q1.fragments[0] && q1.fragments[0].id === 'frag_run_f1', JSON.stringify(q1.fragments[0]));
  ok('5) byType 索引已更新含 code', Array.isArray(store.index.byType.code) && store.index.byType.code.includes('frag_run_f1'), JSON.stringify(store.index.byType));

  // 6) 重建不失控 / 无递归：包装 rebuildIndex 计数，登记表变更后仅重建 1 次；随后登记表不变则连续多次查询不再重建
  const origRebuild = store.rebuildIndex.bind(store);
  let rebuildCount = 0;
  store.rebuildIndex = function patched(...args) { rebuildCount += 1; return origRebuild(...args); };
  // 6a) 登记表再次变更 → 触发重建（恰好 1 次）
  tt.writeTaskTypes(cdir, { schema: 1, types: { design: { zh: ['盘点'] } }, seen: {} });
  store.queryIndex({ type: 'design' });
  eq('6) 登记表变更后重建次数恰好 = 1', rebuildCount, 1);
  ok('6) 重建后 byType 更新为 design', Array.isArray(store.index.byType.design) && store.index.byType.design.includes('frag_run_f1'), JSON.stringify(store.index.byType));
  const sigBefore = store._byTypeRegistrySig;
  const revBefore = store.revision;
  // 6b) 登记表不变 → 连续多次查询不再重建（读路径不每次全量重建）
  store.queryIndex({ type: 'design' });
  store.queryIndex({ type: 'design' });
  store.queryIndex({ type: 'design' });
  store.rebuildIndex = origRebuild;
  eq('6) 登记表不变时连续 3 次 queryIndex → 不再额外重建（总次数仍 1）', rebuildCount, 1);
  ok('6) 签名与修订号均未变', store._byTypeRegistrySig === sigBefore && store.revision === revBefore, `sig=${sigBefore} rev=${revBefore}->${store.revision}`);

  // 6b) 登记表删除 → 再查不抛错、不卡死，且回退内置（design 归零）
  fs.rmSync(tt.taskTypesFile(cdir));
  let delOk = true;
  let q2 = null;
  try { q2 = store.queryIndex({ type: 'design' }); } catch { delOk = false; }
  ok('6b) 登记表被删后 queryIndex 不抛错', delOk);
  eq('6b) 登记表删除 → 回退内置（design 归 0）', q2 && q2.total, 0);

  // 6c) 登记表损坏 → 反复查询不抛错
  fs.writeFileSync(tt.taskTypesFile(cdir), '{ broken', 'utf8');
  let brokenLoopOk = true;
  try {
    for (let i = 0; i < 5; i += 1) store.queryIndex({ type: 'code' });
  } catch { brokenLoopOk = false; }
  ok('6c) 登记表损坏时反复查询不抛错、不卡死', brokenLoopOk);

  // 7) 签名变化但结果相同的边界：登记表仅空白变化 → 允许重建一次，结果正确、不抛错
  tt.writeTaskTypes(cdir, { schema: 1, types: { code: { zh: ['盘点'] } }, seen: {} });
  store.queryIndex({ type: 'code' }); // 让缓存/索引稳定到当前签名
  const rawOk = fs.readFileSync(tt.taskTypesFile(cdir), 'utf8');
  fs.writeFileSync(tt.taskTypesFile(cdir), `${rawOk}\n`, 'utf8'); // 仅追加空白（JSON 语义相同 → 类型结果不变）
  let edgeOk = true;
  let q3 = null;
  try { q3 = store.queryIndex({ type: 'code' }); } catch { edgeOk = false; }
  ok('7) 空白变化边界：不抛错', edgeOk);
  ok('7) 空白变化后结果仍正确（code = 1 条）', q3 && q3.total === 1, `total=${q3 && q3.total}`);

  // ================= C. F2 重建失败退避（不放大 IO）=================
  const f2id = 'cond_f2';
  const f2dir = path.join(tmpRoot, 'f2', f2id);
  const stF = new MemoryStore(f2dir, f2id);
  stF.init();
  stF.createTaskFragment({ id: 'run_f2' }, { title: '只读盘点：x', prompt: 'p' });
  tt.writeTaskTypes(f2dir, { schema: 1, types: { code: { zh: ['盘点'] } }, seen: {} });
  const origPersistF = stF.persistIndex.bind(stF);
  stF.persistIndex = function patchedPersist() { throw new Error('模拟 index.json 不可写'); };
  let f2Tries = 0;
  const origRebuildF = stF.rebuildIndex.bind(stF);
  stF.rebuildIndex = function patchedRebuild(...args) { f2Tries += 1; return origRebuildF(...args); };
  let f2ShapeOk = true;
  let f2Threw = false;
  for (let i = 0; i < 8; i += 1) {
    try {
      const r = stF.queryIndex({ type: 'code' });
      if (Object.keys(r).sort().join(',') !== 'by,fragments,total') f2ShapeOk = false;
    } catch { f2Threw = true; }
  }
  ok('F2-a) 重建失败时连续 8 次 queryIndex 触发的 rebuildIndex 次数 ≤ 1（不每次重试）', f2Tries <= 1, `tries=${f2Tries}`);
  ok('F2-a) 8 次均不抛且返回形状不变（fragments/total/by）', !f2Threw && f2ShapeOk);
  ok('F2-a) 失败签名已记录（进入退避）', stF._byTypeRebuildFailedSig !== null, `sig=${stF._byTypeRebuildFailedSig}`);
  // F2-b：退避窗口过期后允许再试一次
  const f2Before = f2Tries;
  stF._byTypeRebuildFailedAt = Date.now() - 6000; // 令窗口过期（> 5000ms）
  stF.queryIndex({ type: 'code' });
  ok('F2-b) 退避窗口过期后允许再试一次（tries +1）', f2Tries === f2Before + 1, `before=${f2Before} after=${f2Tries}`);
  // F2-c：显式 rebuildIndex() 不受退避影响
  stF.persistIndex = origPersistF; // 恢复可写，使显式重建能成功
  stF._byTypeRebuildFailedAt = Date.now(); // 仍处退避窗口内
  const f2cBefore = f2Tries;
  let f2cOk = true;
  try { stF.rebuildIndex(); } catch { f2cOk = false; }
  ok('F2-c) 显式 rebuildIndex() 不受退避影响（成功且 tries +1）', f2cOk && f2Tries === f2cBefore + 1, `ok=${f2cOk} tries=${f2Tries}`);
  ok('F2-c) 显式重建后登记表签名已记录（非 null）', stF._byTypeRegistrySig !== null, `sig=${stF._byTypeRegistrySig}`);

  // ================= D. F3 writeTaskTypes 后同 mtime+size 立即可读新值 =================
  const f3dir = path.join(tmpRoot, 'f3', 'cond');
  const f3File = tt.taskTypesFile(f3dir);
  tt.writeTaskTypes(f3dir, { schema: 1, types: { code: { zh: ['AA'] } }, seen: {} });
  fs.utimesSync(f3File, new Date(FIXED_MS), new Date(FIXED_MS));
  tt.readTaskTypes(f3dir); // 先让缓存记录旧值
  const f3s1 = fs.statSync(f3File);
  tt.writeTaskTypes(f3dir, { schema: 1, types: { code: { zh: ['BB'] } }, seen: {} }); // 同长度覆盖
  fs.utimesSync(f3File, new Date(FIXED_MS), new Date(FIXED_MS)); // 强制同 mtime
  const f3s2 = fs.statSync(f3File);
  ok('F3) 前置：写入前后 mtime+size 完全相同（覆盖窗口场景）', f3s1.mtimeMs === f3s2.mtimeMs && f3s1.size === f3s2.size, `${f3s1.mtimeMs}/${f3s1.size} vs ${f3s2.mtimeMs}/${f3s2.size}`);
  ok('F3) writeTaskTypes 后立即可读到新内容（同 mtime+size 不读旧缓存）', tt.readTaskTypes(f3dir).data.types.code.zh[0] === 'BB', JSON.stringify(tt.readTaskTypes(f3dir).data.types));

  // ================= E. F4 load() 复用 disk index 时补记签名 =================
  const f4id = 'cond_f4';
  const f4dir = path.join(tmpRoot, 'f4', f4id);
  const p1 = new MemoryStore(f4dir, f4id);
  p1.init();
  p1.createTaskFragment({ id: 'run_f4' }, { title: '只读盘点：x', prompt: 'p' });
  tt.writeTaskTypes(f4dir, { schema: 1, types: { code: { zh: ['盘点'] } }, seen: {} });
  p1.rebuildIndex(); // 使 disk index 与登记表签名一致
  const p2 = new MemoryStore(f4dir, f4id);
  p2.init();
  ok('F4) load() 后 _byTypeRegistrySig 非 null 且与当前登记表签名一致', p2._byTypeRegistrySig !== null && p2._byTypeRegistrySig === p2._registrySig(), `sig=${p2._byTypeRegistrySig}`);
  let f4Rebuilds = 0;
  const origRebuildP2 = p2.rebuildIndex.bind(p2);
  p2.rebuildIndex = function patchedP2(...args) { f4Rebuilds += 1; return origRebuildP2(...args); };
  const f4q = p2.queryIndex({ type: 'code' });
  p2.rebuildIndex = origRebuildP2;
  ok('F4) load() 后首次查询不额外触发重建（计数 0）', f4Rebuilds === 0, `rebuilds=${f4Rebuilds}`);
  ok('F4) load() 后查询结果正确（code = 1 条）', f4q.total === 1, `total=${f4q.total}`);

  // 收尾断言：无残留 tmp、未污染真实数据
  ok('B) 原子写无残留 *.tmp', fs.readdirSync(path.join(cdir, 'memory')).every((n) => !n.includes('.tmp')));
  ok('全程使用 os.tmpdir()（未触碰 ~/.cockpit）', tmpRoot.startsWith(os.tmpdir()) && !tmpRoot.startsWith(path.join(os.homedir(), '.cockpit')));
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
ok('临时目录已清理', !fs.existsSync(tmpRoot));
ok('仓库内无 task-types.json', !fs.existsSync(path.join(ROOT, 'task-types.json')));

if (summary()) {
  console.log('FAIL');
  process.exit(1);
}
console.log('PASS');
