export const names = { codex: 'Codex', antigravity: 'Antigravity', dsh: 'DSH' } as const
export type Agent = keyof typeof names
export const members = Object.keys(names) as Agent[]
export const maxLength = 8000
export type Choice = Agent | 'auto'
export type Effort = 'medium' | 'high' | 'xhigh'
export type Route = { agent: Agent; reason: string; effort?: Effort } | { error: string }
export const reviewEffort: Effort = 'medium'
export function codexFlags(effort: Effort = 'medium') {
  return ['--model', 'gpt-6.3-astra', '--effort', effort]
}

// Treat a leading @codex level as a user choice. A level mentioned in prose is just text.
function codexEffort(text: string): Effort {
  const level = /^@codex\s+(medium|high|xhigh)(?=$|[\s,，.。:：;；!！?？、)）\]】])/i.exec(text)?.[1]?.toLowerCase()
  if (level === 'medium' || level === 'high' || level === 'xhigh') return level
  // Writing tests or documentation about a problem is different from investigating it.
  if (/(?:写|补充?|更新|整理|运行|执行|添加|完善).{0,18}(?:文档|测试|用例|readme)|\b(?:write|run|update|add)\b.{0,24}\b(?:docs?|tests?|readme)\b/i.test(text)) return 'medium'
  if (/疑难杂症|疑难(?:问题|故障)|关键(?:技术|架构)?决策|\bcritical decision\b/i.test(text)) return 'xhigh'
  if (/架构(?:设计|选型|评审|重构)|(?:设计|重构|评估).{0,8}架构|死锁|竞态|并发故障|内存泄漏|(?:复杂|棘手|疑难).{0,8}(?:bug|故障|问题|缺陷)|\b(architecture|deadlock|race condition|complex bug)\b/i.test(text)) return 'high'
  return 'medium'
}

function picked(agent: Agent, reason: string, effort: Effort): Route {
  return agent === 'codex' ? { agent, reason, effort } : { agent, reason }
}

const mentionCandidateRe = /@(codex|dsh|antigravity|all|所有人)(?![\w-(]|\/[\w.-]|\.[A-Za-z0-9_])/gi

function isMentionAt(text: string, index: number): boolean {
  if (index === 0) return true
  const prev = text[index - 1]
  if (!/[\w.]/.test(prev)) return true
  let i = index - 1
  while (i >= 0 && /[A-Za-z0-9_-]/.test(text[i])) i--
  return i >= 0 && text[i] === '@' && isMentionAt(text, i)
}

export function findMentions(text: string): string[] {
  const found: string[] = []
  for (const m of text.matchAll(mentionCandidateRe)) {
    if (isMentionAt(text, m.index ?? 0)) found.push(m[1].toLowerCase())
  }
  return [...new Set(found)]
}

export function stripMentions(text: string): string {
  const spans: [number, number][] = []
  for (const m of text.matchAll(mentionCandidateRe)) {
    const start = m.index ?? 0
    if (!isMentionAt(text, start)) continue
    let end = start + m[0].length
    while (end < text.length && /\s/.test(text[end])) end++
    spans.push([start, end])
  }
  if (!spans.length) return text
  let out = ''
  let cursor = 0
  for (const [start, end] of spans) {
    if (start > cursor) out += text.slice(cursor, start)
    if (end > cursor) cursor = end
  }
  return out + text.slice(cursor)
}

// Keep the preview and the worker decision identical. Only the worker can dispatch.
export function route(input: string, installed: string[]): Route
export function route(input: string, choice: Choice, available: Agent[]): Route
export function route(input: string, selection: Choice | string[], available: string[] = []): Route {
  const choice = Array.isArray(selection) ? 'auto' : selection
  if (Array.isArray(selection)) available = selection
  const text = input.trim()
  if (!text || input.length > maxLength || text.includes('\0')) {
    return { error: '请输入 1 到 8000 个字符的任务。' }
  }
  if (choice !== 'auto' && !members.includes(choice)) return { error: '未知成员。' }
  const targets = findMentions(text)
  if (targets.length > 1 || targets.includes('all') || targets.includes('所有人')) {
    return { error: '当前版本一次只派一人，请保留一位成员。' }
  }
  if (targets.length && choice !== 'auto' && targets[0] !== choice) {
    return { error: '点名和所选成员不同，请统一后再发送。' }
  }
  const explicit = choice === 'auto' ? targets[0] as Agent | undefined : choice
  const effort = codexEffort(text)
  if (explicit) {
    return available.includes(explicit)
      ? picked(explicit, '已指定成员，原文直达', effort)
      : { error: names[explicit] + ' 在当前 Orca 工作区不可用。' }
  }
  let order: Agent[] = ['dsh', 'antigravity', 'codex']
  let reason = '常规开发、测试与文档'
  if (effort !== 'medium' || /排错|报错|调试|审查|审阅|代码评审|验收|排查|\b(debug|review)\b/i.test(text)) {
    order = ['codex', 'antigravity', 'dsh']
    reason = effort === 'xhigh' ? '疑难问题与关键决策' : effort === 'high' ? '复杂排错与架构设计' : '排错与代码审查'
  } else if (!/文档|测试|\b(readme|tests?|docs?)\b/i.test(text) &&
      /规划|拆解|制定方案|设计方案|界面|配色|按钮|样式|布局|文案|排版|润色|\b(ui|ux|css|html|planning)\b/i.test(text)) {
    order = ['antigravity', 'dsh', 'codex']
    reason = '任务规划与界面设计'
  }
  const agent = order.find(id => available.includes(id))
  if (!agent) return { error: 'Orca 未检测到可用成员，请检查 Agents 设置。' }
  return picked(agent, agent === order[0] ? reason : reason + '，首选不可用，选用备选', effort)
}

export function routeCollab(raw: string, installed: string[]): Route {
  if (!raw.trim() || raw.length > maxLength || raw.includes('\0')) {
    return { error: '请输入 1 到 8000 个字符的任务。' }
  }
  if (findMentions(raw).length) {
    return { error: '协作模式固定按 Antigravity → DSH → Codex 分工，点名请切回单人模式' }
  }
  const missing = members.filter(id => !installed.includes(id)).map(id => names[id])
  if (missing.length) return { error: '协作模式缺少成员 ' + missing.join('、') + '。' }
  return { agent: 'antigravity', reason: 'Antigravity 规划 → DSH 开发 → Codex 只读验收' }
}

export function routeDecision(raw: string, installed: string[], developer: Agent = 'dsh', fallbackVerifier = false): Route {
  if (!raw.trim() || raw.length > maxLength || raw.includes('\0')) {
    return { error: '请输入 1 到 8000 个字符的裁决意见。' }
  }
  if (findMentions(raw).length) {
    return { error: '协作模式固定按 Antigravity → DSH → Codex 分工，点名请切回单人模式' }
  }
  const verifier: Agent = fallbackVerifier ? 'antigravity' : 'codex'
  if (developer === verifier) return { error: '开发与验收成员不能相同。' }
  const required = [...new Set<Agent>([developer, verifier])]
  const missing = required.filter(id => !installed.includes(id)).map(id => names[id])
  if (missing.length) return { error: '定向返工缺少成员 ' + missing.join('、') + '。' }
  return { agent: developer, reason: `${names[developer]} 定向返工 → ${fallbackVerifier ? 'Antigravity 降级验收' : 'Codex 只读验收'}` }
}

export function routeFastTrack(
  raw: string, installed: string[], hasPlanSource: boolean, developer: Agent = 'dsh', fallbackVerifier = false
): Route {
  if (!raw.trim() || raw.length > maxLength || raw.includes('\0')) {
    return { error: '请输入 1 到 8000 个字符的任务。' }
  }
  if (findMentions(raw).length) {
    return { error: '协作模式不支持点名，请切回单人模式' }
  }
  if (!hasPlanSource) {
    return { error: '快速通道需要先完成一次标准规划，或填写允许路径与测试命令。' }
  }
  const verifier: Agent = fallbackVerifier ? 'antigravity' : 'codex'
  if (developer === verifier) return { error: '开发与验收成员不能相同。' }
  const required = [...new Set<Agent>([developer, verifier])]
  const missing = required.filter(id => !installed.includes(id)).map(id => names[id])
  if (missing.length) return { error: '快速通道缺少成员 ' + missing.join('、') + '。' }
  return {
    agent: developer,
    reason: `${names[developer]} 快速开发 → ${fallbackVerifier ? 'Antigravity 降级验收' : 'Codex 只读验收'}`
  }
}

export type Mode = 'single' | 'collab'
export type CollabStage = 'planning' | 'developing' | 'reviewing' | 'reworking' | 'done' | 'suspended'
export type SuspendedCode = 'rework_limit' | 'final_limit' | 'verifier_unavailable'
export type IsolationMode = 'inplace' | 'worktree'
export type VerifierMode = 'codex-sandbox' | 'antigravity-fallback'
export type Role = 'antigravity' | 'dsh' | 'codex'
export interface CollabShard {
  id: string; goal: string; allowedPaths: string[]; acceptanceCriteria: string[]
}
export interface ShardStatus {
  id: string; status: 'running' | 'done' | 'failed'; changedFiles: string[]; summary: string
}
export interface BrowserCheck {
  url: string; ok: boolean; title: string; hasErrorOverlay: boolean; summary: string
}
export interface IsolatedWorktree {
  id: string; branch: string; baseHead?: string; path?: string; verifiedDigest?: string
  applied?: boolean; cleaned?: boolean
}
export interface ProjectFingerprint {
  testCommand: string; allowedPaths: string[]; previewUrl?: string; updatedAt: number
}
export interface HistoryItem {
  id: string; mode: Mode; agent: Agent; branch: string; state: keyof typeof labels
  stage: CollabStage | null; round: number; createdAt: number; updatedAt: number
  goal: string; changedFiles: string[]; testCommand: string; verdict: 'PASS' | 'FAIL' | null
  verifierMode: VerifierMode | null; isolation: IsolationMode | null; isolatedApplied: boolean; note: string
}
export interface CollabPlan {
  goal: string; allowedPaths: string[]; acceptanceCriteria: string[]; testCommand: string
  previewUrl?: string; shards?: CollabShard[]
}
export interface CollabVerdict {
  taskId?: string; round: number; verdict: 'PASS' | 'FAIL'; summary: string
  findings: string[]; checkedFiles: string[]; testEvidence: string
  testCommand?: string; testStatus?: 'passed' | 'failed' | 'blocked'
  testExitCode?: number; passedCount?: number; failedCount?: number; cancelledCount?: number
}
export interface CollabStep {
  round: number; stage: 'planning' | 'developing' | 'reviewing'; role: Role
  sessionId: string | null; requestId: string | null; intentId: string | null
  status: 'sending' | 'running' | 'done' | 'failed' | 'uncertain'
  startedAt: number; finishedAt: number | null; summary: string
  reusedSession?: boolean; turnIndex?: number; rolledOver?: boolean; accountRotated?: string
}
export interface CollabState {
  stage: CollabStage; currentRole: Role | null; round: number; maxRounds: number
  plan: CollabPlan | null; changedFiles: string[]; lastVerdict: CollabVerdict | null
  suspendedReason: string | null; suspendedCode?: SuspendedCode | null; adjudicated?: boolean
  isolation?: IsolationMode; verifierMode?: VerifierMode; reuseSession?: boolean
  fastTrack?: boolean; developerRole?: Role
  browserCheck?: BrowserCheck | null; isolatedWorktree?: IsolatedWorktree | null
  shardStatuses?: ShardStatus[]; accountRotations?: number
  steps: CollabStep[]
}
export const stageLabels: Record<CollabStage, string> = {
  planning: '规划范围', developing: '开发中', reviewing: '只读验收',
  reworking: '按问题返工', done: '验收通过', suspended: '已挂起'
}
export const labels = {
  starting: '正在打开会话', sending: '正在发送', running: '执行中', waiting: '等待你处理',
  done: '已回复', failed: '执行失败', uncertain: '待核对', released: '已人工接管', suspended: '已挂起'
}
export type Job = {
  id: string; agent: Agent; state: keyof typeof labels; note: string; createdAt: number
  rev?: number; effort?: Effort
  sessionId?: string; requestId?: string; instance?: string; branch?: string
  mode?: Mode; collab?: CollabState | null; status?: keyof typeof labels
  pendingIntent?: { intentId: string; role: Role; round: number; stage: string; at: number } | null
}
export type Workspace = {
  id: string; instance: string; name: string; branch: string; available: Agent[]; rev?: number; job?: Job
  fingerprint?: ProjectFingerprint | null; history?: HistoryItem[]
}
export const busy = (job?: Job) => !!job && !['done', 'failed', 'released'].includes(job.state)
export const canAdjudicate = (ws?: Pick<Workspace, 'instance' | 'branch'>, job?: Job) =>
  !!ws && !!job && job.state === 'suspended' && job.collab?.stage === 'suspended' &&
  job.collab.suspendedCode === 'rework_limit' && !job.collab.adjudicated &&
  job.collab.round === 3 && !!job.collab.plan &&
  (!job.instance || (job.instance === ws.instance && job.branch === ws.branch))
export const canAuthorizeFallback = (ws?: Pick<Workspace, 'instance' | 'branch' | 'available'>, job?: Job) =>
  !!ws && !!job && job.state === 'suspended' && job.collab?.stage === 'suspended' &&
  job.collab.suspendedCode === 'verifier_unavailable' && !!job.collab.plan &&
  job.collab.developerRole !== 'antigravity' &&
  ws.available.includes('antigravity') &&
  (!job.instance || (job.instance === ws.instance && job.branch === ws.branch))
