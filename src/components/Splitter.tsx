import type { PointerEvent as ReactPointerEvent } from 'react';

interface Props {
  /** 拖动时回调，参数为当前指针 clientX */
  onResize: (clientX: number) => void;
  /** 双击复位 */
  onReset?: () => void;
  className?: string;
  title?: string;
}

export default function Splitter({ onResize, onReset, className, title }: Props) {
  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    document.body.classList.add('resizing');
    const move = (ev: PointerEvent) => onResize(ev.clientX);
    const up = (ev: PointerEvent) => {
      try {
        el.releasePointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.body.classList.remove('resizing');
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  return (
    <div
      className={'splitter' + (className ? ' ' + className : '')}
      onPointerDown={down}
      onDoubleClick={() => onReset?.()}
      title={title || '拖动调整宽度，双击复位'}
    />
  );
}
