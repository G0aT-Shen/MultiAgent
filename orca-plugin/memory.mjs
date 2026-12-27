import { createHash } from 'node:crypto'

export const CONTEXT_BUDGETS = {
  FINGERPRINT_MAX_BYTES: 1536,
  DELTA_REWORK_MAX_BYTES: 2048,
  FRESH_ROLLOVER_MAX_BYTES: 4096,
  SESSION_ROLLOVER_MAX_ENTRIES: 40,
  SESSION_ROLLOVER_MAX_BYTES: 12288,
  SHARD_PROMPT_MAX_BYTES: 2560,
  BROWSER_DIGEST_MAX_BYTES: 6144,
  HISTORY_MAX_ITEMS: 12,
  HISTORY_MAX_BYTES: 20480
}

export const QUOTA_PATTERN = /\b(?:usage[_ -]?limit(?:[_ -]?reached)?|rate[_ -]?limit(?:ed)?|quota[_ -]?exceeded|insufficient[_ -]?quota|too many requests|billing hard limit|credit balance is too low|HTTP\s*429|status(?:\s+code)?\s*[:=]?\s*429)\b|额度(?:已)?耗尽|额度受限|超出(?:使用)?限额|达到(?:使用)?上限|请求过于频繁|配额不足/i

const sha256 = text => createHash('sha256').update(text).digest('hex')

export function isQuotaError(input) {
  if (!input) return false
  if (typeof input === 'object' && input.code === 'codex_quota_exceeded') return true
  const text = typeof input === 'string' ? input : (input.message || '')
  return QUOTA_PATTERN.test(text)
}

export function capUtf8(text, maxBytes) {
  if (typeof text !== 'string' || !text) return ''
  if (Buffer.byteLength(text) <= maxBytes) return text
  const suffix = '…'
  const limit = Math.max(0, maxBytes - Buffer.byteLength(suffix))
  let out = ''
  let used = 0
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch)
    if (used + bytes > limit) break
    out += ch
    used += bytes
  }
  return out + suffix
}

export function capFindings(findings, maxItems = 8, maxChars = 240) {
  if (!Array.isArray(findings)) return []
  return findings
    .filter(item => typeof item === 'string' && item.trim())
    .slice(0, maxItems)
    .map(item => {
      const chars = Array.from(item.trim())
      return chars.length <= maxChars ? chars.join('') : chars.slice(0, maxChars - 1).join('') + '…'
    })
}

export function shouldReuseDevSession(devSession, role, nextPromptBytes) {
  if (!devSession?.sessionId) return { reuse: false, reason: 'no_session' }
  if (devSession.role !== role) return { reuse: false, reason: 'role_mismatch' }
  if (devSession.limited) return { reuse: false, reason: 'limited' }
  if ((devSession.entryCount ?? 0) > CONTEXT_BUDGETS.SESSION_ROLLOVER_MAX_ENTRIES) {
    return { reuse: false, reason: 'entry_budget' }
  }
  if ((devSession.promptBytes ?? 0) + nextPromptBytes > CONTEXT_BUDGETS.SESSION_ROLLOVER_MAX_BYTES) {
    return { reuse: false, reason: 'byte_budget' }
  }
  return { reuse: true, reason: 'ok' }
}

export function repoIdentityOf(ws) {
  if (typeof ws?.id === 'string' && ws.id.includes('::')) return ws.id.split('::')[0]
  return ws?.path || ws?.id || ''
}

export const fingerprintKeyOf = ws => 'fp.' + sha256(repoIdentityOf(ws)).slice(0, 32)
export const historyKeyOf = wsId => 'hist.' + sha256(wsId).slice(0, 32)

export async function loadProjectFingerprint(storage, ws) {
  if (!storage?.get || !repoIdentityOf(ws)) return null
  const raw = await storage.get(fingerprintKeyOf(ws))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (typeof raw.testCommand !== 'string' || !raw.testCommand.trim()) return null
  if (!Array.isArray(raw.allowedPaths) || !raw.allowedPaths.length ||
      !raw.allowedPaths.every(p => typeof p === 'string' && p.trim())) return null
  return {
    testCommand: raw.testCommand.trim(),
    allowedPaths: raw.allowedPaths.slice(0, 8),
    ...(typeof raw.previewUrl === 'string' && raw.previewUrl.trim() ? { previewUrl: raw.previewUrl.trim() } : {}),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  }
}

export async function saveProjectFingerprint(storage, ws, taskKey, plan) {
  if (!storage?.get || !storage?.set || !plan || !repoIdentityOf(ws)) return null
  if (!(await storage.get(taskKey))) return null
  const record = {
    testCommand: plan.testCommand,
    allowedPaths: plan.allowedPaths.slice(0, 8),
    ...(plan.previewUrl ? { previewUrl: plan.previewUrl } : {}),
    updatedAt: Date.now()
  }
  while (record.allowedPaths.length > 1 && Buffer.byteLength(JSON.stringify(record)) > CONTEXT_BUDGETS.FINGERPRINT_MAX_BYTES) {
    record.allowedPaths.pop()
  }
  if (Buffer.byteLength(JSON.stringify(record)) > CONTEXT_BUDGETS.FINGERPRINT_MAX_BYTES) return null
  await storage.set(fingerprintKeyOf(ws), record)
  return record
}

export async function loadTaskHistory(storage, wsId) {
  if (!storage?.get || !wsId) return []
  const raw = await storage.get(historyKeyOf(wsId))
  return Array.isArray(raw) ? raw.slice(0, CONTEXT_BUDGETS.HISTORY_MAX_ITEMS) : []
}

export async function recordTaskHistory(storage, ws, taskKey, job) {
  if (!storage?.get || !storage?.set || !job?.id || !ws?.id) return []
  if (!(await storage.get(taskKey))) return []
  const collab = job.collab ?? null
  const item = {
    id: job.id,
    mode: job.mode || (collab ? 'collab' : 'single'),
    agent: job.agent,
    branch: job.branch || ws.branch || '',
    state: job.state,
    stage: collab?.stage ?? null,
    round: collab?.round ?? 1,
    createdAt: job.createdAt,
    updatedAt: Date.now(),
    goal: collab?.plan?.goal ? capUtf8(collab.plan.goal, 180) : '',
    changedFiles: Array.isArray(collab?.changedFiles) ? collab.changedFiles.slice(0, 16) : [],
    testCommand: collab?.plan?.testCommand ?? '',
    verdict: collab?.lastVerdict?.verdict ?? null,
    verifierMode: collab ? (collab.verifierMode || 'codex-sandbox') : null,
    isolation: collab ? (collab.isolation || 'inplace') : null,
    isolatedApplied: Boolean(collab?.isolatedWorktree?.applied),
    note: capUtf8(job.note || '', 240)
  }
  const existing = await loadTaskHistory(storage, ws.id)
  const next = [item, ...existing.filter(e => e && e.id !== item.id)].slice(0, CONTEXT_BUDGETS.HISTORY_MAX_ITEMS)
  while (next.length > 1 && Buffer.byteLength(JSON.stringify(next)) > CONTEXT_BUDGETS.HISTORY_MAX_BYTES) {
    next.pop()
  }
  if (Buffer.byteLength(JSON.stringify(next)) > CONTEXT_BUDGETS.HISTORY_MAX_BYTES) {
    next[0] = { ...next[0], changedFiles: next[0].changedFiles.slice(0, 4), goal: capUtf8(next[0].goal, 80), note: capUtf8(next[0].note, 120) }
  }
  await storage.set(historyKeyOf(ws.id), next)
  return next
}

export function formatAuditMarkdown({ ws, job, history = [] }) {
  const lines = [
    `# MultiAgent 任务审计报告`,
    '',
    `- 项目：\`${ws.name}\``,
    `- 分支：\`${ws.branch}\``,
    `- 导出时间：${new Date().toISOString()}`
  ]
  if (job) {
    const collab = job.collab
    lines.push(
      '',
      '## 当前任务',
      `- 任务 ID：\`${job.id}\``,
      `- 模式：${collab ? '协作' : '单人'}`,
      `- 状态：${job.state}${collab ? ` (${collab.stage}, 第 ${collab.round}/${collab.maxRounds} 轮)` : ''}`
    )
    if (collab) {
      const verifierLabel = collab.verifierMode === 'antigravity-fallback'
        ? 'Antigravity 降级验收（非 OS 沙箱）'
        : 'Codex 只读沙箱'
      lines.push(
        `- 隔离模式：${collab.isolation === 'worktree' ? '隔离子工作树' : '原位快照守卫'}`,
        `- 验收器：${verifierLabel}`
      )
      if (collab.isolatedWorktree) {
        lines.push(`- 子工作树：\`${collab.isolatedWorktree.branch}\`（已应用：${collab.isolatedWorktree.applied ? '是' : '否'}，已清理：${collab.isolatedWorktree.cleaned ? '是' : '否'}）`)
      }
      if (collab.plan) {
        lines.push(
          '',
          '### 范围规划',
          `- 目标：${collab.plan.goal}`,
          `- 允许路径：${collab.plan.allowedPaths.map(p => `\`${p}\``).join('、')}`,
          `- 测试命令：\`${collab.plan.testCommand}\``
        )
        if (collab.plan.previewUrl) lines.push(`- UI 预览：\`${collab.plan.previewUrl}\``)
        if (collab.plan.shards?.length) {
          lines.push(`- 并行分片：${collab.plan.shards.map(s => `\`${s.id}\``).join('、')}`)
        }
      }
      if (collab.changedFiles?.length) {
        lines.push('', '### 改动文件', ...collab.changedFiles.map(f => `- \`${f}\``))
      }
      if (collab.browserCheck) {
        lines.push('', '### UI 预览核验', `- 地址：\`${collab.browserCheck.url}\``, `- 结果：${collab.browserCheck.ok ? '通过' : '异常'}（${collab.browserCheck.summary}）`)
      }
      if (collab.steps?.length) {
        lines.push('', '### 执行轨迹')
        for (const s of collab.steps) {
          const flags = [
            s.reusedSession ? `复用会话 #${s.turnIndex || 2}` : '',
            s.rolledOver ? '上下文超限自动换新会话' : '',
            s.accountRotated ? `切号 ${s.accountRotated}` : ''
          ].filter(Boolean).join(' · ')
          lines.push(`- 第 ${s.round} 轮 · ${s.role} · ${s.stage} · ${s.status}${flags ? ` [${flags}]` : ''}${s.summary ? `：${s.summary}` : ''}`)
        }
      }
      if (collab.lastVerdict) {
        const v = collab.lastVerdict
        lines.push(
          '',
          '### 验收结果',
          `- 结论：**${v.verdict}**（第 ${v.round} 轮）`,
          `- 摘要：${v.summary}`,
          `- 证据：\n\`\`\`\n${v.testEvidence}\n\`\`\``
        )
        if (v.findings?.length) {
          lines.push('- 未通过项：', ...v.findings.map(f => `  - ${f}`))
        }
      }
    } else if (job.note) {
      lines.push(`- 说明：${job.note}`)
    }
  }
  if (history.length) {
    lines.push('', '## 最近任务记录', '', '| 时间 | 分支 | 模式 | 结论 | 目标/说明 |', '| --- | --- | --- | --- | --- |')
    for (const h of history) {
      const ts = new Date(h.updatedAt || h.createdAt).toISOString().slice(0, 16).replace('T', ' ')
      const outcome = h.verdict || h.state
      const desc = (h.goal || h.note || '').replace(/[|\r\n]+/g, ' ')
      lines.push(`| ${ts} | \`${h.branch}\` | ${h.mode} | ${outcome} | ${desc} |`)
    }
  }
  return lines.join('\n') + '\n'
}
