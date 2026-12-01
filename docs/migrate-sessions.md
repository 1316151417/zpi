# 迁移旧版 zpi 会话

桌面、coding-agent、Agent SDK 的默认会话库是 `~/.zpi/cli/db/db.sqlite`。桌面任务索引是 `~/.zpi/v2/tasks-index.sqlite`。SDK 或 coding-agent 显式指定独立的会话目录时，数据库位于该目录下的 `db/db.sqlite`。

桌面新版启动时按任务目录导入原会话，包含归档任务。SDK 和 coding-agent 打开旧会话时也会导入。批量切换已安装的桌面配置可在退出该配置对应的旧应用后执行。

```sh
npm run migrate:sessions
```

命令同时扫描默认的 agent 和 SDK 存档，按父子关系导入 SDK 的子会话，处理桌面当前活动的存储代。macOS 的开发版 Preview 可与正式版一起迁移。

```sh
npm run migrate:sessions -- \
  --desktop-data "$HOME/Library/Application Support/ZPI" \
  --desktop-data "$HOME/Library/Application Support/ZPI Preview"
```

`--product-root` 可指定独立的产品根目录，`--session-dir` 可重复指定需要导入目标库的旧版 agent/SDK 存档目录。桌面只接管目录中已登记的任务；历次备份、已删除任务留下的旧文件和其他应用的日志继续保留在原处。

每个源文件与其导入回执在一个事务内提交。命令保留 JSONL，遇到损坏的会话时报告源路径，并继续处理独立的会话。中断后重新运行同一命令即可。首次批量切换前会备份原桌面任务目录数据库，输出中的 `catalogBackups` 列出备份位置。升级后用新版打开已经切换的配置目录。

桌面复制会话路径以及 `SessionManager.getSessionFile()` 返回 `sqlite:file:///…/db.sqlite#会话ID`。把完整定位符交给 `SessionManager.open()` 可恢复指定会话。工具和 shell 可从 `ZPI_SESSION_FILE` 取得物理数据库路径，从 `ZPI_SESSION_LOCATOR` 取得会话定位符。

SDK 的会话列表使用共享库中的更新时间。单会话没有独立文件，因此本地列表省略可选字段 `fileSize`。
