import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import SessionPicker from './SessionPicker';
import type { ResumeItem } from './SessionPicker';
import GitDrawer from './GitDrawer';
import Splitter from './Splitter';
import OpenTargetsButton from './OpenTargetsButton';
import { failToast } from '../utils/toast';

const api = () => window.devdeck;

interface PtySession {
  id: string;
  title: string;
  kind: string;
  project: string;
  cwd: string;
  status: string;
  pid: number;
  exitCode: number | null;
  createdAt?: number;
  opencodeSessionId?: string | null;
}

export interface TermLaunchReq {
  token: number;
  kind?: string;
  launch?: string;
  title?: string;
  cwd?: string;
}

interface Props {
  project: string;
  projectName?: string;
  toast: (msg: string, err?: boolean) => void;
  queue?: TermLaunchReq[];
}

/**
 * 每个 PTY 会话对应一个常驻 xterm 实例（终端池）。
 * 切换工程 / 页签时只切换显示，绝不销毁重建，从而保留完整 scrollback、滚动位置与终端模式。
 * - host: 该实例自己的容器（绝对定位，只有激活的那一个 display:block）
 * - live: 是否已回放完历史并切到实时写入（false 时新数据先进 pending 队列）
 * - pending: 回放历史期间到达的实时输出，回放结束后按序补写，避免丢字
 * - attachSeq: 回放异步期间的代际号，防止过期回放把内容写进已复用的实例
 */
interface TermEntry {
  term: Terminal;
  fit: FitAddon;
  host: HTMLDivElement;
  live: boolean;
  pending: string[];
  attachSeq: number;
}

const THEME = {
  background: '#0f0f12',
  foreground: '#e8e8ea',
  cursor: '#4f8cff',
  selectionBackground: '#3a3a48',
  black: '#1b1b1f',
  brightBlack: '#6a6a78',
};

/** 优先选已安装的中文等宽字体；没有就用 Menlo，并靠 rescaleOverlappingGlyphs 收住宽字符 */
function pickTermFont() {
  const candidates = [
    'Sarasa Mono SC',
    'Sarasa Term SC',
    'Noto Sans Mono CJK SC',
    'Source Han Mono SC',
    'JetBrainsMono Nerd Font',
    'Hack Nerd Font',
    'MesloLGS NF',
    'Menlo',
    'Monaco',
  ];
  const available: string[] = [];
  try {
    for (const name of candidates) {
      if (document.fonts?.check?.(`12px "${name}"`)) available.push(name);
    }
  } catch {
    /* ignore */
  }
  if (!available.length) available.push('Menlo', 'Monaco');
  // 最后再挂系统中文，仅作缺字回退；宽字符由 rescaleOverlappingGlyphs 约束进格
  return [...available, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'monospace']
    .map((n) => (n === 'monospace' ? n : `"${n}"`))
    .join(', ');
}

export default function TerminalPanel({ project, projectName, toast, queue }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const poolRef = useRef<Map<string, TermEntry>>(new Map());
  const activeIdRef = useRef<string | null>(null);
  const editingRef = useRef<string | null>(null);
  const sessionsRef = useRef<PtySession[]>([]);
  const handledRef = useRef<Set<number>>(new Set());
  const resolvedRef = useRef<Map<string, string>>(new Map());
  const [sessions, setSessions] = useState<PtySession[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [gitOpen, setGitOpen] = useState(false);
  const [gitWidth, setGitWidth] = useState(() => {
    const v = Number(localStorage.getItem('devdeck.gitWidth'));
    return v >= 260 && v <= 900 ? v : 400;
  });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [favIds, setFavIds] = useState<Set<string>>(new Set());
  const [currentSid, setCurrentSid] = useState<string | null>(null);
  const [rootTargets, setRootTargets] = useState<{ path: string; label: string; isRoot?: boolean }[]>([]);
  // W12-2（M38）：编码 Agent 种类/徽标改由主进程 agents:list 下发（单一数据源 electron/lib/agent-registry.js）
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  useEffect(() => { api()?.agents?.list?.().then((r: AgentInfo[]) => setAgents(Array.isArray(r) ? r : [])).catch(() => {}); }, []);
  const AGENT_TITLE = useMemo(() => Object.fromEntries(agents.map((a): [string, string] => [a.id, a.label])) as Record<string, string>, [agents]);
  const AGENT_BADGE = useMemo(() => Object.fromEntries(agents.map((a): [string, string] => [a.id, a.badge || ''])) as Record<string, string>, [agents]);
  const isAgentKind = useCallback((k?: string): boolean => !!k && k in AGENT_TITLE, [AGENT_TITLE]);

  activeIdRef.current = activeId;
  editingRef.current = editingId;
  sessionsRef.current = sessions;

  useEffect(() => {
    localStorage.setItem('devdeck.gitWidth', String(gitWidth));
  }, [gitWidth]);


  // 可打开的根目录
  useEffect(() => {
    let alive = true;
    setRootTargets([]); // 切换工程先清空，避免下拉/默认目录残留上一个工程
    api()
      .project.openTargets(project)
      .then((t: any[]) => {
        if (alive) setRootTargets(Array.isArray(t) ? t : []);
      })
      .catch(() => {
        if (alive) setRootTargets([]);
      });
    return () => {
      alive = false;
    };
  }, [project]);

  const refresh = useCallback(async () => {
    const list = (await api().pty.list(project)) as PtySession[];
    setSessions(list);
    return list;
  }, [project]);
  // 供「只订阅一次」的 pty 事件回调读取最新 refresh，避免因 project 变化反复重订阅丢事件
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  const reloadFavs = useCallback(async () => {
    try {
      const l = await api().fav.list(project);
      setFavIds(new Set((Array.isArray(l) ? l : []).map((f: any) => f.sessionId)));
    } catch {
      /* ignore */
    }
  }, [project]);
  useEffect(() => {
    reloadFavs();
  }, [reloadFavs]);
  useEffect(() => {
    const off = api().onFavChanged((e: any) => {
      if (!e || !e.dir || e.dir === project) reloadFavs();
    });
    return () => off();
  }, [project, reloadFavs]);

  const openTargetList =
    rootTargets.length > 0 ? rootTargets : [{ path: project, label: '项目根目录', isRoot: true }];

  const activeSession = sessions.find((s) => s.id === activeId) || null;
  const activeKind = activeSession?.kind;
  const activeOcId = activeSession?.opencodeSessionId || null;
  const activeCreatedAt = activeSession?.createdAt || 0;
  // 只认落在当前工程内的会话 cwd：切换工程时旧会话/异常会话的 cwd 会让右侧 Git 仍指向别的工程。
  const projectBase = project.replace(/\/+$/, '');
  const withinProject = (p?: string | null) => !!p && (p === projectBase || p.startsWith(projectBase + '/'));
  const activeCwd = activeSession?.cwd && withinProject(activeSession.cwd) ? activeSession.cwd : project;
  const isFav = !!currentSid && favIds.has(currentSid);

  // 销毁某个会话的常驻终端（会话关闭 / 被移除 / 组件卸载时）
  const disposeTerm = useCallback((id: string) => {
    const ent = poolRef.current.get(id);
    if (!ent) return;
    poolRef.current.delete(id);
    try {
      ent.term.dispose();
    } catch {
      /* ignore */
    }
    try {
      ent.host.remove();
    } catch {
      /* ignore */
    }
  }, []);

  // 只显示指定会话的终端实例，其余隐藏（保留其状态）
  const showOnly = useCallback((id: string | null) => {
    for (const [k, ent] of poolRef.current) {
      ent.host.style.display = k === id ? 'block' : 'none';
    }
  }, []);

  /**
   * 为会话惰性创建常驻 xterm（已存在则直接复用，绝不重建）。
   * 首次创建时回放一次后端缓冲把历史补齐，随后切换到实时写入；
   * 回放期间到达的新输出先入 pending，回放结束后按序补写，避免丢字。
   */
  const ensureTerm = useCallback((id: string): TermEntry | null => {
    const exist = poolRef.current.get(id);
    if (exist) return exist;

    const host = document.createElement('div');
    host.className = 'term-inst';
    host.style.display = 'none';

    const term = new Terminal({
      fontFamily: pickTermFont(),
      fontSize: 13,
      lineHeight: 1,
      fontWeight: 400,
      fontWeightBold: 700,
      letterSpacing: 0,
      cursorBlink: true,
      allowProposedApi: true,
      rescaleOverlappingGlyphs: true,
      customGlyphs: true,
      scrollback: 20000,
      theme: THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    try {
      term.loadAddon(new WebLinksAddon());
    } catch {
      /* ignore */
    }
    try {
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = '11';
    } catch {
      /* ignore */
    }

    const parent = hostRef.current;
    if (parent) parent.appendChild(host);
    term.open(host);

    const entry: TermEntry = { term, fit, host, live: false, pending: [], attachSeq: 0 };
    poolRef.current.set(id, entry);

    // 该实例的键盘输入始终写回它自己的会话
    term.onData((d) => {
      try {
        api().pty.write(id, d);
      } catch {
        /* ignore */
      }
    });

    const seq = ++entry.attachSeq;
    api()
      .pty.buffer(id)
      .then((snap: string) => {
        if (poolRef.current.get(id) !== entry || entry.attachSeq !== seq) return;
        const finish = () => {
          if (poolRef.current.get(id) !== entry) return;
          // 已退出的会话若回放后仍停在 alternate screen（TUI 被强杀时不会写回 ?1049l），
          // 会变成无 scrollback、滚轮也失效的死屏。这里补一个退出序列，恢复到 normal buffer。
          // 运行中的会话保持原样（它本就该在 alternate 里实时运行）。
          const sess = sessionsRef.current.find((s) => s.id === id);
          if (sess && sess.status !== 'running' && entry.term.buffer.active.type === 'alternate') {
            try {
              entry.term.write('\x1b[?1049l');
            } catch {
              /* ignore */
            }
          }
        };
        const flush = () => {
          if (poolRef.current.get(id) !== entry) return;
          entry.live = true;
          const pend = entry.pending;
          entry.pending = [];
          for (const d of pend) entry.term.write(d);
          finish();
        };
        if (snap) entry.term.write(String(snap), flush);
        else flush();
      })
      .catch(() => {
        entry.live = true;
      });

    return entry;
  }, []);

  const createSession = useCallback(
    async (opts: { kind?: string; launch?: string; title?: string; cwd?: string }) => {
      const cur = activeIdRef.current ? poolRef.current.get(activeIdRef.current) : null;
      const cols = cur?.term.cols || 80;
      const rows = cur?.term.rows || 24;
      const s = await api().pty.create({
        project,
        cwd: opts.cwd || project,
        kind: opts.kind || 'opencode',
        launch: opts.launch,
        cols,
        rows,
        title: opts.title,
      });
      return s as PtySession;
    },
    [project],
  );

  const applyFit = useCallback((id?: string | null) => {
    const key = id || activeIdRef.current;
    const ent = key ? poolRef.current.get(key) : null;
    const host = hostRef.current;
    if (!key || !ent || !host) return;
    const term = ent.term;
    const availW = host.clientWidth;
    const availH = host.clientHeight;
    if (availW < 40 || availH < 40) return;

    // 先让 FitAddon 量一次，再按 host 真实 client 尺寸钳制（Git 侧栏开合时尤其重要）
    try {
      ent.fit.fit();
    } catch {
      /* ignore */
    }

    let cellW = 0;
    let cellH = 0;
    try {
      const cell = (term as any)._core?._renderService?.dimensions?.css?.cell;
      if (cell?.width > 0 && cell?.height > 0) {
        cellW = cell.width;
        cellH = cell.height;
      }
    } catch {
      /* ignore */
    }
    if (!(cellW > 0 && cellH > 0)) {
      const screen = ent.host.querySelector('.xterm-screen') as HTMLElement | null;
      if (screen && term.cols > 0 && term.rows > 0) {
        const sw = parseFloat(screen.style.width || '0');
        const sh = parseFloat(screen.style.height || '0');
        if (sw > 0 && sh > 0) {
          cellW = sw / term.cols;
          cellH = sh / term.rows;
        }
      }
    }
    if (!(cellW > 0 && cellH > 0)) {
      const m = ent.host.querySelector('.xterm-char-measure-element') as HTMLElement | null;
      if (m) {
        const mr = m.getBoundingClientRect();
        // 测量元素通常是 32 个字符宽
        cellW = mr.width / 32;
        cellH = mr.height || 0;
      }
    }

    let cols = term.cols;
    let rows = term.rows;
    if (cellW > 0 && cellH > 0) {
      const viewport = ent.host.querySelector('.xterm-viewport') as HTMLElement | null;
      const sbW = viewport ? Math.max(0, viewport.offsetWidth - viewport.clientWidth) : 0;
      // 扣掉滚动条槽，再主动少算 1 列：避开 OpenTUI 最右列自折行花屏
      cols = Math.max(20, Math.floor((availW - sbW - 2) / cellW) - 1);
      rows = Math.max(5, Math.floor((availH - 2) / cellH));
    }

    const prevCols = term.cols;
    const prevRows = term.rows;
    if (cols !== prevCols || rows !== prevRows) {
      try {
        term.resize(cols, rows);
      } catch {
        /* ignore */
      }
    }

    api().pty.resize(key, term.cols, term.rows);
    // 缩窄时 Agent TUI 旧版可能不重排；再发一次同尺寸 resize 脉冲，促发全量重绘
    const sess = sessionsRef.current.find((s) => s.id === key);
    if (isAgentKind(sess?.kind) && (cols < prevCols || rows < prevRows)) {
      window.setTimeout(() => {
        if (activeIdRef.current === key) api().pty.resize(key, term.cols, term.rows);
      }, 120);
    }
  }, [isAgentKind]);

  // 强制全屏 TUI 全量重绘：先按当前尺寸适配，再发一次「缩 1 列→还原」的 SIGWINCH 脉冲。
  // 注意：绝不能用 term.reset()——它会退出 alternate screen，导致 TUI 花屏、滚轮失效。
  const forceRedraw = useCallback((id?: string | null) => {
    const key = id || activeIdRef.current;
    const ent = key ? poolRef.current.get(key) : null;
    if (!key || !ent) return;
    applyFit(key);
    const term = ent.term;
    const cols = term.cols;
    const rows = term.rows;
    api().pty.resize(key, Math.max(20, cols - 1), rows);
    window.setTimeout(() => {
      if (activeIdRef.current === key) api().pty.resize(key, cols, rows);
    }, 90);
  }, [applyFit]);

  // Git 侧栏开合 / 拖宽后强制适配，否则 OpenCode TUI 仍按旧列数绘制会叠乱
  useEffect(() => {
    const t1 = window.setTimeout(() => applyFit(activeIdRef.current), 50);
    const t2 = window.setTimeout(() => applyFit(activeIdRef.current), 220);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [gitOpen, gitWidth, applyFit]);

  /**
   * 聚焦某会话：复用其常驻终端，只切换显示，不再 reset / 回放 / 重进 alternate screen。
   * 因此切工程、切页签后回到该会话时，历史与滚动位置原样保留。
   */
  const focusSession = useCallback(
    async (id: string) => {
      setActiveId(id);
      const ent = ensureTerm(id);
      if (!ent) return;
      showOnly(id);
      // 显示后按容器真实尺寸适配并重绘（隐藏期间尺寸为 0，适配会被跳过）
      applyFit(id);
      requestAnimationFrame(() => {
        if (activeIdRef.current !== id) return;
        applyFit(id);
        try {
          ent.term.refresh(0, Math.max(0, ent.term.rows - 1));
        } catch {
          /* ignore */
        }
      });
      try {
        ent.term.scrollToBottom();
      } catch {
        /* ignore */
      }
      if (!editingRef.current) ent.term.focus();
    },
    [applyFit, ensureTerm, showOnly],
  );

  const openIn = useCallback(
    async (kind: string, dir: string) => {
      const d = dir || project;
      const where = d.replace(/^.*\//, '');
      try {
        applyFit();
        const s = await createSession({ kind, cwd: d });
        await refresh();
        await focusSession(s.id);
        // 启动后多适配几次，等登录 shell / Agent 进入全屏后再发 SIGWINCH
        setTimeout(() => applyFit(s.id), 200);
        setTimeout(() => applyFit(s.id), 800);
        setTimeout(() => applyFit(s.id), 1600);
        toast((isAgentKind(kind) ? '已启动 ' + (AGENT_TITLE[kind] || kind) : '已打开 Shell') + '：' + where);
      } catch (e: any) {
        failToast(toast, '打开终端', e);
      }
    },
    [createSession, refresh, focusSession, toast, project, applyFit],
  );

  const resumeItems = useCallback(
    async (items: ResumeItem[]) => {
      if (!items.length) return;
      let last: PtySession | null = null;
      let termN = 0;
      let cursorN = 0;
      for (const it of items) {
        const agent = it.agent || 'opencode';
        const cwd = it.dir || project;
        if (agent === 'cursor') {
          try {
            await api().tools.openEditor(cwd, 'cursor');
            cursorN += 1;
          } catch (e: any) {
            failToast(toast, '打开 Cursor ', e);
          }
          continue;
        }
        const launch =
          agent === 'omp'
            ? `omp --resume ${JSON.stringify(it.id)}`
            : agent === 'pi'
              ? `pi --resume ${JSON.stringify(it.id)}`
              : `opencode --session ${JSON.stringify(it.id)}`;
        try {
          last = await createSession({
            kind: agent,
            launch,
            title: it.title,
            cwd,
          });
          termN += 1;
        } catch (e: any) {
          failToast(toast, '恢复会话', e);
        }
      }
      await refresh();
      if (last) await focusSession(last.id);
      const parts = [];
      if (termN) parts.push(`终端 ${termN} 个`);
      if (cursorN) parts.push(`Cursor ${cursorN} 个`);
      if (parts.length) toast(`已恢复：${parts.join('，')}`);
    },
    [project, createSession, refresh, focusSession, toast],
  );

  const close = useCallback(
    async (id: string) => {
      const before = sessionsRef.current;
      const idx = before.findIndex((s) => s.id === id);
      disposeTerm(id);
      await api().pty.remove(id);
      const list = await refresh();
      if (activeIdRef.current !== id) return;
      if (!list.length) {
        setActiveId(null);
        showOnly(null);
        return;
      }
      const next = list[Math.min(Math.max(idx, 0), list.length - 1)] || list[list.length - 1];
      await focusSession(next.id);
    },
    [refresh, focusSession, disposeTerm, showOnly],
  );

  const restart = useCallback(
    async (s: PtySession) => {
      disposeTerm(s.id);
      await api().pty.remove(s.id);
      const ns = await createSession({ kind: s.kind, title: s.title, cwd: s.cwd });
      await refresh();
      await focusSession(ns.id);
    },
    [createSession, refresh, focusSession, disposeTerm],
  );

  // 容器级初始化：只做一次（不再随 project 变化重建）。负责尺寸监听、滚轮转发、卸载清理。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    setReady(true);

    // 容器尺寸变化（含页签从隐藏切回可见：0 → 真实尺寸）时，适配并重绘当前激活终端，
    // 避免 display:none 期间画布不刷新导致切回后白屏/残影。
    const resize = () => {
      applyFit();
      const id = activeIdRef.current;
      const ent = id ? poolRef.current.get(id) : null;
      if (ent && ent.host.clientWidth > 0) {
        try {
          ent.term.refresh(0, Math.max(0, ent.term.rows - 1));
        } catch {
          /* ignore */
        }
      }
    };
    let raf = 0;
    let settle = 0;
    const scheduleResize = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        resize();
        clearTimeout(settle);
        settle = setTimeout(resize, 180);
      });
    };
    const ro = new ResizeObserver(scheduleResize);
    ro.observe(host);
    setTimeout(resize, 60);

    // 全屏 TUI 下滚轮转 PgUp/PgDn；普通缓冲交给 xterm 原生回滚。
    // 仅当「当前激活会话仍在运行且处于 alternate buffer」时才拦截，避免卡在已退出会话的
    // alternate 场景把滚轮吞掉导致完全无法滚动。
    let wheelAcc = 0;
    const onWheel = (e: WheelEvent) => {
      const id = activeIdRef.current;
      const ent = id ? poolRef.current.get(id) : null;
      if (!ent || ent.term.buffer.active.type !== 'alternate') return;
      const sess = sessionsRef.current.find((s) => s.id === id);
      if (!sess || sess.status !== 'running') return;
      e.preventDefault();
      e.stopPropagation();
      wheelAcc += e.deltaY;
      const STEP = 40;
      let ups = 0;
      let downs = 0;
      while (wheelAcc <= -STEP) {
        wheelAcc += STEP;
        ups++;
      }
      while (wheelAcc >= STEP) {
        wheelAcc -= STEP;
        downs++;
      }
      let seq = '';
      if (ups) seq += '\x1b[5~'.repeat(Math.min(ups, 5));
      if (downs) seq += '\x1b[6~'.repeat(Math.min(downs, 5));
      if (seq) api().pty.write(id, seq);
    };
    host.addEventListener('wheel', onWheel, { passive: false, capture: true });

    return () => {
      if (raf) cancelAnimationFrame(raf);
      clearTimeout(settle);
      host.removeEventListener('wheel', onWheel, true);
      ro.disconnect();
      for (const id of [...poolRef.current.keys()]) disposeTerm(id);
      poolRef.current.clear();
    };
  }, [applyFit, disposeTerm]);

  // 订阅 pty 输出与状态（只订阅一次）。输出路由到对应会话的常驻终端 —— 即使该会话当前
  // 不可见也持续写入，这样切回来时历史完整、无需回放；尚未创建终端的会话会忽略（其输出
  // 在后端 buffer 里，首次 ensureTerm 时补回放）。
  useEffect(() => {
    const offData = api().onPtyData((e: any) => {
      const ent = poolRef.current.get(e.id);
      if (!ent) return;
      if (ent.live) {
        try {
          ent.term.write(e.data);
        } catch {
          /* ignore */
        }
      } else {
        ent.pending.push(e.data);
      }
    });
    const offUpdate = api().onPtyUpdate(() => refreshRef.current?.());
    const offRemoved = api().onPtyRemoved((e: any) => {
      if (e?.id) disposeTerm(e.id);
      refreshRef.current?.();
    });
    return () => {
      offData();
      offUpdate();
      offRemoved();
    };
  }, [disposeTerm]);

  // 识别当前 Agent 会话 id（OpenCode / oh-my-pi）：只在“本终端启动之后创建”时才认，不猜旧会话
  useEffect(() => {
    let alive = true;
    const resolve = async () => {
      if (!isAgentKind(activeKind) || !activeId) {
        if (alive) setCurrentSid(null);
        return;
      }
      if (activeOcId) {
        if (alive) setCurrentSid(activeOcId);
        return;
      }
      const cached = resolvedRef.current.get(activeId);
      if (cached) {
        if (alive) setCurrentSid(cached);
        return;
      }
      try {
        let sid: string | null = null;
        if (activeKind === 'omp') {
          const r = await api().tools.ompSessions(activeCwd);
          const list: any[] = Array.isArray(r?.sessions) ? r.sessions : [];
          const fresh = list.filter((s) => !activeCreatedAt || (Number(s.mtime) || 0) >= activeCreatedAt - 2000);
          sid = (fresh[0] || list[0])?.id || null;
        } else {
          const r = await api().sessions.latestSession(activeCwd, activeCreatedAt);
          sid = r?.session?.id || null;
        }
        if (sid) resolvedRef.current.set(activeId, sid);
        if (alive) setCurrentSid(sid);
      } catch {
        if (alive) setCurrentSid(null);
      }
    };
    // 已解析出 sid 就不再轮询（不再每 5s 整目录扫 omp 会话）
    const resolved = () => !!activeOcId || (!!activeId && resolvedRef.current.has(activeId));
    resolve();
    const timer = setInterval(() => {
      if (resolved()) {
        clearInterval(timer);
        return;
      }
      resolve();
    }, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [project, activeKind, activeOcId, activeId, activeCreatedAt, activeCwd]);

  // 切换工程 / 恢复请求时加载会话；无会话自动开一个 OpenCode
  useEffect(() => {
    let alive = true;
    (async () => {
      const list = (await api().pty.list(project)) as PtySession[];
      if (!alive) return;
      setSessions(list);

      const pending = (queue || []).filter((r) => !handledRef.current.has(r.token));
      if (pending.length) {
        pending.forEach((r) => handledRef.current.add(r.token));
        let last: PtySession | null = null;
        for (const r of pending) {
          try {
            last = await createSession({ kind: r.kind || 'opencode', launch: r.launch, title: r.title, cwd: r.cwd });
          } catch (e: any) {
            failToast(toast, '恢复会话', e);
          }
        }
        await refresh();
        if (last) await focusSession(last.id);
        return;
      }

      // 有会话就聚焦第一个；没有则清空激活态与显示，避免残留上一个工程的终端画面
      if (list.length) {
        await focusSession(list[0].id);
      } else {
        setActiveId(null);
        showOnly(null);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, queue]);

  const defaultTitle = (s: PtySession) => AGENT_TITLE[s.kind] || (s.kind === 'shell' ? 'Shell' : s.kind);
  const startEdit = (s: PtySession) => {
    setEditingId(s.id);
    setEditingTitle(s.title || defaultTitle(s));
  };
  const commitEdit = async () => {
    const id = editingId;
    const name = editingTitle.trim();
    setEditingId(null);
    if (!id) return;
    if (name) await api().pty.rename(id, name);
    await refresh();
  };
  const renameActive = () => {
    const s = sessions.find((x) => x.id === activeId);
    if (s) startEdit(s);
  };
  const toggleFav = async () => {
    if (!currentSid) {
      toast('当前会话还没开始（先在 Agent 里发一条消息再收藏）', true);
      return;
    }
    try {
      if (isFav) {
        await api().fav.removeBySession(project, currentSid);
        toast('已取消收藏当前会话');
      } else {
        let branch = '';
        try {
          branch = await api().tools.gitBranch(activeCwd);
        } catch {
          /* ignore */
        }
        await api().fav.add(project, {
          sessionId: currentSid,
          agent: activeKind || 'opencode',
          title: activeSession?.title,
          dir: activeCwd,
          branch,
        });
        toast('已收藏当前会话');
      }
      await reloadFavs();
    } catch (e: any) {
      failToast(toast, '操作', e);
    }
  };

  return (
    <div className="term-wrap">
      <div className="term-bar">
        <div className="term-tabs">
            {sessions.map((s) => (
              <div
                key={s.id}
                className={'term-tab' + (s.id === activeId ? ' active' : '')}
                onClick={() => {
                  if (s.id !== activeIdRef.current) focusSession(s.id);
                }}
                title={`${s.cwd} · pid ${s.pid}`}
              >
                <span className={'term-kind ' + s.kind}>{AGENT_BADGE[s.kind] || 'SH'}</span>
                {editingId === s.id ? (
                  <input
                    className="term-tab-input"
                    autoFocus
                    value={editingTitle}
                    onClick={(e) => e.stopPropagation()}
                    onFocus={(e) => e.currentTarget.select()}
                    onChange={(e) => setEditingTitle(e.target.value)}
                    onBlur={commitEdit}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitEdit();
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        editingRef.current = null;
                        setEditingId(null);
                      }
                    }}
                  />
                ) : (
                  <span
                    className="term-tab-name"
                    title="双击重命名"
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      startEdit(s);
                    }}
                  >
                    {s.title || defaultTitle(s)}
                  </span>
                )}
                <span className={'dot ' + (s.status === 'running' ? 'run' : 'stop')} />
                <span
                  className="term-tab-x"
                  title={s.status === 'running' ? '结束会话' : '关闭'}
                  onClick={(e) => {
                    e.stopPropagation();
                    close(s.id);
                  }}
                >
                  ×
                </span>
              </div>
            ))}
            {sessions.length === 0 && <span className="muted" style={{ padding: '0 8px' }}>暂无会话</span>}
          </div>
        <div className="spacer" />
        <button
          className={'btn small' + (gitOpen ? ' primary' : '')}
          onClick={() => setGitOpen((v) => !v)}
          title="Git 变更 / 历史 / 命令"
        >
          Git
        </button>
        {activeId && (
          <button
            className="btn small"
            title="按当前窗口重新适配；OpenCode 花屏时可点此强制重绘"
            onClick={() => {
              forceRedraw(activeId);
              window.setTimeout(() => forceRedraw(activeId), 180);
            }}
          >
            适配
          </button>
        )}
        {activeId && (
          <button className="btn small" onClick={renameActive} title="重命名当前页签">重命名</button>
        )}
        {isAgentKind(activeKind) && (
          <button
            className="btn small"
            onClick={toggleFav}
            title={
              currentSid
                ? `${isFav ? '取消收藏' : '收藏'}当前会话 ${currentSid.slice(0, 16)}`
                : '当前会话尚未开始（发送一条消息后再收藏）'
            }
          >
            {isFav ? '★ 已收藏' : '☆ 收藏'}
          </button>
        )}
        <button className="btn small" onClick={() => setPickerOpen(true)} title="选择历史会话并恢复">继续会话…</button>
        {agents
          .filter((a) => a.terminal)
          .map((a) => (
            <OpenTargetsButton
              key={a.id}
              small
              label={'＋ ' + a.label}
              targets={openTargetList}
              onPick={(p) => openIn(a.id, p)}
              title={openTargetList.length > 1 ? '选择根目录并打开 ' + a.label : '打开 ' + a.label}
            />
          ))}
        <OpenTargetsButton
          small
          label="＋ Shell"
          targets={openTargetList}
          onPick={(p) => openIn('shell', p)}
          title={openTargetList.length > 1 ? '选择根目录并打开 Shell' : '打开 Shell'}
        />
        {activeId && (
          <button
            className="btn small"
            title="以相同类型重开会话"
            onClick={() => {
              const s = sessions.find((x) => x.id === activeId);
              if (s) restart(s);
            }}
          >
            重开
          </button>
        )}
      </div>

      <div className="term-body" ref={bodyRef}>
        <div className="term-host-wrap">
          <div ref={hostRef} className="term-host" />
          {!ready && <div className="term-overlay">初始化终端…</div>}
          {ready && sessions.length === 0 && (
            <div className="term-overlay solid">
              <div className="muted">暂无终端会话 · 点右上「＋ OpenCode / ＋ oh-my-pi / ＋ Shell / 继续会话…」开始</div>
            </div>
          )}
        </div>
        {gitOpen && (
          <>
            <Splitter
              onResize={(x) => {
                const rect = bodyRef.current?.getBoundingClientRect();
                if (!rect) return;
                const max = Math.max(280, rect.width - 240);
                setGitWidth(Math.min(Math.max(rect.right - x, 260), max));
              }}
              onReset={() => setGitWidth(400)}
            />
            <GitDrawer dir={activeCwd} toast={toast} onClose={() => setGitOpen(false)} width={gitWidth} />
          </>
        )}
      </div>

      <div className="term-hint muted">
        当前工程：{projectName || project} · 内嵌终端（真实登录 shell，已加载 nvm/PATH）
        {' · '}滚轮滚动（全屏 TUI 自动翻页）；若中间竖条花屏，点「适配」或「重开」
      </div>

      {pickerOpen && (
        <SessionPicker dir={project} scanDir={activeCwd} toast={toast} onClose={() => setPickerOpen(false)} onResume={resumeItems} />
      )}
    </div>
  );
}
