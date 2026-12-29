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
// W12 收尾（决策 1 = A）：W12-1 的两处 full 解析点与 isTruthyQuery 已随总线路由表搬入 bus-routes.js，
// 源码断言改为同时扫描该文件（断言条数与判定口径不变）。
const busSrc = fs.readFileSync(path.join(ROOT, 'electron/lib/bus-routes.js'), 'utf8');
const srcAll = [busSrc, src].join('\n');

// 断言统一走 scripts/_harness.js（PASS/FAIL 计数 + 收尾 summary）；仍保留 assert 的 fail-fast 语义
const { ok: harnessOk, summary } = require('./_harness');
function ok(name, cond) {
  assert(cond, `FAIL: ${name}`);
  harnessOk(name, cond);
}

// ---------- 修复1：从真实源码文本抽出 isTruthyQuery 后求值，验证参数矩阵 ----------
const fnMatch = srcAll.match(/function isTruthyQuery\(v\) \{[\s\S]*?\n\}/);
ok('源码中存在 isTruthyQuery 函数', fnMatch);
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
  ok(`isTruthyQuery(${JSON.stringify(v)}) === ${exp}`, got === exp);
}
const fullSites = [['bus-routes.js', busSrc], ['orchestrator.js', src]]
  .flatMap(([file, text]) => text.split('\n').map((l, i) => `${file}:${i + 1}: ${l}`))
  .filter((l) => /searchParams\.get\('full'\)/.test(l));
console.log('--- 源码中 full 查询参数解析点 ---');
console.log(fullSites.join('\n'));
ok('源码中 full 查询参数解析点恰 2 处', fullSites.length === 2);
ok('两处 full 解析点都用 isTruthyQuery(...)', fullSites.every((l) => /isTruthyQuery\(url\.searchParams\.get\('full'\)\)/.test(l)));
ok('旧的 === \'1\' 比较已移除', !srcAll.includes("searchParams.get('full') === '1'"));
ok('get_run_log full 路径标记 resultIsPlaceholder', /out\.resultIsPlaceholder = this\.isResultPlaceholder\(fileText\)/.test(src));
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
ok('[运行中] saveRunResultFile 返回空串（不落盘）', retRunning === '');
ok('[运行中] 未生成 result 文件', fs.existsSync(orch.resultFilePath('run_test_running')) === false);

// 2.2 error + 空 result 落盘占位说明
const runEmpty = { ...base, id: 'run_test_empty', status: 'error', error: 'fetch failed', result: '', endedAt: 2 };
const retEmpty = orch.saveRunResultFile(runEmpty);
const emptyFile = orch.resultFilePath('run_test_empty');
const emptyContent = fs.readFileSync(emptyFile, 'utf8');
console.log('[error+空result] 返回=' + JSON.stringify(retEmpty));
console.log('[error+空result] 文件内容=' + JSON.stringify(emptyContent));
console.log('[error+空result] 单行=' + !emptyContent.includes('\n') + ' 以占位前缀开头=' + emptyContent.startsWith('【空结果占位】'));
ok('[error+空result] 返回相对 result 路径', retEmpty === 'logs/run_test_empty.result.txt');
ok('[error+空result] 以占位前缀开头', emptyContent.startsWith('【空结果占位】'));
ok('[error+空result] 占位说明为单行', !emptyContent.includes('\n'));
ok('[error+空result] 含 run=run_test_empty', emptyContent.includes('run=run_test_empty'));
ok('[error+空result] 含 状态=error', emptyContent.includes('状态=error'));
ok('[error+空result] 含 原因=fetch failed', emptyContent.includes('原因=fetch failed'));

// 2.3 幂等：重复落盘内容不变
const before = fs.readFileSync(emptyFile, 'utf8');
orch.saveRunResultFile(runEmpty);
orch.saveRunResultFile(runEmpty);
const after = fs.readFileSync(emptyFile, 'utf8');
console.log('[幂等] 3 次落盘内容一致=' + (before === after) + ' UTF8字节数=' + Buffer.byteLength(after));
ok('[幂等] 3 次落盘内容一致', before === after);

// 2.4 abort + 空 result（无 error 字段）
const runAbort = { ...base, id: 'run_test_abort', status: 'aborted', result: '', endedAt: 3 };
orch.saveRunResultFile(runAbort);
const abortContent = fs.readFileSync(orch.resultFilePath('run_test_abort'), 'utf8');
console.log('[abort+空result] 文件内容=' + JSON.stringify(abortContent));
ok('[abort+空result] 占位含 状态=aborted 且无错误信息', abortContent.startsWith('【空结果占位】') && abortContent.includes('状态=aborted') && abortContent.includes('未记录错误信息'));

// 2.5 error + 多行 error 文案：占位说明仍为单行
const runMultiline = { ...base, id: 'run_test_multiline', status: 'error', error: 'line1\nline2   line3', result: '   ', endedAt: 4 };
orch.saveRunResultFile(runMultiline);
const mlContent = fs.readFileSync(orch.resultFilePath('run_test_multiline'), 'utf8');
console.log('[空白result+多行error] 文件内容=' + JSON.stringify(mlContent) + ' 单行=' + !mlContent.includes('\n'));
ok('[空白result+多行error] 单行且 error 折叠为一行', !mlContent.includes('\n') && mlContent.includes('原因=line1 line2 line3'));

// 2.6 error/中断 + 有 result：文件内容 === result 原文
const partial = '部分输出 partial result 行';
const runPartial = { ...base, id: 'run_test_partial', status: 'error', error: 'boom', result: partial, endedAt: 5 };
orch.saveRunResultFile(runPartial);
const partialContent = fs.readFileSync(orch.resultFilePath('run_test_partial'), 'utf8');
console.log('[error+有result] 文件内容===' + JSON.stringify(partialContent));
ok('[error+有result] 文件内容 === result 原文', partialContent === partial);

// 2.7 readFileTail 读取占位文件
const tailEmpty = orch.readFileTail(emptyFile, 2000);
console.log('[readFileTail] 占位文件读回=' + JSON.stringify(tailEmpty) + ' 与原文一致=' + (tailEmpty === emptyContent));
ok('[readFileTail] 占位文件读回与原文一致', tailEmpty === emptyContent);

// 2.8 长 result（3000 字符）落盘 + publicRun 默认/全量
const longResult = 'A'.repeat(1000) + 'B'.repeat(1000) + 'C'.repeat(1000);
const runLong = { ...base, id: 'run_test_long', status: 'done', result: longResult, endedAt: 6 };
orch.saveRunResultFile(runLong);
ok('[长result] 落盘内容 === result 原文', fs.readFileSync(orch.resultFilePath('run_test_long'), 'utf8') === longResult);
const pvShort = orch.publicRun(runLong);
const pvFull = orch.publicRun(runLong, { full: true });
console.log('[publicRun 长result] 默认: result.length=' + pvShort.result.length + ' resultChars=' + pvShort.resultChars + ' resultTruncated=' + pvShort.resultTruncated + ' resultIsPlaceholder=' + pvShort.resultIsPlaceholder);
console.log('[publicRun 长result] full : result.length=' + pvFull.result.length + ' resultChars=' + pvFull.resultChars + ' resultTruncated=' + pvFull.resultTruncated + ' resultIsPlaceholder=' + pvFull.resultIsPlaceholder + ' resultFile存在=' + fs.existsSync(pvFull.resultFile));
ok('[publicRun 长result] 默认 result 截断为 2000 字符', pvShort.result.length === 2000);
ok('[publicRun 长result] 默认 resultChars=3000', pvShort.resultChars === 3000);
ok('[publicRun 长result] 默认 resultTruncated=true', pvShort.resultTruncated === true);
ok('[publicRun 长result] full result 取全量 3000 字符', pvFull.result.length === 3000);
ok('[publicRun 长result] full result === 原文', pvFull.result === longResult);
ok('[publicRun 长result] full resultTruncated=false', pvFull.resultTruncated === false);
ok('[publicRun 长result] full resultIsPlaceholder=false', pvFull.resultIsPlaceholder === false);

// 2.9 publicRun 对空 result 的 error/abort run：默认与 full 都自洽、不抛异常
for (const r of [runEmpty, runAbort]) {
  const s = orch.publicRun(r);
  const f = orch.publicRun(r, { full: true });
  console.log(`[publicRun ${r.id}] 默认: result=${JSON.stringify(s.result)} resultChars=${s.resultChars} resultTruncated=${s.resultTruncated} resultIsPlaceholder=${s.resultIsPlaceholder} resultFile=${s.resultFile}`);
  console.log(`[publicRun ${r.id}] full : result=${JSON.stringify(f.result)} resultChars=${f.resultChars} resultTruncated=${f.resultTruncated} resultIsPlaceholder=${f.resultIsPlaceholder} resultFile=${f.resultFile}`);
  ok(`[publicRun ${r.id}] 默认 result=''`, s.result === '');
  ok(`[publicRun ${r.id}] 默认 resultChars=0`, s.resultChars === 0);
  ok(`[publicRun ${r.id}] 默认 resultTruncated=false`, s.resultTruncated === false);
  ok(`[publicRun ${r.id}] 默认 resultIsPlaceholder=false`, s.resultIsPlaceholder === false);
  ok(`[publicRun ${r.id}] 默认 resultFile === 该 run 的 result 路径`, s.resultFile === orch.resultFilePath(r.id));
  ok(`[publicRun ${r.id}] full result === 磁盘文件内容`, f.result === fs.readFileSync(orch.resultFilePath(r.id), 'utf8'));
  ok(`[publicRun ${r.id}] full resultIsPlaceholder=true`, f.resultIsPlaceholder === true);
  ok(`[publicRun ${r.id}] full resultChars=0`, f.resultChars === 0);
  ok(`[publicRun ${r.id}] full resultTruncated=false`, f.resultTruncated === false);
  ok(`[publicRun ${r.id}] full logTail 为字符串`, typeof f.logTail === 'string');
}

// 2.10 运行中（未结束）run 的 publicRun：不抛异常，无 resultFile
const pvRunning = orch.publicRun(runRunning, { full: true });
console.log('[publicRun 运行中] result=' + JSON.stringify(pvRunning.result) + ' resultChars=' + pvRunning.resultChars + ' resultTruncated=' + pvRunning.resultTruncated + ' resultFile=' + pvRunning.resultFile + ' resultIsPlaceholder=' + pvRunning.resultIsPlaceholder);
ok('[publicRun 运行中] full resultFile=null', pvRunning.resultFile === null);
ok('[publicRun 运行中] full resultIsPlaceholder=false', pvRunning.resultIsPlaceholder === false);

// 2.11 listRuns(cid,{full:true}) 对上述 run 组合不抛异常、行为自洽
orch.runs.clear();
for (const r of [runRunning, runEmpty, runAbort, runPartial, runLong]) orch.runs.set(r.id, r);
const listedFull = orch.listRuns('c1', { full: true });
const listedShort = orch.listRuns('c1');
console.log('[listRuns full] ' + listedFull.map((x) => `${x.id}: len=${x.result.length} chars=${x.resultChars} trunc=${x.resultTruncated} ph=${x.resultIsPlaceholder}`).join(' | '));
console.log('[listRuns short] ' + listedShort.map((x) => `${x.id}: len=${x.result.length} chars=${x.resultChars} trunc=${x.resultTruncated} ph=${x.resultIsPlaceholder}`).join(' | '));
ok('[listRuns] full 返回 5 条', listedFull.length === 5);
ok('[listRuns] 默认返回 5 条', listedShort.length === 5);
const lfEmpty = listedFull.find((x) => x.id === 'run_test_empty');
ok('[listRuns full] 空 result run 标占位且 chars=0 / 未截断', lfEmpty.resultIsPlaceholder === true && lfEmpty.resultChars === 0 && lfEmpty.resultTruncated === false);
const lfLong = listedFull.find((x) => x.id === 'run_test_long');
ok('[listRuns full] 长 result run 取全量 3000 且非占位', lfLong.result.length === 3000 && lfLong.resultIsPlaceholder === false);
const lsLong = listedShort.find((x) => x.id === 'run_test_long');
ok('[listRuns 默认] 长 result run 截断为 2000', lsLong.result.length === 2000 && lsLong.resultTruncated === true);
orch.runs.clear();

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\nALL ASSERTIONS PASSED');
summary();
