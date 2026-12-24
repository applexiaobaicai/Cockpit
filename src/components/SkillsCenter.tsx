import { useCallback, useEffect, useRef, useState } from 'react';

const api = () => window.devdeck;

type SkillScope = 'core' | 'private';

interface Skill {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  order: number;
  tags: string[];
  scope: SkillScope;
  content: string;
}

interface FormState {
  scope: SkillScope;
  isNew: boolean;
  originalId: string;
  id: string;
  name: string;
  description: string;
  order: string;
  tags: string;
  enabled: boolean;
  content: string;
}

const ID_RE = /^[a-z0-9-_]+$/;

function formFromSkill(s: Skill, scope?: SkillScope): FormState {
  const sc: SkillScope = (s.scope as SkillScope) || scope || 'core';
  const ord = Number(s.order);
  return {
    scope: sc,
    isNew: false,
    originalId: s.id,
    id: s.id,
    name: s.name || s.id,
    description: s.description || '',
    order: String(Number.isFinite(ord) ? ord : 100),
    tags: Array.isArray(s.tags) ? s.tags.join(', ') : '',
    enabled: s.enabled !== false,
    content: s.content || '',
  };
}

function emptyForm(scope: SkillScope): FormState {
  return {
    scope,
    isNew: true,
    originalId: '',
    id: '',
    name: '',
    description: '',
    order: '100',
    tags: '',
    enabled: true,
    content: '',
  };
}

export default function SkillsCenter({
  toast,
  conductorId,
}: {
  toast?: (msg: string, err?: boolean) => void;
  conductorId?: string | null;
}) {
  const [core, setCore] = useState<Skill[]>([]);
  const [priv, setPriv] = useState<Skill[]>([]);
  const [warn, setWarn] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<Record<string, boolean>>({});

  const [form, setForm] = useState<FormState | null>(null);
  const [formError, setFormError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const formRef = useRef<FormState | null>(null);
  formRef.current = form;
  savingRef.current = saving;

  const cid = conductorId || null;

  const applyList = useCallback((res: any) => {
    setCore(Array.isArray(res?.core) ? res.core : []);
    setPriv(Array.isArray(res?.private) ? res.private : []);
    setWarn(Array.isArray(res?.warn) ? res.warn : []);
  }, []);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await api().skills.list(cid);
        applyList(res);
        setError('');
      } catch (e: any) {
        const msg = '读取 skills 失败：' + (e?.message || e);
        setError(msg);
        if (!silent) toast?.(msg, true);
      } finally {
        setLoading(false);
      }
    },
    [cid, applyList, toast]
  );

  useEffect(() => {
    load();
    let off: any = null;
    try {
      off = api().skills.onUpdate((e: any) => {
        if (!e || !e.list) return;
        const scope = e.scope;
        if (scope !== 'core' && scope !== 'private') return;
        const evCid = e.conductorId == null ? null : String(e.conductorId);
        if (scope === 'private' && evCid !== cid) return;
        applyList(e.list);
        const f = formRef.current;
        if (!f || f.isNew || dirtyRef.current || savingRef.current) return;
        if (f.scope !== scope) return;
        const arr: Skill[] = scope === 'core' ? e.list.core || [] : e.list.private || [];
        if (e.action === 'remove') {
          if (!arr.some((s) => s.id === f.originalId)) {
            setForm(null);
            setFormError('');
          }
          return;
        }
        const found = arr.find((s) => s.id === f.originalId);
        if (found) {
          setForm(formFromSkill(found, scope));
          setFormError('');
        }
      });
    } catch {
      /* ignore */
    }
    return () => {
      try {
        if (typeof off === 'function') off();
      } catch {
        /* ignore */
      }
    };
  }, [load, applyList, cid]);

  const confirmDiscard = () => !dirtyRef.current || window.confirm('当前有未保存的修改，确定放弃？');

  const openEdit = async (scope: SkillScope, s: Skill) => {
    if (!confirmDiscard()) return;
    setFormError('');
    setError('');
    try {
      const full = await api().skills.get(scope, scope === 'private' ? cid : null, s.id);
      if (!full || typeof full !== 'object') {
        setError(`skill 不存在或已被删除：${s.id}`);
        await load(true);
        return;
      }
      const data: Skill = { ...s, ...full, scope: (full.scope as SkillScope) || scope };
      setForm(formFromSkill(data, scope));
      dirtyRef.current = false;
      setDirty(false);
    } catch (e: any) {
      const msg = '读取 skill 失败：' + (e?.message || e);
      setFormError(msg);
      toast?.(msg, true);
    }
  };

  const openNew = (scope: SkillScope) => {
    if (scope === 'private' && !cid) {
      const msg = '未选择当前主 Agent，无法新建私有 skill';
      setError(msg);
      toast?.(msg, true);
      return;
    }
    if (!confirmDiscard()) return;
    setFormError('');
    setError('');
    setForm(emptyForm(scope));
    dirtyRef.current = false;
    setDirty(false);
  };

  const patchForm = (patch: Partial<FormState>) => {
    setForm((f) => (f ? { ...f, ...patch } : f));
    dirtyRef.current = true;
    setDirty(true);
  };

  const cancelEdit = () => {
    if (!confirmDiscard()) return;
    setForm(null);
    setFormError('');
    dirtyRef.current = false;
    setDirty(false);
  };

  const save = async () => {
    if (!form || savingRef.current) return;
    const f = form;
    setFormError('');
    const id = f.id.trim();
    if (!ID_RE.test(id)) {
      const msg = `非法 skill id：${id || '(空)'}（只允许 a-z0-9-_）`;
      setFormError(msg);
      toast?.(msg, true);
      return;
    }
    if (f.scope === 'private' && !cid) {
      const msg = '未选择当前主 Agent，无法保存私有 skill';
      setFormError(msg);
      return;
    }
    const orderTrim = f.order.trim();
    const orderNum = orderTrim === '' ? 100 : Number(orderTrim);
    if (!Number.isFinite(orderNum)) {
      const msg = 'order 必须是数字';
      setFormError(msg);
      return;
    }
    const payload: any = {
      scope: f.scope,
      conductorId: f.scope === 'private' ? cid : null,
      id,
      name: f.name.trim() || id,
      description: f.description.trim(),
      enabled: f.enabled,
      order: orderNum,
      tags: f.tags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
      content: f.content,
    };
    if (!f.isNew && f.originalId && f.originalId !== id) payload.oldId = f.originalId;
    setSaving(true);
    savingRef.current = true;
    try {
      const saved = (await api().skills.save(payload)) as Skill;
      const savedScope: SkillScope = (saved?.scope as SkillScope) || f.scope;
      const data: Skill = { ...(saved || ({} as Skill)), scope: savedScope, id: saved?.id || id };
      setForm(formFromSkill(data, savedScope));
      dirtyRef.current = false;
      setDirty(false);
      await load(true);
      toast?.(`已保存${savedScope === 'core' ? '核心' : '私有'} skill：${data.id}`);
    } catch (e: any) {
      const msg = '保存失败：' + (e?.message || e);
      setFormError(msg);
      toast?.(msg, true);
    } finally {
      setSaving(false);
      savingRef.current = false;
    }
  };

  const toggleSkill = async (scope: SkillScope, s: Skill, enabled: boolean) => {
    if (scope === 'private' && !cid) {
      setError('未选择当前主 Agent，无法操作私有 skill');
      toast?.('未选择当前主 Agent，无法操作私有 skill', true);
      return;
    }
    const key = scope + ':' + s.id;
    setBusy((b) => ({ ...b, [key]: true }));
    setError('');
    try {
      await api().skills.toggle(scope, scope === 'private' ? cid : null, s.id, enabled);
      await load(true);
      toast?.(`${s.name || s.id} 已${enabled ? '启用' : '停用'}`);
    } catch (e: any) {
      const msg = `${enabled ? '启用' : '停用'}失败：` + (e?.message || e);
      setError(msg);
      toast?.(msg, true);
      await load(true);
    } finally {
      setBusy((b) => ({ ...b, [key]: false }));
    }
  };

  const removeSkill = async (scope: SkillScope, s: Skill) => {
    if (scope === 'private' && !cid) {
      setError('未选择当前主 Agent，无法删除私有 skill');
      toast?.('未选择当前主 Agent，无法删除私有 skill', true);
      return;
    }
    const label = scope === 'core' ? '核心' : '私有';
    if (!window.confirm(`确定删除${label} skill「${s.name || s.id}」(${s.id}) 吗？此操作不可恢复。`)) return;
    const key = scope + ':' + s.id;
    setBusy((b) => ({ ...b, [key]: true }));
    setError('');
    try {
      await api().skills.remove(scope, scope === 'private' ? cid : null, s.id);
      const f = formRef.current;
      if (f && !f.isNew && f.scope === scope && f.originalId === s.id) {
        setForm(null);
        setFormError('');
        dirtyRef.current = false;
        setDirty(false);
      }
      await load(true);
      toast?.(`已删除 skill：${s.id}`);
    } catch (e: any) {
      const msg = '删除失败：' + (e?.message || e);
      setError(msg);
      toast?.(msg, true);
    } finally {
      setBusy((b) => ({ ...b, [key]: false }));
    }
  };

  const renderItem = (scope: SkillScope, s: Skill) => {
    const key = scope + ':' + s.id;
    const active = !!form && !form.isNew && form.scope === scope && form.originalId === s.id;
    const busyKey = !!busy[key];
    const canOperate = scope === 'core' || !!cid;
    return (
      <div
        key={key}
        className={'plugin-item skills-item' + (active ? ' active' : '') + (s.enabled === false ? ' disabled' : '')}
        onClick={() => openEdit(scope, s)}
      >
        <div className="plugin-item-head">
          <span className="plugin-item-name">{s.name || s.id}</span>
          <span className="mono skills-id">{s.id}</span>
          <div className="spacer" />
          <label
            className="plugin-toggle"
            onClick={(e) => e.stopPropagation()}
            title={s.enabled !== false ? '停用 skill' : '启用 skill'}
          >
            <input
              type="checkbox"
              checked={s.enabled !== false}
              disabled={busyKey || !canOperate}
              onChange={(e) => toggleSkill(scope, s, e.target.checked)}
            />
            <span>{s.enabled !== false ? '已启用' : '已停用'}</span>
          </label>
        </div>
        <div className="plugin-item-desc skills-desc">
          {s.description ? s.description : <span className="muted">（无描述）</span>}
        </div>
        {Array.isArray(s.tags) && s.tags.length > 0 && (
          <div className="skills-tags">标签：{s.tags.join(' / ')}</div>
        )}
        <div className="skills-item-actions">
          <button
            className="btn small"
            onClick={(e) => {
              e.stopPropagation();
              openEdit(scope, s);
            }}
          >
            编辑
          </button>
          <button
            className="btn small danger"
            disabled={busyKey || !canOperate}
            onClick={(e) => {
              e.stopPropagation();
              removeSkill(scope, s);
            }}
          >
            删除
          </button>
        </div>
      </div>
    );
  };

  const total = core.length + priv.length;
  const formScopeLabel = form ? (form.scope === 'core' ? '核心' : `私有 · ${cid || '(未选择主 Agent)'}`) : '';
  const adding = !!form && !form.isNew && !!form.id && form.id.trim() !== form.originalId;

  return (
    <div className="skills-center plugin-center">
      <div className="plugin-center-head">
        <div>
          <div className="sched-title">Skills 中心</div>
          <div className="muted">
            核心 skills 位于 skills/（随 Git 版本化）；私有 skills 仅当前主 Agent 可见。启用的 skill 会注入 Agent 提示词。
          </div>
        </div>
        <div className="spacer" />
        <button className="btn small" onClick={() => load()} disabled={loading}>
          {loading ? '刷新中…' : '刷新'}
        </button>
        <button className="btn small" onClick={() => openNew('core')} disabled={saving || loading}>
          + 新建 skill
        </button>
      </div>

      {error && (
        <div className="skills-err-bar" role="alert">
          <span>⚠ {error}</span>
          <div className="spacer" />
          <button className="btn small" onClick={() => setError('')}>
            关闭
          </button>
        </div>
      )}
      {warn.length > 0 && (
        <div className="skills-warn">
          {warn.map((w, i) => (
            <div key={i}>· {w}</div>
          ))}
        </div>
      )}

      <div className="plugin-center-body">
        <aside className="skills-list">
          <div className="skills-group">
            <div className="skills-group-head">
              <span className="skills-group-title">核心 Skills</span>
              <span className="pill">{core.length}</span>
              <div className="spacer" />
              <button className="btn small" onClick={() => openNew('core')} disabled={saving}>
                + 新建
              </button>
            </div>
            <div className="skills-group-sub">skills/ · 所有主 Agent 与子 Agent 共享</div>
            {core.length === 0 && !loading && (
              <div className="skills-group-empty">
                还没有核心 skill。在 <span className="mono">skills/</span> 下新建你的第一个核心 skill。
              </div>
            )}
            {core.map((s) => renderItem('core', s))}
          </div>

          <div className="skills-group">
            <div className="skills-group-head">
              <span className="skills-group-title">当前主 Agent 私有 Skills</span>
              <span className="pill">{priv.length}</span>
              <div className="spacer" />
              <button
                className="btn small"
                onClick={() => openNew('private')}
                disabled={!cid || saving}
                title={!cid ? '未选择当前主 Agent' : '新建私有 skill'}
              >
                + 新建
              </button>
            </div>
            <div className="skills-group-sub">{cid ? `主 Agent：${cid}` : '未选择当前主 Agent'}</div>
            {!cid ? (
              <div className="skills-group-empty">
                未选择当前主 Agent，无法读取或新建私有 skill。请先在总控台选择或创建一个主 Agent。
              </div>
            ) : priv.length === 0 && !loading ? (
              <div className="skills-group-empty">
                当前主 Agent 还没有私有 skill。点击上方「+ 新建」创建第一个私有 skill。
              </div>
            ) : (
              priv.map((s) => renderItem('private', s))
            )}
          </div>
        </aside>

        <section className="plugin-panel">
          {form ? (
            <div className="skills-editor">
              <div className="skills-editor-head">
                <div className="sched-title">{form.isNew ? '新建 skill' : '编辑 skill'}</div>
                <span className="pill">{formScopeLabel}</span>
                {dirty && !saving && <span className="pill bad">未保存</span>}
                <div className="spacer" />
                {!form.isNew && adding && <span className="muted">保存时会改名为 {form.id.trim()}</span>}
              </div>

              {formError && (
                <div className="skills-form-err" role="alert">
                  ⚠ {formError}
                </div>
              )}

              <label className="field">
                <span>ID（目录名，仅允许 a-z0-9-_）{!form.isNew && ' · 修改即改名'}</span>
                <input
                  className="mono"
                  value={form.id}
                  placeholder="my-skill"
                  spellCheck={false}
                  disabled={saving}
                  onChange={(e) => patchForm({ id: e.target.value })}
                />
              </label>
              {!form.isNew && adding && (
                <div className="muted">
                  将把 <span className="mono">{form.originalId}</span> 改名为 <span className="mono">{form.id.trim()}</span>，旧 skill 目录会被删除。
                </div>
              )}
              <div className="skills-editor-grid">
                <label className="field">
                  <span>名称</span>
                  <input
                    value={form.name}
                    placeholder="技能名称"
                    disabled={saving}
                    onChange={(e) => patchForm({ name: e.target.value })}
                  />
                </label>
                <label className="field skills-order-field">
                  <span>order（数字，越小越靠前）</span>
                  <input
                    type="number"
                    value={form.order}
                    disabled={saving}
                    onChange={(e) => patchForm({ order: e.target.value })}
                  />
                </label>
              </div>
              <label className="field">
                <span>描述</span>
                <input
                  value={form.description}
                  placeholder="一行描述"
                  disabled={saving}
                  onChange={(e) => patchForm({ description: e.target.value })}
                />
              </label>
              <div className="skills-editor-grid">
                <label className="field">
                  <span>标签（逗号分隔）</span>
                  <input
                    value={form.tags}
                    placeholder="tag1, tag2"
                    disabled={saving}
                    onChange={(e) => patchForm({ tags: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>启用状态</span>
                  <span className="skills-check">
                    <input
                      type="checkbox"
                      checked={form.enabled}
                      disabled={saving}
                      onChange={(e) => patchForm({ enabled: e.target.checked })}
                    />
                    <span>{form.enabled ? '启用（会注入提示词）' : '停用（不注入）'}</span>
                  </span>
                </label>
              </div>
              <label className="field">
                <span>正文（SKILL.md 内容）</span>
                <textarea
                  className="skills-content"
                  value={form.content}
                  placeholder="在这里填写注入给 Agent 的 skill 正文…"
                  spellCheck={false}
                  disabled={saving}
                  onChange={(e) => patchForm({ content: e.target.value })}
                />
              </label>
              <div className="skills-actions">
                <button className="btn primary" onClick={save} disabled={saving}>
                  {saving ? '保存中…' : '保存'}
                </button>
                <button className="btn" onClick={cancelEdit} disabled={saving}>
                  取消
                </button>
              </div>
            </div>
          ) : (
            <div className="empty">
              {total > 0
                ? '选择左侧 skill 查看 / 编辑，或点击「+ 新建 skill」。'
                : '还没有 skill。点击右上角「+ 新建 skill」创建第一个核心 skill。'}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
