import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import FileTree from './components/FileTree';
import ContextMenu, { MenuItem } from './components/ContextMenu';
import { Modal } from './components/Modal';
import BranchModal from './components/BranchModal';
import ScriptsPanel from './components/ScriptsPanel';
import Splitter from './components/Splitter';
import EditorOpenButtons from './components/EditorOpenButtons';
import OpenTargetsButton from './components/OpenTargetsButton';

const TerminalPanel = lazy(() => import('./components/TerminalPanel'));
const FileViewer = lazy(() => import('./components/FileViewer'));
const OrchestratorConsole = lazy(() => import('./components/OrchestratorConsole'));
const PluginCenter = lazy(() => import('./components/PluginCenter'));
const SkillsCenter = lazy(() => import('./components/SkillsCenter'));

const api = () => window.devdeck;

interface Toast { id: number; msg: string; err?: boolean; }

export default function App() {
  const [roots, setRoots] = useState<string[]>([]);
  const [scan, setScan] = useState<any[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [tab, setTab] = useState('overview');
  const [fileTabs, setFileTabs] = useState<{ path: string; name: string }[]>([]);
  const [mainView, setMainView] = useState<'project' | 'conductor' | 'plugins' | 'skills'>('project');
  const [conductorId, setConductorId] = useState<string | null>(null);
  const [procs, setProcs] = useState<any[]>([]);
  const [logs, setLogs] = useState<Record<string, string[]>>({});
  const [logTarget, setLogTarget] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastSeq = useRef(0);

  const [feConfig, setFeConfig] = useState<any>(null);
  const [feServerEnv, setFeServerEnv] = useState('');
  const [beProfiles, setBeProfiles] = useState<any[]>([]);
  const [beFile, setBeFile] = useState('');
  const [beVals, setBeVals] = useState<Record<string, string>>({});
  const [beLoading, setBeLoading] = useState(false);
  const [branches, setBranches] = useState<Record<string, string | null>>({});
  const [branchModal, setBranchModal] = useState<string | null>(null);

  const [launchQueue, setLaunchQueue] = useState<any[]>([]);
  const termSeq = useRef(0);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const v = Number(localStorage.getItem('devdeck.sidebarWidth'));
    return v >= 200 && v <= 720 ? v : 280;
  });
  useEffect(() => {
    localStorage.setItem('devdeck.sidebarWidth', String(sidebarWidth));
  }, [sidebarWidth]);

  const [openTargets, setOpenTargets] = useState<{ path: string; label: string; isRoot?: boolean }[]>([]);
  useEffect(() => {
    const d = detail?.dir;
    if (!d) {
      setOpenTargets([]);
      return;
    }
    let alive = true;
    api()
      .project.openTargets(d)
      .then((t: any[]) => {
        if (alive) setOpenTargets(Array.isArray(t) ? t : []);
      })
      .catch(() => {
        if (alive) setOpenTargets([]);
      });
    return () => {
      alive = false;
    };
  }, [detail?.dir]);
  const [editors, setEditors] = useState<any[]>([]);
  const [checks, setChecks] = useState<any>(null);
  const [tunnels, setTunnels] = useState<any[]>([]);
  const [tunnelForm, setTunnelForm] = useState<any>({ name: '', sshHost: '', sshPort: '22', sshUser: 'root', sshPassword: '', localPort: '', remoteHost: '', remotePort: '' });
  const [lanIPs, setLanIPs] = useState<any[]>([]);
  const [treeVersion, setTreeVersion] = useState(0);
  const [ctx, setCtx] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [prompt, setPrompt] = useState<{ title: string; label: string; value: string; placeholder?: string; ok: string; onOk: (v: string) => void } | null>(null);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneForm, setCloneForm] = useState({ url: '', base: 'http://git.local.com:3000/', dest: '', name: '' });
  const [envFormOpen, setEnvFormOpen] = useState(false);
  const [clipName, setClipName] = useState<string | null>(null);
  const [authHas, setAuthHas] = useState(false);
  const [authReq, setAuthReq] = useState<{ mode: 'verify' | 'set'; reason: string } | null>(null);
  const [ports, setPorts] = useState<Record<string, number>>({});
  const [reloadToken, setReloadToken] = useState(0);
  const [portTick, setPortTick] = useState(0);
  const [tabRefreshing, setTabRefreshing] = useState(false);
  const [beBuildBusy, setBeBuildBusy] = useState(false);
  const [beCleanBusy, setBeCleanBusy] = useState(false);
  const selectedRef = useRef<string | null>(null);
  const authResolver = useRef<((ok: boolean) => void) | null>(null);
  const selectSeqRef = useRef(0);
  const beSeqRef = useRef(0);
  const beLoadedRef = useRef<Record<string, string>>({});
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const logStickBottomRef = useRef(true);
  selectedRef.current = selected;

  const authorize = (reason: string) =>
    new Promise<boolean>(async (resolve) => {
      const has = await api().auth.has();
      authResolver.current = resolve;
      setAuthReq({ mode: has ? 'verify' : 'set', reason });
    });
  const finishAuth = (ok: boolean) => {
    const r = authResolver.current;
    authResolver.current = null;
    setAuthReq(null);
    api().auth.has().then(setAuthHas);
    r?.(ok);
  };

  const projectMap = useMemo(() => {
    const m: Record<string, { type: string }> = {};
    for (const g of scan) for (const p of g.projects) m[p.id] = { type: p.type };
    return m;
  }, [scan]);

  const projectDirs = useMemo(() => Object.keys(projectMap), [projectMap]);
  const refreshBranches = useCallback(async () => {
    if (!projectDirs.length) return;
    try {
      const m = await api().tools.gitBranches(projectDirs);
      setBranches((prev) => ({ ...prev, ...m }));
    } catch {
      /* 忽略取分支失败 */
    }
  }, [projectDirs]);
  useEffect(() => {
    refreshBranches();
    const t = setInterval(refreshBranches, 5000);
    return () => clearInterval(t);
  }, [refreshBranches]);

  // 外部（Finder / 终端 / git）改动后，窗口重新聚焦时自动刷新文件目录
  useEffect(() => {
    const onFocus = () => setTreeVersion((v) => v + 1);
    const onVis = () => {
      if (document.visibilityState === 'visible') onFocus();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  useEffect(() => {
    if (mainView !== 'skills') return;
    let alive = true;
    (async () => {
      try {
        const r = await api().orchestrator.conductors();
        if (!alive) return;
        const list: any[] = Array.isArray(r?.conductors) ? r.conductors : [];
        const aid = r?.activeId && list.some((c: any) => c.id === r.activeId) ? r.activeId : list[0]?.id || null;
        setConductorId(aid || null);
      } catch {
        if (alive) setConductorId(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [mainView]);

  const toast = useCallback((msg: string, err = false) => {
    const id = ++toastSeq.current;
    setToasts((t) => [...t, { id, msg, err }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);

  const refreshProcs = useCallback(async () => {
    setProcs(await api().proc.list());
  }, []);

  const refreshScan = useCallback(async () => {
    setScan(await api().ws.scan());
  }, []);

  useEffect(() => {
    (async () => {
      const s = await api().store.get();
      setRoots(s.roots || []);
      setTunnels(await api().tunnel.list());
      setEditors(await api().tools.editors());
      setLanIPs(await api().tools.lanIPs());
      setClipName(((await api().fs.hasClipboard()) || {}).name || null);
      setAuthHas(await api().auth.has());
      await refreshScan();
      await refreshProcs();
    })();
    const offLog = api().onProcLog((e: any) =>
      setLogs((prev) => {
        const arr = (prev[e.id] || []).concat(e.line);
        if (arr.length > 4000) arr.splice(0, arr.length - 4000);
        return { ...prev, [e.id]: arr };
      }),
    );
    const offUpd = api().onProcUpdate((p: any) => {
      refreshProcs();
      const dir = p?.project;
      const key = p?.service;
      const n = Number(p?.port);
      if (dir && key && Number.isFinite(n) && n > 0) {
        api().store.get().then((s: any) => {
          const cur = (s.ports && s.ports[dir]) || {};
          if (cur[key] === n) return;
          api().store.patch({ ports: { ...(s.ports || {}), [dir]: { ...cur, [key]: n } } });
        });
        setPorts((prev) => {
          if (selectedRef.current !== dir) return prev;
          if (prev[key] === n) return prev;
          return { ...prev, [key]: n };
        });
      }
      if (p && typeof p.id === 'string' && p.id.startsWith('clone-') && p.status === 'stopped') {
        setTreeVersion((v) => v + 1);
        refreshScan();
        toast(p.exitCode === 0 ? '工程拉取完成' : '工程拉取失败（见日志）', p.exitCode !== 0);
      }
      if (p?.service === 'be-clean' && p.status === 'stopped') {
        if (p.project && p.project === selectedRef.current) {
          api().project.detail(p.project).then((d: any) => {
            if (selectedRef.current === p.project) setDetail(d);
          });
        }
        toast(p.exitCode === 0 ? '后端 Clean 完成' : '后端 Clean 失败（见日志）', p.exitCode !== 0);
      }
    });
    const offT = api().onTunnelUpdate(() => api().tunnel.list().then(setTunnels));
    return () => { offLog(); offUpd(); offT(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (tunnels.length && !logTarget) setLogTarget(procs[0]?.id ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [procs]);

  const scrollLogsToBottom = useCallback((force = false) => {
    const el = logBoxRef.current;
    if (!el) return;
    if (!force && !logStickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  // 进入日志页签或切换日志源时，强制滚到底部
  useEffect(() => {
    if (tab !== 'logs') return;
    logStickBottomRef.current = true;
    const id = requestAnimationFrame(() => scrollLogsToBottom(true));
    return () => cancelAnimationFrame(id);
  }, [tab, logTarget, selected, scrollLogsToBottom]);

  // 当前目标有新日志时，若仍贴底则跟随到底
  useEffect(() => {
    if (tab !== 'logs' || !logTarget) return;
    scrollLogsToBottom();
  }, [tab, logTarget, logs, scrollLogsToBottom]);

  const addRoot = async () => {
    const dir = await api().dialog.pickFolder();
    if (!dir) return;
    const next = Array.from(new Set([...roots, dir]));
    await api().store.patch({ roots: next });
    setRoots(next);
    await refreshScan();
  };
  const removeRoot = async (dir: string) => {
    const next = roots.filter((r) => r !== dir);
    await api().store.patch({ roots: next });
    setRoots(next);
    await refreshScan();
  };

  const selectProject = async (dir: string) => {
    // 快速连续切换工程时，只应用最后一次选择的结果，避免旧请求把 detail/config 覆盖回来
    const seq = ++selectSeqRef.current;
    setSelected(dir);
    setMainView('project');
    setTab('terminal');
    setLogTarget(null); // 日志页签也要跟着切，否则显示上一个工程的服务日志
    api().tools.gitBranch(dir).then((b: string | null) => setBranches((prev) => ({ ...prev, [dir]: b })));
    const d = await api().project.detail(dir);
    if (seq !== selectSeqRef.current) return;
    setDetail(d);
    const st = await api().store.get();
    if (seq !== selectSeqRef.current) return;
    setPorts((st.ports && st.ports[dir]) || {});
    // 前端配置：新工程没有时清空，避免残留上一个工程的配置
    if (d?.frontendConfig) {
      setFeConfig(d.frontendConfig);
      setFeServerEnv(d.frontendConfig.serverEnv || '');
    } else {
      setFeConfig(null);
      setFeServerEnv('');
    }
    // 后端配置：优先 store.beProfiles（跨会话），再 localStorage，否则第一个
    if (d?.backendProfiles?.available) {
      const profiles = d.backendProfiles.profiles || [];
      setBeProfiles(profiles);
      let saved = '';
      try {
        const st = await api().store.get();
        saved = (st.beProfiles && st.beProfiles[d.backendDir]) || '';
      } catch {
        /* ignore */
      }
      if (!saved) {
        try {
          saved = localStorage.getItem('devdeck.beProfile.' + d.backendDir) || '';
        } catch {
          /* ignore */
        }
      }
      const pick = profiles.find((p: any) => p.file === saved)?.file || profiles[0]?.file;
      if (pick) await loadBeProfile(d.backendDir, pick);
      else {
        setBeFile('');
        setBeVals({});
        beLoadedRef.current = {};
      }
    } else {
      setBeProfiles([]);
      setBeFile('');
      setBeVals({});
      beLoadedRef.current = {};
    }
  };

  const loadBeProfile = async (backendDir: string, file: string) => {
    // 序号防竞态：快速切换 profile 时只应用最后一次请求的结果
    const seq = ++beSeqRef.current;
    setBeFile(file);
    setBeLoading(true);
    setBeVals({});
    beLoadedRef.current = {};
    try {
      const p = await api().be.getProfile(backendDir, file);
      if (seq !== beSeqRef.current) return;
      const values = p?.values || {};
      setBeVals(values);
      beLoadedRef.current = { ...values };
      try {
        localStorage.setItem('devdeck.beProfile.' + backendDir, file);
      } catch {
        /* ignore */
      }
      try {
        const st = await api().store.get();
        await api().store.patch({ beProfiles: { ...(st.beProfiles || {}), [backendDir]: file } });
      } catch {
        /* ignore */
      }
    } catch (e: any) {
      if (seq === beSeqRef.current) toast('读取后端配置失败：' + (e?.message || e), true);
    } finally {
      if (seq === beSeqRef.current) setBeLoading(false);
    }
  };

  const openFile = (p: string) => {
    setFileTabs((tabs) => (tabs.some((t) => t.path === p) ? tabs : [...tabs, { path: p, name: p.replace(/^.*\//, '') }]));
    setMainView('project');
    setTab('file:' + p);
  };
  const closeFile = (p: string) => {
    const next = fileTabs.filter((t) => t.path !== p);
    setFileTabs(next);
    if (tab === 'file:' + p) setTab(next.length ? 'file:' + next[next.length - 1].path : 'terminal');
  };

  const resumeSessions = async (items: { id: string; title?: string; dir?: string; agent?: string }[]) => {
    if (!items.length) return;
    const targetDir = selected || items.find((i) => i.dir)?.dir || null;
    if (!targetDir) {
      toast('请先选择一个工程', true);
      return;
    }
    if (selected !== targetDir && projectMap[targetDir]) {
      await selectProject(targetDir);
    } else if (!selected) {
      setSelected(targetDir);
      setDetail(await api().project.detail(targetDir));
    }
    setMainView('project');
    const termItems = items.filter((it) => (it.agent || 'opencode') !== 'cursor');
    const cursorItems = items.filter((it) => it.agent === 'cursor');
    for (const it of cursorItems) {
      try {
        await api().tools.openEditor(it.dir || targetDir, 'cursor');
      } catch (e: any) {
        toast('打开 Cursor 失败：' + (e?.message || e), true);
      }
    }
    if (termItems.length) {
      setTab('terminal');
      const reqs = termItems.map((it) => {
        const agent = it.agent || 'opencode';
        return {
          token: (termSeq.current += 1),
          kind: agent,
          launch:
            agent === 'omp'
              ? `omp --resume ${JSON.stringify(it.id)}`
              : agent === 'pi'
                ? `pi --resume ${JSON.stringify(it.id)}`
                : `opencode --session ${JSON.stringify(it.id)}`,
          title: it.title,
          cwd: it.dir || targetDir,
        };
      });
      setLaunchQueue((q) => [...q, ...reqs].slice(-50));
    }
    const parts = [];
    if (termItems.length) parts.push(`终端 ${termItems.length} 个`);
    if (cursorItems.length) parts.push(`Cursor ${cursorItems.length} 个`);
    toast(parts.length ? `正在恢复：${parts.join('，')}` : '没有可恢复的会话');
  };

  // 脚本页签：在脚本所在目录下执行脚本（切到「工作」终端，输出可见、可交互）
  const runScript = (script: { name: string; path: string; executable: boolean }, group: { dir: string }) => {
    const target = JSON.stringify(script.name);
    const cmd = script.executable ? `./${target}` : `bash ${target}`;
    setLaunchQueue((q) =>
      [
        ...q,
        {
          token: (termSeq.current += 1),
          kind: 'shell' as const,
          launch: cmd,
          title: '▶ ' + script.name,
          cwd: group.dir,
        },
      ].slice(-50),
    );
    setMainView('project');
    setTab('terminal');
    toast('正在执行脚本：' + script.name);
  };

  const backendEnv = () => {
    const env: Record<string, string> = {};
    if (!detail?.backendDir) return env;
    env.DEV_CONTAINER = 'true';
    env.SPRING_PROFILES_ACTIVE = beFile.replace(/^application-?/, '').replace(/\.ya?ml$/, '') || 'local';
    env.SERVER_EXTENSIONS_FOLDER = `${detail.backendDir}/pxExtTestDir`;
    if (beVals['spring.datasource.url']) env.SPRING_DATASOURCE_URL = beVals['spring.datasource.url'];
    if (beVals['spring.datasource.username']) env.SPRING_DATASOURCE_USERNAME = beVals['spring.datasource.username'];
    if (beVals['spring.datasource.password']) env.SPRING_DATASOURCE_PASSWORD = beVals['spring.datasource.password'];
    if (beVals['spring.data.redis.host']) env.SPRING_DATA_REDIS_HOST = beVals['spring.data.redis.host'];
    if (beVals['spring.data.redis.port']) env.SPRING_DATA_REDIS_PORT = beVals['spring.data.redis.port'];
    if (beVals['spring.data.redis.password']) env.SPRING_DATA_REDIS_PASSWORD = beVals['spring.data.redis.password'];
    return env;
  };

  const persistPorts = async (dir: string, next: Record<string, number>) => {
    setPorts(next);
    const s = await api().store.get();
    await api().store.patch({ ports: { ...(s.ports || {}), [dir]: next } });
  };
  const mergePort = async (dir: string, key: string, n: number) => {
    if (!dir || !key || !Number.isFinite(n) || n < 1) return;
    const s = await api().store.get();
    const cur = (s.ports && s.ports[dir]) || {};
    const next = { ...cur, [key]: n };
    if (selectedRef.current === dir) setPorts(next);
    await api().store.patch({ ports: { ...(s.ports || {}), [dir]: next } });
  };
  const savePort = async (key: string, raw: string) => {
    if (!selected) return;
    const n = parseInt(String(raw).trim(), 10);
    if (!Number.isFinite(n) || n < 1 || n > 65535) return;
    await mergePort(selected, key, n);
  };
  const startService = async (svc: any) => {
    const env = svc.key === 'be-run' || svc.key === 'be-upgrade' ? backendEnv() : {};
    const want = ports[svc.key] ?? svc.port;
    try {
      const info = await api().proc.start({ key: svc.key, name: svc.name, project: selected, service: svc.key, cwd: svc.cwd, command: svc.command, port: want, env });
      if (info?.alreadyRunning) {
        if (selected && info?.port) await mergePort(selected, svc.key, Number(info.port));
        refreshProcs();
        toast(`已在运行：${svc.name}${info?.port ? ' :' + info.port : ''}`);
        return;
      }
      if (selected && info?.port) {
        await mergePort(selected, svc.key, Number(info.port));
      }
      setLogTarget(info?.id || svc.key);
      toast(`已启动：${svc.name}${info?.port ? ' :' + info.port : ''}${info?.bumped ? '（原端口被占用，已换端口）' : ''}`);
      refreshProcs();
    } catch (e: any) {
      toast('启动失败：' + (e?.message || e), true);
    }
  };
  const stopService = async (id: string, name?: string) => {
    await api().proc.stop(id);
    toast(`正在停止：${name || id}`);
  };
  const restartService = async (id: string, name?: string) => {
    const info = await api().proc.restart(id);
    if (selected && info?.port && info?.service) await mergePort(selected, info.service, Number(info.port));
    toast(`正在重启：${name || id}${info?.port ? ' :' + info.port : ''}${info?.bumped ? '（已换端口）' : ''}`);
    refreshProcs();
  };

  const startAll = async () => {
    if (!detail) return;
    const runnable = detail.services.filter((s: any) => s.kind !== 'task');
    const order = ['be-upgrade', 'be-run', 'fe-backend', 'fe-frontend'];
    runnable.sort((a: any, b: any) => order.indexOf(a.key) - order.indexOf(b.key));
    for (const s of runnable) {
      await startService(s);
      await new Promise((r) => setTimeout(r, s.key.startsWith('be') ? 8000 : 3000));
    }
    toast('一键启动完成');
  };

  // 后端「编译 + 重启」一键化：编译成功后自动重启后端，日志切到编译输出
  const buildAndRestartBackend = async () => {
    if (!detail?.backendDir || beBuildBusy) return;
    setBeBuildBusy(true);
    try {
      const r = await api().proc.buildAndRestart({ project: detail.dir, env: backendEnv() });
      if (r?.buildId) {
        setLogTarget(r.buildId);
        setTab('logs');
        toast(r.alreadyRunning ? '后端编译已在进行中…' : '后端编译中，完成后自动重启（见日志）');
      }
      refreshProcs();
    } catch (e: any) {
      toast('编译重启失败：' + (e?.message || e), true);
    } finally {
      setBeBuildBusy(false);
    }
  };
  const cleanBackend = async () => {
    if (!detail?.backendDir || beCleanBusy) return;
    setBeCleanBusy(true);
    try {
      const r = await api().proc.cleanBackend({ project: detail.dir });
      if (r?.cleanId) {
        setLogTarget(r.cleanId);
        setTab('logs');
        toast(r.alreadyRunning ? '后端 Clean 已在进行中…' : '正在清理后端编译产物（mvn clean，见日志）');
      }
      refreshProcs();
    } catch (e: any) {
      toast('Clean 失败：' + (e?.message || e), true);
    } finally {
      setBeCleanBusy(false);
    }
  };
  const stopAll = async () => {
    const ids = procs.filter((p) => p.project === selected).map((p) => p.id);
    for (const id of ids) await api().proc.stop(id);
    toast('已请求停止全部服务');
  };

  const refreshCurrentTab = async () => {
    setTabRefreshing(true);
    try {
      if (tab.startsWith('file:')) {
        setReloadToken((n) => n + 1);
        toast('已刷新文件');
        return;
      }
      if (tab === 'overview') {
        await refreshProcs();
        if (selected) {
          const d = await api().project.detail(selected);
          setDetail(d);
          const st = await api().store.get();
          setPorts((st.ports && st.ports[selected]) || {});
        }
        setPortTick((n) => n + 1);
      } else if (tab === 'frontend') {
        if (detail?.frontendDir) {
          const c = await api().fe.getConfig(detail.frontendDir);
          setFeConfig(c);
          setFeServerEnv(c?.serverEnv || '');
        }
      } else if (tab === 'backend') {
        if (detail?.backendDir) {
          const ps = await api().be.profiles(detail.backendDir);
          setBeProfiles(ps.profiles || []);
          if (beFile) await loadBeProfile(detail.backendDir, beFile);
          else if (ps.profiles?.[0]) await loadBeProfile(detail.backendDir, ps.profiles[0].file);
        }
      } else if (tab === 'logs') {
        await refreshProcs();
        if (logTarget) {
          const lines = await api().proc.logs(logTarget);
          setLogs((prev) => ({ ...prev, [logTarget]: Array.isArray(lines) ? lines : [] }));
        }
      } else if (tab === 'tools') {
        setLanIPs(await api().tools.lanIPs());
        setAuthHas(await api().auth.has());
      } else if (tab === 'scripts') {
        setReloadToken((n) => n + 1);
      } else if (tab === 'tunnels') {
        setTunnels(await api().tunnel.list());
      } else if (tab === 'system') {
        await doSystemCheck();
      }
      toast('已刷新');
    } catch (e: any) {
      toast('刷新失败：' + (e?.message || e), true);
    } finally {
      setTabRefreshing(false);
    }
  };

  const saveFeServerEnv = async (env: string) => {
    setFeServerEnv(env);
    await api().fe.setServerEnv(detail.frontendDir, env);
    toast(`已切换前端 server_env = ${env}`);
    const c = await api().fe.getConfig(detail.frontendDir);
    setFeConfig(c);
  };
  const saveFeField = async (env: string, key: string, value: string) => {
    await api().fe.setField(detail.frontendDir, env, key, value);
    toast(`已写入 ${env}.${key}`);
    setFeConfig(await api().fe.getConfig(detail.frontendDir));
  };
  const addEnv = async (env: any) => {
    try {
      await api().fe.addEnv(detail.frontendDir, env);
      toast('已新建环境：' + env.key);
      setEnvFormOpen(false);
      setFeConfig(await api().fe.getConfig(detail.frontendDir));
    } catch (e: any) {
      toast('新建失败：' + (e.message || e), true);
    }
  };
  const delEnv = async (key: string) => {
    if (!(await authorize('删除前端环境 ' + key))) return;
    try {
      await api().fe.delEnv(detail.frontendDir, key);
      toast('已删除环境：' + key);
      const c = await api().fe.getConfig(detail.frontendDir);
      setFeConfig(c);
      setFeServerEnv(c.serverEnv || '');
    } catch (e: any) {
      toast('删除失败：' + (e.message || e), true);
    }
  };
  const saveBeField = async (key: string, value: string) => {
    await api().be.setField(detail.backendDir, beFile, key, value);
    setBeVals((v) => ({ ...v, [key]: value }));
    beLoadedRef.current = { ...beLoadedRef.current, [key]: value };
    toast(`已写入 ${beFile}: ${key}`);
  };
  const addProfile = () => {
    openPrompt('新建 Profile', '名称（如 test38）', '', '创建', async (v) => {
      if (!v) return;
      try {
        const file = await api().be.addProfile(detail.backendDir, v);
        toast('已创建 ' + file);
        const ps = await api().be.profiles(detail.backendDir);
        setBeProfiles(ps.profiles);
        await loadBeProfile(detail.backendDir, file);
      } catch (e: any) {
        toast('创建失败：' + (e.message || e), true);
      }
    });
  };
  const delProfile = async () => {
    if (!beFile) return;
    if (!(await authorize('删除后端 Profile ' + beFile))) return;
    try {
      await api().be.delProfile(detail.backendDir, beFile);
      toast('已删除 ' + beFile);
      const ps = await api().be.profiles(detail.backendDir);
      setBeProfiles(ps.profiles);
      if (ps.profiles[0]) await loadBeProfile(detail.backendDir, ps.profiles[0].file);
      else setBeVals({});
    } catch (e: any) {
      toast('删除失败：' + (e.message || e), true);
    }
  };

  const doSystemCheck = async () => {
    toast('正在检测本机环境…');
    setChecks(await api().tools.systemCheck());
  };
  const clean = async (kinds: string[]) => {
    if (!window.confirm('确定清理：' + kinds.join('、') + ' ？')) return;
    toast('清理中…');
    const r = await api().tools.clean(selected!, kinds);
    toast('已清理 ' + r.length + ' 个目录');
  };

  const startTunnel = async () => {
    try {
      await api().tunnel.start(tunnelForm);
      setTunnels(await api().tunnel.list());
      toast('隧道已启动');
    } catch (e: any) {
      toast('隧道启动失败: ' + (e.message || e), true);
    }
  };

  const projects = useMemo(() => [] as any[], [scan]);

  const bumpTree = () => setTreeVersion((v) => v + 1);
  const refreshTree = async () => {
    bumpTree();
    await refreshScan();
  };
  const openPrompt = (title: string, label: string, value: string, ok: string, onOk: (v: string) => void, placeholder?: string) =>
    setPrompt({ title, label, value, ok, onOk, placeholder });

  const copyItem = async (p: string) => {
    const r = await api().fs.copy(p);
    setClipName(r.name);
    toast('已复制：' + r.name);
  };
  const pasteInto = async (dest: string) => {
    try {
      const t = await api().fs.paste(dest);
      toast('已粘贴到：' + t);
      bumpTree();
      refreshScan();
    } catch (e: any) {
      toast('粘贴失败：' + (e.message || e), true);
    }
  };
  const moveInto = async (dest: string) => {
    if (!(await authorize('移动文件/目录'))) return;
    try {
      const t = await api().fs.pasteMove(dest);
      setClipName(null);
      toast('已移动到：' + t);
      bumpTree();
      refreshScan();
    } catch (e: any) {
      toast('移动失败：' + (e.message || e), true);
    }
  };
  const deleteItem = async (p: string, permanent = false) => {
    if (!(await authorize(permanent ? '彻底删除（不可恢复）' : '删除到废纸篓'))) return;
    try {
      if (permanent) await api().fs.deletePermanent(p);
      else await api().fs.delete(p);
      toast(permanent ? '已彻底删除' : '已移入废纸篓');
      if (selected === p) setDetail(null);
      bumpTree();
      refreshScan();
    } catch (e: any) {
      toast('删除失败：' + (e.message || e), true);
    }
  };
  const renameItem = (p: string, isDir: boolean) => {
    const old = p.replace(/^.*\//, '');
    openPrompt('重命名', '新名称', old, '重命名', async (v) => {
      if (!v || v === old) return;
      try {
        await api().fs.rename(p, v);
        toast('已重命名');
        bumpTree();
        refreshScan();
      } catch (e: any) {
        toast('重命名失败：' + (e.message || e), true);
      }
    });
  };
  const newFolder = (parent: string) => {
    openPrompt('新建文件夹', '文件夹名', '新建文件夹', '创建', async (v) => {
      if (!v) return;
      try {
        await api().fs.newFolder(parent, v);
        toast('已创建：' + v);
        bumpTree();
      } catch (e: any) {
        toast('创建失败：' + (e.message || e), true);
      }
    });
  };
  const openClone = (dest: string) => {
    setCloneForm((f) => ({ ...f, dest: dest || roots[0] || '' }));
    setCloneOpen(true);
  };
  const doClone = async () => {
    try {
      const r = await api().fs.clone(cloneForm);
      toast('开始拉取：' + r.url);
      setCloneOpen(false);
      setLogTarget(r.id);
      setTab('logs');
      bumpTree();
    } catch (e: any) {
      toast('拉取失败：' + (e.message || e), true);
    }
  };

  const editorMenu = (p: string): MenuItem[] =>
    editors.length
      ? [{ sep: true } as MenuItem, ...editors.map((ed: any) => ({ label: `在 ${ed.name} 中打开`, onClick: () => api().tools.openEditor(p, ed.id) }))]
      : [];

  const onCtx = (e: any, target: any) => {
    e.preventDefault();
    e.stopPropagation();
    const p = target.path as string;
    const isRoot = !!target.isRoot;
    const isDir = !!target.isDir;
    const items: MenuItem[] = [];
    if (isRoot) {
      items.push({ label: '刷新文件目录', onClick: refreshTree });
      items.push({ label: '从远程拉取工程…', onClick: () => openClone(p) });
      items.push({ label: '新建文件夹…', onClick: () => newFolder(p) });
      items.push({ label: '复制', onClick: () => copyItem(p) });
      items.push({ label: '在 Finder 显示', onClick: () => api().fs.reveal(p) });
      items.push({ label: '在终端打开', onClick: () => api().tools.openTerminal(p) });
      items.push({ label: '重命名…', onClick: () => renameItem(p, true) });
      items.push({ sep: true });
      items.push({ label: '删除（移入废纸篓）', danger: true, onClick: () => deleteItem(p) });
      items.push({ label: '彻底删除（不可恢复）', danger: true, onClick: () => deleteItem(p, true) });
      items.push({ sep: true });
      items.push({ label: '移除此工作区', onClick: () => removeRoot(p) });
    } else if (isDir) {
      if (projectMap[p]) items.push({ label: '打开为工程', onClick: () => selectProject(p) });
      if (projectMap[p]) items.push({ label: '打开工作台', onClick: async () => { await selectProject(p); setTab('terminal'); } });
      if (projectMap[p]) items.push({ label: '切换/管理分支…', onClick: () => setBranchModal(p) });
      items.push({ label: '刷新目录', onClick: refreshTree });
      items.push({ label: '从远程拉取工程…', onClick: () => openClone(p) });
      items.push({ label: '新建文件夹…', onClick: () => newFolder(p) });
      items.push({ label: '复制', onClick: () => copyItem(p) });
      items.push({ label: '粘贴到此目录', disabled: !clipName, onClick: () => pasteInto(p) });
      items.push({ label: '移动到此目录', disabled: !clipName, onClick: () => moveInto(p) });
      items.push({ sep: true });
      items.push({ label: '在 Finder 显示', onClick: () => api().fs.reveal(p) });
      items.push({ label: '在终端打开', onClick: () => api().tools.openTerminal(p) });
      items.push({ label: '重命名…', onClick: () => renameItem(p, true) });
      items.push({ sep: true });
      items.push({ label: '删除（移入废纸篓）', danger: true, onClick: () => deleteItem(p) });
      items.push({ label: '彻底删除（不可恢复）', danger: true, onClick: () => deleteItem(p, true) });
    } else {
      items.push({ label: '复制', onClick: () => copyItem(p) });
      items.push({ label: '粘贴到此目录', disabled: !clipName, onClick: () => pasteInto(p.replace(/\/[^/]*$/, '')) });
      items.push({ label: '在 Finder 显示', onClick: () => api().fs.reveal(p) });
      items.push({ label: '重命名…', onClick: () => renameItem(p, false) });
      items.push({ sep: true });
      items.push({ label: '删除（移入废纸篓）', danger: true, onClick: () => deleteItem(p) });
      items.push({ label: '彻底删除（不可恢复）', danger: true, onClick: () => deleteItem(p, true) });
    }
    items.push(...editorMenu(p));
    setCtx({ x: e.clientX, y: e.clientY, items });
  };

  const projectNameOf = (dir: string) => {
    for (const g of scan) for (const p of g.projects) if (p.id === dir) return p.name;
    return dir.replace(/^.*\//, '');
  };

  const activeProcs = procs.filter((p) => p.project === selected);
  const procByKey = (key: string) => procs.find((p) => p.project === selected && p.service === key);
  const beBuildRunning = procs.some((p) => p.project === selected && p.service === 'be-build' && p.status === 'running');
  const beCleanRunning = procs.some((p) => p.project === selected && p.service === 'be-clean' && p.status === 'running');

  return (
    <div className="app">
      <aside className="sidebar" style={{ width: sidebarWidth, minWidth: sidebarWidth, maxWidth: sidebarWidth }}>
        <div className="sidebar-head">
          <span>🛰 Cockpit · 座舱</span>
          <div className="spacer" />
          <button
            className={'btn small' + (mainView === 'conductor' ? ' primary' : '')}
            onClick={() => setMainView('conductor')}
            title="多主 Agent 工作台：多个主 Agent 并行会话，派发与调度子 Agent"
          >总控台</button>
          <button
            className={'btn small' + (mainView === 'plugins' ? ' primary' : '')}
            onClick={() => setMainView('plugins')}
            title="插件中心：定时任务、免费模型羊毛等可插拔扩展"
          >插件</button>
          <button
            className={'btn small' + (mainView === 'skills' ? ' primary' : '')}
            onClick={() => setMainView('skills')}
            title="Skills 中心：核心与当前主 Agent 私有 skills"
          >Skills</button>
          <button className="btn small" onClick={addRoot}>+ 工作区</button>
        </div>
        <div className="sidebar-body"
          onContextMenu={(e) => {
            e.preventDefault();
            setCtx({
              x: e.clientX,
              y: e.clientY,
              items: [
                { label: '刷新文件目录', onClick: refreshTree },
                { sep: true },
                { label: '添加工作区…', onClick: addRoot },
                { label: '从远程拉取工程…', onClick: () => openClone(roots[0] || '') },
              ],
            });
          }}
        >
          <FileTree
            roots={roots}
            projectMap={projectMap}
            branches={branches}
            selected={selected}
            version={treeVersion}
            onSelect={selectProject}
            onOpenFile={openFile}
            onSwitchBranch={(dir: string) => setBranchModal(dir)}
            onRefresh={refreshTree}
            onContextMenu={onCtx}
          />
          {clipName && <div className="muted" style={{ padding: '6px 10px' }}>剪贴板：{clipName}</div>}
        </div>
      </aside>

      <Splitter onResize={(x) => setSidebarWidth(Math.min(Math.max(x, 200), 720))} onReset={() => setSidebarWidth(280)} />

      <main className="main">
        <div className="topbar">
          <div style={{ overflow: 'hidden', minWidth: 0 }}>
            <div className="title">{mainView === 'conductor' ? '总控台 · 主 Agent 工作台' : mainView === 'plugins' ? '插件中心' : mainView === 'skills' ? 'Skills 中心' : (detail?.name || 'Cockpit')}</div>
            <div className="path">{mainView === 'conductor' ? '多主 Agent 并行会话：派发、调度、回调、总结' : mainView === 'plugins' ? '可插拔扩展 · 定时任务 / 免费模型羊毛' : mainView === 'skills' ? '核心与主 Agent 私有 skills · SKILL.md 注入提示词' : (detail?.dir || '选择一个工程开始')}</div>
          </div>
          <div className="spacer" />
          {detail && (
            <>
              <span className="pill">{detail.type}</span>
              {selected && (
                <button className="btn small branch-btn" title="切换 / 管理分支" onClick={() => setBranchModal(selected)}>
                  ⎇ {branches[selected] || '分支'}
                </button>
              )}
              {detail.nodeVersion && <span className="pill">node {detail.nodeVersion}</span>}
              <button className="btn" onClick={() => api().tools.openFinder(detail.dir)}>Finder</button>
              <OpenTargetsButton
                label="终端"
                targets={openTargets}
                onPick={(p) => api().tools.openTerminal(p)}
                title="在外部终端打开（全栈/工作区可选具体根目录）"
              />
              <EditorOpenButtons editors={editors} targets={openTargets} />
            </>
          )}
        </div>

        {mainView === 'project' && (detail || fileTabs.length > 0) && (
          <div className="tabs">
            {detail && [['terminal', '工作'], ['overview', '服务'], ['scripts', '脚本'], ['frontend', '前端配置'], ['backend', '后端配置'], ['logs', '日志'], ['tools', '工具'], ['tunnels', '隧道'], ['system', '系统自检']].map(([k, label]) => (
              <div key={k} className={'tab' + (tab === k ? ' active' : '')} onClick={() => setTab(k)}>{label}</div>
            ))}
            {fileTabs.map((f) => (
              <div
                key={f.path}
                className={'tab file-tab' + (tab === 'file:' + f.path ? ' active' : '')}
                onClick={() => setTab('file:' + f.path)}
                title={f.path}
              >
                <span className="file-tab-name">{f.name}</span>
                <span
                  className="file-tab-x"
                  title="关闭"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeFile(f.path);
                  }}
                >
                  ×
                </span>
              </div>
            ))}
            <div className="spacer" />
            <button className="btn small tabs-refresh" disabled={tabRefreshing} onClick={refreshCurrentTab}>
              {tabRefreshing ? '刷新中…' : '刷新'}
            </button>
          </div>
        )}

        <div className={'content' + (mainView === 'project' && tab === 'terminal' ? ' term-mode' : '') + (mainView === 'project' && tab.startsWith('file:') ? ' file-mode' : '') + (mainView === 'project' && tab === 'logs' ? ' logs-mode' : '') + (mainView === 'conductor' ? ' orch-mode' : '') + (mainView === 'plugins' ? ' plugins-mode' : '') + (mainView === 'skills' ? ' skills-mode' : '')}>
          {mainView === 'conductor' && (
            <Suspense fallback={<div className="muted" style={{ padding: 16 }}>加载总控台…</div>}>
              <OrchestratorConsole toast={toast} selected={selected} onResume={resumeSessions} />
            </Suspense>
          )}

          {mainView === 'plugins' && (
            <Suspense fallback={<div className="muted" style={{ padding: 16 }}>加载插件中心…</div>}>
              <PluginCenter toast={toast} />
            </Suspense>
          )}

          {mainView === 'skills' && (
            <Suspense fallback={<div className="muted" style={{ padding: 16 }}>加载 Skills 中心…</div>}>
              <SkillsCenter toast={toast} conductorId={conductorId} />
            </Suspense>
          )}

          {mainView === 'project' && !detail && !tab.startsWith('file:') && <div className="empty">从左侧选择一个工程</div>}

          {mainView === 'project' && tab.startsWith('file:') && (
            <Suspense fallback={<div className="muted" style={{ padding: 16 }}>加载文件…</div>}>
              <FileViewer path={tab.slice(5)} reloadToken={reloadToken} />
            </Suspense>
          )}

          {mainView === 'project' && detail && tab === 'overview' && (
            <>
              <div className="card">
                <h3>服务</h3>
                <div style={{ marginBottom: 10, display: 'flex', gap: 8 }}>
                  <button className="btn primary" onClick={startAll}>一键启动全套</button>
                  {detail.backendDir && (
                    <>
                      <button className="btn" disabled={beBuildBusy || beBuildRunning || beCleanRunning} onClick={buildAndRestartBackend} title="编译后端（mvn install）成功后自动重启后端">
                        {beBuildBusy || beBuildRunning ? '编译中…' : '后端·编译并重启'}
                      </button>
                      <button className="btn" disabled={beCleanBusy || beCleanRunning || beBuildRunning} onClick={cleanBackend} title="清理后端编译产物（mvn clean）。若后端正在运行会先停止">
                        {beCleanBusy || beCleanRunning ? '清理中…' : '后端·Clean'}
                      </button>
                    </>
                  )}
                  <button className="btn" onClick={stopAll}>停止全部</button>
                  <button className="btn" onClick={refreshProcs}>刷新状态</button>
                </div>
                {detail.services.map((svc: any) => {
                  const st = procByKey(svc.key);
                  const running = st?.status === 'running';
                  const port = running && st?.port ? st.port : (ports[svc.key] ?? svc.port);
                  return (
                    <div className="row" key={svc.key}>
                      <span className={'dot ' + (running ? 'run' : st?.status === 'stopping' ? 'err' : 'stop')} />
                      <div className="name">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span>{svc.name}</span>
                          {svc.port || ports[svc.key] ? (
                            <input
                              className="port-input"
                              type="number"
                              min={1}
                              max={65535}
                              disabled={running}
                              value={port ?? ''}
                              onChange={(e) => {
                                const n = parseInt(e.target.value, 10);
                                if (Number.isFinite(n)) setPorts({ ...ports, [svc.key]: n });
                                else setPorts({ ...ports, [svc.key]: 0 as any });
                              }}
                              onBlur={(e) => savePort(svc.key, e.target.value)}
                            />
                          ) : null}
                        </div>
                        <div className="muted mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 620 }}>{svc.command}</div>
                      </div>
                      {running ? (
                        <>
                          <span className="muted">pid {st.pid}</span>
                          <button className="btn small" onClick={() => restartService(st.id, svc.name)}>重启</button>
                          <button className="btn small danger" onClick={() => stopService(st.id, svc.name)}>停止</button>
                        </>
                      ) : (
                        <button className="btn small primary" onClick={() => startService(svc)}>启动</button>
                      )}
                      {port ? (
                        <PortBadge
                          port={Number(port)}
                          tick={portTick}
                          toast={toast}
                          onFreed={() => { refreshProcs(); setPortTick((n) => n + 1); }}
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>
              <div className="card">
                <h3>工程信息</h3>
                <div className="row"><span className="muted" style={{ width: 90 }}>类型</span><span>{detail.type}</span></div>
                <div className="row">
                  <span className="muted" style={{ width: 90 }}>当前分支</span>
                  <span className="mono">{selected ? (branches[selected] || '—') : '—'}</span>
                  <div className="spacer" />
                  {selected && <button className="btn small" onClick={() => setBranchModal(selected)}>切换/管理分支…</button>}
                  {selected && <button className="btn small primary" onClick={() => setTab('terminal')}>打开工作台</button>}
                </div>
                <div className="row"><span className="muted" style={{ width: 90 }}>前端目录</span><span className="mono">{detail.frontendDir || '—'}</span></div>
                <div className="row"><span className="muted" style={{ width: 90 }}>后端目录</span><span className="mono">{detail.backendDir || '—'}</span></div>
                <div className="row"><span className="muted" style={{ width: 90 }}>Node 版本</span><span>{detail.nodeVersion || '未指定（用系统默认）'}</span></div>
                <div className="row"><span className="muted" style={{ width: 90 }}>包管理器</span><span>{detail.packageManager}</span></div>
              </div>
            </>
          )}

          {/* 终端组件常驻挂载（仅在「工作」页签可见），切换页签/工程都不销毁，
              以保留每个会话的完整 scrollback、滚动位置与终端状态 */}
          {detail && (
            <div className={'term-keep' + (mainView === 'project' && tab === 'terminal' ? '' : ' hidden')}>
              <Suspense fallback={<div className="muted" style={{ padding: 16 }}>加载终端…</div>}>
                <TerminalPanel
                  project={detail.dir}
                  projectName={detail.name}
                  toast={toast}
                  queue={launchQueue}
                />
              </Suspense>
            </div>
          )}

          {mainView === 'project' && detail && tab === 'frontend' && (
            <div className="card">
              <h3>前端环境配置（local.mjs / env.local.mjs）</h3>
              {!feConfig?.available && <div className="muted">未找到 {detail.frontendDir}/config/local.mjs</div>}
              {feConfig?.available && (
                <>
                  <label className="field">
                    <span>server_env（写入 env.local.mjs）</span>
                    <select value={feServerEnv} onChange={(e) => saveFeServerEnv(e.target.value)}>
                      {feConfig.envs.map((env: any) => (
                        <option key={env.key} value={env.key}>{env.key} — {env.url || ''}</option>
                      ))}
                    </select>
                  </label>
                  <div style={{ display: 'flex', gap: 8, margin: '4px 0 10px' }}>
                    <button className="btn primary" onClick={() => setEnvFormOpen(true)}>＋ 新建环境</button>
                  </div>
                  <table>
                    <thead><tr><th>环境</th><th>url</th><th>openapiUrl</th><th>mock</th><th>needLogin</th><th>操作</th></tr></thead>
                    <tbody>
                      {feConfig.envs.map((env: any) => (
                        <tr key={env.key} style={env.key === feServerEnv ? { background: 'var(--bg3)' } : undefined}>
                          <td>{env.key}</td>
                          <td><input style={{ width: 220 }} defaultValue={env.url || ''} onBlur={(e) => e.target.value !== env.url && saveFeField(env.key, 'url', e.target.value)} /></td>
                          <td><input style={{ width: 220 }} defaultValue={env.openapiUrl || ''} onBlur={(e) => e.target.value !== env.openapiUrl && saveFeField(env.key, 'openapiUrl', e.target.value)} /></td>
                          <td>{String(env.mock)}</td>
                          <td>{String(env.needLogin)}</td>
                          <td><button className="btn small danger" onClick={() => delEnv(env.key)}>删除</button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="muted" style={{ marginTop: 8 }}>提示：修改字段会写回 local.mjs（首次修改保留 .devdeck.bak 备份）。</div>
                </>
              )}
            </div>
          )}

          {mainView === 'project' && detail && tab === 'backend' && (
            <div className="card">
              <h3>后端环境配置（application-*.yml）</h3>
              {!beProfiles.length && <div className="muted">未发现 application-*.yml（后端目录：{detail.backendDir || '—'}）</div>}
              {beProfiles.length > 0 && (
                <>
                  <label className="field" style={{ maxWidth: 320 }}>
                    <span>Profile 文件</span>
                    <select value={beFile} onChange={(e) => loadBeProfile(detail.backendDir, e.target.value)}>
                      {beProfiles.map((p: any) => <option key={p.file} value={p.file}>{p.file}</option>)}
                    </select>
                  </label>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                    <button className="btn primary" onClick={addProfile}>＋ 新建 Profile</button>
                    <button className="btn danger" onClick={delProfile}>删除当前 Profile</button>
                  </div>
                  <div className="grid2">
                    {[
                      ['spring.datasource.url', '数据库 URL'],
                      ['spring.datasource.username', '数据库用户名'],
                      ['spring.datasource.password', '数据库密码'],
                      ['spring.data.redis.host', 'Redis Host'],
                      ['spring.data.redis.port', 'Redis Port'],
                      ['spring.data.redis.password', 'Redis 密码'],
                      ['server.port', '服务端口'],
                      ['auth.enabled', 'auth.enabled'],
                    ].map(([key, label]) => (
                      <label className="field" key={key}>
                        <span>{label}</span>
                        <input
                          value={beVals[key] ?? ''}
                          disabled={beLoading}
                          placeholder={beLoading ? '读取中…' : ''}
                          onChange={(e) => setBeVals((v) => ({ ...v, [key]: e.target.value }))}
                          onBlur={(e) => {
                            if ((beLoadedRef.current[key] ?? '') !== e.target.value) saveBeField(key, e.target.value);
                          }}
                        />
                      </label>
                    ))}
                  </div>
                  <div className="muted">启动「后端·运行 / 迁移 / 编译并重启」时会用这些值作为环境变量注入；切换 Profile 会即时生效。</div>
                </>
              )}
            </div>
          )}

          {mainView === 'project' && detail && tab === 'logs' && (
            <div className="logs-panel">
              <div className="logs-panel-toolbar">
                {procs.filter((p) => p.project === selected).map((p) => (
                  <button key={p.id} className={'btn small' + (logTarget === p.id ? ' primary' : '')} onClick={() => setLogTarget(p.id)}>
                    {p.name} {p.status === 'running' ? '●' : '○'}
                  </button>
                ))}
                {procs.filter((p) => p.project === selected).length === 0 && <span className="muted">暂无运行中的服务，去「服务」启动。</span>}
              </div>
              <div
                className="logbox"
                ref={logBoxRef}
                onScroll={() => {
                  const el = logBoxRef.current;
                  if (!el) return;
                  logStickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                }}
              >
                {(logTarget ? logs[logTarget] || [] : []).map((l, i) => (
                  <div key={i} className={/error|exception|failed/i.test(l) ? 'err' : /warn/i.test(l) ? 'warn' : ''}>{l}</div>
                ))}
              </div>
            </div>
          )}

          {mainView === 'project' && detail && tab === 'tools' && (
            <>
              <div className="card">
                <h3>清理构建缓存</h3>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn" onClick={() => clean(['node_modules'])}>清理 node_modules</button>
                  <button className="btn" onClick={() => clean(['target'])}>清理 target</button>
                  <button className="btn" onClick={() => clean(['dist'])}>清理 dist</button>
                </div>
              </div>
              <div className="card">
                <h3>操作密码（删除/移动授权）</h3>
                <div className="muted" style={{ marginBottom: 8 }}>
                  当前状态：{authHas ? '已设置密码（破坏性操作需输入密码）' : '未设置（首次执行时会要求设置）'}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn" onClick={() => setAuthReq({ mode: 'set', reason: '设置/修改操作密码' })}>
                    {authHas ? '修改操作密码' : '设置操作密码'}
                  </button>
                  {authHas && (
                    <button className="btn danger" onClick={async () => { await api().auth.clear(); setAuthHas(false); toast('已清除操作密码'); }}>
                      清除操作密码
                    </button>
                  )}
                </div>
              </div>
              <div className="card">
                <h3>局域网地址</h3>
                {lanIPs.map((x) => <div key={x.ip} className="mono">{x.iface}: {x.ip}</div>)}
              </div>
            </>
          )}

          {mainView === 'project' && detail && tab === 'scripts' && (
            <ScriptsPanel
              projectDir={selected || detail.dir}
              reloadToken={reloadToken}
              toast={toast}
              onRun={runScript}
            />
          )}

          {mainView === 'project' && detail && tab === 'tunnels' && (
            <>
              <div className="card">
                <h3>新建 SSH 隧道</h3>
                <div className="grid2">
                  {[
                    ['name', '名称'], ['sshHost', '跳板机 Host'], ['sshPort', '跳板机 Port'], ['sshUser', '跳板机用户'],
                    ['sshPassword', '跳板机密码'], ['localPort', '本地端口'], ['remoteHost', '目标 Host'], ['remotePort', '目标 Port'],
                  ].map(([k, label]) => (
                    <label className="field" key={k}>
                      <span>{label}</span>
                      <input type={k.toLowerCase().includes('password') ? 'password' : 'text'} value={tunnelForm[k]} onChange={(e) => setTunnelForm({ ...tunnelForm, [k]: e.target.value })} />
                    </label>
                  ))}
                </div>
                <button className="btn primary" onClick={startTunnel}>启动隧道</button>
              </div>
              <div className="card">
                <h3>隧道列表</h3>
                {tunnels.length === 0 && <div className="muted">暂无</div>}
                {tunnels.map((t) => (
                  <div className="row" key={t.id}>
                    <span className={'dot ' + (t.status === 'running' ? 'run' : 'stop')} />
                    <div className="name">{t.name} <span className="muted mono">{t.cfg.localPort} → {t.cfg.remoteHost}:{t.cfg.remotePort}</span></div>
                    {t.status === 'running' ? (
                      <button className="btn small danger" onClick={async () => { await api().tunnel.stop(t.id); setTunnels(await api().tunnel.list()); }}>停止</button>
                    ) : (
                      <button className="btn small primary" onClick={async () => { await api().tunnel.start(t.cfg); setTunnels(await api().tunnel.list()); }}>启动</button>
                    )}
                    <button className="btn small" title="删除该隧道配置" onClick={async () => { await api().tunnel.remove(t.id); setTunnels(await api().tunnel.list()); }}>删除</button>
                  </div>
                ))}
              </div>
            </>
          )}

          {mainView === 'project' && tab === 'system' && (
            <div className="card">
              <h3>本机环境自检</h3>
              <button className="btn primary" onClick={doSystemCheck}>开始检测</button>
              {checks && (
                <table style={{ marginTop: 10 }}>
                  <thead><tr><th>组件</th><th>状态</th><th>版本</th></tr></thead>
                  <tbody>
                    {Object.entries(checks).map(([k, v]: any) => (
                      <tr key={k}><td>{k}</td><td><span className={'pill ' + (v.ok ? 'ok' : 'bad')}>{v.ok ? 'OK' : '缺失'}</span></td><td className="mono">{v.version}</td></tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      </main>

      <div className="toast-wrap">
        {toasts.map((t) => <div key={t.id} className={'toast' + (t.err ? ' err' : '')}>{t.msg}</div>)}
      </div>

      {ctx && <ContextMenu x={ctx.x} y={ctx.y} items={ctx.items} onClose={() => setCtx(null)} />}
      {prompt && <PromptModal d={prompt} onClose={() => setPrompt(null)} />}
      {cloneOpen && <CloneModal form={cloneForm} roots={roots} onDone={doClone} onClose={() => setCloneOpen(false)} />}
      {authReq && <PasswordModal mode={authReq.mode} reason={authReq.reason} onDone={finishAuth} />}
      {envFormOpen && <EnvFormModal onDone={addEnv} onClose={() => setEnvFormOpen(false)} />}
      {branchModal && (
        <BranchModal
          dir={branchModal}
          projectName={projectNameOf(branchModal)}
          toast={toast}
          onClose={() => setBranchModal(null)}
          onChanged={(b) => {
            setBranches((prev) => ({ ...prev, [branchModal]: b }));
            refreshBranches();
            if (selected === branchModal) api().project.detail(branchModal).then(setDetail);
          }}
        />
      )}
    </div>
  );
}

function PromptModal({ d, onClose }: { d: any; onClose: () => void }) {
  const [v, setV] = useState(d.value);
  const submit = () => {
    d.onOk(String(v).trim());
    onClose();
  };
  return (
    <Modal
      title={d.title}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" onClick={submit}>{d.ok || '确定'}</button>
        </>
      }
    >
      <label className="field">
        <span>{d.label}</span>
        <input autoFocus value={v} placeholder={d.placeholder} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
      </label>
    </Modal>
  );
}

function CloneModal({ form, roots, onDone, onClose }: { form: any; roots: string[]; onDone: (f: any) => void; onClose: () => void }) {
  const [f, setF] = useState(form);
  const submit = () => onDone(f);
  return (
    <Modal
      title="从远程拉取工程"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={!f.url || !f.dest} onClick={submit}>拉取</button>
        </>
      }
    >
      <label className="field">
        <span>git 地址（可只输入 org/repo，用下方前缀补全）</span>
        <input autoFocus value={f.url} placeholder="http://git.local.com:3000/AirEdgeSoft/airedge.git 或 AirEdgeSoft/airedge.git" onChange={(e) => setF({ ...f, url: e.target.value })} />
      </label>
      <label className="field">
        <span>仓库前缀（可选）</span>
        <input value={f.base} onChange={(e) => setF({ ...f, base: e.target.value })} />
      </label>
      <label className="field">
        <span>目标目录（须在工作区内）</span>
        <input value={f.dest} list="devdeck-roots" onChange={(e) => setF({ ...f, dest: e.target.value })} />
        <datalist id="devdeck-roots">
          {roots.map((r) => <option key={r} value={r} />)}
        </datalist>
      </label>
      <label className="field">
        <span>文件夹名（可选，默认取仓库名）</span>
        <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      </label>
    </Modal>
  );
}

function PasswordModal({ mode, reason, onDone }: { mode: 'verify' | 'set'; reason: string; onDone: (ok: boolean) => void }) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [err, setErr] = useState('');
  const submit = async () => {
    if (mode === 'verify') {
      const ok = await api().auth.verify(pw);
      if (!ok) {
        setErr('密码错误');
        return;
      }
      onDone(true);
    } else {
      if (!pw) {
        setErr('密码不能为空');
        return;
      }
      if (pw !== pw2) {
        setErr('两次输入不一致');
        return;
      }
      await api().auth.set(pw);
      onDone(true);
    }
  };
  return (
    <Modal
      title={mode === 'verify' ? '操作授权' : '设置操作密码'}
      onClose={() => onDone(false)}
      footer={
        <>
          <button className="btn" onClick={() => onDone(false)}>取消</button>
          <button className="btn primary" onClick={submit}>{mode === 'verify' ? '授权执行' : '保存并执行'}</button>
        </>
      }
    >
      <div className="muted" style={{ marginBottom: 10 }}>
        即将执行：{reason}。{mode === 'verify' ? '请输入操作密码以授权。' : '首次使用，请设置操作密码（用于删除/移动等操作的确认）。'}
      </div>
      <label className="field">
        <span>操作密码</span>
        <input autoFocus type="password" value={pw} onChange={(e) => { setPw(e.target.value); setErr(''); }} onKeyDown={(e) => e.key === 'Enter' && submit()} />
      </label>
      {mode === 'set' && (
        <label className="field">
          <span>确认密码</span>
          <input type="password" value={pw2} onChange={(e) => { setPw2(e.target.value); setErr(''); }} onKeyDown={(e) => e.key === 'Enter' && submit()} />
        </label>
      )}
      {err && <div style={{ color: 'var(--red)', fontSize: 12 }}>{err}</div>}
    </Modal>
  );
}

function EnvFormModal({ onDone, onClose }: { onDone: (env: any) => void; onClose: () => void }) {
  const [f, setF] = useState({ key: '', url: '', openapiUrl: '', clientId: 'ae2-1', mock: false, needLogin: false });
  return (
    <Modal
      title="新建前端环境"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={!f.key} onClick={() => onDone(f)}>创建</button>
        </>
      }
    >
      <label className="field">
        <span>环境名 key（如 test38）</span>
        <input autoFocus value={f.key} onChange={(e) => setF({ ...f, key: e.target.value })} />
      </label>
      <label className="field">
        <span>url</span>
        <input value={f.url} placeholder="http://127.0.0.1:8088" onChange={(e) => setF({ ...f, url: e.target.value })} />
      </label>
      <label className="field">
        <span>openapiUrl</span>
        <input value={f.openapiUrl} placeholder="http://127.0.0.1:8088/plm" onChange={(e) => setF({ ...f, openapiUrl: e.target.value })} />
      </label>
      <label className="field">
        <span>clientId</span>
        <input value={f.clientId} onChange={(e) => setF({ ...f, clientId: e.target.value })} />
      </label>
      <div style={{ display: 'flex', gap: 20, marginTop: 4 }}>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
          <input style={{ width: 'auto' }} type="checkbox" checked={f.mock} onChange={(e) => setF({ ...f, mock: e.target.checked })} /> mock
        </label>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
          <input style={{ width: 'auto' }} type="checkbox" checked={f.needLogin} onChange={(e) => setF({ ...f, needLogin: e.target.checked })} /> needLogin
        </label>
      </div>
    </Modal>
  );
}

function PortBadge({
  port,
  tick,
  toast,
  onFreed,
}: {
  port: number;
  tick?: number;
  toast?: (msg: string, err?: boolean) => void;
  onFreed?: () => void;
}) {
  const [state, setState] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    const check = async () => {
      const r = await api().tools.port(port);
      if (alive) setState(r);
    };
    check();
    const t = setInterval(check, 5000);
    return () => { alive = false; clearInterval(t); };
  }, [port, tick]);
  const free = async () => {
    if (!state?.inUse || busy) return;
    const holders = Array.isArray(state.holders) && state.holders.length
      ? state.holders.map((h: any) => `${h.process || '?'} pid ${h.pid}`).join('、')
      : (state.process && state.pid ? `${state.process} pid ${state.pid}` : '未知进程');
    if (!window.confirm(`释放端口 ${port}？\n将结束：${holders}`)) return;
    setBusy(true);
    try {
      const r = await api().tools.freePort(port);
      const next = await api().tools.port(port);
      setState(next);
      if (r?.ok) {
        toast?.(`已释放 :${port}` + (r.killed?.length ? `（结束 ${r.killed.map((h: any) => h.pid).join(', ')}）` : ''));
        onFreed?.();
      } else {
        toast?.(`端口 ${port} 仍被占用` + (r?.remaining?.[0] ? `：${r.remaining[0].process} pid ${r.remaining[0].pid}` : ''), true);
      }
    } catch (e: any) {
      toast?.('释放失败：' + (e?.message || e), true);
    } finally {
      setBusy(false);
    }
  };
  if (!state) return null;
  return (
    <>
      <span className={'pill ' + (state.inUse ? 'ok' : 'bad')}>
        {state.inUse ? `:${port} 占用中` : `:${port} 空闲`}
      </span>
      {state.inUse && (
        <button className="btn small danger" disabled={busy} onClick={free} title="结束占用该端口的残留进程">
          {busy ? '释放中…' : '释放'}
        </button>
      )}
    </>
  );
}
