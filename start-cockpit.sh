#!/bin/zsh
# Cockpit 实际启动逻辑（供 Cockpit.app / Start-Cockpit.command 调用）
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
LOG="$DIR/.dev.log"
# 与 electron/lib/ports.js 的 DEV_SERVER_PORT 保持一致（npm script 里无法引用变量，这里用注释指向唯一数据源）
PORT=5283

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
nvm use 20 --silent 2>/dev/null || true

cd "$DIR" || exit 1
if [ ! -d node_modules ]; then
  pnpm install || exit 1
fi

ELECTRON="$DIR/node_modules/.bin/electron"
# 该路径必须与主进程 app.getPath('userData')（electron/main.js）一致，否则单实例判断会失效
MARKER="$HOME/Library/Application Support/Cockpit/cockpit.runtime"

# 已在运行（dev server 占用端口）：不再直接拒绝，而是把已运行实例的窗口调回前台。
if lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  if [ -f "$MARKER" ]; then
    # 有新版实例存活（持单实例锁并写了运行标记）：起一个实例，它会把控制权交给已在运行的
    # 实例并立即退出，由后者把窗口重新弹出（窗口被关到托盘/后台时也能重新打开）。
    VITE_DEV_SERVER_URL="http://localhost:$PORT" "$ELECTRON" . </dev/null >/dev/null 2>&1 &
    disown 2>/dev/null || true
    osascript -e 'display notification "Cockpit 已调回前台" with title "Cockpit"' >/dev/null 2>&1 || true
  else
    # 修复前的旧实例仍在后台（未写运行标记）：若再起新实例会出现两个窗口、且新窗口接管不到
    # 旧实例正在托管的服务。请用菜单栏托盘图标「显示主窗口」打开即可（服务不中断）；
    # 待完整退出一次后，本机升级为新版行为，Dock 图标即可直接唤起。
    osascript -e 'display notification "Cockpit 仍在后台运行：点菜单栏「DD」图标 → 显示主窗口（完整退出一次后，Dock 可直接唤起）" with title "Cockpit"' >/dev/null 2>&1 || true
  fi
  exit 0
fi

# 未运行：后台启动整套 dev（vite + electron），立刻返回避免 .app 卡住
(
  exec pnpm dev
) </dev/null >"$LOG" 2>&1 &

disown 2>/dev/null || true
osascript -e 'display notification "正在启动… 日志见 .dev.log" with title "Cockpit"' >/dev/null 2>&1 || true
exit 0
