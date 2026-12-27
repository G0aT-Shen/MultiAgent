import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readlink, realpath, rename, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { normalizeAllowedPaths, snapshotDigest, symlinkEscapes, verifyDeveloperChanges } from './snapshot.mjs'

const withinRoot = (root, candidate) => candidate === root || candidate.startsWith(root + sep)

async function checkNoSymlinkParents(realRoot, relPath) {
  const parts = relPath.split('/')
  let cur = realRoot
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i])
    if (!withinRoot(realRoot, cur)) throw new Error('路径越界，已阻止同步。')
    let st
    try { st = await lstat(cur) }
    catch (err) {
      if (err.code === 'ENOENT') return
      throw err
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('路径包含符号链接或非目录父级，无法安全同步。')
    }
  }
}

async function ensureSafeParentDirs(realRoot, relPath, createdDirs) {
  const parts = relPath.split('/')
  let cur = realRoot
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i])
    if (!withinRoot(realRoot, cur)) throw new Error('路径越界，已阻止同步。')
    let st
    try { st = await lstat(cur) }
    catch (err) {
      if (err.code === 'ENOENT') {
        await mkdir(cur)
        createdDirs.push(cur)
        continue
      }
      throw err
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('目标路径包含符号链接或非目录父级，无法安全同步。')
    }
  }
}

async function readRegularNoFollow(fullPath) {
  const fh = await open(fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const st = await fh.stat()
    if (!st.isFile()) throw new Error('源文件不是常规文件，无法同步。')
    const chunks = []
    for await (const chunk of fh.createReadStream({ autoClose: false })) chunks.push(chunk)
    return { data: Buffer.concat(chunks), mode: st.mode & 0o777 }
  } finally {
    await fh.close()
  }
}

async function snapshotDstEntry(dstPath) {
  let st
  try { st = await lstat(dstPath) }
  catch (err) {
    if (err.code === 'ENOENT') return { kind: 'absent' }
    throw err
  }
  if (st.isDirectory()) throw new Error('目标路径是目录，无法覆盖或删除。')
  if (st.isSymbolicLink()) return { kind: 'symlink', target: await readlink(dstPath) }
  if (st.isFile()) return { kind: 'file', ...(await readRegularNoFollow(dstPath)) }
  throw new Error('目标路径为不支持的特殊文件。')
}

async function restoreEntry(dstPath, backup) {
  try { await unlink(dstPath) } catch (err) { if (err.code !== 'ENOENT') throw err }
  if (backup.kind === 'absent') return
  if (backup.kind === 'symlink') {
    await symlink(backup.target, dstPath)
    return
  }
  const tmpPath = join(dirname(dstPath), '.ma-rb-' + randomUUID())
  try {
    await writeFile(tmpPath, backup.data)
    await chmod(tmpPath, backup.mode)
    await rename(tmpPath, dstPath)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

export async function syncVerifiedFiles({ srcRoot, dstRoot, files }) {
  const normalized = files.length ? normalizeAllowedPaths(files) : []
  if (normalized.some(f => f.endsWith('/'))) throw new Error('同步文件清单只能包含文件路径。')
  const [realSrc, realDst] = await Promise.all([realpath(srcRoot), realpath(dstRoot)])
  const backups = []
  const createdDirs = []
  const syncedSymlinks = []
  const rollback = async () => {
    for (let i = backups.length - 1; i >= 0; i--) {
      await restoreEntry(backups[i].dstPath, backups[i].backup).catch(() => {})
    }
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      await rmdir(createdDirs[i]).catch(() => {})
    }
  }

  try {
    for (const rel of normalized) {
      const srcPath = join(realSrc, rel)
      const dstPath = join(realDst, rel)
      if (!withinRoot(realSrc, srcPath) || !withinRoot(realDst, dstPath)) {
        throw new Error('路径越界，已阻止同步。')
      }
      await checkNoSymlinkParents(realSrc, rel)
      await checkNoSymlinkParents(realDst, rel)

      let srcStat
      try { srcStat = await lstat(srcPath) }
      catch (err) {
        if (err.code !== 'ENOENT') throw err
        srcStat = null
      }
      if (!srcStat) {
        const backup = await snapshotDstEntry(dstPath)
        if (backup.kind === 'absent') continue
        backups.push({ dstPath, backup })
        await unlink(dstPath)
        continue
      }
      await ensureSafeParentDirs(realDst, rel, createdDirs)
      const backup = await snapshotDstEntry(dstPath)
      if (srcStat.isSymbolicLink()) {
        const target = await readlink(srcPath)
        if (isAbsolute(target) || !withinRoot(realDst, resolve(dirname(dstPath), target))) {
          throw new Error('禁止同步指向工作树外部的符号链接 ' + rel)
        }
        const relParent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
        const combinedRel = relParent ? relParent + '/' + target : target
        const walk = await symlinkEscapes(dstRoot, realDst, combinedRel)
        if (walk.escapes) {
          throw new Error('禁止同步穿透至工作树外部的符号链接 ' + rel)
        }
        backups.push({ dstPath, backup })
        try { await unlink(dstPath) } catch (err) { if (err.code !== 'ENOENT') throw err }
        await symlink(target, dstPath)
        syncedSymlinks.push(rel)
        const verifyWalk = await symlinkEscapes(dstRoot, realDst, rel)
        if (verifyWalk.escapes) {
          throw new Error('禁止同步穿透至工作树外部的符号链接 ' + rel)
        }
        continue
      }
      if (!srcStat.isFile()) throw new Error('存在无法同步的特殊文件 ' + rel)
      const { data, mode } = await readRegularNoFollow(srcPath)
      backups.push({ dstPath, backup })
      const tmpPath = join(dirname(dstPath), '.ma-sync-' + randomUUID())
      try {
        await writeFile(tmpPath, data)
        await chmod(tmpPath, mode)
        await rename(tmpPath, dstPath)
      } catch (err) {
        await unlink(tmpPath).catch(() => {})
        throw err
      }
    }
    for (const rel of syncedSymlinks) {
      const finalWalk = await symlinkEscapes(dstRoot, realDst, rel)
      if (finalWalk.escapes) {
        throw new Error('禁止同步穿透至工作树外部的符号链接 ' + rel)
      }
    }
    return { rollback }
  } catch (err) {
    await rollback()
    throw err
  }
}

export async function createChildWorktree({ cli, snapshotter, parentWs, parentHead, jobId, suffix = 'main' }) {
  const name = 'ma-' + jobId.slice(0, 8) + '-' + suffix
  const repoId = typeof parentWs.id === 'string' && parentWs.id.includes('::') ? parentWs.id.split('::')[0] : ''
  const created = await cli(
    'worktree', 'create', '--name', name,
    ...(repoId ? ['--repo', 'id:' + repoId] : []),
    '--parent-worktree', 'id:' + parentWs.id,
    '--base-branch', parentWs.branch,
    '--setup', 'skip'
  )
  let wt = created?.worktree ?? created
  if (!wt?.id || !wt?.path || !wt?.instanceId || !wt?.branch) {
    const selector = wt?.id ? 'id:' + wt.id : 'name:' + name
    const shown = await cli('worktree', 'show', '--worktree', selector)
    wt = shown?.worktree ?? shown
  }
  if (!wt?.id || !wt?.path || !wt?.instanceId || !wt?.branch) {
    throw new Error('创建隔离子工作树失败，未返回完整工作树信息。')
  }
  const baseline = await snapshotter(wt.path)
  if (parentHead && baseline.head !== parentHead) {
    await cleanupChildWorktree({ cli, childId: wt.id })
    throw new Error('隔离子工作树基线提交与父工作树不一致。')
  }
  const ws = {
    id: wt.id,
    instance: wt.instanceId,
    branch: wt.branch.replace(/^refs\/heads\//, ''),
    path: wt.path,
    name: parentWs.name,
    available: parentWs.available
  }
  return { ws, baseline, baseHead: baseline.head }
}

export async function cleanupChildWorktree({ cli, childId }) {
  if (!childId) return { cleaned: true }
  try {
    await cli('worktree', 'rm', '--worktree', 'id:' + childId, '--force')
    return { cleaned: true }
  } catch (err) {
    return { cleaned: false, error: err?.message || '清理子工作树失败。' }
  }
}

export async function mergeShardIntoPrimary({
  primaryPath, shardPath, changedFiles, shardAllowedPaths, rootAllowedPaths, primaryBaseline, snapshotter
}) {
  const rules = normalizeAllowedPaths(shardAllowedPaths)
  for (const file of changedFiles) {
    if (!rules.some(r => r.endsWith('/') ? file.startsWith(r) : file === r)) {
      throw new Error('分片改动越界：' + file)
    }
  }
  const { rollback } = await syncVerifiedFiles({ srcRoot: shardPath, dstRoot: primaryPath, files: changedFiles })
  try {
    const after = await snapshotter(primaryPath)
    const check = verifyDeveloperChanges(primaryBaseline, after, rootAllowedPaths)
    if (!check.ok) throw new Error(check.reason)
    return { snapshot: after, changedFiles: check.changedFiles }
  } catch (err) {
    await rollback()
    throw err
  }
}

export async function applyChildChangesToParent({
  parentWs, isolatedWorktree, changedFiles, allowedPaths, snapshotter
}) {
  if (!isolatedWorktree?.path || isolatedWorktree.applied || isolatedWorktree.cleaned) {
    throw new Error('隔离子工作树已应用或已清理。')
  }
  const [parentSnap, childSnap] = await Promise.all([
    snapshotter(parentWs.path),
    snapshotter(isolatedWorktree.path)
  ])
  if (parentSnap.headRef !== undefined && parentSnap.headRef !== 'refs/heads/' + parentWs.branch) {
    throw new Error('当前工作树提交或分支已变化，无法自动应用隔离子工作树改动。')
  }
  if (isolatedWorktree.baseHead && parentSnap.head !== isolatedWorktree.baseHead) {
    throw new Error('当前工作树提交或分支已变化，无法自动应用隔离子工作树改动。')
  }
  if (isolatedWorktree.verifiedDigest && snapshotDigest(childSnap) !== isolatedWorktree.verifiedDigest) {
    throw new Error('隔离子工作树在验收后发生变化，已阻止自动应用。')
  }
  for (const file of changedFiles) {
    if (Object.hasOwn(parentSnap.entries, file)) {
      throw new Error('当前工作树在 ' + file + ' 已有未提交修改，为保护现场未自动覆盖。')
    }
  }
  const { rollback } = await syncVerifiedFiles({ srcRoot: isolatedWorktree.path, dstRoot: parentWs.path, files: changedFiles })
  try {
    const afterParent = await snapshotter(parentWs.path)
    const verified = verifyDeveloperChanges(parentSnap, afterParent, allowedPaths)
    if (!verified.ok) throw new Error(verified.reason)
    return { appliedFiles: verified.changedFiles }
  } catch (err) {
    await rollback()
    throw err
  }
}
