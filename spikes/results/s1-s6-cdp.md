# Phase 0 批次 B 会话 1：CDP 通路、多会话路由与竞态实测结果（S1 / S6 / S11 部分）

- 测验时间：2026-12-04
- 相关脚本：[cdp.mjs](../lib/cdp.mjs)、[ls.mjs](../lib/ls.mjs)、[s1-cdp.mjs](../s1-cdp.mjs)
- 测试会话 hash 对照（禁止记录原始 UUID）：
  - `MAIN`（主控会话）：`b0211720`
  - `S1-A1`（可见态/首次验证，模型 `flash`）：`fc98074c`
  - `S1-A2`（独立对照验证，模型 `flash`）：`b5b5eeeb`
  - `S6-B`（旁观者 + 竞态验证，模型 `flash`）：`705349aa`

---

## 1. CDP 端口发现与目标 URL 形态（D3 修订提议，待用户确认）

- 现有桌面与开始菜单快捷方式 `Antigravity.lnk` 已默认附带启动参数：
  `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`
- 每次启动会分配随机 CDP 端口，并将端口与浏览器 WebSocket 路径写入：
  `%APPDATA%\Antigravity\DevToolsActivePort`（第 1 行为端口号，本次为 `53830`）。
- `/json/list` 中仅存在一个应用主页面（`type === "page"`），其 URL 形态为带独立应用端口号的路由：
  `https://127.0.0.1:<appPort>/c/<cid>`（本次为 `:53840`，故页面匹配正则需使用 `/^https:\/\/127\.0\.0\.1(?::\d+)?\/c\//`）。其余目标为 `plugin://` iframe 与 `data:` 页面。
- **D3 修订提议（待用户确认）**：正式插件优先从 `%APPDATA%\Antigravity\DevToolsActivePort` 动态发现随机端口；仅当端口文件不存在时才兜底提示生成快捷方式，且兜底快捷方式使用 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`（弃用固定 `9333`）。

---

## 2. DOM 选择器与导航 / 提交机制

- **唯一主输入框精确选择器**：
  `div[role="combobox"][contenteditable="true"][aria-label="Message input"][data-lexical-editor]`
- **发送按钮**：`button[aria-label="Send message"]`（`data-tooltip-id="input-send-button-send-tooltip"`，位于输入框向上 8 层祖先容器内；输入框为空时该位置显示 `Start Voice mode`）。
- **侧栏导航**：通过点击 `a[href="/c/<cid>"]`（`sidebar_click`）可在单页内无刷新切换会话（耗时约 `44–105 ms`），且不抢占操作系统焦点。
- **提交序列差异**：
  - **`/compact` 斜杠命令**：`Input.insertText` 写入 `/compact` 后会触发 Lexical 斜杠菜单；第 1 次 `Enter` 将其转为 `data-lexical-decorator="true"` 芯片（`len=7, decorators=1`），**第 2 次 `Enter`（`enter_twice`）才真正清空并提交**。若先有残留芯片或文本，提交前需用 `Ctrl+A` + `Backspace` 清理。
  - **普通纯文本（`ping`）**：第 1 次 `Enter` 即清空并提交（`clearedAfterFirstEnter: true`, `method: "enter"`）。

---

## 3. S1（静默派发）与 Electron 窗口控制能力

- **Electron CDP 限制**：无论连接 page WebSocket 还是 `/json/version` 返回的 browser WebSocket，Electron 均未实现 `Browser.getWindowForTarget`（返回 `-32601: 'Browser.getWindowForTarget' wasn't found`）。因此 actuator 不能、也无需通过 CDP 控制窗口最小化/还原。
- **S1a（`S1-A1` / `fc98074c`）**：
  - 基线上下文：$N = 51,236$（14 步）。
  - 提交时页面状态：`visibility = "hidden"`，`hasFocus = true`（窗口处于后台隐藏态）；`method = "enter_twice"`，`returnNavOk = true`。
  - 产出步骤：`i=14 USER_INPUT (len=429)` → `i=15 SYSTEM_SDK|SYSTEM_MESSAGE` → `i=16 SYSTEM|CHECKPOINT (n=78,079, crTok=0, inTok=78,079, outTok=1,619)`。
  - 主控 `MAIN`（`b0211720`）零 `USER_INPUT` 写入。
- **S1b（`S1-A2` / `b5b5eeeb`）**：
  - 基线上下文：$N = 51,285$（14 步）。
  - 提交时页面状态：`visibility = "visible"`，`hasFocus = false`（失焦态；后台隐藏态已由 S1a 覆盖）；`method = "enter_twice"`，`returnNavOk = true`。
  - 产出步骤：`i=14 USER_INPUT (len=429)` → `i=15 SYSTEM|CHECKPOINT (n=77,626, crTok=11,506, inTok=66,120, outTok=1,658)`。
  - 主控 `MAIN`（`b0211720`）零 `USER_INPUT` 写入。

---

## 4. S6（多会话路由防误投）

- **正向路由隔离**：停留在 `S6-B`（`705349aa`，14 步）时执行 `submit --target S1-A1 --text /compact --via-navigate --return-to S6-B`，路由经 `705349aa -> fc98074c -> 705349aa` 切回 `S6-B`，`S6-B` 步骤数维持 `14` 不变，输入框保持为空。
- **负向安全门控**：停留在 `S6-B` 时不带 `--via-navigate` 直接执行 `submit --target S1-A1 --text /compact`，脚本立即触发路由校验失败并中止（`exit code = 1`，`SAFETY ABORT: route mismatch (current=705349aa, target=fc98074c)`），未执行任何写入。
  - 注：此前曾有一次未先切走时调用 `submit --target S1-A1` 的运行，当时当前路由本身即在测试会话 `fc98074c`，安全门控判定路由匹配后才提交，未触发越界写入。

---

## 5. S11 竞态与运行态 UI 发现

- **竞态测试（`S6-B` / `705349aa`）**：
  - `04:11:34Z` 经 `--via-navigate` 提交 `/compact`（`enter_twice`）返回 `MAIN`；约 2s 后在 `04:11:39.9Z` 提交纯文本 `ping`（`enter` 一次清空）返回 `MAIN`。
  - Transcript 时序证明 **宿主对并发提交采用顺序排队**：
    - `i=14 (04:11:34Z)`：`USER_EXPLICIT|USER_INPUT`（`len=429`，`/compact`）
    - `i=15 (04:11:36Z)`：`SYSTEM|CHECKPOINT`（`DONE`, `n=77,635, crTok=0, inTok=77,635, outTok=1,465`）
    - `i=16 (04:11:40Z)`：`USER_EXPLICIT|USER_INPUT`（`len=134`，`ping` 及宿主包装上下文）
    - `i=17 (04:12:04Z)`：`MODEL|PLANNER_RESPONSE`（`DONE`, `n=34,561, crTok=0, inTok=34,561, outTok=292`）
  - 压缩前 $N = 51,161$，压缩后紧接首轮 $N = 34,561$（净下降约 32.4%），确认「`/compact` 后紧接续跑消息」排队顺序可行。
  - 后续 `i=18` 触发了工具权限弹窗（`04:12:08Z` 起处于 `RUN_STATE_RUNNING`），在约 5.5 分钟后（`04:17:34Z`）自行结束审批等待，产出 `i=19 SYSTEM_MESSAGE` 与 `i=20 PLANNER_RESPONSE` 并恢复 `RUN_STATE_IDLE`。
- **运行态与权限弹窗 UI 特征**：
  - Agent 运行期间，原发送按钮切换为 `Cancel (Ctrl+D)`（`button[data-tooltip-id="input-send-button-cancel-tooltip"]`）。
  - 出现权限审批弹窗时，页面会额外出现 `textarea[aria-label="Edit permission target"]` 与 `textarea[placeholder="(tell the agent what to do instead)"]`（通用选择器会匹配 3 个可见元素）。因此正式执行器必须使用精确 `INPUT_SEL`，并在派发前通过有文档的 `ConversationService/GetConversation` 校验 `state.runState === "RUN_STATE_IDLE"`。

---

## 6. 对 S4 / S7 / S11 / D13 的附加影响

1. **Transcript 标记与 S7 校准**：UI 派发 `/compact` 后，写入 `transcript.jsonl` 的 `USER_INPUT` 为展开后的 429 字符指令模板，**不以 `/compact` 开头**，导致 S7 的 `toRecord.userInputIsCompact` 无法识别，因此 S7 报告的「手动 `/compact` 0 次」存在漏计可能；稳定识别压缩事件的标记仍是 `SYSTEM_SDK|SYSTEM_MESSAGE` + `SYSTEM|CHECKPOINT`。
2. **压缩请求 token 与 $h_s$ 可直接观测**：`SYSTEM|CHECKPOINT` 步骤自带 `input_tokens`、`cache_read_tokens`、`output_tokens`，因此 **S11 可直接用 `CHECKPOINT.crTok / CHECKPOINT.n` 衡量 $h_s$ 与缓存冷热，无需仅依赖耗时代理**。
3. **已撤回的数据点（模型错配说明）**：
   - 此前记录的 3 个 `flash` 会话在 15–19 分钟压缩的数据点（`S1-A1` `0/78,079`、`S1-A2` `11,506/77,626`、`S6-B` `0/77,635`）**已撤回，数据无效**。
   - 核查发现：API `model: "flash"` 建上下文时模型为 `gemini-4-hydrogen-tiered-high`，但 UI 模型选择器当时为 `Orchestrator Claude Opus 5.5 High`；经 UI 派发的 `/compact` 与消息实际走的是 UI 选择器里的模型（`S6-B` `i=17`/`i=20` 的 `model = claude-opus-5-5-high`，且 `CHECKPOINT.n / lastN ≈ 78,079 / 51,236 ≈ 1.52`），属跨模型缓存不命中。
   - 另附同模型热命中旁证：`S1-A1` 在 `i=24` 快速连续压缩时 `CHECKPOINT crTok/n = 25,977 / 30,785`（`0.84`），说明同模型下压缩请求可稳定命中缓存。
