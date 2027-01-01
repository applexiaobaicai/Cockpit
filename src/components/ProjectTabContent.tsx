import ScriptsPanel from './ScriptsPanel';
import ManifestPanel from './ManifestPanel';
import { PortBadge } from './AppModals';

const api = () => window.devdeck;

interface Props {
  mainView: string;
  tab: string;
  detail: any;
  agg: any;
  selected: string | null;
  toast: (msg: string, err?: boolean) => void;
  procs: any[];
  logs: Record<string, string[]>;
  logTarget: string | null;
  feConfig: any;
  feServerEnv: string;
  beProfiles: any[];
  beFile: string;
  beVals: Record<string, string>;
  beLoading: boolean;
  branches: Record<string, string | null>;
  checks: any;
  tunnels: any[];
  tunnelForm: any;
  lanIPs: any[];
  authHas: boolean;
  ports: Record<string, number>;
  reloadToken: number;
  portTick: number;
  beBuildBusy: boolean;
  beCleanBusy: boolean;
  beBuildRunning: boolean;
  beCleanRunning: boolean;
  logBoxRef: any;
  logStickBottomRef: any;
  beLoadedRef: any;
  setAuthHas: any;
  setAuthReq: any;
  setBeVals: (fn: (v: Record<string, string>) => Record<string, string>) => void;
  setBranchModal: any;
  setEnvFormOpen: any;
  setLogTarget: any;
  setPortTick: (fn: (n: number) => number) => void;
  setPorts: any;
  setTunnelForm: any;
  setTunnels: any;
  procByKey: any;
  refreshProcs: any;
  startAll: any;
  stopAll: any;
  startService: any;
  stopService: any;
  restartService: any;
  buildAndRestartBackend: any;
  cleanBackend: any;
  doSystemCheck: any;
  loadBeProfile: any;
  saveFeServerEnv: any;
  saveFeField: any;
  saveBeField: any;
  savePort: any;
  addProfile: any;
  delProfile: any;
  delEnv: any;
  clean: any;
  startTunnel: any;
}

export default function ProjectTabContent({
  mainView, tab, detail, agg, selected, toast,
  procs, logs, logTarget, feConfig, feServerEnv, beProfiles, beFile, beVals, beLoading,
  branches, checks, tunnels, tunnelForm, lanIPs, authHas, ports, reloadToken, portTick,
  beBuildBusy, beCleanBusy, beBuildRunning, beCleanRunning,
  logBoxRef, logStickBottomRef, beLoadedRef,
  setAuthHas, setAuthReq, setBeVals, setBranchModal, setEnvFormOpen, setLogTarget,
  setPortTick, setPorts, setTunnelForm, setTunnels,
  procByKey, refreshProcs, startAll, stopAll, startService, stopService, restartService,
  buildAndRestartBackend, cleanBackend, doSystemCheck, loadBeProfile, saveFeServerEnv,
  saveFeField, saveBeField, savePort, addProfile, delProfile, delEnv, clean, startTunnel,
}: Props) {
  // 探测到的启停 / 状态脚本：在系统终端里真实执行（与 ManifestPanel 的交互型动作同一通道）
  const runScript = async (cwd: string, command: string, name?: string) => {
    try {
      const r: any = await api().tools.openTerminalRun(cwd, command);
      if (r && r.code !== 0) toast(`打开终端失败：${name || command}（退出码 ${r.code}）`, true);
    } catch (e: any) {
      toast(`打开终端失败：${(e && e.message) || e}`, true);
    }
  };

  // 该探测分组对应的目录已经是清单项目时，动作只由上方 ManifestPanel 渲染，这里不再重复出按钮
  const dupManifestActions = (g: any) => !!agg && Array.isArray(agg.manifests) && agg.manifests.some((m: any) => m.manifestDir === g.dir);

  return (
    <>
      {mainView === 'project' && detail && tab === 'overview' && detail.manifest && (
        <ManifestPanel detail={detail} toast={toast} />
      )}

      {/* 目录聚合视图：点的目录自身不是工程时，展示该目录及子目录里实测到的配置与服务 */}
      {mainView === 'project' && !detail && tab === 'overview' && agg && (
        <>
          {agg.manifests.map((it: any) => (
            <div key={it.manifestDir}>
              <div className="muted mono" style={{ padding: '6px 2px' }}>{it.name} · {it.manifestDir}</div>
              <ManifestPanel detail={it} toast={toast} />
            </div>
          ))}

          {agg.probes.map((g: any) => (
            <div className="card" key={g.dir}>
              <h3>
                {g.name}
                <span className="muted mono" style={{ marginLeft: 8 }}>{g.rel === '.' ? g.dir : g.rel}</span>
              </h3>
              {g.configs.length > 0 && (
                <>
                  <div className="muted">配置</div>
                  {g.configs.map((c: any, i: number) => (
                    <div className="row" key={'c' + i}>
                      <span className="muted" style={{ width: 190 }}>{c.key}</span>
                      <span title={c.value} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 380 }}>{c.value}</span>
                      <span className="muted mono" title={c.evidence}>{c.evidence}</span>
                    </div>
                  ))}
                </>
              )}
              {g.services.length > 0 && (
                <>
                  <div className="muted">服务</div>
                  {g.services.map((s: any, i: number) => (
                    <div className="row" key={'s' + i}>
                      <span
                        className={'dot ' + (s.listening === true ? 'run' : 'stop')}
                        title={s.listening === true ? '端口正在监听' : s.listening === false ? '端口未监听' : '端口状态未探测'}
                      />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 280 }}>{s.name}</span>
                      <span className="mono">{s.port != null ? ':' + s.port : '端口未声明'}</span>
                      <span className="muted">
                        {s.listening === true
                          ? `监听中${s.listenProc ? '（' + s.listenProc + (s.listenPid ? ' ' + s.listenPid : '') + '）' : ''}`
                          : s.listening === false
                            ? '未监听'
                            : '未探测'}
                      </span>
                      <span className="muted mono" title={s.evidence}>{s.evidence}</span>
                      {!dupManifestActions(g) && g.actions.length === 0 && <span className="muted">只读展示（无可执行动作）</span>}
                    </div>
                  ))}
                </>
              )}
              {!dupManifestActions(g) && g.actions.length > 0 && (
                <>
                  <div className="muted">脚本（在终端运行）</div>
                  {g.actions.map((a: any, i: number) => (
                    <div className="row" key={'a' + i}>
                      <span>{a.label} · {a.name}</span>
                      <span className="muted mono" title={a.evidence}>{a.evidence}</span>
                      <button className="btn small" onClick={() => runScript(a.cwd, a.command, a.name)}>在终端打开</button>
                    </div>
                  ))}
                </>
              )}
              {!dupManifestActions(g) && g.services.length === 0 && g.actions.length === 0 && (
                <div className="muted">只读展示 · 无可执行动作</div>
              )}
            </div>
          ))}

          {agg.manifests.length === 0 && agg.probes.length === 0 && (
            <div className="card">
              <h3>该目录下未探测到服务或配置</h3>
              <div className="muted">
                已扫描 <span className="mono">{agg.dir}</span> 及其子目录（最多 3 层），没有找到可识别的配置或服务（Dockerfile、web 服务器配置、数据库配置、.env、启停脚本等）。
              </div>
            </div>
          )}

          <div className="muted" style={{ padding: '6px 2px' }}>
            目录扫描：{agg.dir} · 服务/配置分组 {agg.probes.length} 个 · 工程面板 {agg.manifests.length} 个 · 检查 {agg.scanned} 个子目录 · 耗时 {agg.elapsedMs}ms
            {agg.truncated ? '（已达扫描上限，结果可能不完整）' : ''}
            {agg.error ? ` · ${agg.error}` : ''}
          </div>
        </>
      )}

      {mainView === 'project' && detail && tab === 'overview' && !detail.manifest && (
        <>
          <div className="card">
            <h3>服务</h3>
            <div style={{ marginBottom: 10, display: 'flex', gap: 8 }}>
              <button className="btn primary" onClick={startAll}>一键启动全套</button>
              {detail.backendDir && (
                <>
                  <button className="btn" disabled={beBuildBusy || beBuildRunning || beCleanRunning} onClick={buildAndRestartBackend} title="编译后端（mvn install）成功后自动重启后端">
                    {beBuildBusy || beBuildRunning ? '编译中…' : '后端·编译并重启'}
                  </button>
                  <button className="btn" disabled={beCleanBusy || beCleanRunning || beBuildRunning} onClick={cleanBackend} title="清理后端编译产物（mvn clean）。若后端正在运行会先停止">
                    {beCleanBusy || beCleanRunning ? '清理中…' : '后端·Clean'}
                  </button>
                </>
              )}
              <button className="btn" onClick={stopAll}>停止全部</button>
              <button className="btn" onClick={refreshProcs}>刷新状态</button>
            </div>
            {detail.services.map((svc: any) => {
              const st = procByKey(svc.key);
              const running = st?.status === 'running';
              const port = running && st?.port ? st.port : (ports[svc.key] ?? svc.port);
              return (
                <div className="row" key={svc.key}>
                  <span className={'dot ' + (running ? 'run' : st?.status === 'stopping' ? 'err' : 'stop')} />
                  <div className="name">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span>{svc.name}</span>
                      {svc.port || ports[svc.key] ? (
                        <input
                          className="port-input"
                          type="number"
                          min={1}
                          max={65535}
                          disabled={running}
                          value={port ?? ''}
                          onChange={(e) => {
                            const n = parseInt(e.target.value, 10);
                            if (Number.isFinite(n)) setPorts({ ...ports, [svc.key]: n });
                            else setPorts({ ...ports, [svc.key]: 0 as any });
                          }}
                          onBlur={(e) => savePort(svc.key, e.target.value)}
                        />
                      ) : null}
                    </div>
                    <div className="muted mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 620 }}>{svc.command}</div>
                  </div>
                  {running ? (
                    <>
                      <span className="muted">pid {st.pid}</span>
                      <button className="btn small" onClick={() => restartService(st.id, svc.name)}>重启</button>
                      <button className="btn small danger" onClick={() => stopService(st.id, svc.name)}>停止</button>
                    </>
                  ) : (
                    <button className="btn small primary" onClick={() => startService(svc)}>启动</button>
                  )}
                  {port ? (
                    <PortBadge
                      port={Number(port)}
                      tick={portTick}
                      toast={toast}
                      onFreed={() => { refreshProcs(); setPortTick((n) => n + 1); }}
                    />
                  ) : null}
                </div>
              );
            })}
          </div>
          <div className="card">
            <h3>工程信息</h3>
            <div className="row"><span className="muted" style={{ width: 90 }}>类型</span><span>{detail.type}</span></div>
            <div className="row">
              <span className="muted" style={{ width: 90 }}>当前分支</span>
              <span className="mono">{selected ? (branches[selected] || '—') : '—'}</span>
              <div className="spacer" />
              {selected && <button className="btn small" onClick={() => setBranchModal(selected)}>切换/管理分支…</button>}
            </div>
            <div className="row"><span className="muted" style={{ width: 90 }}>前端目录</span><span className="mono">{detail.frontendDir || '—'}</span></div>
            <div className="row"><span className="muted" style={{ width: 90 }}>后端目录</span><span className="mono">{detail.backendDir || '—'}</span></div>
            <div className="row"><span className="muted" style={{ width: 90 }}>Node 版本</span><span>{detail.nodeVersion || '未指定（用系统默认）'}</span></div>
            <div className="row"><span className="muted" style={{ width: 90 }}>包管理器</span><span>{detail.packageManager}</span></div>
          </div>
        </>
      )}

      {mainView === 'project' && detail && tab === 'frontend' && (
        <div className="card">
          <h3>前端环境配置（local.mjs / env.local.mjs）</h3>
          {!feConfig?.available && <div className="muted">未找到 {detail.frontendDir}/config/local.mjs</div>}
          {feConfig?.available && (
            <>
              <label className="field">
                <span>server_env（写入 env.local.mjs）</span>
                <select value={feServerEnv} onChange={(e) => saveFeServerEnv(e.target.value)}>
                  {feConfig.envs.map((env: any) => (
                    <option key={env.key} value={env.key}>{env.key} — {env.url || ''}</option>
                  ))}
                </select>
              </label>
              <div style={{ display: 'flex', gap: 8, margin: '4px 0 10px' }}>
                <button className="btn primary" onClick={() => setEnvFormOpen(true)}>＋ 新建环境</button>
              </div>
              <table>
                <thead><tr><th>环境</th><th>url</th><th>openapiUrl</th><th>mock</th><th>needLogin</th><th>操作</th></tr></thead>
                <tbody>
                  {feConfig.envs.map((env: any) => (
                    <tr key={env.key} style={env.key === feServerEnv ? { background: 'var(--bg3)' } : undefined}>
                      <td>{env.key}</td>
                      <td><input style={{ width: 220 }} defaultValue={env.url || ''} onBlur={(e) => e.target.value !== env.url && saveFeField(env.key, 'url', e.target.value)} /></td>
                      <td><input style={{ width: 220 }} defaultValue={env.openapiUrl || ''} onBlur={(e) => e.target.value !== env.openapiUrl && saveFeField(env.key, 'openapiUrl', e.target.value)} /></td>
                      <td>{String(env.mock)}</td>
                      <td>{String(env.needLogin)}</td>
                      <td><button className="btn small danger" onClick={() => delEnv(env.key)}>删除</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="muted" style={{ marginTop: 8 }}>提示：修改字段会写回 local.mjs（首次修改保留 .devdeck.bak 备份）。</div>
            </>
          )}
        </div>
      )}

      {mainView === 'project' && detail && tab === 'backend' && (
        <div className="card">
          <h3>后端环境配置（application-*.yml）</h3>
          {!beProfiles.length && <div className="muted">未发现 application-*.yml（后端目录：{detail.backendDir || '—'}）</div>}
          {beProfiles.length > 0 && (
            <>
              <label className="field" style={{ maxWidth: 320 }}>
                <span>Profile 文件</span>
                <select value={beFile} onChange={(e) => loadBeProfile(detail.backendDir, e.target.value)}>
                  {beProfiles.map((p: any) => <option key={p.file} value={p.file}>{p.file}</option>)}
                </select>
              </label>
              <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                <button className="btn primary" onClick={addProfile}>＋ 新建 Profile</button>
                <button className="btn danger" onClick={delProfile}>删除当前 Profile</button>
              </div>
              <div className="grid2">
                {[
                  ['spring.datasource.url', '数据库 URL'],
                  ['spring.datasource.username', '数据库用户名'],
                  ['spring.datasource.password', '数据库密码'],
                  ['spring.data.redis.host', 'Redis Host'],
                  ['spring.data.redis.port', 'Redis Port'],
                  ['spring.data.redis.password', 'Redis 密码'],
                  ['server.port', '服务端口'],
                  ['auth.enabled', 'auth.enabled'],
                ].map(([key, label]) => (
                  <label className="field" key={key}>
                    <span>{label}</span>
                    <input
                      value={beVals[key] ?? ''}
                      disabled={beLoading}
                      placeholder={beLoading ? '读取中…' : ''}
                      onChange={(e) => setBeVals((v) => ({ ...v, [key]: e.target.value }))}
                      onBlur={(e) => {
                        if ((beLoadedRef.current[key] ?? '') !== e.target.value) saveBeField(key, e.target.value);
                      }}
                    />
                  </label>
                ))}
              </div>
              <div className="muted">启动「后端·运行 / 迁移 / 编译并重启」时会用这些值作为环境变量注入；切换 Profile 会即时生效。</div>
            </>
          )}
        </div>
      )}

      {mainView === 'project' && detail && tab === 'logs' && (
        <div className="logs-panel">
          <div className="logs-panel-toolbar">
            {procs.filter((p) => p.project === selected).map((p) => (
              <button key={p.id} className={'btn small' + (logTarget === p.id ? ' primary' : '')} onClick={() => setLogTarget(p.id)}>
                {p.name} {p.status === 'running' ? '●' : '○'}
              </button>
            ))}
            {procs.filter((p) => p.project === selected).length === 0 && <span className="muted">暂无运行中的服务，去「服务」启动。</span>}
          </div>
          <div
            className="logbox"
            ref={logBoxRef}
            onScroll={() => {
              const el = logBoxRef.current;
              if (!el) return;
              logStickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
            }}
          >
            {(logTarget ? logs[logTarget] || [] : []).map((l, i) => (
              <div key={i} className={/error|exception|failed/i.test(l) ? 'err' : /warn/i.test(l) ? 'warn' : ''}>{l}</div>
            ))}
          </div>
        </div>
      )}

      {mainView === 'project' && detail && tab === 'tools' && (
        <>
          <div className="card">
            <h3>清理构建缓存</h3>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn" onClick={() => clean(['node_modules'])}>清理 node_modules</button>
              <button className="btn" onClick={() => clean(['target'])}>清理 target</button>
              <button className="btn" onClick={() => clean(['dist'])}>清理 dist</button>
            </div>
          </div>
          <div className="card">
            <h3>操作密码（删除/移动授权）</h3>
            <div className="muted" style={{ marginBottom: 8 }}>
              当前状态：{authHas ? '已设置密码（破坏性操作需输入密码）' : '未设置（首次执行时会要求设置）'}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn" onClick={() => setAuthReq({ mode: 'set', reason: '设置/修改操作密码' })}>
                {authHas ? '修改操作密码' : '设置操作密码'}
              </button>
              {authHas && (
                <button className="btn danger" onClick={async () => { await api().auth.clear(); setAuthHas(false); toast('已清除操作密码'); }}>
                  清除操作密码
                </button>
              )}
            </div>
          </div>
          <div className="card">
            <h3>局域网地址</h3>
            {lanIPs.map((x) => <div key={x.ip} className="mono">{x.iface}: {x.ip}</div>)}
          </div>
        </>
      )}

      {mainView === 'project' && detail && tab === 'scripts' && (
        <ScriptsPanel
          projectDir={selected || detail.dir}
          reloadToken={reloadToken}
          toast={toast}
        />
      )}

      {mainView === 'project' && detail && tab === 'tunnels' && (
        <>
          <div className="card">
            <h3>新建 SSH 隧道</h3>
            <div className="grid2">
              {[
                ['name', '名称'], ['sshHost', '跳板机 Host'], ['sshPort', '跳板机 Port'], ['sshUser', '跳板机用户'],
                ['sshPassword', '跳板机密码'], ['localPort', '本地端口'], ['remoteHost', '目标 Host'], ['remotePort', '目标 Port'],
              ].map(([k, label]) => (
                <label className="field" key={k}>
                  <span>{label}</span>
                  <input type={k.toLowerCase().includes('password') ? 'password' : 'text'} value={tunnelForm[k]} onChange={(e) => setTunnelForm({ ...tunnelForm, [k]: e.target.value })} />
                </label>
              ))}
            </div>
            <button className="btn primary" onClick={startTunnel}>启动隧道</button>
          </div>
          <div className="card">
            <h3>隧道列表</h3>
            {tunnels.length === 0 && <div className="muted">暂无</div>}
            {tunnels.map((t) => (
              <div className="row" key={t.id}>
                <span className={'dot ' + (t.status === 'running' ? 'run' : 'stop')} />
                <div className="name">{t.name} <span className="muted mono">{t.cfg.localPort} → {t.cfg.remoteHost}:{t.cfg.remotePort}</span></div>
                {t.status === 'running' ? (
                  <button className="btn small danger" onClick={async () => { await api().tunnel.stop(t.id); setTunnels(await api().tunnel.list()); }}>停止</button>
                ) : (
                  <button className="btn small primary" onClick={async () => { await api().tunnel.start(t.cfg); setTunnels(await api().tunnel.list()); }}>启动</button>
                )}
                <button className="btn small" title="删除该隧道配置" onClick={async () => { await api().tunnel.remove(t.id); setTunnels(await api().tunnel.list()); }}>删除</button>
              </div>
            ))}
          </div>
        </>
      )}

      {mainView === 'project' && tab === 'system' && (
        <div className="card">
          <h3>本机环境自检</h3>
          <button className="btn primary" onClick={doSystemCheck}>开始检测</button>
          {checks && (
            <table style={{ marginTop: 10 }}>
              <thead><tr><th>组件</th><th>状态</th><th>版本</th></tr></thead>
              <tbody>
                {Object.entries(checks).map(([k, v]: any) => (
                  <tr key={k}><td>{k}</td><td><span className={'pill ' + (v.ok ? 'ok' : 'bad')}>{v.ok ? 'OK' : '缺失'}</span></td><td className="mono">{v.version}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </>
  );
}
