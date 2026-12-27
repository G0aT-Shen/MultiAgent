# MultiAgent for Orca · v0.1 → v0.2 交接

## 从第一版分支开始

在 Orca 中打开本机仓库 `~/Documents/MultiAgent`，选择 `codex/orca-multiagent` 的现有工作树，或以该分支为基线新建第二版工作树，然后创建 Codex 原生聊天。第一版源码和本文已一起纳入 Git。旧基线 `99e1a57` 不含插件，`orca-demo` 只是演示仓库。

```sh
pwd
git status -sb --untracked-files=all
git rev-parse --short HEAD
ls orca-plugin orca-theme tests
node -v
npm test
orca status --json
orca plugin list --json
```

使用 Node 24，交接时 9 项测试全部通过。若缺文件，先核对工作树路径和分支。原工作树内的 `bubble-sort.js` 是用户已有文件，不属于插件。新工作树中的源码不会自动同步到 Orca 的本地安装版，更新前请核对安装来源目录。未经用户要求，不自动提交、合并或推送。

## 第一版已交付

- 桌面版 Orca 1.4.318，插件 local.multiagent 和独立主题 local.multiagent-graphite 均为 0.1.0 本地安装版。Graphite 双主题跟随系统，沿用原生聊天和差异视图。保持官方升级路径，不改应用包。
- [操作与更新](ORCA.md)。只从右侧 MultiAgent 入口派工。普通聊天照常工作。无需启动 server.js 或旧控制台。**DSH 始终由 Orca 原生启动，不接入 dsh-bridge**。保留旧项目供参考。
- [界面](orca-plugin/panel.ts) 与 panel.html、panel.css 负责预览、点名、草稿、回执、查看改动。[策略](orca-plugin/policy.ts) 同时供界面和 Worker 使用。首版按规则与已安装成员选一人，不掌握实际登录或额度。
- [执行器](orca-plugin/worker.mjs) 通过 [CLI 适配器](orca-plugin/cli.mjs) 调用本机 Orca。先 launch 空白结构化 chat，核实目标工作树及实例、分支，再 send 一次，保存会话和请求 ID，wait 超时只重复查询。单轮预览来自 read。状态“已回复”仅表示该轮结束。每个工作树目前只存最近一项任务，锁不约束手动会话。
- 首轮走开发版 submit，自动选择 DSH 实现 mergeSlots。原测试由 1/6 到 6/6。人工发现稀疏数组异常类型错误，第二轮在安装版侧栏用 @dsh 和 ⌘ Enter 派工。独立复测 6/6 和两项额外断言通过。只有 slots.mjs 变化。两轮均为 DSH，Codex 和 Antigravity 在插件中只验证过安装检测。
- 本机资料目录为 `~/.codex/visualizations/2026/12/22/01a29ca7-dd0c-78f0-a86d-6fb52d7c4f1e`。Orca-v0.1.md 保存请求 ID 和复测命令，Graphite-Light.png、Graphite-Dark.png 为实拍，MultiAgent-Orca.md 是早期方案，以当前源码和实测为准。MultiAgent-v0.1-source.zip 为提交前的本机快照，交接说明以 Git 版本为准。

## 第二版建议范围

保留自动单人和 @ 点名的现有行为，在侧栏增加显式“协作”入口。先打通 DSH 开发 → Codex 独立只读验收，再把 Antigravity 的范围规划接到前面。余量调度、跨工作树并行和全局界面重排留待后续。以下是开发建议，尚未实现。

1. **先验证接口。** 阅读 [现有测试](tests/orca.test.mjs)、当前版本的 orca agent launch/send/wait/read 帮助及 orca skills get orca-plugin-authoring。确认 Codex 原生会话能否强制只读、能否读取未提交差异、能否拿到可关联的完整结果。提示词或 Plan 模式不能证明只读。若无法强制只读，先停在人工验收，评估独立只读执行器。不要把当前 550 字预览当验收数据。
2. **提取状态转换。** 可参考 pipeline.js、store.js 的分工和返工规则，避免导入会启动旧服务或桥接的模块。把纯状态转换与 Orca 调用分开。建议流程为规划 → 开发 → 验收 → 通过、返工或挂起。按任务、工作树实例、分支、轮次、角色、会话、请求和快照关联记录，兼容 v0.1 存储。整个流程持有同一工作树的派工权，内部步骤不能再次申请同一把锁。
3. **交接和验收。** 规划只给目标、允许修改的相对路径和验收清单。开发交付实际变更及测试证据。开始前记录已有修改，区分暂存、未暂存和未跟踪文件，保护用户改动。验收前后核对快照。仅接受当前轮次可核验的 PASS 或 FAIL，缺证据、截断、越界改动或快照漂移一律挂起。只给下一位必要上下文，不转发完整聊天或密钥。
4. **返工和恢复。** 首次开发加最多两轮返工。第三次仍失败时展示剩余问题并交给用户。传输失败不计质量失败。先持久化发送意图，收到回执再记请求 ID。重启后查原请求，状态不明时禁止重发。手动解除占用不会取消原生会话。避免插件和 Orca 编排器同时重试。
5. **界面与交付。** 延续当前侧栏和主题，显示当前角色、阶段、轮次、证据和挂起原因。先跑模拟测试，再用独立本机 Git 仓库做真实联调。安装版不会因修改源码自动更新，按 ORCA.md 验证、更新并核对运行版本，记录真实请求与测试结果。

| 必测场景 | 验收标准 |
| --- | --- |
| 单人、点名、双击、切分支 | 现有测试保留，目标无误且只发送一次 |
| 开发后通过 | 验收者看得到未提交修改，测试可复跑，验收前后文件一致 |
| 先失败后通过、连续失败 | 按问题返工，最多三次开发，超限挂起 |
| 丢回执、重启、取消、旧轮次迟到 | 不重复写入，不误推进，不覆盖用户改动 |
| 成员不可用、权限未确认、证据缺失 | 明确指出阻塞原因，保留接管入口 |

## 技能和新会话

优先读取本机 `~/.codex/AGENTS.md` 和 `~/.codex/skills/software-engineering/SKILL.md`。可显式提及 $software-engineering、$orca-cli。若技能没自动加载，直接读取对应 SKILL.md。用 `orca skills installed --json` 看本机发现结果，`orca skills list --json` 看 Orca 自带指南。发现技能不保证新会话拥有对应工具、账号、连接器或历史对话。

**接手提示词**

> 先读仓库根目录 ORCA-HANDOFF.md、ORCA.md 和本机软件工程技能。确认现有工作树和 v0.1 的 9 项测试后，按交接文档推进 v0.2。先验证只读验收能力和失败恢复，再实现显式协作、接入规划并用隔离仓库联调。保留单人模式和 Graphite，DSH 只走 Orca 原生。报告实测、模拟和仍未验证的部分，不自动提交或推送。

## v0.2 已交付与真实联调记录

### 接口核验结论

- `orca agent launch` 原生会话没有只读沙箱参数，提示词或 Plan 模式不能证明只读。
- 实测 `codex exec -s read-only` 在系统沙箱层拒绝写入：`touch` 被拦截且未生成文件；该进程可读取工作树未提交差异、执行单测并输出结构化 JSON。
- `orca agent read --limit 100 --json` 配合同一会话的 `agent wait`（`done` / `own` / `success`）可读取完整回复；需要区分历史条目被省略（`limited`）与单条回复截断（`shortened`），后者不能作为验收数据。

### 核心模块

- `orca-plugin` 版本为 `0.2.1`，权限为 `workspace:read`、`storage:own`，已对齐本机 Orca CLI `1.4.320` 与 `codex-cli 0.180.0-alpha.5.1`。
- `policy.ts`：统一成员点名识别（仅拦截 `@codex`、`@dsh`、`@antigravity`、`@all`、`@所有人`，支持连续点名与中文标点档位，放行 `@types/pkg`、`@media`、`@param`、`@codex()` 装饰器、包作用域与邮箱），提供 `canAdjudicate` 与 `routeDecision`。
- `collab.mjs`：单遍迭代式显式栈 $O(n)$ JSON 提取（防递归/嵌套数组平方退化与深比较栈溢出），拒绝数组包装、重复键与原始需求复制/嵌入；`validateTestCommand` 保留空参数、禁止 `$` / `{}` / URL / 越界路径 / 写入标志并对 `npm`/`pnpm`/`yarn` 脚本名及测试路径实施白名单；13 字段结构化 `REVIEW_SCHEMA`（`testCommand`、`testStatus`、`testExitCode`、`passedCount`、`failedCount`、`cancelledCount`、`testEvidence` 等），严格校验命令左右边界、证据计数一致性、环境/沙箱受阻立即挂起、全部 `changedFiles` 覆盖且拒绝目录项；硬编码 3 轮自动返工 + 1 轮用户裁决定向返工（第 4 轮封顶）。
- `snapshot.mjs`：基于 `GIT_OPTIONAL_LOCKS=0`、`git symbolic-ref HEAD` 与 `git ls-files --stage/-v` 的双遍一致性快照；绑定 `head` 与 `headRef`（拦截同提交切分支），Pass 2 `witness` 覆盖 `mode`、多级悬空符号链接 `escapesWorktree` 与跳转链；拦截 `git add`、`git add -N`、索引权限变更、`assume-unchanged`/`skip-worktree` 与树外符号链接，保护基线已有暂存、未暂存与未跟踪用户文件。
- `cli.mjs`、`worker.mjs`：`--text=` 规避 Orca CLI 参数重解析，`codex exec` 采用 `SIGTERM`→`SIGKILL` 硬截止超时并补齐本机 `PATH`；进程级 `coord` 跨实例共享写锁、写序号、`reconciling`、`activeNativeWaits`、`jobCheckouts` 与 `inFlightInspects`；发送前按 `load → snapshotter（交叉核验 headRef）→ checkTarget → 同步失效检查` 收紧窗口；`release` 强制绑定整数 `rev` 且仅允许 `uncertain`/`suspended`；恢复与裁决前完整校验持久化 `collab`、`plan` 与发送上下文一致性，`uncertain()` 安全归一化损坏记录；`AbortSignal` 在写入前零落盘、写入中重试补偿恢复先前记录。
- `panel.html`、`panel.css`、`panel.ts`：Graphite 双主题下缓存并合并工作区切换期 `updated` 事件，按 `rev` 防旧 `inspect` 回退；加载与切换期禁用输入防草稿污染；解除占用绑定 `rev`；`#collab-stage` 严格按 `released → uncertain → suspended → active → done` 优先级展示，消除冗余提示文案。

### 真实联调与隔离靶场验证

1. **既有真实三智能体联调**（`/Users/hanyangshen/orca/workspaces/orca-demo/v02-e2e-lab`，实例 `7da73b87-503a-47fd-b2dd-2db7461ab978`，分支 `G0aT-Shen/v02-e2e-lab` @ `7eaff33`，任务 ID `8fcefad0-ac3f-44ec-b784-107437f0e5a8`）：
   - 规划（Antigravity）：`orca_session_id:938396ea-495c-4e49-a4a3-54203371837c`，`requestId: b331b4f2-aaf4-4f1b-9a90-58a555684632`，规划前后快照一致。
   - 第 1 轮开发（DSH）→ 第 1 轮只读验收（Codex `FAIL`，`28b44be1` 前后快照一致）→ 第 2 轮返工（DSH）→ 第 2 轮只读验收（Codex `PASS`，`e6918ee2` 前后快照一致，用户未跟踪文件 `user-local-note.txt` 未变）。
2. **本轮加固后隔离真 Git 靶场实测**（`/tmp/multiagent-v02-e2e-*`，真实 `git init`/索引/未暂存/未跟踪用户文件 + 真实 `createDispatcher` + 真实 `captureSnapshot` + 真实 `runCodexReadOnlyReview` 子进程与 13 字段 Schema 校验 + 真实 `node --test tests/clamp.test.mjs`，产物已自动清理）：
   - **链路 A（规划 → 缺陷开发 → FAIL → 返工 → PASS）**：第 1 轮 `FAIL`（3/4），第 2 轮 `PASS`（4/4），任务 `done`；基线暂存 `notes/staged.txt`、`git diff --cached`、未暂存 `src/user-wip.js`、未跟踪 `bubble-sort.js` 与 `HEAD` 前后 SHA-256 全部一致。
   - **链路 B（越界/暂存/触碰基线未暂存）**：`outside.js`、`git add src/clamp.js`、`src/user-wip.js` 均在验收前自动挂起（`reviewCalls: 0`）。
   - **链路 C（3 轮 FAIL → 裁决第 4 轮 PASS）**：第 3 轮进入 `rework_limit`，`adjudicate` 执行第 4 轮定向返工后验收 `PASS`（`round: 4, maxRounds: 4, adjudicated: true`），裁决原文未落盘，基线用户文件零改动。

### 验证门禁、多轮对抗审查与边界说明

- **自动化门禁（全部退出码 0）**：`npm test` **50/50 通过**；`orca plugin types ./orca-plugin`、`tsc -p orca-plugin`（TS 5.9.3）、`orca plugin validate ./orca-plugin`、`orca plugin check ./orca-plugin`、`orca plugin check ./orca-theme`、`git diff --check` 全部通过。
- **独立只读对抗式审查**：使用本机 `codex exec -s read-only --model gpt-6.3-astra --effort high` 连续执行 6 轮审查（第 1～5 轮完整收敛：9H/18M → 6H/8M → 5H/9M → 6H/8M → 6H/7M；第 6 轮完成 24 组探针后于 `14:27 PST` 触发 Codex ChatGPT 账号额度上限 `try again at 4:50 PM`，已提取全部 24 组探针中暴露的 11 处剩余边界全部修复并固化为第 50 项回归测试）。
- **实测项 vs 模拟/受限项**：
  - 实测项：真实 Git 仓库/索引/分支引用/多级符号链接快照守卫；真实 `runCodexReadOnlyReview` 子进程参数、Schema 落盘清理与 `node --test` 执行；50 项单测与 7 项 CLI/TS 门禁；6 轮真实只读 Codex 审查探针。
  - 模拟/受限项：本机 Orca 桌面端 `runtime.state: "not_running"` 且为保留 v0.1 现场未覆盖全局 `0.1.0` 插件，故本轮隔离靶场中 Orca 原生会话调用由内存 mock 模拟；因 Codex 账号于 `14:27 PST` 触达额度上限，隔离靶场验收子进程通过 `CODEX_BIN` 运行真实只读检查脚本（执行真实 `git status` + `node --test` + 校验 13 字段 Schema）替代在线 LLM 推理，第 6 轮最终零缺陷复审摘要待账号额度恢复（`16:50 PST` 后）可补跑一次确认。
- 未执行 `git commit` / `merge` / `push`，主工作树 `/Users/hanyangshen/Documents/MultiAgent` 与 `bubble-sort.js` 保持原样。

## v0.3.0 演进交付与验证记录

- **基线状态**：`v0.2.1` 已提交至 `v02-collab`（`f45c345`）、合并至主工作树 `codex/orca-multiagent`（`5a929e4`，`bubble-sort.js` 未触碰），并已在运行中的 Orca `1.4.320` 将全局 `local.multiagent` 更新至 `0.2.1`（`status: running`，沿用既有授权）。
- **权限边界**：`orca-plugin.json` 升级至 `0.3.0`，维持 `workspace:read` + `storage:own` 不变，升级无需重新授权审批。
- **新增模块**：
  - `orca-plugin/worktree.mjs`：隔离子工作树创建（带 `--repo id:<repoId>` 与 `--parent-worktree`）、2～4 分片并行合并、父工作树冲突拒绝、原子回滚与多符号链接二遍链式逃逸复检。
  - `orca-plugin/accounts.mjs`：额度错误识别、`orca account list/select` 自动切号（剥离 `--environment local`，识别顶层 `activeAccountIdsByRuntime.host` 并跳过 `needsSignIn`）、本地白名单无 shell 测试执行器（剥离 `NODE_TEST_CONTEXT`、尾部 16 KiB 缓冲、支持 Node/Cargo/Go/Pytest/Unittest 计数且拦截零测试假 PASS）与 Antigravity 降级验收结果强校验。
  - `orca-plugin/browser.mjs`：`localhost`/`127.0.0.1`/`[::1]` 显式端口白名单、强制 `pageId` 隔离、`location.href` 重定向 SSRF 拦截、6 KiB 无障碍树摘要与 `finally` 标签页回收。
  - `orca-plugin/memory.mjs`：上下文预算常量（指纹 `1.5 KiB`、增量返工 `2 KiB`、换新会话 `4 KiB`、会话阈值 `40` 条 / `12 KiB`、分片 `2.5 KiB`、UI 摘要 `6 KiB`）、仅 `PASS` 落盘的项目指纹缓存、12 条脱敏历史环与 Markdown 审计导出。
- **编排与界面**：`worker.mjs` 接入同会话增量返工与超限自动换新会话、并行分片开发、降级验收授权（`authorizeFallback`，禁止 Antigravity 自开发自验收）、子树应用/清理（`applyWorktree` / `discardWorktree`）、审计导出（`exportAudit`）与 5 秒轮询/状态栏提醒；`panel.html`/`panel.css`/`panel.ts` 保持 Graphite 极简风格并按 `revision` 与 `rev` 防跨工作区状态覆盖。
- **验证与审查（全程使用 Antigravity 自身额度，未调用 `codex` / `dsh`）**：
  - 两轮独立只读 `research` 子代理对抗式审查：第一轮发现并修复 8 高危 / 4 中危；第二轮发现并修复 3 高危 / 5 中危（含 Orca `account` / `worktree create` 真实参数契约与多符号链接批量逃逸），全部固化为 `tests/v03.test.mjs` 回归用例。
  - 7 项自动化门禁全通过（`npm test` 58/58 绿灯、`orca plugin types`、`tsc -p orca-plugin`、`orca plugin validate`、`orca plugin check` 双插件、`git diff --check`）。
  - `/tmp/multiagent-v03-e2e-*` 真实 Git + 真实 `git worktree` + 真实 `node --test` 端到端联调通过（2 分片并行合并 → 第 1 轮真单测 FAIL → 第 2 轮返工 PASS → 应用至含暂存/未暂存/未跟踪用户文件的父工作树且 SHA-256 100% 不变 → 清理全部子工作树与临时目录）。
