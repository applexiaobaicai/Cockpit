// W12-3(M8)：orchestrator.js 的本地派发总线伺服外迁（startBus / readBody / onBusRequest）。
// 路由表与统一鉴权中间件在 ../bus-routes.js；本文件只是 HTTP 伺服与入口薄壳。
// 约定：本文件导出的方法以 `this = Orchestrator 实例` 调用（orchestrator.js 保留同名转发方法，签名/返回值不变）。
const http = require('http');
const { handleBusRequest } = require('../bus-routes');
const { BUS_PORT } = require('../ports');

async function startBus() {
  if (this.bus) return;
  const port = await this.freePort(BUS_PORT);
  const base = `http://127.0.0.1:${port}`;
  const srv = http.createServer((req, res) => this.onBusRequest(req, res));
  // W4-3（M24）：listen 失败不再静默吞掉
  srv.on('error', (e) => {
    const msg = String((e && e.message) || e);
    console.error('[bus] listen 失败：', msg);
    this.emit('bus-error', { port, error: msg });
  });
  srv.listen(port, '127.0.0.1', () => {
    this.bus = { server: srv, port, base };
    this.emit('bus-ready');
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

async function onBusRequest(req, res) {
  return handleBusRequest(this, req, res, { readBody: (r) => this.readBody(r) });
}

module.exports = { startBus, readBody, onBusRequest };
