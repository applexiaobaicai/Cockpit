#!/bin/zsh
# 工程目录名含中文时，Finder 双击本文件常会失败（Terminal 丢掉路径前的 /）。
# 请改双击同目录「Cockpit.app」，或「文稿」里的 Start-Cockpit.command。
DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -d "$DIR/Cockpit.app" ]; then
  open "$DIR/Cockpit.app"
else
  /bin/zsh "$DIR/start-cockpit.sh"
fi
exit 0
