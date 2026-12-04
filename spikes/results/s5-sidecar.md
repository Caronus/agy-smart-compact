# Phase 0 批次 B 会话 3：Sidecar 环境、共享目录与 `agentapi` 兜底续跑实测（S5）

- 测验时间：2026-12-04
- 相关脚本：[s5-probe-sidecar.mjs](../s5-probe-sidecar.mjs)、[s2-probe-hook.mjs](../s2-probe-hook.mjs)、[s2-manage.mjs](../s2-manage.mjs)
- 目标测试会话：`S2-Probe`（hash `ce29474c`）；`MAIN`（`b0211720`）零干扰。
- 还原验证：测完已从备份按字节精确还原 `~/.gemini/config/config.json`（SHA-256 校验 `restoredExact: true`），彻底删除 `agy-spike-probe` 插件目录及临时 `sidecar_data`/`plugin_data`，确认 Sidecar 进程已退出。

---

## 1. Sidecar 热启动与环境变量清单

- **热加载**：在 `~/.gemini/config/config.json` 启用 `plugins["agy-spike-probe"]` 与 `sidecars["agy-spike-probe/probe"]` 后，**无需重启 Antigravity**，Sidecar 在 6 秒内自动拉起。
- **Sidecar 实际收到的关键环境变量键名**：
  - `PLUGIN_DATA`：`%USERPROFILE%\.gemini\antigravity\plugin_data\<pluginName>`
  - `PLUGIN_ROOT`：`%USERPROFILE%\.gemini\config\plugins\<pluginName>`
  - `ANTIGRAVITY_EXECUTABLE_DATA_DIR`：`%USERPROFILE%\.gemini\antigravity\sidecar_data\<pluginName>\<sidecarName>\data`
  - `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`（均可直接调用 `ConversationService/GetConversation` 校验 `runState`）
  - `ANTIGRAVITY_AGENTAPI_EXE`（且 `PATH` 中自带 `%USERPROFILE%\.gemini\antigravity\bin\agentapi.bat`）
  - `ANTIGRAVITY_APP_DATA_DIR`、`ANTIGRAVITY_LS_VERSION`、`ANTIGRAVITY_NODE_PATH`、`ANTIGRAVITY_PROJECT_ID`、`ANTIGRAVITY_SIDECAR_WEB_PORT`、`ANTIGRAVITY_SIDECAR_UI_TOKEN`

---

## 2. Hook 与 Sidecar 共享目录实测

- Hook `PLUGIN_DATA` 与 Sidecar `PLUGIN_DATA` **指向完全一致的目录**（`%USERPROFILE%\.gemini\antigravity\plugin_data\<pluginName>`，仅路径分隔符 `/` 与 `\` 差异）。
- Sidecar 写入 `sidecar-rw-probe.txt` 后，Hook 进程内 `canReadSidecarProbe = true`，证实两者可零权限冲突共享 `PLUGIN_DATA` 读写状态与队列目录（`state/`、`queue/`、`learned/`、`logs/`）。

---

## 3. `agentapi send-message` 兜底唤醒对比与重要发现

| 用例 | 命令形态 | 耗时 | 产物步骤 | 模型与缓存影响 | 结论 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`s5a`（推荐）** | `agentapi send-message <cid> "<msg>"`（不带 `--as-user`） | 2.5s | `i=35 SYSTEM\|SYSTEM_MESSAGE` → `i=36 PLANNER_RESPONSE` | **保持原模型 `gemini-4-neon-high`，`crTok=23,315` 热缓存不失效** | ✅ **最佳兜底续跑方式** |
| `s5b` | `agentapi send-message --as-user <cid> "<msg>"`（未带 `--model`） | 1.3s | `i=37 USER_INPUT` → `i=38 PLANNER_RESPONSE` | ⚠️ **自动切回 `flash` 默认模型（`gemini-4-hydrogen-tiered-high`），`crTok=0` 缓存失效** | 如需用 `--as-user` 必须显式传 `--model` |
| `s5c` | `agentapi send-message --as-user <cid> "/compact"` | 1.8s | `i=39 USER_INPUT` → `i=41 PLANNER_RESPONSE` | 无 `SYSTEM\|CHECKPOINT` | 再次确认 D2：`agentapi` 无法触发斜杠命令 |
| **`s5_pause → s5_wake`** | `s2e` `terminate` 暂停后，切回放行并执行 `agentapi send-message` | ~11s | `i=54 SYSTEM_MESSAGE` → `i=56 PLANNER_RESPONSE` (`crTok=20,279`) | 正常唤醒并恢复 `RUN_STATE_IDLE` | ✅ 兜底唤醒闭环成立 |

### 附加关键契约发现

1. **`pre_turn` 必须门控异步系统消息（防重入中止循环）**：在 `s5_pause` 中观察到，当一个未消费的异步 `SYSTEM|SYSTEM_MESSAGE`（例如 `agentapi send-message`）在 `PreInvocation` 被 `terminate` 时，宿主在 `Stop` 会上报 `fullyIdle: false` 并持续重入 `PreInvocation(invocationNum=0)` 直到被放行。因此生产环境 `pre_turn` **仅在最新步骤为 `USER_EXPLICIT|USER_INPUT` 时才允许触发**，对异步系统消息/兜底唤醒消息一律直接输出 `{}` 放行。
2. **CDP 路由回退边界**：当目标会话不在当前侧栏可见 `a[href*="/c/"]` 列表中时，`history.pushState + PopStateEvent` 虽改变 `location.pathname`，但前端不会挂载该会话视图（`visibleCount = 0`）。故执行器仅在目标处于当前视图或侧栏可点击时执行 CDP，否则直接安全退回 `agentapi send-message` 兜底续跑。
