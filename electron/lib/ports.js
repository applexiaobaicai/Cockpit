// 端口唯一数据源（W12-4 / M40）：主进程侧（electron/）一律从这里取端口，不再散落字面量。
// - BUS_PORT：本地派发总线 /cockpit/* 的起始端口（orchestrator startBus / dispatch 回退 base / freePort 兜底）
// - DEV_SERVER_PORT：vite dev server 端口（与 vite.config.ts / package.json dev 脚本 / start-cockpit.sh 的 PORT 注释对齐）
// - DEFAULT_FE_PORT：被管理工程里前端 `pnpm dev` 的默认端口（main.js servicesFor）
module.exports = { BUS_PORT: 5272, DEV_SERVER_PORT: 5283, DEFAULT_FE_PORT: 5173 };
