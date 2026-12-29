#!/usr/bin/env node
'use strict';
// W12-4（M40 · 决策 2 = A）：端口唯一数据源是根级 cockpit.config.json。
// package.json 的 npm script 无法读 JSON 配置，也不能写注释，故把 dev 链挪到本脚本，
// 由它读出 devServerPort 再执行等价的原命令（vite dev server + wait-on + electron）。
// 用法：pnpm dev / npm run dev（package.json 的 dev 已指向本脚本）
const path = require('node:path');
const { spawn } = require('node:child_process');
const config = require('../cockpit.config.json');

const port = config.devServerPort;
if (!port) {
  console.error('[dev] cockpit.config.json 缺少 devServerPort');
  process.exit(1);
}

const root = path.join(__dirname, '..');
const binDir = path.join(root, 'node_modules', '.bin');
// 与原来的 dev 一行逐项等价，只把 5283 换成配置值
const cmd = [
  'concurrently -k -n vite,electron',
  `"vite --port ${port}"`,
  `"wait-on tcp:${port} && cross-env VITE_DEV_SERVER_URL=http://localhost:${port} electron ."`,
].join(' ');

const child = spawn(cmd, {
  shell: true,
  stdio: 'inherit',
  cwd: root,
  env: { ...process.env, PATH: binDir + path.delimiter + (process.env.PATH || '') },
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code == null ? 1 : code);
});
