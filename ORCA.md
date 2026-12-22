# MultiAgent for Orca · v0.1

在 Orca 左侧选择已有提交的本机 Git 工作树，打开右侧 **MultiAgent**，确认顶部的项目和分支。输入任务后先看推荐成员和原因，按 **⌘ Enter** 或点击发送。每次发送都会打开一个新的原生会话。继续追问、授权或取消，请使用中间的原生聊天。

| 输入方式 | 行为 |
| --- | --- |
| 自动选择 | 在 Orca 检测到的成员中，批量改写和脚手架优先 DSH，界面与文案优先 Antigravity，排错和常规开发优先 Codex。发送前可改选。 |
| 下拉选择，或写 `@codex`、`@antigravity`、`@dsh` | 保留原文。点名冲突、多名成员或指定成员未安装时停止发送。 |
| 回执 | 显示任务、会话和请求 ID。已回复表示 Orca 确认该轮结束，代码还需要测试和审查。 |
| 查看改动 | 在 Orca 打开当前工作树所有未提交的变化，可能包含其他人或其他会话的修改。 |

侧栏仅在能核对单轮会话时预览回复。切换工作区会分别暂存输入草稿，重载面板时草稿会消失。安装检测无法证明已经登录或仍有额度。v0.1 每次派给一人，不读取余额，也不自动做多人交接、验收或提交。

## 安装和外观

使用已启动的 [Orca 1.4.318](https://github.com/stablyai/orca/releases/tag/v1.4.318) 和配套 CLI。在当前仓库根目录执行。已安装的版本请使用下方更新命令。

```sh
orca status
orca plugin system on
orca plugin install ./orca-theme
orca plugin inspect ./orca-plugin
orca plugin install ./orca-plugin
```

最后一步首次安装时会返回审批指纹。核对源码、路径和权限后，按 Orca 输出的命令带上 `--approve` 和本次指纹。使用 `orca plugin open local.multiagent --panel dispatch` 打开面板。在 **设置 → 外观** 将浅色和深色主题分别设为 **Graphite Light** 和 **Graphite Dark**，模式可保留为“系统”。主题和面板可分别停用。

Graphite 是纯数据主题。[插件](orca-plugin/orca-plugin.json) 声明工作区读取和自身存储权限，使用有当前用户系统权限的 Node.js Worker，通过 [Orca CLI](https://orca.dev/docs/cli/reference) 调用本机原生会话。DSH 由 [Orca 原生聊天](https://orca.dev/docs/agents/native-chat) 启动。无需运行独立控制台、4310 服务或 dsh-bridge。各成员使用 Orca 中的账号和权限，发送任务前请核对工作树和访问范围。

## 状态与故障处理

- [分诊规则](orca-plugin/policy.ts) 同时用于预览和派工。发送前 [Worker](orca-plugin/worker.mjs) 复核工作树、分支、实例与成员，确认原生会话已打开才发送。面板不会向退回的终端输入命令。
- 每个工作树只保留最近一次插件任务的元数据。运行时阻止同一路径上的第二次插件派工，其他原生会话仍可改文件。正文保存在 Orca 中，插件不会把提示词或回复写进自己的持久化记录。
- 刷新会重新读取当前工作树和安装列表。重载后可通过已有请求 ID 继续等待。若显示“待核对”，先在原生会话确认是否发出或仍在执行。任务停止后才可手动解除占用。解除占用不会取消会话，也不会自动重发。
- 需要核查时，使用 `orca agent wait <请求ID> --timeout 5 --json` 和 `orca agent read orca_session_id:<会话ID> --limit 40 --json`。

## 源码验证和更新

Node.js 24 可直接运行测试。Orca CLI 生成本地类型文件，TypeScript 检查覆盖侧栏与策略。HTML 面板还需在桌面端检查输入、回执和差异视图。

```sh
npm test
orca plugin types ./orca-plugin
npm exec --yes --package=typescript@5.9.3 -- tsc -p orca-plugin
orca plugin check ./orca-plugin
orca plugin check ./orca-theme
```

本地安装复制当前文件。检查源码后使用 `orca plugin update local.multiagent` 或 `orca plugin update local.multiagent-graphite` 同步对应目录。切回内置主题后可分别使用 `orca plugin disable local.multiagent` 和 `orca plugin disable local.multiagent-graphite` 停用。
