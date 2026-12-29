// 总线路由表（用户决策 1 = B：路由表 + 统一鉴权中间件）。
// 关键约束：401/403 的文案与**判定顺序**必须与改造前逐条一致 —— 见施工单 W12-1 的 9 处回归清单。

// ?full=1 / ?full=true 的解析函数与两个解析点（/cockpit/runs、/cockpit/run）都在本文件；
// scripts/selftest-full-and-result-placeholder.js 从本文件抽 isTruthyQuery 并统计解析点数。
// 布尔型查询参数解析（如 ?full=1 / ?full=true）：大小写不敏感接受 1 / true；缺省、空、0、false 等一律 false
function isTruthyQuery(v) {
  return /^(1|true)$/i.test(String(v == null ? '' : v).trim());
}
function buildBusRoutes(o) {   // o = orchestrator 实例（提供 resolveBusToken/conductors/runs/ownsRun 等）
  return [
    { method: 'GET',  path: '/cockpit/status',  run: async ({ cid }) => [200, { ok: true, tools: await o.detectTools(), targets: o.targets(), conductorId: cid, runs: o.listRuns(cid) }] },
    { method: 'GET',  path: '/cockpit/targets', run: async () => [200, { ok: true, targets: o.targets() }] },
    { method: 'GET',  path: '/cockpit/runs',    run: async ({ cid, url }) => {
        // 默认精简版（result 为尾部预览）；?full=1 或 ?full=true（大小写不敏感）时从 logs/<runId>.result.txt 读回全量
        const full = isTruthyQuery(url.searchParams.get('full'));
        return [200, { ok: true, runs: o.listRuns(cid, { full }), conductorId: cid }];
      } },
    { method: 'GET',  path: '/cockpit/run',     run: async ({ cid, url }) => {
        const id = url.searchParams.get('id') || '';
        const run = o.runs.get(id);
        if (!run) return [404, { ok: false, error: '运行不存在：' + id }];
        if (!o.ownsRun(run, cid)) return [403, { ok: false, error: '该运行属于其他工作，已隔离' }];
        // 默认精简版；?full=1 或 ?full=true（大小写不敏感）时从 logs/<runId>.result.txt 读回全量 result
        const full = isTruthyQuery(url.searchParams.get('full'));
        const publicRun = o.publicRun(run, { full });
        return [200, { ok: true, id, log: o.runLog(id), usage: publicRun.usage, run: publicRun }];
      } },
    // POST /cockpit/abort：默认级联整棵子树（仅当显式传 {"cascade": false} 才只中止该单个 run）；
    // 注意与工作工具 abort_run 的默认相反（abort_run 默认单 run，需 cascade:true 才级联）。
    { method: 'POST', path: '/cockpit/abort',    run: async ({ cid, body }) => {
        const id = String(body.id || body.runId || '').trim();
        if (!id) return [400, { ok: false, error: '缺少 id（运行 id）' }];
        const run = o.runs.get(id);
        if (!run) return [404, { ok: false, error: '运行不存在：' + id }];
        if (!o.ownsRun(run, cid)) return [403, { ok: false, error: '该运行属于其他工作，已隔离' }];
        const r =
          body.cascade === false
            ? { ok: await o.abortRun(id, { reason: '总线中止' }) }
            : await o.abortRunTree(id, { conductorId: cid, reason: '总线中止' });
        return [r && r.ok !== false ? 200 : 400, r];
      } },
    { method: 'POST', path: '/cockpit/dispatch', run: async ({ cid, body }) => {
        if (body.conductorId && String(body.conductorId).trim() !== cid) {
          return [403, { ok: false, error: '不能向其他工作派发任务（已隔离）' }];
        }
        const pid = String(body.parentId || body.parentRunId || '').trim();
        if (pid) {
          const parent = o.runs.get(pid);
          if (!parent) return [404, { ok: false, error: '父任务不存在：' + pid }];
          if (!o.ownsRun(parent, cid)) return [403, { ok: false, error: '父任务属于其他工作，已隔离' }];
        }
        const run = await o.dispatch({ ...body, conductorId: cid });
        return [200, { ok: true, id: run.id, run }];
      } },
    { method: 'POST', path: '/cockpit/ingest',   run: async ({ body }) => [200, { ok: true, task: await o.ingestTask(body.input) }] },
    { method: 'POST', path: '/cockpit/show-image', run: async ({ cid, body }) => { const r = o.showImage(body, o.conductors.get(cid)); return [r.ok ? 200 : 400, r]; } },
    { method: 'POST', path: '/cockpit/callback', run: async ({ cid, body }) => {
        const fromId = String(body.from || body.fromId || '').trim();
        if (!fromId) return [400, { ok: false, error: '缺少 from（来源任务id）' }];
        const fromRun = o.runs.get(fromId);
        if (!fromRun) return [404, { ok: false, error: '来源任务不存在：' + fromId }];
        if (!o.ownsRun(fromRun, cid)) return [403, { ok: false, error: '来源任务属于其他工作，已隔离' }];
        const text = String(body.summary || body.text || body.message || '').trim();
        if (!text) return [400, { ok: false, error: '缺少 summary（回调内容）' }];
        const r = await o.routeCallback(fromRun, body.target || body.to || 'parent', text, { kind: body.kind || 'manual', conductorId: cid });
        return [r.ok ? 200 : 400, r];
      } },
  ];
}

// 统一鉴权中间件：只做「token → cid」（401 文案原样）+ 查表 + 兜底 404/500。
// 端点内的 400/403/404 判定顺序留在各 handler —— 这是保住 9 处语义的关键。
async function handleBusRequest(o, req, res, { readBody }) {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    // 总线隔离：所有 /cockpit/* 请求必须携带当前工作的隔离令牌，只能看到/操作本工作的数据
    const token = String(url.searchParams.get('token') || req.headers['x-cockpit-token'] || '').trim();
    const cid = o.resolveBusToken(token);
    if (!cid || !o.conductors.has(cid)) {
      return send(401, { ok: false, error: '缺少或无效的总线令牌：请使用当前工作提示/任务协议里带 token 的地址（各工作相互隔离）' });
    }
    const route = buildBusRoutes(o).find((r) => r.method === req.method && r.path === url.pathname);
    if (!route) return send(404, { ok: false, error: 'not found' });
    const body = req.method === 'POST' ? await readBody(req) : null;
    const [code, obj] = await route.run({ cid, url, body });
    return send(code, obj);
  } catch (e) {
    send(500, { ok: false, error: String(e.message || e) });
  }
}

module.exports = { buildBusRoutes, handleBusRequest, isTruthyQuery };
