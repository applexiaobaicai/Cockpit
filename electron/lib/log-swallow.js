function swallow(tag, e) {
  try { console.error(`[swallowed:${tag}]`, (e && e.stack) || e); } catch { /* ignore */ }
}

module.exports = { swallow };
