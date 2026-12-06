import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const dataDir = new URL('./.data/', import.meta.url);
const legacyFile = new URL('chats.json', dataDir);
const chatsDir = new URL('chats/', dataDir);
const blobsDir = new URL('blobs/', dataDir);
const quotaFile = new URL('quota.json', dataDir);
const logLimit = 100000;
const saveDelayMs = 1000;
const fiveHoursMs = 5 * 60 * 60 * 1000;
export const events = new EventEmitter();
export const members = ['user', 'antigravity', 'dsh', 'codex'];
export const quotaAgents = ['antigravity', 'dsh', 'codex'];
export const idleAgents = () => Object.fromEntries(members.map(name => [name, '待命']));
mkdirSync(chatsDir, { recursive: true });
mkdirSync(blobsDir, { recursive: true });

const safeKey = id => (/^[a-zA-Z0-9_-]+$/.test(id) ? id : Buffer.from(id).toString('base64url'));
const blobFile = (id, ext) => new URL(`${safeKey(id)}.${ext}`, blobsDir);
const chatFile = id => new URL(`${safeKey(id)}.json`, chatsDir);

function readBlobSync(id, ext) {
  try { return readFileSync(blobFile(id, ext), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function hydrateChat(chat) {
  for (const message of chat.messages) {
    if (message.hasLogs && message.logs === undefined) message.logs = readBlobSync(message.id, 'log') ?? '';
    if (message.hasDiff && message.diff === undefined) message.diff = readBlobSync(message.id, 'diff') ?? '';
  }
  return chat;
}

function stripBlobs(chat) {
  return {
    ...chat,
    messages: chat.messages.map(({ logs, diff, ...rest }) => ({
      ...rest,
      ...(logs !== undefined ? { hasLogs: true } : {}),
      ...(diff !== undefined ? { hasDiff: true } : {})
    }))
  };
}

let chats = [];
const dirtyChats = new Set();
const dirtyBlobs = new Map();
let quotaDirty = false;
let saveTimer = null;
let flushChain = Promise.resolve();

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
    const tokens5h = entry.events.reduce((sum, item) => sum + (item.tokens || 0), 0);
    return [name, {
      cooled: entry.cooldownUntil > now,
      cooldownUntil: entry.cooldownUntil > now ? entry.cooldownUntil : 0,
      reason: entry.cooldownUntil > now ? entry.reason : '',
      calls5h: entry.events.length,
      tokens5h
    }];
  }));
}

export function isAgentAvailable(agent) {
  pruneQuota();
  return !(quota[agent]?.cooldownUntil > Date.now());
}

export function leastUsedAvailable(candidates) {
  const snap = getQuotaSnapshot();
  return candidates
    .filter(agent => !snap[agent]?.cooled)
    .sort((a, b) => (snap[a].tokens5h - snap[b].tokens5h) || (snap[a].calls5h - snap[b].calls5h));
}

export function recordUsage(agent, tokens = 0) {
  if (!quota[agent]) return;
  const now = Date.now();
  pruneQuota(now);
  quota[agent].events.push({ at: now, tokens: Math.max(0, Number(tokens) || 0) });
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

export function flushStore() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  const chatIds = [...dirtyChats];
  const blobs = [...dirtyBlobs.entries()];
  const writeQuota = quotaDirty;
  dirtyChats.clear();
  dirtyBlobs.clear();
  quotaDirty = false;
  if (!chatIds.length && !blobs.length && !writeQuota) return flushChain;
  flushChain = flushChain.then(async () => {
    await mkdir(chatsDir, { recursive: true });
    await mkdir(blobsDir, { recursive: true });
    await Promise.all([
      ...chatIds.map(id => {
        const chat = getChat(id);
        return chat ? atomicWrite(chatFile(id), JSON.stringify(stripBlobs(chat))) : undefined;
      }),
      ...blobs.map(([key, value]) => {
        const [id, ext] = key.split(':');
        return atomicWrite(blobFile(id, ext), value);
      }),
      ...(writeQuota ? [atomicWrite(quotaFile, JSON.stringify(quota))] : [])
    ]);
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
  chats = legacy;
  for (const chat of chats) {
    dirtyChats.add(chat.id);
    for (const message of chat.messages) {
      if (message.logs !== undefined) dirtyBlobs.set(`${message.id}:log`, message.logs);
      if (message.diff !== undefined) dirtyBlobs.set(`${message.id}:diff`, message.diff);
    }
  }
  await flushStore();
  unlinkSync(legacyFile);
}

export function getChat(id) {
  return chats.find(chat => chat.id === id);
}

export function summaries() {
  return chats.map(({ messages, ...chat }) => ({
    ...chat,
    latestMessageId: messages.at(-1)?.id || null,
    latestMessage: messages.at(-1)?.text || '',
    latestMessageAt: messages.at(-1)?.createdAt || chat.createdAt
  })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function createChat(title, projectDir) {
  const now = new Date().toISOString();
  const chat = { id: randomUUID(), title, projectDir, members: [...members], agents: idleAgents(), stage: 'idle', running: false, messages: [], createdAt: now, updatedAt: now };
  chats.push(chat);
  dirtyChats.add(chat.id);
  scheduleSave(true);
  events.emit('change', 'chat:created', { chat });
  return chat;
}

export function updateState(id, patch) {
  const chat = getChat(id);
  Object.assign(chat, patch, { updatedAt: new Date().toISOString() });
  dirtyChats.add(id);
  scheduleSave(patch.running === false);
  events.emit('change', 'chat:state', { chatId: id, stage: chat.stage, running: chat.running, agents: chat.agents, updatedAt: chat.updatedAt });
  return chat;
}

export function putMessage(chatId, input) {
  const chat = getChat(chatId);
  const { stage, agents, ...fields } = input;
  let message = fields.id && chat.messages.find(item => item.id === fields.id);
  const updating = Boolean(message);
  const now = new Date().toISOString();
  if (message) Object.assign(message, fields, { updatedAt: now });
  else {
    message = { ...fields, id: fields.id || randomUUID(), createdAt: now };
    chat.messages.push(message);
  }
  if (fields.logs !== undefined) dirtyBlobs.set(`${message.id}:log`, message.logs);
  if (fields.diff !== undefined) dirtyBlobs.set(`${message.id}:diff`, message.diff);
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
  dirtyBlobs.set(`${message.id}:log`, message.logs);
  scheduleSave();
  events.emit('change', 'message:log-append', { chatId, messageId, chunk });
}

if (!chats.length) createChat('MultiAgent 协作群', fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, ''));
for (const chat of chats) {
  chat.members = [...members];
  chat.agents = Object.fromEntries(members.map(name => [name, chat.agents?.[name] || '待命']));
  if (chat.running) {
    putMessage(chat.id, { sender: 'antigravity', text: '服务重启，任务已中断。', kind: 'error' });
    updateState(chat.id, { running: false, stage: 'error', agents: idleAgents() });
  }
}
