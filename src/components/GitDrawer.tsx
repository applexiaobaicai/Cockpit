import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import EditorOpenButtons from './EditorOpenButtons';
import GitTerminal from './GitTerminal';
import { errText, failToast } from '../utils/toast';

const DiffReviewModal = lazy(() => import('./DiffReviewModal'));

const api = () => window.devdeck;

interface Props {
  dir: string;
  toast: (msg: string, err?: boolean) => void;
  onClose: () => void;
  onBranchChange?: () => void;
  width?: number;
}

interface Commit {
  hash: string;
  author: string;
  date: string;
  subject: string;
  refs: string;
}

interface Editor {
  id: string;
  name: string;
}

const QUICK = ['git status -sb', 'git diff', 'git diff --staged', 'git add -A', 'git log --oneline -10', 'git pull'];

function parseChange(line: string) {
  const code = line.slice(0, 2);
  const file = line.slice(3);
  const marks: string[] = [];
  if (code[0] && code[0] !== ' ' && code[0] !== '?') marks.push('暂存:' + code[0]);
  if (code[1] && code[1] !== ' ') marks.push('工作区:' + code[1]);
  if (code === '??') marks.push('未跟踪');
  let color = 'var(--text2)';
  if (code.includes('M')) color = 'var(--yellow)';
  if (code.includes('A')) color = 'var(--green)';
  if (code.includes('D')) color = 'var(--red)';
  const deleted = code.includes('D');
  return { code, file, marks, color, deleted };
}

export default function GitDrawer({ dir, toast, onClose, onBranchChange, width }: Props) {
  const [tab, setTab] = useState<'changes' | 'history'>('changes');
  const [branch, setBranch] = useState<string | null>(null);
  const [dirty, setDirty] = useState(0);
  const [changes, setChanges] = useState<string[]>([]);
  const [commits, setCommits] = useState<Commit[]>([]);
  const [isRepo, setIsRepo] = useState(true);
  const [loading, setLoading] = useState(false);
  const [editors, setEditors] = useState<Editor[]>([]);
  const [targets, setTargets] = useState<{ path: string; label: string; isRoot?: boolean }[]>([]);
  const [diffFile, setDiffFile] = useState<string | null>(null);
  const [diffText, setDiffText] = useState('');
  const [diffLoading, setDiffLoading] = useState<string | null>(null);
  const runnerRef = useRef<((cmd: string) => void) | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const refs = await api().tools.gitRefs(dir);
      setIsRepo(!!refs?.isRepo);
      setBranch(refs?.current || null);
      setDirty(refs?.dirty || 0);
      setChanges(refs?.changes || []);
      if (refs?.isRepo) {
        const r = await api().tools.gitLog(dir, 80);
        setCommits(r?.commits || []);
      } else {
        setCommits([]);
      }
    } catch (e: any) {
      failToast(toast, '读取 Git ', e);
    } finally {
      setLoading(false);
    }
  }, [dir, toast]);

  useEffect(() => {
    refresh();
    api()
      .tools.editors()
      .then((l: Editor[]) => setEditors(Array.isArray(l) ? l : []))
      .catch(() => setEditors([]));
    api()
      .project.openTargets(dir)
      .then((t: any[]) => {
        const list = Array.isArray(t) ? t : [];
        setTargets(list);
      })
      .catch(() => setTargets([]));
  }, [refresh, dir]);

  // 在别处（分支弹窗 / 内嵌终端 / 外部编辑器）切换分支后，这里也要自动跟上，
  // 否则分支名与变更列表会一直停在旧分支。轻量轮询 gitRefs，分支变化时再刷新历史。
  const branchRef = useRef<string | null>(null);
  branchRef.current = branch;
  useEffect(() => {
    let alive = true;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const refs = await api().tools.gitRefs(dir);
        if (!alive) return;
        const nextBranch = refs?.current || null;
        setIsRepo(!!refs?.isRepo);
        setDirty(refs?.dirty || 0);
        const nextChanges: string[] = refs?.changes || [];
        setChanges((prev) => (prev.join('\n') === nextChanges.join('\n') ? prev : nextChanges));
        if (nextBranch !== branchRef.current) {
          branchRef.current = nextBranch;
          setBranch(nextBranch);
          if (refs?.isRepo) {
            const r = await api().tools.gitLog(dir, 80);
            if (alive) setCommits(r?.commits || []);
          }
        }
      } catch {
        /* 静默轮询，忽略瞬时错误 */
      } finally {
        busy = false;
      }
    };
    tick();
    const t = setInterval(tick, 10000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [dir]);

  // 切换工程/目录时立即清空上一个工程的残留，别让旧分支、旧变更、旧 diff 短暂显示成当前工程
  useEffect(() => {
    branchRef.current = null;
    setBranch(null);
    setChanges([]);
    setCommits([]);
    setDiffFile(null);
    setDiffText('');
  }, [dir]);

  const toggleDiff = async (file: string) => {
    if (diffFile === file) {
      setDiffFile(null);
      return;
    }
    setDiffFile(file);
    setDiffLoading(file);
    setDiffText('');
    try {
      const r = await api().tools.gitDiffFile(dir, file);
      setDiffText(r?.untracked ? '（新文件预览）\n' + (r.preview || '') : r?.diff || '（无 diff）');
    } catch (e: any) {
      setDiffText('读取 diff 失败：' + errText(e));
    } finally {
      setDiffLoading(null);
    }
  };

  return (
    <div className="git-drawer" style={width ? { width } : undefined}>
      <div className="git-drawer-head">
        <span className="git-drawer-title">Git</span>
        <span className="pill branch" title="当前分支">⎇ {branch || (isRepo ? '—' : '非仓库')}</span>
        {dirty > 0 && <span className="pill bad">{dirty} 改动</span>}
        <div className="spacer" />
        <EditorOpenButtons editors={editors} targets={targets} small />
        <button className="btn small primary" onClick={() => setReviewOpen(true)} title="全屏左右对比审阅，可直接修改并保存">
          审阅
        </button>
        <button className="btn small" disabled={loading} onClick={refresh}>{loading ? '…' : '刷新'}</button>
        <button className="btn small" onClick={onClose} title="关闭">×</button>
      </div>

      <div className="git-drawer-tabs">
        <div className={'git-tab' + (tab === 'changes' ? ' active' : '')} onClick={() => setTab('changes')}>
          变更 {changes.length ? `(${changes.length})` : ''}
        </div>
        <div className={'git-tab' + (tab === 'history' ? ' active' : '')} onClick={() => setTab('history')}>
          历史 {commits.length ? `(${commits.length})` : ''}
        </div>
      </div>

      <div className="git-drawer-body">
        {!isRepo && <div className="muted" style={{ padding: 12 }}>该目录不是 Git 仓库。</div>}
        {isRepo && tab === 'changes' && (
          <>
            {changes.length === 0 && <div className="muted" style={{ padding: 12 }}>工作区干净</div>}
            {changes.map((line, i) => {
              const c = parseChange(line);
              return (
                <div key={i}>
                  <div className={'git-change' + (c.deleted ? ' deleted' : '')}>
                    <span className="git-code" style={{ color: c.color }}>{c.code}</span>
                    <span className="git-path mono" title={c.file}>
                      {c.file}
                    </span>
                    <span className="muted" style={{ fontSize: 10, flex: 'none' }}>{c.marks.join(' · ')}</span>
                    <button className="btn small" disabled={diffLoading === c.file} onClick={() => toggleDiff(c.file)} title="查看 diff">
                      {diffLoading === c.file ? '…' : diffFile === c.file ? '收起' : 'diff'}
                    </button>
                  </div>
                  {diffFile === c.file && (
                    <pre className="git-diff-pre">{diffLoading === c.file ? '读取中…' : diffText}</pre>
                  )}
                </div>
              );
            })}
            {changes.length > 0 && (
              <div className="muted" style={{ padding: '8px 10px', fontSize: 11 }}>
                点 diff 就地查看改动。
              </div>
            )}
          </>
        )}
        {isRepo && tab === 'history' && (
          <>
            {commits.length === 0 && <div className="muted" style={{ padding: 12 }}>暂无提交记录</div>}
            {commits.map((c) => (
              <div key={c.hash} className="git-commit">
                <div className="git-commit-line1">
                  <span className="git-hash mono">{c.hash}</span>
                  <span className="git-subject">{c.subject}</span>
                </div>
                <div className="muted" style={{ fontSize: 10 }}>
                  {c.author} · {c.date}
                  {c.refs ? <span className="badge track" style={{ marginLeft: 6 }}>{c.refs.replace(/[()]/g, '')}</span> : null}
                </div>
              </div>
            ))}
          </>
        )}
      </div>

      <div className="git-drawer-console">
        <div className="git-quick">
          {QUICK.map((q) => (
            <button key={q} className="btn small" onClick={() => runnerRef.current?.(q)} title={`在终端执行 ${q}`}>
              {q.replace(/^git\s/, '')}
            </button>
          ))}
        </div>
        <GitTerminal dir={dir} onReady={(run) => { runnerRef.current = run; }} />
      </div>

      {reviewOpen && (
        <Suspense fallback={null}>
          <DiffReviewModal dir={dir} toast={toast} onClose={() => setReviewOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}
