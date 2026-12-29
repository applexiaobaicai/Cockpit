// W12-3(M8)：orchestrator.js 的 conductor 元数据/索引外迁（conductorMetaFile / writeConductorMeta /
// conductorMessageCount / readConductorMeta / migrateLegacyConductor / loadConductors）。
// 约定：本文件导出的方法以 `this = Orchestrator 实例` 调用（orchestrator.js 保留同名转发方法，签名/返回值不变）。
// 方法体从 orchestrator.js 原样搬出，未改一字。
const fs = require('fs');
const path = require('path');

function conductorMetaFile(id) {
  return path.join(this.conductorDir(id), 'meta.json');
}

function writeConductorMeta(c) {
  if (!c || !c.id) return;
  try {
    this.writeAtomic(
      this.conductorMetaFile(c.id),
      JSON.stringify(
        {
          // W7-5：历史改惰性加载后，条数随 meta 落盘（historyCount=已写盘消息条数，messageCount=user/assistant 条数）
          schema: 3,
          id: c.id,
          name: c.name,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
          order: Number.isFinite(Number(c.order)) ? Number(c.order) : 0,
          archivedAt: c.archivedAt || null,
          historyCount: Number.isFinite(Number(c._historyWritten)) ? Number(c._historyWritten) : 0,
          messageCount: this.conductorMessageCount(c),
        },
        null,
        2,
      ),
    );
  } catch {
    /* ignore */
  }
}

// W7-5：会话条数（user/assistant）。历史已载入时按 messages 现算并记入缓存；未载入（惰性）时用 meta 回填的缓存值
function conductorMessageCount(c) {
  if (!c) return 0;
  if (c._historyLoaded === true) {
    c._messageCount = (c.messages || []).filter((m) => m && (m.role === 'user' || m.role === 'assistant')).length;
  }
  return Number.isFinite(Number(c._messageCount)) ? Number(c._messageCount) : 0;
}

function readConductorMeta(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    if (m && typeof m.id === 'string' && /^[A-Za-z0-9_.-]+$/.test(m.id)) return m;
  } catch {
    /* ignore */
  }
  return null;
}

// 兼容旧版单文件布局：conductors/<id>.json → conductors/<id>/messages.json + meta.json
function migrateLegacyConductor(id, meta) {
  const legacyFile = path.join(this.conductorsDir, `${id}.json`);
  let isLegacy = false;
  try {
    isLegacy = fs.statSync(legacyFile).isFile();
  } catch {
    isLegacy = false;
  }
  if (!isLegacy) return;
  try {
    const dir = this.conductorDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const target = this.conductorHistoryFile(id);
    let hasTarget = false;
    try {
      hasTarget = fs.statSync(target).isFile();
    } catch {
      hasTarget = false;
    }
    if (!hasTarget) {
      this.writeAtomic(target, fs.readFileSync(legacyFile, 'utf8'));
    }
    if (meta) {
      this.writeConductorMeta({ id, name: meta.name || id, createdAt: meta.createdAt || Date.now(), updatedAt: meta.updatedAt || Date.now() });
    }
    fs.rmSync(legacyFile, { force: true });
  } catch {
    /* ignore */
  }
}

function loadConductors() {
  try {
    fs.mkdirSync(this.conductorsDir, { recursive: true });
  } catch {
    /* ignore */
  }
  let idx = null;
  try {
    idx = JSON.parse(fs.readFileSync(this.conductorsIndexFile, 'utf8'));
  } catch {
    idx = null;
  }
  const list = Array.isArray(idx && idx.list)
    ? idx.list.filter((c) => c && typeof c.id === 'string' && /^[A-Za-z0-9_.-]+$/.test(c.id))
    : [];
  // 索引丢失/过期时，从各工作独立目录的 meta.json 兜底恢复
  const seen = new Set(list.map((m) => m.id));
  try {
    for (const ent of fs.readdirSync(this.conductorsDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name === '_archive' || !/^[A-Za-z0-9_.-]+$/.test(ent.name)) continue;
      if (seen.has(ent.name)) continue;
      const meta = this.readConductorMeta(this.conductorDir(ent.name));
      if (meta && meta.id === ent.name) {
        list.push(meta);
        seen.add(ent.name);
      }
    }
  } catch {
    /* ignore */
  }
  // 手动排序优先：有 order 字段按 order 升序；缺失 order 的旧数据保持索引原顺序
  const ordered = list
    .map((meta, i) => ({ meta, i, order: Number.isFinite(Number(meta.order)) ? Number(meta.order) : i }))
    .sort((a, b) => a.order - b.order || a.i - b.i)
    .map((x) => x.meta);
  this.conductors = new Map();
  for (const meta of ordered) {
    const c = this.makeConductor(meta.id, meta.name || meta.id, meta.createdAt, meta.updatedAt, meta.order);
    // W7-5：会话历史改为惰性加载（启动阶段不再同步读 conductors/<id>/messages.json）；
    // 已写盘条数与 UI 条数先从 meta.json 回填，首次真正需要历史时再由 loadConductorHistory 读入
    c._historyLoaded = false;
    c._historyWritten = Number(meta.historyCount) > 0 ? Number(meta.historyCount) : 0;
    c._messageCount = Number(meta.messageCount) > 0 ? Number(meta.messageCount) : 0;
    c.questions = this.readConductorQuestions(c.id);
    this.migrateLegacyConductor(meta.id, meta);
    this.loadConductorMemory(c);
    this.writeConductorMeta(c);
    this.conductors.set(c.id, c);
  }
  if (!this.conductors.size) {
    // 迁移旧版单工作历史（conductor-chat.json）为默认工作（id=conductor）
    const c = this.makeConductor('conductor', '工作', Date.now(), Date.now(), 0);
    try {
      const raw = JSON.parse(fs.readFileSync(this.chatFile, 'utf8'));
      const legacy = Array.isArray(raw) ? raw : Array.isArray(raw && raw.messages) ? raw.messages : [];
      c.messages = sanitizeConductorMessages(legacy);
    } catch {
      c.messages = [];
    }
    c._historyLoaded = true; // 上面已把 messages 全量装入内存，无需再读历史文件
    this.conductors.set(c.id, c);
    this.saveConductorHistory(c);
  }
  const wantActive = idx && typeof idx.activeId === 'string' ? idx.activeId : '';
  this.conductorId = this.conductors.has(wantActive) ? wantActive : [...this.conductors.keys()][0];
  this.saveConductorIndex();
}

module.exports = { conductorMetaFile, writeConductorMeta, conductorMessageCount, readConductorMeta, migrateLegacyConductor, loadConductors };
