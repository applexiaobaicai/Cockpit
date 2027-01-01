'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实数据）：
// 核心铁律 skill 按任务类型注入（appliesTo）+ 任务类型分类器 + Skills 中心保存回写不丢字段。
// 用法：node scripts/selftest-skills-scope.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SKILLS_DIR = path.join(ROOT, 'skills');
const lib = require(path.join(ROOT, 'electron/lib/skills.js'));

const { ok, eq, summary } = require('./_harness');

// 8 条对所有任务全量注入的核心铁律 + 1 条受限的 design-patterns
const ALWAYS_SKILLS = [
  'language-law',
  'environment-path-law',
  'dispatch-callback-protocol',
  'no-fabricated-requirements',
  'rich-output-format',
  'user-attachments',
  'session-id-handling',
  'concise-answer-law',
];
const DESIGN_HEADING = '### skill: 设计模式铁律 (design-patterns)';

// ---------- 0. 仓库真实 skill 数据：design-patterns/no-unrelated-code-edits 带 appliesTo，其余 8 条为 all ----------
const real = lib.createSkills({ coreDir: SKILLS_DIR });
const listed = real.list();
const byId = new Map(listed.core.map((s) => [s.id, s]));
ok('仓库 skills 解析出 10 条核心 skill', listed.core.length === 10, `got=${listed.core.length} warn=${listed.warn.join(';')}`);
ok('design-patterns appliesTo === code,design', byId.get('design-patterns') && byId.get('design-patterns').appliesTo === 'code,design', String(byId.get('design-patterns') && byId.get('design-patterns').appliesTo));
ok('其余 8 条 appliesTo 均为 all', ALWAYS_SKILLS.every((id) => byId.get(id) && byId.get(id).appliesTo === 'all'));
ok('no-unrelated-code-edits 存在且 appliesTo === code', byId.has('no-unrelated-code-edits') && byId.get('no-unrelated-code-edits').appliesTo === 'code', String(byId.get('no-unrelated-code-edits') && byId.get('no-unrelated-code-edits').appliesTo));

function prompt(opts) {
  return real.renderForPrompt('cond_test', opts);
}
function hasAll7(text) {
  return ALWAYS_SKILLS.every((id) => text.includes(`(${id})`));
}

// ---------- 1. 分类器（纯函数） ----------
const cls = (title, p) => lib.classifyTaskType({ title, prompt: p || '', project: '/tmp/x', tool: 'opencode' });
eq('分类：实现/修复/接口 → code 正信号', cls('实现记忆索引', '请实现 queryIndex 接口并修复报错，补充单测').types, ['code']);
eq('分类：只读盘点/文档整理 → 负信号（空）', cls('只读盘点：文档整理', '只读核对，输出报告与总结，不修改代码').types, []);
eq('分类：不确定表述 → 保守默认 code+design', cls('处理一下这个', '看看这个事项').reason, 'default-uncertain');
eq('分类：显式覆盖（正）【任务类型：编程】压过负信号', cls('【任务类型：编程】日常事项整理', '只读盘点并输出报告').types, ['code']);
eq('分类：显式覆盖（负）【任务类型：文档】压过正信号', cls('【任务类型：文档】', '实现接口并修复报错').types, []);
eq('分类：显式覆盖英文 Task-Type: design', cls('x', 'Task-Type: design\n整理一下').types, ['design']);
eq('分类：设计动作 → design', cls('重构模块拆分', '做架构设计与数据结构设计').types.includes('design'), true);
eq('分类：大小写不敏感（BUG/Fix API）', cls('FIX BUG', '修复 API 调用').types, ['code']);
ok('分类：只看前 3000 字符（尾部关键词不生效）', lib.classifyTaskType({ title: '只读盘点', prompt: '整理报告' + 'x'.repeat(4000) + ' 实现' }).types.length === 0);
eq('skillMatchesTask：all 恒 true', lib.skillMatchesTask('all', { title: '只读盘点' }), true);
eq('skillMatchesTask：code,design 对负信号 false', lib.skillMatchesTask('code,design', { title: '只读盘点', prompt: '文档整理' }), false);
eq('skillMatchesTask：code,design 对不确定 true（保守）', lib.skillMatchesTask('code,design', { title: '看看', prompt: '处理下' }), true);
eq('skillMatchesTask：code 集合不匹配 design-only 任务', lib.skillMatchesTask('code', { title: '只做界面设计', prompt: '页面设计评审' }), false);

// ---------- 2. renderForPrompt：下级任务按 taskContext 过滤 ----------
const codeCtx = { title: '实现记忆索引缓存', prompt: '请实现 queryIndex 接口并修复报错，补 selftest', project: ROOT, tool: 'opencode' };
const docCtx = { title: '只读盘点：文档整理', prompt: '只读盘点，输出报告与总结，文档整理归档，不修改文件', project: ROOT, tool: 'opencode' };
const unsureCtx = { title: '处理一下这个', prompt: '看看这个事项', project: ROOT, tool: 'opencode' };

const pCode = prompt({ forSubagent: true, taskContext: codeCtx });
const pDoc = prompt({ forSubagent: true, taskContext: docCtx });
const pUnsure = prompt({ forSubagent: true, taskContext: unsureCtx });

ok('编程任务 → 注入 design-patterns 标题段', pCode.includes(DESIGN_HEADING));
ok('编程任务 → design-patterns 正文在', pCode.includes('设计模式铁律') && pCode.includes('硬规则 1'));
ok('编程任务 → 其余 8 条仍在', hasAll7(pCode));
ok('文档/只读任务 → 不含 design-patterns 段', !pDoc.includes(DESIGN_HEADING) && !pDoc.includes('(design-patterns)'), 'len=' + pDoc.length);
ok('文档/只读任务 → 不含 design-patterns 精确串与设计模式铁律', !pDoc.includes('design-patterns') && !pDoc.includes('设计模式铁律'));
ok('文档/只读任务 → 其余 8 条仍在', hasAll7(pDoc));
ok('不确定任务 → 默认仍注入 design-patterns', pUnsure.includes(DESIGN_HEADING));

const pExplicitPos = prompt({ forSubagent: true, taskContext: { title: '【任务类型：编程】日常事项整理', prompt: '只读盘点并输出报告' } });
const pExplicitNeg = prompt({ forSubagent: true, taskContext: { title: '【任务类型：文档】', prompt: '实现接口并修复报错' } });
ok('显式覆盖（正）→ 负信号也注入 design-patterns', pExplicitPos.includes(DESIGN_HEADING));
ok('显式覆盖（负）→ 正信号也不注入 design-patterns', !pExplicitNeg.includes('design-patterns') && hasAll7(pExplicitNeg));

// 非 forSubagent（工作自身 brief）与不带 taskContext：保持现状全量注入
const pBrief = prompt({ forSubagent: false, taskContext: docCtx });
const pNoCtx = prompt({ forSubagent: true });
ok('非 forSubagent（工作自身 brief）+ 文档 ctx → 仍含 design-patterns（未改行为）', pBrief.includes(DESIGN_HEADING) && hasAll7(pBrief));
ok('forSubagent 但无 taskContext → 仍含 design-patterns（未改行为）', pNoCtx.includes(DESIGN_HEADING) && hasAll7(pNoCtx));

// orchestrator 接线检查（源码级，避免启动 Electron）
// W12 收尾（决策 1 = A）：dispatch 已外迁到 electron/lib/orchestrator/dispatch.js —— 源码断言改扫该文件（正则不变）
const orchSrc = fs.readFileSync(path.join(ROOT, 'electron/lib/orchestrator/dispatch.js'), 'utf8');
ok('orchestrator 下级任务注入处传 taskContext', /forSubagent:\s*true,[\s\S]{0,200}taskContext:\s*\{\s*title:\s*run\.title,\s*prompt:\s*run\.prompt,\s*project:\s*run\.project/.test(orchSrc));
ok('落点 #6：dispatch 注入处把 conductorDir 放进 taskContext', /taskContext:\s*\{[^}]*\bconductorDir\b[^}]*\}/.test(orchSrc) && /taskContext:\s*\{[^}]*conductorDir:\s*this\.conductorDir\(cid\)/.test(orchSrc));

// ---------- 3. parseSkill / serializeSkill / save / toggle 往返保留 appliesTo ----------
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-skills-scope-'));
const coreDir = path.join(tmpRoot, 'skills');
fs.mkdirSync(coreDir, { recursive: true });

const rawSkill = ['---', 'id: demo-scoped', 'name: 演示', 'description: 演示 thinks', 'enabled: true', 'order: 5', 'tags: ["core"]', 'appliesTo: code, design', '---', '', '正文内容'].join('\n');
const parsed = lib.createSkills ? require(path.join(ROOT, 'electron/lib/skills.js')) : null;
// parseSkill 未单独导出 → 用 createSkills.list 验证解析；serializeSkill 通过 save 后读盘验证
const inst = lib.createSkills({ coreDir });
fs.mkdirSync(path.join(coreDir, 'demo-scoped'), { recursive: true });
fs.writeFileSync(path.join(coreDir, 'demo-scoped', 'SKILL.md'), rawSkill, 'utf8');
const l1 = inst.list().core.find((s) => s.id === 'demo-scoped');
ok('parseSkill 读到 appliesTo 并归一化为 code,design', l1 && l1.appliesTo === 'code,design', String(l1 && l1.appliesTo));

// 模拟 Skills 中心表单保存（payload 不带 appliesTo）→ 应从磁盘旧文件继承
inst.save({ scope: 'core', id: 'demo-scoped', name: '演示改名', description: 'd2', enabled: true, order: 6, tags: ['core'], content: '新正文' });
const diskAfterUiSave = fs.readFileSync(path.join(coreDir, 'demo-scoped', 'SKILL.md'), 'utf8');
ok('Skills 中心保存（不带 appliesTo）后磁盘仍有 appliesTo: code,design', /^appliesTo: code,design$/m.test(diskAfterUiSave), diskAfterUiSave.split('\n').slice(0, 10).join(' | '));
ok('保存后回读 appliesTo 仍在', (inst.list().core.find((s) => s.id === 'demo-scoped') || {}).appliesTo === 'code,design');
ok('保存后正文与其它字段正常写入', diskAfterUiSave.includes('新正文') && diskAfterUiSave.includes('name: 演示改名'));

// 显式改 appliesTo → 写盘并回读
inst.save({ scope: 'core', id: 'demo-scoped', name: '演示改名', description: 'd2', enabled: true, order: 6, tags: ['core'], appliesTo: 'code', content: '新正文' });
ok('显式保存 appliesTo: code 生效', (inst.list().core.find((s) => s.id === 'demo-scoped') || {}).appliesTo === 'code');

// toggle 不丢 appliesTo
inst.toggle('core', undefined, 'demo-scoped', false);
const afterToggle = fs.readFileSync(path.join(coreDir, 'demo-scoped', 'SKILL.md'), 'utf8');
ok('toggle 后 appliesTo 仍保留', /^appliesTo: code$/m.test(afterToggle) && /^enabled: false$/m.test(afterToggle));

// 改名保存保留 appliesTo
inst.save({ scope: 'core', id: 'demo-renamed', oldId: 'demo-scoped', name: '演示改名', description: 'd2', enabled: true, order: 6, tags: ['core'], content: '新正文' });
ok('改名保存后 appliesTo 仍保留（继承旧文件）', (inst.list().core.find((s) => s.id === 'demo-renamed') || {}).appliesTo === 'code');

// 显式 all → 不写 appliesTo 行，回读为 all
inst.save({ scope: 'core', id: 'demo-renamed', name: '演示改名', description: 'd2', enabled: true, order: 6, tags: ['core'], appliesTo: 'all', content: '新正文' });
const afterAll = fs.readFileSync(path.join(coreDir, 'demo-renamed', 'SKILL.md'), 'utf8');
ok('显式 all 写盘不输出 appliesTo 行', !/^appliesTo:/m.test(afterAll));
ok('显式 all 回读为 all', (inst.list().core.find((s) => s.id === 'demo-renamed') || {}).appliesTo === 'all');

// 受限 skill 在 renderForPrompt 中的过滤（用临时 core，不依赖真实数据）
const scoped = lib.createSkills({ coreDir });
const pScopedDoc = scoped.renderForPrompt('c1', { forSubagent: true, taskContext: docCtx });
const pScopedCode = scoped.renderForPrompt('c1', { forSubagent: true, taskContext: codeCtx });
ok('临时 core（appliesTo all）文档任务也注入 → 与 skill 文件内容一致', pScopedDoc.includes('(demo-renamed)') && pScopedCode.includes('(demo-renamed)'));

// ---------- 4. 登记表（落点 #6）：只影响任务类型判定，缺/坏/空一律回退内置（与现状逐字节一致） ----------
const tt = require(path.join(ROOT, 'electron/lib/task-types.js'));
const regDir = path.join(tmpRoot, 'registry');
const regCode = { title: '实现记忆索引', prompt: '请实现 queryIndex 接口并修复报错，补充单测' };
const regDoc = { title: '只读盘点：文档整理', prompt: '只读核对，输出报告与总结，不修改代码' };

// 无登记表：既有结果逐字节一致（10 条分类断言见上；此处再钉死 reason 与 JSON 全等）
const noRegCode = lib.classifyTaskType({ ...regCode, conductorDir: regDir });
const noRegDoc = lib.classifyTaskType({ ...regDoc, conductorDir: regDir });
eq('登记表：缺失时编程任务 JSON 与无 conductorDir 逐字节一致', noRegCode, lib.classifyTaskType(regCode));
eq('登记表：缺失时文档任务 JSON 与无 conductorDir 逐字节一致', noRegDoc, lib.classifyTaskType(regDoc));

// 写入登记表 zh:["盘点"] → {types:[]}（登记类型 none，属 code/design/all/none 子集）
tt.writeTaskTypes(regDir, { schema: 1, types: { none: { label: '非编程', zh: ['盘点'], en: [] } }, seen: {} });
const regDocHit = lib.classifyTaskType({ ...regDoc, conductorDir: regDir });
eq('登记表：zh:["盘点"] 命中 → {types:[], reason:registry}', regDocHit, { types: [], reason: 'registry' });
ok('登记表命中后 skillMatchesTask(code,design) 仍 false（appliesTo 语义不变）', lib.skillMatchesTask('code,design', { ...regDoc, conductorDir: regDir }) === false);
ok('登记表未命中（编程任务）→ 结果不变', JSON.stringify(lib.classifyTaskType({ ...regCode, conductorDir: regDir })) === JSON.stringify(lib.classifyTaskType(regCode)));

// 登记表损坏：仍回退内置
fs.writeFileSync(path.join(regDir, 'task-types.json'), '{ not json', 'utf8');
eq('登记表损坏：文档任务回退内置 negative（逐字节一致）', lib.classifyTaskType({ ...regDoc, conductorDir: regDir }), lib.classifyTaskType(regDoc));

// 登记表含子集外类型（如 ops）→ 整体回退内置规则（语义安全 b）
tt.writeTaskTypes(regDir, { schema: 1, types: { ops: { zh: ['盘点'] } }, seen: {} });
eq('登记表含子集外类型 ops：即使命中词也回退内置（逐字节一致）', lib.classifyTaskType({ ...regDoc, conductorDir: regDir }), lib.classifyTaskType(regDoc));

// conductorDir 为空/非字符串 → 等价现状
eq('conductorDir 为空 → 逐字节一致', lib.classifyTaskType({ ...regDoc, conductorDir: '' }), lib.classifyTaskType(regDoc));

// renderForPrompt 端到端：登记表命中不影响 appliesTo 过滤（design-patterns 仍被过滤掉）
const pRegDoc = real.renderForPrompt('cond_test', { forSubagent: true, taskContext: { ...regDoc, conductorDir: regDir } });
ok('登记表命中：design-patterns 仍不注入（与文档任务一致）', !pRegDoc.includes(DESIGN_HEADING) && hasAll7(pRegDoc));
ok('登记表文件落在 tmpdir（断言仓库内无 task-types.json）', !fs.existsSync(path.join(ROOT, 'task-types.json')));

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
