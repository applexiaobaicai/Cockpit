import { memo, useCallback, useEffect, useRef, useState } from 'react';
import QuestionsPanel, { type PendingQuestions } from './QuestionsPanel';
import { AttachmentView, fileToAttachment, type Attachment } from './OrchestratorAttachments';

const api = () => window.devdeck;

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

export default Composer;
