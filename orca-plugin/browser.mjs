import { CONTEXT_BUDGETS, capUtf8 } from './memory.mjs'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])
const PREVIEW_ERR = '预览地址仅支持本机 localhost / 127.0.0.1 的 HTTP(S) 端口。'
const PROBE_EXPR = 'JSON.stringify({href:location.href||"",title:document.title||"",readyState:document.readyState||"",textLen:(document.body?.innerText||"").trim().length,errorOverlay:Boolean(document.querySelector("vite-error-overlay,nextjs-portal,[data-nextjs-dialog],#webpack-dev-server-client-overlay"))})'

export function validatePreviewUrl(raw) {
  if (typeof raw !== 'string') throw new Error(PREVIEW_ERR)
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512 || /[\s\0\r\n]/.test(trimmed)) throw new Error(PREVIEW_ERR)
  let parsed
  try { parsed = new URL(trimmed) } catch { throw new Error(PREVIEW_ERR) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(PREVIEW_ERR)
  if (parsed.username || parsed.password) throw new Error(PREVIEW_ERR)
  const host = parsed.hostname.toLowerCase()
  if (!LOOPBACK_HOSTS.has(host)) throw new Error(PREVIEW_ERR)
  const port = Number(parsed.port)
  if (!parsed.port || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(PREVIEW_ERR)
  if (host === '0.0.0.0') parsed.hostname = '127.0.0.1'
  return parsed.toString()
}

function extractSnapshotText(snap) {
  if (typeof snap === 'string') return snap
  if (!snap || typeof snap !== 'object') return ''
  if (typeof snap.snapshot === 'string') return snap.snapshot
  if (typeof snap.tree === 'string') return snap.tree
  if (typeof snap.text === 'string') return snap.text
  return JSON.stringify(snap)
}

function parseEvalProbe(res) {
  const raw = typeof res === 'string' ? res : (res?.value ?? res?.result ?? res?.output)
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  return null
}

export async function captureBrowserEvidence({ cli, worktreeId, previewUrl, maxBytes = CONTEXT_BUDGETS.BROWSER_DIGEST_MAX_BYTES }) {
  const url = validatePreviewUrl(previewUrl)
  const selector = 'id:' + worktreeId
  let pageId = null
  try {
    const created = await cli('tab', 'create', '--url', url, '--worktree', selector)
    const rawPageId = created?.pageId ?? created?.browserPageId ?? created?.tab?.pageId ?? created?.page?.id ?? null
    pageId = typeof rawPageId === 'string' && rawPageId.trim() ? rawPageId.trim() : null
    if (!pageId) {
      return {
        ok: false, url, title: '', readyState: 'error', hasErrorOverlay: false,
        summary: '未返回浏览器标签页 ID，已中止核验',
        digest: capUtf8(`URL: ${url}\nBROWSER_ERROR: tab pageId missing`, maxBytes)
      }
    }
    const pageArgs = ['--page', pageId]
    await cli('goto', '--url', url, ...pageArgs, '--worktree', selector)
    const evalRes = await cli('eval', '--expression', PROBE_EXPR, ...pageArgs, '--worktree', selector)
    const probe = parseEvalProbe(evalRes)
    if (!probe || typeof probe.readyState !== 'string' || typeof probe.href !== 'string' || !probe.href.trim()) {
      return {
        ok: false, url, title: '', readyState: 'error', hasErrorOverlay: false,
        summary: '页面运行态探针无有效回执',
        digest: capUtf8(`URL: ${url}\nBROWSER_ERROR: invalid eval probe`, maxBytes)
      }
    }
    try { validatePreviewUrl(probe.href) }
    catch {
      return {
        ok: false, url, title: '', readyState: 'blocked', hasErrorOverlay: false,
        summary: '预览页面重定向至非本机地址，已拦截',
        digest: capUtf8(`URL: ${url}\nBROWSER_ERROR: blocked non-loopback redirect`, maxBytes)
      }
    }
    const snapRes = await cli('snapshot', '--compact', '--depth', '5', ...pageArgs, '--worktree', selector)
    const title = typeof probe.title === 'string' ? probe.title.trim().slice(0, 120) : ''
    const readyState = probe.readyState || 'complete'
    const hasErrorOverlay = Boolean(probe.errorOverlay)
    const ok = !hasErrorOverlay && readyState !== 'error'
    const header = `URL: ${url}\nTitle: ${title || '(无标题)'}\nReady: ${readyState}\nErrorOverlay: ${hasErrorOverlay}\n`
    const bodyBudget = Math.max(256, maxBytes - Buffer.byteLength(header))
    const snapText = capUtf8(extractSnapshotText(snapRes).trim(), bodyBudget)
    const summary = hasErrorOverlay
      ? '检测到前端错误遮罩'
      : (title ? `页面「${title}」已渲染` : '页面已渲染')
    return { ok, url, title, readyState, hasErrorOverlay, summary, digest: capUtf8(header + snapText, maxBytes) }
  } catch (error) {
    const msg = error?.message || '页面不可达'
    return {
      ok: false, url, title: '', readyState: 'error', hasErrorOverlay: false,
      summary: '无法访问预览地址：' + msg,
      digest: capUtf8(`URL: ${url}\nBROWSER_ERROR: ${msg}`, maxBytes)
    }
  } finally {
    if (pageId) {
      await cli('tab', 'close', '--page', pageId, '--worktree', selector).catch(() => {})
    }
  }
}
