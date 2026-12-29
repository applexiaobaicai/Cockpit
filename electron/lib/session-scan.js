const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const tools = require('./tools');
const { sqlQuote } = require('./sql');
const opencodeDb = require('./opencode-db');

const SECRET_RE = /(?:api[_-]?key|secret[_-]?key|access[_-]?token|password|passwd|credential|authorization:\s*bearer|BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY|AKIA[0-9A-Z]{16}|xox[baprs]-)/i;

function normPath(p) {
  if (!p) return '';
  return path.resolve(String(p)).replace(/\/+$/, '') || '/';
}

function looksSecret(text) {
  const t = String(text || '');
  if (!t) return false;
  if (SECRET_RE.test(t)) return true;
  const envish = t.split(/\r?\n/).filter((l) => /^[A-Z][A-Z0-9_]{2,}=./.test(l.trim())).length;
  return envish >= 6;
}

function truncate(text, n) {
  const t = String(text || '').replace(/\u0000/g, '').trim();
  if (t.length <= n) return t;
  return t.slice(0, n).trimEnd() + '…';
}

function stripUserQuery(text) {
  const t = String(text || '');
  const m = t.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (m) return m[1].trim();
  return t.replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, '').trim();
}

function parentDirs(projectDir, levels) {
  const out = [];
  let cur = normPath(projectDir);
  for (let i = 0; i < levels; i++) {
    const next = path.dirname(cur);
    if (!next || next === cur) break;
    if (next === '/' || next === os.homedir()) break;
    out.push(next);
    cur = next;
  }
  return out;
}

async function listOpenCodeSessions(projectDir) {
  const proj = normPath(projectDir);
  if (!proj) return { sessions: [], error: '未选择工程' };
  const parents = parentDirs(proj, 2);
  const conds = [
    `directory = ${sqlQuote(proj)}`,
    `directory LIKE ${sqlQuote(proj + '/%')}`,
  ];
  for (const par of parents) conds.push(`directory = ${sqlQuote(par)}`);
  const sql = `
    SELECT s.id, s.title, s.directory, s.time_created, s.time_updated, s.parent_id, s.agent, s.model,
      (SELECT COUNT(*) FROM todo t WHERE t.session_id = s.id) AS todoCount,
      (SELECT COUNT(*) FROM todo t WHERE t.session_id = s.id AND t.status IN ('pending','in_progress')) AS pendingCount
    FROM session s
    WHERE (${conds.join(' OR ')})
    ORDER BY CASE WHEN s.parent_id IS NULL OR s.parent_id = '' THEN 0 ELSE 1 END, s.time_updated DESC
    LIMIT 80
  `.replace(/\s+/g, ' ').trim();
  const q = await opencodeDb.runSql(sql);
  if (!q.ok) return { sessions: [], error: q.error || 'OpenCode 会话扫描失败' };
  const sessions = q.rows.map((r) => ({
    id: r.id,
    title: r.title || r.id,
    directory: r.directory || '',
    createdAt: Number(r.time_created) || 0,
    updatedAt: r.time_updated ? new Date(Number(r.time_updated)).toISOString() : '',
    todoCount: Number(r.todoCount || 0),
    pendingCount: Number(r.pendingCount || 0),
    parentId: r.parent_id || null,
    agent: r.agent || '',
  }));
  return { sessions, error: '' };
}

/** 汇总所有工程/工作区的 OpenCode 会话，映射到所属 root；支持按标题/目录搜索 */
async function listAllSessions(roots, search) {
  const sql = `
    SELECT s.id, s.title, s.directory, s.time_created, s.time_updated, s.parent_id, s.agent,
      COUNT(t.session_id) AS todoCount,
      SUM(CASE WHEN t.status IN ('pending','in_progress') THEN 1 ELSE 0 END) AS pendingCount
    FROM (SELECT * FROM session ORDER BY time_updated DESC LIMIT 600) s
    LEFT JOIN todo t ON t.session_id = s.id
    GROUP BY s.id
    ORDER BY s.time_updated DESC
  `.replace(/\s+/g, ' ').trim();
  const q = await opencodeDb.runSql(sql);
  if (!q.ok) return { sessions: [], error: q.error || '会话扫描失败' };
  const rootArr = (roots || []).map(normPath).filter(Boolean);
  const sessions = q.rows.map((r) => {
    const dir = String(r.directory || '');
    const project = rootArr.find((root) => dir === root || dir.startsWith(root + '/')) || null;
    return {
      id: r.id,
      title: r.title || r.id,
      directory: dir,
      project,
      createdAt: Number(r.time_created) || 0,
      updatedAt: Number(r.time_updated) || 0,
      todoCount: Number(r.todoCount || 0),
      pendingCount: Number(r.pendingCount || 0),
      agent: r.agent || '',
    };
  });
  const s = String(search || '').trim().toLowerCase();
  const filtered = s
    ? sessions.filter((x) => (x.title || '').toLowerCase().includes(s) || (x.directory || '').toLowerCase().includes(s))
    : sessions;
  return { sessions: filtered, error: '' };
}

/**
 * 当前终端对应的 OpenCode 会话。
 * 只在「该会话创建于终端启动之后」时才认定为当前会话（sinceMs），
 * 否则返回 null —— 绝不拿别人的旧会话来冒充，避免收藏错数据。
 */
async function latestOpenCodeSession(projectDir, sinceMs) {
  const proj = normPath(projectDir);
  if (!proj) return { session: null, error: '未选择工程' };
  const since = Number(sinceMs) || 0;
  const sql = `
    SELECT id, title, directory, time_created, time_updated
    FROM session
    WHERE directory = ${sqlQuote(proj)} AND (parent_id IS NULL OR parent_id = '')
    ORDER BY time_created DESC
    LIMIT 20
  `.replace(/\s+/g, ' ').trim();
  const q = await opencodeDb.runSql(sql);
  if (!q.ok) return { session: null, error: q.error || 'OpenCode 会话扫描失败' };
  const rows = q.rows.map((r) => ({
    id: r.id,
    title: r.title || r.id,
    directory: r.directory || '',
    createdAt: Number(r.time_created) || 0,
    updatedAt: Number(r.time_updated) || 0,
  }));
  const session = since ? rows.find((r) => r.createdAt >= since) || null : rows[0] || null;
  return { session, error: '' };
}

function cursorProjectSlug(dir) {
  return normPath(dir).replace(/^\/+/, '').replace(/\//g, '-');
}

function findTranscriptRoots(projectDir) {
  const base = path.join(os.homedir(), '.cursor', 'projects');
  const roots = [];
  if (!fs.existsSync(base)) return roots;
  const chain = [normPath(projectDir), ...parentDirs(projectDir, 6)];
  for (const d of chain) {
    const slug = cursorProjectSlug(d);
    const tdir = path.join(base, slug, 'agent-transcripts');
    if (fs.existsSync(tdir) && !roots.includes(tdir)) roots.push(tdir);
    if (roots.length && d === normPath(projectDir)) break;
  }
  const exact = path.join(base, cursorProjectSlug(projectDir), 'agent-transcripts');
  if (fs.existsSync(exact)) return [exact];
  return roots;
}

function collectTranscriptEntries(root) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(root); } catch { return out; }
  for (const name of names) {
    const p = path.join(root, name);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (st.isFile() && name.endsWith('.jsonl')) {
      out.push({ id: name.replace(/\.jsonl$/, ''), path: p, mtime: st.mtimeMs });
    } else if (st.isDirectory()) {
      const nested = path.join(p, `${name}.jsonl`);
      if (fs.existsSync(nested)) {
        let ns;
        try { ns = fs.statSync(nested); } catch { ns = st; }
        out.push({ id: name, path: nested, mtime: ns.mtimeMs });
      } else {
        try {
          const kids = fs.readdirSync(p).filter((n) => n.endsWith('.jsonl'));
          if (kids[0]) {
            const kp = path.join(p, kids[0]);
            const ks = fs.statSync(kp);
            out.push({ id: name, path: kp, mtime: ks.mtimeMs });
          }
        } catch { /* ignore */ }
      }
    }
  }
  return out;
}

function collectMessageTexts(obj, onlyRole) {
  const out = [];
  if (!obj || typeof obj !== 'object') return out;
  const role = obj.role || obj.type || '';
  if (onlyRole && role && role !== onlyRole) return out;
  const msg = obj.message || obj;
  let content = msg.content != null ? msg.content : obj.content;
  if (typeof content === 'string') {
    if (!looksSecret(content)) out.push(content);
    return out;
  }
  if (Array.isArray(content)) {
    for (const c of content) {
      if (!c) continue;
      if (typeof c === 'string') {
        if (!looksSecret(c)) out.push(c);
      } else if (c.type === 'text' && typeof c.text === 'string') {
        if (!looksSecret(c.text)) out.push(c.text);
      }
    }
  }
  if (typeof obj.text === 'string' && !looksSecret(obj.text)) out.push(obj.text);
  return out;
}

function cheapTranscriptTitle(filePath, fallback) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(8192);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const chunk = buf.slice(0, n).toString('utf8');
    const line = chunk.split(/\r?\n/).find(Boolean);
    if (!line) return fallback;
    const obj = JSON.parse(line);
    const texts = collectMessageTexts(obj, 'user');
    if (texts[0]) return truncate(stripUserQuery(texts[0]).replace(/\s+/g, ' '), 60);
  } catch { /* ignore */ }
  return fallback;
}

function listCursorTranscripts(projectDir) {
  const roots = findTranscriptRoots(projectDir);
  if (!roots.length) return { transcripts: [], error: '未找到对应的 Cursor agent-transcripts 目录' };
  const entries = [];
  for (const r of roots) entries.push(...collectTranscriptEntries(r));
  entries.sort((a, b) => b.mtime - a.mtime);
  const transcripts = entries.slice(0, 40).map((e) => ({
    id: e.id,
    title: cheapTranscriptTitle(e.path, e.id),
    updatedAt: new Date(e.mtime).toISOString(),
    path: e.path,
  }));
  return { transcripts, error: '' };
}

module.exports = {
  listOpenCodeSessions,
  listAllSessions,
  latestOpenCodeSession,
  listCursorTranscripts,
};
