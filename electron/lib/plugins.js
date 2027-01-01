const fs = require('fs');
const path = require('path');
const os = require('os');
const memoryStore = require('./memory-store');
const usageFormat = require('./usage').USAGE_LOG_FORMAT;

/**
 * Cockpit 插件机制
 *
 * 插件目录：
 * - 内置：<app>/plugins/<pluginId>/plugin.json + main.js
 * - 用户：~/.cockpit/plugins/<pluginId>/plugin.json + main.js（同 id 覆盖内置）
 *
 * plugin.json:
 * {
 *   "id": "scheduler",
 *   "name": "定时任务",
 *   "version": "1.0.0",
 *   "description": "...",
 *   "main": "main.js",
 *   "enabledByDefault": true,
 *   "panel": { "component": "scheduler", "title": "定时任务" }
 * }
 *
 * main.js 导出 activate(ctx)（可选 deactivate()）：
 * ctx = {
 *   id, manifest, dataDir,
 *   log(...args),
 *   handle(action, fn),
 *   emit(payload),          // -> renderer 'plugin:update'
 *   providers(),            // OpenAI 兼容供应商列表
 *   llmSettings(),
 *   sendToConductor(text),
 *   dispatch(opts),
 *   runs(conductorId?),      // 运行记录（含 usage）
 *   usageSummary(conductorId?), // 用量汇总
 *   orchestratorRoot(),     // 编排器数据根（宿主唯一真值，勿硬编码 ~/.cockpit/orchestrator）
 *   memoryConstants(),      // 记忆口径常量 { budgetChars, maxActivations, hitLevelThresholds, maxLevel }
 *   usageFormat             // 运行日志 [usage] 行格式 { tag, outputField }
 * }
 */

class PluginManager {
  constructor() {
    this.builtinDir = '';
    this.userDir = '';
    this.dataRoot = '';
    this.stateFile = '';
    this.send = () => {};
    this.orchestrator = null;
    this.llm = null;
    this.manifests = new Map();
    this.loaded = new Map();
    this.disabled = new Set();
    this.inited = false;
  }

  init({ builtinDir, userDir, dataRoot, send, orchestrator, llm } = {}) {
    this.builtinDir = builtinDir || path.join(__dirname, '..', '..', 'plugins');
    this.userDir = userDir || path.join(os.homedir(), '.cockpit', 'plugins');
    this.dataRoot = dataRoot || path.join(os.homedir(), '.cockpit', 'plugin-data');
    this.stateFile = path.join(this.dataRoot, 'state.json');
    this.send = send || (() => {});
    this.orchestrator = orchestrator || null;
    this.llm = llm || null;
    try {
      fs.mkdirSync(this.dataRoot, { recursive: true });
    } catch {
      /* ignore */
    }
    this.loadState();
    this.scan();
    this.activateEnabled();
    this.inited = true;
    return this;
  }

  loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const list = Array.isArray(raw && raw.disabled) ? raw.disabled : [];
      this.disabled = new Set(list.map((x) => String(x)));
    } catch {
      this.disabled = new Set();
    }
  }

  saveState() {
    try {
      fs.mkdirSync(this.dataRoot, { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify({ disabled: [...this.disabled] }, null, 2), 'utf8');
    } catch {
      /* ignore */
    }
  }

  readDirManifests(dir, source) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const pdir = path.join(dir, ent.name);
      const mf = path.join(pdir, 'plugin.json');
      if (!fs.existsSync(mf)) continue;
      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(mf, 'utf8'));
      } catch (e) {
        this.manifests.set('broken-' + ent.name, {
          id: 'broken-' + ent.name,
          name: ent.name,
          version: '-',
          description: 'plugin.json 解析失败：' + String(e.message || e),
          source,
          dir: pdir,
          main: '',
          panel: null,
          error: 'manifest error',
        });
        continue;
      }
      const id = String(manifest.id || ent.name).trim();
      if (!id) continue;
      const mainRel = String(manifest.main || 'main.js').trim();
      this.manifests.set(id, {
        id,
        name: String(manifest.name || id),
        version: String(manifest.version || '0.0.0'),
        description: String(manifest.description || ''),
        author: String(manifest.author || ''),
        source: source === 'user' ? 'user' : 'builtin',
        dir: pdir,
        main: mainRel,
        mainPath: path.join(pdir, mainRel),
        enabledByDefault: manifest.enabledByDefault !== false,
        panel: manifest.panel && typeof manifest.panel === 'object' ? manifest.panel : null,
      });
    }
  }

  scan() {
    this.manifests = new Map();
    this.readDirManifests(this.builtinDir, 'builtin');
    // 用户插件后扫描，同 id 覆盖内置
    this.readDirManifests(this.userDir, 'user');
  }

  isEnabled(id) {
    const m = this.manifests.get(id);
    if (!m) return false;
    if (m.error) return false;
    if (this.disabled.has(id)) return false;
    return true;
  }

  list() {
    return [...this.manifests.values()].map((m) => ({
      id: m.id,
      name: m.name,
      version: m.version,
      description: m.description,
      author: m.author || '',
      source: m.source,
      enabled: this.isEnabled(m.id),
      loaded: this.loaded.has(m.id) && !this.loaded.get(m.id).error,
      error: (this.loaded.get(m.id) && this.loaded.get(m.id).error) || m.error || '',
      panel: m.panel || null,
      dir: m.dir,
    }));
  }

  pluginDataDir(id) {
    const dir = path.join(this.dataRoot, id);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* ignore */
    }
    return dir;
  }

  makeCtx(manifest) {
    const id = manifest.id;
    const handlers = {};
    const ctx = {
      id,
      manifest,
      dataDir: this.pluginDataDir(id),
      log: (...args) => console.log(`[plugin:${id}]`, ...args),
      handle: (action, fn) => {
        if (action && typeof fn === 'function') handlers[String(action)] = fn;
      },
      emit: (payload) => {
        try {
          this.send('plugin:update', { pluginId: id, payload: payload || {} });
        } catch {
          /* ignore */
        }
      },
      providers: () => {
        try {
          return this.llm && typeof this.llm.loadProviders === 'function' ? this.llm.loadProviders() : [];
        } catch {
          return [];
        }
      },
      llmSettings: () => {
        try {
          return this.llm && typeof this.llm.getSettings === 'function' ? this.llm.getSettings() : null;
        } catch {
          return null;
        }
      },
      sendToConductor: (text) => {
        if (!this.orchestrator || typeof this.orchestrator.sendToConductor !== 'function') {
          throw new Error('工作尚未就绪');
        }
        return this.orchestrator.sendToConductor(text);
      },
      dispatch: (opts) => {
        if (!this.orchestrator || typeof this.orchestrator.dispatch !== 'function') {
          throw new Error('编排器尚未就绪');
        }
        return this.orchestrator.dispatch(opts);
      },
      // 编排器运行记录（含 usage；可按 conductorId 过滤）
      // 默认精简：result 为尾部 2000 预览 + resultFile（logs/<runId>.result.txt 绝对路径）；
      // 需要全量时传 opts={full:true}（对应 HTTP /cockpit/runs?full=1 或 ?full=true，从 resultFile 读回全量 result，并附 logTail）
      runs: (conductorId, opts) => {
        if (!this.orchestrator || typeof this.orchestrator.listRuns !== 'function') return [];
        return this.orchestrator.listRuns(conductorId, opts || {});
      },
      // 轻量投影（不含 result/resultFile，不触发 existsSync）：轮询/统计类插件优先用它；runs 的全量语义不变
      runsSummary: (conductorId, opts) => {
        if (!this.orchestrator || typeof this.orchestrator.listRunSummaries !== 'function') return [];
        return this.orchestrator.listRunSummaries(conductorId, opts || {});
      },
      // 用量汇总（口径见 electron/lib/usage.js）
      usageSummary: (conductorId) => {
        if (!this.orchestrator || typeof this.orchestrator.usageSummary !== 'function') return null;
        return this.orchestrator.usageSummary(conductorId);
      },
      // 编排器数据根（宿主唯一真值：orchestrator.root；插件勿硬编码 ~/.cockpit/orchestrator）
      orchestratorRoot: () => {
        const root = this.orchestrator && this.orchestrator.root;
        return root || path.join(os.homedir(), '.cockpit', 'orchestrator');
      },
      // 宿主日志目录（避免插件自行拼 ~/.cockpit/orchestrator/logs）
      logsDir: () => (this.orchestrator && this.orchestrator.logsDir) || '',
      // 当前活跃工作 id（避免插件直读 conductors.json）
      activeConductorId: () => (this.orchestrator && this.orchestrator.conductorId) || '',
      // 记忆口径常量（唯一真值：electron/lib/memory-store.js DEFAULT_OPTS）
      memoryConstants: () => ({
        budgetChars: memoryStore.DEFAULT_OPTS.budgetChars,
        maxActivations: memoryStore.DEFAULT_OPTS.maxActivations,
        hitLevelThresholds: memoryStore.DEFAULT_OPTS.hitLevelThresholds.slice(),
        maxLevel: memoryStore.DEFAULT_OPTS.maxLevel,
      }),
      // 运行日志 [usage] 行格式（唯一真值：electron/lib/usage.js USAGE_LOG_FORMAT）
      usageFormat: { ...usageFormat },
    };
    return { ctx, handlers };
  }

  async activate(id) {
    if (this.loaded.has(id)) return;
    const m = this.manifests.get(id);
    if (!m || !this.isEnabled(id)) return;
    const rec = { mod: null, handlers: {}, ctx: null, error: '', ready: null };
    this.loaded.set(id, rec);
    rec.ready = (async () => {
      try {
        if (!m.mainPath || !fs.existsSync(m.mainPath)) throw new Error('入口文件不存在：' + (m.main || 'main.js'));
        try {
          delete require.cache[require.resolve(m.mainPath)];
        } catch {
          /* ignore */
        }
        const mod = require(m.mainPath);
        rec.mod = mod;
        const { ctx, handlers } = this.makeCtx(m);
        rec.ctx = ctx;
        rec.handlers = handlers;
        const entry = typeof mod === 'function' ? mod : mod && typeof mod.activate === 'function' ? mod.activate : null;
        if (!entry) throw new Error('插件需导出 activate(ctx)');
        const ret = await entry(ctx);
        if (typeof ret === 'function') rec.deactivate = ret;
        else if (ret && typeof ret.deactivate === 'function') rec.deactivate = () => ret.deactivate();
        else if (mod && typeof mod.deactivate === 'function') rec.deactivate = () => mod.deactivate();
      } catch (e) {
        rec.error = String((e && e.message) || e);
        console.error(`[plugin:${id}] activate failed:`, e);
      }
    })();
    await rec.ready;
  }

  async deactivate(id) {
    const rec = this.loaded.get(id);
    if (!rec) return;
    try {
      if (typeof rec.deactivate === 'function') await rec.deactivate();
    } catch (e) {
      console.error(`[plugin:${id}] deactivate failed:`, e);
    }
    this.loaded.delete(id);
  }

  activateEnabled() {
    for (const id of this.manifests.keys()) {
      if (this.isEnabled(id)) {
        this.activate(id).catch(() => {});
      }
    }
  }

  async setEnabled(id, enabled) {
    const m = this.manifests.get(id);
    if (!m) throw new Error('插件不存在：' + id);
    if (enabled) this.disabled.delete(id);
    else this.disabled.add(id);
    this.saveState();
    if (enabled) await this.activate(id);
    else await this.deactivate(id);
    const list = this.list();
    this.broadcastList(list);
    return list;
  }

  async reload() {
    for (const id of [...this.loaded.keys()]) await this.deactivate(id);
    this.scan();
    this.activateEnabled();
    const list = this.list();
    this.broadcastList(list);
    return list;
  }

  broadcastList(list) {
    try {
      this.send('plugin:update', { pluginId: '__manager__', payload: { type: 'plugins', plugins: list || this.list() } });
    } catch {
      /* ignore */
    }
  }

  async call(id, action, payload) {
    if (!this.isEnabled(id)) throw new Error('插件未启用：' + id);
    if (!this.loaded.has(id)) await this.activate(id);
    const rec = this.loaded.get(id);
    if (rec && rec.ready) await rec.ready;
    if (!rec || rec.error) throw new Error(rec && rec.error ? rec.error : '插件未加载：' + id);
    const fn = rec.handlers[String(action)];
    if (typeof fn !== 'function') throw new Error(`插件 ${id} 没有动作：${action}`);
    return await fn(payload);
  }

  async shutdown() {
    for (const id of [...this.loaded.keys()]) {
      await this.deactivate(id);
    }
  }
}

module.exports = new PluginManager();
