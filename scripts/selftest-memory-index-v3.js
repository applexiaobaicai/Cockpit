'use strict';
// 离线自测（落点 #8：索引 schema 2→3，新增 byType / byFile / byError）：
//  ① 三个新维度（byType / byFile / byError）索引落盘与 queryIndex 可查询（含 index 路径与 scan 降级路径）；
//  ② 旧 schema 2（及更早）index.json 兼容：load() 不抛错并自动重建为 schema 3，既有 schema:2 碎片含 frag.error 可回填到 byError；
//  ③ 错误签名抽取规则（extractEntities / errorSignature）：首行+栈顶帧归一化命中，且对普通描述/byError 字样不误报。
// 用法：node scripts/selftest-memory-index-v3.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const lib = require(path.join(ROOT, 'electron/lib/memory-store.js'));
const { MemoryStore, SCHEMA, INDEX_SCHEMA, errorSignature, extractEntities } = lib;
const { ok: harnessOk, summary } = require('./_harness');

function ok(name, cond, extra) {
  assert(cond, `FAIL: ${name}${extra ? ' | ' + extra : ''}`);
  harnessOk(name, cond, extra);
}
function eq(name, got, exp) {
  ok(name, JSON.stringify(got) === JSON.stringify(exp), `got=${JSON.stringify(got)} exp=${JSON.stringify(exp)}`);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-selftest-idx-v3-'));
try {
  eq('碎片 SCHEMA 保持 2', SCHEMA, 2);
  eq('索引 INDEX_SCHEMA 升为 3', INDEX_SCHEMA, 3);

  // ---------- ③ 错误签名抽取规则：命中与不误报 ----------
  console.log('\n=== 1. 错误签名归一化与 extractEntities 抽取（命中 & 不误报）===');
  const sig1 = errorSignature('TypeError: Cannot read properties of undefined (reading \'foo\')\n    at render (/Users/alice/app/src/view.js:42:13)\n    at main (/Users/alice/app/src/index.js:10:5)');
  const sig2 = errorSignature('TypeError: Cannot read properties of undefined (reading \'foo\')\n    at render (/Users/bob/work/src/view.js:199:7)');
  ok('不同路径/行号的同类错误归一化为同一签名', sig1 === sig2 && sig1.includes('TypeError:') && sig1.includes('view.js:#:#'), sig1);

  const sigPrefixed = errorSignature('[error] ReferenceError: bar is not defined in run_abc123');
  const sigPlain = errorSignature('ReferenceError: bar is not defined in run_xyz999');
  eq('[error] 前缀与 runId 动态后缀被归一化消除', sigPrefixed, sigPlain);

  const entHit = extractEntities([
    '任务：修复渲染崩溃 electron/lib/memory-store.js',
    'TypeError: Cannot read property \'id\' of null',
    '    at MemoryStore._indexAdd (/Users/dev/proj/electron/lib/memory-store.js:430:12)',
    '[error] Error: ENOENT: no such file or directory, open \'/tmp/a/b.json\'',
  ].join('\n'), 'run_hit1');
  ok('extractEntities 抽取到 files 与 2 条错误签名', entHit.files.includes('electron/lib/memory-store.js') && Array.isArray(entHit.errors) && entHit.errors.length === 2, JSON.stringify(entHit.errors));

  const entClean = extractEntities([
    '只改完成本落点必需的最小代码，不得让既有数据一读就抛错。',
    '新增 byType / byFile / byError 三个索引维度，兼容旧 index.json。',
    '遇到 error status 时保持原有处理逻辑，不误报普通英文单词 error 或 byError。',
  ].join('\n'), 'run_clean1');
  eq('普通中文说明 / 小写 error / byError 标识符不误报（errors 为空）', entClean.errors, []);

  // ---------- ① 三个新维度落盘与 queryIndex 可查询 ----------
  console.log('\n=== 2. byType / byFile / byError 索引落盘与 queryIndex 查询 ===');
  const cid = 'cond_idx_v3';
  const cdir = path.join(tmpRoot, cid);
  const store = new MemoryStore(cdir, cid);
  store.init();

  // 代码实现类碎片（code），含文件与 prompt 内错误栈
  store.createTaskFragment({ id: 'run_code1' }, {
    title: '实现 memory-store 索引升级',
    project: '/proj/app',
    prompt: '修改 electron/lib/memory-store.js 与 scripts/selftest-memory-store.js 实现新增索引字段\nSyntaxError: Unexpected token } in JSON at position 18\n    at JSON.parse (<anonymous>)',
  });
  // 架构设计类碎片（design），运行结果回写 error
  store.createTaskFragment({ id: 'run_design1' }, {
    title: '架构设计方案评审',
    project: '/proj/app',
    prompt: '输出模块拆分架构设计方案与接口设计文档 docs/arch.md',
  });
  store.updateFragmentResult('run_design1', {
    status: 'error',
    error: 'RangeError: Maximum call stack size exceeded\n    at walk (/srv/app/graph.js:88:9)',
  });
  // 纯只读盘点碎片（negative → types=[]）
  store.createTaskFragment({ id: 'run_ro1' }, {
    title: '只读盘点报告梳理',
    project: '/proj/app',
    prompt: '只读盘点核对清单，不要修改代码',
  });

  const idxPath = path.join(cdir, 'memory', 'index.json');
  const idxDisk = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  eq('落盘 index.json schema === 3', idxDisk.schema, 3);
  ok('落盘 index.json 含 byType/byFile/byError 键', idxDisk.byType && idxDisk.byFile && idxDisk.byError);

  const qTypeCode = store.queryIndex({ type: 'code' });
  ok('queryIndex({ type: "code" }) 走 index 命中 run_code1 且不含只读碎片', qTypeCode.by === 'index' && qTypeCode.fragments.some((f) => f.taskId === 'run_code1') && !qTypeCode.fragments.some((f) => f.taskId === 'run_ro1'), JSON.stringify(qTypeCode));

  const qTypeDesign = store.queryIndex({ type: 'design' });
  ok('queryIndex({ type: "design" }) 命中 run_design1', qTypeDesign.by === 'index' && qTypeDesign.fragments.some((f) => f.taskId === 'run_design1'));

  const qFile = store.queryIndex({ file: 'electron/lib/memory-store.js' });
  ok('queryIndex({ file }) 精确命中含该文件的碎片', qFile.by === 'index' && qFile.total === 1 && qFile.fragments[0].taskId === 'run_code1');

  const qErrPrompt = store.queryIndex({ error: 'SyntaxError: Unexpected token } in JSON at position 999' });
  ok('queryIndex({ error }) 归一化后命中 prompt 内错误签名（不同数字位置可匹配）', qErrPrompt.by === 'index' && qErrPrompt.total === 1 && qErrPrompt.fragments[0].taskId === 'run_code1');

  const qErrResult = store.queryIndex({ error: 'RangeError: Maximum call stack size exceeded\n    at walk (/other/dir/graph.js:12:1)' });
  ok('queryIndex({ error }) 命中 updateFragmentResult 回写的 frag.error', qErrResult.by === 'index' && qErrResult.total === 1 && qErrResult.fragments[0].taskId === 'run_design1');

  // ---------- ② 旧 schema 2（及 schema 1）index.json 兼容与自动重建 ----------
  console.log('\n=== 3. 旧 schema index.json 兼容读取与自动重建 ===');
  const legacyV2 = {
    schema: 2,
    byTaskId: idxDisk.byTaskId,
    byParent: idxDisk.byParent,
    byProject: idxDisk.byProject,
    byKeyword: idxDisk.byKeyword,
    byEntity: idxDisk.byEntity,
  };
  fs.writeFileSync(idxPath, JSON.stringify(legacyV2, null, 2), 'utf8');

  // 2a) 未重载前内存中若直接遇到旧 schema 2 索引，queryIndex 走 scan 降级仍可按三新维度查出结果且不抛错
  store.index = legacyV2;
  const qScan = store.queryIndex({ file: 'docs/arch.md', type: 'design' });
  ok('内存持旧 schema:2 index 时 queryIndex 自动降级 scan 不抛错且过滤正确', qScan.by === 'scan' && qScan.total === 1 && qScan.fragments[0].taskId === 'run_design1');

  // 2b) 模拟老碎片（无 entities.errors 字段，仅有 frag.error）+ 磁盘旧 schema:2 index.json → 新实例 init/load 自动升级为 schema:3
  const designFragFile = path.join(cdir, 'memory', 'fragments', 'frag_run_design1.json');
  const rawFrag = JSON.parse(fs.readFileSync(designFragFile, 'utf8'));
  delete rawFrag.entities.errors;
  fs.writeFileSync(designFragFile, JSON.stringify(rawFrag, null, 2), 'utf8');

  const storeReload = new MemoryStore(cdir, cid);
  storeReload.init();
  const upgraded = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  eq('旧 schema:2 index.json 经 load() 自动重建升级为 schema:3', upgraded.schema, 3);
  ok('升级后三新维度全部重建回填（含无 entities.errors 老碎片的 frag.error）',
    (upgraded.byType.code || []).includes('frag_run_code1')
    && (upgraded.byFile['docs/arch.md'] || []).includes('frag_run_design1')
    && Object.values(upgraded.byError).some((ids) => ids.includes('frag_run_design1')));

  const qAfterUpgrade = storeReload.queryIndex({ error: 'RangeError: Maximum call stack size exceeded\n at walk (/x/graph.js:1:1)' });
  ok('升级后 queryIndex 重新走 index 命中老碎片错误签名', qAfterUpgrade.by === 'index' && qAfterUpgrade.total === 1 && qAfterUpgrade.fragments[0].taskId === 'run_design1');

  // 2c) 更早的 schema:1 index.json 同样兼容重建
  fs.writeFileSync(idxPath, JSON.stringify({ schema: 1, byTaskId: {} }), 'utf8');
  const storeV1 = new MemoryStore(cdir, cid);
  storeV1.init();
  eq('schema:1 旧 index.json 同样不抛错并重建为 schema:3', JSON.parse(fs.readFileSync(idxPath, 'utf8')).schema, 3);
  eq('重建后碎片零丢失', storeV1.stats().fragments, 3);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
ok('临时目录已清理且未污染 ~/.cockpit', !fs.existsSync(tmpRoot) && !tmpRoot.startsWith(path.join(os.homedir(), '.cockpit')));

console.log('\n全部通过：');
summary();
