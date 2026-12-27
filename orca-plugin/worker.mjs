import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { call, runCodexReadOnlyReview } from './cli.mjs'
import {
  busy, canAdjudicate, canAuthorizeFallback, codexFlags, labels, members, names,
  route, routeCollab, routeDecision, routeFastTrack, stageLabels
} from './policy.ts'
import { captureSnapshot, equalSnapshots, snapshotDigest, verifyDeveloperChanges } from './snapshot.mjs'
import {
  initialCollab, initialFastTrackCollab, afterPlanning, afterDevelopment, afterReview,
  resumeWithDecision, resumeWithFallbackVerifier, suspend, updateStep,
  buildPlannerPrompt, buildDeveloperPrompt, buildDeltaDeveloperPrompt, buildShardDeveloperPrompt,
  buildReviewerPrompt, planDigest, REVIEW_SCHEMA, invalidReview,
  validatePersistedPlan, MAX_AUTO_ROUNDS, MAX_ADJUDICATED_ROUNDS
} from './collab.mjs'
import {
  capFindings, capUtf8, formatAuditMarkdown, isQuotaError, loadProjectFingerprint,
  loadTaskHistory, recordTaskHistory, saveProjectFingerprint, shouldReuseDevSession
} from './memory.mjs'
import { captureBrowserEvidence, validatePreviewUrl } from './browser.mjs'
import {
  applyChildChangesToParent, cleanupChildWorktree, createChildWorktree, mergeShardIntoPrimary
} from './worktree.mjs'
import {
  buildFallbackReviewerPrompt, reconcileFallbackVerdict, runLocalTestCommand, tryRotateAccount
} from './accounts.mjs'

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
  let devSteps = 0
  for (const s of c.steps) {
    if (!Number.isInteger(s.round) || s.round < 1 || s.round > expectedMax || s.round < prevRound) return false
    prevRound = s.round
    if (s.stage === 'developing') devSteps++
  }
  if (devSteps > c.round) return false
  if (job.state === 'running' && c.steps.length && c.steps.at(-1).round !== c.round) return false
  if (!Array.isArray(c.changedFiles) || !c.changedFiles.every(f => typeof f === 'string')) return false
  const needsPlan = (c.stage !== 'planning' && c.stage !== 'suspended') ||
    c.suspendedCode === 'rework_limit' || c.suspendedCode === 'verifier_unavailable'
  if (needsPlan && !validatePersistedPlan(c.plan)) return false
  if (c.plan !== null && c.plan !== undefined && !validatePersistedPlan(c.plan)) return false
  if (c.suspendedCode === 'rework_limit') {
    if (!c.lastVerdict || !Array.isArray(c.lastVerdict.findings) || !c.lastVerdict.findings.length ||
        !c.steps.some(s => (s.role === 'codex' || s.stage === 'reviewing') && s.round === MAX_AUTO_ROUNDS)) return false
  }
  return true
}

function sanitizeIsolatedWorktree(iw) {
  if (!iw || typeof iw !== 'object') return iw
  return {
    id: iw.id,
    branch: iw.branch,
    applied: Boolean(iw.applied),
    cleaned: Boolean(iw.cleaned)
  }
}

const visible = ({ baseline, suspendedDigest, promptHash, ...job }) => {
  let collab = job.collab
  if (collab && typeof collab === 'object') {
    const needsDigest = collab.suspendedCode === 'rework_limit' || collab.suspendedCode === 'verifier_unavailable'
    if (needsDigest && (!baseline || !isSha256(suspendedDigest) || !hasValidCollab(job))) {
      collab = { ...collab, suspendedCode: null }
    }
    if (collab.isolatedWorktree) {
      collab = { ...collab, isolatedWorktree: sanitizeIsolatedWorktree(collab.isolatedWorktree) }
    }
    if (collab.devSession) {
      const { devSession, ...restCollab } = collab
      collab = restCollab
    }
  }
  return collab === job.collab ? job : { ...job, collab }
}
const keepBaseline = job => busy(job) && (job.state !== 'suspended' ||
  (job.collab?.stage === 'suspended' && (
    (job.collab.suspendedCode === 'rework_limit' && !job.collab.adjudicated) ||
    job.collab.suspendedCode === 'verifier_unavailable'
  )))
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
    activeNativeWaits: new Map(),
    jobCheckouts: new Map(),
    inFlightInspects: new Map()
  }
  globalThis[COORD_KEY] = created
  return created
}
function incNativeWait(jobId) {
  if (!jobId) return
  const w = getCoord().activeNativeWaits
  if (w instanceof Map) w.set(jobId, (w.get(jobId) ?? 0) + 1)
  else w.add(jobId)
}
function decNativeWait(jobId) {
  if (!jobId) return
  const w = getCoord().activeNativeWaits
  if (w instanceof Map) {
    const next = (w.get(jobId) ?? 1) - 1
    if (next <= 0) w.delete(jobId)
    else w.set(jobId, next)
  } else w.delete(jobId)
}
function hasNativeWait(jobId) {
  if (!jobId) return false
  const w = getCoord().activeNativeWaits
  return w instanceof Map ? (w.get(jobId) ?? 0) > 0 : w.has(jobId)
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
      ...(collab.isolation ? { isolation: collab.isolation } : {}),
      ...(collab.verifierMode ? { verifierMode: collab.verifierMode } : {}),
      ...(collab.reuseSession ? { reuseSession: true } : {}),
      ...(collab.fastTrack ? { fastTrack: true } : {}),
      ...(VALID_ROLES.has(collab.developerRole) ? { developerRole: collab.developerRole } : {}),
      ...(collab.isolatedWorktree ? { isolatedWorktree: collab.isolatedWorktree } : {}),
      ...(collab.browserCheck ? { browserCheck: collab.browserCheck } : {}),
      ...(Array.isArray(collab.shardStatuses) ? { shardStatuses: collab.shardStatuses } : {}),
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
  const opts = options.storage ? { host: options, cli: legacyCli } : options
  const {
    host: orca, cli = call, reviewer = runCodexReadOnlyReview, snapshotter = captureSnapshot,
    localTestRunner = runLocalTestCommand, waitTimeoutSec = 5
  } = opts
  const maxWaitPolls = opts.maxWaitPolls ?? Math.max(120, Math.ceil(1800 / waitTimeoutSec))
  const running = new Map()
  const locks = new Set()
  const sessionWaiters = new Map()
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
    const icon = job.state === 'done' ? 'check'
      : ['suspended', 'uncertain', 'waiting'].includes(job.state) ? 'bell'
      : job.state === 'failed' ? 'warning'
      : 'bot'
    await host('statusBar.update', { id: 'progress', text: names[job.agent] + ' · ' + labels[job.state],
      tooltip: 'MultiAgent · 最近更新的任务', icon, tone
    }).catch(() => orca.log('状态栏更新失败。'))
    if (['done', 'failed', 'suspended', 'released'].includes(job.state)) {
      await recordTaskHistory(orca.storage, { id, branch: job.branch || '' }, keyOf(id), job).catch(() => {})
    }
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

  async function openChatWithRotation(ws, agent, effort, attemptedAccounts) {
    try {
      return { sessionId: await openChat(ws, agent, effort), accountRotated: '' }
    } catch (err) {
      if (attemptedAccounts && isQuotaError(err)) {
        const rotated = await tryRotateAccount({ cli, agent, attemptedAccounts })
        if (rotated.rotated) {
          return { sessionId: await openChat(ws, agent, effort), accountRotated: rotated.label }
        }
      }
      throw err
    }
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

  async function verifySendOwnership(ws, job, expectedTreeDigest, execWs = ws) {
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
      const preSend = await snapshotter(execWs.path)
      if (invalidated()) return { ok: false, reason: 'stale' }
      if (!matchesSnapshotBranch(preSend, execWs)) return { ok: false, reason: 'targetChanged', sameWorktree: true }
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

  async function readTurnReply({ sessionId, agent, mode, collab, promptHash, allowLimited = false, readLimit, stepOverride }) {
    const collabMode = isCollabJob({ mode, collab })
    if (collabMode && !hasValidCollab({ collab })) return
    const activeStep = stepOverride ?? (collabMode ? collab.steps.at(-1) : null)
    const reused = Boolean(activeStep?.reusedSession && Number.isInteger(activeStep.turnIndex) && activeStep.turnIndex >= 2)
    const limit = readLimit || (reused ? '120' : collabMode ? '100' : '40')
    const chat = await cli('agent', 'read', '--id', 'orca_session_id:' + sessionId, '--limit', limit)
    if (chat.state !== 'done' || chat.agent !== agent || chat.orcaSessionId !== sessionId) return
    if (chat.limited && !collabMode && !allowLimited) return
    const messages = chat.entries.filter(e => e.kind === 'message')
    const users = messages.filter(e => e.role === 'user')
    const answer = messages.findLast(e => e.role === 'assistant')
    const targetUser = reused
      ? (chat.limited ? users[users.length - 1] : users[activeStep.turnIndex - 1])
      : users[0]
    const validUserCount = reused
      ? (chat.limited ? (users.length >= 1 && users.length <= activeStep.turnIndex) : users.length === activeStep.turnIndex)
      : users.length === 1
    if (!validUserCount || !targetUser || targetUser.shortened) return
    const expectedHash = stepOverride ? stepOverride.promptHash : (collabMode ? activeStep?.promptHash : promptHash)
    if ((collabMode || mode === 'single') && !isSha256(expectedHash)) return
    if (expectedHash && sha256(targetUser.text || '') !== expectedHash) return
    if (!answer?.text?.trim() || answer.shortened || messages.lastIndexOf(answer) < messages.lastIndexOf(targetUser)) return
    return { goal: targetUser.text || '', reply: answer.text, entryCount: chat.entries.length, limited: Boolean(chat.limited) }
  }

  async function waitTurn({ id: jobId, requestId, sessionId, collab, worktreeId }, onTimeout) {
    incNativeWait(jobId)
    let waitSettled = false
    let attentionQueued = false
    let attentionChain = Promise.resolve()
    const enqueueTimeout = (state, note) => {
      if (!onTimeout || waitSettled) return Promise.resolve()
      const run = attentionChain.then(async () => {
        if (waitSettled) return
        await onTimeout(state, note)
      })
      attentionChain = run.catch(() => {})
      return run
    }
    if (sessionId && onTimeout) {
      sessionWaiters.set(sessionId, {
        worktreeId,
        jobId,
        onAttention: () => {
          if (attentionQueued || waitSettled) return
          attentionQueued = true
          void enqueueTimeout('waiting', '请在原生聊天中处理提问或权限。').catch(() => {})
        }
      })
    }
    let timeouts = 0
    try {
      for (;;) {
        const reply = await cli('agent', 'wait', requestId, '--timeout', String(waitTimeoutSec))
        if (reply.requestId !== requestId || reply.orcaSessionId !== sessionId) {
          throw new Error('回执与当前会话不匹配，请在 Orca 核对。')
        }
        if (collab && reply.turn === 'shared') throw new Error('本轮存在其他消息，请先核对原生聊天。')
        if (reply.status === 'timed_out') {
          if (++timeouts >= maxWaitPolls) {
            throw new Error('等待原生会话完成超时，请先在聊天中确认状态后解除占用。')
          }
          let needsAttention = Boolean(reply.blockedOn)
          if (!needsAttention && worktreeId) {
            const listed = await host('workspace.list', { includeStatus: true }).catch(() => null)
            const row = listed?.workspaces?.find(w => w.id === worktreeId)
            if (row?.status?.state === 'permission') needsAttention = true
          }
          if (!needsAttention) attentionQueued = false
          await enqueueTimeout(needsAttention ? 'waiting' : 'running',
            needsAttention ? '请在原生聊天中处理提问或权限。' : '请在原生聊天中查看进度。')
          continue
        }
        waitSettled = true
        await attentionChain
        if (reply.status === 'done' && reply.turn === 'own') {
          return reply.outcome === 'success' ? null : '本轮未成功，请在聊天中查看原因。'
        }
        if (reply.status === 'refused') return 'Orca 未接收本轮任务。'
        throw new Error('无法确认本轮执行结果，请先核对原生聊天。')
      }
    } finally {
      waitSettled = true
      if (sessionId) sessionWaiters.delete(sessionId)
      await attentionChain.catch(() => {})
      decNativeWait(jobId)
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
      const failure = await waitTurn({ ...job, worktreeId: ws.id }, async (state, note) => {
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
      const { sessionId } = await openChatWithRotation(ws, job.agent, job.effort, new Set())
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

  function targetWorkspaceOf(ws, job) {
    const iw = job?.collab?.isolatedWorktree
    if (job?.collab?.isolation === 'worktree' && iw?.id && iw?.path && iw?.branch) {
      return { ...ws, id: iw.id, instance: iw.instance || ws.instance, branch: iw.branch, path: iw.path }
    }
    return ws
  }

  async function collaborate(ws, initial, input) {
    let job = structuredClone(initial)
    let execWs = targetWorkspaceOf(ws, job)
    let reviewBase
    let prompt = typeof input === 'string' ? input : input?.prompt
    let decision = typeof input === 'object' ? input?.decision : undefined
    const requestedPreviewUrl = typeof input === 'object' ? input?.previewUrl : undefined
    let expectedTreeDigest = initial.suspendedDigest || (initial.baseline && (initial.collab.stage === 'planning' || initial.collab.fastTrack) ? snapshotDigest(initial.baseline) : null)
    const attemptedAccounts = new Map()
    const accountsFor = role => {
      if (!attemptedAccounts.has(role)) attemptedAccounts.set(role, new Set())
      return attemptedAccounts.get(role)
    }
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
      if (!planStep || planStep.role !== 'antigravity' || planStep.stage !== 'planning' || !planStep.sessionId || !isSha256(planStep.promptHash)) return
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

    async function runParallelShards() {
      const shards = job.collab.plan.shards
      const devRole = job.collab.developerRole || job.collab.currentRole || 'dsh'
      const pendingIntent = intent(devRole, 1, 'developing')
      const initialStatuses = shards.map(s => ({ id: s.id, status: 'running', changedFiles: [], summary: '' }))
      const step = {
        role: devRole, round: 1, stage: 'developing', sessionId: null, requestId: null,
        intentId: pendingIntent.intentId, startedAt: pendingIntent.at, finishedAt: null,
        status: 'running', summary: ''
      }
      const collab = { ...job.collab, stage: 'developing', shardStatuses: initialStatuses, steps: [...job.collab.steps, step] }
      await persist({ ...job, collab, sessionId: undefined, pendingIntent, state: 'running', note: '并行分片开发中' })
      await guard()

      const createdChildren = []
      try {
        const settled = await Promise.allSettled(shards.map(async shard => {
          const child = await createChildWorktree({
            cli, snapshotter, parentWs: ws, parentHead: job.collab.isolatedWorktree.baseHead,
            jobId: job.id, suffix: 's-' + shard.id
          })
          createdChildren.push(child.ws.id)
          const text = buildShardDeveloperPrompt({ shard, testCommand: job.collab.plan.testCommand })
          const { sessionId } = await openChatWithRotation(child.ws, devRole, undefined, accountsFor(devRole))
          const requestId = await sendTurn(sessionId, text)
          const failure = await waitTurn({ id: job.id, requestId, sessionId, collab: true, worktreeId: child.ws.id }, async () => {
            await guard()
          })
          if (failure) throw new Error(`分片 ${shard.id}：${failure}`)
          const answer = await readTurnReply({
            sessionId, agent: devRole, mode: 'single', promptHash: sha256(text), allowLimited: true, readLimit: '100'
          })
          if (!answer) throw new Error(`分片 ${shard.id} 回复无法核验。`)
          const current = await snapshotter(child.ws.path)
          const changes = verifyDeveloperChanges(child.baseline, current, shard.allowedPaths)
          if (!changes.ok) throw new Error(`分片 ${shard.id}：${changes.reason}`)
          return {
            shard,
            childPath: child.ws.path,
            changedFiles: changes.changedFiles,
            summary: capTail(sanitizeText(answer.reply, secrets()), 180)
          }
        }))

        await guard()
        const statuses = []
        const failures = []
        const okShards = []
        for (let i = 0; i < shards.length; i++) {
          const r = settled[i]
          if (r.status === 'fulfilled') {
            okShards.push(r.value)
            statuses.push({ id: shards[i].id, status: 'done', changedFiles: r.value.changedFiles, summary: r.value.summary })
          } else {
            const msg = r.reason instanceof StaleJob ? null : (r.reason?.message || '分片开发失败')
            if (r.reason instanceof StaleJob) throw r.reason
            failures.push(msg)
            statuses.push({ id: shards[i].id, status: 'failed', changedFiles: [], summary: capHead(sanitizeText(msg, secrets()), 180) })
          }
        }
        if (failures.length) {
          return await finishStep(suspend({ ...job.collab, shardStatuses: statuses }, failures.join('；')))
        }
        let mergedSnap = job.baseline
        let allChanged = []
        for (const item of okShards) {
          const merged = await mergeShardIntoPrimary({
            primaryPath: execWs.path,
            shardPath: item.childPath,
            changedFiles: item.changedFiles,
            shardAllowedPaths: item.shard.allowedPaths,
            rootAllowedPaths: job.collab.plan.allowedPaths,
            primaryBaseline: job.baseline,
            snapshotter
          })
          mergedSnap = merged.snapshot
          allChanged = merged.changedFiles
        }
        reviewBase = mergedSnap
        const combinedSummary = statuses.map(s => `${s.id}(${s.changedFiles.length})`).join('、')
        return await finishStep(
          afterDevelopment({ ...job.collab, shardStatuses: statuses }, { ok: true, changedFiles: allChanged }),
          '并行分片已完成：' + combinedSummary
        )
      } finally {
        await Promise.all(createdChildren.map(childId => cleanupChildWorktree({ cli, childId })))
      }
    }

    async function beginStep() {
      const { currentRole: role, round } = job.collab
      const stage = job.collab.stage === 'reworking' ? 'developing' : job.collab.stage
      if (stage === 'developing' && round === 1 && job.collab.isolation === 'worktree' &&
          Array.isArray(job.collab.plan?.shards) && job.collab.plan.shards.length >= 2) {
        return runParallelShards()
      }
      const review = stage === 'reviewing'
      let text = null
      let sessionId = null
      let reusedSession = false
      let turnIndex
      let rolledOver = false
      let accountRotated = ''

      if (!review) {
        if (stage === 'planning') {
          const fingerprint = await loadProjectFingerprint(orca.storage, ws).catch(() => null)
          text = buildPlannerPrompt({
            prompt,
            fingerprint,
            allowShards: job.collab.isolation === 'worktree',
            previewUrl: requestedPreviewUrl
          })
          const opened = await openChatWithRotation(execWs, role, undefined, accountsFor(role))
          sessionId = opened.sessionId
          accountRotated = opened.accountRotated
        } else {
          if (job.collab.reuseSession && round >= 2) {
            const deltaText = buildDeltaDeveloperPrompt({
              plan: job.collab.plan, round,
              findings: job.collab.lastVerdict?.findings,
              changedFiles: job.collab.changedFiles,
              decision
            })
            const decisionReuse = shouldReuseDevSession(job.collab.devSession, role, Buffer.byteLength(deltaText))
            if (decisionReuse.reuse) {
              reusedSession = true
              turnIndex = (job.collab.devSession.turnCount ?? 1) + 1
              sessionId = job.collab.devSession.sessionId
              text = deltaText
            } else {
              rolledOver = Boolean(job.collab.devSession?.sessionId)
              text = buildDeveloperPrompt({
                ...job.collab.plan, round,
                findings: capFindings(job.collab.lastVerdict?.findings),
                decision,
                rollover: true
              })
              const opened = await openChatWithRotation(execWs, role, undefined, accountsFor(role))
              sessionId = opened.sessionId
              accountRotated = opened.accountRotated
            }
          } else {
            text = buildDeveloperPrompt({
              ...job.collab.plan, round,
              findings: job.collab.lastVerdict?.findings,
              decision
            })
            const opened = await openChatWithRotation(execWs, role, undefined, accountsFor(role))
            sessionId = opened.sessionId
            accountRotated = opened.accountRotated
          }
        }
      }

      const pendingIntent = intent(role, round, stage)
      const step = {
        role, round, stage, sessionId, requestId: null, intentId: pendingIntent.intentId,
        ...(text ? { promptHash: sha256(text) } : {}),
        ...(reusedSession ? { reusedSession: true, turnIndex } : {}),
        ...(rolledOver ? { rolledOver: true } : {}),
        ...(accountRotated ? { accountRotated } : {}),
        startedAt: pendingIntent.at, finishedAt: null, status: review ? 'running' : 'sending', summary: ''
      }
      const collab = {
        ...job.collab,
        stage,
        ...(accountRotated ? { accountRotations: (job.collab.accountRotations ?? 0) + 1 } : {}),
        steps: [...job.collab.steps, step]
      }
      await persist({ ...job, collab, sessionId: sessionId ?? undefined, pendingIntent,
        state: review ? 'running' : 'sending', note: stageLabels[stage] })
      if (review) {
        await guard()
        return
      }
      const ownCheck = await verifySendOwnership(ws, job, expectedTreeDigest, execWs)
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
        failure = await waitTurn({ ...job, worktreeId: execWs.id }, async (state, note) => {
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
          const current = await snapshotter(execWs.path).catch(() => null)
          if (current && !equalSnapshots(job.baseline, current)) {
            nextCollab = { ...nextCollab, changedFiles: diffSnapshotPaths(job.baseline, current) }
            reason = reason + '（且规划期间工作树已改变）'
          }
        } else if (nextCollab.stage === 'developing' && nextCollab.plan) {
          const current = await snapshotter(execWs.path).catch(() => null)
          if (current) {
            const changes = verifyDeveloperChanges(job.baseline, current, nextCollab.plan.allowedPaths)
            nextCollab = { ...nextCollab, changedFiles: changes.changedFiles }
            if (!changes.ok) reason = changes.reason
          }
        }
        return finishStep(suspend(nextCollab, reason))
      }
      const current = await snapshotter(execWs.path)
      if (!matchesSnapshotBranch(current, execWs)) {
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
        let next = afterPlanning(collab, answer.reply, prompt)
        if (requestedPreviewUrl && !next.plan.previewUrl) {
          next = { ...next, plan: { ...next.plan, previewUrl: validatePreviewUrl(requestedPreviewUrl) } }
        }
        return finishStep(next, next.plan.goal)
      }
      await recoverPromptFromPlanning()
      let sentDev
      try { sentDev = JSON.parse(answer.goal.split('\n').at(-1)) } catch {}
      const planMatchesSent = !!sentDev && sentDev.round === collab.round && (
        (sentDev.delta === true || typeof sentDev.planDigest === 'string')
          ? (sentDev.planDigest === planDigest(collab.plan) &&
             sentDev.testCommand === collab.plan.testCommand &&
             isDeepStrictEqual(sentDev.allowedPaths, collab.plan.allowedPaths))
          : isDeepStrictEqual(
              { goal: sentDev.goal, allowedPaths: sentDev.allowedPaths, acceptanceCriteria: sentDev.acceptanceCriteria, testCommand: sentDev.testCommand },
              { goal: collab.plan.goal, allowedPaths: collab.plan.allowedPaths, acceptanceCriteria: collab.plan.acceptanceCriteria, testCommand: collab.plan.testCommand }
            )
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
      const step = collab.steps.at(-1)
      let nextCollab = collab
      if (collab.reuseSession) {
        const prevDev = collab.devSession
        const reused = Boolean(step?.reusedSession)
        nextCollab = {
          ...collab,
          devSession: {
            sessionId: job.sessionId,
            role: job.agent,
            turnCount: step?.turnIndex || 1,
            entryCount: answer.entryCount ?? 2,
            promptBytes: (reused && prevDev ? prevDev.promptBytes : 0) + Buffer.byteLength(answer.goal || ''),
            limited: Boolean(answer.limited),
            rollovers: (prevDev?.rollovers ?? 0) + (step?.rolledOver ? 1 : 0)
          }
        }
      }
      const summary = capTail(sanitizeText(answer.reply, secrets()), STEP_SUMMARY_LIMIT)
      return finishStep(afterDevelopment(nextCollab, changes), changes.ok ? summary : changes.reason)
    }

    async function recoverDecisionForAdjudicated() {
      if (decision || !job.collab?.adjudicated) return true
      const devStep = [...(job.collab.steps || [])].reverse()
        .find(s => s.stage === 'developing' && s.round === job.collab.round && s.sessionId && isSha256(s.promptHash))
      if (!devStep) return false
      const turn = await readTurnReply({
        sessionId: devStep.sessionId,
        agent: devStep.role,
        mode: 'collab',
        collab: job.collab,
        stepOverride: devStep,
        allowLimited: true,
        readLimit: '120'
      }).catch(() => null)
      if (!turn?.goal) return false
      try {
        const parsed = JSON.parse(turn.goal.split('\n').at(-1))
        if (typeof parsed?.decision === 'string' && parsed.decision.trim()) {
          decision = parsed.decision.trim()
          return true
        }
      } catch {}
      return false
    }

    async function runFallbackReview({ inputData, browserEvidence }) {
      const localTest = await localTestRunner({
        worktreePath: execWs.path,
        testCommand: job.collab.plan.testCommand
      })
      await guard()
      const afterTestSnap = await snapshotter(execWs.path).catch(() => null)
      if (!afterTestSnap || !matchesSnapshotBranch(afterTestSnap, execWs) || !equalSnapshots(reviewBase, afterTestSnap)) {
        throw Object.assign(new Error('降级验收期间测试命令修改了工作树文件，已挂起。'), { code: 'fallback_drift' })
      }
      const fbPrompt = buildFallbackReviewerPrompt({ ...inputData, localTest, browserEvidence })
      const fbPromptHash = sha256(fbPrompt)
      const { sessionId } = await openChatWithRotation(execWs, 'antigravity', undefined, accountsFor('antigravity'))
      const fbIntent = intent('antigravity', job.collab.round, 'reviewing')
      await persist({
        ...job,
        sessionId,
        pendingIntent: fbIntent,
        state: 'sending',
        note: '正在发送降级验收请求。',
        collab: updateStep(job.collab, { sessionId, intentId: fbIntent.intentId, promptHash: fbPromptHash, status: 'sending' })
      })
      const ownCheck = await verifySendOwnership(ws, job, snapshotDigest(reviewBase), execWs)
      if (!ownCheck.ok) {
        if (ownCheck.reason === 'drift') {
          throw Object.assign(new Error('降级验收发送前工作树发生漂移，已挂起。'), { code: 'fallback_drift' })
        }
        if (ownCheck.reason === 'targetChanged') {
          await persistBranchUncertain(ws, job, ownCheck.sameWorktree)
        }
        throw new StaleJob()
      }
      let requestId
      try {
        requestId = await sendTurn(sessionId, fbPrompt)
      } catch (err) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { uncertain: true })
      }
      await persist({
        ...job,
        requestId,
        pendingIntent: null,
        state: 'running',
        note: 'Antigravity 降级验收中',
        collab: updateStep(job.collab, { requestId, status: 'running' })
      })
      let failure
      try {
        failure = await waitTurn({ id: job.id, requestId, sessionId, collab: true, worktreeId: execWs.id }, async (state, note) => {
          if (job.state === state) await guard()
          else await persist({ ...job, state, note })
        })
      } catch (err) {
        if (err instanceof StaleJob) throw err
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { uncertain: true })
      }
      if (failure) throw new Error(failure)
      const reply = await readTurnReply({
        sessionId, agent: 'antigravity', mode: 'single', promptHash: fbPromptHash,
        allowLimited: true, readLimit: '100'
      })
      if (!reply) throw new Error(invalidReview)
      return reconcileFallbackVerdict({
        rawReply: reply.reply,
        taskId: inputData.taskId,
        round: inputData.round,
        testCommand: job.collab.plan.testCommand,
        localTest
      })
    }

    async function review() {
      const { collab, id: taskId } = job
      await recoverPromptFromPlanning()
      if (collab.adjudicated && !(await recoverDecisionForAdjudicated())) {
        return finishStep(suspend(collab, '无法核验定向返工裁决上下文，请查看改动后人工处理。'))
      }
      if (!reviewBase) {
        const current = await snapshotter(execWs.path)
        if (!matchesSnapshotBranch(current, execWs) ||
            (job.suspendedDigest && snapshotDigest(current) !== job.suspendedDigest)) {
          return finishStep(suspend(collab, '挂起期间工作树快照已变化，无法继续验收。'))
        }
        reviewBase = current
      }
      let browserEvidence = null
      let collabWithBrowser = collab
      if (collab.plan.previewUrl) {
        browserEvidence = await captureBrowserEvidence({
          cli, worktreeId: execWs.id, previewUrl: collab.plan.previewUrl
        })
        collabWithBrowser = {
          ...collab,
          browserCheck: {
            url: browserEvidence.url,
            ok: browserEvidence.ok,
            title: sanitizeText(browserEvidence.title, secrets()),
            hasErrorOverlay: browserEvidence.hasErrorOverlay,
            summary: capHead(sanitizeText(browserEvidence.summary, secrets()), 240)
          }
        }
      }
      const inputData = {
        ...collab.plan, taskId, round: collab.round, changedFiles: collab.changedFiles, decision,
        ...(browserEvidence ? { browserEvidence } : {})
      }
      let result, reviewError, rotatedAccount = ''
      try {
        if (collab.verifierMode === 'antigravity-fallback') {
          result = await runFallbackReview({ inputData, browserEvidence })
        } else {
          const promptText = buildReviewerPrompt(inputData)
          try {
            result = await reviewer({ worktreePath: execWs.path, prompt: promptText, schema: REVIEW_SCHEMA })
          } catch (err) {
            if (isQuotaError(err)) {
              const rot = await tryRotateAccount({ cli, agent: 'codex', attemptedAccounts: accountsFor('codex') })
              if (rot.rotated) {
                rotatedAccount = rot.label
                result = await reviewer({ worktreePath: execWs.path, prompt: promptText, schema: REVIEW_SCHEMA })
              } else {
                throw err
              }
            } else {
              throw err
            }
          }
        }
      } catch (error) {
        if (error instanceof StaleJob) throw error
        reviewError = error
      }
      await guard()
      const afterSnap = await snapshotter(execWs.path).catch(() => null)
      const drifted = !afterSnap || !matchesSnapshotBranch(afterSnap, execWs) || !equalSnapshots(reviewBase, afterSnap)
      collabWithBrowser = { ...job.collab, ...(collabWithBrowser.browserCheck ? { browserCheck: collabWithBrowser.browserCheck } : {}) }
      if (rotatedAccount) {
        collabWithBrowser = {
          ...collabWithBrowser,
          accountRotations: (collabWithBrowser.accountRotations ?? 0) + 1,
          steps: updateStep(collabWithBrowser, { accountRotated: rotatedAccount }).steps
        }
      }
      if (reviewError) {
        if (reviewError.uncertain) {
          return persist(uncertain(job, reviewError.message))
        }
        const isVerifierUnavailable = collab.verifierMode !== 'antigravity-fallback' &&
          (reviewError.code === 'codex_unavailable' || reviewError.code === 'codex_quota_exceeded' || isQuotaError(reviewError))
        const baseReason = reviewError.code === 'codex_quota_exceeded' || isQuotaError(reviewError)
          ? 'Codex 账号额度受限，可授权 Antigravity 降级验收或解除占用。'
          : reviewError.code === 'codex_unavailable'
            ? 'Codex 只读验收器不可用，可授权 Antigravity 降级验收或解除占用。'
            : reviewError instanceof SyntaxError ? invalidReview : reviewError.message
        const reason = drifted ? baseReason + '（且验收期间工作树快照发生漂移）' : baseReason
        if (isVerifierUnavailable && !drifted) {
          const digest = snapshotDigest(afterSnap)
          expectedTreeDigest = digest
          return finishStep(suspend(collabWithBrowser, reason, 'verifier_unavailable'), reason, { suspendedDigest: digest })
        }
        return finishStep(suspend(collabWithBrowser, reason))
      }
      if (drifted) {
        return finishStep(suspend(collabWithBrowser, '只读验收期间工作树快照发生漂移。'))
      }
      expectedTreeDigest = snapshotDigest(afterSnap)
      let next = afterReview(collabWithBrowser, taskId, result)
      if (next.stage === 'done' && browserEvidence && (!browserEvidence.ok || browserEvidence.hasErrorOverlay)) {
        const uiFinding = 'UI 预览核验未通过：' + browserEvidence.summary
        const patchedVerdict = { ...next.lastVerdict, verdict: 'FAIL', findings: [uiFinding] }
        if (next.round >= next.maxRounds) {
          const code = next.adjudicated ? 'final_limit' : 'rework_limit'
          next = suspend({ ...next, lastVerdict: patchedVerdict }, uiFinding, code)
        } else {
          next = { ...next, round: next.round + 1, stage: 'reworking', currentRole: next.developerRole || 'dsh', lastVerdict: patchedVerdict }
        }
      }
      if (next.stage === 'done' && next.isolatedWorktree) {
        next = { ...next, isolatedWorktree: { ...next.isolatedWorktree, verifiedDigest: expectedTreeDigest } }
      }
      const extra = next.stage === 'suspended' && next.suspendedCode === 'rework_limit'
        ? { suspendedDigest: expectedTreeDigest }
        : {}
      await finishStep(next, next.suspendedReason || next.lastVerdict.summary, extra)
      if (next.stage === 'done' && next.plan) {
        await saveProjectFingerprint(orca.storage, ws, keyOf(ws.id), next.plan).catch(() => {})
      }
    }

    try {
      await guard()
      if (!job.baseline) {
        if (job.collab.isolation === 'worktree') {
          const parentSnap = await snapshotter(ws.path)
          await guard()
          if (!matchesSnapshotBranch(parentSnap, ws)) {
            return await finishStep(suspend(job.collab, 'Git 分支与当前 Orca 工作树不一致。'))
          }
          const created = await createChildWorktree({
            cli, snapshotter, parentWs: ws, parentHead: parentSnap.head, jobId: job.id, suffix: 'main'
          })
          try {
            await guard()
          } catch (err) {
            await cleanupChildWorktree({ cli, childId: created.ws.id })
            throw err
          }
          execWs = created.ws
          job.baseline = created.baseline
          expectedTreeDigest = snapshotDigest(created.baseline)
          job.collab = {
            ...job.collab,
            isolatedWorktree: {
              id: created.ws.id,
              instance: created.ws.instance,
              branch: created.ws.branch,
              path: created.ws.path,
              baseHead: created.baseHead,
              applied: false,
              cleaned: false
            }
          }
        } else {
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
      }
      while (!['done', 'suspended', 'uncertain'].includes(job.state)) {
        if (!job.requestId) await beginStep()
        if (['done', 'suspended', 'uncertain'].includes(job.state)) break
        if (job.state === 'starting') { await guard(); continue }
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
      const job = currentJob(ws, await load(ws.id))
      const iw = job?.collab?.isolatedWorktree
      const targetId = iw?.id && !iw.applied && !iw.cleaned ? iw.id : ws.id
      await cli('file', 'open-changed', '--worktree', 'id:' + targetId, '--mode', 'diff', '--focus')
      return { ok: true }
    },
    onAgentStatusChanged(payload) {
      if (!payload?.sessionId) return
      if (payload.state === 'waiting' || payload.state === 'blocked') {
        sessionWaiters.get(payload.sessionId)?.onAttention?.()
      }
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
          const activeInProcess = !!job && (running.has(ws.id) || coord.recoveredActive.has(job.id) || hasNativeWait(job.id))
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
            if (running.has(ws.id) || coord.recoveredActive.has(job.id) || hasNativeWait(job.id)) return
            const collabMode = isCollabJob(job)
            const validCollab = hasValidCollab(job)
            const step = validCollab ? job.collab.steps.at(-1) : undefined
            const tainted = coord.taintedJobs.has(job.id) || coord.pendingUncertain.has(job.id) ||
              (job.instance && job.branch && hasOtherInspectCheckout(ws.id, job.instance + '\0' + job.branch))
            const isolatedReady = job.collab?.isolation !== 'worktree' ||
              Boolean(job.collab.isolatedWorktree?.id && job.collab.isolatedWorktree?.path && job.collab.isolatedWorktree?.branch)
            const resumable = !tainted && job.requestId && !job.pendingIntent && (
              collabMode
                ? (validCollab && isolatedReady && job.baseline && job.sessionId &&
                  job.agent !== 'codex' && job.agent === job.collab.currentRole &&
                  job.collab.stage !== 'reviewing' &&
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
      const [fingerprint, history] = await Promise.all([
        loadProjectFingerprint(orca.storage, ws).catch(() => null),
        loadTaskHistory(orca.storage, ws.id).catch(() => [])
      ])
      return {
        ...workspace,
        rev: raw?.rev ?? 0,
        ...(job ? { job: visible(job) } : {}),
        ...(fingerprint ? { fingerprint } : {}),
        ...(history.length ? { history } : {})
      }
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
      const isolation = req?.isolation ?? 'inplace'
      if (mode === 'collab' && !['inplace', 'worktree'].includes(isolation)) {
        throw new Error('未知隔离模式。')
      }
      const previewUrl = mode === 'collab' && typeof req?.previewUrl === 'string' && req.previewUrl.trim()
        ? validatePreviewUrl(req.previewUrl)
        : undefined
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
        let pick
        let initialCollabState = null
        if (mode === 'collab') {
          const fallbackVerifier = Boolean(req?.fallbackVerifier)
          const reuseSession = Boolean(req?.reuseSession)
          if (req?.fastTrack) {
            const ft = typeof req.fastTrack === 'object' ? req.fastTrack : {}
            const fp = await loadProjectFingerprint(orca.storage, ws).catch(() => null)
            const allowedPaths = Array.isArray(ft.allowedPaths) && ft.allowedPaths.length ? ft.allowedPaths : fp?.allowedPaths
            const testCommand = typeof ft.testCommand === 'string' && ft.testCommand.trim() ? ft.testCommand.trim() : fp?.testCommand
            const ftPreview = previewUrl || (typeof ft.previewUrl === 'string' && ft.previewUrl.trim()
              ? validatePreviewUrl(ft.previewUrl)
              : (req.fastTrack === true ? fp?.previewUrl : undefined))
            const devRole = ft.developer && members.includes(ft.developer) ? ft.developer : (ws.available.includes('dsh') ? 'dsh' : 'antigravity')
            const verifierRole = fallbackVerifier ? 'antigravity' : 'codex'
            if (devRole === 'codex' || devRole === verifierRole) {
              throw new Error('快速通道开发成员必须与验收成员分离，且不支持 Codex 自开发。')
            }
            pick = routeFastTrack(text, ws.available, Boolean(allowedPaths?.length && testCommand), devRole, fallbackVerifier)
            if (pick.error) throw new Error(pick.error)
            const goal = capUtf8(text.trim(), 240)
            initialCollabState = initialFastTrackCollab({
              goal,
              allowedPaths,
              acceptanceCriteria: [goal],
              testCommand,
              previewUrl: ftPreview,
              developer: devRole,
              isolation,
              fallbackVerifier,
              reuseSession
            })
          } else {
            if (fallbackVerifier) {
              if (!text.trim() || text.length > 8000 || text.includes('\0')) throw new Error('请输入 1 到 8000 个字符的任务。')
              const basePick = routeCollab(text, [...new Set([...ws.available, 'codex'])])
              if (basePick.error) throw new Error(basePick.error)
              pick = { agent: 'antigravity', reason: 'Antigravity 规划 → DSH 开发 → Antigravity 降级验收' }
            } else {
              pick = routeCollab(text, ws.available)
              if (pick.error) throw new Error(pick.error)
            }
            initialCollabState = initialCollab({ isolation, reuseSession, fallbackVerifier })
          }
        } else {
          pick = route(text, choice, ws.available)
          if (pick.error) throw new Error(pick.error)
          if (req.expected !== undefined && pick.agent !== req.expected) {
            throw new Error('可用成员已变化，请刷新后重新选择。')
          }
        }
        let job
        try {
          job = await commit(ws.id, stored?.id ?? '', stored?.rev ?? 0, {
            id: randomUUID(), agent: pick.agent, createdAt: Date.now(), state: 'starting', status: 'starting',
            ...(pick.effort ? { effort: pick.effort } : {}),
            instance: ws.instance, branch: ws.branch, note: pick.reason, mode, pendingIntent: null,
            collab: initialCollabState
          }, ctx?.signal, stored ?? null)
        } catch (error) {
          if (error instanceof StaleJob) throw new Error('任务记录已变化，请刷新。')
          throw error
        }
        track(ws.id, job.collab ? collaborate(ws, job, { prompt: text, previewUrl }) : launch(ws, job, text))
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
        const devRole = job.collab.developerRole || 'dsh'
        const pick = routeDecision(decision, ws.available, devRole, job.collab.verifierMode === 'antigravity-fallback')
        if (pick.error) throw new Error(pick.error)
        const targetWs = targetWorkspaceOf(ws, job)
        const current = await snapshotter(targetWs.path)
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        if (!matchesSnapshotBranch(current, targetWs)) {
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
            agent: devRole,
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
    async authorizeFallback(req, ctx) {
      if (ctx?.signal?.aborted) throw new Error('请求已取消。')
      const ws = await context()
      observeCheckout(ws)
      if (ctx?.signal?.aborted) throw new Error('请求已取消。')
      if (!same(ws, req)) throw new Error('工作区已变化，请重新确认。')
      return exclusive(ws.id, async () => {
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        const coord = getCoord()
        const job = await load(ws.id)
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        if (job?.id && (coord.pendingUncertain.has(job.id) || coord.taintedJobs.has(job.id))) {
          await markUncertain(ws.id, job, coord.pendingUncertain.get(job.id) || '工作树曾在执行期间切换，请核对后解除占用。')
          throw new Error('工作树曾在执行期间切换，请核对后解除占用。')
        }
        if (!job || job.id !== req.jobId || !canAuthorizeFallback(ws, job) || !hasValidCollab(job) ||
            !job.baseline || !isSha256(job.suspendedDigest)) {
          throw new Error('当前任务状态不支持降级验收，请刷新。')
        }
        const expectedRev = job.rev ?? 0
        const targetWs = targetWorkspaceOf(ws, job)
        const current = await snapshotter(targetWs.path)
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        if (!matchesSnapshotBranch(current, targetWs) || snapshotDigest(current) !== job.suspendedDigest) {
          throw new Error('挂起期间工作树已发生变化，无法直接继续降级验收。')
        }
        const latest = await load(ws.id)
        if (ctx?.signal?.aborted) throw new Error('请求已取消。')
        if (latest?.id && (coord.pendingUncertain.has(latest.id) || coord.taintedJobs.has(latest.id))) {
          await markUncertain(ws.id, latest, coord.pendingUncertain.get(latest.id) || '工作树曾在执行期间切换，请核对后解除占用。')
          throw new Error('工作树曾在执行期间切换，请核对后解除占用。')
        }
        if (!latest || latest.id !== job.id || (latest.rev ?? 0) !== expectedRev || !canAuthorizeFallback(ws, latest) ||
            !hasValidCollab(latest) || !latest.baseline || !isSha256(latest.suspendedDigest)) {
          throw new Error('任务记录已变化，请刷新。')
        }
        const precheck = verifyDeveloperChanges(latest.baseline, current, latest.collab.plan.allowedPaths)
        if (!precheck.ok) throw new Error(precheck.reason)
        const collab = { ...resumeWithFallbackVerifier(latest.collab), changedFiles: precheck.changedFiles }
        let next
        try {
          next = await commit(ws.id, latest.id, expectedRev, {
            ...latest,
            agent: 'antigravity',
            state: 'starting',
            note: 'Antigravity 降级验收',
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
        track(ws.id, collaborate(ws, next, {}))
        return visible(next)
      })
    },
    async applyWorktree(req) {
      const ws = await context()
      observeCheckout(ws)
      if (!same(ws, req)) throw new Error('工作区已变化，请刷新。')
      return exclusive(ws.id, async () => {
        const job = await load(ws.id)
        if (!job || job.id !== req.jobId || job.state !== 'done' || !sameCheckout(ws, job) ||
            !hasValidCollab(job) || job.collab?.stage !== 'done' || !job.collab.isolatedWorktree) {
          throw new Error('当前任务没有可应用的隔离子工作树改动。')
        }
        const iw = job.collab.isolatedWorktree
        await applyChildChangesToParent({
          parentWs: ws,
          isolatedWorktree: iw,
          changedFiles: job.collab.changedFiles,
          allowedPaths: job.collab.plan.allowedPaths,
          snapshotter
        })
        const cleaned = await cleanupChildWorktree({ cli, childId: iw.id })
        const updated = await commit(ws.id, job.id, job.rev ?? 0, {
          ...job,
          note: cleaned.cleaned ? '已应用隔离子工作树改动并清理临时子树。' : '已应用隔离子工作树改动（子工作树待手动清理）。',
          collab: {
            ...job.collab,
            isolatedWorktree: { ...iw, applied: true, cleaned: cleaned.cleaned }
          }
        })
        return visible(updated)
      })
    },
    async discardWorktree(req) {
      const ws = await context()
      observeCheckout(ws)
      if (!same(ws, req)) throw new Error('工作区已变化，请刷新。')
      return exclusive(ws.id, async () => {
        const job = await load(ws.id)
        const iw = job?.collab?.isolatedWorktree
        if (!job || job.id !== req.jobId || !iw?.id || iw.cleaned) {
          throw new Error('当前没有待清理的隔离子工作树。')
        }
        if (busy(job)) {
          throw new Error('任务仍在运行或挂起，请先解除占用后再清理隔离子工作树。')
        }
        const cleaned = await cleanupChildWorktree({ cli, childId: iw.id })
        if (!cleaned.cleaned) throw new Error(cleaned.error || '清理子工作树失败。')
        const updated = await commit(ws.id, job.id, job.rev ?? 0, {
          ...job,
          collab: { ...job.collab, isolatedWorktree: { ...iw, cleaned: true } }
        })
        return visible(updated)
      })
    },
    async exportAudit(req) {
      const ws = await context()
      observeCheckout(ws)
      if (!same(ws, req)) throw new Error('工作区已变化，请刷新。')
      const [rawJob, history] = await Promise.all([
        load(ws.id),
        loadTaskHistory(orca.storage, ws.id).catch(() => [])
      ])
      const job = currentJob(ws, rawJob)
      const safeJob = job ? visible(job) : null
      const idPart = (safeJob?.id || 'history').slice(0, 8)
      return {
        filename: `multiagent-${ws.name}-${idPart}.md`,
        markdown: formatAuditMarkdown({ ws, job: safeJob, history })
      }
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
        let nextCollab = job.collab
        const iw = job.collab?.isolatedWorktree
        if (iw?.id && !iw.cleaned && !iw.applied) {
          const cleaned = await cleanupChildWorktree({ cli, childId: iw.id })
          if (cleaned.cleaned) {
            nextCollab = { ...job.collab, isolatedWorktree: { ...iw, cleaned: true } }
          }
        }
        try {
          await commit(ws.id, job.id, job.rev ?? 0, { ...job, collab: nextCollab, state: 'released', pendingIntent: null, note: '已由用户核对。' })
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
  if (orca.grantedCapabilities?.includes?.('agent:read') && typeof orca.events?.on === 'function') {
    orca.events.on('agent.status.changed', payload => dispatcher.onAgentStatusChanged(payload))
  }
  for (const [name, handler] of Object.entries(dispatcher)) {
    if (name === 'onAgentStatusChanged') continue
    orca.panels.handle(name, async (req, ctx) => {
      try { return { value: await handler(req, ctx) } }
      catch (error) { return { error: error.message } }
    })
  }
}
