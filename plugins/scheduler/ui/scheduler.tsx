import { useCallback, useEffect, useRef, useState } from 'react';
import './scheduler.css';

const api = () => window.devdeck;

interface Detail {
  kind?: string;
  providerId?: string;
  model?: string;
  servedModel?: string;
  state?: string;
  ok?: boolean | null;
  status?: number | null;
  ms?: number | null;
  preview?: string;
  error?: string;
  usage?: any;
  prompt?: string;
}
interface Run {
  id: string;
  jobId: string;
  jobName: string;
  type: string;
  triggeredBy: string;
  startedAt: number;
  endedAt?: number | null;
  status: string;
  summary: string;
  details: Detail[];
}
interface Job {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  scheduleMode: 'manual' | 'interval';
  intervalMin: number;
  maxTargets: number;
  prompt: string;
  createdAt: number;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
  lastStatus?: string;
  running?: boolean;
}
interface State {
  jobs: Job[];
  runs: Run[];
  freeTargets: { total: number; available?: number; cooling?: number; preview: { providerId: string; model: string }[] };
  serverTime: number;
}

const STATUS_LABEL: Record<string, string> = {
  running: '执行中',
  done: '成功',
  partial: '部分成功',
  error: '失败',
};

function fmtTime(ts?: number | null) {
  if (!ts) return '—';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const hh = d.toLocaleTimeString('zh-CN', { hour12: false });
  return sameDay ? hh : `${d.getMonth() + 1}-${d.getDate()} ${hh}`;
}

function fmtDur(ms?: number | null) {
  const v = Number(ms) || 0;
  if (v < 1000) return `${v}ms`;
  if (v < 60000) return `${(v / 1000).toFixed(1)}s`;
  return `${Math.floor(v / 60000)}m${Math.round((v % 60000) / 1000)}s`;
}

function statusClass(s: string) {
  return s === 'done' ? 'ok' : s === 'error' ? 'bad' : s === 'partial' ? 'warn' : 'run';
}

export default function SchedulerPanel({ toast }: { toast?: (msg: string, err?: boolean) => void }) {
  const [state, setState] = useState<State | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);
  const [filterJob, setFilterJob] = useState('all');
  const [adding, setAdding] = useState(false);
  const [newJob, setNewJob] = useState({ name: '', type: 'conductor-task', scheduleMode: 'manual', intervalMin: 60, prompt: '' });
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const loadTimer = useRef<number | null>(null);

  const load = useCallback(async (silent = false) => {
    try {
      const s = (await api().plugins.call('scheduler', 'getState')) as State;
      if (!s) return;
      setState(s);
      setErr('');
    } catch (e: any) {
      if (!silent) setErr(String(e?.message || e));
    } finally {
      setLoading(false);
    }
  }, []);

  const scheduleLoad = useCallback(() => {
    if (loadTimer.current) window.clearTimeout(loadTimer.current);
    loadTimer.current = window.setTimeout(() => load(true), 180);
  }, [load]);

  useEffect(() => {
    load();
    const off = api().plugins.onUpdate((e: any) => {
      if (e && e.pluginId === 'scheduler') scheduleLoad();
      if (e && e.pluginId === '__manager__') load(true);
    });
    const t = window.setInterval(() => load(true), 10000);
    return () => {
      off && off();
      window.clearInterval(t);
      if (loadTimer.current) window.clearTimeout(loadTimer.current);
    };
  }, [load, scheduleLoad]);

  const call = async (action: string, payload?: any, successMsg?: string) => {
    try {
      const r = await api().plugins.call('scheduler', action, payload);
      if (successMsg) toast?.(successMsg);
      await load(true);
      return r;
    } catch (e: any) {
      toast?.('操作失败：' + (e?.message || e), true);
      await load(true);
      return null;
    }
  };

  const runJob = async (id: string) => {
    setBusy((b) => ({ ...b, [id]: true }));
    try {
      await call('runJob', { id }, '已触发执行');
    } finally {
      setBusy((b) => ({ ...b, [id]: false }));
    }
  };

  const saveJob = (payload: any) => call('saveJob', payload);

  const deleteJob = async (id: string) => {
    if (!window.confirm('删除这个定时任务？历史执行记录会保留。')) return;
    await call('deleteJob', { id }, '已删除任务');
    if (filterJob === id) setFilterJob('all');
  };

  const clearRuns = async () => {
    if (!window.confirm('清空所有已完成的执行记录？')) return;
    await call('clearRuns', undefined, '已清空执行记录');
  };

  const createJob = async () => {
    const name = newJob.name.trim();
    if (!name) {
      toast?.('请填写任务名称', true);
      return;
    }
    const payload: any = {
      name,
      type: newJob.type,
      scheduleMode: newJob.type === 'free-model-farm' ? newJob.scheduleMode : newJob.scheduleMode,
      intervalMin: newJob.intervalMin,
      prompt: newJob.prompt,
      enabled: false,
    };
    if (newJob.type === 'free-model-farm' && !payload.prompt) payload.prompt = '这是一次免费额度保活调用，请只回复：ok';
    const r = await call('saveJob', payload);
    if (r) {
      toast?.('已创建定时任务');
      setAdding(false);
      setNewJob({ name: '', type: 'conductor-task', scheduleMode: 'manual', intervalMin: 60, prompt: '' });
    }
  };

  if (loading && !state) return <div className="sched-muted" style={{ padding: 16 }}>读取定时任务状态…</div>;
  if (err) {
    return (
      <div className="sched-card">
        <div className="sched-err">定时任务插件出错：{err}</div>
        <button className="sched-btn" onClick={() => load()}>重试</button>
      </div>
    );
  }
  if (!state) return <div className="sched-empty">暂无定时任务数据</div>;

  const jobs = state.jobs || [];
  const runs = (state.runs || []).filter((r) => filterJob === 'all' || r.jobId === filterJob);
  const runningCount = runs.filter((r) => r.status === 'running').length;
  const enabledCount = jobs.filter((j) => j.enabled && j.scheduleMode === 'interval').length;

  return (
    <div className="sched">
      <div className="sched-head">
        <div>
          <div className="sched-title">定时任务</div>
          <div className="sched-muted">
            统一调度：定时生成工作任务 / 薅免费模型羊毛 · 免费模型自动发现 {state.freeTargets?.total || 0} 个（可用{' '}
            {state.freeTargets?.available ?? state.freeTargets?.total ?? 0} 个） · 已启用定时 {enabledCount} 个 · 正在执行 {runningCount} 个
          </div>
        </div>
        <div className="sched-spacer" />
        <button className="sched-btn small" onClick={() => call('refreshTargets')} title="重新扫描可用的免费模型">
          刷新免费模型
        </button>
        <button className="sched-btn small" onClick={() => load()}>刷新</button>
        <button className="sched-btn small primary" onClick={() => setAdding((v) => !v)}>
          {adding ? '取消新建' : '＋ 新建定时任务'}
        </button>
      </div>

      {adding && (
        <div className="sched-card sched-add">
          <h3>新建定时任务</h3>
          <div className="sched-grid2">
            <label className="sched-field">
              <span>任务名称</span>
              <input value={newJob.name} placeholder="例如：每日工作巡检 / 薅免费模型羊毛" onChange={(e) => setNewJob((j) => ({ ...j, name: e.target.value }))} />
            </label>
            <label className="sched-field">
              <span>任务类型</span>
              <select value={newJob.type} onChange={(e) => setNewJob((j) => ({ ...j, type: e.target.value }))}>
                <option value="conductor-task">工作任务（生成任务交给工作）</option>
                <option value="free-model-farm">薅免费模型羊毛（调用免费模型保活）</option>
              </select>
            </label>
          </div>
          <div className="sched-grid2">
            <label className="sched-field">
              <span>调度方式</span>
              <select value={newJob.scheduleMode} onChange={(e) => setNewJob((j) => ({ ...j, scheduleMode: e.target.value as any }))}>
                <option value="manual">不定时（仅手动触发）</option>
                <option value="interval">定时（按间隔自动触发）</option>
              </select>
            </label>
            {newJob.scheduleMode === 'interval' && (
              <label className="sched-field">
                <span>间隔（分钟）</span>
                <input type="number" min={1} value={newJob.intervalMin} onChange={(e) => setNewJob((j) => ({ ...j, intervalMin: Number(e.target.value) || 1 }))} />
              </label>
            )}
          </div>
          <label className="sched-field">
            <span>{newJob.type === 'free-model-farm' ? '发送给免费模型的提示词' : '要交给工作的任务内容'}</span>
            <textarea
              value={newJob.prompt}
              placeholder={newJob.type === 'free-model-farm' ? '这是一次免费额度保活调用，请只回复：ok' : '例如：巡检所有工作区 git 状态并汇总'}
              onChange={(e) => setNewJob((j) => ({ ...j, prompt: e.target.value }))}
            />
          </label>
          <button className="sched-btn primary" onClick={createJob}>创建任务</button>
        </div>
      )}

      <div className="sched-jobs">
        {jobs.map((j) => (
          <div key={j.id} className={'sched-job' + (j.running ? ' running' : '')}>
            <div className="sched-job-head">
              <span className="sched-job-name">{j.name}</span>
              <span className="sched-pill">{j.type === 'free-model-farm' ? '免费模型羊毛' : '工作任务'}</span>
              {j.type === 'free-model-farm' && (
                <span className="sched-pill">
                  可用 {state.freeTargets?.available ?? state.freeTargets?.total ?? 0} / 共 {state.freeTargets?.total || 0}
                </span>
              )}
              {j.running && <span className="sched-pill run">执行中…</span>}
              <div className="sched-spacer" />
              <button className="sched-btn small primary" disabled={!!j.running || !!busy[j.id]} onClick={() => runJob(j.id)}>
                {j.running || busy[j.id] ? '执行中…' : '立即执行'}
              </button>
              <button className="sched-btn small danger" onClick={() => deleteJob(j.id)} title="删除任务">删除</button>
            </div>

            <div className="sched-job-controls">
              <label className="sched-ctl">
                <span>调度方式</span>
                <select value={j.scheduleMode} onChange={(e) => saveJob({ id: j.id, scheduleMode: e.target.value })}>
                  <option value="manual">不定时（仅手动触发）</option>
                  <option value="interval">定时（按间隔自动触发）</option>
                </select>
              </label>
              {j.scheduleMode === 'interval' && (
                <>
                  <label className="sched-ctl sched-check">
                    <input type="checkbox" checked={!!j.enabled} onChange={(e) => saveJob({ id: j.id, enabled: e.target.checked })} />
                    <span>启用自动执行</span>
                  </label>
                  <label className="sched-ctl">
                    <span>间隔（分钟）</span>
                    <input
                      key={`${j.id}:${j.intervalMin}`}
                      type="number"
                      min={1}
                      defaultValue={j.intervalMin}
                      onBlur={(e) => {
                        const v = Number(e.target.value);
                        if (v && v !== j.intervalMin) saveJob({ id: j.id, intervalMin: v });
                      }}
                    />
                  </label>
                </>
              )}
              {j.type === 'free-model-farm' && (
                <label className="sched-ctl">
                  <span>每次目标数</span>
                  <input
                    key={`${j.id}:${j.maxTargets}`}
                    type="number"
                    min={1}
                    max={20}
                    defaultValue={j.maxTargets}
                    onBlur={(e) => {
                      const v = Number(e.target.value);
                      if (v && v !== j.maxTargets) saveJob({ id: j.id, maxTargets: v });
                    }}
                  />
                </label>
              )}
            </div>

            {j.type === 'free-model-farm' && (
              <div className="sched-targets">
                <div className="sched-targets-label">自动发现免费模型：</div>
                <div className="sched-target-chips">
                  {(state.freeTargets?.preview || []).slice(0, 10).map((t) => (
                    <span key={t.providerId + '/' + t.model} className="sched-chip sched-mono" title={t.providerId + '/' + t.model}>
                      {t.model}
                    </span>
                  ))}
                  {(state.freeTargets?.total || 0) > 10 && <span className="sched-muted">等 {state.freeTargets.total} 个</span>}
                  {(state.freeTargets?.total || 0) === 0 && <span className="sched-muted">未发现可用免费模型（检查供应商配置）</span>}
                  {(state.freeTargets?.cooling || 0) > 0 && (
                    <span className="sched-muted">· 冷却中 {state.freeTargets.cooling} 个（失败/限流自动跳过）</span>
                  )}
                </div>
              </div>
            )}

            {j.type === 'conductor-task' && (
              <div className="sched-prompt-edit">
                <textarea
                  key={`${j.id}:${j.prompt}`}
                  defaultValue={j.prompt}
                  placeholder="定时生成并交给工作的任务内容"
                  onBlur={(e) => {
                    if (e.target.value !== j.prompt) saveJob({ id: j.id, prompt: e.target.value });
                  }}
                />
              </div>
            )}

            <div className="sched-job-meta sched-muted">
              {j.scheduleMode === 'interval'
                ? j.enabled
                  ? `自动执行已启用 · 下次约 ${fmtTime(j.nextRunAt)}`
                  : '定时模式 · 当前关闭（勾选「启用自动执行」后生效）'
                : '默认关闭 · 仅手动触发'}
              {' · '}最近执行 {fmtTime(j.lastRunAt)}
              {j.lastStatus ? ' · ' + (STATUS_LABEL[j.lastStatus] || j.lastStatus) : ''}
            </div>
          </div>
        ))}
        {jobs.length === 0 && <div className="sched-empty">还没有定时任务，点击右上角「新建定时任务」。</div>}
      </div>

      <div className="sched-runs-head">
        <div className="sched-title">执行结果</div>
        <div className="sched-spacer" />
        <select value={filterJob} onChange={(e) => setFilterJob(e.target.value)} title="按任务筛选">
          <option value="all">全部任务</option>
          {jobs.map((j) => (
            <option key={j.id} value={j.id}>{j.name}</option>
          ))}
        </select>
        <button className="sched-btn small" onClick={clearRuns}>清空记录</button>
      </div>

      <div className="sched-runs">
        {runs.length === 0 && <div className="sched-muted" style={{ padding: 10 }}>暂无执行记录。</div>}
        {runs.map((r) => (
          <div key={r.id} className={'sched-run status-' + r.status}>
            <div className="sched-run-head">
              <span className={'sched-pill ' + statusClass(r.status)}>{STATUS_LABEL[r.status] || r.status}</span>
              <span className="sched-run-job">{r.jobName}</span>
              <span className="sched-pill">{r.triggeredBy === 'schedule' ? '定时触发' : '手动触发'}</span>
              <span className="sched-muted">{fmtTime(r.startedAt)}</span>
              <span className="sched-muted">{fmtDur((r.endedAt || (r.status === 'running' ? Date.now() : r.startedAt)) - r.startedAt)}</span>
              <div className="sched-spacer" />
              <span className="sched-mono sched-run-id">{r.id}</span>
            </div>
            <div className="sched-run-summary">{r.summary}</div>
            {r.details && r.details.length > 0 && (
              <details className="sched-run-details">
                <summary>执行详情（{r.details.length}）</summary>
                {r.details.map((d, i) => (
                  <div key={i} className="sched-detail">
                    {d.kind === 'conductor-task' ? (
                      <div className="sched-detail-main">
                        <span className="sched-pill ok">已生成任务</span>
                        <span className="sched-mono">{String(d.prompt || '').slice(0, 300)}</span>
                      </div>
                    ) : (
                      <>
                        <div className="sched-detail-main">
                          <span className={'sched-pill ' + (d.ok === true ? 'ok' : d.ok === false ? 'bad' : 'run')}>
                            {d.ok === true ? '成功' : d.ok === false ? '失败' : '执行中'}
                          </span>
                          <span className="sched-mono">{d.providerId}/{d.model}</span>
                          {d.status ? <span className="sched-muted">HTTP {d.status}</span> : null}
                          {typeof d.ms === 'number' ? <span className="sched-muted">{fmtDur(d.ms)}</span> : null}
                          {d.usage ? (
                            <span className="sched-muted">
                              tokens {Number(d.usage.total_tokens || (Number(d.usage.prompt_tokens) || 0) + (Number(d.usage.completion_tokens) || 0)) || '-'}
                              {d.usage.cost != null ? ` · $${Number(d.usage.cost).toFixed(4)}` : ''}
                            </span>
                          ) : null}
                        </div>
                        {d.preview && <pre className="sched-detail-pre">{d.preview}</pre>}
                        {d.error && <div className="sched-err">{d.error}</div>}
                      </>
                    )}
                  </div>
                ))}
              </details>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
