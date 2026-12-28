const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const tools = require('./tools');

// OpenCode 数据库访问的唯一实现（W6-1 / M10）。
// 候选路径列表沿用改造前两份实现的合集（硬编码路径属 M11，已移出本批，保持原样）。

function findSqlite3() {
  for (const c of ['/usr/bin/sqlite3', '/opt/homebrew/bin/sqlite3', '/usr/local/bin/sqlite3']) {
    if (fs.existsSync(c)) return c;
  }
  return 'sqlite3';
}

function findOpenCodeDb() {
  const cands = [
    path.join(os.homedir(), '.local/share/opencode/opencode.db'),
    '/Users/shenyong/.local/share/opencode/opencode.db',
  ];
  const seen = new Set();
  for (const p of cands) {
    if (seen.has(p)) continue;
    seen.add(p);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function runExec(bin, args, opts) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 20000, maxBuffer: 32 * 1024 * 1024, ...(opts || {}) }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code || 1 : 0, stdout: stdout || '', stderr: stderr || '', error: err ? err.message : '' });
    });
  });
}

async function runSql(sql) {
  const db = findOpenCodeDb();
  if (!db) return { ok: false, error: '未找到 OpenCode 数据库', rows: [] };
  const bin = findSqlite3();
  const uri = `file:${db}?mode=ro`;
  let r = await runExec(bin, ['-json', '-readonly', uri, sql]);
  if (r.code !== 0) {
    r = await runExec(bin, ['-json', '-readonly', db, sql]);
  }
  if (r.code !== 0) {
    const fb = await tools.runShell(`opencode db --format json ${JSON.stringify(sql)}`, os.homedir(), 20000);
    if (fb.code === 0) {
      try {
        const rows = fb.stdout.trim() ? JSON.parse(fb.stdout) : [];
        return { ok: true, rows: Array.isArray(rows) ? rows : [], error: '' };
      } catch (e) {
        return { ok: false, error: 'OpenCode db 输出无法解析', rows: [] };
      }
    }
    const msg = (r.stderr || r.error || fb.stderr || 'sqlite 查询失败').trim();
    return { ok: false, error: msg, rows: [] };
  }
  try {
    const rows = r.stdout.trim() ? JSON.parse(r.stdout) : [];
    return { ok: true, rows: Array.isArray(rows) ? rows : [], error: '' };
  } catch {
    return { ok: false, error: 'sqlite JSON 解析失败', rows: [] };
  }
}

module.exports = {
  findSqlite3,
  findOpenCodeDb,
  runExec,
  runSql,
};
