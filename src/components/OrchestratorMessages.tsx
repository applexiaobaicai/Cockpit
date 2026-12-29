import { memo, useEffect, useRef, useState } from 'react';
import RichMarkdown from './RichMarkdown';
import { AttachmentView, type Attachment } from './OrchestratorAttachments';

export interface Msg {
  id: string;
  role: string;
  text: string;
  reasoning?: string;
  attachments?: Attachment[];
  /** 中止时保留的半截回复：仅界面记录（不进模型上下文） */
  interrupted?: boolean;
}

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
export function StreamingThinking({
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

export const MessageRow = memo(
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
