-- Cockpit · 座舱
-- 双击同目录 Cockpit.app 启动（中文路径下 .command 会被 Terminal 弄丢前导 /）

on run
	my launchCockpit()
end run

on open theItems
	my launchCockpit()
end open

on launchCockpit()
	set appPath to POSIX path of (path to me)
	-- .../Cockpit.app/ → 工程根
	set projectDir to do shell script "dirname " & quoted form of (text 1 thru -2 of appPath)
	set starter to projectDir & "/start-cockpit.sh"
	do shell script "/bin/zsh " & quoted form of starter
end launchCockpit
