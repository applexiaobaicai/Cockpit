import { useEffect, useState } from 'react';
import { Modal } from './Modal';
import { failToast } from '../utils/toast';

const api = () => window.devdeck;

export function PromptModal({ d, onClose }: { d: any; onClose: () => void }) {
  const [v, setV] = useState(d.value);
  const submit = () => {
    d.onOk(String(v).trim());
    onClose();
  };
  return (
    <Modal
      title={d.title}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" onClick={submit}>{d.ok || '确定'}</button>
        </>
      }
    >
      <label className="field">
        <span>{d.label}</span>
        <input autoFocus value={v} placeholder={d.placeholder} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
      </label>
    </Modal>
  );
}

export function CloneModal({ form, roots, onDone, onClose }: { form: any; roots: string[]; onDone: (f: any) => void; onClose: () => void }) {
  const [f, setF] = useState(form);
  const submit = () => onDone(f);
  return (
    <Modal
      title="从远程拉取工程"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={!f.url || !f.dest} onClick={submit}>拉取</button>
        </>
      }
    >
      <label className="field">
        <span>git 地址（可只输入 org/repo，用下方前缀补全）</span>
        <input autoFocus value={f.url} placeholder="http://git.local.com:3000/AirEdgeSoft/airedge.git 或 AirEdgeSoft/airedge.git" onChange={(e) => setF({ ...f, url: e.target.value })} />
      </label>
      <label className="field">
        <span>仓库前缀（可选）</span>
        <input value={f.base} onChange={(e) => setF({ ...f, base: e.target.value })} />
      </label>
      <label className="field">
        <span>目标目录（须在工作区内）</span>
        <input value={f.dest} list="devdeck-roots" onChange={(e) => setF({ ...f, dest: e.target.value })} />
        <datalist id="devdeck-roots">
          {roots.map((r) => <option key={r} value={r} />)}
        </datalist>
      </label>
      <label className="field">
        <span>文件夹名（可选，默认取仓库名）</span>
        <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      </label>
    </Modal>
  );
}

export function PasswordModal({ mode, reason, onDone }: { mode: 'verify' | 'set'; reason: string; onDone: (ok: boolean) => void }) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [err, setErr] = useState('');
  const submit = async () => {
    if (mode === 'verify') {
      const ok = await api().auth.verify(pw);
      if (!ok) {
        setErr('密码错误');
        return;
      }
      onDone(true);
    } else {
      if (!pw) {
        setErr('密码不能为空');
        return;
      }
      if (pw !== pw2) {
        setErr('两次输入不一致');
        return;
      }
      await api().auth.set(pw);
      onDone(true);
    }
  };
  return (
    <Modal
      title={mode === 'verify' ? '操作授权' : '设置操作密码'}
      onClose={() => onDone(false)}
      footer={
        <>
          <button className="btn" onClick={() => onDone(false)}>取消</button>
          <button className="btn primary" onClick={submit}>{mode === 'verify' ? '授权执行' : '保存并执行'}</button>
        </>
      }
    >
      <div className="muted" style={{ marginBottom: 10 }}>
        即将执行：{reason}。{mode === 'verify' ? '请输入操作密码以授权。' : '首次使用，请设置操作密码（用于删除/移动等操作的确认）。'}
      </div>
      <label className="field">
        <span>操作密码</span>
        <input autoFocus type="password" value={pw} onChange={(e) => { setPw(e.target.value); setErr(''); }} onKeyDown={(e) => e.key === 'Enter' && submit()} />
      </label>
      {mode === 'set' && (
        <label className="field">
          <span>确认密码</span>
          <input type="password" value={pw2} onChange={(e) => { setPw2(e.target.value); setErr(''); }} onKeyDown={(e) => e.key === 'Enter' && submit()} />
        </label>
      )}
      {err && <div style={{ color: 'var(--red)', fontSize: 12 }}>{err}</div>}
    </Modal>
  );
}

export function EnvFormModal({ onDone, onClose }: { onDone: (env: any) => void; onClose: () => void }) {
  const [f, setF] = useState({ key: '', url: '', openapiUrl: '', clientId: 'ae2-1', mock: false, needLogin: false });
  return (
    <Modal
      title="新建前端环境"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={!f.key} onClick={() => onDone(f)}>创建</button>
        </>
      }
    >
      <label className="field">
        <span>环境名 key（如 test38）</span>
        <input autoFocus value={f.key} onChange={(e) => setF({ ...f, key: e.target.value })} />
      </label>
      <label className="field">
        <span>url</span>
        <input value={f.url} placeholder="http://127.0.0.1:8088" onChange={(e) => setF({ ...f, url: e.target.value })} />
      </label>
      <label className="field">
        <span>openapiUrl</span>
        <input value={f.openapiUrl} placeholder="http://127.0.0.1:8088/plm" onChange={(e) => setF({ ...f, openapiUrl: e.target.value })} />
      </label>
      <label className="field">
        <span>clientId</span>
        <input value={f.clientId} onChange={(e) => setF({ ...f, clientId: e.target.value })} />
      </label>
      <div style={{ display: 'flex', gap: 20, marginTop: 4 }}>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
          <input style={{ width: 'auto' }} type="checkbox" checked={f.mock} onChange={(e) => setF({ ...f, mock: e.target.checked })} /> mock
        </label>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
          <input style={{ width: 'auto' }} type="checkbox" checked={f.needLogin} onChange={(e) => setF({ ...f, needLogin: e.target.checked })} /> needLogin
        </label>
      </div>
    </Modal>
  );
}

export function PortBadge({
  port,
  tick,
  toast,
  onFreed,
}: {
  port: number;
  tick?: number;
  toast?: (msg: string, err?: boolean) => void;
  onFreed?: () => void;
}) {
  const [state, setState] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    const check = async () => {
      const r = await api().tools.port(port);
      if (alive) setState(r);
    };
    check();
    const t = setInterval(check, 15000);
    window.addEventListener('focus', check);
    return () => { alive = false; clearInterval(t); window.removeEventListener('focus', check); };
  }, [port, tick]);
  const free = async () => {
    if (!state?.inUse || busy) return;
    const holders = Array.isArray(state.holders) && state.holders.length
      ? state.holders.map((h: any) => `${h.process || '?'} pid ${h.pid}`).join('、')
      : (state.process && state.pid ? `${state.process} pid ${state.pid}` : '未知进程');
    if (!window.confirm(`释放端口 ${port}？\n将结束：${holders}`)) return;
    setBusy(true);
    try {
      const r = await api().tools.freePort(port);
      const next = await api().tools.port(port);
      setState(next);
      if (r?.ok) {
        toast?.(`已释放 :${port}` + (r.killed?.length ? `（结束 ${r.killed.map((h: any) => h.pid).join(', ')}）` : ''));
        onFreed?.();
      } else {
        toast?.(`端口 ${port} 仍被占用` + (r?.remaining?.[0] ? `：${r.remaining[0].process} pid ${r.remaining[0].pid}` : ''), true);
      }
    } catch (e: any) {
      failToast(toast, '释放', e);
    } finally {
      setBusy(false);
    }
  };
  if (!state) return null;
  return (
    <>
      <span className={'pill ' + (state.inUse ? 'ok' : 'bad')}>
        {state.inUse ? `:${port} 占用中` : `:${port} 空闲`}
      </span>
      {state.inUse && (
        <button className="btn small danger" disabled={busy} onClick={free} title="结束占用该端口的残留进程">
          {busy ? '释放中…' : '释放'}
        </button>
      )}
    </>
  );
}
