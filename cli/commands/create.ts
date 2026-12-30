import { Command } from 'commander'
import { existsSync } from 'fs'
import chalk from 'chalk'
import { containerManager } from '../../core/container-manager'
import { portManager } from '../../core/port-manager'
import { getEngine } from '../../engines'
import { getEngineDefaults } from '../../config/defaults'
import { getDumpToolName } from '../../config/engines-registry'
import {
  promptCreateOptions,
  promptInstallDependencies,
  promptContainerName,
  promptConfirm,
} from '../ui/prompts'
import { createSpinner } from '../ui/spinner'
import { header, connectionBox } from '../ui/theme'
import { getEngineTestingLabel } from '../constants'
import {
  getMissingDependencies,
  clientToolCheckRequired,
} from '../../core/dependency-manager'
import { platformService } from '../../core/platform-service'
import { startWithRetry } from '../../core/start-with-retry'
import { TransactionManager } from '../../core/transaction-manager'
import {
  StopRefusedError,
  isValidDatabaseName,
  exitWithError,
  logWarning,
} from '../../core/error-handler'
import {
  registerTempDump,
  removeTempDump,
  tempDumpPathFor,
} from '../../core/temp-dump-cleanup'
import {
  classifyRestoreOutcome,
  restoreDiagnosticsJson,
  restoreErrorReportLines,
  restoreFailureMessage,
} from '../../core/restore-outcome'
import { resolve } from 'path'
import { Engine, Platform, ALL_ENGINES, type RestoreResult } from '../../types'
import { canCreateDatabase } from '../../core/database-capabilities'
import { getReleaseType as getHostdbReleaseType } from 'hostdb'
import {
  FERRETDB_VERSION_MAP,
  isV1 as isFerretDBv1,
} from '../../engines/ferretdb/version-maps'
import type { BaseEngine } from '../../engines/base-engine'
import { getEngineMetadata } from '../helpers'

async function ensureFileBasedBinaries(
  dbEngine: BaseEngine,
  version: string,
  json?: boolean,
): Promise<void> {
  const binarySpinner = json
    ? null
    : createSpinner(`Checking ${dbEngine.displayName} ${version} binaries...`)
  binarySpinner?.start()

  try {
    await dbEngine.ensureBinaries(version, ({ stage, message }) => {
      if (binarySpinner) {
        binarySpinner.text =
          stage === 'cached'
            ? `${dbEngine.displayName} ${version} binaries ready (cached)`
            : message
      }
    })
    binarySpinner?.succeed(`${dbEngine.displayName} ${version} binaries ready`)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    binarySpinner?.fail(`${dbEngine.displayName} ${version} not available`)
    return exitWithError({
      message: `${dbEngine.displayName} ${version} not available: ${detail}`,
      json,
    })
  }
}

/**
 * Simplified SQLite container creation flow
 * SQLite is file-based, so no port, start/stop, or server management needed
 */
async function createSqliteContainer(
  containerName: string,
  dbEngine: BaseEngine,
  version: string,
  options: {
    path?: string
    from?: string | null
    connect?: boolean
    force?: boolean
    json?: boolean
  },
): Promise<void> {
  const {
    path: filePath,
    from: restoreLocation,
    connect,
    force,
    json,
  } = options

  // File-based engines bypass the common server create flow, so ensure the
  // exact requested binary version here before the generic dependency check.
  await ensureFileBasedBinaries(dbEngine, version, json)

  // Check dependencies
  const depsSpinner = json ? null : createSpinner('Checking required tools...')
  depsSpinner?.start()

  const missingDeps = await getMissingDependencies('sqlite')
  if (missingDeps.length > 0) {
    if (json) {
      return exitWithError({
        message: `Missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
        json: true,
      })
    }
    depsSpinner?.warn(
      `Missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
    )
    const installed = await promptInstallDependencies(
      missingDeps[0].binary,
      'sqlite',
    )
    if (!installed) {
      return exitWithError({ message: 'Required tools not installed' })
    }
  } else {
    depsSpinner?.succeed('Required tools available')
  }

  // Check if container already exists
  if (await containerManager.exists(containerName)) {
    if (force) {
      // Delete existing container with force
      if (!json) {
        console.log(
          chalk.yellow(`  Removing existing container "${containerName}"...`),
        )
      }
      await containerManager.delete(containerName, { force: true })
    } else if (json) {
      return exitWithError({
        message: `Container "${containerName}" already exists. Use --force to overwrite.`,
        json: true,
      })
    } else {
      while (await containerManager.exists(containerName)) {
        console.log(
          chalk.yellow(`  Container "${containerName}" already exists.`),
        )
        containerName = await promptContainerName()
      }
    }
  }

  // Determine file path
  const defaultPath = `./${containerName}.sqlite`
  const absolutePath = resolve(filePath || defaultPath)

  // Check if file already exists
  if (existsSync(absolutePath)) {
    return exitWithError({
      message: `File already exists: ${absolutePath}`,
      json,
    })
  }

  const createSpinnerInstance = json
    ? null
    : createSpinner('Creating SQLite database...')
  createSpinnerInstance?.start()

  try {
    // Initialize the SQLite database file and register in registry
    await dbEngine.initDataDir(containerName, version, { path: absolutePath })
    createSpinnerInstance?.succeed('SQLite database created')
  } catch (error) {
    createSpinnerInstance?.fail('Failed to create SQLite database')
    throw error
  }

  // Handle --from restore
  if (restoreLocation) {
    const config = await containerManager.getConfig(containerName)
    if (config) {
      const format = await dbEngine.detectBackupFormat(restoreLocation)
      const restoreSpinner = json
        ? null
        : createSpinner(`Restoring from ${format.description}...`)
      restoreSpinner?.start()

      try {
        await dbEngine.restore(config, restoreLocation)
        restoreSpinner?.succeed('Backup restored successfully')
      } catch (error) {
        restoreSpinner?.fail('Failed to restore backup')
        // Clean up the created container on restore failure
        try {
          await containerManager.delete(containerName, { force: true })
        } catch {
          // Ignore cleanup errors - still throw the original restore error
        }
        throw error
      }
    }
  }

  const connectionString = `sqlite:///${absolutePath}`

  // Display success
  if (json) {
    const metadata = await getEngineMetadata('sqlite')
    console.log(
      JSON.stringify({
        success: true,
        name: containerName,
        engine: 'sqlite',
        version,
        path: absolutePath,
        database: containerName,
        connectionString,
        restored: !!restoreLocation,
        ...metadata,
      }),
    )
  } else {
    console.log()
    console.log(chalk.green('  ✓ SQLite database ready'))
    console.log()
    console.log(chalk.gray('  File path:'))
    console.log(chalk.cyan(`    ${absolutePath}`))
    console.log()
    console.log(chalk.gray('  Connection string:'))
    console.log(chalk.cyan(`    ${connectionString}`))
    console.log()

    if (connect) {
      const config = await containerManager.getConfig(containerName)
      if (config) {
        console.log(chalk.gray('  Opening shell...'))
        console.log()
        await dbEngine.connect(config)
      }
    } else {
      console.log(chalk.gray('  Connect with:'))
      console.log(chalk.cyan(`    spindb connect ${containerName}`))
      console.log()
    }
  }
}

/**
 * Simplified DuckDB container creation flow
 * DuckDB is file-based, so no port, start/stop, or server management needed
 */
async function createDuckDBContainer(
  containerName: string,
  dbEngine: BaseEngine,
  version: string,
  options: {
    path?: string
    from?: string | null
    connect?: boolean
    force?: boolean
    json?: boolean
  },
): Promise<void> {
  const {
    path: filePath,
    from: restoreLocation,
    connect,
    force,
    json,
  } = options

  // File-based engines bypass the common server create flow, so ensure the
  // exact requested binary version here before the generic dependency check.
  await ensureFileBasedBinaries(dbEngine, version, json)

  // Check dependencies
  const depsSpinner = json ? null : createSpinner('Checking required tools...')
  depsSpinner?.start()

  const missingDeps = await getMissingDependencies('duckdb')
  if (missingDeps.length > 0) {
    if (json) {
      return exitWithError({
        message: `Missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
        json: true,
      })
    }
    depsSpinner?.warn(
      `Missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
    )
    const installed = await promptInstallDependencies(
      missingDeps[0].binary,
      'duckdb',
    )
    if (!installed) {
      return exitWithError({ message: 'Required tools not installed' })
    }
  } else {
    depsSpinner?.succeed('Required tools available')
  }

  // Check if container already exists
  if (await containerManager.exists(containerName)) {
    if (force) {
      // Delete existing container with force
      if (!json) {
        console.log(
          chalk.yellow(`  Removing existing container "${containerName}"...`),
        )
      }
      await containerManager.delete(containerName, { force: true })
    } else if (json) {
      return exitWithError({
        message: `Container "${containerName}" already exists. Use --force to overwrite.`,
        json: true,
      })
    } else {
      while (await containerManager.exists(containerName)) {
        console.log(
          chalk.yellow(`  Container "${containerName}" already exists.`),
        )
        containerName = await promptContainerName()
      }
    }
  }

  // Determine file path — use explicit --path if given, otherwise let
  // initDataDir default to the container directory (not CWD, which varies
  // between local CLI and cloud docker exec contexts).
  const absolutePath = filePath ? resolve(filePath) : undefined

  // Check if file already exists (when explicit path is given)
  if (absolutePath && existsSync(absolutePath)) {
    return exitWithError({
      message: `File already exists: ${absolutePath}`,
      json,
    })
  }

  const createSpinnerInstance = json
    ? null
    : createSpinner('Creating DuckDB database...')
  createSpinnerInstance?.start()

  try {
    // Initialize the DuckDB database file and register in registry
    await dbEngine.initDataDir(
      containerName,
      version,
      absolutePath ? { path: absolutePath } : {},
    )
    createSpinnerInstance?.succeed('DuckDB database created')
  } catch (error) {
    createSpinnerInstance?.fail('Failed to create DuckDB database')
    throw error
  }

  // Handle --from restore
  if (restoreLocation) {
    const config = await containerManager.getConfig(containerName)
    if (config) {
      const format = await dbEngine.detectBackupFormat(restoreLocation)
      const restoreSpinner = json
        ? null
        : createSpinner(`Restoring from ${format.description}...`)
      restoreSpinner?.start()

      try {
        await dbEngine.restore(config, restoreLocation)
        restoreSpinner?.succeed('Backup restored successfully')
      } catch (error) {
        restoreSpinner?.fail('Failed to restore backup')
        // Clean up the created container on restore failure
        try {
          await containerManager.delete(containerName, { force: true })
        } catch {
          // Ignore cleanup errors - still throw the original restore error
        }
        throw error
      }
    }
  }

  // Get the actual file path from the registry (initDataDir may have defaulted)
  const registryEntry = await (
    await import('../../engines/duckdb/registry.js')
  ).duckdbRegistry.get(containerName)
  const actualPath = registryEntry?.filePath || absolutePath || containerName
  const connectionString = `duckdb:///${actualPath}`

  // Display success
  if (json) {
    const metadata = await getEngineMetadata('duckdb')
    console.log(
      JSON.stringify({
        success: true,
        name: containerName,
        engine: 'duckdb',
        version,
        path: absolutePath,
        database: containerName,
        connectionString,
        restored: !!restoreLocation,
        ...metadata,
      }),
    )
  } else {
    console.log()
    console.log(chalk.green('  ✓ DuckDB database ready'))
    console.log()
    console.log(chalk.gray('  File path:'))
    console.log(chalk.cyan(`    ${absolutePath}`))
    console.log()
    console.log(chalk.gray('  Connection string:'))
    console.log(chalk.cyan(`    ${connectionString}`))
    console.log()

    if (connect) {
      const config = await containerManager.getConfig(containerName)
      if (config) {
        console.log(chalk.gray('  Opening shell...'))
        console.log()
        await dbEngine.connect(config)
      }
    } else {
      console.log(chalk.gray('  Connect with:'))
      console.log(chalk.cyan(`    spindb connect ${containerName}`))
      console.log()
    }
  }
}

export function detectLocationType(location: string): {
  type: 'connection' | 'file' | 'not_found'
  inferredEngine?: Engine
} {
  if (
    location.startsWith('postgresql://') ||
    location.startsWith('postgres://')
  ) {
    return { type: 'connection', inferredEngine: Engine.PostgreSQL }
  }

  if (location.startsWith('mysql://')) {
    return { type: 'connection', inferredEngine: Engine.MySQL }
  }

  if (location.startsWith('sqlite://')) {
    return { type: 'connection', inferredEngine: Engine.SQLite }
  }

  if (location.startsWith('duckdb://')) {
    return { type: 'connection', inferredEngine: Engine.DuckDB }
  }

  if (location.startsWith('redis://') || location.startsWith('rediss://')) {
    return { type: 'connection', inferredEngine: Engine.Redis }
  }

  if (location.startsWith('valkey://') || location.startsWith('valkeys://')) {
    return { type: 'connection', inferredEngine: Engine.Valkey }
  }

  if (location.startsWith('meilisearch://')) {
    return { type: 'connection', inferredEngine: Engine.Meilisearch }
  }

  if (location.startsWith('influxdb://')) {
    return { type: 'connection', inferredEngine: Engine.InfluxDB }
  }

  if (existsSync(location)) {
    // Check if it's a SQLite file (case-insensitive)
    const lowerLocation = location.toLowerCase()
    if (
      lowerLocation.endsWith('.sqlite') ||
      lowerLocation.endsWith('.sqlite3')
    ) {
      return { type: 'file', inferredEngine: Engine.SQLite }
    }
    // Check if it's a DuckDB file (case-insensitive)
    // Note: We don't infer DuckDB from '.db' extension because it's commonly used by SQLite
    if (lowerLocation.endsWith('.duckdb') || lowerLocation.endsWith('.ddb')) {
      return { type: 'file', inferredEngine: Engine.DuckDB }
    }
    return { type: 'file' }
  }

  return { type: 'not_found' }
}

export const createCommand = new Command('create')
  .description('Create a new database container')
  .argument('[name]', 'Container name')
  .option(
    '-e, --engine <engine>',
    `Database engine (${ALL_ENGINES.join(', ')})`,
  )
  .option('--db-version <version>', 'Database version (e.g., 17, 8.0)')
  .option('-d, --database <database>', 'Database name')
  .option('-p, --port <port>', 'Port number')
  .option(
    '--strict-port',
    'Fail if the port is in use instead of moving to a new port',
  )
  .option(
    '--path <path>',
    'Path for SQLite/DuckDB database file (default: ./<name>.sqlite or ./<name>.duckdb)',
  )
  .option(
    '--max-connections <number>',
    'Maximum number of database connections (default: 200)',
  )
  .option(
    '--memory-budget-mb <number>',
    'Memory budget in MB. MySQL and MariaDB run lean within it; for libSQL it is a hard limit, and a query that needs more fails. Other engines ignore it',
  )
  .option(
    '-f, --force',
    'Overwrite existing container without prompting (deletes existing data)',
  )
  .option('--start', 'Start the container after creation (skip prompt)')
  .option('--no-start', 'Do not start the container after creation')
  .option('--connect', 'Open a shell connection after creation')
  .option(
    '--from <location>',
    'Restore from a dump file or connection string after creation',
  )
  .option(
    '--with-privileges',
    'Replay the GRANT/REVOKE statements in the restored dump instead of dropping them. Requires --from, PostgreSQL only, and only for custom/tar/directory dumps (a plain-SQL dump is replayed as written, so its grants always ran). Object ownership is still stripped.',
  )
  .option('-j, --json', 'Output result as JSON')
  .option(
    '--show-deprecated',
    'Show deprecated versions in the version selection list',
  )
  .action(
    async (
      name: string | undefined,
      options: {
        engine?: string
        dbVersion?: string
        database?: string
        port?: string
        strictPort?: boolean
        path?: string
        maxConnections?: string
        memoryBudgetMb?: string
        force?: boolean
        start?: boolean
        connect?: boolean
        from?: string
        withPrivileges?: boolean
        json?: boolean
        showDeprecated?: boolean
      },
    ) => {
      let tempDumpPath: string | null = null
      // How the --from restore turned out, when there was one. Mirrors the
      // `restore` command's contract so a create-with-import reports a partial
      // restore instead of a clean success.
      let restoreStatus: 'completed' | 'completed_with_errors' | undefined
      let restoreDiagnostics: Record<string, unknown> = {}
      // What the remote dump rewrote on its way in (a MariaDB source dumped
      // for a MySQL target, say). Human text in `--json` mode would sit ahead
      // of the JSON object and make stdout unparseable, so it is carried in
      // the payload instead of printed.
      let remoteDumpWarnings: string[] = []
      let warnings: string[] = []

      try {
        let containerName = name
        let engine: Engine = (options.engine as Engine) || Engine.PostgreSQL
        let version = options.dbVersion
        let database = options.database

        let restoreLocation: string | null = null
        let restoreType: 'connection' | 'file' | null = null

        if (options.from) {
          const locationInfo = detectLocationType(options.from)

          if (locationInfo.type === 'not_found') {
            return exitWithError({
              message: `Location not found: ${options.from}. Provide a valid file path or connection string (postgresql://, mysql://, redis://, sqlite://, duckdb://)`,
              json: options.json,
            })
          }

          restoreLocation = options.from
          restoreType = locationInfo.type

          if (!options.engine && locationInfo.inferredEngine) {
            engine = locationInfo.inferredEngine
            if (!options.json) {
              console.log(
                chalk.gray(
                  `  Inferred engine "${engine}" from connection string`,
                ),
              )
            }
          }

          if (options.start === false) {
            return exitWithError({
              message:
                'Cannot use --no-start with --from (restore requires running container)',
              json: options.json,
            })
          }
        }

        const engineDefaults = getEngineDefaults(engine)

        if (!version) {
          version = engineDefaults.defaultVersion
        }

        if (!containerName) {
          // JSON mode requires container name argument
          if (options.json) {
            return exitWithError({
              message: 'Container name is required',
              json: true,
            })
          }

          const answers = await promptCreateOptions({
            showDeprecated: options.showDeprecated,
          })
          containerName = answers.name
          engine = answers.engine as Engine
          version = answers.version
          database = answers.database
        }

        // FerretDB: force v1 on Windows (v2 requires postgresql-documentdb, not available on Windows)
        // Runs after both CLI and interactive paths have resolved engine + version
        if (
          engine === Engine.FerretDB &&
          !isFerretDBv1(version) &&
          platformService.getPlatformInfo().platform === Platform.Win32
        ) {
          version = FERRETDB_VERSION_MAP['1']
          if (!options.json) {
            console.log(
              chalk.yellow(
                `  FerretDB v2 is not supported on Windows — using v1 (${version})`,
              ),
            )
          }
        }

        // Redis/Valkey use numbered databases (0-15), default to "0"
        // Other engines default to container name (with hyphens replaced by underscores for SQL compatibility)
        if (engine === Engine.Redis || engine === Engine.Valkey) {
          database = database ?? '0'
          // Validate Redis/Valkey database is a pure integer string 0-15
          // Reject decimals ("1.5"), scientific notation ("1e2"), and trailing garbage ("5abc")
          if (!/^[0-9]+$/.test(database)) {
            return exitWithError({
              message:
                'Redis/Valkey database must be an integer between 0 and 15',
              json: options.json,
            })
          }
          const dbIndex = parseInt(database, 10)
          if (dbIndex < 0 || dbIndex > 15) {
            return exitWithError({
              message:
                'Redis/Valkey database must be an integer between 0 and 15',
              json: options.json,
            })
          }
        } else if (engine === Engine.TigerBeetle) {
          database = database ?? '0'
          if (!/^[0-9]+$/.test(database)) {
            return exitWithError({
              message: 'TigerBeetle cluster ID must be a non-negative integer',
              json: options.json,
            })
          }
          database = String(parseInt(database, 10))
        } else if (engine === Engine.LibSQL) {
          // libSQL runs a single SQLite database per instance
          database = database ?? 'main'
        } else {
          database = database ?? containerName.replace(/-/g, '_')
          // Validate database name to prevent SQL injection
          if (!isValidDatabaseName(database)) {
            return exitWithError({
              message:
                'Database name must start with a letter and contain only letters, numbers, and underscores',
              json: options.json,
            })
          }
        }

        if (!options.json) {
          console.log(header('Creating Database Container'))
          console.log()
        }

        // --with-privileges only means anything on a restore, and only where
        // the restore tool drops privileges to begin with (pg_restore).
        // Checked here so the interactive path, which picks the engine after
        // the flags are parsed, is held to the same rule.
        if (options.withPrivileges) {
          if (!restoreLocation) {
            return exitWithError({
              message:
                '--with-privileges requires --from (it only affects a restore)',
              json: options.json,
            })
          }
          if (engine !== Engine.PostgreSQL) {
            return exitWithError({
              message: `--with-privileges is not supported for ${engine}. It is available for postgresql, whose restore drops the dump's GRANT/REVOKE statements by default.`,
              json: options.json,
            })
          }
        }

        const dbEngine = getEngine(engine)

        // Pin the resolved full version into the container config so future
        // spindb upgrades (which may shift defaults['18'] from 18.4.0 → 18.6.0)
        // don't silently move existing containers onto a different binary.
        // The container locks itself to the version it was created against;
        // `spindb doctor` can opt the user into upgrading later.
        const resolvedVersion = dbEngine.resolveFullVersion(version)
        if (resolvedVersion !== version && !options.json) {
          console.log(
            chalk.gray(
              `  Resolved ${dbEngine.displayName} ${version} → ${resolvedVersion}`,
            ),
          )
        }
        version = resolvedVersion

        const testingLabel = getEngineTestingLabel(dbEngine.name)
        if (testingLabel && !options.json) {
          console.log(`  ${dbEngine.displayName}${testingLabel}`)
        }

        // Warn (non-blocking) when the user opts into a prerelease. Omitted in
        // --json mode so machine-readable output stays clean; JSON consumers can
        // detect prereleases from the resolved version token instead.
        const releaseChannel = getHostdbReleaseType(dbEngine.name, version)
        if (releaseChannel && releaseChannel !== 'ga' && !options.json) {
          const channelLabel =
            releaseChannel === 'rc'
              ? 'release candidate'
              : releaseChannel === 'alpha'
                ? 'an alpha release'
                : 'a beta release'
          logWarning(
            `${dbEngine.displayName} ${version} is ${releaseChannel === 'rc' ? 'a ' : ''}${channelLabel}. Not recommended for production; data directories are not compatible with the GA release.`,
          )
        }

        // SQLite has a simplified flow (no port, no start/stop)
        if (engine === Engine.SQLite) {
          await createSqliteContainer(containerName, dbEngine, version, {
            path: options.path,
            from: restoreLocation,
            connect: options.connect,
            force: options.force,
            json: options.json,
          })
          return
        }

        // DuckDB has a simplified flow (no port, no start/stop)
        if (engine === Engine.DuckDB) {
          await createDuckDBContainer(containerName, dbEngine, version, {
            path: options.path,
            from: restoreLocation,
            connect: options.connect,
            force: options.force,
            json: options.json,
          })
          return
        }

        // For server databases, validate --connect with --no-start
        if (options.connect && options.start === false) {
          return exitWithError({
            message:
              'Cannot use --no-start with --connect (connection requires running container)',
            json: options.json,
          })
        }

        // In JSON mode, require explicit --start or --no-start flag to avoid interactive prompts
        if (
          options.json &&
          options.start === undefined &&
          !restoreLocation &&
          !options.connect
        ) {
          return exitWithError({
            message:
              'In JSON mode, you must specify --start or --no-start for server databases',
            json: true,
          })
        }

        // Validate --max-connections if provided
        if (options.maxConnections) {
          const parsed = parseInt(options.maxConnections, 10)
          if (!Number.isFinite(parsed) || parsed <= 0) {
            return exitWithError({
              message:
                'Invalid --max-connections value: must be a positive integer',
              json: options.json,
            })
          }
        }

        // Validate --memory-budget-mb if provided
        if (options.memoryBudgetMb) {
          const parsed = parseInt(options.memoryBudgetMb, 10)
          if (!Number.isFinite(parsed) || parsed <= 0) {
            return exitWithError({
              message:
                'Invalid --memory-budget-mb value: must be a positive integer',
              json: options.json,
            })
          }
        }

        const portSpinner = options.json
          ? null
          : createSpinner('Finding available port...')
        portSpinner?.start()

        let port: number
        if (options.port) {
          port = parseInt(options.port, 10)
          const available = await portManager.isPortAvailable(port)
          if (!available) {
            portSpinner?.fail(
              `Port ${port} is already in use or blocked by the system`,
            )
            return exitWithError({
              message: `Port ${port} is already in use or blocked by the system`,
              json: options.json,
            })
          }
          portSpinner?.succeed(`Using port ${port}`)
        } else {
          const { port: foundPort, isDefault } =
            await portManager.findAvailablePort({
              preferredPort: engineDefaults.defaultPort,
              portRange: engineDefaults.portRange,
            })
          port = foundPort
          if (isDefault) {
            portSpinner?.succeed(`Using default port ${port}`)
          } else {
            portSpinner?.warn(
              `Default port ${engineDefaults.defaultPort} is in use, using port ${port}`,
            )
          }
        }

        // Ensure binaries FIRST for ALL engines - they may include client tools
        // (e.g., psql, pg_dump for PostgreSQL) and ensureBinaries registers tool
        // paths in config cache so getMissingDependencies can find them.
        // On Windows, engines like Redis have no system fallback paths, so binaries
        // must be downloaded before the dependency check or it will always fail.
        let binaryPath: string | undefined
        {
          const binarySpinner = options.json
            ? null
            : createSpinner(
                `Checking ${dbEngine.displayName} ${version} binaries...`,
              )
          binarySpinner?.start()

          try {
            // ensureBinaries handles cached binaries gracefully
            // and registers client tool paths in config (needed for dependency checks)
            binaryPath = await dbEngine.ensureBinaries(
              version,
              ({ stage, message }) => {
                if (binarySpinner) {
                  if (stage === 'cached') {
                    binarySpinner.text = `${dbEngine.displayName} ${version} binaries ready (cached)`
                  } else {
                    binarySpinner.text = message
                  }
                }
              },
            )
            binarySpinner?.succeed(
              `${dbEngine.displayName} ${version} binaries ready`,
            )
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error)
            binarySpinner?.fail(
              `${dbEngine.displayName} ${version} not available`,
            )
            if (options.json) {
              return exitWithError({
                message: `${dbEngine.displayName} ${version} not available: ${detail}`,
                json: true,
              })
            }
            throw error
          }
        }

        // Check client tools (psql, sqlite3, mongosh, ...) only when the
        // container will actually be started. With --no-start we are just
        // prebaking the data dir, so a missing client tool must not abort the
        // create (C-009). See clientToolCheckRequired for the full rationale.
        if (clientToolCheckRequired(options)) {
          const depsSpinner = options.json
            ? null
            : createSpinner('Checking required tools...')
          depsSpinner?.start()

          let missingDeps = await getMissingDependencies(engine)
          if (missingDeps.length > 0) {
            // In JSON mode, error out instead of prompting
            if (options.json) {
              return exitWithError({
                message: `Missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
                json: true,
              })
            }

            depsSpinner?.warn(
              `Missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
            )

            const installed = await promptInstallDependencies(
              missingDeps[0].binary,
              engine,
            )

            if (!installed) {
              return exitWithError({ message: 'Required tools not installed' })
            }

            missingDeps = await getMissingDependencies(engine)
            if (missingDeps.length > 0) {
              return exitWithError({
                message: `Still missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
              })
            }

            console.log(chalk.green('  ✓ All required tools are now available'))
            console.log()
          } else {
            depsSpinner?.succeed('Required tools available')
          }
        }

        if (await containerManager.exists(containerName)) {
          if (options.force) {
            // Stop the container if it's running, then delete it
            const existingConfig =
              await containerManager.getConfig(containerName)
            if (existingConfig?.status === 'running') {
              if (!options.json) {
                console.log(
                  chalk.yellow(
                    `  Stopping existing container "${containerName}"...`,
                  ),
                )
              }
              try {
                await dbEngine.stop(existingConfig)
              } catch (error) {
                // A stop that refused to risk the data left the server
                // running: never delete its directory underneath it.
                if (error instanceof StopRefusedError) throw error
                // Ignore other stop errors - container may already be stopped
              }
            }
            if (!options.json) {
              console.log(
                chalk.yellow(
                  `  Removing existing container "${containerName}"...`,
                ),
              )
            }
            await containerManager.delete(containerName, { force: true })
          } else if (options.json) {
            return exitWithError({
              message: `Container "${containerName}" already exists. Use --force to overwrite.`,
              json: true,
            })
          } else {
            while (await containerManager.exists(containerName)) {
              console.log(
                chalk.yellow(`  Container "${containerName}" already exists.`),
              )
              containerName = await promptContainerName()
            }
          }
        }

        const tx = new TransactionManager()
        let stopRefused = false

        const createSpinnerInstance = createSpinner('Creating container...')
        createSpinnerInstance.start()

        try {
          await containerManager.create(containerName, {
            engine: dbEngine.name as Engine,
            version,
            port,
            database,
            binaryPath,
            memoryBudgetMb: options.memoryBudgetMb
              ? parseInt(options.memoryBudgetMb, 10)
              : undefined,
          })

          tx.addRollback({
            description: `Delete container "${containerName}"`,
            execute: async () => {
              if (stopRefused) {
                logWarning(
                  `Left container "${containerName}" in place: its server is still running because stopping it could lose data.`,
                )
                throw new Error(
                  `Left container "${containerName}" in place: its server is still running because stopping it could lose data. Stop it with "spindb stop ${containerName}", then delete it.`,
                )
              }
              await containerManager.delete(containerName, { force: true })
            },
          })

          createSpinnerInstance.succeed('Container created')
        } catch (error) {
          createSpinnerInstance.fail('Failed to create container')
          throw error
        }

        const initSpinner = createSpinner('Initializing database cluster...')
        initSpinner.start()

        try {
          await dbEngine.initDataDir(containerName, version, {
            port,
            superuser: engineDefaults.superuser,
            maxConnections: options.maxConnections
              ? parseInt(options.maxConnections, 10)
              : undefined,
          })
          initSpinner.succeed('Database cluster initialized')
        } catch (error) {
          initSpinner.fail('Failed to initialize database cluster')
          await tx.rollback()
          throw error
        }

        // --from requires start, --start forces start, --no-start skips, otherwise ask user
        // --connect implies --start for server databases
        let shouldStart = false
        if (restoreLocation || options.connect) {
          shouldStart = true
        } else if (options.start === true) {
          shouldStart = true
        } else if (options.start === false) {
          shouldStart = false
        } else {
          // In non-interactive mode (no TTY), default to not starting
          // This allows scripts/CI to run without --no-start flag
          if (!process.stdin.isTTY) {
            shouldStart = false
          } else {
            console.log()
            shouldStart = await promptConfirm(
              `Start ${containerName} now?`,
              true,
            )
          }
        }

        const config = await containerManager.getConfig(containerName)

        // Redis and Valkey load RDB files on startup. Installing one while
        // the empty server is running lets its next save overwrite the import.
        if (
          config &&
          restoreType === 'file' &&
          restoreLocation &&
          (engine === Engine.Redis || engine === Engine.Valkey)
        ) {
          try {
            const format = await dbEngine.detectBackupFormat(restoreLocation)
            if (format.format === 'rdb') {
              const result = await dbEngine.restore(config, restoreLocation)
              const outcome = classifyRestoreOutcome(result)
              if (outcome.failed) throw new Error(restoreFailureMessage(result))
              restoreStatus = outcome.status
            }
          } catch (error) {
            await tx.rollback()
            throw error
          }
        }

        if (shouldStart && config) {
          const startSpinner = createSpinner(
            `Starting ${dbEngine.displayName}...`,
          )
          startSpinner.start()

          try {
            const result = await startWithRetry({
              engine: dbEngine,
              config,
              strictPort: options.strictPort,
              onPortChange: (oldPort, newPort) => {
                startSpinner.text = `Port ${oldPort} was in use, retrying with port ${newPort}...`
                port = newPort
              },
            })

            if (!result.success) {
              startSpinner.fail(`Failed to start ${dbEngine.displayName}`)
              await tx.rollback()
              if (result.error) {
                throw result.error
              }
              throw new Error('Failed to start container')
            }

            tx.addRollback({
              description: `Stop container "${containerName}"`,
              execute: async () => {
                try {
                  await dbEngine.stop(config)
                } catch (error) {
                  // A refused stop left the server running: the delete
                  // rollback below must not remove its directory.
                  if (error instanceof StopRefusedError) {
                    stopRefused = true
                    // logWarning writes to stderr, so --json stdout stays valid.
                    logWarning(error.message)
                  }
                }
              },
            })

            await containerManager.updateConfig(containerName, {
              status: 'running',
            })

            if (result.retriesUsed > 0) {
              startSpinner.warn(
                `${dbEngine.displayName} started on port ${result.finalPort} (original port was in use)`,
              )
            } else {
              startSpinner.succeed(`${dbEngine.displayName} started`)
            }
          } catch (error) {
            if (!startSpinner.isSpinning) {
              // Error was already handled above
            } else {
              startSpinner.fail(`Failed to start ${dbEngine.displayName}`)
            }
            await tx.rollback()
            throw error
          }

          const defaultDb = engineDefaults.superuser
          if (database !== defaultDb && canCreateDatabase(engine)) {
            const dbSpinner = createSpinner(
              `Creating database "${database}"...`,
            )
            dbSpinner.start()

            try {
              await dbEngine.createDatabase(config, database)
              dbSpinner.succeed(`Database "${database}" created`)
            } catch (error) {
              dbSpinner.fail(`Failed to create database "${database}"`)
              await tx.rollback()
              throw error
            }
          }
        }

        if (
          restoreLocation &&
          restoreType &&
          config &&
          shouldStart &&
          !restoreStatus
        ) {
          let backupPath = ''

          if (restoreType === 'connection') {
            tempDumpPath = tempDumpPathFor('.dump')
            // A SIGTERM at a supervisor's deadline skips the `finally` below,
            // so the partial dump needs its own removal path.
            registerTempDump(tempDumpPath)

            let dumpSuccess = false
            let attempts = 0
            const maxAttempts = 2

            // Name the dump tool this engine actually runs. Every message
            // below used to say "pg_dump" regardless of engine, so a failing
            // mariadb-dump surfaced as a pg_dump error on a MariaDB create.
            const dumpTool = await getDumpToolName(engine)

            while (!dumpSuccess && attempts < maxAttempts) {
              attempts++
              const dumpSpinner = createSpinner(
                'Creating dump from remote database...',
              )
              dumpSpinner.start()

              try {
                const dumpResult = await dbEngine.dumpFromConnectionString(
                  restoreLocation,
                  tempDumpPath,
                  // Prefer a client tool matching the container being created
                  // when the engine keeps several versions installed.
                  { targetVersion: config.version },
                )
                dumpSpinner.succeed('Dump created from remote database')
                if (dumpResult.warnings?.length) {
                  remoteDumpWarnings = dumpResult.warnings
                  if (!options.json) {
                    for (const warning of dumpResult.warnings) {
                      console.log(chalk.yellow(`  ${warning}`))
                    }
                  }
                }
                backupPath = tempDumpPath
                dumpSuccess = true
              } catch (error) {
                const e = error as Error
                dumpSpinner.fail('Failed to create dump')

                if (
                  e.message.includes(`${dumpTool} not found`) ||
                  e.message.includes('pg_dump not found') ||
                  e.message.includes('ENOENT')
                ) {
                  // In JSON mode, don't prompt - just exit with error
                  if (options.json) {
                    return exitWithError({
                      message: `${dumpTool} not installed`,
                      json: true,
                    })
                  }
                  const installed = await promptInstallDependencies(
                    dumpTool,
                    engine,
                  )
                  if (!installed) {
                    return exitWithError({
                      message: `${dumpTool} not installed`,
                      json: options.json,
                    })
                  }
                  continue
                }

                return exitWithError({
                  message: `${dumpTool} error: ${e.message}`,
                  json: options.json,
                })
              }
            }

            if (!dumpSuccess) {
              return exitWithError({
                message: 'Failed to create dump after retries',
                json: options.json,
              })
            }
          } else {
            backupPath = restoreLocation
          }

          const detectSpinner = createSpinner('Detecting backup format...')
          detectSpinner.start()

          const format = await dbEngine.detectBackupFormat(backupPath)
          detectSpinner.succeed(`Detected: ${format.description}`)

          const restoreSpinner = createSpinner('Restoring backup...')
          restoreSpinner.start()

          let result: RestoreResult
          try {
            result = await dbEngine.restore(config, backupPath, {
              database,
              createDatabase: false,
              ...(options.withPrivileges ? { withPrivileges: true } : {}),
            })
          } catch (error) {
            restoreSpinner.fail('Restore failed')
            await tx.rollback()
            throw error
          }

          // Same classifier the `restore` command uses: an import that could
          // not create half its objects must not read as a clean create.
          const restoreOutcome = classifyRestoreOutcome(result)
          restoreStatus = restoreOutcome.status
          restoreDiagnostics = restoreDiagnosticsJson(restoreOutcome)

          if (restoreOutcome.failed) {
            restoreSpinner.fail('Restore failed')
            // The outer catch only reports the error, it does not roll back
            // (`tx` is scoped to this try block), so a fatal restore would
            // otherwise leave the running container and its data directory
            // behind. Every other failure path here rolls back the same way,
            // and rollback drains its own stack, so a second call is a no-op.
            await tx.rollback()
            throw new Error(restoreFailureMessage(result))
          }

          // A partial restore keeps the container: the objects that did land
          // are usable, and the diagnostics above say what did not.
          if (restoreOutcome.hadObjectErrors) {
            restoreSpinner.warn(restoreOutcome.summary)
            if (!options.json) {
              console.log(chalk.yellow('\n  Objects that failed to restore:'))
              for (const line of restoreErrorReportLines(
                restoreOutcome.diagnostics,
                10,
              )) {
                console.log(chalk.gray(`    ${line}`))
              }
            }
          } else {
            restoreSpinner.succeed(restoreOutcome.summary)
          }
          if (result.conversion && !options.json) {
            console.log(chalk.gray(`  ${result.conversion.summary}`))
          }

          if (restoreType === 'connection') {
            warnings = await dbEngine.copyRemoteStoredCode(config, {
              fromUrl: restoreLocation,
              database,
            })
            if (!options.json) {
              for (const warning of warnings) {
                console.log(chalk.yellow(`  ${warning}`))
              }
            }
          }
        }

        tx.commit()

        const finalConfig = await containerManager.getConfig(containerName)
        if (finalConfig) {
          const connectionString = dbEngine.getConnectionString(finalConfig)

          if (options.json) {
            const metadata = await getEngineMetadata(finalConfig.engine)
            console.log(
              JSON.stringify({
                success: true,
                name: containerName,
                engine: finalConfig.engine,
                version: finalConfig.version,
                port: finalConfig.port,
                database,
                connectionString,
                status: finalConfig.status,
                restored: !!restoreLocation,
                ...(restoreStatus ? { restoreStatus } : {}),
                ...(options.withPrivileges ? { privilegesRestored: true } : {}),
                ...(remoteDumpWarnings.length > 0
                  ? { remoteDumpWarnings }
                  : {}),
                ...(warnings.length > 0 ? { warnings } : {}),
                ...restoreDiagnostics,
                ...metadata,
              }),
            )
          } else {
            console.log()
            console.log(
              connectionBox(containerName, connectionString, finalConfig.port),
            )
            console.log()

            if (options.connect && shouldStart) {
              // --connect flag: open shell directly
              const copied =
                await platformService.copyToClipboard(connectionString)
              if (copied) {
                console.log(
                  chalk.gray('  Connection string copied to clipboard'),
                )
              }
              console.log(chalk.gray('  Opening shell...'))
              console.log()
              await dbEngine.connect(finalConfig, database)
            } else if (shouldStart) {
              console.log(chalk.gray('  Connect with:'))
              console.log(chalk.cyan(`  spindb connect ${containerName}`))

              const copied =
                await platformService.copyToClipboard(connectionString)
              if (copied) {
                console.log(
                  chalk.gray('  Connection string copied to clipboard'),
                )
              }
              console.log()
            } else {
              console.log(chalk.gray('  Start the container:'))
              console.log(chalk.cyan(`  spindb start ${containerName}`))
              console.log()
            }
          }
        }
      } catch (error) {
        const e = error as Error

        const missingToolPatterns = [
          'pg_restore not found',
          'psql not found',
          'pg_dump not found',
          'mysql not found',
          'mysqldump not found',
          'mysqld not found',
          // MariaDB ships its own client tool names, so a missing
          // mariadb-dump used to fall through this list unnamed.
          'mariadb not found',
          'mariadb-dump not found',
          'mariadbd not found',
        ]

        const matchingPattern = missingToolPatterns.find((p) =>
          e.message.includes(p),
        )

        if (matchingPattern) {
          if (options.json) {
            return exitWithError({ message: e.message, json: true })
          }
          const missingTool = matchingPattern.replace(' not found', '')
          const installed = await promptInstallDependencies(missingTool)
          if (installed) {
            console.log(
              chalk.yellow('  Please re-run your command to continue.'),
            )
          }
          return exitWithError({
            message: 'Missing required tools',
            json: options.json,
          })
        }

        return exitWithError({ message: e.message, json: options.json })
      } finally {
        if (tempDumpPath) removeTempDump(tempDumpPath)
      }
    },
  )
