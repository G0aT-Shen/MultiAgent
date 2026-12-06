import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isAbsolute, resolve, sep, extname } from 'node:path';
import { clearCooldown, createChat, events, flushStore, getChat, getQuotaSnapshot, members, putMessage, quotaAgents, setCooldown, summaries } from './store.js';
import { parseMentionIntent, queryMentions, startDirectRun, startRun, stopAll, stopRun } from './pipeline.js';

const publicDir = resolve(fileURLToPath(new URL('./public/', import.meta.url)));
const clients = new Set();
const stages = ['idle', 'dispatch', 'coding', 'review', 'done', 'rejected', 'stopped', 'error'];
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function invalid(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw invalid('请求过大', 413);
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw invalid('JSON 格式错误'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid('请求格式错误');
  return data;
}

function textField(value, label, max = 20000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid(`${label}无效`);
  return value.trim();
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) throw invalid('来源无效', 403);
  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/api/quota') {
    if (req.method === 'GET') return reply(res, 200, getQuotaSnapshot());
    throw invalid('方法不支持', 405);
  }
  const quotaMatch = url.pathname.match(/^\/api\/quota\/([^/]+)$/);
  if (quotaMatch) {
    if (req.method !== 'POST') throw invalid('方法不支持', 405);
    const agent = quotaMatch[1];
    if (!quotaAgents.includes(agent)) throw invalid('成员无效', 404);
    const data = await body(req);
    if (typeof data.cooled !== 'boolean') throw invalid('cooled 无效');
    const result = data.cooled ? setCooldown(agent, data.minutes ?? 60, '手动冷却') : clearCooldown(agent);
    return reply(res, 200, result);
  }
  if (url.pathname === '/api/chats') {
    if (req.method === 'GET') return reply(res, 200, summaries());
    if (req.method === 'POST') {
      const data = await body(req);
      const title = textField(data.title, '群名称', 100);
      const projectDir = textField(data.projectDir, '项目目录', 4096);
      if (!isAbsolute(projectDir)) throw invalid('项目目录须为绝对路径');
      let info;
      try { info = await stat(projectDir); }
      catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw invalid('项目目录不存在'); throw error; }
      if (!info.isDirectory()) throw invalid('项目目录无效');
      return reply(res, 201, createChat(title, resolve(projectDir)));
    }
    throw invalid('方法不支持', 405);
  }
  const match = url.pathname.match(/^\/api\/chats\/([^/]+)(?:\/(run|stop|messages))?$/);
  if (match) {
    const [, id, action] = match;
    const chat = getChat(id);
    if (!chat) throw invalid('群聊不存在', 404);
    if (!action && req.method === 'GET') return reply(res, 200, chat);
    if (req.method !== 'POST' || !action) throw invalid('方法不支持', 405);
    if (action === 'stop') return reply(res, 200, await stopRun(id));
    if (action === 'run') {
      const data = await body(req);
      const prompt = textField(data.prompt, '消息');
      const intent = parseMentionIntent(prompt);
      if (intent.mode === 'status') {
        void queryMentions(id, prompt, intent.targets).catch(error => console.error(`[mentions ${id}]`, error));
        return reply(res, 202, { chatId: id, mode: 'mention', targets: intent.targets, running: chat.running });
      }
      if (intent.mode === 'direct') {
        if (!startDirectRun(id, intent.agent, prompt, intent.body)) throw invalid('当前群正在运行', 409);
        return reply(res, 202, { chatId: id, mode: 'direct', agent: intent.agent, running: true });
      }
      if (!startRun(id, prompt, intent.body || prompt)) throw invalid('当前群正在运行', 409);
      return reply(res, 202, { chatId: id, mode: 'pipeline', running: true });
    }
    const data = await body(req);
    const existing = typeof data.id === 'string' && chat.messages.find(item => item.id === data.id);
    if ((!existing || data.sender !== undefined) && !members.includes(data.sender)) throw invalid('sender 无效');
    if ((!existing || data.text !== undefined) && typeof data.text !== 'string') throw invalid('text 无效');
    if (data.id !== undefined) textField(data.id, '消息 ID', 200);
    const input = {};
    if (data.sender !== undefined) input.sender = data.sender;
    if (data.text !== undefined) input.text = data.text;
    for (const key of ['id', 'kind', 'logs', 'diff', 'verdict', 'stage']) {
      if (data[key] !== undefined) {
        if (typeof data[key] !== 'string') throw invalid(`${key} 无效`);
        input[key] = data[key];
      }
    }
    if (input.stage && !stages.includes(input.stage)) throw invalid('stage 无效');
    if (input.verdict && !['PASS', 'FAIL'].includes(input.verdict)) throw invalid('verdict 无效');
    if (data.agents !== undefined) {
      if (!data.agents || typeof data.agents !== 'object' || Array.isArray(data.agents)) throw invalid('agents 无效');
      input.agents = {};
      for (const [name, state] of Object.entries(data.agents)) {
        if (!members.includes(name) || typeof state !== 'string' || !state.trim() || state.length > 30) throw invalid('成员状态无效');
        input.agents[name] = state;
      }
    }
    return reply(res, existing ? 200 : 201, putMessage(id, input));
  }
  if (url.pathname.startsWith('/api/')) throw invalid('接口不存在', 404);
  if (!['GET', 'HEAD'].includes(req.method)) throw invalid('方法不支持', 405);
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { throw invalid('路径无效'); }
  const file = resolve(publicDir, pathname === '/' ? 'index.html' : `.${pathname}`);
  if (!file.startsWith(publicDir + sep)) throw invalid('路径无效', 403);
  let content;
  try { content = await readFile(file); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'EISDIR' || error.code === 'ENOTDIR') throw invalid('文件不存在', 404); throw error; }
  res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
  res.end(req.method === 'HEAD' ? undefined : content);
}

events.on('change', (type, data) => {
  const event = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) client.write(event);
});
const heartbeat = setInterval(() => { for (const client of clients) client.write(': heartbeat\n\n'); }, 15000);
heartbeat.unref();
const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    if (!error.status) console.error(error);
    if (!res.headersSent && !res.destroyed) reply(res, error.status || 500, { error: error.message });
    else res.destroy(error);
  });
});
server.listen(Number(process.env.PORT || 4310), '127.0.0.1', () => console.log(`MultiAgent http://127.0.0.1:${server.address().port}`));
async function shutdown() {
  server.close();
  await stopAll();
  await flushStore();
  clearInterval(heartbeat);
  for (const client of clients) client.end();
  server.closeIdleConnections();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
