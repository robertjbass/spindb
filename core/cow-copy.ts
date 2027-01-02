/**
 * Copy-on-write directory cloning.
 *
 * Branching a container means duplicating its on-disk data directory. A plain
 * byte copy costs O(data size) in both time and space; a filesystem
 * reflink/clonefile is effectively O(1) and shares blocks with the source until
 * one side is written. We use the OS's CoW primitive when the underlying
 * filesystem supports it (APFS on macOS; Btrfs / XFS-with-reflink / ZFS on
 * Linux) and fall back to a full recursive copy everywhere else (ext4, NTFS).
 *
 * Callers get back which path was taken (`method`) so they can surface it — for
 * example, `spindb branch --json` reports `"method": "reflink"` vs `"copy"` so
 * consumers know whether the branch was instant or a full copy.
 */

import {
  cp,
  rm,
  writeFile,
  lstat,
  readdir,
  readlink,
  realpath,
} from 'fs/promises'
import { dirname, isAbsolute, join, sep } from 'path'
import { spawnAsync } from './spawn-utils'
import { logDebug } from './error-handler'

export type CopyMethod = 'reflink' | 'copy'

export type CloneResult = {
  /** 'reflink' when the OS copy-on-write primitive was used, 'copy' for a full byte copy. */
  method: CopyMethod
  durationMs: number
}

/**
 * The first symbolic link under `root` that a copy of it would share with the
 * original, or null. A copy keeps links as links, so only a relative link to
 * something inside `root` stays the copy's own. A link whose target cannot be
 * resolved counts as shared. Links are never followed into.
 */
export async function findSharedLink(root: string): Promise<string | null> {
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!info) return null
  if (info.isSymbolicLink()) return root
  const realRoot = await realpath(root)
  const pending = [root]
  for (let dir = pending.pop(); dir; dir = pending.pop()) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      // A running server drops folders while this walks.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) pending.push(path)
      if (!entry.isSymbolicLink()) continue
      if (await leavesFolder(realRoot, path)) return path
    }
  }
  return null
}

/**
 * The first file under `copy` that is also a file under `original`: a hard
 * link, as `cp -l` makes. The link count alone proves nothing, because a
 * snapshot can hold several links to one file of its own.
 */
export async function findSameFile(
  copy: string,
  original: string,
): Promise<string | null> {
  // A running server drops files while this walks. Only that one is skipped.
  const gone = (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  }
  async function* files(root: string): AsyncGenerator<[string, string]> {
    const pending = [root]
    for (let dir = pending.pop(); dir; dir = pending.pop()) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(gone)
      for (const entry of entries ?? []) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) pending.push(path)
        if (!entry.isFile()) continue
        const info = await lstat(path, { bigint: true }).catch(gone)
        if (info) yield [`${info.dev}:${info.ino}`, path]
      }
    }
  }
  const taken = new Map<string, string>()
  for await (const [id, path] of files(copy)) taken.set(id, path)
  for await (const [id] of files(original)) {
    const path = taken.get(id)
    if (path) return path
  }
  return null
}

/**
 * Whether following the link leaves `realRoot` at any step. One that leaves
 * and comes back through the folder's own name still names the original when
 * it is copied.
 */
async function leavesFolder(realRoot: string, link: string): Promise<boolean> {
  const text = await readlink(link)
  if (isAbsolute(text)) return true
  try {
    let at = await realpath(dirname(link))
    for (const part of text.split(sep)) {
      if (!part || part === '.') continue
      at = part === '..' ? dirname(at) : await realpath(join(at, part))
      if (at !== realRoot && !at.startsWith(realRoot + sep)) return true
    }
    return false
  } catch {
    return true
  }
}

/**
 * Clone a directory (or file) from `src` to `dst`, preferring a copy-on-write
 * reflink and falling back to a deep byte copy when the filesystem can't do it.
 *
 * `dst` must not already exist (matching `containerManager.clone()` semantics,
 * where the target path is a fresh container directory).
 *
 * @param options.platform - override the detected platform (unit tests only)
 */
export async function cloneDirectory(
  src: string,
  dst: string,
  options?: { platform?: NodeJS.Platform },
): Promise<CloneResult> {
  const platform = options?.platform ?? process.platform
  const started = Date.now()
  const method = await cloneWithStrategy(src, dst, platform)
  return { method, durationMs: Date.now() - started }
}

async function cloneWithStrategy(
  src: string,
  dst: string,
  platform: NodeJS.Platform,
): Promise<CopyMethod> {
  if (platform === 'darwin') {
    // `cp -c` requests clonefile() (APFS copy-on-write); `-R` recurses into
    // directories. Fails if the volume isn't APFS or clonefile is unavailable.
    try {
      await spawnAsync('cp', ['-cR', src, dst])
      return 'reflink'
    } catch (error) {
      return fallbackToDeepCopy(src, dst, error)
    }
  }

  if (platform === 'linux') {
    // ZFS block cloning refuses a source whose blocks aren't in a committed
    // transaction group yet: `cp --reflink=always` then fails with EAGAIN
    // ("Resource temporarily unavailable"). This is TRANSIENT — it clears once
    // ZFS commits the txg (~zfs_txg_timeout, 5s default). `sync -f` flushes the
    // file but does NOT force the block-clone-ready txg (only `zpool sync` does,
    // which an unprivileged container can't run), so a single attempt routinely
    // loses the race and we'd silently fall back to a full copy — defeating the
    // whole point of branching on ZFS. Retry the reflink across the commit
    // window. A NON-EAGAIN failure (e.g. ENOTSUP on ext4) means the volume has
    // no reflink support at all — fall back immediately, no point retrying.
    //
    // We deliberately avoid `--reflink=auto` because it silently falls back to a
    // full copy, which would make us report 'reflink' when nothing was shared.
    const REFLINK_MAX_ATTEMPTS = 12
    const REFLINK_RETRY_DELAY_MS = 1500
    let lastError: unknown
    for (let attempt = 1; attempt <= REFLINK_MAX_ATTEMPTS; attempt++) {
      // Best-effort flush each attempt; harmless if `sync` is unavailable.
      try {
        await spawnAsync('sync', ['-f', src])
      } catch {
        // sync unavailable/failed — proceed; worst case is a fallback full copy.
      }
      try {
        // Force the C locale: `cp` reports its EAGAIN error via strerror(), whose
        // text is localized. In a non-English locale the message wouldn't match
        // isTransientReflinkError() and we'd misclassify the transient txg race as
        // a permanent failure and abandon the reflink.
        await spawnAsync('cp', ['-R', '--reflink=always', src, dst], {
          env: { LC_ALL: 'C' },
        })
        return 'reflink'
      } catch (error) {
        lastError = error
        if (!isTransientReflinkError(error)) {
          // No CoW on this volume (ext4 etc.) — retrying can't help.
          return fallbackToDeepCopy(src, dst, error)
        }
        // EAGAIN: the failed clone may have left a partial dst behind — clear it,
        // wait for the txg to commit, and retry.
        await rm(dst, { recursive: true, force: true }).catch(() => {})
        if (attempt < REFLINK_MAX_ATTEMPTS) {
          await new Promise((resolve) =>
            setTimeout(resolve, REFLINK_RETRY_DELAY_MS),
          )
        }
      }
    }
    // Still EAGAIN after the full commit window — fall back to a real copy so the
    // branch still succeeds (just not instant).
    return fallbackToDeepCopy(src, dst, lastError)
  }

  // Windows (NTFS has no reflink) and any unknown platform: full copy.
  await deepCopy(src, dst)
  return 'copy'
}

/**
 * `cp --reflink=always` fails with EAGAIN ("Resource temporarily unavailable")
 * when ZFS block cloning can't yet clone the source because its blocks aren't in
 * a committed txg — a transient race that clears on the next txg commit.
 * Distinguish it from a real "no reflink support" failure (ENOTSUP/EOPNOTSUPP on
 * ext4, NTFS, etc.) so we retry the former and fall back immediately on the latter.
 */
export function isTransientReflinkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  const stderr =
    typeof error === 'object' && error !== null && 'stderr' in error
      ? String((error as { stderr?: unknown }).stderr ?? '')
      : ''
  return /resource temporarily unavailable|EAGAIN/i.test(`${message} ${stderr}`)
}

/**
 * A failed reflink may have left a partial destination behind. Remove it, then
 * perform a guaranteed full copy.
 */
async function fallbackToDeepCopy(
  src: string,
  dst: string,
  error: unknown,
): Promise<CopyMethod> {
  logDebug(
    `Copy-on-write clone of "${dst}" unavailable, falling back to full copy: ${
      (error as Error).message
    }`,
  )
  // A failed reflink may have left a partial destination behind. Remove it
  // before the full copy; if cleanup itself fails, surface that error rather
  // than copy into a dirty target. (force:true already ignores a missing dst.)
  await rm(dst, { recursive: true, force: true })
  await deepCopy(src, dst)
  return 'copy'
}

async function deepCopy(src: string, dst: string): Promise<void> {
  await cp(src, dst, {
    recursive: true,
    // Otherwise a relative link becomes an absolute one into `src`, and the
    // copy would share that file with its source.
    verbatimSymlinks: true,
    // Node's fs.cp throws ERR_FS_CP_SOCKET on socket/FIFO entries — e.g. a
    // running PgBouncer's `.s.PGSQL` unix socket that lives inside a Postgres
    // data dir — which fails the whole branch on a full (non-reflink) copy.
    // These are ephemeral runtime artifacts the branch's own processes recreate
    // on start, so skip any non-regular, non-directory, non-symlink entry.
    filter: async (source) => {
      try {
        const st = await lstat(source)
        return st.isFile() || st.isDirectory() || st.isSymbolicLink()
      } catch {
        // Can't stat it (e.g. it vanished mid-copy) — don't try to copy it.
        return false
      }
    },
  })
}

/**
 * Probe whether the filesystem backing `probeDir` supports copy-on-write
 * cloning, by reflinking a tiny throwaway file. Used for upfront UX hints
 * (e.g. warning before a large branch will be a full copy). The authoritative
 * answer for any given clone is the `method` returned by `cloneDirectory()`.
 */
export async function detectCowSupport(probeDir: string): Promise<boolean> {
  const platform = process.platform
  if (platform !== 'darwin' && platform !== 'linux') {
    return false
  }

  const probeSource = join(probeDir, `.spindb-cow-probe-${process.pid}-a`)
  const probeTarget = join(probeDir, `.spindb-cow-probe-${process.pid}-b`)
  try {
    await writeFile(probeSource, 'spindb')
    const args =
      platform === 'darwin'
        ? ['-c', probeSource, probeTarget]
        : ['--reflink=always', probeSource, probeTarget]
    await spawnAsync('cp', args)
    return true
  } catch {
    return false
  } finally {
    await rm(probeSource, { force: true }).catch(() => {})
    await rm(probeTarget, { force: true }).catch(() => {})
  }
}
