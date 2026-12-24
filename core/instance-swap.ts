/**
 * Replaces all the data of a server in one step, for backups that hold a whole
 * instance. The old data is kept beside the new, and comes back if the server
 * does not start on the new data.
 */

import { existsSync } from 'fs'
import { mkdir, mkdtemp, rename, rm } from 'fs/promises'
import { join } from 'path'
import { paths } from '../config/paths'
import type { Engine } from '../types'
import { logDebug } from './error-handler'

export type InstanceServer = {
  isRunning: () => Promise<boolean>
  stop: () => Promise<void>
  start: () => Promise<void>
}

/** The old data could not be put back, so nothing may be deleted. */
export class SwapRollbackError extends Error {}

/**
 * Finish undoing a swap that was cut off between its two renames. Without this,
 * the server would create an empty database where the real one belongs.
 */
export async function recoverInterruptedSwap(options: {
  live: string
  kept: string
}): Promise<void> {
  const { live, kept } = options
  if (existsSync(live) || !existsSync(kept)) return
  logDebug(`Restore was interrupted, putting ${kept} back`)
  await rename(kept, live)
}

/**
 * Put `staged` in place of `live`, or leave everything as it was. Returns where
 * the old data is kept.
 */
export async function swapInstanceData(options: {
  staged: string
  live: string
  kept: string
  /** On the same filesystem as `live`. */
  workDir: string
  server: InstanceServer
  /**
   * Start on the new data and finish loading it. When set, the server is
   * started even if it was stopped, to prove the backup loads, then stopped
   * again. Without it, only a server that was running is started.
   */
  load?: () => Promise<void>
}): Promise<string | undefined> {
  const { staged, live, kept, workDir, server, load } = options
  const wasRunning = await server.isRunning()
  const hadData = existsSync(live)

  // The old data goes straight to the name we report, so it can be found even
  // if this process dies halfway. An earlier safety copy waits in the staging
  // folder until the restore has worked.
  const olderCopy = join(workDir, 'older-copy')
  const undo: Array<() => Promise<void>> = []
  try {
    if (wasRunning) {
      undo.push(server.start)
      await server.stop()
    }
    if (hadData) {
      if (existsSync(kept)) {
        await rename(kept, olderCopy)
        undo.push(() => rename(olderCopy, kept))
      }
      await rename(live, kept)
      undo.push(() => rename(kept, live))
    }
    await rename(staged, live)
    undo.push(async () => {
      // The server may be half up on the new data.
      if (load || wasRunning) await server.stop()
      // Meilisearch deletes its folder when it rejects a snapshot.
      if (existsSync(live)) await rename(live, join(workDir, 'rejected'))
    })
    if (load) {
      await load()
      if (!wasRunning) await server.stop()
    } else if (wasRunning) {
      await server.start()
    }
  } catch (error) {
    try {
      for (const step of undo.reverse()) await step()
    } catch (undoError) {
      throw new SwapRollbackError(
        `The restore failed (${(error as Error).message}) and the previous data could not be put back (${(undoError as Error).message}). ` +
          `Nothing was deleted: look for it in ${kept} and ${workDir}.`,
        { cause: error },
      )
    }
    throw error
  }
  return hadData ? kept : undefined
}

/** Where a container's data folder goes when a restore replaces it. */
function dataFolders(
  containerName: string,
  engine: string,
): { live: string; kept: string } {
  const live = paths.getContainerDataPath(containerName, { engine })
  return { live, kept: `${live}.before-restore` }
}

/** Call before a server creates its data folder. */
export async function recoverInterruptedDataFolder(
  containerName: string,
  engine: string,
): Promise<void> {
  await recoverInterruptedSwap(dataFolders(containerName, engine))
}

/** Replace a container's whole data folder. Works running or stopped. */
export async function replaceDataFolder(options: {
  containerName: string
  engine: Engine
  server: InstanceServer
  /** Fill the new, empty data folder. `workDir` is deleted afterwards. */
  stage: (folders: { dataDir: string; workDir: string }) => Promise<void>
  /** Start the server on the new data and finish loading it. */
  load: (folders: { workDir: string }) => Promise<void>
}): Promise<string | undefined> {
  const { containerName, engine, server, stage, load } = options
  const containerDir = paths.getContainerPath(containerName, { engine })
  await mkdir(containerDir, { recursive: true })
  const workDir = await mkdtemp(join(containerDir, '.restore-'))
  let keepWorkDir = false
  try {
    const staged = join(workDir, 'data')
    await mkdir(staged)
    await stage({ dataDir: staged, workDir })
    return await swapInstanceData({
      ...dataFolders(containerName, engine),
      staged,
      workDir,
      server,
      load: () => load({ workDir }),
    })
  } catch (error) {
    // It may hold the only copy of something the rollback could not put back.
    keepWorkDir = error instanceof SwapRollbackError
    throw error
  } finally {
    if (!keepWorkDir) await rm(workDir, { recursive: true, force: true })
  }
}
