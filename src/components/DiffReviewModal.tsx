import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import monaco from '../monaco';
import { langOf } from '../langOf';

const api = () => window.devdeck;

interface Change {
  code: string;
  file: string;
  deleted: boolean;
}
interface LintMsg {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: 'error' | 'warning';
  message: string;
  rule: string;
  source?: string;
}

function parseChanges(lines: string[]): Change[] {
  return (lines || []).map((l) => {
    const code = l.slice(0, 2);
    const file = l.slice(3);
    return { code, file, deleted: code.includes('D') };
  });
}
function codeColor(code: string) {
  if (code.includes('M')) return 'var(--yellow)';
  if (code.includes('A') || code === '??') return 'var(--green)';
  if (code.includes('D')) return 'var(--red)';
  return 'var(--text2)';
}

export default function DiffReviewModal({
  dir,
  toast,
  onClose,
}: {
  dir: string;
  toast: (msg: string, err?: boolean) => void;
  onClose: () => void;
}) {
  const [changes, setChanges] = useState<Change[]>([]);
  const [sel, setSel] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [lint, setLint] = useState<{ ok: boolean; messages: LintMsg[]; error?: string } | null>(null);
  const [linting, setLinting] = useState(false);
  const [search, setSearch] = useState('');

  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const origModelRef = useRef<monaco.editor.ITextModel | null>(null);
  const modModelRef = useRef<monaco.editor.ITextModel | null>(null);
  const absRef = useRef<string>('');
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  const loadChanges = useCallback(async () => {
    try {
      const refs = await api().tools.gitRefs(dir);
      setChanges(parseChanges(refs?.changes || []));
    } catch (e: any) {
      toast('读取变更失败：' + (e?.message || e), true);
    }
  }, [dir, toast]);
  useEffect(() => {
    loadChanges();
  }, [loadChanges]);
  useEffect(() => {
    if (!sel && changes.length) setSel(changes[0].file);
  }, [changes, sel]);

  const loadPair = useCallback(
    async (file: string) => {
      setLoading(true);
      try {
        const p = await api().tools.gitDiffPair(dir, file);
        absRef.current = p.abs || '';
        const lang = langOf(file);
        editorRef.current?.setModel(null);
        origModelRef.current?.dispose();
        modModelRef.current?.dispose();
        const origModel = monaco.editor.createModel(p.original || '', lang, monaco.Uri.parse('inmemory://orig/' + encodeURIComponent(file)));
        const modModel = monaco.editor.createModel(p.modified || '', lang, monaco.Uri.file(p.abs || file));
        origModelRef.current = origModel;
        modModelRef.current = modModel;
        editorRef.current?.setModel({ original: origModel, modified: modModel });
        modModel.onDidChangeContent(() => setDirty(true));
        setDirty(false);
        setLint(null);
      } catch (e: any) {
        toast('读取文件失败：' + (e?.message || e), true);
      } finally {
        setLoading(false);
      }
    },
    [dir, toast],
  );
  useEffect(() => {
    if (sel) loadPair(sel);
  }, [sel, loadPair]);

  useEffect(() => {
    if (!hostRef.current) return;
    const ed = monaco.editor.createDiffEditor(hostRef.current, {
      theme: 'vs-dark',
      renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: false,
      automaticLayout: true,
      originalEditable: false,
      readOnly: false,
      renderWhitespace: 'selection',
      ignoreTrimWhitespace: false,
      enableSplitViewResizing: true,
      fontSize: 12.5,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
    });
    editorRef.current = ed;
    return () => {
      ed.dispose();
      editorRef.current = null;
      origModelRef.current?.dispose();
      modModelRef.current?.dispose();
    };
  }, []);

  const save = useCallback(async () => {
    const m = modModelRef.current;
    if (!m || !sel || !absRef.current) return;
    try {
      await api().fs.writeText(absRef.current, m.getValue());
      setDirty(false);
      toast('已保存 ' + sel);
    } catch (e: any) {
      toast('保存失败：' + (e?.message || e), true);
    }
  }, [sel, toast]);

  const runLint = useCallback(async () => {
    if (!sel) return;
    setLinting(true);
    try {
      const r = await api().tools.lintFile(dir, sel);
      setLint(r);
      const model = modModelRef.current;
      if (model) {
        monaco.editor.setModelMarkers(
          model,
          'cockpit-lint',
          (r.messages || []).map((m: LintMsg) => ({
            startLineNumber: m.line,
            startColumn: m.column,
            endLineNumber: m.endLine,
            endColumn: m.endColumn,
            message: (m.rule ? `[${m.rule}] ` : '') + m.message,
            severity: m.severity === 'error' ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
          })),
        );
      }
      toast(r.ok ? `Lint：${(r.messages || []).length} 条问题` : r.error || 'Lint 失败', !r.ok);
    } catch (e: any) {
      toast('Lint 失败：' + (e?.message || e), true);
    } finally {
      setLinting(false);
    }
  }, [dir, sel, toast]);

  // Cmd/Ctrl+S 保存，Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (dirtyRef.current) save();
      }
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [save, onClose]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? changes.filter((c) => c.file.toLowerCase().includes(q)) : changes;
  }, [changes, search]);

  const errs = (lint?.messages || []).filter((m) => m.severity === 'error').length;
  const warns = (lint?.messages || []).filter((m) => m.severity === 'warning').length;

  return (
    <div className="diff-modal">
      <div className="diff-head">
        <span className="diff-title">Diff 审阅</span>
        <span className="muted mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {sel || '—'} {dirty ? '· 未保存' : ''}
        </span>
        <div className="spacer" />
        <button className="btn small" onClick={loadChanges}>刷新列表</button>
        <button className="btn small" disabled={linting || !sel} onClick={runLint}>
          {linting ? 'Lint 中…' : '运行 Lint'}
        </button>
        <button className={'btn small' + (dirty ? ' primary' : '')} disabled={!dirty} onClick={save}>
          保存 (⌘S)
        </button>
        <button className="btn small" onClick={onClose}>关闭</button>
      </div>

      <div className="diff-body">
        <div className="diff-side">
          <input placeholder="筛选文件…" value={search} onChange={(e) => setSearch(e.target.value)} />
          <div className="diff-filelist">
            {filtered.length === 0 && <div className="muted" style={{ padding: 10 }}>没有变更文件</div>}
            {filtered.map((c) => (
              <div
                key={c.file}
                className={'diff-file' + (sel === c.file ? ' active' : '')}
                onClick={() => setSel(c.file)}
                title={c.file}
              >
                <span className="diff-code" style={{ color: codeColor(c.code) }}>{c.code}</span>
                <span className="diff-fname mono">{c.file}</span>
              </div>
            ))}
          </div>
          {lint && (
            <div className="diff-problems">
              <div className="muted" style={{ padding: '6px 8px' }}>
                {lint.ok ? `Lint：${errs} 错误 / ${warns} 警告` : lint.error}
              </div>
              <div className="diff-problems-list">
                {(lint.messages || []).map((m, i) => (
                  <div
                    key={i}
                    className={'diff-problem ' + m.severity}
                    onClick={() => {
                      const ed = editorRef.current?.getModifiedEditor();
                      if (ed) {
                        ed.revealLineInCenter(m.line);
                        ed.setPosition({ lineNumber: m.line, column: m.column });
                        ed.focus();
                      }
                    }}
                    title={m.message}
                  >
                    <span className="mono">{m.line}:{m.column}</span>{' '}
                    <span className="muted">{m.source === 'typescript' ? 'TS' : 'ESLint'}</span>{' '}
                    {m.rule ? `[${m.rule}] ` : ''}
                    {m.message}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="diff-main">
          <div className="diff-host" ref={hostRef} />
          {loading && <div className="diff-loading">加载中…</div>}
        </div>
      </div>
    </div>
  );
}
