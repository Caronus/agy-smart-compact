# agy-smart-compact

面向 **Google Antigravity 桌面端** 的缓存感知型全自动上下文压缩插件。

> **当前状态**：**Phase 1–2 完整 MVP 代码与自动化测试已完成**（`pre_turn` + `mid_task` + 可选 `idle_edge` + 应急 `turn_end` + 崩溃自愈与 `agentapi` 兜底续跑；`node --test` 33/33 通过），待挂载进行实机端到端验收。

## 核心特性

1. **真实 Token 遥测**：直接读取 Antigravity 原生持久化对话日志 `transcript.jsonl` 中的 `input_tokens` 与 `cache_read_tokens`，零猜测计算上下文体量、缓存命中率与空闲时长。
2. **缓存感知成本模型**：结合提示词缓存读取折扣、摘要输出倍率及压缩请求自身的缓存命中率 $h_s$，量化比较「立即压缩」与「继续执行」的成本，默认在长任务开始前自动触发压缩。
3. **多点自动触发器**：以任务开始前（`pre_turn`，默认主力，15 分钟热窗内自动享受热压缩）与任务中途安全边界（`mid_task`，安全网）为核心；TTL 临界热压缩（`idle_edge`）与回合后应急压缩（`turn_end`）均默认关闭，按需开启。
4. **CDP 静默执行 + `agentapi` 兜底续跑**：通过本地 Chrome DevTools Protocol（`127.0.0.1`）向对话输入框静默派发原生 `/compact` 与续跑指令，不抢占窗口焦点；任何失败均由 Sidecar 通过 `agentapi send-message` 发送普通文本兜底续跑。

## 文档索引

| 文档 | 说明 |
| :--- | :--- |
| [docs/DESIGN.md](./docs/DESIGN.md) | 主设计文档：平台调研、成本模型、触发器、系统架构、数据契约、CDP 执行器与配置规范 |
| [docs/SPIKES.md](./docs/SPIKES.md) | Phase 0 技术验证清单（S1–S11）：前置条件、步骤、通过标准与失败回退 |
| [docs/ROADMAP.md](./docs/ROADMAP.md) | 分阶段实施计划（Phase 0–4）、验收标准、测试策略、风险登记与工期估算 |
| [docs/DECISIONS.md](./docs/DECISIONS.md) | 架构决策记录（ADR，D1–D13） |
