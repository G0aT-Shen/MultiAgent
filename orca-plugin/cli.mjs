import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { codexFlags, reviewEffort } from './policy.ts'
import { isQuotaError } from './memory.mjs'

const execute = promisify(execFile)
const cli = ['/Applications/Orca.app/Contents/Resources/bin/orca',
  join(homedir(), 'Applications/Orca.app/Contents/Resources/bin/orca')].find(p => existsSync(p)) || 'orca'
const codexCandidates = [
  join(homedir(), 'Desktop/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  join(homedir(), 'Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
  join(homedir(), '.local/bin/codex'),
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex'
]

export function reviewEnv() {
  const existing = (process.env.PATH || '').split(delimiter).filter(Boolean)
  const extras = [dirname(process.execPath), join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']
    .filter(p => p && !existing.includes(p))
  return { ...process.env, PATH: [...existing, ...extras].join(delimiter) }
}

// Orca's CLI parser treats values starting with "--" after "--text" as separate flags.
export function formatOrcaArgs(args) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--text' && i + 1 < args.length) out.push('--text=' + args[++i])
    else out.push(args[i])
  }
  return out
}

// Never interpolate a shell command or expose raw process errors containing the prompt.
export async function call(...args) {
  let stdout
  const envArgs = args[0] === 'account' ? [] : ['--environment', 'local']
  try {
    const result = await execute(cli, [...formatOrcaArgs(args), ...envArgs, '--json'], {
      cwd: homedir(), timeout: 45000, maxBuffer: 2 * 1024 * 1024
    })
    stdout = result.stdout
  } catch (err) {
    // agent wait also returns a JSON result on timeout (2) and unproven (1).
    stdout = err.stdout
  }
  let payload
  try { payload = JSON.parse(stdout) } catch { throw new Error('Orca CLI 暂未返回有效回执。') }
  if (!payload.ok || !payload.result) {
    throw new Error('Orca ' + args[0] + ' ' + args[1] + ' · ' + (payload.error?.code || '未成功'))
  }
  return payload.result
}

function runBoundedProcess(bin, args, timeoutMs, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, { env, stdio: ['pipe', 'ignore', 'pipe'] })
    let settled = false, timedOut = false, killTimer, stderrText = ''
    child.stderr?.on('data', chunk => {
      stderrText += chunk.toString('utf8')
      if (stderrText.length > 4096) stderrText = stderrText.slice(-4096)
    })
    const finish = error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      if (error) reject(error)
      else resolvePromise()
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, 2000)
      killTimer.unref?.()
    }, timeoutMs)
    timer.unref?.()
    child.on('error', error => {
      if (['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) {
        finish(Object.assign(new Error('Codex 只读验收器不可用，请检查 CODEX_BIN。'), { code: 'codex_unavailable' }))
      } else {
        finish(new Error('Codex 只读验收进程失败。'))
      }
    })
    child.on('close', (code, signal) => {
      if (timedOut) finish(new Error('Codex 只读验收超时。'))
      else if (code !== 0 || signal) {
        if (isQuotaError(stderrText)) {
          finish(Object.assign(new Error('Codex 账号额度受限。'), { code: 'codex_quota_exceeded' }))
        } else {
          finish(new Error('Codex 只读验收进程失败。'))
        }
      } else finish()
    })
    // Codex appends piped stdin to the prompt and waits for EOF.
    child.stdin?.end()
  })
}

export async function runCodexReadOnlyReview({ worktreePath, prompt, schema, timeoutMs = 600000 }) {
  const bin = process.env.CODEX_BIN || codexCandidates.find(p => existsSync(p)) || 'codex'
  const temp = await mkdtemp(join(tmpdir(), 'multiagent-review-'))
  const schemaFile = join(temp, 'schema.json'), outFile = join(temp, 'verdict.json')
  try {
    await writeFile(schemaFile, JSON.stringify(schema))
    const safePrompt = prompt.startsWith('-') ? '\n' + prompt : prompt
    await runBoundedProcess(bin, ['exec', '-s', 'read-only', '-C', worktreePath, '--ephemeral',
      ...codexFlags(reviewEffort), '--output-schema', schemaFile, '-o', outFile, safePrompt],
      timeoutMs, reviewEnv())
    try {
      return JSON.parse(await readFile(outFile, 'utf8'))
    } catch {
      throw new Error('验收证据缺失或结果无法核验。')
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
