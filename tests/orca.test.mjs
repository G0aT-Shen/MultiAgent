import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { route, members } from '../orca-plugin/policy.ts'
import { createDispatcher } from '../orca-plugin/worker.mjs'

test('auto, explicit mention, fallback and refusal', () => {
  for (const [text, expected] of [['按钮样式','antigravity'], ['批量处理','dsh'], ['排查 bug','codex'], ['@DSH 看看','dsh']]) {
    assert.equal(route(text, 'auto', members).agent, expected)
  }
  assert.equal(route('按钮样式', 'auto', ['codex']).agent, 'codex')
  assert.equal(route('user@dsh.example', 'auto', members).agent, 'codex')
  for (const text of ['@codex @dsh 改吧', '@all 开始', ' ', 'a'.repeat(8001)]) assert.ok(route(text, 'auto', members).error)
  assert.ok(route('@dsh hi', 'auto', ['codex']).error)
  assert.ok(route('@dsh hi', 'codex', members).error)
  assert.ok(route('text', 'auto', []).error)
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
  const cli = async (...args) => { calls.push(args); return replies[args[1]]() }
  const worker = createDispatcher(host, cli)
  const input = { id:ws.id, instance:ws.instanceId, branch:'main', text:'批量修改', choice:'auto', expected:'dsh', previous:'' }
  return { ws, worker, calls, replies, input, jobs, current:() => [...jobs.values()][0] }
}

test('one native DSH chat and one original prompt even on concurrent clicks', async () => {
  const {worker,calls,input,current} = fixture()
  const attempts = await Promise.allSettled([worker.submit(input), worker.submit(input)])
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length,1)
  await tick()
  assert.equal(current().state,'done')
  assert.deepEqual(calls.filter(c => c[1]==='send'),[['agent','send','--id','orca_session_id:chat-a','--text',input.text]])
  const launch = calls.find(c=>c[1]==='launch')
  assert.deepEqual(launch.slice(2,8),['--worktree','id:'+input.id,'--agent','dsh','--surface','chat'])
  await assert.rejects(worker.submit(input))
  assert.equal(JSON.stringify(current()).includes(input.text),false)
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
  await worker.release({...input,jobId:current().id})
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
