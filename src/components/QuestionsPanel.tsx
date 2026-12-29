import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { failToast } from '../utils/toast';

const api = () => window.devdeck;

export interface QuestionOption {
  key: string;
  label: string;
}

export interface Question {
  id: string;
  title: string;
  desc?: string;
  multi?: boolean;
  options: QuestionOption[];
}

export interface PendingQuestions {
  id: string;
  questions: Question[];
  createdAt?: number;
  answers?: any;
}

type AnswerRec = { keys: string[]; other?: string; skipped?: boolean };

type OptRow = { key: string; label: string; isOther?: boolean };

interface Props {
  conductorId: string;
  data: PendingQuestions;
  toast?: (msg: string, err?: boolean) => void;
  onDone?: () => void;
}

/**
 * Cursor 式 Questions 确认面板：停靠在 conductor 输入框上方。
 * - 标题行：? Questions + 右侧 `2 of 6` 计数 + 折叠按钮 ∧/∨
 * - 题目区：`1. <title>` + 说明 + 选项行（字母徽标 A/B/C/D + label，选中高亮；multi 可多选）+ 末行 Other…（选中后内联 input）
 * - 底部：Skip Esc（次要） / Continue ↵（黄色 primary）
 * - 键盘：Esc=Skip、Enter=Continue、字母键选中（单选时等同 Continue，多选时切换勾选）、↑/↓ 移动、←/→ 切题
 *   仅当焦点不在 textarea/input 时生效（不抢 Composer / Other 输入框打字）
 */
export default function QuestionsPanel({ conductorId, data, toast, onDone }: Props) {
  const questions = useMemo(() => (Array.isArray(data?.questions) ? data.questions : []), [data]);
  const total = questions.length;

  const [idx, setIdx] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const [sel, setSel] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const [otherMode, setOtherMode] = useState<Record<string, boolean>>({});
  const [skipped, setSkipped] = useState<Record<string, boolean>>({});
  const [cursor, setCursor] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const otherInputRef = useRef<HTMLInputElement | null>(null);
  const skipDraftSaveRef = useRef(false);
  // 「上次初始化过的题目集」指纹：轮询每 2.5s 送来新的 data 对象引用（内容不变），不能因此重置本地作答状态
  const initKey =
    String(conductorId || '') +
    '|' +
    String(data?.id || '') +
    '|' +
    (data?.id ? '' : JSON.stringify(data?.questions || null));
  const initKeyRef = useRef('');

  // 只在题目集真正换了（新 data.id / 题目内容变化 / 切换工作）时重置本地作答状态；若磁盘恢复了作答草稿（data.answers）则一并复原已勾选项
  useEffect(() => {
    if (initKeyRef.current === initKey) return;
    initKeyRef.current = initKey;
    const draft = data && data.answers && typeof data.answers === 'object' ? (data.answers as Record<string, AnswerRec>) : {};
    const initSel: Record<string, string[]> = {};
    const initOther: Record<string, string> = {};
    const initOtherMode: Record<string, boolean> = {};
    const initSkipped: Record<string, boolean> = {};
    for (const qq of questions) {
      const rec = draft[qq.id];
      if (!rec) continue;
      if (Array.isArray(rec.keys) && rec.keys.length) initSel[qq.id] = rec.keys.map(String);
      if (rec.other != null) {
        initOther[qq.id] = String(rec.other);
        initOtherMode[qq.id] = true;
      }
      if (rec.skipped) initSkipped[qq.id] = true;
    }
    setIdx(0);
    setCollapsed(false);
    setSel(initSel);
    setOther(initOther);
    setOtherMode(initOtherMode);
    setSkipped(initSkipped);
    setCursor(0);
    setSubmitting(false);
    skipDraftSaveRef.current = true;
  }, [initKey]);

  // 作答中间态自动落盘（已勾选项 / Other 文本 / 跳过）→ 后端 orchestrator:questionDraft → 重启后可恢复
  useEffect(() => {
    if (skipDraftSaveRef.current) {
      skipDraftSaveRef.current = false;
      return;
    }
    const out: Record<string, AnswerRec> = {};
    for (const qq of questions) {
      if (skipped[qq.id]) {
        out[qq.id] = { keys: [], skipped: true };
        continue;
      }
      const rec: AnswerRec = { keys: sel[qq.id] || [] };
      if (otherMode[qq.id]) rec.other = other[qq.id] || '';
      out[qq.id] = rec;
    }
    const t = window.setTimeout(() => {
      try {
        const apiq = api()?.orchestrator;
        if (apiq && typeof apiq.questionDraft === 'function') {
          Promise.resolve(apiq.questionDraft({ conductorId, answers: out })).catch(() => {});
        }
      } catch {
        /* ignore */
      }
    }, 300);
    return () => window.clearTimeout(t);
  }, [sel, other, otherMode, skipped, conductorId, questions]);

  const q = total ? questions[Math.min(idx, total - 1)] : null;

  const rows = useMemo<OptRow[]>(() => {
    if (!q) return [];
    const list: OptRow[] = (q.options || []).map((o, i) => ({
      key: o.key || String.fromCharCode(65 + i),
      label: o.label || o.key || '',
    }));
    list.push({ key: '__OTHER__', label: 'Other…', isOther: true });
    return list;
  }, [q]);

  const submitWith = useCallback(
    async (selOverride?: Record<string, string[]>, skipOverride?: Record<string, boolean>) => {
      if (submitting) return;
      setSubmitting(true);
      try {
        const mergedSel = selOverride || sel;
        const out: Record<string, AnswerRec> = {};
        for (const qq of questions) {
          const isSkip =
            skipOverride && Object.prototype.hasOwnProperty.call(skipOverride, qq.id)
              ? !!skipOverride[qq.id]
              : !!skipped[qq.id];
          if (isSkip) {
            out[qq.id] = { keys: [], skipped: true };
            continue;
          }
          const keys = mergedSel[qq.id] || [];
          const oth = (other[qq.id] || '').trim();
          const rec: AnswerRec = { keys };
          if (otherMode[qq.id] && oth) rec.other = oth;
          out[qq.id] = rec;
        }
        const apiq = api()?.orchestrator;
        if (!apiq || typeof apiq.answer !== 'function') {
          toast?.('当前版本不支持提交答案（请重启 Cockpit）', true);
          return;
        }
        const r = await apiq.answer({ conductorId, answers: out });
        if (r && r.ok === false) {
          toast?.(r.error || '提交答案失败', true);
          return;
        }
        setSel({});
        setOther({});
        setOtherMode({});
        setSkipped({});
        setIdx(0);
        setCursor(0);
        onDone?.();
      } catch (e: any) {
        failToast(toast, '提交答案', e);
      } finally {
        setSubmitting(false);
      }
    },
    [submitting, questions, sel, other, otherMode, skipped, conductorId, toast, onDone]
  );

  const pick = useCallback(
    (key: string, isOther?: boolean) => {
      if (!q) return;
      if (isOther) {
        setOtherMode((prev) => ({ ...prev, [q.id]: true }));
        setSkipped((prev) => ({ ...prev, [q.id]: false }));
        if (!q.multi) setSel((prev) => ({ ...prev, [q.id]: [] }));
        window.setTimeout(() => otherInputRef.current?.focus(), 0);
        return;
      }
      setOtherMode((prev) => ({ ...prev, [q.id]: false }));
      setSkipped((prev) => ({ ...prev, [q.id]: false }));
      setSel((prev) => {
        const cur = prev[q.id] || [];
        if (q.multi) {
          return { ...prev, [q.id]: cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key] };
        }
        return { ...prev, [q.id]: [key] };
      });
    },
    [q]
  );

  const continueNext = useCallback(() => {
    if (!q) return;
    const curKeys = sel[q.id] || [];
    const oth = (other[q.id] || '').trim();
    const answered = curKeys.length > 0 || (!!otherMode[q.id] && !!oth);
    if (idx >= total - 1) {
      void submitWith(undefined, answered ? undefined : { [q.id]: true });
      return;
    }
    if (!answered) setSkipped((prev) => ({ ...prev, [q.id]: true }));
    setIdx(idx + 1);
    setCursor(0);
  }, [q, sel, other, otherMode, idx, total, submitWith]);

  const skipCur = useCallback(() => {
    if (!q) return;
    if (idx >= total - 1) {
      void submitWith(undefined, { [q.id]: true });
      return;
    }
    setSkipped((prev) => ({ ...prev, [q.id]: true }));
    setIdx(idx + 1);
    setCursor(0);
  }, [q, idx, total, submitWith]);

  // 键盘交互（焦点在 textarea/input/contentEditable 时不处理，避免抢 Composer 打字）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const tag = (t?.tagName || '').toLowerCase();
      if (tag === 'textarea' || tag === 'input' || (t && (t as HTMLElement).isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (!q) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        skipCur();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        continueNext();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setCursor((c) => Math.min(rows.length - 1, c + 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setIdx((i) => Math.max(0, i - 1));
        setCursor(0);
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setIdx((i) => Math.min(total - 1, i + 1));
        setCursor(0);
        return;
      }
      if (/^[a-zA-Z]$/.test(e.key)) {
        const key = e.key.toUpperCase();
        const opt = (q.options || []).find(
          (o, i) => String(o.key || String.fromCharCode(65 + i)).toUpperCase() === key
        );
        if (!opt) return;
        e.preventDefault();
        setSkipped((prev) => ({ ...prev, [q.id]: false }));
        setOtherMode((prev) => ({ ...prev, [q.id]: false }));
        if (q.multi) {
          // 多选：字母键只切换勾选，需 Enter/Continue 确认
          setSel((prev) => {
            const cur = prev[q.id] || [];
            return {
              ...prev,
              [q.id]: cur.includes(opt.key) ? cur.filter((k) => k !== opt.key) : [...cur, opt.key],
            };
          });
          return;
        }
        const nextSel = { ...sel, [q.id]: [opt.key] };
        setSel(nextSel);
        if (idx >= total - 1) {
          void submitWith(nextSel);
        } else {
          setIdx(idx + 1);
          setCursor(0);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [q, idx, total, rows.length, sel, other, otherMode, skipped, submitWith, skipCur, continueNext]);

  if (!total || !q) return null;

  const curKeys = sel[q.id] || [];
  const otherOpen = !!otherMode[q.id];

  return (
    <div className="orch-q-panel" role="dialog" aria-label="Questions">
      <div className="orch-q-head">
        <span className="orch-q-title">
          <span className="orch-q-icon">?</span> Questions
          <span className="orch-q-curtitle"> · {q.title}</span>
        </span>
        <div className="spacer" />
        <span className="orch-q-count">
          {Math.min(idx + 1, total)} of {total}
        </span>
        <button
          type="button"
          className="orch-q-fold"
          title={collapsed ? '展开' : '折叠'}
          onClick={(e) => {
            e.stopPropagation();
            setCollapsed((c) => !c);
          }}
        >
          {collapsed ? '∨' : '∧'}
        </button>
      </div>
      {!collapsed && (
        <>
          <div className="orch-q-qtitle">
            {idx + 1}. {q.title}
            {q.multi && <span className="orch-q-multi">可多选 · 勾完点 Continue 确认</span>}
          </div>
          {q.desc && <div className="orch-q-desc">{q.desc}</div>}
          <div className="orch-q-opts">
            {rows.map((row, i) => {
              const selected = row.isOther ? otherOpen : curKeys.includes(row.key);
              return (
                <div
                  key={row.key + i}
                  className={
                    'orch-q-opt' +
                    (selected ? ' on' : '') +
                    (cursor === i ? ' cur' : '') +
                    (row.isOther ? ' other' : '')
                  }
                  onMouseEnter={() => setCursor(i)}
                  onClick={() => {
                    if (row.isOther) pick('__OTHER__', true);
                    else pick(row.key, false);
                  }}
                >
                  <span className="orch-q-key">{row.isOther ? '✎' : row.key}</span>
                  <span className="orch-q-label">{row.label}</span>
                  {selected && (
                    <span className="orch-q-check">{q.multi && !row.isOther ? '☑' : '●'}</span>
                  )}
                </div>
              );
            })}
          </div>
          {otherOpen && (
            <input
              ref={otherInputRef}
              className="orch-q-other-input"
              placeholder="输入你的答案…"
              value={other[q.id] || ''}
              onChange={(e) => setOther((prev) => ({ ...prev, [q.id]: e.target.value }))}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
                  e.preventDefault();
                  continueNext();
                }
              }}
            />
          )}
          <div className="orch-q-foot">
            <button type="button" className="orch-q-skip" onClick={skipCur} disabled={submitting}>
              Skip&nbsp;&nbsp;Esc
            </button>
            <div className="spacer" />
            <button
              type="button"
              className="orch-q-continue"
              title={
                q.multi
                  ? idx >= total - 1
                    ? '确认已勾选的多选项并提交全部答案（Enter）'
                    : '确认已勾选的多选项并进入下一题（Enter）'
                  : idx >= total - 1
                    ? '确认并提交全部答案（Enter）'
                    : '确认并进入下一题（Enter）'
              }
              onClick={continueNext}
              disabled={submitting}
            >
              Continue&nbsp;&nbsp;↵
            </button>
          </div>
        </>
      )}
    </div>
  );
}
