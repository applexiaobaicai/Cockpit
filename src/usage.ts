export interface UsageInfo {
  steps: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  contextTokens: number;
  cacheHitRate: number | null;
  lastStepTokens?: any;
  cost?: number;
}

export function fmtTokens(n?: number | null): string {
  if (n === null || n === undefined) return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  if (v >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(v));
}

export function fmtPct(rate?: number | null): string {
  if (rate === null || rate === undefined) return '—';
  const v = Number(rate);
  if (!Number.isFinite(v)) return '—';
  return (v * 100).toFixed(1) + '%';
}

export function fmtCost(cost?: number | null): string {
  if (cost === null || cost === undefined) return '';
  const v = Number(cost);
  if (!Number.isFinite(v)) return '';
  return '$' + v.toFixed(4);
}

export function usageTip(u?: UsageInfo | null): string {
  if (!u) return '';
  const parts = [
    `步数 ${u.steps ?? 0}`,
    `输入 ${fmtTokens(u.input)}`,
    `输出 ${fmtTokens(u.output)}`,
    `推理 ${fmtTokens(u.reasoning)}`,
    `输入缓存（缓存读） ${fmtTokens(u.cacheRead)}`,
    `输出缓存（缓存写） ${fmtTokens(u.cacheWrite)}`,
    `总计 ${fmtTokens(u.total)}`,
    `上下文 ${fmtTokens(u.contextTokens)}`,
    `缓存命中 ${fmtPct(u.cacheHitRate)}`,
  ];
  const cost = fmtCost(u.cost);
  if (cost) parts.push(`费用 ${cost}`);
  return parts.join(' · ');
}
