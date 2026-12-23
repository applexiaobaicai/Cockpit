import { useCallback, useEffect, useMemo, useState } from 'react';

const api = () => window.devdeck;

interface ScriptItem {
  name: string;
  path: string;
  rel: string;
  executable: boolean;
}
interface ScriptGroup {
  dir: string;
  rel: string;
  scripts: ScriptItem[];
}

interface Props {
  projectDir: string;
  reloadToken?: number;
  toast: (msg: string, err?: boolean) => void;
  onRun: (script: ScriptItem, group: ScriptGroup) => void;
}

/** 脚本页签：扫描工程内脚本并按所在目录分组，点击在脚本目录下执行 */
export default function ScriptsPanel({ projectDir, reloadToken, toast, onRun }: Props) {
  const [groups, setGroups] = useState<ScriptGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');

  const load = useCallback(async () => {
    if (!projectDir) return;
    setLoading(true);
    try {
      const r = await api().project.scripts(projectDir);
      setGroups(Array.isArray(r?.groups) ? r.groups : []);
    } catch (e: any) {
      toast('读取脚本失败：' + (e?.message || e), true);
      setGroups([]);
    } finally {
      setLoading(false);
    }
  }, [projectDir, toast]);

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, reloadToken]);

  const total = useMemo(() => groups.reduce((n, g) => n + g.scripts.length, 0), [groups]);
  const filtered = useMemo(() => {
    const key = q.trim().toLowerCase();
    if (!key) return groups;
    return groups
      .map((g) => ({
        ...g,
        scripts: g.scripts.filter((s) => `${s.name} ${s.rel} ${g.rel}`.toLowerCase().includes(key)),
      }))
      .filter((g) => g.scripts.length > 0);
  }, [groups, q]);

  return (
    <div className="card">
      <h3>脚本 {total ? `(${total})` : ''}</h3>
      <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
        <input
          placeholder="筛选脚本 / 目录…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ flex: 1 }}
        />
        <button className="btn" disabled={loading} onClick={load}>
          {loading ? '扫描中…' : '刷新'}
        </button>
      </div>

      {!loading && total === 0 && (
        <div className="muted">未在工程内找到脚本（支持 .sh / .bash / .zsh / .command）。</div>
      )}
      {!loading && total > 0 && filtered.length === 0 && <div className="muted">没有匹配的脚本。</div>}

      {filtered.map((g) => (
        <div className="script-group" key={g.dir}>
          <div className="script-group-head">
            <span className="script-group-dir" title={g.dir}>📁 {g.rel}</span>
            <span className="muted mono script-group-path">{g.dir}</span>
          </div>
          {g.scripts.map((s) => (
            <div className="script-row" key={s.path}>
              <span className="script-name mono" title={s.path}>{s.name}</span>
              {!s.executable && <span className="badge" title="没有可执行位，将用 bash 执行">非可执行</span>}
              <div className="spacer" />
              <button className="btn small primary" onClick={() => onRun(s, g)} title={`在 ${g.dir} 下执行 ${s.name}`}>
                运行
              </button>
            </div>
          ))}
        </div>
      ))}

      <div className="muted" style={{ marginTop: 8, fontSize: 11 }}>
        点击「运行」会切到「工作」终端，在脚本所在目录下执行（非可执行脚本用 bash 运行）。
      </div>
    </div>
  );
}
