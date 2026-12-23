# Cockpit 缓存命中率（cacheHitRate）实现原理与实测报告

> 生成时间：2026-12-23（本次任务基于当前仓库代码与实际运行 `node scripts/verify-cache-hit-rate.mjs` 输出整理）
>
> **结论标注约定**：文中 `【实测】` 表示直接来自本次脚本运行输出或仓库现有代码事实；`【推断】` 表示基于现象提出的假设/设计建议，尚未经过实验或数据验证。

## 一、实现原理与公式

### 1.1 数据流与关键代码位置

| 环节 | 文件与行号 | 说明 |
| --- | --- | --- |
| tokens 归一化 | `electron/lib/usage.js:66-81` `normalizeTokens(raw)` | 将不同工具/提供商的 token 结构统一为 `{ input, output, reasoning, cacheRead, cacheWrite, total }` |
| 单次 run 聚合 | `electron/lib/usage.js:88-124` `summarizeSteps(steps)` | 汇总所有已解析 step，并计算 `contextTokens` 与 `cacheHitRate` |
| 日志解析入口 | `electron/lib/usage.js:129-201` `parseUsageFromText`、`204-217` `parseUsageFromFile` | 逐行解析 JSON 事件；opencode 取 `step_finish` / `part.type === 'step-finish'` |
| 多次 run 汇总 | `electron/lib/usage.js:226-278` `summarizeUsage(runs)` | 跨 run 汇总 tokens 并按聚合口径重算命中率 |
| run 用量补解析 | `electron/lib/orchestrator.js:168-180` `parseRunLogUsage`、`183-194` `ensureRunUsage` | 运行结束后（以及 `publicRun` 时）从日志文件按需解析并挂到 `run.usage` |
| 运行结束挂载 | `electron/lib/orchestrator.js:1852-1856` `onRunFinished` | 非 `running` 状态调用 `ensureRunUsage`；无 usage 事件则保持 `null` |
| 对外返回字段 | `electron/lib/orchestrator.js:232-233` | `publicRun` 输出 `usage: r.usage || null` |
| 持久化 | `electron/lib/orchestrator.js:237-247`、`electron/lib/store.js:7,17-26` | `persist()` 将 `publicRun` 结果写入 `devdeck.json` 的 `orchestrator.runs[]`，每个 run 含 `usage` 字段 |
| UI 展示 | `src/usage.ts:24-29` `fmtPct`、`src/usage.ts:38-54` `usageTip` | `null`/`undefined`/非有限数统一显示 `—`，不显示 `NaN` 或 `0%` |

实际持久化文件路径（本次运行脚本探测）：`~/Library/Application Support/Cockpit/devdeck.json`（代码中 `app.getPath('userData')/devdeck.json`）。

### 1.2 公式

**（1）单 run 聚合（`summarizeSteps`，`usage.js:107-109`）**

- `agg.input = Σ step.input`
- `agg.cacheRead = Σ step.cacheRead`
- `agg.cacheWrite = Σ step.cacheWrite`
- `denom = Σ input + Σ cacheRead + Σ cacheWrite`（`usage.js:108`）
- `cacheHitRate = denom > 0 ? round(Σ cacheRead / denom, 6) : null`（`usage.js:109`）
- `contextTokens = 最后一步 input + 最后一步 cacheRead + 最后一步 cacheWrite`（`usage.js:107`）

**（2）多 run 汇总（`summarizeUsage`，`usage.js:260,274`）**

- `denom = 所有带 usage 的 run 的 input 之和 + cacheRead 之和 + cacheWrite 之和`
- `cacheHitRate = denom > 0 ? round(Σ cacheRead / denom, 6) : null`（`usage.js:274`）
- `contextTokens` 为各 run 的 `contextTokens` 之和；`latestContextTokens` 为最近一个带 usage 的 run 的 `contextTokens`。

**（3）无 usage 语义**

- 日志中没有任何可解析的 usage/step_finish 事件时，`parseUsageFromText` 返回 `null`；`summarizeSteps([])` 返回 `null`（`【实测】` 合成边界验证）。
- UI 的 `fmtPct(null)` 返回 `—`（`src/usage.ts:25-26`）。

---

## 二、实测结论

### 2.1 本次运行环境与汇总

脚本：`node scripts/verify-cache-hit-rate.mjs`（只读取数据，不写数据文件）。

关键输出片段：

```text
== 数据源 ==
devdeck: /Users/shenyong/Library/Application Support/Cockpit/devdeck.json
logs   : /Users/shenyong/.cockpit/orchestrator/logs
sqlite : /Users/shenyong/.local/share/opencode/opencode.db
runs   : 380

汇总：总 run 380，带 usage 364，无 usage 16，cockpit run 中 cacheWrite>0 的数量 0
```

`【实测】` 结论：

- 总 run：`380`；带 `usage` 的 run：`364`；无 `usage` 的 run：`16`。
- 无 usage 的状态分布：`{"aborted":9,"error":4,"done":2,"running":1}`。
- Cockpit 记录的 `364` 个 run 中，`cacheWrite > 0` 的数量为 `0`。

### 2.2 全量日志独立重算 vs Cockpit 记录值

关键输出片段：

```text
== 表1：Cockpit run 原始日志（独立重算） vs 记录值 ==
run                session                         status   steps  input  cacheRead  cacheWrite  手算命中率   cockpit记录  是否一致
run_mxkhnubg_pdsx  (无)                             aborted  7      46098  240896     0           83.94%  83.94%     一致
run_mxki03dk_vhep  ses_d96d2d3ddffeaXiUz1U899YJaR  done     2      41322  44672      0           51.95%  51.95%     一致
run_mxwyx9do_k8z2  ses_d6871de37ffeEKxTGqb6HhtMf8  done     52     48395  7112960    0           99.32%  99.32%     一致
run_mxx3thoi_5hyv  ses_d67f4cb4bffeDyWTqBFUQJE0dk  done     18     19470  556288     0           96.62%  96.62%     一致
run_mxy0hs1m_023z  ses_d64aefd1affek9dcQZSAlNNzej  done     1      20703  1792       0           7.97%   7.97%      一致
run_mxy0j2j1_72y8  ses_d64aefd1affek9dcQZSAlNNzej  done     1      474    22400      0           97.93%  97.93%     一致
run_mxzw09yf_tygf  ses_d5decafa0ffeXlUjIhevsbQ4D9  done     7      61072  225280     0           78.67%  78.67%     一致
run_mxzyfvvk_u7lz  ses_d5dae50ecffetf8ZJeX2QkOe05  done     9      50683  440576     0           89.68%  89.68%     一致
全量核对：364 个带 usage 的 run，一致 364，不一致 0
```

`【实测】` 结论：

- 对全部 `364` 个带 usage 的 run，用原始日志独立重算 `steps/input/output/reasoning/cacheRead/cacheWrite/total/contextTokens/cacheHitRate`，与 Cockpit 记录的 `run.usage` **100% 一致（364/364，不一致 0）**。
- 说明 `usage.js` 的解析/聚合公式与 Cockpit 落盘值自身闭环一致，表1 不存在计算实现偏差。

### 2.3 opencode 原始 SQLite 对照

关键输出片段：

```text
== 表2：opencode.db 原始 session（独立重算） vs Cockpit 同会话记录 ==
session                         run                steps  input   cacheRead  cacheWrite  手算命中率   cockpit记录  是否一致
ses_d5dae50ecffetf8ZJeX2QkOe05  run_mxzyfvvk_u7lz  9      50683   440576     0           89.68%  89.68%     一致
ses_d5dac6c33ffe0lq1NHsvT7VXvc  run_mxzyijiw_w2q7  13     81333   726272     0           89.93%  89.93%     一致
ses_d5dab8620ffejz4OUQa57C1FeA  run_mxzyjt0z_l24a  15     54971   762368     0           93.27%  93.27%     一致
ses_d96d2d3ddffeaXiUz1U899YJaR  run_mxki03dk_vhep  8      82772   246400     0           74.85%  51.95%     口径差异(会话含多次run)
ses_d6871de37ffeEKxTGqb6HhtMf8  run_mxwyx9do_k8z2  52     48395   7112960    0           99.32%  99.32%     一致
ses_d68564f15ffeNzt1ioj9GskC3M  run_mxwzzz08_1api  21     148435  2034304    0           93.20%  93.20%     一致
```

`【实测】` 结论：

- 6 个抽样 session 中，5 个与 opencode 原始 SQLite 完全一致；1 个（`ses_d96d2d3ddffeaXiUz1U899YJaR`）为 `口径差异(会话含多次run)`：DB 中该 session 全部 `8` 步合并重算命中率 `74.85%`，而 Cockpit 对应的单次 run（`run_mxki03dk_vhep`，`2` 步）记录为 `51.95%`。
- 该差异是**统计范围口径不同**，不是解析或公式 bug：opencode session 可被多次派发复用，SQLite 按 session 汇总会把多次 run 混在一起；Cockpit 的 `usage` 按单次 run 聚合。

### 2.4 连续派发命中率变化（同一 session）

关键输出片段：

```text
== 表3：同一 opencode 会话连续多次派发（Cockpit 记录） ==
共享会话的连续派发对：41 对，其中上升 29 对，平均变化 8.32%
ses_d5f0e4a48ffedAllbDALMsLZEp | run_mxzkph8o_eapz(34步, 96.38%) -> run_mxzmoa2p_mhc9(1步, 1.18%) | Δ=-95.20%
ses_d64aefd1affek9dcQZSAlNNzej | run_mxy0hs1m_023z(1步, 7.97%) -> run_mxy0j2j1_72y8(1步, 97.93%) | Δ=89.96%
ses_d67f4cb4bffeDyWTqBFUQJE0dk | run_mxx3sy43_o9v9(1步, 7.76%) -> run_mxx3thoi_5hyv(18步, 96.62%) | Δ=88.86%
典型上升样例：
run_mxy0hs1m_023z 7.97% -> run_mxy0j2j1_72y8 97.93% (Δ=89.96%)
run_mxx3sy43_o9v9 7.76% -> run_mxx3thoi_5hyv 96.62% (Δ=88.86%)
```

`【实测】` 结论：

- 共享会话的连续派发共 `41` 对，其中命中率上升 `29` 对，按有符号差值计算平均变化 `+8.32%`。
- 命中率可剧烈波动：最大单对下降 `-95.20%`（34 步 `96.38%` -> 1 步 `1.18%`），最大单对上升 `+89.96%`（1 步 `7.97%` -> 1 步 `97.93%`）。
- `【推断】` 1 步 run 的低命中率通常对应冷启动/首发请求：新上下文首次进入模型时大部分输入需要写入缓存或未命中，不能代表长会话稳定态；长会话首派也会被冷启动稀释。

### 2.5 含 cacheWrite 的真实 session 口径对比

关键输出片段：

```text
== 表4：含 cacheWrite 的真实会话（opencode.db）口径对比 ==
session                         steps  input   cacheRead  cacheWrite  现行(含write分母)  分母剔除write  write视作命中
ses_28ee8abcbffei5PN9UuQxPcRT0  10     4637    134519     19652       84.71%        96.67%     97.08%
ses_28abdfe3affehF96wO7lSBvkNA  15     37712   310688     13357       85.88%        89.18%     89.58%
ses_25228a336ffea5h0VUlG2X52uD  33     410942  851360     38000       65.47%        67.44%     68.40%

== 边界场景 ==
首步冷启动 ses_28ee8abcbffei5PN9UuQxPcRT0: input=70, read=510, write=11993 -> 现行命中率=4.06% (若write视为命中: 99.44%)
首步冷启动 ses_28abdfe3affehF96wO7lSBvkNA: input=70, read=510, write=11928 -> 现行命中率=4.08% (若write视为命中: 99.44%)
首步冷启动 ses_25228a336ffea5h0VUlG2X52uD: input=18694, read=1840, write=0 -> 现行命中率=8.96% (若write视为命中: 8.96%)
  read=0/write>0 单步: input=410, read=0, write=38000 -> 现行命中率=0.00% (write视作命中=98.93%)
```

`【实测】` 结论：

- 在 opencode 历史数据中存在大量 `cacheWrite`（Anthropic 风格缓存写入）。现行公式把 `cacheWrite` 放在分母、且不计入命中：`ses_28ee8abcbffei5PN9UuQxPcRT0` 为 `84.71%`，若分母剔除 write 为 `96.67%`，若 write 视作命中为 `97.08%`。
- 冷启动首步尤其失真：`input=70, read=510, write=11993` 时现行仅 `4.06%`，若 write 视作命中则 `99.44%`。
- 存在单步 `read=0, write>0` 场景：现行命中率 `0.00%`，write 视作命中 `98.93%`。
- 而 Cockpit 当前 `364` 个带 usage 的 run 中 `cacheWrite > 0` 的数量为 `0`（`【实测】`）；`【推断】` 这是当前 Cockpit 实际调用的模型/提供方（以 OpenAI 风格 `cache.read` 为主）不产生 `cacheWrite` 字段所致，因此该口径问题在当前 Cockpit 样本中暂未触发，但对 Claude/Anthropic 类模型会显著失真。

### 2.6 无 usage / aborted / error 的边界表现

关键输出片段：

```text
无 usage 的 run：16 个，状态分布 {"aborted":9,"error":4,"done":2,"running":1} -> usage=null，UI fmtPct(null) 显示 "—"（非 NaN/0）
aborted 且带 usage 的 run：17 个（按已完成 step 计算），示例：run_mxkhnubg_pdsx: steps=7, hit=83.94%; run_mxmlk12w_4v3i: steps=1, hit=7.25%; run_mxmlqbgb_141e: steps=13, hit=91.24%
合成边界（electron/lib/usage.js 实测）：summarizeSteps([]) = null；normalizeTokens({total:100}) = {"input":0,"output":0,"reasoning":0,"cacheRead":0,"cacheWrite":0,"total":100}；summarizeSteps([only total]) = {"steps":1,"contextTokens":0,"cacheHitRate":null}
截断日志（aborted 中途）：仍按已有 step 产出 usage（非 null），如 run_mxkhnubg_pdsx
```

`【实测】` 结论：

- 无 usage 的 `16` 个 run 在 UI 中显示 `—`（`fmtPct(null)`），不会误显示 `0%` 或 `NaN`。
- `aborted` 且带 usage 的 run 有 `17` 个，按已完成的 step 照常产出 `usage`；例如 `run_mxkhnubg_pdsx`（`7` 步，`83.94%`）。
- 截断日志仍产出非 `null` 的 usage，存在“未完成中途统计被当作最终值”的风险（`【实测】` 行为存在，`【推断】` 在全局汇总中会拉低/扰动整体指标）。

### 2.7 失真点小结（区分实测现象与推断原因）

| 失真点 | 实测依据 | 性质/说明 |
| --- | --- | --- |
| 冷启动首步命中率极低 | 首步 `4.06%` / `4.08%` / `8.96%`；1 步 run 出现 `1.18%`、`7.97%` | `【实测】` 现象；`【推断】` 因首次输入未命中缓存，不能代表稳定态 |
| `cacheWrite` 计入口径 | 含 write 会话三口径 `84.71%` vs `96.67%` vs `97.08%`；首步 `4.06%` vs `99.44%` | `【实测】` 现象；`【推断】` 模型/提供方差异导致，当前 Cockpit 样本 `cacheWrite>0` 为 0 |
| 聚合掩盖单次差异 | 41 对中 29 对上升、最大 `+89.96%` / `-95.20%`；session 合并重算 `74.85%` vs 单 run `51.95%` | `【实测】` 现象；`【推断】` 单看全局平均无法定位是哪一步/哪次派发异常 |
| aborted/error 中途 usage 混入 | `17` 个 aborted 带 usage；截断日志仍产出 usage；`16` 个无 usage 保持 null | `【实测】` 行为；`【推断】` 全局汇总若不区分状态会混入未完成运行 |
| 仅 total 字段时信息缺失 | `normalizeTokens({total:100})` 全零细节；`summarizeSteps([only total])` 得 `contextTokens=0, cacheHitRate=null` | `【实测】` 行为；`【推断】` 对只给 total 的工具无法计算命中率 |

---

## 三、后续优化列表

| # | 问题 | 建议 | 影响量级/收益 | 依据类型 |
| --- | --- | --- | --- | --- |
| 1 | 单 run 命中率与首派成本不可视：当前 UI/汇总偏重聚合值，看不到冷启动首派成本 | 在 run 详情与列表增加单 run 的 `cacheHitRate`、`steps`、`input/cacheRead/cacheWrite`，并增加“首步命中率/首步成本”指标（如 `firstStepCacheHitRate`、`firstStepWrite`） | 直接解释 1 步 run 低命中（实测 `1.18%` / `7.97%`）与首步 `4.06%` 的冷启动成本；收益：定位高成本首派，预计改善首派诊断效率（量化收益未验证） | `【实测】` 数据存在；`【推断】` 方案收益 |
| 2 | 冷启动与 `cacheWrite` 未区分：`cacheWrite` 放分母却不计命中，导致 Anthropic 类 84.71% 被低估到“剔除 write 96.67% / 视作命中 97.08%”的差异 | 提供可切换/并行口径：`cacheHitRateStrict`（现行）与 `cacheHitRateWithWrite`（write 视作命中）或分别输出 `read` / `write` 命中；UI 明确标注口径 | 实测含 write 会话差异可达 `+11.96` 个百分点（`84.71%` -> `96.67%`），首步差异 `4.06%` -> `99.44%`；收益：避免对 Claude/Anthropic 命中的系统性低估 | `【实测】` 差异数字；`【推断】` 口径方案 |
| 3 | `aborted`/`error` 运行的中途 usage 混入全局汇总，截断日志也产出非 null usage | 在 `summarizeUsage`/全局看板支持按状态过滤（默认排除 `aborted/error` 或单独分组），并在 usage 或 run 上加 `partial: true` 标记；UI 对 partial 显示角标 | 实测 `17` 个 aborted 带 usage、另有 `16` 个无 usage（含 `aborted:9,error:4,done:2,running:1`）；收益：防止未完成运行拉偏全局趋势与同比 | `【实测】` 数量与行为；`【推断】` 标记/过滤方案 |
| 4 | `normalizeTokens` 对 OpenAI/Gemini 字段覆盖不全：当前映射集中在 `input/input_tokens/prompt_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens` 等；仅给 `total` 时细节全 0 | 补充映射：OpenAI `prompt_tokens_details.cached_tokens`、`input_tokens_details.cached_tokens`，Gemini `cachedContentTokenCount` / `promptTokenCount` / `candidatesTokenCount` / `thoughtsTokenCount` 等；对 `total_only` 情况加显式标记而不是静默 0 | 实测 `normalizeTokens({total:100})` 得各明细 `0`、`cacheHitRate=null`；收益：覆盖更多 provider，避免“有 total 无命中率”信息丢失（当前 Cockpit 样本未出现该 provider，影响量级未验证） | `【实测】` 当前归一化行为；`【推断】` 字段覆盖方案 |
| 5 | 未保留每步明细，命中率骤降无法定位到具体 step（聚合后只剩总量与 `lastStepTokens`） | 在 `usage` 中保留轻量 `stepsDetail`（至少 `index/input/cacheRead/cacheWrite/contextTokens/timestamp` 或压缩数组），并提供按 step 的命中率曲线/异常步标记 | 实测共享会话最大单对波动 `-95.20%` / `+89.96%`、session 合并 `74.85%` vs 单 run `51.95%`；收益：可定位骤降发生的具体步骤与原因（收益量级取决于日志留存策略） | `【实测】` 波动与口径差异；`【推断】` 明细保留方案 |
| 6 | 解析健壮性与失败可见性不足：`parseUsageFromText` 对非法 JSON 行直接跳过、文件读取异常返回 `null`，无法区分“确实无 usage”与“日志损坏/解析失败” | 返回结构化状态（如 `{usage, parseErrors, skippedLines}`）或记录 `usageParseError` 计数/告警；对未知 `step_finish` tokens 结构打点；在 run 详情暴露解析健康度 | 实测 `16` 个无 usage（含 `done:2`）且截断日志仍产出 usage；收益：尽早发现日志格式变化/损坏导致的静默缺失（当前样本未发现解析失败，具体数量未验证） | `【实测】` 代码现有静默跳过行为与无 usage 数量；`【推断】` 告警方案 |

---

## 附：只读验证与文件影响

- 本任务仅新建本报告文件 `docs/cache-hit-rate-report.md`，未修改任何已有项目文件。
- 脚本运行前后对项目文件（排除 `node_modules`）做 mtime 快照比对，结果为 `NO_CHANGES`；关键源文件 mtime：
  - `scripts/verify-cache-hit-rate.mjs`：`Dec 23 18:01`
  - `electron/lib/usage.js`：`Dec 23 16:09`
  - `electron/lib/orchestrator.js`：`Dec 23 17:01`
  - `src/usage.ts`：`Dec 23 16:14`
- 外部数据源文件（`devdeck.json`、`opencode.db`）仅被脚本读取；其 mtime 若变化来自正在运行的 Cockpit/opencode 进程，而非本脚本写入。
