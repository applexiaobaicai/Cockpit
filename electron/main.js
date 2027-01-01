const { app, BrowserWindow, ipcMain, Tray, Menu, Notification, shell, dialog, nativeImage, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');

const store = require('./lib/store');
const { readJSON } = require('./lib/fsutil');
const projects = require('./lib/projects');
const projectManifest = require('./lib/project-manifest');
const envProbe = require('./lib/env-probe');
const procs = require('./lib/procs');
const tools = require('./lib/tools');
const tunnel = require('./lib/tunnel');
const fsops = require('./lib/fsops');
const sessionScan = require('./lib/session-scan');
const favorites = require('./lib/favorites');
const ptys = require('./lib/pty');
const orchestrator = require('./lib/orchestrator');
const llm = require('./lib/llm');
const plugins = require('./lib/plugins');
const skills = require('./lib/skills');
const agentRegistry = require('./lib/agent-registry');
const { DEFAULT_FE_PORT } = require('./lib/ports');

let win = null;
let tray = null;
let clipboardItem = null;

// 先把 userData 固定到本项目专属目录，再申请单实例锁 —— 否则锁会落在与他人共享的默认
// Electron 目录，既可能与别的 Electron 应用串锁，也让启动脚本无法据此判断“是否已运行”。
try {
  app.setPath('userData', path.join(app.getPath('appData'), 'Cockpit'));
} catch {
  /* ignore */
}

// 单实例锁：再次触发启动时不要开第二条进程/第二套窗口，而是把已运行实例的窗口调回前台。
// 这样「把窗口关掉后从 Dock 再点启动」能重新弹出窗口，而不是被启动脚本判成“已在运行”。
const RUNTIME_MARKER = path.join(app.getPath('userData'), 'cockpit.runtime');
const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
} else {
  // 运行期标记：启动脚本据此判断后台是否有“新版”实例存活（并据此决定是唤起窗口还是提示）。
  try {
    fs.writeFileSync(RUNTIME_MARKER, String(process.pid));
  } catch {
    /* ignore */
  }
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) {
      createWindow();
      return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
}

function insideRoots(p) {
  const roots = store.read().roots || [];
  const rp = path.resolve(p);
  return roots.some((r) => rp === path.resolve(r) || rp.startsWith(path.resolve(r) + path.sep));
}
function ensureInside(p) {
  if (!insideRoots(p)) throw new Error('路径不在已配置的工作区内');
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** 应用更名后，把旧数据目录迁移到新目录，避免丢失工作区/收藏/隧道等 */
function migrateUserData() {
  try {
    const appData = app.getPath('appData');
    const OLD = path.join(appData, '开发环境管理器');
    const NEW = path.join(appData, 'Cockpit');
    if (!fs.existsSync(path.join(NEW, 'devdeck.json')) && fs.existsSync(path.join(OLD, 'devdeck.json'))) {
      fs.mkdirSync(NEW, { recursive: true });
      for (const f of fs.readdirSync(OLD)) {
        const dest = path.join(NEW, f);
        if (fs.existsSync(dest)) continue;
        try {
          fs.cpSync(path.join(OLD, f), dest, { recursive: true });
        } catch {
          /* ignore */
        }
      }
    }
    app.setPath('userData', NEW);
  } catch {
    /* ignore */
  }
}

async function openLocalPath(p) {
  let s = String(p || '').trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    /* ignore */
  }
  s = s.replace(/^file:\/\//i, '');
  s = s.replace(/#L\d+$/i, '').replace(/:\d+$/, '');
  if (s.startsWith('~/')) s = path.join(os.homedir(), s.slice(2));
  if (!path.isAbsolute(s)) return { ok: false, error: '路径必须是绝对路径' };
  if (!fs.existsSync(s)) return { ok: false, error: '文件不存在' };
  const err = await shell.openPath(s);
  return err ? { ok: false, error: err } : { ok: true, path: s };
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    title: 'Cockpit · 座舱',
    backgroundColor: '#1b1b1f',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    let target = url;
    if (/^https?:\/\//i.test(target)) {
      try {
        const u = new URL(target);
        let base = null;
        try {
          base = new URL(win.webContents.getURL());
        } catch {}
        if (!base || u.origin !== base.origin) return;
        if (!/^\/(Users|home|private|Volumes|tmp|var|opt|Applications)\//.test(u.pathname)) return;
        target = decodeURIComponent(u.pathname);
      } catch {
        return;
      }
    } else if (!/^(file:\/\/|\/|~\/)/.test(target)) {
      return;
    }
    event.preventDefault();
    openLocalPath(target);
  });
  const dev = process.env.VITE_DEV_SERVER_URL;
  if (dev) win.loadURL(dev);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  win.on('closed', () => {
    win = null;
  });
}

function createTray() {
  try {
    const img = nativeImage.createEmpty();
    tray = new Tray(img);
    tray.setTitle('DD');
    tray.setToolTip('Cockpit · 座舱');
    const menu = Menu.buildFromTemplate([
      { label: '显示主窗口', click: () => (win ? win.show() : createWindow()) },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]);
    tray.setContextMenu(menu);
  } catch (e) {
    /* 忽略托盘失败 */
  }
}

function nvmPrefix(ver) {
  if (!ver) return '';
  const raw = String(ver).trim().replace(/^v/i, '');
  let target = '';
  if (/^\d+(\.\d+)*$/.test(raw)) {
    target = raw;
  } else {
    const m = raw.match(/\d+/);
    if (m) target = m[0];
  }
  if (!target) return '';
  return `source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1; nvm use ${target} >/dev/null 2>&1; `;
}

function findJar(dir) {
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jar') && !f.endsWith('-sources.jar'));
    const original = files.find((f) => !f.includes('original'));
    return original ? path.join(dir, original) : files[0] ? path.join(dir, files[0]) : null;
  } catch {
    return null;
  }
}

function servicesFor(p) {
  const list = [];
  if (!p) return list;
  // 清单型（脚本型）项目：服务完全由 cockpit.project.json 声明（端口优先取 portFile 实际值）
  if (p.manifest) return p.manifestServices || [];
  if (p.frontendDir) {
    const fe = p.frontendDir;
    const pkg = readJSON(path.join(fe, 'package.json')) || {};
    const scripts = pkg.scripts || {};
    const pfx = nvmPrefix(p.nodeVersion);
    if (scripts['dev:frontend']) list.push({ key: 'fe-frontend', name: '前端·业务端', group: 'frontend', cwd: fe, command: `${pfx}pnpm dev:frontend`, port: 4455 });
    else if (scripts.dev) list.push({ key: 'fe-frontend', name: '前端', group: 'frontend', cwd: fe, command: `${pfx}pnpm dev`, port: DEFAULT_FE_PORT });
    if (scripts['dev:backend']) list.push({ key: 'fe-backend', name: '前端·管理端', group: 'frontend', cwd: fe, command: `${pfx}pnpm dev:backend`, port: 4434 });
  }
  if (p.backendDir) {
    const bd = p.backendDir;
    const mvn = fs.existsSync(path.join(bd, 'mvnw')) ? './mvnw' : 'mvn';
    list.push({ key: 'be-build', name: '后端·编译', group: 'backend', kind: 'task', cwd: bd, command: `${mvn} -P local -DskipTests install`, port: null });
    const upJar = findJar(path.join(bd, 'upgrade', 'target'));
    if (upJar) list.push({ key: 'be-upgrade', name: '后端·迁移(upgrade)', group: 'backend', cwd: bd, command: `java -jar ${path.relative(bd, upJar)}`, port: 8013 });
    const fullDir = path.join(bd, 'apps', 'full');
    const fullJar = findJar(path.join(fullDir, 'target'));
    if (fullJar) list.push({ key: 'be-run', name: '后端·运行(full)', group: 'backend', cwd: bd, command: `java -jar ${path.relative(bd, fullJar)}`, port: 8088 });
    else if (fs.existsSync(path.join(fullDir, 'pom.xml'))) {
      // spring-boot-maven-plugin 只声明在 apps/full。在仓库根目录跑 spring-boot:run 时，
      // Maven 按「当前工程」解析前缀，根 pom 没有该插件，会报 NoPluginFoundForPrefixException。
      const mvnInModule = fs.existsSync(path.join(bd, 'mvnw')) ? '../../mvnw' : 'mvn';
      list.push({ key: 'be-run', name: '后端·运行(spring-boot:run)', group: 'backend', cwd: fullDir, command: `${mvnInModule} -P local spring-boot:run`, port: 8088 });
    } else list.push({ key: 'be-run', name: '后端·运行(spring-boot:run)', group: 'backend', cwd: bd, command: `${mvn} -pl apps/full -am spring-boot:run`, port: 8088 });
  }
  return list;
}

function applySavedPorts(dir, services) {
  const saved = ((store.read().ports || {})[dir]) || {};
  return (services || []).map((s) => {
    const n = saved[s.key];
    if (n == null || n === '') return s;
    const port = Number(n);
    return Number.isFinite(port) && port > 0 ? { ...s, port } : s;
  });
}

function projectDetail(dir) {
  const p = projects.detectProject(dir);
  if (!p) return null;
  return {
    ...p,
    // 清单型项目的端口来自清单（portFile 实读 / 固定 port），不套用面板里保存过的端口
    services: p.manifest ? servicesFor(p) : applySavedPorts(dir, servicesFor(p)),
    frontendConfig: p.frontendDir ? projects.readFrontendConfig(p.frontendDir) : null,
    backendProfiles: p.backendDir ? projects.listBackendProfiles(p.backendDir) : null,
  };
}

/**
 * 清单型（脚本型）项目的 start / stop / status：都在「跑清单里声明的脚本」。
 * 这类命令通常是启动/停止外部守护进程后自己退出，所以不走 procs 托管。
 * 状态约定：status 命令退出码 0 = 运行中，非 0 = 未运行。
 */
function manifestRun({ dir, key, action } = {}) {
  return projectManifest.runServiceAction(dir, key, action);
}

function wire() {
  procs.on('log', (e) => send('proc:log', e));
  procs.on('update', (e) => send('proc:update', e));
  tunnel.on('log', (e) => send('tunnel:log', e));
  tunnel.on('update', (e) => send('tunnel:update', e));
  ptys.on('data', (e) => send('pty:data', e));
  ptys.on('update', (e) => send('pty:update', e));
  ptys.on('exit', (e) => send('pty:exit', e));
  ptys.on('removed', (e) => send('pty:removed', e));


  const h = (ch, fn) => ipcMain.handle(ch, (_e, ...args) => fn(...args));

  h('store:get', () => store.read());
  h('store:patch', (partial) => store.patch(partial));
  h('dialog:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });

  h('ws:scan', () => projects.scanRoots(store.read().roots));
  h('ws:manifests', (dir) => projects.scanManifestsUnder(dir));
  h('ws:probe', (dir) => envProbe.probeDir(dir));
  h('project:detail', (dir) => projectDetail(dir));
  h('project:services', (dir) => servicesFor(projects.detectProject(dir)));
  h('manifest:run', (opts) => manifestRun(opts));
  h('project:openTargets', (dir) => projects.listOpenTargets(dir));
  h('project:scripts', (dir) => projects.listScripts(dir));

  h('fe:getConfig', (frontendDir) => projects.readFrontendConfig(frontendDir));
  h('fe:setServerEnv', (frontendDir, env) => projects.writeServerEnv(frontendDir, env));
  h('fe:setField', (frontendDir, env, key, value) => projects.writeFrontendEnvField(frontendDir, env, key, value));
  h('fe:addEnv', (frontendDir, env) => projects.addFrontendEnv(frontendDir, env));
  h('fe:delEnv', (frontendDir, envName) => projects.deleteFrontendEnv(frontendDir, envName));

  h('be:profiles', (backendDir) => projects.listBackendProfiles(backendDir));
  h('be:getProfile', (backendDir, file) => projects.readBackendProfile(backendDir, file));
  h('be:setField', (backendDir, file, key, value) => projects.writeBackendField(backendDir, file, key, value));
  h('be:addProfile', (backendDir, name) => projects.addBackendProfile(backendDir, name));
  h('be:delProfile', async (backendDir, file) => {
    const res = projects.backendResources(backendDir);
    if (!res) throw new Error('未找到 resources 目录');
    await shell.trashItem(path.join(res, file));
    return true;
  });

  async function startWithFreePort(opts) {
    const wanted = opts.port == null || opts.port === '' ? null : Number(opts.port);
    const env = { ...(opts.env || {}) };
    let command = opts.command;
    let port = wanted && wanted > 0 ? wanted : null;
    let bumped = false;
    if (port) {
      let free = port;
      try {
        free = await tools.findFreePort(port);
      } catch {
        free = port;
      }
      bumped = free !== port;
      port = free;
      command = tools.withPort(command, free);
      env.PORT = String(port);
      env.SERVER_PORT = String(port);
      env.VITE_DEV_PORT = String(port);
    }
    const compositeId = `${opts.project || ''}::${opts.key || 'svc'}`;
    const info = procs.start({ ...opts, key: compositeId, service: opts.key || opts.service, port, command, env });
    return { ...info, requestedPort: wanted || null, bumped };
  }

  h('proc:list', () => procs.list());
  h('proc:start', (opts) => startWithFreePort(opts));
  h('proc:stop', (id) => procs.stop(id));
  h('proc:restart', async (id) => {
    const p = procs.raw(id);
    if (!p) return null;
    const opts = {
      key: p.service || p.id,
      name: p.name,
      project: p.project,
      service: p.service,
      cwd: p.cwd,
      command: p.command,
      port: p.port,
      env: p.env || {},
    };
    procs.stop(id);
    await procs.waitForExit(p.pid);
    if (p.status !== 'stopped') p.status = 'stopped';
    return startWithFreePort(opts);
  });
  h('proc:logs', (id) => procs.logs(id));

  // 后端「编译 + 重启」一键化：编译成功后自动启动/重启后端运行服务
  h('proc:buildAndRestart', async ({ project, env } = {}) => {
    const p = projects.detectProject(project);
    if (!p || !p.backendDir) throw new Error('该工程没有后端目录');
    const build = servicesFor(p).find((s) => s.key === 'be-build');
    if (!build) throw new Error('未找到后端编译服务（be-build）');
    const running = procs.list().find((x) => x.project === project && x.service === 'be-build' && x.status === 'running');
    if (running) return { ok: true, buildId: running.id, alreadyRunning: true };
    // 先停掉旧的运行实例，避免端口/文件占用
    for (const ex of procs.list()) {
      if (ex.project === project && ex.service === 'be-run' && ex.status !== 'stopped') procs.stop(ex.id);
    }
    await new Promise((r) => setTimeout(r, 1200));

    const buildInfo = await startWithFreePort({
      key: build.key, name: build.name, project, service: build.key,
      cwd: build.cwd, command: build.command, port: null,
    });

    // 后台等待编译结束，成功后再启动后端（失败则取消并在日志里说明）
    const COMPILE_WAIT_MS = 10 * 60 * 1000; // W4-4（M47）：编译等待上限（10 分钟，取值待确认）
    (async () => {
      const done = await new Promise((resolve) => {
        const cur = procs.raw(buildInfo.id);
        if (cur && cur.status === 'stopped') return resolve(cur);
        const onUpdate = (e) => {
          if (e.id !== buildInfo.id || e.status !== 'stopped') return;
          cleanup();
          resolve(procs.raw(buildInfo.id));
        };
        const timer = setTimeout(() => {
          cleanup();
          resolve(null);
        }, COMPILE_WAIT_MS);
        const cleanup = () => {
          clearTimeout(timer);
          procs.removeListener('update', onUpdate);
        };
        procs.on('update', onUpdate);
      });
      if (!done || done.exitCode !== 0) {
        send('proc:log', { id: buildInfo.id, line: `[编译失败 exit=${done ? done.exitCode : '?'}] 已取消重启后端` });
        return;
      }
      const run = servicesFor(projects.detectProject(project)).find((s) => s.key === 'be-run');
      if (!run) return;
      send('proc:log', { id: buildInfo.id, line: '[编译完成] 正在重启后端…' });
      await startWithFreePort({
        key: run.key, name: run.name, project, service: run.key,
        cwd: run.cwd, command: run.command, port: run.port, env: env || {},
      });
    })().catch((e) => {
      try {
        send('proc:log', { id: buildInfo.id, line: `[等待编译结束失败] ${(e && e.message) || e}` });
      } catch {
        /* ignore */
      }
    });

    return { ok: true, buildId: buildInfo.id };
  });

  // 后端编译产物清理：mvn clean。先停掉占用 target 的运行进程，避免删到正在用的 jar
  h('proc:cleanBackend', async ({ project } = {}) => {
    const p = projects.detectProject(project);
    if (!p || !p.backendDir) throw new Error('该工程没有后端目录');
    const building = procs.list().find((x) => x.project === project && x.service === 'be-build' && x.status === 'running');
    if (building) throw new Error('后端正在编译，请等编译结束后再 Clean');
    const cleaning = procs.list().find((x) => x.project === project && x.service === 'be-clean' && x.status === 'running');
    if (cleaning) return { ok: true, cleanId: cleaning.id, alreadyRunning: true };

    const stopped = [];
    for (const ex of procs.list()) {
      if (ex.project === project && (ex.service === 'be-run' || ex.service === 'be-upgrade') && ex.status !== 'stopped') {
        procs.stop(ex.id);
        stopped.push(ex.name || ex.service);
      }
    }
    if (stopped.length) await new Promise((r) => setTimeout(r, 1200));

    const mvn = fs.existsSync(path.join(p.backendDir, 'mvnw')) ? './mvnw' : 'mvn';
    const note = stopped.length ? `echo ${JSON.stringify('[Clean] 已先停止：' + stopped.join('、'))}; ` : '';
    const info = await startWithFreePort({
      key: 'be-clean',
      name: '后端·Clean',
      project,
      service: 'be-clean',
      cwd: p.backendDir,
      command: `${note}${mvn} -P local clean`,
      port: null,
    });
    return { ok: true, cleanId: info.id, alreadyRunning: !!info.alreadyRunning };
  });

  h('tools:systemCheck', () => tools.systemCheck());
  h('tools:port', (port) => tools.checkPort(port));
  h('tools:freePort', (port) => tools.freePort(port));
  h('tools:health', (url) => tools.httpHealth(url));
  h('tools:gitBranch', (dir) => tools.gitBranch(dir));
  h('tools:gitBranches', (dirs) => tools.gitBranches(dirs));
  h('tools:gitRefs', (dir) => tools.gitRefs(dir));
  h('tools:gitCheckout', (dir, branch, force) => tools.gitCheckout(dir, branch, force));
  h('tools:gitCreateBranch', (dir, name, from) => tools.gitCreateBranch(dir, name, from));
  h('tools:gitDeleteBranch', (dir, name, force) => tools.gitDeleteBranch(dir, name, force));
  h('tools:gitFetch', (dir) => tools.gitFetch(dir));
  h('tools:gitLog', (dir, limit) => tools.gitLog(dir, limit));
  h('tools:gitExec', (dir, command) => tools.gitExec(dir, command));
  h('tools:gitChangedLine', (dir, file) => tools.gitChangedLine(dir, file));
  h('tools:gitDiffFile', (dir, file) => tools.gitDiffFile(dir, file));
  h('tools:gitDiffPair', (dir, file) => tools.gitDiffPair(dir, file));
  h('tools:lintFile', (dir, file) => tools.lintFile(dir, file));
  h('tools:openEditorAt', (dir, file, line, col, id) => tools.openInEditorAt(dir, file, line, col, id));
  h('tools:gitStatus', (dir) => tools.gitStatus(dir));
  h('tools:gitPull', (dir) => tools.gitPull(dir));
  h('tools:gitCommit', (dir, msg) => tools.gitCommit(dir, msg));
  h('tools:ompSessions', (dir) => tools.ompSessions(dir));
  // W12-2（M38 / 决策 2 = B）：Agent 描述表由 electron/lib/agent-registry.js 下发给前端按表渲染
  h('agents:list', () => agentRegistry.list());

  // ---- 会话收藏夹（按工程独立，任何改动都广播给所有视图保持同步）----
  const broadcastFav = (dir) => send('fav:changed', { dir });
  h('fav:list', (dir) => favorites.list(dir));
  h('fav:add', (dir, item) => {
    const r = favorites.add(dir, item);
    broadcastFav(dir);
    return r;
  });
  h('fav:update', (dir, id, patch) => {
    const r = favorites.update(dir, id, patch);
    broadcastFav(dir);
    return r;
  });
  h('fav:remove', (dir, id) => {
    const r = favorites.remove(dir, id);
    broadcastFav(dir);
    return r;
  });
  h('fav:removeBySession', (dir, sessionId) => {
    const r = favorites.removeBySession(dir, sessionId);
    broadcastFav(dir);
    return r;
  });
  h('tools:editors', () => tools.listEditors());
  h('tools:openEditor', (dir, id) => tools.openInEditor(dir, id));
  h('tools:openFinder', (dir) => tools.openInFinder(dir));
  h('tools:openTerminal', (dir) => tools.openInTerminal(dir));
  h('tools:openTerminalRun', (dir, command) => tools.openInTerminalRun(dir, command));

  // ---- 内嵌终端（PTY）：opencode / shell ----
  h('pty:list', (project) => ptys.list(project));
  h('pty:create', (opts) => ptys.create(opts));
  h('pty:write', (id, data) => ptys.write(id, data));
  h('pty:resize', (id, cols, rows) => ptys.resize(id, cols, rows));
  h('pty:rename', (id, title) => ptys.rename(id, title));
  h('pty:kill', (id) => ptys.kill(id));
  h('pty:remove', (id) => ptys.remove(id));
  h('pty:buffer', (id) => ptys.buffer(id));
  h('tools:clean', (dir, kinds) => tools.cleanCaches(dir, kinds));
  h('tools:lanIPs', () => tools.lanIPs());

  h('tunnel:list', () => tunnel.list());
  h('tunnel:start', (cfg) => tunnel.start(cfg));
  h('tunnel:stop', (id) => tunnel.stop(id));
  h('tunnel:remove', (id) => tunnel.remove(id));

  // ---- 总控台 · 全局工作编排 ----
  h('orchestrator:status', () => orchestrator.status());
  h('orchestrator:ensure', () => orchestrator.ensure());
  h('orchestrator:runs', () => orchestrator.listRuns());
  h('orchestrator:dispatch', (opts) => orchestrator.dispatch(opts));
  // 注意：orchestrator:abort 默认单 run（不传 cascade 或非 true 时走 abortRun），显式传 cascade:true 才递归中止整棵子树
  //（与 HTTP POST /cockpit/abort 的默认相反：后者默认级联，只中止单个 run 需 cascade:false）。
  // orchestrator:abortConductor 则中止该工作名下全部运行中的 run（静默，不回调工作）。
  h('orchestrator:abort', (id, opts) => (opts && opts.cascade ? orchestrator.abortRunTree(id, opts) : orchestrator.abortRun(id, opts)));
  h('orchestrator:abortConductor', (conductorId, opts) => orchestrator.abortConductorRuns(conductorId, opts));
  // 中止主 Agent（工作）当前进行中的回合：UI「中止」按钮随时可点（幂等；无进行中回合返回 aborted: []）
  h('orchestrator:abortTurn', (conductorId, opts) => orchestrator.abortConductorTurn(conductorId, opts));
  h('orchestrator:log', (id) => orchestrator.runLog(id));
  h('orchestrator:targets', () => orchestrator.targets());
  h('orchestrator:ingest', (input) => orchestrator.ingestTask(input));
  h('orchestrator:image', (src) => orchestrator.readImage(src));
  // 记忆调试（M5b）：只读观测本工作的碎片/等级/归一化权重/命中/最近激活；失败降级 { ok:false } 不抛
  h('orchestrator:memoryDebug', (conductorId) => orchestrator.memoryDebug(conductorId));
  // Cursor 式结构化提问：读取当前工作待答问题 / 提交答案（答案经 sendToConductor 唤醒工作）
  h('orchestrator:questions', (conductorId) => orchestrator.getQuestions(conductorId));
  h('orchestrator:answer', (payload) => orchestrator.answerQuestions(payload && payload.conductorId, payload && payload.answers));
  // 作答中间态（已勾选项 / Other / 跳过）落盘：重启后恢复面板勾选状态
  h('orchestrator:questionDraft', (payload) => orchestrator.saveQuestionDraft(payload && payload.conductorId, payload && payload.answers));
  // W8-M43：IPC 同时返回新协议（key / items）与旧字段 messages（=== items，内容与旧返回值逐项相同）
  h('conductor:messages', async (conductorId, limit) => {
    const view = await orchestrator.conductorMessagesView(conductorId, limit);
    return { ...view, messages: view.items };
  });
  h('conductor:send', (payload) => orchestrator.sendToConductor(payload));
  // 聊天框草稿（按 conductorId 隔离持久化）：<conductorDir>/draft.json + draft-attachments/
  h('conductor:draftSave', (conductorId, draft) => orchestrator.saveConductorDraft(conductorId, draft));
  h('conductor:draftLoad', (conductorId) => orchestrator.loadConductorDraft(conductorId));
  h('conductor:draftClear', (conductorId) => orchestrator.clearConductorDraft(conductorId));
  h('orchestrator:conductors', () => orchestrator.listConductors());
  h('orchestrator:conductorCreate', (opts) => orchestrator.createConductor(opts || {}));
  h('orchestrator:conductorRename', (id, name) => orchestrator.renameConductor(id, name));
  h('orchestrator:conductorDelete', (id) => orchestrator.deleteConductor(id));
  h('orchestrator:conductorPurge', (id) => orchestrator.purgeConductor(id));
  h('orchestrator:conductorArchived', () => orchestrator.listArchivedConductors());
  h('orchestrator:conductorRestore', (id) => orchestrator.restoreConductor(id));
  h('orchestrator:conductorSelect', (id) => orchestrator.selectConductor(id));
  h('orchestrator:conductorReorder', (ids) => orchestrator.reorderConductors(ids));
  h('plugins:list', () => plugins.list());
  h('plugins:call', (id, action, payload) => plugins.call(id, action, payload));
  h('plugins:setEnabled', (id, enabled) => plugins.setEnabled(id, enabled));
  h('plugins:reload', () => plugins.reload());
  h('skills:list', (conductorId) => skills.list(conductorId));
  h('skills:get', (scope, conductorId, id) => skills.get(scope, conductorId, id));
  h('skills:save', (payload) => skills.save(payload));
  h('skills:remove', (scope, conductorId, id) => skills.remove(scope, conductorId, id));
  h('skills:toggle', (scope, conductorId, id, enabled) => skills.toggle(scope, conductorId, id, enabled));
  h('llm:settings', () => orchestrator.llmSettings());
  h('llm:save', (s) => orchestrator.llmSave(s));
  h('llm:test', (s) => orchestrator.llmTest(s));
  h('llm:models', (s) => orchestrator.llmModels(s));
  h('llm:providers', () => orchestrator.llmProviders());

  h('notify', (title, body) => {
    if (Notification.isSupported()) new Notification({ title, body }).show();
    return true;
  });
  h('clip:write', (text) => {
    try {
      clipboard.writeText(String(text || ''));
      return true;
    } catch {
      return false;
    }
  });

  // ---- 文件操作（不设硬限制，破坏性操作由前端密码授权把关）----
  h('fs:list', (dir) => fsops.list(dir));
  h('fs:copy', (p) => {
    clipboardItem = { path: p };
    return { name: path.basename(p) };
  });
  h('fs:hasClipboard', () => (clipboardItem ? { name: path.basename(clipboardItem.path) } : null));
  h('fs:paste', (destDir) => {
    if (!clipboardItem) throw new Error('剪贴板为空');
    return fsops.copy(clipboardItem.path, destDir);
  });
  h('fs:pasteMove', (destDir) => {
    if (!clipboardItem) throw new Error('剪贴板为空');
    const target = fsops.move(clipboardItem.path, destDir);
    clipboardItem = null;
    return target;
  });
  h('fs:rename', (p, newName) => fsops.rename(p, newName));
  h('fs:delete', async (p) => {
    await shell.trashItem(p);
    return true;
  });
  h('fs:deletePermanent', async (p) => {
    fs.rmSync(p, { recursive: true, force: true });
    return true;
  });
  h('fs:newFolder', (parent, name) => fsops.newFolder(parent, name));
  h('fs:writeText', (p, content) => {
    ensureInside(p);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, String(content ?? ''), 'utf8');
    return true;
  });
  h('fs:readText', (p) => {
    ensureInside(p);
    const st = fs.statSync(p);
    if (st.isDirectory()) return { ok: false, error: '这是一个目录' };
    const MAX = 2 * 1024 * 1024;
    if (st.size > MAX) return { ok: false, error: `文件过大（${(st.size / 1024 / 1024).toFixed(1)} MB，上限 2 MB）` };
    const buf = fs.readFileSync(p);
    if (buf.includes(0)) return { ok: false, error: '二进制文件，暂不支持预览', binary: true };
    let content = buf.toString('utf8');
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
    return { ok: true, content, size: st.size, mtime: st.mtimeMs };
  });
  h('fs:reveal', (p) => {
    shell.showItemInFolder(p);
    return true;
  });
  h('fs:openPath', async (p) => openLocalPath(p));
  h('fs:clone', (cfg) => {
    const url = fsops.normalizeGitUrl(cfg.url, cfg.base);
    const namePart = cfg.name ? ' ' + JSON.stringify(cfg.name) : '';
    const id = 'clone-' + Date.now();
    procs.start({
      key: id,
      name: `拉取 ${path.basename(url).replace(/\.git$/, '')}`,
      project: '',
      cwd: cfg.destDir,
      command: `git clone ${JSON.stringify(url)}${namePart}`,
      port: null,
    });
    return { id, url };
  });
  h('fs:clipboardClear', () => {
    clipboardItem = null;
    return true;
  });


  // ---- 历史会话扫描 ----
  h('sessions:list', (search) => sessionScan.listAllSessions(store.read().roots || [], search));
  h('sessions:scanOpenCode', (dir) => sessionScan.listOpenCodeSessions(dir));
  h('sessions:latestSession', (dir, sinceMs) => sessionScan.latestOpenCodeSession(dir, sinceMs));
  h('sessions:scanCursorTranscripts', (dir) => sessionScan.listCursorTranscripts(dir));
  h('sessions:delete', (id) => orchestrator.sessionDelete(id));
  h('sessfav:list', () => orchestrator.sessFavList());
  h('sessfav:toggle', (id) => {
    const r = orchestrator.sessFavToggle(id);
    send('sessfav:changed', r);
    return r;
  });

  // ---- 操作密码（授权）----
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
  h('auth:has', () => !!store.read().passwordHash);
  h('auth:set', (pw) => {
    store.patch({ passwordHash: hash(pw) });
    return true;
  });
  h('auth:clear', () => {
    store.patch({ passwordHash: null });
    return true;
  });
  h('auth:verify', (pw) => {
    const h0 = store.read().passwordHash;
    if (!h0) return true;
    return hash(pw) === h0;
  });
}

if (singleInstanceLock) app.whenReady().then(() => {
  migrateUserData();
  // W12-5（M41）：userData 目录注入 store；必须早于任何 store.read()（orchestrator.init 会读配置）
  store.init({ dir: app.getPath('userData') });
  try {
    orchestrator.init({
      userData: app.getPath('userData'),
      home: os.homedir(),
      send,
      getRoots: () => store.read().roots || [],
    });
  } catch {
    /* ignore */
  }
  try {
    plugins.init({
      builtinDir: path.join(__dirname, '..', 'plugins'),
      userDir: path.join(os.homedir(), '.cockpit', 'plugins'),
      dataRoot: path.join(os.homedir(), '.cockpit', 'plugin-data'),
      send,
      orchestrator,
      llm,
    });
  } catch (e) {
    console.error('[plugins] init failed:', e);
  }
  try {
    skills.init({
      coreDir: path.join(__dirname, '..', 'skills'),
      conductorSkillsDir: (cid) => path.join(orchestrator.conductorDir(cid), 'skills'),
      send,
      onCoreChange: () => {
        orchestrator.writeBrief().catch(() => {});
      },
    });
  } catch (e) {
    console.error('[skills] init failed:', e);
  }
  wire();
  createWindow();
  createTray();
  try {
    tunnel.autoStart();
  } catch {
    /* ignore */
  }
  app.on('activate', () => {
    const wins = BrowserWindow.getAllWindows();
    if (wins.length === 0) {
      createWindow();
      return;
    }
    const w = wins[0];
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  });
});

// macOS 下关闭窗口默认不退出（保留托盘常驻，继续托管已启动的服务/隧道/终端）；
// 真正退出请用托盘菜单「退出」或 Cmd+Q。再次从 Dock 启动会经由上面的 second-instance
// 把窗口调回前台，而不是报“已在运行”。
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
function shutdownAll() {
  try {
    procs.stopAll();
    tunnel.list().forEach((t) => tunnel.stop(t.id));
    ptys.killAll();
    plugins.shutdown().catch(() => {});
    orchestrator.shutdown();
  } catch {}
  // 只有持锁的主实例才清理运行期标记（被唤起后退出的副实例不能删它）
  if (singleInstanceLock) {
    try {
      fs.rmSync(RUNTIME_MARKER, { force: true });
    } catch {
      /* ignore */
    }
  }
}
app.on('before-quit', shutdownAll);

// W4-1（M14）：信号 / 未捕获异常兜底（kill -9 拦不住，靠 procs 的 pid 文件下次启动清理）
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    try {
      shutdownAll();
    } finally {
      process.exit(0);
    }
  });
}
process.on('uncaughtException', (e) => {
  try {
    console.error('[uncaughtException]', (e && e.stack) || e);
    shutdownAll();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  try {
    console.error('[unhandledRejection]', (e && e.stack) || e);
  } catch {
    /* ignore */
  }
});
