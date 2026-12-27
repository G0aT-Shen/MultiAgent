import {
  busy, canAdjudicate, findMentions, labels, maxLength, members, names, reviewEffort,
  route, routeCollab, routeDecision, stageLabels, stripMentions,
  type Agent, type Choice, type CollabState, type Job, type Mode, type Role, type Workspace
} from './policy.ts'

type Binding = Pick<Workspace, 'id' | 'instance' | 'branch'>
type Result<T> = { value: T } | { error: string }
type Summary = { goal?: string; reply?: string }
type Draft = { text: string; choice: Choice; mode: Mode }
type PanelSubmit = Binding & { previous: string } & (
  { mode: 'collab'; prompt: string } |
  ({ mode?: 'single'; choice: Choice; expected: Agent } & ({ prompt: string } | { text: string }))
)
type SubmitInput = PanelSubmit | string | { prompt: string; mode?: Mode }

declare module 'orca' {
  interface PluginRequests {
    inspect: { input: {}; output: Result<Workspace> }
    submit: { input: SubmitInput; output: Result<Job> }
    adjudicate: { input: Binding & { jobId: string; decision: string }; output: Result<Job> }
    summary: { input: Binding & { jobId: string }; output: Result<Summary> }
    diff: { input: Binding; output: Result<{ ok: boolean }> }
    release: { input: Binding & { jobId: string; rev: number }; output: Result<{ ok: boolean }> }
  }
  interface PluginPanelEvents { updated: { id: string; job: Job } }
}

const element = (id: string) => document.getElementById(id)!
const button = (id: string) => element(id) as HTMLButtonElement
const input = document.querySelector('textarea')!
const picker = document.querySelector('select')!
const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-mode]'))
const mentionButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-mention]'))
const roleNodes = Array.from(document.querySelectorAll<HTMLElement>('#collab-flow [data-role]'))
const drafts = new Map<string, Draft>()
const adjudicateDrafts = new Map<string, string>()
const latestJobs = new Map<string, Job>()

let ws: Workspace | undefined
let mode: Mode = 'single'
let loading = true
let pending = false
let draftKey = ''
let activeAdjudicateJobId = ''
let jobRev = 0
let revision = 0
let confirming = false
let confirmingRev: number | undefined

const collabPreview = 'Antigravity → DSH → Codex · ' + reviewEffort
const decisionPreview = 'DSH 返工 → Codex 只读验收 · 限 1 轮'

function draftKeyOf(w: Pick<Workspace, 'id' | 'instance' | 'branch'>) {
  return `${w.id}/${w.instance}/${w.branch}`
}

function saveCurrentDraft() {
  if (activeAdjudicateJobId) {
    adjudicateDrafts.set(activeAdjudicateJobId, input.value)
  } else if (draftKey) {
    drafts.set(draftKey, { text: input.value, choice: picker.value as Choice, mode })
  }
}

function syncDraftContext(nextWs?: Workspace) {
  const nextAdjudicateId = canAdjudicate(nextWs, nextWs?.job) ? nextWs!.job!.id : ''
  const nextKey = nextWs ? draftKeyOf(nextWs) : ''
  if (nextAdjudicateId !== activeAdjudicateJobId || nextKey !== draftKey) {
    saveCurrentDraft()
    draftKey = nextKey
    activeAdjudicateJobId = nextAdjudicateId
    if (activeAdjudicateJobId) {
      input.value = adjudicateDrafts.get(activeAdjudicateJobId) ?? ''
    } else {
      const saved = draftKey ? drafts.get(draftKey) : undefined
      input.value = saved?.text ?? ''
      picker.value = saved?.choice ?? 'auto'
      mode = saved?.mode ?? 'single'
    }
  }
}

function binding(w: Workspace): Binding {
  return { id: w.id, instance: w.instance, branch: w.branch }
}

function error(message = '') {
  element('error').textContent = message
  element('error').hidden = !message
}

function canRelease(_w: Workspace, job: Job) {
  return busy(job) && (job.state === 'uncertain' || job.state === 'suspended' || job.collab?.stage === 'suspended')
}

function resetConfirm() {
  if (!confirming) return
  confirming = false
  confirmingRev = undefined
  button('release').textContent = '解除占用'
}

function roleState(job: Job, collab: CollabState, role: Role): 'active' | 'done' | 'idle' {
  if (collab.stage === 'done') return 'done'
  if (collab.currentRole === role && job.state !== 'released') return 'active'
  if (role === 'antigravity') return collab.plan ? 'done' : 'idle'
  if (role === 'dsh') {
    return collab.stage === 'reviewing' ||
      collab.steps.some(s => s.round === collab.round && s.role === 'dsh' && s.status === 'done')
      ? 'done' : 'idle'
  }
  return collab.steps.some(s => s.round === collab.round && s.role === 'codex' && s.status === 'done')
    ? 'done' : 'idle'
}

function syncMode(adjudicating: boolean) {
  const effectiveMode: Mode = adjudicating ? 'collab' : mode
  for (const btn of modeButtons) {
    btn.setAttribute('aria-pressed', String(btn.dataset.mode === effectiveMode))
    btn.disabled = pending || loading || adjudicating
  }
  const isCollab = effectiveMode === 'collab'
  element('mentions').hidden = isCollab
  element('picker-wrap').hidden = isCollab
  element('collab-steps').hidden = !isCollab
  element('collab-steps').textContent = adjudicating ? '定向返工 · 只读验收' : '规划 · 开发 · 验收'
  input.placeholder = adjudicating ? '输入裁决意见，执行 1 轮返工与验收' : isCollab ? '描述协作任务' : '描述任务，或用 @ 指定成员'
}

function composer() {
  const available = ws?.available ?? []
  const adjudicating = canAdjudicate(ws, ws?.job)
  const pick = adjudicating
    ? routeDecision(input.value, available)
    : mode === 'collab'
      ? routeCollab(input.value, available)
      : route(input.value, picker.value as Choice, available)
  const blocked = busy(ws?.job) && !adjudicating
  const missing = (adjudicating ? (['dsh', 'codex'] as Agent[]) : members)
    .filter(id => !available.includes(id)).map(id => names[id])

  syncMode(adjudicating)
  button('refresh').disabled = loading || pending
  button('send').disabled = loading || pending || blocked || !ws || 'error' in pick
  button('release').disabled = pending || loading
  input.disabled = picker.disabled = pending || loading || !ws
  input.style.height = 'auto'
  input.style.height = input.scrollHeight + 'px'
  element('chosen').textContent = picker.selectedOptions[0].text

  const mentions = findMentions(input.value)
  const activeMention = mentions.length === 1 && members.includes(mentions[0] as Agent) ? mentions[0] : ''
  for (const btn of mentionButtons) {
    const id = btn.dataset.mention as Agent
    btn.disabled = pending || loading || adjudicating || mode === 'collab' || !available.includes(id)
    btn.dataset.active = String(!adjudicating && mode === 'single' && activeMention === id)
  }

  let suggestion = ''
  let isError = false
  if (loading) suggestion = '正在读取工作区…'
  else if (!ws) suggestion = '打开本机 Git 工作区'
  else if (blocked) suggestion = '当前任务尚未结束'
  else if (adjudicating) {
    if (missing.length) {
      suggestion = '定向返工缺少成员 ' + missing.join('、')
      isError = true
    } else if (!input.value.trim()) {
      suggestion = decisionPreview
    } else if ('error' in pick) {
      suggestion = pick.error
      isError = true
    } else {
      suggestion = decisionPreview
    }
  } else if (mode === 'collab') {
    if (missing.length) {
      suggestion = '协作模式缺少成员 ' + missing.join('、')
      isError = true
    } else if (!input.value.trim()) {
      suggestion = collabPreview
    } else if ('error' in pick) {
      suggestion = pick.error
      isError = true
    } else {
      suggestion = collabPreview
    }
  } else {
    if (!available.length) {
      suggestion = '未检测到可用成员'
      isError = true
    } else if (!input.value.trim()) {
      suggestion = available.map(id => names[id]).join(' · ')
    } else if ('error' in pick) {
      suggestion = pick.error
      isError = true
    } else {
      suggestion = [names[pick.agent], pick.effort, pick.reason].filter(Boolean).join(' · ')
    }
  }
  element('suggestion').textContent = suggestion
  element('suggestion').dataset.error = isError ? 'true' : ''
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
      if (i % 2 === 0) row.append(document.createTextNode(part))
      else {
        const code = document.createElement('code')
        code.textContent = part
        row.append(code)
      }
    })
    ;(list ?? output).append(row)
  }
}

function renderPaths(containerId: string, wrapId: string, paths: string[]) {
  const wrap = element(wrapId)
  const container = element(containerId)
  container.replaceChildren()
  wrap.hidden = !paths.length
  for (const path of paths) {
    const code = document.createElement('code')
    code.textContent = path
    container.append(code)
  }
}

function renderCollab(job: Job, collab: CollabState) {
  const lastStep = collab.steps[collab.steps.length - 1]
  const baseStage = (collab.stage === 'suspended' || collab.stage === 'done') && lastStep
    ? stageLabels[lastStep.stage]
    : stageLabels[collab.stage]
  element('collab-stage').textContent = job.state === 'released'
    ? baseStage + ' · 已接管'
    : job.state === 'uncertain'
      ? baseStage + ' · 待核对'
      : collab.stage === 'suspended'
        ? (lastStep ? stageLabels[lastStep.stage] + ' · 已挂起' : stageLabels.suspended)
        : collab.currentRole
          ? names[collab.currentRole]
          : collab.stage === 'done'
            ? 'Codex · 已通过'
            : stageLabels[collab.stage]
  element('collab-round').textContent = `第 ${collab.round}/${collab.maxRounds} 轮`

  for (const node of roleNodes) {
    node.dataset.state = roleState(job, collab, node.dataset.role as Role)
  }

  const goal = collab.plan?.goal.trim() ?? ''
  element('collab-goal-wrap').hidden = !goal
  element('collab-goal').textContent = goal

  renderPaths('collab-scope', 'collab-scope-wrap', collab.plan?.allowedPaths ?? [])
  renderPaths('collab-changed', 'collab-changed-wrap', collab.changedFiles ?? [])

  const verdict = collab.lastVerdict
  element('collab-verdict-wrap').hidden = !verdict
  if (verdict) {
    element('collab-verdict-label').textContent = verdict.round === collab.round ? '验收' : `第 ${verdict.round} 轮验收`
    const badge = element('collab-verdict')
    badge.textContent = verdict.verdict
    badge.dataset.verdict = verdict.verdict

    const summary = verdict.summary.trim()
    element('collab-summary').hidden = !summary
    element('collab-summary').textContent = summary

    const evidence = verdict.testEvidence.trim()
    element('collab-evidence-wrap').hidden = !evidence
    element('collab-evidence').textContent = evidence

    const findingsList = element('collab-findings')
    findingsList.replaceChildren()
    element('collab-findings-wrap').hidden = !verdict.findings.length
    for (const item of verdict.findings) {
      const li = document.createElement('li')
      li.textContent = item
      findingsList.append(li)
    }
  }

  const waiting = job.state === 'waiting' && !!job.note.trim()
  element('collab-wait').hidden = !waiting
  element('collab-wait').textContent = waiting ? job.note : ''
}

function receiptText(job: Job) {
  const lines = ['任务　' + job.id]
  if (job.collab?.steps.length) {
    for (const step of job.collab.steps) {
      const status = step.status === 'done' ? '已完成' : labels[step.status]
      const head = `第 ${step.round} 轮 · ${names[step.role]} · ${status}`
      const refs = [
        step.sessionId && '会话 ' + step.sessionId,
        step.requestId ? '请求 ' + step.requestId : step.intentId && '核验 ' + step.intentId
      ].filter(Boolean).join(' / ')
      lines.push(refs ? `${head}\n${refs}` : head)
    }
  } else {
    if (job.sessionId) lines.push('会话　' + job.sessionId)
    if (job.requestId) lines.push('请求　' + job.requestId)
  }
  return lines.join('\n')
}

function render() {
  syncDraftContext(ws)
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

  const collab = job.collab ?? null
  const isCollab = !!collab || job.mode === 'collab'
  const showCollab = !!collab

  element('agent').textContent = isCollab ? '协作' : names[job.agent]
  const statusText = showCollab && !['uncertain', 'waiting', 'released', 'suspended', 'failed'].includes(job.state)
    ? stageLabels[collab.stage]
    : labels[job.state]
  element('status').textContent = statusText
  element('status').dataset.state = job.state
  document.querySelector('time')!.textContent = new Date(job.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  element('question').hidden = true

  const releasable = canRelease(ws, job)
  const adjudicating = canAdjudicate(ws, job)
  const suspendedReason = collab?.suspendedReason || (job.state === 'suspended' ? job.note : '')
  const uncertainReason = job.state === 'uncertain' || (releasable && !suspendedReason) ? job.note : ''
  const compactSuspended = showCollab && collab.stage === 'suspended' && !!collab.lastVerdict?.findings.length && !!collab.suspendedCode
    ? collab.suspendedCode === 'final_limit'
      ? (job.state === 'released' ? '定向返工后未通过，已人工接管。' : '定向返工后仍未通过，请查看改动并解除占用。')
      : (job.state === 'released'
        ? '第 3 轮未通过，已人工接管。'
        : adjudicating ? '第 3 轮未通过，可输入裁决返工 1 轮或解除占用。' : '第 3 轮未通过，请切换至原分支或核对后解除占用。')
    : ''
  const releasedReason = job.state === 'released' && suspendedReason
    ? suspendedReason.replace(/，?请[^。]*解除占用[^。]*。?$/, '。')
    : ''
  const reconcileReason = compactSuspended || releasedReason || suspendedReason || uncertainReason
  const showReconcile = releasable || !!suspendedReason

  element('collab').hidden = !showCollab
  if (showCollab) {
    renderCollab(job, collab)
    element('answer').hidden = true
  } else {
    element('answer').hidden = showReconcile
    if (!showReconcile) reply(job.note)
  }

  confirming = false
  confirmingRev = undefined
  button('release').textContent = '解除占用'
  button('release').hidden = !releasable
  element('reconcile').hidden = !showReconcile
  element('reconcile').dataset.tone = releasable ? 'warn' : 'muted'
  element('reconcile-title').textContent = job.state === 'released' ? '已人工接管' : suspendedReason ? '挂起原因' : '待核对'
  element('reconcile-reason').textContent = reconcileReason

  element('details').textContent = receiptText(job)

  if (!showCollab && job.state === 'done') {
    const turn = revision
    void orca.plugin.request('summary', { ...binding(ws), jobId: job.id }).then(result => {
      if (turn !== revision || ws?.job?.id !== job.id || !('value' in result)) return
      const { goal, reply: text } = result.value
      if (goal) {
        element('question').textContent = goal
        element('question').hidden = false
      }
      if (text) reply(text)
    }).catch(() => {
      if (turn === revision && ws?.job?.id === job.id) reply('请在原生聊天查看回复。')
    })
  }
}

async function refresh() {
  saveCurrentDraft()
  const turn = ++revision
  loading = true
  error()
  composer()
  try {
    const result = await orca.plugin.request('inspect', {})
    if (turn !== revision) return
    if ('error' in result) throw new Error(result.error)
    const nextWs = result.value
    const sameInstance = !!ws && ws.id === nextWs.id && ws.instance === nextWs.instance
    const nextRev = nextWs.job?.rev ?? nextWs.rev ?? 0
    const pushed = latestJobs.get(nextWs.id)
    let resolvedJob = nextWs.job
    let effectiveRev = nextRev
    if (pushed && (pushed.rev ?? 0) > nextRev) {
      const otherCheckout = !!pushed.instance && (pushed.instance !== nextWs.instance || pushed.branch !== nextWs.branch)
      resolvedJob = otherCheckout && !busy(pushed) ? undefined : pushed
      effectiveRev = pushed.rev ?? nextRev
    } else if (nextWs.job && (nextWs.job.rev ?? 0) >= (pushed?.rev ?? 0)) {
      latestJobs.set(nextWs.id, nextWs.job)
    }
    if (sameInstance && effectiveRev < jobRev) {
      const keptJob = ws!.job && ws!.job.instance &&
        (ws!.job.instance !== nextWs.instance || ws!.job.branch !== nextWs.branch) && !busy(ws!.job)
        ? undefined : ws!.job
      ws = { ...nextWs, job: keptJob }
    } else {
      ws = { ...nextWs, job: resolvedJob }
      jobRev = sameInstance ? Math.max(jobRev, effectiveRev) : effectiveRev
    }
  } catch (e) {
    if (turn !== revision) return
    ws = undefined
    jobRev = 0
    error(e instanceof Error ? e.message : '无法连接 Orca。')
  } finally {
    if (turn === revision) { loading = false; render() }
  }
}

async function submit() {
  if (!ws || pending || loading) return
  const adjudicating = canAdjudicate(ws, ws.job)
  if (busy(ws.job) && !adjudicating) return
  const pick = adjudicating
    ? routeDecision(input.value, ws.available)
    : mode === 'collab'
      ? routeCollab(input.value, ws.available)
      : route(input.value, picker.value as Choice, ws.available)
  if ('error' in pick) return
  const turn = revision
  const submittedKey = draftKey
  const submittedAdjudicateId = adjudicating ? ws.job!.id : ''
  const submittedText = input.value
  error()
  resetConfirm()
  pending = true
  composer()
  try {
    const result = adjudicating
      ? await orca.plugin.request('adjudicate', { ...binding(ws), jobId: submittedAdjudicateId, decision: submittedText })
      : await orca.plugin.request('submit', mode === 'collab'
        ? { ...binding(ws), prompt: submittedText, mode: 'collab', previous: ws.job?.id ?? '' }
        : { ...binding(ws), prompt: submittedText, mode: 'single', choice: picker.value as Choice, expected: pick.agent, previous: ws.job?.id ?? '' })
    if ('error' in result) {
      if (turn === revision) throw new Error(result.error)
      return
    }
    if (submittedAdjudicateId) {
      adjudicateDrafts.delete(submittedAdjudicateId)
      if (activeAdjudicateJobId === submittedAdjudicateId) {
        activeAdjudicateJobId = ''
        const saved = draftKey ? drafts.get(draftKey) : undefined
        input.value = saved?.text ?? ''
        picker.value = saved?.choice ?? 'auto'
        mode = saved?.mode ?? 'single'
      }
    } else {
      const saved = submittedKey ? drafts.get(submittedKey) : undefined
      if (saved && saved.text === submittedText) drafts.set(submittedKey, { ...saved, text: '' })
      if (!activeAdjudicateJobId && draftKey === submittedKey && input.value === submittedText) {
        input.value = ''
        saveCurrentDraft()
      }
    }
    if (turn !== revision) { composer(); return }
    if ((result.value.rev ?? 0) >= jobRev) {
      ws.job = result.value
      jobRev = result.value.rev ?? jobRev
    }
    render()
  } catch (e) {
    if (turn === revision) error(e instanceof Error ? e.message : '请刷新核对派工记录。')
  } finally { pending = false; composer() }
}

input.maxLength = maxLength
for (const id of members) picker.add(new Option(names[id], id))
button('refresh').onclick = refresh
input.oninput = () => { if (loading || !ws) return; resetConfirm(); saveCurrentDraft(); composer() }
picker.onchange = () => { if (loading || !ws) return; saveCurrentDraft(); composer() }
input.onkeydown = e => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.isComposing) {
    e.preventDefault()
    void submit()
  }
}
element('compose').onsubmit = e => { e.preventDefault(); void submit() }

for (const btn of modeButtons) {
  btn.onclick = () => {
    if (pending || loading || !ws || canAdjudicate(ws, ws?.job)) return
    const next = btn.dataset.mode as Mode
    if (next === mode) return
    mode = next
    saveCurrentDraft()
    composer()
  }
}

for (const btn of mentionButtons) {
  btn.onclick = () => {
    if (pending || loading || mode !== 'single' || canAdjudicate(ws, ws?.job)) return
    const id = btn.dataset.mention as Agent
    if (!ws?.available.includes(id)) return
    const cleaned = stripMentions(input.value).trimStart()
    input.value = '@' + id + ' ' + cleaned
    picker.value = 'auto'
    saveCurrentDraft()
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
    composer()
  }
}

document.querySelectorAll<HTMLButtonElement>('[data-start]').forEach(btn => {
  btn.onclick = () => { if (!ws || pending || loading) return; input.value = btn.dataset.start! + input.value; saveCurrentDraft(); input.focus(); composer() }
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
  if (!ws?.job || pending || loading) return
  if (typeof ws.job.rev !== 'number') {
    error('请先刷新任务状态。')
    return
  }
  if (!confirming) {
    confirming = true
    confirmingRev = ws.job.rev
    button('release').textContent = '确认解除占用'
    return
  }
  if (confirmingRev !== ws.job.rev) {
    resetConfirm()
    error('任务记录已变化，请刷新。')
    return
  }
  const targetRev = confirmingRev
  pending = true
  composer()
  try {
    const result = await orca.plugin.request('release', { ...binding(ws), jobId: ws.job.id, rev: targetRev })
    if ('error' in result) error(result.error)
    else await refresh()
  } catch { error('请刷新核对原生会话。') }
  finally { pending = false; composer() }
}

orca.plugin.on('updated', ({ id, job }) => {
  const cached = latestJobs.get(id)
  if (!cached || (job.rev ?? 0) >= (cached.rev ?? 0)) latestJobs.set(id, job)
  if (!ws || ws.id !== id) return
  if ((job.rev ?? 0) < jobRev) return
  jobRev = job.rev ?? jobRev
  const otherCheckout = job.instance && (job.instance !== ws.instance || job.branch !== ws.branch)
  ws.job = otherCheckout && !busy(job) ? undefined : job
  render()
})

// Orca sends the initial workspace when the listener subscribes.
orca.on('workspace.changed', ({ context }) => {
  const switched = !ws || context?.workspaceId !== ws.id || context?.branch !== ws.branch
  if (switched) {
    saveCurrentDraft()
    draftKey = ''
    activeAdjudicateJobId = ''
    input.value = ''
    ws = undefined
    jobRev = 0
    element('task').hidden = element('empty').hidden = element('details').hidden = true
    button('receipt').setAttribute('aria-expanded', 'false')
  }
  void refresh()
})
