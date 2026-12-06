import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getChat, idleAgents, putMessage, updateState } from './store.js';

const codex = '/Users/hanyangshen/Desktop/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const runs = new Map();
const diffLimit = 60 * 1024;
const forbiddenText = /(值得注意的是|需要说明的是|需要注意的是|免责声明|按\s*Enter\s*发送|Shift\+Enter\s*换行)/i;

function check(run) {
  if (run.stopped) throw new Error('任务已手动停止');
}

function execute(run, command, args, cwd, onData, allowedCodes = [0], outputLimit = Infinity) {
  check(run);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    run.child = child;
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (!onData && stdout.length < outputLimit) stdout += chunk.slice(0, outputLimit - stdout.length);
      onData?.(chunk);
    });
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-12000);
      onData?.(chunk);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (run.child === child) run.child = null;
      if (run.stopped) reject(new Error('任务已手动停止'));
      else if (!allowedCodes.includes(code)) reject(new Error(`${command.split('/').at(-1)} 退出 (${signal || code})${stderr ? `\n${stderr}` : ''}`));
      else resolve(stdout);
    });
  });
}

async function collectDiff(run, projectDir) {
  const status = await execute(run, 'git', ['status', '--short', '--untracked-files=all'], projectDir);
  const entries = await execute(run, 'git', ['status', '--porcelain', '--untracked-files=all', '-z'], projectDir);
  const paths = entries.split('\0');
  const changedFiles = [];
  for (let i = 0; i < paths.length; i++) {
    if (!paths[i]) continue;
    const code = paths[i].slice(0, 2);
    const file = paths[i].slice(3);
    if (!code.includes('D')) changedFiles.push(file);
    if (/[RC]/.test(code)) i++;
  }
  let diff = `git status --short\n${status}\n`;
  const head = await execute(run, 'git', ['rev-parse', '--verify', 'HEAD'], projectDir, undefined, [0, 128]);
  if (head.trim()) {
    diff += await execute(run, 'git', ['diff', '--no-ext-diff', '--no-color', 'HEAD', '--'], projectDir, undefined, [0], diffLimit);
  } else {
    diff += await execute(run, 'git', ['diff', '--no-ext-diff', '--no-color', '--'], projectDir, undefined, [0], diffLimit);
    diff += await execute(run, 'git', ['diff', '--cached', '--no-ext-diff', '--no-color', '--'], projectDir, undefined, [0], diffLimit);
  }
  const untracked = await execute(run, 'git', ['ls-files', '--others', '--exclude-standard', '-z'], projectDir);
  for (const file of untracked.split('\0').filter(Boolean)) {
    if (Buffer.byteLength(diff) > diffLimit) break;
    diff += await execute(run, 'git', ['diff', '--no-index', '--no-ext-diff', '--no-color', '--', '/dev/null', file], projectDir, undefined, [0, 1], diffLimit);
  }
  if (Buffer.byteLength(diff) > diffLimit) diff = `${Buffer.from(diff).subarray(0, diffLimit - 40).toString('utf8')}\n… diff 已截断（60KB）`;
  return { diff, changedFiles, fileCount: changedFiles.length };
}

async function reviewChanges(run, projectDir, changedFiles, diff) {
  const issues = [];
  const checkedJs = [];
  for (const file of changedFiles) {
    if (!/\.(?:m?js|cjs)$/.test(file)) continue;
    try {
      await execute(run, process.execPath, ['--check', file], projectDir);
      checkedJs.push(file);
    } catch (error) {
      issues.push(`语法检查失败（${file}）：${error.message.trim()}`);
    }
  }
  let currentFile = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) currentFile = line.slice(6);
    else if (line.startsWith('+') && !line.startsWith('+++')) {
      const hit = line.slice(1).match(forbiddenText);
      if (hit) issues.push(`疑似多余/防御性文案（${currentFile || 'diff'}）：命中「${hit[0]}」`);
    }
  }
  const verdict = issues.length ? 'FAIL' : 'PASS';
  const lines = [
    `1. 结论：${verdict}`,
    `2. 检查摘要：改动 ${changedFiles.length} 个文件${checkedJs.length ? `，\`node --check\` 通过 ${checkedJs.length} 个 JS 文件` : ''}。`,
    issues.length ? `3. 发现的问题：\n${issues.map(item => `- ${item}`).join('\n')}` : '3. 发现的问题：无'
  ];
  return { verdict, text: lines.join('\n') };
}

async function pipeline(run, chat, prompt) {
  let logTimer;
  try {
    const tmpDir = `/tmp/antigravity-codex-pipeline-${randomUUID()}`;
    await mkdir(tmpDir);
    check(run);
    putMessage(chat.id, { sender: 'user', text: prompt });
    updateState(chat.id, { stage: 'dispatch', agents: { ...idleAgents(), antigravity: '指挥中' } });
    putMessage(chat.id, { sender: 'antigravity', text: `@Codex ${prompt.replace(/\s+/g, ' ').slice(0, 180)}` });

    updateState(chat.id, { stage: 'coding', agents: { ...idleAgents(), codex: '编码中' } });
    const working = putMessage(chat.id, { sender: 'codex', text: '正在执行', kind: 'codex-run', logs: '' });
    let logs = '';
    const flush = () => {
      clearTimeout(logTimer);
      logTimer = null;
      putMessage(chat.id, { id: working.id, logs });
    };
    const wrappedPrompt = `请在当前项目中处理以下用户需求：\n\n${prompt}\n\n只做满足需求的必要改动。不要添加未要求的备注、helper text、副标题解释、卡片角标小字、输入框下方提示或空状态长文案。禁止防御性表达、免责声明、套话和重复总结。不要主动编写测试文件。完成后简洁报告结果和实际验证命令输出。`;
    try {
      await execute(
        run,
        codex,
        ['exec', '-C', chat.projectDir, '-s', 'workspace-write', '-c', 'mcp_servers.node_repl.enabled=false', '-c', 'notify=[]', '-c', 'model_reasoning_effort="medium"', '-o', join(tmpDir, 'codex_report.txt'), wrappedPrompt],
        chat.projectDir,
        chunk => {
          logs = (logs + chunk).slice(-100000);
          if (!logTimer) logTimer = setTimeout(flush, 250);
        }
      );
    } finally {
      flush();
    }
    check(run);
    const report = (await readFile(join(tmpDir, 'codex_report.txt'), 'utf8')).trim();
    const { diff, changedFiles, fileCount } = await collectDiff(run, chat.projectDir);
    putMessage(chat.id, { id: working.id, text: report || '执行完成', diff });

    updateState(chat.id, { stage: 'review', agents: { ...idleAgents(), antigravity: '审核中' } });
    const review = await reviewChanges(run, chat.projectDir, changedFiles, diff);
    putMessage(chat.id, { sender: 'antigravity', text: review.text, kind: 'antigravity-review', verdict: review.verdict });

    if (review.verdict === 'PASS') {
      updateState(chat.id, { stage: 'done', running: false, agents: idleAgents() });
    } else {
      updateState(chat.id, { stage: 'rejected', running: false, agents: idleAgents() });
    }
  } catch (error) {
    console.error(`[pipeline ${chat.id}]`, error);
    putMessage(chat.id, { sender: 'antigravity', text: error.message, kind: 'error' });
    updateState(chat.id, { stage: run.stopped ? 'stopped' : 'error', running: false, agents: idleAgents() });
  } finally {
    clearTimeout(logTimer);
    runs.delete(chat.id);
  }
}

export function startRun(chatId, prompt) {
  const chat = getChat(chatId);
  if (runs.has(chatId) || chat.running) return false;
  const run = { stopped: false, child: null, promise: null };
  runs.set(chatId, run);
  updateState(chatId, { running: true, stage: 'dispatch', agents: idleAgents() });
  run.promise = pipeline(run, chat, prompt);
  return true;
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
  const pid = run.child?.pid;
  signalGroup(pid, 'SIGTERM');
  if (pid) setTimeout(() => signalGroup(pid, 'SIGKILL'), 1500).unref();
  await run.promise;
  return getChat(chatId);
}

export async function stopAll() {
  await Promise.all([...runs.keys()].map(stopRun));
}
