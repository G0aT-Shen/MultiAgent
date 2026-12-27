import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { call, runCodexReadOnlyReview } from './cli.mjs'
import { busy, canAdjudicate, codexFlags, labels, members, names, route, routeCollab, routeDecision, stageLabels } from './policy.ts'
import { captureSnapshot, equalSnapshots, snapshotDigest, verifyDeveloperChanges } from './snapshot.mjs'
import {
  initialCollab, afterPlanning, afterDevelopment, afterReview, resumeWithDecision, suspend, updateStep,
  buildPlannerPrompt, buildDeveloperPrompt, buildReviewerPrompt, REVIEW_SCHEMA, invalidReview,
  validatePersistedPlan, MAX_AUTO_ROUNDS, MAX_ADJUDICATED_ROUNDS
} from './collab.mjs'

const sha256 = text => createHash('sha256').update(text).digest('hex')
const keyOf = id => 'task.' + sha256(id).slice(0, 32)
const same = (a, b) => a.id === b.id && a.instance === b.instance && a.branch === b.branch
const sameCheckout = (ws, job) => job.instance === ws.instance && job.branch === ws.branch
const matchesSnapshotBranch = (snap, ws) => !snap || snap.headRef === undefined || snap.headRef === 'refs/heads/' + ws.branch
const isSha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const isCollabJob = job => job?.mode === 'collab' || (job?.collab !== null && job?.collab !== undefined)
const VALID_STAGES = new Set(['planning', 'developing', 'reviewing', 'reworking', 'done', 'suspended'])
const VALID_ROLES = new Set(['antigravity', 'dsh', 'codex'])

function hasValidCollab(job) {
  const c = job?.collab
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false
  if (c.adjudicated !== undefined && typeof c.adjudicated !== 'boolean') return false
  const expectedMax = c.adjudicated ? MAX_ADJUDICATED_ROUNDS : MAX_AUTO_ROUNDS
  if (c.maxRounds !== expectedMax) return false
  if (!Number.isInteger(c.round)) return false
  if (c.adjudicated ? c.round !== MAX_ADJUDICATED_ROUNDS : (c.round < 1 || c.round > MAX_AUTO_ROUNDS)) return false
  if (!VALID_STAGES.has(c.stage)) return false
  if (job.state !== undefined) {
    if (job.state === 'suspended' && c.stage !== 'suspended') return false
    if ((c.stage === 'suspended' || c.stage === 'done') && !['suspended', 'done', 'uncertain', 'released'].includes(job.state)) return false
  }
  if (!Array.isArray(c.steps) || !c.steps.every(s => s && typeof s === 'object' && !Array.isArray(s) && VALID_ROLES.has(s.role))) return false
  let prevRound = 0
  let dshSteps = 0
  for (const s of c.steps) {
    if (!Number.isInteger(s.round) || s.round < 1 || s.round > expectedMax || s.round < prevRound) return false
    prevRound = s.round
    if (s.role === 'dsh') dshSteps++
  }
  if (dshSteps > c.round) return false
  if (job.state === 'running' && c.steps.length && c.steps.at(-1).round !== c.round) return false
  if (!Array.isArray(c.changedFiles) || !c.changedFiles.every(f => typeof f === 'string')) return false
  const needsPlan = (c.stage !== 'planning' && c.stage !== 'suspended') || c.suspendedCode === 'rework_limit'
  if (needsPlan && !validatePersistedPlan(c.plan)) return false
  if (c.plan !== null && c.plan !== undefined && !validatePersistedPlan(c.plan)) return false
  if (c.suspendedCode === 'rework_limit') {
    if (!c.lastVerdict || !Array.isArray(c.lastVerdict.findings) || !c.lastVerdict.findings.length ||
        !c.steps.some(s => s.role === 'codex' && s.round === MAX_AUTO_ROUNDS)) return false
  }
  return true
}

const visible = ({ baseline, suspendedDigest, promptHash, ...job }) => {
  if (job.collab?.suspendedCode === 'rework_limit' &&
      (!baseline || !isSha256(suspendedDigest) || !hasValidCollab(job))) {
    return { ...job, collab: { ...job.collab, suspendedCode: null } }
  }
  return job
}
const keepBaseline = job => busy(job) && (job.state !== 'suspended' ||
  (job.collab?.stage === 'suspended' && job.collab.suspendedCode === 'rework_limit' && !job.collab.adjudicated))
const intent = (role, round, stage) => ({ intentId: randomUUID(), role, round, stage, at: Date.now() })
const own = (obj, key) => Object.hasOwn(obj, key) ? obj[key] : undefined
const STORAGE_LIMIT_BYTES = 250 * 1024
const BASELINE_LIMIT_BYTES = 200 * 1024
const STEP_SUMMARY_LIMIT = 550
const COORD_KEY = Symbol.for('local.multiagent.coord')
const getCoord = () => {
  const existing = globalThis[COORD_KEY]
  if (existing) return existing
  const created = {
    activeJobs: new Set(),
    activeEmptyWorktrees: new Set(),
    jobWriteSeq: new Map(),
    pendingUncertain: new Map(),
    pendingRollback: new Map(),
    taintedJobs: new Set(),
    reconciling: new Map(),
    recoveredActive: new Set(),
    activeNativeWaits: new Set(),
    jobCheckouts: new Map(),
    inFlightInspects: new Map()
  }
  globalThis[COORD_KEY] = created
  return created
}
class StaleJob extends Error {}

function bumpSeq(jobId) {
  if (!jobId) return
  const coord = getCoord()
  if (coord.jobWriteSeq.size >= 2048 && !coord.jobWriteSeq.has(jobId)) {
    coord.jobWriteSeq.delete(coord.jobWriteSeq.keys().next().value)
  }
  coord.jobWriteSeq.set(jobId, (coord.jobWriteSeq.get(jobId) ?? 0) + 1)
}

function notePendingUncertain(jobId, note) {
  if (!jobId) return
  const coord = getCoord()
  if (coord.pendingUncertain.size >= 2048 && !coord.pendingUncertain.has(jobId)) {
    coord.pendingUncertain.delete(coord.pendingUncertain.keys().next().value)
  }
  coord.pendingUncertain.set(jobId, note)
  bumpSeq(jobId)
}

function markTainted(jobId) {
  if (!jobId) return
  const coord = getCoord()
  if (coord.taintedJobs.size >= 2048) coord.taintedJobs.delete(coord.taintedJobs.values().next().value)
  coord.taintedJobs.add(jobId)
}

function registerJobCheckout(worktreeId, job) {
  if (!job?.id) return
  const coord = getCoord()
  const active = busy(job) && job.state !== 'uncertain' && job.state !== 'suspended' && job.collab?.stage !== 'suspended'
  if (active && job.instance && job.branch) {
    if (coord.jobCheckouts.size >= 2048 && !coord.jobCheckouts.has(job.id)) {
      coord.jobCheckouts.delete(coord.jobCheckouts.keys().next().value)
    }
    coord.jobCheckouts.set(job.id, { worktreeId, instance: job.instance, branch: job.branch })
  } else {
    coord.jobCheckouts.delete(job.id)
  }
}

function observeCheckout(ws) {
  const coord = getCoord()
  for (const [jobId, info] of coord.jobCheckouts) {
    if (info.worktreeId === ws.id && (info.instance !== ws.instance || info.branch !== ws.branch)) {
      markTainted(jobId)
      notePendingUncertain(jobId, '工作树已变化，请核对原任务后解除占用。')
    }
  }
}

function enterInspectCheckout(worktreeId, tag) {
  const coord = getCoord()
  let counts = coord.inFlightInspects.get(worktreeId)
  if (!counts) { counts = new Map(); coord.inFlightInspects.set(worktreeId, counts) }
  counts.set(tag, (counts.get(tag) ?? 0) + 1)
  return () => {
    const next = (counts.get(tag) ?? 1) - 1
    if (next <= 0) counts.delete(tag)
    else counts.set(tag, next)
    if (counts.size === 0 && coord.inFlightInspects.get(worktreeId) === counts) {
      coord.inFlightInspects.delete(worktreeId)
    }
  }
}

function hasOtherInspectCheckout(worktreeId, tag) {
  const counts = getCoord().inFlightInspects.get(worktreeId)
  if (!counts) return false
  for (const key of counts.keys()) {
    if (key !== tag) return true
  }
  return false
}

function sanitizeText(text, secrets) {
  if (typeof text !== 'string' || !text) return ''
  let out = text
  for (const raw of secrets) {
    if (typeof raw !== 'string') continue
    for (const s of new Set([raw, raw.trim()].filter(Boolean))) {
      if (out.includes(s)) out = out.split(s).join('[已脱敏]')
    }
  }
  return out
}

function capHead(text, limit) {
  const chars = Array.from(text)
  return chars.length <= limit ? text : chars.slice(0, limit - 1).join('') + '…'
}

function capTail(text, limit) {
  const chars = Array.from(text)
  return chars.length <= limit ? text : '…' + chars.slice(-(limit - 1)).join('')
}

function sanitizeVerdict(verdict, secrets) {
  if (!verdict) return verdict
  return {
    ...verdict,
    summary: sanitizeText(verdict.summary, secrets),
    findings: verdict.findings.map(item => sanitizeText(item, secrets)),
    ...(Array.isArray(verdict.checkedFiles) ? { checkedFiles: verdict.checkedFiles.map(item => sanitizeText(item, secrets)) } : {}),
    ...(typeof verdict.testCommand === 'string' ? { testCommand: sanitizeText(verdict.testCommand, secrets) } : {}),
    testEvidence: sanitizeText(verdict.testEvidence, secrets)
  }
}

function diffSnapshotPaths(before, after) {
  const a = before.entries, b = after.entries
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter(path => !isDeepStrictEqual(own(a, path), own(b, path)))
    .sort()
}

function excerpt(text, size) {
  const chars = Array.from(text)
  if (chars.length <= size) return text
  const prefix = chars.slice(0, size - 1).join('')
  const stop = Math.max(prefix.lastIndexOf('。'), prefix.lastIndexOf('\n'))
  return (stop > size / 2 ? prefix.slice(0, stop + 1) : prefix).trimEnd() + '…'
}

function uncertain(job, note) {
  const cleanNote = capHead(note, STEP_SUMMARY_LIMIT)
  let collab = job.collab
  if (collab && typeof collab === 'object' && !Array.isArray(collab)) {
    const steps = Array.isArray(collab.steps) ? collab.steps.filter(s => s && typeof s === 'object' && !Array.isArray(s)) : []
    const last = steps.at(-1)
    const nextSteps = last && !last.finishedAt
      ? [...steps.slice(0, -1), { ...last, status: 'uncertain', summary: cleanNote }]
      : steps
    const safeVerdict = collab.lastVerdict && typeof collab.lastVerdict === 'object' && !Array.isArray(collab.lastVerdict) &&
      typeof collab.lastVerdict.summary === 'string' && typeof collab.lastVerdict.testEvidence === 'string' &&
      Array.isArray(collab.lastVerdict.findings) && collab.lastVerdict.findings.every(f => typeof f === 'string')
      ? collab.lastVerdict
      : null
    collab = {
      stage: VALID_STAGES.has(collab.stage) ? collab.stage : 'suspended',
      currentRole: VALID_ROLES.has(collab.currentRole) ? collab.currentRole : null,
      round: Number.isInteger(collab.round) && collab.round >= 1 ? Math.min(collab.round, collab.adjudicated ? MAX_ADJUDICATED_ROUNDS : MAX_AUTO_ROUNDS) : 1,
      maxRounds: collab.adjudicated ? MAX_ADJUDICATED_ROUNDS : MAX_AUTO_ROUNDS,
      plan: validatePersistedPlan(collab.plan) ? collab.plan : null,
      changedFiles: Array.isArray(collab.changedFiles) ? collab.changedFiles.filter(f => typeof f === 'string') : [],
      lastVerdict: safeVerdict,
      suspendedReason: typeof collab.suspendedReason === 'string' ? collab.suspendedReason : null,
      suspendedCode: null,
      adjudicated: Boolean(collab.adjudicated),
      steps: nextSteps
    }
  } else if (isCollabJob(job)) {
    collab = null
  }
  return { ...job, collab, state: 'uncertain', status: 'uncertain', note: cleanNote }
}

// A running job still occupies the entire path if the user switches branches.
// A completed job on a different checkout is not the current branch's result.
function currentJob(ws, job) {
  if (!job || busy(job)) return job
  if (job.instance && !sameCheckout(ws, job)) return
  return job
}

export function createDispatcher(options, legacyCli) {
  const {
    host: orca, cli = call, reviewer = runCodexReadOnlyReview, snapshotter = captureSnapshot, maxWaitPolls = 120
  } = options.storage ? { host: options, cli: legacyCli } : options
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
      path: ws.path, name: basename(ws.path), available: members.filter(id => agents.some(a => a.id === id)) }
  }

  async function save(id, job, prevRev, signal) {
    const rev = Math.max((prevRev ?? 0) + 1, (job.rev ?? 0) + 1)
    job = { ...job, rev, status: job.state === 'suspended' ? 'failed' : job.state }
    if (!job.sessionId) delete job.sessionId
    if (!job.requestId) delete job.requestId
    if (!keepBaseline(job)) {
      delete job.baseline
      delete job.suspendedDigest
    }
    if (Buffer.byteLength(JSON.stringify(job)) > STORAGE_LIMIT_BYTES) {
      throw new Error('未提交文件过多，超出插件存储上限，请先清理或提交后再启动协作。')
    }
    if (signal?.aborted) throw new Error('请求已取消。')
    await orca.storage.set(keyOf(id), job)
    if (signal?.aborted) return job
    orca.panels.post('updated', { id, job: visible(job) })
    const tone = job.state === 'done' ? 'success'
      : ['suspended', 'uncertain', 'waiting'].includes(job.state) ? 'warning'
      : job.state === 'failed' ? 'danger'
      : busy(job) ? 'accent' : 'neutral'
    await host('statusBar.update', { id: 'progress', text: names[job.agent] + ' · ' + labels[job.state],
      tooltip: 'MultiAgent · 最近更新的任务', tone
    }).catch(() => orca.log('状态栏更新失败。'))
    return job
  }

  async function saveWithRetry(fn, attempts = 3) {
    let lastError
    for (let i = 0; i < attempts; i++) {
      try { return await fn() }
      catch (err) {
        lastError = err
        await Promise.resolve()
      }
    }
    throw lastError
  }

  async function applyAbortRollback(id, written, rollbackOnAbort) {
    const coord = getCoord()
    const target = rollbackOnAbort
      ? rollbackOnAbort
      : { ...written, state: 'failed', pendingIntent: null, note: '请求已取消。' }
    try {
      const restored = await saveWithRetry(() => save(id, target, written.rev))
      registerJobCheckout(id, restored)
      coord.pendingRollback.delete(id)
      return restored
    } catch {
      coord.pendingRollback.set(id, { targetId: written.id, targetRev: written.rev ?? null, restore: rollbackOnAbort })
      return null
    }
  }

  async function commit(id, expectedId, expectedRev, next, signal, rollbackOnAbort) {
    if (signal?.aborted) throw new Error('请求已取消。')
    const coord = getCoord()
    const nextId = next.id
    if (expectedId) {
      if (coord.activeJobs.has(expectedId) || (nextId && coord.activeJobs.has(nextId))) throw new StaleJob()
      coord.activeJobs.add(expectedId)
      if (nextId && nextId !== expectedId) coord.activeJobs.add(nextId)
    } else {
      if (coord.activeEmptyWorktrees.has(id) || (nextId && coord.activeJobs.has(nextId))) throw new StaleJob()
      coord.activeEmptyWorktrees.add(id)
      if (nextId) coord.activeJobs.add(nextId)
    }
    bumpSeq(expectedId)
    if (nextId && nextId !== expectedId) bumpSeq(nextId)
    try {
      const saved = await load(id)
      if (signal?.aborted) throw new Error('请求已取消。')
      if ((saved?.id ?? '') !== expectedId || (saved?.rev ?? 0) !== expectedRev) throw new StaleJob()
      let written
      try {
        written = await save(id, next, expectedRev, signal)
      } catch (saveErr) {
        if (signal?.aborted) {
          const afterErr = await load(id).catch(() => null)
          if (afterErr && (afterErr.id !== expectedId || (afterErr.rev ?? 0) !== expectedRev)) {
            await applyAbortRollback(id, afterErr, rollbackOnAbort)
          } else if (!afterErr) {
            coord.pendingRollback.set(id, { targetId: next.id, targetRev: null, restore: rollbackOnAbort })
          }
          throw new Error('请求已取消。')
        }
        throw saveErr
      }
      if (signal?.aborted) {
        await applyAbortRollback(id, written, rollbackOnAbort)
        throw new Error('请求已取消。')
      }
      const concurrentBranchMismatch = written.instance && written.branch && busy(written) &&
        written.state !== 'suspended' && written.state !== 'uncertain' &&
        hasOtherInspectCheckout(id, written.instance + '\0' + written.branch)
      if (concurrentBranchMismatch) {
        markTainted(written.id)
        notePendingUncertain(written.id, '工作树已变化，请核对原任务后解除占用。')
      }
      if (coord.pendingUncertain.has(written.id)) {
        const pendingNote = coord.pendingUncertain.get(written.id)
        if (written.state !== 'released') {
          if (written.state !== 'uncertain') {
            const mergedNote = written.state === 'suspended' && written.note
              ? `${written.note}（且工作树已变化）`
              : pendingNote
            const unc = await saveWithRetry(() => save(id, uncertain(written, mergedNote), written.rev))
            registerJobCheckout(id, unc)
          } else {
            registerJobCheckout(id, written)
          }
          coord.pendingUncertain.delete(written.id)
          throw new StaleJob()
        }
        coord.pendingUncertain.delete(written.id)
      }
      registerJobCheckout(id, written)
      return written
    } finally {
      if (expectedId) coord.activeJobs.delete(expectedId)
      else coord.activeEmptyWorktrees.delete(id)
      if (nextId) coord.activeJobs.delete(nextId)
    }
  }

  async function openChat(ws, agent, effort) {
    const flags = agent === 'codex' ? codexFlags(effort) : []
    const result = await cli('agent', 'launch', '--worktree', 'id:' + ws.id, '--agent', agent, '--surface', 'chat', '--focus', ...flags)
    if (result.worktreeId !== ws.id || result.outcome?.kind !== 'structured' || !result.outcome.sessionId) {
      throw new Error('未打开指定工作树的原生聊天，任务没有发送。')
    }
    return result.outcome.sessionId
  }

  async function inspectTree(ws) {
    const { worktree: tree } = await cli('worktree', 'show', '--worktree', 'id:' + ws.id)
    return tree
  }

  async function checkTarget(ws, jobId) {
    let tree
    try {
      tree = await inspectTree(ws)
    } catch {
      if (jobId) markTainted(jobId)
      return { ok: false, sameWorktree: true }
    }
    const sameWorktree = !tree || tree.id === ws.id
    const ok = tree?.id === ws.id && tree.path === ws.path && tree.hostId === 'local' && !tree.isArchived &&
      tree.instanceId === ws.instance && tree.branch?.replace(/^refs\/heads\//, '') === ws.branch
    if (!ok && jobId) markTainted(jobId)
    return { ok, sameWorktree }
  }

  async function verifySendOwnership(ws, job, expectedTreeDigest) {
    const coord = getCoord()
    const seq0 = coord.jobWriteSeq.get(job.id) ?? 0
    const invalidated = () => coord.activeJobs.has(job.id) || coord.pendingUncertain.has(job.id) ||
      (coord.jobWriteSeq.get(job.id) ?? 0) !== seq0
    if (invalidated()) return { ok: false, reason: 'stale' }
    const saved = await load(ws.id)
    if (invalidated()) return { ok: false, reason: 'stale' }
    const owned = saved?.id === job.id && (saved?.rev ?? 0) === (job.rev ?? 0) &&
      saved?.state === 'sending' && saved?.pendingIntent?.intentId === job.pendingIntent?.intentId &&
      sameCheckout(ws, saved)
    if (!owned) return { ok: false, reason: 'stale' }
    if (expectedTreeDigest) {
      const preSend = await snapshotter(ws.path)
      if (invalidated()) return { ok: false, reason: 'stale' }
      if (!matchesSnapshotBranch(preSend, ws)) return { ok: false, reason: 'targetChanged', sameWorktree: true }
      if (snapshotDigest(preSend) !== expectedTreeDigest) return { ok: false, reason: 'drift' }
    }
    const target = await checkTarget(ws, job.id)
    if (!target.ok) return { ok: false, reason: 'targetChanged', sameWorktree: target.sameWorktree }
    if (invalidated()) return { ok: false, reason: 'stale' }
    return { ok: true }
  }

  async function sendTurn(sessionId, text) {
    const sent = await cli('agent', 'send', '--id', 'orca_session_id:' + sessionId, '--text', text)
    if (sent.status !== 'accepted' || !sent.receipt?.requestId || sent.receipt.orcaSessionId !== sessionId) {
      throw new Error('发送结果不明确，请检查原生聊天。')
    }
    return sent.receipt.requestId
  }

  async function readTurnReply({ sessionId, agent, mode, collab, promptHash, allowLimited = false, readLimit }) {
    const collabMode = isCollabJob({ mode, collab })
    if (collabMode && !hasValidCollab({ collab })) return
    const chat = await cli('agent', 'read', '--id', 'orca_session_id:' + sessionId, '--limit', readLimit || (collabMode ? '100' : '40'))
    if (chat.state !== 'done' || chat.agent !== agent || chat.orcaSessionId !== sessionId) return
    if (chat.limited && !collabMode && !allowLimited) return
    const messages = chat.entries.filter(e => e.kind === 'message')
    const users = messages.filter(e => e.role === 'user')
    const answer = messages.findLast(e => e.role === 'assistant')
    if (users.length !== 1 || users[0].shortened) return
    const expectedHash = collabMode ? collab.steps.at(-1)?.promptHash : promptHash
    if ((collabMode || mode === 'single') && !isSha256(expectedHash)) return
    if (expectedHash && sha256(users[0].text || '') !== expectedHash) return
    if (!answer?.text?.trim() || answer.shortened || messages.indexOf(answer) < messages.indexOf(users[0])) return
    return { goal: users[0].text || '', reply: answer.text }
  }

  async function waitTurn({ id: jobId, requestId, sessionId, collab }, onTimeout) {
    const coord = getCoord()
    if (jobId) coord.activeNativeWaits.add(jobId)
    let timeouts = 0
    try {
      for (;;) {
        const reply = await cli('agent', 'wait', requestId, '--timeout', '15')
        if (reply.requestId !== requestId || reply.orcaSessionId !== sessionId) {
          throw new Error('回执与当前会话不匹配，请在 Orca 核对。')
        }
        if (collab && reply.turn === 'shared') throw new Error('本轮存在其他消息，请先核对原生聊天。')
        if (reply.status === 'timed_out') {
          if (++timeouts >= maxWaitPolls) {
            throw new Error('等待原生会话完成超时，请先在聊天中确认状态后解除占用。')
          }
          await onTimeout(reply.blockedOn ? 'waiting' : 'running',
            reply.blockedOn ? '请在原生聊天中处理提问或权限。' : '请在原生聊天中查看进度。')
          continue
        }
        if (reply.status === 'done' && reply.turn === 'own') {
          return reply.outcome === 'success' ? null : '本轮未成功，请在聊天中查看原因。'
        }
        if (reply.status === 'refused') return 'Orca 未接收本轮任务。'
        throw new Error('无法确认本轮执行结果，请先核对原生聊天。')
      }
    } finally {
      if (jobId) coord.activeNativeWaits.delete(jobId)
    }
  }

  async function markUncertain(worktreeId, target, reason) {
    const coord = getCoord()
    notePendingUncertain(target.id, reason)
    const commitWithRetry = async (expId, expRev, payload) => {
      let lastErr
      for (let i = 0; i < 3; i++) {
        try { return await commit(worktreeId, expId, expRev, payload) }
        catch (err) {
          if (err instanceof StaleJob) throw err
          lastErr = err
          await Promise.resolve()
        }
      }
      throw lastErr
    }
    try {
      const updated = await commitWithRetry(target.id, target.rev ?? 0, uncertain(target, reason))
      coord.pendingUncertain.delete(target.id)
      return updated
    } catch (err) {
      if (!(err instanceof StaleJob)) throw err
      if (!coord.activeJobs.has(target.id)) {
        const latest = await load(worktreeId)
        if (latest?.id === target.id && latest.state !== 'released' && latest.state !== 'uncertain') {
          try {
            const mergedNote = latest.state === 'suspended' && latest.note
              ? `${latest.note}（且工作树已变化）`
              : reason
            const updated = await commitWithRetry(latest.id, latest.rev ?? 0, uncertain(latest, mergedNote))
            coord.pendingUncertain.delete(target.id)
            return updated
          } catch (retryErr) {
            if (!(retryErr instanceof StaleJob)) throw retryErr
          }
        } else {
          coord.pendingUncertain.delete(target.id)
          return latest
        }
      }
      const reloaded = await load(worktreeId)
      return reloaded?.id === target.id && reloaded.state !== 'released'
        ? uncertain(reloaded, reason)
        : reloaded
    }
  }

  async function persistBranchUncertain(ws, job, sameWorktree = true) {
    if (sameWorktree) {
      await markUncertain(ws.id, job, '工作树已变化，请核对原任务后解除占用。')
    }
  }

  async function monitor(ws, job) {
    try {
      const failure = await waitTurn(job, async (state, note) => {
        const target = await checkTarget(ws, job.id)
        if (!target.ok) {
          await persistBranchUncertain(ws, job, target.sameWorktree)
          throw new StaleJob()
        }
        if (job.state === state) return
        job = await commit(ws.id, job.id, job.rev ?? 0, { ...job, state, note })
      })
      const target = await checkTarget(ws, job.id)
      if (!target.ok) {
        await persistBranchUncertain(ws, job, target.sameWorktree)
        return
      }
      await commit(ws.id, job.id, job.rev ?? 0, { ...job, state: failure ? 'failed' : 'done', note: failure || '在原生聊天查看回复与改动。' })
    } catch (error) {
      if (error instanceof StaleJob) return
      await commit(ws.id, job.id, job.rev ?? 0, uncertain(job, error.message)).catch(err => {
        if (!(err instanceof StaleJob)) throw err
      })
    }
  }

  async function launch(ws, job, text) {
    try {
      const sessionId = await openChat(ws, job.agent, job.effort)
      const target = await checkTarget(ws, job.id)
      if (!target.ok) {
        return await commit(ws.id, job.id, job.rev ?? 0, { ...job, state: 'failed', note: '工作树已变化，任务没有发送。' })
      }
      job = await commit(ws.id, job.id, job.rev ?? 0, {
        ...job, sessionId, promptHash: sha256(text), pendingIntent: intent(job.agent, 1, 'single'),
        state: 'sending', note: '等待 Orca 回执。'
      })
      const ownCheck = await verifySendOwnership(ws, job)
      if (!ownCheck.ok) {
        if (ownCheck.reason === 'targetChanged') {
          await commit(ws.id, job.id, job.rev ?? 0, {
            ...job, pendingIntent: null, state: 'failed', note: '工作树已变化，任务没有发送。'
          }).catch(err => { if (!(err instanceof StaleJob)) throw err })
        }
        return
      }
      const requestId = await sendTurn(sessionId, text)
      job = await commit(ws.id, job.id, job.rev ?? 0, { ...job, requestId, pendingIntent: null, state: 'running', note: '请在原生聊天中查看进度。' })
    } catch (error) {
      if (error instanceof StaleJob) return
      return commit(ws.id, job.id, job.rev ?? 0, { ...job, state: job.sessionId ? 'uncertain' : 'failed', note: error.message })
        .catch(err => { if (!(err instanceof StaleJob)) throw err })
    }
    await monitor(ws, job)
  }

  async function collaborate(ws, initial, input) {
    let job = structuredClone(initial)
    let reviewBase
    let prompt = typeof input === 'string' ? input : input?.prompt
    let decision = typeof input === 'object' ? input?.decision : undefined
    let expectedTreeDigest = initial.suspendedDigest || (initial.baseline && initial.collab.stage === 'planning' ? snapshotDigest(initial.baseline) : null)
    const secrets = () => [prompt, decision]

    async function guard() {
      const target = await checkTarget(ws, job.id)
      if (!target.ok) {
        if (job.requestId || job.pendingIntent || job.collab?.steps.length) {
          await persistBranchUncertain(ws, job, target.sameWorktree)
        }
        throw new StaleJob()
      }
      const saved = await load(ws.id)
      if (saved?.id !== job.id || (saved?.rev ?? 0) !== (job.rev ?? 0) || !sameCheckout(ws, saved) ||
          saved.state !== job.state || saved.collab?.round !== job.collab.round ||
          saved.collab.stage !== job.collab.stage ||
          saved.collab.steps.at(-1)?.intentId !== job.collab.steps.at(-1)?.intentId ||
          saved.pendingIntent?.intentId !== job.pendingIntent?.intentId || saved.agent !== job.agent ||
          saved.sessionId !== job.sessionId || saved.requestId !== job.requestId) throw new StaleJob()
    }

    async function recoverPromptFromPlanning() {
      if (prompt) return
      const planStep = job.collab?.steps?.[0]
      if (!planStep || planStep.role !== 'antigravity' || !planStep.sessionId || !isSha256(planStep.promptHash)) return
      let turn = null
      for (let i = 0; i < 2 && !turn; i++) {
        turn = await readTurnReply({
          sessionId: planStep.sessionId,
          agent: 'antigravity',
          mode: 'single',
          promptHash: planStep.promptHash,
          allowLimited: true,
          readLimit: '100'
        }).catch(() => null)
      }
      const lastLine = turn?.goal?.split('\n').at(-1) || ''
      if (lastLine.startsWith('需求 ')) {
        try {
          const parsed = JSON.parse(lastLine.slice(3))
          if (typeof parsed === 'string' && parsed.trim()) prompt = parsed
        } catch {}
      }
    }

    async function persist(next) {
      await guard()
      job = await commit(ws.id, job.id, job.rev ?? 0, next)
    }

    async function finishStep(next, summary, extra = {}) {
      const stage = next.stage
      const stopped = stage === 'suspended' || stage === 'done'
      const rawNote = next.suspendedReason || (stage === 'done' ? next.lastVerdict.summary : stageLabels[stage])
      const cleanNote = capHead(sanitizeText(rawNote, secrets()), STEP_SUMMARY_LIMIT)
      const cleanSummary = capHead(sanitizeText(summary || rawNote, secrets()), STEP_SUMMARY_LIMIT)
      const sanitizedNext = {
        ...next,
        suspendedReason: next.suspendedReason ? capHead(sanitizeText(next.suspendedReason, secrets()), STEP_SUMMARY_LIMIT) : next.suspendedReason,
        lastVerdict: sanitizeVerdict(next.lastVerdict, secrets())
      }
      const step = sanitizedNext.steps.at(-1)
      const collab = step && !step.finishedAt ? updateStep(sanitizedNext, {
        status: stage === 'suspended' ? 'failed' : 'done', finishedAt: Date.now(), summary: cleanSummary
      }) : sanitizedNext
      await persist({ ...job, ...extra, collab, note: cleanNote, pendingIntent: null, state: stopped ? stage : 'starting',
        agent: next.currentRole || job.agent, requestId: stopped ? job.requestId : undefined,
        sessionId: stopped ? job.sessionId : undefined })
    }

    async function beginStep() {
      const { currentRole: role, round } = job.collab
      const stage = job.collab.stage === 'reworking' ? 'developing' : job.collab.stage
      const review = stage === 'reviewing'
      const text = review ? null
        : stage === 'planning' ? buildPlannerPrompt({ prompt })
        : buildDeveloperPrompt({ ...job.collab.plan, round, findings: job.collab.lastVerdict?.findings, decision })
      const sessionId = review ? null : await openChat(ws, role)
      const pendingIntent = intent(role, round, stage)
      const step = {
        role, round, stage, sessionId, requestId: null, intentId: pendingIntent.intentId,
        ...(text ? { promptHash: sha256(text) } : {}),
        startedAt: pendingIntent.at, finishedAt: null, status: review ? 'running' : 'sending', summary: ''
      }
      const collab = { ...job.collab, stage, steps: [...job.collab.steps, step] }
      await persist({ ...job, collab, sessionId: sessionId ?? undefined, pendingIntent,
        state: review ? 'running' : 'sending', note: stageLabels[stage] })
      if (review) {
        await guard()
        return
      }
      const ownCheck = await verifySendOwnership(ws, job, expectedTreeDigest)
      if (!ownCheck.ok) {
        if (ownCheck.reason === 'drift') {
          const reason = stage === 'planning' ? '发送规划指令前工作树已发生变化。' : '发送开发指令前工作树已发生变化。'
          return finishStep(suspend(job.collab, reason))
        }
        if (ownCheck.reason === 'targetChanged') {
          await persistBranchUncertain(ws, job, ownCheck.sameWorktree)
        }
        throw new StaleJob()
      }
      const requestId = await sendTurn(sessionId, text)
      await persist({ ...job, requestId, pendingIntent: null, state: 'running',
        collab: updateStep(collab, { requestId, status: 'running' }) })
    }

    async function finishNativeTurn() {
      let failure
      try {
        failure = await waitTurn(job, async (state, note) => {
          if (job.state === state) await guard()
          else await persist({ ...job, state, note })
        })
      } catch (error) {
        if (error instanceof StaleJob) throw error
        return persist(uncertain(job, error.message))
      }
      await guard()
      let answer, readError
      if (!failure) {
        try { answer = await readTurnReply(job) }
        catch (err) { readError = err.message }
      }
      if (failure || readError || !answer) {
        let nextCollab = job.collab
        let reason = failure || readError || '无法核验完整的单轮回复。'
        if (nextCollab.stage === 'planning' && job.baseline) {
          const current = await snapshotter(ws.path).catch(() => null)
          if (current && !equalSnapshots(job.baseline, current)) {
            nextCollab = { ...nextCollab, changedFiles: diffSnapshotPaths(job.baseline, current) }
            reason = reason + '（且规划期间工作树已改变）'
          }
        } else if (nextCollab.stage === 'developing' && nextCollab.plan) {
          const current = await snapshotter(ws.path).catch(() => null)
          if (current) {
            const changes = verifyDeveloperChanges(job.baseline, current, nextCollab.plan.allowedPaths)
            nextCollab = { ...nextCollab, changedFiles: changes.changedFiles }
            if (!changes.ok) reason = changes.reason
          }
        }
        return finishStep(suspend(nextCollab, reason))
      }
      const current = await snapshotter(ws.path)
      if (!matchesSnapshotBranch(current, ws)) {
        await persistBranchUncertain(ws, job, true)
        throw new StaleJob()
      }
      const { collab, baseline } = job
      if (collab.stage === 'planning') {
        if (!prompt) {
          const lastLine = answer.goal.split('\n').at(-1) || ''
          if (lastLine.startsWith('需求 ')) {
            try {
              const parsed = JSON.parse(lastLine.slice(3))
              if (typeof parsed === 'string' && parsed.trim()) prompt = parsed
            } catch {}
          }
        }
        if (!equalSnapshots(baseline, current)) {
          return finishStep(suspend({ ...collab, changedFiles: diffSnapshotPaths(baseline, current) }, '规划期间工作树已改变。'))
        }
        expectedTreeDigest = snapshotDigest(current)
        const next = afterPlanning(collab, answer.reply, prompt)
        return finishStep(next, next.plan.goal)
      }
      await recoverPromptFromPlanning()
      let sentDev
      try { sentDev = JSON.parse(answer.goal.split('\n').at(-1)) } catch {}
      const planMatchesSent = !!sentDev && sentDev.round === collab.round &&
        isDeepStrictEqual(
          { goal: sentDev.goal, allowedPaths: sentDev.allowedPaths, acceptanceCriteria: sentDev.acceptanceCriteria, testCommand: sentDev.testCommand },
          collab.plan
        )
      if (!planMatchesSent) {
        return finishStep(suspend({ ...collab, changedFiles: diffSnapshotPaths(baseline, current) }, '任务规划记录与实际执行上下文不一致，已挂起。'))
      }
      const changes = verifyDeveloperChanges(baseline, current, collab.plan.allowedPaths)
      if (!decision && collab.adjudicated) {
        try {
          const parsed = JSON.parse(answer.goal.split('\n').at(-1))
          if (typeof parsed?.decision === 'string' && parsed.decision.trim()) decision = parsed.decision.trim()
        } catch {}
        if (!decision) {
          return finishStep(suspend({ ...collab, changedFiles: changes.changedFiles },
            changes.ok ? '重启后无法核验裁决上下文，请查看改动后人工处理。' : changes.reason))
        }
      }
      reviewBase = current
      const summary = capTail(sanitizeText(answer.reply, secrets()), STEP_SUMMARY_LIMIT)
      return finishStep(afterDevelopment(collab, changes), changes.ok ? summary : changes.reason)
    }

    async function review() {
      const { collab, id: taskId } = job
      const input = { ...collab.plan, taskId, round: collab.round, changedFiles: collab.changedFiles, decision }
      let result, reviewError
      try {
        result = await reviewer({ worktreePath: ws.path, prompt: buildReviewerPrompt(input), schema: REVIEW_SCHEMA })
      } catch (error) {
        reviewError = error
      }
      await guard()
      await recoverPromptFromPlanning()
      const afterSnap = await snapshotter(ws.path).catch(() => null)
      const drifted = !afterSnap || !matchesSnapshotBranch(afterSnap, ws) || !equalSnapshots(reviewBase, afterSnap)
      if (reviewError) {
        const baseReason = reviewError.code === 'codex_unavailable' ? 'Codex 只读验收器不可用。'
          : reviewError instanceof SyntaxError ? invalidReview : reviewError.message
        const reason = drifted ? baseReason + '（且验收期间工作树快照发生漂移）' : baseReason
        return finishStep(suspend(collab, reason))
      }
      if (drifted) {
        return finishStep(suspend(collab, '只读验收期间工作树快照发生漂移。'))
      }
      expectedTreeDigest = snapshotDigest(afterSnap)
      const next = afterReview(collab, taskId, result)
      const extra = next.stage === 'suspended' && next.suspendedCode === 'rework_limit'
        ? { suspendedDigest: expectedTreeDigest }
        : {}
      return finishStep(next, next.suspendedReason || next.lastVerdict.summary, extra)
    }

    try {
      await guard()
      if (!job.baseline) {
        const snap = await snapshotter(ws.path)
        await guard()
        if (!matchesSnapshotBranch(snap, ws)) {
          return await finishStep(suspend(job.collab, 'Git 分支与当前 Orca 工作树不一致。'))
        }
        if (Buffer.byteLength(JSON.stringify(snap)) > BASELINE_LIMIT_BYTES) {
          return await finishStep(suspend(job.collab, '未提交文件过多，超出插件存储上限，请先清理或提交后再启动协作。'))
        }
        job.baseline = snap
        expectedTreeDigest = snapshotDigest(snap)
      }
      while (!['done', 'suspended', 'uncertain'].includes(job.state)) {
        if (!job.requestId) await beginStep()
        if (['done', 'suspended', 'uncertain'].includes(job.state)) break
        if (job.collab.stage === 'reviewing') await review()
        else await finishNativeTurn()
        if (job.state === 'starting') await guard()
      }
    } catch (error) {
      if (error instanceof StaleJob) return
      const reviewing = job.collab.stage === 'reviewing'
      if (!reviewing && job.pendingIntent) return persist(uncertain(job, error.message))
      const reason = error.code === 'codex_unavailable' ? 'Codex 只读验收器不可用。'
        : error instanceof SyntaxError ? invalidReview : error.message
      await finishStep(suspend(job.collab, reason))
    }
  }

  function track(id, action, recoveredJobId) {
    const coord = getCoord()
    if (recoveredJobId) coord.recoveredActive.add(recoveredJobId)
    running.set(id, action
      .catch(() => orca.log('任务记录更新失败，请核对原生会话。'))
      .finally(() => {
        running.delete(id)
        if (recoveredJobId) coord.recoveredActive.delete(recoveredJobId)
      }))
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
      observeCheckout(ws)
      if (!same(ws, req)) return {}
      const job = currentJob(ws, await load(ws.id))
      if (!job || job.id !== req.jobId || (job.instance && !sameCheckout(ws, job))) return {}
      if (isCollabJob(job)) {
        if (!hasValidCollab(job)) return {}
        return { goal: excerpt(job.collab.plan?.goal || '', 90), reply: excerpt(job.note, 550) }
      }
      if (job.state !== 'done' || !job.sessionId) return {}
      const turn = await readTurnReply(job)
      return turn ? { goal: excerpt(turn.goal, 90), reply: excerpt(turn.reply, 550) } : {}
    },
    async diff(req) {
      const ws = await context()
      observeCheckout(ws)
      if (!same(ws, req)) throw new Error('工作区已变化，请刷新。')
      await cli('file', 'open-changed', '--worktree', 'id:' + ws.id, '--mode', 'diff', '--focus')
      return { ok: true }
    },
    async inspect() {
      const ws = await context()
      observeCheckout(ws)
      const coord = getCoord()
      const inspectTag = ws.instance + '\0' + ws.branch
      const leaveInspect = enterInspectCheckout(ws.id, inspectTag)
      let raw, job
      try {
        for (let pass = 0; pass < 4; pass++) {
          raw = await load(ws.id)
          const pendingRb = coord.pendingRollback.get(ws.id)
          if (pendingRb) {
            if (raw && raw.id === pendingRb.targetId && raw.state !== 'released' &&
                (pendingRb.targetRev === null || raw.rev === pendingRb.targetRev)) {
              const restored = await applyAbortRollback(ws.id, raw, pendingRb.restore)
              if (restored) raw = restored
            } else {
              coord.pendingRollback.delete(ws.id)
            }
          }
          const isValidSuspended = j => j?.state === 'suspended' && (!isCollabJob(j) || hasValidCollab(j))
          if (raw?.id && raw.instance && raw.branch && busy(raw) &&
              raw.state !== 'uncertain' && !isValidSuspended(raw)) {
            registerJobCheckout(ws.id, raw)
            if (hasOtherInspectCheckout(ws.id, raw.instance + '\0' + raw.branch)) {
              markTainted(raw.id)
              notePendingUncertain(raw.id, '工作树已变化，请核对原任务后解除占用。')
            }
          }
          const rawHasPending = !!raw?.id && coord.pendingUncertain.has(raw.id) && raw.state !== 'released'
          job = rawHasPending ? raw : currentJob(ws, raw)
          const needsCheckoutLock = rawHasPending || (
            busy(job) && job.state !== 'uncertain' && !isValidSuspended(job) &&
            job.instance && !sameCheckout(ws, job)
          )
          if (needsCheckoutLock && job?.id) {
            markTainted(job.id)
            if (!coord.pendingUncertain.has(job.id)) {
              notePendingUncertain(job.id, '工作树已变化，请核对原任务后解除占用。')
            }
          }
          const activeInProcess = !!job && (running.has(ws.id) || coord.recoveredActive.has(job.id) || coord.activeNativeWaits.has(job.id))
          const needsRecovery = busy(job) && !activeInProcess &&
            job.state !== 'uncertain' && !isValidSuspended(job)
          if (!needsCheckoutLock && !needsRecovery) break
          if (coord.reconciling.has(ws.id)) {
            await coord.reconciling.get(ws.id)
            continue
          }
          if (locks.has(ws.id)) {
            if (needsCheckoutLock && job) job = uncertain(job, coord.pendingUncertain.get(job.id) || '工作树已变化，请核对原任务后解除占用。')
            break
          }
          locks.add(ws.id)
          const task = (async () => {
            raw = await load(ws.id)
            const hasPendingNow = !!raw?.id && coord.pendingUncertain.has(raw.id) && raw.state !== 'released'
            const loaded = hasPendingNow ? raw : currentJob(ws, raw)
            job = loaded
            if (!loaded || loaded.state === 'released') return
            if (hasPendingNow) {
              const reason = coord.pendingUncertain.get(loaded.id) || '工作树已变化，请核对原任务后解除占用。'
              job = await markUncertain(ws.id, loaded, reason)
              raw = job || raw
              return
            }
            if (!busy(job) || job.state === 'uncertain' || isValidSuspended(job)) return
            if (job.instance && !sameCheckout(ws, job)) {
              markTainted(loaded.id)
              job = await markUncertain(ws.id, loaded, '工作树已变化，请核对原任务后解除占用。')
              raw = job || raw
              return
            }
            if (running.has(ws.id) || coord.recoveredActive.has(job.id) || coord.activeNativeWaits.has(job.id)) return
            const collabMode = isCollabJob(job)
            const validCollab = hasValidCollab(job)
            const step = validCollab ? job.collab.steps.at(-1) : undefined
            const tainted = coord.taintedJobs.has(job.id) || coord.pendingUncertain.has(job.id) ||
              (job.instance && job.branch && hasOtherInspectCheckout(ws.id, job.instance + '\0' + job.branch))
            const resumable = !tainted && job.requestId && !job.pendingIntent && (
              collabMode
                ? (validCollab && job.baseline && job.sessionId &&
                  job.agent !== 'codex' && job.agent === job.collab.currentRole &&
                  step?.status === 'running' && step.requestId === job.requestId && step.sessionId === job.sessionId &&
                  step.round === job.collab.round && step.stage === job.collab.stage && step.role === job.agent &&
                  isSha256(step.promptHash))
                : (job.mode !== 'single' || isSha256(job.promptHash))
            )
            if (resumable) {
              track(ws.id, collabMode ? collaborate(ws, job) : monitor(ws, job), job.id)
            } else {
              const reason = tainted
                ? '工作树曾在执行期间切换，请先核对原会话和改动。不会自动重发。'
                : '请先核对原会话和改动。不会自动重发。'
              job = await markUncertain(ws.id, loaded, reason)
              raw = job || raw
            }
          })()
          coord.reconciling.set(ws.id, task)
          try { await task } finally {
            if (coord.reconciling.get(ws.id) === task) coord.reconciling.delete(ws.id)
            locks.delete(ws.id)
          }
          break
        }
      } finally {
        leaveInspect()
      }
      const { path, ...workspace } = ws
      return { ...workspace, rev: raw?.rev ?? 0, ...(job ? { job: visible(job) } : {}) }
    },
    async submit(input, ctx) {
      if (ctx?.signal?.aborted) throw new Error('请求已取消。')
      const ws = await context()
      observeCheckout(ws)
      if (ctx?.signal?.aborted) throw new Error('请求已取消。')
      const req = typeof input === 'string' ? { prompt: input } : input
      const text = req?.prompt ?? req?.text
      const mode = req?.mode ?? 'single'
      if (typeof text !== 'string' || (('id' in req || 'instance' in req || 'branch' in req) && !same(ws, req))) {
        throw new Error('工作区已变化，请重新确认。')
      }
      if (!['single', 'collab'].includes(mode)) throw new Error('未知派工模式。')
      const choice = req?.choice ?? 'auto'
      if (mode === 'single' && (typeof choice !== 'string' || (choice !== 'auto' && !members.includes(choice)))) {
        throw new Error('未知成员。')
      }
      return exclusive(ws.id, async () => {
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        const stored = await load(ws.id)
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        const coord = getCoord()
        if (stored?.id && coord.pendingUncertain.has(stored.id) && stored.state !== 'released') {
          throw new Error('任务记录已变化，请刷新。')
        }
        const previous = currentJob(ws, stored)
        if (busy(previous) || ('previous' in req && (previous?.id ?? '') !== req.previous)) {
          throw new Error('任务记录已变化，请刷新。')
        }
        const pick = mode === 'collab' ? routeCollab(text, ws.available) : route(text, choice, ws.available)
        if (pick.error) throw new Error(pick.error)
        if (mode === 'single' && req.expected !== undefined && pick.agent !== req.expected) {
          throw new Error('可用成员已变化，请刷新后重新选择。')
        }
        let job
        try {
          job = await commit(ws.id, stored?.id ?? '', stored?.rev ?? 0, {
            id: randomUUID(), agent: pick.agent, createdAt: Date.now(), state: 'starting', status: 'starting',
            ...(pick.effort ? { effort: pick.effort } : {}),
            instance: ws.instance, branch: ws.branch, note: pick.reason, mode, pendingIntent: null,
            collab: mode === 'collab' ? initialCollab() : null
          }, ctx?.signal, stored ?? null)
        } catch (error) {
          if (error instanceof StaleJob) throw new Error('任务记录已变化，请刷新。')
          throw error
        }
        track(ws.id, job.collab ? collaborate(ws, job, text) : launch(ws, job, text))
        return visible(job)
      })
    },
    async adjudicate(req, ctx) {
      if (ctx?.signal?.aborted) throw new Error('请求已取消。')
      const ws = await context()
      observeCheckout(ws)
      if (ctx?.signal?.aborted) throw new Error('请求已取消。')
      const decision = req?.decision ?? req?.prompt
      if (typeof decision !== 'string' || !same(ws, req)) {
        throw new Error('工作区已变化，请重新确认。')
      }
      return exclusive(ws.id, async () => {
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        const coord = getCoord()
        const job = await load(ws.id)
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        if (job?.id && (coord.pendingUncertain.has(job.id) || coord.taintedJobs.has(job.id))) {
          await markUncertain(ws.id, job, coord.pendingUncertain.get(job.id) || '工作树曾在执行期间切换，请核对后解除占用。')
          throw new Error('工作树曾在执行期间切换，请核对后解除占用。')
        }
        if (!job || job.id !== req.jobId || !canAdjudicate(ws, job) || !hasValidCollab(job) ||
            !job.baseline || !isSha256(job.suspendedDigest)) {
          throw new Error('当前任务状态不支持裁决返工，请刷新。')
        }
        const expectedRev = job.rev ?? 0
        const pick = routeDecision(decision, ws.available)
        if (pick.error) throw new Error(pick.error)
        const current = await snapshotter(ws.path)
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        if (!matchesSnapshotBranch(current, ws)) {
          throw new Error('工作区分支与 Git HEAD 不一致，请刷新。')
        }
        const latest = await load(ws.id)
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        if (latest?.id && (coord.pendingUncertain.has(latest.id) || coord.taintedJobs.has(latest.id))) {
          await markUncertain(ws.id, latest, coord.pendingUncertain.get(latest.id) || '工作树曾在执行期间切换，请核对后解除占用。')
          throw new Error('工作树曾在执行期间切换，请核对后解除占用。')
        }
        if (!latest || latest.id !== job.id || (latest.rev ?? 0) !== expectedRev || !canAdjudicate(ws, latest) ||
            !hasValidCollab(latest) || !latest.baseline || !isSha256(latest.suspendedDigest)) {
          throw new Error('任务记录已变化，请刷新。')
        }
        const precheck = verifyDeveloperChanges(latest.baseline, current, latest.collab.plan.allowedPaths)
        if (!precheck.ok) {
          if (ctx?.signal?.aborted) throw new Error('请求已取消。')
          const suspended = {
            ...latest,
            state: 'suspended',
            note: precheck.reason,
            collab: suspend({ ...latest.collab, changedFiles: precheck.changedFiles }, precheck.reason)
          }
          await commit(ws.id, latest.id, expectedRev, suspended, ctx?.signal, latest).catch(err => {
            if (!(err instanceof StaleJob)) throw err
          })
          throw new Error(precheck.reason)
        }
        if (snapshotDigest(current) !== latest.suspendedDigest) {
          if (ctx?.signal?.aborted) throw new Error('请求已取消。')
          const reason = '挂起期间工作树已发生变化，请查看改动并解除占用后人工处理。'
          const suspended = {
            ...latest,
            state: 'suspended',
            note: reason,
            collab: suspend({ ...latest.collab, changedFiles: precheck.changedFiles }, reason)
          }
          await commit(ws.id, latest.id, expectedRev, suspended, ctx?.signal, latest).catch(err => {
            if (!(err instanceof StaleJob)) throw err
          })
          throw new Error(reason)
        }
        const collab = { ...resumeWithDecision(latest.collab), changedFiles: precheck.changedFiles }
        let next
        try {
          next = await commit(ws.id, latest.id, expectedRev, {
            ...latest,
            agent: 'dsh',
            state: 'starting',
            note: stageLabels.reworking,
            pendingIntent: null,
            requestId: undefined,
            sessionId: undefined,
            suspendedDigest: snapshotDigest(current),
            collab
          }, ctx?.signal, latest)
        } catch (error) {
          if (error instanceof StaleJob) throw new Error('任务记录已变化，请刷新。')
          throw error
        }
        track(ws.id, collaborate(ws, next, { decision }))
        return visible(next)
      })
    },
    async release(req) {
      const ws = await context()
      observeCheckout(ws)
      if (!same(ws, req)) throw new Error('工作区已变化。')
      return exclusive(ws.id, async () => {
        const job = await load(ws.id)
        if (!busy(job) || job.id !== req.jobId) throw new Error('任务记录已变化，请刷新。')
        if (!Number.isInteger(req?.rev) || (job.rev ?? 0) !== req.rev) {
          throw new Error('任务记录已变化，请刷新。')
        }
        const releasable = job.state === 'uncertain' || job.state === 'suspended'
        if (!releasable) {
          throw new Error('请先刷新并核对原生会话。')
        }
        try {
          await commit(ws.id, job.id, job.rev ?? 0, { ...job, state: 'released', pendingIntent: null, note: '已由用户核对。' })
          const coord = getCoord()
          coord.pendingRollback.delete(ws.id)
          coord.pendingUncertain.delete(job.id)
        } catch (error) {
          if (error instanceof StaleJob) throw new Error('任务记录已变化，请刷新。')
          throw error
        }
        return { ok: true }
      })
    }
  }
}

export default function activate(orca) {
  const dispatcher = createDispatcher(orca)
  for (const [name, handler] of Object.entries(dispatcher)) {
    orca.panels.handle(name, async (req, ctx) => {
      try { return { value: await handler(req, ctx) } }
      catch (error) { return { error: error.message } }
    })
  }
}
