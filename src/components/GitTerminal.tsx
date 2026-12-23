import { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Unicode11Addon } from '@xterm/addon-unicode11';

const api = () => window.devdeck;

const THEME = {
  background: '#0f0f12',
  foreground: '#e8e8ea',
  cursor: '#4f8cff',
  selectionBackground: '#3a3a48',
};

interface Props {
  dir: string;
  /** 拿到“把命令写进终端并回车”的函数 */
  onReady?: (run: (cmd: string) => void) => void;
}

/** Git 侧栏底部的内嵌终端：在 dir 目录下开一个真实登录 shell */
export default function GitTerminal({ dir, onReady }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    const sessionIdRef = { current: null as string | null };

    const term = new Terminal({
      fontFamily:
        "'Sarasa Mono SC', 'Noto Sans Mono CJK SC', 'JetBrainsMono Nerd Font', 'Hack Nerd Font', 'MesloLGS NF', 'SF Mono', Menlo, Monaco, 'PingFang SC', monospace",
      fontSize: 12,
      lineHeight: 1.3,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 5000,
      theme: THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    try {
      term.loadAddon(new WebLinksAddon());
    } catch {
      /* ignore */
    }
    try {
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = '11';
    } catch {
      /* ignore */
    }
    term.open(host);

    let raf = 0;
    const fitNow = () => {
      try {
        fit.fit();
      } catch {
        /* ignore */
      }
      const id = sessionIdRef.current;
      if (id) api().pty.resize(id, term.cols, term.rows);
    };
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        fitNow();
      });
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(host);

    const onData = term.onData((d) => {
      const id = sessionIdRef.current;
      if (id) api().pty.write(id, d);
    });
    const offData = api().onPtyData((e: any) => {
      if (e.id === sessionIdRef.current) term.write(e.data);
    });

    onReady?.((cmd: string) => {
      const id = sessionIdRef.current;
      if (!id) return;
      api().pty.write(id, cmd + '\r');
      term.focus();
    });

    (async () => {
      try {
        const s = await api().pty.create({
          project: 'git-console:' + dir,
          cwd: dir,
          kind: 'shell',
          cols: term.cols || 80,
          rows: term.rows || 20,
        });
        if (disposed) {
          api().pty.remove(s.id);
          return;
        }
        sessionIdRef.current = s.id;
        setTimeout(fitNow, 60);
        term.focus();
      } catch (e: any) {
        term.write('\r\n[打开终端失败] ' + (e?.message || e) + '\r\n');
      }
    })();

    return () => {
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      onData.dispose();
      offData();
      ro.disconnect();
      const id = sessionIdRef.current;
      if (id) api().pty.remove(id);
      term.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dir]);

  return <div className="git-term" ref={hostRef} />;
}
