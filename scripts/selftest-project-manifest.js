'use strict';
// 离线自测（纯 node，不启动 Electron、不触碰 ~/.cockpit 真实数据）：
// 脚本型项目清单 cockpit.project.json 的解析 / 项目识别 / 服务列表 / 动态端口 / 状态探测退出码。
// 用法：node scripts/selftest-project-manifest.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const projects = require(path.join(ROOT, 'electron/lib/projects.js'));
const pm = require(path.join(ROOT, 'electron/lib/project-manifest.js'));
const envProbe = require(path.join(ROOT, 'electron/lib/env-probe.js'));

const { ok, eq, summary } = require('./_harness');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-manifest-selftest-'));
function mk(name) {
  const d = path.join(tmpRoot, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}
function writeManifest(dir, obj) {
  write(path.join(dir, 'cockpit.project.json'), JSON.stringify(obj, null, 2));
}
function writeScript(dir, name, body) {
  const f = path.join(dir, name);
  write(f, body);
  fs.chmodSync(f, 0o755);
  return f;
}

/* ---------------- 1. 合法清单：识别 + 服务列表 + 动态端口 ---------------- */
const proj = mk('local-env-project');
fs.mkdirSync(path.join(proj, 'run'), { recursive: true });
writeScript(proj, 'start.sh', '#!/bin/sh\necho 8099 > run/port\nexit 0\n');
writeScript(proj, 'stop.sh', '#!/bin/sh\nrm -f run/port\nexit 0\n');
writeScript(proj, 'status.sh', '#!/bin/sh\nexit 0\n');
writeScript(proj, 'status-down.sh', '#!/bin/sh\nexit 3\n');

writeManifest(proj, {
  name: '本地脚本环境',
  type: 'script',
  needsHosts: true,
  hint: '提示文本',
  services: [
    {
      key: 'web',
      name: '本地站点',
      kind: 'web',
      cwd: proj,
      start: 'sh ./start.sh',
      stop: 'sh ./stop.sh',
      status: 'sh ./status.sh',
      portFile: 'run/port',
      port: 9999,
      hint: '端口在 run/port',
    },
    {
      key: 'db',
      name: '数据库',
      kind: 'db',
      cwd: proj,
      status: 'sh ./status-down.sh',
      port: 3307,
    },
  ],
  actions: [
    { key: 'open-site', name: '启动本地站点（交互）', command: 'sh ./start.sh', hint: '需人工授权' },
    { key: 'mysql', name: '连接数据库', cwd: proj, command: 'mysql -h 127.0.0.1 -P 3307' },
  ],
});

const p1 = projects.detectProject(proj);
ok('含 cockpit.project.json 的目录被识别为项目', !!p1);
eq('项目类型 = script', p1.type, 'script');
eq('项目显示名取自清单', p1.name, '本地脚本环境');
eq('manifest 标记', p1.manifest, true);
eq('非 git 目录也可识别（git=false）', p1.git, false);
eq('needsHosts 透传', p1.needsHosts, true);
eq(
  '服务 key 列表',
  (p1.services || p1.manifestServices).map((s) => s.key),
  ['web', 'db'],
);
eq(
  '动作 key 列表',
  p1.manifestActions.map((a) => a.key),
  ['open-site', 'mysql'],
);
eq('动作 cwd 缺省为项目根', p1.manifestActions[0].cwd, proj);
eq('动作 command 原样保留', p1.manifestActions[1].command, 'mysql -h 127.0.0.1 -P 3307');
eq('清单无错误', p1.manifestErrors, []);
eq('清单无 warning', p1.manifestWarnings, []);

// 端口：portFile 不存在 → 退回固定 port
const web0 = p1.manifestServices.find((s) => s.key === 'web');
eq('run/port 不存在时退回固定 port', web0.port, 9999);
eq('portFilePort 未就绪时为 null', web0.portFilePort, null);

// 端口：portFile 写入后优先取实际值
write(path.join(proj, 'run', 'port'), '8081\n');
const p2 = projects.detectProject(proj);
eq('portFile 实际值优先于固定 port', p2.manifestServices.find((s) => s.key === 'web').port, 8081);
eq('portFilePort 记录实读值', p2.manifestServices.find((s) => s.key === 'web').portFilePort, 8081);
eq('无 portFile 的服务用固定 port', p2.manifestServices.find((s) => s.key === 'db').port, 3307);

// 端口：portFile 内容非法 / 越界
write(path.join(proj, 'run', 'port'), 'not-a-port\n');
eq('portFile 内容非法 → 端口退回固定 port', projects.detectProject(proj).manifestServices.find((s) => s.key === 'web').port, 9999);
eq('readPortFile 越界路径返回 null', pm.readPortFile(proj, '../etc/passwd'), null);
write(path.join(proj, 'run', 'port'), '   \n');
eq('readPortFile 空内容返回 null', pm.readPortFile(proj, 'run/port'), null);

// scanRoot 能扫到清单型项目（放进工作区根即可被项目列表发现）
const wsRoot = mk('workspace-root');
const wsProj = mk('workspace-root/script-proj');
writeManifest(wsProj, { name: '被扫描到的清单项目', services: [] });
fs.mkdirSync(path.join(wsRoot, 'plain-dir'), { recursive: true });
const scanned = projects.scanRoot(wsRoot);
eq(
  'scanRoot 扫到清单型项目（普通空目录不算）',
  scanned.map((p) => p.name),
  ['被扫描到的清单项目'],
);

// 二层清单子项目：一层目录自身不是项目时，扫它的直接子目录里的清单型项目（键 = 清单所在目录）
const nestedProj = mk('workspace-root/local-env/nested-proj');
writeManifest(nestedProj, { name: '二层清单项目', type: 'script', services: [] });
// 防爆：隐藏目录 / node_modules / dist / build / run / cache 下的清单不认
for (const skip of ['.hidden', 'node_modules', 'dist', 'build', 'run', 'cache']) {
  writeManifest(mk('workspace-root/local-env/' + skip), { name: '不该被认:' + skip, services: [] });
}
// 一层目录自身是项目时不再往下探（避免和父级清单重复）
const outerProj = mk('workspace-root/parent-with-manifest');
writeManifest(outerProj, { name: '父级清单', services: [] });
writeManifest(mk('workspace-root/parent-with-manifest/child'), { name: '父级下的子清单', services: [] });
// 防爆：每个一层目录最多检查 50 个子目录，命中上限只留痕不崩
for (let i = 0; i < 60; i += 1) {
  writeManifest(mk(`workspace-root/too-many/d${String(i).padStart(2, '0')}`), { name: `超限子目录${i}`, services: [] });
}
const warns = [];
const origWarn = console.warn;
console.warn = (...a) => warns.push(a.join(' '));
const nestedScanned = projects.scanRoot(wsRoot);
console.warn = origWarn;
const nestedHit = nestedScanned.find((p) => p.dir === nestedProj);
ok(
  'scanRoot 扫到二层清单型子项目（dir = 清单所在目录绝对路径，type=script）',
  !!nestedHit && nestedHit.type === 'script' && nestedHit.manifest === true,
  nestedHit && nestedHit.dir,
);
ok(
  '二层扫描跳过 隐藏/node_modules/dist/build/run/cache 目录',
  !nestedScanned.some((p) => /不该被认/.test(String(p.name))),
  nestedScanned.map((p) => p.name).join(','),
);
ok(
  '一层目录自身是项目时不再扫它的子目录',
  !nestedScanned.some((p) => p.name === '父级下的子清单'),
);
eq(
  '二层扫描每层目录最多检查 50 个子目录',
  nestedScanned.filter((p) => p.dir.includes('/too-many/')).length,
  50,
);
ok(
  '命中上限时在日志留痕（不抛错）',
  warns.some((w) => /二层清单探测达到上限/.test(w)),
  warns[0],
);

/* ---------------- 1b. 目录级聚合扫描（scanManifestsUnder） ---------------- */
const aggRoot = mk('agg-root');
const aggSelf = mk('agg-root/self-proj');
writeManifest(aggSelf, { name: '子目录清单项目', services: [] });
const aggNested = mk('agg-root/local-env/officialwebsite');
writeManifest(aggNested, { name: '二层清单项目', services: [] });
writeManifest(mk('agg-root/a/b/c/deep'), { name: '太深了的清单', services: [] });
for (const skip of ['tmp', 'logs', 'mysql-data', 'conf', 'run', 'runtime', 'vendor']) {
  writeManifest(mk('agg-root/local-env/officialwebsite/' + skip), { name: '不该被认:' + skip, services: [] });
}
const aggRes = projects.scanManifestsUnder(aggRoot);
eq(
  '聚合扫描命中子目录里的清单（含二层），manifestDir 为真实清单目录',
  aggRes.items.map((i) => i.manifestDir).sort(),
  [aggSelf, aggNested].sort(),
);
ok(
  '聚合扫描项带 type / services / actions / 耗时，且不报错',
  aggRes.items.every((i) => i.type === 'script' && Array.isArray(i.manifestServices) && Array.isArray(i.manifestActions))
    && typeof aggRes.elapsedMs === 'number' && aggRes.error === null,
  `ms=${aggRes.elapsedMs} scanned=${aggRes.scanned}`,
);
ok(
  '聚合扫描跳过 tmp/logs/mysql-data/conf/run/runtime/vendor 与超过 3 层的目录',
  !aggRes.items.some((i) => /不该被认|太深了/.test(String(i.name))),
  aggRes.items.map((i) => i.name).join(','),
);
const aggSelfRoot = mk('agg-self');
writeManifest(aggSelfRoot, { name: '根自身清单', services: [] });
writeManifest(mk('agg-self/child'), { name: '子目录清单', services: [] });
const aggSelfRes = projects.scanManifestsUnder(aggSelfRoot);
ok(
  '聚合扫描：目录自身有清单时排第一组',
  aggSelfRes.items.length === 2 && aggSelfRes.items[0].manifestDir === aggSelfRoot,
  aggSelfRes.items.map((i) => i.manifestDir).join(','),
);
const aggEmpty = projects.scanManifestsUnder(mk('agg-empty'));
eq(
  '子树无清单的目录 → 空列表且不报错（前端据此渲染空态）',
  { n: aggEmpty.items.length, error: aggEmpty.error },
  { n: 0, error: null },
);
eq('聚合扫描：非绝对路径返回可读错误', projects.scanManifestsUnder('relative/dir').error, '路径必须是绝对路径');

/* ---------------- 1c. 目录级「配置 / 服务」探测（env-probe，不依赖清单） ---------------- */
const probeRoot = mk('probe-root');
write(
  path.join(probeRoot, 'conf', 'httpd.conf'),
  ['# 站点配置', 'Listen 127.0.0.1:8099', 'ServerName demo.local', 'DocumentRoot "/tmp/www"', 'ErrorLog "/tmp/err.log"', 'PidFile "/tmp/httpd.pid"'].join('\n'),
);
write(path.join(probeRoot, 'conf', 'my.cnf'), ['[mysqld]', 'port=3399', 'socket=/tmp/my.sock'].join('\n'));
write(
  path.join(probeRoot, '.env'),
  ['APP_ENV=dev', 'DB_HOST=127.0.0.1', 'DB_PORT=3399', 'DB_NAME=demo', 'DB_USER=demo', 'DB_PASSWORD=probe-secret-xyz', 'OTHER_TOKEN=probe-token-xyz'].join('\n'),
);
writeScript(probeRoot, '启动本地站点.command', '#!/bin/sh\nexit 0\n');
writeScript(probeRoot, '查看状态.command', '#!/bin/sh\nexit 0\n');
write(path.join(probeRoot, 'svc', 'Dockerfile'), ['FROM node:20', 'EXPOSE 4311', 'CMD ["node","server.js"]'].join('\n'));
// 跳过名单内 / 超过 3 层的信号：都不应被采信
write(path.join(probeRoot, 'node_modules', 'x', 'Dockerfile'), ['FROM skip:1', 'EXPOSE 4999'].join('\n'));
write(path.join(probeRoot, 'a', 'b', 'c', 'd', 'Dockerfile'), ['FROM deep:1', 'EXPOSE 4888'].join('\n'));

const probeT0 = Date.now();
const probe = envProbe.probeDir(probeRoot);
const probeWall = Date.now() - probeT0;
const pgOf = (rel) => probe.probes.find((g) => g.rel === rel);
const probeRootG = pgOf('.');
ok(
  '探测：无清单目录也能从 Apache 配置解析出端口 / 文档根（带 文件:行号 证据）',
  !!probeRootG
    && probeRootG.services.some((s) => s.port === 8099 && /httpd\.conf:2$/.test(s.evidence))
    && probeRootG.configs.some((c) => c.key.includes('DocumentRoot') && c.value === '/tmp/www' && /httpd\.conf:4$/.test(c.evidence)),
  probeRootG && JSON.stringify(probeRootG.services.map((s) => [s.port, s.evidence])),
);
ok(
  '探测：my.cnf 的数据库端口被采信',
  !!probeRootG && probeRootG.services.some((s) => s.port === 3399 && /my\.cnf:2$/.test(s.evidence)),
);
ok(
  '探测：.env 的数据库配置带证据行号',
  !!probeRootG && probeRootG.configs.some((c) => c.key === 'DB_HOST' && c.value === '127.0.0.1' && /\.env:2$/.test(c.evidence)),
  probeRootG && JSON.stringify(probeRootG.configs.slice(0, 3)),
);
const probeJson = JSON.stringify(probe);
ok(
  '探测：密码 / token 一律脱敏（返回值里不含原文）',
  !probeJson.includes('probe-secret-xyz')
    && !probeJson.includes('probe-token-xyz')
    && !!probeRootG && probeRootG.configs.some((c) => c.key === 'DB_PASSWORD' && c.value === '已脱敏'),
  'leak=' + (!probeJson.includes('probe-secret-xyz') && !probeJson.includes('probe-token-xyz')),
);
ok(
  '探测：启停 / 状态脚本变成可执行动作（带脚本绝对路径与证据）',
  !!probeRootG && probeRootG.actions.length === 2 && probeRootG.actions.every((a) => /\.command$/.test(a.script) && fs.existsSync(a.script) && /\.command:1$/.test(a.evidence)),
  probeRootG && probeRootG.actions.map((a) => a.label + ':' + a.name).join(','),
);
const probeSvcG = pgOf('svc');
ok(
  '探测：Dockerfile EXPOSE 变成一条服务（带证据）',
  !!probeSvcG && probeSvcG.services.some((s) => s.port === 4311 && /Dockerfile:2$/.test(s.evidence)),
  probeSvcG && JSON.stringify(probeSvcG.services.map((s) => [s.port, s.evidence])),
);
ok(
  '探测：跳过 node_modules 与超过 3 层的目录',
  !probe.probes.some((g) => g.services.some((s) => s.port === 4999 || s.port === 4888)),
  probe.probes.map((g) => g.rel).join(','),
);
eq('探测：无信号的目录 → 空分组且不报错', envProbe.probeDir(mk('probe-empty')).probes.length, 0);
eq('探测：坏路径返回可读错误', envProbe.probeDir('/no/such/dir/for-probe').error, '目录不存在');
eq('探测：非绝对路径返回可读错误', envProbe.probeDir('relative/dir').error, '路径必须是绝对路径');
ok(
  '探测：返回耗时字段且本次探测在性能上限内',
  typeof probe.elapsedMs === 'number' && probeWall < 3000,
  `ms=${probe.elapsedMs} wall=${probeWall}`,
);

/* ---------------- 1d. 值级脱敏：CMD / 脚本首行里的明文口令 ---------------- */
// 说明：这里的 REALPASSWORD 是夹具占位串，不是任何真实口令
const SECRET_TOKEN = 'REALPASSWORD';
const maskDir = mk('mask-probe');
write(path.join(maskDir, 'Dockerfile'), ['FROM node:20', 'EXPOSE 4311', `CMD ["mysql","-uroot","-p${SECRET_TOKEN}"]`].join('\n'));
writeScript(maskDir, 'start-site.sh', `mysql --password=${SECRET_TOKEN} -h 127.0.0.1\n`);
const maskRes = envProbe.probeDir(maskDir);
const maskJson = JSON.stringify(maskRes);
const maskG = maskRes.probes[0];
const maskCmd = maskG && (maskG.configs.find((c) => /CMD/.test(c.key)) || {}).value;
ok(
  '值级脱敏：Dockerfile CMD 里的 -p密码 被替换成掩码（结果不含原文）',
  !maskJson.includes(SECRET_TOKEN) && !!maskCmd && /-p已脱敏$/.test(maskCmd),
  maskCmd,
);
ok(
  '值级脱敏：脚本首行里的 --password=xxx 被替换成掩码',
  !!maskG && maskG.actions.some((a) => /--password=已脱敏/.test(a.firstLine) && !a.firstLine.includes(SECRET_TOKEN)),
  maskG && maskG.actions.map((a) => a.firstLine).join(' | '),
);
eq(
  '值级脱敏：password=xxx / PASSWORD: xxx / --password=xxx / -p xxx 都被掩码',
  [
    envProbe.safeValue('启动命令（CMD）', 'cmd password=abc123 --verbose'),
    envProbe.safeValue('启动命令（CMD）', 'PASSWORD: abc123'),
    envProbe.safeValue('启动命令（CMD）', 'mysql --password=abc123 -h db'),
    envProbe.safeValue('启动命令（CMD）', 'mysql -u root -p abc123'),
  ].map((s) => s.includes('abc123')),
  [false, false, false, false],
);
eq(
  '值级脱敏：反例不被误伤（--port / --path / -print / -pid / 含 : 的端口映射）',
  envProbe.safeValue('启动命令（CMD）', 'run --port=8081 --path=/x -print -pid 123 docker -p 8080:80'),
  'run --port=8081 --path=/x -print -pid 123 docker -p 8080:80',
);
eq(
  '值级脱敏：key 名命中（DB_PWD 等）仍整值脱敏，语义不变',
  envProbe.safeValue('DB_PWD', 'anything'),
  '已脱敏',
);

/* ---------------- 1e. 值级脱敏加固：引号 / -p 收窄 / 同义口令形态 ---------------- */
// 说明：REALPASSWORD / REAL REALPASS 都是夹具占位串，不是任何真实口令
const sv = (s) => envProbe.safeValue('启动命令（CMD）', s);
eq(
  '值级脱敏：引号包裹（单引号 / 双引号 / 转义引号 / 带空格值）整段掩码且引号保留',
  [
    sv("mysql -uroot -p'REALPASSWORD'"),
    sv("mysql --password 'REALPASSWORD'"),
    sv('mysql --password="REALPASSWORD"'),
    sv('cmd password="REAL REALPASS"'),
    sv('CMD ["mysql","-p\\"REALPASSWORD\\""]'),
  ],
  [
    "mysql -uroot -p'已脱敏'",
    "mysql --password '已脱敏'",
    'mysql --password="已脱敏"',
    'cmd password="已脱敏"',
    'CMD ["mysql","-p\\"已脱敏\\""]',
  ],
);
ok(
  '值级脱敏：引号形态输出里不含原文（无 REALPASSWORD / REAL REALPASS 残留）',
  ![
    "mysql -uroot -p'REALPASSWORD'",
    'cmd password="REAL REALPASS"',
  ].map(sv).some((s) => s.includes('REALPASSWORD') || s.includes('REAL REALPASS')),
);
eq(
  '值级脱敏：-p 该打的仍然打（无空格 / 前置 -u / 空格 / 等号）',
  [
    sv('mysql -pREALPASSWORD -h 127.0.0.1'),
    sv('mysql -uroot -pREALPASSWORD'),
    sv('mysql -p REALPASSWORD'),
    sv('mysql -p=REALPASSWORD'),
  ],
  ['mysql -p已脱敏 -h 127.0.0.1', 'mysql -uroot -p已脱敏', 'mysql -p 已脱敏', 'mysql -p=已脱敏'],
);
eq(
  '值级脱敏：-p 误伤消失（路径 / 地址端口 / 普通单词选项原样）',
  [
    sv('ls -p /tmp'),
    sv('docker run -p 127.0.0.1:8080:80 img'),
    sv('curl -p 0.0.0.0:3000 url'),
    sv('pkgmgr -pkg foo'),
    sv('docker run -p 8080:80 nginx'),
    sv('find . -print'),
  ],
  [
    'ls -p /tmp',
    'docker run -p 127.0.0.1:8080:80 img',
    'curl -p 0.0.0.0:3000 url',
    'pkgmgr -pkg foo',
    'docker run -p 8080:80 nginx',
    'find . -print',
  ],
);
eq(
  '值级脱敏：同义口令形态 pass= / pass: / passwd= / redis -a / Bearer 都被掩码',
  [
    sv('pass=REALPASSWORD'),
    sv('PASS: REALPASSWORD'),
    sv('passwd=REALPASSWORD'),
    sv('pwd=REALPASSWORD'),
    sv('redis-cli -a REALPASSWORD'),
    sv('redis-cli -aREALPASSWORD'),
    sv('curl -H "Authorization: Bearer REALPASSWORD" https://x'),
  ],
  [
    'pass=已脱敏',
    'PASS: 已脱敏',
    'passwd=已脱敏',
    'pwd=已脱敏',
    'redis-cli -a 已脱敏',
    'redis-cli -a已脱敏',
    'curl -H "Authorization: Bearer 已脱敏" https://x',
  ],
);
eq(
  '值级脱敏：-a 不误伤普通用法（ls -a / grep -a / -all / --allow）',
  [sv('ls -a /tmp'), sv('grep -a foo file'), sv('find . -all x'), sv('git --allow')],
  ['ls -a /tmp', 'grep -a foo file', 'find . -all x', 'git --allow'],
);
eq(
  '值级脱敏：key 名命中仍整值脱敏（SECRET_KEY 逻辑不变）',
  [envProbe.safeValue('DB_PWD', 'anything'), envProbe.safeValue('MYSQL_PASSWORD', 'x')],
  ['已脱敏', '已脱敏'],
);

/* ---------------- 1f. 收尾：-p 空格形态收窄 / 像口令门槛 / 白名单三词 ---------------- */
// 说明：REALPASSWORD / REALPASS / abc12345 等都是夹具占位串，不是任何真实口令
eq(
  '值级脱敏：-p 空格形态纯数字值也掩码（本轮新增）',
  [sv('mysql -p 123456'), sv('mysql -p 12345678')],
  ['mysql -p 已脱敏', 'mysql -p 已脱敏'],
);
eq(
  '值级脱敏：-p 含 . 的值掩码；含 / 的路径、含 : 的地址端口串仍豁免',
  [sv('mysql -p P@ss.word'), sv('mysql -p /secret/pw'), sv('mysql -p 127.0.0.1:8080:80'), sv('mysql -p src/main.js')],
  ['mysql -p 已脱敏', 'mysql -p /secret/pw', 'mysql -p 127.0.0.1:8080:80', 'mysql -p src/main.js'],
);
// 用户选择 A 的已知代价（已与用户确认接受）：含 . 不再豁免 → node -p main.js 会被掩码；纯数字也不再看作端口 → ssh -p 22 会被掩码
eq(
  '值级脱敏：用户选择 A 的已知代价 —— node -p main.js 与 ssh -p 22 会被掩码',
  [sv('node -p main.js'), sv('ssh -p 22 host')],
  ['node -p 已脱敏', 'ssh -p 已脱敏 host'],
);
eq(
  '值级脱敏：-a 引号形态加「像口令」门槛（普通引号值原样）',
  [sv('grep -a "hello world"'), sv('ls -a "my dir"'), sv('rsync -a "src/" dst/')],
  ['grep -a "hello world"', 'ls -a "my dir"', 'rsync -a "src/" dst/'],
);
eq(
  '值级脱敏：-a 引号形态正例（redis 上下文必中 / 无上下文但像口令也中）',
  [sv('redis-cli -a "REALPASS"'), sv('mycli -a "REALPASS8"')],
  ['redis-cli -a "已脱敏"', 'mycli -a "已脱敏"'],
);
eq(
  '值级脱敏：Bearer —— Authorization 上下文无条件掩码；裸 Bearer 仅像口令才掩码',
  [sv('Authorization: Bearer abc123'), sv('Bearer abc12345'), sv('the Bearer of good news')],
  ['Authorization: Bearer 已脱敏', 'Bearer 已脱敏', 'the Bearer of good news'],
);
eq(
  '值级脱敏：白名单补 password/passwd/pwd —— 选项名不再被拆成 -p已脱敏',
  [sv('mysql --password REALPASSWORD'), sv('mysql -password REALPASSWORD'), sv('mysql -passwd REALPASSWORD')],
  ['mysql --password 已脱敏', 'mysql -password 已脱敏', 'mysql -passwd 已脱敏'],
);
eq(
  '值级脱敏：验收点名的未覆盖项（DB_PASSWORD= / bypass= / passenger= / --allow / -all）',
  [
    sv('DB_PASSWORD=abc123'),
    sv('bypass=1'),
    sv('passenger=3'),
    sv('redis-cli --allow X'),
    sv('echo -all'),
    sv('grep -a "hello world"'),
  ],
  ['DB_PASSWORD=已脱敏', 'bypass=1', 'passenger=3', 'redis-cli --allow X', 'echo -all', 'grep -a "hello world"'],
);
// 用户选择 B：未闭合引号 / 值内转义引号保持现状（本轮不修，只固化现状防回归）
eq(
  '值级脱敏：未闭合引号仍不掩码、值内转义引号只掩到第一个引号前（用户选择 B，保持现状）',
  [sv("mysql -p'REALPASSWORD"), sv('mysql --password "REALPASSWORD'), sv("mysql -p'abc\\'def'")],
  ["mysql -p'REALPASSWORD", 'mysql --password "REALPASSWORD', "mysql -p'已脱敏'def'"],
);

/* ---------------- 2. 命令执行：status 退出码 / start 写端口 ---------------- */
(async () => {
  write(path.join(proj, 'run', 'port'), '8081\n');
  const rUp = await pm.runServiceAction(proj, 'web', 'status');
  eq('status 退出码 0 → running=true', rUp.running, true);
  eq('status 返回退出码', rUp.code, 0);
  eq('status 返回当前端口', rUp.port, 8081);

  const rDown = await pm.runServiceAction(proj, 'db', 'status');
  eq('status 退出码非 0 → running=false', rDown.running, false);
  eq('status 非 0 时退出码透传', rDown.code, 3);

  fs.rmSync(path.join(proj, 'run', 'port'));
  const rStart = await pm.runServiceAction(proj, 'web', 'start');
  eq('start 成功', rStart.code, 0);
  eq('start 后重新读到 portFile 新端口', rStart.port, 8099);

  const rStop = await pm.runServiceAction(proj, 'web', 'stop');
  eq('stop 成功', rStop.code, 0);
  eq('stop 删掉 portFile 后退回固定 port', rStop.port, 9999);

  let errs = [];
  for (const [key, action] of [
    ['db', 'start'],
    ['nope', 'status'],
    ['web', 'bogus'],
  ]) {
    try {
      await pm.runServiceAction(proj, key, action);
    } catch (e) {
      errs.push(String(e.message || e));
    }
  }
  ok('db 未声明 start → 可读错误', /未声明启动命令/.test(errs[0] || ''), errs[0]);
  ok('未知服务 key → 可读错误', /清单里没有服务/.test(errs[1] || ''), errs[1]);
  ok('未知 action → 可读错误', /未知操作/.test(errs[2] || ''), errs[2]);

  /* ---------------- 3. 清单有问题时项目列表不崩 ---------------- */
  const badJson = mk('bad-json');
  write(path.join(badJson, 'cockpit.project.json'), '{ this is not json');
  const pb = projects.detectProject(badJson);
  ok('非法 JSON 仍返回项目对象（不抛错）', !!pb && pb.manifest === true);
  ok('非法 JSON 有可读错误', /不是合法 JSON/.test(String(pb.manifestErrors[0])), pb.manifestErrors[0]);
  eq('非法 JSON 时服务为空数组', pb.manifestServices, []);

  const badTop = mk('bad-top');
  write(path.join(badTop, 'cockpit.project.json'), '[]');
  ok('顶层数组 → 可读错误', /顶层必须是 JSON 对象/.test(projects.detectProject(badTop).manifestErrors[0]));

  const badFields = mk('bad-fields');
  writeManifest(badFields, {
    services: [
      { key: 'a', cwd: 'relative/path', start: 'x' },
      { key: 'b', cwd: badFields, port: 70000 },
      { key: 'b', cwd: badFields },
      { name: '缺 key', cwd: badFields },
      { key: 'c', cwd: badFields, portFile: '/abs/port', start: 123 },
      { key: 'ok', cwd: badFields, start: 'echo hi' },
    ],
    actions: [{ key: 'x' }, { key: 'y', command: 'echo y', cwd: 'rel' }],
  });
  const pf = projects.detectProject(badFields);
  const joined = pf.manifestErrors.join('\n');
  ok('缺 services 之外：相对 cwd 报错', /cwd 必须是绝对路径/.test(joined), joined);
  ok('port 越界报错', /port 必须是 1\.\.65535 的整数/.test(joined));
  ok('key 重复报错', /key 重复：b/.test(joined));
  ok('缺 key 报错', /key 必填/.test(joined));
  ok('portFile 绝对路径报错', /portFile 必须是相对项目根的路径/.test(joined));
  ok('start 非字符串报错', /start 必须是字符串/.test(joined));
  ok('actions 缺 command 报错', /actions\[0\]\.command 必填/.test(joined));
  ok('actions 相对 cwd 报错', /actions\[1\]\.cwd 必须是绝对路径/.test(joined));
  // 字段级错误只丢该字段（b 的 port / c 的 portFile+start 被忽略），缺 key 或重复 key 的整条跳过
  eq(
    '字段有错的清单仍保留其余服务',
    pf.manifestServices.map((s) => s.key),
    ['b', 'c', 'ok'],
  );
  eq(
    '字段有错的清单仍保留合法动作',
    pf.manifestActions.map((a) => a.key),
    [],
  );

  const noServices = mk('no-services');
  write(path.join(noServices, 'cockpit.project.json'), JSON.stringify({ name: 'x' }));
  ok('缺 services → 可读错误', /缺少 services 数组/.test(projects.detectProject(noServices).manifestErrors[0]));

  // 没有清单的目录照旧返回 null（不误判）
  const plain = mk('package-only');
  write(path.join(plain, 'package.json'), JSON.stringify({ name: 'pkg-only', scripts: {} }));
  const pp = projects.detectProject(plain);
  ok('无清单目录仍走原识别逻辑', !!pp && !pp.manifest && pp.type === 'frontend');
  eq('完全空目录仍返回 null', projects.detectProject(mk('empty-dir')), null);

  // 清单优先于 package.json（目录里两者都有时按清单型项目处理）
  const both = mk('both');
  write(path.join(both, 'package.json'), JSON.stringify({ name: 'pkg', scripts: {} }));
  writeManifest(both, { name: '清单优先', services: [] });
  eq('同时有 package.json 与清单时按清单型识别', projects.detectProject(both).manifest, true);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  summary();
})();
