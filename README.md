# MultiAgent Console

本地多智能体协作控制台，提供群聊式任务派发、实时 SSE 日志流、Git Diff 审阅和配额冷却管理。

## 协作成员

- **Antigravity**：任务拆解派发与代码审阅
- **DSH**：通过 `dsh-codex-bridge` 执行长程编码与修复任务
- **Codex**：代码实现、直接对话与兜底执行

## 运行要求

- Node.js >= 24
- 本地已安装并配置 `agy`、`codex` CLI 及 `dsh-codex-bridge`

## 启动

```bash
npm start
```

默认监听 `http://127.0.0.1:4310`（可通过 `PORT` 环境变量覆盖）。

## 主要功能

- **标准协作流**：发送任务后自动执行派发 -> 实现 -> Diff 审阅（不通过时最多返工 2 轮）
- **@ 提及控制**：支持 `@antigravity` / `@dsh` / `@codex` 单独对话、状态查询，或 `@all` 全员状态查询
- **配额与冷却**：自动识别限流/配额错误并进入冷却，也支持在界面或 `/api/quota/:agent` 手动切换冷却状态
- **数据持久化**：群聊记录、日志与 Diff 存储在 `.data/` 目录下

## 目录结构

- `server.js`：HTTP 服务、静态资源与 SSE 事件推送
- `pipeline.js`：多智能体调度、桥接执行与审阅流水线
- `store.js`：群聊状态、消息/日志分片存储与配额管理
- `public/`：前端控制台页面（`index.html`、`app.js`、`styles.css`）
