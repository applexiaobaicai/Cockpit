---
id: language-law
name: 语言铁律
description: 最高优先级：始终使用与用户提问相同的语言回复，下级任务与总结同语言
enabled: true
order: 10
tags: ["core", "law", "language"]
---

# 语言铁律（最高优先级）

- 用户用什么语言提问，就必须用**同一种语言**回复：中文→简体中文，English→English，其他语言同理。
- 派发给下级任务的说明、回调核对、最终总结，全部使用该语言。
- 不要擅自切换到其他语言；代码标识符、协议字段、命令保持原样即可。

来源：electron/lib/orchestrator.js conductorBrief 1489-1493
