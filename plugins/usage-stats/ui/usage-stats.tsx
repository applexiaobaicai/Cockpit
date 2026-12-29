import { useCallback, useEffect, useState } from 'react';
import './usage-stats.css';

const api = () => window.devdeck;

// 本插件内联的用量类型与格式化工具（原 src/usage.ts 的副本，输出口径完全一致；插件目录保持自洽）
interface UsageInfo {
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

function fmtTokens(n?: number | null): string {
  if (n === null || n === undefined) return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  if (v >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(v));
}

function fmtPct(rate?: number | null): string {
  if (rate === null || rate === undefined) return '—';
  const v = Number(rate);
  if (!Number.isFinite(v)) return '—';
  return (v * 100).toFixed(1) + '%';
}

function fmtCost(cost?: number | null): string {
  if (cost === null || cost === undefined) return '';
  const v = Number(cost);
  if (!Number.isFinite(v)) return '';
  return '$' + v.toFixed(4);
}

interface UsageRun {
  id: string;
  title: string;
  project: string;
  tool: string;
  status: string;
  conductorId?: string;
  startedAt?: number;
  endedAt?: number | null;
  usage?: UsageInfo | null;
}

interface UsageSummary {
  runs: number;
  runsWithUsage: number;
  runsWithoutUsage: number;
  steps: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  contextTokens: number;
  latestContextTokens: number | null;
  cacheHitRate: number | null;
  cost?: number;
}

const STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  done: '已完成',
  error: '失败',
  aborted: '已中止',
  interrupted: '已中断',
  queued: '排队中',
};

export default function UsageStatsPanel({ toast }: { toast?: (msg: string, err?: boolean) => void }) {
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [runs, setRuns] = useState<UsageRun[]>([]);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(
    async (silent = false) => {
      try {
        const r = (await api().plugins.call('usage-stats', 'getUsage', {
          includeRuns: true,
          limit: 60,
        })) as { summary?: UsageSummary; runs?: UsageRun[] } | null;
        // 值未变化就不 setState（避免每 5s 一次无意义重渲染）
        setSummary((prev) => (JSON.stringify(prev) === JSON.stringify(r?.summary || null) ? prev : (r?.summary || null)));
        setRuns((prev) => (JSON.stringify(prev) === JSON.stringify(Array.isArray(r?.runs) ? r.runs : []) ? prev : (Array.isArray(r?.runs) ? r.runs : [])));
        setErr('');
      } catch (e: any) {
        const msg = String(e?.message || e);
        setErr(msg);
        if (!silent) toast?.('读取用量统计失败：' + msg, true);
      } finally {
        setLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    load();
    const off = api()?.plugins?.onUpdate?.((e: any) => {
      if (e && e.pluginId === 'usage-stats') load(true);
    });
    const t = window.setInterval(() => load(true), 5000);
    return () => {
      if (typeof off === 'function') off();
      window.clearInterval(t);
    };
  }, [load]);

  const s = summary;
  const withUsage = runs.filter((r) => r.usage);

  return (
    <div className="usage-stats">
      <div className="usage-head">
        <div>
          <div className="usage-sec-title">用量统计</div>
          <div className="usage-muted">
            任务运行日志解析：上下文占用、缓存命中率与 token 明细（口径见 usage.js）。
          </div>
        </div>
        <div className="usage-spacer" />
        <button className="usage-btn small" onClick={() => load()} disabled={loading}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {err && <div className="usage-err">读取失败：{err}（请确认 usage-stats 插件已启用）</div>}

      {s && (
        <>
          <div className="usage-cards">
            <div className="usage-card">
              <div className="usage-muted">整体缓存命中率</div>
              <div className="usage-card-val">{fmtPct(s.cacheHitRate)}</div>
              <div className="usage-muted usage-mono">
                输入缓存（缓存读） {fmtTokens(s.cacheRead)}
              </div>
              <div className="usage-muted usage-mono">
                输出缓存（缓存写） {fmtTokens(s.cacheWrite)}
              </div>
              <div className="usage-muted usage-mono">
                输入 {fmtTokens(s.input)}
              </div>
            </div>
            <div className="usage-card">
              <div className="usage-muted">上下文 tokens（累计）</div>
              <div className="usage-card-val">{fmtTokens(s.contextTokens)}</div>
              <div className="usage-muted usage-mono">
                最近一次 {fmtTokens(s.latestContextTokens)} · 总计 {fmtTokens(s.total)}
                {fmtCost(s.cost) ? ` · ${fmtCost(s.cost)}` : ''}
              </div>
            </div>
            <div className="usage-card">
              <div className="usage-muted">Runs 覆盖</div>
              <div className="usage-card-val">
                {s.runsWithUsage}/{s.runs}
              </div>
              <div className="usage-muted usage-mono">
                {s.steps} 步 · 输出 {fmtTokens(s.output)} · 推理 {fmtTokens(s.reasoning)}
              </div>
            </div>
          </div>

          <div className="usage-runs-head">
            <div className="usage-sec-title">按运行明细</div>
            <div className="usage-spacer" />
            <span className="usage-muted">有用量 {withUsage.length} / {runs.length}</span>
          </div>
          <div className="usage-run-list">
            {runs.length === 0 && <div className="usage-muted" style={{ padding: 8 }}>暂无运行记录。</div>}
            {runs.map((r) => (
              <div key={r.id} className={'usage-run-row' + (r.usage ? '' : ' no-usage')}>
                <div className="usage-run-head">
                  <span className="usage-pill">{STATUS_LABEL[r.status] || r.status || '-'}</span>
                  <span className="usage-run-title">{r.title || r.id}</span>
                  <span className="usage-pill">{r.tool || 'opencode'}</span>
                  <div className="usage-spacer" />
                  <span className="usage-muted usage-mono">{r.conductorId || 'conductor'}</span>
                </div>
                {r.usage ? (
                  <div className="usage-metrics" title={`${r.id}\n${r.project || ''}`}>
                    <span className="usage-chip">
                      缓存命中 <b>{fmtPct(r.usage.cacheHitRate)}</b>
                    </span>
                    <span className="usage-chip">
                      输入缓存（缓存读） <b>{fmtTokens(r.usage.cacheRead)}</b>
                    </span>
                    <span className="usage-chip">
                      输出缓存（缓存写） <b>{fmtTokens(r.usage.cacheWrite)}</b>
                    </span>
                    <span className="usage-chip">
                      上下文 <b>{fmtTokens(r.usage.contextTokens)}</b>
                    </span>
                    <span className="usage-muted">
                      {r.usage.steps} 步 · 总计 {fmtTokens(r.usage.total)}
                      {fmtCost(r.usage.cost) ? ` · ${fmtCost(r.usage.cost)}` : ''}
                    </span>
                  </div>
                ) : (
                  <div className="usage-metrics usage-muted">
                    {r.status === 'running' ? '用量统计中…（结束时解析日志）' : '暂无用量数据（日志无 usage 事件）'}
                  </div>
                )}
              </div>
            ))}
          </div>
        </>
      )}
      {!s && !err && !loading && <div className="usage-empty">暂无用量汇总。</div>}
    </div>
  );
}
