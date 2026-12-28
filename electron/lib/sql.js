function sqlQuote(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, "''") + "'";
}

module.exports = { sqlQuote };
