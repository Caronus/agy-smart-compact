# Phase 0 批次 B 实机验证运行手册（Runbook）

> 本文档覆盖需要用户配合重启应用、临时挂载测试插件或启用 Sidecar 的实机验证项：**S1、S2、S3、S4（实机）、S5、S6、S10（实机）、S11**。
> 为确保不影响日常工作与当前主会话，以下操作拆分为 **3 个独立验证阶段**，每一步均需用户显式确认后再执行。

---

## 安全铁律

1. **强制 `cid` 白名单隔离**：任何可能返回 `terminationBehavior: "terminate"` 的测试 Hook（S2 / S10）**必须**检查输入 `conversationId === TEST_CID`，对非测试会话（包括本主控会话）一律立即返回 `{}`，否则会意外中止 agent 自身的执行循环。
2. **专用测试会话**：所有实际发送 `/compact` 的验证（S1、S3、S4、S6、S11）必须在专门新建的非重要测试会话中执行，严禁在生产会话或本主控会话触发。
3. **测试后必还原**：每个阶段结束时立即清理测试快捷方式、测试插件目录或 `config.json` 临时配置。

---

## 会话 1：CDP 通路、多会话路由与临界热压缩（S1 / S6 / S11）

### 前置条件
- 已准备好一个专门用于测试的对话（测试会话 A）以及另一个对照会话（会话 B）。

### 步骤与分工

| 步骤 | 用户需要做什么 | Agent 会做什么 | 风险与回滚 |
| :--- | :--- | :--- | :--- |
| 1. 生成测试快捷方式 | 确认允许生成临时测试快捷方式 | 运行临时脚本生成桌面/开始菜单快捷方式 `Antigravity (Spike S1).lnk`，仅带参数 `--remote-debugging-port=9333` | 仅新增 `.lnk` 文件，不改宿主程序与原有快捷方式；可随时 `--remove` 删除 |
| 2. 重启应用 | **完全退出**当前所有 Antigravity 进程，双击新快捷方式重启；重启后回到本会话发送「继续」 | 待命（Electron 单实例机制会忽略未退出时的调试参数，故必须完全退出重启） | 本会话历史会持久化保留；若调试端口仍未开启，检查任务管理器残留进程 |
| 3. 只读探针与 S1 | 保持测试会话 A 在后台，或按提示最小化/失焦窗口 | 以 `BypassSandbox: true` 请求 `http://127.0.0.1:9333/json/list`，定位 `page` 目标、输入框 DOM 与提交事件；在最小化且失焦状态下向测试会话 A 提交 `/compact` 并核查骤降 | 只连接 `127.0.0.1:9333`；调试端口开启期间同机进程可访问，验证完立即退出并移除快捷方式 |
| 4. 多会话校验（S6） | 同时打开会话 A 与会话 B（停留在 B 视图） | 通过 CDP 读取当前前端路由与 DOM 会话 ID，验证防误投校验及后台切入能力 | 严格校验 `currentCid === targetCid` 才执行写入，避免误投到会话 B |
| 5. 临界热压缩（S11） | 等待测试会话 A 空闲 4 分 15 秒及 5 分 30 秒对照组，并配合一次压缩中提交消息测试 | 记录两次压缩步骤的 `cache_read_tokens`、确认实际 TTL 边界与并发提交时的宿主队列行为 | 仅作用于测试会话 A |
| 6. 清理 | 使用原快捷方式重启 Antigravity（可选） | 运行 `--remove` 删除测试快捷方式 | 恢复零调试端口日常运行状态 |

---

## 会话 2：Hook 拦截、语义与实机压缩特征（S2 / S10 / S3 / S4 实机）

### 前置条件
- 用户同意临时向 `~/.gemini/config/plugins/` 写入一个最小只读/白名单测试插件 `agy-spike-probe`；
- 已指定专用测试会话的 `TEST_CID`。

### 步骤与分工

| 步骤 | 用户需要做什么 | Agent 会做什么 | 风险与回滚 |
| :--- | :--- | :--- | :--- |
| 1. 安装白名单探针插件 | 确认允许写入 `~/.gemini/config/plugins/agy-spike-probe/`（并传入 `TEST_CID`） | 写入含 `PreInvocation` 与 `Stop` 的最小测试插件；脚本首行校验 `conversationId === TEST_CID`，其余会话固定输出 `{}` | 其他所有会话不受任何影响；测试结束立即删除整个插件目录 |
| 2. 验证 `terminate`（S2） | 在测试会话发送两条测试消息（分别触发 `invocationNum === 0` 与工具调用后 `invocationNum > 0`） | 测试三种返回组合：`user_markdown` + `terminate`、附带 `errorMessage` + `terminate`、工具后 `terminate`，记录 `Stop` 的 `terminationReason` 与 UI 状态 | 若测试会话卡住，移除插件即可恢复 |
| 3. 验证 `/compact <msg>`（S3） | 在测试会话手动发送单行 `/compact ...` 及含换行符测试用例 | 观察压缩后是否立即继续回答 `<msg>`，核对 `transcript.jsonl` 中 `<msg>` 原文是否保留及单行化效果 | 仅影响测试会话 |
| 4. 采集实机 $h_s$ 与时序（S4 / S10） | 在 ≥50k 上下文的测试会话手动 `/compact` 并逼近宿主阈值 $H$ | 读取测试会话 `transcript.jsonl` 新增步骤，计算实测 $h_s$、$S/N$、耗时、`cache_write` 归属及宿主自动压缩相对 `PreInvocation` 的先后顺序 | 数据仅提取数值记录到 `docs/SPIKES.md` |
| 5. 卸载探针 | 无 | 彻底删除 `~/.gemini/config/plugins/agy-spike-probe/` | 恢复干净的插件目录 |

---

## 会话 3：Sidecar 环境与 `agentapi` 兜底续跑（S5）

### 前置条件
- 用户同意临时在 `~/.gemini/config/config.json` 中启用一个最小测试 Sidecar，并备份原 `config.json`。

### 步骤与分工

| 步骤 | 用户需要做什么 | Agent 会做什么 | 风险与回滚 |
| :--- | :--- | :--- | :--- |
| 1. 启用测试 Sidecar | 确认允许备份 `~/.gemini/config/config.json` 并临时注册 `agy-spike-probe/sidecar` | 备份 `config.json` 后写入最小 Sidecar（仅记录环境键名、共享路径读写测试、以及按指令触发一次 `agentapi send-message`） | 备份原 `config.json` 到临时位置，完成后精确还原 |
| 2. 路径与唤醒验证（S5） | 配合在测试会话触发一次 S2 暂停后，允许 Sidecar 发送普通文本唤醒 | 核对 Hook 与 Sidecar 各自拿到的 `PLUGIN_DATA` / `ANTIGRAVITY_EXECUTABLE_DATA_DIR`；验证 `agentapi send-message <TEST_CID> "继续执行"` 能否唤醒暂停会话 | 若唤醒无效，仅影响测试会话 |
| 3. 恢复配置 | 无 | 用备份还原 `~/.gemini/config/config.json` 并删除临时测试目录 | 恢复原状，确认无残留后台进程 |
