import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import {
  canAuthorizeFallback, members, routeFastTrack
} from '../orca-plugin/policy.ts'
import {
  buildDeltaDeveloperPrompt, parsePlan
} from '../orca-plugin/collab.mjs'
import { captureSnapshot } from '../orca-plugin/snapshot.mjs'
import { createDispatcher } from '../orca-plugin/worker.mjs'
import { captureBrowserEvidence, validatePreviewUrl } from '../orca-plugin/browser.mjs'
import { CONTEXT_BUDGETS, shouldReuseDevSession } from '../orca-plugin/memory.mjs'
import { runLocalTestCommand } from '../orca-plugin/accounts.mjs'

const sha = buf => createHash('sha256').update(buf).digest('hex')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

async function initRealRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'ma-v03-repo-'))
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test User')
  await mkdir(join(dir, 'src/api'), { recursive: true })
  await mkdir(join(dir, 'src/ui'), { recursive: true })
  await mkdir(join(dir, 'tests'), { recursive: true })
  await writeFile(join(dir, 'src/api/index.js'), 'export const api = () => 1\n')
  await writeFile(join(dir, 'src/ui/view.js'), 'export const view = () => "v1"\n')
  await writeFile(join(dir, 'tests/unit.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { api } from '../src/api/index.js'\ntest('api ok', () => assert.equal(api(), 1))\n")
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'init')
  return dir
}

function makeHarness({ repoDir, worktreeBase }) {
  const store = new Map()
  const calls = []
  const statusUpdates = []
  const sessions = new Map()
  const worktrees = new Map()
  let seq = 0
  const mainWs = {
    id: `repo::${repoDir}`,
    kind: 'worktree',
    name: 'demo',
    path: repoDir,
    hostId: 'local',
    branch: 'refs/heads/main',
    head: git(repoDir, 'rev-parse', 'HEAD'),
    instanceId: 'inst-main'
  }
  worktrees.set(mainWs.id, mainWs)

  const state = {
    accounts: { codex: [{ id: 'acct-1', active: true }, { id: 'acct-2', active: false }] },
    activeAccount: { codex: 'acct-1' },
    planJson: JSON.stringify({
      goal: '实现模块更新并通过单测',
      allowedPaths: ['src/api/index.js', 'tests/unit.test.mjs'],
      acceptanceCriteria: ['api 返回 2', '单测通过'],
      testCommand: 'node --test tests/unit.test.mjs'
    }),
    onDevTurn: null,
    onFallbackReview: null,
    readLimited: false,
    extraEntries: 0,
    browserSnap: 'button "Submit"\nheading "App"',
    browserEval: { href: 'http://127.0.0.1:5173/', title: 'App', readyState: 'complete', textLen: 12, errorOverlay: false },
    wsPermission: false
  }

  const cli = async (...args) => {
    calls.push(args)
    const [ns, cmd] = args
    const flag = name => {
      const i = args.indexOf(name)
      return i !== -1 ? args[i + 1] : undefined
    }
    if (ns === 'worktree' && cmd === 'show') {
      const sel = flag('--worktree') || ''
      const wt = sel.startsWith('id:')
        ? worktrees.get(sel.slice(3))
        : [...worktrees.values()].find(w => 'path:' + w.path === sel)
      return { worktree: { ...wt, head: git(wt.path, 'rev-parse', 'HEAD') } }
    }
    if (ns === 'worktree' && cmd === 'create') {
      const name = flag('--name')
      const base = flag('--base-branch')
      const childPath = join(worktreeBase, name)
      const branch = 'wt-' + name
      git(repoDir, 'worktree', 'add', '-b', branch, childPath, base)
      const wt = {
        id: `repo::${childPath}`,
        kind: 'worktree',
        name,
        path: childPath,
        hostId: 'local',
        branch: 'refs/heads/' + branch,
        head: git(childPath, 'rev-parse', 'HEAD'),
        instanceId: 'inst-' + name
      }
      worktrees.set(wt.id, wt)
      return { worktree: wt }
    }
    if (ns === 'worktree' && cmd === 'rm') {
      const sel = flag('--worktree') || ''
      const id = sel.startsWith('id:') ? sel.slice(3) : sel
      const wt = worktrees.get(id)
      if (wt) {
        git(repoDir, 'worktree', 'remove', '--force', wt.path)
        worktrees.delete(id)
      }
      return { removed: true }
    }
    if (ns === 'agent' && cmd === 'installed') {
      return { agents: members.map(id => ({ id })) }
    }
    if (ns === 'agent' && cmd === 'launch') {
      const wtId = (flag('--worktree') || '').slice(3)
      const agent = flag('--agent')
      const sid = `sess-${++seq}`
      sessions.set(sid, { agent, wtId, entries: [] })
      return { worktreeId: wtId, outcome: { kind: 'structured', sessionId: sid } }
    }
    if (ns === 'agent' && cmd === 'send') {
      const sid = (flag('--id') || '').slice('orca_session_id:'.length)
      const text = flag('--text')
      const sess = sessions.get(sid)
      const reqId = `req-${++seq}`
      sess.lastReq = reqId
      sess.entries.push({ kind: 'message', role: 'user', text })
      const wt = worktrees.get(sess.wtId)
      if (sess.agent === 'antigravity' && text.includes('只读降级验收模式')) {
        const reply = state.onFallbackReview ? await state.onFallbackReview({ text, wt }) : JSON.stringify({
          taskId: 't', round: 1, verdict: 'PASS', summary: '降级验收通过',
          findings: [], checkedFiles: ['src/api/index.js'],
          testCommand: 'node --test tests/unit.test.mjs', testStatus: 'passed',
          testExitCode: 0, passedCount: 1, failedCount: 0, cancelledCount: 0,
          testEvidence: 'ok'
        })
        sess.entries.push({ kind: 'message', role: 'assistant', text: reply })
      } else if (sess.agent === 'antigravity') {
        sess.entries.push({ kind: 'message', role: 'assistant', text: state.planJson })
      } else {
        const reply = state.onDevTurn ? await state.onDevTurn({ text, wt, sid, turn: sess.entries.filter(e => e.role === 'user').length }) : '已完成开发'
        sess.entries.push({ kind: 'message', role: 'assistant', text: reply })
      }
      return { status: 'accepted', receipt: { requestId: reqId, orcaSessionId: sid } }
    }
    if (ns === 'agent' && cmd === 'wait') {
      const reqId = args[2]
      const entry = [...sessions.entries()].find(([, s]) => s.lastReq === reqId)
      return { status: 'done', outcome: 'success', turn: 'own', requestId: reqId, orcaSessionId: entry[0] }
    }
    if (ns === 'agent' && cmd === 'read') {
      const sid = (flag('--id') || '').slice('orca_session_id:'.length)
      const sess = sessions.get(sid)
      const pad = Array.from({ length: state.extraEntries }, (_, i) => ({ kind: 'tool', name: 'read_' + i }))
      return { agent: sess.agent, orcaSessionId: sid, state: 'done', limited: state.readLimited, entries: [...sess.entries, ...pad] }
    }
    if (ns === 'account' && cmd === 'list') {
      const agent = flag('--agent')
      return { accounts: state.accounts[agent] || [] }
    }
    if (ns === 'account' && cmd === 'select') {
      const agent = flag('--agent')
      const acct = flag('--account')
      state.activeAccount[agent] = acct
      for (const a of state.accounts[agent] || []) a.active = a.id === acct
      return { ok: true }
    }
    if (ns === 'tab' && cmd === 'create') return { pageId: 'page-1' }
    if (ns === 'tab' && cmd === 'close') return { closed: true }
    if (ns === 'goto') return { ok: true }
    if (ns === 'snapshot') return { snapshot: state.browserSnap }
    if (ns === 'eval') return { value: JSON.stringify(state.browserEval) }
    if (ns === 'file' && cmd === 'open-changed') return { ok: true }
    throw new Error('unexpected cli: ' + args.join(' '))
  }

  const host = {
    storage: {
      get: async k => store.get(k),
      set: async (k, v) => store.set(k, v)
    },
    panels: { post() {} },
    log() {},
    host: {
      call: async (method, params) => {
        if (method === 'workspace.readContext') return { workspaceId: mainWs.id }
        if (method === 'workspace.list') {
          return {
            workspaces: [{
              ...mainWs,
              ...(params?.includeStatus ? { status: { state: state.wsPermission ? 'permission' : 'working' } } : {})
            }]
          }
        }
        if (method === 'statusBar.update') { statusUpdates.push(params); return { ok: true } }
        return { ok: true }
      }
    }
  }

  const binding = { id: mainWs.id, instance: mainWs.instanceId, branch: 'main' }
  return { mainWs, binding, store, calls, statusUpdates, sessions, worktrees, state, cli, host }
}

async function waitUntil(pred, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await pred()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error('waitUntil timed out')
}

test('Scheme 1: isolated child worktree protects dirty parent, lands verified files, and refuses conflicts', async t => {
  const repoDir = await initRealRepo()
  const worktreeBase = await mkdtemp(join(tmpdir(), 'ma-v03-wt-'))
  t.after(async () => {
    await rm(worktreeBase, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
  })

  // Dirty user files in parent worktree must stay untouched during isolated work
  const dirtyUntracked = join(repoDir, 'user-notes.txt')
  await writeFile(dirtyUntracked, 'user secret draft\n')
  const dirtyHashBefore = sha(await readFile(dirtyUntracked))

  const h = makeHarness({ repoDir, worktreeBase })
  h.state.onDevTurn = async ({ wt }) => {
    await writeFile(join(wt.path, 'src/api/index.js'), 'export const api = () => 2\n')
    await writeFile(join(wt.path, 'tests/unit.test.mjs'),
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { api } from '../src/api/index.js'\ntest('api ok', () => assert.equal(api(), 2))\n")
    return 'updated api to 2'
  }
  const reviewer = async ({ prompt }) => {
    const input = JSON.parse(prompt.split('\n').at(-1))
    return {
      taskId: input.taskId, round: input.round, verdict: 'PASS', summary: '隔离子树通过验收',
      findings: [], checkedFiles: input.changedFiles, testCommand: input.testCommand,
      testStatus: 'passed', testExitCode: 0, passedCount: 1, failedCount: 0, cancelledCount: 0,
      testEvidence: `${input.testCommand}\nexit code 0: 1 passed, 0 failed, 0 cancelled`
    }
  }
  const worker = createDispatcher({ host: h.host, cli: h.cli, reviewer, snapshotter: captureSnapshot })
  const submitted = await worker.submit({ ...h.binding, mode: 'collab', prompt: '把 api 改为返回 2', isolation: 'worktree', previous: '' })
  await waitUntil(async () => (await worker.inspect()).job?.state === 'done')

  const doneWs = await worker.inspect()
  assert.equal(doneWs.job.collab.stage, 'done')
  assert.equal(doneWs.job.collab.isolation, 'worktree')
  assert.equal(doneWs.job.collab.isolatedWorktree.applied, false)
  // Parent file is still v1 before applyWorktree
  assert.equal(await readFile(join(repoDir, 'src/api/index.js'), 'utf8'), 'export const api = () => 1\n')

  // diff targets isolated child worktree before apply
  await worker.diff(h.binding)
  const diffCall = h.calls.find(c => c[0] === 'file' && c[1] === 'open-changed')
  assert.equal(diffCall[3], 'id:' + doneWs.job.collab.isolatedWorktree.id)

  // Parent conflict guard: modify target file in parent, applyWorktree must refuse without overwriting
  await writeFile(join(repoDir, 'src/api/index.js'), 'export const api = () => 999\n')
  await assert.rejects(
    worker.applyWorktree({ ...h.binding, jobId: submitted.id }),
    /已有未提交修改/
  )
  assert.equal(await readFile(join(repoDir, 'src/api/index.js'), 'utf8'), 'export const api = () => 999\n')

  // Revert parent conflict file, then applyWorktree succeeds and removes child worktree
  git(repoDir, 'checkout', '--', 'src/api/index.js')
  const applied = await worker.applyWorktree({ ...h.binding, jobId: submitted.id })
  assert.equal(applied.collab.isolatedWorktree.applied, true)
  assert.equal(applied.collab.isolatedWorktree.cleaned, true)
  assert.equal(await readFile(join(repoDir, 'src/api/index.js'), 'utf8'), 'export const api = () => 2\n')
  assert.equal(sha(await readFile(dirtyUntracked)), dirtyHashBefore)
  assert.equal(h.worktrees.size, 1)
})

test('Scheme 1: parallel disjoint shards fan out & merge into primary worktree; overlapping shards rejected', async t => {
  // Overlapping shard paths must be rejected by parsePlan
  assert.throws(() => parsePlan(JSON.stringify({
    goal: '并行更新',
    allowedPaths: ['src/'],
    acceptanceCriteria: ['通过'],
    testCommand: 'npm test',
    shards: [
      { id: 'a', goal: '改全部', allowedPaths: ['src/'], acceptanceCriteria: ['ok'] },
      { id: 'b', goal: '改 UI', allowedPaths: ['src/ui/'], acceptanceCriteria: ['ok'] }
    ]
  })), /重叠/)

  const repoDir = await initRealRepo()
  const worktreeBase = await mkdtemp(join(tmpdir(), 'ma-v03-shards-'))
  t.after(async () => {
    await rm(worktreeBase, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
  })
  const h = makeHarness({ repoDir, worktreeBase })
  h.state.planJson = JSON.stringify({
    goal: '并行更新 api 与 ui 模块',
    allowedPaths: ['src/api/', 'src/ui/'],
    acceptanceCriteria: ['api 返回 1', 'ui 返回 v2'],
    testCommand: 'node --test tests/unit.test.mjs',
    shards: [
      { id: 'api', goal: '更新 api 注释', allowedPaths: ['src/api/'], acceptanceCriteria: ['api ok'] },
      { id: 'ui', goal: '更新 ui 文案', allowedPaths: ['src/ui/'], acceptanceCriteria: ['ui ok'] }
    ]
  })
  const shardPrompts = []
  h.state.onDevTurn = async ({ text, wt }) => {
    const spec = JSON.parse(text.split('\n').at(-1))
    shardPrompts.push(spec)
    if (spec.shardId === 'api') {
      await writeFile(join(wt.path, 'src/api/index.js'), '// shard-api\nexport const api = () => 1\n')
    } else if (spec.shardId === 'ui') {
      await writeFile(join(wt.path, 'src/ui/view.js'), 'export const view = () => "v2"\n')
    }
    return `shard ${spec.shardId} done`
  }
  const reviewer = async ({ worktreePath, prompt }) => {
    const input = JSON.parse(prompt.split('\n').at(-1))
    // Verify merged primary worktree contains both shards' edits
    const apiTxt = await readFile(join(worktreePath, 'src/api/index.js'), 'utf8')
    const uiTxt = await readFile(join(worktreePath, 'src/ui/view.js'), 'utf8')
    assert.match(apiTxt, /shard-api/)
    assert.match(uiTxt, /v2/)
    return {
      taskId: input.taskId, round: input.round, verdict: 'PASS', summary: '并行分片合并验收通过',
      findings: [], checkedFiles: input.changedFiles, testCommand: input.testCommand,
      testStatus: 'passed', testExitCode: 0, passedCount: 1, failedCount: 0, cancelledCount: 0,
      testEvidence: `${input.testCommand}\nexit code 0: 1 passed, 0 failed, 0 cancelled`
    }
  }
  const worker = createDispatcher({ host: h.host, cli: h.cli, reviewer, snapshotter: captureSnapshot })
  await worker.submit({ ...h.binding, mode: 'collab', prompt: '拆分 api 和 ui 模块改造', isolation: 'worktree', previous: '' })
  await waitUntil(async () => (await worker.inspect()).job?.state === 'done')

  const done = (await worker.inspect()).job
  assert.deepEqual(done.collab.changedFiles, ['src/api/index.js', 'src/ui/view.js'])
  assert.equal(done.collab.shardStatuses.length, 2)
  assert.ok(done.collab.shardStatuses.every(s => s.status === 'done'))
  // Temporary shard worktrees were cleaned up (only parent + primary child remain before apply/discard)
  assert.equal(h.worktrees.size, 2)
  assert.equal(shardPrompts.length, 2)
  // Each shard prompt stayed strictly scoped (no cross-shard leakage)
  assert.ok(Buffer.byteLength(JSON.stringify(shardPrompts[0])) < CONTEXT_BUDGETS.SHARD_PROMPT_MAX_BYTES)
  // discardWorktree cleans up primary child without mutating parent
  const discarded = await worker.discardWorktree({ ...h.binding, jobId: done.id })
  assert.equal(discarded.collab.isolatedWorktree.cleaned, true)
  assert.equal(h.worktrees.size, 1)
  assert.equal(await readFile(join(repoDir, 'src/ui/view.js'), 'utf8'), 'export const view = () => "v1"\n')
})

test('Scheme 2: quota auto-rotation, user-authorized Antigravity fallback verifier with real node --test, and Fast-Track', async t => {
  const repoDir = await initRealRepo()
  const worktreeBase = await mkdtemp(join(tmpdir(), 'ma-v03-q-'))
  t.after(async () => {
    await rm(worktreeBase, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
  })

  // Part A: Quota rotation succeeds on alternate Codex account
  const h = makeHarness({ repoDir, worktreeBase })
  h.state.onDevTurn = async ({ wt }) => {
    await writeFile(join(wt.path, 'src/api/index.js'), '// rotated\nexport const api = () => 1\n')
    return 'done'
  }
  let reviewCalls = 0
  const rotatingReviewer = async ({ prompt }) => {
    reviewCalls++
    if (reviewCalls === 1) throw Object.assign(new Error('Codex 账号额度受限。'), { code: 'codex_quota_exceeded' })
    const input = JSON.parse(prompt.split('\n').at(-1))
    return {
      taskId: input.taskId, round: input.round, verdict: 'PASS', summary: '切号后通过',
      findings: [], checkedFiles: input.changedFiles, testCommand: input.testCommand,
      testStatus: 'passed', testExitCode: 0, passedCount: 1, failedCount: 0, cancelledCount: 0,
      testEvidence: `${input.testCommand}\nexit code 0: 1 passed, 0 failed, 0 cancelled`
    }
  }
  const w1 = createDispatcher({ host: h.host, cli: h.cli, reviewer: rotatingReviewer, snapshotter: captureSnapshot })
  await w1.submit({ ...h.binding, mode: 'collab', prompt: '加注释', previous: '' })
  await waitUntil(async () => (await w1.inspect()).job?.state === 'done')
  assert.equal(h.state.activeAccount.codex, 'acct-2')
  const inspected1 = await w1.inspect()
  assert.equal(inspected1.job.collab.accountRotations, 1)
  // Scheme 5: Project fingerprint cached only after PASS!
  assert.equal(inspected1.fingerprint.testCommand, 'node --test tests/unit.test.mjs')

  // Part B: All Codex accounts exhausted -> suspend verifier_unavailable -> authorizeFallback with REAL local node --test
  git(repoDir, 'checkout', '--', '.')
  h.state.accounts.codex = [{ id: 'acct-only', active: true }]
  const exhaustedReviewer = async () => {
    throw Object.assign(new Error('Codex 账号额度受限。'), { code: 'codex_quota_exceeded' })
  }
  h.state.onFallbackReview = async ({ text }) => {
    const line = text.split('\n').find(l => l.startsWith('{"taskId":'))
    const input = JSON.parse(line)
    return JSON.stringify({
      taskId: input.taskId, round: input.round, verdict: 'PASS', summary: 'Antigravity 降级验收通过',
      findings: [], checkedFiles: input.changedFiles,
      testCommand: input.testCommand, testStatus: 'passed',
      testExitCode: 0, passedCount: 1, failedCount: 0, cancelledCount: 0, testEvidence: 'ignored-reconciled'
    })
  }
  const w2 = createDispatcher({ host: h.host, cli: h.cli, reviewer: exhaustedReviewer, snapshotter: captureSnapshot, localTestRunner: runLocalTestCommand })
  // Use Fast-Track inheriting cached project fingerprint!
  assert.ok(routeFastTrack('快速更新注释', members, true).agent === 'dsh')
  assert.ok(routeFastTrack('快速更新注释', members, false).error)
  const ftJob = await w2.submit({ ...h.binding, mode: 'collab', prompt: '快速更新注释', fastTrack: true, previous: inspected1.job.id })
  assert.equal(ftJob.collab.fastTrack, true)
  assert.equal(ftJob.collab.stage, 'developing')
  await waitUntil(async () => (await w2.inspect()).job?.state === 'suspended')

  const suspWs = await w2.inspect()
  assert.equal(suspWs.job.collab.suspendedCode, 'verifier_unavailable')
  assert.equal(canAuthorizeFallback(suspWs, suspWs.job), true)

  await w2.authorizeFallback({ ...h.binding, jobId: ftJob.id })
  await waitUntil(async () => (await w2.inspect()).job?.state === 'done')
  const fbDone = (await w2.inspect()).job
  assert.equal(fbDone.collab.verifierMode, 'antigravity-fallback')
  assert.equal(fbDone.collab.lastVerdict.verdict, 'PASS')
  assert.equal(fbDone.collab.lastVerdict.passedCount, 1)
})

test('Scheme 2 fallback blocks hallucinated PASS when real local node --test fails', async t => {
  const repoDir = await initRealRepo()
  const worktreeBase = await mkdtemp(join(tmpdir(), 'ma-v03-fb-fail-'))
  t.after(async () => {
    await rm(worktreeBase, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
  })
  const h = makeHarness({ repoDir, worktreeBase })
  let roundSeen = 0
  h.state.onDevTurn = async ({ wt }) => {
    roundSeen++
    // Round 1 breaks api(); Round 2 fixes api() with a real diff
    await writeFile(join(wt.path, 'src/api/index.js'), roundSeen === 1 ? 'export const api = () => 99\n' : '// fixed\nexport const api = () => 1\n')
    return 'dev round ' + roundSeen
  }
  // Antigravity tries to hallucinate PASS even on Round 1 when real test fails!
  h.state.onFallbackReview = async ({ text }) => {
    const line = text.split('\n').find(l => l.startsWith('{"taskId":'))
    const input = JSON.parse(line)
    return JSON.stringify({
      taskId: input.taskId, round: input.round, verdict: 'PASS', summary: 'hallucinated pass',
      findings: [], checkedFiles: input.changedFiles,
      testCommand: input.testCommand, testStatus: 'passed',
      testExitCode: 0, passedCount: 1, failedCount: 0, cancelledCount: 0, testEvidence: 'fake'
    })
  }
  const worker = createDispatcher({ host: h.host, cli: h.cli, snapshotter: captureSnapshot, localTestRunner: runLocalTestCommand })
  await worker.submit({
    ...h.binding, mode: 'collab', prompt: '测试降级硬门禁',
    fastTrack: { allowedPaths: ['src/api/index.js'], testCommand: 'node --test tests/unit.test.mjs' },
    fallbackVerifier: true, previous: ''
  })
  await waitUntil(async () => (await worker.inspect()).job?.state === 'done')
  const job = (await worker.inspect()).job
  // Round 1 hallucinated PASS was forced to FAIL -> Round 2 fixed -> PASS!
  assert.equal(job.collab.round, 2)
  assert.equal(job.collab.lastVerdict.verdict, 'PASS')
})

test('Scheme 3: same-session delta rework, automatic context-budget rollover, and instant attention signal', async t => {
  // Unit check for budget rollover policy
  assert.equal(shouldReuseDevSession({ sessionId: 's1', role: 'dsh', entryCount: 10, promptBytes: 1000, limited: false }, 'dsh', 500).reuse, true)
  assert.equal(shouldReuseDevSession({ sessionId: 's1', role: 'dsh', entryCount: 41, promptBytes: 1000, limited: false }, 'dsh', 500).reason, 'entry_budget')
  assert.equal(shouldReuseDevSession({ sessionId: 's1', role: 'dsh', entryCount: 10, promptBytes: 12000, limited: false }, 'dsh', 500).reason, 'byte_budget')
  assert.equal(shouldReuseDevSession({ sessionId: 's1', role: 'dsh', entryCount: 10, promptBytes: 1000, limited: true }, 'dsh', 500).reason, 'limited')

  const delta = buildDeltaDeveloperPrompt({
    plan: { goal: 'long goal', allowedPaths: ['src/api/index.js'], acceptanceCriteria: ['a'], testCommand: 'npm test' },
    round: 2,
    findings: Array.from({ length: 20 }, (_, i) => `很长的修复项 ${i} ` + 'x'.repeat(200)),
    changedFiles: ['src/api/index.js']
  })
  assert.ok(Buffer.byteLength(delta) <= CONTEXT_BUDGETS.DELTA_REWORK_MAX_BYTES)

  const repoDir = await initRealRepo()
  const worktreeBase = await mkdtemp(join(tmpdir(), 'ma-v03-s3-'))
  t.after(async () => {
    await rm(worktreeBase, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
  })

  // Part A: Same-session delta rework (reuses sessionId in round 2 without extra launch!)
  const h = makeHarness({ repoDir, worktreeBase })
  const devSessions = []
  h.state.onDevTurn = async ({ wt, sid, turn }) => {
    devSessions.push({ sid, turn })
    await writeFile(join(wt.path, 'src/api/index.js'), `// turn ${turn}\nexport const api = () => 1\n`)
    return 'fixed'
  }
  const failOnceReviewer = async ({ prompt }) => {
    const input = JSON.parse(prompt.split('\n').at(-1))
    if (input.round === 1) {
      return {
        taskId: input.taskId, round: 1, verdict: 'FAIL', summary: '需要补充',
        findings: ['补充边界处理'], checkedFiles: input.changedFiles, testCommand: input.testCommand,
        testStatus: 'failed', testExitCode: 1, passedCount: 0, failedCount: 1, cancelledCount: 0,
        testEvidence: `${input.testCommand}\nexit code 1: 0 passed, 1 failed, 0 cancelled`
      }
    }
    return {
      taskId: input.taskId, round: 2, verdict: 'PASS', summary: '通过',
      findings: [], checkedFiles: input.changedFiles, testCommand: input.testCommand,
      testStatus: 'passed', testExitCode: 0, passedCount: 1, failedCount: 0, cancelledCount: 0,
      testEvidence: `${input.testCommand}\nexit code 0: 1 passed, 0 failed, 0 cancelled`
    }
  }
  const w1 = createDispatcher({ host: h.host, cli: h.cli, reviewer: failOnceReviewer, snapshotter: captureSnapshot })
  await w1.submit({ ...h.binding, mode: 'collab', prompt: '测试增量复用会话', reuseSession: true, previous: '' })
  await waitUntil(async () => (await w1.inspect()).job?.state === 'done')

  assert.equal(devSessions.length, 2)
  assert.equal(devSessions[0].sid, devSessions[1].sid)
  assert.equal(devSessions[1].turn, 2)
  const devLaunches = h.calls.filter(c => c[0] === 'agent' && c[1] === 'launch' && c.includes('dsh'))
  assert.equal(devLaunches.length, 1)
  const done1 = (await w1.inspect()).job
  assert.equal(done1.collab.steps.find(s => s.round === 2 && s.stage === 'developing').reusedSession, true)

  // Part B: Automatic rollover when entryCount > 40!
  git(repoDir, 'checkout', '--', '.')
  h.state.extraEntries = 45
  devSessions.length = 0
  await w1.submit({ ...h.binding, mode: 'collab', prompt: '测试超限自动换新会话', reuseSession: true, previous: done1.id })
  await waitUntil(async () => (await w1.inspect()).job?.state === 'done')
  assert.equal(devSessions.length, 2)
  assert.notEqual(devSessions[0].sid, devSessions[1].sid)
  const done2 = (await w1.inspect()).job
  assert.equal(done2.collab.steps.find(s => s.round === 2 && s.stage === 'developing').rolledOver, true)

  // Part C: Instant attention transition via onAgentStatusChanged
  let releaseWait
  const waitGate = new Promise(r => { releaseWait = r })
  const baseCli = h.cli
  const gatedCli = async (...args) => {
    if (args[0] === 'agent' && args[1] === 'wait') {
      await waitGate
      return baseCli(...args)
    }
    return baseCli(...args)
  }
  const w3 = createDispatcher({ host: h.host, cli: gatedCli, snapshotter: captureSnapshot })
  await w3.submit({ ...h.binding, mode: 'single', prompt: '单人等待测试', choice: 'dsh', expected: 'dsh', previous: done2.id })
  await waitUntil(async () => (await w3.inspect()).job?.state === 'running')
  const runningJob = (await w3.inspect()).job
  w3.onAgentStatusChanged({ sessionId: runningJob.sessionId, state: 'blocked' })
  await waitUntil(async () => (await w3.inspect()).job?.state === 'waiting')
  assert.equal(h.statusUpdates.at(-1).icon, 'bell')
  assert.equal(h.statusUpdates.at(-1).tone, 'warning')
  releaseWait()
  await waitUntil(async () => (await w3.inspect()).job?.state === 'done')
})

test('Scheme 4: previewUrl SSRF validation, bounded browser evidence with tab cleanup, and error-overlay hard gate', async t => {
  assert.equal(validatePreviewUrl('http://localhost:3000/app'), 'http://localhost:3000/app')
  assert.equal(validatePreviewUrl('http://0.0.0.0:5173/'), 'http://127.0.0.1:5173/')
  for (const bad of [
    'https://evil.example:443', 'file:///etc/passwd', 'javascript:alert(1)',
    'http://user:pass@localhost:3000', 'http://localhost/no-port', 'http://127.0.0.1:99999'
  ]) {
    assert.throws(() => validatePreviewUrl(bad), /localhost/)
  }

  // Always closes tab even when snapshot throws, and caps digest <= 6 KiB
  const tabCalls = []
  const failingTabCli = async (...args) => {
    tabCalls.push(args)
    if (args[0] === 'tab' && args[1] === 'create') return { pageId: 'pg-9' }
    if (args[0] === 'goto') return { ok: true }
    if (args[0] === 'snapshot') throw new Error('connection refused')
    if (args[0] === 'tab' && args[1] === 'close') return { closed: true }
    return {}
  }
  const failEv = await captureBrowserEvidence({ cli: failingTabCli, worktreeId: 'wt-1', previewUrl: 'http://127.0.0.1:4173' })
  assert.equal(failEv.ok, false)
  assert.ok(tabCalls.some(c => c[0] === 'tab' && c[1] === 'close' && c.includes('pg-9')))

  const hugeCli = async (...args) => {
    if (args[0] === 'tab' && args[1] === 'create') return { pageId: 'pg-2' }
    if (args[0] === 'snapshot') return { snapshot: 'node '.repeat(5000) }
    if (args[0] === 'eval') return { value: JSON.stringify({ href: 'http://127.0.0.1:4173/', title: 'Big', readyState: 'complete', textLen: 100, errorOverlay: false }) }
    return { ok: true }
  }
  const okEv = await captureBrowserEvidence({ cli: hugeCli, worktreeId: 'wt-1', previewUrl: 'http://127.0.0.1:4173' })
  assert.equal(okEv.ok, true)
  assert.ok(Buffer.byteLength(okEv.digest) <= CONTEXT_BUDGETS.BROWSER_DIGEST_MAX_BYTES)

  // Error overlay blocks PASS in collaborate and triggers rework
  const repoDir = await initRealRepo()
  const worktreeBase = await mkdtemp(join(tmpdir(), 'ma-v03-ui-'))
  t.after(async () => {
    await rm(worktreeBase, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
  })
  const h = makeHarness({ repoDir, worktreeBase })
  let devCount = 0
  h.state.browserEval = { href: 'http://127.0.0.1:5173/', title: 'Broken', readyState: 'complete', textLen: 5, errorOverlay: true }
  h.state.onDevTurn = async ({ wt }) => {
    devCount++
    if (devCount === 2) h.state.browserEval = { href: 'http://127.0.0.1:5173/', title: 'Fixed', readyState: 'complete', textLen: 50, errorOverlay: false }
    await writeFile(join(wt.path, 'src/api/index.js'), `// ui-${devCount}\nexport const api = () => 1\n`)
    return 'ui update ' + devCount
  }
  const alwaysPassReviewer = async ({ prompt }) => {
    const input = JSON.parse(prompt.split('\n').find(l => l.startsWith('{"taskId":')))
    return {
      taskId: input.taskId, round: input.round, verdict: 'PASS', summary: '单测通过',
      findings: [], checkedFiles: input.changedFiles, testCommand: input.testCommand,
      testStatus: 'passed', testExitCode: 0, passedCount: 1, failedCount: 0, cancelledCount: 0,
      testEvidence: `${input.testCommand}\nexit code 0: 1 passed, 0 failed, 0 cancelled`
    }
  }
  const worker = createDispatcher({ host: h.host, cli: h.cli, reviewer: alwaysPassReviewer, snapshotter: captureSnapshot })
  await worker.submit({
    ...h.binding, mode: 'collab', prompt: '调整页面按钮',
    previewUrl: 'http://127.0.0.1:5173', previous: ''
  })
  await waitUntil(async () => (await worker.inspect()).job?.state === 'done')
  const done = (await worker.inspect()).job
  assert.equal(done.collab.round, 2)
  assert.equal(done.collab.browserCheck.ok, true)
})

test('Scheme 5: task history ring bounded to 12 with zero baseline/prompt leak, and Markdown audit export', async t => {
  const repoDir = await initRealRepo()
  const worktreeBase = await mkdtemp(join(tmpdir(), 'ma-v03-hist-'))
  t.after(async () => {
    await rm(worktreeBase, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
  })
  const h = makeHarness({ repoDir, worktreeBase })
  const worker = createDispatcher({ host: h.host, cli: h.cli, snapshotter: captureSnapshot })
  let prev = ''
  for (let i = 0; i < 14; i++) {
    const j = await worker.submit({ ...h.binding, mode: 'single', prompt: `SECRET_PROMPT_${i}`, choice: 'dsh', expected: 'dsh', previous: prev })
    await waitUntil(async () => (await worker.inspect()).job?.state === 'done')
    prev = j.id
  }
  const ws = await worker.inspect()
  assert.equal(ws.history.length, CONTEXT_BUDGETS.HISTORY_MAX_ITEMS)
  const serializedHistory = JSON.stringify(ws.history)
  assert.ok(!serializedHistory.includes('SECRET_PROMPT_'))
  assert.ok(!serializedHistory.includes('baseline'))

  const exported = await worker.exportAudit(h.binding)
  assert.match(exported.filename, /^multiagent-ma-v03-repo-[A-Za-z0-9_-]+-[a-f0-9-]+\.md$/)
  assert.match(exported.markdown, /# MultiAgent 任务审计报告/)
  assert.match(exported.markdown, /最近任务记录/)
  assert.ok(!exported.markdown.includes('SECRET_PROMPT_'))
  // Key 0 in storage remains the task record
  assert.ok([...h.store.keys()][0].startsWith('task.'))
})

test('Adversarial review regressions: symlink chain escape, redirect SSRF, tab hijack, verdict forgery, 0-test block, shard review step, limited reuse', async t => {
  const { symlink } = await import('node:fs/promises')
  const { syncVerifiedFiles } = await import('../orca-plugin/worktree.mjs')
  const { reconcileFallbackVerdict } = await import('../orca-plugin/accounts.mjs')
  const { parseValidatedTestCommand } = await import('../orca-plugin/collab.mjs')

  // 1. Symlink chain escape through pre-existing dstRoot symlink + atomic rollback
  const base = await mkdtemp(join(tmpdir(), 'ma-v03-sec-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const src = join(base, 'src'), dst = join(base, 'dst'), outside = join(base, 'outside')
  await mkdir(join(src, 'sub'), { recursive: true })
  await mkdir(join(dst, 'sub'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'secret.txt'), 'top-secret')
  await writeFile(join(src, 'sub/good.txt'), 'good')
  await symlink(outside, join(dst, 'escape_dir'))
  await symlink('../escape_dir/secret.txt', join(src, 'sub/pwn'))
  await assert.rejects(
    syncVerifiedFiles({ srcRoot: src, dstRoot: dst, files: ['sub/good.txt', 'sub/pwn'] }),
    /穿透|外部/
  )
  // Rollback removed sub/good.txt written earlier in the batch
  await assert.rejects(readFile(join(dst, 'sub/good.txt')))

  // 2. Browser redirect SSRF blocked & never touches unrelated user tab
  const redirectCli = async (...args) => {
    if (args[0] === 'tab' && args[1] === 'create') return { pageId: 'pg-r' }
    if (args[0] === 'eval') return { value: JSON.stringify({ href: 'http://169.254.169.254/latest', title: 'Meta', readyState: 'complete', errorOverlay: false }) }
    if (args[0] === 'snapshot') throw new Error('must not snapshot redirected host')
    return { ok: true }
  }
  const redirEv = await captureBrowserEvidence({ cli: redirectCli, worktreeId: 'wt-1', previewUrl: 'http://127.0.0.1:3000/' })
  assert.equal(redirEv.ok, false)
  assert.match(redirEv.summary, /重定向/)

  const userTabCalls = []
  const noIdCli = async (...args) => {
    userTabCalls.push(args)
    if (args[0] === 'tab' && args[1] === 'create') return {}
    if (args[0] === 'tab' && args[1] === 'list') return { tabs: [{ pageId: 'user-tab', url: 'https://docs.example.com' }] }
    return {}
  }
  const missEv = await captureBrowserEvidence({ cli: noIdCli, worktreeId: 'wt-1', previewUrl: 'http://127.0.0.1:3000/' })
  assert.equal(missEv.ok, false)
  assert.ok(!userTabCalls.some(c => c[0] === 'tab' && c[1] === 'close'))

  // 3. Fallback verdict forgery & --passWithNoTests rejected & 0-test run blocked
  assert.throws(() => parseValidatedTestCommand('npx vitest run --passWithNoTests'), /测试命令/)
  const okLocal = {
    testCommand: 'node --test tests/unit.test.mjs', testStatus: 'passed', testExitCode: 0,
    passedCount: 1, failedCount: 0, cancelledCount: 0,
    testEvidence: 'node --test tests/unit.test.mjs\nexit code 0: 1 passed, 0 failed, 0 cancelled'
  }
  assert.throws(() => reconcileFallbackVerdict({
    rawReply: JSON.stringify({ taskId: 'wrong', round: 1, verdict: 'PASS', summary: 'ok', findings: [], checkedFiles: ['a.js'] }),
    taskId: 'real', round: 1, testCommand: okLocal.testCommand, localTest: okLocal
  }))
  const contradictory = reconcileFallbackVerdict({
    rawReply: JSON.stringify({ taskId: 'real', round: 1, verdict: 'PASS', summary: 'ok', findings: ['bug'], checkedFiles: ['a.js'] }),
    taskId: 'real', round: 1, testCommand: okLocal.testCommand, localTest: okLocal
  })
  assert.deepEqual(contradictory.findings, ['bug'])

  const zeroDir = join(base, 'zero')
  await mkdir(zeroDir, { recursive: true })
  await writeFile(join(zeroDir, 'package.json'), JSON.stringify({
    name: 'zero-test-fixture',
    scripts: { test: "node -e \"console.log('No test files found')\"" }
  }))
  const zeroRes = await runLocalTestCommand({ worktreePath: zeroDir, testCommand: 'npm test' })
  assert.equal(zeroRes.testStatus, 'blocked')
  assert.equal(zeroRes.passedCount, 0)

  const silentDir = join(base, 'silent')
  await mkdir(silentDir, { recursive: true })
  await writeFile(join(silentDir, 'package.json'), JSON.stringify({
    name: 'silent-test-fixture',
    scripts: { test: "node -e \"console.log('ok done')\"" }
  }))
  const silentRes = await runLocalTestCommand({ worktreePath: silentDir, testCommand: 'npm test' })
  assert.equal(silentRes.testStatus, 'blocked')
  assert.equal(silentRes.passedCount, 0)

  // 4. Parallel shards record explicit reviewing step; fastTrack rejects codex self-dev; limited reused session succeeds
  const repoDir = await initRealRepo()
  const wtBase = await mkdtemp(join(tmpdir(), 'ma-v03-reg-'))
  t.after(async () => {
    await rm(wtBase, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
  })
  const h = makeHarness({ repoDir, worktreeBase: wtBase })
  const worker = createDispatcher({ host: h.host, cli: h.cli, snapshotter: captureSnapshot })
  await assert.rejects(
    worker.submit({ ...h.binding, mode: 'collab', prompt: 'self', fastTrack: { allowedPaths: ['src/api/index.js'], testCommand: 'npm test', developer: 'codex' }, previous: '' }),
    /分离|Codex/
  )

  h.state.planJson = JSON.stringify({
    goal: '验证并行分片步骤记录',
    allowedPaths: ['src/api/', 'src/ui/'],
    acceptanceCriteria: ['双分片通过'],
    testCommand: 'node --test tests/unit.test.mjs',
    shards: [
      { id: 'api', goal: '改 api', allowedPaths: ['src/api/'], acceptanceCriteria: ['ok'] },
      { id: 'ui', goal: '改 ui', allowedPaths: ['src/ui/'], acceptanceCriteria: ['ok'] }
    ]
  })
  h.state.onDevTurn = async ({ text, wt }) => {
    const spec = JSON.parse(text.split('\n').at(-1))
    if (spec.shardId === 'api') await writeFile(join(wt.path, 'src/api/index.js'), '// s\nexport const api = () => 1\n')
    else await writeFile(join(wt.path, 'src/ui/view.js'), 'export const view = () => "v3"\n')
    return 'ok'
  }
  const reviewer = async ({ prompt }) => {
    const input = JSON.parse(prompt.split('\n').at(-1))
    return {
      taskId: input.taskId, round: input.round, verdict: 'PASS', summary: 'pass',
      findings: [], checkedFiles: input.changedFiles, testCommand: input.testCommand,
      testStatus: 'passed', testExitCode: 0, passedCount: 1, failedCount: 0, cancelledCount: 0,
      testEvidence: `${input.testCommand}\nexit code 0: 1 passed, 0 failed, 0 cancelled`
    }
  }
  const w2 = createDispatcher({ host: h.host, cli: h.cli, reviewer, snapshotter: captureSnapshot })
  await w2.submit({ ...h.binding, mode: 'collab', prompt: '并行测试', isolation: 'worktree', previous: '' })
  await waitUntil(async () => (await w2.inspect()).job?.state === 'done')
  const j2 = (await w2.inspect()).job
  assert.ok(j2.collab.steps.some(s => s.stage === 'reviewing' && s.round === 1 && s.status === 'done'))

  // 5. Reused session where chat.limited evicts Turn 1 user message still verifies Turn 2 cleanly
  git(repoDir, 'checkout', '--', '.')
  const hLim = makeHarness({ repoDir, worktreeBase: wtBase })
  hLim.state.planJson = JSON.stringify({
    goal: '测试截断历史复用会话',
    allowedPaths: ['src/api/index.js'],
    acceptanceCriteria: ['api 正常'],
    testCommand: 'node --test tests/unit.test.mjs'
  })
  hLim.state.onDevTurn = async ({ wt, turn }) => {
    await writeFile(join(wt.path, 'src/api/index.js'), `// lim-${turn}\nexport const api = () => 1\n`)
    return 'lim ok ' + turn
  }
  const origCli = hLim.cli
  const limitedReusedCli = async (...args) => {
    const res = await origCli(...args)
    if (args[0] === 'agent' && args[1] === 'read' && res.agent === 'dsh') {
      const users = res.entries.filter(e => e.role === 'user')
      if (users.length === 2) {
        // Simulate Turn 1 evicted from the 120-entry read window
        return { ...res, limited: true, entries: res.entries.slice(-2) }
      }
    }
    return res
  }
  let limRound = 0
  const limReviewer = async ({ prompt }) => {
    limRound++
    const input = JSON.parse(prompt.split('\n').at(-1))
    if (limRound === 1) {
      return {
        taskId: input.taskId, round: 1, verdict: 'FAIL', summary: 'need fix',
        findings: ['fix lim'], checkedFiles: input.changedFiles, testCommand: input.testCommand,
        testStatus: 'failed', testExitCode: 1, passedCount: 0, failedCount: 1, cancelledCount: 0,
        testEvidence: `${input.testCommand}\nexit code 1: 0 passed, 1 failed, 0 cancelled`
      }
    }
    return {
      taskId: input.taskId, round: 2, verdict: 'PASS', summary: 'ok',
      findings: [], checkedFiles: input.changedFiles, testCommand: input.testCommand,
      testStatus: 'passed', testExitCode: 0, passedCount: 1, failedCount: 0, cancelledCount: 0,
      testEvidence: `${input.testCommand}\nexit code 0: 1 passed, 0 failed, 0 cancelled`
    }
  }
  const wLim = createDispatcher({ host: hLim.host, cli: limitedReusedCli, reviewer: limReviewer, snapshotter: captureSnapshot })
  await wLim.submit({ ...hLim.binding, mode: 'collab', prompt: '测试 limited 截断复用', reuseSession: true, previous: '' })
  await waitUntil(async () => (await wLim.inspect()).job?.state === 'done')
  const jLim = (await wLim.inspect()).job
  assert.equal(jLim.collab.round, 2)
  assert.equal(jLim.collab.steps.find(s => s.round === 2 && s.stage === 'developing').reusedSession, true)

  // 6. Second-pass regressions: multi-symlink batch escape rollback, empty href fail-closed, top-level activeAccountIdsByRuntime + needsSignIn, antigravity self-verify block, --repo on worktree create
  const batchBase = await mkdtemp(join(tmpdir(), 'ma-v03-slink-'))
  t.after(() => rm(batchBase, { recursive: true, force: true }))
  const bSrc = join(batchBase, 'src'), bDst = join(batchBase, 'dst'), bOut = join(batchBase, 'out')
  await mkdir(bSrc, { recursive: true })
  await mkdir(join(bDst, 'd'), { recursive: true })
  await mkdir(bOut, { recursive: true })
  await writeFile(join(bOut, 'secret'), 's')
  await symlink(join(bOut, 'secret'), join(bDst, 'd/esc'))
  await symlink('b/esc', join(bSrc, 'a'))
  await symlink('d', join(bSrc, 'b'))
  await assert.rejects(
    syncVerifiedFiles({ srcRoot: bSrc, dstRoot: bDst, files: ['a', 'b'] }),
    /穿透|外部/
  )
  await assert.rejects(readFile(join(bDst, 'a')))

  const emptyHrefEv = await captureBrowserEvidence({
    cli: async (...args) => args[1] === 'create' ? { pageId: 'pg-empty' }
      : args[0] === 'eval' ? { value: JSON.stringify({ href: '', title: 'X', readyState: 'complete', errorOverlay: false }) }
      : { ok: true },
    worktreeId: 'wt-1', previewUrl: 'http://127.0.0.1:3000/'
  })
  assert.equal(emptyHrefEv.ok, false)

  const { tryRotateAccount } = await import('../orca-plugin/accounts.mjs')
  const pickedAccounts = []
  const rotRes = await tryRotateAccount({
    cli: async (...args) => {
      if (args[1] === 'list') {
        return {
          activeAccountIdsByRuntime: { host: 'acct-active' },
          accounts: [
            { id: 'acct-active' },
            { id: 'acct-logged-out', needsSignIn: true },
            { id: 'acct-ready', email: 'ok@example.com' }
          ]
        }
      }
      if (args[1] === 'select') { pickedAccounts.push(args[args.indexOf('--account') + 1]); return { ok: true } }
      return {}
    },
    agent: 'codex',
    attemptedAccounts: new Set()
  })
  assert.equal(rotRes.rotated, true)
  assert.deepEqual(pickedAccounts, ['acct-ready'])
  assert.equal(canAuthorizeFallback(
    { instance: 'i', branch: 'main', available: members },
    { id: 'j', agent: 'codex', state: 'suspended', note: '', createdAt: 1, instance: 'i', branch: 'main',
      collab: { stage: 'suspended', currentRole: null, round: 1, maxRounds: 3, developerRole: 'antigravity',
        suspendedCode: 'verifier_unavailable', suspendedReason: 'x', changedFiles: [], lastVerdict: null, steps: [],
        plan: { goal: 'g', allowedPaths: ['a.js'], acceptanceCriteria: ['c'], testCommand: 'npm test' } } }
  ), false)
  assert.ok(h.calls.some(c => c[0] === 'worktree' && c[1] === 'create' && c.includes('--repo')))
})
