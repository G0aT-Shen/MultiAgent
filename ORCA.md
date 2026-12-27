# MultiAgent for Orca · v0.2.1

在 Orca 左侧选择已有提交的本机 Git 工作树，打开右侧 **MultiAgent**，确认顶部的项目和分支。输入任务后按 **⌘ Enter** 或点击发送。继续追问、授权或取消，使用中间的原生聊天。

## 单人模式

| 输入方式 | 行为 |
| --- | --- |
| 自动选择 | 日常开发、测试和文档优先 DSH，规划和界面设计优先 Antigravity，代码审查、排错和架构设计优先 Codex。发送前可改选。 |
| 下拉选择，或写 `@codex`、`@antigravity`、`@dsh` | 保留原文。点名冲突、多名成员或指定成员未安装时停止发送。 |
| Codex 档位 | 默认 `medium`，复杂故障和架构设计用 `high`，疑难问题和关键决策用 `xhigh`。开头写 `@codex medium`、`@codex high` 或 `@codex xhigh` 可覆盖关键词判断。 |
| 回执 | 显示任务、会话和请求 ID。已回复表示 Orca 确认该轮结束。 |
| 查看改动 | 在 Orca 打开当前工作树全部未提交改动（含手动或其他会话的修改）。 |

侧栏仅在能核对单轮会话时预览回复。切换工作区或分支会分别暂存输入草稿，重载面板后清空。每次派给一人，不读取账号登录态与余额。

## 协作模式

底部切换至 **协作** 后固定按 `Antigravity（范围规划）→ DSH（Orca 原生会话开发）→ Codex（codex exec -s read-only 独立只读沙箱验收）` 推进。协作模式仅拦截成员点名（`@codex`、`@dsh`、`@antigravity`、`@all`、`@所有人`），放行 `@types/pkg`、`@media`、`@param`、装饰器、包作用域与邮箱；缺少任一成员时停止发送。

每次独立派工、规划、开发和返工均新开会话。每轮验收都使用临时只读进程，固定 `--model gpt-6.3-astra --effort medium`，参数仅作用于本次进程，不写入全局配置。直接在原生聊天追问沿用该聊天的上下文和设置。

- 规划输出目标、`allowedPaths`、验收清单和单条工作树内 `testCommand`（通过工具、参数、脚本名称与测试路径白名单限制为单条测试命令，拒绝管道、重定向、命令串联、环境变量展开、URL、越界路径与常见写入型标志；只读验收由 `codex exec -s read-only` 沙箱强制隔离写入，开发阶段由开发后 Git 快照守卫拦截工作树内越界或暂存副作用，工作树外部路径写入不在 Git 快照追踪范围内），规划前后工作树快照必须一致。
- 开发只允许修改 `allowedPaths` 内基线干净的文件；快照保护覆盖 Git 分支引用（`HEAD` 与符号引用）、跟踪文件、索引状态（含文件模式与 `git add -N`）及未忽略的未跟踪文件（不含 `.gitignore` 忽略项与空目录）；禁止 `git add` 新增暂存、修改已有暂存、创建指向工作树外部的多级或单级符号链接、提交、重置或切换分支。
- 验收由独立 Codex 只读进程读取未提交差异并复跑 `testCommand`，只接受结构化 JSON（校验命令一致、`testStatus`、`testExitCode`、通过/失败/取消计数、文件级 `checkedFiles` 覆盖全部改动文件且摘要与证据无矛盾或受阻信号；`FAIL` 若因环境/权限/沙箱受阻则立即挂起，不消耗返工轮次），验收前后快照必须一致。
- 首次开发加最多 2 轮自动返工（共 3 轮）。每轮返工沿用原规划范围与验收标准，仅追加当前轮次、上一轮 `findings`（及挂起裁决时的用户裁决意见），不转发历史聊天或验收私有摘要。
- 第 3 轮仍 `FAIL` 挂起后，若挂起期间工作树无手动改动，可在底部独立裁决输入框提交裁决意见执行 **1 轮定向返工 + 只读验收**（第 4 轮硬熔断封顶），或通过 **查看改动** 与 **解除占用** 人工接管收口。
- 越界改动、擅自暂存、触碰基线已有用户修改、快照漂移、证据缺失或回执未明时自动挂起或锁定，禁止自动重发，解除占用不会取消原生会话。

## 状态与恢复边界

每个工作树只保留最近一次插件任务的元数据。插件运行在 Orca 托管的单 Worker 进程内，同一工作树同一时间只允许一个插件任务推进，跨实例共享进程内写锁、恢复串行化状态、写序号与单调版本号；解除占用强制绑定任务版本并仅允许已进入待核对或挂起态的任务。发送前依次复核存储所有权、快照分支摘要（并与 Orca 工作树分支交叉核验）及工作树目标；由于 Orca CLI 的会话发送接口不支持原子携带分支与文件快照前置条件，从最后一次预检异步返回到 CLI 实际投递完成之间的外部终端并发切分支或改文件无法由插件原子阻断。Orca `storage.set` 无事务回滚接口：写入发起前收到取消信号保证零落盘，写入进行中收到取消信号则立即中止派工并重试补偿恢复先前记录（版本号保持单调递增）。运行中的任务切换分支后转入持久化待核对并重试落盘（若持久化存储持续不可用且 Worker 进程在重试成功前崩溃，未落盘的内存失效标记无法跨进程保留），其他原生会话仍可改文件。发送前先持久化 `pendingIntent` 与提示词哈希，收到回执后再记录请求 ID；重启后仅续查结构完整、轮次上限合法且具合法提示词哈希的原请求，状态不明或等待超时均转入待核对并禁止重发。插件不直接保存原始输入字段（`prompt` / `decision`），并拒绝规划器直接复制或嵌入原始需求文本；仅持久化结构化规划、验收结果及最多 550 字的步骤摘要，重启恢复时会按协作上下文上限（100 条）从已核验的原生会话回读输入用于内存脱敏（若原原生会话已删除则无法回读脱敏，请勿在提示词中粘贴密钥或凭据）；完整对话保存在 Orca 中，只读验收临时文件写入系统临时目录并自动清理。

刷新会重新读取当前工作树和安装列表。显示“待核对”时，先在原生会话确认执行状态，任务停止后再解除占用。排查命令：

```sh
orca agent wait <请求ID> --timeout 5 --json
orca agent read orca_session_id:<会话ID> --limit 100 --json
```

## 安装和外观

使用已启动的 [Orca 1.4.320](https://github.com/stablyai/orca/releases/tag/v1.4.320) 和配套 CLI（`/Applications/Orca.app/Contents/Resources/bin/orca`，已软链至 `~/.local/bin/orca`）。只读验收默认解析 `CODEX_BIN` 或本机 ChatGPT.app 内置 Codex CLI（`codex-cli 0.180.0-alpha.5.1`）。在 `v02-collab` 仓库根目录执行：

```sh
/Applications/Orca.app/Contents/Resources/bin/orca status
/Applications/Orca.app/Contents/Resources/bin/orca plugin system on
/Applications/Orca.app/Contents/Resources/bin/orca plugin install ./orca-theme
/Applications/Orca.app/Contents/Resources/bin/orca plugin inspect ./orca-plugin
/Applications/Orca.app/Contents/Resources/bin/orca plugin install ./orca-plugin
```

首次安装返回审批指纹，核对源码、路径和权限后按提示带上 `--approve <指纹>` 确认。使用 `orca plugin open local.multiagent --panel dispatch` 打开面板。在 **设置 → 外观** 将浅色和深色主题分别设为 **Graphite Light** 和 **Graphite Dark**。

Graphite 为纯数据主题。[插件](orca-plugin/orca-plugin.json) 版本为 `0.2.1`，权限为 `workspace:read` 和 `storage:own`，由 Node.js Worker 通过 [Orca CLI](https://orca.dev/docs/cli/reference) 调用本机原生会话。DSH 走 [Orca 原生聊天](https://orca.dev/docs/agents/native-chat)，验收走 `codex exec -s read-only`，不启动旧 4310 服务，不接 `dsh-bridge`。

原目录 `/Users/hanyangshen/Documents/MultiAgent` 保留 v0.1，全局已安装版 `local.multiagent` 指向该目录的 `0.1.0`。确认合并到主工作树后再执行更新：

```sh
/Applications/Orca.app/Contents/Resources/bin/orca plugin update local.multiagent
```

## 源码验证

Node.js 24 可直接运行单测，Orca CLI 生成本地类型并校验清单：

```sh
npm test
/Applications/Orca.app/Contents/Resources/bin/orca plugin types ./orca-plugin
npm exec --yes --package=typescript@5.9.3 -- tsc -p orca-plugin
/Applications/Orca.app/Contents/Resources/bin/orca plugin validate ./orca-plugin
/Applications/Orca.app/Contents/Resources/bin/orca plugin check ./orca-plugin
/Applications/Orca.app/Contents/Resources/bin/orca plugin check ./orca-theme
git diff --check
```

停用命令：`orca plugin disable local.multiagent`、`orca plugin disable local.multiagent-graphite`。
