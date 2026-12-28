import { memo, useCallback, useEffect, useRef, useState } from 'react';
import RichMarkdown, { ChatImage } from './RichMarkdown';
import { Modal } from './Modal';
import SessionPicker, { type ResumeItem } from './SessionPicker';
import QuestionsPanel, { type PendingQuestions } from './QuestionsPanel';
import { fmtCost, fmtPct, fmtTokens, usageTip, type UsageInfo } from '../usage';

const api = () => window.devdeck;
const hasMultiConductors = () => typeof api()?.orchestrator?.conductors === 'function';

interface Run {
  id: string;
  title: string;
  project: string;
  tool: string;
  status: string;
  sessionId: string | null;
  pid: number | null;
  startedAt: number;
  endedAt: number | null;
  result: string;
  error: string;
  source?: any;
  parentId?: string | null;
  rootId?: string;
  conductorId?: string;
  depth?: number;
  callbackTargets?: string[];
  callbacks?: { id: string; from: string; target?: string; kind?: string; text: string; ts?: number; woken?: boolean; wakeRunId?: string | null; notifyOnly?: boolean; error?: string }[];
  notifyCallbacks?: { id: string; from: string; target?: string; kind?: string; text: string; ts?: number; note?: string }[];
  prompt?: string;
  usage?: UsageInfo | null;
}
interface Attachment {
  id?: string;
  name?: string;
  mime?: string;
  size?: number;
  kind?: string;
  dataUrl?: string;
  text?: string;
  path?: string;
  src?: string;
  error?: string;
}
interface Msg {
  id: string;
  role: string;
  text: string;
  reasoning?: string;
  attachments?: Attachment[];
  /** 中止时保留的半截回复：仅界面记录（不进模型上下文） */
  interrupted?: boolean;
}
interface CurUserMsg {
  text: string;
  attachments: Attachment[];
}
interface Props {
  toast: (msg: string, err?: boolean) => void;
  selected?: string | null;
}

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


const AT_IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const AT_TEXT_EXTS = new Set([
  'txt', 'text', 'md', 'markdown', 'json', 'jsonc', 'json5', 'xml', 'html', 'htm', 'xhtml',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'properties', 'csv', 'tsv', 'log',
  'css', 'scss', 'sass', 'less', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'vue', 'svelte',
  'py', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'go', 'rs', 'c', 'h', 'cpp', 'cc',
  'cxx', 'hpp', 'cs', 'php', 'rb', 'swift', 'm', 'mm', 'dart', 'lua', 'r', 'sql', 'graphql',
  'gql', 'proto', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'dockerfile', 'makefile',
  'gitignore', 'editorconfig', 'diff', 'patch', 'tex', 'latex',
]);

function fmtSize(n?: number) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  return (v / 1024 / 1024).toFixed(1) + ' MB';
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

function sameStrArr(a: string[], b: string[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameRuns(a: Run[], b: Run[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const sig = (r: Run) =>
    [
      r.id, r.status, r.title, r.result ? r.result.length : 0, r.error || '', r.endedAt || 0, r.pid || 0, r.sessionId || '',
      r.usage
        ? [r.usage.steps, r.usage.input, r.usage.output, r.usage.reasoning, r.usage.cacheRead, r.usage.cacheWrite, r.usage.total, r.usage.contextTokens, r.usage.cacheHitRate, r.usage.cost ?? ''].join(',')
        : '',
    ].join('|');
  for (let i = 0; i < a.length; i++) if (sig(a[i]) !== sig(b[i])) return false;
  return true;
}

function sameJson(a: any, b: any) {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('读取文件失败'));
    r.readAsDataURL(file);
  });
}

function isTextLikeFile(file: File) {
  const mime = String(file.type || '').toLowerCase();
  const ext = (String(file.name || '').match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
  if (mime.startsWith('text/')) return true;
  if (/^application\/(json|xml|javascript|x-yaml|yaml|x-sh|x-httpd-php|sql|graphql)$/.test(mime)) return true;
  return AT_TEXT_EXTS.has(ext);
}

async function fileToAttachment(file: File): Promise<Attachment> {
  const name = file.name || `粘贴图片-${Date.now()}.png`;
  const mime = file.type || '';
  const size = file.size || 0;
  const id = 'att_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  if (mime.startsWith('image/') || AT_IMAGE_RE.test(name)) {
    if (size > 12 * 1024 * 1024) throw new Error('图片超过 12MB 限制');
    const dataUrl = await readFileAsDataURL(file);
    return { id, name, mime: mime || 'image/png', size, kind: 'image', dataUrl };
  }
  if (isTextLikeFile(file)) {
    if (size > 5 * 1024 * 1024) throw new Error('文本文件超过 5MB 限制');
    const text = await file.text();
    return { id, name, mime: mime || 'text/plain', size, kind: 'text', text };
  }
  if (size > 25 * 1024 * 1024) throw new Error('文件超过 25MB 限制');
  let path = '';
  try {
    path = api()?.attach?.pathForFile?.(file) || (file as any).path || '';
  } catch {
    path = '';
  }
  if (path) return { id, name, mime, size, kind: 'file', path };
  const dataUrl = await readFileAsDataURL(file);
  return { id, name, mime, size, kind: 'file', dataUrl };
}

function AttachmentView({ items, onRemove }: { items: Attachment[]; onRemove?: (idx: number) => void }) {
  if (!items || !items.length) return null;
  return (
    <div className="orch-attach-list">
      {items.map((a, i) => {
        const isImg = a.kind === 'image';
        const src = a.dataUrl || a.src || '';
        return (
          <div key={a.id || i} className={'orch-attach-item' + (isImg ? ' is-image' : '')} title={a.name || ''}>
            {isImg ? (
              src ? (
                <ChatImage src={src} alt={a.name || '图片'} caption="" />
              ) : (
                <span className="orch-attach-icon">🖼</span>
              )
            ) : (
              <span className="orch-attach-icon">📄</span>
            )}
            <span className="orch-attach-name">{a.name || (isImg ? '图片' : '文件')}</span>
            {!isImg && <span className="orch-attach-size">{fmtSize(a.size)}</span>}
            {a.error && (
              <span className="orch-attach-err" title={a.error}>
                !
              </span>
            )}
            {onRemove && (
              <button type="button" className="orch-attach-x" title="移除" onClick={() => onRemove(i)}>
                ×
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}


type ComposerProps = {
  /** 草稿按 conductorId（= 工作/Agent）隔离持久化 */
  conductorId: string;
  onSend: (payload: { text: string; attachments: Attachment[] }) => Promise<boolean>;
  toast: (msg: string, err?: boolean) => void;
  /** 当前工作待答的结构化问题（Questions 面板；空则不渲染） */
  questions?: PendingQuestions | null;
  /** 答案提交成功后回调（刷新待答问题） */
  onAnswered?: () => void;
};

const DRAFT_SAVE_DEBOUNCE_MS = 800;
const DRAFT_EMPTY_SIG = '\u0000';
const Composer = memo(function Composer({ conductorId, onSend, toast, questions, onAnswered }: ComposerProps) {
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [sending, setSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // 草稿持久化：flush 统一从 draftRef 取「当前 conductorId + 当前内容」，避免保存到错误的 key
  const draftRef = useRef<{ conductorId: string; text: string; attachments: Attachment[] }>({ conductorId, text: '', attachments: [] });
  draftRef.current = { conductorId, text: input, attachments };
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const draftLoadedRef = useRef(false);
  const draftDirtyRef = useRef(false);
  const draftSigRef = useRef('');
  const draftTimerRef = useRef<number | null>(null);
  const draftErrRef = useRef('');

  const saveDraftNow = useCallback(() => {
    if (draftTimerRef.current != null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    if (!draftLoadedRef.current || !draftDirtyRef.current) return;
    const d = draftRef.current;
    if (!d.conductorId) return;
    draftDirtyRef.current = false;
    try {
      const p = api()?.orchestrator?.draftSave?.(d.conductorId, { text: d.text, attachments: d.attachments });
      Promise.resolve(p)
        .then((r: any) => {
          if (r && r.ok === false && r.error) {
            draftDirtyRef.current = true; // 失败保留脏标记，下次 blur/切换再试
            if (draftErrRef.current !== r.error) {
              draftErrRef.current = r.error;
              toastRef.current('草稿保存失败：' + r.error, true);
            }
          } else {
            draftErrRef.current = '';
          }
        })
        .catch(() => {
          draftDirtyRef.current = true;
        });
    } catch {
      draftDirtyRef.current = true;
    }
  }, []);

  // 切到该工作（含首次挂载）：读回草稿回填（损坏/缺失 → 服务端降级为空草稿）
  useEffect(() => {
    let alive = true;
    draftLoadedRef.current = false;
    draftDirtyRef.current = false;
    draftSigRef.current = '';
    draftErrRef.current = '';
    try {
      Promise.resolve(api()?.orchestrator?.draftLoad?.(conductorId))
        .then((d: any) => {
          if (!alive) return;
          const text = typeof d?.text === 'string' ? d.text : '';
          const atts = Array.isArray(d?.attachments) ? (d.attachments as Attachment[]) : [];
          if (text) setInput(text);
          if (atts.length) setAttachments(atts);
          draftLoadedRef.current = true;
        })
        .catch(() => {
          if (alive) draftLoadedRef.current = true;
        });
    } catch {
      draftLoadedRef.current = true;
    }
    return () => {
      alive = false;
    };
  }, [conductorId]);

  // 输入/附件变化 → 防抖 800ms 保存
  useEffect(() => {
    if (!draftLoadedRef.current) return;
    const sig = conductorId + DRAFT_EMPTY_SIG + input + DRAFT_EMPTY_SIG + attachments.map((a) => a.id || a.name || '').join(',');
    if (sig === draftSigRef.current) return;
    draftSigRef.current = sig;
    draftDirtyRef.current = true;
    if (draftTimerRef.current != null) window.clearTimeout(draftTimerRef.current);
    draftTimerRef.current = window.setTimeout(() => saveDraftNow(), DRAFT_SAVE_DEBOUNCE_MS);
  }, [conductorId, input, attachments, saveDraftNow]);

  // 切换 Agent / 卸载（key 重建）时 flush 保存
  useEffect(() => {
    return () => {
      saveDraftNow();
    };
  }, [saveDraftNow]);

  const addFiles = async (files: FileList | File[]) => {
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return;
    setAttaching(true);
    try {
      const added: Attachment[] = [];
      for (const f of list) {
        try {
          added.push(await fileToAttachment(f));
        } catch (e: any) {
          toast(`无法添加「${f.name || '文件'}」：${e?.message || e}`, true);
        }
      }
      if (added.length) {
        const remain = Math.max(0, 12 - attachments.length);
        if (remain <= 0) {
          toast('最多添加 12 个附件', true);
        } else {
          if (added.length > remain) toast('最多添加 12 个附件，已保留前面的', true);
          setAttachments((prev) => [...prev, ...added.slice(0, remain)].slice(0, 12));
        }
      }
    } finally {
      setAttaching(false);
    }
  };

  const handlePaste = (e: any) => {
    const files: File[] = [];
    const items = e.clipboardData?.items;
    if (items) {
      for (const it of Array.from(items) as any[]) {
        if (it.kind === 'file') {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (!files.length && e.clipboardData?.files?.length) {
      files.push(...(Array.from(e.clipboardData.files) as File[]));
    }
    if (files.length) {
      e.preventDefault();
      addFiles(files);
    }
  };

  const onDragOver = (e: any) => {
    e.preventDefault();
    if (e.dataTransfer?.types?.includes('Files')) setDragOver(true);
  };
  const onDragLeave = (e: any) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(false);
  };
  const onDrop = (e: any) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files || []) as File[];
    if (files.length) addFiles(files);
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && attachments.length === 0) || sending || attaching) return;
    const atts = attachments.slice();
    setSending(true);
    try {
      const ok = await onSend({ text, attachments: atts });
      if (ok) {
        setInput('');
        setAttachments([]);
        // 发送成功：清空输入框与附件，并删除该 conductor 的草稿文件与附件文件
        if (draftTimerRef.current != null) {
          window.clearTimeout(draftTimerRef.current);
          draftTimerRef.current = null;
        }
        draftDirtyRef.current = false;
        draftSigRef.current = conductorId + DRAFT_EMPTY_SIG + DRAFT_EMPTY_SIG;
        try {
          Promise.resolve(api()?.orchestrator?.draftClear?.(conductorId)).catch(() => {});
        } catch {
          /* ignore */
        }
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className={'orch-input-wrap' + (dragOver ? ' dragover' : '')}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {attachments.length > 0 && (
        <div className="orch-attach-tray">
          <AttachmentView
            items={attachments}
            onRemove={(i) => setAttachments((prev) => prev.filter((_, idx) => idx !== i))}
          />
        </div>
      )}
      {attaching && <div className="orch-attach-hint">正在解析附件…</div>}
      {questions && questions.questions && questions.questions.length > 0 && (
        <QuestionsPanel conductorId={conductorId} data={questions} toast={toast} onDone={onAnswered} />
      )}
      <div className="orch-input">
        <textarea
          value={input}
          placeholder="给本工作下指令，支持粘贴/拖拽图片和文件（也可点 📎 选择）…"
          onChange={(e) => setInput(e.target.value)}
          onPaste={handlePaste}
          onBlur={() => saveDraftNow()}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              send();
            }
          }}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            const files = Array.from(e.target.files || []);
            if (files.length) addFiles(files);
            e.currentTarget.value = '';
          }}
        />
        <button
          type="button"
          className="btn orch-attach-btn"
          title="添加图片或文件（支持粘贴、拖拽）"
          onClick={() => fileInputRef.current?.click()}
        >
          📎
        </button>
        <button
          className="btn primary"
          disabled={sending || attaching || (!input.trim() && attachments.length === 0)}
          onClick={send}
        >
          {sending ? '发送中…' : '发送'}
        </button>
      </div>
      {dragOver && <div className="orch-drop-mask">松开鼠标，添加图片或文件</div>}
    </div>
  );
});

function ThinkingBlock({
  text,
  active,
  defaultOpen,
}: {
  text?: string;
  active?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(!!defaultOpen);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (active && defaultOpen) setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  useEffect(() => {
    if (open && active && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [text, open, active]);
  if (!text || !text.trim()) return null;
  return (
    <div className={'orch-think' + (active ? ' active' : '') + (open ? ' open' : '')}>
      <button type="button" className="orch-think-head" onClick={() => setOpen((v) => !v)} title="点击展开/收起思考过程">
        <span className="orch-think-caret">{open ? '▾' : '▸'}</span>
        <span>{active ? '思考中…' : '思考过程'}</span>
        <span className="orch-think-meta">{text.length} 字</span>
      </button>
      {open && (
        <div className="orch-think-body" ref={bodyRef}>
          {text}
          {active && <span className="orch-think-cursor">▍</span>}
        </div>
      )}
    </div>
  );
}

// 推理内容做平滑逐字流式展示（模型/网关可能一次性灌出一大段 reasoning，Cusor 风格平滑吐出）
function StreamingThinking({
  text,
  active,
  onDrained,
}: {
  text: string;
  active: boolean;
  onDrained?: () => void;
}) {
  const [shown, setShown] = useState('');
  const shownRef = useRef('');
  const drainedRef = useRef(false);
  const onDrainedRef = useRef(onDrained);
  onDrainedRef.current = onDrained;
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const target = text || '';
      const cur = shownRef.current;
      if (cur.length < target.length) {
        const remaining = target.length - cur.length;
        const divisor = active ? 35 : 12;
        const step = Math.max(1, Math.ceil(remaining / divisor));
        const next = cur + target.slice(cur.length, cur.length + step);
        shownRef.current = next;
        setShown(next);
        raf = requestAnimationFrame(tick);
      } else if (!active && !drainedRef.current) {
        drainedRef.current = true;
        onDrainedRef.current && onDrainedRef.current();
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [text, active]);
  if (!text && !shown) return null;
  return <ThinkingBlock text={shown} active={active} defaultOpen={true} />;
}

const MessageRow = memo(
  function MessageRow({ msg }: { msg: Msg }) {
    const isCallback = msg.role === 'callback';
    return (
      <div className={'orch-msg ' + msg.role}>
        {isCallback ? (
          <div className="orch-cb-head">
            <span className="orch-cb-badge">回归结果</span>
            <span className="orch-cb-sub">{/^\[子任务回调\]/.test(msg.text) ? '任务回调' : '任务完成回调'}</span>
          </div>
        ) : (
          <div className="orch-role">{msg.role === 'user' ? '你' : msg.role === 'system' ? '系统' : '工作'}</div>
        )}
        <div className="orch-text">
          {msg.role === 'user' ? (
            msg.text
          ) : (
            <>
              {msg.role === 'assistant' && msg.reasoning && <ThinkingBlock text={msg.reasoning} />}
              <RichMarkdown text={msg.text} />
            </>
          )}
          {msg.role === 'assistant' && msg.interrupted && (
            <div className="orch-interrupted-tag">已中止 · 未进入模型上下文（仅界面记录）</div>
          )}
          {msg.role === 'user' && msg.attachments && msg.attachments.length > 0 && (
            <AttachmentView items={msg.attachments} />
          )}
        </div>
      </div>
    );
  },
  (a, b) => a.msg === b.msg
);

interface SubTab {
  /** 二级 tab 唯一 id（= 会话 id） */
  id: string;
  /** 复用的既有 Agent 会话 id（dispatch 的 sessionId） */
  sessionId: string;
  title: string;
  /** 该会话所属工程目录（续跑 run 的 project） */
  dir: string;
  /** 会话对应的工具（取不到时 dispatch 用后端默认值 direct） */
  agent?: string;
  /** 该会话对应的任务（run）id 列表；渲染时用 runs state 实时解析，状态始终取最新 */
  runIds: string[];
}
interface ConductorInfo {
  id: string;
  name: string;
  createdAt?: number;
  updatedAt?: number;
  order?: number;
  messageCount?: number;
}
interface ArchivedConductor {
  id: string;
  name: string;
  createdAt?: number;
  updatedAt?: number;
  archivedAt?: number;
  messageCount?: number;
}
interface StreamState {
  runId: string;
  active: boolean;
  text: string;
  reasoning: string;
  error: string;
  status?: string;
  steps: string[];
  startedAt: number;
  images: any[];
  /** 本回合被人工中止（保留已流式文本，仅界面记录） */
  aborted?: boolean;
}

export default function OrchestratorConsole({ toast, selected }: Props) {
  const [starting, setStarting] = useState(true);
  const [ready, setReady] = useState(false);
  const [statusErr, setStatusErr] = useState('');
  const [targets, setTargets] = useState<string[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [messages, setMessages] = useState<Msg[]>([]);
  // 当前工作待答的结构化问题（cursor 式 Questions 面板数据；null=无）
  const [questions, setQuestions] = useState<PendingQuestions | null>(null);
  const [conductors, setConductors] = useState<ConductorInfo[]>([]);
  const [archived, setArchived] = useState<ArchivedConductor[]>([]);
  const [showArchive, setShowArchive] = useState(false);
  const [activeCid, setActiveCid] = useState('');
  const [listCollapsed, setListCollapsed] = useState(false);
  // 记忆调试面板（M5b）：默认折叠，点开按钮才请求 IPC 并渲染
  const [memDebugOpen, setMemDebugOpen] = useState(false);
  const [memDebugBusy, setMemDebugBusy] = useState(false);
  const [memDebug, setMemDebug] = useState<any | null>(null);
  const [editingCid, setEditingCid] = useState<string | null>(null);
  const [editingWhere, setEditingWhere] = useState<'tab' | 'list' | null>(null);
  const [editingName, setEditingName] = useState('');
  const [dragCid, setDragCid] = useState<string | null>(null);
  const [dragOverCid, setDragOverCid] = useState<string | null>(null);
  const editCancelRef = useRef(false);
  const activeCidRef = useRef('');
  activeCidRef.current = activeCid;
  const [streams, setStreams] = useState<Record<string, StreamState>>({});
  const stream = activeCid ? streams[activeCid] || null : null;
  // 主 Agent 当前回合「中止」按钮的请求进行中态（disabled 防重复点击；后端亦幂等）
  const [abortTurnBusy, setAbortTurnBusy] = useState(false);
  const [nowTs, setNowTs] = useState(Date.now());
  // 主 Agent 头部轻量指标：tokens 实时吞吐量（只走 token-throughput 插件通道，本组件不解析日志）
  const [tps, setTps] = useState<{ nowTokensPerSec?: number; windowSec?: number; idle?: boolean; activeRuns?: any[] } | null>(null);
  useEffect(() => {
    let alive = true;
    let offUpdate: any = null;
    const fetchTps = async () => {
      try {
        const plugins = api()?.plugins;
        if (!plugins || typeof plugins.call !== 'function') {
          if (alive) setTps(null);
          return;
        }
        const r = await plugins.call('token-throughput', 'getThroughput', {
          conductorId: activeCid || 'conductor',
          window: 15,
        });
        if (alive) setTps(r && typeof r === 'object' ? r : null);
      } catch {
        // 插件被禁用 / 未加载 / 接口异常：静默降级为 —，不弹 toast、不影响其它渲染
        if (alive) setTps(null);
      }
    };
    fetchTps();
    const timer = window.setInterval(fetchTps, 2000);
    try {
      const plugins = api()?.plugins;
      if (plugins && typeof plugins.onUpdate === 'function') offUpdate = plugins.onUpdate(() => { fetchTps(); });
    } catch {
      /* ignore */
    }
    return () => {
      alive = false;
      window.clearInterval(timer);
      try {
        if (typeof offUpdate === 'function') offUpdate();
      } catch {
        /* ignore */
      }
    };
  }, [activeCid]);

  const [showLog, setShowLog] = useState<string | null>(null);
  const [logText, setLogText] = useState('');

  const [taskSrc, setTaskSrc] = useState('');

  // 会话库（汇总所有项目的 OpenCode 会话）
  const [sessList, setSessList] = useState<any[]>([]);
  const [sessProject, setSessProject] = useState('');
  const [sessSearch, setSessSearch] = useState('');
  const [sessSel, setSessSel] = useState<any>(null);
  const [sessErr, setSessErr] = useState('');
  const [favIds, setFavIds] = useState<Set<string>>(new Set());

  // 二级任务区域：按「工作」(conductor id) 分组的二级会话 tab；仅在用过「恢复会话…」后才有内容
  const [subTabs, setSubTabs] = useState<Record<string, SubTab[]>>({});
  const [activeSubId, setActiveSubId] = useState<Record<string, string>>({});
  const [resumePickerOpen, setResumePickerOpen] = useState(false);

  useEffect(() => {
    api()
      .sessions.favList()
      .then((l: any) => setFavIds(new Set(Array.isArray(l) ? l : [])))
      .catch(() => {});
    const off = api().sessions.onFavChanged((e: any) => {
      if (e && e.id) {
        setFavIds((prev) => {
          const n = new Set(prev);
          if (e.fav) n.add(e.id);
          else n.delete(e.id);
          return n;
        });
      }
    });
    return off;
  }, []);

  const toggleFav = async (id: string) => {
    try {
      await api().sessions.favToggle(id);
    } catch (e: any) {
      toast('收藏操作失败：' + (e?.message || e), true);
    }
  };
  const delSess = async (s: any) => {
    if (!window.confirm('删除会话「' + (s.title || s.id) + '」？该操作不可恢复。')) return;
    try {
      const r = await api().sessions.delete(s.id);
      if (!r?.ok) {
        toast('删除失败：' + (r?.error || ''), true);
        return;
      }
      toast('已删除会话');
      setSessSel((x: any) => (x && x.id === s.id ? null : x));
      loadSessions();
    } catch (e: any) {
      toast('删除失败：' + (e?.message || e), true);
    }
  };

  const loadSessions = useCallback(async (search?: string) => {
    try {
      const r = await api().sessions.list(search ?? sessSearch);
      const nextSessions = Array.isArray(r?.sessions) ? r.sessions : [];
      setSessList((prev) => (sameJson(prev, nextSessions) ? prev : nextSessions));
      setSessErr(r?.error || '');
    } catch (e: any) {
      setSessErr(String(e?.message || e));
    }
  }, [sessSearch]);

  const copySid = async (id: string) => {
    try {
      await api().clip.write(id);
      toast('已复制会话ID：' + id);
    } catch (e: any) {
      toast('复制失败：' + (e?.message || e), true);
    }
  };

  useEffect(() => {
    const t = setTimeout(() => loadSessions(), 250);
    return () => clearTimeout(t);
  }, [sessSearch, loadSessions]);
  useEffect(() => {
    const t = setInterval(() => {
      loadSessions();
    }, 6000);
    return () => clearInterval(t);
  }, [loadSessions]);

  // 模型设置
  const [llmOpen, setLlmOpen] = useState(false);
  const [providers, setProviders] = useState<any[]>([]);
  const [llmCfg, setLlmCfg] = useState<any>({});
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [customModel, setCustomModel] = useState('');
  const [llmTesting, setLlmTesting] = useState(false);
  const [llmTestMsg, setLlmTestMsg] = useState('');
  const [llmSaving, setLlmSaving] = useState(false);
  const [llmNotice, setLlmNotice] = useState('');
  const [curModel, setCurModel] = useState('');

  const loadCurModel = useCallback(async () => {
    try {
      const s = await api().llm.settings();
      if (s?.model) {
        const p = s.provider && s.provider !== 'opencode' ? s.provider + '/' : '';
        setCurModel(p + s.model);
      } else {
        setCurModel('');
      }
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    loadCurModel();
  }, [loadCurModel]);

  const openLlm = async () => {
    setLlmOpen(true);
    setFetchedModels([]);
    try {
      const [cfg, provs] = await Promise.all([api().llm.settings(), api().llm.providers()]);
      setLlmCfg(cfg || {});
      setCustomModel(cfg?.model || '');
      setProviders(Array.isArray(provs) ? provs : []);
      setLlmTestMsg('');
      setLlmNotice('');
    } catch (e: any) {
      setLlmNotice('读取模型设置失败：' + (e?.message || e));
    }
  };

  const selProv = providers.find((x) => x.id === llmCfg.provider);
  const knownModels: string[] = (selProv?.models as string[]) || [];
  const modelOptions = [...new Set([...knownModels, ...fetchedModels])];
  const modelInOptions = !!llmCfg.model && modelOptions.includes(llmCfg.model);

  const pickProvider = (id: string) => {
    const p = providers.find((x) => x.id === id);
    setLlmCfg((c: any) => ({
      ...c,
      provider: id,
      baseURL: p?.baseURL || c.baseURL || '',
      apiKey: p?.apiKey || c.apiKey || '',
      model: p?.defaultModel || p?.models?.[0] || '',
    }));
    setFetchedModels([]);
  };

  const testLlm = async () => {
    setLlmTesting(true);
    setLlmTestMsg('');
    try {
      const r = await api().llm.test(llmCfg);
      if (r?.ok) {
        const m = Array.isArray(r.models) ? r.models : [];
        setFetchedModels(m);
        setLlmTestMsg(`连接成功 ✓，${m.length} 个模型（已加入下拉可选用）`);
      } else {
        setLlmTestMsg('连接失败：' + (r?.error || '未知错误'));
      }
    } catch (e: any) {
      setLlmTestMsg('测试出错：' + (e?.message || e));
    } finally {
      setLlmTesting(false);
    }
  };

  const fetchLlmModels = async () => {
    setLlmTesting(true);
    setLlmTestMsg('');
    try {
      const r = await api().llm.models(llmCfg);
      if (r?.ok) {
        const m = Array.isArray(r.models) ? r.models : [];
        setFetchedModels(m);
        setLlmTestMsg(`拉取到 ${m.length} 个模型，已加入下拉可选用`);
      } else {
        setLlmTestMsg('拉取失败：' + (r?.error || '未知错误'));
      }
    } catch (e: any) {
      setLlmTestMsg('拉取出错：' + (e?.message || e));
    } finally {
      setLlmTesting(false);
    }
  };

  const saveLlm = async () => {
    setLlmSaving(true);
    setLlmNotice('');
    try {
      await api().llm.save(llmCfg);
      setLlmNotice('已保存，后续对话使用该模型');
      loadCurModel();
    } catch (e: any) {
      setLlmNotice('保存失败：' + (e?.message || e));
    } finally {
      setLlmSaving(false);
    }
  };

  const msgsRef = useRef<HTMLDivElement | null>(null);
  const msgsInnerRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const lastMsgKey = useRef('');
  // 当前回合用户消息（乐观回显，避免等待 DB 轮询）
  const [curUser, setCurUser] = useState<CurUserMsg | null>(null);

  const scrollToBottom = useCallback((force = false) => {
    if (force) stickRef.current = true;
    else if (!stickRef.current) return;
    const el = msgsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const scheduleScrollBottom = useCallback(
    (force = true) => {
      if (force) stickRef.current = true;
      const tick = () => scrollToBottom(force);
      requestAnimationFrame(() => {
        tick();
        requestAnimationFrame(tick);
      });
      window.setTimeout(tick, 60);
    },
    [scrollToBottom],
  );

  // 消息内容异步渲染（Markdown / 图片 / Mermaid）会持续撑高内容；贴底时跟随到底部
  useEffect(() => {
    const el = msgsInnerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stickRef.current) scrollToBottom();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [scrollToBottom]);

  const loadMessages = useCallback(
    async (cid: string, force = false) => {
      const targetCid = cid || activeCidRef.current || 'conductor';
      try {
        const list = (
          hasMultiConductors()
            ? await api().orchestrator.messages(targetCid, 80)
            : await api().orchestrator.messages(80)
        ) as Msg[];
        if (activeCidRef.current && activeCidRef.current !== targetCid) return;
        const arr = Array.isArray(list) ? list : [];
        const key =
          arr.length +
          ':' +
          (arr[arr.length - 1]?.id || '') +
          ':' +
          (arr[arr.length - 1]?.text?.length || 0) +
          ':' +
          (arr[arr.length - 1]?.reasoning?.length || 0) +
          ':' +
          (arr[arr.length - 1]?.attachments?.length || 0);
        if (force || key !== lastMsgKey.current) {
          lastMsgKey.current = key;
          setMessages(arr);
          scheduleScrollBottom(true);
        }
        // 一旦 DB 里出现了这条用户消息，就撤掉乐观回显，改由历史列表展示
        setCurUser((u) => {
          if (!u) return u;
          return arr.some(
            (m) =>
              m.role === 'user' &&
              m.text === u.text &&
              (m.attachments?.length || 0) === (u.attachments?.length || 0)
          )
            ? null
            : u;
        });
      } catch {
        /* 启动中可能暂时取不到会话 */
      }
    },
    [scheduleScrollBottom]
  );

  // 待答的结构化问题（orchestrator:questions；无待答题返回 null）
  const loadQuestions = useCallback(async (cid?: string) => {
    try {
      const apiq = api()?.orchestrator;
      if (!apiq || typeof apiq.questions !== 'function') return;
      const q = await apiq.questions(cid || activeCidRef.current || 'conductor');
      setQuestions(q && q.questions && q.questions.length ? q : null);
    } catch {
      /* 无待答问题 / 接口不可用：静默忽略 */
    }
  }, []);

  const refreshConductors = useCallback(async () => {
    if (!hasMultiConductors()) return;
    try {
      const r = await api().orchestrator.conductors();
      const list: ConductorInfo[] = Array.isArray(r?.conductors) ? r.conductors : [];
      if (!list.length) return;
      setConductors((prev) => (sameJson(prev, list) ? prev : list));
      if (!activeCidRef.current || !list.some((c) => c.id === activeCidRef.current)) {
        const aid = r && list.some((c) => c.id === r.activeId) ? r.activeId : list[0].id;
        activeCidRef.current = aid;
        setActiveCid(aid);
      }
    } catch {
      /* ignore */
    }
  }, []);

  const refreshArchived = useCallback(async () => {
    if (typeof api()?.orchestrator?.archivedConductors !== 'function') return;
    try {
      const r = await api().orchestrator.archivedConductors();
      const list: ArchivedConductor[] = Array.isArray(r) ? r : [];
      setArchived((prev) => (sameJson(prev, list) ? prev : list));
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    if (starting) return;
    refreshArchived();
  }, [starting, refreshArchived]);

  const loadStatus = useCallback(async () => {
    try {
      const st = await api().orchestrator.status();
      const tl = (await api().orchestrator.targets()) as string[];
      const nextTargets = Array.isArray(tl) ? tl : [];
      const nextReady = !!st?.ready;
      const nextRuns = Array.isArray(st?.runs) ? st.runs : [];
      setTargets((prev) => (sameStrArr(prev, nextTargets) ? prev : nextTargets));
      setReady((prev) => (prev === nextReady ? prev : nextReady));
      setRuns((prev) => (sameRuns(prev, nextRuns) ? prev : nextRuns));
    } catch {
      /* ignore */
    }
  }, []);

  // 记忆调试（M5b）：只在面板展开时按当前工作请求一次；旧版 preload 无该方法时降级提示，不报错
  const loadMemDebug = useCallback(async (cid: string) => {
    if (typeof api()?.orchestrator?.memoryDebug !== 'function') {
      setMemDebug({ ok: false, error: '当前版本不支持记忆调试' });
      return;
    }
    setMemDebugBusy(true);
    try {
      const r = await api().orchestrator.memoryDebug(cid || activeCidRef.current || 'conductor');
      setMemDebug(r && typeof r === 'object' ? r : { ok: false, error: '返回为空' });
    } catch (e: any) {
      setMemDebug({ ok: false, error: String((e && e.message) || e) });
    } finally {
      setMemDebugBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!memDebugOpen) return;
    loadMemDebug(activeCidRef.current || activeCid || 'conductor');
  }, [memDebugOpen, activeCid, loadMemDebug]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        let list: ConductorInfo[] = [];
        let backendActive = '';
        if (hasMultiConductors()) {
          try {
            const r = await api().orchestrator.conductors();
            if (Array.isArray(r?.conductors)) list = r.conductors;
            backendActive = r?.activeId || '';
          } catch {
            /* ignore */
          }
        }
        if (!list.length) list = [{ id: 'conductor', name: '工作' }];
        if (!alive) return;
        const aid = list.some((c) => c.id === backendActive) ? backendActive : list[0].id;
        activeCidRef.current = aid;
        setConductors(list);
        setActiveCid(aid);
        const st = await api().orchestrator.ensure();
        if (!alive) return;
        setReady(!!st?.ready);
        const initTargets = (await api().orchestrator.targets()) || [];
        const initRuns = (await api().orchestrator.runs()) || [];
        setTargets((prev) => (sameStrArr(prev, initTargets) ? prev : initTargets));
        setRuns((prev) => (sameRuns(prev, initRuns) ? prev : initRuns));
        await loadMessages(aid, true);
        scheduleScrollBottom(true);
      } catch (e: any) {
        const msg = String(e?.message || e);
        // 主进程未加载新代码（IPC 处理器缺失）：Vite HMR 只更新了渲染层，需要完整重启应用
        if (msg.includes('No handler registered')) {
          if (alive) setStatusErr('主进程还是旧版本（没有 orchestrator 处理器）。请完整退出 Cockpit 后重新启动（Cmd+Q 或菜单栏托盘「退出」，会停掉当前托管的服务）。');
        } else if (alive) {
          setStatusErr(msg + '（请确认 opencode 已安装且在 PATH 中）');
        }
      } finally {
        if (alive) setStarting(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [loadMessages, scheduleScrollBottom]);

  useEffect(() => {
    const patchStream = (cid: string, runId: string, fn: (s: StreamState) => StreamState | null) => {
      setStreams((prev) => {
        const s = prev[cid];
        if (!s || s.runId !== runId) return prev;
        const next = fn(s);
        if (next === s) return prev;
        if (!next) {
          const cp = { ...prev };
          delete cp[cid];
          return cp;
        }
        return { ...prev, [cid]: next };
      });
    };
    const off = api().orchestrator.onUpdate((e: any) => {
      if (!e) return;
      if (e.type === 'questions') {
        const qcid = String(e.conductorId || 'conductor');
        if (!activeCidRef.current || qcid === (activeCidRef.current || 'conductor')) {
          setQuestions(e.questions && e.questions.questions && e.questions.questions.length ? e.questions : null);
        }
        return;
      }
      if (e.type === 'run' && e.run) {
        setRuns((prev) => {
          const i = prev.findIndex((r) => r.id === e.run.id);
          if (i < 0) return [e.run, ...prev];
          const next = prev.slice();
          next[i] = e.run;
          return next;
        });
      } else if (e.type === 'runs' && Array.isArray(e.runs)) {
        setRuns((prev) => (sameRuns(prev, e.runs) ? prev : e.runs));
      } else if (e.type === 'status' && e.status) {
        const nextReady = !!e.status.ready;
        setReady((prev) => (prev === nextReady ? prev : nextReady));
        if (Array.isArray(e.status.runs)) {
          setRuns((prev) => (sameRuns(prev, e.status.runs) ? prev : e.status.runs));
        }
      } else if (e.type === 'stream') {
        const cid = String(e.conductorId || (e.run && e.run.conductorId) || 'conductor');
        const p = e.payload || {};
        if (p.kind === 'start') {
          // 同一 runId 重试时保留已有内容（如“重建中”提示）
          setStreams((prev) => {
            const old = prev[cid];
            if (old && old.runId === e.runId) {
              return { ...prev, [cid]: { ...old, active: true, error: '', status: undefined } };
            }
            return {
              ...prev,
              [cid]: {
                runId: e.runId,
                active: true,
                text: '',
                reasoning: '',
                error: '',
                status: undefined,
                steps: [],
                startedAt: Date.now(),
                images: [],
              },
            };
          });
        } else if (p.kind === 'delta' && typeof p.text === 'string') {
          patchStream(cid, e.runId, (s) => ({ ...s, text: s.text + p.text }));
        } else if (p.kind === 'reasoning' && typeof p.text === 'string') {
          patchStream(cid, e.runId, (s) => ({ ...s, reasoning: (s.reasoning || '') + p.text }));
        } else if (p.kind === 'note') {
          patchStream(cid, e.runId, (s) => ({ ...s, text: (s.text ? s.text + '\n' : '') + '【' + String(p.text || '') + '】' }));
        } else if (p.kind === 'status') {
          const st = String(p.text || '');
          patchStream(cid, e.runId, (s) => {
            const steps = s.steps || [];
            const nextSteps = steps.length && steps[steps.length - 1] === st ? steps : [...steps, st].slice(-20);
            return { ...s, status: st, steps: nextSteps };
          });
        } else if (p.kind === 'image' && p.image) {
          patchStream(cid, e.runId, (s) => ({ ...s, images: [...(s.images || []), p.image] }));
        } else if (p.kind === 'error') {
          patchStream(cid, e.runId, (s) => ({ ...s, error: String(p.error || '运行出错'), active: false }));
        } else if (p.kind === 'aborted') {
          // 用户主动中止当前回合：不当成失败（不写 error），保留已流式文本并标「已中止」（仅界面记录，不进模型上下文）
          // patchStream 内已校验 s.runId === e.runId，迟到的旧代次 chunk 不会重新点亮 active
          patchStream(cid, e.runId, (s) => ({ ...s, active: false, status: undefined, error: '', aborted: true }));
        } else if (p.kind === 'done') {
          patchStream(cid, e.runId, (s) => {
            if (s.error) return { ...s, active: false, status: undefined };
            // 已中止：保留半截文本这条流（带「已中止」标记），等从 messages.json 读回同文时由去重隐藏
            if (s.aborted) return { ...s, active: false, status: undefined };
            // 有思考过程时先留在界面上，等逐字流式吐完再清掉；否则立即清
            if (!s.reasoning) return null;
            return { ...s, active: false, status: undefined };
          });
          setTimeout(() => {
            if (activeCidRef.current === cid) loadMessages(cid);
            refreshConductors();
          }, 500);
        }
      } else if (e.type === 'image' && e.image) {
        const cid = String(e.conductorId || 'conductor');
        setStreams((prev) => {
          const s = prev[cid];
          if (!s) return prev;
          if ((s.images || []).some((im: any) => im && im.id && im.id === e.image.id)) return prev;
          return { ...prev, [cid]: { ...s, images: [...(s.images || []), e.image] } };
        });
      }
    });
    return () => off();
  }, [loadMessages, refreshConductors]);

  useEffect(() => {
    if (starting) return;
    const tick = () => {
      loadMessages(activeCidRef.current);
      loadStatus();
      refreshConductors();
      loadQuestions(activeCidRef.current);
    };
    tick();
    const t = setInterval(tick, 2500);
    return () => clearInterval(t);
  }, [starting, loadMessages, loadStatus, refreshConductors, loadQuestions]);

  // 切回工作台 / 切换工作页签后，始终滚动到会话内容底部
  useEffect(() => {
    if (!activeCid) return;
    stickRef.current = true;
    scheduleScrollBottom(true);
  }, [activeCid, scheduleScrollBottom]);

  // 流式输出时实时滚到底部（文本/思考一到达就滚动）
  useEffect(() => {
    if (!stream) return;
    scrollToBottom(true);
  }, [stream?.text, stream?.reasoning, stream?.steps?.length, stream?.active, scrollToBottom]);



  // 生成期间 / 任务看板有运行中任务时计时，让长时间等待有明确反馈
  // 单一全局 ticker，递归 setTimeout 对齐到下一个整秒边界（墙钟为真值，避免 2~3 秒才跳一次）
  const boardHasRunning = runs.some(
    (r) => r.status === 'running' && (r.conductorId || 'conductor') === (activeCid || 'conductor')
  );
  useEffect(() => {
    if (!stream?.active && !boardHasRunning) return;
    setNowTs(Date.now());
    let t = 0;
    const schedule = () => {
      t = window.setTimeout(() => {
        const now = Date.now();
        // 仅当整秒变化时才 setState，避免同秒重复渲染
        setNowTs((prev) => (Math.floor(now / 1000) === Math.floor(prev / 1000) ? prev : now));
        schedule();
      }, 1000 - (Date.now() % 1000));
    };
    schedule();
    return () => window.clearTimeout(t);
  }, [stream?.active, boardHasRunning]);

  const switchConductor = useCallback(
    async (cid: string) => {
      if (!cid || cid === activeCidRef.current) return;
      activeCidRef.current = cid;
      setActiveCid(cid);
      setCurUser(null);
      lastMsgKey.current = '';
      setMessages([]);
      stickRef.current = true;
      scheduleScrollBottom(true);
      if (hasMultiConductors()) {
        try {
          await api().orchestrator.conductorSelect(cid);
        } catch {
          /* ignore */
        }
      }
      setQuestions(null);
      loadQuestions(cid);
      await loadMessages(cid, true);
      scheduleScrollBottom(true);
    },
    [loadMessages, scheduleScrollBottom, loadQuestions]
  );

  const createConductor = async () => {
    if (!hasMultiConductors()) {
      toast('新增工作需重启 Cockpit 后生效（主进程代码已更新）', true);
      return;
    }
    try {
      const c = await api().orchestrator.conductorCreate({});
      if (!c?.id) throw new Error('创建失败');
      setConductors((prev) => [...prev.filter((x) => x.id !== c.id), c]);
      activeCidRef.current = c.id;
      setActiveCid(c.id);
      setCurUser(null);
      lastMsgKey.current = '';
      setMessages([]);
      stickRef.current = true;
      scheduleScrollBottom(true);
      setEditingCid(c.id);
      setEditingWhere('tab');
      setEditingName(c.name || '');
      toast('已新建工作：' + (c.name || c.id));
    } catch (e: any) {
      toast('新建工作失败：' + (e?.message || e), true);
    }
  };

  const reorderConductors = async (fromId: string, toId: string) => {
    if (!fromId || !toId || fromId === toId) return;
    if (typeof api()?.orchestrator?.conductorReorder !== 'function') {
      toast('拖拽排序需重启 Cockpit 后生效（主进程未加载排序接口）', true);
      return;
    }
    const ids = conductors.map((c) => c.id);
    const from = ids.indexOf(fromId);
    const to = ids.indexOf(toId);
    if (from < 0 || to < 0) return;
    const prev = conductors;
    const nextIds = ids.slice();
    const moved = nextIds.splice(from, 1)[0];
    nextIds.splice(to, 0, moved);
    const byId = new Map(prev.map((c) => [c.id, c]));
    setConductors(nextIds.map((id) => byId.get(id)!).filter(Boolean));
    try {
      const r = await api().orchestrator.conductorReorder(nextIds);
      if (Array.isArray(r?.conductors)) setConductors(r.conductors);
    } catch (e: any) {
      setConductors(prev);
      toast('排序失败：' + (e?.message || e), true);
    }
  };

  const beginDragConductor = (cid: string, e: any) => {
    setDragCid(cid);
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', cid);
    } catch {
      /* ignore */
    }
  };

  const overConductor = (cid: string, e: any) => {
    if (!dragCid || dragCid === cid) return;
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = 'move';
    } catch {
      /* ignore */
    }
    if (dragOverCid !== cid) setDragOverCid(cid);
  };

  const dropConductor = (cid: string, e: any) => {
    e.preventDefault();
    let from = dragCid || '';
    if (!from) {
      try {
        from = e.dataTransfer.getData('text/plain') || '';
      } catch {
        from = '';
      }
    }
    setDragCid(null);
    setDragOverCid(null);
    if (from && from !== cid) reorderConductors(from, cid);
  };

  const endDragConductor = () => {
    setDragCid(null);
    setDragOverCid(null);
  };

  const startEditConductor = (c: ConductorInfo, e: any, where: 'tab' | 'list') => {
    e?.stopPropagation?.();
    editCancelRef.current = false;
    setEditingCid(c.id);
    setEditingWhere(where);
    setEditingName(c.name || '');
  };

  const cancelEditConductor = () => {
    editCancelRef.current = true;
    setEditingCid(null);
    setEditingWhere(null);
  };

  const commitEditConductor = async () => {
    const cancelled = editCancelRef.current;
    editCancelRef.current = false;
    const id = editingCid;
    const next = editingName.trim();
    setEditingCid(null);
    setEditingWhere(null);
    if (cancelled || !id || !next) return;
    const cur = conductors.find((c) => c.id === id);
    if (!cur || cur.name === next) return;
    if (typeof api()?.orchestrator?.conductorRename !== 'function') {
      toast('改名需重启 Cockpit 后生效（主进程未加载重命名接口）：请完整退出 Cockpit 后重新打开', true);
      return;
    }
    try {
      const c = await api().orchestrator.conductorRename(id, next);
      setConductors((prev) => prev.map((x) => (x.id === id ? { ...x, ...c } : x)));
      toast('已重命名工作：' + (c?.name || next));
    } catch (e: any) {
      const m = String(e?.message || e);
      toast(
        '重命名失败：' + m + (/No handler registered/i.test(m) ? '（主进程未加载重命名接口，请完整退出并重启 Cockpit）' : ''),
        true,
      );
    }
  };

  const deleteConductor = async (c: ConductorInfo, e: any) => {
    e.stopPropagation();
    if (conductors.length <= 1) {
      toast('至少保留一个工作会话', true);
      return;
    }
    if (!hasMultiConductors()) return;
    const busy =
      runs.some((r) => (r.conductorId || 'conductor') === c.id && r.status === 'running') ||
      !!(streams[c.id] && streams[c.id].active);
    if (busy) {
      toast('该工作有正在运行的任务，暂不能删除', true);
      return;
    }
    if (!window.confirm(`归档工作「${c.name}」？对话历史会移入归档保留，可在「归档」中恢复；下级任务运行记录不受影响。`)) return;
    try {
      const r = await api().orchestrator.conductorDelete(c.id);
      if (!r?.ok) {
        toast('删除失败：' + (r?.error || ''), true);
        return;
      }
      const list: ConductorInfo[] =
        Array.isArray(r.conductors) && r.conductors.length ? r.conductors : conductors.filter((x) => x.id !== c.id);
      setConductors(list);
      setArchived((prev) => (Array.isArray(r.archivedList) ? r.archivedList : prev));
      if (c.id === activeCidRef.current) {
        const aid = list.some((x) => x.id === r.activeId) ? r.activeId : list[0]?.id;
        if (aid) {
          activeCidRef.current = aid;
          setActiveCid(aid);
          setCurUser(null);
          lastMsgKey.current = '';
          setMessages([]);
          stickRef.current = true;
          await loadMessages(aid, true);
          scheduleScrollBottom(true);
        }
      }
      toast('已归档工作：' + c.name);
    } catch (e: any) {
      toast('删除失败：' + (e?.message || e), true);
    }
  };

  const purgeConductor = async (c: ConductorInfo | ArchivedConductor, e: any) => {
    try {
      e?.stopPropagation?.();
    } catch {
      /* ignore */
    }
    if (typeof api()?.orchestrator?.conductorPurge !== 'function') {
      toast('彻底删除需重启 Cockpit 后生效（主进程新增了删除接口）：请完整退出 Cockpit（Cmd+Q 或托盘「退出」）后重新启动', true);
      return;
    }
    const isActive = conductors.some((x) => x.id === c.id);
    if (isActive && conductors.length <= 1) {
      toast('至少保留一个工作会话，无法彻底删除最后一个', true);
      return;
    }
    const busy =
      runs.some((r) => (r.conductorId || 'conductor') === c.id && r.status === 'running') ||
      !!(streams[c.id] && streams[c.id].active);
    if (busy) {
      toast('该工作还有运行中的任务，请先中止后再彻底删除', true);
      return;
    }
    const ok = window.confirm(
      `彻底删除工作「${c.name}」？\n\n⚠ 不可恢复：将物理删除磁盘数据，无法找回。\n\n将删除：\n` +
        `· 对话历史、长期记忆与元数据：~/.cockpit/orchestrator/conductors/${c.id}/\n` +
        `· 归档副本（如有）：~/.cockpit/orchestrator/conductors/_archive/ 下对应目录\n` +
        `· 全部下级任务运行记录与日志：~/.cockpit/orchestrator/logs/<runId>.log 及运行时记录\n` +
        `· 该工作对话中上传的附件：~/.cockpit/orchestrator/uploads/ 下对应文件\n` +
        `· 工作索引条目（conductors.json）与总线令牌\n\n` +
        `不删除：项目工程文件、OpenCode 项目会话库、共享 workspace。`,
    );
    if (!ok) return;
    try {
      const r = await api().orchestrator.conductorPurge(c.id);
      if (!r?.ok) {
        toast('彻底删除失败：' + (r?.error || '未知错误'), true);
        return;
      }
      const list: ConductorInfo[] = Array.isArray(r.conductors)
        ? r.conductors
        : conductors.filter((x) => x.id !== c.id);
      setConductors(list);
      setArchived(Array.isArray(r.archivedList) ? r.archivedList : archived.filter((x) => x.id !== c.id));
      if (editingCid === c.id) {
        setEditingCid(null);
        setEditingWhere(null);
      }
      if (c.id === activeCidRef.current) {
        const aid = list.some((x) => x.id === r.activeId) ? r.activeId : list[0]?.id;
        if (aid) {
          activeCidRef.current = aid;
          setActiveCid(aid);
          setCurUser(null);
          lastMsgKey.current = '';
          setMessages([]);
          stickRef.current = true;
          await loadMessages(aid, true);
          scheduleScrollBottom(true);
        }
      }
      const extra = Array.isArray(r.warnings) && r.warnings.length ? '（警告：' + r.warnings.join('；') + '）' : '';
      toast((r.alreadyDeleted ? '工作数据已不存在（幂等）：' : '已彻底删除工作：') + c.name + extra);
    } catch (err: any) {
      toast('彻底删除失败：' + (err?.message || err), true);
    }
  };

  const restoreConductor = async (c: ArchivedConductor) => {
    if (typeof api()?.orchestrator?.conductorRestore !== 'function') {
      toast('恢复需重启 Cockpit 后生效（主进程代码已更新）', true);
      return;
    }
    try {
      const r = await api().orchestrator.conductorRestore(c.id);
      if (!r?.ok) {
        toast('恢复失败：' + (r?.error || ''), true);
        return;
      }
      const list: ConductorInfo[] = Array.isArray(r.conductors) ? r.conductors : conductors;
      setConductors(list);
      setArchived(Array.isArray(r.archivedList) ? r.archivedList : archived.filter((x) => x.id !== c.id));
      const aid = list.some((x) => x.id === r.activeId) ? r.activeId : c.id;
      if (aid) {
        activeCidRef.current = aid;
        setActiveCid(aid);
        setCurUser(null);
        lastMsgKey.current = '';
        setMessages([]);
        stickRef.current = true;
        await loadMessages(aid, true);
        scheduleScrollBottom(true);
      }
      await refreshConductors();
      await refreshArchived();
      setShowArchive(false);
      toast('已恢复工作：' + (c.name || c.id));
    } catch (e: any) {
      toast('恢复失败：' + (e?.message || e), true);
    }
  };

  const sendPayload = useCallback(
    async (payload: { text: string; attachments: Attachment[] }) => {
      const cid = activeCidRef.current || 'conductor';
      const text = String(payload.text || '').trim();
      const atts = Array.isArray(payload.attachments) ? payload.attachments.slice() : [];
      if (!text && !atts.length) return false;
      setCurUser({ text, attachments: atts });
      try {
        await api().orchestrator.send({ conductorId: cid, text, attachments: atts });
        loadMessages(cid, true);
        scheduleScrollBottom(true);
        return true;
      } catch (e: any) {
        toast('发送失败：' + (e?.message || e), true);
        setCurUser(null);
        return false;
      }
    },
    [loadMessages, scheduleScrollBottom, toast]
  );

  // 单 run 中止（既有语义不变：只中止这一个 run）
  const abort = async (id: string) => {
    try {
      await api().orchestrator.abort(id);
    } catch {
      /* ignore */
    }
  };

  // 中止主 Agent（工作）当前进行中的回合：随时可点。
  // 先本地乐观把该流置非 active（避免点完仍显示生成中），再调 IPC；后端 emit aborted + done 收尾（幂等）
  const abortTurn = async (cid: string) => {
    if (abortTurnBusy) return;
    const cur = cid ? streams[cid] : null;
    if (!cur || !cur.active) return;
    const runId = cur.runId;
    if (typeof api()?.orchestrator?.abortTurn !== 'function') {
      toast('中止当前回合需重启 Cockpit 后生效（主进程新增了该接口）：请完整退出并重启', true);
      return;
    }
    setAbortTurnBusy(true);
    setStreams((prev) => {
      const s = prev[cid];
      if (!s || s.runId !== runId) return prev;
      return { ...prev, [cid]: { ...s, active: false, status: undefined } };
    });
    try {
      const res = await api().orchestrator.abortTurn(cid, { reason: '用户中止当前回合' });
      if (res && res.ok === false) {
        toast('中止失败：' + (res.error || ''), true);
        return;
      }
      toast('已中止当前回合');
    } catch (e: any) {
      // 中止请求本身失败：把该流恢复成 active，避免停在「半截内容且不可再点」
      setStreams((prev) => {
        const s = prev[cid];
        if (!s || s.runId !== runId) return prev;
        return { ...prev, [cid]: { ...s, active: true } };
      });
      toast('中止失败：' + (e?.message || e), true);
    } finally {
      setAbortTurnBusy(false);
    }
  };

  // 级联收集子孙 run（与后端 descendantRunIds 同规则：只在本工作内、visited 防循环、深度上限 32）
  const descendantRunsOf = (id: string, scope: Run[]): Run[] => {
    const out: Run[] = [];
    const seen = new Set<string>([id]);
    let frontier = [id];
    let level = 0;
    while (frontier.length && level < 32) {
      level += 1;
      const next: string[] = [];
      for (const r of scope) {
        if (!r.parentId || seen.has(r.id)) continue;
        if (!frontier.includes(String(r.parentId))) continue;
        seen.add(r.id);
        out.push(r);
        next.push(r.id);
      }
      frontier = next;
    }
    return out;
  };
  const runningKidsOf = (id: string, scope: Run[]) =>
    descendantRunsOf(id, scope).filter((x) => x.status === 'running').length;

  // 中止整棵树：中止该 run 及其全部子孙（带确认 + 运行中计数；已完成的不改写）
  const abortTree = async (r: Run) => {
    const scope = runs.filter((x) => (x.conductorId || 'conductor') === (r.conductorId || 'conductor'));
    const kids = descendantRunsOf(r.id, scope);
    const runningKids = kids.filter((x) => x.status === 'running').length;
    const endedKids = kids.length - runningKids;
    const msg =
      `中止「${r.title}」及其全部子孙任务？\n\n` +
      `· 将中止：本任务 + 子孙中运行中的 ${runningKids} 个（共 ${1 + runningKids} 个运行中）\n` +
      `· 不动：已结束（完成/已中止/出错）的 ${endedKids} 个\n` +
      `· 被级联中止的子孙不会再回调，也不会自动重启`;
    if (!window.confirm(msg)) return;
    try {
      const res = await api().orchestrator.abort(r.id, { cascade: true, reason: '用户中止整棵树' });
      if (res && res.ok === false) {
        toast('中止失败：' + (res.error || ''), true);
        return;
      }
      const n = res && Array.isArray(res.aborted) ? res.aborted.length : 1;
      toast(`已中止 ${n} 个运行中的任务（含其子树）`);
    } catch (e: any) {
      toast('中止失败：' + (e?.message || e), true);
    }
  };

  // 中止某工作下全部运行中的下级任务（带确认 + 运行中计数）
  const abortConductor = async (c: ConductorInfo, e: any) => {
    try {
      e?.stopPropagation?.();
    } catch {
      /* ignore */
    }
    const runningRuns = runs.filter((r) => (r.conductorId || 'conductor') === c.id && r.status === 'running');
    if (!runningRuns.length) {
      toast('该工作没有运行中的下级任务', true);
      return;
    }
    if (typeof api()?.orchestrator?.abortConductor !== 'function') {
      toast('中止全部下级任务需重启 Cockpit 后生效（主进程新增了该接口）：请完整退出并重启', true);
      return;
    }
    const msg =
      `中止工作「${c.name}」下全部运行中的下级任务（${runningRuns.length} 个）？\n\n` +
      `· 其子孙 run 一并中止\n` +
      `· 已结束（完成/已中止/出错）的任务不受影响\n` +
      `· 被中止的任务不会回调唤醒、不会自动重启`;
    if (!window.confirm(msg)) return;
    try {
      const res = await api().orchestrator.abortConductor(c.id, { reason: '用户中止本工作全部下级任务' });
      if (res && res.ok === false) {
        toast('中止失败：' + (res.error || ''), true);
        return;
      }
      toast(`已中止 ${(res && (res.count ?? (res.aborted || []).length)) || 0} 个运行中的下级任务`);
    } catch (err: any) {
      toast('中止失败：' + (err?.message || err), true);
    }
  };

  const openLog = async (id: string) => {
    setShowLog(id);
    setLogText('加载中…');
    try {
      const t = await api().orchestrator.log(id);
      setLogText(String(t || '(空)'));
    } catch (e: any) {
      setLogText('读取失败：' + (e?.message || e));
    }
  };

  const ingestToConductor = async () => {
    const raw = taskSrc.trim();
    if (!raw) return;
    try {
      const task = await api().orchestrator.ingest(raw);
      if (task?.kind === 'deeplink') {
        toast('这是深链，无法自动读取正文；已把链接发给工作，请补充说明');
      }
      const brief =
        `[任务源]\n来源: ${task?.url || raw}\n标题: ${task?.title || ''}\n` +
        (task?.error ? `抓取问题: ${task.error}\n` : '') +
        `正文:\n${(task?.text || '').slice(0, 6000)}\n\n` +
        `请把它拆解为可执行下级任务，并派发到合适的工程项目目录；完成后总结。`;
      const cid = activeCidRef.current || 'conductor';
      await api().orchestrator.send({ conductorId: cid, text: brief });
      setTaskSrc('');
      toast('已交给工作拆解');
      setTimeout(() => loadMessages(cid, true), 500);
    } catch (e: any) {
      toast('读取任务源失败：' + (e?.message || e), true);
    }
  };

  const myRuns = runs.filter((r) => (r.conductorId || 'conductor') === (activeCid || 'conductor'));
  const running = myRuns.filter((r) => r.status === 'running');
  const usageRuns = myRuns.filter((r) => r.usage);
  const aggUsage = (() => {
    if (!usageRuns.length) return null;
    let input = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let contextTokens = 0;
    for (const r of usageRuns) {
      const u = r.usage as UsageInfo;
      input += u.input || 0;
      cacheRead += u.cacheRead || 0;
      cacheWrite += u.cacheWrite || 0;
      contextTokens += u.contextTokens || 0;
    }
    const denom = input + cacheRead + cacheWrite;
    return { cacheHitRate: denom > 0 ? cacheRead / denom : null, cacheRead, cacheWrite, contextTokens, count: usageRuns.length };
  })();
  const activeConductor = conductors.find((c) => c.id === activeCid);
  const activeName = activeConductor?.name || '工作';
  const filteredSess = sessList.filter((s) => {
    if (sessProject === '__fav__') return favIds.has(s.id);
    return !sessProject || s.project === sessProject;
  });

  // 头部 token 吞吐量指标展示值：idle / 无数据 / 非数值 → 显示 —
  const tpsOk = !!tps && !tps.idle && typeof tps.nowTokensPerSec === 'number' && Number.isFinite(tps.nowTokensPerSec);
  const tpsText = tpsOk ? `⟳ ${Math.round((tps!.nowTokensPerSec as number) * 10) / 10} tokens/s` : '—';
  const tpsTitle = tpsOk
    ? `tokens 实时吞吐量：${tps!.windowSec || 15}s 窗口 · 活跃运行 ${(tps!.activeRuns || []).length} 个（来自 token-throughput 插件）`
    : 'tokens 实时吞吐量：暂无数据（最近 15s 窗口无 usage 行，或 token-throughput 插件未启用）';

  // 二级会话 tab 的任务列表：按该 tab 承载的 runIds 从 runs state 实时解析（无任务时为空数组）
  const activeSubCid = activeCid || 'conductor';
  const activeSub = (subTabs[activeSubCid] || []).find((t) => t.id === activeSubId[activeSubCid]) || null;
  const activeSubRunIds = activeSub ? activeSub.runIds || [] : [];
  const activeSubRuns = activeSub ? runs.filter((r) => activeSubRunIds.includes(r.id)) : [];

  // 二级会话 tab 统一入口：按「工作」(conductor id) 分组写入 subTabs（同一 sessionId 已存在则只切过去，不重复新增）
  const mergeSubTab = (cid: string, sub: SubTab) => {
    setSubTabs((prev) => {
      const cur = prev[cid] || [];
      const idx = cur.findIndex((t) => t.sessionId === sub.sessionId);
      if (idx < 0) return { ...prev, [cid]: [...cur, sub] };
      // 已存在同 sessionId 的 tab：合并/补全任务列表（按 run id 去重），新数据覆盖旧摘要，保留已有非空目录
      const old = cur[idx];
      const runIds = Array.from(new Set([...(old.runIds || []), ...(sub.runIds || [])]));
      const nextSub: SubTab = { ...old, ...sub, dir: old.dir || sub.dir, runIds };
      const next = cur.slice();
      next[idx] = nextSub;
      return { ...prev, [cid]: next };
    });
    setActiveSubId((prev) => ({ ...prev, [cid]: sub.id }));
  };

  // 续跑：dispatch 带 sessionId 复用该任务的 Agent；同一 sessionId 已有 running run 时不重复派发
  const dispatchContinue = async (cid: string, sub: SubTab) => {
    if (!sub.dir) {
      toast('该会话缺少所属工程目录，无法继续', true);
      return;
    }
    if (runs.some((r) => r.sessionId === sub.sessionId && r.status === 'running')) {
      toast('该会话已在运行，无需重复派发');
      return;
    }
    try {
      const created: any = await api().orchestrator.dispatch({
        project: sub.dir,
        tool: sub.agent || 'direct',
        prompt: '继续上一次未完成的工作',
        title: sub.title,
        sessionId: sub.sessionId,
        conductorId: cid,
      });
      toast('已在该会话内继续工作');
      const newRunId = created && created.id ? String(created.id) : '';
      if (newRunId) mergeSubTab(cid, { ...sub, runIds: [...(sub.runIds || []), newRunId] });
      loadStatus();
    } catch (e: any) {
      toast('继续会话失败：' + (e?.message || e), true);
    }
  };

  // 「恢复会话…」选中会话后：追加到当前工作的二级分组
  const addSubTabs = (items: ResumeItem[]) => {
    const cid = activeCid || 'conductor';
    for (const it of items) {
      // 该会话对应的任务（run）：sessionId 为空/无匹配时为空数组，不抛错
      const rel = it.id ? runs.filter((r) => r.sessionId === it.id) : [];
      mergeSubTab(cid, {
        id: it.id,
        sessionId: it.id,
        title: it.title || it.id,
        dir: it.dir || rel[0]?.project || selected || '',
        agent: it.agent,
        runIds: rel.map((r) => r.id),
      });
    }
  };

  // 点击二级会话 tab = 继续工作
  const continueSubTab = (cid: string, sub: SubTab) => {
    mergeSubTab(cid, sub);
    void dispatchContinue(cid, sub);
  };

  // 任务看板任务卡的「继续会话」：写入该任务所属工作(conductorId)的二级分组，并复用该任务 sessionId 的 Agent 续跑
  const continueRun = (r: Run) => {
    if (!r.sessionId) return;
    const cid = r.conductorId || 'conductor';
    const sub: SubTab = {
      id: r.sessionId,
      sessionId: r.sessionId,
      title: r.title || r.sessionId,
      dir: r.project,
      agent: r.tool,
      runIds: runs.filter((x) => x.sessionId === r.sessionId).map((x) => x.id),
    };
    mergeSubTab(cid, sub);
    void dispatchContinue(cid, sub);
  };

  return (
    <div className="orch-workbench">
      <div className="orch">
      <div className="orch-col orch-chat">
        <div className="orch-agent-tabs" role="tablist" aria-label="工作标签">
          {conductors.map((c) => {
            const cid = c.id;
            const busy =
              runs.some((r) => (r.conductorId || 'conductor') === cid && r.status === 'running') ||
              !!(streams[cid] && streams[cid].active);
            const active = cid === activeCid;
            const dragging = dragCid === cid;
            const dragOver = !!dragCid && dragOverCid === cid && dragCid !== cid;
            return (
              <div
                key={cid}
                role="tab"
                tabIndex={0}
                aria-selected={active}
                draggable={editingCid !== cid}
                className={
                  'orch-agent-tab' +
                  (active ? ' active' : '') +
                  (dragging ? ' dragging' : '') +
                  (dragOver ? ' dragover' : '')
                }
                title={`${c.name}（点击切换，双击重命名，拖拽排序）`}
                onClick={() => switchConductor(cid)}
                onDoubleClick={(e) => startEditConductor(c, e, 'tab')}
                onDragStart={(e) => beginDragConductor(cid, e)}
                onDragOver={(e) => overConductor(cid, e)}
                onDrop={(e) => dropConductor(cid, e)}
                onDragEnd={endDragConductor}
                onKeyDown={(e) => {
                  if (editingCid === cid) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    switchConductor(cid);
                  }
                }}
              >
                <span className={'dot ' + (busy ? 'run' : 'stop')} />
                {editingCid === cid && editingWhere === 'tab' ? (
                  <input
                    className="orch-cid-input orch-agent-tab-input"
                    autoFocus
                    value={editingName}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    onFocus={(e) => e.currentTarget.select()}
                    onChange={(e) => setEditingName(e.target.value)}
                    onBlur={commitEditConductor}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitEditConductor();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelEditConductor();
                      }
                    }}
                  />
                ) : (
                  <span className="orch-agent-tab-name">{c.name}</span>
                )}
              </div>
            );
          })}
          <button
            type="button"
            className="orch-agent-add"
            title="新建一个独立的工作会话"
            onClick={createConductor}
          >
            ＋ 工作
          </button>
        </div>
        {/* 二级任务区域：常驻于工作 tab 行正下方；未用「恢复会话…」时不含任何二级会话 tab */}
        <div className="orch-sub-tabs" role="tablist" aria-label="二级任务">
          {(subTabs[activeCid || 'conductor'] || []).map((sub) => {
            const cid = activeCid || 'conductor';
            const isActive = activeSubId[cid] === sub.id;
            const subRuns = runs.filter((r) => (sub.runIds || []).includes(r.id));
            const subRunning = subRuns.some((r) => r.status === 'running');
            return (
              <button
                key={sub.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={'orch-sub-tab' + (isActive ? ' active' : '')}
                title={`继续该会话：${sub.title}（Agent 复用原会话）`}
                onClick={() => continueSubTab(cid, sub)}
              >
                <span className={'dot ' + (subRunning ? 'run' : 'stop')} />
                <span className="orch-sub-tab-name">{sub.title}</span>
                {subRuns.length > 0 && (
                  <span className="orch-sub-tab-count" title={`该会话有 ${subRuns.length} 个任务`}>
                    {subRuns.length}
                  </span>
                )}
              </button>
            );
          })}
          <div className="spacer" />
          <button
            type="button"
            className="orch-sub-add"
            title="恢复历史会话，生成二级会话 tab 继续工作"
            onClick={() => setResumePickerOpen(true)}
          >
            ＋ 恢复会话…
          </button>
        </div>
        {activeSub && (
          <div className="orch-sub-runs">
            {activeSubRuns.length === 0 && (
              <div className="orch-sub-empty muted">该会话暂无任务记录</div>
            )}
            {activeSubRuns.map((r) => (
              <div
                key={r.id}
                className="orch-sub-run"
                title={`${r.title} · ${STATUS_LABEL[r.status] || r.status}${r.tool ? ' · ' + r.tool : ''}${r.project ? ' · ' + r.project : ''}`}
              >
                <span className={'dot ' + (r.status === 'running' ? 'run' : r.status === 'error' ? 'err' : 'stop')} />
                <span className="orch-sub-run-title">{r.title}</span>
                <span className="orch-sub-run-status muted">{STATUS_LABEL[r.status] || r.status}</span>
                {r.tool && <span className="pill">{r.tool}</span>}
                {r.project && <span className="orch-sub-run-proj mono">{r.project}</span>}
              </div>
            ))}
          </div>
        )}
        <div className="orch-head">
          <span>🧠 {activeName}（工作 · 总调度）</span>
          <div className="spacer" />
          {curModel && <span className="orch-model" title={curModel}>{curModel}</span>}
          <button className="btn small" onClick={openLlm} title="配置直连模型（provider/baseURL/APIKey/模型）">
            模型
          </button>
          <div className="spacer" />
          <span className={'orch-badge ' + (ready ? 'ok' : 'warn')}>{ready ? '已连接' : starting ? '启动中…' : '未就绪'}</span>
          <span className={'orch-tps-metric' + (tpsOk ? ' on' : '')} title={tpsTitle}>
            {tpsText}
          </span>
          <span className="muted">运行中 {running.length}</span>
        </div>
        {statusErr && <div className="orch-err">工作启动失败：{statusErr}（请确认 opencode 已安装且在 PATH 中）</div>}
        <div
          className="orch-msgs"
          ref={msgsRef}
          onScroll={() => {
            const el = msgsRef.current;
            if (!el) return;
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }}
        >
          <div className="orch-msgs-inner" ref={msgsInnerRef}>
          {messages.length === 0 && !stream && !curUser && !starting && (
            <div className="muted" style={{ padding: 12 }}>
              还没有对话。可以直接下指令，或把任务源（禅道/URL/文本）交给它拆解派发。
            </div>
          )}
          {messages.map((m, i) => {
            // 当前回合用户消息由乐观回显呈现，先隐藏 DB 里同名消息，避免重复
            if (curUser && m.role === 'user' && m.text === curUser.text && (m.attachments?.length || 0) === curUser.attachments.length) return null;
            // 仅当数据库里最后一条助手消息与当前流式内容是同一消息（文本前缀匹配）时才隐藏，
            // 避免把“上一次已完成回复”也藏掉
            if (
              stream &&
              !stream.error &&
              i === messages.length - 1 &&
              m.role === 'assistant' &&
              stream.text &&
              m.text &&
              (stream.text === m.text || stream.text.startsWith(m.text) || m.text.startsWith(stream.text))
            ) {
              return null;
            }
            return <MessageRow key={m.id || i} msg={m} />;
          })}
          {curUser && (
            <div className="orch-msg user">
              <div className="orch-role">你</div>
              <div className="orch-text">
                {curUser.text}
                {curUser.attachments.length > 0 && <AttachmentView items={curUser.attachments} />}
              </div>
            </div>
          )}
          {stream && (
            <div key={stream.runId} className={'orch-msg assistant' + (stream.error ? ' orch-msg-err' : '')}>
              <div className="orch-role">
                工作
                {stream.active
                  ? ` · 正在生成 · 已用 ${Math.max(0, Math.floor((nowTs - (stream.startedAt || nowTs)) / 1000))}s`
                  : stream.aborted
                    ? ' · 已中止'
                    : ''}
              </div>
              <div className="orch-text">
                {stream.error ? (
                  stream.error
                ) : (
                  <>
                    {stream.active && (
                      <div className="orch-progress">
                        <span className="orch-progress-dot" />
                        <span>{stream.status || '正在等待模型响应…'}</span>
                        <span className="orch-progress-time">
                          {Math.max(0, Math.floor((nowTs - (stream.startedAt || nowTs)) / 1000))}s
                        </span>
                        <button
                          type="button"
                          className="btn small danger orch-abort-turn"
                          disabled={abortTurnBusy}
                          title="中止当前回合（立即中断这次模型请求；已流出的文本仅作界面记录，不进模型上下文）"
                          onClick={() => abortTurn(activeCid)}
                        >
                          {abortTurnBusy ? '中止中…' : '中止'}
                        </button>
                      </div>
                    )}
                    {(stream.steps || []).length > 0 && (
                      <div className="orch-steps">
                        <div className="orch-steps-head">执行过程（{stream.steps.length}）</div>
                        {stream.steps.map((st, idx) => (
                          <div key={idx} className="orch-step-line">
                            · {st}
                          </div>
                        ))}
                      </div>
                    )}
                    {stream.reasoning && (
                      <StreamingThinking
                        key={stream.runId}
                        text={stream.reasoning}
                        active={stream.active}
                        onDrained={() => {
                          const cid = activeCid;
                          setStreams((prev) => {
                            const s = prev[cid];
                            if (!s || s.runId !== stream.runId || s.active || s.error) return prev;
                            const cp = { ...prev };
                            delete cp[cid];
                            return cp;
                          });
                          setTimeout(() => loadMessages(cid), 80);
                        }}
                      />
                    )}
                    <RichMarkdown text={stream.text} streaming={stream.active} />
                    {stream.aborted && !stream.text && (
                      <div className="muted">（已人工中止，未产生回复）</div>
                    )}
                  </>
                )}
                {(stream.images || []).map((im: any, idx: number) => (
                  <ChatImage key={(im.id || '') + ':' + idx} src={im.src} alt={im.caption || ''} caption={im.caption || ''} />
                ))}
                {stream.active && <span className="orch-cursor">▍</span>}
              </div>
            </div>
          )}
          {starting && <div className="muted" style={{ padding: 12 }}>正在启动 OpenCode 服务与工作…（首次可能需数秒）</div>}
          </div>
        </div>
        <Composer
          key={activeCid || 'conductor'}
          conductorId={activeCid || 'conductor'}
          onSend={sendPayload}
          toast={toast}
          questions={questions}
          onAnswered={() => loadQuestions(activeCidRef.current)}
        />
      </div>

      <div className="orch-col orch-side">
        <div className="card orch-conductors">
          <div className="orch-conductors-head">
            <button
              className="orch-collapse-btn"
              title={listCollapsed ? '展开工作列表' : '折叠工作列表'}
              onClick={() => setListCollapsed((v) => !v)}
            >
              {listCollapsed ? '▸' : '▾'}
            </button>
            <h3>
              历史工作{' '}
              <span className="muted">
                （共 {conductors.length + archived.length} ｜ 归档 {archived.length}）
              </span>
            </h3>
            <div className="spacer" />
            {archived.length > 0 && (
              <button
                className="btn small"
                onClick={() => setShowArchive(true)}
                title="查看已归档的工作（历史已保留，可恢复）"
              >
                归档 {archived.length}
              </button>
            )}
            <button
              className="btn small primary"
              onClick={createConductor}
              title="新建一个独立的工作会话"
            >
              ＋ 新建工作
            </button>
          </div>
          {!listCollapsed && (
            <div className="orch-conductor-list">
              {conductors.map((c) => {
                const cid = c.id;
                const cRuns = runs.filter((r) => (r.conductorId || 'conductor') === cid);
                const cRunning = cRuns.filter((r) => r.status === 'running').length;
                const busy = cRunning > 0 || !!(streams[cid] && streams[cid].active);
                const lastRunTs = cRuns.reduce((m, r) => Math.max(m, r.endedAt || r.startedAt || 0), 0);
                const lastActive = Math.max(lastRunTs, c.updatedAt || 0, c.createdAt || 0);
                const dragging = dragCid === cid;
                const dragOver = !!dragCid && dragOverCid === cid && dragCid !== cid;
                return (
                  <div
                    key={cid}
                    className={
                      'orch-conductor-row' +
                      (cid === activeCid ? ' active' : '') +
                      (dragging ? ' dragging' : '') +
                      (dragOver ? ' dragover' : '')
                    }
                    onClick={() => switchConductor(cid)}
                    onDragOver={(e) => overConductor(cid, e)}
                    onDrop={(e) => dropConductor(cid, e)}
                    title={`${c.name}（双击重命名，拖拽左侧手柄排序）`}
                  >
                    <span
                      className="orch-drag-handle"
                      draggable={editingCid !== cid}
                      title="拖拽调整顺序"
                      onDragStart={(e) => {
                        e.stopPropagation();
                        beginDragConductor(cid, e);
                      }}
                      onDragEnd={endDragConductor}
                      onClick={(e) => e.stopPropagation()}
                    >
                      ⋮⋮
                    </span>
                    <span className={'dot ' + (busy ? 'run' : 'stop')} />
                    <div className="orch-conductor-main">
                      <div className="orch-conductor-line">
                        {editingCid === cid && editingWhere === 'list' ? (
                          <input
                            className="orch-cid-input"
                            autoFocus
                            value={editingName}
                            onClick={(e) => e.stopPropagation()}
                            onFocus={(e) => e.currentTarget.select()}
                            onChange={(e) => setEditingName(e.target.value)}
                            onBlur={commitEditConductor}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                commitEditConductor();
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                cancelEditConductor();
                              }
                            }}
                          />
                        ) : (
                          <span className="orch-conductor-name" onDoubleClick={(e) => startEditConductor(c, e, 'list')}>
                            {c.name}
                          </span>
                        )}
                        <span
                          className="orch-conductor-runs"
                          title={`任务 ${cRuns.length} 个${cRunning ? `，运行中 ${cRunning} 个` : ''}`}
                        >
                          {cRuns.length} run{cRunning ? ` · 运行中 ${cRunning}` : ''}
                        </span>
                      </div>
                      <div className="orch-conductor-meta">
                        创建 {c.createdAt ? new Date(c.createdAt).toLocaleString() : '—'}
                        {' · '}最近活跃 {lastActive ? new Date(lastActive).toLocaleString() : '—'}
                      </div>
                    </div>
                    {cRunning > 0 && (
                      <button
                        className="btn small danger orch-del"
                        title={`中止该工作下全部运行中的下级任务（${cRunning} 个）及其子树`}
                        onClick={(e) => abortConductor(c, e)}
                      >
                        中止全部({cRunning})
                      </button>
                    )}
                    {conductors.length > 1 && (
                      <>
                        <button
                          className="btn small orch-del"
                          title="归档该工作（可恢复）"
                          onClick={(e) => deleteConductor(c, e)}
                        >
                          归档
                        </button>
                        <button
                          className="btn small danger orch-del"
                          title="彻底删除该工作（物理删除，不可恢复）"
                          onClick={(e) => purgeConductor(c, e)}
                        >
                          彻底删除
                        </button>
                      </>
                    )}
                  </div>
                );
              })}
              {archived.map((c) => {
                const cid = c.id;
                const cRuns = runs.filter((r) => (r.conductorId || 'conductor') === cid);
                const cRunning = cRuns.filter((r) => r.status === 'running').length;
                const lastRunTs = cRuns.reduce((m, r) => Math.max(m, r.endedAt || r.startedAt || 0), 0);
                const lastActive = Math.max(lastRunTs, c.updatedAt || 0, c.createdAt || 0);
                return (
                  <div
                    key={'archived:' + cid + ':' + String(c.archivedAt || '')}
                    className="orch-conductor-row archived"
                    title={`${c.name}（已归档）`}
                  >
                    <span className="dot stop" />
                    <div className="orch-conductor-main">
                      <div className="orch-conductor-line">
                        <span className="orch-conductor-name">{c.name}</span>
                        <span className="orch-archived-badge">已归档</span>
                        <span
                          className="orch-conductor-runs"
                          title={`任务 ${cRuns.length} 个${cRunning ? `，运行中 ${cRunning} 个` : ''}`}
                        >
                          {cRuns.length} run{cRunning ? ` · 运行中 ${cRunning}` : ''}
                        </span>
                      </div>
                      <div className="orch-conductor-meta">
                        创建 {c.createdAt ? new Date(c.createdAt).toLocaleString() : '—'}
                        {' · '}最近活跃 {lastActive ? new Date(lastActive).toLocaleString() : '—'}
                        {' · '}归档 {c.archivedAt ? new Date(c.archivedAt).toLocaleString() : '—'}
                      </div>
                    </div>
                    <button
                      className="btn small"
                      title="恢复该工作"
                      onClick={(e) => {
                        e.stopPropagation();
                        restoreConductor(c);
                      }}
                    >
                      恢复
                    </button>
                    <button
                      className="btn small danger"
                      title="彻底删除该已归档工作（物理删除，不可恢复）"
                      onClick={(e) => purgeConductor(c, e)}
                    >
                      彻底删除
                    </button>
                  </div>
                );
              })}
              {conductors.length === 0 && archived.length === 0 && (
                <div className="muted" style={{ padding: 6 }}>暂无工作。</div>
              )}
            </div>
          )}
        </div>

        <div className="card">
          <div className="orch-conductors-head">
            <button
              className="orch-collapse-btn"
              title={memDebugOpen ? '收起记忆调试' : '展开记忆调试'}
              onClick={() => setMemDebugOpen((v) => !v)}
            >
              {memDebugOpen ? '▾' : '▸'}
            </button>
            <h3>
              记忆调试 <span className="muted">（只读观测本工作）</span>
            </h3>
            {memDebugOpen && (
              <button
                className="btn small"
                title="重新读取记忆调试信息"
                onClick={() => loadMemDebug(activeCidRef.current || 'conductor')}
              >
                刷新
              </button>
            )}
          </div>
          {memDebugOpen && (
            <div className="muted" style={{ padding: 6 }}>
              {memDebugBusy && '读取中…'}
              {!memDebugBusy && memDebug && memDebug.ok === false && `读取失败：${memDebug.error || '未知错误'}`}
              {!memDebugBusy && memDebug && memDebug.ok && (
                <>
                  <div style={{ marginBottom: 6 }}>
                    碎片 {memDebug.fragments?.length || 0}
                    {' · '}命中合计 {memDebug.stats?.totalHits ?? 0}
                  </div>
                  {(memDebug.fragments || []).map((f: any) => (
                    <div key={f.id} className="orch-conductor-meta">
                      {f.title || f.id} · L{f.level} · 权重 {Number(f.normalizedWeight || 0).toFixed(2)} · 命中{' '}
                      {f.hitCount ?? 0} · 最近激活 {f.lastActiveAt ? new Date(f.lastActiveAt).toLocaleString() : '—'}
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </div>

        <div className="card">
          <h3>任务源</h3>
          <div className="muted" style={{ marginBottom: 6 }}>
            粘贴禅道/其它 URL、深链或纯文本任务，交给工作拆解派发
          </div>
          <input value={taskSrc} placeholder="https://… 或 zentao://… 或直接粘贴任务描述" onChange={(e) => setTaskSrc(e.target.value)} />
          <div style={{ marginTop: 8 }}>
            <button className="btn primary" disabled={!taskSrc.trim()} onClick={ingestToConductor}>
              读取并交给工作
            </button>
          </div>
        </div>

        <div className="card orch-board">
          <h3>
            任务看板 <span className="muted">（{myRuns.length}）</span>
            {running.length > 0 && (
              <button
                className="btn small danger"
                style={{ marginLeft: 8 }}
                title={`中止当前工作下全部运行中的下级任务（${running.length} 个）及其子树`}
                onClick={() => {
                  const c = conductors.find((x) => x.id === (activeCid || conductors[0]?.id));
                  if (c) abortConductor(c, null);
                }}
              >
                中止本次全部下级任务({running.length})
              </button>
            )}
          </h3>
          {aggUsage && (
            <div className="orch-usage orch-usage-summary" title={`汇总 ${aggUsage.count}/${myRuns.length} 个带用量的任务运行`}>
              <span className="usage-chip">整体缓存命中 <b>{fmtPct(aggUsage.cacheHitRate)}</b></span>
              <span className="usage-chip">输入缓存（缓存读） <b>{fmtTokens(aggUsage.cacheRead)}</b></span>
              <span className="usage-chip">输出缓存（缓存写） <b>{fmtTokens(aggUsage.cacheWrite)}</b></span>
              <span className="usage-chip">上下文合计 <b>{fmtTokens(aggUsage.contextTokens)}</b></span>
              <span className="muted">覆盖 {aggUsage.count}/{myRuns.length}</span>
            </div>
          )}
          {myRuns.length === 0 && <div className="muted">暂无任务。工作派发后会显示在这里。</div>}
          {myRuns.map((r) => (
            <div key={r.id} className={'orch-run status-' + r.status}>
              <div className="orch-run-head">
                <span className={'dot ' + (r.status === 'running' ? 'run' : r.status === 'error' ? 'err' : 'stop')} />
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
                    title={`中止该任务及其全部子孙任务（子孙中运行中 ${runningKidsOf(r.id, myRuns)} 个；已完成的不受影响）`}
                    onClick={() => abortTree(r)}
                  >
                    中止整棵树
                    {runningKidsOf(r.id, myRuns) > 0 ? ` (+${runningKidsOf(r.id, myRuns)})` : ''}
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
          ))}
        </div>

        <div className="card">
          <h3>
            会话库 <span className="muted">（汇总所有项目 · {sessList.length}）</span>
          </h3>
          <div className="grid2">
            <label className="field">
              <span>分类 / 项目</span>
              <select value={sessProject} onChange={(e) => setSessProject(e.target.value)}>
                <option value="">全部</option>
                <option value="__fav__">⭐ 收藏</option>
                {targets.map((t) => (
                  <option key={t} value={t}>{t.replace(/^.*\//, '') || t}</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>搜索标题</span>
              <input value={sessSearch} placeholder="输入标题/目录搜索…" onChange={(e) => setSessSearch(e.target.value)} />
            </label>
          </div>
          {sessErr && <div className="orch-err">{sessErr}</div>}
          <div className="orch-sess-list">
            {filteredSess.slice(0, 200).map((s) => (
              <div
                key={s.id}
                className={'orch-sess-row' + (sessSel?.id === s.id ? ' active' : '')}
                onClick={() => setSessSel(s)}
                title={`${s.title}\n${s.directory}\n${s.id}`}
              >
                <span className={'dot ' + (s.pendingCount > 0 ? 'run' : 'stop')} />
                <span className="orch-sess-title">{s.title}</span>
                <span className="orch-sess-proj">{s.project ? s.project.replace(/^.*\//, '') : '其他'}</span>
                <button
                  className={'btn small orch-fav' + (favIds.has(s.id) ? ' on' : '')}
                  title={favIds.has(s.id) ? '取消收藏' : '收藏会话'}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleFav(s.id);
                  }}
                >
                  {favIds.has(s.id) ? '★' : '☆'}
                </button>
                <button
                  className="btn small orch-copy"
                  title="复制会话ID"
                  onClick={(e) => {
                    e.stopPropagation();
                    copySid(s.id);
                  }}
                >
                  ⧉
                </button>
                <button
                  className="btn small orch-del"
                  title="删除会话"
                  onClick={(e) => {
                    e.stopPropagation();
                    delSess(s);
                  }}
                >
                  🗑
                </button>
              </div>
            ))}
            {filteredSess.length === 0 && <div className="muted" style={{ padding: 6 }}>当前筛选下没有会话。</div>}
          </div>
          {sessSel && (
            <div className="orch-run">
              <div className="orch-run-head">
                <span className={'dot ' + (sessSel.pendingCount > 0 ? 'run' : 'stop')} />
                <span className="orch-run-title">{sessSel.title}</span>
                <span className="pill">{sessSel.agent || 'build'}</span>
                <span className="muted">{sessSel.todoCount} todo · {sessSel.pendingCount} 进行中</span>
              </div>
              <div className="orch-run-proj mono">{sessSel.directory}</div>
              <div style={{ marginTop: 6, display: 'flex', gap: 6 }}>
                <button className="btn small" title="复制会话ID" onClick={() => copySid(sessSel.id)}>
                  复制ID
                </button>
                <button
                  className="btn small"
                  title="让工作先识别该会话，再在原会话内继续执行新任务"
                  onClick={() => {
                    api()
                      .orchestrator.send({
                        conductorId: activeCidRef.current || 'conductor',
                        text: `请先调用 get_session_info 工具确认会话 ${sessSel.id}（标题：${sessSel.title}）属于哪个工程及其执行结果，然后在该会话内（dispatch_subagent 的 sessionId 参数）继续执行我后续提出的新任务。会话ID：${sessSel.id}`,
                      })
                      .then(() => toast('已交给工作处理该会话'))
                      .catch((e: any) => toast('发送失败：' + (e?.message || e), true));
                  }}
                >
                  交给工作
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {llmOpen && (
        <div className="modal-mask" onClick={() => setLlmOpen(false)}>
          <div className="modal orch-log-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>直连模型设置</span>
              <div className="spacer" />
              <button className="btn small" onClick={() => setLlmOpen(false)}>关闭</button>
            </div>
            <div className="modal-body">
              <label className="field">
                <span>Provider（读取 opencode 配置与内置登录）</span>
                <select
                  value={llmCfg.provider || ''}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === '__custom__') setLlmCfg((c: any) => ({ ...c, provider: '自定义' }));
                    else pickProvider(v);
                  }}
                >
                  <option value="">（不选择）</option>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}（{p.id}）</option>
                  ))}
                  <option value="__custom__">自定义…</option>
                </select>
              </label>
              <label className="field">
                <span>模型名（opencode 配置 + 拉取结果，均可选择）</span>
                <select
                  value={modelInOptions ? llmCfg.model : (llmCfg.model ? '__custom__' : '')}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === '__custom__') {
                      setCustomModel(llmCfg.model || '');
                    } else {
                      setLlmCfg((c: any) => ({ ...c, model: v }));
                    }
                  }}
                >
                  <option value="">（请选择或自定义）</option>
                  {modelOptions.map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                  <option value="__custom__">自定义…</option>
                </select>
              </label>
              {!modelInOptions && (
                <label className="field">
                  <span>自定义模型名</span>
                  <input
                    value={customModel || llmCfg.model || ''}
                    placeholder="model-name"
                    onChange={(e) => {
                      setCustomModel(e.target.value);
                      setLlmCfg((c: any) => ({ ...c, model: e.target.value }));
                    }}
                  />
                </label>
              )}
              <label className="field">
                <span>Base URL（OpenAI 兼容，以 /v1 结尾）</span>
                <input value={llmCfg.baseURL || ''} placeholder="https://api.modelverse.cn/v1" onChange={(e) => setLlmCfg((c: any) => ({ ...c, baseURL: e.target.value }))} />
              </label>
              <label className="field">
                <span>API Key（免费模型如 opencode 可留空）</span>
                <input type="password" value={llmCfg.apiKey || ''} placeholder="sk-…（可为空）" onChange={(e) => setLlmCfg((c: any) => ({ ...c, apiKey: e.target.value }))} />
              </label>
              <label className="field">
                <span>temperature</span>
                <input type="number" step="0.1" min="0" max="2" value={llmCfg.temperature ?? 0.7} onChange={(e) => setLlmCfg((c: any) => ({ ...c, temperature: Number(e.target.value) }))} />
              </label>
              {llmTestMsg && <div className={'llm-msg' + (llmTestMsg.startsWith('连接成功') ? ' ok' : ' err')}>{llmTestMsg}</div>}
              {llmNotice && <div className="muted" style={{ margin: '6px 0' }}>{llmNotice}</div>}
              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <button className="btn" disabled={llmTesting} onClick={fetchLlmModels}>{llmTesting ? '拉取中…' : '拉取模型列表'}</button>
                <button className="btn" disabled={llmTesting} onClick={testLlm}>{llmTesting ? '测试中…' : '测试连接'}</button>
                <button className="btn primary" disabled={llmSaving || !llmCfg.baseURL || !llmCfg.model} onClick={saveLlm}>
                  {llmSaving ? '保存中…' : '保存'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showArchive && (
        <Modal
          title={`已归档工作（${archived.length}）`}
          onClose={() => setShowArchive(false)}
          footer={
            <button className="btn small" onClick={() => setShowArchive(false)}>
              关闭
            </button>
          }
        >
          {archived.length === 0 ? (
            <div className="muted">暂无归档的工作。</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {archived.map((c) => (
                <div
                  key={c.id + String(c.archivedAt || '')}
                  style={{ display: 'flex', alignItems: 'center', gap: 10, border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px' }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      消息 {c.messageCount || 0} 条
                      {c.archivedAt ? ` · 归档于 ${new Date(c.archivedAt).toLocaleString()}` : ''}
                    </div>
                  </div>
                  <button className="btn small" onClick={() => restoreConductor(c)}>
                    恢复
                  </button>
                  <button className="btn small danger" onClick={() => purgeConductor(c, null)}>
                    彻底删除
                  </button>
                </div>
              ))}
            </div>
          )}
        </Modal>
      )}

      {resumePickerOpen && (
        <SessionPicker
          dir={selected || null}
          scanDir={selected || undefined}
          toast={toast}
          onClose={() => setResumePickerOpen(false)}
          onResume={addSubTabs}
        />
      )}

      {showLog && (
        <div className="modal-mask" onClick={() => setShowLog(null)}>
          <div className="modal orch-log-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>运行日志 · {showLog}</span>
              <div className="spacer" />
              <button className="btn small" onClick={() => setShowLog(null)}>
                关闭
              </button>
            </div>
            <pre className="orch-log">{logText}</pre>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
