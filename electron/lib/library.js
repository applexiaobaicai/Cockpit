'use strict';
/**
 * 记忆图书馆（落点 #7）：碎片命中 hitCount > 10 → 晋升为 library 节点。
 * 落盘一律在 <conductorDir>/library/ 下（不写仓库工作区、不写 ~/.cockpit 的其它位置）：
 *   nodes/<fragId>.json    library 节点（schema:1；不复制碎片正文，只留标题/摘要/事实）
 *   promotions.jsonl       晋升记录（追加式，可重放/回滚；同一碎片只出现 1 行）
 *   edges.jsonl            边（晋升时写 1 条 type:'derived_from' 边：node → 碎片）
 * 晋升同时向 <conductorDir>/memory/hits.jsonl 追加 1 条 type:'promote' 审计事件（字段沿用 memory-store.js 的事件结构）。
 *
 * 幂等：promotions.jsonl 重放出的 fragmentId 索引（进程内按文件 size:mtime 缓存）+ 碎片上的 promoted 标记；
 *       同一碎片再次命中不会重复晋升。
 * 容错：所有写盘失败都被捕获并返回 { promoted:false, error }，绝不抛错打断 MemoryStore.activate() 主流程。
 */
const fs = require('fs');
const path = require('path');

const PROMOTE_HIT_THRESHOLD = 10; // hitCount > 10 才晋升（严格大于）
const NODE_SCHEMA = 1;
const PROMOTED_BY = 'hitCount>10';

// libraryDir -> { stamp, ids:Set<fragmentId> }（promotions.jsonl 的重放结果）
const promoIndexCache = new Map();

function libraryDir(conductorDir) {
  return path.join(path.resolve(String(conductorDir || '.')), 'library');
}
function nodesDir(conductorDir) { return path.join(libraryDir(conductorDir), 'nodes'); }
function promotionsFile(conductorDir) { return path.join(libraryDir(conductorDir), 'promotions.jsonl'); }
function edgesFile(conductorDir) { return path.join(libraryDir(conductorDir), 'edges.jsonl'); }
function nodeFile(conductorDir, fragmentId) { return path.join(nodesDir(conductorDir), `${safeName(fragmentId)}.json`); }
function hitsFile(conductorDir) { return path.join(path.resolve(String(conductorDir || '.')), 'memory', 'hits.jsonl'); }

function safeName(id) { return String(id == null ? '' : id).replace(/[^A-Za-z0-9._-]+/g, '_'); }
function stampOf(file) { try { const st = fs.statSync(file); return `${st.size}:${st.mtimeMs}`; } catch { return ''; } }
function rand6() { return Math.random().toString(36).slice(2, 8); }
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : (d || 0); }

/** 重放 promotions.jsonl 建「已晋升碎片」索引（文件缺失/坏行 → 空索引，不抛错） */
function promotionIndex(conductorDir) {
  const dir = libraryDir(conductorDir);
  const file = promotionsFile(conductorDir);
  const stamp = stampOf(file);
  const cached = promoIndexCache.get(dir);
  if (cached && cached.stamp === stamp) return cached.ids;
  const ids = new Set();
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { text = ''; }
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const rec = JSON.parse(t);
      const fid = rec && (rec.fragmentId || (rec.sourceFragment && rec.sourceFragment.fragmentId));
      if (fid) ids.add(String(fid));
    } catch { /* 坏行跳过 */ }
  }
  promoIndexCache.set(dir, { stamp, ids });
  return ids;
}

/** 是否已晋升：碎片上的 promoted 标记 或 promotions.jsonl 索引命中任一即为真 */
function isPromoted(conductorDir, fragmentId, frag) {
  if (frag && frag.promoted) return true;
  return promotionIndex(conductorDir).has(String(fragmentId || ''));
}

/**
 * 把碎片晋升为 library 节点。
 * @param {string} conductorDir 该工作的目录（orchestrator.conductorDir(id)）
 * @param {string} conductorId
 * @param {object} frag 碎片（fragment 对象，需有 id/title/summary/facts/keywords/project/stats）
 * @param {object} [options] { now, turnId, category }
 * @returns {{promoted:boolean, reason?:string, nodeId?:string, node?:object, hitAppended?:boolean, error?:string}}
 */
function promoteFragment(conductorDir, conductorId, frag, options) {
  const o = options || {};
  const now = num(o.now, Date.now());
  const fragmentId = frag && frag.id ? String(frag.id) : '';
  if (!fragmentId || !conductorDir) return { promoted: false, reason: 'no-fragment' };
  const st = (frag && frag.stats) || {};
  const hits = num(st.hitCount, 0);
  if (hits <= PROMOTE_HIT_THRESHOLD) return { promoted: false, reason: 'below-threshold' };
  if (isPromoted(conductorDir, fragmentId, frag)) return { promoted: false, reason: 'already-promoted' };

  const nodeId = `kn_${now}_${rand6()}`;
  const node = {
    schema: NODE_SCHEMA,
    id: nodeId,
    kind: 'task',
    title: String(frag.title || ''),
    summary: String(frag.summary || '').slice(0, 400),
    derivedFrom: { fragments: [fragmentId] },
    facts: (frag.facts || []).map((f) => ({ text: String(f.text || ''), kind: String(f.kind || 'fact'), level: num(f.level, 1) })),
    tags: (Array.isArray(frag.keywords) ? frag.keywords : []).slice(0, 24),
    category: String(o.category || frag.category || ''),
    project: String(frag.project || ''),
    promotedAt: now,
    hits,
    status: String(st.status || 'active'),
    version: 1,
    // 晋升记录（随节点落盘，便于单文件回滚）
    promotedBy: PROMOTED_BY,
    hitsAtPromotion: hits,
    sourceFragment: { fragmentId, taskId: String(frag.taskId || ''), level: num(st.level, 1), hitCount: hits },
  };
  const promoRec = {
    schema: NODE_SCHEMA,
    fragmentId,
    taskId: String(frag.taskId || ''),
    nodeId,
    promotedAt: now,
    promotedBy: PROMOTED_BY,
    hitsAtPromotion: hits,
    level: num(st.level, 1),
    project: String(frag.project || ''),
    sourceFragment: { fragmentId, taskId: String(frag.taskId || '') },
  };
  const edge = {
    id: `ed_${now}_${rand6()}`,
    from: nodeId,
    to: fragmentId,
    type: 'derived_from',
    weight: 1,
    createdAt: now,
    createdBy: 'memory-library',
  };

  const file = nodeFile(conductorDir, fragmentId);
  const tmp = `${file}.tmp-${process.pid}-${rand6()}`;
  try {
    fs.mkdirSync(nodesDir(conductorDir), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(node, null, 2), 'utf8');
    // 提交点：promotions.jsonl 追加成功即视为已晋升（后续步骤失败也不会重复晋升）
    fs.appendFileSync(promotionsFile(conductorDir), `${JSON.stringify(promoRec)}\n`, 'utf8');
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    return { promoted: false, reason: 'write-failed', error: String((err && err.message) || err) };
  }
  const ids = promotionIndex(conductorDir);
  ids.add(fragmentId);
  promoIndexCache.set(libraryDir(conductorDir), { stamp: stampOf(promotionsFile(conductorDir)), ids });

  try { fs.renameSync(tmp, file); } catch { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ } }
  try { fs.appendFileSync(edgesFile(conductorDir), `${JSON.stringify(edge)}\n`, 'utf8'); } catch { /* 边写失败不影响晋升结果 */ }

  // 让 plugins/memory-path 时间线可见：追加 1 条 type:'promote' 审计事件（字段沿用 _appendHit 结构）
  let hitAppended = false;
  try {
    fs.mkdirSync(path.dirname(hitsFile(conductorDir)), { recursive: true });
    fs.appendFileSync(hitsFile(conductorDir), `${JSON.stringify({
      ts: now,
      conductorId: String(conductorId || ''),
      type: 'promote',
      fragmentId,
      taskId: String(frag.taskId || ''),
      nodeId,
      hitCount: hits,
      level: num(st.level, 1),
      reason: PROMOTED_BY,
      turnId: o.turnId != null ? String(o.turnId) : null,
    })}\n`, 'utf8');
    hitAppended = true;
  } catch { /* 审计失败不阻塞晋升/激活 */ }

  return { promoted: true, nodeId, node, hitAppended };
}

module.exports = {
  PROMOTE_HIT_THRESHOLD,
  NODE_SCHEMA,
  PROMOTED_BY,
  libraryDir,
  nodesDir,
  promotionsFile,
  edgesFile,
  nodeFile,
  hitsFile,
  promotionIndex,
  isPromoted,
  promoteFragment,
};
