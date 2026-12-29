// 端口取值映射（W12-4 / M40 · 决策 2 = A）：唯一数据源是根级 cockpit.config.json。
// 本文件只把 JSON 里的端口读成主进程用的常量；electron/ 下不再出现端口字面量。
// - BUS_PORT：本地派发总线 /cockpit/* 的起始端口（orchestrator startBus / dispatch 回退 base / freePort 兜底）
// - DEV_SERVER_PORT：vite dev server 端口（vite.config.ts / scripts/dev.js / start-cockpit.sh 都从同一份配置取）
// - DEFAULT_FE_PORT：被管理工程里前端 `pnpm dev` 的默认端口（main.js servicesFor）
const cfg = require('../../cockpit.config.json');
module.exports = { BUS_PORT: cfg.busPort, DEV_SERVER_PORT: cfg.devServerPort, DEFAULT_FE_PORT: cfg.defaultFePort };
