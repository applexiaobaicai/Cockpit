import { useCallback, useEffect, useState } from 'react';
import { Modal } from './Modal';

const api = () => window.devdeck;

interface LocalBranch {
  name: string;
  upstream: string;
  track: string;
  current: boolean;
}
interface RemoteBranch {
  name: string;
  remote: string;
  branch: string;
}
interface Refs {
  isRepo: boolean;
  current: string | null;
  dirty: number;
  changes: string[];
  local: LocalBranch[];
  remote: RemoteBranch[];
}

interface Props {
  dir: string;
  projectName?: string;
  toast: (msg: string, err?: boolean) => void;
  onClose: () => void;
  onChanged: (branch: string | null) => void;
}

export default function BranchModal({ dir, projectName, toast, onClose, onChanged }: Props) {
  const [refs, setRefs] = useState<Refs | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [force, setForce] = useState(false);
  const [newName, setNewName] = useState('');
  const [fromBranch, setFromBranch] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api().tools.gitRefs(dir);
      setRefs(r);
      setFromBranch((prev) => prev || r.current || '');
    } catch (e: any) {
      toast('读取分支失败：' + (e?.message || e), true);
    } finally {
      setLoading(false);
    }
  }, [dir, toast]);

  useEffect(() => {
    load();
  }, [load]);

  const doCheckout = async (branch: string) => {
    if (busy) return;
    if (!force && refs && refs.dirty > 0) {
      if (!window.confirm(`工作区有 ${refs.dirty} 处未提交改动，继续切换到「${branch}」？\n若失败可勾选「强制切换」丢弃本地改动。`)) return;
    }
    setBusy(true);
    try {
      const r = await api().tools.gitCheckout(dir, branch, force);
      if (r.ok) {
        toast(`已切换到 ${branch}`);
        await load();
        onChanged(branch);
      } else {
        toast('切换失败：' + r.out, true);
      }
    } catch (e: any) {
      toast('切换失败：' + (e?.message || e), true);
    } finally {
      setBusy(false);
    }
  };

  const doCreate = async () => {
    const name = newName.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      const r = await api().tools.gitCreateBranch(dir, name, fromBranch || undefined);
      if (r.ok) {
        toast(`已创建并切换到 ${name}`);
        setNewName('');
        await load();
        onChanged(name);
      } else {
        toast('创建失败：' + r.out, true);
      }
    } catch (e: any) {
      toast('创建失败：' + (e?.message || e), true);
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async (name: string) => {
    if (busy) return;
    if (!window.confirm(`删除本地分支「${name}」？未合并的提交将丢失。`)) return;
    setBusy(true);
    try {
      const r = await api().tools.gitDeleteBranch(dir, name, true);
      if (r.ok) {
        toast('已删除分支 ' + name);
        await load();
      } else {
        toast('删除失败：' + r.out, true);
      }
    } finally {
      setBusy(false);
    }
  };

  const doFetch = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api().tools.gitFetch(dir);
      toast(r.ok ? '已拉取远端分支列表' : 'fetch 失败：' + r.out, !r.ok);
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`分支管理 · ${projectName || dir.replace(/^.*\//, '')}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>关闭</button>
          <button className="btn" disabled={busy || loading} onClick={doFetch}>拉取远端 (fetch)</button>
          <button className="btn" disabled={loading} onClick={load}>{loading ? '刷新中…' : '刷新'}</button>
        </>
      }
    >
      {!refs && <div className="muted">读取中…</div>}
      {refs && !refs.isRepo && <div className="muted">该目录不是 Git 仓库。</div>}
      {refs && refs.isRepo && (
        <>
          <div className="branch-head">
            <span className="muted">当前分支</span>
            <span className="branch-cur">{refs.current || '（detached HEAD）'}</span>
            {refs.dirty > 0 && <span className="pill bad">未提交改动 {refs.dirty}</span>}
          </div>

          {refs.dirty > 0 && (
            <label className="branch-force">
              <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
              <span>强制切换（丢弃本地未提交改动 <code>checkout -f</code>）</span>
            </label>
          )}

          <div className="branch-new">
            <input
              placeholder="新分支名，如 feature/agent-flow"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && doCreate()}
            />
            <select value={fromBranch} onChange={(e) => setFromBranch(e.target.value)} title="基于哪个分支创建">
              {refs.local.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
            </select>
            <button className="btn primary" disabled={!newName.trim() || busy} onClick={doCreate}>新建分支</button>
          </div>

          <div className="branch-cols">
            <div className="branch-col">
              <div className="branch-col-title">本地分支（{refs.local.length}）</div>
              <div className="branch-list">
                {refs.local.map((b) => (
                  <div key={b.name} className={'branch-row' + (b.current ? ' current' : '')}>
                    <span className="branch-name" onClick={() => !b.current && doCheckout(b.name)} title="切换到此分支">
                      {b.current ? '● ' : '○ '}
                      {b.name}
                    </span>
                    {b.track && <span className="badge track">{b.track.replace(/[[\]]/g, '')}</span>}
                    {!b.current && (
                      <button className="btn small danger" disabled={busy} onClick={() => doDelete(b.name)}>删除</button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="branch-col">
              <div className="branch-col-title">远端分支（{refs.remote.length}）</div>
              <div className="branch-list">
                {refs.remote.length === 0 && <div className="muted" style={{ padding: 6 }}>无（可点「拉取远端」）</div>}
                {refs.remote.map((b) => (
                  <div key={b.name} className="branch-row">
                    <span className="branch-name" onClick={() => doCheckout(b.name)} title={`检出为本地分支 ${b.branch}`}>
                      ⇣ {b.name}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}
