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
