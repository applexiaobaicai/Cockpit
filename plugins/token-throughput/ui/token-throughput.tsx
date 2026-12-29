import { useCallback, useEffect, useState } from 'react';
import './token-throughput.css';

const api = () => window.devdeck;

// 本插件内联的格式化工具（原 src/usage.ts 的副本，输出口径完全一致；插件目录保持自洽）
function fmtTokens(n?: number | null): string {
  if (n === null || n === undefined) return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  if (v >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(v));
}

interface ThroughputRun {
  runId: string;
  title: string;
  status: string;
  tokensPerSec: number;
  outputTokens: number;
  lastUsageAt: number | null;
}

interface ThroughputPoint {
  ts: number;
  tokensPerSec: number;
}

interface ThroughputResult {
  nowTokensPerSec: number;
  windowSec: number;
  windows?: { w5?: number; w15?: number; w60?: number };
  activeRuns?: ThroughputRun[];
  series?: ThroughputPoint[];
  granularityMs?: number;
  idle?: boolean;
  conductorId?: string;
  at?: number;
}

const WINDOW_OPTIONS = [5, 15, 60] as const;

const STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  done: '已完成',
  error: '失败',
  aborted: '已中止',
  interrupted: '已中断',
  queued: '排队中',
};

function fmtRate(n?: number | null): string {
  if (n === null || n === undefined) return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(v * 10) / 10);
}

function fmtAgo(ts?: number | null): string {
  if (!ts) return '—';
  const d = Date.now() - ts;
  if (d < 1000) return '刚刚';
  if (d < 60000) return Math.round(d / 1000) + 's 前';
  return Math.round(d / 60000) + 'm 前';
}

// 内联 SVG 折线：最近 60s、2s 粒度（30 点）
function Sparkline({ series, peak }: { series: ThroughputPoint[]; peak: number }) {
  const W = 600;
  const H = 120;
  const PAD = 6;
  const n = series.length;
  const pts = series.map((p, i) => {
    const x = n <= 1 ? 0 : (i / (n - 1)) * W;
    const v = Math.max(0, Number(p.tokensPerSec) || 0);
    const y = H - PAD - (v / peak) * (H - PAD * 2);
    return { x, y };
  });
  const line = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const area = pts.length ? `0,${H} ${line} ${W},${H}` : '';
  return (
    <svg
      className="tput-spark"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      role="img"
      aria-label="最近 60s token 吞吐量曲线"
    >
      <line x1="0" y1={H - PAD} x2={W} y2={H - PAD} className="tput-spark-axis" vectorEffect="non-scaling-stroke" />
      {area && <polygon points={area} className="tput-spark-area" />}
      <polyline points={line} className="tput-spark-line" fill="none" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export default function TokenThroughputPanel({ toast }: { toast?: (msg: string, err?: boolean) => void }) {
  const [windowSec, setWindowSec] = useState<number>(15);
  const [data, setData] = useState<ThroughputResult | null>(null);
  const [conductorId, setConductorId] = useState('');
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(
    async (silent = false) => {
      try {
        // 当前工作（conductor）→ 只读它自己的 runs
        let cid = '';
        try {
          const c: any = await api()?.orchestrator?.conductors?.();
          cid = c && c.activeId ? String(c.activeId) : '';
        } catch {
          cid = '';
        }
        if (cid) setConductorId(cid);
        const r = (await api().plugins.call('token-throughput', 'getThroughput', {
          conductorId: cid || undefined,
          window: windowSec,
        })) as ThroughputResult | null;
        // 值未变化就不 setState（避免每 2s 一次无意义重渲染）
        setData((prev) => (JSON.stringify(prev) === JSON.stringify(r || null) ? prev : (r || null)));
        setErr('');
      } catch (e: any) {
        const msg = String(e?.message || e);
        setErr(msg);
        if (!silent) toast?.('读取 token 吞吐量失败：' + msg, true);
      } finally {
        setLoading(false);
      }
    },
    [toast, windowSec],
  );

  useEffect(() => {
    load();
    const off = api().plugins.onUpdate((e: any) => {
      if (e && e.pluginId === 'token-throughput') load(true);
    });
    return () => {
      if (typeof off === 'function') off();
    };
  }, [load]);

  const d = data;
  const idle = d ? !!d.idle : true;
  const series = d && Array.isArray(d.series) ? d.series : [];
  const activeRuns = d && Array.isArray(d.activeRuns) ? d.activeRuns : [];
  const maxRate = series.reduce((m, p) => Math.max(m, Number(p.tokensPerSec) || 0), 0);
  const peak = Math.max(maxRate, Number(d?.nowTokensPerSec) || 0, 1);
  const granSec = Math.max(1, Math.round((d?.granularityMs || 2000) / 1000));

  return (
    <div className="tput-panel">
      <div className="tput-head">
        <div>
          <div className="tput-sec-title">Token 吞吐量</div>
          <div className="tput-muted">
            实时统计正在运行的任务每秒产出 token（数据源：运行日志带时间戳的 [usage] 行；口径 = output tokens / 秒）
          </div>
        </div>
        <div className="tput-spacer" />
        <div className="tput-win-switch" role="group" aria-label="滑动窗口">
          {WINDOW_OPTIONS.map((w) => (
            <button
              key={w}
              className={'tput-btn small' + (windowSec === w ? ' primary' : '')}
              onClick={() => setWindowSec(w)}
            >
              {w}s
            </button>
          ))}
        </div>
        <button className="tput-btn small" onClick={() => load()} disabled={loading}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {err && <div className="tput-err">读取失败：{err}（请确认 token-throughput 插件已启用）</div>}

      <div className="tput-cards">
        <div className="tput-card">
          <div className="tput-muted">当前吞吐（{d?.windowSec || windowSec}s 窗口）</div>
          <div className="tput-card-val tput-big">
            {fmtRate(d?.nowTokensPerSec)} <span className="tput-unit">tok/s</span>
          </div>
          <div className="tput-muted tput-mono">{idle ? '窗口内暂无 usage 行（idle）' : '滑动窗口内 output tokens / 秒'}</div>
        </div>
        <div className="tput-card">
          <div className="tput-muted">5s / 15s / 60s</div>
          <div className="tput-card-val tput-win-vals">
            {fmtRate(d?.windows?.w5)} / {fmtRate(d?.windows?.w15)} / {fmtRate(d?.windows?.w60)}
          </div>
          <div className="tput-muted tput-mono">tok/s</div>
        </div>
        <div className="tput-card">
          <div className="tput-muted">活跃运行</div>
          <div className="tput-card-val">{activeRuns.length}</div>
          <div className="tput-muted tput-mono">工作：{conductorId || d?.conductorId || '—'}</div>
        </div>
      </div>

      <div className="tput-chart">
        <div className="tput-runs-head">
          <div className="tput-sec-title">最近 60s 吞吐曲线</div>
          <div className="tput-spacer" />
          <span className="tput-muted tput-mono">
            峰值 {fmtRate(maxRate)} tok/s · 粒度 {granSec}s
          </span>
        </div>
        {series.length ? (
          <>
            <Sparkline series={series} peak={peak} />
            <div className="tput-axis-labels tput-muted tput-mono">
              <span>60s 前</span>
              <span>30s</span>
              <span>现在</span>
            </div>
          </>
        ) : (
          <div className="tput-muted" style={{ padding: 8 }}>
            暂无序列数据。
          </div>
        )}
      </div>

      <div className="tput-runs-head">
        <div className="tput-sec-title">活跃运行</div>
        <div className="tput-spacer" />
        <span className="tput-muted">{activeRuns.length} 个运行（运行中，或最近 60s 内有 usage 行）</span>
      </div>
      <div className="tput-table-wrap">
        <table className="tput-table">
          <thead>
            <tr>
              <th>标题</th>
              <th>状态</th>
              <th className="num">吞吐 (tok/s)</th>
              <th className="num">输出 tokens</th>
              <th>最近用量</th>
            </tr>
          </thead>
          <tbody>
            {activeRuns.length === 0 && (
              <tr>
                <td colSpan={5} className="tput-muted">
                  当前没有正在运行的任务。
                </td>
              </tr>
            )}
            {activeRuns.map((r) => (
              <tr key={r.runId}>
                <td className="tput-title" title={r.runId}>
                  {r.title || r.runId}
                </td>
                <td>
                  <span className={'tput-pill ' + (r.status || '')}>{STATUS_LABEL[r.status] || r.status || '—'}</span>
                </td>
                <td className="num tput-mono">{fmtRate(r.tokensPerSec)}</td>
                <td className="num tput-mono">{fmtTokens(r.outputTokens)}</td>
                <td className="tput-muted">{fmtAgo(r.lastUsageAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
