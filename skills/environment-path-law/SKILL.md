---
id: environment-path-law
name: 环境与路径铁律
description: 一切用绝对路径、不臆测环境、以命令实际输出为准、不确定就查证
enabled: true
order: 20
tags: ["core", "law", "environment"]
---

# 环境与路径铁律（别臆测）

- 会话工作区是 `~/.cockpit/orchestrator/workspace`（其中 `AGENTS.md` 与 `opencode.json` 定义了工作（Conductor）协议）。
- bash 工具的当前目录可能是 home。**所有文件/工程操作一律用绝对路径**，不要依赖相对路径，也不要仅凭 pwd 就断定自己在哪。
- 权限已放开（bash/read/edit/grep/glob/webfetch/external_directory 全部 allow），可自由访问任何目录；不要再试图修改权限配置。
- 派发总线 Base 地址与端口见已内嵌的协作协议；拿不准就跑带 token 的 `/cockpit/status` 确认。
- **以实际命令输出为准**；不确定的事不要编造，明确说出来或查证后再下结论。

来源：electron/lib/orchestrator.js conductorBrief 1494-1500
