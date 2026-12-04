# agy-smart-compact 架构与详细设计（v0.2 · 规划阶段）

> 本文档覆盖 `agy-smart-compact` 的技术调研结论、缓存感知成本模型、自动触发策略、系统架构、数据契约、CDP 执行器与安全边界设计。当前处于审批与规划阶段，尚未编写业务代码。

---

## 1. 背景与目标

### 1.1 痛点

1. **宿主轮中自动压缩打断工作流**：Antigravity 宿主会在内部阈值处自动触发压缩，往往发生在工具调用链中途的任意位置，不仅打断执行节奏，也容易在最差的语义边界上丢失细节。
2. **手动盯 Token 不可持续**：用户需要频繁观察上下文用量并在合适边界手敲 `/compact`，无法覆盖长程或无人值守任务。
3. **压缩失忆**：压缩摘要天然偏向正向叙事，容易丢弃否定约束（例如「不要修改表结构 X」）、精确文件路径与已排除的方案，导致压缩后出现重复读文件或违背约束。
4. **时机不对多花钱**：若不考虑提示词缓存折扣、剩余轮数与压缩请求本身的缓存复用率 $h_s$，过早或过晚压缩都会产生不必要的重填成本。

### 1.2 MVP 目标

| 编号 | 目标 | 可验证指标 |
| :- | :--- | :--- |
| G1 | 精确遥测与低延迟 Hook | 与 `transcript.jsonl` 原始数值误差为 0；**Hook 内部耗时 p95 < 50ms**（S8 宿主实测 7.7–12.3ms）；端到端以宿主 Node 冷启动为下限（S8 宿主实测 p95 约 370–470ms），不得高于同机空 Node 进程基线 + 50ms |
| G2 | 在安全边界、宿主阈值前触发 | 回放至少 5 份真实 transcript，所有触发点均位于回合起始或安全步骤边界 |
| G3 | 全自动无人值守执行 | 通过 CDP 静默派发原生 `/compact`，失焦/最小化状态下可完成压缩与续跑 |
| G4 | 纯本地、零内部 RPC、零依赖 | Node.js ESM 零第三方运行时依赖，不调用未文档化的内部 RPC |
| G5 | 可离线回放与验证 | 提供 `replay.mjs`，可在不连接宿主的情况下复现逐轮成本与决策时间线 |
| G6 | 高成功率与零误投 | 实机测试 10 次自动压缩成功至少 9 次，误投其他会话次数为 0 |

### 1.3 非目标

- 不自研摘要算法去删除或改写宿主历史（Hook 契约不允许改写历史）。
- 不修改 Antigravity 宿主安装目录内的任何文件。
- 不依赖未文档化的内部 `LanguageServerService` RPC 或非公开状态库。
- MVP 阶段不针对 Antigravity CLI 或独立 IDE 交付适配（架构预留驱动接口）。

---

## 2. 平台调研结论

### 2.1 平台能力矩阵

| 能力 | 是否可用 | 依据与来源 | 对设计的影响 |
| :--- | :--- | :--- | :--- |
| 插件打包（skills / rules / hooks / MCP / sidecars） | ✅ | 本地 `agy-customizations/docs/plugins.md`；官方 `sidecars.md` | 原生插件必须在根目录直接放置 `hooks.json` |
| Hook 事件 | ✅ `SessionStart` / `PreToolUse` / `PostToolUse` / `PreInvocation` / `PostInvocation` / `Stop` | 官方 `hooks.md` | **无 `PreCompact` / `PostCompact` 事件**，压缩检测必须靠 `transcript.jsonl` 推断 |
| Hook 执行模型 | 同步阻塞，默认超时 30s，仅 `type: "command"`，Windows 用 `cmd /c`，工作目录为插件目录 | 官方 `hooks.md` | 每次模型调用都在关键路径上，延迟预算必须严格控制 |
| Hook 环境变量 | 已安装插件可获得 `PLUGIN_ROOT`、`PLUGIN_DATA` | 官方 `hooks.md` | 持久化状态优先写入 `PLUGIN_DATA`（需 S5 确认 Sidecar 共享路径） |
| 注入 `systemMessage` | ✅ 但**永久保留在对话历史中** | 官方 `hooks.md` | 每次注入都会增长上下文与前缀，非必要不注入 |
| `metadata.user_markdown`（`systemMessage: ""`） | ✅ 仅 UI 渲染、**模型不可见** | 本地 `hooks.md`；`agy-dart` 已验证 | 零上下文成本的状态提示通道 |
| `terminationBehavior: "terminate"` | ✅（`PreInvocation` / `PostInvocation`） | 官方 `hooks.md` | 用于 `pre_turn` / `mid_task` 暂停本轮，让出控制权给 CDP 压缩；预计触发 `TERMINAL_CUSTOM_HOOK`（S2 验证） |
| Hook 删除或改写历史 | ❌ | 官方 `hooks.md` | 必须借助宿主原生 `/compact` 执行压缩 |
| `/compact`、`/compact <message>` | ✅（App v2.24.0+） | 官方 `changelog.md` | CLI 文档说明带 `<message>` 时压缩后回答该消息并保留原文；App 端语义需 S3 实测确认 |
| 压缩请求复用缓存前缀 | ✅（宿主保留工具声明以命中缓存） | 官方 `changelog.md` | 直接决定成本模型参数 $h_s$（需 S4 实测） |
| 宿主自动压缩 | ✅，桌面端阈值未公开 | 官方 `changelog.md`；CLI 有 `AGY_CLI_AUTO_COMPACT_OVERRIDE`，SDK 有 `CompactionConfig(token_threshold)` | 需通过 S7 扫描历史 transcript 学习各模型阈值 $H$ |
| Sidecar（插件后台进程） | ✅ 默认禁用，需用户在 `~/.gemini/config/config.json` 启用 | 官方 `sidecars.md` | 全自动执行器 `sidecars/actuator` 驻留于此 |
| `agentapi send-message <cid> <prompt>` | ✅（仅 Sidecar PATH 内可用） | 官方 `sidecars.md` | 已知无法触发 `/compact`，仅用作普通文本兜底续跑（S5 验证） |
| `ConversationService` HTTP | ✅（对 agent shell 可用） | 内置 `conversations` skill | 仅作为可选辅助状态校验，不作强依赖 |
| 内部 `LanguageServerService` RPC | ⚠️ 未文档化 | 本机 `antigravity-pulse` 源码 | **不使用**，避免协议漂移与稳定性风险 |

### 2.2 社区先例与官方变更记录

- **社区桌面端先例（`agy-auto-compact`）**：直接读取本地真实 Token 用量（`uncachedIn + cachedIn`），支持 `16K - 2000K` 自定义阈值；同时支持**回合结束后**与**长任务中途安全步骤边界**暂停、压缩并无缝续跑；通过本地 Chrome DevTools Protocol（CDP）静默派发原生 `/compact`，不模拟键鼠、不抢占窗口焦点，窗口切到后台或最小化亦可完成；零外部 npm 依赖，并与类似 `agy-capsule` 的 UI 插件以独立配置/Sidecar/Shadow DOM 隔离共存。
- **CLI 守护进程先例（Paseo `agy-auto-compact`）**：在成功回合结束时异步读取最新用量，达到阈值（如 250K）后发送原生 `/compact`；由于发送接口缺乏「仅空闲时投递」原子保证，在用户恰好开始新输入时存在竞态风险。本插件通过 CDP 输入框判空与回合开始前拦截来规避该竞态。
- **官方 Changelog 关键事实**：Antigravity App 自 `v2.24.0` 引入 `/compact`；CLI 记录显示 `/compact <message>` 会在摘要后继续回答 `<message>`，且宿主在压缩请求中保留工具声明以复用 Prompt Cache 前缀。

### 2.3 遥测数据源：`transcript.jsonl`（本会话实测）

`transcript.jsonl` 位于 Hook 载荷提供的 `transcriptPath`，每个模型步骤包含 `step_index`、`created_at`、`model`、`input_tokens`、`cache_read_tokens`、`output_tokens`、`tool_calls`（及可选 `thinking`）。本会话实测采样如下：

| step_index | model | input_tokens | cache_read_tokens | 上下文体量 $N$ | 命中率 $h$ |
| ---: | :--- | ---: | ---: | ---: | ---: |
| 15 | `claude-opus-5-5-high` | 7,813 | 56,314 | 64.1k | 87.8% |
| 29 | `claude-opus-5-5-high` | 10,433 | 80,460 | 90.9k | 88.5% |
| 37 | `claude-opus-5-5-high` | 2,959 | 93,162 | 96.1k | 96.9% |

计算口径：
- 当前上下文体量：$N = \text{input\_tokens} + \text{cache\_read\_tokens}$
- 缓存命中率：$h = \text{cache\_read\_tokens} / N$
- 空闲时长：$\text{idle} = \text{now} - \text{lastStep.created\_at}$

`conversation_summaries.db` 仅在研发调研期作对照参考，运行时不依赖；内部 `LanguageServerService` RPC 一律不使用。

---

## 3. 全自动执行通道评估

| 通道 | 评估结论 | 说明 |
| :--- | :--- | :--- |
| **CDP 静默派发 `/compact`** | ✅ 桌面端主通道 | 连接本地调试端口，向目标渲染进程的聊天输入框写入并提交原生 `/compact`，不抢占系统窗口焦点，窗口最小化也可运行 |
| **Hook `terminate` + CDP 发 `/compact <续跑消息>`** | ✅ 任务前 / 任务中途 | 在 `PreInvocation` 安全位置中止当前轮，再由 Sidecar 通过 CDP 派发带续跑指令的 `/compact`，压缩完成即自动续跑 |
| **`agentapi send-message` 发普通文本** | ✅ 仅作兜底续跑 | 已知无法解析 `/compact`；当轮次已被 Hook 中止而 CDP 连续失败时，发送普通文本唤醒会话继续执行，保证不卡死 |
| Paseo / ACP 协议 | ⏭ 后续扩展预留 | 面向 CLI/守护进程场景，执行层抽象为驱动接口以便未来接入 |
| 系统级 UI 自动化（模拟键鼠） | ❌ 排除 | 强制抢占焦点，受输入法与窗口遮挡影响大 |
| 内部 `LanguageServerService` RPC / SDK `CompactionConfig` | ❌ 排除 | 前者未文档化；后者仅对 Python SDK 自建 Agent 生效，不控制桌面端会话 |

---

## 4. 缓存感知成本模型

### 4.1 符号定义

| 符号 | 含义 | 默认值 / 来源 |
| :- | :--- | :--- |
| $N$ | 当前上下文 token 数 | 实测 `input_tokens + cache_read_tokens` |
| $S$ | 压缩后预期上下文 token 数 | 默认 $\max(8000, 0.12N)$，S4/S7 后按模型实测比例校准 |
| $h$ | 当前会话近期缓存命中率 | 实测 `cache_read_tokens / N` |
| $d$ | 缓存读取折扣率 | 模型档案（Claude 0.90，Gemini 4 0.95 等） |
| $r$ | 输出相对未缓存输入的单价倍率 $p_{out}/p_{in}$ | 模型档案（常见 4–5） |
| $O$ | 压缩摘要请求的输出 token 数 | 默认 1,500（S4 实测 `1,248–1,276`） |
| $\hat{k}$ | 预计接下来还会发生的模型调用次数 | `task-forecast` 估算 |
| $h_s$ | 压缩请求自身对前序上下文的缓存命中率 | 默认 0（保守），S4/S11 实测校准；注意 Gemini 隐式前缀缓存跨会话共享（新会话首轮即命中约 19k–21k 系统前缀），成本模型中的 $h$ 与 $h_s$ 应扣除共享前缀，或接受其为常驻热部分 |
| $H$ | 宿主自动压缩阈值 | S7 从历史学习，缺省为模型窗口 $\times 0.80$ |
| $\text{TTL}$ | 缓存空闲 TTL | 按模型族从 `learned/models.json` 学习；未学习时 claude 300s、gemini 900s（S11 验证 900s 热且留足 ~19m 拐点余量）、其他 300s |

### 4.2 数学公式（以未缓存输入 token 当量计价）

不压缩时，每次模型调用的期望输入成本：

$$C_{keep} \approx N(1 - hd)$$

执行一次压缩的一次性边际成本（压缩请求本身替代了紧接着那一次对 $N$ 的读取，并额外产出摘要 $O$ 与新基线 $S$）：

$$C_{cmp} \approx N(h - h_s)d + O r + S$$

当会话空闲已超过缓存 TTL（即下一轮本就缓存失效、必须全价重填 $N$）时，$(h - h_s)$ 项退化为 0，边际成本简化为：

$$C_{cmp,\text{cold}} \approx O r + S$$

压缩后，后续每一次调用相对不压缩可节省：

$$\Delta \approx (N - S)(1 - hd)$$

预计剩余 $\hat{k}$ 次模型调用时，压缩的净收益为：

$$B = \hat{k}\Delta - C_{cmp}$$

仅当 $B > 0$ 时，从纯成本角度才值得触发压缩。

### 4.3 长任务前 vs 结束后：算例与结论

**结论：默认策略以长任务开始前压缩（`pre_turn`）为主力、`mid_task` 为安全网；在 Gemini ~15–19 分钟隐式缓存窗口内，`pre_turn` 天然享受热压缩（$h_s \approx 0.945$）。TTL 临界热压缩（`idle_edge`）保留为默认关闭的可选开关（见 D11 修订），适合短 TTL 模型（如 Claude 300s）或有明确需求的场景按需开启。**

假设场景：$N = 200\text{k}$、$S = 25\text{k}$、$O = 4\text{k}$、$r = 5$、$d = 0.90$、$h = 0.95$，即将执行一个包含 40 次模型调用的长任务（$\hat{k} = 40$）：

| 指标 | 计算式 | 数值（未缓存输入 token 当量） |
| :--- | :--- | ---: |
| 不压缩，每次调用成本 | $N(1 - hd)$ | 29.0k |
| 压缩后，每次调用成本 | $S(1 - hd)$ | 3.6k |
| 压缩后单次节省 $\Delta$ | $(N - S)(1 - hd)$ | 25.4k |
| 一次性成本（若压缩请求命中缓存 $h_s \approx h$） | $O r + S$ | 45.0k（约 2 次调用回本） |
| 一次性成本（若压缩请求未命中 $h_s = 0$） | $N h d + O r + S$ | 216.0k（约 9 次调用回本） |
| **任务开始前压缩**（40 次调用均享 $S$） | $40 \times 25.4\text{k} - C_{cmp}$ | **净省约 0.80M – 0.97M** |
| **任务结束后压缩**（本次 40 次已按 $N$ 付完） | 当次任务收益 | **0（收益完全取决于未知的未来对话）** |

额外决定性理由：
1. **空闲后几乎零额外代价**：用户审阅并输入新长任务往往间隔数分钟，缓存经常已超过 TTL 变冷，此时不压缩下一轮也要全价重填 $N$，因此任务前压缩几乎只付 $Or + S$。
2. **避免任务途中撞上宿主阈值**：$200\text{k}$ 起步再叠加 40 次调用的增量极易跨越宿主阈值（例如 250k–272k），提前压缩可把压缩边界收拢到语义最干净的任务起点。

### 4.4 剩余调用次数预测 $\hat{k}$

`core/task-forecast.mjs` 采用轻量确定性规则估算 $\hat{k}$：
1. **基础值**：维护当前会话「每轮模型调用次数」的指数移动平均（EMA，$\alpha = 0.3$，冷启动默认 8）。
2. **长指令加权**：当前用户输入长度 $> 400$ 字符，乘以 `1.5`。
3. **复杂意图关键词加权**：命中 `实现 | 重构 | 迁移 | 批量 | 全部 | 修复所有 | implement | refactor | migrate | all` 之一，乘以 `1.5`。
4. **上界钳位**：$\hat{k} = \min(60, \text{round}(\text{base} \times \text{factors}))$。

### 4.5 任务后压缩：立即压缩 vs TTL 临界热压缩

> **更正说明**：v0.2 早期版本低估了热压缩的优势——在「TTL 后回来继续」情景下，任务后热压缩的正确额外成本应为 $O r + S - N h_s d$（而非 $N(h-h_s)d + Or + S$），因为缓存还热时摘要请求本身只付 $N(1-h_s d)$，而等用户回来时冷读的只是缩减后的 $S$。

以「不压缩」为基准、在 $h_s \approx h$ 时重新比较三种后续行为：

| 用户后续行为 | 任务后热压缩（额外成本） | 任务前冷压缩（额外成本） | 胜出 |
| :--- | :--- | :--- | :--- |
| 不再继续（或很久后另开会话） | 白付约 $N(1 - h_s d) + O r \approx 49\text{k}$ | 0 | 任务前 |
| 在缓存过期（TTL）前回来继续 | 约 $N(1 - h_s d) + O r + S$ | 基本相同 | 打平（热压缩省等待） |
| 在缓存过期（TTL）后回来继续 | 比任务前少付约 $N h_s d \approx 171\text{k}$ | 基准（约 $O r + S$） | **任务后热压缩** |

尽管热压缩在成本上占优，回合结束后**立即**压缩仍有两项现实缺陷：一是容易丢失用户紧接着追问细节所需的上下文；二是压缩耗时数十秒期间存在用户输入竞态。因此若开启 `idle_edge`，插件不在 `Stop` 时立即派发，而是在 **TTL 临界点**（Claude 约 4 分 15 秒；Gemini 保守默认值 `900s` 对应约 14 分 15 秒；`fireAt = lastStepAt + TTL - 45s`，其中 TTL 按模型族取值）触发：这段空闲后未追问通常意味着不会立刻追问局部细节，且压缩耗时藏在用户离开期间。

以「不压缩」为基准（保守忽略后续多轮节省），`idle_edge` 收益 $G$、误判损失 $L$ 与期望收益 $E$ 为：

$$G = N h_s d - O r - S,\quad L = N(1 - h_s d) + O r,\quad E = p_c G - (1 - p_c) L$$

其中 $p_c$ 为「高上下文回合结束后，空闲超过 TTL 仍在同一会话继续的概率」，由 S7 历史扫描统计并写入 `learned/behavior.json`（未学习前默认 `0.5`）。代入算例（$N = 200\text{k}$、$h_s d = 0.85$、$O = 4\text{k}$、$r = 5$、$S = 25\text{k}$）：$G \approx 126\text{k}$、$L \approx 49\text{k}$，盈亏平衡点仅需 $p_c \approx 28\%$。

**默认开关与关键前提**：鉴于 Gemini 隐式缓存实际失效拐点约在 19 分钟、常规交互下 `pre_turn` 已天然命中热缓存，且长空闲后台切会话收益与复杂度/打扰感不成正比，**`triggers.idleEdge` 默认设为 `false`（D11 修订）**；手动开启后，若实测 $h_s$ 未达到 `idleEdge.minHs = 0.7`，`idle_edge` 亦自动不发动，回退由 `pre_turn` 主导。

---

## 5. 自动触发策略与状态机

### 5.1 触发器

所有比例阈值均相对于当前模型的学习宿主阈值 $H$ 计算，并夹在 `[16,000, 2,000,000]` tokens 区间内：

| 触发器 | 角色 | Hook 挂载点 | 触发条件 | 动作与续跑消息 |
| :--- | :--- | :--- | :--- | :--- |
| **`pre_turn`** | **默认主力** | `PreInvocation` (`invocationNum == 0`) | 最新步骤为 `USER_EXPLICIT\|USER_INPUT`（S5 防异步消息重入循环）、非 `/compact` 且非 `DISPATCHING` 态（S3 防自循环）；$N \ge 0.50H$ 且成本收益 $B > 0$；**或** $N + \hat{k} \times g_{avg} \ge 0.85H$（$g_{avg}$ 为近期每次调用平均上下文增量） | 写入队列 → 注入 `errorMessage` 提示（S2 禁用 `metadata.user_markdown`）→ `terminationBehavior: "terminate"` → CDP 两步芯片序列派发 `/compact <原文续跑>` |
| **`mid_task`** | **安全网** | `PreInvocation` (`invocationNum > 0`) | $N \ge 0.85H$，**且** `transcript.jsonl` 显示当前无运行中的后台命令或子代理（S9 规则；无法确定时不触发） | 写入队列 → 注入 `errorMessage` 提示（S2 禁用 `metadata.user_markdown`）→ `terminationBehavior: "terminate"` → CDP 两步芯片序列派发 `/compact <中断续跑>` |
| **`idle_edge`** | **可选（默认关闭，`triggers.idleEdge=false`）** | `Stop` 布防 + Sidecar 计时器 | **仅当用户显式开启时生效**。**布防**：`Stop` (`NO_TOOL_CALL` 且 `fullyIdle == true`) 且 $N \ge 0.50H$（`TERMINAL_CUSTOM_HOOK` 不布防），写入 `fireAt = lastStepAt + TTL - marginSec`（默认提前 45s，`TTL - marginSec < 60s` 时不布防；同一 `cid` 新布防替换旧布防；TTL 按模型族学习，见 §4.1）。**到点复核**：无新步骤、CDP 确认输入框为空/会话匹配/UI 空闲、$N \ge 0.50H$、$h_s \ge 0.7$、冷却满足且布防后未压缩、期望收益 $E > 0$ | Sidecar 派发纯 `/compact`（不追加续跑消息） |
| **`turn_end`** | **应急（默认关闭，`triggers.turnEnd=false`）** | `Stop` (`terminationReason == "NO_TOOL_CALL"` 且 `fullyIdle == true`) | 仅当 S10 证实宿主会在 `PreInvocation` 之前自动压缩时启用；`Stop` 且 `NO_TOOL_CALL` 且 `fullyIdle`，$N \ge 0.95H$，CDP 确认输入框为空 | 写入队列 → CDP 派发纯 `/compact`（不追加续跑消息） |

### 5.2 续跑消息模板与单行化规范

为避免 Electron 聊天输入框将换行符 `\n` 误判为「立即发送」，`core/message-builder.mjs` 生成的所有 CDP 派发文本**必须单行化**（将 `\r?\n` 替换为 ` ⏎ `，压缩连续空白）：

- **`pre_turn` 模板**：
  - 若 `lastUserInput.length <= 3000`：
    `/compact 以下是压缩前我刚发送的请求原文，请在压缩后直接执行：<单行化后的 lastUserInput>`
  - 若 `lastUserInput.length > 3000`：
    `/compact 请继续执行压缩前我最后一条请求（已包含在摘要中）`
- **`mid_task` 模板**：
  `/compact 继续完成压缩前正在进行的任务，从中断处接着做，不要重复已完成的步骤。当前目标：<最近一条实质用户请求摘要，≤300 字>`
- **`idle_edge` 模板**：
  `/compact`
- **`turn_end` 模板**（仅应急模式使用）：
  `/compact`

### 5.3 通用门控与互斥规则

1. **原生压缩让路**：`lastUserInput` 以 `/compact` 开头，或检测到宿主刚完成自动压缩 → 本次不干预。
2. **每会话互斥锁**：同一 `conversationId` 同一时刻只允许一个处于活动期的压缩请求（带租约过期时间，防死锁）。
3. **冷却与最小增量**：距上次压缩不满 `15 分钟` **或** 自上次压缩以来上下文净增长不足 `40,000 tokens`，不重复触发（`mid_task` 在逼近 `0.95H` 时可视配置放宽）。
4. **仅顶层会话**：子代理会话不触发自动压缩（识别方式由 S9 确认）。
5. **不变量（永不卡死）**：凡是被 `pre_turn` 或 `mid_task` 通过 `terminate` 中止的轮次，无论 CDP 成功与否，**最终必须被续跑**（CDP 失败即走 `agentapi send-message` 普通文本兜底）。`idle_edge` 与 `turn_end` 不中止轮次，失败只记录不续跑（`idle_edge` 失败重试 1 次后记为 `failed`；用户在计时器到点前提前返回则取消布防，交由 `pre_turn` 正常判断）。

### 5.4 状态机

```mermaid
stateDiagram-v2
    [*] --> OK
    OK --> WATCH: "N >= 0.50H 或 接近门槛"
    WATCH --> TIMER: "Stop 后 idle_edge 布防"
    TIMER --> DISPATCHING: "到达 TTL-45s 且复核通过"
    TIMER --> OK: "用户提前返回或复核失败 (取消)"
    WATCH --> ARMED: "满足 pre_turn / mid_task / turn_end 条件"
    ARMED --> PAUSED: "pre_turn 或 mid_task 返回 terminate"
    ARMED --> DISPATCHING: "turn_end 应急入队 (默认关闭)"
    PAUSED --> DISPATCHING: "Sidecar 消费队列并校验 CDP 就绪"
    DISPATCHING --> COMPACTING: "CDP 提交 /compact 成功"
    COMPACTING --> OK: "180s 内检测到上下文骤降"
    COMPACTING --> RETRY: "180s 超时未见骤降"
    DISPATCHING --> RETRY: "CDP 校验或提交失败"
    RETRY --> DISPATCHING: "剩余重试次数 > 0"
    RETRY --> FALLBACK_RESUME: "重试耗尽 且 当前为 PAUSED 轮次"
    RETRY --> OK: "重试耗尽 且 非暂停轮次 (idle_edge/turn_end)"
    FALLBACK_RESUME --> OK: "agentapi 发送普通文本续跑完成"
```

---

## 6. 系统架构

### 6.1 组件总览

```mermaid
flowchart LR
    subgraph Host["Antigravity 桌面端"]
        T["transcript.jsonl"]
        HK["Hook 生命周期"]
        UI["Electron 渲染进程 (CDP 127.0.0.1)"]
    end

    subgraph Plugin["agy-smart-compact 插件"]
        subgraph Hooks["hooks/ 薄适配层"]
            PI["pre-invocation.mjs"]
            ST["stop.mjs"]
        end

        subgraph Core["core/ 零依赖纯逻辑"]
            TR["transcript-reader"]
            TL["telemetry"]
            MP["model-profiles"]
            CM["cost-model"]
            TF["task-forecast"]
            PL["policy"]
            MB["message-builder"]
        end

        DATA["共享状态与队列 (PLUGIN_DATA)"]

        subgraph Sidecar["sidecars/actuator"]
            AC["actuator.mjs"]
            CDP["core/cdp-client"]
            FB["agentapi 兜底驱动"]
            ACP["acp 驱动 (预留)"]
        end
    end

    HK --> Hooks
    T --> TR --> TL --> CM --> PL
    MP --> CM
    TF --> PL
    Hooks --> Core
    PL --> MB --> DATA
    DATA --> AC
    AC --> CDP --> UI
    AC --> FB --> Host
    AC -.-> ACP
```

### 6.2 四条核心时序

#### 时序 A：`pre_turn`（任务前主力触发）

```mermaid
sequenceDiagram
    participant U as 用户
    participant H as Antigravity 宿主
    participant PI as "pre-invocation Hook"
    participant Q as 共享队列/状态
    participant SC as "actuator Sidecar"
    participant CDP as "CDP 目标页面"

    U->>H: 发送新任务消息
    H->>PI: "PreInvocation (invocationNum=0)"
    PI->>Q: 读取状态并评估 cost-model + policy
    PI->>Q: 写入 pre_turn 队列请求与锁
    PI-->>H: "user_markdown 暂停提示 + terminationBehavior: terminate"
    H-->>H: "Stop (TERMINAL_CUSTOM_HOOK)"
    SC->>Q: 轮询/监听到 pending 请求
    SC->>CDP: 校验当前会话==cid 且 输入框为空 且 空闲
    CDP-->>SC: 就绪
    SC->>CDP: "insertText(/compact <单行续跑>) + 提交"
    CDP->>H: 触发原生压缩并回答续跑指令
    SC->>Q: 轮询 transcript 等待骤降 (<=180s)
    Q-->>SC: 检测到骤降，更新 lastCompactionAt，释放锁
```

#### 时序 B：`mid_task`（轮内安全网）

```mermaid
sequenceDiagram
    participant H as Antigravity 宿主
    participant PI as "pre-invocation Hook"
    participant Q as 共享队列/状态
    participant SC as "actuator Sidecar"
    participant CDP as "CDP 目标页面"

    H->>H: 工具执行完成，准备下一次模型调用
    H->>PI: "PreInvocation (invocationNum>0)"
    PI->>Q: 检查 N >= 0.85H 且 无活跃后台任务/子代理 (S9)
    PI->>Q: 写入 mid_task 请求与中断目标摘要
    PI-->>H: "user_markdown 提示 + terminationBehavior: terminate"
    SC->>CDP: 校验就绪后提交 "/compact 继续完成..."
    alt CDP 连续失败或超时
        SC->>H: "agentapi send-message <cid> 继续执行上次被中断的任务"
    end
```

#### 时序 D：`idle_edge`（TTL 临界热压缩）

```mermaid
sequenceDiagram
    participant U as 用户
    participant H as Antigravity 宿主
    participant ST as "stop Hook"
    participant Q as 共享队列/状态
    participant SC as "actuator Sidecar"
    participant CDP as "CDP 目标页面"

    H->>ST: "Stop (NO_TOOL_CALL, fullyIdle=true)"
    ST->>Q: "检查 N>=0.50H，写入 idle_edge 请求 (fireAt=lastStepAt+TTL-45s)"
    SC->>SC: 等待至 fireAt
    alt 用户在 fireAt 前返回
        U->>H: 发送新消息
        SC->>Q: 发现新步骤，取消 idle_edge 布防，交由 pre_turn 判断
    else 到点复核通过
        SC->>Q: "确认无新步骤, N>=0.50H, hs>=0.7, 冷却满足, E>0"
        SC->>CDP: 校验当前会话==cid 且 输入框为空 且 空闲
        CDP-->>SC: 就绪
        SC->>CDP: "insertText(/compact) + 提交"
        SC->>Q: 轮询 transcript 等待骤降 (<=180s)
    end
```

#### 时序 C：`turn_end`（应急模式，默认关闭）

```mermaid
sequenceDiagram
    participant H as Antigravity 宿主
    participant ST as "stop Hook"
    participant Q as 共享队列/状态
    participant SC as "actuator Sidecar"
    participant CDP as "CDP 目标页面"

    H->>ST: "Stop (NO_TOOL_CALL, fullyIdle=true)"
    ST->>Q: "检查 triggers.turnEnd 已启用 且 N>=0.95H"
    ST->>Q: 写入 turn_end 请求 (message=/compact)
    SC->>CDP: 校验当前会话==cid 且 输入框为空 且 空闲
    alt 输入框非空 (用户正在打字)
        SC->>Q: 放弃本次 turn_end，标记 done 并释放锁
    else 输入框为空
        SC->>CDP: "insertText(/compact) + 提交"
    end
```

### 6.3 模块职责表

| 模块 | 职责与关键约束 |
| :--- | :--- |
| `core/transcript-reader.mjs` | 尾部有界读取 `transcript.jsonl`（最大 256KB），维护字节偏移增量缓存，按 `step_index` 去重，容忍尾部半行或损坏 JSON 行 |
| `core/telemetry.mjs` | 计算 $N$、$h$、空闲时长、近期每次调用增长 $g_{avg}$；检测压缩骤降（如 $N_t < 0.6 N_{t-1}$ 且非模型切换） |
| `core/model-profiles.mjs` | 合并 `profiles/models.json`、用户覆盖及 `learned/models.json`（$H$、TTL、$S/N$、$h_s$）；TTL 按模型族学习并带族默认值 |
| `core/cost-model.mjs` | 纯函数实现 §4.2 公式及 §4.5 `idle_edge` 期望收益 $E$ |
| `core/task-forecast.mjs` | 实现 §4.4 剩余调用数 $\hat{k}$ 估算 |
| `core/policy.mjs` | 纯函数状态机，无任何 I/O，输入遥测与状态快照，输出 `{ trigger, action, reason }` |
| `core/message-builder.mjs` | 构造并单行化 `/compact` 续跑消息（支持中英文） |
| `core/queue.mjs` | `queue/pending\|done\|failed` 文件队列的读写、原子认领与归档 |
| `core/state-store.mjs` | 每会话 JSON 状态原子写（临时文件 + `rename`）与租约锁管理 |
| `core/config.mjs` | 合并默认配置、`config.json` 与 `AGY_SMART_COMPACT_*` 环境变量 |
| `core/cdp-client.mjs` | 基于 Node 24 内置 `fetch` + `WebSocket` 的轻量 CDP 客户端，读取 `profiles/ui-selectors.json` |
| `core/i18n.mjs` | 中英文 `errorMessage` 提示与续跑消息文案（S2 已禁用 `metadata.user_markdown`） |
| `hooks/_run.mjs` | Hook 公共执行壳：解析 stdin、设置 1.5s 内部软超时、捕获一切异常并输出 `{}` 防止阻塞宿主；入口快速门控：比对 state 中记录的 transcript `mtime/size`，无变化则直接输出 `{}`；禁止启动期动态 import |
| `hooks/pre-invocation.mjs` | 仅评估 `pre_turn`（`invocationNum == 0`）与 `mid_task`（`invocationNum > 0`）；首次调用时惰性初始化会话状态与模型档案 |
| `hooks/stop.mjs` | 同步 `fullyIdle` 状态、检测压缩完成、布防 `idle_edge`；仅在 `triggers.turnEnd` 启用时评估应急 `turn_end` |
| `sidecars/actuator/actuator.mjs` | 消费共享 `PLUGIN_DATA` 中的 `queue/pending`、可选管理 `idle_edge` 计时器、通过 `ANTIGRAVITY_LS_ADDRESS` 校验 `runState`、执行 CDP 校验与派发、180s 骤降验收、重试及不带 `--as-user` 的 `agentapi send-message` 兜底续跑（S5 证实保持原模型与热缓存） |
| `scripts/create-shortcut.mjs` | 兜底脚本：仅在 `DevToolsActivePort` 缺失时生成或卸载带 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1` 的快捷方式 |
| `scripts/link-dev.mjs` | 将本仓库软链接/目录联接（junction）到全局插件目录以便调试 |
| `scripts/scan-history.mjs` | Phase 0 S7 一次性只读历史扫描，输出 `learned/models.json` 初始基线 |
| `scripts/replay.mjs` | 离线回放指定 `transcript.jsonl`，打印逐轮遥测、成本收益与决策点 |

### 6.4 计划中的仓库结构（规划期尚未创建以下源码）

```text
agy-smart-compact/
├─ plugin.json
├─ hooks.json                  # 必须位于插件根目录
├─ package.json                # "type": "module", engines.node >= 20, 零运行时依赖
├─ README.md
├─ docs/
│  ├─ DESIGN.md
│  ├─ SPIKES.md
│  ├─ ROADMAP.md
│  └─ DECISIONS.md
├─ profiles/
│  ├─ models.json
│  └─ ui-selectors.json
├─ hooks/
│  ├─ _run.mjs
│  ├─ pre-invocation.mjs
│  └─ stop.mjs
├─ core/
│  ├─ transcript-reader.mjs
│  ├─ telemetry.mjs
│  ├─ model-profiles.mjs
│  ├─ cost-model.mjs
│  ├─ task-forecast.mjs
│  ├─ policy.mjs
│  ├─ message-builder.mjs
│  ├─ queue.mjs
│  ├─ state-store.mjs
│  ├─ config.mjs
│  ├─ cdp-client.mjs
│  └─ i18n.mjs
├─ sidecars/
│  └─ actuator/
│     ├─ sidecar.json
│     └─ actuator.mjs
├─ scripts/
│  ├─ create-shortcut.mjs
│  ├─ link-dev.mjs
│  ├─ scan-history.mjs
│  └─ replay.mjs
├─ spikes/
└─ test/
```

---

## 7. 数据契约

### 7.1 共享数据目录

优先使用环境变量 `PLUGIN_DATA`；若在 Sidecar 或独立脚本中未注入（由 S5 最终确认），统一回退至：

```text
%USERPROFILE%\.gemini\antigravity\plugin_data\agy-smart-compact\
├─ config.json                 # 用户配置覆盖
├─ state\<cid>.json            # 每会话运行状态
├─ queue\
│  ├─ pending\                 # 待消费请求 <cid>-<epochMs>.json
│  ├─ done\                    # 已完成请求
│  └─ failed\                  # 失败请求（保留诊断元信息）
├─ logs\decisions-YYYYMMDD.jsonl
└─ learned\
   ├─ models.json              # S7 及运行时学习到的模型参数
   └─ behavior.json            # S7 统计的 TTL 后继续概率 pc
```

### 7.2 队列请求：`queue/pending/<cid>-<epochMs>.json`

```json
{
  "id": "req_1796305200000_a1b2",
  "cid": "c01753e9-d21c-45a5-a3e4-19f56bc323cf",
  "kind": "pre_turn",
  "createdAt": 1796305200000,
  "fireAt": null,
  "transcriptPath": "C:\\Users\\...\\transcript.jsonl",
  "stepIdx": 42,
  "contextTokens": 152000,
  "hostThreshold": 272000,
  "model": "claude-opus-5-5-high",
  "message": "/compact 以下是压缩前我刚发送的请求原文，请在压缩后直接执行：重构队列模块",
  "attempt": 0,
  "deadlineAt": 1796305380000
}
```

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `id` | string | 唯一请求标识 |
| `cid` | string | 目标 `conversationId` |
| `kind` | enum | `"pre_turn" \| "mid_task" \| "idle_edge" \| "turn_end"` |
| `createdAt` | number | 入队时间戳（ms） |
| `fireAt` | number? | 可选，仅 `idle_edge` 使用：预计触发时间戳 `lastStepAt + TTL - marginSec` |
| `transcriptPath` | string | 供 Sidecar 轮询验收骤降的文件路径 |
| `stepIdx` | number | 入队时观测到的最新 `step_index` |
| `contextTokens` | number | 触发时的上下文体量 $N$ |
| `hostThreshold` | number | 决策时使用的宿主阈值 $H$ |
| `model` | string | 当前模型名 |
| `message` | string | 已单行化的 `/compact` 派发文本 |
| `attempt` | number | 当前已尝试次数（初始 0） |
| `deadlineAt` | number | 请求硬截止时间（超时需判断兜底续跑） |

### 7.3 会话状态：`state/<cid>.json`

```json
{
  "cid": "c01753e9-d21c-45a5-a3e4-19f56bc323cf",
  "model": "claude-opus-5-5-high",
  "lastStepIdx": 42,
  "lastOffset": 184320,
  "contextTokens": 152000,
  "hitRate": 0.94,
  "lastStepAt": 1796305195000,
  "invocationsEma": 11.4,
  "lastCompactionAt": 0,
  "lastCompactionTokens": 0,
  "phase": "PAUSED",
  "lockOwner": "req_1796305200000_a1b2",
  "lockExpiresAt": 1796305440000
}
```

### 7.4 学习数据：`learned/models.json` 与 `learned/behavior.json`

`learned/models.json`：

```json
{
  "claude-opus-5-5-high": {
    "hostThreshold": 272000,
    "samples": 18,
    "ttlSec": 300,
    "postCompactRatio": 0.14,
    "hs": 0.85
  }
}
```

`learned/behavior.json`（S7 统计高上下文回合在 TTL 之后继续同一会话的概率 $p_c$）：

```json
{
  "continueAfterTtlProb": 0.46,
  "samples": 120,
  "updatedAt": 1796305200000
}
```

### 7.5 决策日志：`logs/decisions-YYYYMMDD.jsonl`

仅记录数值、枚举、原因码与提示摘要哈希，**绝不写入用户消息或代码正文**：

```json
{
  "ts": 1796305200120,
  "cid": "c01753e9-d21c-45a5-a3e4-19f56bc323cf",
  "hook": "PreInvocation",
  "model": "claude-opus-5-5-high",
  "n": 152000,
  "h": 0.94,
  "idleSec": 420,
  "kHat": 12,
  "benefit": 184500,
  "trigger": "pre_turn",
  "action": "terminate_and_queue",
  "inputHash": "sha256:9f86d0..."
}
```

---

## 8. CDP 执行器设计

### 8.1 CDP 端口发现与兜底快捷方式（`scripts/create-shortcut.mjs`）

- **首选端口发现**：优先从 `%APPDATA%\Antigravity\DevToolsActivePort` 第 1 行读取宿主已开启的随机 CDP 端口（`AGY_SMART_COMPACT_CDP_PORT` 可显式覆盖），并用 `GET http://127.0.0.1:<port>/json/version` 校验可达。Antigravity 默认安装的 `Antigravity.lnk` 已启用 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`，通常无需生成新快捷方式或重启。
- **兜底快捷方式**：仅当端口文件不存在或不可达时，经用户确认后由 `scripts/create-shortcut.mjs` 在桌面与开始菜单创建 `Antigravity (Smart Compact).lnk`（参数 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`，弃用固定端口 `9333`），目标 exe 优先解析现有系统快捷方式或回退至 `%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe`；提供 `--remove` 一键删除。
- **单实例限制**：若需通过兜底快捷方式启用，由于 Electron 单实例机制会忽略后续进程的启动参数，启用前必须**完全退出**已运行的 Antigravity 再启动。

### 8.2 CDP 连接与派发流程（S1 / S6 已验证契约）

1. **发现页面目标**：`GET http://127.0.0.1:<port>/json/list`。
2. **匹配目标 Page**：筛选 `type === "page"` 且 URL 匹配 `^https://127\.0\.0\.1(?::\d+)?/c/`（主应用采用带独立端口号的单页路由 `/c/<cid>`）。
3. **派发前空闲校验**：通过有文档的 `ConversationService/GetConversation` 确认目标会话 `state.runState === "RUN_STATE_IDLE"`，避免在运行中或权限审批弹窗态下抢占。
4. **建立 WebSocket**：使用 Node 24 内置 `WebSocket` 连接 `webSocketDebuggerUrl`（Electron 未实现 `Browser.getWindowForTarget` / `setWindowBounds`，执行器不控制窗口尺寸/最小化）。
5. **侧栏无焦点路由与双重校验**：若当前路由 `location.pathname` 不等于 `/c/<targetCid>`，点击侧栏 `a[href="/c/<targetCid>"]` 切换（若目标不在侧栏中，`pushState` 无法挂载视图，应直接放弃 CDP 并走 `agentapi` 兜底，见 S5）；**紧挨着 `Input.insertText` 之前与 `Enter` 提交之前**必须各复核一次 `location.pathname === "/c/" + targetCid`，任一不匹配立即中止并清空未提交输入。
6. **精确输入框与提交流程**：
   - 必须使用精确选择器 `div[role="combobox"][contenteditable="true"][aria-label="Message input"][data-lexical-editor]`（权限弹窗出现时通用选择器会匹配 3 个可见输入框），且确认其为空后才写入；
   - 聚焦后通过 `Input.insertText` 写入并读回确认；
   - 发送 `/compact` 或 `/compact <续跑消息>` 时，**必须走两步 Lexical 芯片序列**（S3 实测直接写入 `/compact <msg>` 会被当作普通文本、不触发压缩）：`Input.insertText('/compact')` → 第 1 次 `Enter` 转为 `data-lexical-decorator="true"` 芯片 →（若有续跑消息）`Input.insertText(' ' + singleLineMsg)` → 第 2 次 `Enter` 正式清空提交（普通纯文本 1 次 `Enter` 即可）；派发完成后若需切回原会话可点击原侧栏链接，最后立即关闭 WebSocket。
   - **模型一致性与作用域说明**：经 UI 输入框派发的消息与 `/compact` 使用**该会话 UI 模型选择器当前选中的模型**（由用户日常选择），并非固定某个默认模型；实测确认该模型选择器**按会话独立保存**，非全局共享。

### 8.3 版本化选择器与安全隔离

- `profiles/ui-selectors.json` 按 Antigravity App 版本号存放输入框、发送按钮、当前会话 ID 读取表达式与状态标志位。当选择器因 App 升级失效时，安全返回失败，由重试或 `agentapi` 兜底接管，绝不盲目点击或写入未知元素。
- **安全提示**：开启本地调试端口（宿主默认快捷方式 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1` 已开启并写入 `DevToolsActivePort`）意味着本机同用户下的任意本地进程均可连接该端口并控制应用；可通过 `AGY_SMART_COMPACT_CDP_PORT` 指定端口，文档中明确提示该风险。
- **UI 共存**：MVP 不向宿主页面注入任何持久 DOM；若 Phase 3 增加状态界面，将严格封装在独立 Shadow DOM 容器中，确保与 `agy-capsule` 等 UI 插件完全隔离。

---

## 9. 配置规范

支持通过 `<PLUGIN_DATA>/config.json` 配置，并可通过 `AGY_SMART_COMPACT_*` 环境变量覆盖：

| 配置键 | 默认值 | 环境变量覆盖 | 说明 |
| :--- | :--- | :--- | :--- |
| `mode` | `"auto"` | `AGY_SMART_COMPACT_MODE` | `"off" \| "observe" \| "auto"`；设为 `off` 即总开关关闭 |
| `lang` | `"auto"` | `AGY_SMART_COMPACT_LANG` | `"zh" \| "en" \| "auto"` |
| `triggers.idleEdge` | `false` | `AGY_SMART_COMPACT_IDLE_EDGE` | 是否启用 TTL 临界热压缩 `idle_edge`（默认关闭，见 D11 修订；开启后需 $h_s$ 达标才生效） |
| `triggers.preTurn` | `true` | — | 是否启用 `pre_turn` 默认主力触发器 |
| `triggers.midTask` | `true` | — | 是否启用 `mid_task` 安全网触发器 |
| `triggers.turnEnd` | `false` | `AGY_SMART_COMPACT_TURN_END` | 是否启用 `turn_end` 应急模式（默认关闭） |
| `idleEdge.marginSec` | `45` | — | `idle_edge` 相对 TTL 过期前的提前秒数 |
| `idleEdge.minRatio` | `0.50` | — | `idle_edge` 最小上下文比例（0.50H） |
| `idleEdge.minHs` | `0.7` | — | 启用 `idle_edge` 所需的最低实测压缩缓存复用率 $h_s$ |
| `idleEdge.defaultContinueProb` | `0.5` | — | `behavior.json` 尚未校准时的默认 $p_c$ |
| `ratios.pre` | `0.50` | `AGY_SMART_COMPACT_RATIO_PRE` | `pre_turn` 比例门槛（0.50H） |
| `ratios.mid` | `0.85` | `AGY_SMART_COMPACT_RATIO_MID` | `mid_task` 比例门槛（0.85H） |
| `emergencyRatio` | `0.95` | — | `turn_end` 应急门槛（0.95H） |
| `absoluteThresholds` | `{}` | — | 可选按模型覆盖绝对阈值，夹在 `16000`–`2000000` |
| `cooldownMinutes` | `15` | `AGY_SMART_COMPACT_COOLDOWN_MIN` | 同一会话两次压缩最小间隔 |
| `minGrowthTokens` | `40000` | `AGY_SMART_COMPACT_MIN_GROWTH` | 压缩后至少再增长多少 token 才允许再次触发 |
| `cdp.port` | `"auto"` | `AGY_SMART_COMPACT_CDP_PORT` | `"auto"` 时读取 `DevToolsActivePort`，或显式指定端口（仅 `127.0.0.1`） |
| `cdp.dispatchTimeoutSec` | `20` | — | 单次 CDP 派发操作超时 |
| `verifyTimeoutSec` | `180` | — | 提交 `/compact` 后等待 transcript 骤降的超时 |
| `maxRetries` | `1` | — | 派发或验收失败后的最大重试次数 |
| `fallbackResume` | `true` | — | 被 `terminate` 中止后若 CDP 失败，是否启用 `agentapi` 兜底续跑 |
| `profiles` | `{}` | — | 模型档案字段手动覆盖（窗口/TTL/折扣/价格比） |
| `ttlDefaults` | `{"claude":300,"gemini":900,"default":300}` | — | 未学习时按模型族使用的 TTL 默认值（learned 值优先，见 D13 修订） |
| `anchor.enabled` | `false` | `AGY_SMART_COMPACT_ANCHOR` | 状态锚点开关（D8 待定，Phase 3 可选） |

---

## 10. 安装与启用流程（规划）

1. **挂载插件**：运行 `node scripts/link-dev.mjs`，将仓库通过目录联接挂载至 `%USERPROFILE%\.gemini\config\plugins\agy-smart-compact`。
2. **启用 Sidecar**：在 `~/.gemini/config/config.json` 中显式开启：
   ```json
   {
     "sidecars": {
       "agy-smart-compact/actuator": {
         "enabled": true
       }
     }
   }
   ```
3. **检查 CDP 端口（按需兜底）**：先运行自检检查 `%APPDATA%\Antigravity\DevToolsActivePort`；仅当端口文件缺失或不可达时，经用户确认执行 `node scripts/create-shortcut.mjs`，生成 `Antigravity (Smart Compact).lnk`（`--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`）并退出重启 Antigravity。
4. **自检**：运行自检命令验证插件加载、Sidecar 在线及 `http://127.0.0.1:<发现的端口>/json/version` 可达。

---

## 11. 安全、隐私与失败处理

- **Hook 永不阻塞或报错崩溃**：`_run.mjs` 设置 1.5s 内部软超时并兜底捕获一切异常，统一输出 `{}` 放行宿主主循环。
- **被暂停轮次绝不死锁**：`pre_turn` / `mid_task` 一旦发出 `terminate`，即进入硬性兜底契约——CDP 重试失败后必须调用 `agentapi send-message` 发送普通文本恢复任务。
- **`idle_edge` 零中断、提前返回即取消**：`idle_edge` 不中止任何轮次；只要用户在 `fireAt` 之前发起新对话或输入框非空，立即取消本次布防并归档，不产生 `agentapi` 续跑调用。
- **隐私保护**：全部逻辑在本地运行，零外网请求；日志只写入 token 数量、耗时、状态枚举与哈希值，不落地对话内容或源码片段。
- **紧急总开关（Kill Switch）**：设置 `AGY_SMART_COMPACT_MODE=off`，或在 `config.json` 禁用插件/Sidecar，或直接删除 `queue/pending/` 目录即可立即停止一切自动操作。
