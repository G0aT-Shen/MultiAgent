import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readlink, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'

const execute = promisify(execFile)
const withinRoot = (root, candidate) => candidate === root || candidate.startsWith(root + sep)
class ConcurrentChange extends Error {}

async function checkParentDirs(worktreePath, relPath) {
  const parts = relPath.split('/')
  let cur = ''
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur ? cur + '/' + parts[i] : parts[i]
    let st
    try {
      st = await lstat(join(worktreePath, cur))
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return
      throw error
    }
    if (st.isSymbolicLink()) throw new Error('路径包含符号链接目录，无法安全核验快照。')
  }
}

const MAX_SYMLINK_HOPS = 40

function stripRootPrefix(absPath, root) {
  const clean = absPath.replace(/\/+/g, '/').replace(/\/$/, '') || '/'
  if (clean === root) return ''
  if (clean.startsWith(root + sep)) return clean.slice(root.length + 1)
  return null
}

export async function symlinkEscapes(worktreePath, realRoot, relPath) {
  const rawRoot = resolve(worktreePath)
  let current = realRoot
  const pending = relPath.split('/').filter(Boolean)
  const chain = []
  let hops = 0
  while (pending.length > 0) {
    const seg = pending.shift()
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (current === realRoot) return { escapes: true, chain }
      current = dirname(current)
      continue
    }
    const next = join(current, seg)
    if (!withinRoot(realRoot, next)) return { escapes: true, chain }
    let st
    try {
      st = await lstat(next)
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        const finalTarget = resolve(next, ...pending)
        chain.push('ENOENT:' + finalTarget)
        if (pending.includes('..')) return { escapes: true, chain }
        return { escapes: !withinRoot(realRoot, finalTarget), chain }
      }
      chain.push('ERR:' + next + ':' + (error.code || 'unknown'))
      return { escapes: true, chain }
    }
    if (st.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) return { escapes: true, chain }
      let linkTarget
      try { linkTarget = await readlink(next) } catch { return { escapes: true, chain } }
      chain.push(`${next}->${linkTarget}`)
      if (isAbsolute(linkTarget)) {
        const rel = stripRootPrefix(linkTarget, realRoot) ?? stripRootPrefix(linkTarget, rawRoot)
        if (rel === null) return { escapes: true, chain }
        current = realRoot
        if (rel) pending.unshift(...rel.split('/').filter(Boolean))
      } else {
        pending.unshift(...linkTarget.split('/').filter(Boolean))
      }
    } else {
      current = next
      if (pending.length === 0) chain.push(`END:${next}:${st.dev}:${st.ino}:${st.mode}`)
    }
  }
  return { escapes: !withinRoot(realRoot, current), chain }
}

async function diskState(worktreePath, fullPath, realRoot, relPath) {
  let stat
  try {
    stat = await lstat(fullPath)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { state: { deleted: true }, witness: { deleted: true } }
    }
    throw error
  }
  const hash = createHash('sha256')
  if (stat.isSymbolicLink()) {
    const raw = await readlink(fullPath, { encoding: 'buffer' })
    hash.update(raw)
    const { escapes: escapesWorktree, chain } = await symlinkEscapes(worktreePath, realRoot, relPath)
    const sha256 = hash.digest('hex')
    return {
      state: { deleted: false, sha256, mode: stat.mode, ...(escapesWorktree ? { escapesWorktree: true } : {}) },
      witness: { dev: stat.dev, ino: stat.ino, mode: stat.mode, sha256, escapesWorktree, chain }
    }
  }
  if (stat.isFile()) {
    let file
    try {
      file = await open(fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    } catch (error) {
      if (error.code === 'ELOOP') throw new ConcurrentChange()
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        return { state: { deleted: true }, witness: { deleted: true } }
      }
      throw error
    }
    try {
      const fdStat1 = await file.stat()
      if (!fdStat1.isFile() || fdStat1.dev !== stat.dev || fdStat1.ino !== stat.ino) {
        throw new ConcurrentChange()
      }
      let bytesRead = 0
      for await (const chunk of file.createReadStream({ autoClose: false })) {
        bytesRead += chunk.length
        hash.update(chunk)
      }
      const fdStat2 = await file.stat()
      if (fdStat2.dev !== fdStat1.dev || fdStat2.ino !== fdStat1.ino ||
          fdStat2.size !== fdStat1.size || bytesRead !== fdStat1.size ||
          fdStat2.mode !== fdStat1.mode ||
          fdStat2.mtimeMs !== fdStat1.mtimeMs || fdStat2.ctimeMs !== fdStat1.ctimeMs) {
        throw new ConcurrentChange()
      }
      const sha256 = hash.digest('hex')
      return {
        state: { deleted: false, sha256, mode: fdStat2.mode },
        witness: { dev: fdStat2.dev, ino: fdStat2.ino, size: fdStat2.size, mode: fdStat2.mode, sha256 }
      }
    } finally {
      await file.close()
    }
  }
  throw new Error('存在无法核验的目录或特殊文件。')
}

export async function captureSnapshot(worktreePath) {
  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
  const git = async (...args) => (await execute('git', args, {
    cwd: worktreePath, env: gitEnv, timeout: 30000, maxBuffer: 16 * 1024 * 1024
  })).stdout
  const readHead = () => git('rev-parse', '--verify', '--quiet', 'HEAD').catch(error => {
    if (error.code === 1) return ''
    throw error
  })
  const readHeadRef = () => git('symbolic-ref', '--quiet', 'HEAD').catch(error => {
    if (error.code === 1) return 'DETACHED'
    throw error
  })
  const realRoot = await realpath(worktreePath)

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const [head1, ref1, status1, stageRaw, flagsRaw] = await Promise.all([
        readHead(),
        readHeadRef(),
        // A rename must authorize both its source deletion and its destination.
        git('status', '--porcelain=v1', '-z', '-uall', '--no-renames'),
        git('ls-files', '--stage', '-z'),
        git('ls-files', '-v', '-z')
      ])
      for (const rec of flagsRaw.split('\0')) {
        if (!rec) continue
        if ('hsS'.includes(rec[0])) {
          throw new Error('工作树包含 assume-unchanged 或 skip-worktree 索引标志，无法安全核验快照。')
        }
      }
      const stageMap = new Map()
      for (const rec of stageRaw.split('\0')) {
        if (!rec) continue
        const tab = rec.indexOf('\t')
        if (tab === -1) continue
        const [mode, oid, stage] = rec.slice(0, tab).split(' ')
        if (stage !== '0') throw new Error('请先处理 Git 合并冲突。')
        stageMap.set(rec.slice(tab + 1), { mode, oid })
      }

      const files = new Map()
      const witnesses = new Map()
      for (const record of status1.split('\0')) {
        if (!record) continue
        const path = record.slice(3)
        const untracked = record.startsWith('??')
        // A staged deletion can coexist with an untracked replacement.
        const indexStatus = files.get(path)?.indexStatus ?? record[0]
        const worktreeStatus = record[1]
        if (record.slice(0, 2).includes('U') || ['AA', 'DD'].includes(record.slice(0, 2))) {
          throw new Error('请先处理 Git 合并冲突。')
        }
        await checkParentDirs(worktreePath, path)
        const hasIndexEntry = !' ?D'.includes(indexStatus) || worktreeStatus === 'A'
        const stageEntry = hasIndexEntry ? stageMap.get(path) : null
        const indexOid = stageEntry?.oid ?? null
        const indexMode = stageEntry?.mode ?? null
        const disk = await diskState(worktreePath, join(worktreePath, path), realRoot, path)
        witnesses.set(path, disk.witness)
        files.set(path, {
          indexStatus, worktreeStatus, untracked, indexOid,
          ...(indexMode ? { indexMode } : {}),
          ...disk.state
        })
      }

      const [head2, ref2, status2, stageRaw2, flagsRaw2] = await Promise.all([
        readHead(),
        readHeadRef(),
        git('status', '--porcelain=v1', '-z', '-uall', '--no-renames'),
        git('ls-files', '--stage', '-z'),
        git('ls-files', '-v', '-z')
      ])
      if (head1 !== head2 || ref1 !== ref2 || status1 !== status2 || stageRaw !== stageRaw2 || flagsRaw !== flagsRaw2) {
        continue
      }
      let stable = true
      for (const [path, witness] of witnesses) {
        await checkParentDirs(worktreePath, path)
        const check = await diskState(worktreePath, join(worktreePath, path), realRoot, path)
        if (!isDeepStrictEqual(check.witness, witness)) {
          stable = false
          break
        }
      }
      if (stable) {
        return { head: head1.trim(), headRef: ref1.trim(), entries: Object.fromEntries(files) }
      }
    } catch (error) {
      if (error instanceof ConcurrentChange) continue
      throw error
    }
  }
  throw new Error('工作树正在并发变化，无法获取一致快照。')
}

export function equalSnapshots(a, b) {
  return a.head === b.head && (a.headRef ?? '') === (b.headRef ?? '') && isDeepStrictEqual(a.entries, b.entries)
}

export function snapshotDigest(snapshot) {
  const entries = Object.keys(snapshot.entries).sort().map(key => [key, snapshot.entries[key]])
  const payload = snapshot.headRef !== undefined
    ? { head: snapshot.head, headRef: snapshot.headRef, entries }
    : { head: snapshot.head, entries }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export function normalizeAllowedPaths(paths) {
  if (!Array.isArray(paths) || !paths.length) throw new Error('允许修改的路径不能为空。')
  const unique = new Set()
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim() || /^(?:\/|[a-z]:)|[\\\0\r\n]/i.test(raw)) {
      throw new Error('请使用工作树内的相对路径。')
    }
    const trimmed = raw.trim()
    const isDir = trimmed.endsWith('/') || /(?:^|\/)\.$/.test(trimmed)
    const parts = trimmed.split('/').filter(part => part && part !== '.')
    if (!parts.length || parts.some(part => part === '..' || part.toLowerCase() === '.git')) {
      throw new Error('路径不能越界或包含 .git。')
    }
    unique.add(parts.join('/') + (isDir ? '/' : ''))
  }
  return [...unique]
}

const isStaged = entry => !!entry && (!' ?'.includes(entry.indexStatus) || entry.worktreeStatus === 'A')
const own = (obj, key) => Object.hasOwn(obj, key) ? obj[key] : undefined

export function verifyDeveloperChanges(baseline, current, allowedPaths) {
  const allowed = normalizeAllowedPaths(allowedPaths)
  const before = baseline.entries, after = current.entries
  const paths = new Set([...Object.keys(before), ...Object.keys(after)])
  const changedFiles = [...paths].filter(path => !isDeepStrictEqual(own(before, path), own(after, path))).sort()
  const violation = reason => ({ ok: false, code: 'out_of_scope', reason, changedFiles })
  if (current.head !== baseline.head || (current.headRef ?? '') !== (baseline.headRef ?? '')) {
    return violation('Git HEAD 或分支已改变，禁止提交、重置或切换分支。')
  }
  for (const path of changedFiles) {
    if (!allowed.some(rule => rule.endsWith('/') ? path.startsWith(rule) : path === rule)) {
      return violation('越界修改了 ' + path)
    }
    const hasBefore = Object.hasOwn(before, path)
    const prev = own(before, path), next = own(after, path)
    if (next?.escapesWorktree) {
      return violation('禁止创建指向工作树外部的符号链接 ' + path)
    }
    const prevStaged = isStaged(prev), nextStaged = isStaged(next)
    if (prevStaged && (!nextStaged || prev.indexStatus !== next.indexStatus ||
        prev.indexOid !== next.indexOid || prev.indexMode !== next.indexMode)) {
      return violation('改变了已有暂存内容 ' + path)
    }
    if (!prevStaged && nextStaged) {
      return violation('禁止暂存修改 ' + path)
    }
    if (!hasBefore) continue
    if (prev.untracked) return violation('触碰了已有未跟踪文件 ' + path)
    if (prev.worktreeStatus !== ' ') return violation('触碰了已有未暂存修改 ' + path)
    return violation('触碰了已有暂存文件 ' + path)
  }
  return { ok: true, changedFiles }
}
