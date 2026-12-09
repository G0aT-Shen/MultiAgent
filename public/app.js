const $ = selector => document.querySelector(selector);
const agents = ['antigravity', 'dsh', 'codex'];
const roles = ['manager', 'developer', 'reviewer'];
const names = { user: '我', antigravity: 'Antigravity', dsh: 'DSH', codex: 'Codex' };
const initials = { user: '我', antigravity: 'A', dsh: 'DS', codex: 'Cx' };
const roleNames = { manager: '项目经理', developer: '开发执行', reviewer: '独立验收' };
const roleShort = { manager: '经理', developer: '开发', reviewer: '验收' };
const tagNames = { handoff: '交接', 'pm-steer': '实时补充', 'supplement-receipt': '实时补充', 'user-supplement': '补充指令', 'delivery-report': '交付', 'needs-input': '待确认', 'status-report': '状态', error: '异常' };
const mentionNames = ['所有人', 'Antigravity', 'DSH', 'Codex'];
const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

let chats = [];
let active = null;
let selectedId = null;
let selection = 0;
let usage = null;
let quota = {};
let agentConfig = {};
let agentOptions = {};
let sending = false;
let stopping = false;
let savingConfig = false;
let dialogTab = 'open';
let draftWorkflow = [];
let projectDirs = { defaultParentDir: '', recent: [], directories: [] };
const members = new Set(agents);
const drafts = new Map();
const workflowDrafts = new Map();
const messageNodes = new Map();
const mention = { choices: [], index: 0, range: null };

async function api(path, data) {
  const response = await fetch(path, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

function inline(text) {
  const tokens = [];
  const token = html => `\0${tokens.push(html) - 1}\0`;
  let safe = escape(text.replace(/\0/g, ''));
  safe = safe.replace(/`([^`]+)`/g, (_, code) => token(`<code>${code}</code>`));
  safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  safe = safe.replace(/@(所有人|All|DSH|Codex|Antigravity)(?![a-z0-9_])/gi, '<span class="mention">@$1</span>');
  return safe.replace(/\0(\d+)\0/g, (_, index) => tokens[Number(index)]);
}

function markdown(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let output = '';
  let list = '';
  let paragraph = [];
  const closeParagraph = () => { if (paragraph.length) { output += `<p>${paragraph.map(inline).join('<br>')}</p>`; paragraph = []; } };
  const closeList = () => { if (list) { output += `</${list}>`; list = ''; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      closeParagraph();
      closeList();
      const code = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
      output += `<pre><code>${escape(code.join('\n'))}</code></pre>`;
    } else if (!line.trim()) {
      closeParagraph();
      closeList();
    } else {
      const item = line.match(/^\s*(?:([-*+])|\d+[.)])\s+(.+)$/);
      if (item) {
        closeParagraph();
        const type = item[1] ? 'ul' : 'ol';
        if (list !== type) { closeList(); output += `<${type}>`; list = type; }
        output += `<li>${inline(item[2])}</li>`;
      } else {
        closeList();
        paragraph.push(line);
      }
    }
  }
  closeParagraph();
  closeList();
  return output;
}

function clock(date) {
  if (!date) return '';
  const value = new Date(date);
  if (Number.isNaN(value.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(value);
}

function listTime(date) {
  if (!date) return '';
  const value = new Date(date);
  if (Number.isNaN(value.getTime())) return '';
  return value.toDateString() === new Date().toDateString()
    ? clock(value)
    : new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(value);
}

function resetText(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const sameDay = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat('zh-CN', sameDay
    ? { hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

function formatTokens(value) {
  if (!Number.isFinite(Number(value))) return '0';
  const count = Number(value);
  return count >= 1000000 ? `${Math.round(count / 100000) / 10}M` : count >= 1000 ? `${Math.round(count / 1000)}k` : String(count);
}

function workflowOf(chat) {
  return Array.isArray(chat?.workflow) ? chat.workflow : [];
}

function buildDefaultWorkflow(team) {
  const list = [...new Set(team)].filter(agent => agents.includes(agent));
  if (list.length >= 3) {
    return [
      { agent: 'antigravity', role: 'manager' },
      { agent: 'dsh', role: 'developer' },
      { agent: 'codex', role: 'reviewer' }
    ];
  }
  if (list.length === 2) {
    if (list.includes('dsh')) {
      const other = list.find(agent => agent !== 'dsh');
      return [
        { agent: other, role: 'manager' },
        { agent: 'dsh', role: 'developer' },
        { agent: other, role: 'reviewer' }
      ];
    }
    return [
      { agent: 'antigravity', role: 'manager' },
      { agent: 'codex', role: 'developer' },
      { agent: 'antigravity', role: 'reviewer' }
    ];
  }
  return list.length === 1 ? [{ agent: list[0], role: 'developer' }] : [];
}

const validAgents = new Set(agents);
const validRoles = new Set(roles);

function normalizeSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps.filter(step => step && validAgents.has(step.agent) && validRoles.has(step.role))
    .map(step => ({ agent: step.agent, role: step.role }));
}

function draftFor(chat) {
  let draft = workflowDrafts.get(chat.id);
  if (!draft) {
    const fallback = normalizeSteps(chat.workflow);
    draft = fallback.length ? fallback : buildDefaultWorkflow(chat.team);
    workflowDrafts.set(chat.id, draft);
  }
  return draft;
}

function syncLayers() {
  const app = $('.app');
  const sidebarOverlay = matchMedia('(max-width: 900px)').matches;
  const panelOverlay = matchMedia('(max-width: 1120px)').matches;
  $('#sidebar').inert = sidebarOverlay && !app.classList.contains('sidebar-open');
  $('#panel').inert = panelOverlay && !app.classList.contains('panel-open');
  $('#toggle-panel').setAttribute('aria-expanded', String(panelOverlay ? app.classList.contains('panel-open') : !app.classList.contains('panel-collapsed')));
}

function usageTone(pct) {
  return pct >= 50 ? 'ok' : pct >= 20 ? 'warn' : 'bad';
}

function paintBars(root) {
  for (const fill of root.querySelectorAll('[data-pct]')) {
    const pct = Math.min(100, Math.max(0, Number(fill.dataset.pct)));
    fill.style.width = `${Number.isFinite(pct) ? pct : 0}%`;
  }
}

function renderAgents() {
  const states = active?.agents || {};
  $('#agent-list').innerHTML = agents.map(agent => {
    const cooled = Boolean(quota[agent]?.cooled);
    const state = states[agent] || '待命';
    const label = cooled ? `冷却至 ${clock(quota[agent]?.cooldownUntil)}` : state;
    return `<label class="agent-row">
      <input type="checkbox" data-member="${escape(agent)}"${members.has(agent) ? ' checked' : ''}>
      <span class="chip ${escape(agent)}">${initials[agent]}</span>
      <span class="agent-body"><span class="agent-name">${names[agent]}</span><span class="agent-state${cooled ? ' cooled' : state !== '待命' ? ' busy' : ''}">${escape(label)}</span></span>
      <span class="agent-meta">${agentMetrics(agent)}</span>
    </label>`;
  }).join('');
  paintBars($('#agent-list'));
  $('#launch').disabled = members.size === 0;
  $('#launch').textContent = members.size === 1 ? '拉起单挑' : '拉起项目';
}

function agentMetrics(agent) {
  const entry = usage?.agents?.[agent];
  if (!entry) return '<span class="mini-pct">—</span>';
  if (agent === 'dsh' && entry.source === 'local-file' && Number.isFinite(entry.balance)) {
    return `<span class="mini-pct">¥${entry.balance.toFixed(2)}</span>`;
  }
  let row = entry.fiveHour;
  if (!row && entry.groups?.length) {
    const group = entry.groups.find(item => item.name === entry.defaultGroup) || entry.groups[0];
    row = group?.fiveHour;
  }
  if (entry.source !== 'official' || !Number.isFinite(row?.remainingPct)) {
    return `<span class="mini-pct">${entry.local.calls5h}次</span>`;
  }
  const pct = Number(row.remainingPct);
  return `<span class="mini-bar"><i data-pct="${pct}" class="${usageTone(pct)}"></i></span><span class="mini-pct">${pct}%</span>`;
}

function renderProjects() {
  $('#project-list').innerHTML = [...chats].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).map(chat => {
    const team = (Array.isArray(chat.team) ? chat.team : []).filter(agent => validAgents.has(agent));
    const dots = (team.length ? team : agents).map(agent => `<i class="dot ${escape(agent)}" title="${names[agent]}"></i>`).join('');
    const projectDir = typeof chat.projectDir === 'string' ? chat.projectDir : '';
    const tail = projectDir.split('/').filter(Boolean).at(-1) || projectDir;
    return `<button type="button" class="project-row${chat.id === selectedId ? ' active' : ''}" data-chat="${escape(chat.id)}">
      <span class="project-main"><span class="project-name">${escape(chat.title ?? '')}</span><span class="project-dir">${escape(tail)}</span></span>
      <span class="project-side">${dots}${chat.running ? '<i class="pulse"></i>' : ''}<time>${listTime(chat.latestMessageAt || chat.createdAt)}</time></span>
    </button>`;
  }).join('');
}

function usageHead(agent, entry) {
  const cooled = Boolean(usage?.agents?.[agent]?.cooled);
  return `<div class="usage-head"><span class="chip ${agent}">${initials[agent]}</span><b>${names[agent]}</b>${cooled ? '<span class="usage-tag">冷却</span>' : ''}<span class="usage-tag">${escape(entry.sourceLabel)}</span></div>`;
}

function localUsage(agent, entry) {
  const { calls5h, tokens5h, unknownCalls5h } = entry.local;
  const tokens = tokens5h === null ? (calls5h ? 'tokens 未知' : '0 tokens') : `${formatTokens(tokens5h)} tokens`;
  const unknown = tokens5h !== null && unknownCalls5h ? ` · ${unknownCalls5h} 次 token 未知` : '';
  return `<div class="usage-agent">${usageHead(agent, entry)}<span class="usage-local">5h 本地：${calls5h} 次 · ${tokens}${unknown}</span></div>`;
}

function metric(label, row) {
  if (!Number.isFinite(row?.remainingPct)) return '';
  const pct = Number(row.remainingPct);
  const reset = resetText(row.resetAt);
  return `<div class="usage-metric">
    <div class="metric-top"><span>${label}</span><span class="metric-pct">${pct}%</span>${reset ? `<span class="metric-reset">重置 ${reset}</span>` : ''}</div>
    <div class="track"><i data-pct="${pct}" class="${usageTone(pct)}"></i></div>
  </div>`;
}

function antigravityUsage(entry) {
  if (entry.source === 'local') return localUsage('antigravity', entry);
  const groups = entry.groups.map(group => `
    <div class="usage-group">
      ${group.name ? `<span class="usage-group-name">${escape(group.name)}</span>` : ''}
      ${metric('5h', group.fiveHour)}
      ${metric('本周', group.weekly)}
    </div>`).join('');
  return `<div class="usage-agent">${usageHead('antigravity', entry)}${groups}</div>`;
}

function codexUsage(entry) {
  if (entry.source === 'local') return localUsage('codex', entry);
  return `<div class="usage-agent">
    ${usageHead('codex', entry)}
    ${metric('5h', entry.fiveHour)}
    ${metric('本周', entry.weekly)}
  </div>`;
}

function dshUsage(entry) {
  if (entry.source === 'local') return localUsage('dsh', entry);
  return `<div class="usage-agent">
    ${usageHead('dsh', entry)}
    ${Number.isFinite(entry.balance) ? `<div class="usage-balance">余额<b>¥${entry.balance.toFixed(2)}</b></div>` : ''}
    <div class="usage-lines">
      <span>5h ¥${Number(entry.fiveHour?.cost || 0).toFixed(2)} · ${formatTokens(entry.fiveHour?.tokens)} tokens</span>
      <span>7d ¥${Number(entry.weekly?.cost || 0).toFixed(2)} · ${formatTokens(entry.weekly?.tokens)} tokens</span>
    </div>
  </div>`;
}

function renderUsage() {
  const container = $('#usage');
  if (!usage) { container.innerHTML = ''; return; }
  container.innerHTML = [antigravityUsage(usage.agents?.antigravity), codexUsage(usage.agents?.codex), dshUsage(usage.agents?.dsh)].join('');
  paintBars(container);
}

function renderHeader() {
  $('#chat-title').textContent = active?.title || '尚未选择项目';
  $('#project-path').textContent = active?.projectDir || '';
  $('#project-path').title = active?.projectDir || '';
  const workflow = normalizeSteps(workflowOf(active));
  const current = active?.running ? active.currentAgent : null;
  $('#workflow-strip').innerHTML = workflow.map(step => `<span class="wf-step${step.agent === current ? ' active' : ''}"><span class="chip ${escape(step.agent)} small">${initials[step.agent]}</span>${names[step.agent]}<em>${roleShort[step.role]}</em></span>`).join('<span class="wf-arrow">→</span>');
}

function renderComposer() {
  const running = Boolean(active?.running);
  $('#running-bar').hidden = !running;
  $('#current-agent').textContent = names[active?.currentAgent] || '—';
  $('#collab-option').hidden = running || (active?.team?.length ?? 0) < 2;
  $('#stop').hidden = !running;
  $('#stop').disabled = stopping;
  $('#send').textContent = running ? '发送补充' : '发送';
  $('#send').disabled = sending || !$('#prompt').value.trim();
}

function renderWorkflowEditor() {
  const container = $('#workflow-editor');
  const draft = active ? draftFor(active) : [];
  $('#save-config').disabled = !active || Boolean(active.running) || savingConfig || !draft.length;
  if (!active) { container.innerHTML = ''; return; }
  const disabled = active.running ? ' disabled' : '';
  const rows = draft.map((step, index) => `
    <div class="wf-row" data-index="${index}">
      <input type="checkbox" data-remove="${index}" checked${disabled}>
      <span class="chip ${escape(step.agent)}">${initials[step.agent]}</span>
      <span class="wf-name">${escape(names[step.agent])}</span>
      <select data-role-index="${index}"${disabled}>${roles.map(role => `<option value="${role}"${role === step.role ? ' selected' : ''}>${roleNames[role]}</option>`).join('')}</select>
      <button type="button" class="icon-button" data-move="-1" data-index="${index}" aria-label="上移"${disabled || index === 0 ? ' disabled' : ''}>↑</button>
      <button type="button" class="icon-button" data-move="1" data-index="${index}" aria-label="下移"${disabled || index === draft.length - 1 ? ' disabled' : ''}>↓</button>
    </div>`).join('');
  const add = `<div class="wf-add">
    <select data-add-agent aria-label="新增成员"${disabled}>${agents.map(agent => `<option value="${escape(agent)}">${names[agent]}</option>`).join('')}</select>
    <select data-add-role aria-label="新增角色"${disabled}>${roles.map(role => `<option value="${role}">${roleNames[role]}</option>`).join('')}</select>
    <button type="button" class="ghost-button" data-add-step${disabled}>+ 步骤</button>
  </div>`;
  container.innerHTML = rows + add;
}

function renderMembers() {
  const states = active?.agents || {};
  const rows = ['antigravity', 'codex'].map(agent => {
    const options = agentOptions[agent];
    const config = agentConfig[agent];
    if (options?.editable === false || !options || !config) return '';
    const selected = options.find(model => model.id === config.model);
    const levels = selected?.levels || [];
    const option = (value, current) => `<option value="${escape(value)}"${value === current ? ' selected' : ''}>${escape(value)}</option>`;
    const cooled = Boolean(quota[agent]?.cooled);
    return `<div class="member" data-config="${escape(agent)}">
      <div class="member-head"><span class="chip ${escape(agent)}">${initials[agent]}</span><span>${names[agent]}</span></div>
      <select data-model aria-label="${names[agent]} 模型">${selected ? '' : option(config.model, config.model)}${options.map(model => option(model.id, config.model)).join('')}</select>
      <select data-effort aria-label="${names[agent]} 思考等级"${selected ? '' : ' disabled'}>${levels.includes(config.effort) ? '' : option(config.effort, config.effort)}${levels.map(level => option(level, config.effort)).join('')}</select>
      <button type="button" class="ghost-button" data-cool="${escape(agent)}" data-active="${cooled ? 1 : 0}">${cooled ? '恢复' : '冷却'}</button>
    </div>`;
  }).join('');
  const cooled = Boolean(quota.dsh?.cooled);
  const dsh = `<div class="member" data-config="dsh">
    <div class="member-head"><span class="chip dsh">${initials.dsh}</span><span>DSH</span><span class="member-tag">桌面端控制</span><span class="member-state">${escape(cooled ? `冷却至 ${clock(quota.dsh?.cooldownUntil)}` : states.dsh || '待命')}</span></div>
    <button type="button" class="ghost-button" data-cool="dsh" data-active="${cooled ? 1 : 0}">${cooled ? '恢复' : '冷却'}</button>
  </div>`;
  $('#members').innerHTML = rows + dsh;
}

function messageTag(message) {
  const kind = typeof message.kind === 'string' ? message.kind : '';
  if (message.verdict) return '验收';
  if (tagNames[kind]) return tagNames[kind];
  if (['dsh-run', 'codex-run', 'antigravity-run'].includes(kind)) return '执行';
  if (kind.endsWith('-review')) return '验收';
  return '';
}

function diffBlock(diff, open) {
  const lines = String(diff).split('\n').map(line => {
    const kind = line.startsWith('+') && !line.startsWith('+++') ? ' add'
      : line.startsWith('-') && !line.startsWith('---') ? ' remove'
        : /^(diff |index |@@|---|\+\+\+|new file|deleted file)/.test(line) ? ' meta' : '';
    return `<span class="diff-line${kind}">${escape(line)}</span>`;
  }).join('');
  return `<details class="disclosure" data-section="diff"${open ? ' open' : ''}><summary>git diff</summary><pre class="diff">${lines}</pre></details>`;
}

const toolIcons = {
  cmd: 'M4 5l4 4-4 4m6 0h6',
  file: 'M5 2h6l4 4v12H5z M11 2v4h4',
  edit: 'M4 12l9-9 4 4-9 9H4z M11 5l4 4',
  search: 'M13 8a5 5 0 1 1-10 0 5 5 0 0 1 10 0zm-1 4 5 5',
  tool: 'M3 6l7-4 7 4v8l-7 4-7-4z M3 6l7 4 7-4m-7 4v8'
};

function formatDuration(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ` : ''}${seconds % 60} 秒`;
}

function processBlock(message, running, open, openTools) {
  let label = '执行过程';
  if (running) label = '思考中';
  else if (message.durationMs !== undefined) label = `用时 ${formatDuration(message.durationMs)}`;
  const steps = message.steps.map(step => {
    if (step.kind === 'think') {
      if (step.text) return `<div class="process-thought">${markdown(step.text)}</div>`;
      return step.durationMs !== undefined ? `<div class="process-thought">已思考 ${formatDuration(step.durationMs)}</div>` : '';
    }
    if (step.kind !== 'tool') return '';
    const icon = Object.hasOwn(toolIcons, step.icon) ? toolIcons[step.icon] : toolIcons.tool;
    const state = step.status === 'error' ? ' failed' : step.status === 'running' ? ' running' : '';
    const title = `<svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${icon}"/></svg><span>${escape(step.title || '调用了工具')}</span>`;
    if (!step.detail && !step.output) return `<div class="tool-step${state}"><div class="tool-step-label">${title}</div></div>`;
    return `<details class="tool-step${state}" data-step="${escape(step.id)}"${openTools.get(String(step.id)) ? ' open' : ''}>
      <summary class="tool-step-label">${title}</summary>
      ${step.detail ? `<pre>${escape(step.detail)}</pre>` : ''}
      ${step.output ? `<pre>${escape(step.output)}</pre>` : ''}
    </details>`;
  }).join('');
  return `<details class="process" data-section="process"${open ? ' open' : ''}><summary>${label}</summary><div class="process-body">${steps}</div></details>`;
}

function renderMessage(message) {
  let node = messageNodes.get(message.id);
  const fresh = !node;
  if (!node) {
    node = document.createElement('article');
    messageNodes.set(message.id, node);
    node.addEventListener('click', event => {
      const detail = event.target.closest('summary')?.parentElement;
      if (detail?.matches('details[data-section]')) detail.dataset.manual = '';
    });
  }
  const sections = Object.fromEntries([...node.querySelectorAll('details[data-section]')].map(detail => [detail.dataset.section, detail]));
  const openTools = new Map([...node.querySelectorAll('details[data-step]')].map(detail => [detail.dataset.step, detail.open]));
  const terminalScroll = node.querySelector('.terminal')?.scrollTop || 0;
  const sender = typeof message.sender === 'string' ? message.sender : 'user';
  const senderClass = validAgents.has(sender) || sender === 'user' ? sender : 'user';
  const kind = typeof message.kind === 'string' ? message.kind : '';
  const accent = kind === 'user-supplement' ? ' supplement' : ['pm-steer', 'supplement-receipt'].includes(kind) ? ' steer' : '';
  node.className = `card ${senderClass}${accent}${kind === 'error' ? ' error' : ''}`;
  let content = '';
  if (message.verdict) content += `<span class="verdict ${message.verdict === 'FAIL' ? 'fail' : 'pass'}">${escape(message.verdict)}</span>`;
  const hasSteps = message.steps?.length > 0;
  if (hasSteps) {
    const running = active?.running && message.durationMs === undefined &&
      active.messages.findLast(item => /-(run|review)$/.test(item.kind || ''))?.id === message.id;
    content += processBlock(message, running, sections.process?.hasAttribute('data-manual') ? sections.process.open : running, openTools);
  }
  content += `<div class="card-text">${markdown(message.text)}</div>`;
  if (['dsh-run', 'codex-run', 'antigravity-run', 'delivery-report'].includes(kind) || (kind === 'error' && hasSteps && message.logs)) {
    const report = kind === 'delivery-report';
    const logOpen = hasSteps && !sections.logs?.hasAttribute('data-manual') ? false
      : sections.logs?.open ?? (!report && active?.running && ['dispatch', 'coding', 'review'].includes(active.stage));
    content += `<details class="disclosure" data-section="logs"${logOpen ? ' open' : ''}><summary>${report ? '交付详情' : '终端日志'}</summary><pre class="terminal">${escape(message.logs || '')}</pre></details>`;
  } else if ((kind.endsWith('-review') || kind === 'handoff' || kind === 'needs-input') && message.logs) {
    content += `<details class="disclosure" data-section="logs"${sections.logs?.open ? ' open' : ''}><summary>${kind.endsWith('-review') ? '审核日志' : '终端日志'}</summary><pre class="terminal">${escape(message.logs)}</pre></details>`;
  }
  if (message.diff && (kind === 'needs-input' || kind.endsWith('-run') || kind === 'delivery-report' || kind === 'error')) {
    content += diffBlock(message.diff, sections.diff?.open);
  }
  const tag = messageTag(message);
  node.innerHTML = `<header class="card-head">
      <span class="chip ${escape(senderClass)}">${initials[senderClass] || escape(sender)}</span>
      <span class="card-name">${names[senderClass] || '我'}</span>
      ${tag ? `<span class="card-tag">${tag}</span>` : ''}
      <time>${clock(message.createdAt)}</time>
    </header>
    <div class="card-body">${content}</div>`;
  for (const detail of node.querySelectorAll('details[data-section]')) {
    if (sections[detail.dataset.section]?.hasAttribute('data-manual')) detail.dataset.manual = '';
  }
  const terminal = node.querySelector('.terminal');
  const streaming = active?.running && (['dsh-run', 'codex-run', 'antigravity-run'].includes(kind) || (kind.endsWith('-review') && active.stage === 'review'));
  if (terminal) terminal.scrollTop = streaming ? terminal.scrollHeight : terminalScroll;
  return { node, fresh };
}

function appendMessage(message) {
  if (!message || typeof message.id !== 'string') return;
  const { node } = renderMessage(message);
  $('#messages').append(node);
}

function renderAll() {
  renderAgents();
  renderHeader();
  renderComposer();
  renderWorkflowEditor();
  renderMembers();
}

function showError(error) {
  $('#error').textContent = error.message;
}

async function selectChat(id) {
  if (selectedId) drafts.set(selectedId, $('#prompt').value);
  const version = ++selection;
  selectedId = id;
  active = null;
  $('#collab').checked = false;
  closeMentions();
  renderProjects();
  const chat = await api(`/api/chats/${encodeURIComponent(id)}`);
  if (selection !== version) return;
  const team = Array.isArray(chat.team) ? chat.team.filter(agent => validAgents.has(agent)) : [];
  chat.team = team.length ? team : [...agents];
  chat.workflow = normalizeSteps(chat.workflow);
  if (!chat.workflow.length) chat.workflow = buildDefaultWorkflow(chat.team);
  chat.messages = Array.isArray(chat.messages) ? chat.messages : [];
  if (!workflowDrafts.has(chat.id)) workflowDrafts.set(chat.id, normalizeSteps(chat.workflow));
  active = chat;
  document.querySelector('.app').classList.remove('sidebar-open', 'panel-open');
  syncLayers();
  $('#error').textContent = '';
  $('#prompt').value = drafts.get(id) || '';
  messageNodes.clear();
  $('#messages').replaceChildren();
  renderAll();
  chat.messages.forEach(appendMessage);
  $('#messages').scrollTop = $('#messages').scrollHeight;
}

async function refresh() {
  const [list, snapshot] = await Promise.all([api('/api/chats'), api('/api/quota')]);
  chats = list;
  quota = snapshot;
  renderProjects();
  renderAgents();
  renderMembers();
  if (chats.length) await selectChat(selectedId && chats.some(chat => chat.id === selectedId) ? selectedId : chats[0].id);
}

async function loadUsage(force = false) {
  usage = await api(`/api/usage${force ? '?refresh=1' : ''}`);
  renderUsage();
  renderAgents();
}

async function loadAgentConfig() {
  const { config, options } = await api('/api/agent-config');
  agentConfig = config;
  agentOptions = options;
  renderMembers();
}

function updateMentions() {
  const input = $('#prompt');
  const match = input.value.slice(0, input.selectionStart).match(/(?:^|\s)@([^\s@]*)$/);
  if (!match) { closeMentions(); return; }
  mention.range = { start: input.selectionStart - match[1].length - 1, end: input.selectionStart };
  const filter = match[1].toLowerCase();
  mention.choices = mentionNames.filter(name => name.toLowerCase().startsWith(filter) || (name === '所有人' && 'all'.startsWith(filter)));
  mention.index = 0;
  renderMentions();
}

function renderMentions() {
  $('#mention-menu').innerHTML = mention.choices.map((name, index) => `<button type="button" role="option" aria-selected="${index === mention.index}" data-index="${index}">@${name}</button>`).join('');
  $('#mention-menu').hidden = !mention.choices.length;
}

function closeMentions() {
  $('#mention-menu').hidden = true;
  mention.range = null;
}

function insertMention(name) {
  const input = $('#prompt');
  const start = mention.range?.start ?? input.selectionStart;
  const end = mention.range?.end ?? input.selectionEnd;
  const space = start && !/\s/.test(input.value[start - 1]) ? ' ' : '';
  input.setRangeText(`${space}@${name} `, start, end, 'end');
  input.focus();
  closeMentions();
  renderComposer();
}

function updateDialogTab() {
  for (const tab of document.querySelectorAll('.tab')) tab.classList.toggle('active', tab.dataset.tab === dialogTab);
  for (const pane of document.querySelectorAll('.tab-body')) pane.hidden = pane.dataset.pane !== dialogTab;
  $('#dialog-submit').textContent = dialogTab === 'open' ? '打开' : '创建';
}

function renderDirList() {
  const row = item => `<button type="button" class="dir-row" data-path="${escape(item.path)}"><span class="dir-name">${escape(item.name)}</span><span class="dir-path">${escape(item.path)}</span></button>`;
  const recent = projectDirs.recent.map(path => ({ path, name: path.split('/').filter(Boolean).at(-1) || path }));
  const group = (label, items) => (items.length ? `<div class="dir-group"><div class="dir-head">${label}</div>${items.map(row).join('')}</div>` : '');
  $('#dir-list').innerHTML = group('近期', recent) + group('Documents', projectDirs.directories);
}

function renderTeamEditor() {
  const rows = draftWorkflow.map((step, index) => `
    <div class="wf-row" data-dialog-index="${index}">
      <input type="checkbox" data-dialog-remove="${index}" checked>
      <span class="chip ${escape(step.agent)}">${initials[step.agent]}</span>
      <span class="wf-name">${escape(names[step.agent])}</span>
      <select data-dialog-role-index="${index}">${roles.map(role => `<option value="${role}"${role === step.role ? ' selected' : ''}>${roleNames[role]}</option>`).join('')}</select>
      <button type="button" class="icon-button" data-dialog-move="-1" data-dialog-index="${index}" aria-label="上移"${index === 0 ? ' disabled' : ''}>↑</button>
      <button type="button" class="icon-button" data-dialog-move="1" data-dialog-index="${index}" aria-label="下移"${index === draftWorkflow.length - 1 ? ' disabled' : ''}>↓</button>
    </div>`).join('');
  const add = `<div class="wf-add">
    <select data-dialog-add-agent aria-label="新增成员">${agents.map(agent => `<option value="${escape(agent)}">${names[agent]}</option>`).join('')}</select>
    <select data-dialog-add-role aria-label="新增角色">${roles.map(role => `<option value="${role}">${roleNames[role]}</option>`).join('')}</select>
    <button type="button" class="ghost-button" data-dialog-add-step>+ 步骤</button>
  </div>`;
  $('#team-editor').innerHTML = rows + add;
}

async function loadProjectDirs() {
  projectDirs = await api('/api/projects/list');
  renderDirList();
  if (!$('#create-parent').value) $('#create-parent').value = projectDirs.defaultParentDir || '';
}

function openDialog(tab) {
  dialogTab = tab;
  const selected = agents.filter(agent => members.has(agent));
  draftWorkflow = buildDefaultWorkflow(selected);
  $('#dialog-error').textContent = '';
  $('#open-path').value = active?.projectDir || '';
  $('#open-name').value = active?.title || '';
  $('#create-name').value = '';
  updateDialogTab();
  renderTeamEditor();
  renderDirList();
  $('#project-dialog').showModal();
  loadProjectDirs().catch(error => { $('#dialog-error').textContent = error.message; });
}

$('#prompt').addEventListener('input', () => { renderComposer(); updateMentions(); });
$('#prompt').addEventListener('click', updateMentions);
$('#prompt').addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (!$('#mention-menu').hidden) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      mention.index = (mention.index + (event.key === 'ArrowDown' ? 1 : -1) + mention.choices.length) % mention.choices.length;
      renderMentions();
      return;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      insertMention(mention.choices[mention.index]);
      return;
    }
    if (event.key === 'Escape') { event.preventDefault(); closeMentions(); return; }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    $('#composer').requestSubmit();
  }
});

$('#composer').addEventListener('submit', async event => {
  event.preventDefault();
  if (!active || sending) return;
  const prompt = $('#prompt').value.trim();
  if (!prompt) return;
  const id = active.id;
  const submitSeq = stateSeq;
  const collab = !$('#collab-option').hidden && $('#collab').checked;
  $('#collab').checked = false;
  sending = true;
  renderComposer();
  $('#error').textContent = '';
  try {
    const result = await api(`/api/chats/${id}/run`, { prompt, collab });
    drafts.delete(id);
    if (active?.id === id) {
      $('#prompt').value = '';
      closeMentions();
      if (result.running === true && stateSeq === submitSeq) {
        active.running = true;
        if (result.agent) active.currentAgent = result.agent;
      }
      renderComposer();
    }
  } catch (error) {
    showError(error);
  } finally {
    sending = false;
    renderComposer();
  }
});

$('#stop').addEventListener('click', async () => {
  if (!active || stopping) return;
  stopping = true;
  renderComposer();
  try {
    const chat = await api(`/api/chats/${active.id}/stop`, {});
    if (active?.id === chat.id) {
      Object.assign(active, chat);
      renderAll();
    }
  } catch (error) {
    showError(error);
  } finally {
    stopping = false;
    renderComposer();
  }
});

$('#project-list').addEventListener('click', event => {
  const item = event.target.closest('[data-chat]');
  if (item) selectChat(item.dataset.chat).catch(showError);
});

$('#agent-list').addEventListener('change', event => {
  const input = event.target.closest('[data-member]');
  if (!input) return;
  if (input.checked) members.add(input.dataset.member);
  else members.delete(input.dataset.member);
  $('#launch').disabled = members.size === 0;
  $('#launch').textContent = members.size === 1 ? '拉起单挑' : '拉起项目';
});

$('#launch').addEventListener('click', () => openDialog('open'));
$('#new-project').addEventListener('click', () => openDialog('create'));

$('#refresh-usage').addEventListener('click', async () => {
  $('#refresh-usage').disabled = true;
  try { await loadUsage(true); }
  catch (error) { showError(error); }
  finally { $('#refresh-usage').disabled = false; }
});

$('#toggle-panel').addEventListener('click', () => {
  const app = $('.app');
  if (matchMedia('(max-width: 1120px)').matches) {
    app.classList.toggle('panel-open');
    $('#toggle-panel').setAttribute('aria-expanded', String(app.classList.contains('panel-open')));
  } else {
    app.classList.toggle('panel-collapsed');
    $('#toggle-panel').setAttribute('aria-expanded', String(!app.classList.contains('panel-collapsed')));
  }
  syncLayers();
});

$('#toggle-sidebar').addEventListener('click', () => {
  $('.app').classList.toggle('sidebar-open');
  syncLayers();
});

$('#close-sidebar').addEventListener('click', () => {
  $('.app').classList.remove('sidebar-open');
  syncLayers();
});

$('#close-panel').addEventListener('click', () => {
  $('.app').classList.remove('panel-open');
  syncLayers();
});

$('#workflow-editor').addEventListener('change', event => {
  if (!active || active.running) return;
  const draft = draftFor(active);
  const remove = event.target.closest('[data-remove]');
  if (remove) {
    if (!remove.checked) {
      const index = Number(remove.dataset.remove);
      if (Number.isInteger(index)) draft.splice(index, 1);
      renderWorkflowEditor();
    }
    return;
  }
  const select = event.target.closest('[data-role-index]');
  if (select) {
    const step = draft[Number(select.dataset.roleIndex)];
    if (step) step.role = select.value;
    renderWorkflowEditor();
  }
});

$('#workflow-editor').addEventListener('click', event => {
  if (!active || active.running) return;
  const draft = draftFor(active);
  const add = event.target.closest('[data-add-step]');
  if (add) {
    const agent = $('#workflow-editor [data-add-agent]').value;
    const role = $('#workflow-editor [data-add-role]').value;
    if (validAgents.has(agent) && validRoles.has(role)) draft.push({ agent, role });
    renderWorkflowEditor();
    return;
  }
  const button = event.target.closest('[data-move]');
  if (!button) return;
  const index = Number(button.dataset.index);
  const target = index + Number(button.dataset.move);
  if (target < 0 || target >= draft.length) return;
  [draft[index], draft[target]] = [draft[target], draft[index]];
  renderWorkflowEditor();
});

$('#save-config').addEventListener('click', async () => {
  if (!active || active.running || savingConfig) return;
  const savedId = active.id;
  const draft = draftFor(active);
  savingConfig = true;
  renderWorkflowEditor();
  $('#error').textContent = '';
  try {
    const chat = await api(`/api/chats/${savedId}/config`, {
      team: draft.map(step => step.agent),
      workflow: draft.map(({ agent, role }) => ({ agent, role }))
    });
    workflowDrafts.set(savedId, normalizeSteps(chat.workflow));
    const summary = chats.find(item => item.id === savedId);
    if (summary) Object.assign(summary, { title: chat.title, team: chat.team, workflow: chat.workflow, updatedAt: chat.updatedAt });
    if (active?.id === savedId) {
      const { messages, ...fields } = chat;
      Object.assign(active, fields);
      renderHeader();
      renderComposer();
    }
    renderProjects();
  } catch (error) {
    showError(error);
  } finally {
    savingConfig = false;
    if (active) renderWorkflowEditor();
  }
});

$('#members').addEventListener('change', async event => {
  const controls = event.target.closest('[data-config]');
  if (!controls) return;
  const agent = controls.dataset.config;
  if (!['antigravity', 'codex'].includes(agent)) return;
  const model = controls.querySelector('[data-model]').value;
  const selected = agentOptions[agent]?.find(item => item.id === model);
  if (!selected) return;
  const current = controls.querySelector('[data-effort]').value;
  const effort = selected.levels.includes(current) ? current : selected.levels[0];
  try {
    const result = await api(`/api/agent-config/${agent}`, { model, effort });
    agentConfig = result.config;
    renderMembers();
  } catch (error) {
    showError(error);
  }
});

$('#members').addEventListener('click', async event => {
  const button = event.target.closest('[data-cool]');
  if (!button) return;
  const agent = button.dataset.cool;
  try {
    quota = await api(`/api/quota/${agent}`, { cooled: button.dataset.active !== '1' });
    renderAgents();
    renderMembers();
  } catch (error) {
    showError(error);
  }
});

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    dialogTab = tab.dataset.tab;
    updateDialogTab();
  });
}

$('#dialog-close').addEventListener('click', () => $('#project-dialog').close());
$('#dialog-cancel').addEventListener('click', () => $('#project-dialog').close());

$('#team-editor').addEventListener('change', event => {
  const remove = event.target.closest('[data-dialog-remove]');
  if (remove) {
    if (!remove.checked) {
      const index = Number(remove.dataset.dialogRemove);
      if (Number.isInteger(index)) draftWorkflow.splice(index, 1);
      renderTeamEditor();
    }
    return;
  }
  const select = event.target.closest('[data-dialog-role-index]');
  if (select) {
    const step = draftWorkflow[Number(select.dataset.dialogRoleIndex)];
    if (step) step.role = select.value;
    renderTeamEditor();
  }
});

$('#team-editor').addEventListener('click', event => {
  const add = event.target.closest('[data-dialog-add-step]');
  if (add) {
    const agent = $('#team-editor [data-dialog-add-agent]').value;
    const role = $('#team-editor [data-dialog-add-role]').value;
    if (validAgents.has(agent) && validRoles.has(role)) draftWorkflow.push({ agent, role });
    renderTeamEditor();
    return;
  }
  const button = event.target.closest('[data-dialog-move]');
  if (!button) return;
  const index = Number(button.dataset.dialogIndex);
  const target = index + Number(button.dataset.dialogMove);
  if (target < 0 || target >= draftWorkflow.length) return;
  [draftWorkflow[index], draftWorkflow[target]] = [draftWorkflow[target], draftWorkflow[index]];
  renderTeamEditor();
});

$('#dir-list').addEventListener('click', event => {
  const item = event.target.closest('[data-path]');
  if (!item) return;
  $('#open-path').value = item.dataset.path;
  $('#open-name').value = item.dataset.path.split('/').filter(Boolean).at(-1) || '';
});

$('#pick-dir').addEventListener('click', async () => {
  try {
    const result = await api('/api/projects/pick', {});
    if (result.cancelled) return;
    $('#open-path').value = result.projectDir;
    $('#open-name').value = result.name;
  } catch (error) {
    $('#dialog-error').textContent = error.message;
  }
});

$('#pick-parent').addEventListener('click', async () => {
  try {
    const result = await api('/api/projects/pick', {});
    if (result.cancelled) return;
    $('#create-parent').value = result.projectDir;
  } catch (error) {
    $('#dialog-error').textContent = error.message;
  }
});

$('#project-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('#dialog-submit');
  if (button.disabled) return;
  button.disabled = true;
  $('#dialog-error').textContent = '';
  try {
    if (!draftWorkflow.length) throw new Error('请选择参会 Agent');
    const team = draftWorkflow.map(step => step.agent);
    const workflow = draftWorkflow.map(({ agent, role }) => ({ agent, role }));
    let title;
    let projectDir;
    if (dialogTab === 'open') {
      projectDir = $('#open-path').value.trim();
      title = $('#open-name').value.trim();
      if (!projectDir || !title) throw new Error('请填写项目路径与名称');
    } else {
      title = $('#create-name').value.trim();
      const parentDir = $('#create-parent').value.trim();
      if (!title || !parentDir) throw new Error('请填写项目名称与存放目录');
      const created = await api('/api/projects/create', { name: title, parentDir, initGit: $('#create-git').checked });
      projectDir = created.projectDir;
    }
    const chat = await api('/api/chats', { title, projectDir, team, workflow });
    if (!chats.some(item => item.id === chat.id)) chats.push({ ...chat, latestMessage: '', latestMessageAt: chat.createdAt });
    $('#project-dialog').close();
    await selectChat(chat.id);
  } catch (error) {
    $('#dialog-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('#mention-menu').addEventListener('mousedown', event => event.preventDefault());
$('#mention-menu').addEventListener('click', event => {
  const item = event.target.closest('[data-index]');
  if (item) insertMention(mention.choices[Number(item.dataset.index)]);
});
$('#mention-toggle').addEventListener('click', () => {
  if (!$('#mention-menu').hidden) { closeMentions(); return; }
  $('#prompt').focus();
  updateMentions();
  if ($('#mention-menu').hidden) {
    mention.range = { start: $('#prompt').selectionStart, end: $('#prompt').selectionEnd };
    mention.choices = [...mentionNames];
    mention.index = 0;
    renderMentions();
  }
});
document.addEventListener('click', event => {
  if (!event.target.closest('#composer')) closeMentions();
  const app = $('.app');
  if (!event.target.closest('#sidebar') && !event.target.closest('#toggle-sidebar') && app.classList.contains('sidebar-open')) {
    app.classList.remove('sidebar-open');
    syncLayers();
  }
  if (!event.target.closest('#panel') && !event.target.closest('#toggle-panel') && app.classList.contains('panel-open')) {
    app.classList.remove('panel-open');
    syncLayers();
  }
});
window.addEventListener('resize', syncLayers);
syncLayers();

const stream = new EventSource('/api/events');
let connected = false;
let stateSeq = 0;
stream.addEventListener('open', () => {
  if (connected) {
    refresh().catch(showError);
    loadAgentConfig().catch(showError);
    loadUsage().catch(showError);
  }
  connected = true;
});
stream.addEventListener('agent-config:updated', event => {
  agentConfig = JSON.parse(event.data).config;
  renderMembers();
});
stream.addEventListener('quota:updated', event => {
  const data = JSON.parse(event.data);
  quota = data.quota || {};
  if (usage?.agents) {
    for (const agent of agents) {
      const entry = usage.agents[agent];
      if (!entry) continue;
      entry.cooled = Boolean(quota[agent]?.cooled);
      entry.cooldownUntil = quota[agent]?.cooldownUntil || 0;
    }
  }
  renderAgents();
  renderMembers();
  renderUsage();
});
stream.addEventListener('usage:updated', event => {
  usage = JSON.parse(event.data);
  renderUsage();
  renderAgents();
});
stream.addEventListener('chat:created', event => {
  const { chat } = JSON.parse(event.data);
  if (!chats.some(item => item.id === chat.id)) chats.push({ ...chat, latestMessage: '', latestMessageAt: chat.createdAt });
  renderProjects();
});
stream.addEventListener('chat:state', event => {
  stateSeq++;
  const data = JSON.parse(event.data);
  const patch = {};
  for (const key of ['stage', 'running', 'currentAgent', 'agents', 'title', 'team', 'workflow', 'updatedAt']) {
    if (data[key] !== undefined) patch[key] = data[key];
  }
  const summary = chats.find(chat => chat.id === data.chatId);
  if (summary) Object.assign(summary, patch);
  if (active?.id === data.chatId) {
    Object.assign(active, patch);
    renderAgents();
    renderHeader();
    renderComposer();
    renderWorkflowEditor();
    renderMembers();
  } else {
    renderAgents();
  }
  renderProjects();
});
for (const type of ['message:created', 'message:updated']) {
  stream.addEventListener(type, event => {
    const data = JSON.parse(event.data);
    if (!data.message || typeof data.message.id !== 'string') return;
    const patch = {};
    for (const key of ['stage', 'agents', 'running', 'updatedAt']) {
      if (data[key] !== undefined) patch[key] = data[key];
    }
    const summary = chats.find(chat => chat.id === data.chatId);
    if (summary) Object.assign(summary, patch);
    if (summary && data.message.text !== undefined && (type === 'message:created' || summary.latestMessageId === data.message.id || active?.messages.at(-1)?.id === data.message.id)) {
      summary.latestMessage = data.message.text;
      summary.latestMessageAt = data.message.createdAt || summary.latestMessageAt;
      summary.latestMessageId = data.message.id;
    }
    renderProjects();
    if (active?.id !== data.chatId) return;
    if (patch.running !== undefined) stateSeq++;
    const wasRunning = active.running;
    Object.assign(active, patch);
    renderHeader();
    renderComposer();
    renderAgents();
    if (wasRunning !== active.running) renderWorkflowEditor();
    const container = $('#messages');
    const atBottom = container.scrollHeight - container.clientHeight - container.scrollTop < 90;
    const index = active.messages.findIndex(message => message.id === data.message.id);
    if (index === -1) {
      active.messages.push(data.message);
      appendMessage(data.message);
    } else {
      Object.assign(active.messages[index], data.message);
      renderMessage(active.messages[index]);
    }
    if (atBottom) container.scrollTop = container.scrollHeight;
  });
}
stream.addEventListener('message:step', event => {
  const { chatId, messageId, step } = JSON.parse(event.data);
  if (active?.id !== chatId) return;
  const message = active.messages.find(item => item.id === messageId);
  if (!message) return;
  message.steps ??= [];
  const index = message.steps.findIndex(item => item.id === step.id);
  if (index === -1) {
    message.steps.push(step);
    if (message.steps.length > 200) message.steps.shift();
  } else {
    Object.assign(message.steps[index], step);
  }
  const container = $('#messages');
  const atBottom = container.scrollHeight - container.clientHeight - container.scrollTop < 90;
  renderMessage(message);
  if (atBottom) container.scrollTop = container.scrollHeight;
});
stream.addEventListener('message:log-append', event => {
  const { chatId, messageId, chunk } = JSON.parse(event.data);
  if (active?.id !== chatId) return;
  const message = active.messages.find(item => item.id === messageId);
  if (!message) return;
  const previous = message.logs || '';
  message.logs = (previous + chunk).slice(-100000);
  const terminal = messageNodes.get(messageId)?.querySelector('.terminal');
  if (!terminal) return;
  if (previous.length + chunk.length <= 100000) terminal.append(chunk);
  else terminal.textContent = message.logs;
  const kind = typeof message.kind === 'string' ? message.kind : '';
  const streaming = active.running && (['dsh-run', 'codex-run', 'antigravity-run'].includes(kind) || (kind.endsWith('-review') && active.stage === 'review'));
  if (streaming) terminal.scrollTop = terminal.scrollHeight;
});

refresh().catch(showError);
loadAgentConfig().catch(showError);
loadUsage().catch(showError);
