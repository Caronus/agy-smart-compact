# S7 历史 Transcript 离线扫描汇总

- 扫描目录数：831（含 transcript 文件：824，总步骤：35922，JSON 解析跳过行数：0）
- 会话分类：顶层显式会话 344，疑似子代理/非显式会话 480
- 骤降事件：总计 50（手动 `/compact` 0，自动/未标记 50）

## 1. 按模型宿主阈值与体量统计（仅自动骤降）

| 模型 | 族 | 规划步数 | N P99 | N Max | 自动骤降数 | nPre P25 | nPre 中位数 (H) | nPre P75 | nPre Max | 压缩比中位数 | 期间含用户输入比例 |
| :--- | :- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `claude-opus-5-5-high` | claude | 41 | 417577 | 420799 | 0 | - | - | - | - | - | - |
| `gemini-3.5-flash-lite` | gemini | 2 | 8672 | 8674 | 0 | - | - | - | - | - | - |
| `gemini-3.8-flash-high` | gemini | 82 | 59960 | 61088 | 0 | - | - | - | - | - | - |
| `gemini-3.8-flash-medium` | gemini | 1 | 14347 | 14347 | 0 | - | - | - | - | - | - |
| `gemini-4-argon-high` | gemini | 81 | 409472 | 410278 | 0 | - | - | - | - | - | - |
| `gemini-4-hydrogen-high` | gemini | 1879 | 469573 | 515195 | 8 | 502280 | 509428 | 511470 | 515195 | 0.0459 | 0 |
| `gemini-4-hydrogen-medium` | gemini | 36 | 80242 | 80542 | 0 | - | - | - | - | - | - |
| `gemini-4-hydrogen-tiered-high` | gemini | 48 | 32609 | 33240 | 0 | - | - | - | - | - | - |
| `gemini-4-neon-high` | gemini | 9367 | 451003 | 511373 | 42 | 198564 | 258585 | 355269 | 511373 | 0.1081 | 0.9286 |
| `gemini-4-neon-medium` | gemini | 91 | 257890 | 258753 | 0 | - | - | - | - | - | - |

## 2. 按模型族 TTL 缓存留存率分桶

### claude（估计 TTL：未观测到 <0.5 跌落 秒）

| 间隔桶 (秒) | 样本数 | retained 中位数 |
| :--- | ---: | ---: |
| 0-60 | 27 | 0.9967 |
| 60-240 | 6 | 0.9988 |
| 240-270 | 0 | - |
| 270-300 | 1 | 1 |
| 300-330 | 0 | - |
| 330-400 | 0 | - |
| 400-900 | 2 | 0.5 |
| 900-3600 | 0 | - |
| >3600 | 0 | - |

### gemini（估计 TTL：3600 秒）

| 间隔桶 (秒) | 样本数 | retained 中位数 |
| :--- | ---: | ---: |
| 0-60 | 8634 | 0.9933 |
| 60-240 | 1279 | 1 |
| 240-270 | 97 | 1 |
| 270-300 | 71 | 1 |
| 300-330 | 44 | 1 |
| 330-400 | 89 | 1 |
| 400-900 | 124 | 0.9905 |
| 900-3600 | 45 | 0.9892 |
| >3600 | 46 | 0 |

## 3. TTL 后继续概率 $p_c$ 统计

| 统计口径 | continued | notContinued | earlyReturn (<TTL-45s) | censored | 有效样本 | $p_c$ | continued 间隔中位数 (分) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 高上下文 ($N \ge 0.5H$) | 27 | 6 | 144 | 3 | 33 | 0.8182 | 298.63 |
| 全回合（无 $N$ 门槛） | 41 | 254 | 360 | 89 | 295 | 0.139 | 298.63 |

## 4. S4 / S10 离线证据（自动骤降事件）

- 期间存在 `USER_EXPLICIT` 输入比例：0.78
- 骤降后首步 `cr_cur / N_cur` 中位数：0
- `SYSTEM_MESSAGE` 关键词命中次数：CONTEXT_SUMMARY=0, checkpoint=0, summar=0, compact=10

| 骤降间步骤模式 (`source\|type`) | 次数 |
| :--- | ---: |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT` | 6 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM|SYSTEM_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT` | 4 |
| `MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> SYSTEM|CHECKPOINT` | 3 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM_SDK|SYSTEM_MESSAGE` | 3 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|EPHEMERAL_MESSAGE -> SYSTEM_SDK|EPHEMERAL_MESSAGE` | 3 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM_SDK|SYSTEM_MESSAGE` | 2 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM|SYSTEM_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT` | 2 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT` | 2 |
| `MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> SYSTEM|CHECKPOINT` | 2 |
| `MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> SYSTEM|CHECKPOINT` | 2 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|EPHEMERAL_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|EPHEMERAL_MESSAGE -> SYSTEM_SDK|EPHEMERAL_MESSAGE` | 2 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM|SYSTEM_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|EPHEMERAL_MESSAGE -> SYSTEM_SDK|EPHEMERAL_MESSAGE -> SYSTEM|SYSTEM_MESSAGE` | 2 |
| `MODEL|GENERIC -> MODEL|GENERIC -> SYSTEM|CHECKPOINT` | 2 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT` | 1 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM|SYSTEM_MESSAGE -> SYSTEM|SYSTEM_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT` | 1 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM|SYSTEM_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE` | 1 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM|SYSTEM_MESSAGE` | 1 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM|SYSTEM_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM_SDK|SYSTEM_MESSAGE` | 1 |
| `USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM|CHECKPOINT -> USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE -> SYSTEM_SDK|SYSTEM_MESSAGE -> USER_EXPLICIT|USER_INPUT -> SYSTEM_SDK|SYSTEM_MESSAGE` | 1 |
| `MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> MODEL|GENERIC -> SYSTEM|CHECKPOINT` | 1 |

## 5. 全历史 `source|type` 组合分布

| `source\|type` | 计数 |
| :--- | ---: |
| `MODEL|GENERIC` | 18980 |
| `MODEL|PLANNER_RESPONSE` | 11657 |
| `SYSTEM|SYSTEM_MESSAGE` | 2031 |
| `SYSTEM_SDK|SYSTEM_MESSAGE` | 1998 |
| `USER_EXPLICIT|USER_INPUT` | 791 |
| `SYSTEM_SDK|EPHEMERAL_MESSAGE` | 302 |
| `SYSTEM|ERROR_MESSAGE` | 109 |
| `SYSTEM|CHECKPOINT` | 54 |

## 6. 全历史工具调用频次（S9 辅助）

| 工具名 | 次数 |
| :--- | ---: |
| `read_file` | 7893 |
| `run_command` | 2061 |
| `mcp_agy-dart_fast_run_checks` | 1249 |
| `write_file` | 1110 |
| `update_focus` | 733 |
| `mcp_agy-dart_fast_batch_search` | 728 |
| `send_message` | 713 |
| `edit_file` | 605 |
| `update_steps` | 513 |
| `finish` | 476 |
| `invoke_subagent` | 433 |
| `call_mcp_tool` | 383 |
| `mcp_agy-dart_fast_apply_edits` | 349 |
| `mcp_agy-dart_fast_read_slices` | 333 |
| `search_web` | 283 |
| `read_board` | 224 |
| `manage_subagents` | 168 |
| `swarm_wait` | 155 |
| `mcp_deja_deja` | 145 |
| `post_message` | 143 |
| `swarm` | 138 |
| `manage_task` | 79 |
| `define_subagent` | 33 |
| `run_workflow` | 25 |
| `exit_plan_mode` | 10 |
| `ask_question` | 6 |
| `search_marketplace` | 4 |
| `enter_plan_mode` | 1 |
| `schedule` | 1 |

## 7. 首条 `USER_INPUT` 来源分布

- `(none)`: 480
- `USER_EXPLICIT`: 344
