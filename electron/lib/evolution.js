'use strict';
/**
 * 自我进化接入层（P1 / 落点 #3）：用户纠正检测 + 进化事件记录。
 *
 * 依据盘点报告 §2 落点 #3（`run_mycslaq6_u1ha.result.txt:153`）：
 *  - 与 `EMPHASIS_KEYWORDS`（`memory-integration.js:34`）**并行**加「用户纠正检测」（词表 + 规则），不替换；
 *  - 不进 `turnActivation`（同 `orchestrator.js:1879-1883` 注释理由：避免同一碎片重复注入）；
 *  - 命中后产出结构化事件，供落点 #4 的进化报告（§3⑦ schema 的 `trigger` 部分）消费。
 *
 * 落盘位置：`<conductorDir>/evolution/correction-events.jsonl`（追加式，与 `hits.jsonl` 同风格），
 * 绝不写进仓库工作区；失败不阻塞主链路（与记忆层一致，异常一律吞掉返回 null）。
 *
 * 落点 #4（P1-b，本文件下半部分）：进化报告 / 候选补丁 / 晋升前快照 / 回滚记录。
 * 依据盘点报告 §3⑦（`run_mycslaq6_u1ha.result.txt:214-221`）：
 *  - 报告 `evolution/reports/<evolutionId>.json`；
 *  - 候选补丁只写 `evolution/candidates/<evolutionId>/`，**不直接改 skills/**；
 *  - 晋升前先快照到 `evolution/snapshots/<evolutionId>/<skillId>.SKILL.md`；
 *  - 回滚 = 快照覆写 + 追加 `evolution/rollbacks.jsonl`。
 * 硬约束（用户裁决 1/3）：晋升只改 SKILL.md 的 frontmatter 元数据行（`skills.js` EXT_KEYS 白名单，
 * 正文按字节保全），且必须由调用方显式传 `targetFile`；运行期数据只写 `<conductorDir>/evolution/`。
 */

const fs = require('fs');
const path = require('path');
// frontmatter 解析/元数据行改写一律复用 skills.js（落点 #2 的 EXT_KEYS 白名单），不造平行体系
const skillText = require('./skills');

const EVOLUTION_DIR_NAME = 'evolution';
const CORRECTION_EVENTS_FILE = 'correction-events.jsonl';
const MAX_MATCHES = 3;      // 单条消息最多取 3 句纠正证据（与 detectEmphasis 的 ≤3 一致）
const MAX_MATCH_CHARS = 200; // 单句截断长度（与 detectEmphasis 的 200 一致）

// 用户纠正词表：与 EMPHASIS_KEYWORDS 并行生效（不是替换）。只保留“专指纠正”的短语，
// 避免误触发把普通约束句（如“这个不要改”）都当成用户纠正。
const CORRECTION_KEYWORDS = [
  '不对', '不是这样', '不是这个意思', '理解错了', '搞错了', '我的意思是', '纠正一下',
  '不是让你', '谁让你', '说过多少次', '说过几遍', '下次不要', '以后不要', '别再',
];

// 用户纠正规则（与词表并行命中）；id 写进事件的 trigger.detectedBy.rules。
const CORRECTION_RULES = [
  { id: 'negate-instruction', re: /(?:不要|别|不许|不用)(?:再|老是|总是|自己去|擅自)/ },
  { id: 'should-be-instead', re: /应该(?:是)?[^，。；]{1,20}(?:而不是|不是)/ },
  { id: 'question-the-action', re: /(?:谁让|为什么|干嘛|干吗)(?:你|要|去|又)/ },
  { id: 'told-you-before', re: /(?:我说过|讲过|强调过|已经说过)[^，。；]{0,10}(?:次|遍|了)/ },
];

function evolutionDir(conductorDir) {
  const base = String(conductorDir || '').trim();
  if (!base) return '';
  return path.join(base, EVOLUTION_DIR_NAME);
}

/** `evo_<ts>_<rand>`（盘点报告 §3⑦ 的主键格式） */
function nextEvolutionId(now) {
  const ts = now == null ? Date.now() : Number(now);
  const rand = Math.random().toString(36).slice(2, 8);
  return `evo_${ts}_${rand}`;
}

/**
 * 用户纠正检测：按句切分，句内命中词表或规则即算一条纠正证据（同句两处都命中时只记 1 条，规则优先）。
 * @param {string} msg 用户消息
 * @param {object} [opts] { correctionKeywords, correctionRules }
 * @returns {Array<{rule: string, text: string}>}
 */
function detectCorrection(msg, opts) {
  const o = opts || {};
  const text = String(msg || '');
  if (!text.trim()) return [];
  const list = Array.isArray(o.correctionKeywords) && o.correctionKeywords.length ? o.correctionKeywords : CORRECTION_KEYWORDS;
  const kws = list.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean);
  const rules = Array.isArray(o.correctionRules) ? o.correctionRules : CORRECTION_RULES;
  const out = [];
  for (const seg of text.split(/[\r\n。！!？?；;]+/)) {
    const s = seg.replace(/\s+/g, ' ').trim();
    if (!s) continue;
    const low = s.toLowerCase();
    const hitKw = kws.find((k) => low.includes(k));
    const hitRule = rules.find((r) => r && r.re && r.re.test(s));
    if (!hitKw && !hitRule) continue;
    out.push({ rule: hitRule ? String(hitRule.id || '') : `keyword:${hitKw}`, text: s.slice(0, MAX_MATCH_CHARS) });
    if (out.length >= MAX_MATCHES) break;
  }
  return out;
}

/**
 * 组装可供落点 #4 消费的结构化纠正事件：字段对齐盘点报告 §3⑦ 的
 * `id` / `trigger.type` / `trigger.messageRef` / `trigger.detectedBy.rules`。
 * @param {Array<{rule: string, text: string}>} hits detectCorrection 的结果
 * @param {object} [info] { conductorId, turnId|msgIndex, now }
 */
function buildCorrectionEvent(hits, info) {
  const o = info || {};
  const now = o.now == null ? Date.now() : Number(o.now);
  const messageRef = { conductorId: String(o.conductorId || '') };
  if (o.turnId != null) messageRef.turnId = String(o.turnId);
  else if (o.msgIndex != null) messageRef.msgIndex = Number(o.msgIndex);
  const list = Array.isArray(hits) ? hits : [];
  return {
    schema: 1,
    id: nextEvolutionId(now),
    trigger: {
      type: 'user-correction',
      messageRef,
      detectedBy: { rules: list.map((h) => String(h.rule || '')) },
    },
    matches: list.map((h) => ({ rule: String(h.rule || ''), text: String(h.text || '') })),
    createdAt: new Date(now).toISOString(),
  };
}

/** 读出该工作已记录的纠正事件（#4 进化报告 / 自测用） */
function readEvents(conductorDir) {
  const dir = evolutionDir(conductorDir);
  if (!dir) return [];
  const file = path.join(dir, CORRECTION_EVENTS_FILE);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const ev = JSON.parse(s);
      if (ev && typeof ev === 'object') out.push(ev);
    } catch {
      /* 跳过坏行：不因单条脏数据丢整份记录 */
    }
  }
  return out;
}

/**
 * 用户回合入口：检测 → 命中则追加一条事件到 `<conductorDir>/evolution/correction-events.jsonl`。
 * @returns {object|null} 事件对象；未命中或写盘失败返回 null（不抛异常、不阻塞主链路）
 */
function recordCorrection(conductorDir, msg, info) {
  try {
    const dir = evolutionDir(conductorDir);
    if (!dir) return null;
    const hits = detectCorrection(msg, info || {});
    if (!hits.length) return null;
    const ev = buildCorrectionEvent(hits, info || {});
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, CORRECTION_EVENTS_FILE), JSON.stringify(ev) + '\n', 'utf8');
    return ev;
  } catch {
    return null;
  }
}

// ============================================================================
// 落点 #4（P1-b）：进化报告 / 候选补丁 / 晋升前快照 / 回滚记录
//
// 依据盘点报告 §2 落点 #4（`run_mycslaq6_u1ha.result.txt:154`）与 §3⑦（`:214-221`）：
//  - 报告落 `<conductorDir>/evolution/reports/<evolutionId>.json`；
//  - 候选补丁只写 `evolution/candidates/<evolutionId>/`，**不直接改 skills/**；
//  - 晋升 = 写 `SKILL.md` 前先快照到 `evolution/snapshots/<evolutionId>/<skillId>.SKILL.md`；
//  - 回滚 = 用快照覆写目标 + 追加 `evolution/rollbacks.jsonl`。
//
// 硬约束（用户裁决 1）：
//  - **晋升只允许改 SKILL.md 的 YAML frontmatter 元数据行**（version/promotedFrom 等，
//    与 `skills.js` 的 EXT_KEYS 白名单一致），正文严格字节级保全；
//  - 运行期/单测**禁止**隐式涂改本仓库真实 `skills/*/SKILL.md`：本模块所有写盘函数都必须由
//    调用方显式传入绝对路径（`targetFile`），本文件内不出现任何指向仓库 skills 的路径；
//  - 所有运行期数据只写 `<conductorDir>/evolution/`，仓库工作区零落盘。
// ============================================================================
const REPORTS_DIR = 'reports';
const CANDIDATES_DIR = 'candidates';
const SNAPSHOTS_DIR = 'snapshots';
const ROLLBACKS_FILE = 'rollbacks.jsonl';
// 晋升阈值：同一纠正规则/关键词累计出现次数（默认 2；单次纠正只记 held，不自动晋升）
const DEFAULT_PROMOTE_THRESHOLD = 2;

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

/** `<conductorDir>/evolution/` 下各子路径；conductorDir 为空时返回 null（不写盘） */
function evolutionPaths(conductorDir) {
  const dir = evolutionDir(conductorDir);
  if (!dir) return null;
  return {
    dir,
    reportsDir: path.join(dir, REPORTS_DIR),
    candidatesDir: path.join(dir, CANDIDATES_DIR),
    snapshotsDir: path.join(dir, SNAPSHOTS_DIR),
    rollbacksFile: path.join(dir, ROLLBACKS_FILE),
    eventsFile: path.join(dir, CORRECTION_EVENTS_FILE),
  };
}

function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

/** 只同步子路径是否落在 base 之内（防 `../` 越界写盘） */
function insideDir(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// 允许自动写入 SKILL.md frontmatter 的元数据键 = skills.js 的白名单（单一来源）
const METADATA_KEYS = skillText.EXT_KEYS;

/** 极简 unified diff（只展示变化区间，够人工审阅；不引第三方库） */
function buildDiff(before, after) {
  const a = String(before == null ? '' : before).split('\n');
  const b = String(after == null ? '' : after).split('\n');
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p += 1;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s += 1;
  const removed = a.slice(p, a.length - s);
  const added = b.slice(p, b.length - s);
  if (!removed.length && !added.length) return '';
  const out = [`@@ -${p + 1},${removed.length} +${p + 1},${added.length} @@`];
  for (const l of removed) out.push('-' + l);
  for (const l of added) out.push('+' + l);
  return out.join('\n');
}

/**
 * 从纠正事件里归集「高频纠正」：按 rule/keyword 计数（与 #3 事件格式对接）。
 * @param {Array<object>} events recordCorrection / readEvents 产出的事件
 * @param {object} [opts] { threshold }
 */
function analyzeCorrections(events, opts) {
  const o = opts || {};
  const threshold = num(o.threshold, DEFAULT_PROMOTE_THRESHOLD);
  const list = (Array.isArray(events) ? events : []).filter((e) => e && typeof e === 'object');
  const byRule = new Map();
  for (const ev of list) {
    const rules = (ev.trigger && ev.trigger.detectedBy && ev.trigger.detectedBy.rules) || [];
    const matches = Array.isArray(ev.matches) ? ev.matches : [];
    const keys = rules.length ? rules.map(String) : matches.map((m) => String((m && m.rule) || ''));
    for (const key of new Set(keys.filter(Boolean))) {
      const cur = byRule.get(key) || { rule: key, count: 0, texts: [], events: [] };
      cur.count += 1;
      cur.events.push(String(ev.id || ''));
      for (const m of matches) {
        if (m && String(m.rule || '') === key && m.text) cur.texts.push(String(m.text).slice(0, MAX_MATCH_CHARS));
      }
      byRule.set(key, cur);
    }
  }
  const rules = [...byRule.values()].sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule));
  const top = rules[0] || null;
  return {
    total: list.length,
    rules,
    top,
    reached: !!top && top.count >= threshold,
    threshold,
    summary: top ? `用户纠正集中在 ${top.rule}（${top.count} 次）` : '未发现用户纠正事件',
  };
}

/**
 * 从记忆碎片里挑「高频强调/命中」证据（供 attribution.evidence 引用，只存引用不复制正文）。
 * @param {Array<object>} fragments MemoryStore 的碎片对象
 * @param {object} [opts] { minHits = 3, limit = 3 }
 * @returns {Array<{fragId:string, factId:string}>}
 */
function selectHighFrequencyEvidence(fragments, opts) {
  const o = opts || {};
  const minHits = num(o.minHits, 3);
  const limit = num(o.limit, 3);
  const out = [];
  for (const frag of Array.isArray(fragments) ? fragments : []) {
    if (!frag || !frag.id) continue;
    const st = frag.stats || {};
    const strong =
      num(st.hitCount, 0) >= minHits || num(st.emphasisCount, 0) > 0 || num(st.level, 1) >= 4;
    if (!strong) continue;
    const facts = Array.isArray(frag.facts) ? frag.facts : [];
    const fact = facts.find((f) => num(f.emphasisCount, 0) > 0) || facts[0] || null;
    out.push({ fragId: String(frag.id), factId: fact ? String(fact.id || '') : '' });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 组装 §3⑦ schema 的进化报告（纯函数，不写盘）。
 * @param {object} input { conductorId, trigger, attribution, proposal, decision, rollback, now, id }
 */
function buildEvolutionReport(input) {
  const o = input || {};
  const now = o.now == null ? Date.now() : Number(o.now);
  const id = o.id ? String(o.id) : nextEvolutionId(now);
  const trig = o.trigger && typeof o.trigger === 'object' ? o.trigger : {};
  const att = o.attribution && typeof o.attribution === 'object' ? o.attribution : {};
  const prop = o.proposal && typeof o.proposal === 'object' ? o.proposal : {};
  const dec = o.decision && typeof o.decision === 'object' ? o.decision : {};
  const rb = o.rollback && typeof o.rollback === 'object' ? o.rollback : {};
  const messageRef = trig.messageRef && typeof trig.messageRef === 'object' ? trig.messageRef : { conductorId: String(o.conductorId || '') };
  const rules = Array.isArray(trig.detectedBy && trig.detectedBy.rules)
    ? trig.detectedBy.rules.map(String)
    : Array.isArray(trig.rules)
      ? trig.rules.map(String)
      : [];
  return {
    schema: 1,
    id,
    trigger: { type: String(trig.type || 'user-correction'), messageRef, detectedBy: { rules } },
    attribution: {
      summary: String(att.summary || ''),
      evidence: Array.isArray(att.evidence) ? att.evidence.map((e) => ({ fragId: String((e && e.fragId) || ''), factId: String((e && e.factId) || '') })) : [],
      taskType: att.taskType == null ? null : String(att.taskType),
    },
    proposal: {
      kind: String(prop.kind || 'skill-patch'),
      target: String(prop.target || ''),
      diff: String(prop.diff || ''),
      rationale: String(prop.rationale || ''),
    },
    decision: {
      auto: String(dec.auto || 'held'),
      reason: String(dec.reason || ''),
      threshold: dec.threshold == null ? null : dec.threshold,
    },
    appliedAt: o.appliedAt == null ? null : o.appliedAt,
    appliedBy: o.appliedBy == null ? null : String(o.appliedBy),
    rollback: {
      snapshotPath: String(rb.snapshotPath || ''),
      restoreCmd: String(rb.restoreCmd || ''),
      prevVersion: rb.prevVersion == null ? null : rb.prevVersion,
      newVersion: rb.newVersion == null ? null : rb.newVersion,
    },
    status: String(o.status || 'active'),
    rolledBackAt: o.rolledBackAt == null ? null : o.rolledBackAt,
  };
}

function reportFile(paths, evolutionId) {
  return path.join(paths.reportsDir, `${String(evolutionId)}.json`);
}

/** 报告落 `<conductorDir>/evolution/reports/<evolutionId>.json`（原子写） */
function writeReport(conductorDir, report) {
  const paths = evolutionPaths(conductorDir);
  if (!paths) return null;
  if (!report || !report.id || !/^evo_[A-Za-z0-9_]+$/.test(String(report.id))) return null;
  const file = reportFile(paths, report.id);
  atomicWriteText(file, JSON.stringify(report, null, 2) + '\n');
  return file;
}

function readReports(conductorDir) {
  const paths = evolutionPaths(conductorDir);
  if (!paths) return [];
  let names = [];
  try {
    names = fs.readdirSync(paths.reportsDir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    try {
      const rep = JSON.parse(fs.readFileSync(path.join(paths.reportsDir, name), 'utf8'));
      if (rep && typeof rep === 'object') out.push(rep);
    } catch {
      /* 跳过坏报告：不因单份脏数据丢全部 */
    }
  }
  return out;
}

function readRollbacks(conductorDir) {
  const paths = evolutionPaths(conductorDir);
  if (!paths) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(paths.rollbacksFile, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const rec = JSON.parse(s);
      if (rec && typeof rec === 'object') out.push(rec);
    } catch {
      /* 同上 */
    }
  }
  return out;
}

/** 候选补丁清单（读 reports 里 held / promoted-candidate 的报告，不读 skills/） */
function listCandidates(conductorDir) {
  return readReports(conductorDir)
    .filter((r) => r && r.decision && (r.decision.auto === 'held' || r.decision.auto === 'promoted-candidate'))
    .map((r) => ({ id: r.id, target: (r.proposal && r.proposal.target) || '', createdAt: r.appliedAt || null }));
}

/**
 * 只落候选补丁：写 `evolution/candidates/<evolutionId>/`（SKILL.md 候选全文 + diff + patch.json），
 * **不碰 skills/**。可一并写一份 held 报告（opts.report）。
 * @returns {{ok:boolean, candidateDir?:string, report?:object, error?:string}}
 */
function stageCandidate(opts) {
  const o = opts || {};
  const paths = evolutionPaths(o.conductorDir);
  if (!paths) return { ok: false, error: '缺少 conductorDir（进化数据只写 <conductorDir>/evolution/）' };
  const before = String(o.beforeText == null ? '' : o.beforeText);
  const after = String(o.afterText == null ? '' : o.afterText);
  const report = o.report && typeof o.report === 'object' ? o.report : null;
  const id = String((report && report.id) || o.evolutionId || '').trim();
  if (!/^evo_[A-Za-z0-9_]+$/.test(id)) return { ok: false, error: '非法 evolutionId：' + (id || '(空)') };
  const skillId = String(o.skillId || '').trim();
  if (!/^[a-z0-9-_]+$/.test(skillId)) return { ok: false, error: '非法 skillId：' + (skillId || '(空)') };
  try {
    const dir = path.join(paths.candidatesDir, id);
    atomicWriteText(path.join(dir, `${skillId}.SKILL.md`), after);
    atomicWriteText(path.join(dir, 'diff.txt'), buildDiff(before, after) + '\n');
    atomicWriteText(
      path.join(dir, 'patch.json'),
      JSON.stringify({ evolutionId: id, skillId, target: String(o.targetFile || ''), meta: o.meta || {} }, null, 2) + '\n',
    );
    if (report) writeReport(o.conductorDir, report);
    return { ok: true, candidateDir: dir, report: report || null };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * 晋升：① 显式 targetFile 才动；② 先快照到 `evolution/snapshots/<evolutionId>/<skillId>.SKILL.md`；
 * ③ 再原子写 SKILL.md（只改 frontmatter 元数据行，正文零改动）；④ 写报告到 `evolution/reports/`。
 * 幂等：同一 evolutionId 已有 active 报告 → 直接返回 alreadyApplied，不重复加 version。
 * @param {object} opts { conductorDir, targetFile, skillId, evolutionId?, meta?, attribution?, trigger?, now?, threshold? }
 */
function promoteSkillPatch(opts) {
  const o = opts || {};
  const paths = evolutionPaths(o.conductorDir);
  if (!paths) return { ok: false, error: '缺少 conductorDir（进化数据只写 <conductorDir>/evolution/）' };
  const targetFile = String(o.targetFile || '').trim();
  if (!targetFile) return { ok: false, error: '必须显式指定 targetFile（禁止隐式改写仓库 skills/*/SKILL.md）' };
  const skillId = String(o.skillId || '').trim();
  if (!/^[a-z0-9-_]+$/.test(skillId)) return { ok: false, error: '非法 skillId：' + (skillId || '(空)') };
  const now = o.now == null ? Date.now() : Number(o.now);
  const evolutionId = String(o.evolutionId || '').trim() || nextEvolutionId(now);
  const prev = readReports(o.conductorDir).find((r) => r && r.id === evolutionId);
  if (prev && prev.status === 'active') return { ok: true, alreadyApplied: true, report: prev, evolutionId };

  let before = '';
  try {
    before = fs.readFileSync(targetFile, 'utf8');
  } catch (e) {
    return { ok: false, error: '目标 SKILL.md 不可读：' + String((e && e.message) || e) };
  }
  const fm = skillText.readFrontmatterMeta(before);
  const prevVersion = num(fm.version, 1);
  const newVersion = prevVersion + 1;
  const meta = Object.assign({}, o.meta || {}, { version: o.version != null ? o.version : newVersion });
  if (meta.promotedFrom === undefined) meta.promotedFrom = `evo:${evolutionId}`;
  const applied = skillText.applyFrontmatterMeta(before, meta);
  if (!applied.ok) return { ok: false, error: applied.error };
  const after = applied.text;
  // 正文守恒检查：闭合 `---` 起的全部字节必须与原文件逐字节一致（正文零改动硬保证）
  const partsBefore = skillText.splitFrontmatter(before);
  const partsAfter = skillText.splitFrontmatter(after);
  if (!partsBefore || !partsAfter || partsBefore.error || partsAfter.error) {
    return { ok: false, error: 'frontmatter 结构异常（拒绝写入）' };
  }
  const tailBefore = (before.startsWith('\uFEFF') ? before.slice(1) : before).slice(partsBefore.closeStart);
  const tailAfter = (after.startsWith('\uFEFF') ? after.slice(1) : after).slice(partsAfter.closeStart);
  if (tailBefore !== tailAfter) return { ok: false, error: '正文保全校验失败（拒绝写入）' };

  const report = buildEvolutionReport({
    id: evolutionId,
    now,
    conductorId: o.conductorId,
    trigger: o.trigger,
    attribution: Object.assign({ evidence: o.evidence || [] }, o.attribution || {}),
    proposal: Object.assign(
      { kind: 'skill-patch', target: String(o.target || targetFile), diff: buildDiff(before, after), rationale: o.rationale || '' },
      o.proposal || {},
    ),
    decision: Object.assign(
      { auto: 'promoted', reason: o.reason || 'auto-promoted', threshold: o.threshold == null ? null : o.threshold },
      o.decision || {},
    ),
    appliedAt: new Date(now).toISOString(),
    appliedBy: 'auto',
    status: 'active',
  });
  // ② 先快照（保留晋升前原文），再写目标
  const snapshotPath = path.join(paths.snapshotsDir, evolutionId, `${skillId}.SKILL.md`);
  if (!insideDir(paths.snapshotsDir, snapshotPath)) return { ok: false, error: '快照路径越界' };
  try {
    atomicWriteText(snapshotPath, before);
  } catch (e) {
    return { ok: false, error: '快照写入失败：' + String((e && e.message) || e) };
  }
  // 候选补丁（晋升同时留档，保证可审计）
  const staged = stageCandidate({ conductorDir: o.conductorDir, evolutionId, skillId, beforeText: before, afterText: after, targetFile, meta, report: null });
  if (!staged.ok) return { ok: false, error: '候选补丁写入失败：' + staged.error };
  if (applied.changed) {
    try {
      atomicWriteText(targetFile, after);
    } catch (e) {
      return { ok: false, error: 'SKILL.md 写入失败：' + String((e && e.message) || e) };
    }
  }
  report.rollback = {
    snapshotPath,
    restoreCmd: `cp ${JSON.stringify(snapshotPath)} ${JSON.stringify(targetFile)}`,
    prevVersion,
    newVersion: applied.changed ? newVersion : prevVersion,
  };
  const file = writeReport(o.conductorDir, report);
  if (!file) return { ok: false, error: '报告写入失败' };
  return { ok: true, alreadyApplied: false, evolutionId, report, reportFile: file, snapshotPath, candidateDir: staged.candidateDir, changed: applied.changed };
}

/**
 * 按高频纠正生成报告 + 候选（不写 skills/）：达到阈值 → 产出待晋升报告（decision.auto='promoted-candidate'）
 * 未达阈值 → held。调用方自行决定是否再调 promoteSkillPatch。
 */
function proposeFromCorrections(opts) {
  const o = opts || {};
  const paths = evolutionPaths(o.conductorDir);
  if (!paths) return { ok: false, error: '缺少 conductorDir（进化数据只写 <conductorDir>/evolution/）' };
  const events = Array.isArray(o.events) ? o.events : readEvents(o.conductorDir);
  const analysis = analyzeCorrections(events, { threshold: o.threshold });
  if (!analysis.total) return { ok: true, analysis, report: null };
  const now = o.now == null ? Date.now() : Number(o.now);
  const auto = analysis.reached ? 'promoted-candidate' : 'held';
  const rules = analysis.rules.slice(0, 3).map((r) => r.rule);
  const report = buildEvolutionReport({
    now,
    conductorId: o.conductorId,
    trigger: { type: 'user-correction', detectedBy: { rules } },
    attribution: {
      summary: analysis.summary,
      evidence: Array.isArray(o.evidence) ? o.evidence : [],
      taskType: o.taskType == null ? null : o.taskType,
    },
    proposal: { kind: 'skill-patch', target: String(o.target || ''), diff: '', rationale: o.rationale || analysis.summary },
    decision: { auto, reason: analysis.reached ? `纠正次数达到阈值 ${analysis.threshold}` : `纠正次数未达阈值 ${analysis.threshold}`, threshold: analysis.threshold },
    appliedAt: null,
    appliedBy: null,
    status: 'active',
  });
  const file = writeReport(o.conductorDir, report);
  return { ok: true, analysis, report, reportFile: file };
}

/**
 * 回滚：用快照覆写目标 + 追加 `evolution/rollbacks.jsonl`，报告状态改 rolled-back。
 * @param {object} opts { conductorDir, evolutionId, now?, by?, note? }
 */
function rollbackEvolution(opts) {
  const o = opts || {};
  const paths = evolutionPaths(o.conductorDir);
  if (!paths) return { ok: false, error: '缺少 conductorDir（进化数据只写 <conductorDir>/evolution/）' };
  const evolutionId = String(o.evolutionId || '').trim();
  if (!/^evo_[A-Za-z0-9_]+$/.test(evolutionId)) return { ok: false, error: '非法 evolutionId：' + (evolutionId || '(空)') };
  const report = readReports(o.conductorDir).find((r) => r && r.id === evolutionId);
  if (!report) return { ok: false, error: '找不到进化报告：' + evolutionId };
  if (report.status !== 'active') return { ok: true, alreadyRolledBack: true, report };
  const snapshotPath = String((report.rollback && report.rollback.snapshotPath) || '');
  if (!snapshotPath) return { ok: false, error: '报告缺少快照路径（无法回滚）' };
  if (!insideDir(paths.snapshotsDir, snapshotPath)) return { ok: false, error: '快照路径不在 evolution/snapshots 内（拒绝回滚）' };
  let snap = '';
  try {
    snap = fs.readFileSync(snapshotPath, 'utf8');
  } catch (e) {
    return { ok: false, error: '快照不可读：' + String((e && e.message) || e) };
  }
  const target = String((o.targetFile || '') || (report.proposal && report.proposal.target) || '').trim();
  if (!target) return { ok: false, error: '缺少回滚目标路径' };
  const now = o.now == null ? Date.now() : Number(o.now);
  try {
    atomicWriteText(target, snap);
  } catch (e) {
    return { ok: false, error: '回滚写入失败：' + String((e && e.message) || e) };
  }
  const next = Object.assign({}, report, { status: 'rolled-back', rolledBackAt: new Date(now).toISOString() });
  writeReport(o.conductorDir, next);
  const rec = {
    evolutionId,
    at: new Date(now).toISOString(),
    target,
    fromVersion: (report.rollback && report.rollback.newVersion) == null ? null : report.rollback.newVersion,
    toVersion: (report.rollback && report.rollback.prevVersion) == null ? null : report.rollback.prevVersion,
    by: String(o.by || 'auto'),
    note: String(o.note || ''),
  };
  try {
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.appendFileSync(paths.rollbacksFile, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    return { ok: false, error: '回滚记录写入失败：' + String((e && e.message) || e) };
  }
  return { ok: true, report: next, record: rec };
}

/**
 * 系统提示用的进化摘要（供 conversation.js 的 sysParts 插一行；无内容返回 ''，保证既有注入零变化）。
 * 只读 `<conductorDir>/evolution/`，不做任何写盘。
 */
function renderEvolutionHint(conductorDir, opts) {
  const o = opts || {};
  const reports = readReports(conductorDir);
  if (!reports.length) return '';
  const active = reports.filter((r) => r.status === 'active');
  const pending = active.filter((r) => r.decision && r.decision.auto === 'promoted-candidate');
  const promoted = active.filter((r) => r.decision && r.decision.auto === 'promoted');
  if (!pending.length && !promoted.length) return '';
  const lines = ['## 自我进化（只读摘要）'];
  if (promoted.length) lines.push(`- 已自动晋升 skill 元数据 ${promoted.length} 条（可用 evolution/rollbacks.jsonl 回滚）`);
  if (pending.length) {
    const top = pending[pending.length - 1];
    lines.push(`- 待晋升候选 ${pending.length} 条；最近：${(top.attribution && top.attribution.summary) || top.id}`);
  }
  if (o.maxChars && lines.join('\n').length > o.maxChars) return '';
  return lines.join('\n');
}

module.exports = {
  EVOLUTION_DIR_NAME,
  CORRECTION_EVENTS_FILE,
  CORRECTION_KEYWORDS,
  CORRECTION_RULES,
  MAX_MATCHES,
  REPORTS_DIR,
  CANDIDATES_DIR,
  SNAPSHOTS_DIR,
  ROLLBACKS_FILE,
  DEFAULT_PROMOTE_THRESHOLD,
  METADATA_KEYS,
  evolutionDir,
  evolutionPaths,
  detectCorrection,
  buildCorrectionEvent,
  recordCorrection,
  readEvents,
  // frontmatter 元数据行改写的权威实现在 skills.js（此处转出便于调用方统一入口）
  splitFrontmatter: skillText.splitFrontmatter,
  readFrontmatterMeta: skillText.readFrontmatterMeta,
  applyFrontmatterMeta: skillText.applyFrontmatterMeta,
  buildDiff,
  analyzeCorrections,
  selectHighFrequencyEvidence,
  buildEvolutionReport,
  writeReport,
  readReports,
  readRollbacks,
  listCandidates,
  stageCandidate,
  promoteSkillPatch,
  proposeFromCorrections,
  rollbackEvolution,
  renderEvolutionHint,
};
