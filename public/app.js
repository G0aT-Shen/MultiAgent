const $ = selector => document.querySelector(selector);
const activeMembers = ['user', 'antigravity', 'dsh', 'codex'];
const names = { user: '我', antigravity: 'Antigravity', dsh: 'DSH', codex: 'Codex', claude: 'Claude' };
const initials = { user: '我', antigravity: 'A', dsh: 'DS', codex: 'Cx', claude: 'Cl' };
const steps = ['dispatch', 'coding', 'review', 'done'];
let chats = [];
let active = null;
let selectedId = null;
let selection = 0;
let sending = false;
let quota = {};
const drafts = new Map();
const messageNodes = new Map();
const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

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
      closeParagraph(); closeList();
      const code = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
      output += `<pre><code>${escape(code.join('\n'))}</code></pre>`;
    } else if (!line.trim()) {
      closeParagraph(); closeList();
    } else {
      const item = line.match(/^\s*(?:([-*+])|\d+[.)])\s+(.+)$/);
      if (item) {
        closeParagraph();
        const type = item[1] ? 'ul' : 'ol';
        if (list !== type) { closeList(); output += `<${type}>`; list = type; }
        output += `<li>${inline(item[2])}</li>`;
      } else {
        closeList(); paragraph.push(line);
      }
    }
  }
  closeParagraph(); closeList();
  return output;
}

function avatar(sender) {
  return `<div class="avatar ${sender === 'user' ? 'user-avatar' : sender}" aria-hidden="true">${initials[sender]}</div>`;
}

function clock(date) {
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(date));
}

function listTime(date) {
  return new Date(date).toDateString() === new Date().toDateString() ? clock(date) : new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(new Date(date));
}

function renderList() {
  $('#chat-count').textContent = chats.length;
  const fragment = document.createDocumentFragment();
  for (const chat of [...chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const button = document.createElement('button');
    button.className = `chat-item${chat.id === selectedId ? ' selected' : ''}`;
    button.setAttribute('aria-label', chat.title);
    button.setAttribute('aria-current', chat.id === selectedId ? 'true' : 'false');
    button.innerHTML = `<div class="group-avatar" aria-hidden="true"><i></i><i></i><i></i><i></i></div><div class="chat-item-body"><div class="chat-item-top"><span class="chat-name">${escape(chat.title)}</span>${chat.running ? '<i class="pulse"></i>' : ''}<span class="chat-time">${listTime(chat.latestMessageAt || chat.createdAt)}</span></div><div class="preview">${escape((chat.latestMessage || '').replace(/\s+/g, ' '))}</div></div>`;
    button.addEventListener('click', () => selectChat(chat.id).catch(showError));
    fragment.append(button);
  }
  $('#chat-list').replaceChildren(fragment);
}

function formatTokens(n) {
  if (!n) return '0';
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function renderState() {
  if (!active) return;
  $('#chat-title').innerHTML = `${escape(active.title)} <span>(${activeMembers.length})</span>`;
  $('#member-count').textContent = activeMembers.length;
  $('#project-path').textContent = active.projectDir;
  $('#project-path').title = active.projectDir;
  $('#agent-pills').innerHTML = ['antigravity', 'dsh', 'codex'].map(sender => {
    const state = active.agents[sender];
    const q = quota[sender];
    const cooled = Boolean(q?.cooled);
    const label = state !== '待命' ? state : cooled ? `冷却 ${clock(q.cooldownUntil)}` : state;
    return `<button type="button" data-agent="${sender}" class="agent-pill${state !== '待命' ? ' busy' : cooled ? ' cooled' : ''}" title="${names[sender]} · ${escape(label)}"><i class="status-dot"></i>${names[sender]}<span class="pill-state">${escape(label)}</span></button>`;
  }).join('');
  $('#members').innerHTML = activeMembers.map(sender => {
    const state = active.agents[sender] || '待命';
    const q = quota[sender];
    const cooled = Boolean(q?.cooled);
    const meta = sender === 'user'
      ? state
      : cooled
        ? `冷却至 ${clock(q.cooldownUntil)}`
        : `${state}${q?.calls5h ? ` · 5h ${q.calls5h}次/${formatTokens(q.tokens5h)}` : ''}`;
    const toggle = sender === 'user'
      ? ''
      : `<button type="button" class="quota-toggle${cooled ? ' active' : ''}" data-quota-agent="${sender}" data-cooled="${cooled ? '0' : '1'}">${cooled ? '恢复' : '冷却'}</button>`;
    return `<div class="member-row"><button type="button"${sender === 'user' ? ' disabled' : ` data-agent="${sender}"`} class="member${state !== '待命' ? ' busy' : cooled ? ' cooled' : ''}">${avatar(sender)}<div class="member-info"><div class="member-name">${names[sender]}</div><div class="member-state"><i class="status-dot"></i>${escape(meta)}</div></div></button>${toggle}</div>`;
  }).join('');
  const rejected = active.stage === 'rejected';
  const index = rejected ? 3 : steps.indexOf(active.stage);
  $('#pipeline').innerHTML = ['指挥', '编码', '审核', '验收'].map((label, i) => {
    const failed = rejected && i === 3;
    const stateClass = failed ? ' failed' : i === index ? ' current' : i < index ? ' complete' : '';
    const mark = failed ? '!' : i < index ? '✓' : i + 1;
    return `<div class="step${stateClass}"><div class="step-number">${mark}</div>${label}</div>`;
  }).join('');
  $('#stop').hidden = !active.running;
  $('#send').disabled = (active.running && !hasMention($('#prompt').value)) || sending || !$('#prompt').value.trim();
}

function renderMessage(message) {
  let node = messageNodes.get(message.id);
  const fresh = !node;
  if (!node) { node = document.createElement('article'); messageNodes.set(message.id, node); }
  const open = Object.fromEntries([...node.querySelectorAll('details')].map(detail => [detail.dataset.section, detail.open]));
  const logScroll = node.querySelector('.terminal')?.scrollTop || 0;
  node.className = `message ${message.sender}${message.kind === 'error' ? ' error' : ''}`;
  let content = message.verdict ? `<span class="verdict${message.verdict === 'FAIL' ? ' fail' : ''}">${escape(message.verdict)}</span>` : '';
  content += markdown(message.text);
  if (message.kind === 'dsh-run' || message.kind === 'codex-run' || message.kind === 'antigravity-run') {
    const logOpen = open.logs ?? (active.running && (active.stage === 'coding' || active.stage === 'dispatch' || active.stage === 'review'));
    content += `<details class="run-details" data-section="logs"${logOpen ? ' open' : ''}><summary>终端日志</summary><pre class="terminal">${escape(message.logs || '')}</pre></details>`;
    if (message.diff !== undefined) {
      const diff = message.diff.split('\n').map(line => `<span class="diff-line${line.startsWith('+') && !line.startsWith('+++') ? ' add' : line.startsWith('-') && !line.startsWith('---') ? ' remove' : /^(diff |index |@@|---|\+\+\+)/.test(line) ? ' meta' : ''}">${escape(line)}</span>`).join('');
      content += `<details class="run-details" data-section="diff"${open.diff ? ' open' : ''}><summary>git diff</summary><pre class="diff">${diff}</pre></details>`;
    }
  } else if (message.kind?.endsWith('-review') && message.logs !== undefined) {
    const logOpen = open.logs ?? (active.running && active.stage === 'review');
    content += `<details class="run-details" data-section="logs"${logOpen ? ' open' : ''}><summary>审核日志</summary><pre class="terminal">${escape(message.logs || '')}</pre></details>`;
  }
  node.innerHTML = `${avatar(message.sender)}<div class="message-content"><div class="sender-name">${names[message.sender] || escape(message.sender)}</div><div class="bubble">${content}</div></div>`;
  const terminal = node.querySelector('.terminal');
  const streaming = active.running && (['dsh-run', 'codex-run', 'antigravity-run'].includes(message.kind) || (message.kind?.endsWith('-review') && active.stage === 'review'));
  if (terminal) terminal.scrollTop = streaming ? terminal.scrollHeight : logScroll;
  return { node, fresh };
}

function appendMessage(message, previous) {
  const container = $('#messages');
  if (!previous || new Date(message.createdAt) - new Date(previous.createdAt) > 5 * 60 * 1000) {
    const label = document.createElement('div');
    label.className = 'time-label';
    label.textContent = `${new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' }).format(new Date(message.createdAt))} ${clock(message.createdAt)}`;
    container.append(label);
  }
  const { node } = renderMessage(message);
  container.append(node);
  const terminal = node.querySelector('.terminal');
  if (terminal && active.running && (active.stage === 'coding' || active.stage === 'review')) terminal.scrollTop = terminal.scrollHeight;
}

async function selectChat(id) {
  if (selectedId) drafts.set(selectedId, $('#prompt').value);
  const version = ++selection;
  selectedId = id;
  active = null;
  closeMentions();
  $('#send').disabled = true;
  $('#stop').hidden = true;
  renderList();
  const chat = await api(`/api/chats/${encodeURIComponent(id)}`);
  if (selection !== version) return;
  active = chat;
  $('#error').textContent = '';
  $('#prompt').value = drafts.get(id) || '';
  messageNodes.clear();
  $('#messages').replaceChildren();
  renderState();
  chat.messages.forEach((message, index) => appendMessage(message, chat.messages[index - 1]));
  $('#messages').scrollTop = $('#messages').scrollHeight;
}

function showError(error) { $('#error').textContent = error.message; }

async function refresh() {
  const [list, q] = await Promise.all([api('/api/chats'), api('/api/quota')]);
  chats = list;
  quota = q;
  renderList();
  if (chats.length) await selectChat(selectedId && chats.some(chat => chat.id === selectedId) ? selectedId : chats[0].id);
}

$('#prompt').addEventListener('input', () => { renderState(); updateMentions(); });
$('#prompt').addEventListener('click', updateMentions);
$('#prompt').addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (!$('#mention-menu').hidden) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      mentionIndex = (mentionIndex + (event.key === 'ArrowDown' ? 1 : -1) + mentionChoices.length) % mentionChoices.length;
      renderMentions();
      return;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      insertMention(mentionChoices[mentionIndex]);
      return;
    }
    if (event.key === 'Escape') { event.preventDefault(); closeMentions(); return; }
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('#composer').requestSubmit();
  }
});
$('#composer').addEventListener('submit', async event => {
  event.preventDefault();
  if (!active || (active.running && !hasMention($('#prompt').value)) || sending) return;
  const prompt = $('#prompt').value.trim();
  if (!prompt) return;
  const id = active.id;
  sending = true; renderState(); $('#error').textContent = '';
  try {
    const result = await api(`/api/chats/${id}/run`, { prompt });
    drafts.delete(id);
    if (active?.id === id) { $('#prompt').value = ''; closeMentions(); if (result.mode !== 'mention') active.running = true; }
  } catch (error) { showError(error); }
  finally { sending = false; renderState(); }
});
$('#stop').addEventListener('click', async () => {
  $('#stop').disabled = true;
  try {
    const chat = await api(`/api/chats/${active.id}/stop`, {});
    if (active?.id === chat.id) { active = chat; renderState(); }
  } catch (error) { showError(error); }
  finally { $('#stop').disabled = false; }
});
$('#toggle-details').addEventListener('click', () => {
  const workspace = $('.workspace');
  if (matchMedia('(max-width: 1050px)').matches) {
    workspace.classList.toggle('details-open');
    $('#toggle-details').setAttribute('aria-expanded', String(workspace.classList.contains('details-open')));
  } else {
    workspace.classList.toggle('details-hidden');
    $('#toggle-details').setAttribute('aria-expanded', String(!workspace.classList.contains('details-hidden')));
  }
});
$('#new-chat').addEventListener('click', () => { $('#dialog-error').textContent = ''; if (!$('#group-path').value && active?.projectDir) $('#group-path').value = active.projectDir; $('#new-dialog').showModal(); });
$('#cancel-create').addEventListener('click', () => $('#new-dialog').close());
$('#create-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const chat = await api('/api/chats', { title: $('#group-title').value, projectDir: $('#group-path').value });
    if (!chats.some(item => item.id === chat.id)) chats.push({ ...chat, latestMessage: '', latestMessageAt: chat.createdAt });
    $('#new-dialog').close();
    $('#group-title').value = '';
    await selectChat(chat.id);
  } catch (error) { $('#dialog-error').textContent = error.message; }
  finally { button.disabled = false; }
});

const stream = new EventSource('/api/events');
let connected = false;
stream.addEventListener('open', () => { if (connected) refresh().catch(showError); connected = true; });
stream.addEventListener('quota:updated', event => {
  quota = JSON.parse(event.data).quota || {};
  renderState();
});
stream.addEventListener('message:log-append', event => {
  const { chatId, messageId, chunk } = JSON.parse(event.data);
  if (active?.id !== chatId) return;
  const message = active.messages.find(item => item.id === messageId);
  if (!message) return;
  const prev = message.logs || '';
  const next = (prev + chunk).slice(-100000);
  message.logs = next;
  const terminal = messageNodes.get(messageId)?.querySelector('.terminal');
  if (!terminal) return;
  if (prev.length + chunk.length <= 100000) terminal.append(chunk);
  else terminal.textContent = next;
  const streaming = active.running && (['dsh-run', 'codex-run', 'antigravity-run'].includes(message.kind) || (message.kind?.endsWith('-review') && active.stage === 'review'));
  if (streaming) terminal.scrollTop = terminal.scrollHeight;
});
for (const type of ['chat:created', 'message:created', 'message:updated', 'chat:state']) {
  stream.addEventListener(type, event => {
    const data = JSON.parse(event.data);
    if (type === 'chat:created') {
      if (!chats.some(chat => chat.id === data.chat.id)) chats.push({ ...data.chat, latestMessage: '', latestMessageAt: data.chat.createdAt });
      renderList(); return;
    }
    const summary = chats.find(chat => chat.id === data.chatId);
    if (summary) {
      Object.assign(summary, { agents: data.agents, stage: data.stage, running: data.running, updatedAt: data.updatedAt });
      if (data.message && data.message.text !== undefined && (type === 'message:created' || active?.messages.at(-1)?.id === data.message.id || summary.latestMessageId === data.message.id)) {
        summary.latestMessage = data.message.text;
        summary.latestMessageAt = data.message.createdAt || summary.latestMessageAt;
        summary.latestMessageId = data.message.id;
      }
    }
    renderList();
    if (active?.id !== data.chatId) return;
    Object.assign(active, { stage: data.stage, agents: data.agents, running: data.running });
    renderState();
    if (!data.message) return;
    const container = $('#messages');
    const atBottom = container.scrollHeight - container.clientHeight - container.scrollTop < 90;
    const index = active.messages.findIndex(message => message.id === data.message.id);
    if (index === -1) {
      const previous = active.messages.at(-1);
      active.messages.push(data.message);
      appendMessage(data.message, previous);
    } else {
      Object.assign(active.messages[index], data.message);
      renderMessage(active.messages[index]);
    }
    if (atBottom) container.scrollTop = container.scrollHeight;
  });
}
const mentionNames = ['所有人', 'Antigravity', 'DSH', 'Codex'];
let mentionChoices = [];
let mentionIndex = 0;
let mentionRange = null;

function hasMention(text) {
  return /@(所有人|all|antigravity|dsh|codex)(?![a-z0-9_])/i.test(text);
}

function closeMentions() {
  $('#mention-menu').hidden = true;
  mentionRange = null;
}

function renderMentions() {
  $('#mention-menu').innerHTML = mentionChoices.map((name, index) => `<button type="button" role="option" aria-selected="${index === mentionIndex}" data-index="${index}">@${name}</button>`).join('');
  $('#mention-menu').hidden = !mentionChoices.length;
}

function updateMentions() {
  const input = $('#prompt');
  const match = input.value.slice(0, input.selectionStart).match(/(?:^|\s)@([^\s@]*)$/);
  if (!match) { closeMentions(); return; }
  mentionRange = { start: input.selectionStart - match[1].length - 1, end: input.selectionStart };
  const filter = match[1].toLowerCase();
  mentionChoices = mentionNames.filter(name => name.toLowerCase().startsWith(filter) || (name === '所有人' && 'all'.startsWith(filter)));
  mentionIndex = 0;
  renderMentions();
}

function insertMention(name) {
  const input = $('#prompt');
  const start = mentionRange?.start ?? input.selectionStart;
  const end = mentionRange?.end ?? input.selectionEnd;
  const space = start && !/\s/.test(input.value[start - 1]) ? ' ' : '';
  input.setRangeText(`${space}@${name} `, start, end, 'end');
  input.focus();
  closeMentions();
  renderState();
}

$('#mention-menu').addEventListener('mousedown', event => event.preventDefault());
$('#mention-menu').addEventListener('click', event => {
  const item = event.target.closest('[data-index]');
  if (item) insertMention(mentionChoices[Number(item.dataset.index)]);
});
$('#mention-toggle').addEventListener('click', () => {
  if (!$('#mention-menu').hidden) { closeMentions(); return; }
  $('#prompt').focus();
  updateMentions();
  if ($('#mention-menu').hidden) {
    mentionRange = { start: $('#prompt').selectionStart, end: $('#prompt').selectionEnd };
    mentionChoices = mentionNames;
    mentionIndex = 0;
    renderMentions();
  }
});
for (const selector of ['#members', '#agent-pills']) {
  $(selector).addEventListener('click', async event => {
    const quotaBtn = event.target.closest('[data-quota-agent]');
    if (quotaBtn) {
      quotaBtn.disabled = true;
      try {
        quota = await api(`/api/quota/${encodeURIComponent(quotaBtn.dataset.quotaAgent)}`, { cooled: quotaBtn.dataset.cooled === '1' });
        renderState();
      } catch (error) { showError(error); }
      finally { quotaBtn.disabled = false; }
      return;
    }
    const item = event.target.closest('[data-agent]');
    if (item) { closeMentions(); insertMention(names[item.dataset.agent]); }
  });
}
document.addEventListener('click', event => {
  if (!event.target.closest('#composer')) closeMentions();
});
refresh().catch(showError);
