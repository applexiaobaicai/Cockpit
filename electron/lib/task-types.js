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

// 进程级读缓存：文件绝对路径 -> { mtimeMs, size, data }（mtime+size 均相同才命中）
const readCache = new Map();

// 返回深拷贝，避免调用方改写缓存副本
function cloneData(data) {
  return JSON.parse(JSON.stringify(data));
}

function emptyData() {
  return { schema: 1, types: {}, seen: {} };
}

function taskTypesFile(conductorDir) {
  const dir = String(conductorDir || '').trim();
  if (!dir) return '';
  return path.join(dir, FILE_NAME);
}

// 缺失 / JSON 损坏 / 结构不合法 → { ok:false, data:<空结构> }，绝不抛
// 进程内 mtime+size 缓存（命中直接返回缓存深拷贝，避免调用方改坏缓存）；stat 失败/内容非法一律回退原语义
function readTaskTypes(conductorDir) {
  const file = taskTypesFile(conductorDir);
  if (!file) return { ok: false, data: emptyData() };
  const key = path.resolve(file);
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    readCache.delete(key); // 文件不存在/stat 失败 → 清掉旧缓存，行为与无缓存一致
    return { ok: false, data: emptyData() };
  }
  try {
    const hit = readCache.get(key);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      return { ok: true, data: cloneData(hit.data) };
    }
  } catch { /* 缓存比对异常 → 走重新读盘 */ }
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      readCache.delete(key);
      return { ok: false, data: emptyData() };
    }
    if (!data.types || typeof data.types !== 'object' || Array.isArray(data.types)) {
      readCache.delete(key);
      return { ok: false, data: emptyData() };
    }
    const seen = data.seen && typeof data.seen === 'object' && !Array.isArray(data.seen) ? data.seen : {};
    const normalized = { schema: Number(data.schema) || 1, types: data.types, seen };
    readCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, data: normalized });
    return { ok: true, data: cloneData(normalized) };
  } catch {
    readCache.delete(key); // 内容非法（如非法 JSON）→ 不留脏缓存
    return { ok: false, data: emptyData() };
  }
}

// 仅供自测使用：清空进程级读缓存（下划线前缀表明内部用途，不改动既有导出语义）
function _resetTaskTypesCache() {
  readCache.clear();
}

// 写盘失败（含目录不可写）→ 返回 false，不抛
function writeTaskTypes(conductorDir, data) {
  const file = taskTypesFile(conductorDir);
  if (!file || !data || typeof data !== 'object') return false;
  try {
    writeAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
    readCache.delete(path.resolve(file)); // 写盘成功即主动失效缓存，消除「同毫秒 + 同长度覆盖读到旧值」窗口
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

module.exports = { taskTypesFile, readTaskTypes, writeTaskTypes, recordUnmatched, _resetTaskTypesCache };
