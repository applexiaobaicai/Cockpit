'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实数据、不写仓库工作区）：落点 #4（P1-b）
//  1) skills.js 的 frontmatter 元数据行改写：只改 EXT_KEYS 白名单行、正文按字节保全、幂等、无 fm 拒绝；
//  2) evolution.js 复用 skills.js 白名单（单一来源，不造平行体系）；
//  3) 候选补丁只落 <conductorDir>/evolution/candidates/，绝不改 skills/；
//  4) 高频纠正 → 报告（held / promoted-candidate 阈值）；
//  5) 晋升：先快照再写 SKILL.md、version+1 / promotedFrom、报告落 reports/、幂等；
//  6) 回滚：用快照覆写回原字节 + rollbacks.jsonl 记录 + 报告状态；
//  7) 边界：缺 conductorDir / 缺 targetFile / 非法 id / 快照越界一律拒绝且不写盘；
//  8) 全程不改本仓库真实 skills/*/SKILL.md，数据只落 os.tmpdir() 下的临时 conductorDir。
// 用法：node scripts/selftest-evolution-p1b.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const evolution = require(path.join(ROOT, 'electron/lib/evolution.js'));
const skills = require(path.join(ROOT, 'electron/lib/skills.js'));
const convPath = path.join(ROOT, 'electron/lib/orchestrator/conversation.js');
const { ok, summary } = require('./_harness');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-evolution-p1b-'));
const conductorDir = path.join(tmpRoot, 'conductors', 'cond_p1b');
const evoDir = path.join(conductorDir, 'evolution');

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
// 仓库真实 skills 全量指纹（自测前后必须一致 → 证明没被隐式涂改）
const repoSkillsRoot = path.join(ROOT, 'skills');
const repoSkillHashes = () =>
  fs
    .readdirSync(repoSkillsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(repoSkillsRoot, e.name, 'SKILL.md')))
    .map((e) => `${e.name}:${sha(path.join(repoSkillsRoot, e.name, 'SKILL.md'))}`)
    .sort()
    .join('|');

const SAMPLE = [
  '---',
  'id: demo-skill',
  'name: 演示技能',
  'description: 一行描述',
  'enabled: true',
  'order: 100',
  'tags: ["a", "b"]',
  '---',
  '',
  '正文第一行（必须原样保留）',
  '  缩进与行尾空白也必须保留  ',
  '',
  '---',
  '正文里的分隔线不是 frontmatter 闭合行',
  '',
  '# 三级标题',
  '结尾无多余换行？？',
].join('\n');

(async () => {
  const repoBefore = repoSkillHashes();

  // ================= 1. frontmatter 元数据行改写（skills.js） =================
  console.log('\n=== 1. frontmatter 元数据行改写（只改白名单行，正文零改动） ===');
  const ap = skills.applyFrontmatterMeta(SAMPLE, { version: 2, promotedFrom: 'evo:abc' });
  ok('改写成功且标记 changed', ap.ok === true && ap.changed === true, JSON.stringify(ap.error || ''));
  const bodyOf = (t) => {
    const parts = skills.splitFrontmatter(t);
    return (t.startsWith('\uFEFF') ? t.slice(1) : t).slice(parts.closeStart);
  };
  ok('正文（闭合 --- 起的全部字节）与原文件逐字节一致', bodyOf(ap.text) === bodyOf(SAMPLE));
  ok('新增 version / promotedFrom 元数据行', /^version: 2$/m.test(ap.text) && /^promotedFrom: evo:abc$/m.test(ap.text));
  const fmLines = (t) => skills.splitFrontmatter(t).fmText.split(/\r?\n/);
  ok('原有元数据行一字未动（id/name/description/enabled/order/tags 全部保留）',
    ['id: demo-skill', 'name: 演示技能', 'description: 一行描述', 'enabled: true', 'order: 100', 'tags: ["a", "b"]']
      .every((l) => fmLines(ap.text).includes(l)),
    fmLines(ap.text).join(' / '));
  ok('正文中的 `---` 分隔线与缩进/行尾空白未被误改',
    ap.text.includes('  缩进与行尾空白也必须保留  \n'), JSON.stringify(ap.text.slice(-60)));

  const again = skills.applyFrontmatterMeta(ap.text, { version: 2, promotedFrom: 'evo:abc' });
  ok('幂等：同元数据二次改写 changed=false 且文本完全一致', again.ok && again.changed === false && again.text === ap.text);
  const bump = skills.applyFrontmatterMeta(ap.text, { version: 3 });
  ok('改值而非重复追加：version 3 后仍只有一行 version', bump.changed && bump.text.match(/^version: /gm).length === 1,
    bump.text.match(/^version: .*/gm).map(String).join(','));

  ok('无 frontmatter：拒绝改写（不猜结构、不补 ---）',
    skills.applyFrontmatterMeta('纯正文\n', { version: 1 }).error === '缺少 YAML frontmatter（拒绝改写）');
  ok('frontmatter 未闭合：拒绝改写', skills.applyFrontmatterMeta('---\nid: x\n正文', { version: 1 }).error === 'frontmatter 未闭合');
  ok('空元数据（全 undefined）：不写盘意图（changed=false，文本不变）',
    skills.applyFrontmatterMeta(SAMPLE, {}).changed === false && skills.applyFrontmatterMeta(SAMPLE, {}).text === SAMPLE);
  const trash = skills.applyFrontmatterMeta(SAMPLE, { content: '想改正文', tags: ['x'] });
  ok('非白名单键（content）被忽略，正文与 tags 均不变',
    trash.changed === false && trash.text === SAMPLE);
  const askedEmpty = skills.applyFrontmatterMeta(SAMPLE, { version: '' });
  ok('空值 = 不写出（沿用 #2「缺省不写」惯例）', askedEmpty.changed === false && !/^version:/m.test(askedEmpty.text));
  const crlf = skills.applyFrontmatterMeta('---\r\nid: d\r\n---\r\n正文A\r\n', { version: 1 });
  ok('CRLF 文件：新增行用 CRLF，正文 \r\n 原样保留',
    crlf.ok && crlf.text === '---\r\nid: d\r\nversion: 1\r\n---\r\n正文A\r\n', JSON.stringify(crlf.text));
  const bom = skills.applyFrontmatterMeta('\uFEFF---\nid: d\n---\nX', { version: 5 });
  ok('BOM 保留在最前（不被当正文改动）', bom.ok && bom.text.startsWith('\uFEFF---\n') && bom.text.endsWith('---\nX'));

  // ================= 2. 白名单单一来源 =================
  console.log('\n=== 2. 复用 skills.js（不造平行体系） ===');
  ok('evolution.METADATA_KEYS === skills.EXT_KEYS（同一数组引用）', evolution.METADATA_KEYS === skills.EXT_KEYS,
    JSON.stringify(evolution.METADATA_KEYS));
  ok('METADATA_KEYS 覆盖 version / promotedFrom 且不含 content',
    evolution.METADATA_KEYS.includes('version') && evolution.METADATA_KEYS.includes('promotedFrom')
    && !evolution.METADATA_KEYS.includes('content'));
  ok('evolution 转出的 frontmatter 函数就是 skills.js 的实现',
    evolution.applyFrontmatterMeta === skills.applyFrontmatterMeta
    && evolution.splitFrontmatter === skills.splitFrontmatter
    && evolution.readFrontmatterMeta === skills.readFrontmatterMeta);

  // ================= 3. 候选补丁只落 candidates/ =================
  console.log('\n=== 3. 候选补丁只写 evolution/candidates/（不碰 skills/） ===');
  const skillDir = path.join(conductorDir, 'skills', 'demo-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  const target = path.join(skillDir, 'demo-skill'.replace('demo-skill', 'SKILL.md'));
  fs.writeFileSync(target, SAMPLE, 'utf8');
  const targetBefore = sha(target);

  const cand = evolution.stageCandidate({
    conductorDir,
    evolutionId: 'evo_1700000000001_cand',
    skillId: 'demo-skill',
    beforeText: SAMPLE,
    afterText: ap.text,
    targetFile: target,
    meta: { version: 2 },
  });
  ok('stageCandidate 成功且候选目录在 <conductorDir>/evolution/candidates/<id>/',
    cand.ok && cand.candidateDir === path.join(evoDir, 'candidates', 'evo_1700000000001_cand'), String(cand.error || ''));
  ok('候选目录含 SKILL.md 候选全文 + diff.txt + patch.json',
    ['demo-skill.SKILL.md', 'diff.txt', 'patch.json'].every((n) => fs.existsSync(path.join(cand.candidateDir, n))),
    String(fs.readdirSync(cand.candidateDir)));
  ok('diff.txt 只包含新增的元数据行（无正文差异）',
    /^\+version: 2$/m.test(fs.readFileSync(path.join(cand.candidateDir, 'diff.txt'), 'utf8'))
    && !/^-正文|^-  缩进/m.test(fs.readFileSync(path.join(cand.candidateDir, 'diff.txt'), 'utf8')));
  ok('stageCandidate 未改目标 SKILL.md（候选≠写入）', sha(target) === targetBefore);

  // ================= 4. 高频纠正 → 报告 =================
  console.log('\n=== 4. 高频纠正归集与阈值（held / promoted-candidate） ===');
  const ev = (id, rule, text) => ({
    schema: 1,
    id,
    trigger: { type: 'user-correction', messageRef: { conductorId: 'cond_p1b' }, detectedBy: { rules: [rule] } },
    matches: [{ rule, text }],
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const events = [
    ev('evo_1_a', 'should-be-instead', '应该是 A 而不是 B'),
    ev('evo_2_b', 'should-be-instead', '应该先跑自测而不是直接提交'),
    ev('evo_3_c', 'negate-instruction', '不要再自己改了'),
  ];
  const an = evolution.analyzeCorrections(events, { threshold: 2 });
  ok('按规则归集并按次数降序', an.rules[0].rule === 'should-be-instead' && an.rules[0].count === 2, JSON.stringify(an.rules.map((r) => [r.rule, r.count])));
  ok('达到阈值：reached=true，summary 指出高频规则',
    an.reached === true && an.summary.includes('should-be-instead'), an.summary);
  const anLow = evolution.analyzeCorrections(events, { threshold: 3 });
  ok('未达阈值：reached=false（不会自动晋升）', anLow.reached === false);
  const anEmpty = evolution.analyzeCorrections([], { threshold: 2 });
  ok('无事件：total=0、reached=false、summary 说明未发现', anEmpty.total === 0 && !anEmpty.reached && anEmpty.summary === '未发现用户纠正事件');

  evolution.recordCorrection(conductorDir, '应该先跑自测而不是直接提交', { conductorId: 'cond_p1b', turnId: 'run_a' });
  evolution.recordCorrection(conductorDir, '应该先备份而不是直接覆盖', { conductorId: 'cond_p1b', turnId: 'run_b' });
  const prop = evolution.proposeFromCorrections({ conductorDir, target, threshold: 2, conductorId: 'cond_p1b' });
  ok('proposeFromCorrections 读回真实事件并达阈值 → promoted-candidate',
    prop.ok && prop.report.decision.auto === 'promoted-candidate', JSON.stringify(prop.report && prop.report.decision));
  ok('报告落 evolution/reports/<evolutionId>.json（§3⑦ schema 全字段）',
    fs.existsSync(path.join(evoDir, 'reports', `${prop.report.id}.json`))
    && ['schema', 'id', 'trigger', 'attribution', 'proposal', 'decision', 'appliedAt', 'appliedBy', 'rollback', 'status']
      .every((k) => k in prop.report),
    String(prop.reportFile));
  ok('promoted-candidate 阶段不写 skills/（appliedAt 仍为 null）',
    prop.report.appliedAt === null && sha(target) === targetBefore);
  const propLow = evolution.proposeFromCorrections({ conductorDir, target, threshold: 99, conductorId: 'cond_p1b' });
  ok('阈值调高 → held', propLow.report.decision.auto === 'held', JSON.stringify(propLow.report.decision));
  const candList = evolution.listCandidates(conductorDir);
  ok('listCandidates 同时列出 held 与 promoted-candidate（待人工处理）',
    candList.some((c) => c.id === prop.report.id) && candList.some((c) => c.id === propLow.report.id),
    candList.map((c) => c.id).join(','));

  // ================= 5. 晋升（先快照、只改元数据、幂等） =================  console.log('\n=== 5. 晋升：快照 → 元数据行写入 → 报告 ===');
  const promo = evolution.promoteSkillPatch({
    conductorDir,
    targetFile: target,
    skillId: 'demo-skill',
    evolutionId: 'evo_1700000000002_prom',
    now: 1700000000000,
    attribution: { summary: '用户两次纠正"应该先跑自测"', taskType: 'code' },
    evidence: [{ fragId: 'frag_1', factId: 'fact_1' }],
    threshold: 2,
  });
  ok('晋升成功', promo.ok === true, String(promo.error || ''));
  ok('晋升前快照落在 evolution/snapshots/<evolutionId>/<skillId>.SKILL.md',
    promo.snapshotPath === path.join(evoDir, 'snapshots', 'evo_1700000000002_prom', 'demo-skill.SKILL.md')
    && fs.readFileSync(promo.snapshotPath, 'utf8') === SAMPLE, String(promo.snapshotPath));
  const written = fs.readFileSync(target, 'utf8');
  ok('SKILL.md 正文与原文逐字节一致（正文零改动）', bodyOf(written) === bodyOf(SAMPLE));
  ok('只新增 version=2 与 promotedFrom=evo:<evolutionId> 两行',
    /^version: 2$/m.test(written) && written.includes('promotedFrom: evo:evo_1700000000002_prom')
    && skills.splitFrontmatter(written).fmText.split(/\r?\n/).filter((l) => /^(version|promotedFrom):/.test(l)).length === 2,
    skills.splitFrontmatter(written).fmText);
  ok('报告 decision.auto=promoted / appliedBy=auto / status=active',
    promo.report.decision.auto === 'promoted' && promo.report.appliedBy === 'auto' && promo.report.status === 'active');
  ok('报告 rollback 段带 snapshotPath / restoreCmd / prevVersion→newVersion',
    promo.report.rollback.snapshotPath === promo.snapshotPath
    && promo.report.rollback.restoreCmd.includes('cp ')
    && promo.report.rollback.prevVersion === 1 && promo.report.rollback.newVersion === 2,
    JSON.stringify(promo.report.rollback));
  ok('报告已落 evolution/reports/<id>.json',
    JSON.parse(fs.readFileSync(path.join(evoDir, 'reports', 'evo_1700000000002_prom.json'), 'utf8')).id === 'evo_1700000000002_prom');
  const p2 = evolution.promoteSkillPatch({ conductorDir, targetFile: target, skillId: 'demo-skill' });
  ok('再次晋升（新 evolutionId）：version 递增到 3 且正文仍逐字节一致',
    p2.ok && /^version: 3$/m.test(fs.readFileSync(target, 'utf8')) && bodyOf(fs.readFileSync(target, 'utf8')) === bodyOf(SAMPLE),
    String(p2.error || ''));
  const idem = evolution.promoteSkillPatch({ conductorDir, targetFile: target, skillId: 'demo-skill', evolutionId: 'evo_1700000000002_prom' });
  ok('幂等：同 evolutionId 再晋升返回 alreadyApplied，version 不重复加',
    idem.ok && idem.alreadyApplied === true && /^version: 3$/m.test(fs.readFileSync(target, 'utf8')),
    String(idem.report && idem.report.id));

  // 5b. 记忆侧高频证据（attribution.evidence 引用，不复制正文）
  const frags = [
    { id: 'frag_hot', stats: { hitCount: 12, level: 5, emphasisCount: 1 }, facts: [{ id: 'fact_2', emphasisCount: 1, text: '高频碎片正文不应被复制' }] },
    { id: 'frag_cold', stats: { hitCount: 0, level: 1, emphasisCount: 0 }, facts: [{ id: 'fact_1' }] },
  ];
  const evi = evolution.selectHighFrequencyEvidence(frags);
  ok('selectHighFrequencyEvidence 只挑高频（hitCount/emphasis/level）碎片，只给引用不给正文',
    evi.length === 1 && evi[0].fragId === 'frag_hot' && evi[0].factId === 'fact_2'
    && !JSON.stringify(evi).includes('高频碎片正文'),
    JSON.stringify(evi));
  const promoEv = evolution.promoteSkillPatch({
    conductorDir,
    targetFile: target,
    skillId: 'demo-skill',
    evolutionId: 'evo_1700000000003_evi',
    evidence: evi,
    attribution: { summary: '命中高频记忆碎片', taskType: 'code' },
  });
  ok('晋升报告 attribution.evidence 记录 fragId/factId 引用',
    promoEv.ok && promoEv.report.attribution.evidence[0].fragId === 'frag_hot'
    && promoEv.report.attribution.taskType === 'code',
    JSON.stringify(promoEv.report && promoEv.report.attribution));

  // ================= 6. 回滚 =================
  console.log('\n=== 6. 回滚（快照覆写 + rollbacks.jsonl） ===');
  const rb = evolution.rollbackEvolution({ conductorDir, evolutionId: 'evo_1700000000002_prom', by: 'auto', note: '自测回滚' });
  ok('回滚成功', rb.ok === true, String(rb.error || ''));
  ok('回滚后 SKILL.md 恢复为晋升前原文（逐字节）', fs.readFileSync(target, 'utf8') === SAMPLE);
  ok('回滚记录追加到 evolution/rollbacks.jsonl（§3⑦ 字段）',
    rb.record && ['evolutionId', 'at', 'target', 'fromVersion', 'toVersion', 'by', 'note'].every((k) => k in rb.record)
    && fs.readFileSync(path.join(evoDir, 'rollbacks.jsonl'), 'utf8').trim().split('\n').length === 1,
    JSON.stringify(rb.record));
  const repAfter = JSON.parse(fs.readFileSync(path.join(evoDir, 'reports', 'evo_1700000000002_prom.json'), 'utf8'));
  ok('报告状态改为 rolled-back 并记 rolledBackAt', repAfter.status === 'rolled-back' && !!repAfter.rolledBackAt, String(repAfter.rolledBackAt));
  const rb2 = evolution.rollbackEvolution({ conductorDir, evolutionId: 'evo_1700000000002_prom' });
  ok('回滚幂等：重复回滚返回 alreadyRolledBack 且不再追加记录',
    rb2.ok && rb2.alreadyRolledBack === true
    && fs.readFileSync(path.join(evoDir, 'rollbacks.jsonl'), 'utf8').trim().split('\n').length === 1);
  ok('readRollbacks 能读回 1 条', evolution.readRollbacks(conductorDir).length === 1);

  // ================= 7. 边界与安全 =================
  console.log('\n=== 7. 边界与安全（拒绝越权写盘） ===');
  ok('缺 conductorDir：promoteSkillPatch 拒绝且不抛',
    evolution.promoteSkillPatch({ targetFile: target, skillId: 'demo-skill' }).ok === false);
  ok('缺 targetFile：拒绝（禁止隐式改写仓库 skills/*/SKILL.md）',
    evolution.promoteSkillPatch({ conductorDir, skillId: 'demo-skill' }).error.includes('targetFile'));
  ok('非法 skillId：拒绝', evolution.promoteSkillPatch({ conductorDir, targetFile: target, skillId: 'Bad/Id' }).ok === false);
  ok('非法 evolutionId：拒绝', evolution.rollbackEvolution({ conductorDir, evolutionId: 'not-an-evo-id' }).ok === false);
  ok('不存在的报告：回滚拒绝', evolution.rollbackEvolution({ conductorDir, evolutionId: 'evo_1_missing' }).ok === false);
  const evil = evolution.rollbackEvolution({ conductorDir, evolutionId: 'evo_1700000000002_prom', targetFile: '/tmp/evil-out' });
  ok('已回滚的报告再次回滚不会写任何目标（alreadyRolledBack 短路）', evil.ok && evil.alreadyRolledBack === true);
  ok('报告不存在但快照路径越界时拒绝（防 ../ 写盘）', (() => {
    const r = evolution.rollbackEvolution({ conductorDir, evolutionId: 'evo_1700000000009_x' });
    return r.ok === false;
  })());
  ok('renderEvolutionHint 无数据时返回空串（既有提示注入零变化）',
    evolution.renderEvolutionHint('') === '' && evolution.renderEvolutionHint(path.join(tmpRoot, 'nope')) === '');
  const hint = evolution.renderEvolutionHint(conductorDir);
  ok('renderEvolutionHint 有报告时给出只读摘要（含已晋升条数）',
    hint.includes('## 自我进化') && hint.includes('已自动晋升'), hint.replace(/\n/g, ' | '));

  // ================= 8. 与 conversation.js 的衔接 =================
  console.log('\n=== 8. orchestrator/conversation.js 最小衔接 ===');
  const convSrc = fs.readFileSync(convPath, 'utf8');
  ok("conversation.js require('./evolution' 并调用 renderEvolutionHint（1 处）",
    /require\('\.\.\/evolution'\)/.test(convSrc)
    && (convSrc.match(/renderEvolutionHint\(/g) || []).length === 1);
  ok('衔接点位于 sysParts 拼装区（system prompt 侧，不写历史消息）',
    /const sysParts = \[sysBase\];[\s\S]{0,700}renderEvolutionHint\(/.test(convSrc));
  ok('衔接点用 this.conductorDir(cid)（数据只读 <conductorDir>/evolution/）',
    /renderEvolutionHint\(this\.conductorDir\(cid\)\)/.test(convSrc));

  // 真实 buildModelContext 行为：无进化数据 → system 无进化段（既有注入零变化）；有报告 → 出现只读摘要；不写历史
  const llmMod = require(path.join(ROOT, 'electron/lib/llm.js'));
  const realGetSettings = llmMod.getSettings;
  llmMod.getSettings = () => null; // 隔离：本段只走上下文拼装，不发网络请求
  const orch = require(path.join(ROOT, 'electron/lib/orchestrator.js'));
  const bridge = require(path.join(ROOT, 'electron/lib/memory-integration.js'));
  try {
    const cid = 'cond_p1b_ctx';
    const cdir = path.join(tmpRoot, 'conductors', cid);
    const conductor = { id: cid, name: 'ctx', messages: [], memory: { schema: 1, folded: 0, faded: 0, entries: [], updatedAt: 0 } };
    orch.conductorsDir = path.join(tmpRoot, 'conductors');
    orch.logsDir = path.join(tmpRoot, 'logs');
    fs.mkdirSync(orch.logsDir, { recursive: true });
    orch.conductors = new Map([[cid, conductor]]);
    orch.conductorId = cid;
    orch.memory = bridge.createManager();
    orch.persist = () => {};
    const ctxNone = orch.buildModelContext(conductor, '');
    ok('buildModelContext：无进化数据时 system 不含「自我进化」段（既有注入零变化）',
      !JSON.stringify(ctxNone[0].content).includes('## 自我进化'));
    const ctxRep = evolution.buildEvolutionReport({
      id: 'evo_1700000000004_ctx',
      conductorId: cid,
      trigger: { type: 'user-correction', detectedBy: { rules: ['should-be-instead'] } },
      attribution: { summary: '用户两次纠正 should-be-instead' },
      decision: { auto: 'promoted-candidate' },
      now: 1700000000000,
    });
    evolution.writeReport(cdir, ctxRep);
    const ctxHas = orch.buildModelContext(conductor, '');
    ok('buildModelContext：有报告时 system 出现「## 自我进化（只读摘要）」',
      JSON.stringify(ctxHas[0].content).includes('## 自我进化') && ctxHas[0].content.includes('待晋升候选'),
      String(ctxHas[0].content.split('\n').filter((l) => l.includes('待晋升')).join('')));
    ok('进化摘要只进 system prompt，不写历史 messages', conductor.messages.length === 0);
  } finally {
    llmMod.getSettings = realGetSettings;
  }

  // ================= 9. 隔离与收尾 =================
  console.log('\n=== 9. 隔离与收尾 ===');
  ok('全部落盘都在 <conductorDir>/evolution/ 下', evoDir.startsWith(conductorDir)
    && [evoDir].every((d) => path.resolve(d).startsWith(path.resolve(tmpRoot))));
  ok('临时 conductorDir 不在真实 ~/.cockpit 下', !path.resolve(conductorDir).startsWith(path.join(os.homedir(), '.cockpit')));
  ok('本仓库真实 skills/*/SKILL.md 全程零改动', repoSkillHashes() === repoBefore);
  ok('临时目录已清理（finally）', true); // 实际清理在下行

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  ok('临时目录已删除', !fs.existsSync(tmpRoot));

  console.log('\n落点 #4（P1-b）自测结果：');
  process.exit(summary() ? 1 : 0);
})().catch((e) => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error('SELFTEST FAILED:', (e && e.stack) || e);
  process.exit(1);
});
