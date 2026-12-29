// W12-3(M8)：orchestrator.js 的 DB 直读方法外迁（runDb / dbMessages）。
// 约定：本文件导出的方法以 `this = Orchestrator 实例` 调用（orchestrator.js 保留同名转发方法，签名/返回值不变）。
// 方法体从 orchestrator.js 原样搬出，未改一字。
const { sqlQuote } = require('../sql');
const opencodeDb = require('../opencode-db');

async function runDb(sql) {
  const r = await opencodeDb.runSql(String(sql));
  return r && Array.isArray(r.rows) ? r.rows : [];
}

async function dbMessages(sessionId, limit = 60) {
  const rawSid = String(sessionId || '');
  if (!rawSid) return [];
  const sid = sqlQuote(rawSid);
  const ms = await this.runDb(`SELECT id, data FROM message WHERE session_id=${sid} ORDER BY time_created ASC`);
  const ps = await this.runDb(`SELECT message_id, data FROM part WHERE session_id=${sid} ORDER BY time_created ASC`);
  const partsByMsg = {};
  for (const p of ps) {
    let d;
    try {
      d = JSON.parse(p.data);
    } catch {
      continue;
    }
    if (!p.message_id) continue;
    (partsByMsg[p.message_id] = partsByMsg[p.message_id] || []).push(d);
  }
  const out = [];
  for (const m of ms) {
    let d;
    try {
      d = JSON.parse(m.data);
    } catch {
      continue;
    }
    const role = d.role || d.type || '';
    if (role !== 'user' && role !== 'assistant') continue;
    const parts = partsByMsg[m.id] || [];
    const text = parts
      .filter((x) => x && x.type === 'text' && typeof x.text === 'string')
      .map((x) => x.text)
      .join('\n');
    if (!text || !text.trim()) continue;
    let display = text.trim();
    if (role === 'user') display = display.replace(/^["“”'\s]*【语言铁律｜[\s\S]*?】\n?/, '').trim();
    if (!display) continue;
    out.push({ id: m.id, role, text: display });
  }
  return out.slice(-Math.max(1, Math.min(200, Number(limit) || 60)));
}

module.exports = { runDb, dbMessages };
