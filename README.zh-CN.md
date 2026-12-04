# agy-smart-compact

[English README](./README.md)

面向 **Google Antigravity 桌面端** 的**缓存感知型全自动上下文压缩插件**（Node.js ESM，零第三方运行时依赖）。

插件直接读取 Antigravity 原生 `transcript.jsonl` 中的真实 token 消耗与缓存命中率，结合提示词缓存经济学量化判断「现在压缩 vs 继续运行」的净收益，通过本地 Chrome DevTools Protocol（`127.0.0.1`）静默派发原生 `/compact` 与单行续跑指令；任何 CDP 失败均通过 `agentapi send-message` 兜底续跑，确保被暂停的轮次永不卡死。

---

## 核心特性

1. **真实 Token 遥测**：直接解析 `transcript.jsonl` 中的 `input_tokens`、`cache_read_tokens`、`output_tokens` 与 `SYSTEM|CHECKPOINT`（`N = input_tokens + cache_read_tokens`，无估算偏差）。
2. **缓存感知成本模型与多点触发器（方案 A 默认策略）**：
   - **`pre_turn`（主力，默认开启）**：在每轮用户输入开始前（`invocationNum === 0`，$T_{\text{pre}} = 0.50H$）评估净收益 $B > 0$ 或预测逼近安全线。对于 Gemini ~15–19 分钟隐式缓存窗口（默认 TTL `900s`），正常交互节奏下 `pre_turn` 天然享受热压缩（$h_s \approx 0.945$）。
   - **`mid_task`（安全网，默认开启）**：在单轮工具调用循环中当上下文达到 $T_{\text{mid}} = 0.85H$ 时介入（达到 `0.95H` 时绕过冷却）；严格受 S9 异步任务规则保护，存在运行中的后台终端或子代理时 **0 误触发**。
   - **`idle_edge`（可选，默认关闭）**：回合结束空闲后在 TTL 临界点（`lastStepAt + TTL - 45s`）结合 $h_s \ge 0.70$ 与期望收益 $E > 0$ 布防热压缩；若用户在到点前返回，**100% 立即撤防**。
   - **`turn_end`（应急，默认关闭）**：预留给未来宿主若改变自动压缩时序的 `Stop` 应急模式（仅 $\ge 0.95H$ 且输入框为空时触发）。
3. **静默本地 CDP 执行 + 永不卡死兜底**：
   - 优先自动发现 `%APPDATA%\Antigravity\DevToolsActivePort` 中的宿主随机 CDP 端口（标准安装的 Antigravity 默认已开启，免重启、无需固定端口）。
   - 严格执行两步 Lexical 芯片派发序列（`/compact` → `Enter` → `' ' + 单行续跑指令` → `Enter`），提交前后双次校验路由且要求输入框严格为空，绝不抢占窗口焦点。
   - 若 `pre_turn` / `mid_task` 在重试后仍无法通过 CDP 完成压缩，Sidecar 会**先释放会话锁**，再通过不带 `--as-user` 的 `agentapi send-message` 发送普通文本续跑（实测保持原模型与热 KV 缓存）。
4. **在线自校准与只读诊断工具**：
   - 每次压缩验收后自动 EMA 更新 `PLUGIN_DATA/learned/models.json`（$h_s$、$S/N$）与 `learned/behavior.json`（$p_c$）；宿主自动压缩阈值 $H$ 严格按用户配置、宿主上报上限与模型规格确定（如 Gemini 4 = `512k`、Claude Opus = `272k`、Claude Sonnet = `200k`），不从历史压缩回落反推，避免手动 `/compact` 干扰。
   - 内置 `doctor`、`status`、`scan-history`、`review-observe`、`replay`、`pack-check` 六个零依赖诊断、复盘与发布工具。

---

## 环境要求

- **Google Antigravity 桌面端**（Windows v2.24+）
- **Node.js** `>= 20.0.0`（使用内置 `fetch`、`WebSocket`、`node:test`）

---

## 快速开始

### 1. 只读自检与测试（不改全局配置）

```bash
npm test
npm run doctor
npm run pack-check
```

### 2. 可选：从本机历史日志初始化校准基线

```bash
# 仅预览统计结果（完全只读）
npm run scan-history

# 写入基线到 PLUGIN_DATA/learned/
node scripts/scan-history.mjs --write
```

### 3. 本地安装与挂载

> **注意**：Windows 版 Antigravity 扫描插件目录时会跳过目录联接（Junction），因此 `npm run link-dev` 会直接同步一份干净的真实插件目录到 `~/.gemini/config/plugins/agy-smart-compact`（支持 Sidecar 运行中原地更新）。修改 `~/.gemini/config/config.json` 前请务必先备份。

```bash
npm run link-dev
```

随后在 `~/.gemini/config/config.json` 中启用插件与 Sidecar：
- 在 `"plugins"` 下添加 `"agy-smart-compact": { "enabled": true }`；
- 在 `"sidecars"` 下添加 `"agy-smart-compact/actuator": { "enabled": true }`。

Antigravity 支持 Hook 与 Sidecar 免重启热加载。建议首次挂载时先在 `config.json` 中设置 `"mode": "observe"` 观察决策日志，确认符合预期后再切换为 `"auto"`。

### 4. 兜底快捷方式（仅在 `DevToolsActivePort` 不存在时使用）

标准安装的 Antigravity 默认快捷方式已带 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`。仅当 `npm run doctor` 提示找不到端口文件时才需要：

```bash
# 创建兜底快捷方式（Windows）
npm run shortcut

# 一键移除快捷方式
node scripts/create-shortcut.mjs --remove
```

---

## 配置参考

配置文件路径：`%USERPROFILE%\.gemini\antigravity\plugin_data\agy-smart-compact\config.json`（或 `$PLUGIN_DATA/config.json`）。

| 配置项 | 默认值 | 环境变量覆盖 | 说明 |
| :--- | :--- | :--- | :--- |
| `mode` | `"auto"` | `AGY_SMART_COMPACT_MODE` | `"off"` \| `"observe"`（仅观测记日志）\| `"auto"`（全自动） |
| `lang` | `"auto"` | `AGY_SMART_COMPACT_LANG` | `"auto"` \| `"zh"` \| `"en"` |
| `triggers.preTurn` | `true` | — | 任务开始前主力触发器（`0.50H`） |
| `triggers.midTask` | `true` | — | 轮内安全网触发器（`0.85H`，受 S9 异步守卫保护） |
| `triggers.idleEdge` | `false` | `AGY_SMART_COMPACT_IDLE_EDGE` | 可选 TTL 临界热压缩（适合短 TTL 模型按需开启） |
| `triggers.turnEnd` | `false` | `AGY_SMART_COMPACT_TURN_END` | 可选 `Stop` 应急压缩（`0.95H`） |
| `ratios.pre` | `0.50` | `AGY_SMART_COMPACT_RATIO_PRE` | `pre_turn` 相对宿主阈值 $H$ 的比例 |
| `ratios.mid` | `0.85` | `AGY_SMART_COMPACT_RATIO_MID` | `mid_task` 相对宿主阈值 $H$ 的比例 |
| `cooldownMinutes` | `15` | `AGY_SMART_COMPACT_COOLDOWN_MIN` | 两次压缩间的最小冷却分钟数 |
| `minGrowthTokens` | `40000` | `AGY_SMART_COMPACT_MIN_GROWTH` | 冷却期内再次触发所需的最小上下文净增量 |
| `cdp.port` | `"auto"` | `AGY_SMART_COMPACT_CDP_PORT` | `"auto"`（自动读取 `DevToolsActivePort`）或显式本地端口 |
| `ttlDefaults` | `{ claude: 300, gemini: 900, default: 300 }` | — | 各模型族默认缓存 TTL（秒） |
| `maxRetries` | `1` | — | CDP 失败重试次数 |
| `fallbackResume` | `true` | — | CDP 失败后自动用 `agentapi send-message` 续跑被暂停的轮次 |
| `absoluteThresholds` | `{}` | — | 按模型名手动覆盖宿主阈值 $H$（钳制范围 `16000`–`2000000`） |

---

## 常用脚本命令

| 命令 | 作用 |
| :--- | :--- |
| `npm test` | 运行全部单元与本地 Fake CDP 集成测试 |
| `npm run doctor` | 自检 Node 版本、清单完整性、配置与本地 CDP 可达性 |
| `npm run status` | 查看各会话脱敏状态（`N/H`、命中率、队列、当日决策统计） |
| `npm run replay -- <transcript.jsonl>` | 对真实会话日志做离线策略回放 |
| `npm run scan-history` | 只读扫描历史日志计算校准基线（加 `--write` 落盘） |
| `npm run review-observe` | 回看 `observe` 模式记录并与真实 transcript 后续轮次对照评估收益 |
| `npm run pack-check` | 校验插件清单、零依赖与隐私扫描（加 `--out dist/agy-smart-compact` 生成干净分发目录） |

---

## 常见问题排查

1. **`doctor` 提示 `DevToolsActivePort not found`**：请确认 Antigravity 桌面端已启动；若仍无端口文件，可完全退出后运行 `npm run shortcut` 并通过新快捷方式启动。
2. **命中触发但未执行压缩而是直接续跑了**：检查 `PLUGIN_DATA/logs/decisions-YYYYMMDD.jsonl` 中的 `reason` 字段（例如 `input_not_empty` 表示当时输入框有未发送文字、`sidebar_link_not_found` 表示目标会话未在侧栏可见、`input_not_unique` 表示宿主 DOM 更新导致 `profiles/ui-selectors.json` 需适配）。
3. **只想先看触发时机，不想自动发 `/compact`**：在 `config.json` 中设置 `{ "mode": "observe" }`，或设置环境变量 `AGY_SMART_COMPACT_MODE=observe`。

---

## 安全与隐私说明

- **仅限本机回环**：CDP 与 Language Server 通信严格限定在 `127.0.0.1`。本机同系统用户进程均可访问本地 Chromium 调试端口（Antigravity 默认快捷方式已启用该回环端口）。
- **零遥测、日志全脱敏**：`PLUGIN_DATA/logs/decisions-*.jsonl` 仅记录数值、枚举、原因码与截断 SHA-256 哈希，绝不记录原始会话 UUID、用户输入正文或代码片段。
- **零误投保护**：所有 CDP 派发均双次校验 `location.pathname === '/c/<targetCid>'` 并校验输入框严格唯一且为空；非暂停型触发器（`idle_edge` / `turn_end`）遇用户输入立即放弃，绝不打断。

---

## 文档索引

- [docs/DESIGN.md](./docs/DESIGN.md) — 系统设计、成本模型、触发器、数据契约与 CDP 执行器规范
- [docs/DECISIONS.md](./docs/DECISIONS.md) — 架构决策记录（D1–D13）
- [docs/SPIKES.md](./docs/SPIKES.md) — Phase 0 实机验证记录与结论（S1–S11）
- [docs/ROADMAP.md](./docs/ROADMAP.md) — 分阶段实施路线图与验收标准
- [docs/RELEASE.md](./docs/RELEASE.md) — v0.1.0 发布清单与权限审查说明
