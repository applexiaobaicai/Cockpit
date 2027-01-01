'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实数据）：落点 #6 task-types 登记表。
// 覆盖：① 缺文件读 → ok:false 且不抛；② 坏 JSON 读 → 不抛、降级为空；
//      ③ 所有写入落在 os.tmpdir()，仓库内无 task-types.json；④ recordUnmatched 幂等累加。
// 用法：node scripts/selftest-task-types.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const tt = require(path.join(ROOT, 'electron/lib/task-types.js'));
const lib = require(path.join(ROOT, 'electron/lib/skills.js'));

const { ok, eq, summary } = require('./_harness');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-task-types-'));
const condDir = path.join(tmpRoot, 'conductors', 'cond_x');
const file = tt.taskTypesFile(condDir);
ok('taskTypesFile 指向 <conductorDir>/task-types.json', file === path.join(condDir, 'task-types.json'), file);
ok('taskTypesFile 空 conductorDir → 空串（不写盘）', tt.taskTypesFile('') === '' && tt.taskTypesFile(undefined) === '');

// ---------- ① 缺文件读：ok:false 且不抛 ----------
const missing = tt.readTaskTypes(condDir);
ok('① 缺文件读 → ok:false 且不抛', missing.ok === false, JSON.stringify(missing.data));
eq('① 缺文件读降级为空结构 {schema:1,types:{},seen:{}}', missing.data, { schema: 1, types: {}, seen: {} });
eq('① 空 conductorDir 读 → ok:false 空结构', tt.readTaskTypes('').ok, false);
eq('① conductorDir 是文件（ENOTDIR）也不抛', tt.readTaskTypes(path.join(ROOT, 'package.json')).ok, false);

// ---------- 轮转：write → read 往返 ----------
const good = { schema: 1, types: { code: { label: '编程', zh: ['编程'], en: ['code'] } }, seen: {} };
ok('writeTaskTypes 成功返回 true（目录自动创建）', tt.writeTaskTypes(condDir, good) === true && fs.existsSync(file));
const round = tt.readTaskTypes(condDir);
ok('write → read 往返：ok:true 且 types 一致', round.ok === true && JSON.stringify(round.data.types) === JSON.stringify(good.types));

// ---------- ② 坏 JSON 读：不抛、降级为空 ----------
fs.writeFileSync(file, '{ this is not json', 'utf8');
const bad = tt.readTaskTypes(condDir);
ok('② 坏 JSON 读 → 不抛、ok:false', bad.ok === false, JSON.stringify(bad.data));
eq('② 坏 JSON 读降级为空', bad.data, { schema: 1, types: {}, seen: {} });
fs.writeFileSync(file, '[]', 'utf8');
ok('② JSON 是数组（结构不合法）→ ok:false', tt.readTaskTypes(condDir).ok === false);
fs.writeFileSync(file, '{"schema":1,"types":"nope"}', 'utf8');
ok('② types 非对象 → ok:false', tt.readTaskTypes(condDir).ok === false);

// 写盘失败不抛（conductorDir 指向一个“文件路径下的子目录”，mkdir 会 ENOTDIR）
const blockedDir = path.join(ROOT, 'package.json', 'sub');
ok('写盘失败（ENOTDIR）→ 返回 false 不抛', tt.writeTaskTypes(blockedDir, good) === false);
ok('recordUnmatched 写盘失败 → 不抛、返回 wrote:false', tt.recordUnmatched({ conductorDir: blockedDir, text: 'x' }).wrote === false);

// ---------- ④ recordUnmatched 幂等累加 ----------
try { fs.unlinkSync(file); } catch { /* ignore */ }
const r1 = tt.recordUnmatched({ conductorDir: condDir, text: '处理一下这个', sample: '处理一下这个', now: 1700000000000 });
ok('④ 首次 recordUnmatched → added:true, count:1, wrote:true', r1.added === true && r1.count === 1 && r1.wrote === true, JSON.stringify(r1));
const after1 = tt.readTaskTypes(condDir).data.seen;
const sig = Object.keys(after1)[0];
ok('④ seen 有签名条目且含 {firstAt,count,sample}', !!sig && after1[sig].count === 1 && !!after1[sig].firstAt && after1[sig].sample === '处理一下这个');
ok('④ firstAt 为 ISO 字符串（来自传入 now）', after1[sig].firstAt === new Date(1700000000000).toISOString(), after1[sig].firstAt);

const r2 = tt.recordUnmatched({ conductorDir: condDir, text: '处理一下这个', sample: '第二次样本', now: 1800000000000 });
const after2 = tt.readTaskTypes(condDir).data.seen;
ok('④ 二次同签名 → count:2', r2.added === false && after2[sig].count === 2, JSON.stringify(r2));
ok('④ 二次同签名 → firstAt 不变', after2[sig].firstAt === after1[sig].firstAt, `${after1[sig].firstAt} vs ${after2[sig].firstAt}`);
ok('④ 二次同签名 → sample 保持首次值', after2[sig].sample === '处理一下这个');
ok('④ 规范化签名：换行/空格/大小写不敏感 → 同一 sig', tt.recordUnmatched({ conductorDir: condDir, text: '  处理一下这个  ' }).count === 3);
eq('④ recordUnmatched 空 text → 不写盘、count 0', tt.recordUnmatched({ conductorDir: condDir, text: '   ' }), { added: false, count: 0, wrote: false });
eq('④ recordUnmatched 空 conductorDir → 不写盘、count 0', tt.recordUnmatched({ conductorDir: '', text: 'abc' }), { added: false, count: 0, wrote: false });
ok('④ 写盘后仍可在 writeTaskTypes 补 types（登记表结构完整）', tt.writeTaskTypes(condDir, { schema: 1, types: { ops: { zh: ['运维'] } }, seen: after2 }) === true && tt.readTaskTypes(condDir).data.types.ops.zh[0] === '运维');

// ---------- ③ 所有写入落在 tmpdir；仓库内无 task-types.json ----------
ok('③ condDir 在 os.tmpdir() 下', condDir.startsWith(os.tmpdir()), condDir);
ok('③ 未写入 ~/.cockpit', !condDir.startsWith(path.join(os.homedir(), '.cockpit')));
const repoFile = path.join(ROOT, 'task-types.json');
ok('③ 仓库内无 task-types.json（existsSync===false）', fs.existsSync(repoFile) === false, repoFile);

// ---------- 生产调用点：classifyTaskType 唯一回退终点登记（落点 #6 补口 ①–⑤） ----------
const sigOf = (t) => crypto.createHash('sha1').update(String(t).replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 12);
const prodDir = path.join(tmpRoot, 'prod', 'cond_y');
const prodFile = tt.taskTypesFile(prodDir);
ok('补口：初始 prodDir 无 task-types.json', !fs.existsSync(prodFile));

// ① 走 classifyTaskType 且给 conductorDir：unmatched 任务 → 文件被创建且含该签名
const unmatchedCtx = { title: '处理一下这个', prompt: '看看这个事项', conductorDir: prodDir };
const cls1 = lib.classifyTaskType(unmatchedCtx);
eq('① unmatched 任务分类结果仍是 default-uncertain（逐字节等价）', cls1, { types: ['code', 'design'], reason: 'default-uncertain', uncertain: true });
const sig1 = sigOf(unmatchedCtx.title + '\n' + unmatchedCtx.prompt);
ok('① 分类后文件被创建', fs.existsSync(prodFile), prodFile);
const seen1 = tt.readTaskTypes(prodDir).data.seen;
ok('① 文件含该签名且 count:1', Object.prototype.hasOwnProperty.call(seen1, sig1) && seen1[sig1].count === 1, sig1);
ok('① 登记 sample 为任务文本片段（≤120 字）', typeof seen1[sig1].sample === 'string' && seen1[sig1].sample.length > 0 && seen1[sig1].sample.length <= 120);

// ② 同一任务分类两次 → count 增、firstAt 不变
lib.classifyTaskType(unmatchedCtx);
const seen2 = tt.readTaskTypes(prodDir).data.seen;
ok('② 同一任务分类两次 → count:2', seen2[sig1].count === 2, 'count=' + seen2[sig1].count);
ok('② same 任务两次 → firstAt 不变', seen2[sig1].firstAt === seen1[sig1].firstAt, `${seen1[sig1].firstAt} vs ${seen2[sig1].firstAt}`);

// ③ 已登记的任务分类 → 不写新签名（类型来自登记表命中分支）
tt.writeTaskTypes(prodDir, { schema: 1, types: { none: { zh: ['盘点'] } }, seen: seen2 });
const registeredCtx = { title: '只读盘点：文档整理', prompt: '只读核对', conductorDir: prodDir };
const clsReg = lib.classifyTaskType(registeredCtx);
eq('③ 已登记任务 → 类型来自登记表命中分支 reason:registry', clsReg, { types: [], reason: 'registry' });
const seen3 = tt.readTaskTypes(prodDir).data.seen;
ok('③ 已登记任务分类 → 未新增签名（seen 键集合不变）', JSON.stringify(Object.keys(seen3).sort()) === JSON.stringify(Object.keys(seen2).sort()), Object.keys(seen3).join(','));

// ④ 不传 conductorDir → 不产生任何文件（临时目录前后对拍为空）
const noCtxDir = path.join(tmpRoot, 'nocx');
fs.mkdirSync(noCtxDir, { recursive: true });
const snapBefore = fs.readdirSync(noCtxDir);
lib.classifyTaskType({ title: '处理一下这个', prompt: '看看这个事项' });
const snapAfter = fs.readdirSync(noCtxDir);
ok('④ 不传 conductorDir → 目录前后对拍为空且无新文件', snapBefore.length === 0 && snapAfter.length === 0, `before=${snapBefore.length} after=${snapAfter.length}`);
ok('④ 不传 conductorDir → 未创建 task-types.json', !fs.existsSync(path.join(noCtxDir, 'task-types.json')));

// ⑤ 写入失败场景：conductorDir 指向文件（ENOTDIR）→ 分类结果仍正确、不抛异常
const blocked = path.join(ROOT, 'package.json');
const clsBlocked = lib.classifyTaskType({ title: '处理一下这个', prompt: '看看这个事项', conductorDir: blocked });
eq('⑤ 写盘失败：分类结果仍正确（不抛、仍 default-uncertain）', clsBlocked, { types: ['code', 'design'], reason: 'default-uncertain', uncertain: true });

// ---------- 收尾清理 ----------
fs.rmSync(tmpRoot, { recursive: true, force: true });
ok('③ 临时目录已清理', !fs.existsSync(tmpRoot));

if (summary()) {
  console.log('FAIL');
  process.exit(1);
}
console.log('PASS');
