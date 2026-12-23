import { useState } from 'react';
import type { MouseEvent } from 'react';
import ContextMenu from './ContextMenu';
import type { MenuItem } from './ContextMenu';

const api = () => window.devdeck;

interface Editor {
  id: string;
  name: string;
}
interface Target {
  path: string;
  label: string;
}

/**
 * 「打开 <编辑器>」按钮：当有多个可打开目录（全栈/工作区）时，
 * 按钮自带下拉，点开即列出目录，选哪个目录就直接用该编辑器打开哪个目录。
 */
export default function EditorOpenButtons({
  editors,
  targets,
  small,
}: {
  editors: Editor[];
  targets: Target[];
  small?: boolean;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  if (!editors.length) return null;

  const open = (p: string, id: string) => {
    if (p) api().tools.openEditor(p, id);
  };

  const onClick = (e: MouseEvent<HTMLButtonElement>, ed: Editor) => {
    if (targets.length <= 1) {
      open(targets[0]?.path || '', ed.id);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const items: MenuItem[] = targets.map((t) => ({
      label: `${t.label}  ·  ${t.path.replace(/^.*\//, '')}`,
      onClick: () => open(t.path, ed.id),
    }));
    setMenu({ x: rect.left, y: rect.bottom + 4, items });
  };

  return (
    <>
      {editors.slice(0, 2).map((ed) => (
        <button
          key={ed.id}
          className={'btn' + (small ? ' small' : '')}
          onClick={(e) => onClick(e, ed)}
          title={targets.length > 1 ? '选择要打开的目录' : `在 ${ed.name} 中打开`}
        >
          打开 {ed.name}
          {targets.length > 1 ? ' ▾' : ''}
        </button>
      ))}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </>
  );
}
