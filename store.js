import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

const dataDir = new URL('./.data/', import.meta.url);
const dataFile = new URL('chats.json', dataDir);
export const events = new EventEmitter();
export const members = ['user', 'antigravity', 'dsh', 'codex'];
export const idleAgents = () => Object.fromEntries(members.map(name => [name, '待命']));
mkdirSync(dataDir, { recursive: true });
let chats;
try {
  chats = JSON.parse(readFileSync(dataFile, 'utf8'));
  if (!Array.isArray(chats)) throw new Error('群聊数据格式错误');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  chats = [];
}

function save() {
  const temporary = new URL('chats.json.tmp', dataDir);
  writeFileSync(temporary, JSON.stringify(chats, null, 2));
  renameSync(temporary, dataFile);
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
  save();
  events.emit('change', 'chat:created', { chat });
  return chat;
}

export function updateState(id, patch) {
  const chat = getChat(id);
  Object.assign(chat, patch, { updatedAt: new Date().toISOString() });
  save();
  events.emit('change', 'chat:state', { chatId: id, stage: chat.stage, running: chat.running, agents: chat.agents, updatedAt: chat.updatedAt });
  return chat;
}

export function putMessage(chatId, input) {
  const chat = getChat(chatId);
  const { stage, agents, ...fields } = input;
  let message = fields.id && chat.messages.find(item => item.id === fields.id);
  const updating = Boolean(message);
  if (message) Object.assign(message, fields, { updatedAt: new Date().toISOString() });
  else {
    message = { ...fields, id: fields.id || randomUUID(), createdAt: new Date().toISOString() };
    chat.messages.push(message);
  }
  if (stage !== undefined) chat.stage = stage;
  if (agents !== undefined) chat.agents = { ...chat.agents, ...agents };
  chat.updatedAt = new Date().toISOString();
  save();
  events.emit('change', updating ? 'message:updated' : 'message:created', { chatId, message, stage: chat.stage, agents: chat.agents, running: chat.running, updatedAt: chat.updatedAt });
  return message;
}

if (!chats.length) createChat('MultiAgent 协作群', '/Users/hanyangshen/Documents/MultiAgent');
for (const chat of chats) {
  chat.members = [...members];
  chat.agents = Object.fromEntries(members.map(name => [name, chat.agents?.[name] || '待命']));
  if (chat.running) {
    putMessage(chat.id, { sender: 'antigravity', text: '服务重启，任务已中断。', kind: 'error' });
    updateState(chat.id, { running: false, stage: 'error', agents: idleAgents() });
  }
}
