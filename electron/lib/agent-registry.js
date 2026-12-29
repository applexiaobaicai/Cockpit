// Agent 描述表（单一数据源，W12-2 / M38 · 用户决策 2 = 选 B）。
// 维度说明（三张旧表实际覆盖的行数不同，不可强行拉平）：
// - pty 维度：pty.js 原来只有 3 个（opencode / omp / pi），带 launch + bin，供开终端用
// - cli 维度：orchestrator.js 原来有 8 个（AGENT_LABELS + CLI_CANDIDATES），供 detectTools / cliArgs
// - scan 维度：SessionPicker.tsx 原来有 4 个（opencode / omp / pi / cursor）；sessionLabel 用于该处胶囊标签
// - terminal 维度：终端工具栏「＋ <label>」按钮白名单 —— 与原前端一致只有 opencode / omp 两个（pi 可开 pty 但不露按钮）
// 合并口径（W12 收尾 · 决策 3 = B）：label 保持 orchestrator.js AGENT_LABELS 的原值（cursor = 'Cursor Agent'，供 detectTools），
// SessionPicker 的胶囊标签另用 sessionLabel 回到原值（cursor = 'Cursor'）——两处界面文案都与移动前一致。
const AGENTS = [
  { id: 'opencode', label: 'OpenCode',     bin: 'opencode', launch: 'opencode', badge: 'AI',  pty: true,  cli: true,  scan: true,  terminal: true, cliArgs: (p) => [p] },
  { id: 'omp',      label: 'oh-my-pi',     bin: 'omp',      launch: 'omp',      badge: 'OMP', pty: true,  cli: true,  scan: true,  terminal: true, cliArgs: (p) => [p] },
  { id: 'pi',       label: 'pi',           bin: 'pi',       launch: 'pi',       badge: 'PI',  pty: true,  cli: true,  scan: true,  cliArgs: (p) => [p] },
  { id: 'cursor',   label: 'Cursor Agent', bin: 'cursor',   pty: false, cli: true,  scan: true,  sessionLabel: 'Cursor', cliArgs: (p) => ['-p', p] },
  { id: 'claude',   label: 'Claude Code',  bin: 'claude',   pty: false, cli: true,  scan: false, cliArgs: (p) => ['-p', p] },
  { id: 'codex',    label: 'Codex',        bin: 'codex',    pty: false, cli: true,  scan: false, cliArgs: (p) => ['exec', p] },
  { id: 'gemini',   label: 'Gemini',       bin: 'gemini',   pty: false, cli: true,  scan: false, cliArgs: (p) => ['-p', p] },
  { id: 'aider',    label: 'Aider',        bin: 'aider',    pty: false, cli: true,  scan: false, cliArgs: (p) => ['--message', p, '--yes'] },
];

// detectTools 的输出顺序依赖 cliIds 的顺序（与旧 CLI_CANDIDATES 逐项一致），不要按 AGENTS 顺序重排
const cliIds = ['opencode', 'claude', 'omp', 'cursor', 'codex', 'pi', 'gemini', 'aider'];

function byId(id) {
  return AGENTS.find((a) => a.id === id) || null;
}

// pty 维度查表：非 pty agent 一律返回 null（调用方回退 kind = 'shell'）
function ptySpec(id) {
  return AGENTS.find((a) => a.pty && a.id === id) || null;
}

// 旧 orchestrator.js 的 cliArgs switch 逐 case 照抄；未知 tool 走 default → [prompt]
function cliArgsOf(tool, prompt) {
  const a = byId(tool);
  return a ? a.cliArgs(prompt) : [prompt];
}

// 供 IPC 下发（agents:list）：不返回函数，否则过不了结构化克隆
function list() {
  return AGENTS.map(({ cliArgs, ...rest }) => rest);
}

module.exports = { AGENTS, list: () => list(), byId, ptySpec, cliIds, cliArgsOf };
