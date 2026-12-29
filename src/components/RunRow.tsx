import { fmtCost, fmtPct, fmtTokens, usageTip, type UsageInfo } from '../usage';
import { statusDotClass, type Run } from './orchestratorUtils';

const STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  done: '已完成',
  error: '失败',
  aborted: '已中止',
  interrupted: '已中断',
  queued: '排队中',
};

function fmtElapsed(run: Run) {
  const end = run.endedAt || Date.now();
  // 运行中按墙钟向下取整（整秒才 +1）；已结束任务保持原四舍五入
  const raw = (end - (run.startedAt || end)) / 1000;
  const s = Math.max(0, run.endedAt ? Math.round(raw) : Math.floor(raw));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}



function RunUsage({ usage, running }: { usage?: UsageInfo | null; running?: boolean }) {
  if (!usage) {
    return (
      <div className="orch-usage muted">
        {running ? '用量统计中…（结束时解析日志）' : '暂无用量数据'}
      </div>
    );
  }
  return (
    <div className="orch-usage" title={usageTip(usage)}>
      <span className="usage-chip">缓存命中 <b>{fmtPct(usage.cacheHitRate)}</b></span>
      <span className="usage-chip">输入缓存（缓存读） <b>{fmtTokens(usage.cacheRead)}</b></span>
      <span className="usage-chip">输出缓存（缓存写） <b>{fmtTokens(usage.cacheWrite)}</b></span>
      <span className="usage-chip">上下文 <b>{fmtTokens(usage.contextTokens)}</b></span>
      <span className="muted">
        {usage.steps} 步 · 总计 {fmtTokens(usage.total)}
        {fmtCost(usage.cost) ? ` · ${fmtCost(usage.cost)}` : ''}
      </span>
    </div>
  );
}

export function SubRunRow({ r }: { r: Run }) {
  return (
    <div
      className="orch-sub-run"
      title={`${r.title} · ${STATUS_LABEL[r.status] || r.status}${r.tool ? ' · ' + r.tool : ''}${r.project ? ' · ' + r.project : ''}`}
    >
      <span className={statusDotClass(r.status)} />
      <span className="orch-sub-run-title">{r.title}</span>
      <span className="orch-sub-run-status muted">{STATUS_LABEL[r.status] || r.status}</span>
      {r.tool && <span className="pill">{r.tool}</span>}
      {r.project && <span className="orch-sub-run-proj mono">{r.project}</span>}
    </div>
  );
}

export default function RunRow({
  r,
  runningKidsMap,
  abort,
  abortTree,
  continueRun,
  openLog,
}: {
  r: Run;
  runningKidsMap: Map<string, number>;
  abort: (id: string) => void;
  abortTree: (r: Run) => void;
  continueRun: (r: Run) => void;
  openLog: (id: string) => void;
}) {
  return (
    <div className={'orch-run status-' + r.status}>
      <div className="orch-run-head">
        <span className={statusDotClass(r.status)} />
        <span className="orch-run-title">{r.title}</span>
        <span className="pill">{r.tool}</span>
        <span className="muted">{STATUS_LABEL[r.status] || r.status} · {fmtElapsed(r)}</span>
        <div className="spacer" />
        {r.status === 'running' && (
          <button className="btn small danger" onClick={() => abort(r.id)}>
            中止
          </button>
        )}
        {r.status === 'running' && (
          <button
            className="btn small danger"
            title={`中止该任务及其全部子孙任务（子孙中运行中 ${runningKidsMap.get(r.id) || 0} 个；已完成的不受影响）`}
            onClick={() => abortTree(r)}
          >
            中止整棵树
            {(runningKidsMap.get(r.id) || 0) > 0 ? ` (+${runningKidsMap.get(r.id) || 0})` : ''}
          </button>
        )}
        {r.sessionId && (
          <button
            className="btn small primary orch-run-continue"
            title={`在该任务所属工作的二级区域生成会话 tab，并复用该会话的 Agent 继续工作（会话 ${r.sessionId}）`}
            onClick={() => continueRun(r)}
          >
            继续会话
          </button>
        )}
        <button className="btn small" onClick={() => openLog(r.id)}>
          日志
        </button>
      </div>
      <div className="orch-run-proj mono">{r.project}</div>
      <div className="orch-run-rel mono" title="任务在网络中的关系">
        父任务：{r.parentId || '工作'} · 层级：{r.depth || 0} · 回调 →{' '}
        {(r.callbackTargets && r.callbackTargets.length ? r.callbackTargets : [r.parentId || 'conductor'])
          .map((t) => (t === 'conductor' ? '工作' : t))
          .join(' / ')}
      </div>
      <RunUsage usage={r.usage} running={r.status === 'running'} />
      {r.error && <div className="orch-err">{r.error}</div>}
      {r.callbacks && r.callbacks.length > 0 && (
        <details className="orch-run-result orch-run-cbs">
          <summary>收到回调（{r.callbacks.length}）</summary>
          {r.callbacks.map((c) => (
            <div key={c.id} className="orch-cb-item">
              <div className="mono">
                {c.from} → {c.target || r.id} · {c.kind || 'callback'} ·{' '}
                {c.notifyOnly ? '仅通知（未唤醒）' : c.woken ? '已唤醒' : '排队 / 待投递'}
                {c.wakeRunId ? ' → ' + c.wakeRunId : ''}
              </div>
              <pre>{c.text}</pre>
            </div>
          ))}
        </details>
      )}
      {r.notifyCallbacks && r.notifyCallbacks.length > 0 && (
        <details className="orch-run-result orch-run-cbs">
          <summary>中止回调（仅通知 {r.notifyCallbacks.length}）</summary>
          {r.notifyCallbacks.map((c) => (
            <div key={c.id} className="orch-cb-item">
              <div className="mono">
                {c.from} → {c.target || 'conductor'} · {c.kind || 'callback'} · 仅通知（未唤醒目标）
              </div>
              <pre>{c.text}</pre>
            </div>
          ))}
        </details>
      )}
      {r.result && (
        <details className="orch-run-result">
          <summary>结果摘要</summary>
          <pre>{r.result.slice(-2000)}</pre>
        </details>
      )}
    </div>
  );
}
