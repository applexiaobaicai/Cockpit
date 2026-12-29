/**
 * 用量统计插件
 * 动作：
 * - getUsage({ conductorId?, limit?, includeRuns? }) → { summary, runs }
 * - getSummary({ conductorId? }) → summary
 * 口径见 electron/lib/usage.js 顶部注释：
 * - contextTokens: 最近一步 input + cache.read + cache.write
 * - cacheHitRate: cache.read / (input + cache.read + cache.write)，分母 0 为 null
 * - 无 usage 的 run 为 null（不伪造 0）
 */

function pickRun(r) {
  return {
    id: r.id,
    title: r.title || '',
    project: r.project || '',
    tool: r.tool || '',
    status: r.status || '',
    conductorId: r.conductorId || 'conductor',
    parentId: r.parentId || null,
    startedAt: r.startedAt || 0,
    endedAt: r.endedAt || null,
    usage: r.usage || null,
  };
}

module.exports.activate = function activate(ctx) {
  ctx.handle('getUsage', (payload) => {
    const opts = payload && typeof payload === 'object' ? payload : {};
    const conductorId = opts.conductorId ? String(opts.conductorId) : '';
    // 优先用宿主的轻量投影（不含 result/resultFile，不触发 existsSync）；旧宿主无该方法时回退 ctx.runs
    const raw =
      typeof ctx.runsSummary === 'function'
        ? ctx.runsSummary(conductorId) || []
        : (ctx.runs ? ctx.runs(conductorId) : []) || [];
    let runs = raw.map(pickRun);
    const limit = Number(opts.limit);
    if (Number.isFinite(limit) && limit > 0) runs = runs.slice(0, Math.floor(limit));
    const summary = ctx.usageSummary ? ctx.usageSummary(conductorId) : null;
    if (opts.includeRuns === false) return { summary };
    return { summary, runs };
  });

  ctx.handle('getSummary', (payload) => {
    const conductorId = payload && payload.conductorId ? String(payload.conductorId) : '';
    return ctx.usageSummary ? ctx.usageSummary(conductorId) : null;
  });

  ctx.log('usage-stats plugin activated');
  return function deactivate() {
    ctx.log('usage-stats plugin deactivated');
  };
};
