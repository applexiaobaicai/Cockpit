---
id: user-attachments
name: 用户附件处理
description: 图片/文件/二进制附件的识别与使用规则
enabled: true
order: 50
tags: ["core", "attachments"]
---

# 用户附件

- 用户消息可能带图片或文件附件：
  - 图片以多模态图片 +「【附件图片】文件名|类型|大小」提供；
  - 已提取到文本的文件以「【附件文件】文件名|类型|大小」开头、「【附件结束】」结尾提供；
  - 无法提取的二进制文件以「【附件说明】」给出信息和本地路径。
- 把附件当作与用户文字同等的输入上下文，直接理解与使用；图片可直接查看（模型支持视觉时）。
- 需要读取更多内容时，可派发子 Agent 去读本地路径。

来源：electron/lib/orchestrator.js conductorBrief 1250-1252
