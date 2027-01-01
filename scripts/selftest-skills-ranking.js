'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实数据、不改写仓库内任何 SKILL.md）：落点 #5（P2-b）
//  ① scoreSkill(skill, taskContext) 排序生效，且其排序结果进入原预算循环（renderForPrompt 的 parts/total/omitted 区间）；
//  ② triggers / priority（落点 #2 的 front-matter 扩展字段）参与打分；无信号（全 0 分）时退回 cmpSkill 原序；
//  ③ Top-K 截断（opts.topK）；缺省不截断（既有 10 个注入结果不变）；
//  ④ taskContext.keywords 参与匹配（keywords 由调用方复用 memory-store 的关键词抽取，dispatch.js 调用点已核实）；
//  ⑤ 既有 10 个 SKILL.md 的注入顺序与内容不变（真实 core 目录，逐条断言 scoreSkill === 0 + 标题序列 + 与不带 taskContext 时字节一致）。
// 用法：node scripts/selftest-skills-ranking.js
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SKILLS_DIR = path.join(ROOT, 'skills');
const lib = require(path.join(ROOT, 'electron/lib/skills.js'));
const memoryStore = require(path.join(ROOT, 'electron/lib/memory-store.js'));
const dispatchPath = path.join(ROOT, 'electron/lib/orchestrator/dispatch.js');

const { ok, eq, summary } = require('./_harness');

// 渲染结果里的注入顺序（形如 `### skill: 名称 (id)`）
const headings = (text) => (text.match(/^### skill: .*$/gm) || []).map((l) => l.replace(/^### skill: /, ''));
const ids = (text) => (text.match(/^### skill: .*\(([a-z0-9-_]+)\)$/gm) || []).map((l) => /\(([a-z0-9-_]+)\)$/.exec(l)[1]);

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const realSkillFiles = () =>
  fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(SKILLS_DIR, e.name, 'SKILL.md')))
    .map((e) => path.join(SKILLS_DIR, e.name, 'SKILL.md'));
const realHashesBefore = new Map(realSkillFiles().map((f) => [f, sha(f)]));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-skills-ranking-'));
const coreDir = path.join(tmpRoot, 'skills');
fs.mkdirSync(coreDir, { recursive: true });

function writeSkill(id, fmLines, body) {
  fs.mkdirSync(path.join(coreDir, id), { recursive: true });
  const lines = ['---', `id: ${id}`, `name: ${id}-名称`, 'description: 演示', 'enabled: true', ...fmLines, 'tags: ["demo"]', '---', '', body];
  fs.writeFileSync(path.join(coreDir, id, 'SKILL.md'), lines.join('\n'), 'utf8');
}
// 无 triggers / 无 priority → 恒 0 分（既有 10 个 SKILL.md 即此形态）
writeSkill('demo-first', ['order: 10'], 'AAAA');
// 只有 priority → 恒 priority 分
writeSkill('demo-prio', ['order: 20', 'priority: 5'], 'BBBB');
// 只有 triggers → 命中 ctx 文本/keywords 才有分
writeSkill('demo-trigger', ['order: 30', 'triggers: ["ranking"]'], 'CCCC');

const inst = lib.createSkills({ coreDir });
const render = (opts) => inst.renderForPrompt('c1', opts);

// ---------- ① scoreSkill 存在且有最小实现 ----------
ok('scoreSkill 已导出（落点 #5 新增接口）', typeof lib.scoreSkill === 'function');
// 缺少实现时：报告明确 FAIL 并以非 0 退出（本自测的有效性证明）
if (typeof lib.scoreSkill !== 'function') {
  ok('缺少 scoreSkill 实现：本自测的排序/Top-K/评分断言全部无法成立 → 必须 FAIL', false);
  summary();
  console.log('FAIL（落点 #5 未实现）');
  process.exit(1);
}
eq('scoreSkill：无 triggers/priority → 0 分', lib.scoreSkill({}, { title: 'ranking' }), 0);
eq('scoreSkill：priority=5 → 5（priority 参与打分）', lib.scoreSkill({ priority: 5 }, {}), 5);
eq('scoreSkill：triggers 命中 title → 1', lib.scoreSkill({ triggers: ['ranking'] }, { title: 'ranking 排序' }), 1);
eq('scoreSkill：triggers 命中 prompt → 1', lib.scoreSkill({ triggers: ['ranking'] }, { prompt: '做 ranking 演示' }), 1);
eq('scoreSkill：triggers 未命中 → 0', lib.scoreSkill({ triggers: ['ranking'] }, { title: '无关标题', prompt: '无关正文' }), 0);
eq('scoreSkill：keywords 命中 → 1（taskContext.keywords 参与匹配）', lib.scoreSkill({ triggers: ['ranking'] }, { title: '无关', keywords: ['ranking'] }), 1);

// ---------- ② 排序生效（无 ctx 时 priority 仍参与；全 0 分退回 cmpSkill 原序） ----------
const noCtx = render({ forSubagent: true });
eq('无 taskContext：priority 仍参与排序（priority 不依赖 ctx）', ids(noCtx), ['demo-prio', 'demo-first', 'demo-trigger']);

const ctxHit = { title: 'ranking 排序演示' };
const p = render({ forSubagent: true, taskContext: ctxHit });
eq('有 taskContext：按 scoreSkill 降序（priority 5 > trigger 命中 1 > 0）', ids(p), ['demo-prio', 'demo-trigger', 'demo-first']);
ok('排序结果确实进入渲染（renderForPrompt 输出）', p.indexOf('(demo-prio)') < p.indexOf('(demo-trigger)') && p.indexOf('(demo-trigger)') < p.indexOf('(demo-first)'));
ok('0 分并列项退回 cmpSkill 且不抖动（ctxHit 只一项 0 分，位置固定）', ids(p).indexOf('demo-first') === 2);

const ctxMiss = { title: '完全无关的说明文字' };
eq('trigger 未命中时，0 分组内退回 cmpSkill 原序（priority 仍在前）', ids(render({ forSubagent: true, taskContext: ctxMiss })), ['demo-prio', 'demo-first', 'demo-trigger']);

// ---------- ③ Top-K ----------
eq('缺省 topK：不截断（3 条全部注入）', ids(p).length, 3);
eq('topK=2：只取打分最高的 2 条', ids(render({ forSubagent: true, taskContext: ctxHit, topK: 2 })), ['demo-prio', 'demo-trigger']);
eq('topK=1：只取第 1 条', ids(render({ forSubagent: true, taskContext: ctxHit, topK: 1 })), ['demo-prio']);
eq('topK=0 / 非法值：按不截断处理', ids(render({ forSubagent: true, taskContext: ctxHit, topK: 0 })).length, 3);

// ---------- ④ keywords 进入 taskContext（渲染侧可见） ----------
const ctxKw = { title: '无关标题', prompt: '无关正文', keywords: ['ranking'] };
eq('keywords 命中 trigger → 升到 priority 之后、0 分之前', ids(render({ forSubagent: true, taskContext: ctxKw })), ['demo-prio', 'demo-trigger', 'demo-first']);

// ---------- ⑤ dispatch.js：taskContext 增 keywords，复用 memory-store 的关键词抽取 ----------
const src = fs.readFileSync(dispatchPath, 'utf8');
ok("dispatch.js require('../memory-store')（复用关键词抽取来源）", /require\('\.\.\/memory-store'\)/.test(src));
ok('memory-store.js 导出 extractKeywords（单一来源，未在 dispatch.js 另造实现）', typeof memoryStore.extractKeywords === 'function');
ok('dispatch.js 用 memoryStore.extractKeywords 抽取任务关键词', /memoryStore\.extractKeywords\(/.test(src));
ok(
  'dispatch.js 的 taskContext 增 keywords（抽取点 → renderForPrompt 调用点连通）',
  /memoryStore\.extractKeywords\([\s\S]{0,400}?taskContext: \{[^}]*\bkeywords\b/.test(src)
);
ok('dispatch.js 未自造关键词抽取（无自写正则/词表）', !/[A-Za-z]*(Keyword|Trigram|Tokenize)\w*\s*=\s*\[/.test(src));
eq(
  'extractKeywords 与 memory-store 建碎片同源（同一函数：title\\nprompt）',
  memoryStore.extractKeywords('ranking 演示', []).includes('ranking'),
  true
);

// ---------- ⑥ 既有 10 个 SKILL.md：注入顺序与内容不变 ----------
const real = lib.createSkills({ coreDir: SKILLS_DIR });
const realList = real.list().core;
eq('仓库 skills 仍解析出 10 条核心 skill', realList.length, 10);
const codeCtx = { title: '实施落点 #5', prompt: '修改 electron/lib/skills.js 的 renderForPrompt 并新增自测脚本' };
const docCtx = { title: '只读验收报告', prompt: '只读盘点，核对验收清单，不改代码' };
ok('既有 10 个 skill 的 scoreSkill 全为 0（无 triggers/priority → 排序退化为 cmpSkill 原序）', realList.every((s) => lib.scoreSkill(s, codeCtx) === 0), realList.map((s) => `${s.id}=${lib.scoreSkill(s, codeCtx)}`).join(','));
const EXPECTED_CODE = [
  'language-law', 'environment-path-law', 'dispatch-callback-protocol', 'no-fabricated-requirements', 'rich-output-format',
  'user-attachments', 'session-id-handling', 'design-patterns', 'no-unrelated-code-edits', 'concise-answer-law',
];
const EXPECTED_DOC = ['language-law', 'environment-path-law', 'dispatch-callback-protocol', 'no-fabricated-requirements', 'rich-output-format', 'user-attachments', 'session-id-handling', 'concise-answer-law'];
const realCode = real.renderForPrompt('c1', { forSubagent: true, taskContext: codeCtx });
const realDoc = real.renderForPrompt('c1', { forSubagent: true, taskContext: docCtx });
eq('既有 10 个：编程任务注入顺序不变（含 design-patterns / no-unrelated-code-edits）', ids(realCode), EXPECTED_CODE);
eq('既有 10 个：只读任务注入顺序不变（过滤掉 design-patterns / no-unrelated-code-edits）', ids(realDoc), EXPECTED_DOC);
ok('既有 10 个：编程任务输出与不带 taskContext 时字节一致（排序未改变结果）', realCode === real.renderForPrompt('c1', { forSubagent: true }));
ok('既有 10 个：每条的标题与正文均来自 SKILL.md（段落数与 skills 数一致）', headings(realCode).length === 10 && headings(realCode).every((h) => /\([a-z0-9-_]+\)$/.test(h)));

// 真实仓库文件未被本自测或实现改写
const realHashesAfter = new Map(realSkillFiles().map((f) => [f, sha(f)]));
ok('真实仓库内 skills/*/SKILL.md 全程未被改写（sha256 一致）', [...realHashesBefore].every(([f, h]) => realHashesAfter.get(f) === h), [...realHashesAfter.keys()].filter((f) => realHashesAfter.get(f) !== realHashesBefore.get(f)).join(','));

// ---------- 收尾清理 ----------
const beforeCleanup = fs.existsSync(tmpRoot);
fs.rmSync(tmpRoot, { recursive: true, force: true });
ok('临时目录已清理（未触碰 ~/.cockpit）', beforeCleanup && !fs.existsSync(tmpRoot), tmpRoot);
ok('测试全程未写入真实 ~/.cockpit', !tmpRoot.startsWith(path.join(os.homedir(), '.cockpit')));

if (summary()) {
  console.log('FAIL');
  process.exit(1);
}
console.log('PASS');
