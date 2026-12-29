import { useEffect, useState } from 'react';
import '../token-throughput.css';

const api = () => window.devdeck;

/**
 * token-throughput 插件向宿主 OrchestratorConsole 头部挂载点（slot: orchestratorHeader）注入的轻量指标。
 * 数据只走本插件自己的 getThroughput 通道，不解析日志；宿主不感知插件 id。
 */
export default function OrchestratorHeaderThroughput({ conductorId }: { conductorId?: string }) {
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
          conductorId: conductorId || 'conductor',
          window: 15,
        });
        if (alive) {
          const next = r && typeof r === 'object' ? r : null;
          // 值未变化就不 setState（避免每 2s 一次无意义重渲染）
          setTps((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        }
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
  }, [conductorId]);

  // 头部 token 吞吐量指标展示值：idle / 无数据 / 非数值 → 显示 —
  const tpsOk = !!tps && !tps.idle && typeof tps.nowTokensPerSec === 'number' && Number.isFinite(tps.nowTokensPerSec);
  const tpsText = tpsOk ? `⟳ ${Math.round((tps!.nowTokensPerSec as number) * 10) / 10} tokens/s` : '—';
  const tpsTitle = tpsOk
    ? `tokens 实时吞吐量：${tps!.windowSec || 15}s 窗口 · 活跃运行 ${(tps!.activeRuns || []).length} 个（来自 token-throughput 插件）`
    : 'tokens 实时吞吐量：暂无数据（最近 15s 窗口无 usage 行，或 token-throughput 插件未启用）';

  return (
    <span className={'tput-header-metric' + (tpsOk ? ' on' : '')} title={tpsTitle}>
      {tpsText}
    </span>
  );
}
