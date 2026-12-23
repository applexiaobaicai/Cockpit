import { useEffect } from 'react';

export interface MenuItem {
  label?: string;
  danger?: boolean;
  disabled?: boolean;
  sep?: boolean;
  onClick?: () => void;
}

export default function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  useEffect(() => {
    const close = () => onClose();
    window.addEventListener('mousedown', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [onClose]);

  const height = items.length * 30 + 12;
  const left = Math.min(x, window.innerWidth - 230);
  const top = Math.min(y, window.innerHeight - height - 10);

  return (
    <div className="context-menu" style={{ left, top }} onMouseDown={(e) => e.stopPropagation()}>
      {items.map((it, i) =>
        it.sep ? (
          <div key={i} className="cm-sep" />
        ) : (
          <div
            key={i}
            className={'cm-item' + (it.danger ? ' danger' : '') + (it.disabled ? ' disabled' : '')}
            onClick={() => {
              if (it.disabled) return;
              onClose();
              it.onClick?.();
            }}
          >
            {it.label}
          </div>
        ),
      )}
    </div>
  );
}
