# Cockpit 记忆碎片化机制 · 实现计划

> 版本：v1（计划稿）  
> 范围：工作 / 任意任务的任务记忆碎片、激活召回、记忆等级与权重归一化、命中强化、持久化与缓存  
> 关联文档：`docs/cockpit-memory-architecture.svg`

---

## 1. 背景与目标

### 1.1 现状基线（已落地）

| 能力 | 状态 |
|---|---|
| 工作历史分目录持久化 `conductors/<id>/{meta,messages,memory}.json` | ✅ 已实现 |
| 原始历史完整保留，不按条数/长度裁剪 | ✅ 已实现 |
| 长期记忆摘要 `memory.json`（folded / faded / level 1-2） | ✅ 已实现 |
| 模型视图压缩：近景 32K、旧回合折叠、单条大工具结果/长回复头尾压缩 | ✅ 已实现 |
| 模型视图 WeakMap 缓存 + 长度缓存 + 图片 base64 缓存 | ✅ 已实现 |
| 工作间任务/回调/会话/总线 token 隔离 | ✅ 已实现 |
| 移除 `max_tokens`、空回复报错 | ✅ 已实现 |

### 1.2 缺口

1. 长期记忆只是按时间 “舍远取近”，**没有按任务建立记忆索引**；旧任务细节被折叠后无法被精准唤醒。
2. 下级任务回调只带回一段结果摘要，**不会带回该任务当初的约束、决策、文件、上下文**。
3. 记忆权重只有 FIFO/简单 level，**没有命中强化、等级升级、归一化权重淘汰**。
4. 没有任务记忆碎片文件、没有 `recall_memory` 工具、没有调试观测面。
5. 记忆折叠、命中、权重变化缺少统一持久化模型与审计。

### 1.3 目标

- **任务碎片创建**：工作或任意任务触发新任务时，为该任务建立 `frag_<runId>` 记忆碎片与索引。
- **线索唤醒**：任务回调、用户提及、`recall_memory` 命中时激活碎片，把被压缩丢掉的上下文重新注入本轮模型请求。
- **等级与权重**：反复被强调/命中的记忆升级、加权；压缩淘汰按归一化权重进行，高等级记忆丢弃权重更低、半衰期更长。
- **持久化与缓存**：碎片、索引、命中审计、权重全部落盘到工作独立目录；多级缓存避免重复序列化；不破坏原始历史、不突破既有隔离。

### 1.4 设计原则

- **原始历史不可变**：`messages.json` 只追加，记忆层只作为派生数据，可重建。
- **确定性优先**：碎片抽取、命中评分、权重计算全部本地确定性完成，不依赖额外模型调用；模型语义提炼只做可选增强。
- **失败不阻塞任务**：记忆读写/索引错误只记日志，绝不影响任务派发与模型对话。
- **工作隔离**：碎片/索引/hits 严格按 `conductorId` 隔离；下级任务树内继承，跨工作拒绝。
- **请求有界**：无论历史多大，进入上游请求的上下文保持几十 KB 量级。

---

## 2. 目标架构与数据模型

### 2.1 目录结构（每工作独立）

```
~/.cockpit/orchestrator/conductors/<cid>/
├── meta.json
├── messages.json                 # 原始会话（完整保留，不变）
├── memory.json                   # 长期记忆摘要 v2（新增 id/level/weight/hits/refs）
└── memory/
    ├── index.json                # 线索索引
    ├── fragments/
    │   └── frag_<runId>.json     # 任务记忆碎片
    └── hits.jsonl                # 命中/强化审计（可选，按大小轮转）
```

### 2.2 记忆碎片 `frag_<runId>.json`

```json
{
  "schema": 2,
  "id": "frag_run_mxyo8ct1_fh9s",
  "conductorId": "cond_mxyjg68q_cc6g",
  "taskId": "run_mxyo8ct1_fh9s",
  "rootTaskId": "run_mxyo8ct1_fh9s",
  "parentTaskId": null,
  "project": "/Users/shenyong/Documents/workspace/comac-web",
  "title": "只读调研：comac-web 现状",
  "kind": "task",
  "summary": "任务目标/范围/结论摘要",
  "keywords": ["检查单模板", "签出", "新老数据对照"],
  "entities": {
    "runIds": ["run_mxyo8ct1_fh9s"],
    "files": ["packages/comac-dar/src/views/..."],
    "symbols": ["CheckItemTable", "useEditMap"],
    "sessions": ["ses_xxx"]
  },
  "facts": [
    {
      "id": "fact_1",
      "kind": "goal|constraint|decision|result|artifact|open_question",
      "text": "只允许修改 comac-web 目录，不要 git commit",
      "source": { "msgStart": 120, "msgEnd": 124 },
      "level": 3,
      "emphasisCount": 1,
      "hits": 0,
      "lastHitAt": null
    }
  ],
  "links": [
    { "target": "frag_run_parent", "relation": "parent", "weight": 0.8 }
  ],
  "stats": {
    "createdAt": 1797940000000,
    "updatedAt": 1797940000000,
    "hitCount": 0,
    "lastHitAt": null,
    "level": 1,
    "rawWeight": 1.0,
    "status": "active|dormant|archived"
  }
}
```

### 2.3 索引 `index.json`

```json
{
  "schema": 2,
  "byTaskId": { "run_xxx": "frag_run_xxx" },
  "byParent": { "run_parent": ["frag_run_child1", "frag_run_child2"] },
  "byProject": { "/abs/project": ["frag_run_xxx"] },
  "byKeyword": { "检查单": ["frag_run_xxx"] },
  "byEntity": { "run_xxx": ["frag_run_xxx"], "CheckItemTable": ["frag_run_yyy"] }
}
```

### 2.4 长期记忆 `memory.json` v2

在现有结构上扩展条目字段：

```json
{
  "schema": 2,
  "folded": 364,
  "faded": 120,
  "entries": [
    {
      "id": "mem_001",
      "level": 2,
      "role": "user|assistant|tool",
      "text": "压缩后的记忆文本",
      "emphasisCount": 0,
      "hits": 0,
      "lastHitAt": null,
      "rawWeight": 1.2,
      "refs": ["frag_run_xxx"],
      "updatedAt": 1797940000000
    }
  ],
  "updatedAt": 1797940000000
}
```

### 2.5 运行时 `run` 扩展字段

- 新增内部字段 `fragmentId`（默认 `frag_<runId>`），不参与对外 `publicRun` 展示或仅调试暴露。

---

## 3. 核心模块设计

### 3.1 新增 `electron/lib/memory-store.js`

职责：碎片 CRUD、索引维护、检索、激活、强化、权重计算、淘汰、持久化。建议导出：

```js
class MemoryStore {
  constructor(conductorDir, conductorId, opts)
  init()/load()/rebuildIndex()/persistIndex()

  createTaskFragment(run, { prompt, title, project, parentFragmentId, contextSlice })
  getFragmentByTaskId(runId)
  updateFragmentResult(runId, { status, result, error, runId })
  linkFragments(fromId, toId, relation, weight)

  retrieveCues(cues, { limit, minScore })        // 用户消息/关键词检索
  activate(ids, { cue, turnId, reason })          // 命中 + 权重重算 + 审计
  markEmphasis(target, { text, source })          // 显式强调 / 重复事实
  buildActivationBlock(activated, { budgetChars }) // 生成注入模型的记忆块

  decayAndNormalize(now)                          // 半衰期衰减 + 池内归一化
  evictByBudget(entries, budgetChars)             // 按归一化权重淘汰/降级
  consolidate(memoryEntries)                      // 长期记忆与碎片 refs 融合
  stats()/debugDump()
}

// 纯函数（便于单测）
levelFactor(level) -> number
rawWeight(memory, now, ctx)
normalizeWeights(items) -> p_i[]
recencyDecay(ageTurnsOrMs, level)
```

### 3.2 权重与等级模型（初始默认值，均可配置）

**等级定义**

| 等级 | 含义 | 默认基础来源 |
|---|---|---|
| L1 | 日常过程记忆 | 普通消息、常规工具结果 |
| L2 | 有用上下文 | 任务目标、阶段结论 |
| L3 | 关键约束/决策 | prompt 中的约束、验收标准、架构决策 |
| L4 | 明确强调/反复提及 | 用户强调、多次重复事实 |
| L5 | 铁律/长期有效 | 语言铁律、长期规则、不可违反约束 |

**公式**

```
f(level) = [1, 1.7, 2.9, 5.0, 8.5][level-1]

raw_i = base_i
      × f(level_i)
      × (1 + α·ln(1 + hits_i))          // α = 0.6
      × (1 + β·emphasis_i)              // β = 0.5
      × r(age_i, level_i)               // 衰减
      × (1 + γ·linkStrength_i)          // γ = 0.3

r(age, level) = 0.5 ^ (age / halfLife(level))
halfLife(level) = [6, 12, 24, 48, 96]（已选定：按小时）
```

**归一化与淘汰**

- 候选池：同一轮压缩的待淘汰记忆条目，或同一轮召回的候选碎片。
- `p_i = raw_i / Σ raw_j`；高等级/高命中/高强调 → 高 `p_i`。
- 压缩淘汰按 `p_i` 升序执行：先降级（压缩文本）再淡化（从模型上下文移除，但碎片/长期记忆元数据保留）。
- 可选的丢弃概率形式：`P(drop_i) ∝ (1 - p_i)`；默认采用确定性排序保证可预测与可测。
- 命中升级阈值：`hitCount` 达到 2 / 5 / 10 或 `emphasisCount` ≥ 1 时 `level + 1`（封顶 5）；升级后立即持久化并重算 `rawWeight`。

### 3.3 命中评分模型

```
cueScore_i = match_i × p_i × recencyBoost_i × (1 + 0.2 × linkMatch_i)
```

- `match_i`：runId 精确 = 3.0；project 路径 = 2.0；标题/关键词 = 1.5；实体/内容重叠按 TF-IDF 风格 ≈ 1.0。
- Top-K = 3，阈值默认 0.8；同轮同碎片只计 1 次命中。
- 每次命中：`hitCount++`、`lastHitAt=now`、`rawWeight` 重算；追加 `hits.jsonl` 事件。
- 共激活碎片（同轮命中≥2）互相 `links.weight` +0.1（上限 1.0）。

### 3.4 记忆生命周期

```
触发新任务──► 创建碎片（目标/约束/验收/文件/关键词/父快照）
                 │
旧回合折叠 ──► 长期记忆条目 refs 指向碎片
                 │
回调/提及/工具查询 ──► 命中评分 Top-K ──► 激活( hits++ · weight ↑ )
                 │                              │
                 │                              ▼
                 │                     激活记忆块注入当前回合模型上下文
                 ▼
        反复强调 ──► emphasis++ ──► level ↑ ──► 淘汰时权重更低、保留更久
                 │
         长期未命中 ──► 半衰期衰减 ──► dormant ──► 压缩/淡化（文件仍保留）
```

---

## 4. 与现有代码的集成点

| 文件 / 函数 | 改造内容 | 阶段 |
|---|---|---|
| `electron/lib/memory-store.js` | 新增 MemoryStore + 纯函数权重/评分/抽取 | M1 |
| `orchestrator.js: init/loadConductors` | 初始化每工作的 MemoryStore；加载 `memory/index`；损坏自动重建 | M1 |
| `orchestrator.js: dispatch` | run 创建后 `createTaskFragment`；继承 parent/root；`run.fragmentId`；续跑/唤醒不重复建碎片只挂靠 | M1 |
| `orchestrator.js: dispatchOpenCode` | 保留原始 prompt；可选在下级任务 env 传入 `COCKPIT_FRAGMENT_ID`（P2 可选） | M2 |
| `orchestrator.js: onRunFinished` | `updateFragmentResult` 写回结果/状态/错误/产物；触发结果事实提取 | M1 |
| `orchestrator.js: routeCallback` | 按 `fromRun.id` 精确查碎片 → `activate`；将激活列表随消息投递给目标工作/任务 | M2 |
| `orchestrator.js: wakeTaskWithCallback` | prompt 注入该任务原碎片上下文（而不是只给回调文本） | M2 |
| `orchestrator.js: sendToConductor` | 支持携带 `opts.activations`；按回合排队原样传给 `directTurn` | M2 |
| `orchestrator.js: directTurn` | 接收 activations；用户消息先做线索检索合并；`buildModelContext(conductor, activations)` | M2/M3 |
| `orchestrator.js: buildModelContext` | 注入“激活记忆块”（优先级 L3+ facts，≤6K 字符）；保持 system+长期记忆前缀稳定；不写回 raw 消息 | M2 |
| `orchestrator.js: applyMemoryBudget` | 从 FIFO 改为权重归一化排序淘汰/降级；高等级保留；refs 更新 | M4 |
| `orchestrator.js: load/saveConductorMemory` | memory.json v1 → v2 迁移与读写；维护 stats/refs | M4 |
| `orchestrator.js: execTool/llmTools` | 新增 `recall_memory` 工具（仅当前工作）；描述补充隔离说明 | M3 |
| `orchestrator.js: conductorBrief` | 增加一段记忆机制说明：可调用 `recall_memory`、回调动作为激活线索 | M3 |
| `electron/main.js` / `preload.js` | 可选新增 `orchestrator:memoryDebug` IPC（查看碎片/权重/命中） | M5 |
| `OrchestratorConsole.tsx` | 可选记忆调试面板/回合激活标记（默认折叠，不干扰主 UI） | M5 |

> 隔离要求：所有 fragment/index/hits 读写必须带 `conductorId` 校验；HTTP 总线/工具/回调全部只能访问当前 token 所属工作的碎片。

---

## 5. 激活上下文注入格式（模型视图）

在 `buildModelContext` 返回的消息中，于**触发本次回复的最新 user/callback 消息之前**插入一条临时消息（不写入 `messages.json`）：

```
[任务记忆激活]
- 命中方式：callback(run_mxyo8ct1_fh9s) / cue(关键词: 检查单模板)
- 碎片：frag_run_mxyo8ct1_fh9s｜标题：检查单模板页改造 v1｜等级 L3｜命中 3 次
- 关键记忆：
  · [L3 约束] 只允许修改 comac-web 目录，禁止 git commit
  · [L3 决策] 使用 Vue3 <script setup> + ant-design-vue 重写，不照抄 React 代码
  · [L2 产物] packages/comac-dar/src/views/checklist-template/*.vue
  · [L2 未决] 需要补充 5 张原型图对应的交互说明
- 上次结果摘要：...
```

规则：
- 默认最多激活 3 个碎片，激活块 ≤ 6K 字符；超预算按 `p_i` 截断 facts，L3+ 优先保留。
- 激活块只在请求中存在，不修改原始历史；下一次普通请求不重复注入（除非再次命中）。
- 与长期记忆摘要的关系：长期记忆负责“常驻远记忆”，激活块负责“临时唤醒细节”。

---

## 6. 缓存设计

| 层级 | 内容 | 策略 |
|---|---|---|
| L1 模型视图缓存 | `modelViewEntry` WeakMap + 已序列化长度；图片 dataURL cache | 已实现；碎片激活块文本按 `fragment.id+version+fingerprint` 小 cache |
| L2 碎片热缓存 | 每工作 FragmentStore 的 index、最近访问碎片 LRU（64） | 启动时加载 index；新碎片/激活时更新 |
| L3 磁盘持久化 | `memory/index.json`、`fragments/*.json`、`hits.jsonl`、`memory.json` | 原子写（tmp+rename）；创建/升级/回调命中立即落盘；普通 hit 计数 200ms debounce 合并，回合结束/退出前强制 flush |
| Prompt 前缀 | system（brief + 长期记忆）+ 历史近期消息 | 激活块插在最新消息前，保证旧前缀稳定利于 provider prompt cache |

索引损坏恢复：启动扫描 `fragments/*.json` 自动重建 `index.json`。

---

## 7. 迁移与兼容

1. 启动时若 `<cid>/memory/` 不存在则创建，`memory.json` v1 条目补齐新字段（`id/level/hits/emphasis/refs/rawWeight`），写回 v2，并保留 `.bak-v1` 备份（可选）。
2. 现有 `messages.json` 不改动；碎片创建只对应新任务，历史旧任务可通过回调/关键词懒创建碎片（从历史消息回溯匹配 runId）。
3. 删除/归档工作：`memory/` 随目录整体归档/恢复；token 撤销逻辑不变。
4. 升级前压缩的长期记忆条目无 `refs` 时按纯权重参与淘汰，不影响运行。

---

## 8. 测试计划

建议新建 `tests/`（Node 内置 `node:test`，无需新增依赖）：

### 8.1 单元测试
- `levelFactor / rawWeight / recencyDecay / normalizeWeights` 数学与边界。
- 强调/命中触发等级升级、封顶、持久化字段更新。
- 归一化淘汰：高等级条目 vs 低等级条目同一预算下保留顺序正确；低权重先降级/淡化。
- 索引创建/查询/损坏重建；碎片 CRUD 与原子写入。

### 8.2 集成测试（临时目录 + 临时 bus，不碰线上数据）
- 工作 `dispatch` → 生成 `frag_<runId>` 与 `index.byTaskId`。
- 历史折叠后触发该 run 的 callback → `routeCallback` 激活碎片 → `directTurn` 模型上下文包含“任务记忆激活”块与 L3 约束。
- 用户消息关键词/项目/runId 命中 → 自动检索激活并更新 hits/level。
- `wakeTaskWithCallback` 续跑 prompt 含碎片记忆。
- `recall_memory` 工具仅返回当前工作碎片；跨工作查询/回调被拒绝。
- 重启后 load：碎片、权重、hits、等级、memory v2 完整恢复。
- 重复命中同轮去重；强调语句触发 emphasis/level++。
- 请求体预算：合成 30×600KB 工具结果 + 激活块仍 ≤ 约 50KB；长历史不重新序列化。
- 兼容回归：现有分目录持久化、归档恢复、隔离 token、记忆压缩、视图缓存测试全绿。

### 8.3 校验命令
- `node --check electron/lib/memory-store.js electron/lib/orchestrator.js`
- `npx tsc --noEmit -p tsconfig.json`
- `node --test tests/memory*.test.js`
- 如有前端改动：`npx vite build`

---

## 9. 实施阶段与任务清单

### M1 存储与碎片基础（P1）
- [x] 新建 `electron/lib/memory-store.js`：目录初始化、schema、原子写、索引、重建。（已实现：`20ef5b7`，`electron/lib/memory-store.js` `init:328` 目录初始化、`SCHEMA:36`、`atomicWrite:176`（tmp→renameSync）、`rebuildIndex:389`、`persistIndex:410`、`INDEX_KEYS:68` 五种索引；回归 `scripts/selftest-memory-store.js`）
- [x] 纯函数：等级、权重、衰减、归一化、评分。（已实现：`20ef5b7`，`electron/lib/memory-store.js` `levelFactor`/`halfLife:39-41`、`recencyDecay:91`、`rawWeight:116`、`normalizeWeights:147`、`cueMatchScore:270`；回归 `scripts/selftest-memory-store.js` §1/§9）
- [x] `dispatch` 创建碎片（含父碎片/上下文快照/关键词/实体）。（已实现：`b947590`，`electron/lib/orchestrator.js:2759-2764 dispatch` → `electron/lib/memory-integration.js:241 recordTask` → `electron/lib/memory-store.js:542 createTaskFragment`（`extractKeywords:555`、`extractEntities:556`、`extractFacts:558`、parent link `:560`）；上下文快照默认取 `prompt.slice(0,400)` 或传入 `contextSlice.summary:572`；回归 `scripts/selftest-memory-integration.js` §5、`scripts/selftest-memory-store.js` §2）
- [x] `onRunFinished` 结果回写碎片。（已实现：`b947590`，`electron/lib/orchestrator.js:3275-3279 onRunFinished` → `electron/lib/memory-integration.js:273 recordRunResult` → `electron/lib/memory-store.js:622 updateFragmentResult`（done/error/aborted 各自占位）；回归 `scripts/selftest-memory-integration.js` §5、`scripts/selftest-memory-store.js` §3）
- [x] `memory.json` v1→v2 迁移与加载。（已实现：`ce972ab`，`electron/lib/orchestrator.js:1013 loadConductorMemory` 兼容读取（v2 字段白名单 `:1022-1033`：id/refs/hits/emphasisCount/lastHitAt/rawWeight/updatedAt，legacy v1 条目只保留 level/role/text、不凭空补键）、`:1040` 按条目是否带 `refs` 判定 `schema`（懒升级）、`:1053 saveConductorMemory` 原子写；回归 `scripts/selftest-memory-m4b.js` §1）
- [x] 单元测试 + 重启恢复测试。（已实现：`20ef5b7`，恢复路径 `electron/lib/memory-store.js:328 init()/341 load()` 从 `index.json`+`fragments/*.json` 重建；回归 `scripts/selftest-memory-store.js` §2（`:119` 新实例读回、`:174` 由 fragments 复原索引、`:242-243` 重启后 hitCount/level/lastHitAt/rawWeight 完整恢复，共 135 项 PASS））

### M2 回调激活闭环（P1）
- [x] `routeCallback` 命中碎片并产生 activation。（已实现：`b947590`，`electron/lib/orchestrator.js:3315 routeCallback` → `:3347-3356 memory-integration.js:371 callbackActivation` → `memory-store.js:849 activate`，`:3359 sendToConductor({activationBlock, activatedIds})`；回归 `scripts/selftest-memory-integration.js` §9、`scripts/selftest-memory-m4b.js:178`）
- [x] `sendToConductor`/`directTurn` 传递回合级 activations。（已实现：`b947590`，`electron/lib/orchestrator.js:1991-1994 sendToConductor` 取 `activationBlock`/`activatedIds` 传 `directTurn:2000`，`:2050-2056 turnActivation` 合并并 `excludeIds: alreadyActivated` 去重，`:2093` 送 `buildModelContext`；回归 `scripts/selftest-memory-integration.js` §8/§9、`scripts/selftest-memory-m3b.js` §3）
- [x] `buildModelContext` 注入激活记忆块（≤6K、最多 3 碎片）。（已实现：`b947590`，限额常量 `electron/lib/memory-integration.js:24 ACTIVATION_BUDGET_CHARS=6000`、`:25 MAX_ACTIVATED_FRAGMENTS=3`（与 `memory-store.js` `DEFAULT_OPTS` `budgetChars:6000`/`maxActivations:3`/`topK:3` 一致）；`memory-store.js:948-985 buildActivationBlock` 硬截断；`orchestrator.js:1331-1341` 插在最新 user 消息之前、不写回 messages.json；回归 `scripts/selftest-memory-integration.js` §3/§8、`scripts/selftest-memory-store.js` §11）
- [x] `wakeTaskWithCallback` 注入原任务碎片上下文。（已实现：`b947590`，`electron/lib/orchestrator.js:3626 wakeTaskWithCallback` → `:3643-3651 dispatch({source:'callback', parentId: targetRun.id})` → `:2761-2767 isResumeRun → recordTask({resumeFromTaskId}) → taskActivation({reason:'wake', includeOwnFragment:true})` 拼进 `execPrompt:2772-2775`；回归 `scripts/selftest-memory-integration.js:229-243`（同分支：不新建碎片、注入原任务碎片激活块），注：`wakeTaskWithCallback` 函数本身为间接覆盖）
- [x] 端到端测试：折叠→回调→上下文出现原约束/决策。（已实现：`b947590`，`electron/lib/orchestrator.js:1273-1275` 折叠旧回合进 `memory.entries`/`folded`、`electron/lib/memory-integration.js:371 callbackActivation` 回调命中激活、`electron/lib/orchestrator.js:1331-1341` 激活块插在最新 user 消息之前（`:1339` 截到 `ACTIVATION_BUDGET_CHARS=6000`）；回归 `scripts/selftest-memory-integration.js` §10（`:363` 用例、折叠断言 `:380-382`、回调 hitCount 恰 +1 `:404`、请求内出现原约束/原决策 `:405-407`，71→78 项））

### M3 检索、命中模型与工具（P2）
- [x] 用户消息线索抽取 + Top-K 检索激活。
- [x] `hits.jsonl` 审计、命中去重、`hitCount/lastHitAt` 持久化。
- [x] 强调检测（关键词 + 重复事实）→ `emphasisCount++` / `level↑`。
- [x] 共现 links 强化。
- [x] 新增 `recall_memory` 工具并接入 `conductorBrief` 工具说明与隔离校验。
- [x] 测试：命中加权、等级升级、跨工作隔离。

已实现：`electron/lib/memory-store.js`（`queryIndex:604`、`activate:746` 命中/共现 links、`markEmphasis:801`、`hits.jsonl:305/580`）、`electron/lib/memory-integration.js`（线索 `:87/107/372`、强调 `:414-440`、recall `:451-478`）、`electron/lib/orchestrator.js`（`recall_memory:2205/2330`、`conductorBrief:1675-1676`）；测试：`scripts/selftest-memory-m3.js` / `scripts/selftest-memory-m3b.js`。

### M4 权重淘汰与长期记忆融合（P2）
- [x] `applyMemoryBudget` 改用归一化权重淘汰/降级。
- [x] 长期记忆条目 `refs` 关联碎片；激活时同步提升关联记忆权重。
- [x] 回合结束/定期衰减与 consolidation（`orchestrator.js` `runTurnEndMemory:1075`，回合结束 `directTurn` finally `:2265` / 退出前 `shutdown:4049`）。
- [x] memory.json v2 读写回归测试。

已实现：`electron/lib/orchestrator.js`（`applyMemoryBudget:1127` 归一化权重排序、`loadConductorMemory:981` v2 字段白名单 `id/refs/hits/emphasisCount/lastHitAt/rawWeight/updatedAt`（legacy v1 不凭空补字段、`refs` 缺省按 `[]` 处理）、`onFragmentsActivated:1039` 激活提权、`runTurnEndMemory:1075` 回合结束/退出前衰减与 consolidation（回合结束 `directTurn` finally `:2265` + 退出前 `shutdown:4049`；`decayAndNormalize:880` + `consolidate:960`，`MEMORY_DECAY_WINDOW_MS:61` + `decayedAt:1014` 时间窗幂等，复用 `applyMemoryBudget`/`saveConductorMemory` 落盘））、`electron/lib/memory-integration.js`（`onActivated:315-321` 激活后回调）、`electron/lib/memory-store.js`（`activate:746`、`consolidate:960` 复用；`evictByBudget:911` 仍为纯函数能力，长期记忆预算由 `applyMemoryBudget` 执行）；测试：`scripts/selftest-memory-m4.js`（M4a 归一化权重淘汰）、`scripts/selftest-memory-m4b.js`（refs 关联 + 激活提权 + memory.json v2 读写回归）、`scripts/selftest-memory-m4c.js`（回合结束衰减 + 幂等 + consolidation + evictByBudget）。

### M5 缓存、观测与 UI（P3）
- [x] FragmentStore L2 LRU + hit 计数写回合并 + flush 策略。（已实现：M5c-1 `b768728`，`electron/lib/memory-store.js` L2 LRU（`lruSize:64`）、`_markHitDirty` 200ms debounce 写回合并、`flush()`；回归 `scripts/selftest-memory-m5c.js`）
- [x] 激活块/系统记忆文本小缓存；索引内存化。（已实现：M5c-2a `3081930` 索引内存化 `_loaded` 短路 + `loadCount`/`revision`，M5c-2b `d12d2ac` 激活块/`recall()` 文本块/备忘录小缓存（key 含 store.revision），`electron/lib/memory-integration.js`、`electron/lib/orchestrator.js` `renderMemorySection:1202`；回归 `scripts/selftest-memory-m5c.js`）
- [x] 调试 IPC：`orchestrator:memoryDebug(conductorId)` 返回碎片列表、等级、归一化权重、命中次数、最近激活。
- [x] 可选 UI 面板（OrchestratorConsole）：碎片/记忆命中查看（折叠入口）。
- [x] 性能与体积基准测试。（已实现：`scripts/selftest-memory-bench.js`——索引加载/`rebuildIndex()` + heapUsed 差、`index.json`/`fragments/*.json`/`memory.json`/`hits.jsonl` 体积与字节/碎片均值、`taskActivation`/`recall()`/`renderMemorySection` 冷热对比；未覆盖：真实 Electron 进程端到端与 UI 渲染耗时）

### 上线与回滚
- 特性开关：`MEMORY_FRAGMENTS_ENABLED`（默认 true；关闭后走现有 fold 逻辑）。
- 记忆层所有异常吞掉并写 `memory-error.log`，不阻塞对话/任务。
- 文件仅新增（`memory/`），旧数据不破坏；回滚只需关闭开关。

---

## 10. 验收标准

- [x] 任意工作/任务触发新任务，均建立带 `runId` 索引的任务记忆碎片并持久化。
- [x] 任务回调/用户提及/工具查询能命中并激活对应碎片；被折叠的原任务细节可重新进入模型上下文。
- [x] 记忆等级可被重复强调/命中提升并持久化；同一预算下高等级记忆比低等级更晚被降级/淘汰。
- [x] 权重按候选池归一化，淘汰顺序可预测且可观测。
- [x] 重启后碎片、索引、命中、等级、权重完整恢复。
- [x] 原始 `messages.json` 未被修改/裁剪；跨工作访问全部拒绝。（已实现/验证：M6-a `scripts/selftest-memory-m5d.js` 第 ⑥⑦ 条 —— ⑥ `saveConductorHistory` 前后 `messages.json` 字节 `Buffer.compare === 0`（614,642 → 614,642 字节，条目数 = 输入非 system 消息数）；⑦ 长期记忆写盘后 `memory/` 目录 20,751 → 21,839 字节增长，而 `messages.json` 字节与 mtime 均不变；跨工作拒绝见 `scripts/selftest-memory-store.js:191`、`scripts/selftest-memory-m5c.js:426`（断言 `:430-432`））
- [x] 单次模型请求体保持有界（大历史/大工具结果/激活块场景 ≤ 数十 KB）；缓存命中路径无全量重序列化。（已实现/验证：M6-a `scripts/selftest-memory-m5d.js` 第 ①–⑤ 条 —— ① 30×600KB 当前轮 + 3 碎片饱和激活块的非 system 段 33,534 字符 ≤ 48,000（阈值 = `RECENT_CONTEXT_CHARS` 32000 `electron/lib/orchestrator.js:58` + `ACTIVATION_BUDGET_CHARS` 6000 `electron/lib/memory-integration.js:24` + JSON 开销）；② system 段 14,408 字符 ≤ 16,000（`MAX_PROMPT_CHARS` `electron/lib/skills.js:33`）；③ 折叠 61 条进长期记忆后请求体 48,340 → 23,091 字符；④ 激活块恒 1,997 字符（工具结果 1KB → 600KB 不变，与工具结果长度解耦）；⑤ 二次 `buildModelContext` 返回同一 message 引用且期间 `JSON.stringify` 调用 0 次（`electron/lib/orchestrator.js:4239 MODEL_VIEW_CACHE`、`:4248 modelViewEntry`、`:4255` 缓存命中早返回、`:4283` 未命中才写缓存）。单位口径：本条的 KB 按 UTF-8 字节计，以上数值为 JSON 字符数，最大场景 48,340 字符 ≈ 70,003 字节 ≈ 68.4 KB）
- [x] 单元/集成测试、`node --check`、`tsc --noEmit`、`vite build` 全部通过。（已验证：2026-12-28 —— 11 个 `scripts/selftest-memory-*.js` 全绿（`store` 135 / `integration` 78 / `m3` 55 / `m3b` 42 / `m4` 21 / `m4b` 30 / `m4c` 34 / `m5` 25 / `m5c` 78 / `bench` 18 / `m5d` 7 项断言，全部 exit 0）；`node --check scripts/selftest-memory-m5d.js` exit 0；`npx tsc --noEmit -p tsconfig.json` exit 0（无输出）；`npm run build`（`vite build`）exit 0，`✓ built in 36.93s`）

---

## 11. 参数默认值速查（可调）

| 参数 | 默认值 |
|---|---|
| 近景预算 `RECENT_CONTEXT_CHARS` | 32000 字符 |
| 长期记忆预算 `MEMORY_CONTEXT_CHARS` | 8000 字符 |
| 单条工具结果模型视图上限 | 3200 字符（紧张模式 1200） |
| 激活碎片数量上限 | 3 |
| 激活块预算 | 6000 字符 |
| 碎片 LRU 容量 | 64 |
| hits 写回 debounce | 200 ms |
| 命中 Top-K / 阈值 | 3 / 0.8 |
| 同轮重复命中 | 只计 1 次 |
| 等级升级阈值 | hits: 2/5/10 或 emphasis ≥ 1 |
| 半衰期（小时） | L1..L5 = 6/12/24/48/96 |
