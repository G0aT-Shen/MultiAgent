import { spawn } from 'node:child_process'
import { reviewEnv } from './cli.mjs'
import { extractSingleJsonObject, invalidReview, parseValidatedTestCommand } from './collab.mjs'
import { capUtf8, isQuotaError } from './memory.mjs'

export { isQuotaError }

const ROTATABLE_PROVIDERS = new Set(['codex', 'antigravity', 'claude', 'opencode', 'devin'])
const MAX_OUTPUT_BYTES = 16 * 1024
const ZERO_TEST_PATTERN = /skipping running files|\bno\s+tests?\s+(?:ran|run|found|to\s+run)\b|no\s+test\s+files\s+found|\[no test files\]|collected\s+0\s+items/i

export async function tryRotateAccount({ cli, agent, attemptedAccounts }) {
  if (!ROTATABLE_PROVIDERS.has(agent)) return { rotated: false }
  let listed
  try {
    listed = await cli('account', 'list', '--agent', agent)
  } catch {
    return { rotated: false }
  }
  const accounts = Array.isArray(listed?.accounts) ? listed.accounts : []
  if (!accounts.length) return { rotated: false }
  const idOf = acct => acct?.id || acct?.accountId || acct?.email || acct?.label || ''
  for (const activeId of [listed?.activeAccountIdsByRuntime?.host, listed?.activeAccountId, listed?.selectedAccountId]) {
    if (typeof activeId === 'string' && activeId) attemptedAccounts.add(activeId)
  }
  for (const acct of accounts) {
    const id = idOf(acct)
    if (id && (acct.active || acct.selected || acct.current)) attemptedAccounts.add(id)
  }
  const candidate = accounts.find(acct => {
    const id = idOf(acct)
    return id && !attemptedAccounts.has(id) &&
      acct.needsSignIn !== true && acct.available !== false && acct.disabled !== true
  })
  if (!candidate) return { rotated: false }
  const nextId = idOf(candidate)
  try {
    await cli('account', 'select', '--agent', agent, '--account', nextId)
  } catch {
    return { rotated: false }
  }
  attemptedAccounts.add(nextId)
  return { rotated: true, accountId: nextId, label: candidate.label || candidate.email || nextId }
}

function lastMatchCount(text, patterns) {
  let bestIndex = -1
  let bestValue = null
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const idx = m.index ?? -1
      if (idx >= bestIndex) {
        bestIndex = idx
        bestValue = Number(m[1])
      }
    }
  }
  return bestValue
}

function tailUtf8(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text
  const chars = Array.from(text)
  let used = 0
  let start = chars.length
  while (start > 0) {
    const bytes = Buffer.byteLength(chars[start - 1])
    if (used + bytes > maxBytes) break
    used += bytes
    start--
  }
  return chars.slice(start).join('')
}

function parseTestCounts(output) {
  const cargoMatches = [...output.matchAll(/test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*\d+\s+ignored;/gi)]
  if (cargoMatches.length) {
    let passedCount = 0, failedCount = 0
    for (const m of cargoMatches) {
      passedCount += Number(m[1])
      failedCount += Number(m[2])
    }
    return { passedCount, failedCount, cancelledCount: 0 }
  }
  const passed = lastMatchCount(output, [
    /(?:ℹ|#)\s*pass\s+(\d+)\b/gi,
    /\b(\d+)\s+(?:tests?\s+)?passed\b/gi,
    /\bpass(?:ed)?\s*[:=]\s*(\d+)\b/gi
  ])
  const failed = lastMatchCount(output, [
    /(?:ℹ|#)\s*fail\s+(\d+)\b/gi,
    /\b(\d+)\s+(?:tests?\s+)?(?:failed|failing|failures?)\b/gi,
    /\bfail(?:ed|ures)?\s*[:=]\s*(\d+)\b/gi
  ]) ?? 0
  const cancelled = lastMatchCount(output, [
    /(?:ℹ|#)\s*cancelled\s+(\d+)\b/gi,
    /\b(\d+)\s+(?:tests?\s+)?(?:cancelled|canceled)\b/gi,
    /\bcancell?ed\s*[:=]\s*(\d+)\b/gi
  ]) ?? 0
  let passedCount = passed
  if (passedCount === null) {
    const unittestMatch = /\bRan\s+([1-9]\d*)\s+tests?\b[\s\S]*?\r?\nOK\b/.exec(output)
    if (unittestMatch && failed === 0) {
      passedCount = Number(unittestMatch[1])
    } else {
      const goPkgs = (output.match(/^ok\s+\S+\s+(?:\d+(?:\.\d+)?(?:ms|s|m)|\(cached\))/gm) || []).length
      const ticks = (output.match(/^(?:\s*[✔✓]|\s*ok\s+\d+\b|\s*---\s+PASS:\s)/gm) || []).length
      passedCount = Math.max(ticks, goPkgs)
    }
  }
  if (passedCount === 0 && failed === 0 && cancelled === 0 && ZERO_TEST_PATTERN.test(output)) {
    return { passedCount: 0, failedCount: 0, cancelledCount: 0 }
  }
  return { passedCount, failedCount: failed, cancelledCount: cancelled }
}

export async function runLocalTestCommand({ worktreePath, testCommand, timeoutMs = 120000 }) {
  const { cmd, bin, args } = parseValidatedTestCommand(testCommand)
  return new Promise(resolve => {
    let settled = false
    let timedOut = false
    let killTimer
    let out = ''
    const append = chunk => {
      out = tailUtf8(out + chunk.toString('utf8'), MAX_OUTPUT_BYTES)
    }
    const finish = (exitCode, spawnError) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      if (spawnError) {
        const msg = spawnError.code || spawnError.message || 'spawn failed'
        resolve({
          testCommand: cmd,
          testStatus: 'blocked',
          testExitCode: -1,
          passedCount: 0,
          failedCount: 0,
          cancelledCount: 0,
          testEvidence: `BLOCKED: ${cmd} 无法启动 (${msg})`,
          outputExcerpt: tailUtf8(out || msg, 3072)
        })
        return
      }
      if (timedOut) {
        resolve({
          testCommand: cmd,
          testStatus: 'failed',
          testExitCode: 124,
          passedCount: 0,
          failedCount: 1,
          cancelledCount: 0,
          testEvidence: `${cmd}\nexit code 124: 0 passed, 1 failed, 0 cancelled (timed out)`,
          outputExcerpt: tailUtf8(out, 3072)
        })
        return
      }
      const counts = parseTestCounts(out)
      const testExitCode = exitCode ?? 1
      if (testExitCode === 0 && counts.passedCount === 0 && counts.failedCount === 0 && counts.cancelledCount === 0) {
        resolve({
          testCommand: cmd,
          testStatus: 'blocked',
          testExitCode: -1,
          passedCount: 0,
          failedCount: 0,
          cancelledCount: 0,
          testEvidence: `BLOCKED: ${cmd} 未检测到任何已通过用例`,
          outputExcerpt: tailUtf8(out, 3072)
        })
        return
      }
      const ok = testExitCode === 0 && counts.passedCount >= 1 && counts.failedCount === 0 && counts.cancelledCount === 0
      const testStatus = ok ? 'passed' : 'failed'
      const testEvidence = `${cmd}\nexit code ${testExitCode}: ${counts.passedCount} passed, ${counts.failedCount} failed, ${counts.cancelledCount} cancelled`
      resolve({
        testCommand: cmd,
        testStatus,
        testExitCode,
        passedCount: counts.passedCount,
        failedCount: counts.failedCount,
        cancelledCount: counts.cancelledCount,
        testEvidence,
        outputExcerpt: tailUtf8(out, 3072)
      })
    }
    const env = reviewEnv()
    delete env.NODE_TEST_CONTEXT
    const child = spawn(bin, args, {
      cwd: worktreePath,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, 2000)
      killTimer.unref?.()
    }, timeoutMs)
    timer.unref?.()
    child.on('error', err => finish(-1, err))
    child.on('close', (code, signal) => finish(signal ? 1 : (code ?? 1), null))
  })
}

export function buildFallbackReviewerPrompt({
  taskId, round, goal, allowedPaths, acceptanceCriteria, testCommand, changedFiles, decision, localTest, browserEvidence
}) {
  const input = {
    taskId, round, goal, allowedPaths, acceptanceCriteria, testCommand, changedFiles,
    localTest: {
      testCommand: localTest.testCommand,
      testStatus: localTest.testStatus,
      testExitCode: localTest.testExitCode,
      passedCount: localTest.passedCount,
      failedCount: localTest.failedCount,
      cancelledCount: localTest.cancelledCount,
      testEvidence: localTest.testEvidence
    }
  }
  if (typeof decision === 'string' && decision.trim()) input.decision = decision.trim()
  const lines = [
    '只读降级验收模式：禁止修改任何文件、禁止暂存或提交 Git，仅核查 changedFiles 与 acceptanceCriteria。',
    '插件已直接执行 testCommand，请结合下方 localTest 结果核对代码改动，只返回单个 JSON 对象。',
    'JSON 必须严格包含字段：taskId, round, verdict("PASS"|"FAIL"), summary, findings, checkedFiles, testCommand, testStatus, testExitCode, passedCount, failedCount, cancelledCount, testEvidence。',
    'localTest 非 passed 时必须返回 FAIL；只围绕 changedFiles 与验收标准判断，不输出额外解释或环境变量。',
    JSON.stringify(input)
  ]
  if (localTest.outputExcerpt) {
    lines.push('测试输出摘录：\n' + capUtf8(localTest.outputExcerpt, 2048))
  }
  if (browserEvidence?.digest) {
    lines.push('UI 预览核验摘要：\n' + capUtf8(browserEvidence.digest, 4096))
  }
  return lines.join('\n')
}

export function reconcileFallbackVerdict({ rawReply, taskId, round, testCommand, localTest }) {
  const parsed = extractSingleJsonObject(rawReply)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(invalidReview)
  if (parsed.taskId !== taskId || parsed.round !== round) throw new Error(invalidReview)
  if (parsed.verdict !== 'PASS' && parsed.verdict !== 'FAIL') throw new Error(invalidReview)
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) throw new Error(invalidReview)
  if (!Array.isArray(parsed.findings) || !parsed.findings.every(f => typeof f === 'string' && f.trim())) {
    throw new Error(invalidReview)
  }
  if (!Array.isArray(parsed.checkedFiles) || !parsed.checkedFiles.every(f => typeof f === 'string' && f.trim())) {
    throw new Error(invalidReview)
  }
  const planned = testCommand.trim()
  const findings = parsed.findings.map(f => f.trim())
  let verdict = parsed.verdict
  if (localTest.testStatus !== 'passed') {
    verdict = 'FAIL'
    if (!findings.length) {
      findings.push(localTest.testStatus === 'blocked'
        ? localTest.testEvidence
        : `本地测试未通过（退出码 ${localTest.testExitCode}）。`)
    }
  }
  return {
    taskId,
    round,
    verdict,
    summary: parsed.summary.trim(),
    findings,
    checkedFiles: parsed.checkedFiles,
    testCommand: planned,
    testStatus: localTest.testStatus,
    testExitCode: localTest.testExitCode,
    passedCount: localTest.passedCount,
    failedCount: localTest.failedCount,
    cancelledCount: localTest.cancelledCount,
    testEvidence: localTest.testEvidence
  }
}
