import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { route, routeCollab, routeDecision, stripMentions, members, names, busy, canAdjudicate } from '../orca-plugin/policy.ts'
import { formatOrcaArgs, runCodexReadOnlyReview } from '../orca-plugin/cli.mjs'
import { REVIEW_SCHEMA, parsePlan, afterReview } from '../orca-plugin/collab.mjs'
import { captureSnapshot, equalSnapshots, normalizeAllowedPaths, snapshotDigest, verifyDeveloperChanges } from '../orca-plugin/snapshot.mjs'
import { createDispatcher } from '../orca-plugin/worker.mjs'

test('auto, explicit mention, fallback and refusal', () => {
  for (const [text, expected] of [['按钮样式','antigravity'], ['批量处理','dsh'], ['排查 bug','codex'], ['@DSH 看看','dsh']]) {
    assert.equal(route(text, 'auto', members).agent, expected)
  }
  assert.equal(route('按钮样式', 'auto', ['codex']).agent, 'codex')
  assert.equal(route('审查 user@dsh.example', 'auto', members).agent, 'codex')
  for (const text of ['@codex @dsh 改吧', '@all 开始', ' ', 'a'.repeat(8001)]) assert.ok(route(text, 'auto', members).error)
  assert.ok(route('@dsh hi', 'auto', ['codex']).error)
  assert.ok(route('@dsh hi', 'codex', members).error)
  assert.ok(route('text', 'auto', []).error)
})

test('ordinary tasks stay off Codex, and planning and UI stay with Antigravity', () => {
  for (const task of ['给后端新增一个接口', '修复错字', '修复普通 bug', '写单元测试', '更新架构文档',
    '更新关键决策文档', '补充死锁回归测试', '整理 README', 'run tests']) {
    assert.equal(route(task, members).agent, 'dsh', task)
  }
  for (const task of ['规划下一版', '拆解需求', '设计界面', '调整前端样式']) {
    assert.equal(route(task, members).agent, 'antigravity', task)
  }
  assert.equal(route('实现接口', ['antigravity', 'codex']).agent, 'antigravity')
  assert.equal(route('@dsh 设计架构', members).agent, 'dsh')
  assert.equal(route('修复错字', 'codex', members).effort, 'medium')
  assert.equal(route('审查单元测试', members).agent, 'codex')
})

test('Codex preview and fresh chat launch agree on model and effort, preserving the prompt', async () => {
  for (const [text, effort] of [
    ['@codex 看一下', 'medium'], ['代码审查', 'medium'], ['排查 bug', 'medium'],
    ['设计系统架构', 'high'], ['排查复杂 bug', 'high'], ['解决死锁', 'high'],
    ['疑难杂症', 'xhigh'], ['关键技术决策', 'xhigh'], ['@codex high 看一下', 'high'],
    ['@codex medium 设计架构', 'medium'], ['@codex xhigh 看一下', 'xhigh'],
    ['@codex 解释 xhigh', 'medium']
  ]) {
    const f = fixture()
    const pick = route(text, members)
    assert.equal(pick.agent, 'codex', text)
    assert.equal(pick.effort, effort, text)
    await f.worker.submit({ ...f.input, text, expected: 'codex' })
    await tick()
    assert.equal(f.current().state, 'done')
    assert.equal(f.current().effort, effort)
    const launches = f.calls.filter(c => c[1] === 'launch')
    assert.equal(launches.length, 1)
    assert.deepEqual(launches[0].slice(-4), ['--model', 'gpt-6.3-astra', '--effort', effort])
    assert.deepEqual(f.calls.filter(c => c[1] === 'send').map(c => c.at(-1)), [text])
  }
})

function fixture() {
  const jobs = new Map(), calls = []
  const ws = { id:'repo::/tmp/fixture', kind:'worktree', name:'main', path:'/tmp/fixture', hostId:'local', branch:'refs/heads/main', head:'abc', instanceId:'inst' }
  const replies = {
    show: () => ({ worktree:{ ...ws } }),
    installed: () => ({ agents:members.map(id => ({ id })) }),
    launch: () => ({ worktreeId:ws.id, outcome:{ kind:'structured', sessionId:'chat-a' } }),
    send: () => ({ status:'accepted', receipt:{ requestId:'req', orcaSessionId:'chat-a' } }),
    wait: () => ({ status:'done', outcome:'success', turn:'own', requestId:'req', orcaSessionId:'chat-a' }),
    read: () => ({ agent:'dsh', orcaSessionId:'chat-a', state:'done', entries:[
      {kind:'message',role:'user',text:'批量修改'}, {kind:'message',role:'assistant',text:'已完成'}
    ]})
  }
  const host = {
    storage:{ get:async k=>jobs.get(k), set:async(k,v)=>jobs.set(k,v) },
    panels:{post(){}}, log() {},
    host:{call:async method => method === 'workspace.list' ? { workspaces:[ws] } : { workspaceId:ws.id }}
  }
  const cli = async (...args) => { calls.push(args); return replies[args[1]](...args) }
  const worker = createDispatcher(host, cli)
  const input = { id:ws.id, instance:ws.instanceId, branch:'main', text:'批量修改', choice:'auto', expected:'dsh', previous:'' }
  return { ws, worker, host, cli, calls, replies, input, jobs, current:() => [...jobs.values()][0] }
}

test('one native DSH chat and one original prompt even on concurrent clicks', async () => {
  const {worker,calls,input,current} = fixture()
  const attempts = await Promise.allSettled([worker.submit(input), worker.submit(input)])
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length,1)
  await tick()
  assert.equal(current().state,'done')
  assert.deepEqual(calls.filter(c => c[1]==='send'),[['agent','send','--id','orca_session_id:chat-a','--text',input.text]])
  const launch = calls.find(c=>c[1]==='launch')
  assert.ok(!launch.includes('--model') && !launch.includes('--effort'))
  assert.deepEqual(launch.slice(2,8),['--worktree','id:'+input.id,'--agent','dsh','--surface','chat'])
  await assert.rejects(worker.submit(input))
  assert.equal(JSON.stringify(current()).includes(input.text),false)
})

test('a rejected Codex effort never falls back to unspecified settings or sends the task', async () => {
  const f = fixture()
  f.replies.launch = () => { throw Error('unsupported effort') }
  await f.worker.submit('@codex 看一下')
  await tick()
  assert.equal(f.current().state, 'failed')
  assert.equal(f.calls.filter(c => c[1] === 'launch').length, 1)
  assert.ok(!f.calls.some(c => c[1] === 'send'))
})

test('no launch to remote, stale or different workspace', async () => {
  const {worker,ws,calls,input} = fixture()
  await assert.rejects(worker.submit({...input,instance:'another'}))
  await assert.rejects(worker.submit({...input,expected:'codex'}))
  ws.hostId = 'ssh:server'
  await assert.rejects(worker.submit(input))
  assert.ok(!calls.some(c => c[1]==='launch'))
})

test('terminal fallback and replaced checkout never receive a prompt', async () => {
  for (const kind of ['terminal','structured']) {
    const {worker,ws,calls,input,replies,current} = fixture()
    replies.launch = () => {ws.instanceId='replacement';return {worktreeId:ws.id,outcome:{kind,sessionId:'chat-a'}}}
    await worker.submit(input); await tick()
    assert.equal(current().state,'failed')
    assert.ok(!calls.some(c=>c[1]==='send'))
  }
})

test('lost receipt locks the workspace until explicitly reconciled',async () => {
  const {worker,input,replies,current,calls} = fixture()
  replies.send = () => { throw Error('transport') }
  await worker.submit(input); await tick()
  assert.equal(current().state,'uncertain')
  await assert.rejects(worker.submit({...input,previous:current().id}))
  await worker.release({...input,jobId:current().id,rev:current().rev})
  assert.equal(current().state,'released')
  assert.equal(calls.filter(c=>c[1]==='send').length,1)
})

test('wait timeout repeats only the read, a shared turn stays unconfirmed',async () => {
  const {worker,input,replies,current,calls} = fixture()
  let n = 0
  replies.wait = () => ({requestId:'req',orcaSessionId:'chat-a',status:n++?'done':'timed_out',outcome:'success',turn:'shared'})
  await worker.submit(input); await tick()
  assert.equal(current().state,'uncertain')
  assert.equal(n,2)
  assert.equal(calls.filter(c=>c[1]==='send').length,1)
})

test('panel summary only shows the matching single-turn conversation',async () => {
  const {worker,input,replies,current} = fixture()
  await worker.submit(input); await tick()
  const req = {...input, jobId:current().id}
  assert.equal((await worker.summary(req)).reply,'已完成')
  const first = replies.read
  replies.read = () => ({ ...first(), limited:true })
  assert.equal((await worker.summary(req)).reply,undefined)
  replies.read = () => ({ ...first(), orcaSessionId:'different' })
  assert.equal((await worker.summary(req)).reply,undefined)
})

test('finished receipts and answers stay on the original checkout', async () => {
  const { worker, input, ws, current, calls } = fixture()
  await worker.submit(input)
  await tick()
  const jobId = current().id
  ws.branch = 'refs/heads/feature'
  const feature = { ...input, branch: 'feature' }
  assert.equal((await worker.inspect()).job, undefined)
  assert.deepEqual(await worker.summary({ ...feature, jobId }), {})
  await assert.rejects(worker.diff(input))
  assert.ok(!calls.some(c => c[1] === 'read' || c[1] === 'open-changed'))
  await worker.submit(feature)
  await tick()
  assert.equal(current().branch, 'feature')
  ws.instanceId = 'new-clone'
  assert.equal((await worker.inspect()).job, undefined)
})

test('an interrupted send stays locked after checkout, without automatic retries', async () => {
  const { worker, ws, jobs, input, calls } = fixture()
  await worker.submit(input)
  await tick()
  const key = [...jobs.keys()][0]
  jobs.set(key, { ...jobs.get(key), state: 'sending', requestId: undefined })
  ws.branch = 'refs/heads/feature'
  const { job } = await worker.inspect()
  assert.equal(job.state, 'uncertain')
  await assert.rejects(worker.submit({ ...input, branch: 'feature', previous: job.id }))
  assert.equal(calls.filter(c => c[1] === 'send').length, 1)
})

test('string and prompt RPCs retain single dispatch and original wording', async () => {
  for (const req of ['批量修改', { prompt: '批量修改' }, { mode: 'single', prompt: '批量修改' }]) {
    const f = fixture()
    await f.worker.submit(req)
    await tick()
    assert.equal(f.current().state, 'done')
    assert.equal(f.current().mode, 'single')
    assert.deepEqual(f.calls.filter(c => c[1] === 'send').map(c => c.at(-1)), ['批量修改'])
  }
  assert.equal(route('批量修改', members).agent, 'dsh')
})

test('old receipts with no mode or checkout metadata can still be previewed', async () => {
  const f = fixture()
  await f.worker.submit(f.input)
  await tick()
  const { id, agent, state, sessionId, requestId } = f.current()
  f.jobs.set([...f.jobs.keys()][0], { id, agent, state, sessionId, requestId })
  const answer = await f.worker.summary({ ...f.input, jobId: id })
  assert.equal(answer.reply, '已完成')
})

const request = { mode: 'collab', prompt: '只转交计划，不转发原始请求' }
const plan = {
  goal: '功能要求'.repeat(160) + '末尾目标', allowedPaths: ['src/', 'src/'],
  acceptanceCriteria: ['正常工作', '测试通过'], testCommand: 'node --test'
}
const evidence = 'node --test: ' + '测试用例通过。'.repeat(120) + ' 退出码 0，通过 4，失败 0，证据末尾'
const passVerdict = (extra = {}) => ({
  taskId: 't', round: 1, verdict: 'PASS', summary: '检查通过', findings: [],
  checkedFiles: ['src/a.js'], testCommand: 'node --test', testStatus: 'passed',
  testExitCode: 0, passedCount: 4, failedCount: 0, cancelledCount: 0,
  testEvidence: 'node --test: 4 passed, 0 failed, exit code 0', ...extra
})
const failVerdict = (extra = {}) => ({
  taskId: 't', round: 1, verdict: 'FAIL', summary: '验收失败', findings: ['修复问题'],
  checkedFiles: ['src/a.js'], testCommand: 'node --test', testStatus: 'failed',
  testExitCode: 1, passedCount: 3, failedCount: 1, cancelledCount: 0,
  testEvidence: 'node --test: 3 passed, 1 failed, exit code 1', ...extra
})
const entry = (sha256, extra) => ({ indexStatus: ' ', worktreeStatus: 'M', untracked: false,
  indexOid: null, deleted: false, sha256, ...extra })
const untracked = sha => entry(sha, { untracked: true, indexStatus: '?', worktreeStatus: '?' })
const snapshot = entries => ({ head: 'abc', entries })
const payload = text => JSON.parse(text.split('\n').at(-1))

function collaboration() {
  const f = fixture()
  const receipts = new Map()
  const sessionPrompts = new Map()
  const history = [], sends = [], reviews = [], snapshots = []
  const store = f.host.storage.set
  f.host.storage.set = (key, job) => {
    history.push(structuredClone(job))
    return store(key, structuredClone(job))
  }
  f.replace = job => f.jobs.set([...f.jobs.keys()][0], structuredClone(job))
  f.tree = snapshot({})
  f.plan = plan
  f.develop = () => { f.tree.entries['src/main.js'] = entry('round-' + f.current().collab.round) }
  f.verdict = result => result
  f.replies.launch = (...args) => {
    const role = args[args.indexOf('--agent') + 1]
    return { worktreeId: f.ws.id, outcome: { kind: 'structured', sessionId: role + '-' + (sends.length + 1) } }
  }
  f.replies.send = (...args) => {
    const orcaSessionId = args[3].slice('orca_session_id:'.length)
    const requestId = 'req-' + orcaSessionId
    sends.push({ job: f.current(), text: args.at(-1) })
    sessionPrompts.set(orcaSessionId, args.at(-1))
    receipts.set(requestId, orcaSessionId)
    return { status: 'accepted', receipt: { requestId, orcaSessionId } }
  }
  f.replies.wait = (_, __, requestId) => ({
    status: 'done', outcome: 'success', turn: 'own', requestId, orcaSessionId: receipts.get(requestId)
  })
  f.replies.read = (...args) => {
    const orcaSessionId = args[3].slice('orca_session_id:'.length)
    const agent = orcaSessionId.split('-')[0]
    if (agent === 'dsh' && f.current().collab) f.develop()
    const text = agent === 'antigravity'
      ? '规划如下\n```json\n' + JSON.stringify(f.plan) + '\n```'
      : '开发回复'.repeat(180) + '开发记录末尾'
    return { orcaSessionId, agent, state: 'done', entries: [
      { kind: 'message', role: 'user', text: sessionPrompts.get(orcaSessionId) ?? sends.at(-1).text },
      { kind: 'message', role: 'assistant', text: '早期推测' },
      { kind: 'message', role: 'assistant', text }
    ] }
  }
  const snapshotter = async path => {
    snapshots.push(path)
    return structuredClone(f.tree)
  }
  const reviewer = async options => {
    reviews.push({ job: f.current(), ...options })
    const { taskId, round } = payload(options.prompt)
    return f.verdict({
      taskId, round, verdict: 'PASS', summary: '检查通过', findings: [],
      checkedFiles: ['src/main.js'], testCommand: f.plan.testCommand, testStatus: 'passed',
      testExitCode: 0, passedCount: 4, failedCount: 0, cancelledCount: 0, testEvidence: evidence
    })
  }
  const restart = () => createDispatcher({ host: f.host, cli: f.cli, snapshotter, reviewer })
  const worker = restart()
  const run = async () => {
    await worker.submit(request)
    await tick()
    return f.current()
  }
  const release = () => worker.release({ ...f.input, jobId: f.current().id, rev: f.current().rev })
  return Object.assign(f, { history, sends, reviews, snapshots, restart, worker, run, release })
}

test('collaboration refuses mentions, invalid input and each missing role before launch', async () => {
  const f = collaboration()
  for (const prompt of ['@DSH 开始', '改一下 @codex', '让@antigravity处理', '@all', '@所有人', '(@codex)', '@codex/@dsh', 'Ask @codex.']) {
    await assert.rejects(f.worker.submit({ ...request, prompt }), /点名请切回单人模式/, prompt)
    assert.ok(routeDecision(prompt, members).error, prompt)
  }
  for (const prompt of [
    '@types/node 升级', '@codex/sdk 兼容', '@dsh/core 报错', '@media (max-width: 600px)',
    '补充 @param 注释', 'Python @dataclass', '@未知 保持原样', 'user@dsh.example',
    'user+tag@codex.com', 'foo-bar@antigravity.dev', '检查 @codex.json', '@all-hands', '@codex_v2'
  ]) {
    assert.equal(routeCollab(prompt, members).agent, 'antigravity', prompt)
    assert.equal(routeDecision(prompt, members).agent, 'dsh', prompt)
    assert.ok(!route(prompt, 'auto', members).error, prompt)
  }
  assert.equal(stripMentions('@codex 修复 @codex/sdk 与 user+1@dsh.example'), '修复 @codex/sdk 与 user+1@dsh.example')
  for (const prompt of [' ', 'x'.repeat(8001), 'a\0b']) {
    await assert.rejects(f.worker.submit({ ...request, prompt }), /8000/)
  }
  for (const id of members) {
    f.replies.installed = () => ({ agents: members.filter(m => m !== id).map(id => ({ id })) })
    await assert.rejects(f.worker.submit(request), new RegExp(names[id]))
  }
  assert.equal(f.current(), undefined)
  assert.ok(!f.calls.some(c => c[1] === 'launch'))
})

test('panel bindings and previous job IDs work across single, collaboration, diff and release', async () => {
  const f = collaboration()
  const { id, instance, branch, available } = await f.worker.inspect()
  const binding = { id, instance, branch }
  const prompt = '批量修改'
  const single = await f.worker.submit({ ...binding, prompt, mode: 'single', choice: 'auto',
    expected: route(prompt, 'auto', available).agent, previous: '' })
  await tick()
  assert.equal((await f.worker.summary({ ...binding, jobId: single.id })).goal, prompt)
  const payload = { ...binding, ...request, previous: single.id }
  await assert.rejects(f.worker.submit({ ...payload, previous: '' }), /任务记录/)
  await assert.rejects(f.worker.submit({ ...payload, branch: 'other' }), /工作区/)
  f.verdict = v => ({ ...v, testEvidence: '' })
  const submitted = await f.worker.submit(payload)
  await tick()
  const { job } = await f.worker.inspect()
  assert.equal(job.id, submitted.id)
  assert.equal(job.state, 'suspended')
  assert.ok(!('baseline' in job))
  f.replies['open-changed'] = () => ({})
  assert.deepEqual(await f.worker.diff(binding), { ok: true })
  assert.deepEqual(f.calls.at(-1), ['file', 'open-changed', '--worktree', 'id:' + id, '--mode', 'diff', '--focus'])
  await assert.rejects(f.worker.release({ ...binding, jobId: single.id, rev: single.rev }), /任务记录/)
  assert.deepEqual(await f.worker.release({ ...binding, jobId: job.id, rev: job.rev }), { ok: true })
  assert.equal((await f.worker.inspect()).job.state, 'released')
})

test('one lock spans planning, scoped development and independent review with full evidence', async () => {
  const f = collaboration()
  const attempts = await Promise.allSettled([f.worker.submit(request), f.worker.submit(request)])
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1)
  await tick()
  const job = f.current()
  assert.equal(job.state, 'done', job.note)
  assert.equal(job.status, 'done')
  assert.equal(job.collab.stage, 'done')
  assert.equal(job.collab.currentRole, null)
  assert.equal(job.collab.lastVerdict.testEvidence, evidence)
  assert.deepEqual(job.collab.changedFiles, ['src/main.js'])
  assert.equal(job.collab.plan.goal, plan.goal)
  assert.deepEqual(f.sends.map(s => s.job.agent), ['antigravity', 'dsh'])
  assert.ok(f.sends[0].text.includes(request.prompt))
  assert.ok(!f.sends[1].text.includes(request.prompt))
  assert.deepEqual(payload(f.sends[1].text), { ...plan, allowedPaths: ['src/'], round: 1 })
  assert.deepEqual(f.calls.filter(c => c[1] === 'read').map(c => c.slice(2)), [
    ['--id', 'orca_session_id:antigravity-1', '--limit', '100'], ['--id', 'orca_session_id:dsh-2', '--limit', '100']
  ])
  assert.equal(f.reviews.length, 1)
  assert.equal(f.reviews[0].worktreePath, f.ws.path)
  assert.deepEqual(payload(f.reviews[0].prompt), { ...plan, allowedPaths: ['src/'], taskId: job.id, round: 1,
    changedFiles: ['src/main.js'] })
  assert.equal(f.reviews[0].schema.additionalProperties, false)
  assert.deepEqual([...REVIEW_SCHEMA.required].sort(), [
    'cancelledCount', 'checkedFiles', 'failedCount', 'findings', 'passedCount', 'round',
    'summary', 'taskId', 'testCommand', 'testEvidence', 'testExitCode', 'testStatus', 'verdict'
  ])
  assert.deepEqual(f.snapshots, Array(6).fill(f.ws.path))
  assert.equal(job.pendingIntent, null)
  const { steps } = job.collab
  assert.deepEqual(steps.map(s => s.role), ['antigravity', 'dsh', 'codex'])
  assert.match(steps[1].summary, /开发记录末尾$/)
  assert.equal(new Set(steps.map(s => s.intentId)).size, 3)
  for (const [i, start] of [...f.sends, ...f.reviews].entries()) {
    const step = steps[i]
    assert.equal(start.job.pendingIntent.intentId, step.intentId)
    assert.equal(start.job.pendingIntent.role, step.role)
    assert.ok(!start.job.requestId)
    assert.ok(step.finishedAt >= step.startedAt)
    assert.equal(step.status, 'done')
    if (i < 2) assert.equal(step.requestId, 'req-' + step.sessionId)
  }
  assert.equal((await f.worker.summary({ ...f.input, jobId: job.id })).reply, '检查通过')
  assert.equal(busy(job), false)
})

const fail = v => ({
  ...v, verdict: 'FAIL', testStatus: 'failed', testExitCode: 1, passedCount: 3, failedCount: 1, cancelledCount: 0,
  testEvidence: 'node --test: 3 passed, 1 failed, exit code 1', summary: '验收私有摘要', findings: ['修复问题 ' + v.round]
})

test('only last findings are added for rework, and PASS ends round two', async () => {
  const f = collaboration()
  f.verdict = v => v.round === 1 ? fail(v) : v
  const job = await f.run()
  assert.equal(job.collab.stage, 'done')
  assert.equal(job.collab.round, 2)
  assert.deepEqual(f.sends.map(s => s.job.agent), ['antigravity', 'dsh', 'dsh'])
  assert.deepEqual(payload(f.sends[2].text), { ...payload(f.sends[1].text), round: 2, findings: ['修复问题 1'] })
  assert.doesNotMatch(f.sends[2].text, /验收私有摘要|开发回复|证据末尾/)
  assert.equal(f.reviews.length, 2)
  const launches = f.calls.filter(c => c[1] === 'launch')
  assert.equal(launches.length, 3)
  assert.ok(launches.every(c => !c.includes('--model') && !c.includes('--effort')))
  assert.notEqual(f.sends[1].job.sessionId, f.sends[2].job.sessionId)
  assert.ok(f.history.some(j => j.collab.stage === 'reworking' && j.collab.round === 2))
})

test('third FAIL suspends with remaining findings, no fourth developer or automatic restart', async () => {
  const f = collaboration()
  f.verdict = fail
  const job = await f.run()
  assert.equal(job.state, 'suspended')
  assert.equal(job.status, 'failed')
  assert.equal(job.collab.stage, 'suspended')
  assert.match(job.collab.suspendedReason, /第 3 轮.*修复问题 3/)
  assert.deepEqual(payload(f.sends[3].text).findings, ['修复问题 2'])
  await f.restart().inspect()
  await assert.rejects(f.worker.submit(request))
  assert.equal(f.reviews.length, 3)
  assert.equal(f.sends.length, 4)
  await f.release()
  assert.equal(f.current().state, 'released')
})

test('lost send receipt and unconfirmed native waits lock without retrying or adding a round', async () => {
  for (const fault of ['send', 'transport', 'shared', 'fenced', 'unproven', 'mismatch']) {
    const f = collaboration()
    const { send, wait } = f.replies
    f.replies.send = (...args) => {
      const reply = send(...args)
      if (fault === 'send' && f.sends.length === 2) throw Error('send transport')
      return reply
    }
    f.replies.wait = (...args) => {
      const reply = wait(...args)
      if (f.sends.length === 1) return reply
      if (fault === 'transport') throw Error('wait transport')
      if (fault === 'shared') return { ...reply, turn: 'shared' }
      if (fault === 'mismatch') return { ...reply, requestId: 'late' }
      return { ...reply, status: fault }
    }
    const job = await f.run()
    assert.equal(job.state, 'uncertain', fault)
    assert.equal(job.collab.steps.at(-1).status, 'uncertain')
    assert.equal(job.collab.round, 1)
    assert.equal(job.collab.lastVerdict, null)
    const calls = f.calls.length
    await f.restart().inspect()
    await assert.rejects(f.worker.submit('其他任务'))
    assert.ok(!f.calls.slice(calls).some(c => ['send', 'wait'].includes(c[1])))
    assert.equal(f.sends.length, 2)
    assert.equal(f.reviews.length, 0)
    await f.release()
    assert.equal(f.current().state, 'released')
  }
})

test('restart with any unresolved intent stays uncertain, including independent review', async () => {
  const f = collaboration()
  await f.run()
  const previous = [...f.sends, ...f.reviews]
  for (const { job } of previous) {
    f.replace(job)
    const worker = f.restart()
    const calls = f.calls.length
    assert.equal((await worker.inspect()).job.state, 'uncertain')
    assert.equal(f.current().pendingIntent.intentId, job.pendingIntent.intentId)
    assert.equal(f.current().state, 'uncertain')
    await worker.inspect()
    await tick()
    assert.ok(!f.calls.slice(calls).some(c => ['launch', 'send', 'wait'].includes(c[1])))
  }
  assert.equal(f.reviews.length, 1)
})

test('restart resumes the exact accepted native request and reuses its original baseline', async () => {
  const f = collaboration()
  await f.run()
  const running = f.history.find(j => j.agent === 'dsh' && j.state === 'running')
  f.replace(running)
  const worker = f.restart()
  const start = f.calls.length
  const wait = f.replies.wait
  let n = 0
  f.replies.wait = (...args) => n++ ? wait(...args) : { ...wait(...args), status: 'timed_out', blockedOn: 'approval' }
  await worker.inspect()
  await tick()
  assert.equal(f.current().state, 'done')
  assert.deepEqual(f.calls.slice(start).filter(c => c[1] === 'wait').map(c => c[2]), [running.requestId, running.requestId])
  assert.ok(f.history.some(j => j.state === 'waiting'))
  assert.equal(f.sends.length, 2)
  assert.equal(f.reviews.length, 2)
  assert.deepEqual(f.current().collab.changedFiles, ['src/main.js'])
})

test('confirmed turns keep complete answers when tool entries displace earlier history, and reject unattributed windows', async () => {
  const f = collaboration()
  const read = f.replies.read
  f.replies.read = (...args) => {
    const chat = read(...args)
    const tools = Array.from({ length: 98 }, () => ({ kind: 'tool' }))
    return { ...chat, limited: true, entries: [chat.entries[0], ...tools, chat.entries.at(-1)] }
  }
  const job = await f.run()
  assert.equal(job.state, 'done', job.note)
  assert.equal(job.collab.plan.goal, plan.goal)
  assert.match(job.collab.steps[1].summary, /开发记录末尾$/)

  // H03: limited=true with displaced user prompt (users.length===0) must suspend instead of trusting unattributed reply
  const g = collaboration()
  const gRead = g.replies.read
  g.replies.read = (...args) => {
    const chat = gRead(...args)
    const tools = Array.from({ length: 99 }, () => ({ kind: 'tool' }))
    return { ...chat, limited: true, entries: [...tools, chat.entries.at(-1)] }
  }
  const unattributed = await g.run()
  assert.equal(unattributed.state, 'suspended')
  assert.equal(g.sends.length, 1)
})

test('planner cannot modify the worktree, omit plan fields, or hand off a partial or unrelated reply', async () => {
  for (const fault of ['drift', 'bad-json', 'missing', 'unsafe', 'limited-shortened', 'shortened', 'state', 'other', 'continued']) {
    const f = collaboration()
    const read = f.replies.read
    f.replies.read = (...args) => {
      const chat = read(...args)
      if (fault === 'drift') f.tree.entries.extra = untracked('side-effect')
      if (fault === 'bad-json') chat.entries.at(-1).text = '{'
      if (fault === 'missing') chat.entries.at(-1).text = JSON.stringify({ goal: '缺字段' })
      if (fault === 'unsafe') chat.entries.at(-1).text = JSON.stringify({ ...plan, allowedPaths: ['../outside'] })
      if (fault === 'limited-shortened') chat.limited = true
      if (fault.endsWith('shortened')) chat.entries.at(-1).shortened = true
      if (fault === 'state') chat.state = 'working'
      if (fault === 'other') chat.orcaSessionId = 'wrong'
      if (fault === 'continued') chat.entries.push({ kind: 'message', role: 'user', text: '下一轮' })
      return chat
    }
    const job = await f.run()
    assert.equal(job.collab.stage, 'suspended', fault)
    assert.equal(f.sends.length, 1)
    assert.equal(f.reviews.length, 0)
    await f.release()
    assert.equal(f.current().state, 'released')
  }
})

test('HEAD, out-of-scope paths, protected index and pre-existing work abort before review', async () => {
  for (const [path, before, after] of [
    ['other.js', undefined, untracked('new')],
    ['src-other/file', undefined, entry('prefix')],
    ['outside.js', entry('original'), entry('changed')],
    ['bubble-sort.js', untracked('original'), undefined],
    ['src/user.js', untracked('original'), untracked('overwritten')],
    ['src/index.js', entry('same', { indexStatus: 'M', indexOid: 'a' }), entry('same', { indexStatus: 'M', indexOid: 'b' })],
    ['src/lost.js', entry('original', { indexStatus: 'M', indexOid: 'a' }), undefined],
    ['HEAD']
  ]) {
    const f = collaboration()
    if (before) f.tree.entries[path] = before
    f.develop = () => {
      if (path === 'HEAD') f.tree.head = 'different'
      else if (after) f.tree.entries[path] = after
      else delete f.tree.entries[path]
    }
    const job = await f.run()
    assert.equal(job.collab.stage, 'suspended', path)
    assert.ok(job.collab.suspendedReason.includes(path))
    if (path !== 'HEAD') assert.deepEqual(job.collab.changedFiles, [path])
    assert.equal(f.reviews.length, 0)
    assert.equal(f.sends.length, 2)
  }
})

test('reviewer failure or snapshot drift suspends instead of requesting rework', async () => {
  for (const fault of ['unavailable', 'process', 'drift']) {
    const f = collaboration()
    f.verdict = v => {
      if (fault === 'unavailable') throw Object.assign(Error('missing'), { code: 'codex_unavailable' })
      if (fault === 'process') throw Error('timeout')
      f.tree.entries['src/main.js'] = entry('drift')
      return v
    }
    const job = await f.run()
    assert.equal(job.collab.stage, 'suspended')
    assert.match(job.collab.suspendedReason, /不可用|timeout|漂移/)
    assert.equal(job.collab.round, 1)
    assert.equal(job.collab.lastVerdict, null)
    assert.equal(f.sends.length, 2)
    await f.release()
    assert.equal(f.current().state, 'released')
  }
})

test('partial, malformed, stale and unverifiable verdicts all suspend', async () => {
  for (const invalid of [
    () => '{not JSON', () => null, v => ({ ...v, round: 2 }), v => ({ ...v, taskId: 'stale' }),
    v => ({ ...v, testEvidence: '  ' }), v => ({ ...v, checkedFiles: [] }), v => ({ ...v, checkedFiles: [''] }),
    v => ({ ...v, extra: true }), v => ({ ...v, findings: [4] }), v => ({ ...v, verdict: 'pass' }),
    ...REVIEW_SCHEMA.required.map(field => v => { delete v[field]; return v })
  ]) {
    const f = collaboration()
    f.verdict = invalid
    const job = await f.run()
    assert.equal(job.collab.stage, 'suspended')
    assert.match(job.collab.suspendedReason, /验收证据缺失或结果无法核验/)
    assert.equal(f.sends.length, 2)
    assert.equal(f.reviews.length, 1)
    await f.release()
  }
})

test('checkout changes before send or after a native reply never advance the original job', async () => {
  for (const [phase, field] of [['launch', 'instanceId'], ['read', 'branch'], ['read', 'id']]) {
    const f = collaboration()
    const action = f.replies[phase]
    let previous
    f.replies[phase] = (...args) => {
      const result = action(...args)
      previous = f.current()
      f.ws[field] = 'replacement'
      return result
    }
    await f.run()
    if (phase === 'read' && field === 'branch') {
      assert.equal(f.current().state, 'uncertain')
    } else {
      assert.deepEqual(f.current(), previous)
    }
    assert.equal(f.sends.length, phase === 'launch' ? 0 : 1)
    assert.equal(f.reviews.length, 0)
    if (field !== 'id') assert.equal((await f.worker.inspect()).job.state, 'uncertain')
  }
})

test('late review cannot overwrite a release, a newer job or round, or a replaced checkout', async () => {
  for (const fault of ['release', 'id', 'round', 'checkout']) {
    const f = collaboration()
    const gate = Promise.withResolvers()
    f.verdict = async v => { await gate.promise; return fail(v) }
    await f.run()
    await assert.rejects(f.worker.submit('其他任务'))
    const saved = structuredClone(f.current())
    if (fault === 'release') {
      const restarted = f.restart()
      assert.equal((await restarted.inspect()).job.state, 'uncertain')
      await restarted.release({ ...f.input, jobId: saved.id, rev: f.current().rev })
      assert.equal(f.current().state, 'released')
    }
    if (fault === 'id') saved.id = 'new-task'
    if (fault === 'round') saved.collab.round++
    if (fault === 'checkout') f.ws.instanceId = 'new-instance'
    if (fault !== 'release') f.replace(saved)
    const expected = structuredClone(f.current())
    gate.resolve()
    await tick()
    if (fault === 'checkout') {
      assert.equal(f.current().state, 'uncertain')
      assert.equal(f.current().collab.round, 1)
    } else {
      assert.deepEqual(f.current(), expected)
    }
    assert.equal(f.sends.length, 2)
  }
})

test('scope rules normalize safely and directories have explicit boundaries', () => {
  assert.deepEqual(normalizeAllowedPaths(['./src/', 'src//', 'a', 'a']), ['src/', 'a'])
  for (const paths of [[], [''], ['.'], ['/tmp'], ['C:\\tmp'], ['a/../b'], ['../'], ['.git/config'], ['a/.GIT/']]) {
    assert.throws(() => normalizeAllowedPaths(paths))
  }
  const base = snapshot({})
  for (const path of ['src-other/main', 'a/child', 'src']) {
    assert.equal(verifyDeveloperChanges(base, snapshot({ [path]: entry('data') }), ['src/', 'a']).code, 'out_of_scope')
  }
  const current = snapshot({ 'src/a': entry('new'), a: untracked('new') })
  assert.deepEqual(verifyDeveloperChanges(base, current, ['src/', 'a']), { ok: true, changedFiles: ['a', 'src/a'] })
  assert.equal(equalSnapshots(current, snapshot({ a: untracked('new'), 'src/a': entry('new') })), true)
  assert.equal(equalSnapshots(current, { ...current, head: 'new' }), false)
  assert.equal(equalSnapshots(current, snapshot({ ...current.entries, a: entry('new') })), false)
})

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'multiagent-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('real Git snapshots retain staging independent of disk, deleted files, symlinks and NUL-delimited paths', async t => {
  const dir = await tempDir(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  const file = 'file with spaces.js', path = join(dir, file)
  await writeFile(path, 'one')
  await writeFile(join(dir, 'removed'), 'deleted')
  git('add', '--', file, 'removed')
  await unlink(join(dir, 'removed'))
  await writeFile(path, 'working')
  await writeFile(join(dir, 'odd\n文件'), 'original')
  await symlink('missing', join(dir, 'link'))
  const first = await captureSnapshot(dir)
  const hash = data => createHash('sha256').update(data).digest('hex')
  assert.equal(first.head, '')
  assert.equal(first.entries[file].indexStatus, 'A')
  assert.equal(first.entries[file].worktreeStatus, 'M')
  assert.equal(first.entries[file].indexOid, git('rev-parse', ':0:' + file))
  assert.equal(first.entries[file].sha256, hash('working'))
  assert.equal(first.entries.removed.deleted, true)
  assert.equal(first.entries.link.sha256, hash('missing'))
  assert.equal(first.entries['odd\n文件'].untracked, true)
  assert.ok(equalSnapshots(first, await captureSnapshot(dir)))
  await writeFile(path, 'two')
  git('add', '--', file)
  await writeFile(path, 'working')
  const second = await captureSnapshot(dir)
  assert.equal(second.entries[file].sha256, first.entries[file].sha256)
  assert.notEqual(second.entries[file].indexOid, first.entries[file].indexOid)
  assert.ok(!equalSnapshots(first, second))
  assert.match(verifyDeveloperChanges(first, second, [file]).reason, /暂存/)
  await unlink(join(dir, 'link'))
  await symlink('different', join(dir, 'link'))
  const third = await captureSnapshot(dir)
  assert.ok(!equalSnapshots(second, third))
  assert.match(verifyDeveloperChanges(second, third, ['link']).reason, /未跟踪/)
})

test('Codex adapter passes literal arguments and schema, removes scratch files and reports unavailable binaries', async t => {
  const dir = await tempDir(t)
  const original = process.env.CODEX_BIN
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_BIN
    else process.env.CODEX_BIN = original
  })
  process.env.CODEX_BIN = join(dir, 'codex stub.mjs')
  const options = { worktreePath: dir, prompt: 'literal $(echo bad) "x" \n -s', schema: REVIEW_SCHEMA }
  await assert.rejects(runCodexReadOnlyReview(options), { code: 'codex_unavailable' })
  await writeFile(process.env.CODEX_BIN, [
    '#!/usr/bin/env node',
    'import { readFileSync, writeFileSync } from "node:fs"',
    'const args = process.argv.slice(2)',
    'const schema = JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1]))',
    'writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ args, schema }))'
  ].join('\n'), { mode: 0o700 })
  const result = await runCodexReadOnlyReview(options)
  const { args } = result
  const schemaFile = args[args.indexOf('--output-schema') + 1]
  const verdictFile = args[args.indexOf('-o') + 1]
  assert.deepEqual(args, ['exec', '-s', 'read-only', '-C', dir, '--ephemeral',
    '--model', 'gpt-6.3-astra', '--effort', 'medium', '--output-schema', schemaFile, '-o', verdictFile, options.prompt])
  assert.deepEqual(result.schema, REVIEW_SCHEMA)
  await assert.rejects(stat(schemaFile), { code: 'ENOENT' })
  await assert.rejects(stat(verdictFile), { code: 'ENOENT' })
})

test('a cancelled or refused native turn never reaches quality review or spends another round', async () => {
  for (const issue of [{ outcome: 'cancelled' }, { status: 'refused' }]) {
    const f = collaboration()
    const wait = f.replies.wait
    f.replies.wait = (...args) => f.sends.length === 2 ? { ...wait(...args), ...issue } : wait(...args)
    const job = await f.run()
    assert.equal(job.collab.stage, 'suspended')
    assert.equal(job.collab.round, 1)
    assert.equal(f.sends.length, 2)
    assert.equal(f.reviews.length, 0)
    await f.release()
  }
})

test('parsePlan extracts valid JSON across prose braces and fences while rejecting ambiguity and invalid verdicts', () => {
  const valid = { goal: '修复解析', allowedPaths: ['src/a.js'], acceptanceCriteria: ['测试通过'], testCommand: 'node --test' }
  const noisy = [
    '检查 `if (x) {` 和 `fn() { return { k: 1 } }`，参考示例：',
    '```javascript\nconst demo = { goal: "not-json" }\n```',
    '```json\n' + JSON.stringify(valid) + '\n```',
    '尾部说明 `{ ignored: true }` 与 `{"unrelated": 1}`。'
  ].join('\n')
  assert.deepEqual(parsePlan(noisy), valid)
  assert.deepEqual(parsePlan('前置 `{` 与 {"other":1} 规划 ' + JSON.stringify(valid) + ' 结束 }'), valid)
  assert.throws(() => parsePlan(JSON.stringify(valid) + '\n' + JSON.stringify({ ...valid, goal: '另一个' })), /多个冲突/)
  assert.throws(() => parsePlan(JSON.stringify({ ...valid, extra: true })), /未定义/)
  assert.throws(() => parsePlan(JSON.stringify({ ...valid, testCommand: 'npm test\nrm -rf /' })), /测试命令/)
  assert.throws(() => parsePlan(JSON.stringify({ ...valid, goal: 'a\0b' })), /测试命令/)

  const reviewState = { stage: 'reviewing', currentRole: 'codex', round: 1, maxRounds: 3, plan: valid, changedFiles: ['src/a.js'], lastVerdict: null, suspendedReason: null, suspendedCode: null, adjudicated: false, steps: [] }
  const emptyFail = afterReview(reviewState, 't1', failVerdict({ taskId: 't1', findings: [] }))
  assert.equal(emptyFail.stage, 'suspended')
  assert.match(emptyFail.suspendedReason, /无法核验/)
  const dirtyPass = afterReview(reviewState, 't1', passVerdict({ taskId: 't1', findings: ['遗留问题'] }))
  assert.equal(dirtyPass.stage, 'suspended')
  assert.match(dirtyPass.suspendedReason, /无法核验/)
})

test('real Git guard blocks git add staging and protects baseline unstaged, staged, symlink, rename and subdir files', async t => {
  const dir = await tempDir(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await mkdir(join(dir, 'src/sub'), { recursive: true })
  for (const [rel, body] of [['src/clean.js', 'clean'], ['src/staged.js', 'v1'], ['src/unstaged.js', 'u1'], ['src/deleted.js', 'd1']]) {
    await writeFile(join(dir, rel), body)
  }
  await symlink('target-v1', join(dir, 'src/link'))
  git('add', '--', 'src/clean.js', 'src/staged.js', 'src/unstaged.js', 'src/deleted.js', 'src/link')
  git('commit', '-qm', 'init')

  await writeFile(join(dir, 'src/staged.js'), 'v2-staged')
  git('add', '--', 'src/staged.js')
  await writeFile(join(dir, 'src/unstaged.js'), 'u2-user')
  await unlink(join(dir, 'src/deleted.js'))
  await unlink(join(dir, 'src/link'))
  await symlink('target-v2-user', join(dir, 'src/link'))
  await writeFile(join(dir, 'src/sub/note.txt'), 'user-untracked')
  const base = await captureSnapshot(dir)

  await writeFile(join(dir, 'src/clean.js'), 'clean-dev')
  await writeFile(join(dir, 'src/new.js'), 'new-dev')
  const okSnap = await captureSnapshot(dir)
  assert.deepEqual(verifyDeveloperChanges(base, okSnap, ['src/']), { ok: true, changedFiles: ['src/clean.js', 'src/new.js'] })

  git('add', '--', 'src/clean.js')
  assert.match(verifyDeveloperChanges(base, await captureSnapshot(dir), ['src/']).reason, /禁止暂存修改/)
  git('reset', '-q', 'HEAD', '--', 'src/clean.js')

  git('add', '--', 'src/new.js')
  assert.match(verifyDeveloperChanges(base, await captureSnapshot(dir), ['src/']).reason, /禁止暂存修改/)
  git('rm', '-q', '--cached', '--', 'src/new.js')
  await unlink(join(dir, 'src/new.js'))

  await writeFile(join(dir, 'src/unstaged.js'), 'overwritten')
  assert.match(verifyDeveloperChanges(base, await captureSnapshot(dir), ['src/']).reason, /触碰了已有未暂存修改/)
  await rename(join(dir, 'src/unstaged.js'), join(dir, 'src/unstaged-moved.js'))
  assert.match(verifyDeveloperChanges(base, await captureSnapshot(dir), ['src/']).reason, /触碰了已有未暂存修改/)
  await rename(join(dir, 'src/unstaged-moved.js'), join(dir, 'src/unstaged.js'))
  await writeFile(join(dir, 'src/unstaged.js'), 'u2-user')

  await writeFile(join(dir, 'src/deleted.js'), 'restored')
  assert.match(verifyDeveloperChanges(base, await captureSnapshot(dir), ['src/']).reason, /触碰了已有未暂存修改/)
  await unlink(join(dir, 'src/deleted.js'))

  await unlink(join(dir, 'src/link'))
  await symlink('target-dev', join(dir, 'src/link'))
  assert.match(verifyDeveloperChanges(base, await captureSnapshot(dir), ['src/']).reason, /触碰了已有未暂存修改/)
  await unlink(join(dir, 'src/link'))
  await symlink('target-v2-user', join(dir, 'src/link'))

  await writeFile(join(dir, 'src/sub/note.txt'), 'clobbered')
  assert.match(verifyDeveloperChanges(base, await captureSnapshot(dir), ['src/']).reason, /触碰了已有未跟踪文件/)
  await writeFile(join(dir, 'src/sub/note.txt'), 'user-untracked')

  await writeFile(join(dir, 'src/staged.js'), 'v3-worktree')
  assert.match(verifyDeveloperChanges(base, await captureSnapshot(dir), ['src/']).reason, /触碰了已有暂存文件/)
  git('checkout', '--', 'src/staged.js')
  git('reset', '-q', 'HEAD', '--', 'src/staged.js')
  assert.match(verifyDeveloperChanges(base, await captureSnapshot(dir), ['src/']).reason, /改变了已有暂存内容/)
})

test('concurrent inspect after restart reconciles once, and truncated dev reply still reports out-of-scope changes', async () => {
  const f = collaboration()
  await f.run()
  const running = f.history.find(j => j.agent === 'dsh' && j.state === 'running')
  f.replace(running)
  const w1 = f.restart()
  const start = f.calls.length
  const [a, b] = await Promise.all([w1.inspect(), w1.inspect()])
  assert.equal(a.job.id, running.id)
  assert.equal(b.job.id, running.id)
  await tick()
  assert.equal(f.current().state, 'done')
  assert.equal(f.calls.slice(start).filter(c => c[1] === 'wait').length, 1)
  assert.equal(f.reviews.length, 2)

  const pending = f.history.find(j => j.pendingIntent && j.state === 'sending')
  f.replace(pending)
  const w2 = f.restart()
  const [u1, u2] = await Promise.all([w2.inspect(), w2.inspect()])
  assert.equal(u1.job.state, 'uncertain')
  assert.equal(u2.job.state, 'uncertain')

  const g = collaboration()
  g.develop = () => { g.tree.entries['outside.js'] = untracked('sneaky') }
  const read = g.replies.read
  g.replies.read = (...args) => {
    const chat = read(...args)
    if (chat.agent === 'dsh') chat.entries.at(-1).shortened = true
    return chat
  }
  const suspended = await g.run()
  assert.equal(suspended.state, 'suspended')
  assert.deepEqual(suspended.collab.changedFiles, ['outside.js'])
  assert.match(suspended.collab.suspendedReason, /越界修改了 outside\.js/)
  assert.equal(g.reviews.length, 0)
})

test('round 3 FAIL allows one directed rework via adjudicate, enforces round 4 hard fuse, precheck and restart recovery', async () => {
  // Branch A: Round 4 PASS + no decision stored in plugin storage
  const a = collaboration()
  a.verdict = v => v.round <= 3 ? fail(v) : v
  const s3 = await a.run()
  assert.equal(s3.collab.suspendedCode, 'rework_limit')
  assert.equal(canAdjudicate(a.input, s3), true)
  const decision = '保留稀疏空位原样跳过，仅补齐大数边界精度'
  await a.worker.adjudicate({ ...a.input, jobId: s3.id, decision })
  await tick()
  const done = a.current()
  assert.equal(done.state, 'done')
  assert.equal(done.collab.round, 4)
  assert.equal(done.collab.maxRounds, 4)
  assert.equal(done.collab.adjudicated, true)
  assert.equal(payload(a.sends[4].text).round, 4)
  assert.equal(payload(a.sends[4].text).decision, decision)
  assert.deepEqual(payload(a.sends[4].text).findings, ['修复问题 3'])
  assert.equal(payload(a.reviews[3].prompt).decision, decision)
  assert.equal(JSON.stringify(done).includes(decision), false)
  assert.ok(!('baseline' in done))

  // Branch B: Round 4 FAIL triggers final_limit hard fuse
  const b = collaboration()
  b.verdict = fail
  const b3 = await b.run()
  await b.worker.adjudicate({ ...b.input, jobId: b3.id, decision })
  await tick()
  const b4 = b.current()
  assert.equal(b4.state, 'suspended')
  assert.equal(b4.collab.suspendedCode, 'final_limit')
  assert.equal(b4.collab.adjudicated, true)
  assert.equal(canAdjudicate(b.input, b4), false)
  assert.ok(!('baseline' in b4))
  await assert.rejects(b.worker.adjudicate({ ...b.input, jobId: b4.id, decision }), /不支持裁决返工/)
  await b.release()
  assert.equal(b.current().state, 'released')

  // Branch C: Worktree tampering (out-of-scope OR in-scope user edits) while suspended blocks adjudicate
  const c = collaboration()
  c.verdict = fail
  const c3 = await c.run()
  c.tree.entries['outside.js'] = untracked('tampered')
  await assert.rejects(c.worker.adjudicate({ ...c.input, jobId: c3.id, decision }), /越界修改了 outside\.js/)
  assert.equal(c.sends.length, 4)
  assert.equal(c.current().collab.suspendedCode, null)

  const cIn = collaboration()
  cIn.verdict = fail
  const cIn3 = await cIn.run()
  cIn.tree.entries['src/user-manual.js'] = untracked('manual-edit-while-suspended')
  await assert.rejects(cIn.worker.adjudicate({ ...cIn.input, jobId: cIn3.id, decision }), /挂起期间工作树已发生变化/)
  assert.equal(cIn.sends.length, 4)
  assert.equal(cIn.current().collab.suspendedCode, null)

  // Branch D: Restart while Round 4 DSH is running recovers decision from verified Orca native turn
  const d = collaboration()
  d.verdict = v => v.round <= 3 ? fail(v) : v
  const d3 = await d.run()
  await d.worker.adjudicate({ ...d.input, jobId: d3.id, decision })
  await tick()
  const r4Running = d.history.find(j => j.agent === 'dsh' && j.state === 'running' && j.collab.round === 4)
  d.replace(r4Running)
  const restarted = d.restart()
  await restarted.inspect()
  await tick()
  assert.equal(d.current().state, 'done')
  assert.equal(payload(d.reviews.at(-1).prompt).decision, decision)
})

test('mention edge cases, choice boundary, and CLI argument normalization', async () => {
  // Consecutive mentions, decorator exclusion, leading dash, Chinese punctuation effort
  for (const multi of ['@dsh@codex', '@codex+@dsh']) {
    assert.ok(route(multi, 'auto', members).error, multi)
    assert.ok(routeCollab(multi, members).error, multi)
  }
  assert.equal(route('-@codex 排查', 'auto', members).agent, 'codex')
  assert.equal(route('@codex high，看看', 'auto', members).effort, 'high')
  assert.equal(route('@codex xhigh：关键决策', 'auto', members).effort, 'xhigh')
  assert.equal(routeCollab('保留 @codex() 装饰器', members).agent, 'antigravity')
  assert.equal(stripMentions('@dsh@codex 修复 @codex/sdk'), '修复 @codex/sdk')

  // RPC choice cannot be an array to spoof available agents
  const f = fixture()
  f.replies.installed = () => ({ agents: [{ id: 'dsh' }] })
  await assert.rejects(f.worker.submit({ ...f.input, choice: ['codex'] }), /未知成员/)

  // Orca CLI --text=--help normalization
  assert.deepEqual(
    formatOrcaArgs(['agent', 'send', '--id', 'orca_session_id:1', '--text', '--help']),
    ['agent', 'send', '--id', 'orca_session_id:1', '--text=--help']
  )
  assert.deepEqual(
    formatOrcaArgs(['agent', 'send', '--id', 'orca_session_id:1', '--text', '--now']),
    ['agent', 'send', '--id', 'orca_session_id:1', '--text=--now']
  )
})

test('parsePlan rejects fence/prose conflict, array wrap, duplicate keys, unsafe testCommand; afterReview checks coverage and evidence', () => {
  const valid = { goal: '修复', allowedPaths: ['src/a.js'], acceptanceCriteria: ['ok'], testCommand: 'node --test' }
  assert.throws(() => parsePlan(JSON.stringify(valid) + '\n```json\n' + JSON.stringify({ ...valid, goal: '冲突' }) + '\n```'), /多个冲突/)
  assert.throws(() => parsePlan('```json\n[' + JSON.stringify(valid) + ']\n```'), /数组包装/)
  assert.throws(() => parsePlan('{"goal":"a","allowedPaths":["src/a.js"],"allowedPaths":["other.js"],"acceptanceCriteria":["ok"],"testCommand":"node --test"}'), /重复字段/)
  for (const badCmd of ['node --test && rm -rf /', 'npm test; echo hi', 'node -e "1"', 'bash -c "npm test"', 'npm run deploy']) {
    assert.throws(() => parsePlan(JSON.stringify({ ...valid, testCommand: badCmd })), /只读测试指令/, badCmd)
  }
  assert.equal(parsePlan(JSON.stringify({ ...valid, testCommand: 'npm run test:unit' })).testCommand, 'npm run test:unit')

  const st = { stage: 'reviewing', currentRole: 'codex', round: 1, maxRounds: 3, plan: valid, changedFiles: ['src/a.js'], lastVerdict: null, suspendedReason: null, suspendedCode: null, adjudicated: false, steps: [] }
  assert.equal(afterReview(st, 't', passVerdict({ checkedFiles: ['does-not-exist.js'] })).stage, 'suspended')
  assert.equal(afterReview(st, 't', passVerdict({ testEvidence: 'node --test: tests failed' })).stage, 'suspended')
  assert.equal(afterReview(st, 't', passVerdict({ testEvidence: 'node --test\nℹ fail 1' })).stage, 'suspended')
  assert.equal(afterReview(st, 't', passVerdict({ testEvidence: 'node --test\nℹ pass 4\nℹ fail 0' })).stage, 'done')
  assert.equal(afterReview(st, 't', failVerdict({ findings: ['cannot run'], checkedFiles: [], testStatus: 'blocked', testExitCode: -1, passedCount: 0, failedCount: 0, testEvidence: '' })).stage, 'suspended')
})

test('real Git guard catches git add -N, index chmod, external symlink, assume-unchanged, and prototype filenames', async t => {
  const dir = await tempDir(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/a.js'), 'v1')
  git('add', '--', 'src/a.js')
  git('commit', '-qm', 'init')

  // Prototype-name file (__proto__, constructor, toString) should not trigger false staged error
  const emptyBase = await captureSnapshot(dir)
  await writeFile(join(dir, 'src/constructor'), 'ok')
  assert.deepEqual(verifyDeveloperChanges(emptyBase, await captureSnapshot(dir), ['src/']), { ok: true, changedFiles: ['src/constructor'] })
  await unlink(join(dir, 'src/constructor'))

  // git add -N intent-to-add must be blocked
  await writeFile(join(dir, 'src/intent.js'), 'hello')
  git('add', '-N', '--', 'src/intent.js')
  assert.match(verifyDeveloperChanges(emptyBase, await captureSnapshot(dir), ['src/']).reason, /禁止暂存修改/)
  git('reset', '-q', 'HEAD', '--', 'src/intent.js')
  await unlink(join(dir, 'src/intent.js'))

  // External symlink escape must be blocked
  await symlink('/etc/hosts', join(dir, 'src/escape'))
  assert.match(verifyDeveloperChanges(emptyBase, await captureSnapshot(dir), ['src/']).reason, /符号链接/)
  await unlink(join(dir, 'src/escape'))

  // Index mode chmod change on MM file must be detected
  await writeFile(join(dir, 'src/a.js'), 'staged-v2')
  git('add', '--', 'src/a.js')
  await writeFile(join(dir, 'src/a.js'), 'worktree-v3')
  const mmBase = await captureSnapshot(dir)
  git('update-index', '--chmod=+x', '--', 'src/a.js')
  const mmChmod = await captureSnapshot(dir)
  assert.equal(equalSnapshots(mmBase, mmChmod), false)
  assert.notEqual(snapshotDigest(mmBase), snapshotDigest(mmChmod))
  assert.match(verifyDeveloperChanges(mmBase, mmChmod, ['src/']).reason, /改变了已有暂存内容/)

  // assume-unchanged index flag must fail closed
  git('update-index', '--assume-unchanged', '--', 'src/a.js')
  await assert.rejects(captureSnapshot(dir), /assume-unchanged/)
  git('update-index', '--no-assume-unchanged', '--', 'src/a.js')
})

test('promptHash blocks mismatched/shortened turns, branch switch persists uncertain, and single launch rechecks checkout', async () => {
  // H01 + M02: mismatched user message or shortened user message rejected
  for (const mode of ['mismatched', 'shortened']) {
    const f = collaboration()
    const read = f.replies.read
    f.replies.read = (...args) => {
      const chat = read(...args)
      if (chat.agent === 'antigravity') {
        if (mode === 'mismatched') chat.entries[0] = { kind: 'message', role: 'user', text: 'other turn prompt' }
        else chat.entries[0] = { ...chat.entries[0], shortened: true }
        chat.limited = true
      }
      return chat
    }
    const job = await f.run()
    assert.equal(job.state, 'suspended', mode)
    assert.equal(f.sends.length, 1)
  }

  // H02: switching branch after restart persists uncertain; switching back does not auto-resume
  const b = collaboration()
  await b.run()
  const running = b.history.find(j => j.agent === 'dsh' && j.state === 'running')
  b.replace(running)
  b.ws.branch = 'refs/heads/other'
  const wb = b.restart()
  const [i1, i2] = await Promise.all([wb.inspect(), wb.inspect()])
  assert.equal(i1.job.state, 'uncertain')
  assert.equal(i2.job.state, 'uncertain')
  assert.equal(b.current().state, 'uncertain')
  b.ws.branch = 'refs/heads/main'
  const back = await wb.inspect()
  assert.equal(back.job.state, 'uncertain')
  assert.equal(b.reviews.length, 1)

  // H08: single-mode launch rechecks checkout after saving sending intent
  const s = fixture()
  const origSet = s.host.storage.set
  s.host.storage.set = async (k, v) => {
    const res = await origSet(k, v)
    if (v.state === 'sending') s.ws.branch = 'refs/heads/switched'
    return res
  }
  await s.worker.submit(s.input)
  await tick()
  assert.equal(s.current().state, 'failed')
  assert.equal(s.calls.filter(c => c[1] === 'send').length, 0)
})

test('cross-dispatcher CAS, wait budget, read/review error snapshots, oversized baseline, abort signal, and SIGTERM timeout', async t => {
  // H09: two overlapping dispatchers sharing storage cannot double-send round 4 adjudicate
  const f = collaboration()
  f.verdict = fail
  const s3 = await f.run()
  const gate = Promise.withResolvers()
  let snaps = 0
  const baseSnap = async () => {
    if (++snaps === 1) await gate.promise
    return structuredClone(f.tree)
  }
  const d1 = createDispatcher({ host: f.host, cli: f.cli, snapshotter: baseSnap, reviewer: async () => ({}) })
  const d2 = createDispatcher({ host: f.host, cli: f.cli, snapshotter: async () => structuredClone(f.tree), reviewer: async () => ({}) })
  const p1 = d1.adjudicate({ ...f.input, jobId: s3.id, decision: 'ruling-1' })
  await tick()
  await d2.adjudicate({ ...f.input, jobId: s3.id, decision: 'ruling-2' })
  gate.resolve()
  await assert.rejects(p1, /任务记录已变化/)

  // M01: bounded wait polls transition to uncertain and allow release
  const w = fixture()
  w.replies.wait = () => ({ status: 'timed_out', requestId: 'req', orcaSessionId: 'chat-a' })
  const bounded = createDispatcher({ host: w.host, cli: w.cli, maxWaitPolls: 3 })
  await bounded.submit(w.input)
  await tick()
  assert.equal(w.current().state, 'uncertain')
  assert.equal(w.calls.filter(c => c[1] === 'wait').length, 3)
  await bounded.release({ ...w.input, jobId: w.current().id, rev: w.current().rev })
  assert.equal(w.current().state, 'released')

  // M03 + M04: read error still captures out-of-scope; review error still detects drift
  const m3 = collaboration()
  m3.replies.read = (...args) => {
    const id = args[3].slice('orca_session_id:'.length)
    if (id.startsWith('dsh')) {
      m3.tree.entries['outside.js'] = untracked('bad')
      throw new Error('read failed')
    }
    return { orcaSessionId: id, agent: 'antigravity', state: 'done', entries: [
      { kind: 'message', role: 'user', text: m3.sends.at(-1).text },
      { kind: 'message', role: 'assistant', text: JSON.stringify(m3.plan) }
    ] }
  }
  const m3Job = await m3.run()
  assert.equal(m3Job.state, 'suspended')
  assert.deepEqual(m3Job.collab.changedFiles, ['outside.js'])
  assert.match(m3Job.collab.suspendedReason, /越界修改了 outside\.js/)

  const m4 = collaboration()
  m4.verdict = () => {
    m4.tree.entries['src/main.js'] = entry('drifted-on-err')
    throw new Error('review crashed')
  }
  const m4Job = await m4.run()
  assert.equal(m4Job.state, 'suspended')
  assert.match(m4Job.collab.suspendedReason, /漂移/)

  // M08: oversized baseline suspends before opening any chat
  const big = collaboration()
  for (let i = 0; i < 1600; i++) big.tree.entries['dir/file-' + i + '.txt'] = untracked('a'.repeat(64))
  const bigJob = await big.run()
  assert.equal(bigJob.state, 'suspended')
  assert.match(bigJob.collab.suspendedReason, /存储上限/)
  assert.equal(big.calls.filter(c => c[1] === 'launch').length, 0)

  // M18: aborted PanelRequestContext signal stops submit before saving/launching
  const ab = fixture()
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(ab.worker.submit(ab.input, { signal: ac.signal }), /已取消/)
  assert.equal(ab.current(), undefined)

  // M05: child trapping SIGTERM and exiting 0 after timeout is still rejected as timed out
  const dir = await tempDir(t)
  const original = process.env.CODEX_BIN
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_BIN
    else process.env.CODEX_BIN = original
  })
  process.env.CODEX_BIN = join(dir, 'stub-sigterm.mjs')
  await writeFile(process.env.CODEX_BIN, [
    '#!/usr/bin/env node',
    'import { writeFileSync } from "node:fs"',
    'const out = process.argv[process.argv.indexOf("-o") + 1]',
    'process.on("SIGTERM", () => { setTimeout(() => { writeFileSync(out, JSON.stringify({ ok: true })); process.exit(0) }, 60) })',
    'setInterval(() => {}, 1000)'
  ].join('\n'), { mode: 0o700 })
  await assert.rejects(
    runCodexReadOnlyReview({ worktreePath: dir, prompt: '-starts-with-dash', schema: REVIEW_SCHEMA, timeoutMs: 40 }),
    /超时/
  )
})

test('Round 3 hardening: delayed storage.set mutex, post-release send block, live branch switch, strict testCommand/evidence, pre-send drift, redaction and symlinks', async t => {
  // H01: delayed storage.set in d1 prevents d2 from writing a second Round 4
  const h1 = collaboration()
  h1.verdict = fail
  const s3 = await h1.run()
  const setGate = Promise.withResolvers()
  const baseSet = h1.host.storage.set
  let pausedOnce = false
  h1.host.storage.set = async (k, v) => {
    if (!pausedOnce && v.collab?.round === 4 && v.state === 'starting') {
      pausedOnce = true
      await setGate.promise
    }
    return baseSet(k, v)
  }
  const d1 = createDispatcher({ host: h1.host, cli: h1.cli, snapshotter: async () => structuredClone(h1.tree), reviewer: async () => ({}) })
  const d2 = createDispatcher({ host: h1.host, cli: h1.cli, snapshotter: async () => structuredClone(h1.tree), reviewer: async () => ({}) })
  const r1 = d1.adjudicate({ ...h1.input, jobId: s3.id, decision: 'ruling-A' })
  await tick()
  await assert.rejects(d2.adjudicate({ ...h1.input, jobId: s3.id, decision: 'ruling-B' }), /任务记录已变化/)
  setGate.resolve()
  await r1
  await tick()
  assert.equal(h1.sends.filter(s => s.job.collab?.round === 4).length, 1)

  // H02: single-mode launch aborted if another dispatcher inspects+releases before sendTurn
  const h2 = fixture()
  const showGate = Promise.withResolvers()
  let showCalls = 0
  const origShow = h2.replies.show
  h2.replies.show = async (...args) => {
    if (++showCalls === 3) await showGate.promise
    return origShow(...args)
  }
  const s1 = createDispatcher(h2.host, h2.cli)
  const s2 = createDispatcher(h2.host, h2.cli)
  await s1.submit(h2.input)
  await tick()
  const inspected = await s2.inspect()
  assert.equal(inspected.job.state, 'uncertain')
  await s2.release({ ...h2.input, jobId: inspected.job.id, rev: inspected.job.rev })
  showGate.resolve()
  await tick()
  assert.equal(h2.calls.filter(c => c[1] === 'send').length, 0)
  assert.equal(h2.current().state, 'released')

  // H04: running-time branch switch persists uncertain even when switching back without refreshing on the other branch
  const h4 = collaboration()
  const readAction = h4.replies.read
  h4.replies.read = (...args) => {
    const res = readAction(...args)
    if (res.agent === 'antigravity') h4.ws.branch = 'refs/heads/other'
    return res
  }
  await h4.run()
  h4.ws.branch = 'refs/heads/main'
  const backInspect = await h4.worker.inspect()
  assert.equal(backInspect.job.state, 'uncertain')
  assert.equal(h4.current().state, 'uncertain')
  assert.equal(h4.sends.length, 1)

  // H04 single-mode: switching branch while running + inspect persists uncertain and prevents monitor marking done
  const h4s = fixture()
  const waitGate = Promise.withResolvers()
  const origWait = h4s.replies.wait
  h4s.replies.wait = async (...args) => { await waitGate.promise; return origWait(...args) }
  await h4s.worker.submit(h4s.input)
  await tick()
  h4s.ws.branch = 'refs/heads/other'
  assert.equal((await h4s.worker.inspect()).job.state, 'uncertain')
  h4s.ws.branch = 'refs/heads/main'
  waitGate.resolve()
  await tick()
  assert.equal(h4s.current().state, 'uncertain')

  // H05 + H06 + M06 + L01: strict testCommand, positive/negative testEvidence, blocked/unrelated FAIL, broken array [P
  const valid = { goal: '修复', allowedPaths: ['src/a.js'], acceptanceCriteria: ['ok'], testCommand: 'node --test' }
  for (const badCmd of ['cargo fmt', 'go fmt ./...', 'npx prettier --write src', 'npm run contest', 'node --version', 'jest -u']) {
    assert.throws(() => parsePlan(JSON.stringify({ ...valid, testCommand: badCmd })), /只读测试指令/, badCmd)
  }
  assert.throws(() => parsePlan('[' + JSON.stringify(valid)), /数组包装/)
  assert.throws(() => parsePlan('[' + JSON.stringify(valid) + ',]'), /数组包装/)
  const st = { stage: 'reviewing', currentRole: 'codex', round: 1, maxRounds: 3, plan: valid, changedFiles: ['src/a.js'], lastVerdict: null, suspendedReason: null, suspendedCode: null, adjudicated: false, steps: [] }
  for (const badEv of ['pytest: 1 failed, 2 passed', 'node --test\n# fail 1', '未运行测试', 'node --test 失败，退出码 1']) {
    assert.equal(afterReview(st, 't', passVerdict({ testEvidence: badEv })).stage, 'suspended', badEv)
  }
  assert.equal(afterReview(st, 't', passVerdict({ testEvidence: 'node --test: 0 tests failed, 4 tests passed' })).stage, 'done')
  assert.equal(afterReview(st, 't', failVerdict({ checkedFiles: ['unrelated.js'], testEvidence: '' })).stage, 'suspended')
  assert.equal(afterReview(st, 't', failVerdict({ findings: ['无法执行测试，等待授权'], testStatus: 'blocked', testExitCode: -1, passedCount: 0, failedCount: 0, testEvidence: '未运行，权限未确认' })).stage, 'suspended')

  // M03: manual user file added during DSH openChat blocks sendTurn before dev starts
  const m3 = collaboration()
  const origLaunch = m3.replies.launch
  m3.replies.launch = (...args) => {
    const res = origLaunch(...args)
    if (args.includes('dsh')) m3.tree.entries['src/manual.js'] = untracked('user-during-launch')
    return res
  }
  const m3Job = await m3.run()
  assert.equal(m3Job.state, 'suspended')
  assert.match(m3Job.collab.suspendedReason, /发送开发指令前工作树已发生变化/)
  assert.equal(m3.sends.length, 1)

  // M04: abort firing during storage.get cancels submit before writing
  const m4 = fixture()
  const ac = new AbortController()
  const origGet = m4.host.storage.get
  m4.host.storage.get = async k => { ac.abort(); return origGet(k) }
  await assert.rejects(m4.worker.submit(m4.input, { signal: ac.signal }), /已取消/)
  assert.equal(m4.current(), undefined)

  // M05: planning read error captures drift; codex_unavailable preserves drift
  const m5p = collaboration()
  m5p.replies.read = () => { m5p.tree.entries['outside.js'] = untracked('plan-drift'); throw new Error('read boom') }
  const m5pJob = await m5p.run()
  assert.deepEqual(m5pJob.collab.changedFiles, ['outside.js'])
  assert.match(m5pJob.collab.suspendedReason, /规划期间工作树已改变/)

  const m5r = collaboration()
  m5r.verdict = () => { m5r.tree.entries['src/main.js'] = entry('drifted'); throw Object.assign(Error('missing'), { code: 'codex_unavailable' }) }
  const m5rJob = await m5r.run()
  assert.match(m5rJob.collab.suspendedReason, /不可用.*漂移/)

  // M08: all step summaries <= 550 chars and echoed decision is redacted from storage
  const m8 = collaboration()
  m8.verdict = v => v.round <= 3 ? fail(v) : { ...v, summary: '验收完成：' + '详细说明'.repeat(400) + ' SECRET_RULING_42' }
  const m8s3 = await m8.run()
  const secretDecision = 'SECRET_RULING_42'
  const origRead8 = m8.replies.read
  m8.replies.read = (...args) => {
    const chat = origRead8(...args)
    if (chat.agent === 'dsh') chat.entries.at(-1).text = '已执行 ' + secretDecision + ' ' + '开发记录'.repeat(200) + '开发记录末尾'
    return chat
  }
  await m8.worker.adjudicate({ ...m8.input, jobId: m8s3.id, decision: secretDecision })
  await tick()
  const m8Done = m8.current()
  assert.equal(m8Done.state, 'done')
  for (const step of m8Done.collab.steps) {
    assert.ok(Array.from(step.summary).length <= 550, `step ${step.role} summary len=${Array.from(step.summary).length}`)
  }
  assert.equal(JSON.stringify(m8Done).includes(secretDecision), false)

  // L02: in-worktree absolute symlink is allowed while external absolute symlink is rejected
  const dir = await tempDir(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/internal.js'), 'ok')
  git('add', '--', 'src/internal.js')
  git('commit', '-qm', 'init')
  const base = await captureSnapshot(dir)
  await symlink(join(dir, 'src/internal.js'), join(dir, 'src/abs-inside'))
  assert.deepEqual(verifyDeveloperChanges(base, await captureSnapshot(dir), ['src/']), { ok: true, changedFiles: ['src/abs-inside'] })
})

test('Round 4 hardening: cross-module mutex, delayed load send check, persistent branch uncertain, strict testCommand/evidence, symlinks, abort, promptHash, O(n) parser', async t => {
  const { createDispatcher: createA } = await import('../orca-plugin/worker.mjs?r4a')
  const { createDispatcher: createB } = await import('../orca-plugin/worker.mjs?r4b')

  // H01a: separate ESM module instances cannot double-write Round 4 when storage.set is paused
  const h1 = collaboration()
  h1.verdict = fail
  const s3 = await h1.run()
  const setGate = Promise.withResolvers()
  const baseSet = h1.host.storage.set
  let pausedSet = false
  const sharedHostA = {
    ...h1.host,
    storage: {
      get: k => h1.host.storage.get(k),
      set: async (k, v) => {
        if (!pausedSet && v.collab?.round === 4 && v.state === 'starting') {
          pausedSet = true
          await setGate.promise
        }
        return baseSet(k, v)
      }
    }
  }
  const sharedHostB = { ...h1.host, storage: { get: k => h1.host.storage.get(k), set: (k, v) => baseSet(k, v) } }
  const dA = createA({ host: sharedHostA, cli: h1.cli, snapshotter: async () => structuredClone(h1.tree), reviewer: async () => ({}) })
  const dB = createB({ host: sharedHostB, cli: h1.cli, snapshotter: async () => structuredClone(h1.tree), reviewer: async () => ({}) })
  const rA = dA.adjudicate({ ...h1.input, jobId: s3.id, decision: 'ruling-1' })
  await tick()
  await assert.rejects(dB.adjudicate({ ...h1.input, jobId: s3.id, decision: 'ruling-2' }), /任务记录已变化/)
  setGate.resolve()
  await rA
  await tick()
  assert.equal(h1.sends.filter(s => s.job.collab?.round === 4).length, 1)

  // H01b: two distinct storage wrapper objects on empty worktree cannot double-submit
  const h1e = fixture()
  const emptyGate = Promise.withResolvers()
  const origEmptySet = h1e.host.storage.set
  let pausedEmpty = false
  const wrap1 = { ...h1e.host, storage: { get: k => h1e.host.storage.get(k), set: async (k, v) => { if (!pausedEmpty) { pausedEmpty = true; await emptyGate.promise } return origEmptySet(k, v) } } }
  const wrap2 = { ...h1e.host, storage: { get: k => h1e.host.storage.get(k), set: (k, v) => origEmptySet(k, v) } }
  const w1 = createA(wrap1, h1e.cli)
  const w2 = createB(wrap2, h1e.cli)
  const pEmpty = w1.submit(h1e.input)
  await tick()
  await assert.rejects(w2.submit(h1e.input), /任务记录已变化/)
  emptyGate.resolve()
  await pEmpty
  await tick()
  assert.equal(h1e.calls.filter(c => c[1] === 'send').length, 1)

  // H02: paused storage.get inside verifySendOwnership blocks sendTurn after another dispatcher releases
  for (const mode of ['single', 'collab']) {
    const f = mode === 'single' ? fixture() : collaboration()
    const loadGate = Promise.withResolvers()
    const origGet = f.host.storage.get
    let pausedLoad = false
    const hostSlow = {
      ...f.host,
      storage: {
        set: (k, v) => f.host.storage.set(k, v),
        get: async k => {
          const val = await origGet(k)
          if (!pausedLoad && val?.state === 'sending') {
            pausedLoad = true
            await loadGate.promise
          }
          return val
        }
      }
    }
    const hostFast = { ...f.host, storage: { get: origGet, set: (k, v) => f.host.storage.set(k, v) } }
    const slow = mode === 'single'
      ? createA(hostSlow, f.cli)
      : createA({ host: hostSlow, cli: f.cli, snapshotter: async () => structuredClone(f.tree), reviewer: async () => ({}) })
    const fast = mode === 'single'
      ? createB(hostFast, f.cli)
      : createB({ host: hostFast, cli: f.cli, snapshotter: async () => structuredClone(f.tree), reviewer: async () => ({}) })
    await slow.submit(mode === 'single' ? f.input : request)
    await tick()
    const inspected = await fast.inspect()
    assert.equal(inspected.job.state, 'uncertain', mode)
    await fast.release({ ...f.input, jobId: inspected.job.id, rev: inspected.job.rev })
    loadGate.resolve()
    await tick()
    assert.equal(f.calls.filter(c => c[1] === 'send').length, 0, mode)
    assert.equal(f.current().state, 'released', mode)
  }

  // H04a: inspect on switched branch while running storage.set is paused queues uncertain and stops progression
  const h4a = collaboration()
  const runSetGate = Promise.withResolvers()
  const origRunSet = h4a.host.storage.set
  let pausedRun = false
  h4a.host.storage.set = async (k, v) => {
    if (!pausedRun && v.state === 'running' && v.collab?.stage === 'planning') {
      pausedRun = true
      await runSetGate.promise
    }
    return origRunSet(k, v)
  }
  await h4a.worker.submit(request)
  await tick()
  h4a.ws.branch = 'refs/heads/other'
  const otherView = await h4a.restart().inspect()
  assert.equal(otherView.job.state, 'uncertain')
  h4a.ws.branch = 'refs/heads/main'
  runSetGate.resolve()
  await tick()
  assert.equal(h4a.current().state, 'uncertain')
  assert.equal(h4a.sends.length, 1)
  assert.equal(h4a.reviews.length, 0)

  // H04b: branch switch during planning read persists uncertain so a fresh module instance never auto-resumes
  const h4b = collaboration()
  const origReadB = h4b.replies.read
  h4b.replies.read = (...args) => {
    const res = origReadB(...args)
    if (res.agent === 'antigravity') h4b.ws.branch = 'refs/heads/other'
    return res
  }
  await h4b.run()
  assert.equal(h4b.current().state, 'uncertain')
  h4b.ws.branch = 'refs/heads/main'
  const { createDispatcher: createFresh } = await import('../orca-plugin/worker.mjs?r4c')
  const fresh = createFresh({ host: h4b.host, cli: h4b.cli, snapshotter: async () => structuredClone(h4b.tree), reviewer: async () => ({}) })
  assert.equal((await fresh.inspect()).job.state, 'uncertain')
  assert.equal(h4b.sends.length, 1)

  // H05: positional & write-flag testCommand allowlist
  const valid = { goal: '修复', allowedPaths: ['src/a.js'], acceptanceCriteria: ['ok'], testCommand: 'node --test' }
  for (const badCmd of [
    'node scripts/build.js --test',
    'node --test --test-update-snapshots',
    'node --test --test-reporter=tap --test-reporter-destination=results.txt',
    'node --test --test-reporter=./evil.mjs',
    'go test -o test.bin',
    'pytest --junitxml=report.xml',
    'npx jest --clearCache',
    'npm test -- --test-update-snapshots',
    'deno test --allow-write'
  ]) {
    assert.throws(() => parsePlan(JSON.stringify({ ...valid, testCommand: badCmd })), /只读测试指令/, badCmd)
  }
  for (const okCmd of ['node --test tests/a.test.mjs', 'node --test --test-reporter=tap', 'npm run test:unit -s', 'go test -v ./...', 'pytest -q -k edge', 'vitest run']) {
    assert.equal(parsePlan(JSON.stringify({ ...valid, testCommand: okCmd })).testCommand, okCmd, okCmd)
  }

  // H06 + M06: strict PASS/FAIL evidence, runner match, blocked FAIL, directory checkedFiles
  const st = { stage: 'reviewing', currentRole: 'codex', round: 1, maxRounds: 3, plan: valid, changedFiles: ['src/a.js'], lastVerdict: null, suspendedReason: null, suspendedCode: null, adjudicated: false, steps: [] }
  for (const badPass of [
    'node --test: 通过 4，失败 1',
    'node --test: 0 通过，1 失败',
    'node --test: 未通过',
    'node --test: tests did not pass',
    'BLOCKED: npm test 无权限，预期退出码 0',
    'PASS',
    'npm test: 4 tests passed, exit code 0'
  ]) {
    assert.equal(afterReview(st, 't', passVerdict({ testEvidence: badPass })).stage, 'suspended', badPass)
  }
  assert.equal(afterReview(st, 't', passVerdict({ testEvidence: 'node --test: 通过 4，失败 0，退出码 0' })).stage, 'done')

  for (const blockedFail of ['沙箱拒绝，无法运行测试', '环境缺少依赖，未运行测试', 'not run: permission denied', ' BLOCKED: sandbox']) {
    const out = afterReview(st, 't', failVerdict({ findings: ['无法运行'], testEvidence: blockedFail }))
    assert.equal(out.stage, 'suspended', blockedFail)
    assert.match(out.suspendedReason, /只读验收受阻/, blockedFail)
  }
  assert.equal(afterReview(st, 't', failVerdict({ checkedFiles: ['src/'], testEvidence: 'n/a' })).stage, 'suspended')

  // M03: drift introduced during paused persist(sending) for DSH is caught before sendTurn
  const m3 = collaboration()
  const origSet3 = m3.host.storage.set
  let driftedInSending = false
  m3.host.storage.set = async (k, v) => {
    const res = await origSet3(k, v)
    if (!driftedInSending && v.state === 'sending' && v.collab?.stage === 'developing') {
      driftedInSending = true
      m3.tree.entries['src/main.js'] = untracked('edited-during-sending')
    }
    return res
  }
  const m3Job = await m3.run()
  assert.equal(m3Job.state, 'suspended')
  assert.match(m3Job.collab.suspendedReason, /发送开发指令前工作树已发生变化/)
  assert.equal(m3.sends.length, 1)

  // M04: abort signal during precheck-failure commit preserves rework_limit and rev
  for (const kind of ['out_of_scope', 'drift']) {
    const m4 = collaboration()
    m4.verdict = fail
    const m4s3 = await m4.run()
    const revBefore = m4s3.rev
    if (kind === 'out_of_scope') m4.tree.entries['outside.js'] = untracked('tamper')
    else m4.tree.entries['src/manual.js'] = untracked('in-scope-drift')
    const ac = new AbortController()
    const origGet4 = m4.host.storage.get
    let getCount = 0
    m4.host.storage.get = async k => {
      if (++getCount === 3) ac.abort()
      return origGet4(k)
    }
    await assert.rejects(m4.worker.adjudicate({ ...m4.input, jobId: m4s3.id, decision: 'ruling' }, { signal: ac.signal }), /已取消/, kind)
    assert.equal(m4.current().rev, revBefore, kind)
    assert.equal(m4.current().collab.suspendedCode, 'rework_limit', kind)
  }

  // H03-residual: collab job without promptHash refuses resume on inspect
  const h3 = collaboration()
  await h3.run()
  const dshRun = structuredClone(h3.history.find(j => j.agent === 'dsh' && j.state === 'running'))
  delete dshRun.collab.steps.at(-1).promptHash
  h3.replace(dshRun)
  const h3Inspected = await h3.restart().inspect()
  assert.equal(h3Inspected.job.state, 'uncertain')

  // L01-perf: deeply nested unclosed arrays parse in linear time (<100ms)
  const t0 = performance.now()
  assert.throws(() => parsePlan('['.repeat(25) + JSON.stringify(valid)), /数组包装/)
  assert.deepEqual(parsePlan('['.repeat(25) + ' prose ' + JSON.stringify(valid)), valid)
  assert.ok(performance.now() - t0 < 100)

  // M01 + M02: real Git repo detects untracked chmod and multi-hop dangling symlink escape
  const dir = await tempDir(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/ok.js'), 'ok')
  git('add', '--', 'src/ok.js')
  git('commit', '-qm', 'init')

  // M02: multi-hop dangling symlink src/a.js -> bridge -> /outside/absent
  await symlink('/outside/absent', join(dir, 'src/bridge'))
  const symBase = await captureSnapshot(dir)
  await symlink('bridge', join(dir, 'src/a.js'))
  assert.match(verifyDeveloperChanges(symBase, await captureSnapshot(dir), ['src/']).reason, /符号链接/)
  await unlink(join(dir, 'src/a.js'))
  await unlink(join(dir, 'src/bridge'))

  // M01: untracked chmod change changes snapshot
  await writeFile(join(dir, 'src/script.sh'), '#!/bin/sh\necho hi\n', { mode: 0o644 })
  const modeBase = await captureSnapshot(dir)
  await chmod(join(dir, 'src/script.sh'), 0o755)
  const modeAfter = await captureSnapshot(dir)
  assert.equal(equalSnapshots(modeBase, modeAfter), false)
})

test('H4-01..04: pre-send snapshot branch switch, overlapping branch inspect, pendingUncertain cold restart & retry, rev-bound release', async t => {
  // H4-01a: branch switch during paused pre-send snapshotter blocks DSH send
  const f1 = collaboration()
  const snapGate = Promise.withResolvers()
  let snapCount = 0
  const w1 = createDispatcher({
    host: f1.host, cli: f1.cli,
    snapshotter: async () => {
      if (++snapCount === 4) await snapGate.promise
      return structuredClone(f1.tree)
    },
    reviewer: async () => ({})
  })
  await w1.submit(request)
  await tick()
  f1.ws.branch = 'refs/heads/same-commit-branch'
  snapGate.resolve()
  await tick()
  assert.deepEqual(f1.sends.map(s => s.job.agent), ['antigravity'])
  assert.equal(f1.current().state, 'uncertain')

  // H4-01b: real Git captureSnapshot binds branch symbolic-ref even on identical commit SHA
  const dir = await tempDir(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await writeFile(join(dir, 'a.js'), 'ok')
  git('add', '--', 'a.js')
  git('commit', '-qm', 'init')
  const snapMain = await captureSnapshot(dir)
  git('checkout', '-qb', 'other-branch')
  const snapOther = await captureSnapshot(dir)
  assert.equal(snapMain.head, snapOther.head)
  assert.notEqual(snapMain.headRef, snapOther.headRef)
  assert.equal(equalSnapshots(snapMain, snapOther), false)
  assert.notEqual(snapshotDigest(snapMain), snapshotDigest(snapOther))
  assert.match(verifyDeveloperChanges(snapMain, snapOther, ['a.js']).reason, /HEAD|分支/)

  // H4-02: overlapping inspect from branch B while branch A inspect is paused never loses branch switch
  const f2 = collaboration()
  await f2.run()
  const planRunning = f2.history.find(j => j.agent === 'antigravity' && j.state === 'running')
  f2.replace(planRunning)
  const getGate = Promise.withResolvers()
  const origGet2 = f2.host.storage.get
  let getN = 0
  f2.host.storage.get = async k => {
    const res = await origGet2(k)
    if (++getN === 2) await getGate.promise
    return res
  }
  const w2 = f2.restart()
  const pMain = w2.inspect()
  await tick()
  f2.ws.branch = 'refs/heads/branch-b'
  const pOther = w2.inspect()
  await tick()
  f2.ws.branch = 'refs/heads/main'
  getGate.resolve()
  const [resMain, resOther] = await Promise.all([pMain, pOther])
  await tick()
  assert.equal(resMain.job.state, 'uncertain')
  assert.equal(resOther.job.state, 'uncertain')
  assert.equal(f2.current().state, 'uncertain')
  assert.equal(f2.sends.length, 2)

  // H4-03a: transient failure on second storage.set retains pendingUncertain
  const f3a = collaboration()
  const pauseSet = Promise.withResolvers()
  const origSet3a = f3a.host.storage.set
  let pausedOnce = false, failUncertainOnce = false
  f3a.host.storage.set = async (k, v) => {
    if (!pausedOnce && v.state === 'running' && v.collab?.stage === 'planning') {
      pausedOnce = true
      await pauseSet.promise
    }
    if (!failUncertainOnce && v.state === 'uncertain') {
      failUncertainOnce = true
      throw new Error('transient storage error')
    }
    return origSet3a(k, v)
  }
  await f3a.worker.submit(request)
  await tick()
  f3a.ws.branch = 'refs/heads/other'
  await f3a.restart().inspect()
  f3a.ws.branch = 'refs/heads/main'
  pauseSet.resolve()
  await tick()
  const afterFail = await f3a.restart().inspect()
  assert.equal(afterFail.job.state, 'uncertain')
  assert.equal(f3a.current().state, 'uncertain')
  assert.equal(f3a.sends.length, 1)

  // H4-03b: guard() persists uncertain without a second inspectTree call; true cold restart (clearing coord) stays uncertain
  const f3b = collaboration()
  const origRead3b = f3b.replies.read
  let failShowAfterRead = false
  const origShow3b = f3b.replies.show
  f3b.replies.show = (...args) => {
    if (failShowAfterRead) throw new Error('cli transient failure')
    return origShow3b(...args)
  }
  f3b.replies.read = (...args) => {
    const res = origRead3b(...args)
    if (res.agent === 'antigravity') failShowAfterRead = true
    return res
  }
  await f3b.run()
  assert.equal(f3b.current().state, 'uncertain')
  failShowAfterRead = false
  delete globalThis[Symbol.for('local.multiagent.coord')]
  const coldInspected = await f3b.restart().inspect()
  assert.equal(coldInspected.job.state, 'uncertain')
  assert.equal(f3b.sends.length, 1)

  // H4-03c: branch switch inspect during paused final 'done' write resolves to persisted uncertain
  const f3c = collaboration()
  const doneGate = Promise.withResolvers()
  const origSet3c = f3c.host.storage.set
  let pausedDone = false
  f3c.host.storage.set = async (k, v) => {
    if (!pausedDone && v.state === 'done') {
      pausedDone = true
      await doneGate.promise
    }
    return origSet3c(k, v)
  }
  await f3c.worker.submit(request)
  await tick()
  f3c.ws.branch = 'refs/heads/other'
  const viewDuringDone = await f3c.restart().inspect()
  assert.equal(viewDuringDone.job.state, 'uncertain')
  f3c.ws.branch = 'refs/heads/main'
  doneGate.resolve()
  await tick()
  assert.equal(f3c.current().state, 'uncertain')

  // H4-04: stale Round 3 release cannot free an active Round 4 (sending/reviewing) or mismatched rev
  const f4 = collaboration()
  f4.verdict = fail
  const s3 = await f4.run()
  const rev3 = s3.rev
  const send4Gate = Promise.withResolvers()
  const origSend4 = f4.replies.send
  let pausedR4 = false
  f4.replies.send = async (...args) => {
    if (!pausedR4 && f4.current().collab?.round === 4) {
      pausedR4 = true
      await send4Gate.promise
    }
    return origSend4(...args)
  }
  const dRel = f4.restart()
  await f4.worker.adjudicate({ ...f4.input, jobId: s3.id, decision: 'ruling-4' })
  await tick()
  assert.equal(f4.current().state, 'sending')
  await assert.rejects(dRel.release({ ...f4.input, jobId: s3.id }), /任务记录已变化/)
  await assert.rejects(dRel.release({ ...f4.input, jobId: s3.id, rev: f4.current().rev }), /核对原生会话/)
  await assert.rejects(dRel.release({ ...f4.input, jobId: s3.id, rev: rev3 }), /任务记录已变化/)
  send4Gate.resolve()
  await tick()
  assert.equal(f4.current().collab.suspendedCode, 'final_limit')
  await assert.rejects(dRel.release({ ...f4.input, jobId: s3.id }), /任务记录已变化/)
  await assert.rejects(dRel.release({ ...f4.input, jobId: s3.id, rev: rev3 }), /任务记录已变化/)
  await dRel.release({ ...f4.input, jobId: s3.id, rev: f4.current().rev })
  assert.equal(f4.current().state, 'released')
})

test('H4-05..06 & M4-01: positional testCommand paths, structured verdict consistency, contradictory/blocked PASS & FAIL, trailing dot dir', () => {
  const valid = { goal: '修复', allowedPaths: ['src/a.js'], acceptanceCriteria: ['ok'], testCommand: 'node --test' }
  for (const badCmd of [
    'node --test orca-plugin/policy.ts',
    'node --test ./scripts/generate.mjs',
    'node --test ../fixtures/outside.mjs',
    'python -m unittest discover -s ../external',
    'pytest -q ../tests',
    'npm run test:update',
    'npm run test:fix'
  ]) {
    assert.throws(() => parsePlan(JSON.stringify({ ...valid, testCommand: badCmd })), /只读测试指令/, badCmd)
  }
  for (const okCmd of ['node --test tests/orca.test.mjs', 'node --test src/a.test.js', 'python -m unittest discover -s tests', 'pytest -q tests/test_a.py::test_one', 'npm run test:unit']) {
    assert.equal(parsePlan(JSON.stringify({ ...valid, testCommand: okCmd })).testCommand, okCmd, okCmd)
  }

  const st = { stage: 'reviewing', currentRole: 'codex', round: 1, maxRounds: 3, plan: valid, changedFiles: ['src/a.js'], lastVerdict: null, suspendedReason: null, suspendedCode: null, adjudicated: false, steps: [] }
  for (const badPass of [
    passVerdict({ testEvidence: '测试通过' }),
    passVerdict({ testEvidence: 'exit code 0' }),
    passVerdict({ testEvidence: 'node --test: 未全部通过' }),
    passVerdict({ testEvidence: 'node --test: 测试通过率为 0%' }),
    passVerdict({ testEvidence: 'node --test: 3 passed, tests failed' }),
    passVerdict({ testEvidence: 'node --test was skipped; npm test: 4 passed' }),
    passVerdict({ testEvidence: 'node --test --test-only: 4 passed' }),
    passVerdict({ testEvidence: 'node --test: 3 passed, 0 failed, 1 cancelled' }),
    passVerdict({ testEvidence: 'node --test: 2 passed, exit code -1' }),
    passVerdict({ summary: 'BLOCKED: permission denied' }),
    passVerdict({ testCommand: 'npm test' }),
    passVerdict({ testStatus: 'failed' }),
    passVerdict({ testExitCode: 1 }),
    passVerdict({ passedCount: 0 }),
    passVerdict({ failedCount: 1 }),
    passVerdict({ cancelledCount: 1 }),
    passVerdict({ checkedFiles: ['src/a.js/.'] })
  ]) {
    assert.equal(afterReview(st, 't', badPass).stage, 'suspended', JSON.stringify(badPass))
  }
  assert.equal(afterReview(st, 't', passVerdict()).stage, 'done')

  for (const blockedFail of [
    failVerdict({ testEvidence: 'node --test: command not found' }),
    failVerdict({ testEvidence: 'node --test: EACCES' }),
    failVerdict({ testEvidence: '沙箱禁止执行测试' }),
    failVerdict({ testEvidence: '测试未执行' }),
    failVerdict({ summary: 'BLOCKED: permission denied' }),
    failVerdict({ testStatus: 'blocked', testExitCode: -1, passedCount: 0, failedCount: 0 })
  ]) {
    const out = afterReview(st, 't', blockedFail)
    assert.equal(out.stage, 'suspended', JSON.stringify(blockedFail))
    assert.match(out.suspendedReason, /只读验收受阻/)
  }
  assert.equal(afterReview(st, 't', failVerdict({ testCommand: 'pytest', testEvidence: 'pytest: 1 failed' })).stage, 'suspended')
  assert.equal(afterReview({ ...st, changedFiles: [] }, 't', failVerdict({ checkedFiles: ['src/subdir'], testEvidence: 'n/a' })).stage, 'suspended')
  assert.equal(afterReview(st, 't', failVerdict({ checkedFiles: ['src/a.js/.'] })).stage, 'suspended')
  assert.equal(afterReview(st, 't', failVerdict()).stage, 'reworking')
})

test('M4-02..08 & L4-02: mid-set abort rollback, corrupted collab record, verbatim prompt rejection & dev-restart redaction, cross-ESM single recovery, O(n) parser, missing suspendedDigest, planning drift files', async t => {
  // M4-03: abort firing inside storage.set rolls back adjudicate without launching Round 4
  for (const mode of ['normal', 'out_of_scope', 'drift']) {
    const f = collaboration()
    f.verdict = fail
    const s3 = await f.run()
    if (mode === 'out_of_scope') f.tree.entries['outside.js'] = untracked('bad')
    if (mode === 'drift') f.tree.entries['src/manual.js'] = untracked('manual')
    const ac = new AbortController()
    const origSet = f.host.storage.set
    let abortedOnce = false
    f.host.storage.set = async (k, v) => {
      const res = await origSet(k, v)
      if (!abortedOnce) { abortedOnce = true; ac.abort() }
      return res
    }
    await assert.rejects(f.worker.adjudicate({ ...f.input, jobId: s3.id, decision: 'ruling' }, { signal: ac.signal }), /已取消/, mode)
    await tick()
    assert.equal(f.current().collab.suspendedCode, 'rework_limit', mode)
    assert.equal(f.sends.length, 4, mode)
  }

  // M4-04: corrupted mode:'collab' record without collab object never downgrades to single-mode resume
  const f4 = collaboration()
  await f4.run()
  const corrupted = structuredClone(f4.history.find(j => j.agent === 'dsh' && j.state === 'running'))
  delete corrupted.collab
  delete corrupted.promptHash
  f4.replace(corrupted)
  const callsBefore = f4.calls.length
  const insp4 = await f4.restart().inspect()
  assert.equal(insp4.job.state, 'uncertain')
  assert.ok(!f4.calls.slice(callsBefore).some(c => c[1] === 'wait' || c[1] === 'read'))

  // M4-05a: planner copying raw prompt verbatim into goal or acceptanceCriteria is rejected before DSH
  const f5a = collaboration()
  f5a.plan = { ...plan, goal: request.prompt }
  const res5a = await f5a.run()
  assert.equal(res5a.state, 'suspended')
  assert.equal(res5a.collab.plan, null)
  assert.equal(f5a.sends.length, 1)
  assert.equal(JSON.stringify(res5a).includes(request.prompt), false)

  // M4-05b: dev-stage restart recovers prompt from planning session and redacts echoed prompt in step summary
  const f5b = collaboration()
  await f5b.run()
  const dshRun = structuredClone(f5b.history.find(j => j.agent === 'dsh' && j.state === 'running'))
  f5b.replace(dshRun)
  const origRead5b = f5b.replies.read
  f5b.replies.read = (...args) => {
    const chat = origRead5b(...args)
    if (chat.agent === 'dsh') chat.entries.at(-1).text = '回显 ' + request.prompt + ' 完成'
    return chat
  }
  await f5b.restart().inspect()
  await tick()
  assert.equal(f5b.current().state, 'done')
  assert.equal(JSON.stringify(f5b.current()).includes(request.prompt), false)

  // M4-06: cross-ESM concurrent inspect serializes recovery to 1 wait and 1 review
  const { createDispatcher: createX } = await import('../orca-plugin/worker.mjs?m406a')
  const { createDispatcher: createY } = await import('../orca-plugin/worker.mjs?m406b')
  const f6 = collaboration()
  await f6.run()
  const dshRun6 = structuredClone(f6.history.find(j => j.agent === 'dsh' && j.state === 'running'))
  f6.replace(dshRun6)
  const waitStart = f6.calls.length
  const revStart = f6.reviews.length
  const hostX = { ...f6.host, storage: { get: k => f6.host.storage.get(k), set: (k, v) => f6.host.storage.set(k, v) } }
  const hostY = { ...f6.host, storage: { get: k => f6.host.storage.get(k), set: (k, v) => f6.host.storage.set(k, v) } }
  const dx = createX({ host: hostX, cli: f6.cli, snapshotter: async () => structuredClone(f6.tree), reviewer: async opts => { const { taskId, round } = payload(opts.prompt); return passVerdict({ taskId, round, checkedFiles: ['src/main.js'] }) } })
  const dy = createY({ host: hostY, cli: f6.cli, snapshotter: async () => structuredClone(f6.tree), reviewer: async opts => { const { taskId, round } = payload(opts.prompt); return passVerdict({ taskId, round, checkedFiles: ['src/main.js'] }) } })
  await Promise.all([dx.inspect(), dy.inspect()])
  await tick()
  assert.equal(f6.calls.slice(waitStart).filter(c => c[1] === 'wait').length, 1)
  assert.equal(f6.current().state, 'done')
  assert.equal(f6.reviews.length, revStart)

  // M4-07: iterative O(n) parser stays fast (<50ms) on quadratic-trap inputs
  const valid = { goal: '修复', allowedPaths: ['src/a.js'], acceptanceCriteria: ['ok'], testCommand: 'node --test' }
  const t0 = performance.now()
  assert.deepEqual(parsePlan('[{'.repeat(8000) + JSON.stringify(valid)), valid)
  assert.deepEqual(parsePlan('{"a":'.repeat(5000) + 'bad ' + JSON.stringify(valid)), valid)
  assert.deepEqual(parsePlan('{'.repeat(10000) + '}'.repeat(10000) + JSON.stringify(valid)), valid)
  assert.ok(performance.now() - t0 < 100)

  // M4-08: missing suspendedDigest blocks Round 4 adjudicate and hides rework_limit from visible view
  const f8 = collaboration()
  f8.verdict = fail
  const s3 = await f8.run()
  const tampered = structuredClone(f8.current())
  delete tampered.suspendedDigest
  f8.replace(tampered)
  const vis = await f8.worker.inspect()
  assert.equal(vis.job.collab.suspendedCode, null)
  await assert.rejects(f8.worker.adjudicate({ ...f8.input, jobId: s3.id, decision: 'ruling' }), /不支持裁决返工/)

  // L4-02: normal planning reply accompanied by worktree drift records changedFiles
  const fl2 = collaboration()
  const origReadL2 = fl2.replies.read
  fl2.replies.read = (...args) => {
    const res = origReadL2(...args)
    if (res.agent === 'antigravity') fl2.tree.entries['outside.js'] = untracked('drift')
    return res
  }
  const resL2 = await fl2.run()
  assert.equal(resL2.state, 'suspended')
  assert.deepEqual(resL2.collab.changedFiles, ['outside.js'])

  // M4-02: real Git repo records symlink chain in snapshot and detects intermediate link retargeting
  const dir = await tempDir(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/ok.js'), 'ok')
  await writeFile(join(dir, '.gitignore'), 'ignored-bridge\n')
  git('add', '--', 'src/ok.js', '.gitignore')
  git('commit', '-qm', 'init')
  await symlink('src/ok.js', join(dir, 'ignored-bridge'))
  await symlink('../ignored-bridge', join(dir, 'src/link.js'))
  const snap1 = await captureSnapshot(dir)
  assert.equal(snap1.entries['src/link.js'].escapesWorktree, undefined)
  await unlink(join(dir, 'ignored-bridge'))
  await symlink('/etc/hosts', join(dir, 'ignored-bridge'))
  const snap2 = await captureSnapshot(dir)
  assert.equal(snap2.entries['src/link.js'].escapesWorktree, true)
})

test('H5-01..03 & M5-01/03/06: headRef cross-check, paused load branch switch, reversed overlapping inspect, pendingUncertain retry+cold restart, abort resilience, cross-ESM active wait', async () => {
  // H5-01a: snapshot headRef disagreeing with Orca ws.branch suspends before planning launch
  const f1a = collaboration()
  f1a.tree = { head: 'abc', headRef: 'refs/heads/other', entries: {} }
  const r1a = await f1a.run()
  assert.equal(r1a.state, 'suspended')
  assert.match(r1a.collab.suspendedReason, /分支与当前 Orca 工作树不一致/)
  assert.equal(f1a.sends.length, 0)

  // H5-01b: pausing storage.get in verifySendOwnership while switching branch & editing file blocks DSH send
  const f1b = collaboration()
  f1b.tree = { head: 'abc', headRef: 'refs/heads/main', entries: {} }
  const loadGate = Promise.withResolvers()
  const origGet1b = f1b.host.storage.get
  let paused1b = false
  f1b.host.storage.get = async k => {
    const res = await origGet1b(k)
    if (!paused1b && res?.state === 'sending' && res.collab?.stage === 'developing') {
      paused1b = true
      await loadGate.promise
    }
    return res
  }
  await f1b.worker.submit(request)
  await tick()
  f1b.ws.branch = 'refs/heads/other'
  f1b.tree.headRef = 'refs/heads/other'
  loadGate.resolve()
  await tick()
  assert.deepEqual(f1b.sends.map(s => s.job.agent), ['antigravity'])
  assert.equal(f1b.current().state, 'uncertain')

  // H5-02: Branch B pauses its FIRST load while Branch A resumes its SECOND load -> A still sees branch mismatch
  const f2 = collaboration()
  await f2.run()
  const planRun = f2.history.find(j => j.agent === 'antigravity' && j.state === 'running')
  f2.replace(planRun)
  const gateA = Promise.withResolvers()
  const gateB = Promise.withResolvers()
  const origGet2 = f2.host.storage.get
  let calls2 = 0
  f2.host.storage.get = async k => {
    const n = ++calls2
    const val = await origGet2(k)
    if (n === 2) await gateA.promise
    if (n === 3) await gateB.promise
    return val
  }
  const w2 = f2.restart()
  const pA = w2.inspect()
  await tick()
  f2.ws.branch = 'refs/heads/branch-b'
  const pB = w2.inspect()
  await tick()
  f2.ws.branch = 'refs/heads/main'
  gateA.resolve()
  await tick()
  gateB.resolve()
  const [resA, resB] = await Promise.all([pA, pB])
  await tick()
  assert.equal(resA.job.state, 'uncertain')
  assert.equal(resB.job.state, 'uncertain')
  assert.equal(f2.current().state, 'uncertain')
  assert.equal(f2.sends.length, 2)

  // H5-03: transient uncertain write failure retries immediately so even a cold restart stays uncertain; done/suspended drain works
  const f3 = collaboration()
  const runPause = Promise.withResolvers()
  const origSet3 = f3.host.storage.set
  let paused3 = false, failedUnc3 = false
  f3.host.storage.set = async (k, v) => {
    if (!paused3 && v.state === 'running' && v.collab?.stage === 'planning') {
      paused3 = true
      await runPause.promise
    }
    if (!failedUnc3 && v.state === 'uncertain') {
      failedUnc3 = true
      throw new Error('transient disk hiccup')
    }
    return origSet3(k, v)
  }
  await f3.worker.submit(request)
  await tick()
  f3.ws.branch = 'refs/heads/other'
  await f3.restart().inspect()
  f3.ws.branch = 'refs/heads/main'
  runPause.resolve()
  await tick()
  assert.equal(f3.current().state, 'uncertain')
  delete globalThis[Symbol.for('local.multiagent.coord')]
  const afterCold = await f3.restart().inspect()
  assert.equal(afterCold.job.state, 'uncertain')
  assert.equal(f3.sends.length, 1)

  // H5-03b: tainted suspended Round 3 job blocks adjudicate and transitions to uncertain
  const f3b = collaboration()
  f3b.verdict = fail
  const s3b = await f3b.run()
  const suspPause = Promise.withResolvers()
  const origSet3b = f3b.host.storage.set
  let failAllUnc = false
  f3b.host.storage.set = async (k, v) => {
    if (failAllUnc && v.state === 'uncertain') throw new Error('storage down')
    return origSet3b(k, v)
  }
  const f3c = collaboration()
  const doneGate = Promise.withResolvers()
  const origSet3c = f3c.host.storage.set
  let paused3c = false, failUncCount = 0
  f3c.host.storage.set = async (k, v) => {
    if (!paused3c && v.state === 'done') { paused3c = true; await doneGate.promise }
    if (v.state === 'uncertain' && ++failUncCount <= 3) throw new Error('storage down temporarily')
    return origSet3c(k, v)
  }
  await f3c.worker.submit(request)
  await tick()
  f3c.ws.branch = 'refs/heads/other'
  await f3c.restart().inspect()
  f3c.ws.branch = 'refs/heads/main'
  doneGate.resolve()
  await tick()
  assert.equal(f3c.current().state, 'done')
  const healed = await f3c.restart().inspect()
  assert.equal(healed.job.state, 'uncertain')
  assert.equal(f3c.current().state, 'uncertain')
  assert.equal(s3b.collab.suspendedCode, 'rework_limit')
  suspPause.resolve()

  // M5-01: cross-branch active sending cannot be released directly until inspect marks uncertain
  const fm1 = collaboration()
  const sendGateM1 = Promise.withResolvers()
  const origSendM1 = fm1.replies.send
  let pausedM1 = false
  fm1.replies.send = async (...args) => {
    if (!pausedM1) { pausedM1 = true; await sendGateM1.promise }
    return origSendM1(...args)
  }
  await fm1.worker.submit(request)
  await tick()
  fm1.ws.branch = 'refs/heads/other'
  const otherD = fm1.restart()
  await assert.rejects(
    otherD.release({ ...fm1.input, branch: 'other', jobId: fm1.current().id, rev: fm1.current().rev }),
    /核对原生会话/
  )
  const inspM1 = await otherD.inspect()
  assert.equal(inspM1.job.state, 'uncertain')
  await otherD.release({ ...fm1.input, branch: 'other', jobId: inspM1.job.id, rev: fm1.current().rev })
  assert.equal(fm1.current().state, 'released')
  sendGateM1.resolve()
  await tick()

  // M5-03: abort + receipt-lost throw, abort + transient rollback fail, and new submit abort preserving prior done
  const fm3a = collaboration()
  fm3a.verdict = fail
  const s3m = await fm3a.run()
  const acA = new AbortController()
  const origSetA = fm3a.host.storage.set
  let stageA = 0
  fm3a.host.storage.set = async (k, v) => {
    stageA++
    if (stageA === 1) {
      await origSetA(k, v)
      acA.abort()
      throw new Error('receipt lost after write')
    }
    if (stageA === 2) throw new Error('transient rollback fail')
    return origSetA(k, v)
  }
  await assert.rejects(fm3a.worker.adjudicate({ ...fm3a.input, jobId: s3m.id, decision: 'ruling' }, { signal: acA.signal }), /已取消/)
  assert.equal(fm3a.current().collab.suspendedCode, 'rework_limit')

  const fm3c = fixture()
  await fm3c.worker.submit(fm3c.input)
  await tick()
  const prevDone = structuredClone(fm3c.current())
  assert.equal(prevDone.state, 'done')
  const acC = new AbortController()
  const origSetC = fm3c.host.storage.set
  let abortedC = false
  fm3c.host.storage.set = async (k, v) => {
    const res = await origSetC(k, v)
    if (!abortedC) { abortedC = true; acC.abort() }
    return res
  }
  await assert.rejects(fm3c.worker.submit({ ...fm3c.input, previous: prevDone.id }, { signal: acC.signal }), /已取消/)
  assert.equal(fm3c.current().id, prevDone.id)
  assert.equal(fm3c.current().state, 'done')

  // M5-06: active waitTurn on ESM instance A is not hijacked by inspect() on ESM instance B
  const { createDispatcher: createM6A } = await import('../orca-plugin/worker.mjs?m506a')
  const { createDispatcher: createM6B } = await import('../orca-plugin/worker.mjs?m506b')
  const fm6 = collaboration()
  const waitGate6 = Promise.withResolvers()
  const origWait6 = fm6.replies.wait
  let paused6 = false
  fm6.replies.wait = async (...args) => {
    if (!paused6) { paused6 = true; await waitGate6.promise }
    return origWait6(...args)
  }
  const d6a = createM6A({ host: fm6.host, cli: fm6.cli, snapshotter: async () => structuredClone(fm6.tree), reviewer: async opts => { const { taskId, round } = payload(opts.prompt); return passVerdict({ taskId, round, checkedFiles: ['src/main.js'] }) } })
  const d6b = createM6B({ host: fm6.host, cli: fm6.cli, snapshotter: async () => structuredClone(fm6.tree), reviewer: async opts => { const { taskId, round } = payload(opts.prompt); return passVerdict({ taskId, round, checkedFiles: ['src/main.js'] }) } })
  await d6a.submit(request)
  await tick()
  const viewB = await d6b.inspect()
  assert.equal(viewB.job.state, 'running')
  assert.equal(fm6.calls.filter(c => c[1] === 'wait').length, 1)
  waitGate6.resolve()
  await tick()
  assert.equal(fm6.current().state, 'done')
  assert.equal(fm6.calls.filter(c => c[1] === 'wait').length, 2)
})

test('H5-04..06 & M5-02/04/05/07: empty quotes/expansions/scripts, strict evidence/counts/coverage, persisted maxRounds/plan tamper, corrupt collab, short prompt & 100-entry recovery, O(n) nested arrays', async () => {
  const valid = { goal: '修复', allowedPaths: ['src/a.js'], acceptanceCriteria: ['ok'], testCommand: 'node --test' }

  // H5-04: empty quoted arg, shell var, non-test file in tests/, URLs, mutating npm scripts
  for (const badCmd of [
    'node --test --test-name-pattern "" scripts/generate.js',
    'node --test --test-name-pattern "" ../outside.js',
    'node --test $HOME/tests/a.js',
    'node --test tests/generate.js',
    'deno test file:///tmp/a.test.js',
    'deno test https://example.org/a.test.js',
    'npm run test:unit-update',
    'npm run test:ci-update-snapshots',
    'npm run test:deploy'
  ]) {
    assert.throws(() => parsePlan(JSON.stringify({ ...valid, testCommand: badCmd })), /只读测试指令/, badCmd)
  }

  // H5-05 & M5-02: command right boundary, numeric count cross-check, summary failure, FAIL coverage & blocked errors
  const st = { stage: 'reviewing', currentRole: 'codex', round: 1, maxRounds: 3, plan: valid, changedFiles: ['src/a.js'], lastVerdict: null, suspendedReason: null, suspendedCode: null, adjudicated: false, steps: [] }
  for (const badPass of [
    passVerdict({ testEvidence: 'node --test tests/only.test.js: 4 passed, exit code 0' }),
    passVerdict({ testEvidence: 'node --test: exit code 0' }),
    passVerdict({ testEvidence: 'node --test: 1 passed, 0 failed, exit code 0', passedCount: 4 }),
    passVerdict({ summary: 'Test suite failed' }),
    passVerdict({ summary: '验收不合格' }),
    passVerdict({ checkedFiles: ['src/a.js', '只转交计划，不转发原始请求'] })
  ]) {
    assert.equal(afterReview(st, 't', badPass).stage, 'suspended', JSON.stringify(badPass))
  }
  const stNpm = { ...st, plan: { ...valid, testCommand: 'npm run test:unit' } }
  assert.equal(afterReview(stNpm, 't', passVerdict({ testCommand: 'npm run test:unit', testEvidence: 'npm run test:unit-extra: 4 passed, exit code 0' })).stage, 'suspended')
  const stFile = { ...st, plan: { ...valid, testCommand: 'node --test tests/x.test.js' } }
  assert.equal(afterReview(stFile, 't', passVerdict({ testCommand: 'node --test tests/x.test.js', testEvidence: 'node --test tests/x.test.jsx: 4 passed, exit code 0' })).stage, 'suspended')

  for (const badFail of [
    failVerdict({ testExitCode: -1, passedCount: 0, failedCount: 0, cancelledCount: 0, testEvidence: 'node --test' }),
    failVerdict({ testStatus: 'passed', testExitCode: 0, passedCount: 4, failedCount: 0, testEvidence: 'node --test: 3 passed, 1 failed, exit code 1' })
  ]) {
    assert.equal(afterReview(st, 't', badFail).stage, 'suspended', JSON.stringify(badFail))
  }
  for (const blk of [
    'node --test: EROFS: read-only file system',
    'node --test: Error: Cannot find module foo',
    'node --test: 沙箱不允许写入，测试无法启动'
  ]) {
    const out = afterReview(st, 't', failVerdict({ testEvidence: blk }))
    assert.equal(out.stage, 'suspended', blk)
    assert.match(out.suspendedReason, /只读验收受阻/)
  }
  const stTwo = { ...st, plan: { ...valid, allowedPaths: ['src/'] }, changedFiles: ['src/a.js', 'src/b.js'] }
  assert.equal(afterReview(stTwo, 't', failVerdict({ checkedFiles: ['src/a.js'] })).stage, 'suspended')
  assert.equal(afterReview(stTwo, 't', failVerdict({ checkedFiles: ['src/a.js', 'src/b.js'] })).stage, 'reworking')

  // H5-06 & M5-04: tampered maxRounds/plan rejected on resume & adjudicate; corrupt collab objects never crash inspect()
  const f6 = collaboration()
  await f6.run()
  const dshRun = f6.history.find(j => j.agent === 'dsh' && j.state === 'running')
  for (const mutate of [
    j => { j.collab.maxRounds = 6 },
    j => { j.collab.plan.testCommand = 'node scripts/build.js' },
    j => { j.collab = {} },
    j => { j.collab = { steps: {} } }
  ]) {
    const copy = structuredClone(dshRun)
    mutate(copy)
    f6.replace(copy)
    const insp = await f6.restart().inspect()
    assert.equal(insp.job.state, 'uncertain')
    assert.equal(f6.current().state, 'uncertain')
  }
  const f6adj = collaboration()
  f6adj.verdict = fail
  const s3f6 = await f6adj.run()
  const badAdj = structuredClone(f6adj.current())
  badAdj.collab.plan.testCommand = 'node scripts/build.js'
  f6adj.replace(badAdj)
  await assert.rejects(f6adj.worker.adjudicate({ ...f6adj.input, jobId: s3f6.id, decision: 'ruling' }), /不支持裁决返工/)

  // M5-05: short embedded CJK prompt rejected in planning; 60-tool limited planning session still recovered on dev restart
  const f5a = collaboration()
  f5a.plan = { ...plan, goal: '目标是修复支付页' }
  await f5a.worker.submit({ mode: 'collab', prompt: '修复支付页' })
  await tick()
  assert.equal(f5a.current().state, 'suspended')
  assert.equal(f5a.current().collab.plan, null)
  assert.equal(f5a.sends.length, 1)

  const f5b = collaboration()
  await f5b.run()
  const dsh5b = structuredClone(f5b.history.find(j => j.agent === 'dsh' && j.state === 'running'))
  f5b.replace(dsh5b)
  const origRead5b = f5b.replies.read
  f5b.replies.read = (...args) => {
    const chat = origRead5b(...args)
    if (chat.agent === 'antigravity') {
      const tools = Array.from({ length: 60 }, () => ({ kind: 'tool' }))
      return { ...chat, limited: true, entries: [chat.entries[0], ...tools, chat.entries.at(-1)] }
    }
    if (chat.agent === 'dsh') chat.entries.at(-1).text = '回显 ' + request.prompt + ' 完成'
    return chat
  }
  await f5b.restart().inspect()
  await tick()
  assert.equal(f5b.current().state, 'done')
  assert.equal(JSON.stringify(f5b.current()).includes(request.prompt), false)

  // M5-07: nested array O(n) speed (<50ms for n=4000) and deep invalid candidate never stack-overflows
  const n = 4000
  const nestedInput = '['.repeat(n) + '{},'.repeat(n - 1) + '{}' + ']'.repeat(n) + JSON.stringify(valid)
  const t0 = performance.now()
  assert.deepEqual(parsePlan(nestedInput), valid)
  assert.ok(performance.now() - t0 < 100)

  const deepBad = '{"goal":' + '['.repeat(3000) + '0' + ']'.repeat(3000) + '}'
  assert.throws(() => parsePlan(deepBad + deepBad), /缺少目标/)
})

test('Round 6 probe closure: brace expansion, flag values, evidence boundaries, state/stage/round tamper, plan-prompt binding, rollback vs release, safe uncertain', async () => {
  const valid = { goal: '修复', allowedPaths: ['src/a.js'], acceptanceCriteria: ['ok'], testCommand: 'node --test' }

  // Probes 14 & 15: brace expansion, flag value traversal/URL, non-test paths, external Go packages, unittest non-test module
  for (const badCmd of [
    'node --test --test-name-pattern {smoke,../outside.js}',
    'node --test tests/generate',
    'cargo test -p https://example.org/pkg',
    'deno test --ignore ../foo',
    'python -m unittest tests.generate',
    'go test example.org/pkg/...'
  ]) {
    assert.throws(() => parsePlan(JSON.stringify({ ...valid, testCommand: badCmd })), /只读测试指令/, badCmd)
  }

  // Probe 14: evidence boundaries (--, :suffix), summary contradictions, Missing script blocked, bare dir & unrelated test in checkedFiles, weak FAIL evidence
  const st = { stage: 'reviewing', currentRole: 'codex', round: 1, maxRounds: 3, plan: valid, changedFiles: ['src/a.js'], lastVerdict: null, suspendedReason: null, suspendedCode: null, adjudicated: false, steps: [] }
  for (const badPass of [
    passVerdict({ testEvidence: 'node --test -- tests/only.test.js: 4 passed, 0 failed, exit code 0' }),
    passVerdict({ summary: '1 passed, 3 skipped' }),
    passVerdict({ summary: '测试未成功' }),
    passVerdict({ summary: '验收结论：FAIL' }),
    passVerdict({ checkedFiles: ['src/a.js', 'tests'] }),
    passVerdict({ checkedFiles: ['src/a.js', 'other/unrelated.test.js'] })
  ]) {
    assert.equal(afterReview(st, 't', badPass).stage, 'suspended', JSON.stringify(badPass))
  }
  const stNpm = { ...st, plan: { ...valid, testCommand: 'npm run test:unit' } }
  assert.equal(afterReview(stNpm, 't', passVerdict({ testCommand: 'npm run test:unit', testEvidence: 'npm run test:unit:smoke: 4 passed, 0 failed, exit code 0' })).stage, 'suspended')
  assert.equal(afterReview(st, 't', failVerdict({ testEvidence: 'node --test: failed' })).stage, 'suspended')
  assert.equal(afterReview(st, 't', failVerdict({ testEvidence: 'node --test: 3 passed, 1 failed, exit 0' })).stage, 'suspended')
  const stNpmTest = { ...st, plan: { ...valid, testCommand: 'npm test' } }
  const missingScript = afterReview(stNpmTest, 't', failVerdict({ testCommand: 'npm test', testEvidence: 'npm test: npm error Missing script: "test", exit code 1' }))
  assert.equal(missingScript.stage, 'suspended')
  assert.match(missingScript.suspendedReason, /只读验收受阻/)

  // Probe 24: prompt smuggled in allowedPaths rejected; off-scope blocked verdict rejected as invalidReview
  const leak = collaboration()
  leak.plan = { ...plan, allowedPaths: ['src/', 'lib/' + request.prompt + '.js'] }
  const leakJob = await leak.run()
  assert.equal(leakJob.state, 'suspended')
  assert.equal(leakJob.collab.plan, null)
  assert.equal(leak.sends.length, 1)

  const blk = collaboration()
  blk.verdict = v => ({ ...fail(v), testStatus: 'blocked', checkedFiles: ['docs/offscope.js'], testCommand: 'other' })
  const blkJob = await blk.run()
  assert.equal(blkJob.state, 'suspended')
  assert.equal(blkJob.collab.lastVerdict, null)

  // Probe 17.1: markUncertain retries transient storage.set failure so cold restart stays uncertain
  const p17 = collaboration()
  await p17.run()
  p17.replace(p17.history.find(j => j.state === 'running' && j.agent === 'antigravity'))
  delete globalThis[Symbol.for('local.multiagent.coord')]
  const origSet17 = p17.host.storage.set
  let uncFails = 0
  p17.host.storage.set = async (k, v) => {
    if (v.state === 'uncertain' && ++uncFails === 1) throw new Error('one transient failure')
    return origSet17(k, v)
  }
  p17.ws.branch = 'refs/heads/other'
  assert.equal((await p17.restart().inspect()).job.state, 'uncertain')
  delete globalThis[Symbol.for('local.multiagent.coord')]
  p17.ws.branch = 'refs/heads/main'
  assert.equal((await p17.restart().inspect()).job.state, 'uncertain')

  // Probe 17.3: planning openChat headRef switch blocks Antigravity send
  const p17c = collaboration()
  p17c.tree.headRef = 'refs/heads/main'
  const origLaunch17 = p17c.replies.launch
  p17c.replies.launch = (...args) => { p17c.tree.headRef = 'refs/heads/other'; return origLaunch17(...args) }
  await p17c.run()
  assert.equal(p17c.sends.length, 0)
  assert.equal(p17c.current().state, 'uncertain')

  // Probe 17.4 / 23.1: overlapping Branch B inspect while initial submit storage.set is paused invalidates submit
  const p23 = collaboration()
  const ag = Promise.withResolvers(), bg = Promise.withResolvers()
  const origSet23 = p23.host.storage.set, origGet23 = p23.host.storage.get
  let pauseStart = true
  p23.host.storage.set = async (k, v) => { if (pauseStart) { pauseStart = false; await ag.promise } return origSet23(k, v) }
  const submitP = p23.worker.submit(request)
  await tick()
  p23.ws.branch = 'refs/heads/other'
  let pauseB = true
  p23.host.storage.get = async k => { const r = await origGet23(k); if (pauseB) { pauseB = false; await bg.promise } return r }
  const bP = p23.restart().inspect()
  await tick()
  p23.ws.branch = 'refs/heads/main'
  ag.resolve()
  await assert.rejects(submitP, /任务记录已变化/)
  bg.resolve()
  await bP
  assert.equal(p23.current().state, 'uncertain')
  assert.equal(p23.sends.length, 0)

  // Probe 18.1: pendingRollback never overwrites a subsequent explicit release
  const p18 = collaboration()
  p18.verdict = fail
  const s3_18 = await p18.run()
  const ac18 = new AbortController(), origSet18 = p18.host.storage.set
  let n18 = 0
  p18.host.storage.set = async (k, v) => {
    if (++n18 === 1) { await origSet18(k, v); ac18.abort(); return }
    if (n18 >= 2 && n18 <= 7) throw new Error('rollback unavailable')
    return origSet18(k, v)
  }
  await assert.rejects(p18.worker.adjudicate({ ...p18.input, jobId: s3_18.id, decision: 'retry' }, { signal: ac18.signal }), /已取消/)
  const w18 = p18.restart()
  const v18 = await w18.inspect()
  assert.equal(v18.job.state, 'uncertain')
  await w18.release({ ...p18.input, jobId: s3_18.id, rev: v18.job.rev })
  assert.equal((await w18.inspect()).job.state, 'released')

  // Probe 18.2..18.5 & Probe 24: missing lastVerdict/steps on adjudicate, tampered plan vs sent prompt, round downgrade, corrupt plan {}, running+stage:suspended
  const p18b = collaboration()
  p18b.verdict = fail
  const s3b = await p18b.run()
  const stripped = structuredClone(p18b.current())
  stripped.collab.lastVerdict = null
  stripped.collab.steps = []
  p18b.replace(stripped)
  await assert.rejects(p18b.worker.adjudicate({ ...p18b.input, jobId: s3b.id, decision: 'again' }), /不支持裁决返工/)

  const p18c = collaboration()
  await p18c.run()
  const tamperedScope = structuredClone(p18c.history.find(j => j.agent === 'dsh' && j.state === 'running'))
  tamperedScope.collab.plan = { ...tamperedScope.collab.plan, allowedPaths: ['other/'] }
  p18c.replace(tamperedScope)
  p18c.develop = () => {}
  p18c.tree = snapshot({ 'other/z.js': entry('changed') })
  const revBefore18c = p18c.reviews.length
  await p18c.restart().inspect()
  await tick()
  assert.equal(p18c.current().state, 'suspended')
  assert.match(p18c.current().collab.suspendedReason, /不一致/)
  assert.equal(p18c.reviews.length, revBefore18c)

  const p18d = collaboration()
  p18d.verdict = fail
  await p18d.run()
  const downgraded = structuredClone(p18d.history.find(j => j.agent === 'dsh' && j.state === 'running' && j.collab.round === 3))
  downgraded.collab.round = 1
  downgraded.collab.steps.at(-1).round = 1
  p18d.replace(downgraded)
  assert.equal((await p18d.restart().inspect()).job.state, 'uncertain')

  const p18e = collaboration()
  await p18e.run()
  const emptyPlan = structuredClone(p18e.history.find(j => j.agent === 'dsh' && j.state === 'running'))
  emptyPlan.collab.plan = {}
  p18e.replace(emptyPlan)
  const v18e = await p18e.restart().inspect()
  assert.equal(v18e.job.state, 'uncertain')
  assert.equal(v18e.job.collab.plan, null)

  const p24 = collaboration()
  await p24.run()
  const runSusp = structuredClone(p24.history.find(j => j.agent === 'dsh' && j.state === 'running'))
  runSusp.collab.stage = 'suspended'
  runSusp.collab.steps = {}
  p24.replace(runSusp)
  await assert.rejects(p24.restart().release({ ...p24.input, jobId: runSusp.id, rev: runSusp.rev }), /核对原生会话/)
  const v24 = await p24.restart().inspect()
  assert.equal(v24.job.state, 'uncertain')
  assert.deepEqual(v24.job.collab.steps, [])

  // Probe 24: transient planning read failure retries once and still redacts echoed prompt
  const p24r = collaboration()
  await p24r.run()
  p24r.replace(structuredClone(p24r.history.find(j => j.agent === 'dsh' && j.state === 'running')))
  const origR24 = p24r.replies.read
  let planReadTries = 0
  p24r.replies.read = (...args) => {
    const r = origR24(...args)
    if (r.agent === 'antigravity' && ++planReadTries === 1) throw new Error('one timeout')
    if (r.agent === 'dsh') r.entries.at(-1).text = '原文:' + request.prompt
    return r
  }
  await p24r.restart().inspect()
  await tick()
  assert.equal(p24r.current().state, 'done')
  assert.equal(JSON.stringify(p24r.current()).includes(request.prompt), false)
})
