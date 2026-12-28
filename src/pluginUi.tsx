import type { ComponentType } from 'react';

type UiModule = { default?: ComponentType<any> };

/**
 * 插件 UI 注册表（构建期静态打包，不做运行期热加载）
 *
 * - 面板组件：plugins/<pluginId>/ui/<component>.tsx，由该插件 plugin.json 的 panel.component 声明组件名
 * - 宿主挂载点组件：plugins/<pluginId>/ui/slots/<slotName>.tsx，按宿主定义的槽位名注册
 *
 * 宿主侧不含任何插件 id 映射：插件新增/改名只改插件自己的目录与 plugin.json。
 */
const panelModules = import.meta.glob<UiModule>('/plugins/*/ui/*.tsx', { eager: true });
const slotModules = import.meta.glob<UiModule>('/plugins/*/ui/slots/*.tsx', { eager: true });

const panels: Record<string, ComponentType<any>> = {};
for (const [path, mod] of Object.entries(panelModules)) {
  const m = /^\/plugins\/([^/]+)\/ui\/([^/]+)\.tsx$/.exec(path);
  if (!m || !mod || !mod.default) continue;
  panels[m[1] + '/' + m[2]] = mod.default;
}

const slots: Record<string, ComponentType<any>[]> = {};
for (const [path, mod] of Object.entries(slotModules)) {
  const m = /^\/plugins\/[^/]+\/ui\/slots\/([^/]+)\.tsx$/.exec(path);
  if (!m || !mod || !mod.default) continue;
  const name = m[1];
  if (!slots[name]) slots[name] = [];
  slots[name].push(mod.default);
}

/** 取某插件声明的面板组件；未声明或未构建进宿主时返回 undefined */
export function getPanelComponent(pluginId: string, component: string): ComponentType<any> | undefined {
  return panels[pluginId + '/' + component];
}

/** 宿主挂载点：渲染所有插件注入到该槽位的组件（槽位名由宿主定义，不含插件 id） */
export function PluginSlot({ name, props }: { name: string; props?: Record<string, any> }) {
  const list = slots[name];
  if (!list || !list.length) return null;
  return (
    <>
      {list.map((C, i) => (
        <C key={i} {...props} />
      ))}
    </>
  );
}
