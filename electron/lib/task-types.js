const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { writeAtomic } = require('./atomic-write');

/**
 * 任务类型登记表（落点 #6，工作级）
 *
 * 落盘：<conductorDir>/task-types.json（每个工作一份，不进仓库工作区）
 * 结构：{ schema:1, types:{ "<type>":{ label, zh:[…], en:[…] } }, seen:{ "<sig>":{ firstAt, count, sample } } }
 *
 * 只影响 renderForPrompt 的任务类型判定（skills.js:classifyTaskType 的登记表分支）；
 * 不参与 memory-store 的 byType 索引链路。所有读路径容错不抛、写盘失败不抛。
 */

const FILE_NAME = 'task-types.json';
const SAMPLE_LIMIT = 120;

function emptyData() {
  return { schema: 1, types: {}, seen: {} };
}

function taskTypesFile(conductorDir) {
  const dir = String(conductorDir || '').trim();
  if (!dir) return '';
  return path.join(dir, FILE_NAME);
}

// 缺失 / JSON 损坏 / 结构不合法 → { ok:false, data:<空结构> }，绝不抛
function readTaskTypes(conductorDir) {
  const file = taskTypesFile(conductorDir);
  if (!file) return { ok: false, data: emptyData() };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, data: emptyData() };
    if (!data.types || typeof data.types !== 'object' || Array.isArray(data.types)) {
      return { ok: false, data: emptyData() };
    }
    const seen = data.seen && typeof data.seen === 'object' && !Array.isArray(data.seen) ? data.seen : {};
    return { ok: true, data: { schema: Number(data.schema) || 1, types: data.types, seen } };
  } catch {
    return { ok: false, data: emptyData() };
  }
}

// 写盘失败（含目录不可写）→ 返回 false，不抛
function writeTaskTypes(conductorDir, data) {
  const file = taskTypesFile(conductorDir);
  if (!file || !data || typeof data !== 'object') return false;
  try {
    writeAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

function signatureOf(text) {
  const norm = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!norm) return '';
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

// 未匹配（uncertain/default）任务的幂等累加：同 sig → count+1，firstAt/sample 保持首次值
function recordUnmatched({ conductorDir, text, sample, now } = {}) {
  const dir = String(conductorDir || '').trim();
  if (!dir) return { added: false, count: 0, wrote: false };
  const sig = signatureOf(text);
  if (!sig) return { added: false, count: 0, wrote: false };
  const read = readTaskTypes(dir);
  const data = read.ok ? read.data : emptyData();
  const seen = { ...(data.seen || {}) };
  const prev = seen[sig];
  const ts = now == null ? Date.now() : now;
  const firstAt = prev && prev.firstAt ? prev.firstAt : new Date(ts).toISOString();
  const count = prev && Number.isFinite(prev.count) ? prev.count + 1 : 1;
  const prevSample = prev && typeof prev.sample === 'string' ? prev.sample : '';
  const picked = String(sample == null ? text == null ? '' : text : sample || '').slice(0, SAMPLE_LIMIT);
  seen[sig] = { firstAt, count, sample: prevSample || picked };
  const wrote = writeTaskTypes(dir, {
    schema: 1,
    types: data.types && typeof data.types === 'object' ? data.types : {},
    seen,
  });
  return { added: !prev, count, wrote };
}

module.exports = { taskTypesFile, readTaskTypes, writeTaskTypes, recordUnmatched };
