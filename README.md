# MultiAgent Console

使用 Orca 时，请看 [MultiAgent 侧栏和 Graphite 主题](ORCA.md)。Orca 插件 v0.1 支持自动选人和单人直达，DSH 使用 Orca 原生会话。下文介绍独立 Web 控制台。

本地多智能体协作控制台，编排 **Antigravity**、**DSH** 与 **Codex** 三个本地 Agent。核心架构为「零 Token 分诊、默认单挑、按需协同、最小增量交接、2 轮返工硬熔断」，避免简单任务串行过三道手带来的沟通税与额度浪费。

## 架构概览

```mermaid
flowchart LR
    U["用户输入"] --> R{"路由判定"}
    R -->|"状态查询"| S["本地状态回报"]
    R -->|"任务运行中"| SUP["直达当前负责人"]
    R -->|"单人 @Agent"| D["Direct 单挑直达"]
    R -->|"常规任务 / 单人群"| T["零 Token 本地分诊（长板 + 实时余量）"]
    T --> D
    R -->|"勾选协作 / 跨模块 / 多文件"| P1["Antigravity：极简范围与验收清单"]
    P1 -->|"4 要素最小交接"| P2["DSH：开发与自测"]
    P2 -->|"增量 Git diff"| P3["Codex：只读验收"]
    P3 -->|"PASS"| DONE["交付收口"]
    P3 -->|"FAIL 且返工 <= 2 轮"| P2
    P3 -->|"第 2 轮仍 FAIL"| HALT["熔断挂起：列分歧交用户拍板"]
```

## 核心机制

### 1. 分诊路由与余量整单分流

`POST /api/chats/:id/run` 按固定优先级处理请求：**状态查询 → 运行中补充 → 单人 `@Agent` 直达 → 挂起任务续跑 → 零 Token 本地分诊**。

- **Direct 单挑（默认）**：单文件修改、UI/文案调整、简单排错、只读问答整单交给单个 Agent 一次完成，零交接损耗。单人群始终走 Direct。
- **Pipeline 协同（按需）**：仅在勾选「多 Agent 协作」、提及多名成员，或非只读任务命中多文件/跨模块/并发/状态机风险时触发，默认流程为 `Antigravity → DSH → Codex`。
- **长板 + 余量平摊**：

| 任务类型 | 首选顺序 |
|---|---|
| 审美 / UI / 样式 / 文案 / 文档 | `Antigravity → Codex → DSH` |
| 排错 / 调试 / 代码审查 / 算法分析 | `Codex → Antigravity → DSH` |
| 批量改写 / 批量替换 / 脚手架 | `DSH → Codex → Antigravity` |
| 常规通用任务 | 按当前可用成员余量得分最高者接单 |

自动分诊直接跳过冷却中成员与离线 DSH 桥接；首选成员 5h 余量吃紧（`< 30%`）且备选充裕时，整单分流给备选成员，避免将剩余额度耗在串行中转上。

### 2. 最小增量交接与无 PM 转述

- **4 要素交接**：上下游只传「最终目标 + 相对目标文件列表 + 验收清单 + 增量 Git diff」，不注入全仓目录树与群聊历史。Diff 在 24 KiB 内直接内联，超出时写入临时文件传路径；复用验收会话时仅计算自上次验收 tree（`lastReviewedTree`）以来的增量。
- **`@Agent` 直达**：`@antigravity`、`@codex`、`@dsh` 优先级高于挂起任务，直接作为正式输入下发，不经 PM 转述，不拼无关上下文。
- **运行中实时追加**：Pipeline 与 Direct 运行中均可继续发送输入，直接下发给当前负责人（DSH 通过 bridge `steer` 实时注入，Antigravity / Codex 在当前轮结束后沿同会话续跑），不调用 PM 模型中转。

### 3. 返工硬熔断

- 协同验收不通过时，最多自动定向返工 **2 轮**（v2、v3）。
- 第 2 轮返工后仍未通过立即挂起（`needs_input`），展示验收分歧、改动文件、测试证据与当前 `git diff` 交由用户拍板。
- 用户回复接受或取消即直接收口；给出明确裁决方案后最多执行 1 轮定向开发与验收，杜绝死循环消耗额度。

### 4. 额度可视化与诚实来源

左侧额度面板同时展示三个成员的余量与冷却状态，并明确标注数据来源：

- **官方实时**：Antigravity（`agy usage --json`）、Codex（`codex app-server` rateLimits）
- **本地账单**：DSH（`~/.dsh/.dshw-usage.json` 余额与 5h / 7d 消耗）
- **本地统计**：实时接口或账单不可用时自动回退，仅展示真实 5 小时本地调用次数与已知 token 数，不绘制虚假进度条

## 控制台功能

- **拉单挑 / 拉群**：左侧勾选 1 个 Agent 拉起单挑项目，勾选多个拉起协作群
- **项目管理**：支持选择本地目录、新建项目并初始化 Git、项目间快速切换
- **实时观测**：SSE 流式推送成员状态、当前负责人、思考与工具调用步骤、终端日志及彩色 `git diff`
- **成员与配额控制**：支持切换 Antigravity / Codex 模型与思考等级、手动冷却与恢复

## 启动

### 环境要求

- Node.js `>= 24`
- 本地已安装并登录 `agy`、`codex` CLI，以及运行中的 `dsh-codex-bridge`（可选，离线时自动分诊会跳过 DSH）

### 运行

```bash
npm start
```

默认监听 `http://127.0.0.1:4310`。

### 环境变量

| 变量 | 说明 | 默认值 |
|---|---|---|
| `PORT` | HTTP 监听端口 | `4310` |
| `DSH_BRIDGE_DIR` | `dsh-codex-bridge` 目录 | 本机默认路径 |
| `AGY_BIN` | Antigravity CLI 路径 | `/Applications/Gemini.app/Contents/Helpers/agy` |
| `CODEX_BIN` | Codex CLI 路径 | 本机 Codex CLI 路径 |
| `AGY_MODEL` | Antigravity 默认模型 | `gemini-4-neon-high` |
| `CODEX_MODEL` | Codex 默认模型 | `gpt-6.2-sol` |

## 目录结构

```text
.
├── server.js          # HTTP API、静态资源服务与 SSE 推送
├── pipeline.js        # 分诊路由、Direct/Pipeline 调度、增量交接与额度采集
├── store.js           # 群聊、任务、配额与分片持久化存储
├── public/
│   ├── index.html     # 控制台结构
│   ├── app.js         # 前端状态管理、SSE 订阅与交互逻辑
│   └── styles.css     # 控制台样式
└── .data/             # 本地运行数据（已忽略提交）
```
