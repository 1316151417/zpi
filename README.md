# ZPI

ZPI 是一个在本机项目里工作的桌面 AI 助手。选好目录，直接说要做什么：它可以读取文件、精确编辑、写入文件和执行命令。你可以在同一个任务里看命令输出、审查文件差异，不必先切换模式。联网搜索、子智能体和记忆按需开启。

[官网](http://zjyo.cn/zpi/) · [浏览器交互演示](http://zjyo.cn/zpi/demo.html?app=zpi&autoplay=1) · [桌面使用手册](http://zjyo.cn/zpi/manuals/zpi/index.html) · [Agent SDK 手册](http://zjyo.cn/zpi/manuals/zpi-agent-sdk/index.html)

## 启动桌面版

需要 **Node.js 24.x**。桌面版主要在 Apple Silicon Mac 上验证，不支持 Windows。无需克隆仓库，在终端运行：

```sh
npx @zpi-dev/desktop
```

1. 打开 **设置 → 模型**，登录 ChatGPT，或配置自己的模型提供商（如 DeepSeek）和 API Key。
2. 点击 **添加项目**，选择一个熟悉的目录，新建任务并选好模型。
3. 发一个只读请求试试，例如：「读一下这个项目的 package.json，告诉我怎么跑测试，不要改文件。」在执行记录里可以看到它实际读了什么。

桌面工具以当前系统用户的权限运行，项目目录不是安全沙箱。初次尝试编辑或执行命令时，建议使用不含密钥的练习项目。

### 助理

助理默认关闭。在 **设置 → 助理** 选择可用的默认模型，打开 **启用助理** 后即可从侧栏进入。关闭后保留记录，期间的定时任务不会补跑。助理对话、新任务以及之后创建或更新的定时任务使用这个模型，不影响普通任务。若尚无可用模型，点击 **去配置模型** 添加或启用模型。任务在本机执行和保存，模型请求会发送给所选提供商。

可以让助理「把 /path/to/repo 添加为 ZPI 项目」，默认使用目录名，已有文件保持不变。也可以在侧栏的 **项目 → 添加项目** 中选择或新建目录。独立任务各有工作目录，无需先创建项目。

可以直接提问，也可以让助理在指定项目或独立目录里执行任务。例如「在 ZPI 项目中检查今天的改动」或「每周五下午五点汇总本周改动」。助理会在对话里汇报结果。点击汇报标题可查看对应会话，点击对话顶部的 **助理** 可查看任务和定时任务、回答任务提问或暂停计划。

助理只能查看和管理自己创建的任务和定时任务，它们在助理中单独展示。对 **已完成** 的任务可以继续追问。让助理结束任务后，你仍可在 **已结束的任务** 里查看历史，助理无法再读取或继续它。定时任务每次触发都会新建会话，遵循下方的本地调度规则。

### 定时任务

在侧栏的 **自动化** 中点击 **创建定时任务**，选择项目、执行时间和模型，填写任务指令。每次触发都会在指定项目里新建会话。也可以从创建按钮右侧的菜单选择 **去会话中创建**，用自然语言描述计划，后续执行会沿用该会话。打开任务的 **历史** 页签可以查看结果并跳转到对应会话。

定时任务沿用普通会话的工具权限，运行时不能创建、修改或删除定时任务，可以暂停自身。

任务按电脑本地时间调度。ZPI 需要保持运行，电脑需要处于唤醒状态。开启 **设置 → 常规 → 运行会话时保持电脑唤醒** 后，ZPI 运行期间会阻止系统因空闲而休眠，仍可手动休眠。错过 5 分钟及以上的执行会记为已跳过，重复计划会继续等待下一次。

## 在自己的应用中使用 Agent SDK

如果只想给 Node.js 应用接入智能体，不需要安装桌面版。`@zpi-dev/agent-sdk` 提供 TypeScript 接口，可以流式读取回复和工具调用事件，也可以注册自己的业务函数。SDK 需要 Node.js 24.x，支持 Windows。

```sh
npm install @zpi-dev/agent-sdk
```

[订单查询示例](examples/agent-sdk.ts) 展示了如何用 `defineTool` 注册一个函数，让 `query` 调用它并返回结果。在本仓库安装依赖并设置 `DEEPSEEK_API_KEY` 后，可用 `npm run example:sdk` 运行；它会发起真实模型请求。

## 从源码开发

在仓库根目录安装依赖并启动桌面开发窗口：

```sh
npm ci
npm run dev
```

本分支的 `npm run dev` 启动 **ZPI Assistant** 开发窗口，可与正式版同时运行。macOS 下的试用数据保存在 `~/Library/Application Support/ZPI Assistant/`，包括独立的设置、会话库、任务索引、定时任务、默认工作目录和工作树。重启开发服务会保留数据，试用窗口忽略外部的 `ZPI_DATA_DIR`。首次使用请在设置中确认模型。若两个版本打开同一项目，仍会读写同一份项目文件。

| 命令 | 用途 |
| --- | --- |
| `npm run check` | 运行 TypeScript 和 Biome 检查 |
| `npm run test:unit` | 运行单元测试 |
| `npm run build` | 构建桌面应用 |
| `npm run build:sdk` | 构建 Agent SDK |
| `npm run migrate:sessions` | 批量迁移旧版 JSONL 会话，参见[迁移说明](docs/migrate-sessions.md) |

桌面应用源码在 [packages/desktop](packages/desktop/)，助理工具和提示词在 [packages/assistant](packages/assistant/)，SDK 源码在 [packages/agent-sdk](packages/agent-sdk/)。官网上的 **ZPI Quick Chat** 是用 `Option + Space` 唤起的 macOS 浮窗，在[独立仓库](https://github.com/1316151417/zpi-quick-chat)维护，不随本仓库的桌面应用启动。
