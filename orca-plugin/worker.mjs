import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { call } from './cli.mjs'
import { busy, labels, members, names, route } from './policy.ts'

const keyOf = id => 'task.' + createHash('sha256').update(id).digest('hex').slice(0, 32)
const same = (a, b) => a.id === b.id && a.instance === b.instance && a.branch === b.branch
// A running job still occupies the entire path if the user switches branches.
// A completed job on a different checkout is not the current branch's result.
function currentJob(ws, job) {
  if (!job || busy(job)) return job
  if (job.instance && (job.instance !== ws.instance || job.branch !== ws.branch)) return
  return job
}

export function createDispatcher(orca, cli = call) {
  const running = new Map()
  const locks = new Set()
  const host = (method, params = {}) => orca.host.call(method, params)
  const load = async id => (await orca.storage.get(keyOf(id))) ?? undefined

  async function context() {
    const current = await host('workspace.readContext')
    if (!current?.workspaceId) throw new Error('请先在 Orca 打开一个本机 Git 工作区。')
    const { workspaces } = await host('workspace.list')
    const ws = workspaces.find(w => w.id === current.workspaceId)
    if (!ws || ws.kind !== 'worktree' || ws.hostId !== 'local') {
      throw new Error('当前版本只支持本机 Git 工作树。请在左侧选择一个仓库。')
    }
    const selector = 'path:' + ws.path
    const [{ worktree }, { agents }] = await Promise.all([
      cli('worktree', 'show', '--worktree', selector), cli('agent', 'installed', '--worktree', selector)
    ])
    if (worktree?.hostId !== 'local' || !worktree.id || worktree.path !== ws.path || !worktree.instanceId ||
        worktree.isArchived || !worktree.branch || !worktree.head) throw new Error('请检查工作树、分支和初始提交。')
    return { id: worktree.id, instance: worktree.instanceId, branch: worktree.branch.replace(/^refs\/heads\//, ''),
      name: basename(ws.path), available: members.filter(id => agents.some(a => a.id === id)) }
  }

  async function save(id, job) {
    await orca.storage.set(keyOf(id), job)
    orca.panels.post('updated', { id, job })
    await host('statusBar.update', { id: 'progress', text: names[job.agent] + ' · ' + labels[job.state],
      tooltip: 'MultiAgent · 最近更新的任务', tone: job.state === 'done' ? 'success' : busy(job) ? 'accent' : 'neutral'
    }).catch(() => {})
  }

  async function monitor(ws, job) {
    const update = async (state, note) => {
      job = { ...job, state, note }
      await save(ws.id, job)
    }
    try {
      for (;;) {
        const reply = await cli('agent', 'wait', job.requestId, '--timeout', '15')
        if (reply.requestId !== job.requestId || reply.orcaSessionId !== job.sessionId) {
          return await update('uncertain', '回执与当前会话不匹配，请在 Orca 核对。')
        }
        if (reply.status === 'timed_out') {
          const state = reply.blockedOn ? 'waiting' : 'running'
          if (job.state !== state) await update(state, reply.blockedOn ? '请在原生聊天中处理提问或权限。' : '请在原生聊天中查看进度。')
          continue
        }
        if (reply.status === 'done' && reply.turn === 'own') {
          return await update(reply.outcome === 'success' ? 'done' : 'failed',
            reply.outcome === 'success' ? '在原生聊天查看回复与改动。' : '本轮未成功，请在聊天中查看原因。')
        }
        if (reply.status === 'refused') return await update('failed', 'Orca 未接收本轮任务。')
        return await update('uncertain', '无法确认本轮执行结果，请先核对原生聊天。')
      }
    } catch (error) {
      await update('uncertain', error.message)
    }
  }

  async function launch(ws, job, text) {
    try {
      const result = await cli('agent', 'launch', '--worktree', 'id:' + ws.id, '--agent', job.agent, '--surface', 'chat', '--focus')
      if (result.worktreeId !== ws.id || result.outcome?.kind !== 'structured' || !result.outcome.sessionId) {
        return await save(ws.id, { ...job, state: 'failed', note: '未打开指定工作树的原生聊天，任务没有发送。' })
      }
      const check = await cli('worktree', 'show', '--worktree', 'id:' + ws.id)
      const tree = check.worktree
      if (tree.id !== ws.id || tree.instanceId !== ws.instance || tree.branch.replace(/^refs\/heads\//, '') !== ws.branch) {
        return await save(ws.id, { ...job, state: 'failed', note: '工作树已变化，任务没有发送。' })
      }
      job = { ...job, sessionId: result.outcome.sessionId, state: 'sending', note: '等待 Orca 回执。' }
      await save(ws.id, job)
      const sent = await cli('agent', 'send', '--id', 'orca_session_id:' + job.sessionId, '--text', text)
      if (sent.status !== 'accepted' || !sent.receipt?.requestId || sent.receipt.orcaSessionId !== job.sessionId) {
        throw new Error('发送结果不明确，请检查原生聊天。')
      }
      job = { ...job, requestId: sent.receipt.requestId, state: 'running', note: '请在原生聊天中查看进度。' }
      await save(ws.id, job)
    } catch (error) {
      return save(ws.id, { ...job, state: job.sessionId ? 'uncertain' : 'failed', note: error.message })
    }
    await monitor(ws, job)
  }

  function track(id, action) {
    running.set(id, action.catch(() => orca.log('任务记录更新失败，请核对原生会话。')).finally(() => running.delete(id)))
  }

  // Serialize admission and manual release; a second click cannot race the first storage write.
  async function exclusive(id, fn) {
    if (locks.has(id) || running.has(id)) throw new Error('当前工作树正在派工或执行。')
    locks.add(id)
    try { return await fn() } finally { locks.delete(id) }
  }

  return {
    async summary(req) {
      const ws = await context()
      if (!same(ws, req)) return {}
      const job = currentJob(ws, await load(ws.id))
      if (!job || job.id !== req.jobId || job.state !== 'done' || !job.sessionId) return {}
      const chat = await cli('agent', 'read', 'orca_session_id:' + job.sessionId, '--limit', '40')
      if (chat.limited || chat.state !== 'done' || chat.agent !== job.agent ||
          chat.orcaSessionId !== job.sessionId) return {}
      const messages = chat.entries.filter(e => e.kind === 'message')
      const user = messages.filter(e => e.role === 'user')
      const answer = messages.findLast(e => e.role === 'assistant')
      // Once someone continues this conversation, its latest answer need not belong to our request.
      if (user.length !== 1 || !answer?.text || answer.shortened) return {}
      function excerpt(text, size) {
        if (text.length <= size) return text
        const prefix = Array.from(text).slice(0, size).join('')
        const stop = Math.max(prefix.lastIndexOf('。'), prefix.lastIndexOf('\n'))
        return (stop > size / 2 ? prefix.slice(0, stop + 1) : prefix).trimEnd() + '…'
      }
      return { goal: excerpt(user[0].text || '', 90), reply: excerpt(answer.text, 550) }
    },
    async diff(req) {
      const ws = await context()
      if (!same(ws, req)) throw new Error('工作区已变化，请刷新。')
      await cli('file', 'open-changed', '--worktree', 'id:' + ws.id, '--mode', 'diff', '--focus')
      return { ok: true }
    },
    async inspect() {
      const ws = await context()
      let job = currentJob(ws, await load(ws.id))
      if (busy(job) && !running.has(ws.id) && !locks.has(ws.id)) {
        if (job.requestId && job.state !== 'uncertain') track(ws.id, monitor(ws, job))
        else if (job.state !== 'uncertain') job = { ...job, state: 'uncertain', note: '请先核对原生会话。不会自动重发。' }
      }
      return job ? { ...ws, job } : ws
    },
    async submit(req) {
      const ws = await context()
      if (!same(ws, req) || typeof req.text !== 'string') throw new Error('工作区已变化，请重新确认。')
      return exclusive(ws.id, async () => {
        const previous = currentJob(ws, await load(ws.id))
        if (busy(previous) || (previous?.id ?? '') !== req.previous) throw new Error('任务记录已变化，请刷新。')
        const pick = route(req.text, req.choice, ws.available)
        if (pick.error) throw new Error(pick.error)
        if (pick.agent !== req.expected) throw new Error('可用成员已变化，请刷新后重新选择。')
        const job = { id: randomUUID(), agent: pick.agent, createdAt: Date.now(), state: 'starting',
          instance: ws.instance, branch: ws.branch, note: pick.reason }
        await save(ws.id, job)
        track(ws.id, launch(ws, job, req.text))
        return job
      })
    },
    async release(req) {
      const ws = await context()
      if (!same(ws, req)) throw new Error('工作区已变化。')
      return exclusive(ws.id, async () => {
        const job = await load(ws.id)
        if (!busy(job) || job.id !== req.jobId) throw new Error('任务记录已变化，请刷新。')
        if (job.requestId && job.state !== 'uncertain') throw new Error('请先刷新并核对原生会话。')
        await save(ws.id, { ...job, state: 'released', note: '已由用户核对。' })
        return { ok: true }
      })
    }
  }
}

export default function activate(orca) {
  const dispatcher = createDispatcher(orca)
  for (const [name, handler] of Object.entries(dispatcher)) {
    orca.panels.handle(name, async req => {
      try { return { value: await handler(req) } }
      catch (error) { return { error: error.message } }
    })
  }
}
