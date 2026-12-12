# SQLite 会话存储对照

参考源码为 ZCode `a4b4445141eb7d3b3e99eada9292775383bfc44e`。表中 ZCode 的 CLI 路径相对 `apps/zcode-cli/packages/`，zpi 路径相对 `packages/`。

运行 `node scripts/verify-session-storage-parity.mjs /path/to/ZCode`。脚本从检出的 TypeScript 源码启动真实 ZCode AgentRuntime 和 zpi AgentSession，模型返回本地固定响应，工具实际执行。两个产品在各自的进程写入，重启后都发送下一条消息。脚本输出临时目录，其中保留 SQLite 数据库、逐项断言的结果及 `comparison.json`。测试中的 fork 为 ZCode stable fork 和 zpi 默认本地 SDK fork。

| 核对项 | ZCode 源码 | zpi 源码 | 实测结果 |
| --- | --- | --- | --- |
| CLI 数据库 | `adapters/src/storage/session-store/{paths,migrations,migration-runner}.ts` | `coding-agent/src/core/{sqlite-transcript,session-sqlite/database,session-sqlite/migrations}.ts` | **保留对象的 DDL 一致**。7 张表、8 个业务索引、7 个自动主键索引、2 个 sequence 触发器，按显式名称清单逐字比较 `sqlite_schema.sql`；zpi 使用 2 条独立迁移。默认产品路径分别为 `~/.zcode/cli/db/db.sqlite` 和 `~/.zpi/cli/db/db.sqlite`。 |
| 锁等待、升级与备份 | `adapters/src/storage/session-store/{migration-runner,migrations}.ts`，仓库根 `packages/shared/src/sqlite-migrations/backup.ts` | `coding-agent/src/core/session-sqlite/{database,migrations,backup}.ts` | 独立写进程持锁 250 ms，两边等待释放后均完成升级；WAL、外键开启、busy timeout 5000 ms 一致。置空两条 sequence 后升级，message、part 逐行恢复且均生成这两张表的备份。 |
| 桌面任务索引 | 仓库根 `packages/services/src/{paths,session/taskIndexRepo}.ts`、`session/tasksDatabase` | `desktop/src/main/{task-index-store,task-index-schema,state-store}.ts` | 两侧实际写入任务投影。任务索引位于各自产品的 `v2/tasks-index.sqlite`，4 张本地任务、项目和 host 表以及 6 个索引的 DDL 一致。`hosts` 行相等；同一输入下 `tasks` 36 列中 `meta_json` 的 traceId 产品前缀不同。 |
| 创建、普通对话、关闭续聊 | `core/src/runtime/methods/{turn,message-persistence,resume}.ts`，`adapters/src/storage/session-store/repositories/{sessions,messages}.ts` | `coding-agent/src/core/{session-manager,agent-session,session-sqlite/entries,session-sqlite/messages}.ts` | 主会话各 53 条用户输入、54 条 assistant response，用户正文顺序一致。模型第一次收到请求时，独立连接在两侧均读到 assistant + 第 0 个 step-start。普通回复 part 顺序均为 step-start、text、step-finish。在普通字符串输入的第一条 part 写前 SIGKILL，ZCode 留下一条无 part 的消息。zpi 从 0.4.8 开始将字符串与唯一的 part 放在同一事务内，重开后无残留。另按 0.4.7 的写入顺序中断，zpi 同样留下一条无 part 的消息，恢复时丢弃该未发布的空壳。两侧新进程均成功续聊。 |
| 工具调用及结果 | `core/src/runtime/methods/{tool-part-persistence,tool-result-settlement,turn-tools}.ts` | `coding-agent/src/core/{agent-session,session-sqlite/messages}.ts` | 在 echo 正在执行时，两侧的独立读连接均只见 step-start 和 running tool。执行完成后均读到 step-start、tool、step-finish；tool 的名字、调用 ID、输入对象、completed 状态、结果文本一致。 |
| 长历史分页 | `bootstrap/src/zcode-protocol-v4/{transcript-hydration,conversation-topic-publisher}.ts` | `agent-sdk/src/sessions.ts`，桌面 `desktop/src/main/{history-index,session-host}.ts` | 每页 9 行，完整翻页取回相同的 48 个编号输入。ZCode V4 对 UI 投影行使用向前游标，17 页；zpi SDK 按公开消息 offset，12 页。两种 API 的页边界不同。 |
| 压缩后续聊 | `core/src/runtime/methods/{compact,compact-persistence,resume}.ts` | `coding-agent/src/core/{agent-session,compaction,session-manager,session-sqlite/messages}.ts` | 摘要请求期间，两侧已提交 timeline_event 下的 timeline 与 compaction。成功后 compact_summary 下均为 text、compaction。独立进程打开已有库，下一次实际模型请求都含指定摘要。摘要模板分别采用两个产品的上下文协议。 |
| 排队输入 | `core/src/runtime/methods/{steering,message-persistence}.ts`、`adapters/src/storage/session-store/repositories/session-inputs.ts` | `coding-agent/src/core/{agent-session,sqlite-transcript}.ts` | 在模型请求未返回时提交输入，两侧均观察到 admitted；消费后只有一条 promoted 记录，admitted/promoted sequence 均为 0，promoted_message_id 指向本会话用户消息。 |
| Agent 子代理 | `core/src/runtime/methods/subagent.ts`、`core/src/subagent/runner.ts` | `agent-sdk/src/{query,sessions}.ts` | 两边的真实 Agent 工具各启动一个前台子代理。两侧子会话的 parent_id、subagent_child 类型、用户正文及回复三个 part 的顺序和内容一致。重启后两边均可按各自父会话的子代理标识读回，子会话 message 和 part 的所有列均保持原样。ZCode 额外记录模型切换 timeline 和 3 条系统提醒，zpi 写入 2 条系统提醒；两侧用户消息分别位于 sequence 1 和 2。 |
| fork 与进程中断 | `core/src/runtime/methods/session-fork.ts`，`adapters/src/storage/session-store/sqlite-session-store.ts` | `agent-sdk/src/sessions.ts`、`coding-agent/src/core/{session-manager,sqlite-transcript}.ts` | 两侧均写同库的 fork 子会话、父 ID、子会话自己的消息与工具 ID。两侧的生成标题均为 `parity hello(2)`。正常 fork 完成后再尝试 fork，在第一条 child INSERT 后对写进程发 SIGKILL；重开后主要表计数未变，完整性和外键检查通过。 |
| 旧 zpi 会话 | ZCode 无 zpi JSONL 输入格式 | `coding-agent/src/core/legacy-sessions.ts`，fixture 为 `coding-agent/test/fixtures/legacy-parity.jsonl` | 由旧 zpi `d4308bc41e21d1dcefdf5e9e0ac0aa5f06ada211` 的 SessionManager 实际生成。导入首条 part 后 SIGKILL，重开无半条 session 或成功回执；重试后 header 和 10 条原记录逐字段相等。再次导入数据库行和源文件字节均未变化。 |
| 批量迁移命令 | ZCode 无 zpi 存档格式 | `scripts/migrate-sessions.ts`、`desktop/test/migrate-sessions-cli.test.ts` | 在临时 HOME 连续运行三次。首次报告 1 个损坏文件，仍导入 3 个 v1（含 SDK 父子）及 1 个桌面 v2；桌面任务改指同库会话，SDK 子会话保留父 ID 与 agentId。修复后仅补入 1 个会话，再次运行全部 7 张表逐行无变化，所有源文件保留。切换前备份的桌面目录库仍指向旧 JSONL；后两次运行没有新增备份，原备份字节不变。 |

## 会话库中的记录

`session` 单列保存会话 ID、父 ID、类型、目录、标题、来源及时间。`message` 和 `part` 各有独立主键，把归属、时间和 sequence 放在列中，角色、模型、文本和工具状态等类型相关字段放在 `data` JSON 中。`message.session_id`、`part.message_id` 有级联删除外键；与 ZCode 相同，`session.parent_id` 和 `part.session_id` 是普通列。工具结果更新原 tool part，稳定 fork 将整段复制放在一个事务内。

`session_entry` 按会话和类型保存恢复事实。`session_input` 的 payload 为 JSON，入队顺序、消费顺序、状态及目标消息 ID 单独成列。`local_setting` 存旧文件导入回执，`schema_migration` 存本产品迁移 ID、校验和、版本和应用时间。

## 产品适配与验证边界

- CLI 保留 `session`、`message`、`part`、`session_entry`、`session_input`、`local_setting` 和 `schema_migration`。参考库另有 154 个对象，包括任务目标、工作流、用量、权限历史、删除协调及其专属索引和触发器，均已省略。脚本把逐个省略的对象名写入 `comparison.json`。桌面索引同样省略自定义任务分组、自动化、错峰任务、远程项目、任务彻底删除和命令协调表。
- zpi 使用 `zpi/header` 和 `zpi/transcript/*` 的 session_entry 保存公开条目身份、parentId、顺序和恢复信息。消息与工具正文分布在 message/part。ZCode 的 V4 fork 带命令 ID；zpi SDK 的 fork API 没有可重放的命令 ID，省略其 command_fact。桌面 fork 与 side chat 带 operationId，保留父会话的命令回执。`desktop/test/history-worker.test.ts` 在 worker 重启后重复提交同一命令，两种操作都返回首次创建的子会话和相同的消息 ID。zpi 也省略无消费方的 execution_state。SDK 的自定义存储仍按原协议回调；本地默认库与 coding-agent 共用。SDK 子代理保留其公开 agentId，落盘关联父会话。子代理的工具调用 ID 与 SDK 对外的 agentId 分别保留。两侧原生测试还分别覆盖后台子代理压缩恢复（`bootstrap/tests/compact-restore-wire.e2e.test.ts`）和子代理随父会话 fork、删除与恢复（`agent-sdk/test/query.test.ts`）。
- ZCode 启动迁移异步等待锁并支持进度通知。zpi 保留同步的 SessionManager 打开 API，锁冲突时按退避间隔同步等待。对照测试用另一个进程持锁验证了释放后的结果。
- 桌面启动和批量迁移共用父会话优先的导入顺序。三代旧 fork 实测得到 `Saved title`、`Saved title(2)`、`Saved title(3)`，均继承父会话的提示词快照。源文件损坏和循环引用各有独立的恢复用例，见 `desktop/test/migrate-sessions-cli.test.ts`。
- 桌面的草稿、设置和恢复状态由 zpi 的 `state.sqlite` 保存；`history.sqlite` 保存可重建的分页和搜索缓存。两者与 CLI 会话库、桌面任务索引分工。模型轨迹与会话恢复分开；ZCode 的 `adapters/src/model/runner-debug.ts` 单独写 `model-io-<session>.jsonl`。
- 同一对话在两边生成不同的系统提醒。基线中 ZCode 主会话有 8 条 system_reminder、5 条 todo_reminder；zpi 有 2 条 system_reminder。总行数与完整 JSON 各有差异，表内“一致”只适用于列出的实测字段及阶段。
