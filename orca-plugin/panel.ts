import { busy, labels, maxLength, members, names, route, type Agent, type Choice, type Job, type Workspace } from './policy.ts'

type Binding = Pick<Workspace, 'id' | 'instance' | 'branch'>
type Result<T> = { value: T } | { error: string }
type Summary = { goal?: string; reply?: string }
declare module 'orca' {
  interface PluginRequests {
    inspect: { input: {}; output: Result<Workspace> }
    submit: { input: Binding & { text: string; choice: Choice; expected: Agent; previous: string }; output: Result<Job> }
    summary: { input: Binding & { jobId: string }; output: Result<Summary> }
    diff: { input: Binding; output: Result<{ ok: boolean }> }
    release: { input: Binding & { jobId: string }; output: Result<{ ok: boolean }> }
  }
  interface PluginPanelEvents { updated: { id: string; job: Job } }
}

const element = (id: string) => document.getElementById(id)!
const button = (id: string) => element(id) as HTMLButtonElement
const input = document.querySelector('textarea')!
const picker = document.querySelector('select')!
const drafts = new Map<string, { text: string; choice: string }>()
let ws: Workspace | undefined
let loading = true
let pending = false
let focusKey = ''
let revision = 0
let confirming = false

function binding(w: Workspace): Binding {
  return { id: w.id, instance: w.instance, branch: w.branch }
}

function error(message = '') {
  element('error').textContent = message
  element('error').hidden = !message
}

function composer() {
  const pick = route(input.value, picker.value as Choice, ws?.available ?? [])
  const blocked = busy(ws?.job)
  button('refresh').disabled = loading || pending
  button('send').disabled = loading || pending || blocked || !ws || 'error' in pick
  button('release').disabled = pending || loading
  input.disabled = picker.disabled = pending
  input.style.height = 'auto'
  input.style.height = input.scrollHeight + 'px'
  element('chosen').textContent = picker.selectedOptions[0].text
  element('suggestion').textContent = loading ? '正在读取工作区…'
    : !ws ? '打开本机 Git 工作区后即可派工'
    : blocked ? '当前任务尚未结束，请在原会话中继续。'
    : !ws.available.length ? '未检测到成员，请检查 Orca 的 Agents 设置。'
    : !input.value.trim() ? ws.available.map(id => names[id]).join('  ·  ')
    : 'error' in pick ? pick.error : names[pick.agent] + '  ·  ' + pick.reason
}

// Replies are untrusted. Use text nodes even inside lists and code spans.
function reply(text: string) {
  const output = element('answer')
  output.replaceChildren()
  let list: HTMLUListElement | undefined
  for (const line of text.split(/\r?\n/)) {
    const bullet = /^[-*] +/.test(line)
    if (!bullet) list = undefined
    if (!line.trim()) continue
    if (bullet && !list) {
      list = document.createElement('ul')
      output.append(list)
    }
    const row = document.createElement(bullet ? 'li' : 'p')
    line.replace(/^[-*] +/, '').split(/`([^`\n]+)`/g).forEach((part, i) => {
      if (i % 2 === 0) row.append(part)
      else {
        const code = document.createElement('code')
        code.textContent = part
        row.append(code)
      }
    })
    const parent = list ?? output
    parent.append(row)
  }
}

function render() {
  const job = ws?.job
  element('project').textContent = ws?.name || '当前项目'
  element('branch').textContent = ws?.branch || ''
  element('task').hidden = !job
  element('empty').hidden = !!job || loading || !ws
  for (const id of members) {
    const option = picker.querySelector<HTMLOptionElement>('option[value="' + id + '"]')!
    option.disabled = !ws?.available.includes(id)
    option.text = names[id] + (option.disabled ? ' · 不可用' : '')
  }
  composer()
  if (!ws || !job) return
  if (element('task').dataset.job !== job.id) {
    element('task').dataset.job = job.id
    element('details').hidden = true
    button('receipt').setAttribute('aria-expanded', 'false')
    document.querySelector('main')!.scrollTop = 0
  }
  element('agent').textContent = names[job.agent]
  element('status').textContent = labels[job.state]
  element('status').dataset.state = job.state
  document.querySelector('time')!.textContent = new Date(job.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  element('question').hidden = true
  reply(job.note)
  confirming = false
  element('release').textContent = '手动解除占用'
  element('reconcile').hidden = job.state !== 'uncertain'
  element('details').textContent = ['任务　' + job.id, job.sessionId && '会话　' + job.sessionId,
    job.requestId && '请求　' + job.requestId].filter(Boolean).join('\n')
  if (job.state === 'done') {
    const turn = revision
    void orca.plugin.request('summary', { ...binding(ws), jobId: job.id }).then(result => {
      if (turn !== revision || ws?.job?.id !== job.id || !('value' in result)) return
      const { goal, reply: text } = result.value
      if (goal) {
        element('question').textContent = goal
        element('question').hidden = false
      }
      if (text) reply(text)
    }).catch(() => {}) // The native chat remains the source if a preview is unavailable.
  }
}

async function refresh() {
  const turn = ++revision
  loading = true
  error()
  composer()
  try {
    const result = await orca.plugin.request('inspect', {})
    if (turn !== revision) return
    if ('error' in result) throw new Error(result.error)
    ws = result.value
  } catch (e) {
    if (turn !== revision) return
    ws = undefined
    error(e instanceof Error ? e.message : '无法连接 Orca。')
  } finally {
    if (turn === revision) { loading = false; render() }
  }
}

async function submit() {
  if (!ws || pending || loading || busy(ws.job)) return
  const pick = route(input.value, picker.value as Choice, ws.available)
  if ('error' in pick) return
  const turn = revision
  error()
  pending = true
  composer()
  try {
    const result = await orca.plugin.request('submit', { ...binding(ws), choice: picker.value as Choice,
      text: input.value, expected: pick.agent, previous: ws.job?.id ?? '' })
    if (turn !== revision) return
    if ('error' in result) throw new Error(result.error)
    input.value = ''
    if (ws.job?.id !== result.value.id) ws.job = result.value
    render()
  } catch (e) {
    if (turn === revision) error(e instanceof Error ? e.message : '请先刷新核对派工记录。')
  } finally { pending = false; composer() }
}

input.maxLength = maxLength
for (const id of members) picker.add(new Option(names[id], id))
button('refresh').onclick = refresh
input.oninput = picker.onchange = composer
input.onkeydown = e => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.isComposing) {
    e.preventDefault()
    void submit()
  }
}
element('compose').onsubmit = e => { e.preventDefault(); void submit() }
document.querySelectorAll<HTMLButtonElement>('[data-start]').forEach(btn => {
  btn.onclick = () => { input.value = btn.dataset.start! + input.value; input.focus(); composer() }
})
button('receipt').onclick = () => {
  const details = element('details')
  details.hidden = !details.hidden
  button('receipt').setAttribute('aria-expanded', String(!details.hidden))
  if (!details.hidden) details.scrollIntoView({ block: 'nearest' })
}
button('diff').onclick = async () => {
  if (!ws) return
  try {
    const result = await orca.plugin.request('diff', binding(ws))
    if ('error' in result) error(result.error)
  } catch { error('打开改动失败，请刷新。') }
}
button('release').onclick = async () => {
  if (!ws?.job || pending) return
  if (!confirming) {
    confirming = true
    button('release').textContent = '确认原任务已停止'
    return
  }
  pending = true
  composer()
  try {
    const result = await orca.plugin.request('release', { ...binding(ws), jobId: ws.job.id })
    if ('error' in result) error(result.error)
    else await refresh()
  } catch { error('请刷新并核对原生会话。') }
  finally { pending = false; composer() }
}
orca.plugin.on('updated', ({ id, job }) => {
  if (!ws || ws.id !== id) return
  const otherCheckout = job.instance && (job.instance !== ws.instance || job.branch !== ws.branch)
  ws.job = otherCheckout && !busy(job) ? undefined : job
  render()
})
// Orca sends the initial workspace when the listener subscribes.
orca.on('workspace.changed', ({ context }) => {
  const next = context?.workspaceId + '/' + context?.branch
  if (next === focusKey) return
  if (focusKey) drafts.set(focusKey, { text: input.value, choice: picker.value })
  focusKey = next
  ws = undefined
  input.value = drafts.get(next)?.text ?? ''
  picker.value = drafts.get(next)?.choice ?? 'auto'
  element('task').hidden = element('empty').hidden = element('details').hidden = true
  button('receipt').setAttribute('aria-expanded', 'false')
  void refresh()
})
