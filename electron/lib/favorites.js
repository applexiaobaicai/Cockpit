const store = require('./store');

/** 每个工程一份独立的会话收藏夹，存于应用自己的 store（不污染工程目录） */
function list(dir) {
  if (!dir) return [];
  const s = store.read();
  const items = (s.favorites && s.favorites[dir]) || [];
  return Array.isArray(items) ? items : [];
}

function write(dir, items) {
  const s = store.read();
  const favorites = { ...(s.favorites || {}), [dir]: items };
  store.patch({ favorites });
  return items;
}

function newId() {
  return 'fav_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function add(dir, item) {
  const sid = String((item && item.sessionId) || '').trim();
  if (!dir) throw new Error('缺少工程目录');
  if (!sid) throw new Error('缺少 sessionId');
  const items = list(dir);
  if (items.some((x) => x.sessionId === sid)) return items;
  const rec = {
    id: newId(),
    sessionId: sid,
    agent: String(item.agent || 'opencode'),
    title: String(item.title || sid),
    dir: String(item.dir || ''),
    branch: String(item.branch || ''),
    note: String(item.note || ''),
    customTitle: false,
    addedAt: new Date().toISOString(),
  };
  return write(dir, [rec, ...items]);
}

function update(dir, id, patch) {
  const items = list(dir).map((x) => {
    if (x.id !== id) return x;
    const next = { ...x, ...patch, id: x.id, sessionId: x.sessionId };
    // 用户手动改过名，就不再跟随会话实时标题
    if (patch && patch.title != null) next.customTitle = true;
    return next;
  });
  return write(dir, items);
}

function remove(dir, id) {
  return write(dir, list(dir).filter((x) => x.id !== id));
}

function removeBySession(dir, sessionId) {
  return write(dir, list(dir).filter((x) => x.sessionId !== sessionId));
}

module.exports = { list, add, update, remove, removeBySession, write };
