import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getChat, idleAgents, putMessage, updateState } from './store.js';

const bridgeCli = '/Users/hanyangshen/杂活/dsh-codex-bridge/cli.mjs';
const codex = '/Users/hanyangshen/Desktop/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const runs = new Map();
const diffLimit = 60 * 1024;

function check(run) {
  if (run.stopped) throw new Error('任务已手动停止');
}

function execute(run, command, args, cwd, onStdout, onStderr, allowedCodes = [0], outputLimit = Infinity) {
  check(run);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    run.child = child;
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (!onStdout && stdout.length < outputLimit) stdout += chunk.slice(0, outputLimit - stdout.length);
      onStdout?.(chunk);
    });
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-12000);
      onStderr?.(chunk);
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

async function runBridge(run, args, allowedCodes = [0]) {
  const out = await execute(run, process.execPath, [bridgeCli, ...args], '/tmp', undefined, undefined, allowedCodes);
  return out.trim();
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
  const head = await execute(run, 'git', ['rev-parse', '--verify', 'HEAD'], projectDir, undefined, undefined, [0, 128]);
  if (head.trim()) {
    diff += await execute(run, 'git', ['diff', '--no-ext-diff', '--no-color', 'HEAD', '--'], projectDir, undefined, undefined, [0], diffLimit);
  } else {
    diff += await execute(run, 'git', ['diff', '--no-ext-diff', '--no-color', '--'], projectDir, undefined, undefined, [0], diffLimit);
    diff += await execute(run, 'git', ['diff', '--cached', '--no-ext-diff', '--no-color', '--'], projectDir, undefined, undefined, [0], diffLimit);
  }
  const untracked = await execute(run, 'git', ['ls-files', '--others', '--exclude-standard', '-z'], projectDir);
  for (const file of untracked.split('\0').filter(Boolean)) {
    if (Buffer.byteLength(diff) > diffLimit) break;
    diff += await execute(run, 'git', ['diff', '--no-index', '--no-ext-diff', '--no-color', '--', '/dev/null', file], projectDir, undefined, undefined, [0, 1], diffLimit);
  }
  if (Buffer.byteLength(diff) > diffLimit) diff = `${Buffer.from(diff).subarray(0, diffLimit - 40).toString('utf8')}\n… diff 已截断（60KB）`;
  return { diff, fileCount };
}

function parseVerdict(reviewText) {
  const section = reviewText.match(/1[.、．)）]\s*(?:\*\*)?结论([\s\S]*?)(?=\n\s*2[.、．)）]|$)/)?.[1];
  if (!section) return null;
  const cleaned = section.replace(/[（(]\s*PASS\s*\/\s*FAIL\s*[)）]/gi, '');
  const matches = [...new Set([...cleaned.matchAll(/\b(PASS|FAIL)\b/gi)].map(item => item[1].toUpperCase()))];
  return matches.length === 1 ? matches[0] : null;
}

function formatBridgeEvent(row) {
  const parts = [row.type || row.kind || 'event'];
  if (row.tool || row.name) parts.push(row.tool || row.name);
  if (row.text) parts.push(String(row.text).replace(/\s+/g, ' ').slice(0, 200));
  else if (row.message) parts.push(String(row.message).replace(/\s+/g, ' ').slice(0, 200));
  return `[${parts[0]}] ${parts.slice(1).join(' ')}`.trim();
}

async function pipeline(run, chat, prompt) {
  let logTimer;
  try {
    const tmpDir = `/tmp/dsh-codex-pipeline-${randomUUID()}`;
    await mkdir(tmpDir);
    check(run);
    putMessage(chat.id, { sender: 'user', text: prompt });
    updateState(chat.id, { stage: 'dispatch', agents: { ...idleAgents(), antigravity: '指挥中' } });

    const health = JSON.parse(await runBridge(run, ['health', '--json'], [0, 2]));
    if (!health.alive) throw new Error('桌面 DSH 派工桥离线，请先打开 DeepSeek Harness 桌面应用。');

    const taskPayload = {
      goal: prompt,
      cwd: chat.projectDir,
      notes: '只做满足需求的必要改动。不要添加未要求的备注、helper text、副标题解释、卡片角标小字、输入框下方提示或空状态长文案。禁止防御性表达、免责声明、套话和重复总结。不要主动编写测试文件。',
      writeScope: [chat.projectDir],
      authorization: { network: false, install: false, commit: false, push: false, publish: false, delete: false, credentials: false }
    };
    const submitted = JSON.parse(await runBridge(run, ['submit', '--inline', JSON.stringify(taskPayload), '--json']));
    const jobId = submitted.accepted?.[0]?.id;
    if (!jobId) throw new Error('DSH 派工桥未返回任务 ID');
    run.jobId = jobId;

    putMessage(chat.id, { sender: 'antigravity', text: `@DSH [${jobId}] ${prompt.replace(/\s+/g, ' ').slice(0, 180)}` });

    updateState(chat.id, { stage: 'coding', agents: { ...idleAgents(), dsh: '编码中' } });
    const working = putMessage(chat.id, { sender: 'dsh', text: `正在执行（${jobId}）`, kind: 'dsh-run', logs: `[bridge] queued ${jobId}\n` });
    let dshLogs = `[bridge] queued ${jobId}\n`;
    let eventCursor = 0;
    let lastSnapshot = '';
    const pushDshLog = line => {
      if (!line) return;
      dshLogs = (dshLogs + line + '\n').slice(-100000);
      putMessage(chat.id, { id: working.id, logs: dshLogs });
    };

    let watchData;
    for (;;) {
      check(run);
      const rawWatch = await runBridge(run, ['watch', jobId, '--timeout', '3', '--json'], [0, 2]);
      watchData = JSON.parse(rawWatch);
      const snap = `${watchData.state}|${watchData.progress?.step ?? watchData.steps ?? 0}|${watchData.progress?.lastTool ?? ''}`;
      if (snap !== lastSnapshot) {
        lastSnapshot = snap;
        pushDshLog(`[status] ${watchData.state} step=${watchData.progress?.step ?? watchData.steps ?? 0}${watchData.progress?.lastTool ? ` tool=${watchData.progress.lastTool}` : ''}`);
      }
      try {
        const evRaw = await runBridge(run, ['events', jobId, '--cursor', String(eventCursor), '-n', '40']);
        const ev = JSON.parse(evRaw);
        if (typeof ev.nextCursor === 'number') eventCursor = ev.nextCursor;
        if (Array.isArray(ev.events) && ev.events.length) {
          for (const row of ev.events) dshLogs = (dshLogs + formatBridgeEvent(row) + '\n').slice(-100000);
          putMessage(chat.id, { id: working.id, logs: dshLogs });
        }
      } catch {
        // events.jsonl 尚未落盘时继续等待
      }
      if (watchData.requests?.length) {
        throw new Error(`DSH 任务 ${jobId} 请求额外桌面能力（${watchData.requests.map(r => r.id).join(', ')}），需人工响应。`);
      }
      if (watchData.terminal) break;
    }
    check(run);

    const digestData = JSON.parse(await runBridge(run, ['digest', jobId, '--json']));
    const summaryText = digestData.result?.summary || digestData.digest || `任务 ${jobId} 结束（${watchData.state}）`;
    const { diff, fileCount } = await collectDiff(run, chat.projectDir);
    putMessage(chat.id, { id: working.id, text: summaryText, diff });

    if (watchData.state !== 'completed') {
      throw new Error(`DSH 任务 ${jobId} 未完成（状态：${watchData.state}）`);
    }

    updateState(chat.id, { stage: 'review', agents: { ...idleAgents(), codex: '审核中' } });
    putMessage(chat.id, { sender: 'antigravity', text: `@Codex 请审核 DSH 任务 ${jobId} 的改动并出具审核报告` });
    const reviewing = putMessage(chat.id, { sender: 'codex', text: '正在审核', kind: 'codex-review', logs: '' });
    let codexLogs = '';
    const flushCodex = () => {
      clearTimeout(logTimer);
      logTimer = null;
      putMessage(chat.id, { id: reviewing.id, logs: codexLogs });
    };
    const reviewPrompt = `你是只读代码与文案审核官。严禁修改任何文件。请依据用户需求、DSH 桥接审查包（digest）和 git diff 审核正确性、缺陷与遗漏。凡涉及 UI/网页/文档时，出现未要求的小备注、多余文字、防御性表达直接判 FAIL 并标明文件与行号。仅输出以下三项：\n1. 结论(PASS/FAIL)\n2. 发现的问题\n3. 必须修改项\n第一项必须明确写 PASS 或 FAIL。\n\n用户需求：\n${prompt}\n\nDSH 审查包（${jobId}）：\n${digestData.digest || summaryText}\n\n改动文件数：${fileCount}\n${diff}`;
    const reviewFile = join(tmpDir, 'codex_review.txt');
    try {
      await execute(
        run,
        codex,
        ['exec', '-C', chat.projectDir, '-s', 'read-only', '-c', 'mcp_servers.node_repl.enabled=false', '-c', 'notify=[]', '-c', 'model_reasoning_effort="medium"', '-o', reviewFile, reviewPrompt],
        chat.projectDir,
        chunk => {
          codexLogs = (codexLogs + chunk).slice(-100000);
          if (!logTimer) logTimer = setTimeout(flushCodex, 250);
        },
        chunk => {
          codexLogs = (codexLogs + chunk).slice(-100000);
          if (!logTimer) logTimer = setTimeout(flushCodex, 250);
        }
      );
    } finally {
      flushCodex();
    }
    check(run);
    const reviewText = (await readFile(reviewFile, 'utf8')).trim();
    if (!reviewText) throw new Error('Codex 未返回审核报告');
    const conclusion = parseVerdict(reviewText);
    if (!conclusion) throw new Error(`Codex 未返回唯一有效审核结论\n${reviewText}`);
    putMessage(chat.id, { id: reviewing.id, text: reviewText, verdict: conclusion });

    await runBridge(run, ['review', jobId, conclusion === 'PASS' ? 'accepted' : 'changes_requested', reviewText.slice(0, 1000)]);
    run.jobId = null;

    if (conclusion === 'PASS') {
      updateState(chat.id, { stage: 'done', running: false, agents: idleAgents() });
      putMessage(chat.id, { sender: 'antigravity', text: `统筹验收通过：DSH 任务 ${jobId} 经 Codex 审核 PASS，改动 ${fileCount} 个文件，已回写 bridge review accepted。` });
    } else {
      updateState(chat.id, { stage: 'rejected', running: false, agents: idleAgents() });
      putMessage(chat.id, { sender: 'antigravity', text: `统筹验收未通过：DSH 任务 ${jobId} 经 Codex 审核 FAIL，改动 ${fileCount} 个文件，已回写 changes_requested。`, kind: 'error' });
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
  const run = { stopped: false, child: null, jobId: null, promise: null };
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
  const jobId = run.jobId;
  const pid = run.child?.pid;
  signalGroup(pid, 'SIGTERM');
  if (pid) setTimeout(() => signalGroup(pid, 'SIGKILL'), 1500).unref();
  if (jobId) {
    spawn(process.execPath, [bridgeCli, 'cancel', jobId], { cwd: '/tmp', stdio: 'ignore' }).unref();
  }
  await run.promise;
  return getChat(chatId);
}

export async function stopAll() {
  await Promise.all([...runs.keys()].map(stopRun));
}
