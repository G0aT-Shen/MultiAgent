import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, watch } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import {
  appendMessageLog, getChat, getQuotaSnapshot, idleAgents, isAgentAvailable,
  leastUsedAvailable, putMessage, recordUsage, setCooldown, updateState
} from './store.js';
import { execute as bridgeExec } from '/Users/hanyangshen/杂活/dsh-codex-bridge/cli.mjs';
import { DEFAULT_ROOT as bridgeRoot, isTerminal, jobDir as bridgeJobDir, readProgress, readStatus } from '/Users/hanyangshen/杂活/dsh-codex-bridge/protocol.js';
import { listCodexRequests, putSharedMemory, readJobEvents, readSharedMemory } from '/Users/hanyangshen/杂活/dsh-codex-bridge/shared.mjs';

const codex = '/Users/hanyangshen/Desktop/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const agy = '/Applications/Gemini.app/Contents/Helpers/agy';
const defaultAgyModel = 'gemini-4-neon-high';
const defaultCodexModel = 'gpt-6.2-sol';
const defaultCodexEffort = 'high';
const codexBaseConfig = [
  '-m', defaultCodexModel,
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
const projectMapFile = new URL('./.data/project-maps.json', import.meta.url);
const runs = new Map();
const diffLimit = 60 * 1024;
const maxRounds = 2;
const maxDirectTurns = 6;
const freshRepairStepThreshold = 25;
const diffExcludes = [':(exclude)package-lock.json', ':(exclude)yarn.lock', ':(exclude)pnpm-lock.yaml', ':(exclude)*.min.js', ':(exclude)*.min.css', ':(exclude)*.map'];
const noiseFiles = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|.*\.min\.(?:js|css)|.*\.map)$/;
const proseExts = new Set(['.html', '.md', '.css', '.jsx', '.tsx', '.vue']);
const bannedProse = /值得注意的是|需要说明的是|免责声明|仅供参考|在一定程度上|helper-text/;
const resumableDshStates = new Set(['completed', 'step_limit', 'timeout', 'failed', 'interrupted', 'needs_input', 'blocked']);
const quotaErrorPattern = /usage_limit_reached|rate_limit_exceeded|rate[- ]?limit|quota exceeded|resource_exhausted|too many requests|5[- ]?hour|try again in \d+|limit reached|\b429\b/i;
const agentDisplay = { antigravity: 'Antigravity', dsh: 'DSH', codex: 'Codex' };
const reviewSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'issues', 'must_fix'],
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
    issues: { type: 'array', items: { type: 'string' } },
    must_fix: { type: 'array', items: { type: 'string' } }
  }
};
let cachedCodexVersion = null;
const projectMapCache = new Map();
try {
  const saved = JSON.parse(readFileSync(projectMapFile, 'utf8'));
  for (const [dir, entry] of Object.entries(saved)) projectMapCache.set(dir, entry);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

function check(run) {
  if (run.stopped) throw new Error('任务已手动停止');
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
    run.child = child;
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
      if (run.child === child) run.child = null;
      if (run.stopped) reject(new Error('任务已手动停止'));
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

async function getProjectMap(run, projectDir) {
  const [headRaw, filesRaw] = await Promise.all([
    execute(run, 'git', ['rev-parse', '--short', 'HEAD'], projectDir, undefined, undefined, [0, 128]),
    execute(run, 'git', ['-c', 'core.quotePath=false', 'ls-files', '--cached', '--others', '--exclude-standard'], projectDir, undefined, undefined, [0, 128])
  ]);
  const head = headRaw.trim() || 'no-head';
  const files = [...new Set(filesRaw.split('\n').map(line => line.trim()).filter(file => file && !noiseFiles.test(file)))].sort();
  const hash = createHash('sha256').update(`${head}\n${files.join('\n')}`).digest('hex').slice(0, 16);
  const cached = projectMapCache.get(projectDir);
  if (cached?.hash === hash) return cached;

  const lines = [`项目：${projectDir}（HEAD: ${head}，文件 ${files.length} 个）`];
  if (files.includes('package.json')) {
    try {
      const pkg = JSON.parse(await readFile(resolve(projectDir, 'package.json'), 'utf8'));
      const scripts = Object.keys(pkg.scripts || {}).join(', ');
      const deps = Object.keys(pkg.dependencies || {}).join(', ');
      lines.push(`package.json：${pkg.name || 'unnamed'}${pkg.type ? ` (${pkg.type})` : ''}${scripts ? ` | scripts: ${scripts}` : ''}${deps ? ` | deps: ${deps}` : ''}`);
    } catch {
      // ignore invalid package.json during indexing
    }
  }
  const listed = files.slice(0, 45);
  lines.push(`文件清单：${listed.join(', ')}${files.length > listed.length ? ` …(+${files.length - listed.length})` : ''}`);
  const logRaw = await execute(run, 'git', ['log', '-n', '3', '--oneline'], projectDir, undefined, undefined, [0, 128]);
  if (logRaw.trim()) lines.push(`最近提交：\n${logRaw.trim().split('\n').map(line => `- ${line}`).join('\n')}`);

  const entry = { hash, head, files, card: lines.join('\n') };
  projectMapCache.set(projectDir, entry);
  void writeFile(projectMapFile, JSON.stringify(Object.fromEntries(projectMapCache))).catch(() => {});
  const memKey = `project-map-${createHash('sha256').update(projectDir).digest('hex').slice(0, 12)}`;
  void readSharedMemory(bridgeRoot, memKey)
    .then(prev => putSharedMemory(bridgeRoot, { key: memKey, text: entry.card, expectedRevision: prev.revision, author: 'multiagent-console' }))
    .catch(() => {});
  return entry;
}

function matchScope(text, projectDir, files) {
  const lower = text.toLowerCase();
  const matchedFiles = [];
  const baseCounts = new Map();
  for (const file of files) {
    const base = basename(file).toLowerCase();
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  }
  for (const file of files) {
    const rel = file.toLowerCase();
    const base = basename(file).toLowerCase();
    const stem = base.replace(/\.[^.]+$/, '');
    if (lower.includes(rel)) { matchedFiles.push(file); continue; }
    if (baseCounts.get(base) === 1 && base.length >= 4 && lower.includes(base)) { matchedFiles.push(file); continue; }
    if (baseCounts.get(base) === 1 && stem.length >= 5 && new RegExp(`(?<![a-z0-9_-])${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_-])`, 'i').test(text)) {
      matchedFiles.push(file);
    }
  }
  const explicitPaths = [...text.matchAll(/(?:^|[\s`"'(（【：:])([a-zA-Z0-9_./-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|css|html|md|py|cpp|cc|c|h|hpp|go|rs))(?=$|[\s`"',，。！？)）】])/g)]
    .map(match => match[1].replace(/^\.\//, ''));
  for (const rel of explicitPaths) {
    if (!matchedFiles.includes(rel)) matchedFiles.push(rel);
  }
  const topDirs = [...new Set(files.map(file => (file.includes('/') ? file.split('/')[0] : '')).filter(Boolean))];
  const matchedDirs = topDirs.filter(dir => new RegExp(`(?<![a-z0-9_-])${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|(?![a-z0-9_-]))`, 'i').test(text));
  const resolvedDirs = matchedDirs.map(dir => resolve(projectDir, dir));
  const resolvedFiles = matchedFiles.map(file => resolve(projectDir, file));
  return { matchedFiles, matchedDirs, resolvedFiles, resolvedDirs };
}

function scopesDisjoint(scopesA, scopesB) {
  const norm = p => (p.endsWith('/') ? p : `${p}/`);
  for (const a of scopesA) {
    for (const b of scopesB) {
      if (a === b || norm(a).startsWith(norm(b)) || norm(b).startsWith(norm(a))) return false;
    }
  }
  return true;
}

function extractParallelSubtasks(taskGoal, projectDir, files) {
  let parts = [];
  const numbered = taskGoal.split(/\n(?=\s*(?:\d+[.、)）]|[-*•])\s+)/).map(s => s.trim()).filter(Boolean);
  if (numbered.length >= 2 && numbered.every(line => /^(?:\d+[.、)）]|[-*•])\s+/.test(line))) {
    parts = numbered.map(line => line.replace(/^(?:\d+[.、)）]|[-*•])\s+/, '').trim());
  } else if (/(?:并行|同时|分别)/.test(taskGoal)) {
    const split = taskGoal.split(/[;；\n]+/).map(s => s.trim()).filter(Boolean);
    if (split.length >= 2) parts = split;
  }
  if (parts.length < 2 || parts.length > 4) return null;

  const subtasks = [];
  for (const part of parts) {
    const scope = matchScope(part, projectDir, files);
    const writeScope = scope.resolvedFiles.length ? scope.resolvedFiles : scope.resolvedDirs;
    if (!writeScope.length) return null;
    if (subtasks.some(prev => !scopesDisjoint(prev.writeScope, writeScope))) return null;
    subtasks.push({ goal: part, matchedFiles: scope.matchedFiles, writeScope });
  }
  return subtasks;
}

function triageTask(taskGoal, projectDir, projectMap) {
  const scope = matchScope(taskGoal, projectDir, projectMap.files);
  const subtasks = extractParallelSubtasks(taskGoal, projectDir, projectMap.files);
  if (subtasks) {
    return {
      category: 'batch',
      primary: 'dsh',
      fallback: leastUsedAvailable(['antigravity', 'codex']),
      reviewMode: 'balanced',
      reason: `拆解为 ${subtasks.length} 个独立简单子任务，并行派 DSH 独立短会话执行`,
      matchedFiles: [...new Set(subtasks.flatMap(item => item.matchedFiles))],
      subtasks
    };
  }

  const editVerb = /(?:实现|修改|改动|改造|重构|新增|添加|编写|开发|修复|优化|删除|去掉|替换|调整|改成|改为|写一个|加一个|加个|改个|删掉|升级|接入|落地|润色|改写|implement|fix|edit|update|add|create|refactor|remove|delete|write|build)/i;
  const qaVerb = /(?:解释|说明|分析|看看|为什么|怎么|原理|方案|建议|排查|总结|帮我看|区别|对比|给.*方案|explain|why|how|analyze|summarize)/i;
  const uiProseHint = /(?:ui|界面|视觉|审美|样式|配色|排版|布局|动效|动画|图标|弹窗|卡片|按钮|主题|前端|页面|css|html|文案|润色|论文|文档|摘要|引言|改写|markdown)/i;
  const rigorHint = /(?:算法|复杂度|数据结构|并发|竞态|死锁|锁|事务|安全|鉴权|权限|注入|加密|内存泄漏|排查.*bug|疑难|底层|协议|状态机|内核|c\+\+|rust|dijkstra|dp|图论)/i;
  const reviewHint = /(?:审核|审查|review|把关|双审)/i;
  const broadHint = /(?:全局|所有文件|整个项目|重构|全量|多模块|架构|跨文件|前后端|系统|迁移|流水线)/i;

  const onlyUiFiles = scope.matchedFiles.length > 0 && scope.matchedFiles.every(file => proseExts.has(extname(file).toLowerCase()));
  const hasRigorFiles = scope.matchedFiles.some(file => /\.(?:cpp|cc|c|h|hpp|rs|go)$/i.test(file));
  const readOnly = qaVerb.test(taskGoal) && !editVerb.test(taskGoal);

  if ((uiProseHint.test(taskGoal) || onlyUiFiles) && !rigorHint.test(taskGoal)) {
    return {
      category: 'ui_prose',
      primary: 'antigravity',
      fallback: ['dsh', 'codex'],
      reviewMode: reviewHint.test(taskGoal) ? 'balanced' : 'precheck',
      readOnly,
      matchedFiles: scope.matchedFiles,
      writeScope: [projectDir],
      reason: 'UI/审美/文本类任务，交给 Antigravity（Neon High）直接处理'
    };
  }

  if (rigorHint.test(taskGoal) || hasRigorFiles) {
    return {
      category: 'rigorous',
      primary: 'codex',
      fallback: ['antigravity', 'dsh'],
      reviewMode: reviewHint.test(taskGoal) ? 'balanced' : 'precheck',
      readOnly,
      matchedFiles: scope.matchedFiles,
      writeScope: [projectDir],
      reason: '核心逻辑/严谨任务，交给 Codex（GPT-6.2-Sol High）直接处理'
    };
  }

  const createHint = /(?:新建|新增文件|创建.*文件|添加.*文件|add\s+file|create\s+file)/i.test(taskGoal);
  const explicitNarrow = /(?:只改|仅改|仅修改|只修改|单独修改)/i.test(taskGoal);
  const heavy = !readOnly && (broadHint.test(taskGoal) || scope.matchedFiles.length >= 2 || taskGoal.length > 260);

  let writeScope = [projectDir];
  if (explicitNarrow && scope.resolvedFiles.length) writeScope = scope.resolvedFiles;
  else if (!heavy && !createHint && scope.resolvedFiles.length === 1) writeScope = scope.resolvedFiles;
  else if (!broadHint.test(taskGoal) && scope.resolvedDirs.length && !scope.matchedFiles.some(file => !file.includes('/'))) writeScope = scope.resolvedDirs;

  if (heavy) {
    return {
      category: 'heavy_coding',
      primary: 'dsh',
      fallback: leastUsedAvailable(['antigravity', 'codex']),
      reviewMode: 'balanced',
      readOnly: false,
      maxSteps: 35,
      wrapUpSteps: 5,
      matchedFiles: scope.matchedFiles,
      writeScope,
      reason: '多文件重型实现，由 DSH 主力编码（限 35 步）+ 低耗审稿官把关'
    };
  }

  return {
    category: 'routine',
    primary: 'dsh',
    fallback: leastUsedAvailable(['antigravity', 'codex']),
    reviewMode: reviewHint.test(taskGoal) ? 'balanced' : 'precheck',
    readOnly,
    maxSteps: 20,
    wrapUpSteps: 4,
    matchedFiles: scope.matchedFiles,
    writeScope,
    reason: readOnly
      ? '常规问答/分析，由 DSH 直接处理（保留 AGY/Codex 5h 额度）'
      : '常规编码任务，由 DSH 独立短会话完成（限 20 步）+ 零额度本地预检'
  };
}

async function captureTree(run, projectDir, tmpDir) {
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
  const [nameStatus, rawDiff] = await Promise.all([
    execute(run, 'git', ['-c', 'core.quotePath=false', 'diff', '--name-status', '--no-renames', fromTree, toTree, '--', ...diffExcludes], projectDir),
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
  if (Buffer.byteLength(diff) > diffLimit) diff = `${Buffer.from(diff).subarray(0, diffLimit - 40).toString('utf8')}\n… diff 已截断（60KB）`;
  return { diff, fileCount: changedFiles.length, changedFiles, addedFiles, existingFiles, nameStatus: nameStatus.trim() };
}

function compactDigest(digestData, summaryText) {
  const lines = [];
  const outcome = digestData.result?.outcome || digestData.status?.outcome;
  if (outcome) lines.push(`outcome: ${outcome}`);
  lines.push(summaryText);
  const commands = digestData.evidence?.commands ?? [];
  if (commands.length) {
    lines.push('验证命令：');
    for (const cmd of commands.slice(-8)) {
      const status = cmd.ok === false ? `失败(exit ${cmd.exitCode ?? '?'})` : `ok(exit ${cmd.exitCode ?? 0})`;
      lines.push(`- ${String(cmd.command || '').slice(0, 160)} -> ${status}`);
      if (cmd.ok === false && cmd.output) lines.push(`  ${String(cmd.output).replace(/\s+/g, ' ').slice(0, 180)}`);
    }
  }
  const denials = digestData.evidence?.denials ?? [];
  if (denials.length) {
    lines.push('被拒绝工具调用：');
    for (const denial of denials.slice(-5)) lines.push(`- ${denial.tool}: ${String(denial.reason || '').slice(0, 160)}`);
  }
  return lines.join('\n');
}

function formatReviewReport(review) {
  const list = items => (items.length ? items.map(item => `- ${item}`).join('\n') : '- 无');
  return `1. 结论：${review.verdict}\n2. 发现的问题\n${list(review.issues)}\n3. 必须修改项\n${list(review.must_fix)}`;
}

async function runPreCheck(run, projectDir, taskGoal, taskDiff, roundDiff, readOnly = false) {
  const issues = [];
  if (!readOnly && taskDiff.fileCount === 0 && !/(检查|查看|分析|说明|解释|汇报|审计|review|check)/i.test(taskGoal)) {
    issues.push('未产生任何文件改动，请落实实际修改后重新提交。');
    return issues;
  }
  if (!/测试|test|spec/i.test(taskGoal)) {
    for (const file of roundDiff.addedFiles) {
      if (/(?:^|\/)(?:__tests__\/.*|.*\.(?:test|spec)\.[a-z0-9]+)$/i.test(file)) {
        issues.push(`禁止主动新增测试文件：${file}`);
      }
    }
  }
  for (const file of roundDiff.existingFiles) {
    const ext = extname(file).toLowerCase();
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      let err = '';
      try {
        await execute(run, process.execPath, ['--check', file], projectDir, undefined, chunk => { err += chunk; });
      } catch (error) {
        check(run);
        issues.push(`语法检查失败（${file}）：${(err || error.message).trim().slice(0, 240)}`);
      }
    } else if (ext === '.json') {
      try {
        JSON.parse(await readFile(resolve(projectDir, file), 'utf8'));
      } catch (error) {
        issues.push(`JSON 语法错误（${file}）：${error.message}`);
      }
    } else if (ext === '.py') {
      let err = '';
      try {
        await execute(run, 'python3', ['-B', '-c', 'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())', file], projectDir, undefined, chunk => { err += chunk; });
      } catch (error) {
        check(run);
        issues.push(`Python 语法检查失败（${file}）：${(err || error.message).trim().slice(0, 240)}`);
      }
    }
  }
  let currentFile = '';
  const flaggedFiles = new Set();
  for (const line of roundDiff.diff.split('\n')) {
    if (line.startsWith('+++ b/')) { currentFile = line.slice(6); continue; }
    if (!currentFile || flaggedFiles.has(currentFile) || !proseExts.has(extname(currentFile).toLowerCase())) continue;
    if (line.startsWith('+') && !line.startsWith('+++') && bannedProse.test(line)) {
      flaggedFiles.add(currentFile);
      issues.push(`${currentFile} 新增文案包含禁止套话或多余备注：${line.slice(1).trim().slice(0, 100)}`);
    }
  }
  return issues;
}

function formatBridgeEvent(row) {
  const parts = [row.type || row.kind || 'event'];
  if (row.tool || row.name) parts.push(row.tool || row.name);
  if (row.text) parts.push(String(row.text).replace(/\s+/g, ' ').slice(0, 200));
  else if (row.message) parts.push(String(row.message).replace(/\s+/g, ' ').slice(0, 200));
  return `[${parts[0]}] ${parts.slice(1).join(' ')}`.trim();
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
    return `[usage] in=${u.input_tokens ?? 0} cached=${u.cached_input_tokens ?? 0} out=${u.output_tokens ?? 0}`;
  }
  return null;
}

function buildDshNotes(projectMap, matchedFiles = [], extra = '') {
  const parts = [];
  if (matchedFiles.length) parts.push(`重点候选文件（优先直接定位，勿遍历无关目录）：${matchedFiles.join(', ')}`);
  if (projectMap?.card) parts.push(`项目结构缓存：\n${projectMap.card}`);
  if (extra) parts.push(extra);
  return parts.join('\n\n');
}

function buildDshPayload(chat, goal, options = {}) {
  const { projectMap, matchedFiles = [], writeScope = [chat.projectDir], maxSteps = 20, wrapUpSteps = 4, direct = false, extraNotes = '' } = options;
  return {
    id: `task-${randomUUID()}`,
    supervisor: 'Antigravity',
    ...(direct ? { mode: 'direct' } : {}),
    goal,
    cwd: chat.projectDir,
    plan: direct
      ? ['直接回应用户需求']
      : ['依据候选文件与项目卡片定位改动点', '完成简洁无 bug 的最小实现', '运行验证命令确认结果'],
    acceptance: direct
      ? ['直接准确回复用户']
      : ['满足全部明确要求，无多余备注或防御性代码', '验证通过并简洁汇报'],
    notes: buildDshNotes(projectMap, matchedFiles, extraNotes),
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

async function runDshJob(run, chat, goal, options = {}) {
  await ensureBridgeOnline(run);
  const taskPayload = buildDshPayload(chat, goal, options);
  const submitted = JSON.parse(await runBridge(run, ['submit', '--inline', JSON.stringify(taskPayload), '--json']));
  const jobId = submitted.accepted?.[0]?.id;
  if (!jobId) throw new Error('DSH 派工桥未返回任务 ID');
  run.jobId = jobId;
  run.jobIds = [jobId];
  run.dshState = 'queued';
  return jobId;
}

async function runDshBatch(run, chat, subtasks, projectMap) {
  await ensureBridgeOnline(run);
  const tasks = subtasks.map(sub => buildDshPayload(chat, sub.goal, {
    projectMap,
    matchedFiles: sub.matchedFiles,
    writeScope: sub.writeScope,
    maxSteps: 20,
    wrapUpSteps: 4
  }));
  const submitted = JSON.parse(await runBridge(run, ['submit', '--batch', '--inline', JSON.stringify({ tasks }), '--json']));
  const jobIds = (submitted.accepted ?? []).map(item => item.id).filter(Boolean);
  if (jobIds.length !== tasks.length) throw new Error('DSH 批量派工未全部入队');
  run.jobId = jobIds[0];
  run.jobIds = jobIds;
  run.dshState = 'queued';
  return jobIds;
}

async function waitRepairStart(run, jobId, previousAttempt) {
  const dir = bridgeJobDir(bridgeRoot, jobId);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    check(run);
    const status = await readStatus(bridgeRoot, jobId).catch(() => null);
    if (status && ((status.attempt ?? 1) > previousAttempt || status.state === 'running')) return;
    await waitJobActivity(dir, run.abort.signal, 400);
  }
  throw new Error(`等待 DSH 启动任务 ${jobId} 下一轮返工超时`);
}

async function waitDshJob(run, chat, jobId, options = {}) {
  const { round = 1, eventCursor: initialCursor = 0, tmpDir = null, prevTree = null, direct = false, label = '', collectDiff = true, silent = false } = options;
  let eventCursor = initialCursor;
  if (!run.jobIds?.includes(jobId)) run.jobIds = [...(run.jobIds || []), jobId];
  run.jobId = jobId;
  const tag = label ? `${label} · ` : '';
  const header = round > 1 ? `[bridge] repair round ${round} ${jobId}\n` : `[bridge] queued ${jobId}\n`;
  const pendingText = direct ? `正在回复（${jobId}）` : (round > 1 ? `${tag}正在返工（${jobId}，第 ${round} 轮）` : `${tag}正在执行（${jobId}）`);
  const working = silent ? null : putMessage(chat.id, { sender: 'dsh', text: pendingText, kind: 'dsh-run', jobId, logs: header });
  const dir = bridgeJobDir(bridgeRoot, jobId);
  let lastSnapshot = '';
  let finalStatus = null;

  for (;;) {
    check(run);
    const [status, progress, requests] = await Promise.all([
      readStatus(bridgeRoot, jobId).catch(() => null),
      readProgress(bridgeRoot, jobId),
      listCodexRequests(bridgeRoot, { jobId })
    ]);
    if (status) {
      finalStatus = status;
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
        for (const row of ev.events) chunk += `${formatBridgeEvent(row)}\n`;
      }
      if (!ev.hasMore) break;
    }
    if (working && chunk) appendMessageLog(chat.id, working.id, chunk);
    if (requests.length) {
      throw new Error(`DSH 任务 ${jobId} 请求额外桌面能力（${requests.map(r => r.id).join(', ')}），需人工响应。`);
    }
    if (status && isTerminal(status.state)) break;
    await waitJobActivity(dir, run.abort.signal, 1500);
  }
  check(run);
  run.jobIds = (run.jobIds || []).filter(id => id !== jobId);
  if (run.jobId === jobId) run.jobId = run.jobIds[0] || null;

  const digestData = JSON.parse(await runBridge(run, ['digest', jobId, '--json']));
  const totalTokens = digestData.evidence?.usage?.totalTokens || ((digestData.evidence?.usage?.inputTokens || 0) + (digestData.evidence?.usage?.outputTokens || 0));
  recordUsage('dsh', totalTokens);
  const summaryText = digestData.result?.summary || digestData.digest || `任务 ${jobId} 结束（${finalStatus.state}）`;
  const currTree = collectDiff && tmpDir ? await captureTree(run, chat.projectDir, tmpDir) : null;
  const roundDiff = currTree && prevTree
    ? await collectRangeDiff(run, chat.projectDir, prevTree, currTree)
    : { diff: '', fileCount: 0, changedFiles: [], addedFiles: [], existingFiles: [], nameStatus: '' };
  if (working) {
    const updateFields = { id: working.id, text: label ? `${label}\n${summaryText}` : summaryText };
    if (collectDiff && (!direct || roundDiff.fileCount > 0)) updateFields.diff = roundDiff.diff;
    putMessage(chat.id, updateFields);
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
    steps: digestData.status?.steps ?? run.step ?? 0,
    attempt: digestData.status?.attempt ?? round
  };
}

async function runCodexJson(run, chat, messageId, args, outFile, agentLabel) {
  let pendingLog = '';
  let lineBuffer = '';
  let sessionId = null;
  let usageTokens = 0;
  let errorLines = '';
  let logTimer = null;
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
            if (event.type === 'turn.completed' && event.usage) {
              usageTokens += (event.usage.input_tokens ?? 0) + (event.usage.output_tokens ?? 0);
            }
            if (event.type === 'error' || event.type === 'turn.failed') {
              errorLines += `${event.message || event.error?.message || raw}\n`;
            }
            const formatted = formatCodexEvent(event, agentLabel);
            if (formatted) pushLine(formatted);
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
    const quotaHit = detectQuotaError(`${error.message}\n${errorLines}`);
    if (quotaHit) {
      setCooldown('codex', quotaHit.minutes, quotaHit.reason);
      throw Object.assign(new Error(`Codex 触发 5h 限额：${error.message}`), { quotaExhausted: true, agent: 'codex' });
    }
    throw error;
  } finally {
    if (lineBuffer.trim()) pushLine(lineBuffer.trim().slice(0, 200));
    flushLog();
  }
  check(run);
  recordUsage('codex', usageTokens);
  const text = (await readFile(outFile, 'utf8')).trim();
  return { text, sessionId, usageTokens };
}

async function runAgy(run, chat, messageId, prompt, options = {}) {
  const { readOnly = false, conversationId = null, jsonSchema = null } = options;
  const args = [
    '--output-format', 'stream-json',
    '--model', defaultAgyModel,
    '--mode', readOnly ? 'plan' : 'accept-edits',
    ...(conversationId ? ['--conversation', conversationId] : []),
    ...(jsonSchema ? ['--json-schema', jsonSchema] : []),
    `-p=${prompt}`
  ];
  let pendingLog = '';
  let lineBuffer = '';
  let logTimer = null;
  let nextConversationId = conversationId;
  let streamedText = '';
  let finalText = '';
  let usageTokens = 0;
  let errorLines = '';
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
      run.abortError = new Error('Antigravity CLI（agy）尚未登录，请先在终端运行 /Applications/Gemini.app/Contents/Helpers/agy 完成一次登录。');
      signalGroup(child?.pid, 'SIGTERM');
      return true;
    }
    return false;
  };
  try {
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
            if (ev.event === 'init' && cid) {
              pushLine(`[session] ${cid}`);
            } else if (ev.event === 'step_update' && ev.step_update) {
              if (ev.step_update.text_delta) streamedText += ev.step_update.text_delta;
              if (ev.step_update.tool_name) pushLine(`[tool] ${ev.step_update.tool_name}`);
              else if (ev.step_update.step_type && !['user_input', 'agent_response'].includes(ev.step_update.step_type) && ev.step_update.state === 'ACTIVE') {
                pushLine(`[step] ${ev.step_update.step_type}`);
              }
            } else if (ev.event === 'result' && ev.result) {
              finalText = ev.result.response || ev.result.text || ev.result.output || finalText;
              const u = ev.result.usage;
              if (u) {
                usageTokens += (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
                pushLine(`[usage] in=${u.input_tokens ?? 0} cached=${u.cache_read_tokens ?? 0} out=${u.output_tokens ?? 0}`);
              }
              if (ev.result.status && ev.result.status !== 'SUCCESS') errorLines += `${ev.result.error || ev.result.status}\n`;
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
    const quotaHit = detectQuotaError(`${error.message}\n${errorLines}`);
    if (quotaHit) {
      setCooldown('antigravity', quotaHit.minutes, quotaHit.reason);
      throw Object.assign(new Error(`Antigravity 触发 5h 限额：${error.message}`), { quotaExhausted: true, agent: 'antigravity' });
    }
    throw error;
  } finally {
    if (lineBuffer.trim()) pushLine(lineBuffer.trim().slice(0, 200));
    flushLog();
  }
  check(run);
  recordUsage('antigravity', usageTokens);
  return { text: (finalText || streamedText).trim() || '执行完成', conversationId: nextConversationId, usageTokens };
}

function buildHandoffPack(prevAgent, taskGoal, projectMap, taskDiff, partialSummary = '') {
  return [
    '【跨 Agent 交接包】',
    `上一棒：${agentDisplay[prevAgent] || prevAgent}（额度冷却，自动接力）`,
    `原始目标：${taskGoal}`,
    `当前改动概览：\n${taskDiff?.nameStatus || '尚无文件改动'}`,
    partialSummary ? `上一棒进展：${partialSummary.slice(0, 500)}` : '',
    `项目结构：\n${projectMap.card}`,
    '请基于工作区现状直接完成剩余部分，勿重复扫描无关文件。'
  ].filter(Boolean).join('\n\n');
}

async function runSingleReview(run, chat, reviewer, tmpDir, schemaFile, round, jobLabel, taskGoal, digestBrief, reviewDiff, sessionState) {
  const resuming = Boolean(sessionState[reviewer]);
  const reviewPrompt = resuming
    ? `第 ${round} 轮返工复核。严禁修改任何文件，也不要重复通读未改动文件。请仅依据本轮增量 diff 核查上一轮 must_fix 是否全部修复、是否引入回归或多余备注/防御性文案，按 JSON schema 输出。\n\n本轮摘要：\n${digestBrief}\n\n本轮新增改动文件数：${reviewDiff.fileCount}\n${reviewDiff.diff}`
    : `你是只读测试与代码审核官（QA）。严禁修改任何文件。按可观察的验收条件核查正确性、边界条件、异常/状态流转与回归风险；UI/文档出现未要求小备注或防御性套话判 FAIL。按 JSON schema 返回 verdict(PASS/FAIL)、issues、must_fix。\n\n用户需求：\n${taskGoal}\n\n摘要（${jobLabel}，第 ${round} 轮）：\n${digestBrief}\n\n改动文件数：${reviewDiff.fileCount}\n${reviewDiff.diff}`;

  if (reviewer === 'codex') {
    updateState(chat.id, { stage: 'review', agents: { ...idleAgents(), codex: '审核中' } });
    putMessage(chat.id, { sender: 'antigravity', text: `@Codex 请${resuming ? '复核' : '审核'} ${jobLabel}${round > 1 ? `（第 ${round} 轮）` : ''}` });
    const reviewing = putMessage(chat.id, { sender: 'codex', text: round > 1 ? `正在复核（第 ${round} 轮）` : '正在审核', kind: 'codex-review', logs: '' });
    run.reviewTail = '';
    const reviewFile = join(tmpDir, `codex_review_${round}.json`);
    const baseArgs = ['exec', '-C', chat.projectDir, '-s', 'read-only', ...codexBaseConfig, '-c', `model_reasoning_effort="${defaultCodexEffort}"`];
    const args = resuming
      ? [...baseArgs, 'resume', sessionState.codex, '--json', '--output-schema', schemaFile, '-o', reviewFile, reviewPrompt]
      : [...baseArgs, '--json', '--output-schema', schemaFile, '-o', reviewFile, reviewPrompt];
    const { text: raw, sessionId } = await runCodexJson(run, chat, reviewing.id, args, reviewFile, '已生成审核结论');
    if (sessionId) sessionState.codex = sessionId;
    const review = JSON.parse(raw);
    const reviewText = formatReviewReport(review);
    putMessage(chat.id, { id: reviewing.id, text: reviewText, verdict: review.verdict });
    return { review, reviewText };
  }

  updateState(chat.id, { stage: 'review', agents: { ...idleAgents(), antigravity: '审核中' } });
  const reviewing = putMessage(chat.id, { sender: 'antigravity', text: round > 1 ? `正在复核（第 ${round} 轮）` : '正在审核', kind: 'antigravity-review', logs: '' });
  const { text: raw, conversationId } = await runAgy(run, chat, reviewing.id, reviewPrompt, {
    readOnly: true,
    conversationId: sessionState.antigravity || null,
    jsonSchema: schemaFile
  });
  if (conversationId) sessionState.antigravity = conversationId;
  const jsonText = raw.match(/\{[\s\S]*\}/)?.[0] || raw;
  const review = JSON.parse(jsonText);
  const reviewText = formatReviewReport(review);
  putMessage(chat.id, { id: reviewing.id, text: reviewText, verdict: review.verdict });
  return { review, reviewText };
}

async function runBalancedReview(run, chat, tmpDir, schemaFile, round, jobLabel, taskGoal, digestBrief, reviewDiff, sessionState, excludeAgent = null) {
  const candidates = leastUsedAvailable(['codex', 'antigravity'].filter(agent => agent !== excludeAgent));
  if (!candidates.length) {
    putMessage(chat.id, { sender: 'antigravity', text: '本地预检通过；Codex 与 Antigravity 均在冷却中，跳过额外模型审核直接交付。' });
    return { skipped: true, review: { verdict: 'PASS', issues: [], must_fix: [] }, reviewText: '预检通过（审稿位冷却中跳过）' };
  }
  for (const reviewer of candidates) {
    try {
      return await runSingleReview(run, chat, reviewer, tmpDir, schemaFile, round, jobLabel, taskGoal, digestBrief, reviewDiff, sessionState);
    } catch (error) {
      if (error.quotaExhausted) {
        putMessage(chat.id, { sender: 'antigravity', text: `${agentDisplay[reviewer]} 审核时触发 5h 限额，自动切换下一审核位。` });
        continue;
      }
      throw error;
    }
  }
  putMessage(chat.id, { sender: 'antigravity', text: '全部审稿位均触发 5h 限额冷却；本地预检已通过，直接交付。' });
  return { skipped: true, review: { verdict: 'PASS', issues: [], must_fix: [] }, reviewText: '预检通过（审稿位均限额）' };
}

async function runTriPartyDeliberation(run, chat, tmpDir, taskGoal, taskDiff, failureHistory) {
  updateState(chat.id, { stage: 'review', agents: { ...idleAgents(), antigravity: '审议中', dsh: '审议中', codex: '审议中' } });
  putMessage(chat.id, { sender: 'antigravity', text: `连续 ${maxRounds} 轮返工仍未通过，停止继续盲目返工，启动三方联合审议（评估是否建议调用 Astra / Carbon）。` });

  const brief = [
    `原始需求：${taskGoal}`,
    `当前改动文件：\n${taskDiff.nameStatus || '无'}`,
    `连续失败记录：\n${failureHistory.join('\n\n').slice(0, 1800)}`
  ].join('\n\n');

  const dshPrompt = `以下是连续返工未解决的任务简报。请从一线实现角度用不超过 120 字回答：1) 真正卡点是什么；2) 是否建议交给更强模型（Astra/Carbon）处理。\n\n${brief}`;
  const codexPrompt = `严禁改文件，勿扫全仓。仅依据下方简报用不超过 120 字给出严谨判断：1) 根因是什么；2) 是否建议用户升级调用 GPT-6.2-Astra 或 Carbon（给出明确结论和理由）。\n\n${brief}`;

  const bridgeOnline = await checkBridgeOnline(run).then(h => h.alive).catch(() => false);
  const [dshRes, codexRes] = await Promise.allSettled([
    bridgeOnline && isAgentAvailable('dsh')
      ? (async () => {
        const jid = await runDshJob(run, chat, dshPrompt, { direct: true, maxSteps: 6, wrapUpSteps: 2 });
        const r = await waitDshJob(run, chat, jid, { direct: true, collectDiff: false, silent: true });
        return r.summaryText;
      })()
      : Promise.reject(new Error('DSH 不可用或冷却中')),
    isAgentAvailable('codex')
      ? (async () => {
        const outFile = join(tmpDir, 'deliberate_codex.txt');
        const args = ['exec', '-C', chat.projectDir, '-s', 'read-only', ...codexBaseConfig, '-c', `model_reasoning_effort="${defaultCodexEffort}"`, '--json', '-o', outFile, codexPrompt];
        const r = await runCodexJson(run, chat, null, args, outFile, '审议完成');
        return r.text;
      })()
      : Promise.reject(new Error('Codex 冷却中'))
  ]);

  const dshOpinion = dshRes.status === 'fulfilled' ? dshRes.value : `（未参与：${dshRes.reason.message}）`;
  const codexOpinion = codexRes.status === 'fulfilled' ? codexRes.value : `（未参与：${codexRes.reason.message}）`;
  if (dshRes.status === 'fulfilled') putMessage(chat.id, { sender: 'dsh', text: `【审议意见】\n${dshOpinion}` });
  if (codexRes.status === 'fulfilled') putMessage(chat.id, { sender: 'codex', text: `【审议意见】\n${codexOpinion}` });

  let finalDecision = `【三方审议结论】\n- DSH：${dshOpinion.slice(0, 260)}\n- Codex：${codexOpinion.slice(0, 260)}\n- 建议：连续返工未收敛，建议升级调用 Astra（复杂逻辑/算法）或 Carbon（综合/设计架构）接手。`;
  if (isAgentAvailable('antigravity')) {
    try {
      const agyPrompt = `任务连续返工 ${maxRounds} 轮未通过。请结合以下简报与 DSH、Codex 意见，直接输出简洁结论（不超过 200 字，不写套话）：\n1. 核心卡点\n2. 明确建议：是否需要用户亲自调用 Astra（GPT-6.2-Astra）或 Carbon 来完成（二选一或建议拆小重做），并说明理由。\n\n${brief}\n\nDSH 意见：${dshOpinion}\nCodex 意见：${codexOpinion}`;
      const r = await runAgy(run, chat, null, agyPrompt, { readOnly: true });
      if (r.text) finalDecision = `【三方联合审议结论】\n${r.text}`;
    } catch {
      // fall back to synthesized summary above if Antigravity hits quota
    }
  }
  putMessage(chat.id, { sender: 'antigravity', text: finalDecision });
}

function selectBatchRepairTargets(batchMeta, issuesText) {
  const matched = batchMeta.filter(item =>
    item.subtask.matchedFiles.some(file => issuesText.includes(file) || issuesText.includes(basename(file))) ||
    item.subtask.writeScope.some(scopePath => issuesText.includes(basename(scopePath)))
  );
  return matched.length ? matched : batchMeta;
}

async function executeDirectSpecialist(run, chat, agent, tmpDir, baseTree, promptText, readOnly, prevSessionId = null) {
  if (agent === 'antigravity') {
    updateState(chat.id, { stage: 'coding', agents: { ...idleAgents(), antigravity: '处理中' } });
    const working = putMessage(chat.id, { sender: 'antigravity', text: '正在处理', kind: 'antigravity-run', logs: '' });
    const { text, conversationId } = await runAgy(run, chat, working.id, promptText, { readOnly, conversationId: prevSessionId });
    const currTree = await captureTree(run, chat.projectDir, tmpDir);
    const diff = await collectRangeDiff(run, chat.projectDir, baseTree, currTree);
    putMessage(chat.id, { id: working.id, text, ...(diff.fileCount > 0 ? { diff: diff.diff } : {}) });
    return { text, currTree, diff, sessionId: conversationId, messageId: working.id };
  }
  updateState(chat.id, { stage: 'coding', agents: { ...idleAgents(), codex: '处理中' } });
  const working = putMessage(chat.id, { sender: 'codex', text: '正在处理', kind: 'codex-run', logs: '' });
  run.reviewTail = '';
  const outFile = join(tmpDir, `codex_work_${randomUUID()}.txt`);
  const baseArgs = ['exec', '-C', chat.projectDir, '-s', readOnly ? 'read-only' : 'workspace-write', ...codexBaseConfig, '-c', `model_reasoning_effort="${defaultCodexEffort}"`];
  const args = prevSessionId
    ? [...baseArgs, 'resume', prevSessionId, '--json', '-o', outFile, promptText]
    : [...baseArgs, '--json', '-o', outFile, promptText];
  const { text, sessionId } = await runCodexJson(run, chat, working.id, args, outFile, '已完成');
  const currTree = await captureTree(run, chat.projectDir, tmpDir);
  const diff = await collectRangeDiff(run, chat.projectDir, baseTree, currTree);
  putMessage(chat.id, { id: working.id, text: text || '执行完成', ...(diff.fileCount > 0 ? { diff: diff.diff } : {}) });
  return { text: text || '执行完成', currTree, diff, sessionId, messageId: working.id };
}

async function pipeline(run, chat, prompt, taskGoal = prompt) {
  const tmpDir = `/tmp/dsh-codex-pipeline-${randomUUID()}`;
  try {
    await mkdir(tmpDir);
    const schemaFile = join(tmpDir, 'review-schema.json');
    await writeFile(schemaFile, JSON.stringify(reviewSchema));
    check(run);
    putMessage(chat.id, { sender: 'user', text: prompt });
    updateState(chat.id, { stage: 'dispatch', agents: { ...idleAgents(), antigravity: '评估中' } });

    const [baseTree, projectMap, bridgeHealth] = await Promise.all([
      captureTree(run, chat.projectDir, tmpDir),
      getProjectMap(run, chat.projectDir),
      checkBridgeOnline(run).catch(() => ({ alive: false }))
    ]);
    const triage = triageTask(taskGoal, chat.projectDir, projectMap);
    const rawOrder = [...new Set([triage.primary, ...(triage.fallback || []), 'dsh', 'antigravity', 'codex'])];
    const availableOrder = rawOrder.filter(agent => isAgentAvailable(agent) && (agent !== 'dsh' || bridgeHealth.alive));
    if (!availableOrder.length) {
      throw new Error('所有成员当前均在冷却中或桥接离线，请恢复任一成员冷却状态或启动 DSH 桌面应用后重试。');
    }

    let handoffNote = '';
    let lastDiff = { diff: '', fileCount: 0, changedFiles: [], addedFiles: [], existingFiles: [], nameStatus: '' };
    const failureHistory = [];
    const reviewSessions = {};

    for (let idx = 0; idx < availableOrder.length; idx++) {
      const executor = availableOrder[idx];
      const redirected = executor !== triage.primary;

      if (executor === 'dsh' && triage.category === 'batch' && !handoffNote) {
        try {
          updateState(chat.id, { stage: 'dispatch', agents: { ...idleAgents(), antigravity: '指挥中' } });
          const jobIds = await runDshBatch(run, chat, triage.subtasks, projectMap);
          const batchMeta = jobIds.map((jobId, i) => ({
            jobId,
            subtask: triage.subtasks[i],
            eventCursor: 0,
            attempt: 1,
            steps: 0,
            label: `子任务 ${i + 1}/${jobIds.length}`
          }));
          putMessage(chat.id, {
            sender: 'antigravity',
            text: `路由：${triage.reason}\n${batchMeta.map(item => `@DSH [${item.jobId}] ${item.label}：${item.subtask.goal.slice(0, 100)}`).join('\n')}`
          });

          let prevTree = baseTree;
          let reviewedTree = baseTree;
          let pendingItems = batchMeta;

          for (let round = 1; round <= maxRounds; round++) {
            run.round = round;
            updateState(chat.id, { stage: 'coding', agents: { ...idleAgents(), dsh: `并行编码中 (${pendingItems.length})` } });
            const results = await Promise.all(pendingItems.map(item => waitDshJob(run, chat, item.jobId, {
              round,
              eventCursor: item.eventCursor,
              label: item.label,
              collectDiff: false
            })));
            for (let i = 0; i < pendingItems.length; i++) {
              pendingItems[i].eventCursor = results[i].eventCursor;
              pendingItems[i].attempt = results[i].attempt;
              pendingItems[i].steps = results[i].steps;
            }
            const currTree = await captureTree(run, chat.projectDir, tmpDir);
            const roundDiff = await collectRangeDiff(run, chat.projectDir, prevTree, currTree);
            const taskDiff = round === 1 ? roundDiff : await collectRangeDiff(run, chat.projectDir, baseTree, currTree);
            prevTree = currTree;
            lastDiff = taskDiff;

            const preIssues = await runPreCheck(run, chat.projectDir, taskGoal, taskDiff, roundDiff);
            if (preIssues.length) {
              const preReport = preIssues.map(item => `- ${item}`).join('\n');
              failureHistory.push(`第 ${round} 轮本地预检未通过：\n${preReport}`);
              putMessage(chat.id, { sender: 'antigravity', text: `本地预检未通过（第 ${round} 轮）：\n${preReport}` });
              const targets = selectBatchRepairTargets(batchMeta, preReport);
              await Promise.all(targets.map(item => runBridge(run, ['review', item.jobId, 'changes_requested', preReport.slice(0, 1000)])));
              if (round < maxRounds) {
                updateState(chat.id, { stage: 'dispatch', agents: { ...idleAgents(), antigravity: '指挥中' } });
                putMessage(chat.id, { sender: 'antigravity', text: `@DSH [${targets.map(item => item.jobId).join(', ')}] 进入第 ${round + 1} 轮返工。` });
                await Promise.all(targets.map(item => runBridge(run, ['repair', item.jobId, `第 ${round} 轮本地预检未通过，请修复：\n\n${preReport}`, ...(item.steps >= freshRepairStepThreshold ? ['--fresh'] : [])])));
                run.jobIds = targets.map(item => item.jobId);
                await Promise.all(targets.map(item => waitRepairStart(run, item.jobId, item.attempt)));
                pendingItems = targets;
                continue;
              }
              await runTriPartyDeliberation(run, chat, tmpDir, taskGoal, taskDiff, failureHistory);
              updateState(chat.id, { stage: 'rejected', running: false, agents: idleAgents() });
              return;
            }

            const reviewDiff = reviewedTree === baseTree ? taskDiff : await collectRangeDiff(run, chat.projectDir, reviewedTree, currTree);
            const digestBrief = results.map((res, i) => `### ${pendingItems[i].label} (${res.jobId})\n${compactDigest(res.digestData, res.summaryText)}`).join('\n\n');
            const { review, reviewText } = await runBalancedReview(
              run, chat, tmpDir, schemaFile, round, `并行批次(${jobIds.length}个任务)`, taskGoal, digestBrief, reviewDiff, reviewSessions, 'dsh'
            );
            reviewedTree = currTree;

            if (review.verdict === 'PASS') {
              await Promise.all(batchMeta.map(item => runBridge(run, ['review', item.jobId, 'accepted', reviewText.slice(0, 1000)])));
              updateState(chat.id, { stage: 'done', running: false, agents: idleAgents() });
              putMessage(chat.id, { sender: 'antigravity', text: `验收通过：并行 ${batchMeta.length} 个 DSH 子任务完成${round > 1 ? `（第 ${round} 轮）` : ''}。` });
              return;
            }

            const fixes = (review.must_fix.length ? review.must_fix : review.issues).map(item => `- ${item}`).join('\n');
            failureHistory.push(`第 ${round} 轮审核未通过：\n${fixes}`);
            const targets = selectBatchRepairTargets(batchMeta, fixes);
            await Promise.all(targets.map(item => runBridge(run, ['review', item.jobId, 'changes_requested', reviewText.slice(0, 1000)])));
            if (round < maxRounds) {
              updateState(chat.id, { stage: 'dispatch', agents: { ...idleAgents(), antigravity: '指挥中' } });
              putMessage(chat.id, { sender: 'antigravity', text: `@DSH [${targets.map(item => item.jobId).join(', ')}] 进入第 ${round + 1} 轮返工。` });
              await Promise.all(targets.map(item => runBridge(run, ['repair', item.jobId, `第 ${round} 轮审核未通过，请逐项修复并重新验证：\n\n${fixes}`, ...(item.steps >= freshRepairStepThreshold ? ['--fresh'] : [])])));
              run.jobIds = targets.map(item => item.jobId);
              await Promise.all(targets.map(item => waitRepairStart(run, item.jobId, item.attempt)));
              pendingItems = targets;
              continue;
            }
            await runTriPartyDeliberation(run, chat, tmpDir, taskGoal, taskDiff, failureHistory);
            updateState(chat.id, { stage: 'rejected', running: false, agents: idleAgents() });
            return;
          }
          return;
        } catch (error) {
          if (error.quotaExhausted && idx + 1 < availableOrder.length) {
            const currTree = await captureTree(run, chat.projectDir, tmpDir);
            lastDiff = await collectRangeDiff(run, chat.projectDir, baseTree, currTree);
            handoffNote = buildHandoffPack('dsh', taskGoal, projectMap, lastDiff, error.message);
            putMessage(chat.id, { sender: 'antigravity', text: `DSH 触发限额已进入冷却，携带交接包切换至 ${agentDisplay[availableOrder[idx + 1]]}。` });
            continue;
          }
          throw error;
        }
      }

      if (executor === 'dsh') {
        try {
          updateState(chat.id, { stage: 'dispatch', agents: { ...idleAgents(), antigravity: '指挥中' } });
          const jobId = await runDshJob(run, chat, taskGoal, {
            projectMap,
            matchedFiles: triage.matchedFiles,
            writeScope: triage.writeScope || [chat.projectDir],
            maxSteps: triage.maxSteps ?? 20,
            wrapUpSteps: triage.wrapUpSteps ?? 4,
            direct: triage.readOnly,
            extraNotes: handoffNote
          });
          putMessage(chat.id, {
            sender: 'antigravity',
            text: `路由：${triage.reason}${redirected ? `（${agentDisplay[triage.primary]} 冷却中，切至 DSH）` : ''}\n@DSH [${jobId}] ${taskGoal.replace(/\s+/g, ' ').slice(0, 180)}`
          });

          let eventCursor = 0;
          let prevTree = baseTree;
          let reviewedTree = baseTree;

          for (let round = 1; round <= maxRounds; round++) {
            run.round = round;
            updateState(chat.id, { stage: 'coding', agents: { ...idleAgents(), dsh: '编码中' } });
            const result = await waitDshJob(run, chat, jobId, { round, eventCursor, tmpDir, prevTree, direct: triage.readOnly });
            eventCursor = result.eventCursor;
            const { digestData, summaryText, currTree, roundDiff, attempt, steps } = result;
            prevTree = currTree;

            const taskDiff = round === 1 ? roundDiff : await collectRangeDiff(run, chat.projectDir, baseTree, currTree);
            lastDiff = taskDiff;
            const preIssues = await runPreCheck(run, chat.projectDir, taskGoal, taskDiff, roundDiff, triage.readOnly);
            if (preIssues.length) {
              const preReport = preIssues.map(item => `- ${item}`).join('\n');
              failureHistory.push(`第 ${round} 轮本地预检未通过：\n${preReport}`);
              putMessage(chat.id, { sender: 'antigravity', text: `本地预检未通过（第 ${round} 轮）：\n${preReport}` });
              await runBridge(run, ['review', jobId, 'changes_requested', preReport.slice(0, 1000)]);
              if (round < maxRounds) {
                updateState(chat.id, { stage: 'dispatch', agents: { ...idleAgents(), antigravity: '指挥中' } });
                putMessage(chat.id, { sender: 'antigravity', text: `@DSH [${jobId}] 进入第 ${round + 1} 轮返工。` });
                await runBridge(run, ['repair', jobId, `第 ${round} 轮本地预检未通过，请直接修复：\n\n${preReport}`, ...(steps >= freshRepairStepThreshold ? ['--fresh'] : [])]);
                run.jobId = jobId;
                run.jobIds = [jobId];
                await waitRepairStart(run, jobId, attempt);
                continue;
              }
              await runTriPartyDeliberation(run, chat, tmpDir, taskGoal, taskDiff, failureHistory);
              updateState(chat.id, { stage: 'rejected', running: false, agents: idleAgents() });
              return;
            }

            if (triage.reviewMode === 'precheck') {
              await runBridge(run, ['review', jobId, 'accepted', '本地预检通过']);
              updateState(chat.id, { stage: 'done', running: false, agents: idleAgents() });
              putMessage(chat.id, { sender: 'antigravity', text: `本地预检通过：DSH 任务 ${jobId} 已完成${round > 1 ? `（第 ${round} 轮）` : ''}。` });
              return;
            }

            const reviewDiff = reviewedTree === baseTree ? taskDiff : await collectRangeDiff(run, chat.projectDir, reviewedTree, currTree);
            const digestBrief = compactDigest(digestData, summaryText);
            const { review, reviewText } = await runBalancedReview(
              run, chat, tmpDir, schemaFile, round, `任务 ${jobId}`, taskGoal, digestBrief, reviewDiff, reviewSessions, 'dsh'
            );
            reviewedTree = currTree;

            updateState(chat.id, { stage: 'review', agents: { ...idleAgents(), antigravity: '验收中' } });
            await runBridge(run, ['review', jobId, review.verdict === 'PASS' ? 'accepted' : 'changes_requested', reviewText.slice(0, 1000)]);

            if (review.verdict === 'PASS') {
              updateState(chat.id, { stage: 'done', running: false, agents: idleAgents() });
              putMessage(chat.id, { sender: 'antigravity', text: `验收通过：DSH 任务 ${jobId}${round > 1 ? `（第 ${round} 轮）` : ''}。` });
              return;
            }

            const fixes = (review.must_fix.length ? review.must_fix : review.issues).map(item => `- ${item}`).join('\n');
            failureHistory.push(`第 ${round} 轮审核未通过：\n${fixes}`);
            if (round < maxRounds) {
              updateState(chat.id, { stage: 'dispatch', agents: { ...idleAgents(), antigravity: '指挥中' } });
              putMessage(chat.id, { sender: 'antigravity', text: `@DSH [${jobId}] 进入第 ${round + 1} 轮返工。` });
              await runBridge(run, ['repair', jobId, `第 ${round} 轮审核未通过，请逐项修复并重新验证：\n\n${fixes}`, ...(steps >= freshRepairStepThreshold ? ['--fresh'] : [])]);
              run.jobId = jobId;
              run.jobIds = [jobId];
              await waitRepairStart(run, jobId, attempt);
              continue;
            }
            await runTriPartyDeliberation(run, chat, tmpDir, taskGoal, taskDiff, failureHistory);
            updateState(chat.id, { stage: 'rejected', running: false, agents: idleAgents() });
            return;
          }
          return;
        } catch (error) {
          if (error.quotaExhausted && idx + 1 < availableOrder.length) {
            const currTree = await captureTree(run, chat.projectDir, tmpDir);
            lastDiff = await collectRangeDiff(run, chat.projectDir, baseTree, currTree);
            handoffNote = buildHandoffPack('dsh', taskGoal, projectMap, lastDiff, error.message);
            putMessage(chat.id, { sender: 'antigravity', text: `DSH 触发限额已进入冷却，携带交接包切换至 ${agentDisplay[availableOrder[idx + 1]]}。` });
            continue;
          }
          throw error;
        }
      }

      // Specialist execution: Antigravity (UI/prose) or Codex (rigor), or failover target
      try {
        putMessage(chat.id, {
          sender: 'antigravity',
          text: `路由：${triage.reason}${redirected ? `（${agentDisplay[triage.primary]} 不可用/冷却中，切至 ${agentDisplay[executor]}）` : ''}`
        });
        let prevTree = baseTree;
        let reviewedTree = baseTree;
        let specialistSession = null;

        for (let round = 1; round <= maxRounds; round++) {
          run.round = round;
          const workPrompt = round === 1
            ? `${handoffNote ? `${handoffNote}\n\n` : ''}${taskGoal}\n\n编码要求：只做满足需求的最小实现；仅在边界做校验；不吞异常；不加未要求的备注、helper text、防御性套话或测试文件。\n${triage.matchedFiles.length ? `重点候选文件：${triage.matchedFiles.join(', ')}\n` : ''}${handoffNote ? '' : `\n${projectMap.card}`}`
            : `第 ${round} 轮返工：请直接修复以下问题并重新验证，勿重做无关部分：\n\n${failureHistory.at(-1)}`;

          const res = await executeDirectSpecialist(run, chat, executor, tmpDir, prevTree, workPrompt, triage.readOnly, round > 1 ? specialistSession : null);
          specialistSession = res.sessionId;
          const roundDiff = res.diff;
          const taskDiff = round === 1 ? roundDiff : await collectRangeDiff(run, chat.projectDir, baseTree, res.currTree);
          prevTree = res.currTree;
          lastDiff = taskDiff;

          const preIssues = await runPreCheck(run, chat.projectDir, taskGoal, taskDiff, roundDiff, triage.readOnly);
          if (preIssues.length) {
            const preReport = preIssues.map(item => `- ${item}`).join('\n');
            failureHistory.push(`第 ${round} 轮本地预检未通过：\n${preReport}`);
            putMessage(chat.id, { sender: 'antigravity', text: `本地预检未通过（第 ${round} 轮）：\n${preReport}` });
            if (round < maxRounds) continue;
            await runTriPartyDeliberation(run, chat, tmpDir, taskGoal, taskDiff, failureHistory);
            updateState(chat.id, { stage: 'rejected', running: false, agents: idleAgents() });
            return;
          }

          if (triage.reviewMode === 'precheck' || triage.readOnly) {
            updateState(chat.id, { stage: 'done', running: false, agents: idleAgents() });
            return;
          }

          const reviewDiff = reviewedTree === baseTree ? taskDiff : await collectRangeDiff(run, chat.projectDir, reviewedTree, res.currTree);
          const { review } = await runBalancedReview(
            run, chat, tmpDir, schemaFile, round, `${agentDisplay[executor]} 改动`, taskGoal, res.text.slice(0, 1200), reviewDiff, reviewSessions, executor
          );
          reviewedTree = res.currTree;
          if (review.verdict === 'PASS') {
            updateState(chat.id, { stage: 'done', running: false, agents: idleAgents() });
            putMessage(chat.id, { sender: 'antigravity', text: `验收通过：${agentDisplay[executor]} 完成交付${round > 1 ? `（第 ${round} 轮）` : ''}。` });
            return;
          }
          const fixes = (review.must_fix.length ? review.must_fix : review.issues).map(item => `- ${item}`).join('\n');
          failureHistory.push(`第 ${round} 轮审核未通过：\n${fixes}`);
          if (round < maxRounds) continue;
          await runTriPartyDeliberation(run, chat, tmpDir, taskGoal, taskDiff, failureHistory);
          updateState(chat.id, { stage: 'rejected', running: false, agents: idleAgents() });
          return;
        }
        return;
      } catch (error) {
        if (error.quotaExhausted && idx + 1 < availableOrder.length) {
          const currTree = await captureTree(run, chat.projectDir, tmpDir);
          lastDiff = await collectRangeDiff(run, chat.projectDir, baseTree, currTree);
          handoffNote = buildHandoffPack(executor, taskGoal, projectMap, lastDiff, error.message);
          putMessage(chat.id, { sender: 'antigravity', text: `${agentDisplay[executor]} 触发 5h 限额已进入冷却，携带交接包自动切换至 ${agentDisplay[availableOrder[idx + 1]]}。` });
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    console.error(`[pipeline ${chat.id}]`, error);
    putMessage(chat.id, { sender: 'antigravity', text: error.message, kind: 'error' });
    updateState(chat.id, { stage: run.stopped ? 'stopped' : 'error', running: false, agents: idleAgents() });
  } finally {
    runs.delete(chat.id);
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function directPipeline(run, chat, agent, prompt, taskBody) {
  const tmpDir = `/tmp/direct-${agent}-${randomUUID()}`;
  let activeMessageId = null;
  try {
    await mkdir(tmpDir);
    check(run);
    putMessage(chat.id, { sender: 'user', text: prompt });
    const baseTree = await captureTree(run, chat.projectDir, tmpDir);
    const sessions = chat.directSessions || {};
    const turns = Number(sessions[`${agent}Turns`]) || 0;
    const rotate = turns >= maxDirectTurns;

    if (agent === 'dsh') {
      updateState(chat.id, { stage: 'coding', agents: { ...idleAgents(), dsh: '回复中' } });
      await ensureBridgeOnline(run);
      const prevJobId = rotate ? null : sessions.dsh;
      let jobId = null;
      let attempt = 1;
      let startCursor = 0;
      if (prevJobId) {
        const status = await readStatus(bridgeRoot, prevJobId).catch(() => null);
        if (status && resumableDshStates.has(status.state)) {
          attempt = status.attempt ?? 1;
          startCursor = sessions.dshCursor || 0;
          await runBridge(run, ['repair', prevJobId, taskBody]);
          run.jobId = prevJobId;
          run.jobIds = [prevJobId];
          await waitRepairStart(run, prevJobId, attempt);
          jobId = prevJobId;
        }
      }
      if (!jobId) {
        const projectMap = await getProjectMap(run, chat.projectDir);
        const scope = matchScope(taskBody, chat.projectDir, projectMap.files);
        jobId = await runDshJob(run, chat, taskBody, { projectMap, matchedFiles: scope.matchedFiles, direct: true, maxSteps: 20, wrapUpSteps: 4 });
      }
      const res = await waitDshJob(run, chat, jobId, {
        round: prevJobId === jobId ? attempt + 1 : 1,
        eventCursor: startCursor,
        tmpDir,
        prevTree: baseTree,
        direct: true
      });
      updateState(chat.id, {
        stage: 'done',
        running: false,
        agents: idleAgents(),
        directSessions: { ...sessions, dsh: jobId, dshCursor: res.eventCursor, dshTurns: prevJobId === jobId ? turns + 1 : 1 }
      });
      return;
    }

    if (agent === 'antigravity') {
      updateState(chat.id, { stage: 'dispatch', agents: { ...idleAgents(), antigravity: '回复中' } });
      const replying = putMessage(chat.id, { sender: 'antigravity', text: '正在回复', kind: 'antigravity-run', logs: '' });
      activeMessageId = replying.id;
      const prevConv = rotate ? null : (sessions.antigravity || null);
      const bodyWithMap = prevConv ? taskBody : `${taskBody}\n\n${(await getProjectMap(run, chat.projectDir)).card}`;
      const { text, conversationId } = await runAgy(run, chat, replying.id, bodyWithMap, { conversationId: prevConv });
      const currTree = await captureTree(run, chat.projectDir, tmpDir);
      const diff = await collectRangeDiff(run, chat.projectDir, baseTree, currTree);
      putMessage(chat.id, { id: replying.id, text, ...(diff.fileCount > 0 ? { diff: diff.diff } : {}) });
      activeMessageId = null;
      updateState(chat.id, {
        stage: 'done',
        running: false,
        agents: idleAgents(),
        ...(conversationId ? { directSessions: { ...sessions, antigravity: conversationId, antigravityTurns: prevConv ? turns + 1 : 1 } } : {})
      });
      return;
    }

    updateState(chat.id, { stage: 'review', agents: { ...idleAgents(), codex: '回复中' } });
    const replying = putMessage(chat.id, { sender: 'codex', text: '正在回复', kind: 'codex-run', logs: '' });
    activeMessageId = replying.id;
    run.reviewTail = '';
    const replyFile = join(tmpDir, 'codex_reply.txt');
    const prevSession = rotate ? null : (sessions.codex || null);
    const promptBody = prevSession ? taskBody : `${taskBody}\n\n${(await getProjectMap(run, chat.projectDir)).card}`;
    const baseArgs = ['exec', '-C', chat.projectDir, '-s', 'workspace-write', ...codexBaseConfig, '-c', `model_reasoning_effort="${defaultCodexEffort}"`];
    const args = prevSession
      ? [...baseArgs, 'resume', prevSession, '--json', '-o', replyFile, promptBody]
      : [...baseArgs, '--json', '-o', replyFile, promptBody];

    const { text: replyText, sessionId } = await runCodexJson(run, chat, replying.id, args, replyFile, '已生成回复');
    const currTree = await captureTree(run, chat.projectDir, tmpDir);
    const diff = await collectRangeDiff(run, chat.projectDir, baseTree, currTree);
    putMessage(chat.id, { id: replying.id, text: replyText || '执行完成', ...(diff.fileCount > 0 ? { diff: diff.diff } : {}) });
    activeMessageId = null;
    updateState(chat.id, {
      stage: 'done',
      running: false,
      agents: idleAgents(),
      ...(sessionId ? { directSessions: { ...sessions, codex: sessionId, codexTurns: prevSession ? turns + 1 : 1 } } : {})
    });
  } catch (error) {
    console.error(`[direct ${agent} ${chat.id}]`, error);
    if (activeMessageId) putMessage(chat.id, { id: activeMessageId, text: error.message, kind: 'error' });
    else putMessage(chat.id, { sender: agent, text: error.message, kind: 'error' });
    updateState(chat.id, { stage: run.stopped ? 'stopped' : 'error', running: false, agents: idleAgents() });
  } finally {
    runs.delete(chat.id);
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function startRun(chatId, prompt, taskGoal = prompt) {
  const chat = getChat(chatId);
  if (runs.has(chatId) || chat.running) return false;
  const run = { stopped: false, abort: new AbortController(), abortError: null, child: null, startedAt: Date.now(), jobId: null, jobIds: [], dshState: null, step: 0, lastTool: '', reviewTail: '', promise: null };
  runs.set(chatId, run);
  updateState(chatId, { running: true, stage: 'dispatch', agents: idleAgents() });
  run.promise = pipeline(run, chat, prompt, taskGoal);
  return true;
}

export function startDirectRun(chatId, agent, prompt, taskBody) {
  const chat = getChat(chatId);
  if (runs.has(chatId) || chat.running) return false;
  const run = { stopped: false, abort: new AbortController(), abortError: null, child: null, startedAt: Date.now(), jobId: null, jobIds: [], dshState: null, step: 0, lastTool: '', reviewTail: '', promise: null };
  runs.set(chatId, run);
  updateState(chatId, { running: true, stage: agent === 'dsh' ? 'coding' : agent === 'antigravity' ? 'dispatch' : 'review', agents: idleAgents() });
  run.promise = directPipeline(run, chat, agent, prompt, taskBody);
  return true;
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
  if (!body || statusPattern.test(body)) return { mode: 'status', targets, body };
  if (targets.length === 1) {
    return { mode: 'direct', agent: targets[0], targets, body };
  }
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
  const k = info.tokens5h >= 1000 ? `${Math.round(info.tokens5h / 1000)}k` : String(info.tokens5h);
  const cool = info.cooled ? `冷却至 ${new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(info.cooldownUntil))}` : '可用';
  return `5h 统计：${info.calls5h} 次 / ${k} tokens（${cool}）`;
}

async function agentStatus(chat, agent, snapshotAgents, gitCache) {
  const bridge = async (args, codes = [0]) => {
    const { exitCode, stdout } = await bridgeExec([...args, '--json']);
    if (!codes.includes(exitCode)) throw new Error(`bridge 退出 (${exitCode})`);
    return JSON.parse(stdout);
  };
  const gitStatus = () => (gitCache.status ??= execute({}, 'git', ['status', '--short'], chat.projectDir));
  const gitBranch = () => (gitCache.branch ??= execute({}, 'git', ['branch', '--show-current'], chat.projectDir));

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
    for (const id of run?.jobIds || []) chatJobIds.add(id);
    if (run?.jobId) chatJobIds.add(run.jobId);
    const chatQuestions = questions.filter(row => chatJobIds.has(row.id));
    const lines = [
      `桥接${health.alive ? '在线' : '离线'}，PID ${health.pid ?? '无'}，并发 ${health.activeCount}/${health.maxConcurrent}，排队 ${health.queued}，待回答 ${chatQuestions.length}`,
      formatQuotaLine('dsh')
    ];
    const history = chat.messages.findLast(message => message.kind === 'dsh-run');
    const historicalId = messageJobId(history) || [...chatJobIds].at(-1);
    const activeIds = health.activeTasks.map(task => (typeof task === 'string' ? task : task.id)).filter(id => chatJobIds.has(id));
    const ids = [...new Set([...(run?.jobIds || []), run?.jobId, ...activeIds, historicalId].filter(Boolean))];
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
    const run = runs.get(chat.id);
    const review = chat.messages.findLast(message => message.sender === 'codex' && message.verdict);
    return [
      `CLI：${version}，模型：${defaultCodexModel} (${defaultCodexEffort})，本群状态：${snapshotAgents.codex}`,
      formatQuotaLine('codex'),
      ...(chat.running && chat.stage === 'review' ? [`审核日志：${run?.reviewTail?.trim() || '等待审核输出'}`] : []),
      review ? `最近审核：${review.verdict}\n${review.text.slice(0, 600)}` : '本群无 Codex 审核结论',
      `项目：${chat.projectDir}，未提交文件 ${status.trim().split('\n').filter(Boolean).length} 个`
    ].join('\n');
  }
  const [branch, status] = await Promise.all([gitBranch(), gitStatus()]);
  const run = runs.get(chat.id);
  const record = chat.messages.findLast(message => message.verdict || message.kind === 'error');
  return [
    `模型：${defaultAgyModel}，本群阶段：${chat.stage}，${chat.running ? '运行中' : '未运行'}`,
    formatQuotaLine('antigravity'),
    ...(chat.running && run ? [`任务：${run.jobIds?.length > 1 ? `并行 ${run.jobIds.length} 个` : (run.jobId || '派工中')}${run.round ? `（第 ${run.round} 轮）` : ''}，已耗时 ${Math.floor((Date.now() - run.startedAt) / 1000)} 秒`] : []),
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
  if (!pid) return;
  try { process.kill(-pid, name); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

export async function stopRun(chatId) {
  const run = runs.get(chatId);
  if (!run) return getChat(chatId);
  run.stopped = true;
  run.abort.abort();
  const ids = [...new Set([...(run.jobIds || []), run.jobId].filter(Boolean))];
  const pid = run.child?.pid;
  signalGroup(pid, 'SIGTERM');
  if (pid) setTimeout(() => signalGroup(pid, 'SIGKILL'), 1500).unref();
  if (ids.length) {
    await Promise.all(ids.map(id => bridgeExec(['cancel', id]).catch(() => {})));
  }
  await run.promise;
  return getChat(chatId);
}

export async function stopAll() {
  await Promise.all([...runs.keys()].map(stopRun));
}
