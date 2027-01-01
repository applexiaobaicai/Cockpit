'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实数据、不改写仓库内任何 SKILL.md）：
// skills front-matter 可扩展字段白名单（落点 #2）：解析 → 序列化 round-trip 不丢字段 + 既有 10 个 SKILL.md 语义等价。
// 用法：node scripts/selftest-skills-frontmatter.js
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SKILLS_DIR = path.join(ROOT, 'skills');
const lib = require(path.join(ROOT, 'electron/lib/skills.js'));

const { ok, eq, summary } = require('./_harness');

// 扩展字段（落点 #2 白名单；scope 按盘点报告 §3② 建议改名 appliesToTask，避免与运行时 scope(core|private) 冲突）
const EXT_KEYS = ['version', 'source', 'appliesToTask', 'priority', 'triggers', 'promotedFrom'];
const ALL_KEYS = ['id', 'name', 'description', 'enabled', 'order', 'tags', 'appliesTo', 'content', ...EXT_KEYS];

function pick(skill) {
  const out = {};
  for (const k of ALL_KEYS) if (shell(skill, k) !== undefined) out[k] = shell(skill, k);
  return out;
}
function shell(skill, k) {
  return skill && skill[k] !== undefined ? skill[k] : undefined;
}
function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
const realSkillFiles = () => fs.readdirSync(SKILLS_DIR).filter((d) => fs.existsSync(path.join(SKILLS_DIR, d, 'SKILL.md'))).map((d) => path.join(SKILLS_DIR, d, 'SKILL.md'));
const realHashesBefore = new Map(realSkillFiles().map((f) => [f, sha(f)]));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-skills-fm-'));
const coreDir = path.join(tmpRoot, 'skills');
fs.mkdirSync(coreDir, { recursive: true });

function writeSkill(dir, id, text) {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'SKILL.md'), text, 'utf8');
}
const readSkill = (dir, id) => fs.readFileSync(path.join(dir, id, 'SKILL.md'), 'utf8');
const listOne = (dir, id) => {
  const r = lib.createSkills({ coreDir: dir }).list();
  return { skill: r.core.find((s) => s.id === id), warn: r.warn };
};

// ---------- ① 扩展字段 round-trip（解析 → 序列化）不丢 ----------
const rawExt = [
  '---',
  'id: demo-ext',
  'name: 扩展字段演示',
  'description: 演示',
  'enabled: true',
  'order: 42',
  'tags: ["core"]',
  'appliesTo: code,design',
  'version: 3',
  'source: self-evolution',
  'appliesToTask: subagent',
  'priority: 100',
  'triggers: ["技能库", "front-matter"]',
  'promotedFrom: lib:kn_1730000000_abcd',
  '---',
  '',
  '正文内容',
].join('\n');
writeSkill(coreDir, 'demo-ext', rawExt);

const p1 = listOne(coreDir, 'demo-ext');
ok('解析：6 个扩展字段全部读到', EXT_KEYS.every((k) => p1.skill && p1.skill[k] !== undefined), JSON.stringify(pick(p1.skill)));
eq('解析：version=3（数字）', p1.skill.version, 3);
eq('解析：priority=100（数字）', p1.skill.priority, 100);
eq('解析：source/appliesToTask/promotedFrom', [p1.skill.source, p1.skill.appliesToTask, p1.skill.promotedFrom], ['self-evolution', 'subagent', 'lib:kn_1730000000_abcd']);
eq('解析：triggers 行内数组', p1.skill.triggers, ['技能库', 'front-matter']);
ok('解析：扩展字段不产生 warn', p1.warn.length === 0, p1.warn.join(';'));
ok('解析：既有字段未被扩展字段影响', p1.skill.appliesTo === 'code,design' && p1.skill.order === 42 && p1.skill.tags.join(',') === 'core');

// 模拟 SkillsCenter 表单保存：payload 完全不带扩展字段（与 UI 实际发出的一致）→ 应从磁盘旧文件继承
const inst = lib.createSkills({ coreDir });
inst.save({ scope: 'core', id: 'demo-ext', name: '扩展字段演示', description: '演示', enabled: true, order: 42, tags: ['core'], content: '正文内容' });
const diskAfterUiSave = readSkill(coreDir, 'demo-ext');
const p2 = listOne(coreDir, 'demo-ext').skill;
eq('round-trip①：表单保存（不带扩展字段）后 6 字段全保留', EXT_KEYS.map((k) => p2[k]), EXT_KEYS.map((k) => p1.skill[k]));
ok('round-trip①：磁盘上写回了 6 个扩展字段行', EXT_KEYS.every((k) => new RegExp(`^${k}: `, 'm').test(diskAfterUiSave)), diskAfterUiSave.split('\n').slice(0, 14).join(' | '));
ok('round-trip①：appliesTo 同样保留（既有行为未变）', /^appliesTo: code,design$/m.test(diskAfterUiSave));

// toggle 不丢扩展字段
inst.toggle('core', undefined, 'demo-ext', false);
const p3 = listOne(coreDir, 'demo-ext').skill;
ok('round-trip①：toggle 后扩展字段全保留 + enabled=false', EXT_KEYS.every((k) => JSON.stringify(p3[k]) === JSON.stringify(p1.skill[k])) && p3.enabled === false, JSON.stringify(pick(p3)));

// 改名保存不丢扩展字段（继承旧文件）
inst.save({ scope: 'core', id: 'demo-ext-renamed', oldId: 'demo-ext', name: '扩展字段演示', description: '演示', enabled: true, order: 42, tags: ['core'], content: '正文内容' });
const p4 = listOne(coreDir, 'demo-ext-renamed').skill;
eq('round-trip①：改名保存后 6 字段全保留', EXT_KEYS.map((k) => p4 && p4[k]), EXT_KEYS.map((k) => p1.skill[k]));

// 显式传值覆盖 & 显式传空清除
inst.save({ scope: 'core', id: 'demo-ext-renamed', name: '扩展字段演示', description: '演示', enabled: true, order: 42, tags: ['core'], version: 4, priority: 7, source: '', triggers: [], promotedFrom: '', appliesToTask: '', content: '正文内容' });
const p5 = listOne(coreDir, 'demo-ext-renamed').skill;
eq('round-trip①：显式覆盖 version/priority 生效', [p5.version, p5.priority], [4, 7]);
ok('round-trip①：显式传空可清除（source/triggers/promotedFrom/appliesToTask 不写出）', p5.source === undefined && p5.triggers === undefined && p5.promotedFrom === undefined && p5.appliesToTask === undefined, JSON.stringify(pick(p5)));
const diskCleared = readSkill(coreDir, 'demo-ext-renamed');
ok('round-trip①：清除后磁盘无残留行', !/^(source|triggers|promotedFrom|appliesToTask):/m.test(diskCleared), diskCleared.split('\n').slice(0, 12).join(' | '));

// triggers 支持块状列表（与 tags 同惯例）
writeSkill(coreDir, 'demo-block', ['---', 'id: demo-block', 'name: 块状', 'description: d', 'enabled: true', 'order: 1', 'tags:', '  - core', 'triggers:', '  - 甲', '  - 乙', '---', '', '正文'].join('\n'));
const pb = listOne(coreDir, 'demo-block');
eq('round-trip①：triggers 块状列表可解析', pb.skill.triggers, ['甲', '乙']);
const inst2 = lib.createSkills({ coreDir });
inst2.save({ scope: 'core', id: 'demo-block', name: '块状', description: 'd', enabled: true, order: 1, tags: ['core'], content: '正文' });
eq('round-trip①：triggers 块状列表保存后保留', (listOne(coreDir, 'demo-block').skill || {}).triggers, ['甲', '乙']);

// ---------- ② 未知字段行为：忽略且不写出、不吞正文、不报错 ----------
writeSkill(coreDir, 'demo-unknown', ['---', 'id: demo-unknown', 'name: 未知字段', 'description: d', 'enabled: true', 'order: 3', 'tags: ["core"]', 'foo: bar', 'mystery: [1, 2, 3]', '---', '', '正文'].join('\n'));
const pu = listOne(coreDir, 'demo-unknown');
ok('未知字段②：仍能正常解析（不报错、不丢弃该 skill）', !!pu.skill && pu.skill.name === '未知字段', String(pu.warn.join(';')));
ok('未知字段②：不在解析结果里暴露未知键（foo/mystery 均不存在）', pu.skill.foo === undefined && pu.skill.mystery === undefined, Object.keys(pu.skill).join(','));
ok('未知字段②：未知字段不产生 warn（行为=静默忽略）', pu.warn.length === 0, pu.warn.join(';'));
lib.createSkills({ coreDir }).save({ scope: 'core', id: 'demo-unknown', name: '未知字段', description: 'd', enabled: true, order: 3, tags: ['core'], content: '正文' });
const diskUnknown = readSkill(coreDir, 'demo-unknown');
ok('未知字段②：序列化时不写出未知字段（明确行为：丢弃）', !/^(foo|mystery):/m.test(diskUnknown), diskUnknown.split('\n').slice(0, 12).join(' | '));
ok('未知字段②：正文与已知字段不受影响', /^name: 未知字段$/m.test(diskUnknown) && diskUnknown.trim().endsWith('正文'));

// 非法数值：忽略并记 warn（与既有 order/enabled 容错风格一致）
writeSkill(coreDir, 'demo-badnum', ['---', 'id: demo-badnum', 'name: 非法值', 'description: d', 'enabled: true', 'order: 1', 'tags: ["core"]', 'version: abc', 'priority: x1', '---', '', '正文'].join('\n'));
const pbad = listOne(coreDir, 'demo-badnum');
ok('非法值②：version/priority 非法 → 不产出键', pbad.skill.version === undefined && pbad.skill.priority === undefined, JSON.stringify(pick(pbad.skill)));
ok('非法值②：各记一条 warn', pbad.warn.filter((w) => /version 值非法|priority 值非法/.test(w)).length === 2, pbad.warn.join(';'));

// ---------- ③ 既有 10 个 skills/*/SKILL.md：解析 → 序列化 逐字段等价（在临时副本上做，不动仓库文件） ----------
const realDirs = fs.readdirSync(SKILLS_DIR).filter((d) => fs.existsSync(path.join(SKILLS_DIR, d, 'SKILL.md')));
ok('既有 skills 目录共 10 个', realDirs.length === 10, String(realDirs.length));
const copyDir = path.join(tmpRoot, 'real-copy');
fs.mkdirSync(copyDir, { recursive: true });
for (const d of realDirs) {
  fs.mkdirSync(path.join(copyDir, d), { recursive: true });
  fs.copyFileSync(path.join(SKILLS_DIR, d, 'SKILL.md'), path.join(copyDir, d, 'SKILL.md'));
}
const instReal = lib.createSkills({ coreDir: copyDir });
const listedReal = instReal.list();
ok('既有 10 个：解析全部成功且无 warn', listedReal.core.length === 10 && listedReal.warn.length === 0, `core=${listedReal.core.length} warn=${listedReal.warn.join(';')}`);
const beforeReal = new Map(listedReal.core.map((s) => [s.id, pick(s)]));
ok('既有 10 个：解析结果均不含任何扩展字段键', listedReal.core.every((s) => EXT_KEYS.every((k) => s[k] === undefined)), JSON.stringify(listedReal.core.filter((s) => EXT_KEYS.some((k) => s[k] !== undefined)).map((s) => s.id)));

// 逐个用「SkillsCenter 表单 payload」（不带 appliesTo / 扩展字段）保存 → 序列化后再解析 → 逐字段等价
for (const s of listedReal.core) {
  instReal.save({ scope: 'core', id: s.id, name: s.name, description: s.description, enabled: s.enabled, order: s.order, tags: s.tags, content: s.content });
}
const afterList = lib.createSkills({ coreDir: copyDir }).list();
const afterReal = new Map(afterList.core.map((s) => [s.id, pick(s)]));
let fieldDiffs = [];
for (const [id, before] of beforeReal) {
  const after = afterReal.get(id) || {};
  for (const k of ALL_KEYS) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) fieldDiffs.push(`${id}.${k}: ${JSON.stringify(before[k])} → ${JSON.stringify(after[k])}`);
  }
}
ok('既有 10 个：解析→序列化→再解析，逐字段等价（0 差异）', fieldDiffs.length === 0, fieldDiffs.slice(0, 6).join(' | '));

let byteDiffs = [];
for (const d of realDirs) {
  const orig = fs.readFileSync(path.join(SKILLS_DIR, d, 'SKILL.md'), 'utf8');
  const after = fs.readFileSync(path.join(copyDir, d, 'SKILL.md'), 'utf8');
  // 既有行为：parseSkill 去正文尾部空白、serializeSkill 不在末尾补换行 → 仅尾部换行差异（与扩展字段无关）
  if (orig.replace(/\s+$/, '') !== after.replace(/\s+$/, '')) byteDiffs.push(d);
}
ok('既有 10 个：序列化后与原文件除尾部换行外字节一致（既有 trim 行为所致）', byteDiffs.length === 0, byteDiffs.join(','));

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
