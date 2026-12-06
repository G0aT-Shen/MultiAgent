import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getChat, idleAgents, putMessage, updateState } from './store.js';

const codex = '/Users/hanyangshen/Desktop/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const claude = '/Users/hanyangshen/.local/bin/claude';
const runs = new Map();
const diffLimit = 60 * 1024;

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
    child.stdout.on('data', chunk => { if (!onData && stdout.length < outputLimit) stdout += chunk.slice(0, outputLimit - stdout.length); onData?.(chunk); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-12000); onData?.(chunk); });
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
  let fileCount = 0;
  for (let i = 0; i < paths.length; i++) {
    if (!paths[i]) continue;
    fileCount++;
    if (/[RC]/.test(paths[i].slice(0, 2))) i++;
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
  return { diff, fileCount };
}

async function pipeline(run, chat, prompt) {
  let logTimer;
  try {
    const tmpDir = `/tmp/codex-claude-pipeline-${randomUUID()}`;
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
    const wrappedPrompt = `请在当前项目中实现以下用户需求：\n\n${prompt}\n\n只做满足需求的必要改动。不要添加未要求的备注、helper text、副标题解释、卡片角标小字、输入框下方提示或空状态长文案。禁止防御性表达、免责声明、套话和重复总结。不要主动编写测试文件。完成后简洁报告实际改动和实际验证结果。`;
    try {
      await execute(run, codex, ['exec', '-C', chat.projectDir, '-s', 'workspace-write', '-c', 'mcp_servers.node_repl.enabled=false', '-c', 'notify=[]', '-c', 'model_reasoning_effort="medium"', '-o', join(tmpDir, 'codex_report.txt'), wrappedPrompt], chat.projectDir, chunk => {
        logs = (logs + chunk).slice(-100000);
        if (!logTimer) logTimer = setTimeout(flush, 250);
      });
    } finally {
      flush();
    }
    check(run);
    const report = await readFile(join(tmpDir, 'codex_report.txt'), 'utf8');
    const { diff, fileCount } = await collectDiff(run, chat.projectDir);
    putMessage(chat.id, { id: working.id, text: report.trim() || '执行完成', diff });
    updateState(chat.id, { stage: 'review', agents: { ...idleAgents(), claude: '审核中' } });
    putMessage(chat.id, { sender: 'antigravity', text: '@Claude 请审核本次改动' });
    const reviewPrompt = `你是代码审核者。依据用户需求、实现报告和 git diff 审核正确性、缺陷和遗漏。凡涉及 UI/网页/文档时，出现未要求的小备注、多余文字、防御性表达直接判 FAIL 并标明文件与行号。仅输出以下三项：\n1. 结论(PASS/FAIL)\n2. 发现的问题\n3. 必须修改项\n第一项必须明确写 PASS 或 FAIL。\n\n用户需求：\n${prompt}\n\n实现报告：\n${report}\n\n改动文件数：${fileCount}\n${diff}`;
    const output = await execute(run, claude, ['-p', '--tools', '', '--no-session-persistence', '--output-format', 'json', reviewPrompt], tmpDir);
    check(run);
    const review = JSON.parse(output);
    if (review.is_error) throw new Error(`Claude 审核失败：${review.result}`);
    if (typeof review.result !== 'string') throw new Error('Claude 未返回审核文本');
    const conclusionLine = review.result.split('\n').find(line => /1[.、．)）]\s*(?:\*\*)?结论/.test(line));
    const conclusion = conclusionLine?.replace(/[（(]PASS\s*\/\s*FAIL[)）]/gi, '').match(/\b(PASS|FAIL)\b/i)?.[1]?.toUpperCase();
    if (!conclusion) throw new Error(`Claude 未返回有效审核结论\n${review.result}`);
    putMessage(chat.id, { sender: 'claude', text: review.result, kind: 'claude-review', verdict: conclusion });
    updateState(chat.id, { stage: 'done', running: false, agents: idleAgents() });
    putMessage(chat.id, { sender: 'antigravity', text: `审核 ${conclusion}，改动 ${fileCount} 个文件。` });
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

function signal(child, name) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, name); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

export async function stopRun(chatId) {
  const run = runs.get(chatId);
  if (!run) return getChat(chatId);
  run.stopped = true;
  const child = run.child;
  signal(child, 'SIGTERM');
  const timer = setTimeout(() => signal(child, 'SIGKILL'), 1500);
  try { await run.promise; }
  finally { clearTimeout(timer); }
  return getChat(chatId);
}

export async function stopAll() {
  await Promise.all([...runs.keys()].map(stopRun));
}
