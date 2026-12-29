#!/bin/zsh
# Cockpit 实际启动逻辑（供 Cockpit.app / Start-Cockpit.command 调用）
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
LOG="$DIR/.dev.log"
# 端口 / Node 主版本取自根级 cockpit.config.json（W12-4 / M40 唯一数据源）；此处用 sed 解析，因为 nvm 还没加载
PORT="$(sed -n 's/.*"devServerPort"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$DIR/cockpit.config.json" | head -1)"
[ -n "$PORT" ] || { echo "cockpit.config.json 缺少 devServerPort" >&2; exit 1; }

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
NODE_MAJOR="$(sed -n 's/.*"nvmNodeMajor"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$DIR/cockpit.config.json" | head -1)"
[ -n "$NODE_MAJOR" ] || { echo "cockpit.config.json 缺少 nvmNodeMajor" >&2; exit 1; }
nvm use "$NODE_MAJOR" --silent 2>/dev/null || true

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
