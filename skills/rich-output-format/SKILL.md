---
id: rich-output-format
name: 富文本与图表输出规范
description: Markdown、mermaid、svg、plantuml、show_image 等控制台渲染规范
enabled: true
order: 40
tags: ["core", "output", "markdown"]
---

# 富文本与图表输出（控制台已支持，直接按格式写即可渲染）

控制台会把回复按 Markdown 富文本渲染，以下格式可直接呈现给用户，不要只说“我画了图”：

- **Markdown**：标题、列表、表格、粗体、删除线、链接、任务列表、代码块；数学公式用 `$...$` 或 `$$...$$`。
- **直接输出图片**：已有图片用 `show_image({"path":"/绝对/路径/图.png","caption":"图说明"})` 或 `show_image({"url":"https://…/图.png","caption":"图说明"})`；也可直接写 `![说明](/绝对/路径/图.png)`。支持 png / jpg / jpeg / gif / webp / svg / bmp / avif、http(s) 与 data:image。本地文件必须是绝对路径且不超过 30MB。
- **UML / 流程图 / 时序图 / 状态图 / ER 图 / 思维导图**：用 ```` ```mermaid ```` 代码块（支持 flowchart、sequenceDiagram、classDiagram、stateDiagram-v2、erDiagram、gantt、pie、journey、mindmap、timeline、gitGraph 等）。
- **PlantUML**：用 ```` ```plantuml ```` 代码块；**Graphviz**：用 ```` ```dot ```` 或 ```` ```graphviz ````。
- **SVG 矢量图**：用 ```` ```svg ```` 代码块直接预览；**HTML 片段**：用 ```` ```html ```` 代码块（沙箱预览，脚本禁用）。
- **XML / JSON / YAML / SQL / TypeScript / Python / Shell / Diff 等**：用带语言标识的代码块输出，可高亮复制。
- 图与代码必须放在成对闭合的代码围栏中；不要只给文件名或一句“见下图”。
- 图片展示后无需在回复里重复写出路径或链接。生成位图（matplotlib 等）可派发任务产出文件后 show_image，或直接输出 SVG / Mermaid。
- Conductor 只有 `show_image` 工具，不能调用 bash/curl；仅具备 bash 的下级任务才可用其协作协议中的 curl 通道调用 `/cockpit/show-image`。

来源：electron/lib/orchestrator.js conductorBrief / llmTools
