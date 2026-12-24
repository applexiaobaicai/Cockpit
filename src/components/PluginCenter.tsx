import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import SchedulerPanel from './SchedulerPanel';
import UsageStatsPanel from './UsageStatsPanel';
import TokenThroughputPanel from './TokenThroughputPanel';

const api = () => window.devdeck;

const PANEL_COMPONENTS: Record<string, ComponentType<{ toast?: (msg: string, err?: boolean) => void }>> = {
  scheduler: SchedulerPanel,
  'usage-stats': UsageStatsPanel,
  'token-throughput': TokenThroughputPanel,
};

interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  source: string;
  enabled: boolean;
  loaded?: boolean;
  error?: string;
  panel?: { component?: string; title?: string } | null;
  dir?: string;
}

export default function PluginCenter({ toast }: { toast?: (msg: string, err?: boolean) => void }) {
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [selected, setSelected] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const selectedRef = useRef('');

  const load = useCallback(async (silent = false) => {
    try {
      const list = (await api().plugins.list()) as PluginInfo[];
      const arr = Array.isArray(list) ? list : [];
      setPlugins(arr);
      setSelected((cur) => {
        if (cur && arr.some((p) => p.id === cur)) return cur;
        const preferred = arr.find((p) => p.enabled && p.panel && p.panel.component) || arr[0];
        const next = preferred ? preferred.id : '';
        selectedRef.current = next;
        return next;
      });
    } catch (e: any) {
      if (!silent) toast?.('读取插件列表失败：' + (e?.message || e), true);
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    load();
    const off = api().plugins.onUpdate((e: any) => {
      if (!e) return;
      if (e.pluginId === '__manager__') load(true);
    });
    return () => {
      off && off();
    };
  }, [load]);

  const toggle = async (p: PluginInfo, enabled: boolean) => {
    setBusy((b) => ({ ...b, [p.id]: true }));
    try {
      const list = (await api().plugins.setEnabled(p.id, enabled)) as PluginInfo[];
      if (Array.isArray(list)) setPlugins(list);
      toast?.(`${p.name} 已${enabled ? '启用' : '停用'}`);
    } catch (e: any) {
      toast?.(`${enabled ? '启用' : '停用'}失败：` + (e?.message || e), true);
      load(true);
    } finally {
      setBusy((b) => ({ ...b, [p.id]: false }));
    }
  };

  const reload = async () => {
    setLoading(true);
    try {
      const list = (await api().plugins.reload()) as PluginInfo[];
      if (Array.isArray(list)) setPlugins(list);
      toast?.('已重新扫描插件');
    } catch (e: any) {
      toast?.('重新扫描失败：' + (e?.message || e), true);
    } finally {
      setLoading(false);
    }
  };

  const sel = plugins.find((p) => p.id === selected) || null;
  const panelName = sel ? sel.panel?.component || (sel.id === 'usage-stats' ? 'usage-stats' : '') : '';
  const PanelComp = panelName ? PANEL_COMPONENTS[panelName] : undefined;

  return (
    <div className="plugin-center">
      <div className="plugin-center-head">
        <div>
          <div className="sched-title">插件中心</div>
          <div className="muted">可插拔扩展：内置插件目录 app/plugins，用户插件目录 ~/.cockpit/plugins；停用后对应定时器/面板同步停止。</div>
        </div>
        <div className="spacer" />
        <button className="btn small" onClick={() => load()} disabled={loading}>{loading ? '刷新中…' : '刷新'}</button>
        <button className="btn small" onClick={reload}>重新扫描插件</button>
      </div>
      <div className="plugin-center-body">
        <aside className="plugin-list">
          {plugins.length === 0 && !loading && <div className="muted" style={{ padding: 10 }}>未发现插件。</div>}
          {plugins.map((p) => (
            <div
              key={p.id}
              className={'plugin-item' + (selected === p.id ? ' active' : '') + (p.enabled ? '' : ' disabled')}
              onClick={() => setSelected(p.id)}
            >
              <div className="plugin-item-head">
                <span className="plugin-item-name">{p.name}</span>
                <span className="pill">{p.source === 'builtin' ? '内置' : '用户'}</span>
                <span className="muted mono">v{p.version}</span>
                <div className="spacer" />
                <label className="plugin-toggle" onClick={(e) => e.stopPropagation()} title={p.enabled ? '停用插件' : '启用插件'}>
                  <input
                    type="checkbox"
                    checked={!!p.enabled}
                    disabled={!!busy[p.id] || !!p.error}
                    onChange={(e) => toggle(p, e.target.checked)}
                  />
                  <span>{p.enabled ? '已启用' : '已停用'}</span>
                </label>
              </div>
              {p.description && <div className="plugin-item-desc">{p.description}</div>}
              {p.panel && <div className="plugin-item-panel muted">面板：{p.panel.title || p.panel.component}</div>}
              {p.error && <div className="orch-err">加载失败：{p.error}</div>}
            </div>
          ))}
        </aside>
        <section className="plugin-panel">
          {sel ? (
            !sel.enabled ? (
              <div className="empty">插件「{sel.name}」已停用。在左侧勾选「启用」后可打开面板。</div>
            ) : PanelComp ? (
              <PanelComp toast={toast} />
            ) : panelName ? (
              <div className="empty">插件「{sel.name}」的面板组件未注册：{panelName}</div>
            ) : (
              <div className="empty">插件「{sel.name}」没有 UI 面板，只提供后台能力。</div>
            )
          ) : (
            <div className="empty">选择左侧插件查看。</div>
          )}
        </section>
      </div>
    </div>
  );
}
