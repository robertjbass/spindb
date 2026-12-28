/**
 * Keeps a copy of a database while a restore replaces it.
 *
 * A restore drops the database first, so a damaged file would leave nothing.
 * Copies live in the container's own folder, `before-restore/<database>/`, and
 * go away with the container. Each has its own folder, because TypeDB writes two
 * files. The folder is named `unfinished-<time>` until its restore has fully
 * worked. Only a later restore that fully works removes older
 * copies, and it never removes an unfinished one.
 */

import { existsSync } from 'fs'
import { mkdir, readdir, rename, rm } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { getBackupExtension, getDefaultFormat } from '../config/backup-formats'
import { paths } from '../config/paths'
import type { BaseEngine } from '../engines/base-engine'
import {
  Engine,
  isFileBasedEngine,
  restoreCreatesDatabase,
  type ContainerConfig,
} from '../types'
import { probeDatabasePresence } from './database-presence'
import { logDebug } from './error-handler'
import {
  classifyRestoreOutcome,
  restoreFailureMessage,
} from './restore-outcome'

const FOLDER = 'before-restore'
const UNFINISHED = 'unfinished-'

type Target = {
  engine: BaseEngine
  config: ContainerConfig
  database: string
}

function databaseFolder({ config, database }: Target): string {
  return join(
    paths.getContainerPath(config.name, { engine: config.engine }),
    FOLDER,
    encodeURIComponent(database),
  )
}

/**
 * Save the database a restore is about to replace and return where, or
 * undefined when there is nothing to save.
 */
export async function saveCopyBeforeRestore(
  target: Target,
): Promise<string | undefined> {
  const { engine, config, database } = target
  if (isFileBasedEngine(config.engine)) {
    if (!existsSync(config.database)) return undefined
  } else {
    const { presence } = await probeDatabasePresence({
      engine,
      container: config,
      name: database,
    })
    if (presence === false) return undefined
  }

  const folder = databaseFolder(target)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const format = getDefaultFormat(config.engine)
  const copyFolder = join(folder, `${UNFINISHED}${stamp}`)
  const path = join(
    copyFolder,
    `backup${getBackupExtension(config.engine, format)}`,
  )
  try {
    await mkdir(copyFolder, { recursive: true, mode: 0o700 })
    await engine.backup(config, path, { database, format })
  } catch (error) {
    await rm(copyFolder, { recursive: true, force: true }).catch(() => {})
    throw new Error(
      `Could not save a copy of "${database}" first, so nothing was changed: ${error instanceof Error ? error.message : String(error)}. Free up disk space, or add --no-backup to restore without a copy.`,
      { cause: error },
    )
  }
  return path
}

/**
 * The restore fully worked: keep this copy as the previous version and remove
 * the previous versions before it. Returns where the copy is now.
 */
export async function finishCopy(path: string): Promise<string> {
  const copyFolder = dirname(path)
  const folder = dirname(copyFolder)
  const name = basename(copyFolder).slice(UNFINISHED.length)
  try {
    await rename(copyFolder, join(folder, name))
  } catch (error) {
    logDebug(`Could not rename ${path}: ${String(error)}`)
    return path
  }
  try {
    for (const entry of await readdir(folder)) {
      if (entry === name || entry.startsWith(UNFINISHED)) continue
      await rm(join(folder, entry), { recursive: true, force: true })
    }
  } catch (error) {
    logDebug(`Could not remove older copies: ${String(error)}`)
  }
  return join(folder, name, basename(path))
}

/**
 * Put a saved copy back after a failed restore. Returns whether
 * all of it came back, and any tables that were not there before. The copy is
 * kept either way.
 */
export async function putCopyBack(
  target: Target,
  path: string,
): Promise<{ restored: boolean; leftoverTables: string[] }> {
  const { engine, config, database } = target
  // Their copy is an RDB file, which only loads into a stopped server.
  if (config.engine === Engine.Redis || config.engine === Engine.Valkey) {
    return { restored: false, leftoverTables: [] }
  }
  try {
    if (!isFileBasedEngine(config.engine)) {
      await engine.prepareRestore(config)
      // Whatever the failed restore left behind.
      await engine.clearDatabase(config, database).catch((error: unknown) => {
        logDebug(`Nothing to drop before putting it back: ${String(error)}`)
      })
      if (!restoreCreatesDatabase(config.engine)) {
        await engine.createDatabase(config, database)
      }
      await engine.prepareRestore(config)
    }
    const result = await engine.restore(config, path, {
      database,
      createDatabase: false,
      withPrivileges: true,
      // It has no database to drop, so its tables are replaced instead.
      ...(config.engine === Engine.QuestDB ? { clean: true } : {}),
    })
    const outcome = classifyRestoreOutcome(result)
    if (outcome.failed) throw new Error(restoreFailureMessage(result))
    const leftoverTables = await engine
      .findRestoreLeftovers(config, { database, copyPath: path })
      .catch((error: unknown) => {
        logDebug(`Could not look for added tables: ${String(error)}`)
        return []
      })
    return { restored: !outcome.hadObjectErrors, leftoverTables }
  } catch (error) {
    logDebug(`Could not put ${path} back: ${String(error)}`)
    return { restored: false, leftoverTables: [] }
  }
}
