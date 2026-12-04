# agy-smart-compact 实施路线图（Roadmap）

> 预计核心 MVP（Phase 0–2）开发与验证工期合计约 **6 – 7 个工作日**（不含可选的 Phase 3 与 Phase 4；若包含全部前期对齐与缓冲，整体约 7.5–9.5 个工作日）。当前处于规划待审批状态，尚未进入 Phase 0。

---

## 阶段总览

```mermaid
flowchart LR
    P0["Phase 0: 技术验证 Spike (~1.5d)"] --> G{"S1 CDP 通路通过?"}
    G -- "是" --> P1["Phase 1: Core + pre_turn 全自动 (~2-3d)"]
    G -- "否" --> R["退回重新规划"]
    P1 --> P2["Phase 2: mid_task + idle_edge + 兜底续跑 + turn_end 应急 (~2.5d)"]
    P2 --> P3["Phase 3 (可选): 锚点 / 状态 UI / ACP"]
    P3 --> P4["Phase 4: 文档完善与打包发布"]
```

---

## Phase 0：技术验证 Spike（约 1.5 天）

**任务清单**

- [x] **S1**：已验证免重启方案（优先读取 `DevToolsActivePort` 随机端口，见 D3 修订），完成后台/失焦 CDP 提交 `/compact` 与 transcript 骤降验收。
- [x] **S2**：已实测 `PreInvocation` `terminate`（`inv=0` 与 `inv=1`）；发现 `metadata.user_markdown` 会导致输出被宿主丢弃，冻结改用 `errorMessage + terminate`（稳定上报 `TERMINAL_CUSTOM_HOOK`）。
- [x] **S3**：已验证 `/compact <message>` 必须使用两步 Lexical 芯片序列，自动压缩并续跑回复且完整保留单行化 `⏎` 原文；冻结 `pre_turn` 防自循环规则。
- [x] **S4**：已采集实机 $h_s$（`0.947–0.995`）、$O$（`~1.25k`）、$S$（`~21.5k`）、耗时（`~14s`）及 Claude `cache_write` 归属（计入 `input_tokens`，`N = in + cr` 无重复计数）。
- [x] **S5**：已核对 Sidecar 免重启热启动、与 Hook 共享同一 `PLUGIN_DATA`（含 `ANTIGRAVITY_LS_ADDRESS`/`CSRF`/`agentapi`）、默认 `agentapi send-message` 保持原模型与热缓存唤醒，并冻结 `pre_turn` 仅限 `USER_INPUT` 防重入规则。
- [x] **S6**：已验证单页 `/c/<cid>` 路由、侧栏无焦点切入/切回、精确 `INPUT_SEL` 及路由失配 `SAFETY ABORT`。
- [x] **S7**：已完成 831 目录 / 35,922 步离线扫描，学习宿主阈值 $H$ 基线与继续概率 $p_c$。
- [x] **S8**：已完成 Windows 冷启动 100 次基准，按 D12 指标通过（Hook 内部耗时 p95 ≤ 12.34ms）。
- [x] **S9**：已确立 `transcript.jsonl` 中后台任务与子代理活跃状态判定规则。
- [x] **S10**：已实测证实宿主自动压缩发生在 `PreInvocation` 放行之后，`turn_end` 维持默认关闭（确认 D10）。
- [x] **S11**：已实测 `gemini-4-neon`（唯一前缀至 900s `convHit = 0.9158–0.9486`，`TTL > 900s`）与输入竞态（顺序排队在 `CHECKPOINT` 后执行）。

**交付物**

- `spikes/` 一次性验证脚本
- 更新完成的 `docs/SPIKES.md`（结论 + 证据 + 汇总表）
- 初始 `learned/models.json` 与 `learned/behavior.json` 基线（S7 产出）

**验收标准**

- S1–S11 全部有明确「通过 / 失败回退」书面结论；
- S1 必须通过方可进入 Phase 1；S8 Hook 内部耗时 p95 < 50ms（已达成）。

---

## Phase 1：Core 内核 + `pre_turn` 全自动（约 2–3 天）

**任务清单**

- [x] 创建插件清单与生命周期配置：`package.json`、`plugin.json`、`hooks.json`、`profiles/models.json`、`profiles/ui-selectors.json`。
- [x] 实现 `core/` 基础模块：`transcript-reader`、`telemetry`、`model-profiles`、`cost-model`、`task-forecast`、`policy`、`message-builder`、`queue`、`state-store`、`config`、`cdp-client`、`i18n`。
- [x] 实现 Hook 层：`hooks/_run.mjs`（含入口快速门控）、`pre-invocation.mjs`（`pre_turn`，惰性初始化）与 `stop.mjs`（仅负责状态同步与压缩检测）。
- [x] 实现 Sidecar：`sidecars/actuator/sidecar.json` 与 `actuator.mjs`（消费队列、CDP 校验与提交、180s 骤降验收、互斥锁及 `agentapi` 兜底续跑）。
- [x] 实现工具脚本：`scripts/link-dev.mjs`、`scripts/create-shortcut.mjs`、`scripts/replay.mjs`。
- [x] 编写 `node:test` 单元测试与假 CDP WebSocket 集成测试（23/23 通过；5 份真实 transcript 回放与内部 p95 36.25ms < 50ms 验证通过；待挂载实机做 10 次全自动 `pre_turn` 端到端压测）。

**交付物**

- 可挂载运行的 `agy-smart-compact` 插件（支持 `observe` 与 `pre_turn` 全自动压缩）
- 完整的单元测试与回放工具

**验收标准**

1. `node --test` 全部用例通过；
2. 使用 `scripts/replay.mjs` 回放至少 5 份真实 `transcript.jsonl`，输出的逐轮 `N / h / idle / B / trigger` 决策时间线符合成本模型预期，且无错误误判；
3. 实机 `pre_turn` 自动压缩并续跑原请求 10 次，成功完成压缩至少 **9 次**，误投其他会话 **0 次**，在工具循环中触发 **0 次**；
4. Hook 内部耗时 p95 < 50ms，端到端不高于同机空 Node 进程基线 + 50ms。

---

## Phase 2：`mid_task` + `idle_edge` + `agentapi` 兜底续跑 + `turn_end` 应急模式（约 2.5 天）

**任务清单**

- [x] 在 `hooks/pre-invocation.mjs` 与 `core/policy.mjs` 中完善并启用 `mid_task`（0.85H + S9 活跃任务门控 + 0.95H 绕过冷却 + 从 transcript 提取中断目标）。
- [x] 实现可选的 `idle_edge`（默认关闭，见 D11 修订）：`core/policy.mjs` `evaluateStop` + `hooks/stop.mjs` 布防 + `hooks/pre-invocation.mjs` 提前返回 100% 撤防 + `actuator.mjs` 到点复核与期望收益 $E$ 计算。
- [x] 完善 `actuator.mjs` 与 `core/queue.mjs` 的崩溃自愈（`recoverStaleSessions`）、暂停态接管、优先级 tick、去重/取消、差异化重试与 `agentapi send-message` 普通文本兜底逻辑。
- [x] 根据 S10 结论在 `hooks/stop.mjs` 中实现 `turn_end` 应急模式（$N \ge 0.95H$，默认关闭）。
- [x] 补齐 `mid_task` / `idle_edge` / `turn_end` 状态机分支与异常恢复单元测试（`node --test` 33/33 通过；待挂载实机统一完成 Phase 1–2 端到端验收）。

**交付物**

- 完整的全自动多触发器 MVP 插件（`pre_turn` 默认主力 + `mid_task` 安全网 + `idle_edge` 可选 + `turn_end` 应急）

**验收标准**

1. `mid_task` 在存在活跃后台命令或子代理时 0 次误触发；在安全边界触发后能够无缝从中断处续跑；
2. 用户在 `fireAt` 前返回时 **100%** 取消 `idle_edge` 布防；
3. `idle_edge` 压缩请求命中率与 S11 基线一致，10 次中误发 **0 次**（输入框非空或会话不匹配时不派发）；
4. 人为注入 CDP 端口不可达/选择器失配故障，验证 `agentapi` 兜底续跑成功率 **100%**，会话不卡死；
5. `triggers.turnEnd=false` 时 `Stop` 不产生任何压缩请求；开启应急模式时仅在 $N \ge 0.95H$ 且输入框为空时触发；
6. 实机压测误投其他会话 0 次。

---

## Phase 3：可选增强（已完成高价值项；其余按需排期）

- [x] **在线校准持久化**：实现 `core/calibration.mjs`（EMA 更新 `learned/models.json` 的 $H$、$h_s$、$S/N$ 与 `learned/behavior.json` 的 $p_c$，并接入 `actuator.mjs` / `hooks/stop.mjs` / `hooks/pre-invocation.mjs`）及正式化冷启动扫描 `scripts/scan-history.mjs`。
- [x] **诊断与只读状态视图（零 DOM 侵入）**：实现 `scripts/doctor.mjs` 环境自检与 `scripts/status.mjs` 脱敏运行态面板，100% 与 `agy-capsule` 隔离共存（暂不向宿主 DOM 注入 Shadow DOM）。
- [ ] **状态锚点（D8，延后）**：待实机挂载观察压缩保留质量后再按需评估。
- [ ] **多宿主驱动扩展（`acp`，延后）**：当前聚焦 Antigravity 桌面端，保持驱动边界解耦预留。

---

## Phase 4：文档完善与发布

- [x] 补全中英文 `README.md` / `README.zh-CN.md` 使用与排障指南，并补充 MIT `LICENSE`。
- [x] 输出版本发布清单与权限审查说明（`docs/RELEASE.md`），`.gitignore` 排除 `spikes/output/` 与 `dist/`。
- [x] 实现插件打包与规范校验脚本 `scripts/pack-check.mjs`（校验清单、零依赖、D12 Hook 约束、静态隐私扫描，支持 `--out dist/agy-smart-compact` 输出干净分发包）。

---

## 测试策略

| 测试层级 | 覆盖范围 | 工具 / 方式 |
| :--- | :--- | :--- |
| 单元测试 | `cost-model`、`policy` 状态机、`task-forecast` 表驱动测试；`transcript-reader` 半行/坏行容错；`message-builder` 单行化与截断快照；`queue` / `state-store` 并发锁 | `node --test` |
| 离线回放 | 对真实历史 `transcript.jsonl` 逐行回放，校验阈值比例、冷却时间与触发点位置 | `node scripts/replay.mjs` |
| 集成测试 | 启动本地 Mock CDP HTTP + WebSocket Server，模拟 `/json/list`、输入框非空、会话不匹配、提交超时与 `agentapi` 兜底分支 | `node --test` |
| 实机端到端 | 在带调试端口的 Antigravity 桌面端最小化/失焦、多窗口切换、长指令/短指令下验证全链路 | 人工 E2E 验收清单 |

---

## 风险登记表

| 风险 | 概率 | 影响 | 缓解措施 |
| :--- | :--- | :--- | :--- |
| CDP 调试端口暴露给本机同用户其他进程 | 中 | 高 | 仅绑定 `127.0.0.1`、端口可配置、在文档与快捷方式创建前显式告知用户风险、支持 `--remove` 随时移除 |
| App 版本升级导致 `ui-selectors.json` 失效 | 中 | 中 | 选择器按版本隔离；校验失败即安全退出并触发重试/兜底续跑，绝不盲目点击 |
| 用户已正常启动 Antigravity，再用专用快捷方式启动被单实例忽略 | 高 | 中 | 文档与自检脚本明确检测调试端口是否真实打开，提示完全退出宿主后再通过专用快捷方式重启 |
| 续跑消息过长或含换行导致提前提交或截断 | 中 | 中 | `message-builder` 统一单行化（换行替换为 ` ⏎ `），超 3000 字符降级为摘要引用 |
| 后台或并行多窗口场景下误投其他会话 | 低 | 高 | 派发前强校验 `currentCid === req.cid` 且输入框为空；不满足即跳过或延迟 |
| Hook 冷启动过慢拖累工具循环 | 中 | 中 | 仅注册 `PreInvocation`/`Stop` 两个 Hook、入口 `mtime/size` 快速门控、零依赖、无启动期动态 import；S8 实测内部 p95 ≤ 12.3ms，端到端受 Node 冷启动约束 |
| 宿主阈值 $H$ 估计偏高导致来不及抢跑 | 中 | 中 | S7 从大样本实测学习，`mid_task` 设 `0.85H` 安全裕度，且允许用户按模型覆盖 |
| 宿主在 `PreInvocation` 之前自动压缩导致 `pre_turn` 抢跑失败 | 中 | 中 | S10 验证时序；必要时启用 `turn_end` 应急模式并下调 `mid_task` 门槛 |
| 实际 TTL 短于估计导致热压缩变冷 | 中 | 中 | S7/S11 实测 TTL，`marginSec` 可调；即使变冷成本也不比 `pre_turn` 差（仅损失不再继续场景） |
| 用户恰在临界点返回发生竞态 | 低 | 中 | 到点复核无新步骤 + CDP 判空 + S11 实测宿主排队行为 |
| `transcript.jsonl` 字段随宿主更新发生变化 | 中 | 中 | 字段探测与版本兼容解析，解析异常时静默降级输出 `{}` |
