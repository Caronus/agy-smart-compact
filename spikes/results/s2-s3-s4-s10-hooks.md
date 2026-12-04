# Phase 0 批次 B 会话 2：Hook 中止、`/compact <msg>` 语义与实机时序验证（S2 / S3 / S4 / S10）

- 测验时间：2026-12-04
- 相关脚本：[s2-probe-hook.mjs](../s2-probe-hook.mjs)、[s2-manage.mjs](../s2-manage.mjs)、[s1-cdp.mjs](../s1-cdp.mjs)
- 测试会话 hash 对照（无原始 UUID）：
  - `MAIN`：`b0211720`（零干扰、零 `USER_INPUT`）
  - `S2-Probe`：`ce29474c`（`gemini-4-neon-high`，测试 `PreInvocation` `terminate` 与恢复）
  - `S3-CompactMsg`：`a1e60bee`（`gemini-4-neon-high`，测试 `/compact <msg>`、换行安全与 S4）
  - `S10-Auto`：`05c6fc38`（`gemini-4-neon-medium`，推高至 561k 捕获宿主自动压缩）
- 隔离与清理：临时插件 `agy-spike-probe` 仅命中 `whitelistCids`（其余会话固定返回 `{}`）；全部测试完成后已彻底删除插件目录与临时填充文件。

---

## 1. S2：`PreInvocation` `terminate` 与提示注入共存性（重大契约修正）

- **热加载与 stdin 载荷**：插件支持免重启热加载；`PreInvocation` 实测收到 `inputKeys = [artifactDirectoryPath, conversationId, cwd, hookEventName, initialNumSteps, invocationNum, lastUserInput, modelName, rootConversationId, transcriptPath, workspacePaths]`；`Stop` 实测收到 `terminationReason`、`fullyIdle`、`continuationActive`、`executionNum`、`error` 等；进程环境中 `PLUGIN_DATA` 与 `PLUGIN_ROOT` 均存在。
- **核心发现（`metadata.user_markdown` 与 `terminate` 冲突）**：

| 场景 | 返回 JSON 结构 | 触发点 | 是否成功中止 | `Stop.terminationReason` | 备注 |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `s2a` / `s2b` / `s2c` | 含 `systemMessage.metadata.user_markdown` + `terminate` | `inv=0` / `inv=1` | ❌ **失败** | `NO_TOOL_CALL` | 宿主因 `metadata` 字段校验/scrub 缺陷直接丢弃整条 Hook 输出（含 `terminate`），即使补齐尾随 `\n` 仍复现 |
| `s2f` | 仅 `systemMessage.metadata.user_markdown`（无 `terminate`） | `inv=0` | — | `NO_TOOL_CALL` | 同样未注入任何 `SYSTEM_MESSAGE` 步骤 |
| **`s2d`** | 纯 `{"terminationBehavior":"terminate"}` | `inv=0` | ✅ **成功** | **`TERMINAL_CUSTOM_HOOK`** | 模型未调用，`fullyIdle=true`，`hasError=false` |
| **`s2e`** | `{"injectSteps":[{"errorMessage":{"userMessage":"..."}}],"terminationBehavior":"terminate"}` | `inv=0` | ✅ **成功** | **`TERMINAL_CUSTOM_HOOK`** | 注入 `SYSTEM_SDK\|ERROR_MESSAGE`（仅用户可见、不发给模型），模型未调用，`fullyIdle=true` |
| **`s2c_err`** | 同 `s2e`（`errorMessage` + `terminate`） | `inv=1`（`read_file` 后） | ✅ **成功** | **`TERMINAL_CUSTOM_HOOK`** | 工具返回后立即中止，未进入二次模型调用，`fullyIdle=true` |
| 恢复测试 | 切回 `observe` 后发送新消息 `RECOVERED_2` | 紧随中止后 | ✅ **成功** | `NO_TOOL_CALL` | 会话不锁死，后续输入正常回复 |

- **冻结契约**：生产环境的 `pre_turn` 与 `mid_task` Hook **严禁返回 `systemMessage.metadata.user_markdown`**，必须改用 `injectSteps: [{ errorMessage: { userMessage: "..." } }]` + `terminationBehavior: "terminate"`。

---

## 2. S3：App 端 `/compact <message>` 语义、芯片序列与单行化

1. **原始文本直接写入 `/compact <msg>` 无效（`S2-Probe` `i=33–34`）**：
   - 直接 `Input.insertText('/compact Reply only: S3_RAW_OK')` + 单次 `Enter` 会被当作普通文本提交，**不产生 `SYSTEM|CHECKPOINT`**。
2. **两步 Lexical 芯片序列 100% 生效（`S3-CompactMsg` `a1e60bee`）**：
   - 序列：`Input.insertText('/compact')` → 第 1 次 `Enter`（转为 `data-lexical-decorator="true"` 芯片，`len=7, decorators=1`）→ `Input.insertText(' <单行续跑消息>')` → 第 2 次 `Enter`。
   - Transcript 证据：
     - `i=14 (06:34:17Z)`：`USER_EXPLICIT|USER_INPUT`（`len=176`，含 `/compact`、`S3_CHIP_OK`、`⏎`）
     - `i=15 (06:34:31Z)`：`SYSTEM|CHECKPOINT`（`n=59,144, crTok=56,013, inTok=3,131, outTok=1,248`，**`h_s=0.9471`**，耗时约 **14s**）
     - `i=16 (06:34:51Z)`：`MODEL|PLANNER_RESPONSE`（`n=21,311, crTok=0, inTok=21,311, outTok=293`，自动继续执行并完整复述 `S3_CHIP_OK` 与 `第一行 ⏎ 第二行`）
3. **换行安全**：`Input.insertText("line1\nline2")` 在 `--no-submit` 下未触发提前提交（`pCount=1, brCount=0, len=11`）；配合 ` ⏎ ` 单行化转义符安全且能完整透传至续跑模型。
4. **防自循环契约**：在 `/compact <msg>` 执行时，`PreInvocation(invocationNum=0)` 触发于 `06:34:25.393Z`（**早于 `06:34:31Z` 的 `CHECKPOINT`**，此时 `lastN` 仍为压缩前的 `58,062`）。因此 `pre_turn` Hook 必须检查 `lastUserInput` 是否为 `/compact` 或当前会话处于 `DISPATCHING` 状态，命中即直接输出 `{}` 放行，防止拦截自身派发的 `/compact`。

---

## 3. S4：压缩特征、$h_s$、$S/N$、耗时与 Claude `cache_write` 归属

| 模型 | 场景 | $N_{pre}$ | `CHECKPOINT.n` | `crTok` | $h_s$ | 摘要输出 $O$ | $N_{post}$ ($S$) | $S/N_{pre}$ | 压缩耗时 |
| :--- | :--- | ---: | ---: | ---: | :---: | ---: | ---: | :---: | :---: |
| `gemini-4-neon-high` | 手动 `/compact <msg>` (`a1e60bee`) | 58,062 | 59,144 | 56,013 | **0.9471** | 1,248 | 21,311 | 0.3670 | ~14s |
| `gemini-4-neon-medium` | 宿主自动压缩 (`05c6fc38`) | 561,764 | 562,477 | 559,497 | **0.9947** | 1,276 | 21,861 | 0.0389 | ~10–36s |

- **压缩后基线结构**：Gemini Neon 压缩后 $S \approx 21\text{k–}22\text{k}$（其中约 19k–21k 为系统提示词固定底噪，摘要本身仅约 1k–2k），且压缩后首轮 `crTok = 0`。
- **Claude `cache_write` 归属（核对 `MAIN` `claude-opus-5-5-high` 相邻冷热步）**：
  - 冷步 `i=519`：`input_tokens = 223,678`，`cache_read_tokens = 0`，`output_tokens = 595`（JSON 无独立 `cache_write_tokens` 字段）；
  - 紧随热步 `i=521`：`input_tokens = 946`，`cache_read_tokens = 223,545`，`output_tokens = 836`，合计 $N = 224,491$；
  - 结论：Claude 的缓存写入与未缓存输入合并计入 `input_tokens`，**`N = input_tokens + cache_read_tokens` 在冷热轮次均准确等于真实上下文总量，无重复计数**。

---

## 4. S10：宿主自动压缩相对 `PreInvocation` 的发生时机

在 `S10-Auto`（`05c6fc38`，`gemini-4-neon-medium`）中将上下文推至 `561,764`（超过 ~500k 阈值）后发送新消息，精确时序如下：

1. `06:42:33.802Z`：`Stop`（上轮结束），`totalSteps=45`, `checkpointCount=0`, `lastN=561,764`（回合结束时宿主未压缩）；
2. `06:42:39.547Z`：提交新消息（`i=45 USER_INPUT`）；
3. `06:42:42.610Z`：**`PreInvocation(invocationNum=0, initialNumSteps=46)` 触发**，此时 transcript 仍为 `checkpointCount=0`、`lastStepI=45 (USER_INPUT)`、`lastN=561,764`；
4. `06:42:46.000Z`：在 `PreInvocation` 放行后，宿主才执行 **`i=46 SYSTEM|CHECKPOINT`**（`n=562,477, crTok=559,497, outTok=1,276`）；
5. `06:43:22.000Z`：`i=47 MODEL|PLANNER_RESPONSE`（`n=21,861, crTok=0`）；
6. `06:43:28.220Z`：`Stop`，`checkpointCount=1`, `lastN=21,861`。

- **结论**：宿主自动压缩明确发生在 **`PreInvocation` 之后**（构造模型请求前）。`pre_turn` 完全具备在宿主自动压缩前抢跑拦截的能力，因此 **`turn_end` 应急模式维持默认关闭（`triggers.turnEnd = false`，确认 D10）**。
