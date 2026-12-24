// 离线自测（纯 node，不启动 Electron、不触碰运行中的 5272 进程）：
// 修复1：?full=1 / ?full=true 布尔查询参数解析（isTruthyQuery）参数矩阵；
// 修复2：中断/失败/abort 路径 result 落盘（含空 result 占位说明）、幂等、运行中不落盘、readFileTail、publicRun/listRuns 自洽。
// 用法：node scripts/selftest-full-and-result-placeholder.js
// 说明：orchestrator.js 导出的是单例（仅 require node 内置模块 + 本地 lib），本脚本把实例 logsDir 指向临时目录后测试，结束后清理。
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'electron/lib/orchestrator.js'), 'utf8');

// ---------- 修复1：从真实源码文本抽出 isTruthyQuery 后求值，验证参数矩阵 ----------
const fnMatch = src.match(/function isTruthyQuery\(v\) \{[\s\S]*?\n\}/);
assert(fnMatch, 'isTruthyQuery not found in source');
eval(fnMatch[0]);
const matrix = [
  ['1', true], ['true', true], ['TRUE', true], ['True', true], [' true ', true],
  ['0', false], ['false', false], ['FALSE', false], ['', false], [null, false],
  [undefined, false], ['yes', false], ['2', false], ['on', false],
];
console.log('=== 修复1：isTruthyQuery 参数矩阵（源码抽出后求值） ===');
for (const [v, exp] of matrix) {
  const got = isTruthyQuery(v);
  console.log(`isTruthyQuery(${JSON.stringify(v)}) = ${got}  expect=${exp}  ${got === exp ? 'OK' : 'FAIL'}`);
  assert.strictEqual(got, exp);
}
const fullSites = src.split('\n').map((l, i) => `${i + 1}: ${l}`).filter((l) => /searchParams\.get\('full'\)/.test(l));
console.log('--- 源码中 full 查询参数解析点 ---');
console.log(fullSites.join('\n'));
assert.strictEqual(fullSites.length, 2);
assert(fullSites.every((l) => /isTruthyQuery\(url\.searchParams\.get\('full'\)\)/.test(l)), 'both sites must use isTruthyQuery');
assert(!src.includes("searchParams.get('full') === '1'"), 'old === "1" comparison must be gone');
assert(/out\.resultIsPlaceholder = this\.isResultPlaceholder\(fileText\)/.test(src), 'get_run_log full must mark placeholder');
console.log('修复1 断言全部通过\n');

// ---------- 修复2 ----------
const orch = require(path.join(ROOT, 'electron/lib/orchestrator.js'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-rl74-'));
orch.logsDir = tmp;
console.log('=== 修复2：临时 logsDir =', tmp, '===');

const base = { project: '/tmp', tool: 'opencode', title: 't', conductorId: 'c1', startedAt: 1 };

// 2.1 运行中不落盘
const runRunning = { ...base, id: 'run_test_running', status: 'running', result: '' };
const retRunning = orch.saveRunResultFile(runRunning);
console.log('[运行中] saveRunResultFile 返回=' + JSON.stringify(retRunning) + ' 文件存在=' + fs.existsSync(orch.resultFilePath('run_test_running')));
assert.strictEqual(retRunning, '');
assert.strictEqual(fs.existsSync(orch.resultFilePath('run_test_running')), false);

// 2.2 error + 空 result 落盘占位说明
const runEmpty = { ...base, id: 'run_test_empty', status: 'error', error: 'fetch failed', result: '', endedAt: 2 };
const retEmpty = orch.saveRunResultFile(runEmpty);
const emptyFile = orch.resultFilePath('run_test_empty');
const emptyContent = fs.readFileSync(emptyFile, 'utf8');
console.log('[error+空result] 返回=' + JSON.stringify(retEmpty));
console.log('[error+空result] 文件内容=' + JSON.stringify(emptyContent));
console.log('[error+空result] 单行=' + !emptyContent.includes('\n') + ' 以占位前缀开头=' + emptyContent.startsWith('【空结果占位】'));
assert.strictEqual(retEmpty, 'logs/run_test_empty.result.txt');
assert(emptyContent.startsWith('【空结果占位】'));
assert(!emptyContent.includes('\n'));
assert(emptyContent.includes('run=run_test_empty'));
assert(emptyContent.includes('状态=error'));
assert(emptyContent.includes('原因=fetch failed'));

// 2.3 幂等：重复落盘内容不变
const before = fs.readFileSync(emptyFile, 'utf8');
orch.saveRunResultFile(runEmpty);
orch.saveRunResultFile(runEmpty);
const after = fs.readFileSync(emptyFile, 'utf8');
console.log('[幂等] 3 次落盘内容一致=' + (before === after) + ' UTF8字节数=' + Buffer.byteLength(after));
assert.strictEqual(before, after);

// 2.4 abort + 空 result（无 error 字段）
const runAbort = { ...base, id: 'run_test_abort', status: 'aborted', result: '', endedAt: 3 };
orch.saveRunResultFile(runAbort);
const abortContent = fs.readFileSync(orch.resultFilePath('run_test_abort'), 'utf8');
console.log('[abort+空result] 文件内容=' + JSON.stringify(abortContent));
assert(abortContent.startsWith('【空结果占位】') && abortContent.includes('状态=aborted') && abortContent.includes('未记录错误信息'));

// 2.5 error + 多行 error 文案：占位说明仍为单行
const runMultiline = { ...base, id: 'run_test_multiline', status: 'error', error: 'line1\nline2   line3', result: '   ', endedAt: 4 };
orch.saveRunResultFile(runMultiline);
const mlContent = fs.readFileSync(orch.resultFilePath('run_test_multiline'), 'utf8');
console.log('[空白result+多行error] 文件内容=' + JSON.stringify(mlContent) + ' 单行=' + !mlContent.includes('\n'));
assert(!mlContent.includes('\n') && mlContent.includes('原因=line1 line2 line3'));

// 2.6 error/中断 + 有 result：文件内容 === result 原文
const partial = '部分输出 partial result 行';
const runPartial = { ...base, id: 'run_test_partial', status: 'error', error: 'boom', result: partial, endedAt: 5 };
orch.saveRunResultFile(runPartial);
const partialContent = fs.readFileSync(orch.resultFilePath('run_test_partial'), 'utf8');
console.log('[error+有result] 文件内容===' + JSON.stringify(partialContent));
assert.strictEqual(partialContent, partial);

// 2.7 readFileTail 读取占位文件
const tailEmpty = orch.readFileTail(emptyFile, 2000);
console.log('[readFileTail] 占位文件读回=' + JSON.stringify(tailEmpty) + ' 与原文一致=' + (tailEmpty === emptyContent));
assert.strictEqual(tailEmpty, emptyContent);

// 2.8 长 result（3000 字符）落盘 + publicRun 默认/全量
const longResult = 'A'.repeat(1000) + 'B'.repeat(1000) + 'C'.repeat(1000);
const runLong = { ...base, id: 'run_test_long', status: 'done', result: longResult, endedAt: 6 };
orch.saveRunResultFile(runLong);
assert.strictEqual(fs.readFileSync(orch.resultFilePath('run_test_long'), 'utf8'), longResult);
const pvShort = orch.publicRun(runLong);
const pvFull = orch.publicRun(runLong, { full: true });
console.log('[publicRun 长result] 默认: result.length=' + pvShort.result.length + ' resultChars=' + pvShort.resultChars + ' resultTruncated=' + pvShort.resultTruncated + ' resultIsPlaceholder=' + pvShort.resultIsPlaceholder);
console.log('[publicRun 长result] full : result.length=' + pvFull.result.length + ' resultChars=' + pvFull.resultChars + ' resultTruncated=' + pvFull.resultTruncated + ' resultIsPlaceholder=' + pvFull.resultIsPlaceholder + ' resultFile存在=' + fs.existsSync(pvFull.resultFile));
assert.strictEqual(pvShort.result.length, 2000);
assert.strictEqual(pvShort.resultChars, 3000);
assert.strictEqual(pvShort.resultTruncated, true);
assert.strictEqual(pvFull.result.length, 3000);
assert.strictEqual(pvFull.result, longResult);
assert.strictEqual(pvFull.resultTruncated, false);
assert.strictEqual(pvFull.resultIsPlaceholder, false);

// 2.9 publicRun 对空 result 的 error/abort run：默认与 full 都自洽、不抛异常
for (const r of [runEmpty, runAbort]) {
  const s = orch.publicRun(r);
  const f = orch.publicRun(r, { full: true });
  console.log(`[publicRun ${r.id}] 默认: result=${JSON.stringify(s.result)} resultChars=${s.resultChars} resultTruncated=${s.resultTruncated} resultIsPlaceholder=${s.resultIsPlaceholder} resultFile=${s.resultFile}`);
  console.log(`[publicRun ${r.id}] full : result=${JSON.stringify(f.result)} resultChars=${f.resultChars} resultTruncated=${f.resultTruncated} resultIsPlaceholder=${f.resultIsPlaceholder} resultFile=${f.resultFile}`);
  assert.strictEqual(s.result, '');
  assert.strictEqual(s.resultChars, 0);
  assert.strictEqual(s.resultTruncated, false);
  assert.strictEqual(s.resultIsPlaceholder, false);
  assert.strictEqual(s.resultFile, orch.resultFilePath(r.id));
  assert.strictEqual(f.result, fs.readFileSync(orch.resultFilePath(r.id), 'utf8'));
  assert.strictEqual(f.resultIsPlaceholder, true);
  assert.strictEqual(f.resultChars, 0);
  assert.strictEqual(f.resultTruncated, false);
  assert.strictEqual(typeof f.logTail, 'string');
}

// 2.10 运行中（未结束）run 的 publicRun：不抛异常，无 resultFile
const pvRunning = orch.publicRun(runRunning, { full: true });
console.log('[publicRun 运行中] result=' + JSON.stringify(pvRunning.result) + ' resultChars=' + pvRunning.resultChars + ' resultTruncated=' + pvRunning.resultTruncated + ' resultFile=' + pvRunning.resultFile + ' resultIsPlaceholder=' + pvRunning.resultIsPlaceholder);
assert.strictEqual(pvRunning.resultFile, null);
assert.strictEqual(pvRunning.resultIsPlaceholder, false);

// 2.11 listRuns(cid,{full:true}) 对上述 run 组合不抛异常、行为自洽
orch.runs.clear();
for (const r of [runRunning, runEmpty, runAbort, runPartial, runLong]) orch.runs.set(r.id, r);
const listedFull = orch.listRuns('c1', { full: true });
const listedShort = orch.listRuns('c1');
console.log('[listRuns full] ' + listedFull.map((x) => `${x.id}: len=${x.result.length} chars=${x.resultChars} trunc=${x.resultTruncated} ph=${x.resultIsPlaceholder}`).join(' | '));
console.log('[listRuns short] ' + listedShort.map((x) => `${x.id}: len=${x.result.length} chars=${x.resultChars} trunc=${x.resultTruncated} ph=${x.resultIsPlaceholder}`).join(' | '));
assert.strictEqual(listedFull.length, 5);
assert.strictEqual(listedShort.length, 5);
const lfEmpty = listedFull.find((x) => x.id === 'run_test_empty');
assert(lfEmpty.resultIsPlaceholder === true && lfEmpty.resultChars === 0 && lfEmpty.resultTruncated === false);
const lfLong = listedFull.find((x) => x.id === 'run_test_long');
assert(lfLong.result.length === 3000 && lfLong.resultIsPlaceholder === false);
const lsLong = listedShort.find((x) => x.id === 'run_test_long');
assert(lsLong.result.length === 2000 && lsLong.resultTruncated === true);
orch.runs.clear();

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\nALL ASSERTIONS PASSED');
