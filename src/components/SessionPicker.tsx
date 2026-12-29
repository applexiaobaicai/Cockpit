import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Modal } from './Modal';
import { failToast } from '../utils/toast';

const api = () => window.devdeck;

export interface ResumeItem {
  id: string;
  title?: string;
  dir?: string;
  agent?: string;
  updatedAt?: number;
  pending?: number;
  total?: number;
}

interface Favorite {
  id: string;
  sessionId: string;
  agent?: string;
  title: string;
  dir: string;
  branch?: string;
  customTitle?: boolean;
  addedAt?: string;
}

interface Props {
  /** 收藏夹归属（应用工程），也是默认目录 */
  dir: string | null;
  /** 扫描历史会话所用的目录（默认同 dir；终端里会传当前页签所在目录） */
  scanDir?: string;
  toast: (msg: string, err?: boolean) => void;
  onClose: () => void;
  onResume: (items: ResumeItem[]) => void;
}

type Tab = 'fav' | 'project';

function relTime(ms?: number) {
  if (!ms) return '';
  const diff = Date.now() - ms;
  if (diff < 0) return '刚刚';
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  return `${Math.floor(day / 30)} 个月前`;
}
export default function SessionPicker({ dir, scanDir, toast, onClose, onResume }: Props) {
  const scan = scanDir || dir;
  const [favs, setFavs] = useState<Favorite[]>([]);
  const [project, setProject] = useState<ResumeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [tab, setTab] = useState<Tab>('fav');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  // W12-2（M38）：Agent 标签改由主进程 agents:list 下发（单一数据源 electron/lib/agent-registry.js）
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  useEffect(() => { api()?.agents?.list?.().then((r: AgentInfo[]) => setAgents(Array.isArray(r) ? r : [])).catch(() => {}); }, []);
  const AGENT_LABEL = useMemo(() => Object.fromEntries(agents.map((a): [string, string] => [a.id, a.sessionLabel || a.label])) as Record<string, string>, [agents]);
  const agentPill = (agent?: string) => {
    const a = agent || 'opencode';
    return (
      <span className={'pill agent-pill ' + a} title={AGENT_LABEL[a] || a}>
        {AGENT_LABEL[a] || a}
      </span>
    );
  };

  const loadFavs = useCallback(async () => {
    if (!dir) {
      setFavs([]);
      return [];
    }
    const list = await api().fav.list(dir);
    const next = Array.isArray(list) ? list : [];
    setFavs(next);
    return next as Favorite[];
  }, [dir]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const errs: string[] = [];
    try {
      await loadFavs();
    } catch (e: any) {
      errs.push(e?.message || '读取收藏夹失败');
    }
    const proj: ResumeItem[] = [];
    const seen = new Set<string>();
    const pushProj = (it: ResumeItem) => {
      const key = `${it.agent || 'opencode'}:${it.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      proj.push(it);
    };
    // 以工程根为主扫，若当前页签目录不同再补扫一次，覆盖各 agent 落在不同子目录的情况
    const scanRoots = Array.from(new Set([dir, scan].filter(Boolean) as string[]));
    for (const root of scanRoots) {
      try {
        const r = await api().sessions.scanOpenCode(root);
        if (r?.error) errs.push(r.error);
        for (const s of r?.sessions || []) {
          pushProj({
            id: s.id,
            title: s.title,
            dir: s.directory || root,
            agent: 'opencode',
            updatedAt: s.updatedAt ? Date.parse(s.updatedAt) : undefined,
            pending: s.pendingCount,
            total: s.todoCount,
          });
        }
      } catch (e: any) {
        errs.push(e?.message || '扫描 OpenCode 会话失败');
      }
      try {
        const r = await api().tools.ompSessions(root);
        for (const s of r?.sessions || []) {
          pushProj({
            id: s.id,
            title: s.title || 'oh-my-pi 会话',
            dir: s.cwd || root,
            agent: 'omp',
            updatedAt: Number(s.mtime) || undefined,
          });
        }
      } catch {
        /* 忽略 omp 扫描失败 */
      }
      try {
        const r = await api().sessions.scanCursorTranscripts(root);
        if (r?.error) errs.push(r.error);
        for (const s of r?.transcripts || []) {
          pushProj({
            id: s.id,
            title: s.title || 'Cursor 会话',
            dir: root,
            agent: 'cursor',
            updatedAt: s.updatedAt ? Date.parse(s.updatedAt) : undefined,
          });
        }
      } catch {
        /* 忽略 Cursor 扫描失败 */
      }
    }
    proj.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    setProject(proj);
    setError(errs.filter(Boolean).join('; '));
    setLoading(false);
  }, [scan, dir, loadFavs]);

  useEffect(() => {
    load();
  }, [load]);

  // 收藏夹在其它视图（终端工具栏 ★ 等）被改动时保持同步
  useEffect(() => {
    const off = api().onFavChanged((e: any) => {
      if (!e || !e.dir || e.dir === dir) loadFavs();
    });
    return () => off();
  }, [dir, loadFavs]);

  const favKeys = useMemo(
    () => new Set(favs.map((f) => `${f.agent || 'opencode'}:${f.sessionId}`)),
    [favs],
  );
  const q = search.trim().toLowerCase();
  const match = (t: string) => !q || t.toLowerCase().includes(q);

  const shownFavs = useMemo(
    () => favs.filter((f) => match(`${f.title} ${f.dir} ${f.sessionId} ${f.agent || ''}`)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [favs, q],
  );
  const shownProject = useMemo(
    () =>
      project.filter(
        (p) =>
          !favKeys.has(`${p.agent || 'opencode'}:${p.id}`) &&
          match(`${p.title} ${p.dir} ${p.id} ${p.agent || ''}`),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [project, favKeys, q],
  );
  const toggle = (id: string) => {
    setSel((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  };

  const addFav = async (it: ResumeItem) => {
    try {
      let branch = '';
      try {
        branch = await api().tools.gitBranch(it.dir || dir || '');
      } catch {
        /* ignore */
      }
      await api().fav.add(dir, {
        sessionId: it.id,
        agent: it.agent || 'opencode',
        title: it.title,
        dir: it.dir,
        branch,
      });
      await loadFavs();
      toast('已加入收藏');
    } catch (e: any) {
      failToast(toast, '收藏', e);
    }
  };
  const removeFav = async (f: Favorite) => {
    try {
      await api().fav.remove(dir, f.id);
      await loadFavs();
    } catch (e: any) {
      failToast(toast, '移除', e);
    }
  };
  const commitRename = async (f: Favorite) => {
    const id = editingId;
    const title = editingTitle.trim();
    setEditingId(null);
    if (!id || !title || title === f.title) return;
    try {
      await api().fav.update(dir, id, { title });
      await loadFavs();
    } catch (e: any) {
      failToast(toast, '重命名', e);
    }
  };

  const projTitleByKey = useMemo(
    () => new Map(project.map((p) => [`${p.agent || 'opencode'}:${p.id}`, p.title || p.id])),
    [project],
  );
  // 未手动改名的收藏，标题跟随会话实时标题，避免两处显示不一致
  const favTitle = (f: Favorite) =>
    (!f.customTitle && projTitleByKey.get(`${f.agent || 'opencode'}:${f.sessionId}`)) || f.title || f.sessionId;
  const itemKey = (agent: string | undefined, id: string) => `${agent || 'opencode'}:${id}`;

  // 收藏放最后，确保同 key 时以「收藏项」为准
  const itemByKey = useMemo(() => {
    const all: ResumeItem[] = [
      ...project,
      ...favs.map((f) => ({
        id: f.sessionId,
        title: favTitle(f),
        dir: f.dir || dir || undefined,
        agent: f.agent || 'opencode',
      })),
    ];
    return new Map(all.map((x) => [itemKey(x.agent, x.id), x]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, favs, dir]);

  const resumeKeys = (keys: string[]) => {
    const picked = keys.map((k) => itemByKey.get(k)).filter(Boolean) as ResumeItem[];
    if (!picked.length) return toast('请先勾选要恢复的会话', true);
    onResume(picked.map((p) => ({ id: p.id, title: p.title, dir: p.dir, agent: p.agent })));
    onClose();
  };
  const resume = () => resumeKeys([...sel]);
  const resumeOne = (agent: string | undefined, id: string) => resumeKeys([itemKey(agent, id)]);

  const star = (onClick: () => void, title: string) => (
    <span
      className="fav-star"
      title={title}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      }}
    >
      ☆
    </span>
  );

  const row = (it: ResumeItem, meta: ReactNode, right?: ReactNode) => {
    const key = itemKey(it.agent, it.id);
    return (
      <label key={key} className={'session-row' + (sel.has(key) ? ' checked' : '')}>
        <input type="checkbox" checked={sel.has(key)} onChange={() => toggle(key)} />
        <div className="session-row-body" title="双击直接打开该会话" onDoubleClick={() => resumeOne(it.agent, it.id)}>
          <div className="t">
            {agentPill(it.agent)}
            <span style={{ marginLeft: 6 }}>{it.title || it.id}</span>
          </div>
          <div className="muted">{meta}</div>
        </div>
        <div className="session-row-actions">{right}</div>
      </label>
    );
  };

  const tabs: [Tab, string][] = [
    ['fav', `收藏夹（${favs.length}）`],
    ['project', `当前工程（${project.length}）`],
  ];

  return (
    <Modal
      title="恢复历史会话"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={!sel.size} onClick={resume}>
            在终端继续 ({sel.size})
          </button>
        </>
      }
    >
      <div className="session-toolbar">
        <input placeholder="搜索标题 / 目录 / 会话 ID…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <button className="btn small" disabled={loading} onClick={load}>{loading ? '扫描中…' : '刷新'}</button>
      </div>

      <div className="session-tabs">
        {tabs.map(([k, label]) => (
          <div
            key={k}
            className={'session-tab' + (tab === k ? ' active' : '')}
            onClick={() => setTab(k)}
          >
            {label}
          </div>
        ))}
      </div>

      {error && <div className="muted" style={{ color: 'var(--yellow)', marginBottom: 8 }}>{error}</div>}

      <div className="session-list">
        {tab === 'fav' &&
          shownFavs.map((f) => {
            const key = itemKey(f.agent, f.sessionId);
            return (
              <label key={key} className={'session-row' + (sel.has(key) ? ' checked' : '')}>
                <input type="checkbox" checked={sel.has(key)} onChange={() => toggle(key)} />
                <div className="session-row-body" title="双击直接打开该会话" onDoubleClick={() => resumeOne(f.agent, f.sessionId)}>
                  <div className="t">
                    {editingId === f.id ? (
                      <input
                        className="fav-title-input"
                        autoFocus
                        value={editingTitle}
                        onChange={(e) => setEditingTitle(e.target.value)}
                        onClick={(e) => e.stopPropagation()}
                        onDoubleClick={(e) => e.stopPropagation()}
                        onFocus={(e) => e.currentTarget.select()}
                        onBlur={() => commitRename(f)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') { e.preventDefault(); commitRename(f); }
                          if (e.key === 'Escape') { e.preventDefault(); setEditingId(null); }
                        }}
                      />
                    ) : (
                      <>
                        {agentPill(f.agent)}
                        <span style={{ marginLeft: 6 }}>{favTitle(f)}</span>
                      </>
                    )}
                  </div>
                  <div className="muted">
                    {f.branch ? <span className="pill branch" title="收藏时所在分支">⎇ {f.branch}</span> : null}
                    {f.dir ? (
                      <span className="mono" style={{ marginLeft: 6 }} title={f.dir}>
                        📁 {f.dir.replace(/^.*\//, '')}
                      </span>
                    ) : null}
                    <span className="mono" style={{ fontSize: 10, marginLeft: 6 }}>{f.sessionId.slice(0, 14)}</span>
                  </div>
                </div>
                <div className="session-row-actions">
                  <button className="btn small" title="重命名收藏" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setEditingId(f.id); setEditingTitle(f.title); }}>改名</button>
                  <button className="btn small danger" title="移出收藏" onClick={(e) => { e.preventDefault(); e.stopPropagation(); removeFav(f); }}>移除</button>
                </div>
              </label>
            );
          })}

        {tab === 'project' &&
          shownProject.map((p) =>
            row(
              p,
              <>
                {p.dir ? <span className="mono">{p.dir.replace(/^.*\//, '')}</span> : null}
                {typeof p.total === 'number' ? ` · 待办 ${p.pending || 0}/${p.total}` : ''}
                {p.updatedAt ? ` · ${relTime(p.updatedAt)}` : ''}
                {p.agent === 'cursor' ? ' · 将在 Cursor 中打开' : ''}
              </>,
              star(() => addFav(p), '加入收藏'),
            ),
          )}

        {!loading && tab === 'fav' && !shownFavs.length && (
          <div className="muted" style={{ padding: 16 }}>
            {favs.length ? '没有匹配的收藏。' : '还没有收藏。切换到「当前工程」点 ☆ 收藏常用会话。'}
          </div>
        )}
        {!loading && tab === 'project' && !shownProject.length && (
          <div className="muted" style={{ padding: 16 }}>没有可恢复的会话（已扫描 OpenCode / oh-my-pi / Cursor）。</div>
        )}
      </div>
    </Modal>
  );
}
