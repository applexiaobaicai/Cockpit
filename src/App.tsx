import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import FileTree from './components/FileTree';
import ContextMenu, { MenuItem } from './components/ContextMenu';
import { PromptModal, CloneModal, PasswordModal, EnvFormModal } from './components/AppModals';
import ProjectTabContent from './components/ProjectTabContent';
import BranchModal from './components/BranchModal';
import Splitter from './components/Splitter';
import EditorOpenButtons from './components/EditorOpenButtons';
import OpenTargetsButton from './components/OpenTargetsButton';
import { failToast } from './utils/toast';

const FileViewer = lazy(() => import('./components/FileViewer'));
const OrchestratorConsole = lazy(() => import('./components/OrchestratorConsole'));
const PluginCenter = lazy(() => import('./components/PluginCenter'));
const SkillsCenter = lazy(() => import('./components/SkillsCenter'));

const api = () => window.devdeck;

interface Toast { id: number; msg: string; err?: boolean; }

type TabId = 'overview' | 'scripts' | 'frontend' | 'backend' | 'logs' | 'tools' | 'tunnels' | 'system';
const PROJECT_TABS: { id: TabId; label: string }[] = [
  { id: 'overview', label: '服务' }, { id: 'scripts', label: '脚本' }, { id: 'frontend', label: '前端配置' },
  { id: 'backend', label: '后端配置' }, { id: 'logs', label: '日志' }, { id: 'tools', label: '工具' },
  { id: 'tunnels', label: '隧道' }, { id: 'system', label: '系统自检' },
];

export default function App() {
  const [roots, setRoots] = useState<string[]>([]);
  const [scan, setScan] = useState<any[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [agg, setAgg] = useState<any>(null);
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
    const t = setInterval(refreshBranches, 30000);
    return () => clearInterval(t);
  }, [refreshBranches]);
  // 分支状态最长滞后 30s，窗口重新聚焦时补刷一次（与下面文件目录的聚焦刷新同理）
  useEffect(() => {
    const onFocus = () => refreshBranches();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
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
    setAgg(null);
    setMainView('project');
    setTab('overview');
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
      if (seq === beSeqRef.current) failToast(toast, '读取后端配置', e);
    } finally {
      if (seq === beSeqRef.current) setBeLoading(false);
    }
  };

  // 左树点任意目录：自身就是工程（含二层清单型项目）时走原 selectProject（ManifestPanel 不回归），
  // 否则在右侧展示「该目录 + 子树」的清单聚合视图（含空态）。
  const selectDir = async (dir: string) => {
    if (projectMap[dir]) return selectProject(dir);
    const seq = ++selectSeqRef.current;
    setSelected(dir);
    setMainView('project');
    setTab('overview');
    setDetail(null);
    setAgg(null);
    setLogTarget(null);
    try {
      const r = await api().ws.probe(dir);
      if (seq !== selectSeqRef.current) return;
      setAgg(r);
    } catch (e: any) {
      if (seq !== selectSeqRef.current) return;
      setAgg({ dir, manifests: [], probes: [], scanned: 0, truncated: false, elapsedMs: 0, error: (e && e.message) || String(e) });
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
    if (tab === 'file:' + p) setTab(next.length ? 'file:' + next[next.length - 1].path : 'overview');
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
      failToast(toast, '启动', e);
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
      failToast(toast, '编译重启', e);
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
      failToast(toast, 'Clean ', e);
    } finally {
      setBeCleanBusy(false);
    }
  };
  const stopAll = async () => {
    const ids = procs.filter((p) => p.project === selected).map((p) => p.id);
    for (const id of ids) await api().proc.stop(id);
    toast('已请求停止全部服务');
  };

  const tabRefreshers: Record<TabId, () => Promise<void>> = {
    overview: async () => {
      await refreshProcs();
      if (selected) {
        const d = await api().project.detail(selected);
        setDetail(d);
        const st = await api().store.get();
        setPorts((st.ports && st.ports[selected]) || {});
      }
      setPortTick((n) => n + 1);
    },
    frontend: async () => {
      if (detail?.frontendDir) {
        const c = await api().fe.getConfig(detail.frontendDir);
        setFeConfig(c);
        setFeServerEnv(c?.serverEnv || '');
      }
    },
    backend: async () => {
      if (detail?.backendDir) {
        const ps = await api().be.profiles(detail.backendDir);
        setBeProfiles(ps.profiles || []);
        if (beFile) await loadBeProfile(detail.backendDir, beFile);
        else if (ps.profiles?.[0]) await loadBeProfile(detail.backendDir, ps.profiles[0].file);
      }
    },
    logs: async () => {
      await refreshProcs();
      if (logTarget) {
        const lines = await api().proc.logs(logTarget);
        setLogs((prev) => ({ ...prev, [logTarget]: Array.isArray(lines) ? lines : [] }));
      }
    },
    tools: async () => {
      setLanIPs(await api().tools.lanIPs());
      setAuthHas(await api().auth.has());
    },
    scripts: async () => {
      setReloadToken((n) => n + 1);
    },
    tunnels: async () => {
      setTunnels(await api().tunnel.list());
    },
    system: async () => {
      await doSystemCheck();
    },
  };

  const refreshCurrentTab = async () => {
    setTabRefreshing(true);
    try {
      if (tab.startsWith('file:')) {
        setReloadToken((n) => n + 1);
        toast('已刷新文件');
        return;
      }
      const fn = tabRefreshers[tab as TabId];
      if (fn) await fn();
      toast('已刷新');
    } catch (e: any) {
      failToast(toast, '刷新', e);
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
      failToast(toast, '新建', e);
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
      failToast(toast, '删除', e);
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
        failToast(toast, '创建', e);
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
      failToast(toast, '删除', e);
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
      failToast(toast, '粘贴', e);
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
      failToast(toast, '移动', e);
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
      failToast(toast, '删除', e);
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
        failToast(toast, '重命名', e);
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
        failToast(toast, '创建', e);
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
      failToast(toast, '拉取', e);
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
            title="工作台：多个工作并行会话，派发与调度任务"
          >总控台</button>
          <button
            className={'btn small' + (mainView === 'plugins' ? ' primary' : '')}
            onClick={() => setMainView('plugins')}
            title="插件中心：可插拔扩展（启用/停用插件、查看插件面板）"
          >插件</button>
          <button
            className={'btn small' + (mainView === 'skills' ? ' primary' : '')}
            onClick={() => setMainView('skills')}
            title="Skills 中心：核心与当前工作私有 skills"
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
            onSelect={selectDir}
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
            <div className="title">{mainView === 'conductor' ? '总控台 · 工作台' : mainView === 'plugins' ? '插件中心' : mainView === 'skills' ? 'Skills 中心' : (detail?.name || (agg ? (agg.dir || '').replace(/^.*\//, '') : 'Cockpit'))}</div>
            <div className="path">{mainView === 'conductor' ? '多个工作并行会话：派发、调度、回调、总结' : mainView === 'plugins' ? '可插拔扩展 · 启用/停用与面板' : mainView === 'skills' ? '核心与工作私有 skills · SKILL.md 注入提示词' : (detail?.dir || agg?.dir || '选择一个工程开始')}</div>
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
            {detail && PROJECT_TABS.map(({ id, label }) => (
              <div key={id} className={'tab' + (tab === id ? ' active' : '')} onClick={() => setTab(id)}>{label}</div>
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

        <div className={'content' + (mainView === 'project' && tab.startsWith('file:') ? ' file-mode' : '') + (mainView === 'project' && tab === 'logs' ? ' logs-mode' : '') + (mainView === 'conductor' ? ' orch-mode' : '') + (mainView === 'plugins' ? ' plugins-mode' : '') + (mainView === 'skills' ? ' skills-mode' : '')}>
          {mainView === 'conductor' && (
            <Suspense fallback={<div className="muted" style={{ padding: 16 }}>加载总控台…</div>}>
              <OrchestratorConsole toast={toast} selected={selected} />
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

          {mainView === 'project' && !detail && !agg && !tab.startsWith('file:') && <div className="empty">从左侧选择一个工程</div>}

          {mainView === 'project' && tab.startsWith('file:') && (
            <Suspense fallback={<div className="muted" style={{ padding: 16 }}>加载文件…</div>}>
              <FileViewer path={tab.slice(5)} reloadToken={reloadToken} />
            </Suspense>
          )}

          <ProjectTabContent
            mainView={mainView}
            tab={tab}
            detail={detail}
            agg={agg}
            selected={selected}
            toast={toast}
            procs={procs}
            logs={logs}
            logTarget={logTarget}
            feConfig={feConfig}
            feServerEnv={feServerEnv}
            beProfiles={beProfiles}
            beFile={beFile}
            beVals={beVals}
            beLoading={beLoading}
            branches={branches}
            checks={checks}
            tunnels={tunnels}
            tunnelForm={tunnelForm}
            lanIPs={lanIPs}
            authHas={authHas}
            ports={ports}
            reloadToken={reloadToken}
            portTick={portTick}
            beBuildBusy={beBuildBusy}
            beCleanBusy={beCleanBusy}
            beBuildRunning={beBuildRunning}
            beCleanRunning={beCleanRunning}
            logBoxRef={logBoxRef}
            logStickBottomRef={logStickBottomRef}
            beLoadedRef={beLoadedRef}
            setAuthHas={setAuthHas}
            setAuthReq={setAuthReq}
            setBeVals={setBeVals}
            setBranchModal={setBranchModal}
            setEnvFormOpen={setEnvFormOpen}
            setLogTarget={setLogTarget}
            setPortTick={setPortTick}
            setPorts={setPorts}
            setTunnelForm={setTunnelForm}
            setTunnels={setTunnels}
            procByKey={procByKey}
            refreshProcs={refreshProcs}
            startAll={startAll}
            stopAll={stopAll}
            startService={startService}
            stopService={stopService}
            restartService={restartService}
            buildAndRestartBackend={buildAndRestartBackend}
            cleanBackend={cleanBackend}
            doSystemCheck={doSystemCheck}
            loadBeProfile={loadBeProfile}
            saveFeServerEnv={saveFeServerEnv}
            saveFeField={saveFeField}
            saveBeField={saveBeField}
            savePort={savePort}
            addProfile={addProfile}
            delProfile={delProfile}
            delEnv={delEnv}
            clean={clean}
            startTunnel={startTunnel}
          />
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
