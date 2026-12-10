# agy-smart-compact

[English README](./README.md)

面向 **Google Antigravity 桌面端** 的**无打扰回合后自动上下文压缩与输入框控制插件**（Node.js ESM，零第三方运行时依赖）。

插件直接读取 Antigravity 原生 `transcript.jsonl` 中的真实 token 水位，**永不拦截你的发言、永不中途截断任务循环**；在回合干净结束后的高水位静默窗口内，通过本地 Chrome DevTools Protocol（`127.0.0.1`）自动派发原生 `/compact`，同时在输入框旁提供常驻水位色标、一键压缩与三档预设控制面板。

---

## 核心特性（v0.2）

1. **零输入拦截、零每步 Hook 延迟**：
   - `hooks.json` 默认仅挂载 `Stop` Hook，彻底移除 `PreInvocation` 在每次工具调用上带来的 ~370–470ms Windows Node 冷启动阻塞（30 步长任务直省 10–15 秒）。
   - `pre_turn` 与 `mid_task` 默认关闭：你发送任何消息都不会被打断；极少数单轮直接冲顶的任务放心交给 Antigravity 原生进程内 512k 压缩处理。
2. **两层互补的回合后静默压缩（默认开启）**：
   - **贴近 TTL 边界的热缓存静默压（`post_turn_idle`）**：回合完全空闲结束且达到档位水位（**均衡 70%** / **保守 80% 默认**）时，布防热缓存静默定时器（Gemini `900s` TTL → **13 分钟**，Claude `300s` TTL → **4 分钟**），既覆盖日常审阅追问节奏，又赶在缓存失效前享折扣压干净；期间一旦发新消息自动撤销。
   - **临近上限收尾直压（`post_turn_immediate`）**：回合结束水位已达高线（**均衡 ≥85%** / **保守与仅兜底 ≥88%**）时，防抖 **15 秒**直接静默压，避免下一轮连续追问半途撞 512k 墙。
   - **跨标签页不抢焦点**：若定时器到点时你正在别的对话标签页打字或近 30 秒内有操作，后台绝不切走页面，自动平滑延后 60 秒再检（最多 5 次）；若停留在目标对话且输入框非空则直接取消。
3. **多窗口输入框一键压缩按钮与悬浮面板**：
   - 自动挂载到**所有打开的 Antigravity 窗口**模型选择器右侧，支持深浅主题自适应。
   - **按钮常驻水位色标**（即使 `mode="off"` 也实时更新、无需悬浮即可感知）：`< 65%` 中性灰、`65%–79%` 琥珀色、`≥ 80%` 橙红色；右下角圆点标识自动开关/单会话静音状态。
   - **悬浮面板**：实时水位进度条与阈值刻度、全局自动开关、**三档预设切换**（`均衡 70%` / `保守 80%` / `仅兜底 88%`）、倒计时与一键**「取消」**、**仅本对话暂停自动**、**带草稿一键压缩**（`Shift+点击` 或输入框有字时自动浮现按钮发送 `/compact <草稿>`）及**上次压缩战报**。
4. **自动维护清理与只读诊断工具**：
   - Sidecar 启动及每小时自动清理 7 天前的已完成/失败队列及 30 天前的旧日志与陈旧状态文件。
   - 内置 `doctor`、`status`、`scan-history`、`review-observe`、`replay`、`pack-check` 六个零依赖工具。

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
| `preset` | `"conservative"` | `AGY_SMART_COMPACT_PRESET` | `"balanced"`（70%/85%）\| `"conservative"`（80%/88%）\| `"guard"`（仅 88% 兜底） |
| `lang` | `"auto"` | `AGY_SMART_COMPACT_LANG` | `"auto"` \| `"zh"` \| `"en"` |
| `triggers.postTurn` | `true` | `AGY_SMART_COMPACT_POST_TURN` | 回合后无打扰两层静默压缩（主开关） |
| `triggers.preTurn` | `false` | `AGY_SMART_COMPACT_PRE_TURN` | 可选发消息前拦截（需在 `hooks.json` 手动启用 `PreInvocation`） |
| `triggers.midTask` | `false` | `AGY_SMART_COMPACT_MID_TASK` | 可选轮中安全网（需在 `hooks.json` 手动启用 `PreInvocation`） |
| `triggers.idleEdge` | `false` | `AGY_SMART_COMPACT_IDLE_EDGE` | 旧版成本门槛 TTL 临界压缩 |
| `triggers.turnEnd` | `false` | `AGY_SMART_COMPACT_TURN_END` | 可选 `Stop` 应急压缩（`0.95H`） |
| `postTurn.idleDelaySec` | `null`（自动） | — | 覆盖静默等待秒数（默认 Gemini 13 分钟 / Claude 4 分钟） |
| `postTurn.immediateDebounceSec` | `15` | — | 高水位收尾直压防抖秒数 |
| `postTurn.deferDelaySec` | `60` | — | 跨标签页用户活跃时的静默延后间隔（秒） |
| `ui.composerButton` | `true` | — | 启用多窗口输入框一键压缩按钮与悬浮面板 |
| `ui.warnRatio` / `ui.highRatio` | `0.65` / `0.80` | — | 按钮水位色标线（琥珀色 / 橙红色） |
| `retention` | `{ doneDays: 7, failedDays: 7, logDays: 30, stateDays: 30 }` | — | 定期自动清理保留天数 |
| `cooldownMinutes` | `15` | `AGY_SMART_COMPACT_COOLDOWN_MIN` | 两次压缩间的最小冷却分钟数 |
| `minGrowthTokens` | `40000` | `AGY_SMART_COMPACT_MIN_GROWTH` | 冷却期内再次触发所需的最小上下文净增量 |
| `cdp.port` | `"auto"` | `AGY_SMART_COMPACT_CDP_PORT` | `"auto"`（自动读取 `DevToolsActivePort`）或显式本地端口 |
| `ttlDefaults` | `{ claude: 300, gemini: 900, default: 300 }` | — | 各模型族默认缓存 TTL（秒） |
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
