import { useCallback, useEffect, useMemo, useState } from 'react';
import './memory-path.css';

const api = () => window.devdeck;
const PLUGIN = 'memory-path';

type ViewKey = 'flow' | 'chain' | 'timeline' | 'metrics';

const VIEWS: { key: ViewKey; label: string }[] = [
  { key: 'flow', label: '静态调度流程图' },
  { key: 'chain', label: '会话调用链' },
  { key: 'timeline', label: '单碎片时间线' },
  { key: 'metrics', label: '节省与效率' },
];

function fmtTime(ts: any): string {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '—';
  try {
    return new Date(n).toLocaleString();
  } catch {
    return String(n);
  }
}

function fmtKb(bytes: any): string {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function fmtNum(v: any, fallback = '—'): string {
  return v == null || !Number.isFinite(Number(v)) ? fallback : String(v);
}

/* ------------------------------ Mermaid（复用已装依赖） ------------------------------ */

let mermaidReady = false;
let mermaidSeq = 0;

async function renderMermaid(code: string) {
  const mod: any = await import('mermaid');
  const mermaid = mod.default || mod;
  if (!mermaidReady) {
    mermaid.initialize({
      startOnLoad: false,
      theme: 'dark',
      securityLevel: 'strict',
      fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif",
      themeVariables: {
        background: '#1b1b1f',
        primaryColor: '#2b2b33',
        primaryTextColor: '#e8e8ea',
        primaryBorderColor: '#4f8cff',
        lineColor: '#9a9aa5',
        secondaryColor: '#34343d',
        tertiaryColor: '#232329',
      },
    });
    mermaidReady = true;
  }
  const id = 'mpath_mermaid_' + Date.now().toString(36) + '_' + mermaidSeq++;
  const r: any = await mermaid.render(id, code);
  return typeof r === 'string' ? r : r?.svg || '';
}

function flowToMermaid(flow: any): string {
  const esc = (s: any) => String(s == null ? '' : s).replace(/"/g, "'").replace(/[<>]/g, '');
  const lines = ['flowchart LR'];
  for (const n of flow?.nodes || []) lines.push(`  n_${n.id}["${esc(n.label)}"]`);
  for (const e of flow?.edges || []) lines.push(`  n_${e.from} -->${e.label ? '|' + esc(e.label) + '|' : ''} n_${e.to}`);
  return lines.join('\n');
}

function FlowDiagram({ flow }: { flow: any }) {
  const code = useMemo(() => flowToMermaid(flow), [flow]);
  const [svg, setSvg] = useState('');
  const [err, setErr] = useState('');
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    let alive = true;
    setSvg('');
    setErr('');
    renderMermaid(code)
      .then((out) => {
        if (alive) setSvg(out);
      })
      .catch((e: any) => {
        if (alive) setErr(String(e?.message || e || '渲染失败'));
      });
    return () => {
      alive = false;
    };
  }, [code]);
  if (err) {
    return (
      <div className="mp-card">
        <div className="mp-muted">Mermaid 渲染失败：{err}</div>
        <pre className="mp-mono" style={{ whiteSpace: 'pre-wrap' }}>{code}</pre>
      </div>
    );
  }
  if (!svg) return <div className="mp-muted" style={{ padding: 8 }}>流程图渲染中…</div>;
  return (
    <div className={'mp-diagram-wrap' + (zoom ? ' zoom' : '')}>
      <div className="mp-mermaid-svg" title="点击放大/还原" onClick={() => setZoom((z) => !z)} dangerouslySetInnerHTML={{ __html: svg }} />
      <div className="mp-diagram-note">代码事实驱动的静态调度流程图 · 点击图表放大/还原</div>
    </div>
  );
}

/* ------------------------- 调用链关系图（纯 SVG，自写分层布局） ------------------------- */

// 节点颜色 ← 真实字段 stats.status（来源 memory/fragments/frag_*.json）
const STATUS_COLOR: Record<string, string> = {
  active: '#4f8cff',
  dormant: '#8f8f9c',
  archived: '#5a5a66',
};
const STATUS_UNKNOWN_COLOR = '#3a3a44';
const ROUND_COLOR = '#9b7bd4'; // 轮次节点：中性色（不参与状态编码）

function shortId(s: any, n = 18): string {
  const t = String(s == null ? '' : s);
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

/* ------------------------- 指标小块（口径标签 + 来源） ------------------------- */

function Metric({ label, value, unit, caliber, source, note }: { label: string; value: any; unit?: string; caliber?: string; source?: string; note?: string }) {
  const shown = value == null ? '—' : typeof value === 'number' ? String(value) : String(value);
  return (
    <div style={{ padding: '6px 8px', border: '1px solid var(--border)', borderRadius: 6, marginBottom: 6 }}>
      <div className="mp-muted" style={{ fontSize: 11 }}>
        {label}
        {caliber && <span className="mp-pill" style={{ marginLeft: 6 }}>{caliber}</span>}
      </div>
      <div style={{ fontSize: 15 }}>
        {shown}
        {unit && <span className="mp-muted"> {unit}</span>}
      </div>
      {note && <div className="mp-muted">{note}</div>}
      {source && <div className="mp-mono mp-muted">来源：{source}</div>}
    </div>
  );
}

function ChainGraph({ graph }: { graph: any }) {
  const [hover, setHover] = useState<any | null>(null);
  const [focus, setFocus] = useState<string>('');
  const [zoom, setZoom] = useState(1);

  const meta = graph?.meta || {};
  const nodesAll: any[] = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edgesAll: any[] = Array.isArray(graph?.edges) ? graph.edges : [];

  // 子图聚焦：只看与聚焦节点相连的边与端点
  const { nodes, edges } = useMemo(() => {
    if (!focus) return { nodes: nodesAll, edges: edgesAll };
    const keep = edgesAll.filter((e: any) => e.from === focus || e.to === focus);
    const ids = new Set<string>([focus]);
    for (const e of keep) {
      ids.add(String(e.from));
      ids.add(String(e.to));
    }
    return { nodes: nodesAll.filter((n: any) => ids.has(String(n.id))), edges: keep };
  }, [nodesAll, edgesAll, focus]);

  // 确定性分层布局：左列轮次、右列碎片，纵向均匀分布（无随机迭代）
  const layout = useMemo(() => {
    const rounds = nodes.filter((n: any) => n.kind === 'round');
    const frags = nodes.filter((n: any) => n.kind === 'fragment');
    const rowH = 46;
    const padTop = 42;
    const padBottom = 18;
    const rows = Math.max(rounds.length, frags.length, 1);
    const width = 800;
    const height = padTop + padBottom + rows * rowH;
    const pos = new Map<string, { x: number; y: number }>();
    const yOf = (i: number, total: number) => padTop + rows * rowH * ((i + 0.5) / Math.max(1, total));
    rounds.forEach((n: any, i: number) => pos.set(String(n.id), { x: 230, y: yOf(i, rounds.length) }));
    frags.forEach((n: any, i: number) => pos.set(String(n.id), { x: 620, y: yOf(i, frags.length) }));
    const maxAct = Math.max(1, ...rounds.map((n: any) => Number(n.activations) || 0));
    const maxHit = Math.max(1, ...frags.map((n: any) => Number(n.hitCount) || 0));
    const maxEdge = Math.max(1, ...edges.map((e: any) => Number(e.activations) || 0));
    return { rounds, frags, pos, width, height, padTop, maxAct, maxHit, maxEdge };
  }, [nodes, edges]);

  const rRound = (n: any) => 6 + 12 * ((Number(n.activations) || 0) / layout.maxAct); // 线性
  const rFrag = (n: any) => 6 + 15 * (Math.log(1 + (Number(n.hitCount) || 0)) / Math.log(1 + layout.maxHit)); // 对数

  const hoverNode = hover ? nodesAll.find((n: any) => String(n.id) === String(hover.id)) : null;
  const focusNode = focus ? nodesAll.find((n: any) => String(n.id) === focus) : null;

  return (
    <div>
      <div className="mp-ctl" style={{ marginBottom: 6 }}>
        <button className="mp-btn small" onClick={() => setZoom((z) => Math.min(2, +(z + 0.2).toFixed(2)))}>放大 +</button>
        <button className="mp-btn small" onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.2).toFixed(2)))}>缩小 −</button>
        <button className="mp-btn small" onClick={() => setZoom(1)}>重置缩放</button>
        <button className="mp-btn small" onClick={() => setFocus('')} disabled={!focus}>清除聚焦</button>
        <span className="mp-muted">
          缩放 {Math.round(zoom * 100)}% · 点击节点＝聚焦该节点相关子图 · 悬停节点＝查看真实字段与来源文件
        </span>
      </div>
      <div style={{ overflowX: 'auto' }}>
        <svg
          width={Math.round(layout.width * zoom)}
          height={Math.round(layout.height * zoom)}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          style={{ background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 8 }}
          onClick={() => setFocus('')}
        >
          <text x={layout.pos.get(String(layout.rounds[0]?.id))?.x ?? 230} y={22} textAnchor="middle" fontSize={11} fill="#9a9aa5">
            轮次 round（hits.jsonl turnId）
          </text>
          <text x={620} y={22} textAnchor="middle" fontSize={11} fill="#9a9aa5">
            碎片 fragment（fragments/frag_*.json）
          </text>
          <line x1={230} y1={30} x2={230} y2={layout.height - 6} stroke="#2f2f38" strokeWidth={1} strokeDasharray="2 4" />
          <line x1={620} y1={30} x2={620} y2={layout.height - 6} stroke="#2f2f38" strokeWidth={1} strokeDasharray="2 4" />

          {edges.map((e: any) => {
            const a = layout.pos.get(String(e.from));
            const b = layout.pos.get(String(e.to));
            if (!a || !b) return null;
            const act = Number(e.activations) || 0;
            const w = 1 + 3 * (act / layout.maxEdge);
            const op = 0.25 + 0.55 * (act / layout.maxEdge);
            const d = `M ${a.x},${a.y} C ${a.x + 150},${a.y} ${b.x - 150},${b.y} ${b.x},${b.y}`;
            return (
              <path
                key={String(e.id)}
                d={d}
                fill="none"
                stroke="#6ea8fe"
                strokeWidth={w}
                strokeOpacity={op}
                // 虚线＝注入字符数未记录（自动注入块从不落盘）；点线＝仅同轮去重激活（不计命中）
                strokeDasharray={e.allDeduped ? '1 4' : '5 4'}
              >
                <title>
                  {`${e.from} → ${e.to}\n激活 ${act} 条（去重 ${fmtNum(e.deduped, '0')}）· 计入命中 ${fmtNum(e.hitsCounted, '0')} · levelAt L${fmtNum(e.levelAt)}\n注入字符数：未记录（自动注入块不落盘）\n来源：${e.source || 'memory/hits.jsonl'}`}
                </title>
              </path>
            );
          })}

          {layout.rounds.map((n: any) => {
            const p = layout.pos.get(String(n.id));
            if (!p) return null;
            const r = rRound(n);
            const dim = focus && focus !== String(n.id) && !edges.some((e: any) => String(e.from) === String(n.id));
            return (
              <g key={String(n.id)} opacity={dim ? 0.3 : 1} style={{ cursor: 'pointer' }}
                onMouseEnter={() => setHover({ id: n.id })}
                onMouseLeave={() => setHover(null)}
                onClick={(ev) => { ev.stopPropagation(); setFocus(focus === String(n.id) ? '' : String(n.id)); }}>
                <circle cx={p.x} cy={p.y} r={r} fill={ROUND_COLOR} stroke={focus === String(n.id) ? '#fff' : '#1b1b1f'} strokeWidth={focus === String(n.id) ? 2 : 1} />
                <text x={p.x - r - 6} y={p.y + 3.5} textAnchor="end" fontSize={10.5} fill="#c9c9d1">
                  {shortId(n.turnId)}
                </text>
                <text x={p.x} y={p.y + 3.5} textAnchor="middle" fontSize={9} fill="#12121a">
                  {fmtNum(n.activations, '0')}
                </text>
              </g>
            );
          })}

          {layout.frags.map((n: any) => {
            const p = layout.pos.get(String(n.id));
            if (!p) return null;
            const r = rFrag(n);
            const fill = STATUS_COLOR[String(n.status)] || STATUS_UNKNOWN_COLOR;
            const dim = focus && focus !== String(n.id) && !edges.some((e: any) => String(e.to) === String(n.id));
            return (
              <g key={String(n.id)} opacity={dim ? 0.3 : 1} style={{ cursor: 'pointer' }}
                onMouseEnter={() => setHover({ id: n.id })}
                onMouseLeave={() => setHover(null)}
                onClick={(ev) => { ev.stopPropagation(); setFocus(focus === String(n.id) ? '' : String(n.id)); }}>
                <circle cx={p.x} cy={p.y} r={r} fill={fill} stroke={focus === String(n.id) ? '#fff' : '#1b1b1f'} strokeWidth={focus === String(n.id) ? 2 : 1} />
                <text x={p.x} y={p.y + 3.5} textAnchor="middle" fontSize={9} fill="#0d0d14">
                  L{fmtNum(n.level)}
                </text>
                <text x={p.x + r + 6} y={p.y + 3.5} textAnchor="start" fontSize={10.5} fill="#c9c9d1">
                  {shortId(n.title || n.fragmentId, 24)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {/* 悬停 / 聚焦详情：真实字段 + 来源文件 */}
      {hoverNode && (
        <div className="mp-card" style={{ marginTop: 8, marginBottom: 8 }}>
          {hoverNode.kind === 'round' ? (
            <div className="mp-muted">
              <b>轮次 {hoverNode.turnId}</b> · 类型 {hoverNode.turnKind}（{hoverNode.epoch}）· runId {hoverNode.runId || '—'}
              <div>
                时间 {fmtTime(hoverNode.firstTs)}
                {hoverNode.lastTs && hoverNode.lastTs !== hoverNode.firstTs ? ` → ${fmtTime(hoverNode.lastTs)}` : ''} · 激活 {fmtNum(hoverNode.activations, '0')} 条 · 涉及碎片{' '}
                {fmtNum(hoverNode.fragmentCount, '0')} 个 · 检索 {fmtNum(hoverNode.retrieves, '0')} 次 · 强调 {fmtNum(hoverNode.emphasis, '0')} 次
              </div>
              <div>
                注入字符数：<b>未记录</b>（injectedChars={String(hoverNode.injectedChars)}，{hoverNode.injectedCharsSource}；预算上限 {fmtNum(hoverNode.budgetChars)} 字符，
                electron/lib/orchestrator.js:1378 不落盘）
              </div>
              <div className="mp-mono">来源：{hoverNode.source}</div>
            </div>
          ) : (
            <div className="mp-muted">
              <b>{hoverNode.title || hoverNode.fragmentId}</b> · <span className="mp-mono">{hoverNode.fragmentId}</span> · 任务 {hoverNode.taskId || '—'}
              <div>
                等级 L{fmtNum(hoverNode.level)} · 状态 {hoverNode.status || '未记录'} · hitCount {fmtNum(hoverNode.hitCount)} · 最近命中 {fmtTime(hoverNode.lastHitAt)} · 强调{' '}
                {fmtNum(hoverNode.emphasisCount)} · 归一化权重 {fmtNum(hoverNode.normalizedWeight)}
              </div>
              <div>
                窗口内激活 {fmtNum(hoverNode.windowActivations, '0')} 条（去重 {fmtNum(hoverNode.windowDeduped, '0')}）· 原因 {JSON.stringify(hoverNode.reasons || [])} · 碎片文件{' '}
                {hoverNode.hasFragmentFile ? '存在' : '缺失（仅用 hits 审计）'}
              </div>
              <div className="mp-mono">来源：{hoverNode.source}</div>
            </div>
          )}
        </div>
      )}

      {/* 聚焦子图的边清单（可追溯具体激活记录） */}
      {focusNode && (
        <div className="mp-card" style={{ marginTop: 8, marginBottom: 8 }}>
          <h3>
            聚焦：{focusNode.kind === 'round' ? '轮次 ' + focusNode.turnId : focusNode.title || focusNode.fragmentId}
            <span className="mp-muted"> （{edges.length} 条边，全部来自 memory/hits.jsonl）</span>
          </h3>
          <div className="mp-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>轮次</th>
                  <th>碎片</th>
                  <th>激活条数</th>
                  <th>去重</th>
                  <th>命中时 hitCount</th>
                  <th>cue / reason</th>
                  <th>注入字符数</th>
                </tr>
              </thead>
              <tbody>
                {edges.map((e: any) => (
                  <tr key={String(e.id)}>
                    <td className="mp-mono">{String(e.from).replace(/^turn:/, '')}</td>
                    <td className="mp-mono">{String(e.to).replace(/^frag:/, '')}</td>
                    <td>{fmtNum(e.activations, '0')}</td>
                    <td>{fmtNum(e.deduped, '0')}</td>
                    <td>{fmtNum(e.hitCountAt)}</td>
                    <td className="mp-muted">{(e.cues || []).join(' / ').slice(0, 60) || '—'} · {(e.reasons || []).join(',')}</td>
                    <td className="mp-muted">{e.injectedChars == null ? '未记录（unrecorded）' : e.injectedChars}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 图例：每条视觉通道都写明 ← 哪个真实字段 / 来源文件 */}
      <div className="mp-card" style={{ marginTop: 8 }}>
        <h3>图例（视觉通道 ← 真实数据字段 ← 来源文件）</h3>
        <div className="mp-muted" style={{ lineHeight: 1.9 }}>
          <div>
            <b>节点大小（轮次，线性）</b>：圆半径 ← 该轮 activate 记录条数（本图 0…{layout.maxAct}）
            <span className="mp-mono"> ← memory/hits.jsonl</span>
          </div>
          <div>
            <b>节点大小（碎片，对数 lg(1+x)）</b>：圆半径 ← <span className="mp-mono">stats.hitCount</span>（本次最大 {layout.maxHit}）
            <span className="mp-mono"> ← memory/fragments/frag_*.json</span>
          </div>
          <div>
            <b>节点颜色（碎片状态）</b>：
            {Object.keys(STATUS_COLOR).map((k) => (
              <span key={k} style={{ marginRight: 10 }}>
                <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 5, background: STATUS_COLOR[k], marginRight: 4 }} />
                {k}
              </span>
            ))}
            <span>
              <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 5, background: STATUS_UNKNOWN_COLOR, marginRight: 4 }} />
              未知/无碎片文件
            </span>
            <span className="mp-mono"> ← stats.status</span>；轮次节点统一中性色 <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 5, background: ROUND_COLOR, marginRight: 4 }} />（不参与状态编码）
          </div>
          <div>
            <b>节点内文字</b>：碎片写 <span className="mp-mono">L+stats.level</span>，轮次写该轮激活条数；轮次/碎片旁的 id 与标题为真实字段；孤立轮次节点＝该轮只有
            检索/强调、未激活任何碎片（无连线）
          </div>
          <div>
            <b>边宽 / 边透明度（线性）</b>：← 同一轮对该碎片的 activate 条数（本图 1…{layout.maxEdge}）<span className="mp-mono"> ← memory/hits.jsonl</span>
          </div>
          <div>
            <b>边样式</b>：<svg width="34" height="8"><line x1="0" y1="4" x2="34" y2="4" stroke="#6ea8fe" strokeWidth="2" strokeDasharray="5 4" /></svg> 虚线＝注入字符数<b>未记录</b>（自动注入块从不落盘，
            electron/lib/orchestrator.js:1378；本图所有边都是虚线，无一条有字符数记录）；
            <svg width="34" height="8"><line x1="0" y1="4" x2="34" y2="4" stroke="#6ea8fe" strokeWidth="2" strokeDasharray="1 4" /></svg> 点线＝仅同轮去重激活（不计命中）
          </div>
          <div>
            <b>截断</b>：{(meta.truncatedReasons || []).join('；') || '未截断'}
            {meta.truncated && <b>（已截断：显示 {fmtNum(meta.rounds?.shown, '0')} / 共 {fmtNum(meta.rounds?.total, '0')} 轮，碎片 {fmtNum(meta.fragments?.shown, '0')} / 共{' '}
            {fmtNum(meta.fragments?.totalActivatedAllTime, '0')}）</b>}
          </div>
          {(meta.unrecorded || []).map((t: string, i: number) => (
            <div key={i}>· {t}</div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ----------------------------------- 面板 ----------------------------------- */

export default function MemoryPathPanel({ toast }: { toast?: (msg: string, err?: boolean) => void }) {
  const [view, setView] = useState<ViewKey>('flow');
  const [err, setErr] = useState('');
  const [flow, setFlow] = useState<any | null>(null);
  const [state, setState] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [cid, setCid] = useState('');
  const [conductor, setConductor] = useState<any | null>(null);
  const [chain, setChain] = useState<any | null>(null);
  const [chainBusy, setChainBusy] = useState(false);
  const [graph, setGraph] = useState<any | null>(null);
  const [graphBusy, setGraphBusy] = useState(false);
  const [chainMode, setChainMode] = useState<'both' | 'graph' | 'list'>('both');
  const [recall, setRecall] = useState<any | null>(null);
  const [recallBusy, setRecallBusy] = useState(false);
  const [fragId, setFragId] = useState('');
  const [timeline, setTimeline] = useState<any | null>(null);
  const [timelineBusy, setTimelineBusy] = useState(false);
  const [metrics, setMetrics] = useState<any | null>(null);
  const [metricsBusy, setMetricsBusy] = useState(false);

  const call = useCallback(async (action: string, payload?: any) => {
    const fn = api()?.plugins?.call;
    if (typeof fn !== 'function') throw new Error('当前版本不支持插件调用（plugins.call 缺失）');
    return await fn(PLUGIN, action, payload);
  }, []);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setErr('');
    try {
      const st = await call('getState');
      setState(st && typeof st === 'object' ? st : null);
      const list = Array.isArray(st?.conductors) ? st.conductors : [];
      setCid((cur) => (cur && list.some((c: any) => c.id === cur) ? cur : st?.activeId || list[0]?.id || ''));
    } catch (e: any) {
      setErr(String(e?.message || e || '读取记忆数据失败'));
    } finally {
      setLoading(false);
    }
  }, [call]);

  const loadFlow = useCallback(async () => {
    try {
      const f = await call('getFlow');
      setFlow(f && typeof f === 'object' ? f : null);
    } catch (e: any) {
      setFlow(null);
      toast?.('读取静态流程图失败：' + String(e?.message || e), true);
    }
  }, [call, toast]);

  useEffect(() => {
    loadOverview();
    loadFlow();
  }, [loadOverview, loadFlow]);

  // 选中的工作变化 → 读碎片清单 + 调用链
  useEffect(() => {
    if (!cid) return;
    let alive = true;
    setConductor(null);
    setChain(null);
    setGraph(null);
    setMetrics(null);
    setRecall(null);
    setFragId('');
    setTimeline(null);
    (async () => {
      try {
        const c = await call('getConductor', { conductorId: cid });
        if (alive) setConductor(c && typeof c === 'object' ? c : null);
      } catch (e: any) {
        if (alive) setConductor({ ok: false, error: String(e?.message || e) });
      }
      setChainBusy(true);
      try {
        const ch = await call('getChain', { conductorId: cid, limit: 40 });
        if (alive) setChain(ch && typeof ch === 'object' ? ch : null);
      } catch (e: any) {
        if (alive) setChain({ ok: false, error: String(e?.message || e) });
      } finally {
        if (alive) setChainBusy(false);
      }
      setGraphBusy(true);
      try {
        const g = await call('getChainGraph', { conductorId: cid, limit: 12, maxFragments: 12 });
        if (alive) setGraph(g && typeof g === 'object' ? g : null);
      } catch (e: any) {
        if (alive) setGraph({ ok: false, error: String(e?.message || e) });
      } finally {
        if (alive) setGraphBusy(false);
      }
      setMetricsBusy(true);
      try {
        const m = await call('getMetrics', { conductorId: cid, windowHours: 24 });
        if (alive) setMetrics(m && typeof m === 'object' ? m : null);
      } catch (e: any) {
        if (alive) setMetrics({ ok: false, error: String(e?.message || e) });
      } finally {
        if (alive) setMetricsBusy(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [cid, call]);

  // 选中的碎片变化 → 读时间线
  useEffect(() => {
    if (!cid || !fragId) return;
    let alive = true;
    setTimelineBusy(true);
    (async () => {
      try {
        const t = await call('getTimeline', { conductorId: cid, fragmentId: fragId });
        if (alive) setTimeline(t && typeof t === 'object' ? t : null);
      } catch (e: any) {
        if (alive) setTimeline({ ok: false, error: String(e?.message || e) });
      } finally {
        if (alive) setTimelineBusy(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [cid, fragId, call]);

  // 指标：默认不扫 messages.json（不瞎算）；点按钮才带上实测字符数重算
  const loadMetrics = useCallback(
    async (withRecall: boolean) => {
      if (!cid) return;
      setMetricsBusy(true);
      try {
        const m = await call('getMetrics', { conductorId: cid, includeRecall: withRecall, windowHours: 24 });
        setMetrics(m && typeof m === 'object' ? m : null);
      } catch (e: any) {
        setMetrics({ ok: false, error: String(e?.message || e) });
      } finally {
        setMetricsBusy(false);
      }
    },
    [cid, call],
  );

  const scanRecall = useCallback(async () => {
    if (!cid) return;
    setRecallBusy(true);
    try {
      const r = await call('getRecallCalls', { conductorId: cid });
      setRecall(r && typeof r === 'object' ? r : null);
    } catch (e: any) {
      setRecall({ ok: false, error: String(e?.message || e) });
    } finally {
      setRecallBusy(false);
    }
  }, [cid, call]);

  const conductors = Array.isArray(state?.conductors) ? state.conductors : [];
  const fragments = Array.isArray(conductor?.fragments) ? conductor.fragments : [];
  const turns = Array.isArray(chain?.turns) ? chain.turns : [];

  if (loading && !state) return <div className="mp-muted" style={{ padding: 16 }}>读取记忆数据…</div>;

  return (
    <div className="mp-root">
      <div className="mp-head">
        <div>
          <div className="mp-title">记忆路径可视化</div>
          <div className="mp-muted">
            只读观测 · 数据源 {state?.root || '—'} · 工作 {fmtNum(state?.totals?.conductors, '0')} 个（有记忆 {fmtNum(state?.totals?.withMemory, '0')}） · 碎片{' '}
            {fmtNum(state?.totals?.fragments, '0')} · hits 审计 {fmtNum(state?.totals?.hitsLines, '0')} 行
          </div>
        </div>
        <div className="mp-spacer" />
        <button className="mp-btn small" onClick={() => loadOverview()} disabled={loading}>
          {loading ? '读取中…' : '刷新'}
        </button>
      </div>

      <div className="mp-card">
        <div className="mp-head">
          <h3 style={{ margin: 0 }}>
            记忆缓存节省汇总 <span className="mp-muted">（A 组为估算 · 口径与来源见「节省与效率」页；与 LLM 侧 prompt cache 无关）</span>
          </h3>
          <div className="mp-spacer" />
          <div className="mp-ctl">
            <button className="mp-btn small" onClick={() => loadMetrics(true)} disabled={metricsBusy || !cid} title="扫描 messages.json 取得 recall_memory 实测字符数后重算">
              {metricsBusy ? '计算中…' : '扫描 recall_memory 并重算'}
            </button>
            <button className="mp-btn small" onClick={() => loadMetrics(false)} disabled={metricsBusy || !cid}>
              刷新
            </button>
          </div>
        </div>
        {metrics && metrics.ok === false && <div className="mp-err">{metrics.error || '读取指标失败'}</div>}
        {metrics && metrics.ok !== false && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
            <div style={{ flex: '1 1 240px' }}>
              <Metric
                label="① 累计估算节省 tokens"
                value={metrics.A?.summary?.estimatedSavedTokens?.value}
                unit="tokens（估算）"
                caliber={'估算 · ' + fmtNum(metrics.tokensFactor?.charsPerToken) + ' 字符≈1 token'}
                note={
                  metrics.A?.summary?.estimatedSavedTokens?.value == null
                    ? '无实测字符基准（recall_memory 未扫描，或该工作无 recall 调用）→ 不估算'
                    : `= recall 实测字符 ${fmtNum(metrics.A.summary.estimatedSavedTokens.breakdown?.recallTokensEst)} tokens + 去重估算 ${fmtNum(
                        metrics.A.summary.estimatedSavedTokens.breakdown?.dedupeTokensEst,
                      )} tokens（自动注入块未记录，不计入）`
                }
              />
            </div>
            <div style={{ flex: '1 1 180px' }}>
              <Metric
                label="② 累计去重次数"
                value={metrics.A?.summary?.dedupedCount?.value}
                unit="次"
                caliber="实测"
                source="memory/hits.jsonl 里 deduped=true 的 activate 记录数"
                note={`窗口内去重 ${fmtNum(metrics.A?.dedupe?.windowCount, '0')} 次`}
              />
            </div>
            <div style={{ flex: '1 1 240px' }}>
              <Metric
                label="③ 当前窗口估算节省 tokens"
                value={metrics.A?.summary?.windowEstimatedSavedTokens?.value}
                unit="tokens（估算）"
                caliber={'估算 · 窗口 ' + fmtNum(metrics.window?.hours) + 'h'}
                note={metrics.A?.summary?.windowEstimatedSavedTokens?.note || ''}
              />
            </div>
          </div>
        )}
        {metricsBusy && !metrics && <div className="mp-muted">读取指标…</div>}
        {metrics && metrics.ok !== false && (
          <div className="mp-muted">
            口径：{metrics.tokensFactor?.note} ｜ 窗口：{metrics.window?.definition} ｜ 未记录项：
            {fmtNum((metrics.unrecorded || []).length, '0')} 条（详见「节省与效率」页）
          </div>
        )}
      </div>

      <div className="mp-tabs">
        {VIEWS.map((v) => (
          <div key={v.key} className={'mp-tab' + (view === v.key ? ' active' : '')} onClick={() => setView(v.key)}>
            {v.label}
          </div>
        ))}
      </div>

      {err && <div className="mp-card"><div className="mp-err">读取记忆路径数据失败：{err}</div></div>}

      {view !== 'flow' && (
        <div className="mp-card">
          <div className="mp-ctl">
            <span>工作</span>
            <select value={cid} onChange={(e) => setCid(e.target.value)} style={{ maxWidth: 520 }}>
              {conductors.map((c: any) => (
                <option key={c.id} value={c.id}>
                  {c.name}（{c.id}）· 碎片 {fmtNum(c.fragments, '0')} · hits {fmtNum(c.hitsLines, '?')} 行 · 长期记忆 {fmtNum(c.memoryEntries, '?')} 条
                </option>
              ))}
            </select>
            {conductors.length === 0 && <span className="mp-muted">未发现任何工作的记忆数据</span>}
          </div>
        </div>
      )}

      {view === 'flow' && (
        <>
          {!flow && <div className="mp-empty">未读取到静态流程图数据。</div>}
          {flow && flow.ok === false && <div className="mp-card"><div className="mp-err">{flow.error || '静态流程图不可用'}</div></div>}
          {flow && flow.ok !== false && (
            <>
              <FlowDiagram flow={flow} />
              <div className="mp-card">
                <h3>节点与代码锚点（每条可追溯到 文件:行号）</h3>
                <div className="mp-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>阶段</th>
                        <th>说明</th>
                        <th>代码锚点</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(flow.nodes || []).map((n: any) => (
                        <tr key={n.id}>
                          <td>{n.label}</td>
                          <td className="mp-muted">{n.detail}</td>
                          <td className="mp-mono">
                            {(n.evidence || []).map((ev: any, i: number) => (
                              <div key={i}>
                                {ev.file}:{ev.line} · {ev.symbol}
                              </div>
                            ))}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="mp-muted" style={{ marginTop: 8 }}>
                  预算口径：激活块 ≤{fmtNum(flow.budget?.activationBudgetChars)} 字符 · ≤{fmtNum(flow.budget?.maxActivatedFragments)} 个碎片 · 等级升级阈值{' '}
                  {JSON.stringify(flow.budget?.hitLevelThresholds || [])}（evidence {flow.budget?.evidence || '—'}）
                </div>
              </div>
              <div className="mp-card">
                <h3>数据缺口（显式标注，不编造）</h3>
                <ul className="mp-muted" style={{ margin: 0, paddingLeft: 18 }}>
                  {(flow.unrecorded || []).map((t: string, i: number) => (
                    <li key={i}>{t}</li>
                  ))}
                </ul>
              </div>
            </>
          )}
        </>
      )}

      {view === 'chain' && (
        <>
          <div className="mp-card">
            <h3>本工作 hits.jsonl 汇总</h3>
            {conductor?.ok === false && <div className="mp-err">{conductor.error || '读取失败'}</div>}
            {conductor && conductor.ok !== false && (
              <div className="mp-muted">
                碎片 {fmtNum(conductor.fragmentCount, '0')} 个（状态 {JSON.stringify(conductor.statusDist || {})}，等级 {JSON.stringify(conductor.levelDist || {})}）· hits{' '}
                {fmtNum(conductor.hits?.lines, '?')} 行 / {fmtKb(conductor.hits?.bytes)} · 类型 {JSON.stringify(conductor.hits?.byType || {})} · activate 原因{' '}
                {JSON.stringify(conductor.hits?.byReason || {})}
                {conductor.hits?.truncated ? ' · 已截断（仅读尾部）' : ''}
                {conductor.hits?.corrupt ? ` · 损坏行 ${conductor.hits.corrupt}` : ''}
                <div>
                  index.json：schema {fmtNum(conductor.index?.schema)} · 桶 {JSON.stringify(conductor.index?.counts || {})}
                </div>
              </div>
            )}
          </div>

          <div className="mp-card">
            <h3>
              recall_memory 工具调用 <span className="mp-muted">（真实字符数，来自 messages.json 的 role:tool 结果）</span>
            </h3>
            <div className="mp-ctl">
              <button className="mp-btn small" onClick={() => scanRecall()} disabled={recallBusy || !cid}>
                {recallBusy ? '扫描 messages.json…（大文件，需数秒）' : '扫描 recall_memory 调用'}
              </button>
              <span className="mp-muted">messages.json 体积 {fmtKb(conductors.find((c: any) => c.id === cid)?.messagesBytes)}</span>
            </div>
            {recall && recall.ok === false && <div className="mp-err">{recall.error || recall.note || '扫描失败'}</div>}
            {recall && recall.ok !== false && (
              <>
                <div className="mp-muted" style={{ marginTop: 6 }}>
                  调用 {fmtNum(recall.callCount, '0')} 次 · 取到字符数 {fmtNum(recall.matched, '0')} 条 · 字符数 min {fmtNum(recall.charsStats?.min)} / 中位{' '}
                  {fmtNum(recall.charsStats?.median)} / max {fmtNum(recall.charsStats?.max)}（charsSource=recorded）
                  {recall.scannedFully === false ? ' · ⚠ 扫描不完整：' + (recall.note || '部分记录未统计') : recall.note ? ' · ' + recall.note : ''}
                </div>
                <div className="mp-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>query</th>
                        <th>结果块字符数</th>
                        <th>口径</th>
                        <th>结果前缀</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(recall.calls || []).slice(0, 40).map((c: any) => (
                        <tr key={c.toolCallId}>
                          <td className="mp-mono">{(c.query || '').slice(0, 80) || '—'}</td>
                          <td>{c.resultChars == null ? '未记录' : c.resultChars}</td>
                          <td className="mp-muted">{c.charsSource === 'recorded' ? '真值（工具结果长度）' : 'unrecorded'}</td>
                          <td className="mp-muted mp-mono">{String(c.resultHead || '').replace(/^"/, '').slice(0, 90)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          <div className="mp-card">
            <div className="mp-head">
              <h3 style={{ margin: 0 }}>
                调用链关系图 <span className="mp-muted">（轮次 → 碎片；node-link 图，视觉编码见图例）</span>
              </h3>
              <div className="mp-spacer" />
              <div className="mp-ctl">
                {(
                  [
                    { k: 'both', label: '图 + 列表' },
                    { k: 'graph', label: '只看关系图' },
                    { k: 'list', label: '只看列表' },
                  ] as { k: 'both' | 'graph' | 'list'; label: string }[]
                ).map((o) => (
                  <button key={o.k} className={'mp-btn small' + (chainMode === o.k ? ' primary' : '')} onClick={() => setChainMode(o.k)}>
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
            {graphBusy && <div className="mp-muted">读取关系图数据…</div>}
            {graph && graph.ok === false && <div className="mp-err">{graph.error || '读取关系图失败'}</div>}
            {graph && graph.ok !== false && chainMode !== 'list' && (
              <>
                {graph.meta?.empty ? (
                  <div className="mp-empty">
                    该工作暂无「轮次 → 碎片」激活关系可画：hits.jsonl 里没有 activate 记录（不画假图）。
                  </div>
                ) : (
                  <ChainGraph graph={graph} />
                )}
                <div className="mp-muted" style={{ marginTop: 6 }}>
                  图数据范围：轮次 {fmtNum(graph.meta?.rounds?.shown, '0')} / 共 {fmtNum(graph.meta?.rounds?.total, '0')} 个 · 碎片{' '}
                  {fmtNum(graph.meta?.fragments?.shown, '0')} / 共 {fmtNum(graph.meta?.fragments?.totalActivatedAllTime, '0')} 个曾被激活 · 节点{' '}
                  {(graph.nodes || []).length} · 边 {(graph.edges || []).length}（节点/边字段全部来自 memory/hits.jsonl 与 memory/fragments/frag_*.json）
                  {graph.meta?.truncated ? ' · 已截断（见下方图例）' : ''}
                </div>
              </>
            )}
          </div>

          <div className="mp-card" style={{ display: chainMode === 'graph' ? 'none' : undefined }}>
            <h3>
              会话/任务轮次激活链 <span className="mp-muted">（hits.jsonl 按 turnId 分组，共 {fmtNum(chain?.turnCount, '0')} 个轮次）</span>
            </h3>
            {chainBusy && <div className="mp-muted">读取调用链…</div>}
            {chain && chain.ok === false && <div className="mp-err">{chain.error || '读取调用链失败'}</div>}
            {chain && chain.ok !== false && turns.length === 0 && <div className="mp-empty">该工作没有 hits.jsonl 审计记录（尚无命中/激活）。</div>}
            {(chain?.notes || []).map((t: string, i: number) => (
              <div key={i} className="mp-muted" style={{ marginBottom: 4 }}>
                · {t}
              </div>
            ))}
            {turns.map((t: any) => (
              <div key={t.turnId} className="mp-card" style={{ marginBottom: 10 }}>
                <div>
                  <span className="mp-pill">{t.kind}</span>{' '}
                  <span className="mp-mono">{t.turnId}</span>{' '}
                  <span className="mp-muted">
                    {fmtTime(t.firstTs)}
                    {t.lastTs && t.lastTs !== t.firstTs ? ` → ${fmtTime(t.lastTs)}` : ''} · 激活 {t.activates.length} · 检索 {t.retrieves.length}
                    {t.emphasis.length ? ` · 强调 ${t.emphasis.length}` : ''}
                  </span>
                </div>
                {t.activates.length > 0 && (
                  <div className="mp-table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>时间</th>
                          <th>碎片</th>
                          <th>reason</th>
                          <th>cue</th>
                          <th>命中/等级</th>
                          <th>注入字符数</th>
                        </tr>
                      </thead>
                      <tbody>
                        {t.activates.map((a: any, i: number) => (
                          <tr key={i}>
                            <td className="mp-muted">{fmtTime(a.ts)}</td>
                            <td>
                              <div>{a.fragmentTitle || a.fragmentId}</div>
                              <div className="mp-mono mp-muted">{a.fragmentId}</div>
                            </td>
                            <td>{a.reason || '—'}</td>
                            <td className="mp-mono mp-muted">{(a.cue || '—').slice(0, 60)}</td>
                            <td>
                              {fmtNum(a.hitCount)} 次 / L{fmtNum(a.level)}
                              {a.deduped ? ' · 同轮去重' : ''}
                            </td>
                            <td className="mp-muted">
                              {a.injectedChars == null ? '未记录' : a.injectedChars}
                              <span className="mp-muted">（预算上限 {fmtNum(a.budgetChars)}，{a.injectedCharsSource}）</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {t.retrieves.length > 0 && (
                  <div className="mp-muted mp-mono" style={{ marginTop: 4 }}>
                    检索：cues {JSON.stringify(t.retrieves[t.retrieves.length - 1].cues?.slice(0, 6) || [])} · 候选 {fmtNum(t.retrieves[t.retrieves.length - 1].candidates)} · 命中{' '}
                    {t.retrieves[t.retrieves.length - 1].hitIds?.length || 0}
                  </div>
                )}
              </div>
            ))}
            {chain?.truncated && <div className="mp-muted">仅显示最近 40 个轮次（可改 limit）。</div>}
          </div>
        </>
      )}

      {view === 'timeline' && (
        <>
          <div className="mp-card">
            <div className="mp-ctl">
              <span>碎片</span>
              <select value={fragId} onChange={(e) => setFragId(e.target.value)} style={{ maxWidth: 620 }}>
                <option value="">— 选择一个碎片 —</option>
                {fragments.map((f: any) => (
                  <option key={f.id} value={f.id}>
                    {(f.title || f.id).slice(0, 60)} · L{fmtNum(f.level)} · {f.status || '?'} · 命中 {fmtNum(f.hitCount)} · {fmtTime(f.lastHitAt)}
                  </option>
                ))}
              </select>
              {conductor && conductor.ok !== false && fragments.length === 0 && <span className="mp-muted">该工作暂无记忆碎片</span>}
            </div>
          </div>

          {!cid && <div className="mp-empty">未选择工作。</div>}
          {cid && !fragId && <div className="mp-empty">请选择一个碎片查看它的生命周期时间线（创建 → 命中 → 升级 → 折叠）。</div>}
          {fragId && timelineBusy && <div className="mp-muted" style={{ padding: 8 }}>读取碎片时间线…</div>}
          {timeline && timeline.ok === false && <div className="mp-card"><div className="mp-err">{timeline.error || '读取时间线失败'}</div></div>}
          {timeline && timeline.ok !== false && (
            <>
              <div className="mp-card">
                <h3>{timeline.fragment?.title || timeline.fragment?.id}</h3>
                <div className="mp-muted">
                  {timeline.file} · 任务 {timeline.fragment?.taskId || '—'} · 等级 L{fmtNum(timeline.fragment?.level)} · 状态 {timeline.fragment?.status || '—'} · 命中{' '}
                  {fmtNum(timeline.fragment?.hitCount)} 次 · 强调 {fmtNum(timeline.fragment?.emphasisCount)} · 权重 {fmtNum(timeline.fragment?.normalizedWeight)}/
                  {fmtNum(timeline.fragment?.rawWeight)}
                </div>
                <div className="mp-muted">
                  创建 {fmtTime(timeline.fragment?.createdAt)} · 最近更新 {fmtTime(timeline.fragment?.updatedAt)} · 最近命中 {fmtTime(timeline.fragment?.lastHitAt)} · facts{' '}
                  {timeline.fragment?.facts?.length || 0} 条 · links {timeline.fragment?.links?.length || 0} 条
                  {timeline.nextLevelAt ? ` · 下次升级需命中 ${timeline.nextLevelAt.hitCount} 次（推导）` : ''}
                </div>
              </div>
              <div className="mp-card">
                <h3>时间线（{fmtNum(timeline.eventCount, '0')} 个事件，全部来自 fragments/*.json 与 hits.jsonl）</h3>
                {timeline.eventCount === 0 && <div className="mp-empty">该碎片没有可显示的事件（无 createdAt 也无 hits 记录）。</div>}
                <div className="mp-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>时间</th>
                        <th>事件</th>
                        <th>细节</th>
                        <th>来源</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(timeline.events || []).slice(-120).map((ev: any, i: number) => (
                        <tr key={i}>
                          <td className="mp-muted">{fmtTime(ev.ts)}</td>
                          <td>
                            <span className={'mp-pill' + (ev.kind === 'upgrade' || ev.kind === 'create' ? ' ok' : '')}>{ev.kind}</span> {ev.label}
                          </td>
                          <td className="mp-muted mp-mono">{String(ev.detail || '').slice(0, 160)}</td>
                          <td className="mp-muted mp-mono">{ev.source || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {(timeline.events || []).length > 120 && <div className="mp-muted">仅显示最后 120 个事件。</div>}
              </div>
              <div className="mp-card">
                <h3>未记录项（显式标注）</h3>
                {(timeline.unrecorded || []).map((u: any, i: number) => (
                  <div key={i} className="mp-muted">
                    · {u.field}：{u.reason}（当前值 {JSON.stringify(u.current)}）
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {view === 'metrics' && (
        <>
          {metricsBusy && !metrics && <div className="mp-muted">读取指标…</div>}
          {metrics && metrics.ok === false && <div className="mp-card"><div className="mp-err">{metrics.error || '读取指标失败'}</div></div>}
          {metrics && metrics.ok !== false && (
            <>
              <div className="mp-card">
                <h3>
                  A 组 · 记忆缓存带来的 token 节省 <span className="mp-muted">（全部为估算；系数与基准逐条标注）</span>
                </h3>
                <div className="mp-muted" style={{ marginBottom: 6 }}>
                  换算系数：{metrics.tokensFactor?.note} ｜ 窗口：{metrics.window?.definition}
                </div>
                <Metric
                  label="A1 记忆注入字符量 → tokens（recall_memory 实测字符）"
                  value={metrics.A?.recallInjection?.tokensEst}
                  unit="tokens（估算）"
                  caliber={
                    '实测字符（charsSource=' + (metrics.A?.recallInjection?.charsSource || 'unrecorded') + '）→ 估算 tokens'
                  }
                  note={
                    metrics.A?.recallInjection?.available
                      ? `实测 ${fmtNum(metrics.A.recallInjection.count)} 次调用合计 ${fmtNum(metrics.A.recallInjection.chars?.sum)} 字符（平均 ${fmtNum(
                          metrics.A.recallInjection.chars?.mean,
                        )} / 中位 ${fmtNum(metrics.A.recallInjection.chars?.median)} / 最大 ${fmtNum(
                          metrics.A.recallInjection.chars?.max,
                        )}）；tokens = 字符 / ${fmtNum(metrics.tokensFactor?.charsPerToken)}` +
                        (metrics.A.recallInjection.scannedFully === false
                          ? `；⚠ 扫描不完整（scannedFully=false）：${metrics.A.recallInjection.note || '部分记录未统计'}`
                          : metrics.A.recallInjection.note
                            ? `；${metrics.A.recallInjection.note}`
                            : '')
                      : metrics.A?.recallInjection?.note || '未扫描 messages.json → 不估算'
                  }
                  source={metrics.A?.recallInjection?.source}
                />
                <Metric
                  label="A1b 自动注入激活块（未记录，只有预算上限）"
                  value={metrics.A?.autoInjection?.upperBoundChars}
                  unit={'字符上限（非实测）'}
                  caliber="unrecorded"
                  note={`注入次数 ${fmtNum(metrics.A.autoInjection?.count)} 次（窗口 ${fmtNum(
                    metrics.A.autoInjection?.windowCount,
                    '0',
                  )} 次）× 预算 ${fmtNum(metrics.A.autoInjection?.budgetCharsPerInjection)} 字符；实测字符数 injectedChars=${String(
                    metrics.A.autoInjection?.injectedChars,
                  )}（${metrics.A.autoInjection?.injectedCharsSource}），${metrics.A.autoInjection?.upperBoundNote}`}
                  source={metrics.A?.autoInjection?.source}
                />
                <Metric
                  label="A2 去重省下的重复注入"
                  value={metrics.A?.dedupe?.dedupedTokensEst}
                  unit="tokens（估算）"
                  caliber={'次数实测 ' + fmtNum(metrics.A?.dedupe?.count, '0') + ' 次 × 单次字符（估算）'}
                  note={
                    `${metrics.A?.dedupe?.baseline?.note || ''}；估算字符 = ${fmtNum(metrics.A.dedupe?.dedupedCharsEst, '—')}；` +
                    (metrics.A?.dedupe?.note || `窗口内去重 ${fmtNum(metrics.A?.dedupe?.windowCount, '0')} 次`)
                  }
                  source={metrics.A?.dedupe?.sourceCount}
                />
              </div>

              <div className="mp-card">
                <h3>B 组 · 效率提升（实测计数，不做换算）</h3>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ flex: '1 1 200px' }}>
                    <Metric label="碎片命中次数合计" value={metrics.B?.hitEfficiency?.fragmentHitCountSum?.value} unit="次" caliber="实测" source={metrics.B?.hitEfficiency?.fragmentHitCountSum?.source} />
                  </div>
                  <div style={{ flex: '1 1 200px' }}>
                    <Metric label="激活次数" value={metrics.B?.hitEfficiency?.activateCount?.value} unit="次" caliber="实测" source={metrics.B?.hitEfficiency?.activateCount?.source} />
                  </div>
                  <div style={{ flex: '1 1 200px' }}>
                    <Metric label="窗口内去重次数" value={metrics.B?.hitEfficiency?.windowDedupedCount?.value} unit="次" caliber="实测" source={metrics.B?.hitEfficiency?.windowDedupedCount?.source} />
                  </div>
                  <div style={{ flex: '1 1 200px' }}>
                    <Metric label="窗口内激活数" value={metrics.B?.hitEfficiency?.windowActivateCount?.value} unit="条" caliber="实测" source={metrics.B?.hitEfficiency?.windowActivateCount?.source} />
                  </div>
                </div>
                <Metric
                  label="激活命中率（窗口内）"
                  value={metrics.B?.hitEfficiency?.activationHitRate?.value}
                  caliber="实测"
                  note={`分子 ${fmtNum(metrics.B.hitEfficiency?.activationHitRate?.numerator, '—')} / 分母 ${fmtNum(
                    metrics.B.hitEfficiency?.activationHitRate?.denominator,
                    '—',
                  )}（${metrics.B.hitEfficiency?.activationHitRate?.denominatorNote || ''}）`}
                  source={metrics.B?.hitEfficiency?.activationHitRate?.source}
                />
                <Metric
                  label="检索命中率（全部 retrieve）"
                  value={metrics.B?.hitEfficiency?.retrievalHitRate?.value}
                  caliber="实测"
                  note={`分子 ${fmtNum(metrics.B.hitEfficiency?.retrievalHitRate?.numerator, '—')} / 分母 ${fmtNum(
                    metrics.B.hitEfficiency?.retrievalHitRate?.denominator,
                    '—',
                  )}（${metrics.B.hitEfficiency?.retrievalHitRate?.denominatorNote || ''}）`}
                  source={metrics.B?.hitEfficiency?.retrievalHitRate?.source}
                />
                <Metric
                  label="检索命中率（窗口内 retrieve）"
                  value={metrics.B?.hitEfficiency?.retrievalHitRateInWindow?.value}
                  caliber="实测"
                  note={`分子 ${fmtNum(metrics.B.hitEfficiency?.retrievalHitRateInWindow?.numerator, '—')} / 分母 ${fmtNum(
                    metrics.B.hitEfficiency?.retrievalHitRateInWindow?.denominator,
                    '—',
                  )}（${metrics.B.hitEfficiency?.retrievalHitRateInWindow?.denominatorNote || ''}）`}
                  source={metrics.B?.hitEfficiency?.retrievalHitRateInWindow?.source}
                />
                <Metric
                  label="有命中的检索占比"
                  value={metrics.B?.hitEfficiency?.retrievalWithHitRate?.value}
                  caliber="实测"
                  note={`分子 ${fmtNum(metrics.B.hitEfficiency?.retrievalWithHitRate?.numerator, '—')} / 分母 ${fmtNum(
                    metrics.B.hitEfficiency?.retrievalWithHitRate?.denominator,
                    '—',
                  )}（${metrics.B.hitEfficiency?.retrievalWithHitRate?.denominatorNote || ''}）`}
                  source={metrics.B?.hitEfficiency?.retrievalWithHitRate?.source}
                />
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ flex: '1 1 220px' }}>
                    <Metric
                      label="每次 recall_memory 平均字符数"
                      value={metrics.B?.charsPerAccess?.recall?.mean}
                      unit="字符"
                      caliber={metrics.B?.charsPerAccess?.recall?.mean == null ? 'unrecorded' : '实测'}
                      note={`n=${fmtNum(metrics.B?.charsPerAccess?.recall?.count, '—')}；最小 ${fmtNum(metrics.B?.charsPerAccess?.recall?.min)} / 中位 ${fmtNum(
                        metrics.B?.charsPerAccess?.recall?.median,
                      )}（${metrics.B?.charsPerAccess?.recall?.source || ''}）`}
                    />
                  </div>
                  <div style={{ flex: '1 1 220px' }}>
                    <Metric
                      label="最大单次字符数（recall_memory）"
                      value={metrics.B?.charsPerAccess?.recall?.max}
                      unit="字符"
                      caliber={metrics.B?.charsPerAccess?.recall?.max == null ? 'unrecorded' : '实测'}
                    />
                  </div>
                  <div style={{ flex: '1 1 220px' }}>
                    <Metric
                      label="每次自动注入平均/最大字符数"
                      value={metrics.B?.charsPerAccess?.autoInjection?.mean}
                      caliber="unrecorded"
                      note={metrics.B?.charsPerAccess?.autoInjection?.note}
                    />
                  </div>
                </div>
              </div>

              <div className="mp-card" style={{ borderColor: '#c9a227' }}>
                <h3>
                  ⚠ LLM 侧 prompt cache 命中率 <span className="mp-muted">（prompt cache，非记忆注入节省；独立统计，不与 A 组相加）</span>
                </h3>
                {metrics.promptCache?.available ? (
                  <>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ flex: '1 1 220px' }}>
                        <Metric
                          label="prompt cache 命中率"
                          value={metrics.promptCache.data?.cacheHitRate}
                          caliber="实测（usage 聚合）"
                          note={`分母 ${fmtNum(metrics.promptCache.data?.denominator)} = input ${fmtNum(metrics.promptCache.data?.input)} + cacheRead ${fmtNum(
                            metrics.promptCache.data?.cacheRead,
                          )} + cacheWrite ${fmtNum(metrics.promptCache.data?.cacheWrite)}；${metrics.promptCache.data?.denominatorNote || ''}`}
                          source={metrics.promptCache?.source}
                        />
                      </div>
                      <div style={{ flex: '1 1 220px' }}>
                        <Metric label="带 usage 的 run 数" value={metrics.promptCache.data?.runsWithUsage} unit={`/ ${fmtNum(metrics.promptCache.data?.runs)}`} caliber="实测" />
                      </div>
                      <div style={{ flex: '1 1 220px' }}>
                        <Metric label="cacheRead tokens" value={metrics.promptCache.data?.cacheRead} unit="tokens" caliber="实测" />
                      </div>
                    </div>
                    <div className="mp-muted">此区块是 LLM 上下文缓存（服务端 prompt cache）的命中情况，与本插件 A 组的「记忆注入节省」不是同一件事，故单列、不相加。</div>
                  </>
                ) : (
                  <div className="mp-muted">unrecorded：{metrics.promptCache?.note || '取不到真实用量，不展示任何数字'}</div>
                )}
              </div>

              <div className="mp-card">
                <h3>未记录项（显式标注，不猜值）</h3>
                {(metrics.unrecorded || []).map((t: string, i: number) => (
                  <div key={i} className="mp-muted">
                    · {t}
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
