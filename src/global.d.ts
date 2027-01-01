export {};

// window.devdeck 的类型契约（W5-4 / M32）：先用骨架 + 与 electron/preload.js 顶层键对齐，
// 成员内部仍为 any，按实际使用通道分批精确化（勿在无关批次里顺手收敛）。
interface DevdeckApi {
  store: any;
  dialog: any;
  ws: any;
  agents: any;
  project: any;
  manifest: any;
  fe: any;
  be: any;
  proc: any;
  tools: any;
  tunnel: any;
  pty: any;
  attach: any;
  orchestrator: any;
  plugins: any;
  skills: any;
  llm: any;
  fav: any;
  fs: any;
  auth: any;
  sessions: any;
  notify: any;
  clip: any;
  onProcLog: any;
  onProcUpdate: any;
  onTunnelLog: any;
  onTunnelUpdate: any;
  onPtyData: any;
  onPtyUpdate: any;
  onPtyExit: any;
  onPtyRemoved: any;
  onFavChanged: any;
}

declare global {
  interface Window {
    devdeck: DevdeckApi;
  }
  /** agents:list（W12-2 / M38）下发的 Agent 描述：来自 electron/lib/agent-registry.js */
  interface AgentInfo {
    id: string;
    label: string;
    bin?: string;
    launch?: string;
    badge?: string;
    pty?: boolean;
    cli?: boolean;
    scan?: boolean;
    /** SessionPicker 胶囊标签（缺省回退 label；cursor 用 'Cursor'） */
    sessionLabel?: string;
    /** 终端工具栏是否渲染「＋ <label>」按钮（与原前端一致：只有 opencode / omp） */
    terminal?: boolean;
  }
}
