export const names = { codex: 'Codex', antigravity: 'Antigravity', dsh: 'DSH' } as const
export type Agent = keyof typeof names
export const members = Object.keys(names) as Agent[]
export const maxLength = 8000
export type Choice = Agent | 'auto'
export type Route = { agent: Agent; reason: string } | { error: string }

// Keep the preview and the worker decision identical. Only the worker can dispatch.
export function route(input: string, choice: Choice, available: Agent[]): Route {
  const text = input.trim()
  if (!text || input.length > maxLength || text.includes('\0')) {
    return { error: '请输入 1 到 8000 个字符的任务。' }
  }
  if (choice !== 'auto' && !members.includes(choice)) return { error: '未知成员。' }
  const tags = [...text.matchAll(/(?<![\w.])@(codex|dsh|antigravity|all|所有人)(?![\w-])/gi)]
  const targets = [...new Set(tags.map(m => m[1].toLowerCase()))]
  if (targets.length > 1 || targets.includes('all') || targets.includes('所有人')) {
    return { error: '当前版本一次只派一人，请保留一位成员。' }
  }
  if (targets.length && choice !== 'auto' && targets[0] !== choice) {
    return { error: '点名和所选成员不同，请统一后再发送。' }
  }
  const explicit = choice === 'auto' ? targets[0] as Agent | undefined : choice
  if (explicit) {
    return available.includes(explicit)
      ? { agent: explicit, reason: '已指定成员，原文直达' }
      : { error: names[explicit] + ' 在当前 Orca 工作区不可用。' }
  }
  let order: Agent[] = ['codex', 'antigravity', 'dsh']
  let reason = '常规开发'
  if (/批量|机械改写|统一替换|脚手架|\b(batch|bulk|scaffold)\b/i.test(text)) {
    order = ['dsh', 'codex', 'antigravity']
    reason = '批量改写与脚手架'
  } else if (/排错|修复|报错|调试|审查|算法|排查|\b(debug|review|bug)\b/i.test(text)) {
    reason = '排错与代码分析'
  } else if (/界面|配色|按钮|样式|布局|文案|文档|排版|润色|\b(ui|ux|css|html|readme)\b/i.test(text)) {
    order = ['antigravity', 'codex', 'dsh']
    reason = '界面与文案'
  }
  const agent = order.find(id => available.includes(id))
  if (!agent) return { error: 'Orca 未检测到可用成员，请检查 Agents 设置。' }
  return { agent, reason: agent === order[0] ? reason : reason + '，首选不可用，选用备选' }
}

export const labels = {
  starting: '正在打开会话', sending: '正在发送', running: '执行中', waiting: '等待你处理',
  done: '已回复', failed: '执行失败', uncertain: '待核对', released: '已人工接管'
}
export type Job = {
  id: string; agent: Agent; state: keyof typeof labels; note: string; createdAt: number
  sessionId?: string; requestId?: string; instance?: string; branch?: string
}
export type Workspace = {
  id: string; instance: string; name: string; branch: string; available: Agent[]; job?: Job
}
export const busy = (job?: Job) => !!job && !['done', 'failed', 'released'].includes(job.state)
