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

默认监听 `http://127.0.0.1:4310`。

## 环境变量

| 变量 | 作用 |
|---|---|
| `PORT` | 监听端口，默认 `4310` |
| `DSH_BRIDGE_DIR` | `dsh-codex-bridge` 目录 |
| `CODEX_BIN` | `codex` CLI 路径 |
| `AGY_BIN` | `agy` CLI 路径 |
| `CODEX_MODEL` | Codex 模型，默认 `gpt-6.2-sol` |
| `AGY_MODEL` | Antigravity 模型，默认 `gemini-4-neon-high` |

未设置时使用作者本机路径。

## 主要功能

- **任务分流**：UI/文案类交给 Antigravity，算法/并发等严谨任务交给 Codex，常规与多文件任务交给 DSH；写入范围互不重叠的多条子任务并行派给 DSH
- **验收循环**：本地预检（语法、禁用套话、未要求的测试文件）→ 非执行方模型审阅 → 不通过返工，最多 2 轮；仍未通过则三方审议给出建议
- **@ 提及控制**：支持 `@antigravity` / `@dsh` / `@codex` 单独对话、状态查询，或 `@all` 全员状态查询
- **配额与冷却**：自动识别限流/配额错误并进入冷却，携带交接包切换到下一成员；也支持在界面或 `/api/quota/:agent` 手动切换冷却状态
- **数据持久化**：群聊记录、日志与 Diff 存储在 `.data/` 目录下

## 目录结构

- `server.js`：HTTP 服务、静态资源与 SSE 事件推送
- `pipeline.js`：多智能体调度、桥接执行与审阅流水线
- `store.js`：群聊状态、消息/日志分片存储与配额管理
- `public/`：前端控制台页面（`index.html`、`app.js`、`styles.css`）
