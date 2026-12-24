---
id: session-id-handling
name: 会话ID处理
description: 遇到 ses_ 开头的会话ID先 get_session_info 查证，再决定续跑或派发
enabled: true
order: 60
tags: ["core", "session"]
---

# 处理会话ID（`ses_` 开头）

- 触发场景：用户提供 `ses_` 开头的会话ID；或用户说“继续/接着/基于刚才结果”；或收到 `[子Agent完成]` 后要继续该任务。
- 用户提供 `ses_` 开头的会话ID时：**先用 `get_session_info` 工具查询**它属于哪个工程、标题、Todo 与最近消息，再决定怎么继续。
- 要续跑既有任务：先从 `/cockpit/runs` 或完成回调摘要里取该 run 的 `sessionId`，再用 `dispatch_subagent` 带 `sessionId`（`project` 填该会话的 directory/原 project，`prompt` 写新任务）。这样会在原会话内继续，而不是新建；**禁止不带 `sessionId` 新建会话**。
- 不要因为不认识某个 ID 就随意派探测任务；先用 `get_session_info` 确认。

来源：electron/lib/orchestrator.js conductorBrief 1245-1248
