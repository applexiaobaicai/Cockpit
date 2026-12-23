import { useState } from 'react';
import type { MouseEvent } from 'react';
import ContextMenu from './ContextMenu';
import type { MenuItem } from './ContextMenu';

export interface OpenTarget {
  path: string;
  label: string;
  isRoot?: boolean;
}

/**
 * 一个带下拉的按钮：当有多个可打开目录（全栈/工作区）时，
 * 点按钮弹出目录列表，选哪个目录就对哪个目录执行 onPick。
 */
export default function OpenTargetsButton({
  label,
  targets,
  onPick,
  small,
  title,
}: {
  label: string;
  targets: OpenTarget[];
  onPick: (path: string) => void;
  small?: boolean;
  title?: string;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  if (!targets.length) return null;

  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (targets.length <= 1) {
      onPick(targets[0].path);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const items: MenuItem[] = targets.map((t) => ({
      label: `${t.label}  ·  ${t.path.replace(/^.*\//, '')}`,
      onClick: () => onPick(t.path),
    }));
    setMenu({ x: rect.left, y: rect.bottom + 4, items });
  };

  return (
    <>
      <button className={'btn' + (small ? ' small' : '')} onClick={onClick} title={title || label}>
        {label}
        {targets.length > 1 ? ' ▾' : ''}
      </button>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </>
  );
}
