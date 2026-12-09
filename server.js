import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { clearCooldown, createChat, events, flushStore, getAgentConfig, getChat, getQuotaSnapshot, getTask, listChatTasks, members, putMessage, quotaAgents, saveAgentConfig, setCooldown, summaries, updateChatConfig } from './store.js';
import { getActiveMessageId, getAgentOptions, getLiveUsage, getProjectCardState, parseMentionIntent, queryMentions, saveProjectCardState, sendSupplement, startDirectRun, startRun, stopAll, stopRun, triageRequest } from './pipeline.js';

const execFileAsync = promisify(execFile);
const publicDir = resolve(fileURLToPath(new URL('./public/', import.meta.url)));
const port = Number(process.env.PORT || 4310);
const clients = new Set();
const stages = ['idle', 'dispatch', 'coding', 'review', 'rework', 'needs_input', 'paused', 'done', 'rejected', 'stopped', 'error'];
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

function optionalText(value, label, max = 20000) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) throw invalid(`${label}无效`);
  return value.trim();
}

function textList(value, label) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 200 || value.some(item => typeof item !== 'string' || item.length > 1024)) throw invalid(`${label}无效`);
  return value.map(item => item.trim()).filter(Boolean);
}

async function projectDirField(value, label = '项目目录') {
  const dir = textField(value, label, 4096);
  if (!isAbsolute(dir)) throw invalid(`${label}须为绝对路径`);
  let info;
  try { info = await stat(dir); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw invalid(`${label}不存在`); throw error; }
  if (!info.isDirectory()) throw invalid(`${label}无效`);
  return resolve(dir);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const host = req.headers.host || '';
  const hostMatch = host.match(/^(127\.0\.0\.1|localhost):(\d+)$/);
  if (!hostMatch || Number(hostMatch[2]) !== port) throw invalid('Host 无效', 403);
  if (req.method === 'POST') {
    if (req.headers['sec-fetch-site'] === 'cross-site') throw invalid('来源无效', 403);
    if (req.headers.origin && req.headers.origin !== `http://${host}`) throw invalid('来源无效', 403);
  }
  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/api/agent-config') {
    if (req.method !== 'GET') throw invalid('方法不支持', 405);
    const options = await getAgentOptions();
    return reply(res, 200, { config: getAgentConfig(), options });
  }
  const configMatch = url.pathname.match(/^\/api\/agent-config\/([^/]+)$/);
  if (configMatch) {
    if (req.method !== 'POST') throw invalid('方法不支持', 405);
    const agent = configMatch[1];
    if (!['antigravity', 'codex'].includes(agent)) throw invalid('成员无效', 404);
    const { model, effort } = await body(req);
    const options = await getAgentOptions();
    if (!options[agent].find(item => item.id === model)?.levels.includes(effort)) throw invalid('模型或思考等级无效');
    return reply(res, 200, { config: await saveAgentConfig(agent, { model, effort }) });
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
  if (url.pathname === '/api/usage') {
    if (req.method !== 'GET') throw invalid('方法不支持', 405);
    return reply(res, 200, await getLiveUsage(url.searchParams.get('refresh') === '1'));
  }
  if (url.pathname === '/api/projects/list') {
    if (req.method !== 'GET') throw invalid('方法不支持', 405);
    const defaultParentDir = join(homedir(), 'Documents');
    const recent = [];
    for (const chat of summaries()) {
      if (chat.projectDir && !recent.includes(chat.projectDir)) recent.push(chat.projectDir);
      if (recent.length >= 12) break;
    }
    const directories = [];
    try {
      const entries = await readdir(defaultParentDir, { withFileTypes: true });
      const listed = await Promise.allSettled(entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(async entry => {
        const path = join(defaultParentDir, entry.name);
        return { name: entry.name, path, mtime: (await stat(path)).mtimeMs };
      }));
      directories.push(...listed.filter(item => item.status === 'fulfilled').map(item => item.value)
        .sort((a, b) => b.mtime - a.mtime).slice(0, 30).map(({ name, path }) => ({ name, path })));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return reply(res, 200, { defaultParentDir, recent, directories });
  }
  if (url.pathname === '/api/projects/pick') {
    if (req.method !== 'POST') throw invalid('方法不支持', 405);
    let stdout;
    try {
      ({ stdout } = await execFileAsync('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择项目目录")'], { timeout: 120000 }));
    } catch (error) {
      if (/User canceled|-128/.test(error.message)) return reply(res, 200, { cancelled: true });
      throw error;
    }
    const projectDir = resolve(stdout.trim());
    return reply(res, 200, { cancelled: false, projectDir, name: basename(projectDir) });
  }
  if (url.pathname === '/api/projects/create') {
    if (req.method !== 'POST') throw invalid('方法不支持', 405);
    const data = await body(req);
    const name = textField(data.name, '项目名称', 80);
    if (name === '.' || name.includes('\0') || name.includes('/') || name.includes('\\') || name.includes('..')) throw invalid('项目名称无效');
    const parentDir = await realpath(await projectDirField(data.parentDir, '存放目录'));
    const projectDir = join(parentDir, name);
    try {
      await mkdir(projectDir);
    } catch (error) {
      if (error.code === 'EEXIST') throw invalid('项目已存在', 409);
      throw error;
    }
    if (data.initGit !== undefined && typeof data.initGit !== 'boolean') throw invalid('initGit 无效');
    if (data.initGit !== false) {
      try {
        await execFileAsync('git', ['init'], { cwd: projectDir });
      } catch (error) {
        await rm(projectDir, { recursive: true, force: true });
        throw error;
      }
    }
    return reply(res, 201, { projectDir, name });
  }
  if (url.pathname === '/api/project-card') {
    if (req.method === 'GET') {
      const projectDir = await projectDirField(url.searchParams.get('projectDir'));
      return reply(res, 200, await getProjectCardState(projectDir));
    }
    if (req.method === 'POST') {
      const data = await body(req);
      const projectDir = await projectDirField(data.projectDir);
      return reply(res, 200, await saveProjectCardState(projectDir, {
        name: optionalText(data.name, '项目卡名称', 100),
        summary: optionalText(data.summary, '项目卡概述', 4000),
        keyFiles: textList(data.keyFiles, '关键文件'),
        commands: textList(data.commands, '常用命令'),
        notes: optionalText(data.notes, '项目卡备注', 4000)
      }));
    }
    throw invalid('方法不支持', 405);
  }
  const taskMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if (taskMatch) {
    if (req.method !== 'GET') throw invalid('方法不支持', 405);
    const task = getTask(taskMatch[1]);
    if (!task) throw invalid('任务不存在', 404);
    return reply(res, 200, task);
  }
  const chatTasksMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/tasks$/);
  if (chatTasksMatch) {
    if (req.method !== 'GET') throw invalid('方法不支持', 405);
    if (!getChat(chatTasksMatch[1])) throw invalid('群聊不存在', 404);
    return reply(res, 200, listChatTasks(chatTasksMatch[1]));
  }
  if (url.pathname === '/api/chats') {
    if (req.method === 'GET') return reply(res, 200, summaries());
    if (req.method === 'POST') {
      const data = await body(req);
      const title = textField(data.title, '群名称', 100);
      const projectDir = await projectDirField(data.projectDir);
      return reply(res, 201, createChat(title, projectDir, { team: data.team, workflow: data.workflow }));
    }
    throw invalid('方法不支持', 405);
  }
  const match = url.pathname.match(/^\/api\/chats\/([^/]+)(?:\/(run|stop|messages|config|supplement))?$/);
  if (match) {
    const [, id, action] = match;
    const chat = getChat(id);
    if (!chat) throw invalid('群聊不存在', 404);
    if (!action && req.method === 'GET') return reply(res, 200, chat);
    if (req.method !== 'POST' || !action) throw invalid('方法不支持', 405);
    if (action === 'stop') return reply(res, 200, await stopRun(id));
    if (action === 'config') {
      const data = await body(req);
      if (chat.running) throw invalid('任务运行中，无法调整配置', 409);
      const title = optionalText(data.title, '项目名称', 100);
      return reply(res, 200, updateChatConfig(id, {
        ...(title ? { title } : {}),
        ...(data.team === undefined ? {} : { team: data.team }),
        ...(data.workflow === undefined ? {} : { workflow: data.workflow })
      }));
    }
    if (action === 'supplement') {
      if (!chat.running) throw invalid('任务未运行', 409);
      const data = await body(req);
      const text = textField(data.prompt ?? data.text, '补充指令');
      const taskId = data.taskId === undefined ? null : textField(data.taskId, '任务 ID', 200);
      const result = await sendSupplement(id, text, taskId);
      if (!result) throw invalid('任务未运行', 409);
      return reply(res, 202, result);
    }
    if (action === 'run') {
      const data = await body(req);
      const prompt = textField(data.prompt, '消息');
      const requestedTaskId = data.taskId === undefined ? null : textField(data.taskId, '任务 ID', 200);
      if (data.collab !== undefined && typeof data.collab !== 'boolean') throw invalid('collab 无效');
      const intent = parseMentionIntent(prompt);
      const respondSupplement = async () => {
        const result = await sendSupplement(id, prompt, requestedTaskId);
        if (!result) throw invalid('任务未运行或任务 ID 不匹配', 409);
        return reply(res, 202, result);
      };
      if (intent.mode === 'status') {
        void queryMentions(id, prompt, intent.targets).catch(error => console.error(`[mentions ${id}]`, error));
        return reply(res, 202, { chatId: id, mode: 'mention', targets: intent.targets, running: chat.running });
      }
      if (chat.running) return respondSupplement();

      const pendingInput = listChatTasks(id).find(task => task.kind !== 'direct' && task.status === 'needs_input');
      const resumeId = requestedTaskId || (intent.mode === 'direct' ? null : pendingInput?.id);
      const route = intent.mode === 'direct' && !requestedTaskId ? intent
        : resumeId ? { mode: 'pipeline' } : triageRequest(chat, prompt, { collab: data.collab });
      const goal = intent.body || prompt;
      if (route.mode === 'direct') {
        const started = await startDirectRun(id, route.agent, prompt, goal);
        if (started) return reply(res, 202, { chatId: id, mode: 'direct', agent: route.agent, running: true, taskId: started.id || null });
      } else {
        const task = await startRun(id, prompt, goal, resumeId);
        if (task) return reply(res, 202, { chatId: id, mode: 'pipeline', running: chat.running, taskId: task.id });
      }
      if (chat.running) return respondSupplement();
      throw invalid('当前群正在运行', 409);
    }
    const data = await body(req);
    if (chat.running && typeof data.id === 'string' && getActiveMessageId(id) === data.id) throw invalid('执行中的消息不可覆盖', 409);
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
    if (!res.headersSent && !res.destroyed) reply(res, error.status || 500, { error: error.message, ...(error.taskId ? { taskId: error.taskId } : {}) });
    else res.destroy(error);
  });
});
server.listen(port, '127.0.0.1', () => {
  console.log(`MultiAgent http://127.0.0.1:${server.address().port}`);
  void getLiveUsage().catch(() => {});
});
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
