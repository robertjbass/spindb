/**
 * Pull Manager
 *
 * Handles pulling remote database data into local containers.
 * Supports two modes:
 * - Replace mode (default): Backs up original data, then replaces with remote
 * - Clone mode (--as flag): Creates a new database with remote data
 */

import { randomUUID } from 'node:crypto'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { existsSync } from 'fs'
import { rm, unlink, writeFile } from 'fs/promises'
import { spawn } from 'child_process'
import { withTransaction } from './transaction-manager'
import { containerManager } from './container-manager'
import { getEngine } from '../engines'
import {
  canCreateDatabase,
  canDetectMissingDatabase,
} from './database-capabilities'
import {
  probeDatabasePresence,
  type DatabasePresence,
} from './database-presence'
import { describeThrown, logDebug } from './error-handler'
import { putCopyBack, saveCopyBeforeRestore } from './restore-safety'
import { registerTempDump, releaseTempDump } from './temp-dump-cleanup'
import { Engine, isFileBasedEngine, restoreCreatesDatabase } from '../types'
import type {
  ContainerConfig,
  PullOptions,
  PullResult,
  RemoteDumpOptions,
  RestoreResult,
} from '../types'
import type { BaseEngine } from '../engines/base-engine'
import { getDefaultFormat } from '../config/backup-formats'

/**
 * Engines whose remote dump tool can exclude tables/collections entirely
 * (--exclude-table). pg_dump: --exclude-table, mysqldump/mariadb-dump:
 * --ignore-table, mongodump: --excludeCollection.
 */
export const EXCLUDE_TABLES_ENGINES: Engine[] = [
  Engine.PostgreSQL,
  Engine.MySQL,
  Engine.MariaDB,
  Engine.MongoDB,
  Engine.FerretDB,
]

/**
 * Engines whose remote dump tool can keep a table's schema while skipping its
 * rows (--exclude-table-data). Only pg_dump supports this natively.
 */
export const EXCLUDE_TABLE_DATA_ENGINES: Engine[] = [Engine.PostgreSQL]

/**
 * Engines whose remote dump supports parallel workers (--jobs).
 * pg_dump -Fd -j N; the dump becomes a directory instead of a single file.
 */
export const PARALLEL_PULL_ENGINES: Engine[] = [Engine.PostgreSQL]

/** Parallel dump opens jobs+1 connections; keep a sane ceiling. */
export const MAX_PULL_JOBS = 8

/**
 * Validate --jobs against the engine and range. Throws with an actionable
 * message on unsupported combinations.
 */
export function validateJobsOption(engine: Engine, jobs?: number): void {
  if (jobs === undefined) return
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > MAX_PULL_JOBS) {
    throw new Error(
      `--jobs must be an integer between 1 and ${MAX_PULL_JOBS} (got ${jobs}).\n` +
        '  Parallel dump opens jobs+1 connections to the remote server.',
    )
  }
  if (jobs > 1 && !PARALLEL_PULL_ENGINES.includes(engine)) {
    throw new Error(
      `--jobs is not supported for ${engine}.\n` +
        `  Supported engines: ${PARALLEL_PULL_ENGINES.join(', ')}`,
    )
  }
}

/**
 * Validate --exclude-table / --exclude-table-data against the engine's
 * capabilities. Throws with an actionable message on unsupported combinations.
 */
export function validateExcludeOptions(
  engine: Engine,
  options: Pick<PullOptions, 'excludeTables' | 'excludeTableData'>,
): void {
  if (
    options.excludeTables?.length &&
    !EXCLUDE_TABLES_ENGINES.includes(engine)
  ) {
    throw new Error(
      `--exclude-table is not supported for ${engine}.\n` +
        `  Supported engines: ${EXCLUDE_TABLES_ENGINES.join(', ')}`,
    )
  }
  if (
    options.excludeTableData?.length &&
    !EXCLUDE_TABLE_DATA_ENGINES.includes(engine)
  ) {
    throw new Error(
      `--exclude-table-data is not supported for ${engine}.\n` +
        `  Supported engines: ${EXCLUDE_TABLE_DATA_ENGINES.join(', ')}\n` +
        '  To skip a table entirely (schema and data), use --exclude-table.',
    )
  }
}

/**
 * Package the pull options that the engine's remote dump understands.
 * Exported so tests can prove every option actually reaches the dump tool
 * (a private version of this once silently dropped `jobs`).
 */
export function buildRemoteDumpOptions(
  options: PullOptions,
): RemoteDumpOptions | undefined {
  const parallel = options.jobs !== undefined && options.jobs > 1
  if (
    !options.excludeTables?.length &&
    !options.excludeTableData?.length &&
    !parallel
  ) {
    return undefined
  }
  return {
    excludeTables: options.excludeTables,
    excludeTableData: options.excludeTableData,
    jobs: parallel ? options.jobs : undefined,
  }
}

/**
 * Restore implementations (notably PostgreSQL's) report failure by RESOLVING
 * with a non-zero code instead of throwing, because pg_restore can exit
 * non-zero on partial success. Inside pull that leniency is wrong: a failed
 * restore must abort and roll back, never report success over incomplete data.
 */
function assertRestoreSucceeded(result: RestoreResult, context: string): void {
  if (typeof result.code === 'number' && result.code !== 0) {
    const detail = result.stderr
      ? `\n  ${result.stderr.trim().split('\n').slice(-15).join('\n  ')}`
      : ''
    throw new Error(
      `Restore failed while ${context} (exit code ${result.code}).${detail}`,
    )
  }
}

/** The last check before a local database is dropped. */
function assertDumpExists(path: string): void {
  if (existsSync(path)) return
  throw new Error(
    `The remote dump was not written to ${path}. Nothing was dropped. Check the remote database and try again.`,
  )
}

/** Add what happened to the local data to the error that stopped the pull. */
function withNote(error: unknown, note: string | undefined): unknown {
  if (!note) return error
  if (!(error instanceof Error)) {
    return new Error(`${describeThrown(error).message}\n${note}`)
  }
  error.message = `${error.message}\n${note}`
  return error
}

/**
 * Context passed to post-pull scripts via SPINDB_CONTEXT env var.
 * Scripts can read this JSON file to get connection strings and metadata.
 */
export type PullContext = {
  container: string
  engine: Engine
  mode: 'replace' | 'clone'
  port: number
  /** The database containing the new (remote) data */
  newDatabase: string
  /** Connection string to the new database */
  newUrl: string
  /** The backup database containing original data (replace mode only) */
  originalDatabase?: string
  /** Connection string to the original/backup database (replace mode only) */
  originalUrl?: string
}

export class PullManager {
  /**
   * Pull remote database data into a local container
   */
  async pull(containerName: string, options: PullOptions): Promise<PullResult> {
    // 1. Get and validate container
    const config = await containerManager.getConfig(containerName)
    if (!config) {
      throw new Error(`Container "${containerName}" not found`)
    }
    if (config.status !== 'running') {
      throw new Error(
        `Container "${containerName}" is not running. Run: spindb start ${containerName}`,
      )
    }

    const engine = getEngine(config.engine)
    const timestamp = this.generateTimestamp()

    if (restoreCreatesDatabase(config.engine)) {
      throw new Error(
        `Pull does not support ${config.engine}. Run: spindb restore ${containerName} --from-url <url> --force`,
      )
    }

    // Dropping any database of a file-based engine deletes its one file.
    if (isFileBasedEngine(config.engine)) {
      throw new Error(
        `Pull does not support ${config.engine}. Copy the remote file here, then run: spindb restore ${containerName} <file> --force`,
      )
    }

    // These engines have no second database to hold the backup: Redis reads
    // "0_<timestamp>" as database 0, so dropping the backup empties it.
    const needsBackupDatabase =
      !options.asDatabase && (!options.noBackup || !!options.postScript)
    if (needsBackupDatabase && !canCreateDatabase(config.engine)) {
      throw new Error(
        `Pull cannot keep a backup database for ${config.engine}. Run: spindb restore ${containerName} --from-url <url> -d ${options.database || config.database} --force`,
      )
    }

    // Fail fast if table exclusion or parallel dump was requested on an
    // engine that can't do it
    validateExcludeOptions(config.engine, options)
    validateJobsOption(config.engine, options.jobs)

    // 2. Determine mode and target database
    const isCloneMode = !!options.asDatabase
    const targetDatabase = isCloneMode
      ? options.asDatabase!
      : options.database || config.database

    // 3. Validate
    if (!isCloneMode) {
      // Replace mode: target must exist
      const exists = await this.databaseExists(config, targetDatabase)
      if (!exists) {
        throw new Error(`Database "${targetDatabase}" does not exist`)
      }
    } else {
      // Clone mode: target must NOT exist (unless --force)
      if (!options.force) {
        const exists = await this.databaseExists(config, targetDatabase)
        if (exists) throw this.alreadyExistsError(targetDatabase)
        await this.assertNotOnServer(config, engine, targetDatabase)
      }
    }

    // 4. Dry run
    if (options.dryRun) {
      return this.dryRunResult(
        config,
        engine,
        targetDatabase,
        timestamp,
        options,
        isCloneMode,
      )
    }

    // 5. Execute with transaction
    if (isCloneMode) {
      return this.executeCloneMode(config, engine, targetDatabase, options)
    } else {
      return this.executeReplaceMode(
        config,
        engine,
        targetDatabase,
        timestamp,
        options,
      )
    }
  }

  private async executeReplaceMode(
    config: ContainerConfig,
    engine: BaseEngine,
    targetDatabase: string,
    timestamp: string,
    options: PullOptions,
  ): Promise<PullResult> {
    const backupDatabase = `${targetDatabase}_${timestamp}`
    const tempOriginalDump = join(
      tmpdir(),
      `spindb-orig-${timestamp}-${randomUUID()}.dump`,
    )
    const tempRemoteDump = join(
      tmpdir(),
      `spindb-remote-${timestamp}-${randomUUID()}.dump`,
    )
    // A termination mid-dump skips the transaction rollbacks that delete this
    // file, so it is registered for removal on SIGTERM/SIGINT/SIGHUP too.
    //
    // tempOriginalDump is deliberately NOT registered. It is the rollback copy
    // of the user's own database: a termination while the remote dump is being
    // restored over the target leaves that file as the only intact copy of
    // their data, so a leftover file is the safe outcome and a deleted one is
    // data loss.
    registerTempDump(tempRemoteDump)

    // Always create backup if there's a post-script (so it can access original data)
    // Otherwise, only create backup if --no-backup wasn't specified
    const needsBackup = !options.noBackup || !!options.postScript
    // Track whether to keep backup in final result (user didn't specify --no-backup)
    const keepBackup = !options.noBackup

    // Set once the original may be damaged and is not known to be back. The
    // backup database and the dump are then the only copies, so both stay.
    let keepOriginalCopies = false
    let note: string | undefined

    const result = await withTransaction(async (tx) => {
      // --- BACKUP ORIGINAL (always if post-script, otherwise if not --no-backup) ---
      if (needsBackup) {
        // Step 1: Create backup database
        logDebug(`Creating backup database: ${backupDatabase}`)
        await engine.createDatabase(config, backupDatabase)
        tx.addRollback({
          description: `Drop backup database "${backupDatabase}"`,
          execute: async () => {
            if (keepOriginalCopies) return
            try {
              await engine.dropDatabase(config, backupDatabase)
            } catch {
              // Ignore errors
            }
          },
        })

        // Step 2: Dump original to temp file (using existing backup method)
        logDebug(`Dumping original database to: ${tempOriginalDump}`)
        await engine.backup(config, tempOriginalDump, {
          database: targetDatabase,
          format: getDefaultFormat(config.engine),
        })
        tx.addRollback({
          description: 'Delete original dump temp file',
          execute: async () => {
            if (keepOriginalCopies) return
            try {
              await unlink(tempOriginalDump)
            } catch {
              // Ignore errors
            }
          },
        })

        // Step 3: Restore original into backup
        logDebug(`Restoring original into backup database: ${backupDatabase}`)
        const backupRestore = await engine.restore(config, tempOriginalDump, {
          database: backupDatabase,
          createDatabase: false,
        })
        assertRestoreSucceeded(
          backupRestore,
          `copying the original into backup database "${backupDatabase}"`,
        )
      }

      // --- PULL REMOTE ---

      // Step 4: Dump remote to temp file
      logDebug(`Dumping remote database to: ${tempRemoteDump}`)
      await engine.dumpFromConnectionString(options.fromUrl, tempRemoteDump, {
        ...buildRemoteDumpOptions(options),
        // Prefer a client tool matching this container's version when the
        // engine keeps several installed.
        targetVersion: config.version,
      })
      tx.addRollback({
        description: 'Delete remote dump temp file',
        execute: async () => {
          try {
            await rm(tempRemoteDump, { recursive: true, force: true })
          } catch {
            // Ignore errors
          }
        },
      })

      assertDumpExists(tempRemoteDump)

      // Step 5: Terminate connections to original
      logDebug(`Terminating connections to: ${targetDatabase}`)
      await engine.terminateConnections(config, targetDatabase)

      // Step 6: Drop original database
      let isDropped = false
      let isRecreated = false
      tx.addRollback({
        description: `Restore original database "${targetDatabase}" from backup`,
        execute: async () => {
          if (!needsBackup) {
            note = `"${targetDatabase}" was being replaced with --no-backup, so SpinDB has no copy of its old data.`
            return
          }
          keepOriginalCopies = true
          // A failed drop mostly leaves everything in place, with writes that
          // are newer than the backup.
          if (!isDropped) {
            note = `"${targetDatabase}" could not be dropped and was left as it is. If anything is missing, its data from before the pull is in the database "${backupDatabase}" and in the file ${tempOriginalDump}`
            return
          }
          const isBack = await this.putOriginalBack(
            { engine, config, database: targetDatabase },
            { path: tempOriginalDump, isRecreated },
          )
          keepOriginalCopies = !isBack
          note = isBack
            ? `Rolled back: "${targetDatabase}" has its original data again.`
            : `"${targetDatabase}" could not be rolled back and may be incomplete. Its original data is in the database "${backupDatabase}" and in the file ${tempOriginalDump}`
        },
      })
      logDebug(`Dropping original database: ${targetDatabase}`)
      await engine.dropDatabase(config, targetDatabase)
      isDropped = true

      // Step 7: Create fresh original database
      logDebug(`Creating fresh database: ${targetDatabase}`)
      await engine.createDatabase(config, targetDatabase)
      isRecreated = true

      // Step 8: Restore remote into original
      logDebug(`Restoring remote data into: ${targetDatabase}`)
      const remoteRestore = await engine.restore(config, tempRemoteDump, {
        database: targetDatabase,
        createDatabase: false,
        jobs: options.jobs,
      })
      assertRestoreSucceeded(
        remoteRestore,
        `loading remote data into "${targetDatabase}"`,
      )

      const warnings = await engine.copyRemoteStoredCode(config, {
        fromUrl: options.fromUrl,
        database: targetDatabase,
      })

      // Step 9: Cleanup the remote dump. The original's dump stays until the
      // post-script is done, because a failing script rolls back too.
      try {
        await rm(tempRemoteDump, { recursive: true, force: true })
      } catch {
        // Ignore errors
      }
      releaseTempDump(tempRemoteDump)

      // Step 10: Run post-script if provided
      if (options.postScript) {
        const context: PullContext = {
          container: config.name,
          engine: config.engine,
          mode: 'replace',
          port: config.port,
          newDatabase: targetDatabase,
          newUrl: engine.getConnectionString(config, targetDatabase),
          originalDatabase: backupDatabase,
          originalUrl: engine.getConnectionString(config, backupDatabase),
        }

        await this.runPostScript(options.postScript, context)

        // If --no-backup was specified, drop the temporary backup after successful script
        if (!keepBackup) {
          logDebug(`Dropping temporary backup database: ${backupDatabase}`)
          try {
            await engine.terminateConnections(config, backupDatabase)
            await engine.dropDatabase(config, backupDatabase)
          } catch {
            // Ignore errors - backup cleanup is best-effort
          }
        }
      }

      try {
        await unlink(tempOriginalDump)
      } catch {
        // Ignore errors
      }

      return {
        success: true,
        mode: 'replace' as const,
        container: config.name,
        port: config.port,
        database: targetDatabase,
        databaseUrl: engine.getConnectionString(config, targetDatabase),
        backupDatabase: keepBackup ? backupDatabase : undefined,
        backupUrl: keepBackup
          ? engine.getConnectionString(config, backupDatabase)
          : undefined,
        source: this.redactUrl(options.fromUrl),
        excludedTables: options.excludeTables?.length
          ? options.excludeTables
          : undefined,
        excludedTableData: options.excludeTableData?.length
          ? options.excludeTableData
          : undefined,
        ...(warnings.length > 0 ? { warnings } : {}),
        message: keepBackup
          ? `Pulled remote data into "${targetDatabase}", backup at "${backupDatabase}"`
          : `Pulled remote data into "${targetDatabase}"`,
      }
    }).catch(async (error: unknown) => {
      // The kept backup database has to show up in SpinDB.
      if (keepOriginalCopies) await this.syncRegistry(config)
      throw withNote(error, note)
    })

    // Sync registry with actual databases on server after transaction commits
    // This captures the backup database (if kept) and any other databases
    await this.syncRegistry(config)

    return result
  }

  private async executeCloneMode(
    config: ContainerConfig,
    engine: BaseEngine,
    targetDatabase: string,
    options: PullOptions,
  ): Promise<PullResult> {
    const timestamp = this.generateTimestamp()
    const tempRemoteDump = join(
      tmpdir(),
      `spindb-remote-${timestamp}-${randomUUID()}.dump`,
    )
    // A termination mid-dump skips the transaction rollbacks that delete this
    // file, so it is registered for removal on SIGTERM/SIGINT/SIGHUP too.
    registerTempDump(tempRemoteDump)

    let note: string | undefined

    return withTransaction(async (tx) => {
      // Step 1: Dump remote to temp file. This comes before the drop below so an
      // unreachable remote or a failed dump leaves the existing copy alone.
      logDebug(`Dumping remote database to: ${tempRemoteDump}`)
      await engine.dumpFromConnectionString(options.fromUrl, tempRemoteDump, {
        ...buildRemoteDumpOptions(options),
        // Prefer a client tool matching this container's version when the
        // engine keeps several installed.
        targetVersion: config.version,
      })
      tx.addRollback({
        description: 'Delete remote dump temp file',
        execute: async () => {
          try {
            await rm(tempRemoteDump, { recursive: true, force: true })
          } catch {
            // Ignore errors
          }
        },
      })
      assertDumpExists(tempRemoteDump)

      // Step 2: Save, then drop the target if it exists (--force required)
      let savedCopy: string | undefined
      let isDropped = false
      let isCreated = false
      // Without --force, only a database proven absent is ours to drop.
      let canDropTarget = true
      if (options.force) {
        if (
          !options.noBackup &&
          !(await this.isMissingFromListing(config, engine, targetDatabase))
        ) {
          savedCopy = await saveCopyBeforeRestore({
            engine,
            config,
            database: targetDatabase,
          })
        }
      } else {
        const presence = await this.assertNotOnServer(
          config,
          engine,
          targetDatabase,
        )
        canDropTarget = presence === false
      }
      tx.addRollback({
        description: `Undo changes to target database "${targetDatabase}"`,
        execute: async () => {
          if (savedCopy && !isDropped && !isCreated) {
            note = `"${targetDatabase}" could not be dropped and was left as it is. If anything is missing, its data from before the pull is in the file ${savedCopy}`
            return
          }
          if (savedCopy) {
            const isBack = await this.putOriginalBack(
              { engine, config, database: targetDatabase },
              { path: savedCopy, isRecreated: isCreated },
            )
            if (isBack) await this.removeSavedCopy(savedCopy)
            note = isBack
              ? `Rolled back: "${targetDatabase}" has its original data again.`
              : `"${targetDatabase}" could not be rolled back and may be incomplete. Its original data is in the file ${savedCopy}`
            return
          }
          if (!canDropTarget) {
            note = `"${targetDatabase}" was not removed, because SpinDB could not tell whether it existed before this pull. It may hold part of the remote data.`
            return
          }
          if (options.force && !isDropped && !isCreated) {
            note = `"${targetDatabase}" could not be dropped and was left as it is.`
            return
          }
          if (options.force && options.noBackup) {
            note = `"${targetDatabase}" was being replaced with --no-backup, so SpinDB has no copy of any old data in it.`
          }
          try {
            await engine.dropDatabase(config, targetDatabase)
          } catch {
            // Ignore errors
          }
        },
      })
      if (options.force) {
        try {
          await engine.terminateConnections(config, targetDatabase)
          await engine.dropDatabase(config, targetDatabase)
          isDropped = true
        } catch {
          // Ignore errors
        }
      }

      // Step 3: Create target database
      logDebug(`Creating target database: ${targetDatabase}`)
      await engine.createDatabase(config, targetDatabase)
      isCreated = true

      // Step 4: Restore remote into target
      logDebug(`Restoring remote data into: ${targetDatabase}`)
      const remoteRestore = await engine.restore(config, tempRemoteDump, {
        database: targetDatabase,
        createDatabase: false,
        jobs: options.jobs,
      })
      assertRestoreSucceeded(
        remoteRestore,
        `loading remote data into "${targetDatabase}"`,
      )

      const warnings = await engine.copyRemoteStoredCode(config, {
        fromUrl: options.fromUrl,
        database: targetDatabase,
      })

      // Step 5: Cleanup
      try {
        await rm(tempRemoteDump, { recursive: true, force: true })
      } catch {
        // Ignore errors
      }
      releaseTempDump(tempRemoteDump)

      // Step 6: Run post-script if provided
      if (options.postScript) {
        const context: PullContext = {
          container: config.name,
          engine: config.engine,
          mode: 'clone',
          port: config.port,
          newDatabase: targetDatabase,
          newUrl: engine.getConnectionString(config, targetDatabase),
          // Clone mode has no original database (we're creating a new one)
        }

        await this.runPostScript(options.postScript, context)
      }

      // Step 7: Sync registry with actual databases on server
      await this.syncRegistry(config)
      if (savedCopy) await this.removeSavedCopy(savedCopy)

      return {
        success: true,
        mode: 'clone' as const,
        container: config.name,
        port: config.port,
        database: targetDatabase,
        databaseUrl: engine.getConnectionString(config, targetDatabase),
        source: this.redactUrl(options.fromUrl),
        excludedTables: options.excludeTables?.length
          ? options.excludeTables
          : undefined,
        excludedTableData: options.excludeTableData?.length
          ? options.excludeTableData
          : undefined,
        ...(warnings.length > 0 ? { warnings } : {}),
        message: `Cloned remote data into new database "${targetDatabase}"`,
      }
    }).catch((error: unknown) => {
      throw withNote(error, note)
    })
  }

  /**
   * Put the original back into a clean database. Returns true only when all of
   * it is known to be back.
   */
  private async putOriginalBack(
    target: { engine: BaseEngine; config: ContainerConfig; database: string },
    options: { path: string; isRecreated: boolean },
  ): Promise<boolean> {
    if (options.isRecreated) {
      try {
        // putCopyBack ignores a failed drop, which would restore the original
        // on top of the half-loaded remote data.
        await target.engine.clearDatabase(target.config, target.database)
      } catch (error) {
        logDebug(
          `Could not drop "${target.database}" to roll back: ${describeThrown(error).message}`,
        )
        return false
      }
    }
    const { restored } = await putCopyBack(target, options.path)
    return restored
  }

  private async removeSavedCopy(path: string): Promise<void> {
    try {
      await rm(dirname(path), { recursive: true, force: true })
    } catch (error) {
      logDebug(`Could not remove ${path}: ${describeThrown(error).message}`)
    }
  }

  /** Never throws: a failed sync must not change the outcome of the pull. */
  private async syncRegistry(config: ContainerConfig): Promise<void> {
    try {
      await containerManager.syncDatabases(config.name)
    } catch (error) {
      logDebug(
        `Failed to sync databases for "${config.name}": ${describeThrown(error).message}`,
      )
    }
  }

  private async runPostScript(
    scriptPath: string,
    context: PullContext,
  ): Promise<void> {
    logDebug(`Running post-pull script: ${scriptPath}`)

    // Write context to temp JSON file so scripts can read it
    const contextFile = join(
      tmpdir(),
      `spindb-context-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
    )
    await writeFile(contextFile, JSON.stringify(context, null, 2), 'utf-8')

    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawn(scriptPath, [], {
          env: {
            ...process.env,
            // New: JSON context file with connection strings
            SPINDB_CONTEXT: contextFile,
            // Legacy env vars for backward compatibility
            SPINDB_CONTAINER: context.container,
            SPINDB_DATABASE: context.newDatabase,
            SPINDB_BACKUP_DATABASE: context.originalDatabase || '',
            SPINDB_PORT: String(context.port),
            SPINDB_ENGINE: context.engine,
          },
          stdio: 'inherit',
        })

        proc.on('close', (code) => {
          if (code === 0) {
            resolve()
          } else {
            reject(new Error(`Post-pull script exited with code ${code}`))
          }
        })

        proc.on('error', reject)
      })
    } finally {
      // Clean up context file
      try {
        await unlink(contextFile)
      } catch {
        // Ignore errors
      }
    }
  }

  private generateTimestamp(): string {
    const now = new Date()
    return [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
      '_',
      String(now.getHours()).padStart(2, '0'),
      String(now.getMinutes()).padStart(2, '0'),
      String(now.getSeconds()).padStart(2, '0'),
    ].join('')
  }

  private redactUrl(url: string): string {
    try {
      const parsed = new URL(url)
      if (parsed.password) parsed.password = '***'
      return parsed.toString()
    } catch {
      return '[invalid url]'
    }
  }

  /**
   * Check if a database exists in SpinDB's tracking.
   *
   * Note: This only checks SpinDB's tracked databases, not the actual database server.
   * Databases created outside SpinDB (e.g., via psql) won't be detected.
   * Use `spindb databases add` to track externally created databases.
   */
  private async databaseExists(
    config: ContainerConfig,
    database: string,
  ): Promise<boolean> {
    const tracked = config.databases || [config.database]
    if (tracked.includes(database)) return true

    // Also check if it's the primary database
    if (database === config.database) return true

    return false
  }

  /**
   * Whether there is nothing to save under this name. Only for engines whose
   * listing shows every database that holds data.
   */
  private async isMissingFromListing(
    config: ContainerConfig,
    engine: BaseEngine,
    database: string,
  ): Promise<boolean> {
    if (!canCreateDatabase(config.engine)) return false
    try {
      return !(await engine.listDatabases(config)).includes(database)
    } catch (error) {
      logDebug(`Could not list databases: ${describeThrown(error).message}`)
      return false
    }
  }

  private alreadyExistsError(database: string): Error {
    return new Error(
      `Database "${database}" already exists. Use --force to overwrite.`,
    )
  }

  /**
   * Refuse a database that is on the server but not tracked. Returns false when
   * it is proven absent, or 'unknown'.
   */
  private async assertNotOnServer(
    config: ContainerConfig,
    engine: BaseEngine,
    database: string,
  ): Promise<DatabasePresence> {
    const { presence } = await probeDatabasePresence({
      engine,
      container: config,
      name: database,
    })
    let isListed = presence === true
    // For the other engines a missing name proves nothing, but a listed one does.
    if (!canDetectMissingDatabase(config.engine)) {
      try {
        isListed = (await engine.listDatabases(config)).includes(database)
      } catch (error) {
        logDebug(`Could not list databases: ${describeThrown(error).message}`)
      }
    }
    if (isListed) throw this.alreadyExistsError(database)
    return presence
  }

  private dryRunResult(
    config: ContainerConfig,
    engine: BaseEngine,
    database: string,
    timestamp: string,
    options: PullOptions,
    isCloneMode: boolean,
  ): PullResult {
    const backupDatabase = isCloneMode ? undefined : `${database}_${timestamp}`
    const keepBackup = !options.noBackup && !isCloneMode
    return {
      success: true,
      mode: isCloneMode ? 'clone' : 'replace',
      container: config.name,
      port: config.port,
      database,
      databaseUrl: engine.getConnectionString(config, database),
      backupDatabase: keepBackup ? backupDatabase : undefined,
      backupUrl: keepBackup
        ? engine.getConnectionString(config, backupDatabase!)
        : undefined,
      source: this.redactUrl(options.fromUrl),
      excludedTables: options.excludeTables?.length
        ? options.excludeTables
        : undefined,
      excludedTableData: options.excludeTableData?.length
        ? options.excludeTableData
        : undefined,
      message: '[DRY RUN] No changes made',
    }
  }
}

export const pullManager = new PullManager()
