'use strict';
// 会话库收藏（sessfav:changed）与会话删除（opencode 官方命令）——M8 第一块：自 orchestrator.js 外迁。
// 依赖注入：store / send / loginWhich 均由调用方传入，本文件不 require orchestrator（避免循环依赖）。
const { execFile } = require('child_process');

// 会话收藏列表（数据字段 sessFavs 不变）
function list(store) {
  const items = store.read().sessFavs || [];
  return Array.isArray(items) ? items : [];
}

// 切换收藏；事件广播由调用方注入的 send 发出（事件名与载荷由调用方给出）
function toggle(store, id, send) {
  const sid = String(id || '').trim();
  if (!sid) return { fav: false };
  const cur = list(store);
  const next = cur.includes(sid) ? cur.filter((x) => x !== sid) : [...cur, sid];
  store.patch({ sessFavs: next });
  if (typeof send === 'function') send({ id: sid, fav: next.includes(sid) });
  return { fav: next.includes(sid) };
}

// 删除一个 OpenCode 会话（opencode 官方命令）
async function removeSession(loginWhich, id) {
  const sid = String(id || '').trim();
  if (!sid) return { ok: false, error: '缺少会话ID' };
  const bin = await loginWhich('opencode');
  if (!bin) return { ok: false, error: '未找到 opencode' };
  return new Promise((resolve) => {
    execFile(bin, ['session', 'delete', sid], { timeout: 20000 }, (err, stdout, stderr) => {
      if (err) return resolve({ ok: false, error: String(stderr || err.message || '').slice(0, 300) });
      resolve({ ok: true });
    });
  });
}

module.exports = { list, toggle, removeSession };
