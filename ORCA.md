# MultiAgent for Orca · v0.3.0

在 Orca 左侧选择已有提交的本机 Git 工作树，打开右侧 **MultiAgent**，确认顶部的项目和分支。输入任务后按 **⌘ Enter** 或点击发送。继续追问、授权或取消，使用中间的原生聊天。

## 单人模式

| 输入方式 | 行为 |
| --- | --- |
| 自动选择 | 日常开发、测试和文档优先 DSH，规划和界面设计优先 Antigravity，代码审查、排错和架构设计优先 Codex。发送前可改选。 |
| 下拉选择，或写 `@codex`、`@antigravity`、`@dsh` | 保留原文。点名冲突、多名成员或指定成员未安装时停止发送。 |
| Codex 档位 | 默认 `medium`，复杂故障和架构设计用 `high`，疑难问题和关键决策用 `xhigh`。开头写 `@codex medium`、`@codex high` 或 `@codex xhigh` 可覆盖关键词判断。 |
| 回执与导出 | 回执显示任务、会话和请求 ID；**导出** 通过 Orca `files.saveAs` 保存 Markdown 审计报告。 |
| 查看改动 | 打开当前工作树（或未应用的隔离子工作树）的未提交改动。 |

侧栏仅在能核对单轮会话时预览回复。切换工作区或分支会分别暂存输入草稿，重载面板后清空。每次派给一人。

## 协作模式

底部切换至 **协作** 后默认按 `Antigravity（范围规划）→ DSH（Orca 原生会话开发）→ Codex（codex exec -s read-only 独立只读沙箱验收）` 推进。协作模式仅拦截成员点名（`@codex`、`@dsh`、`@antigravity`、`@all`、`@所有人`），放行 `@types/pkg`、`@media`、`@param`、装饰器、包作用域与邮箱。

### v0.3.0 协作增强与上下文预算

- **隔离子工作树与并行分片（`隔离子树`）**：通过 `orca worktree create --repo id:<repoId> --parent-worktree ... --setup skip` 在干净子工作树执行，不受父工作树未提交文件或 200 KiB 基线存储上限阻塞。若规划输出 2～4 个 `allowedPaths` 互不重叠的 `shards`，第 1 轮并行在独立分片子工作树开发，经快照校验后合并至主子工作树统一验收并自动清理分片子树。验收 `PASS` 后通过 **应用改动** 回写父工作树（遇同路径未提交修改自动拒绝，写盘失败自动回滚，双遍复检链式符号链接防逃逸），或 **清理子树** 放弃临时改动。
- **额度感知自动切号与降级验收**：捕获 `usage limit` / `429` 额度错误时通过 `orca account list` / `select`（自动排除当前活跃号与未登录号）切至备用账号重试。若 Codex 全部账号不可用且工作树无漂移，挂起为 `verifier_unavailable`；用户可在面板一键授权 **改用 Antigravity 降级验收**（先本机无 shell 运行白名单 `testCommand` 并核验快照零改动，再由 Antigravity 只读审查并强制受本地真实测试结果约束，且禁止 Antigravity 自开发自验收；界面与导出报告显式标注 `降级(非沙箱)`）。
- **两阶段快速通道（`快速通道`）**：跳过规划阶段，直接 `开发 → 验收`。允许路径与测试命令可手动填写，或自动预填自仓库已验证的项目指纹。
- **同会话增量返工与上下文预算治理**：面板默认开启同会话返工，第 2～4 轮仅发送 `<= 2 KiB` 的增量 `findings` 与 `planDigest`，避免开发者反复重读代码；当会话条目 `> 40`、累计输入 `> 12 KiB` 或 Orca 返回 `limited` 时自动换新会话并压缩上下文（`<= 4 KiB`）；分片提示词控制在 `<= 2.5 KiB`，项目指纹 `<= 1.5 KiB`，UI 快照 `<= 6 KiB`。原生等待采用 5 秒轮询并结合 `workspace.list({ includeStatus: true })` 探测权限阻塞，状态栏使用 `bell`/`check`/`warning` 图标与配色实时提示。
- **本机 UI 预览核验（`UI 预览`）**：仅放行 `localhost` / `127.0.0.1` / `[::1]` 显式端口的 HTTP(S) 地址，后台打开工作树标签页采集 `--compact --depth 5` 无障碍树与运行态探针并校验跳转后 `location.href`（拦截重定向 SSRF，结束后强制关闭标签页）。检测到前端错误遮罩或页面异常时硬拦截 `PASS`。
- **项目指纹、历史环与通过后收口**：仅在 `PASS` 后缓存仓库级 `testCommand` 与 `allowedPaths` 指纹；每工作树维护最多 12 条（`<= 20 KiB`）脱敏任务历史（不含 `baseline` 与原始输入）；支持 **导出** Markdown 审计报告与 `PASS` 后一键 **拟定提交**（预填单人模式输入框，不自动提交或推送）。

### 既有安全边界（延续自 v0.2.1）

- 规划输出目标、`allowedPaths`、验收清单与单条白名单 `testCommand`（禁止管道、重定向、命令串联、`--passWithNoTests`、环境变量展开与越界路径），规划前后快照一致，拒绝直接复制原始需求。
- 原位模式保护基线已有暂存、未暂存与未跟踪用户文件，拦截 `git add`、`git add -N`、索引权限变更、树外符号链接、提交、重置或切分支。
- 验收要求 13 字段结构化 `REVIEW_SCHEMA` 与真实计数一致，零测试运行一律拦截为 `blocked`；第 3 轮仍 `FAIL` 挂起后支持 1 轮用户裁决定向返工（第 4 轮硬熔断）。

## 状态与恢复边界

每个工作树保留最近一次任务元数据、仓库指纹（`fp.*`）与 12 条历史环（`hist.*`）。进程内共享写锁、写序号、`reconciling`、引用计数 `activeNativeWaits`、`jobCheckouts` 与 `inFlightInspects`；解除占用强制绑定整数 `rev` 且仅允许 `uncertain` / `suspended`；发送前先落盘 `pendingIntent` 与 `promptHash`，未明发送或重启后非确认态均转入 `uncertain` 禁止自动重发。

排查命令：

```sh
orca agent wait <请求ID> --timeout 5 --json
orca agent read orca_session_id:<会话ID> --limit 100 --json
```

## 安装和外观

适配 [Orca 1.4.320](https://github.com/stablyai/orca/releases/tag/v1.4.320)（`/Applications/Orca.app/Contents/Resources/bin/orca`）。[插件](orca-plugin/orca-plugin.json) 版本为 `0.3.0`，权限保持 `workspace:read` 与 `storage:own` 不变（同源升级无需重新审批）。DSH 始终走 Orca 原生聊天，不启动旧 4310 服务，不接 `dsh-bridge`。

```sh
/Applications/Orca.app/Contents/Resources/bin/orca plugin update local.multiagent
/Applications/Orca.app/Contents/Resources/bin/orca plugin list --json
```

## 源码验证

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
