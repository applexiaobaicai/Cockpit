import { useCallback, useEffect, useState } from 'react';
import { errText, failToast } from '../utils/toast';

const api = () => window.devdeck;

interface Props {
  detail: any;
  toast: (msg: string, err?: boolean) => void;
}

interface Probe {
  running: boolean | null;
  code: number | null;
  output: string;
  busy: boolean;
  checkedAt: number | null;
  err: string;
}

const EMPTY_PROBE: Probe = { running: null, code: null, output: '', busy: false, checkedAt: null, err: '' };

/** 清单型（脚本型）项目面板：服务与动作全部来自 cockpit.project.json，交互型动作只在终端打开 */
export default function ManifestPanel({ detail, toast }: Props) {
  const services: any[] = detail.manifestServices || [];
  const actions: any[] = detail.manifestActions || [];
  const [probes, setProbes] = useState<Record<string, Probe>>({});
  // 命令执行后重新读取的端口（portFile 可能刚被脚本写入）；键存在即以它为准
  const [ports, setPorts] = useState<Record<string, number | null>>({});

  const patch = useCallback((key: string, p: Partial<Probe>) => {
    setProbes((prev) => ({ ...prev, [key]: { ...EMPTY_PROBE, ...(prev[key] || {}), ...p } }));
  }, []);

  const run = useCallback(
    async (key: string, action: 'start' | 'stop' | 'status') => {
      patch(key, { busy: true });
      try {
        const r: any = await api().manifest.run({ dir: detail.dir, key, action });
        setPorts((prev) => ({ ...prev, [key]: r?.port ?? null }));
        if (action === 'status') {
          patch(key, {
            busy: false,
            running: r?.code === 0,
            code: r?.code ?? null,
            output: r?.output || '',
            checkedAt: Date.now(),
            err: '',
          });
        } else {
          patch(key, { busy: false });
        }
        return r;
      } catch (e: any) {
        patch(key, { busy: false });
        throw e;
      }
    },
    [detail.dir, patch],
  );

  // 状态探测：清单里声明的 status 命令退出码 0 = 运行中，非 0 = 未运行
  const probe = useCallback(
    async (key: string) => {
      patch(key, { busy: true });
      try {
        const r: any = await api().manifest.run({ dir: detail.dir, key, action: 'status' });
        setPorts((prev) => ({ ...prev, [key]: r?.port ?? null }));
        patch(key, { busy: false, running: r?.code === 0, code: r?.code ?? null, output: r?.output || '', checkedAt: Date.now(), err: '' });
      } catch (e: any) {
        patch(key, { busy: false, running: null, code: null, checkedAt: Date.now(), err: errText(e) });
      }
    },
    [detail.dir, patch],
  );

  // 选中项目 / 清单变化时清空旧状态并自动探测一次（只跑清单声明的 status，不碰交互型动作）
  useEffect(() => {
    setProbes({});
    setPorts({});
    for (const s of detail.manifestServices || []) {
      if (s.status) probe(s.key);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.dir, detail.manifestFile]);

  const doServiceAction = async (svc: any, action: 'start' | 'stop') => {
    const label = action === 'start' ? '启动' : '停止';
    try {
      const r: any = await run(svc.key, action);
      if (r?.code === 0) toast(`${label}命令已执行：${svc.name}${r?.port ? ' :' + r.port : ''}`);
      else toast(`${label}命令失败：${svc.name}（退出码 ${r?.code}）`, true);
      if (svc.status) await probe(svc.key);
    } catch (e: any) {
      failToast(toast, label, e);
    }
  };

  const openInTerminal = async (cwd: string, command: string, name?: string) => {
    try {
      const r: any = await api().tools.openTerminalRun(cwd, command);
      if (r && r.code !== 0) toast(`打开终端失败：${name || command}（退出码 ${r.code}）`, true);
    } catch (e: any) {
      failToast(toast, '打开终端', e);
    }
  };

  const errors: string[] = detail.manifestErrors || [];
  const warnings: string[] = detail.manifestWarnings || [];

  return (
    <>
      {(errors.length > 0 || warnings.length > 0) && (
        <div className="card">
          <h3>清单问题（{detail.manifestFile || 'cockpit.project.json'}）</h3>
          {errors.map((msg, i) => (
            <div className="row" key={'e' + i}>
              <span className="dot err" />
              <span>{msg}</span>
            </div>
          ))}
          {warnings.map((msg, i) => (
            <div className="row" key={'w' + i}>
              <span className="dot stop" />
              <span className="muted">{msg}</span>
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <h3>服务</h3>
        {detail.needsHosts && (
          <div className="muted" style={{ marginBottom: 8 }}>
            该项目声明了需要人工授权的系统级前置条件（如 /etc/hosts
            映射）：座舱不会自动修改系统文件，首次请用下方「交互型动作」在终端里完成。
          </div>
        )}
        <div style={{ marginBottom: 10, display: 'flex', gap: 8 }}>
          <button
            className="btn"
            onClick={() => {
              let n = 0;
              for (const s of services) {
                if (!s.status) continue;
                n += 1;
                probe(s.key);
              }
              if (!n) toast('清单里没有声明状态探测命令（status）');
            }}
          >
            刷新状态
          </button>
        </div>
        {!services.length && <div className="muted">清单里没有声明服务</div>}
        {services.map((svc) => {
          const pr = probes[svc.key];
          const running = pr ? pr.running : null;
          const busy = !!pr?.busy;
          const port = svc.key in ports ? ports[svc.key] : svc.port;
          return (
            <div className="row" key={svc.key} style={{ alignItems: 'flex-start' }}>
              <span
                className={'dot ' + (running === true ? 'run' : pr?.err ? 'err' : 'stop')}
                title={running === true ? '运行中' : running === false ? '未运行' : '未探测'}
                style={{ marginTop: 6 }}
              />
              <div className="name">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span>{svc.name}</span>
                  {svc.kind && <span className="badge">{svc.kind}</span>}
                  <span className="muted">
                    {busy ? '执行中…' : running === true ? '运行中' : running === false ? '未运行' : '未探测'}
                    {pr?.checkedAt ? ` · ${new Date(pr.checkedAt).toLocaleTimeString()}` : ''}
                  </span>
                  <span className="muted mono">
                    {port != null ? `:${port}` : svc.portFile ? `端口未知（${svc.portFile} 未就绪）` : '未声明端口'}
                  </span>
                </div>
                <div
                  className="muted mono"
                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 620 }}
                  title={svc.cwd}
                >
                  cwd: {svc.cwd}
                </div>
                {(['start', 'stop', 'status'] as const).map((k) =>
                  svc[k] ? (
                    <div
                      className="muted mono"
                      key={k}
                      style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 620 }}
                      title={svc[k]}
                    >
                      {k}: {svc[k]}
                    </div>
                  ) : null,
                )}
                {svc.hint && <div className="muted">{svc.hint}</div>}
                {pr?.err && (
                  <div className="muted" style={{ color: 'var(--red)' }}>
                    探测失败：{pr.err}
                  </div>
                )}
                {pr?.output ? (
                  <details>
                    <summary className="muted" style={{ cursor: 'pointer' }}>
                      命令输出
                    </summary>
                    <pre className="muted mono" style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto', margin: '6px 0 0' }}>
                      {pr.output}
                    </pre>
                  </details>
                ) : null}
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                {svc.start && (
                  <button className="btn small primary" disabled={busy} onClick={() => doServiceAction(svc, 'start')}>
                    启动
                  </button>
                )}
                {svc.stop && (
                  <button className="btn small danger" disabled={busy} onClick={() => doServiceAction(svc, 'stop')}>
                    停止
                  </button>
                )}
                {svc.status && (
                  <button className="btn small" disabled={busy} onClick={() => probe(svc.key)}>
                    刷新状态
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {actions.length > 0 && (
        <div className="card">
          <h3>交互型动作（只能在终端里打开）</h3>
          <div className="muted" style={{ marginBottom: 8 }}>
            这些命令会等待按键或弹出系统授权框，座舱不会静默执行，只提供「在终端打开」。
          </div>
          {actions.map((a) => (
            <div className="row" key={a.key}>
              <div className="name">
                <div>{a.name}</div>
                <div
                  className="muted mono"
                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 620 }}
                  title={`${a.cwd} · ${a.command}`}
                >
                  {a.cwd} · {a.command}
                </div>
                {a.hint && <div className="muted">{a.hint}</div>}
              </div>
              <button className="btn small" onClick={() => openInTerminal(a.cwd || detail.dir, a.command, a.name)}>
                在终端打开
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <h3>工程信息</h3>
        <div className="row">
          <span className="muted" style={{ width: 90 }}>
            类型
          </span>
          <span>{detail.type}（清单型 / 脚本型）</span>
        </div>
        <div className="row">
          <span className="muted" style={{ width: 90 }}>
            清单
          </span>
          <span className="mono">{detail.manifestFile}</span>
        </div>
        <div className="row">
          <span className="muted" style={{ width: 90 }}>
            项目目录
          </span>
          <span className="mono">{detail.dir}</span>
        </div>
        {detail.hint && (
          <div className="row">
            <span className="muted" style={{ width: 90 }}>
              提示
            </span>
            <span>{detail.hint}</span>
          </div>
        )}
      </div>
    </>
  );
}
