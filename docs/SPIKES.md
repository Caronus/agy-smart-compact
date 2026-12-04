# Phase 0 技术验证清单（Spikes S1–S11）

> 目标：在编写正式插件代码之前，用最小一次性验证脚本逐项核实桌面端机制与边界条件。所有结果最终回填至本文档及 `docs/DESIGN.md`，据此冻结 Phase 1–3 的接口契约。

---

## S1：CDP 可用性与最小化/失焦静默派发 `/compact`

- **问题**：带 `--remote-debugging-port=9333` 启动 Antigravity 桌面端后，能否通过 `http://127.0.0.1:9333/json/list` 发现主窗口渲染进程，并在窗口**失焦且最小化**状态下通过 CDP 写入并提交 `/compact`，使目标会话完成压缩？（注：实测发现宿主默认快捷方式已开启随机 CDP 端口并写入 `DevToolsActivePort`，已按 D3 修订改为随机端口发现，见下文结论）
- **前置条件**：
  - 用户退出当前全部 Antigravity 进程（单实例应用会忽略后启动实例的参数）；
  - 使用测试快捷方式（仅 `--remote-debugging-port=9333`）启动；
  - 准备一个非重要测试会话。
- **步骤**：
  1. 请求 `http://127.0.0.1:9333/json/list`，记录 `type === "page"` 的目标 `title`、`url` 与 `webSocketDebuggerUrl`；确认主 exe 路径（是否位于 `%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe`）。
  2. 通过 Node 内置 `WebSocket` 连接目标，用 `Runtime.evaluate` 定位对话输入框 DOM 元素与提交触发方式（回车或发送按钮）。
  3. 将 Antigravity 窗口最小化并切到其他应用，使窗口完全失焦。
  4. 执行聚焦输入框 → `Input.insertText` 写入 `/compact` → 派发提交事件。
  5. 检查对应会话的 `transcript.jsonl` 是否产生压缩步骤或上下文骤降。
- **通过标准**：
  - 成功连接 `127.0.0.1:9333` 并唯一定位主聊天页面；
  - 在最小化、失焦状态下完成提交且未抢占系统焦点；
  - transcript 中可观测到压缩生效。
- **失败回退**：S1 为核心前置条件；若桌面端明确禁用或拦截调试端口，项目阻塞，需退回重新规划。
- **结论**：**已通过**（采用通过 `%APPDATA%\Antigravity\DevToolsActivePort` 发现随机端口的免重启方案，Electron 未实现窗口控制但后台/失焦静默派发均可成功）：
  - **端口与 URL（D3 修订提议，待用户确认）**：现有 `Antigravity.lnk` 已默认启用 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`，运行时随机端口写入 `DevToolsActivePort`（本次 `53830`）；应用页 URL 带独立端口号（`https://127.0.0.1:<appPort>/c/<cid>`），匹配正则已修正为 `(?::\d+)?`。提议 D3 改为「优先读 `DevToolsActivePort`，快捷方式仅作 port=0 兜底」。
  - **DOM 与提交流程**：主输入框精确选择器为 `div[role="combobox"][contenteditable="true"][aria-label="Message input"][data-lexical-editor]`；`/compact` 经 `Input.insertText` 写入后，第 1 次 `Enter` 转为 Lexical decorator 芯片（`len=7, decorators=1`），第 2 次 `Enter`（`enter_twice`）正式清空提交（普通文本 1 次 `Enter` 即可）。
  - **S1a / S1b 实测**：`S1-A1`（`fc98074c`，`visibility="hidden"`, `hasFocus=true`）与 `S1-A2`（`b5b5eeeb`，`visibility="visible"`, `hasFocus=false`）均成功产生 `SYSTEM|CHECKPOINT`（`n=78,079` 与 `77,626`），随后在 `S6-B` 上验证压缩后首轮 $N$ 从 `51,161` 降至 `34,561`；主控会话（`b0211720`）零污染。
  - **Electron 限制**：`Browser.getWindowForTarget` 在 page 与 browser WebSocket 均返回 `-32601` 未实现，actuator 不控制窗口尺寸/最小化。
- **证据**：[s1-s6-cdp.md](../spikes/results/s1-s6-cdp.md)、[cdp.mjs](../spikes/lib/cdp.mjs)、[s1-cdp.mjs](../spikes/s1-cdp.mjs)

---

## S2：`PreInvocation` `terminate` 行为与提示共存性

- **问题**：在 `PreInvocation`（分别测试 `invocationNum === 0` 与 `invocationNum > 0` 两种场景）返回 `"terminationBehavior": "terminate"` 时，agent 循环能否干净结束？`Stop` hook 收到的 `terminationReason` 是否为 `"TERMINAL_CUSTOM_HOOK"`？UI 中 `metadata.user_markdown` 提示能否单独与 `terminate` 共存，还是必须附带 `errorMessage`？
- **前置条件**：在独立测试配置中挂载最小 `PreInvocation` 与 `Stop` 记录脚本（只打印 stdin 载荷并按场景返回固定 JSON）。
- **步骤**：
  1. 场景 A（`invocationNum === 0`）：仅返回 `injectSteps: [{ systemMessage: { systemMessage: "", metadata: { user_markdown: "⏸ 测试提示" } } }]` + `terminationBehavior: "terminate"`。
  2. 场景 B（`invocationNum === 0`）：额外携带 `errorMessage`，对比 UI 展示与错误态（是否出现红色报错样式或影响后续输入）。
  3. 场景 C（`invocationNum > 0`）：在一次工具调用返回后触发 `terminate`。
  4. 检查三种场景下 `Stop` hook 的 `terminationReason`、`fullyIdle` 及 UI 对话框是否可继续接收新消息。
- **通过标准**：
  - 两种 `invocationNum` 场景下循环均立即停止且未触发模型调用；
  - `Stop` 收到明确可识别的终止原因（预期 `TERMINAL_CUSTOM_HOOK`）；
  - 会话不处于锁死状态，后续仍能接收 `/compact`。
- **失败回退**：若单独 `user_markdown` + `terminate` 不显示提示，则改用可接受的 `errorMessage` 文案，或调整提示注入时机。
- **结论**：**已通过（契约修正：严禁使用 `metadata.user_markdown`，改用 `errorMessage + terminate`）**：
  - 实测发现当前宿主存在 `metadata` 字段校验/scrub 缺陷：凡 `PreInvocation` 输出包含 `systemMessage.metadata.user_markdown`（`s2a`/`s2b`/`s2c`/`s2f`），整条 Hook 输出会被静默丢弃，导致提示未注入且 `terminate` 失效。
  - 去除 `metadata.user_markdown` 后，纯 `{"terminationBehavior":"terminate"}`（`s2d`）以及 `{"injectSteps":[{"errorMessage":{"userMessage":"..."}}],"terminationBehavior":"terminate"}`（`s2e` `inv=0`、`s2c_err` `inv=1` 工具返回后）均 **100% 干净中止模型调用**，注入仅用户可见的 `SYSTEM_SDK|ERROR_MESSAGE`，`Stop` 稳定收到 `terminationReason: "TERMINAL_CUSTOM_HOOK"` 与 `fullyIdle: true`，且会话后续输入可正常恢复。
  - 另确认插件支持免重启热加载，Hook 环境自带 `PLUGIN_DATA` 与 `PLUGIN_ROOT`，`PreInvocation` stdin 自带 `lastUserInput` 与 `modelName`。
- **证据**：[s2-s3-s4-s10-hooks.md](../spikes/results/s2-s3-s4-s10-hooks.md)、[s2-probe-hook.mjs](../spikes/s2-probe-hook.mjs)

---

## S3：App 端 `/compact <message>` 语义验证

- **问题**：Antigravity 桌面端收到 `/compact <续跑消息>` 时，是否与 CLI 文档一致（先对历史摘要压缩，再保留 `<message>` 原文并立即触发新一轮模型调用回答该消息）？多行文本在输入框中是否会提前触发提交？
- **前置条件**：测试会话已有若干轮对话记录。
- **步骤**：
  1. 在测试会话中手动发送单行 `/compact 请忽略前文细节，只回复 OK 并列出当前阶段`。
  2. 观察 UI 是否自动继续生成回复，还是仅停在压缩完成状态。
  3. 检查 `transcript.jsonl` 新写入的步骤结构，确认 `<message>` 原文是否保留在压缩边界之后。
  4. 验证含 `\n` 的多行文本写入输入框时的行为，确定单行转义符（如 ` ⏎ `）是否安全。
- **通过标准**：
  - 压缩完成后自动继续执行并回答 `<message>`；
  - 单行化后的续跑指令在压缩后完整保留。
- **失败回退**：若 App 端不支持带参 `/compact <message>` 续跑，则改为两步法：先发纯 `/compact`，待检测到压缩完成后再由 Sidecar 发送续跑消息。
- **结论**：**已通过（必须使用两步 Lexical 芯片序列）**：
  - 原始文本直接 `insertText('/compact <msg>')` + 单次 `Enter` 会被当作普通文本提交，**不会触发压缩**（`S2-Probe` `i=33–34`）。
  - 正确序列：`Input.insertText('/compact')` → 第 1 次 `Enter`（转为 `data-lexical-decorator="true"` 芯片）→ `Input.insertText(' <单行续跑消息>')` → 第 2 次 `Enter`。在 `S3-CompactMsg`（`a1e60bee`）实测中，14s 完成 `SYSTEM|CHECKPOINT`（`h_s=0.9471`）并自动继续执行 `PLANNER_RESPONSE`，完整保留并复述 `S3_CHIP_OK` 与 ` ⏎ ` 转义符。
  - 换行测试 `insertText("line1\nline2")` 未触发提前提交；另发现 `PreInvocation` 会在 `/compact <msg>` 执行压缩**之前**触发，故 `pre_turn` 必须对自身派发或 `/compact` 开头输入直接放行 `{}` 防循环。
- **证据**：[s2-s3-s4-s10-hooks.md](../spikes/results/s2-s3-s4-s10-hooks.md) 第 2 节、[s1-cdp.mjs](../spikes/s1-cdp.mjs)

---

## S4：压缩在 Transcript 中的特征、$h_s$ 与缓存写入计费

- **问题**：一次压缩完成后，`transcript.jsonl` 会新增哪些步骤类型？压缩请求本身（或紧随其后的首轮请求）记录的 `cache_read_tokens` 是多少（用于校准 $h_s$）？压缩耗时分布如何？Claude 模型的缓存写入 Token 是否计入 `input_tokens`？
- **前置条件**：在包含 ≥50k 上下文的测试会话中分别执行手动 `/compact` 与 `/compact <message>`。
- **步骤**：
  1. 对比压缩前后 `transcript.jsonl` 新增的原始 JSON 行（保留字段名与数值，不保存敏感文本）。
  2. 计算压缩前上下文 $N_{pre}$、压缩后首轮上下文 $N_{post}$（估算 $S/N$）、压缩步骤耗时与 `cache_read_tokens / N_{pre}`（即 $h_s$）。
  3. 观察首轮冷启动与次轮缓存命中时 `input_tokens` 变化，判断 `cache_write` 归属。
- **通过标准**：
  - 明确可靠检测「压缩已发生」的字段或数值骤降阈值（如 $N_t < 0.6 N_{t-1}$ 且模型未切换）；
  - 得到至少 1 组 $h_s$、$S/N$ 与耗时的实测基线；**$h_s$ 是 `idle_edge` 的决定性判据（$\ge 0.7$ 才启用）**。
- **失败回退**：若无法从 transcript 直接读取压缩请求自身的 `h_s`，则成本模型保守按 `h_s = 0` 运行，通过紧随压缩后一轮的数据估算 `S`。
- **离线证据（S7 历史扫描）**：
  - 发现显式压缩标记步骤 `SYSTEM|CHECKPOINT`（全历史 54 次），在全部 50 次自动骤降事件中稳定出现，可作为比单纯 `N` 骤降更可靠的压缩检测信号；
  - 骤降后首步 `cr_cur / N_cur` 中位数为 `0`（压缩后前缀未命中缓存，符合预期）；$h_s$ 与 `cache_write` 归属仍需实机测量。
- **S1 实机附带发现**：UI 派发 `/compact` 后 `USER_INPUT` 会展开为 429 字符模板（不以 `/compact` 开头），且 `SYSTEM|CHECKPOINT` 自带 `input_tokens`、`cache_read_tokens`、`output_tokens`（但不带 `model` 字段），可直接用于观测压缩请求自身的 $h_s$（见 [s1-s6-cdp.md](../spikes/results/s1-s6-cdp.md) 第 6 节）。需注意经 UI 派发的请求会使用该会话 UI 选择器当前选中的模型；可通过 `CHECKPOINT.n / last_PLANNER_RESPONSE.n` 是否落在 `0.95–1.15` 核对是否同模型。此前上轮记录的 3 个 `flash`“15–19 分钟未命中”数据点**已撤回**（压缩请求实际走了 UI 默认的 Claude 模型，导致 token 膨胀约 1.5 倍且无效）。
- **结论**：**已通过**：
  - **压缩标记与 $h_s$**：`SYSTEM|CHECKPOINT` 自带 `input_tokens` / `cache_read_tokens` / `output_tokens`；实机测得 `gemini-4-neon-high` 手动 `/compact <msg>` $h_s = 0.9471$（$O=1,248$、耗时 ~14s、$S=21,311$、$S/N_{pre}=0.367$），`gemini-4-neon-medium` 宿主自动压缩 $h_s = 0.9947$（$O=1,276$、$S=21,861$、$S/N_{pre}=0.0389$）；压缩后首步 `crTok = 0`。
  - **Claude `cache_write` 归属**：核对 `claude-opus-5-5-high` 相邻冷热步（`i=519 in=223,678 cr=0` → `i=521 in=946 cr=223,545`），transcript 无独立 `cache_write_tokens` 字段，缓存写入合并计入 `input_tokens`，`N = in + cr` 在冷热步均准确无重复计数。
- **证据**：[s2-s3-s4-s10-hooks.md](../spikes/results/s2-s3-s4-s10-hooks.md) 第 3 节、[s7-summary.md](../spikes/results/s7-summary.md)

---

## S5：Sidecar 环境、共享数据目录与 `agentapi` 兜底续跑

- **问题**：插件内 Sidecar 进程实际拿到的环境变量有哪些（`ANTIGRAVITY_EXECUTABLE_DATA_DIR`、`PLUGIN_DATA`、PATH 中 `agentapi` 等）？Hooks 与 Sidecar 能否稳定读写同一个共享状态目录？`agentapi send-message <cid> "继续执行"` 发送普通文本能否唤醒刚被 `terminate` 停住的会话？
- **前置条件**：在 `~/.gemini/config/config.json` 临时启用一个最小测试 Sidecar。
- **步骤**：
  1. 让测试 Hook 与测试 Sidecar 各自打印 `process.env` 中的路径变量（脱敏，仅键名与路径结构）。
  2. 验证 Hook 所见的 `PLUGIN_DATA` 与 Sidecar 所见的环境变量是否指向同一路径（或确定统一回退路径 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-smart-compact\`）。
  3. 在测试会话被 S2 的 `terminate` 暂停后，从 Sidecar 调用 `agentapi send-message <cid> "请继续执行刚才被暂停的任务"`，观察会话是否恢复运行。
- **通过标准**：
  - 确定 Hook 与 Sidecar 共享读写无权限冲突的目录；
  - `agentapi send-message` 能可靠唤醒会话并触发下一轮。
- **失败回退**：若 Hook 与 Sidecar 环境变量路径不一致，统一约定使用 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-smart-compact\`。
- **结论**：**已通过（免重启热启动、共享同一 `PLUGIN_DATA`、兜底唤醒闭环验证成立）**：
  - **环境与共享目录**：Sidecar 在修改 `config.json` 后 6 秒内免重启热拉起；Hook 与 Sidecar 拿到的 **`PLUGIN_DATA` 指向完全一致的目录**（`%USERPROFILE%\.gemini\antigravity\plugin_data\<pluginName>`），交叉读写零权限冲突（`canReadSidecarProbe = true`）。Sidecar 同时自带 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_EXECUTABLE_DATA_DIR`、`ANTIGRAVITY_AGENTAPI_EXE` 及 `PATH` 中的 `agentapi.bat`。
  - **兜底唤醒契约**：不带 `--as-user` 的 **`agentapi send-message <cid> "<msg>"`** 可在 `terminate` 暂停后可靠唤醒会话，并**保持会话原模型与热缓存**（`gemini-4-neon-high`, `crTok=23,315`）；而带 `--as-user` 但未指定 `--model` 会静默切换至 `flash` 默认模型导致缓存失效。`--as-user "/compact"` 亦确认不触发压缩（再次印证 D2）。
  - **防重入与路由边界**：发现异步 `SYSTEM_MESSAGE` 若被 `terminate` 会导致宿主 `fullyIdle: false` 持续重入，故冻结 `pre_turn` **仅在最新步骤为 `USER_EXPLICIT|USER_INPUT` 时触发**；另发现目标不在侧栏链接中时 `pushState` 无法挂载视图，此时直接走 `agentapi` 兜底。
- **证据**：[s5-sidecar.md](../spikes/results/s5-sidecar.md)、[s5-probe-sidecar.mjs](../spikes/s5-probe-sidecar.mjs)、[s2-manage.mjs](../spikes/s2-manage.mjs)

---

## S6：多会话/后台会话路由与焦点保护

- **问题**：当目标会话不在当前前台显示、或者用户同时打开多个 Antigravity 窗口时，CDP 如何识别每个窗口/标签正在展示的 `conversationId`，并在不抢占系统窗口焦点的前提下将 `/compact` 精准投递到目标会话？
- **前置条件**：S1 通过；同时打开至少 2 个对话（测试会话 A 置于后台，当前停留在会话 B）。
- **步骤**：
  1. 通过 CDP 检查前端路由 URL、DOM 属性或前端状态中是否包含当前会话 UUID（`conversationId`）。
  2. 测试是否可以通过前端内部路由切换或按窗口匹配到会话 A 而不触发操作系统级窗口激活。
  3. 验证若用户正在另一个应用（如浏览器/编辑器）打字，CDP 操作是否会盗走焦点或导致用户输入串位。
- **通过标准**：
  - 100% 校验「目标 DOM 对应会话 == `cid`」后才提交，绝不误投到会话 B；
  - 若目标会话当前不可达或无法安全切入，能明确判定并退回等待/兜底。
- **失败回退**：仅当目标会话正好处于某个 CDP page 的当前视图且输入框为空时才允许 CDP 派发，后台会话暂不强行切换路由，改为排队等待或走提示。
- **结论**：**已通过**：
  - **正向路由校验与切回**：停留在 `S6-B`（`705349aa`，14 步）时通过点击侧栏 `a[href="/c/<cid>"]`（`sidebar_click`）向 `S1-A1`（`fc98074c`）派发 `/compact` 并切回 `S6-B`，`S6-B` 步骤数保持 `14` 且输入框无残留。
  - **负向防误投门控**：停留在 `S6-B` 时不带 `--via-navigate` 调用 `submit --target S1-A1`，脚本在 `assertSafeTarget` 处立即中止（`EXIT=1`，`SAFETY ABORT: route mismatch`），未执行任何写入。
  - **运行态隔离约束**：当权限弹窗出现时页面会出现 3 个可见输入框，因此正式执行器必须使用精确 `INPUT_SEL` 并前置检查 `ConversationService/GetConversation` 的 `state.runState === "RUN_STATE_IDLE"`。
- **证据**：[s1-s6-cdp.md](../spikes/results/s1-s6-cdp.md)、[s1-cdp.mjs](../spikes/s1-cdp.mjs)

---

## S7：历史 Transcript 扫描学习宿主阈值 $H$（已获用户授权）

- **问题**：桌面端各个常用模型（Claude Opus/Sonnet、Gemini 4/3 等）实际的宿主自动压缩阈值 $H$、缓存空闲 TTL、压缩后体量比例 $S/N$ 分别是多少？
- **前置条件**：已获用户授权（D6），在沙箱外以**只读**方式扫描 `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`，严禁读取或记录消息正文。
- **步骤**：
  1. 编写一次性只读扫描脚本，按模型分组统计相邻步骤上下文骤降事件（排除模型切换与显式 `/compact` 后，记录骤降前最大值 $N_{pre}$ 与骤降后 $N_{post}$）。
  2. 同时统计相邻步骤时间间隔与命中率跳水点，校验各模型经验 TTL。
  3. 汇总生成 `learned/models.json` 初始基线（中位数、P25/P75、样本数）。
  4. 统计「$N \ge 0.5H$ 的回合结束后，空闲超过 $\text{TTL} - 45\text{s}$ 仍在同一会话继续」的比例，写入 `learned/behavior.json` 的 `continueAfterTtlProb`。
- **通过标准**：
  - 为本机常用模型输出可信的 $H$ 估计值及样本量；
  - 产出脱敏统计汇总表，无任何对话文本留存。
- **失败回退**：样本不足的模型使用 `profiles/models.json` 中的保守默认值。
- **结论**：已完成历史只读扫描（831 个目录 / 824 份 `transcript.jsonl` / 35,922 步，JSON 解析错误 0；顶层显式会话 344 个，疑似子代理会话 480 个；自动骤降 50 次，手动 `/compact` 0 次）：
  - **宿主阈值 $H$ 估计**：
    - `gemini-4-neon-high`：中位数 **258,585**（P25 198,564 / P75 355,269 / Max 511,373，压缩比中位数 `0.1081`，n=42）；
    - `gemini-4-hydrogen-high`：中位数 **509,428**（P25 502,280 / P75 511,470 / Max 515,195，压缩比中位数 `0.0459`，n=8）；
    - `claude` 族：未观测到自动骤降样本（最大 $N = 420,799$），继续沿用档案默认值。
  - **TTL 实测**：`gemini` 族在 `900–3600s` 桶的 `retained` 中位数仍为 `0.9892`，直到 `>3600s` 才跌落至 `0`——**实测 TTL ≈ 3600s，远大于默认 300s**；`claude` 族样本不足（`400–900s` 仅 2 样本）。
  - **TTL 后继续概率 $p_c$**：高上下文回合（$N \ge 0.5H$）**0.8182**（`continued=27` / `notContinued=6` / 有效样本 n=33，返回间隔中位数 298.63 分）；全回合无 $N$ 门槛 `0.139`（n=295）。
- **证据**：[s7-summary.md](../spikes/results/s7-summary.md)、[learned-models.draft.json](../spikes/results/learned-models.draft.json)、[behavior.draft.json](../spikes/results/behavior.draft.json)

---

## S8：Windows 下 Hook 冷启动与执行延迟基准

- **问题**：在 Windows 环境下通过 `cmd /c node hooks/...` 同步执行 Hook（含增量尾部读取最大 256KB transcript + 状态读写），其延迟 p50 / p95 是否满足 `< 200ms` 目标？
- **前置条件**：Node v24.22.3，测试目标为本会话或更大体积（>1MB）的 `transcript.jsonl`。
- **步骤**：
  1. 连续冷启动执行最小 Hook 脚本（含尾部 `fs.read` + `JSON.parse` + 原子写状态）100 次。
  2. 统计总耗时、p50、p95、p99。
- **通过标准**：p95 < 200ms。（修订 D12：改为 Hook 内部耗时 p95 < 50ms，端到端以宿主 Node 冷启动为下限）
- **失败回退**：减少模块拆分与启动期动态 `import`，使用单文件打包或按需跳过非关键步骤的 `Stop` 检查。
- **结论**：**按修订后的 G1（D12）通过**：内部耗时 p95 ≤ 12.34ms；端到端受 Windows Node 冷启动约束，作为已知约束记录。连续 100 次冷启动实测：
  - **内部耗时极低**：Hook 脚本本身内部耗时在宿主环境下 P50 `4.58–6.64 ms` / P95 **`7.69–12.34 ms`**（沙箱环境下 P50 `5.67–7.76 ms` / P95 `10.27–15.81 ms`）；
  - **端到端主要来自冷启动派生开销**：宿主空进程 `cmd /c node -e` 基线已达 P50 `372.14 ms` / P95 `464.30 ms`；直接 `node` 真实样本（522KB）P50 `238.95 ms` / P95 `371.32 ms`；`cmd /c node` 真实样本 P50 `274.51 ms` / P95 `468.55 ms`（合成 2.04MB P95 `842.92 ms`）。沙箱内测得端到端 P95 为 `512.92–640.64 ms`（受沙箱进程派生开销抬高）。
  - **建议（待用户确认是否修订 `DESIGN.md` G1）**：将 G1 指标拆分为「Hook 内部耗时 p95 < 50ms」+「端到端以宿主 Node 冷启动为下限」。Phase 1 缓解措施：仅注册 `PreInvocation` 与 `Stop`、入口先以 state 文件与 transcript 的 `mtime/size` 快速门控（不满足直接输出 `{}`）、避免启动期动态 `import`。
- **证据**：[s8-latency-host.md](../spikes/results/s8-latency-host.md)、[s8-latency-sandbox.md](../spikes/results/s8-latency-sandbox.md)

---

## S9：后台任务与子代理运行状态判定规则

- **问题**：在 `mid_task`（轮内 `PreInvocation`，`invocationNum > 0`）触发前，仅靠 `transcript.jsonl` 与 Hook 载荷能否准确判断当前是否仍有运行中的后台命令或子代理？
- **前置条件**：构造或抽取含 `run_command` 后台任务、`invoke_subagent`、`schedule` 的真实 `transcript.jsonl` 样本。
- **步骤**：
  1. 检查 `transcript.jsonl` 中 `tool_calls`、后台任务启动与结束/唤醒步骤的特征字段。
  2. 检查 Hook 载荷中是否存在可用的运行状态字段（或能否与 `Stop` 时的 `fullyIdle` 联合追踪）。
  3. 归纳「绝对安全（无活跃后台任务/子代理）」的判定条件，无法确定时默认保守不触发 `mid_task`。
- **通过标准**：给出明确、无歧义的判定规则与边界用例集。
- **失败回退**：保守策略：只要本轮曾调用过异步/子代理工具且未观测到明确结束标记，就禁止 `mid_task` 中断，等待到 `Stop(fullyIdle=true)` 再压缩。
- **结论**：已通过本会话实测样本与全历史工具频次确立判定规则（模板已脱敏去除 ID）：
  - **后台 `run_command` / `schedule`**：工具结果为 `MODEL|GENERIC|RUNNING`，内容以 `Tool is running as a background task with task id: <cid>/task-<N>` 开头（`schedule` 的 Task Description 为 `Timer: <N>s, Prompt: ...`）；该步骤后续 `status` 保持为 `RUNNING` 不会更新。
  - **完成通知**：`SYSTEM|SYSTEM_MESSAGE` 内容含 `[Message] ... sender=<cid>/task-<N> ...`；`run_command` 的 `content` 为 `Task id "<cid>/task-<N>" finished with result...`，`schedule` 定时器的 `content` 为其 `Prompt`。
  - **子代理**：`invoke_subagent` 结果为 `MODEL|GENERIC|DONE`，内容含 `Created the following subagent:` 与 `conversationId`；回报通知为 `SYSTEM|SYSTEM_MESSAGE` 中 `sender=<子代理cid>`。
  - **服务重启清零**：`[Notice] All your subagents and background tasks have been stopped due to server restart` 表示所有异步工作已清零。
  - **判定规则**：维护「未关闭 `task-id` 集合」与「未回报子代理集合」，任一非空即禁止 `mid_task`。子代理回报后，若后续再次出现发往该子代理的 `send_message` 调用，则重新视为活跃。遇到无法解析的步骤或未知异步工具（如 `run_workflow`、`swarm`）时保守禁止 `mid_task`。
- **证据**：[s9-structure.mjs](../spikes/s9-structure.mjs) 与 [s7-summary.md](../spikes/results/s7-summary.md) 第 6 节全历史工具频次（脱敏样本位于被 gitignore 的 `spikes/output/s9/samples.txt`）

---

## S10：宿主自动压缩相对 `PreInvocation` 的发生时机

- **问题**：宿主自动压缩究竟发生在上一轮结束后、下一轮 `PreInvocation` 之前，还是在 `PreInvocation` 之后构造模型请求时？若发生在 `PreInvocation` 之前，`pre_turn` 将无法抢跑。
- **前置条件**：使用 S7 定位到的接近宿主阈值的会话样本，或在测试会话中将上下文推至接近 $H$。
- **步骤**：
  1. 挂载同时记录 `PreInvocation`（`invocationNum`、`initialNumSteps`、读取 `transcript.jsonl` 尾部最新 $N$）与 `Stop` 的测试 Hook。
  2. 让上下文越过 $H$ 后结束当前回合，再发送一条新的用户消息。
  3. 对比 `PreInvocation` 读到的 $N$、随后实际模型步骤的 $N$，以及宿主自动压缩步骤出现的时间戳与位置。
- **通过标准**：明确给出宿主自动压缩与 `PreInvocation` 的先后时序及实测证据。
- **失败回退 / 影响**：若宿主压缩发生在 `PreInvocation` 之前，则启用 `turn_end` 应急模式（$N \ge 0.95H$）并视情况适当下调 `mid_task` 门槛；若发生在 `PreInvocation` 之后，则 `turn_end` 保持默认关闭。
- **离线证据（S7 历史扫描）**：
  - `gemini-4-neon-high` 的 42 次自动骤降中 **92.86%**（全样本 78%）发生在用户输入之后，典型模式为 `USER_EXPLICIT|USER_INPUT -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT`（或伴随 `SYSTEM_SDK|SYSTEM_MESSAGE`），表明宿主多在**回合开始阶段**触发压缩；
  - `gemini-4-hydrogen-high` 的 8 次自动骤降则全部发生在轮内工具循环中（`userInputBetweenRatio = 0`，模式为 `MODEL|GENERIC ... -> SYSTEM|CHECKPOINT`）；
  - 压缩相对 `PreInvocation` 的先后时序仍需批次 B 实机确认。
- **结论**：**已通过（宿主自动压缩发生在 `PreInvocation` 之后）**：
  - 在 `S10-Auto`（`05c6fc38`，`gemini-4-neon-medium`）推高上下文至 `561,764` 后发送新消息：`06:42:42.610Z` `PreInvocation(invocationNum=0, initialNumSteps=46)` 触发时 `checkpointCount=0`、`lastN=561,764`；放行后宿主才于 `06:42:46Z` 执行 `i=46 SYSTEM|CHECKPOINT`（`n=562,477, crTok=559,497`）并于 `i=47` 将上下文降至 `21,861`。
  - 证实 `pre_turn` 可稳定在宿主自动压缩前抢跑拦截，**`turn_end` 应急模式维持默认关闭（确认 D10）**。
- **证据**：[s2-s3-s4-s10-hooks.md](../spikes/results/s2-s3-s4-s10-hooks.md) 第 4 节、[s7-summary.md](../spikes/results/s7-summary.md)

---

## S11：`idle_edge` 计时热压缩实测与竞态

- **问题**：在 $\text{TTL} - 45\text{s}$ 时发起的压缩请求是否真的命中缓存（`cache_read / N ≈ h`）？桌面端实际空闲 TTL 是否与按模型族学习的 TTL 一致（Claude 默认 300s；Gemini 实测约 3600s）？压缩进行中用户提交新消息时宿主如何处理（排队、拒绝还是打断）？
- **前置条件**：S1、S4 通过。
- **步骤**：
  1. 回合结束后等待 $\text{TTL} - 45\text{s}$（Claude 约 4 分 15 秒；Gemini 可选测约 59 分钟），手动或通过脚本经 CDP 提交 `/compact`，记录压缩步骤的 `cache_read_tokens`。
  2. 另行测试空闲 $\text{TTL} + 30\text{s}$ 后的对照压缩，确认 TTL 过期边界。
  3. 在压缩进行期间向输入框提交一条测试消息，观察宿主行为（排队等待、报错还是中止压缩）。
- **通过标准**：$\text{TTL} - 45\text{s}$ 时刻的压缩缓存命中率 $\ge 0.7$，且并发提交竞态行为明确。
- **失败回退**：若命中率低于 0.7，则将 `triggers.idleEdge` 设为默认关闭；若并发提交竞态存在有害副作用，则增大 `marginSec` 或在压缩期间通过 CDP 输入锁/提示隔离。
- **结论**：**已通过（`TTL > 900s`，满足 D11 `idle_edge` 启用条件，竞态顺序排队）**（测试模型为 UI「Gemini 4 Neon」`gemini-4-neon-medium`；用户指定 `neon-high`，因菜单中仅提供 Medium 档故按同一 `neon` 族处理，D13 按 `gemini` 族生效；另已确认模型选择器**按会话独立保存**）：
  - **竞态结果（`S6-B` / `705349aa`）**：在提交 `/compact` 后 2 秒再提交纯文本 `ping`（单次 `Enter` 即提交），宿主将其**顺序排队**在 `SYSTEM|CHECKPOINT`（`i=15`）之后处理（`i=16 USER_INPUT len=134` → `i=17 PLANNER_RESPONSE n=34,561`，较压缩前 `51,161` 下降 32.4%），支持「`/compact` 后紧接续跑消息」模式；之后因工具权限弹窗等待约 5.5 分钟后自行结束并恢复 `RUN_STATE_IDLE`。
  - **TTL 边界实测（唯一前缀 Round 2）**：先撤回早先跨模型错配点后，Round 1（`138.9s–420.8s`）因共享 4 文档前缀相互续命而作废；Round 2 在首条消息开头注入唯一 `[run-nonce]` 消除跨会话共享后，覆盖 `181.2s / 256.2s / 331.2s / 420.9s / 600.9s / 900.6s` 共 6 个点（`ratio = 1.0164–1.0226`），**直到 `900.6s`（15 分钟）全部为热命中**：`convHit = 0.9158–0.9486`、`h_s = 0.9429–0.9487`，`TTL > 900s`。
  - **策略修订结论（D11 / D13）**：结合 v2.37.0 实测报告（隐式缓存实际失效拐点约 19 分钟）与本轮 900s 全热结果，用户确认采纳方案 A——**D13 将 `gemini` 默认 TTL 设为保守值 `900s`**，**D11 将 `idle_edge` 改为默认关闭（保留为可选配置）**，生产策略回归 `pre_turn` 默认主力（15 分钟内天然热压缩）+ `mid_task` 安全网。**新发现**：Gemini 隐式前缀缓存跨会话共享（新会话首轮即命中约 `19k–21k` 系统前缀），成本模型中的 $h$ 与 $h_s$ 应扣除共享前缀，或接受其为常驻热部分。
- **证据**：[s11-ttl.md](../spikes/results/s11-ttl.md)、[s11-ttl.mjs](../spikes/s11-ttl.mjs)、[s1-s6-cdp.md](../spikes/results/s1-s6-cdp.md) 第 5–6 节

---

## Spike 结论汇总表

| ID | 验证主题 | 结论 | 对设计的影响 |
| :- | :--- | :--- | :--- |
| S1 | CDP 连接与最小化/失焦派发 `/compact` | **已通过**（`DevToolsActivePort` 随机端口、`enter_twice` 两次回车提交、后台/失焦均成功；Electron 不支持窗口最小化） | 主通道可行；D3 拟修订为读 `DevToolsActivePort` 优先；主输入框锁定精确 `INPUT_SEL` |
| S2 | `PreInvocation` `terminate` 与 `user_markdown` | **已通过（改用 `errorMessage + terminate`）**（`metadata.user_markdown` 会导致整条输出被宿主丢弃；`errorMessage + terminate` 在 `inv=0` 与 `inv=1` 均 100% 中止并报 `TERMINAL_CUSTOM_HOOK`） | 冻结 `pre_turn`/`mid_task` Hook 返回契约：必须用 `errorMessage` + `terminate`，禁用 `metadata.user_markdown` |
| S3 | App 端 `/compact <message>` 语义与单行化 | **已通过**（必须用两步 Lexical 芯片序列；自动压缩并续跑回复，原文与 `⏎` 完整保留） | 冻结 CDP `/compact <msg>` 两步芯片输入与 `pre_turn` 对 `/compact`/`DISPATCHING` 放行防循环规则 |
| S4 | 压缩特征、$h_s$ 与 `cache_write` 归属 | **已通过**（`CHECKPOINT` 自带 token；`h_s=0.947–0.995`、`O≈1.25k`、`S≈21.5k`、耗时 ~14s；Claude `cache_write` 计入 `inTok` 无重复计数） | 校准成本模型默认 $O \approx 1,500$、$h_s \approx 0.94$、$S_{base} \approx 21\text{k}$；确认 `N = in + cr` 准确 |
| S5 | Sidecar 环境、共享目录与 `agentapi` 兜底 | **已通过**（免重启热启动；Hook/Sidecar 共享同一 `PLUGIN_DATA`；默认 `agentapi send-message` 保持原模型与热缓存唤醒） | 冻结共享 `PLUGIN_DATA`、无 `--as-user` 兜底唤醒与 `pre_turn` 仅限 `USER_INPUT` 触发防重入规则 |
| S6 | 多窗口/后台会话路由与防误投 | **已通过**（`sidebar_click` 无焦点切入/切回、路由 mismatch 立即 `SAFETY ABORT`） | 冻结精确 `INPUT_SEL` + 双重路由校验 + `GetConversation.runState` 空闲门控 |
| S7 | 历史扫描学习宿主阈值 $H$ | **已通过**（`neon=259k`, `hydrogen=509k`, `TTL≈3600s`, `p_c=0.82`；手动 0 次因 `/compact` 展开存在漏计） | 确立各模型 $H$ 基线与 TTL 按模型族学习原则；`gemini` 离线 `3600s` 后经 S11 与 v2.37.0 ~19m 拐点复核，D13 采纳保守默认 `900s`、`idle_edge` 改为默认关闭 |
| S8 | Windows Hook 延迟基准 | **已通过（D12 修订指标，内部 p95 < 13ms）** | 已采纳：G1 拆分、仅两 Hook、入口快速门控（D12） |
| S9 | 后台任务与子代理状态判定 | **已通过**（已建立 `RUNNING`/`DONE`/`SYSTEM_MESSAGE` 规则） | 冻结 `mid_task` 活跃任务集合与保守兜底门控规则 |
| S10 | 宿主自动压缩相对 `PreInvocation` 的时机 | **已通过**（实测宿主自动 `CHECKPOINT` 发生在 `PreInvocation` 放行之后） | `pre_turn` 可稳定抢跑；`turn_end` 应急模式维持默认关闭（确认 D10） |
| S11 | `idle_edge` 计时热压缩实测与竞态 | **已通过**（`gemini-4-neon` 唯一前缀 900s 内全热 `convHit ≥ 0.9158`、`TTL > 900s`、并发提交排队在 `CHECKPOINT` 后） | 已采纳方案 A：D13 `gemini` 默认 TTL 设为保守 `900s`，D11 `idle_edge` 改为默认关闭可选，`pre_turn` 回归默认主力；成本模型需处理 ~20k 跨会话共享系统前缀 |
