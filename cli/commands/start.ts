import { Command } from 'commander'
import { spawn } from 'child_process'
import chalk from 'chalk'
import { containerManager } from '../../core/container-manager'
import { processManager } from '../../core/process-manager'
import { startWithRetry } from '../../core/start-with-retry'
import { ensurePrimaryDatabase } from '../../core/primary-database'
import { getEngine } from '../../engines'
import { ensureStartBinaries } from '../../core/start-binaries'
import { getEngineDefaults } from '../../config/defaults'
import { promptContainerSelect, promptConfirm } from '../ui/prompts'
import { createSpinner } from '../ui/spinner'
import { uiWarning, uiInfo } from '../ui/theme'
import { Engine, isFileBasedEngine, isRemoteContainer } from '../../types'
import { exitWithError, logDebug } from '../../core/error-handler'
import { isShorthandVersion } from '../../core/version-utils'
import { getEngineMetadata } from '../helpers'
import { isV1 as isFerretDBv1 } from '../../engines/ferretdb/version-maps'

/**
 * Print notices the engine reported while starting. Under --json, stdout holds
 * only the JSON result, so notices go to stderr; they never fail the start.
 */
export function reportStartNotices(
  notices: string[],
  options: { json?: boolean },
): void {
  for (const notice of notices) {
    if (options.json) console.error(notice)
    else console.log(uiWarning(notice))
  }
}

type WasRunningOutcome = {
  name: string
  engine: string
  port: number
  connectionString?: string
  error?: string
}

/**
 * Start one container through this same CLI (`spindb start <name> --json
 * --strict-port`), so every start path (binaries, pins, auth, readiness)
 * stays in one place. Strict: a database comes back on the port it had.
 */
async function startViaCli(
  name: string,
): Promise<{ ok: boolean; json: Record<string, unknown> | null }> {
  const args = [
    ...process.execArgv,
    process.argv[1],
    'start',
    name,
    '--json',
    '--strict-port',
    '--force',
  ]
  const { stdout, code } = await new Promise<{ stdout: string; code: number }>(
    (resolvePromise, reject) => {
      const child = spawn(process.execPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString()
      })
      child.on('error', reject)
      child.on('close', (exitCode) =>
        resolvePromise({ stdout: out, code: exitCode ?? 1 }),
      )
    },
  )
  let json: Record<string, unknown> | null = null
  const lines = stdout.trim().split('\n')
  for (let i = lines.length - 1; i >= 0 && !json; i--) {
    try {
      const parsed = JSON.parse(lines[i])
      if (parsed && typeof parsed === 'object') json = parsed
    } catch {
      // not the JSON line
    }
  }
  if (!json) {
    try {
      json = JSON.parse(stdout)
    } catch {
      // pretty-printed or no JSON at all
    }
  }
  return { ok: code === 0, json }
}

/**
 * `spindb start --was-running`: start every server container that was
 * running when the machine last shut down or restarted (saved status
 * "running", no live process). With --dry-run, only list them, for scripts.
 */
async function startWasRunning(options: {
  name?: string
  json?: boolean
  dryRun?: boolean
}): Promise<void> {
  if (options.name) {
    return exitWithError({
      message: 'Pass a container name or --was-running, not both.',
      json: options.json,
    })
  }
  const targets = await containerManager.listWasRunning()
  const summary = targets.map((c) => ({
    name: c.name,
    engine: c.engine,
    port: c.port,
  }))

  if (options.dryRun) {
    if (options.json) {
      console.log(JSON.stringify({ dryRun: true, wasRunning: summary }))
    } else if (summary.length === 0) {
      console.log(
        uiInfo('Nothing was left running at the last shutdown or restart.'),
      )
    } else {
      console.log(uiInfo('Would start:'))
      for (const c of summary) {
        console.log(
          chalk.gray('  ') +
            chalk.cyan(c.name.padEnd(24)) +
            chalk.white(c.engine.padEnd(14)) +
            chalk.green(String(c.port)),
        )
      }
    }
    return
  }

  const started: WasRunningOutcome[] = []
  const failed: WasRunningOutcome[] = []
  if (summary.length === 0 && !options.json) {
    console.log(
      uiInfo('Nothing was left running at the last shutdown or restart.'),
    )
  }

  // Sequential: several cold starts at once compete for disk and CPU, and
  // two databases sharing a port must not race for it.
  for (const c of summary) {
    const spinner = options.json ? null : createSpinner(`Starting ${c.name}...`)
    spinner?.start()
    const { ok, json } = await startViaCli(c.name)
    if (ok) {
      const connectionString =
        typeof json?.connectionString === 'string'
          ? json.connectionString
          : undefined
      started.push({ ...c, ...(connectionString ? { connectionString } : {}) })
      spinner?.succeed(`Started ${c.name} on port ${c.port}`)
    } else {
      const error =
        typeof json?.error === 'string' ? json.error : 'start failed'
      failed.push({ ...c, error })
      spinner?.fail(`Failed to start ${c.name}`)
      if (!options.json) console.log(chalk.gray(`  ${error}`))
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify({ success: failed.length === 0, started, failed }),
    )
  }
  if (failed.length > 0) process.exit(1)
}

export const startCommand = new Command('start')
  .description('Start a container')
  .argument('[name]', 'Container name')
  .option('-j, --json', 'Output result as JSON')
  .option('-f, --force', 'Skip confirmation prompts (e.g., binary downloads)')
  .option(
    '--bind <address>',
    'Bind address (default: 127.0.0.1). Persisted for future starts.',
  )
  .option(
    '--auth',
    'Enable authentication (MongoDB: --auth flag, FerretDB v2: SCRAM). Persisted.',
  )
  .option(
    '--no-auth',
    'Disable authentication (FerretDB v2: pass --no-auth). Persisted.',
  )
  .option(
    '--memory-budget-mb <number>',
    'Soft memory budget in MB; engines run lean within it (0 clears it). Persisted.',
  )
  .option(
    '--strict-port',
    'Fail if the configured port is in use instead of moving to a new port',
  )
  .option(
    '--no-scheduled-jobs',
    'Suppress PostgreSQL scheduled jobs for this server process only',
  )
  .option(
    '--was-running',
    'Start every container that was running when the machine last shut down or restarted (on its own port, never moved)',
  )
  .option('--dry-run', 'With --was-running: only list what would start')
  .option(
    '--no-recreate-database',
    'Leave a missing primary database missing instead of recreating it empty (engines that can detect it; reported as primaryDatabase.state)',
  )
  .action(
    async (
      name: string | undefined,
      options: {
        json?: boolean
        force?: boolean
        bind?: string
        auth?: boolean
        memoryBudgetMb?: string
        strictPort?: boolean
        recreateDatabase?: boolean
        scheduledJobs?: boolean
        wasRunning?: boolean
        dryRun?: boolean
      },
    ) => {
      try {
        if (options.wasRunning) {
          return await startWasRunning({
            name,
            json: options.json,
            dryRun: options.dryRun,
          })
        }
        if (options.dryRun) {
          return exitWithError({
            message: '--dry-run works only with --was-running.',
            json: options.json,
          })
        }
        let containerName = name

        if (!containerName) {
          // JSON mode requires container name argument
          if (options.json) {
            return exitWithError({
              message: 'Container name is required',
              json: true,
            })
          }

          const containers = await containerManager.list()
          const stopped = containers.filter(
            (c) => c.status !== 'running' && c.status !== 'linked',
          )

          if (stopped.length === 0) {
            if (containers.length === 0) {
              console.log(
                uiWarning(
                  'No containers found. Create one with: spindb create',
                ),
              )
            } else {
              console.log(uiWarning('All containers are already running'))
            }
            return
          }

          const selected = await promptContainerSelect(
            stopped,
            'Select container to start:',
          )
          if (!selected) return
          containerName = selected
        }

        const config = await containerManager.getConfig(containerName)
        if (!config) {
          return exitWithError({
            message: `Container "${containerName}" not found`,
            json: options.json,
          })
        }

        const { engine: engineName } = config

        if (
          options.scheduledJobs === false &&
          engineName !== Engine.PostgreSQL
        ) {
          return exitWithError({
            message: '--no-scheduled-jobs is supported only for PostgreSQL',
            json: options.json,
          })
        }

        // Remote containers are managed externally
        if (isRemoteContainer(config)) {
          if (options.json) {
            console.log(
              JSON.stringify({
                success: true,
                name: containerName,
                status: 'linked',
                message: `"${containerName}" is a linked remote database — managed externally.`,
              }),
            )
          } else {
            console.log(
              uiWarning(
                `"${containerName}" is a linked remote database — managed externally.`,
              ),
            )
          }
          return
        }

        // Auto-migrate shorthand version → full version (A9 forward-compat).
        // Containers created by old spindb stored shorthand like 'version: 17';
        // new spindb stores 'version: 17.10.0'. On first start under new spindb,
        // we silently upgrade the persisted value so future starts are immune
        // to defaults-block drift. Skip for file-based engines (SQLite/DuckDB
        // don't pin binary versions per data file) and for remote/'unknown'.
        if (
          !isFileBasedEngine(engineName) &&
          config.version &&
          config.version !== 'unknown' &&
          isShorthandVersion(config.version)
        ) {
          const dbEngine = getEngine(engineName)
          const fullVersion = dbEngine.resolveFullVersion(config.version)
          if (fullVersion !== config.version) {
            if (!options.json) {
              console.log(
                uiInfo(
                  `Pinning ${containerName} to ${dbEngine.displayName} ${fullVersion} (was ${config.version})`,
                ),
              )
            }
            await containerManager.updateConfig(containerName, {
              version: fullVersion,
            })
            config.version = fullVersion
          }
        }

        // A container created with --no-start has never run, so its primary
        // database has never existed and the first start creates it
        const firstStart = config.status === 'created'

        // A `partial` instance (one of the engine's two processes died) is
        // started, not reported as running: the engine's start stops what is
        // left and brings both processes back up.
        const runState = await processManager.getRunState(containerName, {
          engine: engineName,
        })
        if (runState === 'partial') {
          logDebug('Container is partially running; starting it again', {
            containerName,
            engine: engineName,
          })
        }
        if (runState === 'running') {
          if (options.json) {
            return exitWithError({
              message: `Container "${containerName}" is already running`,
              json: true,
            })
          }
          console.log(
            uiWarning(`Container "${containerName}" is already running`),
          )
          return
        }

        // Reject unsupported DocumentDB options before persisting either one.
        if (engineName === Engine.DocumentDB) {
          if (options.auth === false) {
            return exitWithError({
              message:
                'DocumentDB requires authentication; --no-auth is unsupported',
              json: options.json,
            })
          }
          if (
            options.bind &&
            !['127.0.0.1', '0.0.0.0'].includes(options.bind)
          ) {
            return exitWithError({
              message: 'DocumentDB supports --bind 127.0.0.1 or 0.0.0.0',
              json: options.json,
            })
          }
        }

        // Persist bind address if provided
        if (options.bind) {
          await containerManager.updateConfig(containerName, {
            bindAddress: options.bind,
          })
          config.bindAddress = options.bind
        }

        // Persist auth mode if --auth or --no-auth was provided
        // Commander parses --no-auth as options.auth === false
        if (options.auth !== undefined) {
          const isFerretV1 =
            engineName === Engine.FerretDB && isFerretDBv1(config.version)
          const authSupported =
            engineName === Engine.MongoDB ||
            engineName === Engine.DocumentDB ||
            (engineName === Engine.FerretDB && !isFerretV1)
          if (!authSupported) {
            if (!options.json) {
              const reason = isFerretV1
                ? '--auth/--no-auth is not supported for FerretDB v1'
                : `--auth/--no-auth is not supported for ${engineName}`
              console.log(uiWarning(reason))
            }
          } else {
            await containerManager.updateConfig(containerName, {
              authEnabled: options.auth,
            })
            config.authEnabled = options.auth
          }
        }

        // Persist the memory budget if provided (0 clears it). The engine
        // applies it on this start and every future start from the persisted
        // config - this is how a caller backfills an existing database (or
        // updates it on a plan change) without recreating it.
        if (options.memoryBudgetMb !== undefined) {
          const parsed = parseInt(options.memoryBudgetMb, 10)
          if (!Number.isFinite(parsed) || parsed < 0) {
            return exitWithError({
              message:
                'Invalid --memory-budget-mb value: must be a non-negative integer (0 clears it)',
              json: options.json,
            })
          }
          await containerManager.updateConfig(containerName, {
            memoryBudgetMb: parsed,
          })
          config.memoryBudgetMb = parsed
        }

        const engineDefaults = getEngineDefaults(engineName)
        const engine = getEngine(engineName)

        // Make sure the pinned binaries are on disk before engine.start().
        // Same check for every server engine: the exact pinned version is
        // downloaded when missing (a different patch is never substituted).
        // Interactive (TTY, no --json/--force): ask first. Otherwise download
        // without a prompt - a prompt on a closed stdin can only throw.
        const interactive =
          !options.json && !options.force && Boolean(process.stdin.isTTY)
        const downloadSpinner = options.json
          ? null
          : createSpinner(
              `${engine.displayName} ${config.version} is not installed, downloading...`,
            )
        try {
          const binaries = await ensureStartBinaries({
            engine,
            engineName,
            version: config.version,
            confirm: interactive
              ? (message) => promptConfirm(message, true)
              : undefined,
            onDownloadStart: () => downloadSpinner?.start(),
            onProgress: ({ stage, message }) => {
              if (!downloadSpinner) return
              downloadSpinner.text =
                stage === 'cached'
                  ? `${engine.displayName} ${config.version} ready`
                  : message
            },
          })
          if (binaries.kind === 'declined') {
            console.log(
              chalk.gray(
                `  Run "${binaries.manualCommand}" to download manually.`,
              ),
            )
            return
          }
          if (binaries.kind === 'downloaded') {
            downloadSpinner?.succeed(
              `${engine.displayName} ${config.version} downloaded`,
            )
          }
        } catch (downloadError) {
          downloadSpinner?.fail(
            `Failed to download ${engine.displayName} ${config.version} for "${containerName}"`,
          )
          throw downloadError
        }

        const spinner = options.json
          ? null
          : createSpinner(`Starting ${containerName}...`)
        spinner?.start()

        const notices: string[] = []
        const result = await startWithRetry({
          engine,
          config,
          strictPort: options.strictPort,
          disableScheduledJobs: options.scheduledJobs === false,
          onNotice: (message) => notices.push(message),
          onPortChange: (oldPort, newPort) => {
            if (spinner) {
              spinner.text = `Port ${oldPort} was in use, retrying with port ${newPort}...`
            }
          },
        })

        if (!result.success) {
          spinner?.fail(`Failed to start "${containerName}"`)
          return exitWithError({
            message: result.error?.message || 'Unknown error',
            json: options.json,
          })
        }

        await containerManager.updateConfig(containerName, {
          status: 'running',
        })

        if (result.retriesUsed > 0) {
          spinner?.warn(
            `Container "${containerName}" started on port ${result.finalPort} (original port was in use)`,
          )
        } else {
          spinner?.succeed(`Container "${containerName}" started`)
        }
        reportStartNotices(notices, { json: options.json })

        // Ensure user's database exists (may already exist, which is fine).
        // Skip engines that don't support multiple databases (libsql, sqlite,
        // redis, valkey, questdb, tigerbeetle, duckdb): the instance/file IS the
        // database, so createDatabase throws UnsupportedOperationError and
        // surfaces a spurious "Failed to create database" on every start/wake.
        // Engines that can detect a missing database probe first, so a primary
        // dropped inside the server is reported instead of silently recreated.
        const dbSpinner = options.json
          ? null
          : createSpinner(`Ensuring database "${config.database}" exists...`)
        const { primaryDatabase, ensure, listedDatabases } =
          await ensurePrimaryDatabase({
            engine,
            config,
            superuser: engineDefaults.superuser,
            recreate: options.recreateDatabase !== false,
            firstStart,
            onEnsureStart: () => dbSpinner?.start(),
          })
        if (ensure.kind === 'ready') {
          dbSpinner?.succeed(`Database "${config.database}" ready`)
        } else if (ensure.kind === 'failed') {
          dbSpinner?.fail(`Failed to create database "${config.database}"`)
          logDebug(`createDatabase error: ${ensure.message}`)
        }

        if (!options.json) {
          if (primaryDatabase.state === 'recreated') {
            console.log(
              uiWarning(
                `Database "${primaryDatabase.name}" was missing on the server and has been recreated empty. Its previous data is not in it; restore from a backup if you need it.`,
              ),
            )
          } else if (primaryDatabase.state === 'missing') {
            console.log(
              uiWarning(
                `Database "${primaryDatabase.name}" does not exist on the server. Recreate it with: spindb databases create ${containerName} ${primaryDatabase.name}`,
              ),
            )
          }
        }

        // Sync database registry with actual server state (silent, non-blocking)
        if (!isFileBasedEngine(config.engine)) {
          try {
            await containerManager.syncDatabases(containerName, {
              listed: listedDatabases ?? undefined,
            })
          } catch (syncError) {
            // Don't fail start if sync fails - just log for debugging
            logDebug(
              `Failed to sync databases for ${containerName}: ${syncError}`,
            )
          }
        }

        const connectionString = engine.getConnectionString(config)

        if (options.json) {
          const metadata = await getEngineMetadata(config.engine)
          console.log(
            JSON.stringify({
              success: true,
              name: containerName,
              engine: config.engine,
              port: result.finalPort,
              connectionString,
              portChanged: result.retriesUsed > 0,
              primaryDatabase,
              ...metadata,
            }),
          )
        } else {
          console.log()
          console.log(chalk.gray('  Connection string:'))
          console.log(chalk.cyan(`  ${connectionString}`))
          console.log()
          console.log(chalk.gray('  Connect with:'))
          console.log(chalk.cyan(`  spindb connect ${containerName}`))
          console.log()
        }
      } catch (error) {
        const e = error as Error
        return exitWithError({ message: e.message, json: options.json })
      }
    },
  )
