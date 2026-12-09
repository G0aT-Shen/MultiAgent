import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  agyModelSuffix, appendMessageLog, createTask, defaultWorkflow, events, flushStore, getAgentConfig, getChat, getProjectCard, getQuotaSnapshot,
  getTask, idleAgents, isAgentAvailable, listChatTasks, listTasks, putMessage, recordUsage, saveProjectCard, setCooldown, updateState, updateTask, upsertMessageStep
} from './store.js';

const bridgeDir = process.env.DSH_BRIDGE_DIR || '/Users/hanyangshen/杂活/dsh-codex-bridge';
const bridgeModule = name => import(pathToFileURL(join(bridgeDir, name)).href);
const { execute: bridgeExec } = await bridgeModule('cli.mjs');
const { DEFAULT_ROOT: bridgeRoot, healthIsAlive, inboxDir, isTerminal, jobDir: bridgeJobDir, readProgress, readStatus } = await bridgeModule('protocol.js');
const { listCodexRequests, readJobEvents } = await bridgeModule('shared.mjs');

const codex = process.env.CODEX_BIN || '/Users/hanyangshen/Desktop/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const agy = process.env.AGY_BIN || '/Applications/Gemini.app/Contents/Helpers/agy';
const codexBaseConfig = [
  '-c', 'mcp_servers.node_repl.enabled=false',
  '-c', 'notify=[]',
  '-c', 'approval_policy="never"',
  '-c', 'plugins."browser@openai-bundled".enabled=false',
  '-c', 'plugins."unified-computer-use@openai-bundled".enabled=false',
  '-c', 'plugins."computer-use@openai-bundled".enabled=false',
  '-c', 'plugins."visualize@openai-bundled".enabled=false',
  '-c', 'plugins."documents@openai-primary-runtime".enabled=false',
  '-c', 'plugins."pdf@openai-primary-runtime".enabled=false',
  '-c', 'plugins."spreadsheets@openai-primary-runtime".enabled=false',
  '-c', 'plugins."presentations@openai-primary-runtime".enabled=false',
  '-c', 'plugins."template-creator@openai-primary-runtime".enabled=false'
];
const runs = new Map();
const worktreeWriteLocks = new Map();
const projectCardWrites = new Map();
const diffLimit = 60 * 1024;
const acceptanceDiffLimit = 50 * 1024 * 1024;
const stopTimeoutMs = 20000;
const maxDirectTurns = 6;
const maxReworkRounds = 2;
const handoffInlineLimit = 24 * 1024;
const bridgeNoteLimit = 8000;
const diffExcludes = [':(exclude)package-lock.json', ':(exclude)yarn.lock', ':(exclude)pnpm-lock.yaml', ':(exclude)*.min.js', ':(exclude)*.min.css', ':(exclude)*.map'];
const noiseFiles = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|.*\.min\.(?:js|css)|.*\.map)$/;
const resumableDshStates = new Set(['completed', 'step_limit', 'timeout', 'failed', 'interrupted', 'needs_input', 'blocked']);
const quotaErrorPattern = /usage_limit_reached|rate_limit_exceeded|rate[- ]?limit|quota exceeded|resource_exhausted|too many requests|5[- ]?hour|try again in \d+|limit reached|\b429\b/i;
const qaVerbPattern = /(?:解释|说明|分析|看看|为什么|怎么|原理|方案|建议|排查|总结|帮我看|区别|对比|给.*方案|explain|why|how|analyze|summarize)/i;
const agentDisplay = { antigravity: 'Antigravity', dsh: 'DSH', codex: 'Codex' };
const stageDisplay = { intake: '接单', develop: '开发自测', review: '独立验收', rework: '定向返工' };
const intakeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['allowed_scope', 'acceptance_criteria', 'needs_clarification', 'questions'],
  properties: {
    allowed_scope: { type: 'array', items: { type: 'string' } },
    acceptance_criteria: { type: 'array', items: { type: 'string' } },
    needs_clarification: { type: 'boolean' },
    questions: { type: 'array', items: { type: 'string' } }
  }
};
const acceptanceSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'issues', 'must_fix', 'recheck'],
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
    issues: { type: 'array', items: { type: 'string' } },
    must_fix: { type: 'array', items: { type: 'string' } },
    recheck: { type: 'boolean' }
  }
};
let cachedCodexVersion = null;
let agyModels;
const agyLevels = ['low', 'medium', 'high', 'xhigh', 'max'];
const agyFallback = [
  { id: 'gemini-4-neon', suffix: true, levels: agyLevels.slice(0, 4) },
  { id: 'gemini-4-carbon', suffix: true, levels: agyLevels.slice(0, 3) },
  { id: 'gemini-4-hydrogen', suffix: true, levels: agyLevels.slice(0, 4) },
  { id: 'claude-opus-5-5', suffix: true, levels: agyLevels.slice(0, 3) },
  { id: 'claude-sonnet-5-5', suffix: true, levels: agyLevels.slice(0, 3) }
];
const codexFallback = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna']
  .map(id => ({ id, levels: id.endsWith('luna') ? agyLevels : [...agyLevels, 'ultra'] }));

function getAgyModels() {
  agyModels ??= promisify(execFile)(agy, ['models'], { timeout: 8000 }).then(({ stdout }) => {
    const ids = stdout.replace(/\x1b\[[0-9;]*m/g, '').split('\n')
      .map(line => line.match(/^\s*(?:[-*•│|]\s*)*[`"\[]?([a-z][a-z0-9]*(?:[-_.][a-z0-9]+)+|[a-z][a-z0-9]*(?=\s*$))(?=$|[\s`"\]|│,:=)])/)?.[1])
      .filter(Boolean);
    const models = new Map();
    for (const raw of ids) {
      const level = raw.match(agyModelSuffix)?.[1];
      const id = raw.replace(agyModelSuffix, '');
      const model = models.get(id) || { id, suffix: Boolean(level), levels: [] };
      if (level) {
        model.suffix = true;
        if (!model.levels.includes(level)) model.levels.push(level);
      }
      models.set(id, model);
    }
    return models.size ? [...models.values()].map(model => ({
      ...model, levels: model.suffix ? agyLevels.filter(level => model.levels.includes(level)) : agyLevels
    })) : agyFallback;
  }).catch(() => agyFallback);
  return agyModels;
}

async function getCodexModels() {
  try {
    const { models } = JSON.parse(await readFile(join(homedir(), '.codex', 'models_cache.json'), 'utf8'));
    const options = models.filter(model => model.visibility === 'list' && typeof model.slug === 'string')
      .map(model => ({ id: model.slug, levels: (model.supported_reasoning_levels || []).map(level => level.effort).filter(level => typeof level === 'string') }))
      .filter(model => model.levels.length);
    if (options.length) return options;
  } catch {
    return codexFallback;
  }
  return codexFallback;
}

export async function getAgentOptions() {
  const [antigravity, codex] = await Promise.all([getAgyModels(), getCodexModels()]);
  return { antigravity, codex, dsh: { editable: false, label: '桌面端控制' } };
}

async function effectiveAgyConfig() {
  const models = await getAgyModels();
  const { model, effort } = getAgentConfig().antigravity;
  const suffixed = models.find(item => item.id === model)?.suffix
    ?? (process.env.AGY_MODEL?.replace(agyModelSuffix, '') === model && agyModelSuffix.test(process.env.AGY_MODEL));
  return { model: suffixed ? `${model}-${effort}` : model, effort };
}

function check(run) {
  if (run.stopping || run.stopped) throw new Error('任务已手动停止');
}

function detectQuotaError(text) {
  const value = String(text || '');
  if (!quotaErrorPattern.test(value)) return null;
  const hourMatch = value.match(/(?:in|after)\s+(\d+)\s*h(?:our)?s?/i);
  const minMatch = value.match(/(?:in|after)\s+(\d+)\s*m(?:in(?:ute)?s?)?/i);
  const minutes = hourMatch ? Number(hourMatch[1]) * 60 : minMatch ? Number(minMatch[1]) : 60;
  return { minutes: Math.max(5, Math.min(300, minutes)), reason: '触发限额自动冷却' };
}

function execute(run, command, args, cwd, onStdout, onStderr, allowedCodes = [0], outputLimit = Infinity, env) {
  check(run);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    run.children?.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (!onStdout && stdout.length < outputLimit) stdout += chunk.slice(0, outputLimit - stdout.length);
      onStdout?.(chunk, child);
    });
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-12000);
      onStderr?.(chunk, child);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      run.children?.delete(child);
      if (run.stopping || run.stopped) reject(new Error('任务已手动停止'));
      else if (run.abortError) {
        const error = run.abortError;
        run.abortError = null;
        reject(error);
      } else if (!allowedCodes.includes(code)) reject(new Error(`${command.split('/').at(-1)} 退出 (${signal || code})${stderr ? `\n${stderr}` : ''}`));
      else resolvePromise(stdout);
    });
  });
}

async function runBridge(run, args, allowedCodes = [0]) {
  check(run);
  const { exitCode, stdout } = await bridgeExec(args);
  check(run);
  if (!allowedCodes.includes(exitCode)) throw new Error(`bridge 退出 (${exitCode})${stdout ? `\n${stdout}` : ''}`);
  return stdout.trim();
}

async function bridgeWrite(run, args, allowedCodes = [0]) {
  await flushStore();
  return runBridge(run, args, allowedCodes);
}

function waitSignal(ms, signal) {
  return new Promise(resolvePromise => {
    if (signal.aborted) { resolvePromise(); return; }
    const onAbort = () => { clearTimeout(timer); resolvePromise(); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolvePromise(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitJobActivity(dir, signal, fallbackMs = 1500) {
  return new Promise(resolvePromise => {
    if (signal.aborted) { resolvePromise(); return; }
    let watcher;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      watcher?.close();
      resolvePromise();
    };
    const timer = setTimeout(finish, fallbackMs);
    signal.addEventListener('abort', finish, { once: true });
    try {
      watcher = watch(dir, finish);
      watcher.on('error', finish);
    } catch {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      done = true;
      void waitSignal(400, signal).then(resolvePromise);
    }
  });
}

function isGitRepo(projectDir) {
  try {
    return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true';
  } catch {
    return false;
  }
}

function withinProject(projectDir, value) {
  const root = realpathSync(projectDir);
  const candidate = resolve(root, value);
  const canonical = existsSync(candidate) ? realpathSync(candidate) : candidate;
  return canonical === root || canonical.startsWith(`${root}${sep}`);
}

async function readProjectIndex(projectDir, run = {}) {
  if (!isGitRepo(projectDir)) {
    const entries = await readdir(projectDir, { withFileTypes: true });
    const files = entries.filter(item => !item.name.startsWith('.') && !noiseFiles.test(item.name))
      .map(item => (item.isDirectory() ? `${item.name}/` : item.name)).sort();
    return { head: 'no-git', files };
  }
  const [headRaw, filesRaw] = await Promise.all([
    execute(run, 'git', ['rev-parse', '--short', 'HEAD'], projectDir, undefined, undefined, [0, 128]),
    execute(run, 'git', ['-c', 'core.quotePath=false', 'ls-files', '--cached', '--others', '--exclude-standard'], projectDir, undefined, undefined, [0, 128])
  ]);
  const files = [...new Set(filesRaw.split('\n').map(line => line.trim()).filter(file => file && !noiseFiles.test(file)))].sort();
  return { head: headRaw.trim() || 'no-head', files };
}

function topDirs(files) {
  return [...new Set(files.map(file => (file.includes('/') ? file.split('/')[0] : '')).filter(Boolean))].sort();
}

export async function getProjectCardState(projectDir) {
  const card = getProjectCard(projectDir);
  if (!card) return { card: null, staleHints: [] };
  const { head, files } = await readProjectIndex(projectDir);
  const staleHints = [];
  if (card.snapshot?.head && card.snapshot.head !== head) staleHints.push(`HEAD 已从 ${card.snapshot.head} 变为 ${head}`);
  const missing = (card.keyFiles || []).filter(file => !existsSync(resolve(projectDir, file)));
  if (missing.length) staleHints.push(`关键文件不存在：${missing.join(', ')}`);
  const dirs = topDirs(files);
  const previousDirs = card.snapshot?.topDirs || [];
  const added = dirs.filter(dir => !previousDirs.includes(dir));
  const removed = previousDirs.filter(dir => !dirs.includes(dir));
  if (added.length || removed.length) staleHints.push(`顶层目录变化：+[${added.join(', ')}] -[${removed.join(', ')}]`);
  return { card, staleHints };
}

export function saveProjectCardState(projectDir, data) {
  const tail = projectCardWrites.get(projectDir) || Promise.resolve();
  const write = tail.then(async () => {
    const previous = getProjectCard(projectDir) || {};
    const { head, files } = await readProjectIndex(projectDir);
    saveProjectCard(projectDir, {
      name: data.name ?? previous.name ?? '',
      summary: data.summary ?? previous.summary ?? '',
      keyFiles: data.keyFiles ?? previous.keyFiles ?? [],
      commands: data.commands ?? previous.commands ?? [],
      notes: data.notes ?? previous.notes ?? '',
      snapshot: { head, topDirs: topDirs(files), fileCount: files.length }
    });
    return getProjectCardState(projectDir);
  });
  const next = write.then(() => undefined, () => undefined);
  projectCardWrites.set(projectDir, next);
  return write.finally(() => {
    if (projectCardWrites.get(projectDir) === next) projectCardWrites.delete(projectDir);
  });
}

function resolveWorktreeKey(projectDir) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: projectDir, encoding: 'utf8' }).trim();
    return realpathSync(top || projectDir);
  } catch {
    return realpathSync(projectDir);
  }
}

function acquireWorktreeLock(worktreeKey, taskId, chatId) {
  const holder = [...worktreeWriteLocks.values()].find(item => item.worktreeKey === worktreeKey && item.taskId !== taskId);
  if (holder) {
    throw Object.assign(new Error(`Git 工作树正由任务 ${holder.taskId} 写入：${worktreeKey}`), { status: 409, taskId: holder.taskId });
  }
  worktreeWriteLocks.set(taskId, { worktreeKey, taskId, chatId });
}

function releaseWorktreeLock(taskId) {
  worktreeWriteLocks.delete(taskId);
}

const directQuestionPattern = /^\s*(?:(?:请|帮我|帮忙|麻烦|你|能不能|可以)\s*)*(?:解释|说明|分析|看看|为什么|怎么|原理|总结|对比|排查|区别|代码审查|(?:review|explain|why|how|what|analyze|summarize)\b)/i;
const writeActionPattern = /(?:实现|修改|改动|改造|重构|新增|添加|编写|开发|修复|优化|删除|去掉|替换|调整|改成|改为|写一个|加一个|加个|改个|删掉|升级|接入|落地|润色|改写|创建|新建|生成|写入|保存|补上|补充|清理|重命名|移动|执行|运行|安装|提交|重启|部署|设为|设置|配置|implement|fix|edit|update|add|create|refactor|remove|delete|write|build|apply|patch|rename|move|clean|run|exec|install|commit|push|set|config)/i;

function readOnlyGoal(goal) {
  if (statusPattern.test(goal)) return true;
  if (directQuestionPattern.test(goal)) {
    const tail = goal.replace(directQuestionPattern, '');
    return !/(?:并|然后|再|并且|同时|顺便|顺便把|帮我|请)\s*(?:实现|修改|改动|重构|新增|添加|编写|开发|修复|优化|删除|去掉|替换|调整|改成|改为|设为|加|写)/i.test(tail)
      && !/\b(?:and|then|also)\s+(?:fix|edit|implement|update|add|refactor|remove|write|build)\b/i.test(tail)
      && !/(?:报错|失败)[\s\S]*(?:修复|修改)/i.test(goal);
  }
  return (qaVerbPattern.test(goal) || /[?？]$|(?:是谁|你好|在吗|在线|在不在)/.test(goal)) && !writeActionPattern.test(goal);
}

function registerJob(run, jobId, round, target, patch = {}, track = true) {
  run.jobId = jobId;
  run.jobs.set(jobId, target);
  if (!track || !run.task) return;
  const sessions = run.task.sessions;
  updateTask(run.task.id, { ...patch, sessions: {
    ...sessions, dsh: jobId, dshRound: round, dshTargetAttempt: target,
    dshAttempt: sessions.dsh === jobId ? sessions.dshAttempt ?? null : null
  } });
}

const bridgeAttempt = status => status.attempt ?? 1;
const taskJob = task => task.sessions?.dsh || (['develop', 'rework'].includes(task.stage) ? task.id : null);
const taskAttempt = task => Math.max(task.version || 1, task.sessions?.dshTargetAttempt || 1);
const resumeSignal = id => join(bridgeJobDir(bridgeRoot, id), 'resume');
const inboxJob = id => join(inboxDir(bridgeRoot), `${id}.json`);
const cancelledInboxJob = id => join(inboxDir(bridgeRoot), `${id}.cancelled`);

async function bridgeFileExists(path) {
  try { await stat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function confirmAttempt(run, id, status) {
  const task = run.task;
  const attempt = bridgeAttempt(status);
  if (task?.sessions.dsh === id && task.sessions.dshAttempt !== attempt) {
    updateTask(task.id, { sessions: { ...task.sessions, dshAttempt: attempt } });
  }
}

async function probeJob(jobId) {
  const queued = await bridgeFileExists(inboxJob(jobId));
  const dir = bridgeJobDir(bridgeRoot, jobId);
  if (!await bridgeFileExists(dir)) {
    if (queued) return { kind: 'status', status: { state: 'queued' } };
    return { kind: 'missing' };
  }
  const pending = await bridgeFileExists(resumeSignal(jobId));
  try {
    const status = await readStatus(bridgeRoot, jobId);
    return { kind: 'status', status, pending, confirmed: true };
  } catch (error) {
    if (/^Unknown task /.test(error.message)) {
      if (queued || await bridgeFileExists(join(dir, 'task.json'))) return { kind: 'status', status: { state: 'queued' } };
      if (await bridgeFileExists(cancelledInboxJob(jobId))) return { kind: 'missing' };
    }
    return { kind: 'unreadable', error };
  }
}

async function bridgeScannedAfter(id, since) {
  let health;
  try { health = JSON.parse(await readFile(join(bridgeRoot, 'health.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  if (health.pid) {
    try { process.kill(health.pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return true; if (error.code !== 'EPERM') throw error; }
  }
  return !health.stopped && Date.parse(health.updatedAt) > since
    && !health.activeTasks?.some(task => (task.id ?? task) === id);
}

const recoveryChecks = new Map();

async function reconcileWorktree(worktreeKey) {
  const byJob = new Map();
  for (const task of listTasks().sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    const id = taskJob(task);
    if (task.worktreeKey === worktreeKey && id && !byJob.has(id)) byJob.set(id, task);
  }
  for (const [id, task] of byJob) {
    if (runs.get(task.chatId)?.taskId === task.id) continue;
    let probe = await probeJob(id);
    let uncertain = false;
    if (probe.kind === 'status' && !probe.pending && isTerminal(probe.status.state) && bridgeAttempt(probe.status) < taskAttempt(task)) {
      const since = recoveryChecks.get(task.id) ?? Date.now();
      recoveryChecks.set(task.id, since);
      uncertain = !(await bridgeScannedAfter(id, since));
      if (!uncertain) probe = await probeJob(id);
    } else {
      recoveryChecks.delete(task.id);
    }
    if (runs.get(task.chatId)?.taskId === task.id) continue;
    if (uncertain || probe.kind === 'unreadable' || (probe.kind === 'status' && (probe.pending || !isTerminal(probe.status.state)))) {
      worktreeWriteLocks.set(task.id, { worktreeKey, taskId: task.id, chatId: task.chatId });
    } else releaseWorktreeLock(task.id);
  }
}

async function withdrawSignal(file) {
  try { await unlink(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function stopJobs(run, deadline) {
  for (const [id, target] of run.jobs) {
    try {
      await rename(inboxJob(id), cancelledInboxJob(id));
      run.jobs.delete(id);
      continue;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const withdrewRepair = await withdrawSignal(resumeSignal(id));
    const since = Date.now();
    let cancellationSent = false;
    while (Date.now() < deadline) {
      const probe = await probeJob(id);
      if (probe.kind === 'missing') break;
      if (probe.kind === 'status' && !probe.pending) {
        const { status } = probe;
        const reached = bridgeAttempt(status) >= target;
        if (reached && probe.confirmed) confirmAttempt(run, id, status);
        if (isTerminal(status.state)) {
          if (reached && !withdrewRepair) break;
          if (await bridgeScannedAfter(id, since)) {
            const afterScan = await probeJob(id);
            if (afterScan.kind === 'status' && !afterScan.pending && isTerminal(afterScan.status.state)) break;
          }
        } else if (reached && !cancellationSent) {
          try {
            let action = run.cancelActions.get(id);
            if (!action) {
              action = bridgeExec(['cancel', id]).finally(() => run.cancelActions.delete(id));
              run.cancelActions.set(id, action);
            }
            const { exitCode, stdout } = await beforeDeadline(action, deadline, `DSH 任务 ${id} 取消请求超时`);
            if (exitCode !== 0) throw new Error(stdout || `bridge 退出 (${exitCode})`);
            cancellationSent = true;
          } catch (error) {
            if (!/Unknown task|Task is not running/i.test(error.message)) throw error;
          }
        }
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
    }
    if (Date.now() >= deadline) throw new Error(`DSH 任务 ${id} 第 ${target} 次尝试停止超时`);
    run.jobs.delete(id);
  }
  run.jobId = null;
}

async function settleRun(run) {
  await waitChildExit(run);
  await stopJobs(run, Date.now() + stopTimeoutMs);
}

function explicitFiles(text, projectDir) {
  const paths = text.matchAll(/(?<![\w./-])([\w./-]*[\w-]\.[a-zA-Z][\w-]*)(?![\w./-])/g);
  return [...new Set([...paths].map(([, file]) => relative(projectDir, resolve(projectDir, file))))]
    .filter(file => file && file !== '..' && !file.startsWith(`..${sep}`));
}

function explicitTargets(text, projectDir) {
  const files = explicitFiles(text, projectDir);
  if (files.length >= 2) return files;
  const directories = [...text.matchAll(/(?<![\w./-])([\w-]+)\/(?![\w./-])/g)].map(([, dir]) => dir);
  try {
    for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[\w-]+$/.test(entry.name)) continue;
      if (new RegExp(`(?<![\\w./-])${entry.name}(?![\\w./-])`).test(text)) directories.push(entry.name);
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  return [...new Set([...files, ...directories])];
}

async function captureTree(run, projectDir, tmpDir) {
  if (!isGitRepo(projectDir)) return null;
  const indexFile = join(tmpDir, `idx-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    await execute(run, 'git', ['add', '-A'], projectDir, undefined, undefined, [0], Infinity, env);
    return (await execute(run, 'git', ['write-tree'], projectDir, undefined, undefined, [0], Infinity, env)).trim();
  } finally {
    await rm(indexFile, { force: true }).catch(() => {});
  }
}

async function collectRangeDiff(run, projectDir, fromTree, toTree) {
  if (!fromTree || !toTree) {
    return { diff: '', truncated: false, fileCount: 0, changedFiles: [], addedFiles: [], existingFiles: [], nameStatus: '' };
  }
  const [nameStatus, rawDiff] = await Promise.all([
    execute(run, 'git', ['-c', 'core.quotePath=false', 'diff', '--name-status', '--no-renames', fromTree, toTree], projectDir),
    execute(run, 'git', ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-color', fromTree, toTree, '--', ...diffExcludes], projectDir, undefined, undefined, [0], diffLimit + 1024)
  ]);
  const changedFiles = [];
  const addedFiles = [];
  const existingFiles = [];
  for (const line of nameStatus.split('\n')) {
    const match = line.match(/^([AMDUT])\t(.+)$/);
    if (!match) continue;
    const [, status, file] = match;
    changedFiles.push(file);
    if (status === 'A') addedFiles.push(file);
    if (status !== 'D') existingFiles.push(file);
  }
  let diff = nameStatus.trim() ? `changed files (${changedFiles.length}):\n${nameStatus}\n${rawDiff}` : '（无文件改动）';
  const truncated = Buffer.byteLength(diff) > diffLimit;
  if (truncated) diff = `${Buffer.from(diff).subarray(0, diffLimit - 40).toString('utf8')}\n… diff 已截断（60KB）`;
  return { diff, truncated, fileCount: changedFiles.length, changedFiles, addedFiles, existingFiles, nameStatus: nameStatus.trim() };
}

function evidenceStatus(ok, exitCode) {
  if (!Number.isFinite(exitCode)) return 'exit 未知';
  return `exit ${exitCode} ${exitCode !== 0 || ok === false ? '失败' : '通过'}`;
}

function digestEvidence(digestData) {
  const evidence = new Set();
  const commands = digestData.evidence?.commands ?? [];
  for (const cmd of commands.slice(-12)) {
    const status = evidenceStatus(cmd.ok, cmd.exitCode);
    const failed = cmd.ok === false || (Number.isFinite(cmd.exitCode) && cmd.exitCode !== 0);
    const output = failed && cmd.output ? `：${String(cmd.output).replace(/\s+/g, ' ').slice(0, 180)}` : '';
    evidence.add(`${String(cmd.command || '').slice(0, 200)} -> ${status}${output}`);
  }
  for (const item of digestData.result?.verification ?? []) {
    const result = item.result ? `：${String(item.result).replace(/\s+/g, ' ').slice(0, 180)}` : '';
    evidence.add(`${String(item.command || '').slice(0, 200)} -> ${evidenceStatus(undefined, item.exitCode)}${result}`);
  }
  return [...evidence];
}

function digestOpenItems(digestData) {
  return [...(digestData.result?.blockers ?? []), ...(digestData.result?.next ?? [])].map(String);
}

function totalTokens(total, ...parts) {
  if (Number.isFinite(total)) return total;
  return parts.every(Number.isFinite) ? parts.reduce((sum, value) => sum + value, 0) : null;
}

function addUsage(previous, total) {
  return previous === null || total === null ? null : (previous ?? 0) + total;
}

function readDshUsage(digestData) {
  const usage = digestData.evidence?.usage;
  return totalTokens(usage?.totalTokens, usage?.inputTokens, usage?.outputTokens);
}

function formatReviewReport(review, round) {
  const list = items => (items.length ? items.map(item => `- ${item}`).join('\n') : '- 无');
  return `第 ${round} 次验收：${review.verdict}\n问题：\n${list(review.issues)}\n必须修改：\n${list(review.must_fix)}`;
}

function formatBridgeEvent(row) {
  const parts = [row.type || row.kind || 'event'];
  if (row.tool || row.name) parts.push(row.tool || row.name);
  if (row.text) parts.push(String(row.text).replace(/\s+/g, ' ').slice(0, 200));
  else if (row.message) parts.push(String(row.message).replace(/\s+/g, ' ').slice(0, 200));
  return `[${parts[0]}] ${parts.slice(1).join(' ')}`.trim();
}

function describeTool(name, parameters) {
  const detail = typeof parameters === 'string' ? parameters : parameters == null ? undefined : JSON.stringify(parameters, null, 2);
  const path = parameters?.file_path || parameters?.filePath || parameters?.path || parameters?.Path || parameters?.filename || parameters?.file ||
    parameters?.target_file || parameters?.TargetFile || parameters?.AbsolutePath || (typeof parameters === 'string' ? parameters : '');
  const query = parameters?.query || parameters?.Query || parameters?.pattern || parameters?.Pattern ||
    parameters?.SearchDirectory || parameters?.DirectoryPath || parameters?.SearchPath || path;
  const short = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const label = (icon, title, subject) => ({ icon, title: [title, short(subject)].filter(Boolean).join(' '), ...(detail ? { detail } : {}) });
  const tool = name?.split(/__|\./).at(-1)?.toLowerCase();
  const file = typeof path === 'string' ? basename(path) : '';
  if (['bash', 'run_command', 'command_execution'].includes(tool)) {
    const command = parameters?.command || parameters?.cmd || parameters?.CommandLine || parameters;
    const commandText = typeof command === 'string' ? command.replace(/^(?:\S*\/)?(?:bash|zsh|sh)\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/, '$2') : '';
    return label('cmd', '运行了命令', commandText);
  }
  if (['read', 'view_file', 'read_file'].includes(tool)) return label('file', '读取了文件', file);
  if (['edit', 'write', 'edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content', 'file_change'].includes(tool)) return label('edit', '修改了文件', file);
  if (['grep', 'grep_search', 'glob', 'find_by_name', 'list_dir'].includes(tool)) return label('search', '检索了项目', query);
  if (['search_web', 'web_search'].includes(tool)) return label('search', '搜索了网页', query);
  return label('tool', '调用了工具', name);
}

function recordCodexStep(chatId, messageId, { type, item }) {
  if (!item?.id || !['item.started', 'item.completed'].includes(type)) return;
  const done = type === 'item.completed';
  if (done && item.type === 'reasoning' && item.text) {
    upsertMessageStep(chatId, messageId, { id: item.id, kind: 'think', text: item.text.slice(0, 4000), status: 'done' });
    return;
  }
  let tool;
  let result = {};
  switch (item.type) {
    case 'command_execution':
      tool = describeTool(item.type, item.command);
      result = { output: (item.aggregated_output || '').slice(0, 4000), exitCode: item.exit_code };
      break;
    case 'file_change':
      tool = describeTool(item.type, item.changes?.length ? { path: item.changes[0].path, changes: item.changes } : undefined);
      break;
    case 'mcp_tool_call':
      tool = describeTool(item.tool || item.type, item.arguments);
      if (item.error || item.result) result.output = JSON.stringify(item.error || item.result, null, 2).slice(0, 4000);
      break;
    case 'web_search':
      tool = describeTool(item.type, item.query || item.action);
      break;
    default:
      return;
  }
  const failed = item.type === 'command_execution' ? item.exit_code !== 0 : ['failed', 'error'].includes(item.status) || Boolean(item.error);
  upsertMessageStep(chatId, messageId, { id: item.id, kind: 'tool', ...tool, ...result, status: done ? (failed ? 'error' : 'done') : 'running' });
}

function recordDshStep(chatId, messageId, row) {
  if (row.type === 'assistant/message' && row.text?.trim()) {
    upsertMessageStep(chatId, messageId, { id: `dsh-msg-${row.seq}`, kind: 'think', text: row.text.trim().slice(0, 4000), status: 'done' });
  } else if (row.type === 'tool/call') {
    let parameters = row.arguments;
    if (typeof parameters === 'string') {
      try { parameters = JSON.parse(parameters); } catch {}
    }
    upsertMessageStep(chatId, messageId, { id: `dsh-tool-${row.callId || row.seq}`, kind: 'tool', ...describeTool(row.name || row.tool, parameters), status: 'running' });
  } else if (row.type === 'tool/result') {
    upsertMessageStep(chatId, messageId, { id: `dsh-tool-${row.callId || row.seq}`, kind: 'tool', output: (row.text || '').slice(0, 4000), status: row.isError ? 'error' : 'done' });
  }
}

function formatCodexEvent(event, agentLabel = '已生成回复') {
  if (event.type === 'thread.started' && event.thread_id) return `[session] ${event.thread_id}`;
  if (event.type === 'item.started' && event.item?.type === 'command_execution') return `[cmd] ${String(event.item.command || '').slice(0, 200)}`;
  if (event.type === 'item.completed' && event.item) {
    const item = event.item;
    if (item.type === 'command_execution') {
      const out = String(item.aggregated_output || '').replace(/\s+/g, ' ').slice(0, 180);
      return `[cmd exit=${item.exit_code ?? '?'}]${out ? ` ${out}` : ''}`;
    }
    if (item.type === 'reasoning' && item.text) return `[think] ${String(item.text).replace(/\s+/g, ' ').slice(0, 200)}`;
    if (item.type === 'agent_message') return `[output] ${agentLabel}`;
    if (item.type === 'error' && item.message && !/unrecognized configuration settings/i.test(item.message)) return `[error] ${String(item.message).slice(0, 200)}`;
  }
  if (event.type === 'turn.completed' && event.usage) {
    const u = event.usage;
    return `[usage] in=${u.input_tokens ?? '未知'} cached=${u.cached_input_tokens ?? '未知'} out=${u.output_tokens ?? '未知'}`;
  }
  return null;
}

function buildDshPayload(chat, goal, options = {}) {
  const {
    id, writeScope = [chat.projectDir], maxSteps = 40, wrapUpSteps = 5, direct = false
  } = options;
  return {
    id: id || `task-${randomUUID()}`,
    supervisor: 'Antigravity',
    ...(direct ? { mode: 'direct' } : {}),
    goal,
    cwd: chat.projectDir,
    plan: [direct ? '回应任务' : '按交接实现并自测'],
    acceptance: [direct ? '完成任务要求' : '满足交接验收清单'],
    writeScope,
    ...(maxSteps > 0 ? { maxSteps, wrapUpSteps } : {}),
    authorization: { network: false, install: false, commit: false, push: false, publish: false, delete: false, credentials: false }
  };
}

async function checkBridgeOnline(run) {
  const health = JSON.parse(await runBridge(run, ['health', '--json'], [0, 2]));
  return health;
}

async function ensureBridgeOnline(run) {
  const health = await checkBridgeOnline(run);
  if (!health.alive) throw new Error('桌面 DSH 派工桥离线，请先打开 DeepSeek Harness 桌面应用。');
  return health;
}

async function bridgePrompt(text, tmpDir) {
  if (text.length > bridgeNoteLimit) {
    const path = join(tmpDir, `handoff-${randomUUID()}.txt`);
    await writeFile(path, text);
    return `读取并执行完整指令：${path}`;
  }
  return text.startsWith('-') ? ` ${text}` : text;
}

async function runDshJob(run, chat, goal, options = {}) {
  await ensureBridgeOnline(run);
  const taskPayload = buildDshPayload(chat, goal, options);
  const jobId = taskPayload.id;
  registerJob(run, jobId, options.round ?? 1, 1, {}, options.track !== false);
  run.dshState = 'queued';
  const submitted = JSON.parse(await bridgeWrite(run, ['submit', '--inline', JSON.stringify(taskPayload), '--json']));
  if (!submitted.accepted?.some(item => item.id === jobId)) throw new Error('DSH 派工桥未接受任务');
  return jobId;
}

async function probeRepair(run, jobId, target) {
  const dir = bridgeJobDir(bridgeRoot, jobId);
  let probe = await probeJob(jobId);
  const since = Date.now();
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    check(run);
    if (probe.kind !== 'status' || probe.pending || bridgeAttempt(probe.status) >= target) return probe;
    if (await bridgeScannedAfter(jobId, since)) return probeJob(jobId);
    await waitJobActivity(dir, run.abort.signal, 400);
    probe = await probeJob(jobId);
  }
  throw new Error(`等待 DSH 确认任务 ${jobId} 第 ${target} 次尝试超时`);
}

async function waitDshJob(run, chat, jobId, options = {}) {
  const startedAt = Date.now();
  const { round = 1, eventCursor: initialCursor = 0, tmpDir = null, prevTree = null, direct = false, label = '', collectDiff = true, silent = false, existingMessageId = null, finalMessage = true } = options;
  let eventCursor = initialCursor;
  const target = run.jobs.get(jobId);
  const tag = label ? `${label} · ` : '';
  const header = round > 1 ? `[bridge] repair round ${round} ${jobId}\n` : `[bridge] queued ${jobId}\n`;
  const pendingText = direct ? `正在回复（${jobId}）` : (round > 1 ? `${tag}正在返工（${jobId}，第 ${round} 轮）` : `${tag}正在执行（${jobId}）`);
  let working = null;
  if (existingMessageId) {
    working = { id: existingMessageId };
    appendMessageLog(chat.id, existingMessageId, header);
  } else if (!silent) {
    working = putMessage(chat.id, { sender: 'dsh', text: pendingText, kind: 'dsh-run', jobId, taskId: run.taskId, logs: header });
  }
  try {
    const dir = bridgeJobDir(bridgeRoot, jobId);
    let lastSnapshot = '';
    let finalStatus = null;
    const startDeadline = Date.now() + 30000;

    for (;;) {
      check(run);
      const [status, progress, requests] = await Promise.all([
        readStatus(bridgeRoot, jobId).catch(() => null),
        readProgress(bridgeRoot, jobId),
        listCodexRequests(bridgeRoot, { jobId })
      ]);
      check(run);
      if (status && bridgeAttempt(status) >= target) {
        if (['queued', 'running'].includes(status.state) && run.pendingSupplements.length) {
          await flushDshSupplements(run, jobId);
        }
        finalStatus = status;
        confirmAttempt(run, jobId, status);
        run.dshState = status.state;
        run.step = progress?.step ?? status.steps ?? 0;
        run.lastTool = progress?.lastTool || '';
        const snap = `${status.state}|${run.step}|${run.lastTool}`;
        if (working && snap !== lastSnapshot) {
          lastSnapshot = snap;
          appendMessageLog(chat.id, working.id, `[status] ${status.state} step=${run.step}${run.lastTool ? ` tool=${run.lastTool}` : ''}\n`);
        }
      }
      let chunk = '';
      for (;;) {
        let ev;
        try {
          ev = await readJobEvents(bridgeRoot, jobId, { cursor: eventCursor, limit: 100 });
        } catch {
          break;
        }
        if (typeof ev.nextCursor === 'number') eventCursor = ev.nextCursor;
        if (working && ev.events.length) {
          for (const row of ev.events) {
            chunk += `${formatBridgeEvent(row)}\n`;
            recordDshStep(chat.id, working.id, row);
          }
        }
        if (!ev.hasMore) break;
      }
      if (working && chunk) appendMessageLog(chat.id, working.id, chunk);
      if (requests.length) {
        throw new Error(`DSH 任务 ${jobId} 请求额外桌面能力（${requests.map(r => r.id).join(', ')}），需人工响应。`);
      }
      if (finalStatus && isTerminal(finalStatus.state)) break;
      if (target > 1 && !finalStatus && Date.now() >= startDeadline) throw new Error(`等待 DSH 启动任务 ${jobId} 第 ${target} 次尝试超时`);
      await waitJobActivity(dir, run.abort.signal, 1500);
    }
    check(run);
    run.jobs.delete(jobId);
    run.jobId = null;
    await run.steerPending;

    const digestData = JSON.parse(await runBridge(run, ['digest', jobId, '--json']));
    if (bridgeAttempt(digestData.status) !== bridgeAttempt(finalStatus)) throw new Error(`DSH 任务 ${jobId} 交付轮次不匹配`);
    const usageTokens = readDshUsage(digestData);
    recordAgentUsage(run, 'dsh', usageTokens);
    const summaryText = digestData.result?.summary || digestData.digest || `任务 ${jobId} 结束（${finalStatus.state}）`;
    const currTree = collectDiff && tmpDir ? await captureTree(run, chat.projectDir, tmpDir) : null;
    const roundDiff = currTree && prevTree
      ? await collectRangeDiff(run, chat.projectDir, prevTree, currTree)
      : { diff: '', fileCount: 0, changedFiles: [], addedFiles: [], existingFiles: [], nameStatus: '' };
    check(run);
    if (working && finalMessage) {
      const updateFields = { id: working.id, text: label ? `${label}\n${summaryText}` : summaryText };
      if (collectDiff && (!direct || roundDiff.fileCount > 0)) updateFields.diff = roundDiff.diff;
      putMessage(chat.id, updateFields);
    }
    if (run.task && collectDiff) {
      updateTask(run.task.id, {
        currentDiff: roundDiff.diff,
        changedFiles: roundDiff.changedFiles,
        currentTree: currTree,
        testEvidence: digestEvidence(digestData),
        openItems: digestOpenItems(digestData),
        questions: (digestData.result?.questions ?? []).map(String)
      });
    }

    if (finalStatus.state !== 'completed') {
      const errText = digestData.status?.error || `DSH 任务 ${jobId} 未完成（状态：${finalStatus.state}）`;
      const quotaHit = detectQuotaError(errText);
      if (quotaHit) {
        setCooldown('dsh', quotaHit.minutes, quotaHit.reason);
        throw Object.assign(new Error(errText), { quotaExhausted: true, agent: 'dsh' });
      }
      throw new Error(errText);
    }
    return {
      jobId,
      digestData,
      summaryText,
      currTree,
      roundDiff,
      eventCursor,
      usageTokens,
      testEvidence: digestEvidence(digestData),
      openItems: digestOpenItems(digestData),
      questions: (digestData.result?.questions ?? []).map(String),
      outcome: digestData.result?.outcome || null,
      steps: digestData.status?.steps ?? run.step ?? 0,
      attempt: digestData.status?.attempt ?? round,
      state: finalStatus.state
    };
  } finally {
    if (working) putMessage(chat.id, { id: working.id, durationMs: Date.now() - startedAt });
  }
}

async function runCodexJson(run, chat, messageId, args, outFile, agentLabel) {
  const startedAt = Date.now();
  let pendingLog = '';
  let lineBuffer = '';
  let sessionId = null;
  let usageTokens;
  let usageRecorded = false;
  let errorLines = '';
  let fatalLines = '';
  let logTimer = null;
  const recordCollectedUsage = () => {
    if (usageRecorded) return;
    usageRecorded = true;
    recordAgentUsage(run, 'codex', usageTokens ?? null);
  };
  const flushLog = () => {
    clearTimeout(logTimer);
    logTimer = null;
    if (!pendingLog || !messageId) return;
    const chunk = pendingLog;
    pendingLog = '';
    appendMessageLog(chat.id, messageId, chunk);
  };
  const pushLine = line => {
    if (!line || !messageId) return;
    pendingLog += `${line}\n`;
    run.reviewTail = `${run.reviewTail}${line}\n`.slice(-2000);
    if (!logTimer) logTimer = setTimeout(flushLog, 250);
  };
  try {
    await execute(
      run,
      codex,
      args,
      chat.projectDir,
      chunk => {
        lineBuffer += chunk;
        let idx;
        while ((idx = lineBuffer.indexOf('\n')) !== -1) {
          const raw = lineBuffer.slice(0, idx).trim();
          lineBuffer = lineBuffer.slice(idx + 1);
          if (!raw) continue;
          try {
            const event = JSON.parse(raw);
            if (event.type === 'thread.started' && event.thread_id) sessionId = event.thread_id;
            if (event.type === 'turn.completed') {
              const usage = event.usage;
              usageTokens = addUsage(usageTokens, totalTokens(usage?.total_tokens, usage?.input_tokens, usage?.output_tokens));
            }
            if (event.type === 'error' || event.type === 'turn.failed') {
              const message = event.message || event.error?.message || raw;
              errorLines += `${message}\n`;
              if (!/unrecognized configuration settings/i.test(message)) fatalLines += `${message}\n`;
            }
            const formatted = formatCodexEvent(event, agentLabel);
            if (formatted) pushLine(formatted);
            if (messageId) recordCodexStep(chat.id, messageId, event);
          } catch {
            pushLine(raw.slice(0, 200));
          }
        }
      },
      chunk => {
        const text = chunk.trim();
        errorLines += `${text}\n`;
        if (text && !/^(Reading additional input|WARNING: This thread|-\s+To (?:review|change|disable))/m.test(text)) {
          pushLine(text.slice(0, 300));
        }
      }
    );
  } catch (error) {
    recordCollectedUsage();
    const quotaHit = detectQuotaError(`${error.message}\n${errorLines}`);
    if (quotaHit) {
      setCooldown('codex', quotaHit.minutes, quotaHit.reason);
      throw Object.assign(new Error(`Codex 触发 5h 限额：${error.message}`), { quotaExhausted: true, agent: 'codex' });
    }
    throw error;
  } finally {
    if (lineBuffer.trim()) pushLine(lineBuffer.trim().slice(0, 200));
    flushLog();
    if (messageId) putMessage(chat.id, { id: messageId, durationMs: Date.now() - startedAt });
  }
  check(run);
  const combined = `${fatalLines}\n${errorLines}`;
  const quotaHit = detectQuotaError(combined);
  if (quotaHit) {
    recordCollectedUsage();
    setCooldown('codex', quotaHit.minutes, quotaHit.reason);
    throw Object.assign(new Error(`Codex 触发 5h 限额：${fatalLines.trim() || '额度不足'}`), { quotaExhausted: true, agent: 'codex' });
  }
  if (fatalLines.trim()) {
    recordCollectedUsage();
    throw new Error(`Codex 会话失败：${fatalLines.trim().slice(0, 500)}`);
  }
  recordCollectedUsage();
  const text = (await readFile(outFile, 'utf8')).trim();
  return { text, sessionId, usageTokens: usageTokens ?? null };
}

async function runAgy(run, chat, messageId, prompt, options = {}) {
  const startedAt = Date.now();
  const { readOnly = false, conversationId = null, jsonSchema = null } = options;
  let pendingLog = '';
  let lineBuffer = '';
  let logTimer = null;
  let nextConversationId = conversationId;
  let streamedText = '';
  let finalText = '';
  let usageTokens;
  let usageRecorded = false;
  let errorLines = '';
  let fatalLines = '';
  let durationMs;
  const toolDetails = new Map();
  const responses = new Map();
  const recordStep = ev => {
    const step = ev.step_update;
    if (step.step_index == null) return;
    const id = `agy-${step.step_index}`;
    const done = step.state === 'DONE';
    const elapsed = Math.round((step.duration_seconds || 0) * 1000);
    if (step.step_type === 'tool') {
      const parameters = step.tool_info?.parameters;
      if (!toolDetails.has(id) || parameters != null) toolDetails.set(id, describeTool(step.tool_name, parameters));
      const failed = step.state === 'ERROR';
      upsertMessageStep(chat.id, messageId, {
        id, kind: 'tool', ...toolDetails.get(id), status: failed ? 'error' : done ? 'done' : 'running',
        ...(done || failed ? { output: (step.tool_info?.output || '').slice(0, 4000), durationMs: elapsed } : {})
      });
    } else if (step.step_type === 'agent_response') {
      const previous = responses.get(id);
      const hasTextDelta = previous?.hasTextDelta || Boolean(step.text_delta);
      const thought = step.thought ?? step.thinking_delta ?? ev.thought ?? ev.thinking_delta;
      const text = ((previous?.text || '') + (typeof thought === 'string' ? thought : '')).slice(0, 4000);
      responses.set(id, { hasTextDelta, text });
      if (text || (done && !hasTextDelta && (step.usage?.thinking_tokens > 0 || step.duration_seconds > 0))) {
        upsertMessageStep(chat.id, messageId, { id, kind: 'think', text, status: done ? 'done' : 'running', ...(done ? { durationMs: elapsed } : {}) });
      }
    }
  };
  const recordCollectedUsage = () => {
    if (usageRecorded) return;
    usageRecorded = true;
    recordAgentUsage(run, 'antigravity', usageTokens ?? null);
  };
  const flushLog = () => {
    clearTimeout(logTimer);
    logTimer = null;
    if (!pendingLog || !messageId) return;
    const chunk = pendingLog;
    pendingLog = '';
    appendMessageLog(chat.id, messageId, chunk);
  };
  const pushLine = line => {
    if (!line || !messageId) return;
    pendingLog += `${line}\n`;
    if (!logTimer) logTimer = setTimeout(flushLog, 250);
  };
  const checkAuthPrompt = (chunk, child) => {
    if (/Authentication required|Please sign in/i.test(chunk)) {
      run.abortError = new Error(`Antigravity CLI（agy）尚未登录，请先在终端运行 ${agy} 完成一次登录。`);
      signalGroup(child?.pid, 'SIGTERM');
      return true;
    }
    return false;
  };
  try {
    const { model, effort } = await effectiveAgyConfig();
    const args = [
      '--output-format', 'stream-json',
      '--model', model,
      '--effort', effort,
      '--mode', readOnly ? 'plan' : 'accept-edits',
      '--dangerously-skip-permissions',
      ...(conversationId ? ['--conversation', conversationId] : []),
      ...(jsonSchema ? ['--json-schema', jsonSchema] : []),
      `-p=${prompt}`
    ];
    await execute(
      run,
      agy,
      args,
      chat.projectDir,
      (chunk, child) => {
        if (checkAuthPrompt(chunk, child)) return;
        lineBuffer += chunk;
        let idx;
        while ((idx = lineBuffer.indexOf('\n')) !== -1) {
          const raw = lineBuffer.slice(0, idx).trim();
          lineBuffer = lineBuffer.slice(idx + 1);
          if (!raw) continue;
          try {
            const ev = JSON.parse(raw);
            const cid = ev.conversation_id || ev.result?.conversation_id || ev.step_update?.conversation_id;
            if (cid) nextConversationId = cid;
            if (ev.event === 'result') {
              const seconds = ev.result?.duration_seconds ?? ev.duration_seconds;
              if (typeof seconds === 'number') durationMs = Math.round(seconds * 1000);
            }
            if (ev.event === 'init' && cid) {
              pushLine(`[session] ${cid}`);
            } else if (ev.event === 'error' || ev.type === 'error') {
              const message = ev.message || ev.error?.message || raw;
              errorLines += `${message}\n`;
              fatalLines += `${message}\n`;
              pushLine(`[error] ${String(message).slice(0, 300)}`);
            } else if (ev.event === 'step_update' && ev.step_update) {
              if (ev.step_update.text_delta) streamedText += ev.step_update.text_delta;
              if (ev.step_update.state === 'ERROR') {
                const message = ev.step_update.error || ev.step_update.text_delta || ev.step_update.step_type || 'step_update 失败';
                errorLines += `${message}\n`;
                fatalLines += `${message}\n`;
              }
              if (ev.step_update.tool_name) pushLine(`[tool] ${ev.step_update.tool_name}`);
              else if (ev.step_update.step_type && !['user_input', 'agent_response'].includes(ev.step_update.step_type) && ev.step_update.state === 'ACTIVE') {
                pushLine(`[step] ${ev.step_update.step_type}`);
              }
              if (messageId) recordStep(ev);
            } else if (ev.event === 'result' && ev.result) {
              finalText = ev.result.response || ev.result.text || ev.result.output || finalText;
              const u = ev.result.usage;
              const total = totalTokens(u?.total_tokens, u?.input_tokens, u?.output_tokens, u?.thinking_tokens);
              usageTokens = addUsage(usageTokens, total);
              if (u) {
                pushLine(`[usage] in=${u.input_tokens ?? '未知'} cached=${u.cache_read_tokens ?? '未知'} out=${u.output_tokens ?? '未知'} think=${u.thinking_tokens ?? '未知'} total=${total ?? '未知'}`);
              }
              if (ev.result.status && ev.result.status !== 'SUCCESS') {
                const message = ev.result.error || ev.result.status;
                errorLines += `${message}\n`;
                fatalLines += `${message}\n`;
              }
            }
          } catch {
            errorLines += `${raw}\n`;
            pushLine(raw.slice(0, 200));
          }
        }
      },
      (chunk, child) => {
        if (checkAuthPrompt(chunk, child)) return;
        const text = chunk.trim();
        errorLines += `${text}\n`;
        if (text) pushLine(text.slice(0, 300));
      }
    );
  } catch (error) {
    recordCollectedUsage();
    const quotaHit = detectQuotaError(`${error.message}\n${errorLines}`);
    if (quotaHit) {
      setCooldown('antigravity', quotaHit.minutes, quotaHit.reason);
      throw Object.assign(new Error(`Antigravity 触发 5h 限额：${error.message}`), { quotaExhausted: true, agent: 'antigravity' });
    }
    throw error;
  } finally {
    if (lineBuffer.trim()) pushLine(lineBuffer.trim().slice(0, 200));
    flushLog();
    if (messageId) putMessage(chat.id, { id: messageId, durationMs: durationMs ?? Date.now() - startedAt });
  }
  check(run);
  const combined = `${fatalLines}\n${errorLines}`;
  const quotaHit = detectQuotaError(combined);
  if (quotaHit) {
    recordCollectedUsage();
    setCooldown('antigravity', quotaHit.minutes, quotaHit.reason);
    throw Object.assign(new Error(`Antigravity 触发 5h 限额：${fatalLines.trim() || '额度不足'}`), { quotaExhausted: true, agent: 'antigravity' });
  }
  if (fatalLines.trim()) {
    recordCollectedUsage();
    throw new Error(`Antigravity 会话失败：${fatalLines.trim().slice(0, 500)}`);
  }
  recordCollectedUsage();
  return { text: (finalText || streamedText).trim() || '执行完成', conversationId: nextConversationId, usageTokens: usageTokens ?? null };
}

function codexArgs(projectDir, sandbox, sessionId, tail) {
  const { model, effort } = getAgentConfig().codex;
  return [
    'exec',
    ...(isGitRepo(projectDir) ? [] : ['--skip-git-repo-check']),
    '-C', projectDir, '-s', sandbox, '-m', model, ...codexBaseConfig,
    '-c', `model_reasoning_effort="${effort}"`,
    ...(sessionId ? ['resume', sessionId] : []),
    '--json', ...tail
  ];
}

async function executeDirectSpecialist(run, chat, agent, tmpDir, baseTree, promptText, readOnly, prevSessionId = null, labels = { stage: 'coding', state: '处理中', pending: '正在处理' }) {
  updateState(chat.id, { stage: labels.stage, currentAgent: agent, agents: { ...idleAgents(), [agent]: labels.state } });
  const working = putMessage(chat.id, { sender: agent, text: labels.pending, kind: `${agent}-run`, taskId: run.taskId, logs: '' });
  run.activeMessageId = working.id;
  let result;
  if (agent === 'antigravity') {
    const { text, conversationId } = await runAgy(run, chat, working.id, promptText, { readOnly, conversationId: prevSessionId });
    result = { text, sessionId: conversationId };
  } else {
    run.reviewTail = '';
    const outFile = join(tmpDir, `codex_work_${randomUUID()}.txt`);
    const args = codexArgs(chat.projectDir, readOnly ? 'read-only' : 'workspace-write', prevSessionId, ['-o', outFile, promptText]);
    const { text, sessionId } = await runCodexJson(run, chat, working.id, args, outFile, '已完成');
    result = { text: text || '执行完成', sessionId };
  }
  const currTree = await captureTree(run, chat.projectDir, tmpDir);
  const diff = await collectRangeDiff(run, chat.projectDir, baseTree, currTree);
  check(run);
  putMessage(chat.id, { id: working.id, text: result.text, ...(diff.fileCount > 0 ? { diff: diff.diff } : {}) });
  run.activeMessageId = null;
  return { ...result, currTree, diff };
}

function recordAgentUsage(run, agent, tokens) {
  recordUsage(agent, tokens);
  recordTaskUsage(run, agent, tokens);
}

function recordTaskUsage(run, agent, tokens) {
  if (!run.task) return;
  const current = run.task.usage?.[agent] ?? { calls: 0, tokens: null, unknownCalls: 0 };
  const entry = { ...current, calls: current.calls + 1, unknownCalls: current.unknownCalls || 0 };
  if (tokens === null) entry.unknownCalls += 1;
  else entry.tokens = (entry.tokens ?? 0) + tokens;
  updateTask(run.task.id, { usage: { ...run.task.usage, [agent]: entry } });
}

async function captureBaseline(run, projectDir, tmpDir) {
  if (!isGitRepo(projectDir)) return { head: 'no-git', tree: null, dirtyFiles: [] };
  const [headRaw, tree, statusRaw] = await Promise.all([
    execute(run, 'git', ['rev-parse', 'HEAD'], projectDir, undefined, undefined, [0, 128]),
    captureTree(run, projectDir, tmpDir),
    execute(run, 'git', ['-c', 'core.quotePath=false', 'status', '--porcelain'], projectDir, undefined, undefined, [0, 128])
  ]);
  return {
    head: headRaw.trim() || 'no-head',
    tree,
    dirtyFiles: statusRaw.split('\n').map(line => line.trim()).filter(Boolean)
  };
}

async function waitChildExit(run, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (run.children?.size) {
    if (Date.now() > deadline) {
      const pids = [...run.children].map(child => child.pid);
      for (const pid of pids) signalGroup(pid, 'SIGKILL');
      await new Promise(resolvePromise => setTimeout(resolvePromise, 300));
      if (run.children?.size) throw new Error(`本地进程未退出：${pids.join(', ')}`);
      return;
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
  }
}

function requireAvailable(agent) {
  if (!isAgentAvailable(agent)) {
    throw Object.assign(new Error(`${agentDisplay[agent]} 处于冷却中`), { quotaExhausted: true, agent });
  }
}

function parseJsonObject(text) {
  const cleaned = String(text).replace(/```bridge-result[\s\S]*?```/g, '');
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : cleaned.match(/\{[\s\S]*\}/)?.[0];
  if (!raw) throw new Error('成员未返回 JSON 结果');
  return JSON.parse(raw);
}

function digestText(result) {
  const value = result?.digestData?.result?.raw || result?.digestData?.result?.summary || result?.digestData?.digest || result?.summaryText;
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function stringList(value) {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()) : [];
}

function lineList(items) {
  return items.length ? items.map(item => `- ${item}`).join('\n') : '- 无';
}

function taskGoalText(task) {
  return [...new Set([task.goal, ...task.supplements, ...task.decisions])].filter(Boolean).join('\n');
}

function targetFiles(chat, task) {
  return task.targetFiles?.length ? task.targetFiles
    : task.allowedScope.map(path => relative(chat.projectDir, path) || '.');
}

export async function buildMinimalHandoff({ goal, targetFiles = [], acceptanceCriteria = [], mustFix = [], diff = '' }, tmpDir) {
  let delta = diff || '无';
  if (Buffer.byteLength(diff) > handoffInlineLimit) {
    const path = join(tmpDir, `handoff-${randomUUID()}.diff`);
    await writeFile(path, diff);
    delta = path;
  }
  return [
    `目标：\n${goal}`,
    `目标文件：\n${lineList(targetFiles)}`,
    `验收清单：\n${lineList([...new Set([...acceptanceCriteria, ...mustFix])])}`,
    `增量 Git diff：\n${delta}`
  ].join('\n\n');
}

async function taskHandoff(run, chat, task, tmpDir, { fromTree = task.baseline?.tree, toTree = task.currentTree, mustFix = [] } = {}) {
  const fullDiff = fromTree && toTree && fromTree !== toTree
    ? await execute(run, 'git', ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-color', '--binary', fromTree, toTree], chat.projectDir, undefined, undefined, [0], acceptanceDiffLimit + 1)
    : '';
  const fullDiffTruncated = Buffer.byteLength(fullDiff) > acceptanceDiffLimit;
  const text = await buildMinimalHandoff({
    goal: taskGoalText(task),
    targetFiles: targetFiles(chat, task),
    acceptanceCriteria: task.acceptanceCriteria,
    mustFix,
    diff: fullDiffTruncated ? `${Buffer.from(fullDiff).subarray(0, acceptanceDiffLimit).toString('utf8')}\n… Diff 已截断（50 MiB）` : fullDiff
  }, tmpDir);
  return { text, fullDiffTruncated };
}

async function runJsonAgent(run, chat, task, tmpDir, agent, { prompt, schemaFile, messageId, label }) {
  if (agent === 'antigravity') {
    const result = await runAgy(run, chat, messageId, prompt, {
      readOnly: true,
      conversationId: task.sessions.antigravity || null,
      jsonSchema: schemaFile
    });
    return { text: result.text, sessionId: result.conversationId };
  }
  if (agent === 'codex') {
    const outFile = join(tmpDir, `json-${randomUUID()}.json`);
    const result = await runCodexJson(run, chat, messageId, codexArgs(chat.projectDir, 'read-only', task.sessions.codex || null, ['--output-schema', schemaFile, '-o', outFile, prompt]), outFile, label);
    return { text: result.text, sessionId: result.sessionId };
  }
  const jobId = await runDshJob(run, chat, prompt, { direct: true, maxSteps: 20, wrapUpSteps: 4, track: false, writeScope: [join(tmpDir, '.readonly-sentinel')] });
  const result = await waitDshJob(run, chat, jobId, { tmpDir, prevTree: null, direct: true, collectDiff: false, existingMessageId: messageId, finalMessage: false });
  return { text: digestText(result), sessionId: null };
}

async function runIntake(run, chat, task, tmpDir, agent) {
  requireAvailable(agent);
  updateState(chat.id, { stage: 'dispatch', currentAgent: agent, agents: { ...idleAgents(), [agent]: '接单中' } });
  updateTask(task.id, { stage: 'intake' });
  const working = putMessage(chat.id, { sender: agent, text: '正在接单', kind: `${agent}-run`, taskId: task.id, logs: '' });
  run.activeMessageId = working.id;
  const schemaFile = join(tmpDir, 'intake-schema.json');
  await writeFile(schemaFile, JSON.stringify(intakeSchema));
  const goal = taskGoalText(task);
  const files = explicitFiles(goal, chat.projectDir).slice(0, 12);
  const prompt = [
    '只读接单。输出 allowed_scope（相对目标路径）、acceptance_criteria（3～5 条）、needs_clarification、questions。仅在歧义阻碍实现时提问。',
    goal,
    files.length ? `目标路径参考：${files.join('、')}` : ''
  ].filter(Boolean).join('\n\n');
  const result = await runJsonAgent(run, chat, task, tmpDir, agent, { prompt, schemaFile, messageId: working.id, label: '已生成交接记录' });
  const parsed = parseJsonObject(result.text);
  const scopePaths = stringList(parsed.allowed_scope);
  const criteria = stringList(parsed.acceptance_criteria);
  const questions = stringList(parsed.questions);
  const scoped = scopePaths.map(item => resolve(chat.projectDir, item)).filter(item => withinProject(chat.projectDir, item));
  const allowedScope = [...new Set(scoped.length ? scoped : files.map(file => resolve(chat.projectDir, file)).filter(file => withinProject(chat.projectDir, file)))];
  if (!allowedScope.length) allowedScope.push(chat.projectDir);
  const handoff = {
    allowedScope,
    targetFiles: allowedScope.map(path => relative(chat.projectDir, path) || '.'),
    acceptanceCriteria: criteria.length ? criteria : [task.goal],
    needsClarification: parsed.needs_clarification === true,
    questions: questions.length ? questions : ['请明确本次改动的范围与验收标准。']
  };
  updateTask(task.id, {
    sessions: { ...task.sessions, [agent]: result.sessionId || task.sessions[agent] },
    allowedScope: handoff.allowedScope,
    targetFiles: handoff.targetFiles,
    acceptanceCriteria: handoff.acceptanceCriteria,
    questions: handoff.needsClarification ? handoff.questions : []
  });
  run.activeMessageId = null;
  if (handoff.needsClarification) {
    putMessage(chat.id, { id: working.id, kind: 'needs-input', text: `需要确认（${task.id}）：\n${lineList(handoff.questions)}` });
    return { needsClarification: true };
  }
  putMessage(chat.id, {
    id: working.id,
    kind: 'handoff',
    text: `交接记录（${task.id}）\n允许范围：\n${lineList(handoff.targetFiles)}\n验收条件：\n${lineList(handoff.acceptanceCriteria)}`
  });
  return { needsClarification: false };
}

async function runDevelop(run, chat, task, tmpDir, agent, resume = false) {
  requireAvailable(agent);
  updateState(chat.id, { stage: 'coding', currentAgent: agent, agents: { ...idleAgents(), [agent]: '开发自测中' } });
  updateTask(task.id, { stage: 'develop' });
  const toTree = resume ? await captureTree(run, chat.projectDir, tmpDir) : task.currentTree;
  const prompt = `按交接实现并自测，返回验证命令和结果。\n\n${(await taskHandoff(run, chat, task, tmpDir, { toTree })).text}`;
  if (agent === 'dsh') {
    const jobId = task.sessions.dsh || task.id;
    let probe = await probeJob(jobId);
    let target = taskAttempt(task);
    if (probe.kind === 'status' && isTerminal(probe.status.state) && bridgeAttempt(probe.status) < target && !probe.pending) {
      probe = await probeRepair(run, jobId, target);
    }
    if (probe.kind === 'unreadable') throw new Error(`DSH 任务 ${jobId} 状态不可读：${probe.error.message}`);
    if (probe.kind === 'missing') {
      await runDshJob(run, chat, prompt, {
        id: jobId,
        round: task.version,
        writeScope: task.allowedScope.length ? task.allowedScope : [chat.projectDir]
      });
    } else {
      const { status, pending } = probe;
      const attempt = bridgeAttempt(status);
      if (pending || !isTerminal(status.state) || (status.state === 'completed' && attempt >= target)) {
        const queuedAttempt = pending && isTerminal(status.state) ? attempt + 1 : attempt;
        registerJob(run, jobId, task.version, Math.max(target, queuedAttempt));
      } else if (resumableDshStates.has(status.state)) {
        target = Math.max(target, attempt + 1);
        registerJob(run, jobId, task.version, target);
        await bridgeWrite(run, ['repair', jobId, await bridgePrompt(prompt, tmpDir)]);
      } else {
        throw new Error(`DSH 任务 ${jobId} 状态为 ${status.state}，无法续跑`);
      }
    }
    const result = await waitDshJob(run, chat, jobId, {
      round: task.version,
      eventCursor: task.sessions.dshCursor || 0,
      tmpDir,
      prevTree: task.baseline?.tree
    });
    updateTask(task.id, {
      stage: 'develop',
      currentDiff: result.roundDiff.diff,
      changedFiles: result.roundDiff.changedFiles,
      currentTree: result.currTree,
      testEvidence: result.testEvidence,
      openItems: result.openItems,
      questions: result.questions,
      sessions: { ...task.sessions, dsh: jobId, dshCursor: result.eventCursor, dshRound: task.version }
    });
    return result;
  }
  const working = putMessage(chat.id, { sender: agent, text: '正在开发', kind: `${agent}-run`, taskId: task.id, logs: '' });
  run.activeMessageId = working.id;
  let result;
  if (agent === 'codex') {
    const outFile = join(tmpDir, `develop-${randomUUID()}.txt`);
    const sessionId = resume ? task.sessions.codex || null : null;
    const out = await runCodexJson(run, chat, working.id, codexArgs(chat.projectDir, 'workspace-write', sessionId, ['-o', outFile, prompt]), outFile, '已生成开发结果');
    result = { text: out.text || '执行完成', sessionId: out.sessionId };
  } else {
    const out = await runAgy(run, chat, working.id, prompt, { readOnly: false, conversationId: resume ? task.sessions.antigravity || null : null });
    result = { text: out.text, sessionId: out.conversationId };
  }
  const currTree = await captureTree(run, chat.projectDir, tmpDir);
  const roundDiff = await collectRangeDiff(run, chat.projectDir, task.baseline?.tree, currTree);
  check(run);
  run.activeMessageId = null;
  updateTask(task.id, {
    stage: 'develop',
    currentDiff: roundDiff.diff,
    changedFiles: roundDiff.changedFiles,
    currentTree: currTree,
    testEvidence: result.text ? [`执行结果摘要：${result.text.slice(0, 1000)}`] : [],
    sessions: { ...task.sessions, [agent]: result.sessionId || task.sessions[agent] }
  });
  putMessage(chat.id, { id: working.id, text: result.text, ...(roundDiff.fileCount ? { diff: roundDiff.diff } : {}) });
  return { summaryText: result.text, currTree, roundDiff, testEvidence: [], openItems: [], questions: [] };
}

async function runAcceptance(run, chat, task, tmpDir, agent) {
  requireAvailable(agent);
  run.pendingSupplements.length = 0;
  const round = task.version;
  updateState(chat.id, { stage: 'review', currentAgent: agent, agents: { ...idleAgents(), [agent]: '验收中' } });
  updateTask(task.id, { stage: 'review' });
  const working = putMessage(chat.id, { sender: agent, text: '正在验收', kind: `${agent}-review`, taskId: task.id, logs: '' });
  run.activeMessageId = working.id;
  const schemaFile = join(tmpDir, `acceptance-schema-${round}.json`);
  await writeFile(schemaFile, JSON.stringify(acceptanceSchema));
  const toTree = task.currentTree || await captureTree(run, chat.projectDir, tmpDir);
  const sessionKey = `${agent}Review`;
  const reviewSession = task.lastReviewer === agent && !task.review?.truncated ? task.sessions[sessionKey] : null;
  const fromTree = (reviewSession && task.lastReviewedTree) || task.baseline?.tree;
  const handoff = await taskHandoff(run, chat, task, tmpDir, { fromTree, toTree, mustFix: reviewIssues(task.review) });
  const diffIssue = '验收 Diff 超出 50 MiB 上限';
  const prompt = [
    '只读验收。检查完整交接 Diff 及验收清单，输出 verdict（PASS/FAIL）、issues、must_fix、recheck。',
    !toTree ? '项目无 Git Diff，直接检查目标文件。' : '',
    handoff.text
  ].filter(Boolean).join('\n\n');
  let text;
  let sessionId;
  if (agent === 'codex') {
    const reviewFile = join(tmpDir, `codex-acceptance-${round}.json`);
    const args = codexArgs(chat.projectDir, 'read-only', reviewSession, ['--output-schema', schemaFile, '-o', reviewFile, prompt]);
    ({ text, sessionId } = await runCodexJson(run, chat, working.id, args, reviewFile, '已生成验收结论'));
  } else if (agent === 'antigravity') {
    const out = await runAgy(run, chat, working.id, prompt, { readOnly: true, conversationId: reviewSession, jsonSchema: schemaFile });
    text = out.text;
    sessionId = out.conversationId;
  } else {
    const jobId = await runDshJob(run, chat, prompt, { direct: true, maxSteps: 20, wrapUpSteps: 4, track: false, writeScope: [join(tmpDir, '.readonly-sentinel')] });
    const out = await waitDshJob(run, chat, jobId, { tmpDir, prevTree: null, direct: true, collectDiff: false, existingMessageId: working.id, finalMessage: false });
    text = digestText(out);
  }
  check(run);
  const parsed = parseJsonObject(text);
  const verdict = typeof parsed.verdict === 'string' ? parsed.verdict.toUpperCase() : parsed.verdict;
  if (!['PASS', 'FAIL'].includes(verdict)) throw new Error(`${agentDisplay[agent]} 验收结论无效：${parsed.verdict}`);
  const review = {
    verdict: handoff.fullDiffTruncated ? 'FAIL' : verdict,
    issues: [...new Set([...stringList(parsed.issues), ...(handoff.fullDiffTruncated ? [diffIssue] : [])])],
    must_fix: stringList(parsed.must_fix),
    recheck: parsed.recheck === true,
    round,
    truncated: handoff.fullDiffTruncated,
    at: new Date().toISOString()
  };
  updateTask(task.id, {
    sessions: { ...task.sessions, [sessionKey]: sessionId || reviewSession },
    lastReviewedTree: toTree,
    lastReviewer: agent,
    review,
    reviews: [...(task.reviews || []), review]
  });
  putMessage(chat.id, { id: working.id, text: formatReviewReport(review, round), verdict: review.verdict });
  run.activeMessageId = null;
  return review;
}

function reviewIssues(review) {
  return review?.verdict === 'FAIL' ? [...new Set([...review.must_fix, ...review.issues])] : [];
}

async function runRework(run, chat, task, tmpDir, agent, round, directed) {
  requireAvailable(agent);
  run.pendingSupplements.length = 0;
  updateState(chat.id, { stage: 'rework', currentAgent: agent, agents: { ...idleAgents(), [agent]: '定向返工中' } });
  const toTree = await captureTree(run, chat.projectDir, tmpDir);
  const handoff = await taskHandoff(run, chat, task, tmpDir, { toTree, mustFix: reviewIssues(task.review) });
  const instruction = `${directed ? '按最新用户裁决定向实现，再自测。' : '只修复验收未通过项，再自测。'}返回验证命令和结果。\n\n${handoff.text}`;
  if (agent !== 'dsh') {
    updateTask(task.id, { stage: 'rework', version: round });
    const working = putMessage(chat.id, { sender: agent, text: '正在返工', kind: `${agent}-run`, taskId: task.id, logs: '' });
    run.activeMessageId = working.id;
    let result;
    if (agent === 'codex') {
      const outFile = join(tmpDir, `rework-${randomUUID()}.txt`);
      const out = await runCodexJson(run, chat, working.id, codexArgs(chat.projectDir, 'workspace-write', task.sessions.codex || null, ['-o', outFile, instruction]), outFile, '已生成返工结果');
      result = { text: out.text || '执行完成', sessionId: out.sessionId };
    } else {
      const out = await runAgy(run, chat, working.id, instruction, { readOnly: false, conversationId: task.sessions.antigravity || null });
      result = { text: out.text, sessionId: out.conversationId };
    }
    const currTree = await captureTree(run, chat.projectDir, tmpDir);
    const roundDiff = await collectRangeDiff(run, chat.projectDir, task.baseline?.tree, currTree);
    check(run);
    run.activeMessageId = null;
    updateTask(task.id, {
      stage: 'rework',
      version: round,
      pausedStage: null,
      currentDiff: roundDiff.diff,
      changedFiles: roundDiff.changedFiles,
      currentTree: currTree,
      testEvidence: result.text ? [`执行结果摘要：${result.text.slice(0, 1000)}`] : [],
      sessions: { ...task.sessions, [agent]: result.sessionId || task.sessions[agent] }
    });
    putMessage(chat.id, { id: working.id, text: result.text, ...(roundDiff.fileCount ? { diff: roundDiff.diff } : {}) });
    return { summaryText: result.text, currTree, roundDiff, testEvidence: [], openItems: [], questions: [] };
  }
  const jobId = task.sessions.dsh || task.id;
  const resumingRework = task.sessions.dshRound === round;
  let probe = await probeJob(jobId);
  if (resumingRework && probe.kind === 'status' && !probe.pending && bridgeAttempt(probe.status) < taskAttempt(task)) {
    registerJob(run, jobId, round, taskAttempt(task));
    probe = await probeRepair(run, jobId, taskAttempt(task));
  }
  if (probe.kind === 'unreadable') throw new Error(`DSH 任务 ${jobId} 状态不可读：${probe.error.message}`);
  if (probe.kind === 'missing') throw new Error(`DSH 任务 ${jobId} 不存在，无法返工`);
  const { status, pending } = probe;
  const attempt = bridgeAttempt(status);
  const target = resumingRework ? taskAttempt(task) : attempt + 1;
  const existingAttempt = attempt >= target && (!isTerminal(status.state) || status.state === 'completed');
  const needsRepair = !pending && !existingAttempt;
  if (needsRepair && !resumableDshStates.has(status.state)) throw new Error(`DSH 任务 ${jobId} 状态为 ${status.state}，无法返工`);
  const targetAttempt = needsRepair ? Math.max(target, attempt + 1) : target;
  registerJob(run, jobId, round, targetAttempt, {
    stage: 'rework', version: round, pausedStage: null
  });
  if (needsRepair) await bridgeWrite(run, ['repair', jobId, await bridgePrompt(instruction, tmpDir)]);
  const result = await waitDshJob(run, chat, jobId, {
    round,
    eventCursor: task.sessions.dshCursor || 0,
    tmpDir,
    prevTree: task.baseline?.tree
  });
  updateTask(task.id, {
    stage: 'rework',
    version: round,
    currentDiff: result.roundDiff.diff,
    changedFiles: result.roundDiff.changedFiles,
    currentTree: result.currTree,
    testEvidence: result.testEvidence,
    openItems: result.openItems,
    questions: result.questions,
    sessions: { ...task.sessions, dsh: jobId, dshCursor: result.eventCursor, dshRound: round }
  });
  return result;
}

function formatTokens(value) {
  return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
}

function formatUsageEntry(entry) {
  if (!entry?.calls) return '未调用';
  const tokens = entry.tokens === null || entry.tokens === undefined ? '未知' : formatTokens(entry.tokens);
  const unknown = entry.unknownCalls ? `（${entry.unknownCalls} 次未知）` : '';
  return `${entry.calls} 次 / ${tokens} tokens${unknown}`;
}

function buildDeliveryReport(task, note = '') {
  const status = {
    done: '已交付',
    rejected: '验收未通过，成果已保留',
    paused: '已暂停，成果已保留',
    stopped: '已停止，成果已保留',
    error: '异常结束，成果已保留'
  }[task.status] || task.status;
  const stage = task.status === 'paused' && task.pausedStage ? `（${stageDisplay[task.pausedStage]}）` : '';
  return [
    `【交付报告】${task.id}`,
    `状态：${status}${stage}\n版本：v${task.version}${note ? `\n说明：${note}` : ''}`,
    `改动范围（${task.changedFiles.length} 个文件）：\n${lineList(task.changedFiles)}`,
    `测试证据：\n${lineList(task.testEvidence)}`,
    `验收结论：${task.review?.verdict || '未验收'}${task.review?.issues?.length ? `\n${lineList(task.review.issues)}` : ''}`,
    `未解决项：\n${lineList(task.openItems)}`,
    `需决定事项：\n${lineList(task.questions)}`,
    `成员调用：\n- Antigravity：${formatUsageEntry(task.usage.antigravity)}\n- DSH：${formatUsageEntry(task.usage.dsh)}\n- Codex：${formatUsageEntry(task.usage.codex)}`
  ].join('\n\n');
}

function emitDeliveryReport(chat, task, note = '') {
  const runLogs = chat.messages
    .filter(message => message.taskId === task.id && message.logs && message.kind !== 'delivery-report')
    .map(message => `### ${message.sender} ${message.kind || ''} ${message.id}\n${message.logs}`)
    .join('\n\n');
  const detail = JSON.stringify({
    taskId: task.id,
    status: task.status,
    stage: task.stage,
    version: task.version,
    projectDir: task.projectDir,
    worktreeKey: task.worktreeKey,
    baseline: task.baseline,
    allowedScope: task.allowedScope,
    acceptanceCriteria: task.acceptanceCriteria,
    decisions: task.decisions,
    changedFiles: task.changedFiles,
    testEvidence: task.testEvidence,
    openItems: task.openItems,
    questions: task.questions,
    review: task.review,
    usage: task.usage
  }, null, 2);
  putMessage(chat.id, {
    sender: chat.workflow?.find(step => step.role === 'manager')?.agent || chat.workflow?.[0]?.agent || 'antigravity',
    kind: 'delivery-report',
    taskId: task.id,
    text: buildDeliveryReport(task, note),
    logs: `--- 执行日志 ---\n${runLogs}\n\n--- 结构化详情 ---\n${detail}`.slice(-100000),
    ...(task.currentDiff ? { diff: task.currentDiff } : {})
  });
}

function finishTask(chat, task, status, note = '') {
  const review = task.review;
  const openItems = status === 'rejected'
    ? [...new Set([...task.openItems, ...(review?.must_fix.length ? review.must_fix : review?.issues || [])])]
    : task.openItems;
  updateTask(task.id, {
    status,
    stage: status === 'paused' ? task.pausedStage : status,
    openItems,
    ...(status === 'paused' ? {} : { pausedStage: null, pausedStepIndex: null, suspendedReason: null })
  });
  const stage = status === 'paused' ? 'paused' : status === 'done' ? 'done' : status === 'rejected' ? 'rejected' : status === 'stopped' ? 'stopped' : 'error';
  updateState(chat.id, { stage, running: false, agents: idleAgents() });
  emitDeliveryReport(chat, getTask(task.id), note);
}

function suspendRework(chat, task, reviewStepIndex) {
  const disagreements = [...new Set([
    ...reviewIssues(task.review),
    ...(task.reviews || []).filter(review => review.round < task.version).flatMap(reviewIssues),
    ...task.openItems
  ])];
  if (!disagreements.length) disagreements.push('验收未通过');
  updateTask(task.id, {
    status: 'needs_input', stage: 'needs_input', suspendedReason: 'rework_limit',
    pausedStepIndex: reviewStepIndex, questions: disagreements
  });
  putMessage(chat.id, {
    sender: chat.currentAgent || 'antigravity',
    kind: 'needs-input',
    taskId: task.id,
    text: [
      '返工已挂起。请接受现状或给出裁决方案。',
      `分歧\n${lineList(disagreements)}`,
      `改动文件\n${lineList(task.changedFiles)}`,
      `测试证据\n${lineList(task.testEvidence)}`
    ].join('\n\n'),
    diff: task.currentDiff
  });
  updateState(chat.id, { stage: 'needs_input', running: false, agents: idleAgents() });
}

function previousDeveloper(workflow, index) {
  for (let i = index - 1; i >= 0; i--) {
    if (workflow[i]?.role === 'developer') return workflow[i];
  }
  return null;
}

async function pipeline(run, chat, prompt, task) {
  const tmpDir = run.tmpDir = join(tmpdir(), `multiagent-${task.id}-${randomUUID()}`);
  const workflow = Array.isArray(task.workflow) && task.workflow.length
    ? task.workflow
    : chat.workflow?.length ? chat.workflow : defaultWorkflow(chat.team);
  const managerStep = workflow.find(step => step.role === 'manager');
  const resumeStage = task.status === 'paused' ? task.pausedStage || 'intake' : 'intake';
  const answering = task.status === 'needs_input';
  const wasPaused = task.status === 'paused';
  const directed = task.suspendedReason === 'rework_limit';
  const stage = answering && directed ? 'rework' : resumeStage;
  const pausedStepIndex = task.pausedStepIndex;
  run.stage = stage;
  try {
    await mkdir(tmpDir);
    check(run);
    run.task = task;
    putMessage(chat.id, { sender: 'user', text: prompt });
    if (!task.baseline) {
      const baseline = await captureBaseline(run, chat.projectDir, tmpDir);
      updateTask(task.id, { baseline });
    }
    const patch = { status: 'running', stage, pausedStage: null, pausedStepIndex: null, ...(!Array.isArray(task.workflow) || !task.workflow.length ? { workflow } : {}) };
    if (answering) {
      patch.decisions = [...task.decisions, prompt];
      patch.questions = [];
    }
    updateTask(task.id, patch);
    if (!managerStep) updateTask(task.id, { allowedScope: [chat.projectDir], targetFiles: ['.'], acceptanceCriteria: [task.goal] });

    const roleIndex = role => workflow.findIndex(step => step.role === role);
    let index = 0;
    if (Number.isInteger(pausedStepIndex) && pausedStepIndex >= 0 && pausedStepIndex < workflow.length) {
      index = pausedStepIndex;
    } else if (answering || (wasPaused && resumeStage === 'intake')) {
      index = Math.max(0, roleIndex('manager'));
    } else if (stage === 'develop') {
      index = Math.max(0, roleIndex('developer'));
    } else if (stage === 'review' || stage === 'rework') {
      index = roleIndex('reviewer') === -1 ? workflow.length - 1 : roleIndex('reviewer');
    }
    let reworkPending = stage === 'rework';
    for (let i = index; i < workflow.length; i++) {
      const step = workflow[i];
      if (!step?.agent) continue;
      run.pendingSupplements.length = 0;
      run.executor = step.agent;
      run.stepIndex = i;
      if (step.role === 'manager') {
        run.stage = 'intake';
        const intake = await runIntake(run, chat, task, tmpDir, step.agent);
        check(run);
        if (intake.needsClarification) {
          updateTask(task.id, { status: 'needs_input', stage: 'intake', pausedStage: 'intake', pausedStepIndex: i, questions: task.questions });
          updateState(chat.id, { stage: 'needs_input', running: false, agents: idleAgents() });
          return;
        }
        continue;
      }
      if (step.role === 'developer') {
        run.stage = 'develop';
        await runDevelop(run, chat, task, tmpDir, step.agent, wasPaused && stage === 'develop' && i === index);
        check(run);
        continue;
      }
      const dev = previousDeveloper(workflow, i);
      if (reworkPending && dev) {
        reworkPending = false;
        run.stage = 'rework';
        const round = Math.max(task.version, (task.review?.round || 1) + 1);
        await runRework(run, chat, task, tmpDir, dev.agent, round, directed);
        check(run);
      }
      run.stage = 'review';
      let review = await runAcceptance(run, chat, task, tmpDir, step.agent);
      check(run);
      while (review.verdict === 'FAIL' && dev && !directed && task.version <= maxReworkRounds) {
        run.stage = 'rework';
        await runRework(run, chat, task, tmpDir, dev.agent, task.version + 1, false);
        check(run);
        run.stage = 'review';
        review = await runAcceptance(run, chat, task, tmpDir, step.agent);
        check(run);
      }
      if (review.verdict === 'PASS') {
        if (directed) break;
        continue;
      }
      if (dev) suspendRework(chat, task, i);
      else finishTask(chat, task, 'rejected');
      return;
    }
    finishTask(chat, task, 'done');
  } catch (error) {
    if (run.stopping) return;
    console.error(`[pipeline ${chat.id}]`, error);
    if (!await settleFailedRun(run, chat.id)) return;
    if (run.activeMessageId) {
      putMessage(chat.id, { id: run.activeMessageId, text: error.message, kind: 'error' });
      run.activeMessageId = null;
    } else {
      putMessage(chat.id, { sender: run.executor || 'antigravity', text: error.message, kind: 'error' });
    }
    if (error.quotaExhausted) {
      updateTask(task.id, { status: 'paused', stage: run.stage, pausedStage: run.stage, pausedStepIndex: run.stepIndex });
      finishTask(chat, getTask(task.id), 'paused', error.message);
    } else {
      updateTask(task.id, { status: 'error', stage: 'error', pausedStage: null, pausedStepIndex: null });
      finishTask(chat, getTask(task.id), 'error', error.message);
    }
  } finally {
    run.closed = true;
    releaseFinishedRun(run, chat.id);
    await rm(tmpDir, { recursive: true, force: true });
    refreshLiveUsage();
  }
}

async function directPipeline(run, chat, agent, prompt, taskBody) {
  const tmpDir = run.tmpDir = join(tmpdir(), `direct-${agent}-${randomUUID()}`);
  if (run.task) run.stage = 'coding';
  try {
    await mkdir(tmpDir);
    check(run);
    updateState(chat.id, { currentAgent: agent, agents: { ...idleAgents(), [agent]: '回复中' } });
    putMessage(chat.id, { sender: 'user', text: prompt });
    let baseTree;
    if (run.task) {
      const baseline = await captureBaseline(run, chat.projectDir, tmpDir);
      baseTree = baseline.tree;
      updateTask(run.task.id, { baseline, stage: 'coding' });
    } else {
      baseTree = await captureTree(run, chat.projectDir, tmpDir);
    }
    const sessions = chat.directSessions || {};
    const turns = Number(sessions[`${agent}Turns`]) || 0;
    const rotate = turns >= maxDirectTurns;

    let currTree, diff;
    let sessionId = rotate ? null : sessions[agent];
    let completedTurns = sessionId ? turns : 0;
    let body = taskBody;
    for (;;) {
      if (agent === 'dsh') {
        let jobId;
        let round = 1;
        let eventCursor = 0;
        if (sessionId && body.length <= bridgeNoteLimit) {
          const probe = await probeJob(sessionId);
          if (probe.kind === 'unreadable') throw new Error(`DSH 任务 ${sessionId} 状态不可读：${probe.error.message}`);
          if (probe.kind === 'status' && !probe.pending && resumableDshStates.has(probe.status.state)) {
            jobId = sessionId;
            round = bridgeAttempt(probe.status) + 1;
            const eventsFile = join(bridgeJobDir(bridgeRoot, jobId), 'events.jsonl');
            eventCursor = (await stat(eventsFile).catch(error => { if (error.code === 'ENOENT') return null; throw error; }))?.size ?? 0;
            registerJob(run, jobId, round, round);
            await bridgeWrite(run, ['repair', jobId, await bridgePrompt(body, tmpDir)]);
          }
        }
        if (!jobId) {
          completedTurns = 0;
          jobId = await runDshJob(run, chat, body, { direct: true, maxSteps: 20, wrapUpSteps: 4 });
        }
        const result = await waitDshJob(run, chat, jobId, { round, eventCursor, tmpDir, prevTree: baseTree, direct: true });
        sessionId = jobId;
        currTree = result.currTree;
        diff = result.roundDiff;
      } else {
        const result = await executeDirectSpecialist(run, chat, agent, tmpDir, baseTree, body, run.directReadOnly, sessionId, {
          stage: run.task ? 'coding' : agent === 'antigravity' ? 'dispatch' : 'review',
          state: '回复中',
          pending: '正在回复'
        });
        sessionId = result.sessionId || sessionId;
        currTree = result.currTree;
        diff = result.diff;
      }
      completedTurns++;
      check(run);
      if (sessionId) updateState(chat.id, {
        directSessions: { ...sessions, [agent]: sessionId, [`${agent}Turns`]: completedTurns }
      });
      if (agent === 'dsh') await run.steerPending;
      if (!run.pendingSupplements.length || run.supplementTurns >= maxDirectTurns - 1) break;
      run.supplementTurns++;
      body = run.pendingSupplements.splice(0).map(item => item.text).join('\n\n');
    }
    run.closed = true;
    if (run.task) {
      updateTask(run.task.id, {
        status: 'done',
        stage: 'done',
        currentDiff: diff.diff,
        changedFiles: diff.changedFiles,
        currentTree: currTree
      });
    }
    if (run.task) finishTask(chat, getTask(run.task.id), 'done');
    else updateState(chat.id, { stage: 'done', running: false, agents: idleAgents() });
  } catch (error) {
    if (run.stopping) return;
    console.error(`[direct ${agent} ${chat.id}]`, error);
    if (!await settleFailedRun(run, chat.id)) return;
    if (run.activeMessageId) putMessage(chat.id, { id: run.activeMessageId, text: error.message, kind: 'error' });
    else putMessage(chat.id, { sender: agent, text: error.message, kind: 'error' });
    if (run.task) finishTask(chat, run.task, 'error', error.message);
    else updateState(chat.id, { stage: 'error', running: false, agents: idleAgents() });
  } finally {
    run.closed = true;
    releaseFinishedRun(run, chat.id);
    await rm(tmpDir, { recursive: true, force: true });
    refreshLiveUsage();
  }
}

async function settleFailedRun(run, chatId) {
  try {
    await settleRun(run);
    return !run.stopping;
  } catch (error) {
    console.error(`[settle ${chatId}]`, error);
    return false;
  }
}

function releaseFinishedRun(run, chatId) {
  if (run.stopping || run.jobs.size || run.children.size) return;
  releaseWorktreeLock(run.taskId);
  if (runs.get(chatId) === run) runs.delete(chatId);
}

function createRun(task, seedDshJob = false) {
  const jobId = seedDshJob && task ? taskJob(task) : null;
  return {
    stopped: false,
    stopping: false,
    closed: false,
    taskId: task?.id || null,
    task: task || null,
    abort: new AbortController(),
    abortError: null,
    children: new Set(),
    startedAt: Date.now(),
    jobId,
    jobs: new Map(jobId ? [[jobId, taskAttempt(task)]] : []),
    cancelActions: new Map(),
    stopGroups: new Set(),
    dshState: null,
    step: 0,
    lastTool: '',
    reviewTail: '',
    stage: 'intake',
    executor: null,
    stepIndex: 0,
    pendingSupplements: [],
    supplementTurns: 0,
    steerPending: null,
    promise: null
  };
}

const initialStage = { intake: 'dispatch', develop: 'coding', review: 'review', rework: 'rework' };

export async function startRun(chatId, prompt, taskGoal = prompt, taskId = null) {
  const chat = getChat(chatId);
  if (runs.has(chatId) || chat.running) return false;
  const worktreeKey = resolveWorktreeKey(chat.projectDir);
  await reconcileWorktree(worktreeKey);
  if (runs.has(chatId) || chat.running) return false;
  let task = null;
  if (taskId) {
    task = getTask(taskId);
    if (!task || task.chatId !== chatId) throw Object.assign(new Error('任务不存在'), { status: 404 });
    if (task.kind === 'direct' || !['needs_input', 'paused'].includes(task.status)) throw Object.assign(new Error(`任务 ${task.id} 当前不可续跑`), { status: 409, taskId: task.id });
  }
  if (task?.status === 'needs_input' && task.suspendedReason === 'rework_limit') {
    const decision = taskGoal.trim().replace(/[，,。.!！；;\s]+/g, '');
    const closure = /^(?:好[的吧]?)?我?(?:可以|直接|请|按现状)?(?:同意|接受|验收通过|通过验收|通过|保留|结束|取消|终止|停止|就这样|收口)/.exec(decision);
    const ending = /^(?:(?:请|先|并|然后|直接)?(?:(?:当前|现有)?(?:实现|结果|改动|版本|方案|成果|任务)|现状|这次|本次|返工|即可|吧|了|就这样|收口|结束|通过|保留|取消|终止|停止|不再返工|不用返工|无需返工|不改了))*$/;
    if (closure && ending.test(decision.slice(closure[0].length))) {
      putMessage(chatId, { sender: 'user', text: prompt, taskId: task.id });
      const stopped = /取消|终止|停止/.test(decision);
      const openItems = [...new Set([...task.openItems, ...task.questions])];
      updateTask(task.id, { decisions: [...task.decisions, taskGoal], questions: [], openItems });
      finishTask(chat, task, stopped ? 'stopped' : 'done', '用户裁决');
      return task;
    }
  }
  if (task) {
    acquireWorktreeLock(worktreeKey, task.id, chatId);
  } else {
    const id = `task-${randomUUID()}`;
    acquireWorktreeLock(worktreeKey, id, chatId);
    task = createTask({ id, chatId, projectDir: chat.projectDir, worktreeKey, goal: taskGoal, workflow: chat.workflow });
  }
  const workflow = Array.isArray(task.workflow) && task.workflow.length
    ? task.workflow
    : chat.workflow?.length ? chat.workflow : defaultWorkflow(chat.team);
  const devAgent = (workflow.find(step => step.role === 'developer') || workflow[0])?.agent;
  let seedDshJob = false;
  if (task.status === 'paused' && ['develop', 'rework'].includes(task.pausedStage) && devAgent === 'dsh') {
    const probe = await probeJob(taskJob(task) || task.id);
    if (runs.has(chatId) || chat.running) {
      releaseWorktreeLock(task.id);
      return false;
    }
    seedDshJob = probe.kind === 'status' && !isTerminal(probe.status.state);
  }
  const run = createRun(task, seedDshJob);
  runs.set(chatId, run);
  const resumeStage = task.status === 'paused' ? task.pausedStage : task.suspendedReason === 'rework_limit' ? 'rework' : 'intake';
  const stage = initialStage[resumeStage] || 'dispatch';
  const stepIndex = task.pausedStepIndex ?? 0;
  const currentAgent = (resumeStage === 'rework' ? previousDeveloper(workflow, stepIndex)?.agent : null) || workflow[stepIndex]?.agent || workflow[0].agent;
  updateState(chatId, { running: true, stage, currentAgent, agents: idleAgents() });
  run.promise = pipeline(run, chat, prompt, task).catch(error => console.error(`[pipeline ${chatId}]`, error));
  return task;
}

export async function startDirectRun(chatId, agent, prompt, taskBody) {
  const chat = getChat(chatId);
  if (runs.has(chatId) || chat.running) return false;
  const readOnly = agent !== 'dsh' && readOnlyGoal(taskBody);
  let task = null;
  if (!readOnly) {
    const worktreeKey = resolveWorktreeKey(chat.projectDir);
    await reconcileWorktree(worktreeKey);
    if (runs.has(chatId) || chat.running) return false;
    const id = `task-${randomUUID()}`;
    acquireWorktreeLock(worktreeKey, id, chatId);
    task = createTask({ id, chatId, projectDir: chat.projectDir, worktreeKey, goal: taskBody, kind: 'direct', agent });
  }
  const run = createRun(task, false);
  run.directReadOnly = readOnly;
  run.agent = agent;
  runs.set(chatId, run);
  updateState(chatId, { running: true, currentAgent: agent, stage: task ? 'coding' : agent === 'antigravity' ? 'dispatch' : 'review', agents: idleAgents() });
  run.promise = directPipeline(run, chat, agent, prompt, taskBody).catch(error => console.error(`[direct ${chatId}]`, error));
  return task || true;
}

const agentOrder = ['antigravity', 'dsh', 'codex'];
const mentionTokenPattern = /@(所有人|all|antigravity|dsh|codex)(?![a-z0-9_])/gi;
const statusPattern = /^(?:请|帮我|帮忙|大家|各自|各|分别|全部|所有人|你们|你|自己|现在|目前|当前|一下|下|都|还|是否|有没有|怎么样了|怎么样|咋样|咋了|如何|什么|啥|在不在|不在|在吗|在线|在|干嘛|干什么|干啥|做什么|搞啥|到哪一步了|报一下|报告|汇报|说一下|说说|看看|查一下|查下|了解|同步|状态|情况|进度|进展|就绪|待命|工作|忙不忙|忙吗|活着吗|通不通|通了吗|行不行|好不好|可用吗|能用吗|正常不|正常吗|的|了|呢|吗|吧|啊|呀|哦|个|status|ping|health|ready|state|progress|[\s,，.。?？!！、:：~～])+$/i;

export function parseMentions(prompt) {
  const found = [...prompt.matchAll(mentionTokenPattern)].map(match => match[1].toLowerCase());
  return agentOrder.filter(agent => found.includes('所有人') || found.includes('all') || found.includes(agent));
}

export function parseMentionIntent(prompt) {
  const targets = parseMentions(prompt);
  if (!targets.length) return { mode: 'pipeline', targets: [], body: prompt.trim() };
  const body = prompt.replace(mentionTokenPattern, '').trim();
  if (!body) return { mode: 'status', targets, body };
  if (targets.length === 1) {
    return { mode: 'direct', agent: targets[0], targets, body };
  }
  if (statusPattern.test(body)) return { mode: 'status', targets, body };
  return { mode: 'pipeline', targets, body };
}

async function getCodexVersion(cwd) {
  if (cachedCodexVersion) return cachedCodexVersion;
  try {
    cachedCodexVersion = (await execute({}, codex, ['--version'], cwd)).trim();
    return cachedCodexVersion;
  } catch (error) {
    return `不可用：${error.message}`;
  }
}

function formatQuotaLine(agent) {
  const info = getQuotaSnapshot()[agent];
  if (!info) return '';
  const tokens = info.tokens5h === null ? '未知' : formatTokens(info.tokens5h);
  const unknown = info.unknownCalls5h ? `（${info.unknownCalls5h} 次未知）` : '';
  const cool = info.cooled ? `冷却至 ${new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(info.cooldownUntil))}` : '可用';
  return `5h 统计：${info.calls5h} 次 / ${tokens} tokens${unknown}（${cool}）`;
}

async function agentStatus(chat, agent, snapshotAgents, gitCache) {
  const bridge = async (args, codes = [0]) => {
    const { exitCode, stdout } = await bridgeExec([...args, '--json']);
    if (!codes.includes(exitCode)) throw new Error(`bridge 退出 (${exitCode})`);
    return JSON.parse(stdout);
  };
  const gitStatus = () => (gitCache.status ??= execute({}, 'git', ['status', '--short'], chat.projectDir, undefined, undefined, [0, 128]));
  const gitBranch = () => (gitCache.branch ??= execute({}, 'git', ['branch', '--show-current'], chat.projectDir, undefined, undefined, [0, 128]));

  if (agent === 'dsh') {
    const [health, questions] = await Promise.all([bridge(['health'], [0, 2]), bridge(['questions'])]);
    const run = runs.get(chat.id);
    const messageJobId = message => message?.jobId || message?.logs?.match(/\[bridge\] (?:queued|repair round \d+) ([a-zA-Z0-9_-]+)/)?.[1] || message?.text.match(/正在(?:执行|返工|回复)（([a-zA-Z0-9_-]+)/)?.[1];
    const chatJobIds = new Set();
    for (const message of chat.messages) {
      if (message.kind !== 'dsh-run') continue;
      const id = messageJobId(message);
      if (id) chatJobIds.add(id);
    }
    for (const id of run?.jobs.keys() || []) chatJobIds.add(id);
    if (run?.jobId) chatJobIds.add(run.jobId);
    const chatQuestions = questions.filter(row => chatJobIds.has(row.id));
    const lines = [
      `桥接${health.alive ? '在线' : '离线'}，PID ${health.pid ?? '无'}，并发 ${health.activeCount}/${health.maxConcurrent}，排队 ${health.queued}，待回答 ${chatQuestions.length}`,
      formatQuotaLine('dsh')
    ];
    const history = chat.messages.findLast(message => message.kind === 'dsh-run');
    const historicalId = messageJobId(history) || [...chatJobIds].at(-1);
    const activeIds = health.activeTasks.map(task => (typeof task === 'string' ? task : task.id)).filter(id => chatJobIds.has(id));
    const ids = [...new Set([...(run?.jobs.keys() || []), run?.jobId, ...activeIds, historicalId].filter(Boolean))];
    const statuses = await Promise.all(ids.map(id => bridge(['status', id]).catch(() => null)));
    for (let i = 0; i < ids.length; i++) {
      const status = statuses[i];
      if (!status) {
        lines.push(`任务 ${ids[i]}：状态暂不可用`);
        continue;
      }
      lines.push(`任务 ${ids[i]}：${status.state}，${status.progress?.step ?? status.steps ?? 0} 步，最近工具 ${status.progress?.lastTool || '无'}`);
    }
    if (!ids.length) lines.push('本群无 DSH 任务');
    if (chatQuestions.length) lines.push(`待回答问题：${chatQuestions.map(row => `${row.id}：${row.questions.join('；')}`).join('\n')}`);
    return lines.join('\n');
  }
  if (agent === 'codex') {
    const [version, status] = await Promise.all([getCodexVersion(chat.projectDir), gitStatus()]);
    const { model, effort } = getAgentConfig().codex;
    const run = runs.get(chat.id);
    const review = chat.messages.findLast(message => message.sender === 'codex' && message.verdict);
    return [
      `CLI：${version}，模型：${model} (${effort})，本群状态：${snapshotAgents.codex}`,
      formatQuotaLine('codex'),
      ...(chat.running && chat.stage === 'review' ? [`审核日志：${run?.reviewTail?.trim() || '等待审核输出'}`] : []),
      review ? `最近审核：${review.verdict}\n${review.text.slice(0, 600)}` : '本群无 Codex 审核结论',
      `项目：${chat.projectDir}，未提交文件 ${status.trim().split('\n').filter(Boolean).length} 个`
    ].join('\n');
  }
  const [branch, status, { model, effort }] = await Promise.all([gitBranch(), gitStatus(), effectiveAgyConfig()]);
  const run = runs.get(chat.id);
  const record = chat.messages.findLast(message => message.verdict || message.kind === 'error');
  return [
    `模型：${model} (${effort})，本群阶段：${chat.stage}，${chat.running ? '运行中' : '未运行'}`,
    formatQuotaLine('antigravity'),
    ...(chat.running && run ? [`任务：${run.jobId || '派工中'}，已耗时 ${Math.floor((Date.now() - run.startedAt) / 1000)} 秒`] : []),
    `成员状态：${Object.entries(snapshotAgents).map(([name, state]) => `${name} ${state}`).join('，')}`,
    `项目：${chat.projectDir}\n分支：${branch.trim() || 'detached'}，改动文件 ${status.trim().split('\n').filter(Boolean).length} 个`,
    record ? `最近记录：${record.verdict || 'error'} ${record.text.slice(0, 600)}` : '无审核或错误记录'
  ].join('\n');
}

export async function queryMentions(chatId, prompt, targets) {
  const chat = getChat(chatId);
  const snapshotAgents = { ...chat.agents };
  const idle = !runs.has(chatId) && !chat.running;
  const gitCache = {};
  putMessage(chatId, { sender: 'user', text: prompt });
  if (idle) updateState(chatId, { agents: { ...chat.agents, ...Object.fromEntries(targets.map(agent => [agent, '回复中'])) } });
  try {
    const results = await Promise.allSettled(targets.map(agent => agentStatus(chat, agent, snapshotAgents, gitCache)));
    for (let i = 0; i < targets.length; i++) {
      const result = results[i];
      putMessage(chatId, { sender: targets[i], kind: 'status-report', text: result.status === 'fulfilled' ? result.value : `状态查询失败：${result.reason.message}` });
    }
  } finally {
    if (idle && !runs.has(chatId) && !chat.running) {
      updateState(chatId, { agents: { ...chat.agents, ...Object.fromEntries(targets.map(agent => [agent, '待命'])) } });
    }
  }
}

function signalGroup(pid, name) {
  if (!pid) return false;
  try { return process.kill(-pid, name); }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function beforeDeadline(promise, deadline, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), Math.max(0, deadline - Date.now())); })
    ]);
  } finally { clearTimeout(timer); }
}

async function captureStoppedDiff(run, chat) {
  const task = run.task;
  if (!task?.baseline || !['coding', 'develop', 'rework'].includes(run.stage)) return;
  const dir = await mkdtemp(join(tmpdir(), 'multiagent-stop-'));
  const capture = { children: run.children };
  try {
    const currentTree = await captureTree(capture, chat.projectDir, dir);
    const diff = await collectRangeDiff(capture, chat.projectDir, task.baseline.tree, currentTree);
    updateTask(task.id, { currentTree, currentDiff: diff.diff, changedFiles: diff.changedFiles });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function stopActiveRun(run, chat) {
  run.stopping = true;
  run.closed = true;
  run.abort.abort();
  const deadline = Date.now() + stopTimeoutMs;
  for (const child of run.children) if (child.pid) run.stopGroups.add(child.pid);
  for (const pid of run.stopGroups) if (!signalGroup(pid, 'SIGTERM')) run.stopGroups.delete(pid);
  const killTimer = setTimeout(() => {
    for (const pid of run.stopGroups) if (!signalGroup(pid, 'SIGKILL')) run.stopGroups.delete(pid);
  }, 1500);
  try {
    await beforeDeadline(run.promise, deadline, '等待执行或 DSH 派工结束超时');
    for (const action of run.cancelActions.values()) {
      await beforeDeadline(action.catch(() => {}), deadline, '等待 DSH 取消请求结束超时');
    }
    await stopJobs(run, deadline);
    for (;;) {
      for (const pid of run.stopGroups) if (!signalGroup(pid, 0)) run.stopGroups.delete(pid);
      if (!run.children.size && !run.stopGroups.size) break;
      if (Date.now() >= deadline) throw new Error('等待本地进程退出超时');
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
    }
  } finally { clearTimeout(killTimer); }
  await captureStoppedDiff(run, chat);
  run.stopped = true;
  if (run.task) finishTask(chat, run.task, 'stopped', '手动停止');
  else updateState(chat.id, { stage: 'stopped', running: false, agents: idleAgents() });
  try { await flushStore(); }
  finally {
    releaseWorktreeLock(run.taskId);
    runs.delete(chat.id);
  }
  return chat;
}

export async function stopRun(chatId) {
  const run = runs.get(chatId);
  if (!run) return getChat(chatId);
  run.stopRequest ??= stopActiveRun(run, getChat(chatId)).finally(() => { run.stopRequest = null; });
  return run.stopRequest;
}

export async function stopAll() {
  await Promise.all([...runs.keys()].map(stopRun));
}

export function getActiveMessageId(chatId) {
  return runs.get(chatId)?.activeMessageId || null;
}

function flushDshSupplements(run, jobId) {
  if (!run.steerPending) {
    run.steerPending = (async () => {
      while (!run.closed && run.jobId === jobId && run.pendingSupplements.length) {
        try {
          const item = run.pendingSupplements[0];
          const status = await readStatus(bridgeRoot, jobId);
          if (!['queued', 'running'].includes(status.state)) break;
          const nextSeq = String((status.steers ?? 0) + 1).padStart(4, '0');
          if (await bridgeFileExists(join(bridgeJobDir(bridgeRoot, jobId), 'steer', `${nextSeq}.json`))) break;
          item.payload ??= await bridgePrompt(item.text, run.tmpDir);
          if (run.closed || run.jobId !== jobId) break;
          const { exitCode } = await bridgeExec(['steer', jobId, item.payload]);
          if (exitCode !== 0) break;
          item.forwarded = true;
          run.pendingSupplements.shift();
        } catch {
          break;
        }
      }
    })().finally(() => { run.steerPending = null; });
  }
  return run.steerPending;
}

export async function sendSupplement(chatId, text, taskId = null) {
  const run = runs.get(chatId);
  const chat = getChat(chatId);
  if (!chat?.running || !run || run.stopping || run.stopped || run.closed) return null;
  if (taskId && run.taskId !== taskId) return null;
  const agent = chat.currentAgent;
  const jobId = agent === 'dsh' ? run.jobId : null;
  if (run.agent && !jobId && run.supplementTurns >= maxDirectTurns - 1) {
    throw Object.assign(new Error('本次单挑补充已达上限'), { status: 409 });
  }
  putMessage(chatId, { sender: 'user', kind: 'user-supplement', text, taskId: run.taskId });
  if (run.task) {
    updateTask(run.taskId, { supplements: [...run.task.supplements, text] });
    events.emit('change', 'task:updated', {
      chatId, taskId: run.taskId, status: run.task.status, stage: run.task.stage,
      supplements: run.task.supplements, updatedAt: run.task.updatedAt
    });
  }
  const item = { text, forwarded: false };
  run.pendingSupplements.push(item);
  if (jobId) await flushDshSupplements(run, jobId);
  putMessage(chatId, {
    sender: agent,
    kind: 'supplement-receipt',
    taskId: run.taskId,
    text: item.forwarded ? '已即时下发给 DSH' : `已追加给当前负责人 ${agentDisplay[agent]}`
  });
  return { chatId, mode: 'supplement', agent, running: true };
}

function normalizeUsageWindow(row) {
  if (row?.remaining_fraction == null || row.remaining_fraction === '') return null;
  const fraction = Number(row.remaining_fraction);
  if (!Number.isFinite(fraction)) return null;
  return {
    remainingPct: Math.max(0, Math.min(100, Math.round(fraction * 100))),
    resetAt: row.reset_time || null
  };
}

function normalizeUsageGroup(group) {
  if (!group) return { name: '', fiveHour: null, weekly: null };
  const rows = Array.isArray(group.buckets) ? group.buckets : Array.isArray(group.windows) ? group.windows : [group];
  const pick = window => normalizeUsageWindow(rows.find(row => row.window === window));
  return {
    name: group.name || group.label || group.model_group || group.title || '',
    fiveHour: pick('5h') || pick('five_hour'),
    weekly: pick('weekly') || pick('7d') || pick('week')
  };
}

async function readAgyUsage() {
  const { model } = getAgentConfig().antigravity;
  const { stdout } = await promisify(execFile)(agy, ['usage', '--json'], { timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
  const parsed = JSON.parse(stdout);
  const data = parsed?.command?.data ?? parsed?.data ?? parsed;
  const groups = [];
  for (const raw of Array.isArray(data?.groups) ? data.groups : []) {
    const group = normalizeUsageGroup(raw);
    if (!group.fiveHour && !group.weekly) continue;
    const existing = groups.find(item => item.name && item.name === group.name);
    if (!existing) groups.push(group);
    else {
      existing.fiveHour ||= group.fiveHour;
      existing.weekly ||= group.weekly;
    }
  }
  const preferred = /^(claude|gpt)/i.test(model) ? /claude|gpt/i : /gemini/i;
  const preferredGroup = groups.find(group => preferred.test(group.name)) || groups[0] || null;
  return { groups, defaultGroup: preferredGroup?.name || null };
}

function readCodexUsage() {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(codex, ['app-server', '-c', 'mcp_servers.node_repl.enabled=false'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false;
    let buffer = '';
    let stderr = '';
    const stopChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 1000);
      killTimer.unref();
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopChild();
      if (error) reject(error); else resolvePromise(value);
    };
    const timer = setTimeout(() => finish(new Error('Codex 额度查询超时')), 10000);
    timer.unref();
    const send = payload => child.stdin.write(`${JSON.stringify(payload)}\n`);
    const parse = result => {
      const limits = result?.rateLimits || result || {};
      const toWindow = entry => {
        if (!entry || entry.usedPercent === null || entry.usedPercent === undefined || !Number.isFinite(Number(entry.usedPercent))) return null;
        let resetAt = null;
        if (entry.resetsAt !== null && entry.resetsAt !== undefined && entry.resetsAt !== '') {
          const resetSeconds = Number(entry.resetsAt);
          if (Number.isFinite(resetSeconds) && resetSeconds > 0) {
            const date = new Date(resetSeconds * 1000);
            if (!Number.isNaN(date.getTime())) resetAt = date.toISOString();
          }
        }
        const duration = entry.windowDurationMins === null || entry.windowDurationMins === undefined ? null : Number(entry.windowDurationMins);
        return {
          remainingPct: Math.max(0, Math.round(100 - Number(entry.usedPercent))),
          resetAt,
          windowDurationMins: Number.isFinite(duration) ? duration : null
        };
      };
      const primary = toWindow(limits.primary);
      const secondary = toWindow(limits.secondary);
      let fiveHour = null;
      let weekly = null;
      const assign = (entry, fallback) => {
        if (!entry) return;
        if (entry.windowDurationMins === null) {
          if (fallback === 'fiveHour') fiveHour ||= entry;
          else weekly ||= entry;
        } else if (entry.windowDurationMins >= 240 && entry.windowDurationMins <= 360) {
          fiveHour ||= entry;
        } else if (entry.windowDurationMins >= 7200) {
          weekly ||= entry;
        }
      };
      assign(primary, 'fiveHour');
      assign(secondary, 'weekly');
      const strip = entry => entry ? { remainingPct: entry.remainingPct, resetAt: entry.resetAt } : null;
      return { planType: limits.planType || null, fiveHour: strip(fiveHour), weekly: strip(weekly) };
    };
    child.on('error', error => finish(error));
    child.stdin.on('error', error => finish(error));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-600); });
    child.on('exit', code => {
      const detail = stderr.split('\n').map(line => line.trim()).find(line => /^Error:/.test(line)) || stderr.trim().split('\n')[0];
      if (!settled) finish(new Error(`Codex 额度查询进程退出 (${code})${detail ? `：${detail}` : ''}`));
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (!message || typeof message !== 'object') continue;
        if (message.id === 1) send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} });
        if (message.id === 2) {
          if (message.error) finish(new Error(message.error.message || 'Codex 额度查询失败'));
          else finish(null, parse(message.result));
        }
      }
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'multiagent-console', version: '1.0.0' }, capabilities: {} } });
  });
}

async function readDshUsageFile() {
  const raw = JSON.parse(await readFile(join(homedir(), '.dsh', '.dshw-usage.json'), 'utf8'));
  const events = Array.isArray(raw.events) ? raw.events : [];
  const totals = ms => {
    const since = Date.now() - ms;
    let cost = 0;
    let tokens = 0;
    for (const event of events) {
      if (!(Number(event.ts) > since)) continue;
      cost += Number(event.cost) || 0;
      tokens += Number(event.tokens) || 0;
    }
    return { cost: Math.round(cost * 100) / 100, tokens };
  };
  return {
    balance: raw.lastBalance == null || raw.lastBalance === '' || !Number.isFinite(Number(raw.lastBalance)) ? null : Number(raw.lastBalance),
    todayUsage: Number(raw.todayUsage) || 0,
    fiveHour: totals(5 * 60 * 60 * 1000),
    weekly: totals(7 * 24 * 60 * 60 * 1000)
  };
}

function applyCooldown(payload) {
  const quota = getQuotaSnapshot();
  for (const [name, entry] of Object.entries(payload.agents)) {
    entry.local = quota[name];
    entry.cooled = Boolean(quota[name]?.cooled);
    entry.cooldownUntil = quota[name]?.cooldownUntil || 0;
  }
  return payload;
}

export async function collectUsage() {
  const failure = (name, error) => {
    console.error(`[usage ${name}]`, error);
    return { error: String(error.message || error).split('\n').slice(0, 2).join(' ').slice(0, 300) };
  };
  const [antigravity, codex, dsh] = await Promise.all([
    readAgyUsage().catch(error => failure('antigravity', error)),
    readCodexUsage().catch(error => failure('codex', error)),
    readDshUsageFile().catch(error => failure('dsh', error))
  ]);
  const agents = { antigravity, codex, dsh };
  for (const [name, entry] of Object.entries(agents)) {
    const official = name === 'antigravity' ? entry.groups?.length : name === 'codex' && (entry.fiveHour || entry.weekly);
    const bill = name === 'dsh' && !entry.error;
    entry.source = official ? 'official' : bill ? 'local-file' : 'local';
    entry.sourceLabel = official ? '官方实时' : bill ? '本地账单' : '本地统计';
  }
  return applyCooldown({ updatedAt: new Date().toISOString(), agents });
}

let usageCache = null;
let usageCachedAt = 0;
let usagePending = null;

function dshBridgeOnline() {
  let health;
  try {
    health = JSON.parse(readFileSync(join(bridgeRoot, 'health.json'), 'utf8'));
  } catch {
    return false;
  }
  if (!Number.isInteger(health?.pid) || health.pid <= 0 || !healthIsAlive(health)) return false;
  try {
    process.kill(health.pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

const collaborationRisk = /跨模块|多文件|多模块|全链路|架构重构|全局重构|状态机|并发|竞态|死锁|流水线协作|多\s*agent\s*协作|协同开发|联调|multi[- ]?file|cross[- ]?module|concurren|race condition|deadlock|state machine/i;

export function triageRequest(chat, prompt, { collab = false } = {}) {
  const team = chat.team;
  if (team.length === 1) return { mode: 'direct', agent: team[0] };
  const intent = parseMentionIntent(prompt);
  const goal = intent.body;
  const readOnly = readOnlyGoal(goal);
  const targetText = goal.replace(/(?:不碰|勿改|不要修改|禁止修改|不修改)[^，。；,;\n]*/g, '');
  if (collab || intent.targets.length > 1 ||
      (!readOnly && (collaborationRisk.test(targetText) || explicitTargets(targetText, chat.projectDir || process.cwd()).length >= 2))) {
    return { mode: 'pipeline' };
  }

  const quota = getQuotaSnapshot();
  const scored = team.map(agent => {
    if (quota[agent].cooled || (agent === 'dsh' && !dshBridgeOnline())) return { agent, score: -1 };
    const entry = usageCache?.agents[agent];
    const windows = agent === 'antigravity' && entry?.groups?.length
      ? entry.groups.find(group => group.name === entry.defaultGroup) || entry.groups[0] : entry;
    let score = Math.max(20, 75 - quota[agent].calls5h * 4);
    if (agent === 'dsh' && entry?.source === 'local-file' && Number.isFinite(entry.balance)) {
      score = entry.balance <= 0.1 ? 5 : entry.balance < 2 ? 35 : 80;
    } else if (entry?.source === 'official' && Number.isFinite(windows?.fiveHour?.remainingPct)) {
      const fiveHour = windows.fiveHour.remainingPct;
      const weekly = windows.weekly?.remainingPct;
      score = Number.isFinite(weekly) && weekly < 15 ? Math.min(fiveHour, weekly) : fiveHour;
    }
    return { agent, score };
  });
  const available = scored.filter(item => item.score >= 0);
  if (!available.length) throw Object.assign(new Error('当前队伍无可用 Agent'), { status: 503 });

  const style = /审美|\b(?:UI|UX|CSS|HTML|README)\b|界面|视觉|配色|排版|布局|文案|样式|润色|文档/i;
  const precise = /排错|排查|调试|报错|代码审查|审查|算法|原理|\b(?:debug|bug|review|algorithm)\b/i;
  const bulk = /机械改写|大批量|批量(?:修改|改写|替换|生成|重命名)|全部替换|统一改|脚手架|\b(?:scaffold|bulk|batch)\b/i;
  const preference = bulk.test(goal) ? ['dsh', 'codex', 'antigravity']
    : precise.test(goal) ? ['codex', 'antigravity', 'dsh']
      : style.test(goal) ? ['antigravity', 'codex', 'dsh'] : null;
  if (preference) {
    const ranked = preference.map(agent => scored.find(item => item.agent === agent)).filter(Boolean);
    const primary = ranked[0];
    const alternate = ranked.find(item => item !== primary && item.score >= Math.max(50, primary.score + 25));
    if (primary.score >= 0) {
      return { mode: 'direct', agent: primary.score < 30 && alternate ? alternate.agent : primary.agent };
    }
    return { mode: 'direct', agent: (alternate || ranked.find(item => item.score >= 0)).agent };
  }
  available.sort((a, b) => b.score - a.score || (readOnly ? Number(a.agent === 'dsh') - Number(b.agent === 'dsh') : 0));
  return { mode: 'direct', agent: available[0].agent };
}

export function getLiveUsage(force = false) {
  if (!force && usageCache && Date.now() - usageCachedAt < 60000) return Promise.resolve(applyCooldown(usageCache));
  usagePending ??= collectUsage().then(payload => {
    usageCache = payload;
    usageCachedAt = Date.now();
    events.emit('change', 'usage:updated', payload);
    return payload;
  }).finally(() => { usagePending = null; });
  return usagePending;
}

function refreshLiveUsage() {
  void getLiveUsage(true).catch(error => console.error('[usage]', error));
}
