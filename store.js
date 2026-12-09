import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const dataDir = new URL('./.data/', import.meta.url);
const legacyFile = new URL('chats.json', dataDir);
const chatsDir = new URL('chats/', dataDir);
const blobsDir = new URL('blobs/', dataDir);
const tasksDir = new URL('tasks/', dataDir);
const quotaFile = new URL('quota.json', dataDir);
const projectCardsFile = new URL('project-cards.json', dataDir);
const agentConfigFile = new URL('agent-config.json', dataDir);
export const agyModelSuffix = /-(low|medium|high|xhigh)$/;
const logLimit = 100000;
const stepLimit = 200;
const saveDelayMs = 1000;
const fiveHoursMs = 5 * 60 * 60 * 1000;
export const events = new EventEmitter();
export const members = ['user', 'antigravity', 'dsh', 'codex'];
export const agentIds = ['antigravity', 'dsh', 'codex'];
export const workflowRoles = ['manager', 'developer', 'reviewer'];
export const quotaAgents = ['antigravity', 'dsh', 'codex'];
const agentSet = new Set(agentIds);
const roleSet = new Set(workflowRoles);
export const idleAgents = () => Object.fromEntries(members.map(name => [name, '待命']));

function invalidConfig(message) {
  return Object.assign(new Error(message), { status: 400 });
}

export function normalizeTeam(team) {
  if (team === undefined || team === null) return [...agentIds];
  if (!Array.isArray(team)) throw invalidConfig('参会成员无效');
  const list = [...new Set(team)];
  if (!list.length || list.some(agent => !agentSet.has(agent))) throw invalidConfig('参会成员无效');
  return list;
}

export function defaultWorkflow(team) {
  const list = Array.isArray(team) ? [...new Set(team)].filter(agent => agentSet.has(agent)) : [...agentIds];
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

export function normalizeWorkflow(team, workflow) {
  if (workflow === undefined || workflow === null) return defaultWorkflow(team);
  if (!Array.isArray(workflow) || !workflow.length) throw invalidConfig('工作流无效');
  return workflow.map(step => {
    if (!step || typeof step !== 'object') throw invalidConfig('工作流无效');
    const { agent, role } = step;
    if (!agentSet.has(agent) || !roleSet.has(role)) throw invalidConfig('工作流无效');
    if (!team.includes(agent)) throw invalidConfig('工作流成员不在参会名单中');
    return { agent, role };
  });
}

mkdirSync(chatsDir, { recursive: true });
mkdirSync(blobsDir, { recursive: true });
mkdirSync(tasksDir, { recursive: true });

const safeKey = id => (/^[a-zA-Z0-9_-]+$/.test(id) ? id : Buffer.from(id).toString('base64url'));
const blobFile = (id, ext) => new URL(`${safeKey(id)}.${ext}`, blobsDir);
const chatFile = id => new URL(`${safeKey(id)}.json`, chatsDir);
const taskFile = id => new URL(`${safeKey(id)}.json`, tasksDir);

function readBlobSync(id, ext) {
  try { return readFileSync(blobFile(id, ext), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function hydrateChat(chat) {
  chat.messages = Array.isArray(chat.messages) ? chat.messages.filter(item => item && typeof item === 'object') : [];
  for (const message of chat.messages) {
    if (message.hasLogs && message.logs === undefined) message.logs = readBlobSync(message.id, 'log') ?? '';
    if (message.hasDiff && message.diff === undefined) message.diff = readBlobSync(message.id, 'diff') ?? '';
    if (message.hasSteps && message.steps === undefined) message.steps = JSON.parse(readBlobSync(message.id, 'steps') ?? '[]');
    if (Array.isArray(message.steps)) message.steps = message.steps.slice(-stepLimit);
  }
  return chat;
}

function stripBlobs(chat) {
  return {
    ...chat,
    messages: chat.messages.map(({ logs, diff, steps, ...rest }) => ({
      ...rest,
      ...(logs !== undefined ? { hasLogs: true } : {}),
      ...(diff !== undefined ? { hasDiff: true } : {}),
      ...(steps !== undefined ? { hasSteps: true } : {})
    }))
  };
}

let chats = [];
const dirtyChats = new Set();
const dirtyBlobs = new Map();
let tasks = new Map();
const dirtyTasks = new Set();
let projectCards = {};
let cardsDirty = false;
let quotaDirty = false;
let saveTimer = null;
let flushChain = Promise.resolve();
const agyModel = process.env.AGY_MODEL || 'gemini-4-neon-high';
let agentConfig = {
  antigravity: { model: agyModel.replace(agyModelSuffix, ''), effort: agyModel.match(agyModelSuffix)?.[1] || 'high' },
  codex: { model: process.env.CODEX_MODEL || 'gpt-6.2-sol', effort: 'high' }
};
let configWrite = Promise.resolve();

try {
  agentConfig = { ...agentConfig, ...JSON.parse(readFileSync(agentConfigFile, 'utf8')) };
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const emptyQuota = () => Object.fromEntries(quotaAgents.map(name => [name, { cooldownUntil: 0, reason: '', events: [] }]));
let quota = emptyQuota();
try {
  const loaded = JSON.parse(readFileSync(quotaFile, 'utf8'));
  for (const name of quotaAgents) {
    if (loaded?.[name]) {
      quota[name] = {
        cooldownUntil: Number(loaded[name].cooldownUntil) || 0,
        reason: String(loaded[name].reason || ''),
        events: Array.isArray(loaded[name].events) ? loaded[name].events : []
      };
    }
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

try {
  const loaded = JSON.parse(readFileSync(projectCardsFile, 'utf8'));
  if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) projectCards = loaded;
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

for (const name of readdirSync(tasksDir).filter(name => name.endsWith('.json'))) {
  const task = JSON.parse(readFileSync(new URL(name, tasksDir), 'utf8'));
  if (!Array.isArray(task.supplements)) {
    task.supplements = [];
    dirtyTasks.add(task.id);
  }
  tasks.set(task.id, task);
  if (task.status === 'running') {
    task.status = 'paused';
    task.pausedStage = task.pausedStage || task.stage || 'intake';
    task.stage = task.pausedStage;
    dirtyTasks.add(task.id);
  }
}

function pruneQuota(now = Date.now()) {
  const cutoff = now - fiveHoursMs;
  for (const name of quotaAgents) {
    const entry = quota[name];
    if (entry.cooldownUntil && entry.cooldownUntil <= now) {
      entry.cooldownUntil = 0;
      entry.reason = '';
      quotaDirty = true;
    }
    const kept = entry.events.filter(item => item.at > cutoff);
    if (kept.length !== entry.events.length) {
      entry.events = kept;
      quotaDirty = true;
    }
  }
}

export function getQuotaSnapshot() {
  const now = Date.now();
  pruneQuota(now);
  return Object.fromEntries(quotaAgents.map(name => {
    const entry = quota[name];
    const known = entry.events.filter(item => Number.isFinite(item.tokens));
    const tokens5h = known.length ? known.reduce((sum, item) => sum + item.tokens, 0) : null;
    return [name, {
      cooled: entry.cooldownUntil > now,
      cooldownUntil: entry.cooldownUntil > now ? entry.cooldownUntil : 0,
      reason: entry.cooldownUntil > now ? entry.reason : '',
      calls5h: entry.events.length,
      tokens5h,
      unknownCalls5h: entry.events.length - known.length
    }];
  }));
}

export function isAgentAvailable(agent) {
  pruneQuota();
  return !(quota[agent]?.cooldownUntil > Date.now());
}

export function recordUsage(agent, tokens = null) {
  if (!quota[agent]) return;
  const now = Date.now();
  pruneQuota(now);
  quota[agent].events.push({ at: now, tokens: Number.isFinite(tokens) ? Math.max(0, tokens) : null });
  quotaDirty = true;
  scheduleSave();
  events.emit('change', 'quota:updated', { quota: getQuotaSnapshot() });
}

export function setCooldown(agent, minutes = 60, reason = '手动冷却') {
  if (!quota[agent]) return getQuotaSnapshot();
  const mins = Math.max(1, Math.min(720, Number(minutes) || 60));
  quota[agent].cooldownUntil = Date.now() + mins * 60000;
  quota[agent].reason = reason;
  quotaDirty = true;
  scheduleSave(true);
  const snapshot = getQuotaSnapshot();
  events.emit('change', 'quota:updated', { quota: snapshot });
  return snapshot;
}

export function clearCooldown(agent) {
  if (!quota[agent]) return getQuotaSnapshot();
  quota[agent].cooldownUntil = 0;
  quota[agent].reason = '';
  quotaDirty = true;
  scheduleSave(true);
  const snapshot = getQuotaSnapshot();
  events.emit('change', 'quota:updated', { quota: snapshot });
  return snapshot;
}

async function atomicWrite(target, content) {
  const temp = new URL(`${target.pathname.split('/').at(-1)}.${randomUUID()}.tmp`, target);
  await writeFile(temp, content);
  await rename(temp, target);
}

export function getAgentConfig() {
  return agentConfig;
}

export function saveAgentConfig(agent, value) {
  const write = configWrite.then(async () => {
    const config = { ...agentConfig, [agent]: value };
    await atomicWrite(agentConfigFile, JSON.stringify(config));
    agentConfig = config;
    events.emit('change', 'agent-config:updated', { config });
    return config;
  });
  configWrite = write.catch(() => {});
  return write;
}

export function flushStore() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  const batch = {
    chatIds: [...dirtyChats],
    blobs: [...dirtyBlobs.entries()],
    taskIds: [...dirtyTasks],
    quota: quotaDirty,
    cards: cardsDirty
  };
  if (!batch.chatIds.length && !batch.blobs.length && !batch.taskIds.length && !batch.quota && !batch.cards) return flushChain;
  dirtyChats.clear();
  dirtyBlobs.clear();
  dirtyTasks.clear();
  quotaDirty = false;
  cardsDirty = false;
  const previous = flushChain.catch(error => console.error('[store flush]', error));
  flushChain = previous.then(async () => {
    const writes = [
      ...batch.chatIds.map(id => [() => atomicWrite(chatFile(id), JSON.stringify(stripBlobs(getChat(id)))), () => dirtyChats.add(id)]),
      ...batch.taskIds.map(id => [() => atomicWrite(taskFile(id), JSON.stringify(tasks.get(id))), () => dirtyTasks.add(id)]),
      ...batch.blobs.map(([key, message]) => {
        const [id, ext] = key.split(':');
        return [() => atomicWrite(blobFile(id, ext), ext === 'steps' ? JSON.stringify(message.steps) : ext === 'log' ? message.logs : message.diff), () => {
          if (!dirtyBlobs.has(key)) dirtyBlobs.set(key, message);
        }];
      }),
      ...(batch.cards ? [[() => atomicWrite(projectCardsFile, JSON.stringify(projectCards)), () => { cardsDirty = true; }]] : []),
      ...(batch.quota ? [[() => atomicWrite(quotaFile, JSON.stringify(quota)), () => { quotaDirty = true; }]] : [])
    ];
    const results = await Promise.allSettled(writes.map(async ([write]) => write()));
    const errors = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') continue;
      writes[index][1]();
      errors.push(result.reason);
    }
    if (errors.length) throw new AggregateError(errors, '写入存储失败');
  });
  return flushChain;
}

function scheduleSave(immediate = false) {
  if (immediate) { void flushStore().catch(error => console.error('[store flush]', error)); return; }
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushStore().catch(error => console.error('[store flush]', error));
  }, saveDelayMs);
  saveTimer.unref();
}

const chatFiles = readdirSync(chatsDir).filter(name => name.endsWith('.json'));
if (chatFiles.length) {
  chats = chatFiles.map(name => hydrateChat(JSON.parse(readFileSync(new URL(name, chatsDir), 'utf8'))));
} else if (existsSync(legacyFile)) {
  const legacy = JSON.parse(readFileSync(legacyFile, 'utf8'));
  if (!Array.isArray(legacy)) throw new Error('群聊数据格式错误');
  chats = legacy.map(hydrateChat);
  for (const chat of chats) {
    dirtyChats.add(chat.id);
    for (const message of chat.messages) {
      if (message.logs !== undefined) dirtyBlobs.set(`${message.id}:log`, message);
      if (message.diff !== undefined) dirtyBlobs.set(`${message.id}:diff`, message);
      if (message.steps !== undefined) dirtyBlobs.set(`${message.id}:steps`, message);
    }
  }
  await flushStore();
  unlinkSync(legacyFile);
}

export function getChat(id) {
  return chats.find(chat => chat.id === id);
}

export function createTask(fields) {
  const now = new Date().toISOString();
  const task = {
    id: fields.id || `task-${randomUUID()}`,
    kind: 'pipeline',
    status: 'running',
    stage: 'intake',
    version: 1,
    workflow: [],
    baseline: null,
    currentTree: null,
    lastReviewedTree: null,
    targetFiles: [],
    suspendedReason: null,
    allowedScope: [],
    acceptanceCriteria: [],
    decisions: [],
    supplements: [],
    currentDiff: '',
    changedFiles: [],
    testEvidence: [],
    openItems: [],
    questions: [],
    review: null,
    usage: {},
    sessions: {},
    pausedStage: null,
    ...fields,
    createdAt: now,
    updatedAt: now
  };
  tasks.set(task.id, task);
  dirtyTasks.add(task.id);
  scheduleSave(true);
  return task;
}

export function getTask(id) {
  return tasks.get(id);
}

export function listTasks() {
  return [...tasks.values()];
}

export function updateTask(id, patch) {
  const task = tasks.get(id);
  Object.assign(task, patch, { updatedAt: new Date().toISOString() });
  dirtyTasks.add(id);
  scheduleSave();
  return task;
}

export function listChatTasks(chatId) {
  return [...tasks.values()].filter(task => task.chatId === chatId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getProjectCard(projectDir) {
  return projectCards[projectDir] || null;
}

export function saveProjectCard(projectDir, card) {
  projectCards[projectDir] = { ...card, projectDir, updatedAt: new Date().toISOString() };
  cardsDirty = true;
  scheduleSave(true);
  return projectCards[projectDir];
}

export function summaries() {
  return chats.map(({ messages, ...chat }) => ({
    ...chat,
    latestMessageId: messages.at(-1)?.id || null,
    latestMessage: messages.at(-1)?.text || '',
    latestMessageAt: messages.at(-1)?.createdAt || chat.createdAt
  })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function createChat(title, projectDir, options = {}) {
  const team = normalizeTeam(options.team);
  const workflow = normalizeWorkflow(team, options.workflow);
  const now = new Date().toISOString();
  const chat = { id: randomUUID(), title, projectDir, team, workflow, members: [...members], agents: idleAgents(), stage: 'idle', running: false, currentAgent: null, messages: [], createdAt: now, updatedAt: now };
  chats.push(chat);
  dirtyChats.add(chat.id);
  scheduleSave(true);
  events.emit('change', 'chat:created', { chat });
  return chat;
}

export function updateChatConfig(id, { title, team, workflow } = {}) {
  const chat = getChat(id);
  const nextTeam = team === undefined ? chat.team : normalizeTeam(team);
  const nextWorkflow = workflow !== undefined
    ? normalizeWorkflow(nextTeam, workflow)
    : team === undefined ? chat.workflow : defaultWorkflow(nextTeam);
  if (title !== undefined) chat.title = title;
  chat.team = nextTeam;
  chat.workflow = nextWorkflow;
  chat.updatedAt = new Date().toISOString();
  dirtyChats.add(id);
  scheduleSave(true);
  events.emit('change', 'chat:state', { chatId: id, title: chat.title, team: chat.team, workflow: chat.workflow, stage: chat.stage, running: chat.running, currentAgent: chat.currentAgent, agents: chat.agents, updatedAt: chat.updatedAt });
  return chat;
}

export function updateState(id, patch) {
  const chat = getChat(id);
  Object.assign(chat, patch, patch.running === false ? { currentAgent: null } : {}, { updatedAt: new Date().toISOString() });
  dirtyChats.add(id);
  scheduleSave(patch.running === false);
  events.emit('change', 'chat:state', { chatId: id, title: chat.title, team: chat.team, workflow: chat.workflow, stage: chat.stage, running: chat.running, currentAgent: chat.currentAgent, agents: chat.agents, updatedAt: chat.updatedAt });
  return chat;
}

export function putMessage(chatId, input) {
  const chat = getChat(chatId);
  const { stage, agents, ...fields } = input;
  if (Array.isArray(fields.steps)) fields.steps = fields.steps.slice(-stepLimit);
  let message = fields.id && chat.messages.find(item => item.id === fields.id);
  const updating = Boolean(message);
  const now = new Date().toISOString();
  if (message) Object.assign(message, fields, { updatedAt: now });
  else {
    message = { ...fields, id: fields.id || randomUUID(), createdAt: now };
    chat.messages.push(message);
  }
  if (fields.logs !== undefined) dirtyBlobs.set(`${message.id}:log`, message);
  if (fields.diff !== undefined) dirtyBlobs.set(`${message.id}:diff`, message);
  if (fields.steps !== undefined) dirtyBlobs.set(`${message.id}:steps`, message);
  const onlyLogs = updating && Object.keys(fields).every(key => key === 'id' || key === 'logs') && stage === undefined && agents === undefined;
  if (!onlyLogs) dirtyChats.add(chatId);
  if (stage !== undefined) chat.stage = stage;
  if (agents !== undefined) chat.agents = { ...chat.agents, ...agents };
  chat.updatedAt = now;
  scheduleSave();
  const payloadMessage = updating ? { id: message.id, updatedAt: now, ...fields } : message;
  events.emit('change', updating ? 'message:updated' : 'message:created', { chatId, message: payloadMessage, stage: chat.stage, agents: chat.agents, running: chat.running, updatedAt: chat.updatedAt });
  return message;
}

export function appendMessageLog(chatId, messageId, chunk) {
  if (!chunk) return;
  const chat = getChat(chatId);
  const message = chat.messages.find(item => item.id === messageId);
  if (!message) return;
  if (message.logs === undefined) dirtyChats.add(chatId);
  message.logs = ((message.logs || '') + chunk).slice(-logLimit);
  message.updatedAt = new Date().toISOString();
  dirtyBlobs.set(`${message.id}:log`, message);
  scheduleSave();
  events.emit('change', 'message:log-append', { chatId, messageId, chunk });
}

export function upsertMessageStep(chatId, messageId, step) {
  const message = getChat(chatId)?.messages.find(item => item.id === messageId);
  if (!message) return;
  if (!message.hasSteps && message.steps === undefined) dirtyChats.add(chatId);
  message.steps ??= [];
  const index = message.steps.findIndex(item => item.id === step.id);
  if (index === -1) {
    message.steps.push(step);
    if (message.steps.length > stepLimit) message.steps.shift();
  } else {
    message.steps[index] = { ...message.steps[index], ...step };
  }
  dirtyBlobs.set(`${message.id}:steps`, message);
  scheduleSave();
  events.emit('change', 'message:step', { chatId, messageId, step });
}

if (!chats.length) createChat('MultiAgent 协作群', fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, ''));
for (const chat of chats) {
  chat.members = [...members];
  chat.currentAgent = null;
  chat.agents = Object.fromEntries(members.map(name => [name, chat.agents?.[name] || '待命']));
  let team;
  try { team = normalizeTeam(chat.team); }
  catch { team = [...agentIds]; }
  let workflow;
  try { workflow = normalizeWorkflow(team, chat.workflow); }
  catch { workflow = defaultWorkflow(team); }
  if (JSON.stringify(chat.team) !== JSON.stringify(team) || JSON.stringify(chat.workflow) !== JSON.stringify(workflow)) dirtyChats.add(chat.id);
  chat.team = team;
  chat.workflow = workflow;
  if (chat.running) {
    putMessage(chat.id, { sender: 'antigravity', text: '服务重启，任务已中断。', kind: 'error' });
    updateState(chat.id, { running: false, stage: 'error', agents: idleAgents() });
  }
}
if (dirtyChats.size || dirtyTasks.size) scheduleSave();
