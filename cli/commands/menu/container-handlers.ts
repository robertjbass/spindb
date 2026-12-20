import chalk from 'chalk'
import inquirer from 'inquirer'
import {
  existsSync,
  renameSync,
  statSync,
  mkdirSync,
  copyFileSync,
  unlinkSync,
} from 'fs'
import { stat, mkdir, rm } from 'fs/promises'
import { dirname, basename, join, resolve } from 'path'
import { homedir } from 'os'
import {
  containerManager,
  updateRenameTracking,
} from '../../../core/container-manager'
import { branchManager } from '../../../core/branch-manager'
import {
  initRepo as gitInitRepo,
  findRepoRoot,
} from '../../../core/git-branch-sync'
import { getMissingDependencies } from '../../../core/dependency-manager'
import { platformService } from '../../../core/platform-service'
import { portManager } from '../../../core/port-manager'
import { processManager } from '../../../core/process-manager'
import { getEngine } from '../../../engines'
import { BaseEngine } from '../../../engines/base-engine'
import { ensureStartBinaries } from '../../../core/start-binaries'
import { sqliteRegistry } from '../../../engines/sqlite/registry'
import { duckdbRegistry } from '../../../engines/duckdb/registry'
import { defaults } from '../../../config/defaults'
import { getEngineConfig } from '../../../config/engines-registry'
import { getPageSize } from '../../constants'
import { paths } from '../../../config/paths'
import {
  promptContainerName,
  promptContainerSelect,
  promptInstallDependencies,
  promptConfirm,
  promptEngine,
  promptVersion,
  promptPort,
  promptDatabaseName,
  promptFileDatabasePath,
  EscapeError,
  escapeablePrompt,
  filterableListPrompt,
  type FilterableChoice,
  BACK_VALUE,
  MAIN_MENU_VALUE,
  TOGGLE_PREFIX,
} from '../../ui/prompts'
import { getEngineDefaults } from '../../../config/defaults'
import { createSpinner } from '../../ui/spinner'
import {
  header,
  uiSuccess,
  uiError,
  uiWarning,
  uiInfo,
  connectionBox,
  formatBytes,
  box,
} from '../../ui/theme'
import {
  handleOpenShell,
  handleCopyConnectionString,
  stopPgwebProcess,
} from './shell-handlers'
import { getPgwebStatus } from '../../../core/pgweb-utils'
import {
  generatePassword,
  DEFAULT_PASSWORD_LENGTH,
} from '../../../core/credential-generator'
import {
  saveCredentials,
  credentialsExist,
  getDefaultUsername,
} from '../../../core/credential-manager'
import {
  UnsupportedOperationError,
  isValidUsername,
  logDebug,
  describeThrown,
} from '../../../core/error-handler'
import { handleRunSql, handleViewLogs } from './sql-handlers'
import {
  handleBackupForContainer,
  handleRestoreForContainer,
} from './backup-handlers'
import {
  exportToDocker,
  DOCKER_EXPORT_LICENSE_NOTICE,
  getExportBackupPath,
  dockerExportExists,
  getDockerConnectionString,
} from '../../../core/docker-exporter'
import {
  getDefaultFormat,
  getBackupExtension,
} from '../../../config/backup-formats'
import {
  parseConnectionString,
  detectEngineFromConnectionString,
  detectProvider,
  isLayerbaseCloudRemote,
  isLocalhost,
  generateRemoteContainerName,
  redactConnectionString,
  buildRemoteConfig,
  getDefaultPortForEngine,
} from '../../../core/remote-container'
import { Engine, isFileBasedEngine, isRemoteContainer } from '../../../types'
import {
  canCreateDatabase,
  canDropDatabase,
  canRenameDatabase,
  getDatabaseCapabilities,
} from '../../../core/database-capabilities'
import { type MenuChoice, pressEnterToContinue } from './shared'
import { getEngineIcon } from '../../constants'

/** Helper for disabled menu items (hint shown in separator, not on each item) */
function disabledItem(icon: string, label: string) {
  return {
    name: chalk.gray(`${icon} ${label}`),
    value: '_disabled_',
    disabled: '', // Empty string hides the "(Disabled)" text
  }
}

export async function handleCreate(): Promise<'main' | string | void> {
  console.log()
  console.log(header('Create New Database Container'))
  console.log()

  // Wizard state - all values start as null
  let selectedEngine: string | null = null
  let selectedVersion: string | null = null
  let containerName: string | null = null

  // Wizard loop: steps can go back to previous steps
  // Using a single outer loop so 'continue' restarts from the earliest null step
  while (containerName === null) {
    // Step 1: Engine selection (back returns to main menu)
    if (selectedEngine === null) {
      const result = await promptEngine({ includeBack: true })
      if (result === MAIN_MENU_VALUE) return 'main'
      if (result === BACK_VALUE) return // Back to parent menu
      selectedEngine = result
    }

    // Step 2: Version selection (back returns to engine)
    if (selectedVersion === null) {
      const result = await promptVersion(selectedEngine!, {
        includeBack: true,
      })
      if (result === MAIN_MENU_VALUE) return 'main'
      if (result === BACK_VALUE) {
        selectedEngine = null
        continue
      }
      selectedVersion = result
    }

    // Step 3: Container name (back returns to version)
    const result = await promptContainerName(undefined, { allowBack: true })
    if (result === null) {
      selectedVersion = null
      continue
    }
    containerName = result
  }

  // At this point, all wizard values are guaranteed to be set
  const engine = selectedEngine!
  let version = selectedVersion!
  const name = containerName!

  // Step 4: Database name (defaults to container name, sanitized)
  // Redis and Valkey use numbered databases 0-15, so skip prompt and default to "0"
  // Qdrant uses collections (not databases), so default to "default"
  // Meilisearch uses indexes (not databases), so default to "default"
  let database: string
  if (engine === 'redis' || engine === 'valkey' || engine === 'tigerbeetle') {
    database = '0'
  } else if (engine === 'qdrant' || engine === 'meilisearch') {
    database = 'default'
  } else if (engine === 'influxdb') {
    database = 'mydb'
  } else {
    database = await promptDatabaseName(name, engine)
  }

  // Step 5: Port or file path (SQLite/DuckDB)
  const isSQLite = engine === 'sqlite'
  const isDuckDB = engine === 'duckdb'
  const isFileBasedDB = isSQLite || isDuckDB
  let port: number
  let filePath: string | undefined = undefined
  if (isFileBasedDB) {
    // File-based databases don't need a port, but need a path
    const defaultExtension = isDuckDB ? '.duckdb' : '.sqlite'
    filePath = await promptFileDatabasePath(name, defaultExtension)
    port = 0
  } else {
    const engineDefaults = getEngineDefaults(engine)
    port = await promptPort(engineDefaults.defaultPort, engine)
  }

  // Now we have all values - proceed with container creation
  let containerNameFinal = name

  console.log()
  console.log(header('Creating Database Container'))
  console.log()

  const dbEngine = getEngine(engine)
  const isPostgreSQL = engine === 'postgresql'

  // Pin to full resolved version so future spindb upgrades don't silently
  // drift the container onto a different patch. See cli/commands/create.ts
  // for the rationale.
  const resolvedVersion = dbEngine.resolveFullVersion(version)
  if (resolvedVersion !== version) {
    console.log(
      chalk.gray(
        `  Resolved ${dbEngine.displayName} ${version} → ${resolvedVersion}`,
      ),
    )
  }
  version = resolvedVersion

  // For PostgreSQL and file-based DBs, download binaries FIRST
  // They include client tools needed for subsequent operations
  let portAvailable = true
  if (isPostgreSQL || isFileBasedDB) {
    if (!isFileBasedDB) {
      portAvailable = await portManager.isPortAvailable(port)
    }

    const binarySpinner = createSpinner(
      `Checking ${dbEngine.displayName} ${version} binaries...`,
    )
    binarySpinner.start()

    try {
      const isInstalled = await dbEngine.isBinaryInstalled(version)
      if (isInstalled) {
        binarySpinner.succeed(
          `${dbEngine.displayName} ${version} binaries ready (cached)`,
        )
      } else {
        binarySpinner.text = `Downloading ${dbEngine.displayName} ${version} binaries...`
        await dbEngine.ensureBinaries(version, ({ message }) => {
          binarySpinner.text = message
        })
        binarySpinner.succeed(
          `${dbEngine.displayName} ${version} binaries downloaded`,
        )
      }
    } catch (error) {
      binarySpinner.fail(`Failed to download ${dbEngine.displayName} binaries`)
      const e = error as Error
      console.log()
      console.log(uiError(e.message))
      console.log()
      await pressEnterToContinue()
      return
    }
  }

  // Check dependencies (all engines need this)
  // For PostgreSQL, this runs AFTER binary download so client tools are available
  const depsSpinner = createSpinner('Checking required tools...')
  depsSpinner.start()

  let missingDeps = await getMissingDependencies(engine)
  if (missingDeps.length > 0) {
    depsSpinner.warn(
      `Missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
    )

    const installed = await promptInstallDependencies(
      missingDeps[0].binary,
      engine,
    )

    if (!installed) {
      console.log()
      console.log(
        uiWarning(
          'Container creation cancelled - required tools not installed.',
        ),
      )
      await pressEnterToContinue()
      return
    }

    missingDeps = await getMissingDependencies(engine)
    if (missingDeps.length > 0) {
      console.log(
        uiError(
          `Still missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
        ),
      )
      await pressEnterToContinue()
      return
    }

    console.log(chalk.green('  ✓ All required tools are now available'))
    console.log()
  } else {
    depsSpinner.succeed('Required tools available')
  }

  // Server databases (MySQL): check port and binaries
  // PostgreSQL already handled above
  if (!isFileBasedDB && !isPostgreSQL) {
    portAvailable = await portManager.isPortAvailable(port)

    const binarySpinner = createSpinner(
      `Checking ${dbEngine.displayName} ${version} binaries...`,
    )
    binarySpinner.start()

    try {
      const isInstalled = await dbEngine.isBinaryInstalled(version)
      if (isInstalled) {
        binarySpinner.succeed(
          `${dbEngine.displayName} ${version} binaries ready (cached)`,
        )
      } else {
        binarySpinner.text = `Downloading ${dbEngine.displayName} ${version} binaries...`
        await dbEngine.ensureBinaries(version, ({ message }) => {
          binarySpinner.text = message
        })
        binarySpinner.succeed(
          `${dbEngine.displayName} ${version} binaries downloaded`,
        )
      }
    } catch (error) {
      binarySpinner.fail(`Failed to download ${dbEngine.displayName} binaries`)
      const e = error as Error
      console.log()
      console.log(uiError(e.message))
      console.log()
      await pressEnterToContinue()
      return
    }
  }

  while (await containerManager.exists(containerNameFinal)) {
    console.log(
      chalk.yellow(`  Container "${containerNameFinal}" already exists.`),
    )
    const newName = await promptContainerName(undefined, { allowBack: true })
    if (!newName) {
      console.log(chalk.blue('  Container creation cancelled.'))
      return
    }
    containerNameFinal = newName
  }

  const createSpinnerInstance = createSpinner('Creating container...')
  createSpinnerInstance.start()

  await containerManager.create(containerNameFinal, {
    engine: dbEngine.name as Engine,
    version,
    port,
    database,
  })

  createSpinnerInstance.succeed('Container created')

  const initSpinner = createSpinner(
    isFileBasedDB
      ? 'Creating database file...'
      : 'Initializing database cluster...',
  )
  initSpinner.start()

  await dbEngine.initDataDir(containerNameFinal, version, {
    superuser: defaults.superuser,
    path: filePath, // File-based DB path (undefined for server databases)
  })

  initSpinner.succeed(
    isFileBasedDB ? 'Database file created' : 'Database cluster initialized',
  )

  // File-based databases (SQLite/DuckDB): show file path, no start needed
  if (isFileBasedDB) {
    const config = await containerManager.getConfig(containerNameFinal)
    if (config) {
      const connectionString = dbEngine.getConnectionString(config)
      console.log()
      console.log(uiSuccess('Database Created'))
      console.log()
      console.log(chalk.gray(`  Container: ${containerNameFinal}`))
      console.log(chalk.gray(`  Engine: ${dbEngine.displayName} ${version}`))
      console.log(chalk.gray(`  File: ${config.database}`))
      console.log()
      console.log(uiSuccess(`Available at ${config.database}`))
      console.log()
      console.log(chalk.gray('  Connection string:'))
      console.log(chalk.cyan(`  ${connectionString}`))

      try {
        const copied = await platformService.copyToClipboard(connectionString)
        if (copied) {
          console.log(chalk.gray('  ✓ Connection string copied to clipboard'))
        } else {
          console.log(chalk.gray('  (Could not copy to clipboard)'))
        }
      } catch {
        console.log(chalk.gray('  (Could not copy to clipboard)'))
      }

      console.log()

      await escapeablePrompt([
        {
          type: 'input',
          name: 'continue',
          message: chalk.gray('Press Enter to continue...'),
        },
      ])
    }
    return containerNameFinal
  }

  // Server databases: start and create database
  if (portAvailable) {
    const startSpinner = createSpinner(`Starting ${dbEngine.displayName}...`)
    startSpinner.start()

    const config = await containerManager.getConfig(containerNameFinal)
    if (config) {
      try {
        await dbEngine.start(config)
      } catch (error) {
        startSpinner.fail(`${dbEngine.displayName} failed to start`)
        const e = error as Error
        console.log()
        console.log(uiError(e.message))
        console.log()
        // Clean up the container that was created but failed to start
        try {
          await containerManager.delete(containerNameFinal, { force: true })
        } catch {
          // Ignore cleanup errors
        }
        await pressEnterToContinue()
        return
      }
      await containerManager.updateConfig(containerNameFinal, {
        status: 'running',
      })
    }

    startSpinner.succeed(`${dbEngine.displayName} started`)

    // Skip creating 'postgres' database for PostgreSQL - it's created by initdb
    // For other engines (MySQL, SQLite), allow creating a database named 'postgres'
    if (
      config &&
      !(config.engine === Engine.PostgreSQL && database === 'postgres')
    ) {
      const dbSpinner = createSpinner(`Creating database "${database}"...`)
      dbSpinner.start()

      await dbEngine.createDatabase(config, database)

      dbSpinner.succeed(`Database "${database}" created`)
    }

    if (config) {
      const connectionString = dbEngine.getConnectionString(config)
      console.log()
      console.log(uiSuccess('Database Created'))
      console.log()
      console.log(chalk.gray(`  Container: ${containerNameFinal}`))
      console.log(chalk.gray(`  Engine: ${dbEngine.displayName} ${version}`))
      console.log(chalk.gray(`  Database: ${database}`))
      console.log(chalk.gray(`  Port: ${port}`))
      console.log()
      console.log(uiSuccess(`Running on port ${port}`))
      console.log()
      console.log(chalk.gray('  Connection string:'))
      console.log(chalk.cyan(`  ${connectionString}`))

      try {
        const copied = await platformService.copyToClipboard(connectionString)
        if (copied) {
          console.log(chalk.gray('  ✓ Connection string copied to clipboard'))
        } else {
          console.log(chalk.gray('  (Could not copy to clipboard)'))
        }
      } catch {
        console.log(chalk.gray('  (Could not copy to clipboard)'))
      }

      console.log()

      await escapeablePrompt([
        {
          type: 'input',
          name: 'continue',
          message: chalk.gray('Press Enter to continue...'),
        },
      ])
    }
  } else {
    console.log()
    console.log(
      uiWarning(
        `Port ${port} is currently in use. Container created but not started.`,
      ),
    )
    console.log(
      uiInfo(
        `Start it later with: ${chalk.cyan(`spindb start ${containerNameFinal}`)}`,
      ),
    )
    console.log()

    await escapeablePrompt([
      {
        type: 'input',
        name: 'continue',
        message: chalk.gray('Press Enter to continue...'),
      },
    ])
  }

  return containerNameFinal
}

export async function handleLinkRemote(): Promise<string | void> {
  console.log()
  console.log(header('Link Remote Database'))
  console.log()

  // Step 1: Prompt for connection string
  console.log(chalk.gray('  Passwords are automatically masked.'))
  console.log()
  const { connectionString } = await escapeablePrompt<{
    connectionString: string
  }>([
    {
      type: 'input',
      name: 'connectionString',
      message: 'Connection string:',
      transformer: (input: string) => redactConnectionString(input.trim()),
      validate: (input: string) => {
        if (!input.trim()) return 'Connection string is required'
        try {
          parseConnectionString(input)
          return true
        } catch (error) {
          return (error as Error).message
        }
      },
    },
  ])

  const parsed = parseConnectionString(connectionString)

  // Step 2: Detect engine
  const detectedEngine = detectEngineFromConnectionString(connectionString)
  let engine: Engine

  if (detectedEngine) {
    engine = detectedEngine
    console.log(chalk.gray(`  Detected engine: ${engine}`))
  } else {
    console.log(
      uiWarning(
        'Could not detect engine from connection string. Please specify.',
      ),
    )
    const { engineInput } = await escapeablePrompt<{ engineInput: string }>([
      {
        type: 'input',
        name: 'engineInput',
        message: 'Engine (postgresql, mysql, mongodb, redis):',
        validate: (input: string) => {
          if (!input.trim()) return 'Engine is required'
          const values = Object.values(Engine) as string[]
          if (!values.includes(input.toLowerCase())) {
            return `Unknown engine. Valid: ${values.join(', ')}`
          }
          return true
        },
      },
    ])
    engine = engineInput.toLowerCase() as Engine
  }

  // Extract details
  const host = parsed.host
  const port = parsed.port ?? getDefaultPortForEngine(engine)
  const database = parsed.database || 'default'
  const provider = detectProvider(host)

  // SpinDB collision check
  if (isLocalhost(host) && port > 0) {
    const containers = await containerManager.list()
    const conflicting = containers.find(
      (c) => c.engine === engine && c.port === port && c.status !== 'linked',
    )
    if (conflicting) {
      console.log(
        uiError(
          `Port ${port} is already managed by SpinDB container "${conflicting.name}". Use "spindb connect ${conflicting.name}" instead.`,
        ),
      )
      await pressEnterToContinue()
      return
    }
  }

  // Step 3: Container name
  const defaultName = generateRemoteContainerName({
    engine,
    host,
    database,
    provider,
  })

  let containerName = await promptContainerName(defaultName)
  if (!containerName) return

  // Check uniqueness — re-prompt until unique (same pattern as create command)
  while (await containerManager.exists(containerName, { engine })) {
    console.log(chalk.yellow(`  Container "${containerName}" already exists.`))
    containerName = await promptContainerName()
    if (!containerName) return
  }

  // Create container
  const containerPath = paths.getContainerPath(containerName, { engine })
  await mkdir(containerPath, { recursive: true })

  const remoteConfig = buildRemoteConfig({
    host,
    connectionString,
    provider,
  })

  const config = {
    name: containerName,
    engine,
    version: 'unknown',
    port,
    database,
    databases: [database],
    created: new Date().toISOString(),
    status: 'linked' as const,
    remote: remoteConfig,
  }

  await containerManager.saveConfig(containerName, { engine }, config)

  // Save credentials — always use 'remote' as credential key for linked containers
  try {
    await saveCredentials(containerName, engine, {
      username: 'remote',
      password: parsed.password || '',
      connectionString,
      engine,
      container: containerName,
      database,
    })
  } catch (credError) {
    console.log(
      uiWarning(
        'Could not save credentials. The full connection string may not be retrievable.',
      ),
    )
    logDebug(`Credential save failed: ${(credError as Error).message}`)
  }

  console.log()
  console.log(uiSuccess(`Linked remote database as "${containerName}"`))
  console.log()
  console.log(
    chalk.gray('  ') + chalk.white('Engine:'.padEnd(14)) + chalk.cyan(engine),
  )
  console.log(
    chalk.gray('  ') + chalk.white('Host:'.padEnd(14)) + chalk.cyan(host),
  )
  if (provider) {
    console.log(
      chalk.gray('  ') +
        chalk.white('Provider:'.padEnd(14)) +
        chalk.magenta(provider),
    )
  }
  console.log()

  await pressEnterToContinue()
  return containerName
}

export async function handleList(
  showMainMenu: () => Promise<void>,
  options?: { focusContainer?: string; inlineMessage?: string },
): Promise<void> {
  console.clear()
  console.log(header('Containers'))
  console.log()

  const spinner = createSpinner('Loading containers...')
  spinner.start()

  const containers = await containerManager.list()

  if (containers.length === 0) {
    spinner.stop()
    console.log(
      uiInfo('No containers found. Create one with the "Create" option.'),
    )
    console.log()

    await escapeablePrompt([
      {
        type: 'input',
        name: 'continue',
        message: chalk.gray('Press Enter to return to the main menu...'),
      },
    ])
    return
  }

  // Fetch sizes for running containers
  const sizes = await Promise.all(
    containers.map(async (container) => {
      if (container.status !== 'running') return null
      try {
        const engine = getEngine(container.engine)
        return await engine.getDatabaseSize(container)
      } catch {
        return null
      }
    }),
  )

  spinner.stop()

  if (options?.inlineMessage) {
    console.log(options.inlineMessage)
    console.log()
  }

  // Column widths for formatting
  const COL_NAME = 16
  const COL_ENGINE = 13
  const COL_VERSION = 8
  const COL_PORT = 6
  const COL_SIZE = 9

  // Build selectable choices with formatted display (like engines menu)
  const containerChoices: FilterableChoice[] = containers.map((c, i) => {
    const size = sizes[i]
    const isFileBased = isFileBasedEngine(c.engine)

    const isLinked = c.status === 'linked'

    // Status display
    const statusDisplay = isLinked
      ? isLayerbaseCloudRemote(c.remote)
        ? chalk.cyan('☁ cloud')
        : chalk.magenta('↔ linked')
      : isFileBased
        ? c.status === 'running'
          ? chalk.blue('● available')
          : chalk.gray('○ missing')
        : c.status === 'running'
          ? chalk.green('● running')
          : chalk.gray('○ stopped')

    // Truncate name if too long
    const displayName =
      c.name.length > COL_NAME - 1
        ? c.name.slice(0, COL_NAME - 2) + '…'
        : c.name

    // Port, provider for linked, or dash for file-based
    const portDisplay = isLinked
      ? (c.remote?.provider || 'remote').slice(0, COL_PORT - 1)
      : isFileBased
        ? '—'
        : String(c.port)

    // Size display
    const sizeDisplay = size !== null ? formatBytes(size) : '—'

    // Build formatted row
    // Pad icon and engine name separately to avoid emoji width calculation issues
    // (padEnd counts code points, not visual width)
    const icon = getEngineIcon(c.engine)
    const engineName = c.engine.padEnd(COL_ENGINE)
    const isRunning = c.status === 'running'
    const row =
      (isRunning
        ? chalk.cyan.bold(displayName.padEnd(COL_NAME))
        : chalk.cyan(displayName.padEnd(COL_NAME))) +
      chalk.white(`${icon}${engineName}`) +
      chalk.yellow(c.version.padEnd(COL_VERSION)) +
      chalk.green(portDisplay.padEnd(COL_PORT)) +
      chalk.magenta(sizeDisplay.padEnd(COL_SIZE)) +
      statusDisplay

    return {
      name: row,
      value: c.name,
      short: c.name,
    }
  })

  // Calculate summary
  const linkedContainers = containers.filter((c) => c.status === 'linked')
  const localContainers = containers.filter((c) => c.status !== 'linked')
  const cloudLinked = linkedContainers.filter((c) =>
    isLayerbaseCloudRemote(c.remote),
  ).length
  const externalLinked = linkedContainers.length - cloudLinked
  const serverContainers = localContainers.filter(
    (c) => !isFileBasedEngine(c.engine),
  )
  const fileBasedContainers = localContainers.filter((c) =>
    isFileBasedEngine(c.engine),
  )
  const running = serverContainers.filter((c) => c.status === 'running').length
  const stopped = serverContainers.filter((c) => c.status !== 'running').length
  const available = fileBasedContainers.filter(
    (c) => c.status === 'running',
  ).length
  const missing = fileBasedContainers.filter(
    (c) => c.status !== 'running',
  ).length

  const parts: string[] = []
  if (serverContainers.length > 0) {
    parts.push(`${running} running, ${stopped} stopped`)
  }
  if (fileBasedContainers.length > 0) {
    parts.push(
      `${available} file-based available${missing > 0 ? `, ${missing} missing` : ''}`,
    )
  }
  if (linkedContainers.length > 0) {
    if (cloudLinked > 0) {
      parts.push(`${cloudLinked} cloud`)
    }
    if (externalLinked > 0) {
      parts.push(`${externalLinked} linked`)
    }
  }

  // Check if there are any server-based (toggleable) containers (exclude linked)
  const hasServerContainers = containers.some(
    (c) => !isFileBasedEngine(c.engine) && c.status !== 'linked',
  )

  // Build the full choice list with footer items
  // IMPORTANT: Containers must come FIRST because filterableCount slices from index 0
  const summary = `${containers.length} container(s): ${parts.join('; ')}`
  const headerItems = hasServerContainers
    ? [
        new inquirer.Separator(
          chalk.cyan('── [Shift+Tab] toggle start/stop ──'),
        ),
      ]
    : []
  const allChoices: (FilterableChoice | inquirer.Separator)[] = [
    ...containerChoices,
    new inquirer.Separator(),
    new inquirer.Separator(summary),
    new inquirer.Separator(),
    { name: `${chalk.green('+')} Create new`, value: 'create' },
    {
      name: `${chalk.blue('←')} Back to main menu ${chalk.gray('(esc)')}`,
      value: 'back',
    },
    new inquirer.Separator(),
  ]

  const selectedContainer = await filterableListPrompt(
    allChoices,
    `Select a container: ${chalk.gray('↑↓ pick, type to filter')}`,
    {
      filterableCount: containerChoices.length,
      pageSize: getPageSize(),
      emptyText: 'No containers match filter',
      enableToggle: hasServerContainers,
      defaultValue: options?.focusContainer,
      headerItems,
    },
  )

  // Handle toggle (Shift+Tab) - start/stop the container and refresh list
  if (selectedContainer.startsWith(TOGGLE_PREFIX)) {
    const containerName = selectedContainer.slice(TOGGLE_PREFIX.length)
    const config = await containerManager.getConfig(containerName)
    let inlineMessage: string | undefined

    if (config && isRemoteContainer(config)) {
      inlineMessage = uiWarning(
        `"${containerName}" is a linked remote database — managed externally.`,
      )
    } else if (config && !isFileBasedEngine(config.engine)) {
      const isRunning = await processManager.isRunning(containerName, {
        engine: config.engine,
      })

      // Show inline status without clearing screen
      console.log()
      if (isRunning) {
        await handleStopContainer(containerName)
      } else {
        const result = await handleStartContainer(containerName)
        if (result === 'home') {
          await showMainMenu()
          return
        }
      }
    }

    // Refresh the container list with cursor on the same container
    await handleList(showMainMenu, {
      focusContainer: containerName,
      inlineMessage,
    })
    return
  }

  // Back returns to main menu (escape is handled globally)
  if (selectedContainer === 'back') {
    return
  }

  if (selectedContainer === 'create') {
    const result = await handleCreate()
    if (result === 'main') {
      await showMainMenu()
    } else if (result) {
      await showContainerSubmenu(result, showMainMenu)
    } else {
      await handleList(showMainMenu)
    }
    return
  }

  await showContainerSubmenu(selectedContainer, showMainMenu)
}

export async function showContainerSubmenu(
  containerName: string,
  showMainMenu: () => Promise<void>,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.error(uiError(`Container "${containerName}" not found`))
    return
  }

  const isRemote = isRemoteContainer(config)

  // File-based databases: Check file existence instead of running status
  const isSQLite = config.engine === Engine.SQLite
  const isDuckDB = config.engine === Engine.DuckDB
  const isFileBasedDB = isSQLite || isDuckDB
  let isRunning: boolean
  let status: string
  let locationInfo: string

  if (isRemote) {
    isRunning = false
    status = 'linked'
    locationInfo = `→ ${config.remote?.provider || config.remote?.host || 'remote'}`
  } else if (isFileBasedDB) {
    const fileExists = existsSync(config.database)
    isRunning = fileExists // For file-based DBs, "running" means "file exists"
    status = fileExists ? 'available' : 'missing'
    locationInfo = `at ${config.database}`
  } else {
    isRunning = await processManager.isRunning(containerName, {
      engine: config.engine,
    })
    status = isRunning ? 'running' : 'stopped'
    locationInfo = `on port ${config.port}`
  }

  // Get list of databases in this container
  const databases = config.databases || [config.database]

  // Active database is always the default from config
  const activeDatabase = config.database

  // Header shows icon + container → database
  const engineIcon = getEngineIcon(config.engine)
  const headerText = `${engineIcon} ${containerName} ${chalk.gray('→')} ${activeDatabase}`

  console.clear()
  console.log(header(headerText))
  console.log(
    chalk.gray(
      `${config.engine} ${config.version} ${locationInfo} - ${status}`,
    ),
  )
  console.log()

  // Build action choices based on engine type
  const actionChoices: MenuChoice[] = []

  // Remote containers get a simplified action set
  if (isRemote) {
    actionChoices.push(new inquirer.Separator(chalk.gray(`── Linked ──`)))

    // Connect (open console)
    actionChoices.push({
      name: `${chalk.blue('>')} Open console`,
      value: 'shell',
    })

    // Copy connection string
    actionChoices.push({
      name: `${chalk.green('⎘')} Copy connection string`,
      value: 'copy',
    })

    actionChoices.push(new inquirer.Separator())

    // Unlink (delete)
    actionChoices.push({
      name: `${chalk.red('✕')} Unlink remote database`,
      value: 'delete',
    })

    actionChoices.push(new inquirer.Separator())

    // Navigation
    actionChoices.push(
      {
        name: `${chalk.blue('←')} Back to containers`,
        value: 'back',
      },
      {
        name: `${chalk.blue('⌂')} Back to main menu ${chalk.gray('(esc)')}`,
        value: 'main',
      },
      new inquirer.Separator(),
    )

    const { action } = await escapeablePrompt<{ action: string }>([
      {
        type: 'list',
        name: 'action',
        message: 'What would you like to do?',
        choices: actionChoices,
        pageSize: getPageSize(),
      },
    ])

    switch (action) {
      case 'shell':
        await handleOpenShell(containerName, activeDatabase)
        await showContainerSubmenu(containerName, showMainMenu)
        return
      case 'copy':
        await handleCopyConnectionString(containerName, activeDatabase)
        await showContainerSubmenu(containerName, showMainMenu)
        return
      case 'delete':
        await handleDelete(containerName)
        return
      case 'back':
        await handleList(showMainMenu)
        return
      case 'main':
        return
    }
    return
  }

  // Determine if database-specific actions can be performed
  const containerReady = isFileBasedDB ? existsSync(config.database) : isRunning
  const hasMultipleDatabases = databases.length > 1
  const canDoDbAction = !!activeDatabase && containerReady

  // Label for data section separator - shows state or required action
  function getDataSectionLabel(): string {
    if (!containerReady) {
      return isFileBasedDB ? 'Database file missing' : 'Start container first'
    }
    return isFileBasedDB ? 'Available' : 'Running'
  }

  // Label for management section separator - shows state or required action
  function getManageSectionLabel(): string {
    if (!isFileBasedDB && isRunning) {
      return 'Stop container first'
    }
    // Show positive state when actions are available
    return isFileBasedDB ? 'Available' : 'Stopped'
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // SECTION 1: Container State
  // ─────────────────────────────────────────────────────────────────────────────

  // Start/Stop buttons only for server databases (not file-based)
  if (!isFileBasedDB) {
    if (!isRunning) {
      actionChoices.push({
        name: `${chalk.green('▶')} Start container`,
        value: 'start',
      })
    } else {
      actionChoices.push({
        name: `${chalk.red('■')} Stop container`,
        value: 'stop',
      })

      // Stop pgweb - only for PG-wire-protocol engines when pgweb is running
      if (
        config.engine === 'postgresql' ||
        config.engine === 'cockroachdb' ||
        config.engine === 'ferretdb'
      ) {
        const pgwebStatus = await getPgwebStatus(containerName, config.engine)
        if (pgwebStatus.running) {
          actionChoices.push({
            name: `${chalk.redBright('■')} Stop pgweb (port ${pgwebStatus.port})`,
            value: 'stop-pgweb',
          })
        }
      }
    }

    // View logs - available anytime for server-based DBs
    actionChoices.push({
      name: `${chalk.gray('☰')} View logs`,
      value: 'logs',
    })
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // SECTION 2: Data Operations
  // Separator shows current state or required action
  // ─────────────────────────────────────────────────────────────────────────────
  const dataSectionLabel = getDataSectionLabel()
  actionChoices.push(
    new inquirer.Separator(chalk.gray(`── ${dataSectionLabel} ──`)),
  )

  if (hasMultipleDatabases) {
    // Multi-db: show "Databases (N)" entry — per-db actions are in the databases submenu
    actionChoices.push(
      containerReady
        ? {
            name: `${chalk.cyan('◉')} Databases (${databases.length})`,
            value: 'databases',
          }
        : disabledItem('◉', `Databases (${databases.length})`),
    )

    // Set default database - quick access without diving into databases submenu
    if (canCreateDatabase(config.engine)) {
      actionChoices.push(
        containerReady
          ? {
              name: `${chalk.yellow('★')} Set default database`,
              value: 'set_default_database',
            }
          : disabledItem('★', 'Set default database'),
      )
    }
  } else {
    // Single-db: all data actions inline

    // Open console
    actionChoices.push(
      canDoDbAction
        ? { name: `${chalk.blue('>')} Open console`, value: 'shell' }
        : disabledItem('>', 'Open console'),
    )

    // Run script file
    // Label comes from engines.json scriptFileLabel; null means no script support (REST API engines)
    const engineConfig = await getEngineConfig(config.engine)
    if (engineConfig.scriptFileLabel) {
      const runScriptLabel = engineConfig.scriptFileLabel
      actionChoices.push(
        canDoDbAction
          ? {
              name: `${chalk.yellow('▷')} ${runScriptLabel}`,
              value: 'run-sql',
            }
          : disabledItem('▷', runScriptLabel),
      )
    }

    // Copy connection string
    actionChoices.push(
      canDoDbAction
        ? {
            name: `${chalk.green('⎘')} Copy connection string`,
            value: 'copy',
          }
        : disabledItem('⎘', 'Copy connection string'),
    )

    // Create user - only for engines that override createUser from BaseEngine
    const engine = getEngine(config.engine)
    const supportsUsers = engine.createUser !== BaseEngine.prototype.createUser
    if (supportsUsers) {
      actionChoices.push(
        containerReady
          ? {
              name: `${chalk.yellow('+')} Create user`,
              value: 'create_user',
            }
          : disabledItem('+', 'Create user'),
      )
    }

    // Create database - only for engines that support it, requires running
    if (canCreateDatabase(config.engine)) {
      actionChoices.push(
        containerReady
          ? {
              name: `${chalk.green('+')} Create database`,
              value: 'create_database',
            }
          : disabledItem('+', 'Create database'),
      )
    }

    // Set default database - only when engine supports multiple databases
    if (canCreateDatabase(config.engine)) {
      actionChoices.push(
        containerReady
          ? {
              name: `${chalk.yellow('★')} Set default database`,
              value: 'set_default_database',
            }
          : disabledItem('★', 'Set default database'),
      )
    }

    // Rename database - only when engine supports it AND container has databases
    if (canRenameDatabase(config.engine) && databases.length > 0) {
      actionChoices.push(
        containerReady
          ? {
              name: `${chalk.yellow('⇄')} Rename database`,
              value: 'rename_database',
            }
          : disabledItem('⇄', 'Rename database'),
      )
    }

    // Drop database - only when engine supports it AND has >1 database (can't drop default)
    if (canDropDatabase(config.engine) && databases.length > 1) {
      actionChoices.push(
        containerReady
          ? {
              name: `${chalk.red('−')} Drop database`,
              value: 'drop_database',
            }
          : disabledItem('−', 'Drop database'),
      )
    }

    // Backup
    actionChoices.push(
      canDoDbAction
        ? {
            name: `${chalk.magenta('↓')} Backup database`,
            value: 'backup',
          }
        : disabledItem('↓', 'Backup database'),
    )

    // Restore
    actionChoices.push(
      canDoDbAction
        ? {
            name: `${chalk.magenta('↑')} Restore from backup`,
            value: 'restore',
          }
        : disabledItem('↑', 'Restore from backup'),
    )
  }

  // Export - always container-level (server-based must be running, file-based must have the file)
  actionChoices.push(
    containerReady
      ? { name: `${chalk.cyan('⬆')} Export`, value: 'export' }
      : disabledItem('⬆', 'Export'),
  )

  // ─────────────────────────────────────────────────────────────────────────────
  // SECTION 3: Container Management (requires stopped for server-based)
  // Separator shows current state or required action
  // ─────────────────────────────────────────────────────────────────────────────
  const manageSectionLabel = getManageSectionLabel()
  actionChoices.push(
    new inquirer.Separator(chalk.gray(`── ${manageSectionLabel} ──`)),
  )

  // Edit container - file-based DBs can always edit (no running state), server databases must be stopped
  const canEdit = isFileBasedDB || !isRunning
  actionChoices.push(
    canEdit
      ? { name: `${chalk.yellow('⚙')} Edit container`, value: 'edit' }
      : disabledItem('⚙', 'Edit container'),
  )

  // Clone container - file-based DBs can always clone, server databases must be stopped
  const canClone = isFileBasedDB || !isRunning
  actionChoices.push(
    canClone
      ? { name: `${chalk.cyan('◇')} Clone container`, value: 'clone' }
      : disabledItem('◇', 'Clone container'),
  )

  // Branch container - copy-on-write fork. Available even while running: a
  // running source is briefly stopped, snapshotted, and restarted automatically.
  actionChoices.push({
    name: `${chalk.cyan('⎇')} Branch container`,
    value: 'branch',
  })

  // Reset to parent - only for containers that are themselves branches
  if (config.branchParent) {
    actionChoices.push({
      name: `${chalk.yellow('↺')} Reset branch to "${config.branchParent}"`,
      value: 'reset_branch',
    })
  }

  // Git branching - wire this container to the current git repo (server engines)
  if (!isFileBasedDB && !config.remote) {
    actionChoices.push({
      name: `${chalk.magenta('⎇')} Set up git branching here`,
      value: 'git_branch_init',
    })
  }

  // Detach - only for file-based DBs (unregisters without deleting file)
  if (isFileBasedDB) {
    actionChoices.push({
      name: `${chalk.yellow('⊘')} Detach from SpinDB`,
      value: 'detach',
    })
  }

  // Delete container - file-based DBs can always delete, server databases must be stopped
  const canDelete = isFileBasedDB || !isRunning
  actionChoices.push(
    canDelete
      ? { name: `${chalk.red('✕')} Delete container`, value: 'delete' }
      : disabledItem('✕', 'Delete container'),
  )

  actionChoices.push(new inquirer.Separator())

  // ─────────────────────────────────────────────────────────────────────────────
  // SECTION 4: Navigation
  // ─────────────────────────────────────────────────────────────────────────────

  actionChoices.push(
    {
      name: `${chalk.blue('←')} Back to containers`,
      value: 'back',
    },
    {
      name: `${chalk.blue('⌂')} Back to main menu ${chalk.gray('(esc)')}`,
      value: 'main',
    },
    new inquirer.Separator(),
  )

  const { action } = await escapeablePrompt<{ action: string }>([
    {
      type: 'list',
      name: 'action',
      message: 'What would you like to do?',
      choices: actionChoices,
      pageSize: getPageSize(),
    },
  ])

  // Escape is handled globally by the menu loop

  switch (action) {
    case 'start': {
      const result = await handleStartContainer(containerName)
      if (result === 'home') {
        await showMainMenu()
        return
      }
      await showContainerSubmenu(containerName, showMainMenu)
      return
    }
    case 'stop':
      await handleStopContainer(containerName)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'databases':
      await showDatabasesSubmenu(containerName, showMainMenu)
      return
    case 'shell':
      await handleOpenShell(containerName, activeDatabase)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'run-sql':
      await handleRunSql(containerName, activeDatabase)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'logs':
      await handleViewLogs(containerName)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'stop-pgweb':
      await stopPgwebProcess(containerName, config.engine)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'edit': {
      const newName = await handleEditContainer(containerName)
      if (newName === null) {
        // User chose to go back to main menu
        return
      }
      if (newName !== containerName) {
        // Container was renamed, show submenu with new name
        await showContainerSubmenu(newName, showMainMenu)
      } else {
        await showContainerSubmenu(containerName, showMainMenu)
      }
      return
    }
    case 'clone':
      await handleCloneFromSubmenu(containerName, showMainMenu)
      return
    case 'branch':
      await handleBranchFromSubmenu(containerName, showMainMenu)
      return
    case 'reset_branch':
      await handleResetBranchFromSubmenu(containerName, showMainMenu)
      return
    case 'git_branch_init':
      await handleGitBranchInit(containerName, showMainMenu)
      return
    case 'copy':
      await handleCopyConnectionString(containerName, activeDatabase)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'create_user':
      await handleCreateUser(containerName, activeDatabase)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'create_database':
      await handleCreateDatabase(containerName)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'set_default_database':
      await handleSetDefaultDatabase(containerName)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'rename_database':
      await handleRenameDatabase(containerName)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'drop_database':
      await handleDropDatabase(containerName)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'backup':
      await handleBackupForContainer(containerName, activeDatabase)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'restore':
      await handleRestoreForContainer(containerName, activeDatabase)
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'detach':
      await handleDetachContainer(containerName, showMainMenu)
      return // Return to list after detach
    case 'delete':
      await handleDelete(containerName)
      return // Don't show submenu again after delete
    case 'export':
      await handleExportSubmenu(containerName, databases, showMainMenu)
      return
    case 'back':
      await handleList(showMainMenu)
      return
    case 'main':
      return // Return to main menu
  }
}

async function showDatabasesSubmenu(
  containerName: string,
  showMainMenu: () => Promise<void>,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.error(uiError(`Container "${containerName}" not found`))
    return
  }

  const databases = config.databases || [config.database]

  // If only 1 database remains, return to container submenu (inline mode)
  if (databases.length <= 1) {
    await showContainerSubmenu(containerName, showMainMenu)
    return
  }

  const engineIcon = getEngineIcon(config.engine)

  console.clear()
  console.log(header(`${engineIcon} ${containerName} - Databases`))
  console.log()

  const choices: MenuChoice[] = databases.map((db) => ({
    name: db === config.database ? `${db} ${chalk.gray('(default)')}` : db,
    value: db,
  }))

  choices.push(new inquirer.Separator())

  // Create database - only if engine supports it AND container is running
  const isFileBased = isFileBasedEngine(config.engine)
  const containerReady = isFileBased
    ? existsSync(config.database)
    : await processManager.isRunning(containerName, { engine: config.engine })

  if (canCreateDatabase(config.engine) && containerReady) {
    choices.push({
      name: `${chalk.green('+')} Create database`,
      value: '_create_database',
    })
  }

  choices.push({
    name: `${chalk.blue('←')} Back`,
    value: '_back',
  })
  choices.push({
    name: `${chalk.blue('⌂')} Home ${chalk.gray('(esc)')}`,
    value: '_home',
  })
  choices.push(new inquirer.Separator())

  const { selection } = await escapeablePrompt<{ selection: string }>([
    {
      type: 'list',
      name: 'selection',
      message: 'Select a database:',
      choices,
      pageSize: getPageSize(),
    },
  ])

  switch (selection) {
    case '_create_database':
      await handleCreateDatabase(containerName)
      await showDatabasesSubmenu(containerName, showMainMenu)
      return
    case '_back':
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case '_home':
      return
    default:
      await showDatabaseActionMenu(containerName, selection, showMainMenu)
      return
  }
}

async function showDatabaseActionMenu(
  containerName: string,
  database: string,
  showMainMenu: () => Promise<void>,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.error(uiError(`Container "${containerName}" not found`))
    return
  }

  const databases = config.databases || [config.database]

  // If the database no longer exists, return to databases submenu
  if (!databases.includes(database)) {
    await showDatabasesSubmenu(containerName, showMainMenu)
    return
  }

  const engineIcon = getEngineIcon(config.engine)
  const headerText = `${engineIcon} ${containerName} ${chalk.gray('→')} ${database}`

  console.clear()
  console.log(header(headerText))

  const isFileBased = isFileBasedEngine(config.engine)
  const isRunning = isFileBased
    ? existsSync(config.database)
    : await processManager.isRunning(containerName, { engine: config.engine })
  const containerReady = isRunning

  console.log(
    chalk.gray(
      `${config.engine} ${config.version} - ${isRunning ? 'running' : 'stopped'}`,
    ),
  )
  console.log()

  const actionChoices: MenuChoice[] = []

  // Data operations section
  const dataSectionLabel = containerReady
    ? isFileBased
      ? 'Available'
      : 'Running'
    : isFileBased
      ? 'Database file missing'
      : 'Start container first'
  actionChoices.push(
    new inquirer.Separator(chalk.gray(`── ${dataSectionLabel} ──`)),
  )

  // Open console
  actionChoices.push(
    containerReady
      ? { name: `${chalk.blue('>')} Open console`, value: 'shell' }
      : disabledItem('>', 'Open console'),
  )

  // Run script file
  const engineConfig = await getEngineConfig(config.engine)
  if (engineConfig.scriptFileLabel) {
    actionChoices.push(
      containerReady
        ? {
            name: `${chalk.yellow('▷')} ${engineConfig.scriptFileLabel}`,
            value: 'run-sql',
          }
        : disabledItem('▷', engineConfig.scriptFileLabel),
    )
  }

  // Copy connection string
  actionChoices.push(
    containerReady
      ? {
          name: `${chalk.green('⎘')} Copy connection string`,
          value: 'copy',
        }
      : disabledItem('⎘', 'Copy connection string'),
  )

  // Create user
  const engine = getEngine(config.engine)
  const supportsUsers = engine.createUser !== BaseEngine.prototype.createUser
  if (supportsUsers) {
    actionChoices.push(
      containerReady
        ? { name: `${chalk.yellow('+')} Create user`, value: 'create_user' }
        : disabledItem('+', 'Create user'),
    )
  }

  // Rename database
  if (canRenameDatabase(config.engine)) {
    actionChoices.push(
      containerReady
        ? {
            name: `${chalk.yellow('⇄')} Rename database`,
            value: 'rename_database',
          }
        : disabledItem('⇄', 'Rename database'),
    )
  }

  // Drop database - can't drop the default database
  if (canDropDatabase(config.engine) && database !== config.database) {
    actionChoices.push(
      containerReady
        ? {
            name: `${chalk.red('−')} Drop database`,
            value: 'drop_database',
          }
        : disabledItem('−', 'Drop database'),
    )
  }

  // Backup
  actionChoices.push(
    containerReady
      ? { name: `${chalk.magenta('↓')} Backup database`, value: 'backup' }
      : disabledItem('↓', 'Backup database'),
  )

  // Restore
  actionChoices.push(
    containerReady
      ? {
          name: `${chalk.magenta('↑')} Restore from backup`,
          value: 'restore',
        }
      : disabledItem('↑', 'Restore from backup'),
  )

  actionChoices.push(new inquirer.Separator())

  // Set as default
  if (database !== config.database) {
    actionChoices.push({
      name: `${chalk.yellow('★')} Set as default`,
      value: 'set_default',
    })
  }

  // Navigation
  actionChoices.push({
    name: `${chalk.blue('←')} Back to databases`,
    value: 'back',
  })
  actionChoices.push({
    name: `${chalk.blue('⌂')} Home ${chalk.gray('(esc)')}`,
    value: 'home',
  })
  actionChoices.push(new inquirer.Separator())

  const { action } = await escapeablePrompt<{ action: string }>([
    {
      type: 'list',
      name: 'action',
      message: 'What would you like to do?',
      choices: actionChoices,
      pageSize: getPageSize(),
    },
  ])

  switch (action) {
    case 'shell':
      await handleOpenShell(containerName, database)
      await showDatabaseActionMenu(containerName, database, showMainMenu)
      return
    case 'run-sql':
      await handleRunSql(containerName, database)
      await showDatabaseActionMenu(containerName, database, showMainMenu)
      return
    case 'copy':
      await handleCopyConnectionString(containerName, database)
      await showDatabaseActionMenu(containerName, database, showMainMenu)
      return
    case 'create_user':
      await handleCreateUser(containerName, database)
      await showDatabaseActionMenu(containerName, database, showMainMenu)
      return
    case 'rename_database': {
      // After rename, the database name may have changed
      const beforeDbs = [...databases]
      await handleRenameDatabase(containerName, database)
      const afterConfig = await containerManager.getConfig(containerName)
      const afterDbs: string[] =
        afterConfig?.databases ||
        ([afterConfig?.database].filter(Boolean) as string[])
      // Find the new database name (appeared after rename but not before)
      const newDb = afterDbs.find((db) => !beforeDbs.includes(db))
      if (newDb) {
        // Database was renamed — show the new database's action menu
        await showDatabaseActionMenu(containerName, newDb, showMainMenu)
      } else {
        // Rename failed or user kept original — stay on current database
        await showDatabaseActionMenu(containerName, database, showMainMenu)
      }
      return
    }
    case 'drop_database': {
      await handleDropDatabase(containerName, database)
      // Check if the database still exists after drop
      const freshConfig = await containerManager.getConfig(containerName)
      if (!freshConfig) {
        // Container was deleted — return to main menu
        return
      }
      const freshDbs = freshConfig.databases || [freshConfig.database]
      if (!freshDbs.includes(database)) {
        // Database was dropped
        if ((freshDbs?.length ?? 0) <= 1) {
          // Only 1 database left — no longer multi-db, go to container submenu
          await showContainerSubmenu(containerName, showMainMenu)
        } else {
          await showDatabasesSubmenu(containerName, showMainMenu)
        }
      } else {
        // Database still exists (user cancelled) — stay in per-db menu
        await showDatabaseActionMenu(containerName, database, showMainMenu)
      }
      return
    }
    case 'backup':
      await handleBackupForContainer(containerName, database)
      await showDatabaseActionMenu(containerName, database, showMainMenu)
      return
    case 'restore':
      await handleRestoreForContainer(containerName, database)
      await showDatabaseActionMenu(containerName, database, showMainMenu)
      return
    case 'set_default':
      await containerManager.updateConfig(containerName, { database })
      console.log()
      console.log(uiSuccess(`Default database changed to "${database}"`))
      await pressEnterToContinue()
      await showDatabaseActionMenu(containerName, database, showMainMenu)
      return
    case 'back':
      await showDatabasesSubmenu(containerName, showMainMenu)
      return
    case 'home':
      return
  }
}

export async function handleStart(): Promise<void> {
  const containers = await containerManager.list()
  // Filter for stopped containers, excluding file-based DBs and linked containers
  const stopped = containers.filter(
    (c) =>
      c.status !== 'running' &&
      c.status !== 'linked' &&
      !isFileBasedEngine(c.engine),
  )

  if (stopped.length === 0) {
    console.log(uiWarning('All containers are already running'))
    return
  }

  const containerName = await promptContainerSelect(
    stopped,
    'Select container to start:',
    { includeBack: true },
  )
  if (!containerName) return

  // Reuse handleStartContainer for consistent port conflict handling
  await handleStartContainer(containerName)
}

export async function handleStop(): Promise<void> {
  const containers = await containerManager.list()
  // Filter for running containers, excluding file-based DBs (no server process to stop)
  const running = containers.filter(
    (c) => c.status === 'running' && !isFileBasedEngine(c.engine),
  )

  if (running.length === 0) {
    console.log(uiWarning('No running containers'))
    return
  }

  const containerName = await promptContainerSelect(
    running,
    'Select container to stop:',
    { includeBack: true },
  )
  if (!containerName) return

  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.error(uiError(`Container "${containerName}" not found`))
    return
  }

  const engine = getEngine(config.engine)

  const spinner = createSpinner(`Stopping ${containerName}...`)
  spinner.start()

  await engine.stop(config)
  await containerManager.updateConfig(containerName, { status: 'stopped' })

  spinner.succeed(`Container "${containerName}" stopped`)
}

type StartResult = 'started' | 'back' | 'home'

async function handleStartContainer(
  containerName: string,
): Promise<StartResult> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.error(uiError(`Container "${containerName}" not found`))
    return 'back'
  }

  const portAvailable = await portManager.isPortAvailable(config.port)
  if (!portAvailable) {
    // Find next available port
    let newPort: number
    try {
      const result = await portManager.findAvailablePort({
        preferredPort: config.port,
        portRange: getEngineDefaults(config.engine).portRange,
      })
      newPort = result.port
    } catch {
      console.log()
      console.log(
        uiError('No available ports found. Free up a port and try again.'),
      )
      return 'back'
    }

    // Check if another SpinDB container is using this port
    const allContainers = await containerManager.list()
    const conflictingContainer = allContainers.find(
      (c) =>
        c.name !== containerName &&
        c.port === config.port &&
        c.status === 'running',
    )

    const conflictReason = conflictingContainer
      ? `in use by "${conflictingContainer.name}"`
      : 'in use by another process'

    console.log()
    console.log(uiWarning(`Port ${config.port} is ${conflictReason}`))
    console.log()

    const { action } = await escapeablePrompt<{ action: string }>([
      {
        type: 'list',
        name: 'action',
        message: 'What would you like to do?',
        choices: [
          {
            name: `${chalk.green('▶')} Update to port ${newPort} and start ${chalk.gray('(recommended)')}`,
            value: 'update',
          },
          { name: `${chalk.blue('←')} Go back`, value: 'back' },
          {
            name: `${chalk.blue('⌂')} Back to main menu`,
            value: 'home',
          },
        ],
      },
    ])

    if (action === 'back') {
      return 'back'
    }
    if (action === 'home') {
      return 'home'
    }

    // Update port and continue to start
    config.port = newPort
    await containerManager.updateConfig(containerName, { port: newPort })
    console.log(uiSuccess(`Updated port to ${newPort}`))
  }

  const engine = getEngine(config.engine)

  // Same pre-start binary check as `spindb start`: offer to download the
  // pinned version instead of letting engine.start() fail on a missing binary.
  const downloadSpinner = createSpinner(
    `Downloading ${engine.displayName} ${config.version}...`,
  )
  try {
    const binaries = await ensureStartBinaries({
      engine,
      engineName: config.engine,
      version: config.version,
      confirm: (message) => promptConfirm(message, true),
      onDownloadStart: () => downloadSpinner.start(),
      onProgress: ({ stage, message }) => {
        downloadSpinner.text =
          stage === 'cached'
            ? `${engine.displayName} ${config.version} ready`
            : message
      },
    })
    if (binaries.kind === 'declined') {
      console.log()
      console.log(
        uiInfo(`Run "${binaries.manualCommand}" to download manually.`),
      )
      return 'back'
    }
    if (binaries.kind === 'downloaded') {
      downloadSpinner.succeed(
        `${engine.displayName} ${config.version} downloaded`,
      )
    }
  } catch (error) {
    if (error instanceof EscapeError) throw error
    downloadSpinner.fail(
      `Failed to download ${engine.displayName} ${config.version}`,
    )
    console.log()
    console.log(uiError(describeThrown(error).message))
    return 'back'
  }

  const spinner = createSpinner(`Starting ${containerName}...`)
  spinner.start()

  try {
    await engine.start(config)
    await containerManager.updateConfig(containerName, { status: 'running' })

    spinner.succeed(`Container "${containerName}" started`)

    const connectionString = engine.getConnectionString(config)
    console.log()
    console.log(chalk.gray('  Connection string:'))
    console.log(chalk.cyan(`  ${connectionString}`))
    return 'started'
  } catch (error) {
    spinner.fail(`Failed to start "${containerName}"`)
    const e = error as Error
    console.log()
    console.log(uiError(e.message))

    const logPath = paths.getContainerLogPath(containerName, {
      engine: config.engine,
    })
    if (existsSync(logPath)) {
      console.log()
      console.log(uiInfo(`Check the log file for details: ${logPath}`))
    }
    return 'back'
  }
}

async function handleStopContainer(containerName: string): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.error(uiError(`Container "${containerName}" not found`))
    return
  }

  const engine = getEngine(config.engine)

  const spinner = createSpinner(`Stopping ${containerName}...`)
  spinner.start()

  await engine.stop(config)
  await containerManager.updateConfig(containerName, { status: 'stopped' })

  spinner.succeed(`Container "${containerName}" stopped`)
}

async function handleEditContainer(
  containerName: string,
): Promise<string | null> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.error(uiError(`Container "${containerName}" not found`))
    return null
  }

  const isSQLite = config.engine === Engine.SQLite
  const isDuckDB = config.engine === Engine.DuckDB
  const isFileBasedDB = isSQLite || isDuckDB

  console.clear()
  console.log(header(`Edit: ${containerName}`))
  console.log()

  const editChoices: Array<
    { name: string; value: string } | inquirer.Separator
  > = [
    {
      name: `Name: ${chalk.white(containerName)}`,
      value: 'name',
    },
  ]

  // File-based DBs: show relocate option with file path; others: show port
  if (isFileBasedDB) {
    editChoices.push({
      name: `Location: ${chalk.white(config.database)}`,
      value: 'relocate',
    })
  } else {
    editChoices.push({
      name: `Port: ${chalk.white(String(config.port))}`,
      value: 'port',
    })
  }

  editChoices.push(new inquirer.Separator())
  editChoices.push({
    name: `${chalk.blue('←')} Back to container`,
    value: 'back',
  })
  editChoices.push({
    name: `${chalk.blue('⌂')} Back to main menu ${chalk.gray('(esc)')}`,
    value: 'main',
  })

  const { field } = await escapeablePrompt<{ field: string }>([
    {
      type: 'list',
      name: 'field',
      message: 'Select field to edit:',
      choices: editChoices,
      pageSize: getPageSize(),
    },
  ])

  if (field === 'back') {
    return containerName
  }

  if (field === 'main') {
    return null // Signal to go back to main menu
  }

  if (field === 'name') {
    const { newName } = await escapeablePrompt<{ newName: string }>([
      {
        type: 'input',
        name: 'newName',
        message: 'New name:',
        default: containerName,
        validate: (input: string) => {
          if (!input) return 'Name is required'
          if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(input)) {
            return 'Name must start with a letter and contain only letters, numbers, hyphens, and underscores'
          }
          return true
        },
      },
    ])

    if (newName === containerName) {
      console.log(uiInfo('Name unchanged'))
      return await handleEditContainer(containerName)
    }

    if (await containerManager.exists(newName)) {
      console.log(uiError(`Container "${newName}" already exists`))
      return await handleEditContainer(containerName)
    }

    const spinner = createSpinner('Renaming container...')
    spinner.start()

    await containerManager.rename(containerName, newName)

    spinner.succeed(`Renamed "${containerName}" to "${newName}"`)

    // Continue editing with new name
    return await handleEditContainer(newName)
  }

  if (field === 'port') {
    const { newPort } = await escapeablePrompt<{ newPort: number }>([
      {
        type: 'input',
        name: 'newPort',
        message: 'New port:',
        default: String(config.port),
        validate: (input: string) => {
          const num = parseInt(input, 10)
          if (isNaN(num) || num < 1 || num > 65535) {
            return 'Port must be a number between 1 and 65535'
          }
          return true
        },
        filter: (input: string) => parseInt(input, 10),
      },
    ])

    if (newPort === config.port) {
      console.log(uiInfo('Port unchanged'))
      return await handleEditContainer(containerName)
    }

    const portAvailable = await portManager.isPortAvailable(newPort)
    if (!portAvailable) {
      console.log(
        uiWarning(
          `Port ${newPort} is currently in use. You'll need to stop the process using it before starting this container.`,
        ),
      )
    }

    await containerManager.updateConfig(containerName, { port: newPort })
    console.log(uiSuccess(`Changed port from ${config.port} to ${newPort}`))

    // Continue editing
    return await handleEditContainer(containerName)
  }

  if (field === 'relocate') {
    const currentFileName = basename(config.database)

    const { inputPath } = await escapeablePrompt<{ inputPath: string }>([
      {
        type: 'input',
        name: 'inputPath',
        message: 'New file path:',
        default: config.database,
        validate: (input: string) => {
          if (!input) return 'Path is required'
          return true
        },
      },
    ])

    // Expand ~ to home directory
    let expandedPath = inputPath
    if (inputPath === '~') {
      expandedPath = homedir()
    } else if (inputPath.startsWith('~/')) {
      expandedPath = join(homedir(), inputPath.slice(2))
    }

    // Convert relative paths to absolute
    if (!expandedPath.startsWith('/')) {
      expandedPath = resolve(process.cwd(), expandedPath)
    }

    // Check if path looks like a file (has db extension) or directory
    const hasDbExtension = /\.(sqlite3?|db|duckdb|ddb)$/i.test(expandedPath)

    // Treat as directory if:
    // - ends with /
    // - exists and is a directory
    // - doesn't have a database file extension (assume it's a directory path)
    const isDirectory =
      expandedPath.endsWith('/') ||
      (existsSync(expandedPath) && statSync(expandedPath).isDirectory()) ||
      !hasDbExtension

    let finalPath: string
    if (isDirectory) {
      // Remove trailing slash if present, then append filename
      const dirPath = expandedPath.endsWith('/')
        ? expandedPath.slice(0, -1)
        : expandedPath
      finalPath = join(dirPath, currentFileName)
    } else {
      finalPath = expandedPath
    }

    if (finalPath === config.database) {
      console.log(uiInfo('Location unchanged'))
      return await handleEditContainer(containerName)
    }

    // Check if source file exists
    if (!existsSync(config.database)) {
      console.log(uiError(`Source file not found: ${config.database}`))
      return await handleEditContainer(containerName)
    }

    // Check if destination already exists
    if (existsSync(finalPath)) {
      console.log(uiError(`Destination file already exists: ${finalPath}`))
      return await handleEditContainer(containerName)
    }

    // Check if destination directory exists
    const destDir = dirname(finalPath)
    if (!existsSync(destDir)) {
      console.log(uiWarning(`Directory does not exist: ${destDir}`))
      const { createDir } = await escapeablePrompt<{ createDir: string }>([
        {
          type: 'list',
          name: 'createDir',
          message: 'Create this directory?',
          choices: [
            { name: 'Yes, create it', value: 'yes' },
            { name: 'No, cancel', value: 'no' },
          ],
        },
      ])

      if (createDir !== 'yes') {
        return await handleEditContainer(containerName)
      }

      try {
        mkdirSync(destDir, { recursive: true })
        console.log(uiSuccess(`Created directory: ${destDir}`))
      } catch (mkdirError) {
        console.log(
          uiError(
            `Failed to create directory: ${(mkdirError as Error).message}`,
          ),
        )
        return await handleEditContainer(containerName)
      }
    }

    const spinner = createSpinner('Moving database file...')
    spinner.start()

    try {
      // Try rename first (fast, same filesystem)
      try {
        renameSync(config.database, finalPath)
      } catch (renameErr) {
        const e = renameErr as NodeJS.ErrnoException
        // EXDEV = cross-device link, need to copy+delete
        if (e.code === 'EXDEV') {
          try {
            // Copy file preserving mode/permissions
            copyFileSync(config.database, finalPath)
            // Only delete source after successful copy
            unlinkSync(config.database)
          } catch (copyErr) {
            // Clean up partial target on failure
            if (existsSync(finalPath)) {
              try {
                unlinkSync(finalPath)
              } catch {
                // Ignore cleanup errors
              }
            }
            throw copyErr
          }
        } else {
          throw renameErr
        }
      }

      // Update the container config and registry
      await containerManager.updateConfig(containerName, {
        database: finalPath,
      })
      // Use appropriate registry based on engine
      if (isSQLite) {
        await sqliteRegistry.update(containerName, { filePath: finalPath })
      } else if (isDuckDB) {
        await duckdbRegistry.update(containerName, { filePath: finalPath })
      }
      spinner.succeed(`Moved database to ${finalPath}`)

      // Wait for user to see success message before refreshing
      await pressEnterToContinue()
    } catch (error) {
      spinner.fail('Failed to move database file')
      console.log(uiError((error as Error).message))
      await pressEnterToContinue()
    }

    // Continue editing (will fetch fresh config)
    return await handleEditContainer(containerName)
  }

  return containerName
}

async function handleCloneFromSubmenu(
  sourceName: string,
  showMainMenu: () => Promise<void>,
): Promise<void> {
  const sourceConfig = await containerManager.getConfig(sourceName)
  if (!sourceConfig) {
    console.log(uiError(`Container "${sourceName}" not found`))
    return
  }

  const { targetName } = await escapeablePrompt<{ targetName: string }>([
    {
      type: 'input',
      name: 'targetName',
      message: 'Name for the cloned container:',
      default: `${sourceName}-copy`,
      validate: (input: string) => {
        if (!input) return 'Name is required'
        if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(input)) {
          return 'Name must start with a letter and contain only letters, numbers, hyphens, and underscores'
        }
        return true
      },
    },
  ])

  // Check if target container already exists
  if (
    await containerManager.exists(targetName, { engine: sourceConfig.engine })
  ) {
    console.log(uiError(`Container "${targetName}" already exists`))
    return
  }

  const spinner = createSpinner(`Cloning ${sourceName} to ${targetName}...`)
  spinner.start()

  try {
    const newConfig = await containerManager.clone(sourceName, targetName)

    spinner.succeed(`Cloned "${sourceName}" to "${targetName}"`)

    const engine = getEngine(newConfig.engine)
    const connectionString = engine.getConnectionString(newConfig)

    console.log()
    console.log(connectionBox(targetName, connectionString, newConfig.port))

    await showContainerSubmenu(targetName, showMainMenu)
  } catch (error) {
    spinner.fail(`Failed to clone "${sourceName}"`)
    console.log(uiError((error as Error).message))
    await pressEnterToContinue()
  }
}

async function handleBranchFromSubmenu(
  sourceName: string,
  showMainMenu: () => Promise<void>,
): Promise<void> {
  const sourceConfig = await containerManager.getConfig(sourceName)
  if (!sourceConfig) {
    console.log(uiError(`Container "${sourceName}" not found`))
    return
  }

  const { branchName } = await escapeablePrompt<{ branchName: string }>([
    {
      type: 'input',
      name: 'branchName',
      message: 'Name for the new branch:',
      default: `${sourceName}-branch`,
      validate: (input: string) => {
        if (!input) return 'Name is required'
        if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(input)) {
          return 'Name must start with a letter and contain only letters, numbers, hyphens, and underscores'
        }
        return true
      },
    },
  ])

  if (
    await containerManager.exists(branchName, { engine: sourceConfig.engine })
  ) {
    console.log(uiError(`Container "${branchName}" already exists`))
    await pressEnterToContinue()
    return
  }

  const spinner = createSpinner(`Branching ${sourceName} → ${branchName}...`)
  spinner.start()

  try {
    const result = await branchManager.createBranch({
      source: sourceName,
      name: branchName,
    })
    const methodNote = result.method === 'reflink' ? ' (copy-on-write)' : ''
    spinner.succeed(
      `Created branch "${branchName}" from "${sourceName}"${methodNote}`,
    )

    if (result.warning) console.log(uiWarning(result.warning))
    console.log()
    console.log(
      connectionBox(branchName, result.connectionString, result.config.port),
    )

    await showContainerSubmenu(branchName, showMainMenu)
  } catch (error) {
    spinner.fail(`Failed to branch "${sourceName}"`)
    console.log(uiError((error as Error).message))
    await pressEnterToContinue()
  }
}

async function handleResetBranchFromSubmenu(
  branchName: string,
  showMainMenu: () => Promise<void>,
): Promise<void> {
  const config = await containerManager.getConfig(branchName)
  if (!config) {
    console.log(uiError(`Container "${branchName}" not found`))
    return
  }
  if (!config.branchParent) {
    console.log(uiError(`"${branchName}" is not a branch`))
    await pressEnterToContinue()
    return
  }

  const confirmed = await promptConfirm(
    `Reset "${branchName}" to match "${config.branchParent}"? This discards all changes in the branch.`,
    false,
  )
  if (!confirmed) {
    console.log(uiWarning('Cancelled'))
    await showContainerSubmenu(branchName, showMainMenu)
    return
  }

  const spinner = createSpinner(`Resetting ${branchName}...`)
  spinner.start()
  try {
    const result = await branchManager.resetBranch(branchName)
    spinner.succeed(`Reset "${branchName}" to "${config.branchParent}"`)
    if (result.warning) console.log(uiWarning(result.warning))
    await showContainerSubmenu(branchName, showMainMenu)
  } catch (error) {
    spinner.fail(`Failed to reset "${branchName}"`)
    console.log(uiError((error as Error).message))
    await pressEnterToContinue()
  }
}

async function handleGitBranchInit(
  containerName: string,
  showMainMenu: () => Promise<void>,
): Promise<void> {
  const repoRoot = await findRepoRoot()
  if (!repoRoot) {
    console.log(
      uiWarning(
        'Not a git repository. Launch spindb from your project directory to set up git branching.',
      ),
    )
    await pressEnterToContinue()
    await showContainerSubmenu(containerName, showMainMenu)
    return
  }

  const spinner = createSpinner('Setting up git branching...')
  spinner.start()
  try {
    const { config } = await gitInitRepo({ baseContainer: containerName })
    spinner.succeed(`Git branching enabled (stable port ${config.stablePort})`)
    console.log(
      chalk.gray(
        '  Switch git branches and the matching database follows automatically.',
      ),
    )
    console.log(
      chalk.gray('  Your DATABASE_URL never changes (port stays ') +
        chalk.green(String(config.stablePort)) +
        chalk.gray(').'),
    )
  } catch (error) {
    spinner.fail('Failed to set up git branching')
    console.log(uiError((error as Error).message))
  }
  await pressEnterToContinue()
  await showContainerSubmenu(containerName, showMainMenu)
}

async function handleDetachContainer(
  containerName: string,
  showMainMenu: () => Promise<void>,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.log(uiError(`Container "${containerName}" not found`))
    await pressEnterToContinue()
    return
  }

  const confirmed = await promptConfirm(
    `Detach "${containerName}" from SpinDB? (file will be kept on disk)`,
    true,
  )

  if (!confirmed) {
    console.log(uiWarning('Cancelled'))
    await pressEnterToContinue()
    await showContainerSubmenu(containerName, showMainMenu)
    return
  }

  let filePath: string | undefined
  // Use appropriate registry based on engine
  if (config.engine === Engine.SQLite) {
    const entry = await sqliteRegistry.get(containerName)
    filePath = entry?.filePath
    await sqliteRegistry.remove(containerName)
  } else if (config.engine === Engine.DuckDB) {
    const entry = await duckdbRegistry.get(containerName)
    filePath = entry?.filePath
    await duckdbRegistry.remove(containerName)
  }

  console.log(uiSuccess(`Detached "${containerName}" from SpinDB`))
  if (filePath) {
    console.log(chalk.gray(`  File remains at: ${filePath}`))
    console.log()
    console.log(chalk.gray('  Re-attach with:'))
    console.log(chalk.cyan(`    spindb attach ${filePath}`))
  }
  await pressEnterToContinue()
  await handleList(showMainMenu)
}

async function handleDelete(containerName: string): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.error(uiError(`Container "${containerName}" not found`))
    return
  }

  const isRemote = isRemoteContainer(config)
  const confirmMsg = isRemote
    ? `Unlink "${containerName}"? The remote database will not be affected.`
    : `Are you sure you want to delete "${containerName}"? This cannot be undone.`

  const confirmed = await promptConfirm(confirmMsg, false)

  if (!confirmed) {
    console.log(uiWarning(isRemote ? 'Unlink cancelled' : 'Deletion cancelled'))
    return
  }

  // Branch-aware: deleting a container that has child branches would orphan
  // them. Offer to cascade (matching `spindb branch delete --cascade`).
  if (!isRemote) {
    const children = await branchManager.childrenOf(containerName)
    if (children.length > 0) {
      const cascade = await promptConfirm(
        `"${containerName}" has ${children.length} child branch(es): ${children.join(', ')}. Delete them too?`,
        false,
      )
      if (!cascade) {
        console.log(
          uiWarning(
            'Deletion cancelled — delete or reset the child branches first.',
          ),
        )
        return
      }
      const cascadeSpinner = createSpinner(
        `Deleting ${containerName} and its branches...`,
      )
      cascadeSpinner.start()
      const result = await branchManager.deleteBranch(containerName, {
        cascade: true,
      })
      cascadeSpinner.succeed(`Deleted ${result.deleted.length} container(s)`)
      return
    }
  }

  // Remote containers: skip process checks
  if (!isRemote) {
    const running = await processManager.isRunning(containerName, {
      engine: config.engine,
    })

    if (running) {
      const stopSpinner = createSpinner(`Stopping ${containerName}...`)
      stopSpinner.start()

      const engine = getEngine(config.engine)
      await engine.stop(config)

      stopSpinner.succeed(`Stopped "${containerName}"`)
    }
  }

  const deleteSpinner = createSpinner(
    isRemote ? `Unlinking ${containerName}...` : `Deleting ${containerName}...`,
  )
  deleteSpinner.start()

  await containerManager.delete(containerName, { force: true })

  if (isRemote) {
    deleteSpinner.succeed(`Unlinked "${containerName}"`)
    console.log(chalk.gray('  The remote database is not affected.'))
  } else {
    deleteSpinner.succeed(`Container "${containerName}" deleted`)
  }
}

async function isDockerContainerRunning(
  containerName: string,
): Promise<boolean> {
  try {
    const { execSync } = await import('child_process')
    const result = execSync(
      `docker ps --filter "name=spindb-${containerName}" --format "{{.Names}}"`,
      { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] },
    )
    return result.trim().includes(`spindb-${containerName}`)
  } catch {
    return false
  }
}

async function handleExportSubmenu(
  containerName: string,
  databases: string[],
  showMainMenu: () => Promise<void>,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.log(uiError(`Container "${containerName}" not found`))
    await pressEnterToContinue()
    return
  }

  // Check if Docker export already exists
  const hasDockerExport = dockerExportExists(containerName, config.engine)

  // Check if Docker container is running (only if export exists)
  let dockerRunning = false
  if (hasDockerExport) {
    dockerRunning = await isDockerContainerRunning(containerName)
  }

  console.log()
  console.log(header('Export'))
  console.log()

  // Build choices based on whether export exists
  const choices: MenuChoice[] = []

  if (hasDockerExport) {
    // Export exists: show option to get connection string with running status
    const runningStatus = dockerRunning
      ? chalk.green('running')
      : chalk.gray('not running')
    choices.push({
      name: `${chalk.green('⎘')} Get Docker connection string ${chalk.gray(`(${runningStatus})`)}`,
      value: 'docker-url',
    })
    choices.push({
      name: `${chalk.cyan('▣')} Docker ${chalk.gray('(Re-export - invalidates original credentials)')}`,
      value: 'docker',
    })
  } else {
    // No export: just show Docker option
    choices.push({ name: `${chalk.cyan('▣')} Docker`, value: 'docker' })
  }

  choices.push(new inquirer.Separator())
  choices.push({ name: `${chalk.blue('←')} Back`, value: 'back' })
  choices.push({ name: `${chalk.blue('⌂')} Back to main menu`, value: 'home' })

  const { action } = await escapeablePrompt<{ action: string }>([
    {
      type: 'list',
      name: 'action',
      message: 'Export format:',
      choices,
    },
  ])

  switch (action) {
    case 'docker-url':
      await handleGetDockerConnectionString(containerName, config.engine)
      await handleExportSubmenu(containerName, databases, showMainMenu)
      return
    case 'docker':
      await handleExportDocker(containerName, databases, showMainMenu)
      return
    case 'back':
      await showContainerSubmenu(containerName, showMainMenu)
      return
    case 'home':
      await showMainMenu()
      return
  }
}

async function handleGetDockerConnectionString(
  containerName: string,
  engine: Engine,
): Promise<void> {
  const connectionString = await getDockerConnectionString(
    containerName,
    engine,
  )

  if (!connectionString) {
    console.log()
    console.log(uiError('Could not read Docker export credentials'))
    await pressEnterToContinue()
    return
  }

  // Copy to clipboard
  const copied = await platformService.copyToClipboard(connectionString)

  console.log()
  if (copied) {
    console.log(uiSuccess('Connection string copied to clipboard'))
  } else {
    console.log(uiWarning('Could not copy to clipboard'))
  }
  console.log()
  console.log(chalk.gray('  Connection string:'))
  console.log(chalk.cyan(`  ${connectionString}`))
  console.log()

  await pressEnterToContinue()
}

async function handleExportDocker(
  containerName: string,
  databases: string[],
  showMainMenu: () => Promise<void>,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.log(uiError(`Container "${containerName}" not found`))
    await pressEnterToContinue()
    await showContainerSubmenu(containerName, showMainMenu)
    return
  }

  const engine = getEngine(config.engine)
  const engineDefaultPort = getEngineDefaults(config.engine).defaultPort

  // Determine output directory
  const outputDir = join(
    paths.getContainerPath(containerName, { engine: config.engine }),
    'docker',
  )

  // Check if output directory already exists
  if (existsSync(outputDir)) {
    console.log()
    console.log(uiWarning(`Output directory already exists: ${outputDir}`))
    const shouldOverwrite = await promptConfirm(
      'Do you want to overwrite it?',
      false,
    )
    if (!shouldOverwrite) {
      console.log(uiInfo('Export cancelled'))
      await pressEnterToContinue()
      await showContainerSubmenu(containerName, showMainMenu)
      return
    }
    // Remove existing directory
    try {
      await rm(outputDir, { recursive: true, force: true })
    } catch (error) {
      console.log(
        uiError(
          `Failed to remove existing directory: ${(error as Error).message}`,
        ),
      )
      await pressEnterToContinue()
      await showContainerSubmenu(containerName, showMainMenu)
      return
    }
  }

  // Determine target port
  let targetPort = engineDefaultPort
  if (config.port !== engineDefaultPort) {
    console.log()
    console.log(
      chalk.yellow(
        `Local container uses port ${chalk.cyan(String(config.port))}, but ${engine.displayName}'s standard port is ${chalk.cyan(String(engineDefaultPort))}.`,
      ),
    )
    const { selectedPort } = await escapeablePrompt<{ selectedPort: number }>([
      {
        type: 'list',
        name: 'selectedPort',
        message: 'Which port should the Docker container use?',
        choices: [
          {
            name: `${engineDefaultPort} ${chalk.gray('(standard port - recommended)')}`,
            value: engineDefaultPort,
          },
          {
            name: `${config.port} ${chalk.gray('(same as local container)')}`,
            value: config.port,
          },
        ],
        default: engineDefaultPort,
      },
    ])
    targetPort = selectedPort
  }

  console.log()
  console.log(chalk.bold(`Exporting ${chalk.cyan(containerName)} to Docker...`))
  console.log()

  // Create backups for all databases (or copy file for file-based DBs)
  const backupPaths: Array<{ database: string; path: string }> = []
  const isFileBased = isFileBasedEngine(config.engine)

  if (isFileBased) {
    // File-based database: copy the database file directly
    const copySpinner = createSpinner('Copying database file...')
    copySpinner.start()

    try {
      await mkdir(join(outputDir, 'data'), { recursive: true })

      // Get the database file path from config.database
      const dbFilePath = config.database
      if (!existsSync(dbFilePath)) {
        throw new Error(`Database file not found: ${dbFilePath}`)
      }

      // Copy to data directory with original filename
      const destPath = join(outputDir, 'data', basename(dbFilePath))
      copyFileSync(dbFilePath, destPath)

      const fileSize = (await stat(destPath)).size
      backupPaths.push({ database: config.database, path: destPath })

      copySpinner.succeed(`Database file copied (${formatBytes(fileSize)})`)
    } catch (error) {
      copySpinner.fail('Failed to copy database file')
      console.log(uiError((error as Error).message))
      await pressEnterToContinue()
      await showContainerSubmenu(containerName, showMainMenu)
      return
    }
  } else {
    // Server-based database: create backups using engine's backup method
    const backupSpinner = createSpinner(
      databases.length > 1
        ? `Creating backups for ${databases.length} databases...`
        : 'Creating database backup...',
    )
    backupSpinner.start()

    try {
      await mkdir(join(outputDir, 'data'), { recursive: true })

      for (const db of databases) {
        const backupPath = getExportBackupPath(
          outputDir,
          containerName,
          db,
          config.engine,
        )
        const format = getDefaultFormat(config.engine)
        const result = await engine.backup(config, backupPath, {
          database: db,
          format,
        })
        backupPaths.push({ database: db, path: result.path })
      }

      const totalSize = await Promise.all(
        backupPaths.map(async (bp) => (await stat(bp.path)).size),
      ).then((sizes) => sizes.reduce((a, b) => a + b, 0))

      backupSpinner.succeed(
        databases.length > 1
          ? `Backups created for ${databases.length} databases (${formatBytes(totalSize)})`
          : `Backup created (${formatBytes(totalSize)})`,
      )
    } catch (error) {
      backupSpinner.fail('Backup failed')
      console.log(uiError((error as Error).message))
      await pressEnterToContinue()
      await showContainerSubmenu(containerName, showMainMenu)
      return
    }
  }

  // Generate Docker artifacts
  const exportSpinner = createSpinner('Generating Docker artifacts...')
  exportSpinner.start()

  try {
    const result = await exportToDocker(config, {
      outputDir,
      port: targetPort,
      includeData: true,
      backupPaths: backupPaths.length > 0 ? backupPaths : undefined,
      skipTLS: isFileBased, // Skip TLS for file-based DBs (no network connection)
    })

    exportSpinner.succeed('Docker artifacts generated')

    console.log()
    console.log(uiSuccess(`Exported ${chalk.cyan(containerName)} to Docker`))
    console.log()

    // Display summary
    const lines = [
      `${chalk.bold(engine.displayName)} ${config.version}`,
      `Port: ${chalk.green(String(targetPort))}`,
      databases.length > 1
        ? `Databases: ${chalk.cyan(databases.join(', '))}`
        : `Database: ${chalk.cyan(config.database)}`,
      '',
      chalk.bold('Generated Credentials'),
      chalk.gray('────────────────────────'),
      `Username: ${chalk.white(result.credentials.username)}`,
      `Password: ${chalk.white(result.credentials.password)}`,
      chalk.gray('────────────────────────'),
      '',
      chalk.yellow('Save these credentials now - stored in .env'),
    ]

    // Simple box display using the theme's box function
    console.log(box(lines))

    console.log()
    console.log(chalk.gray('  Output:'), chalk.cyan(result.outputDir))
    console.log()
    console.log(chalk.yellow(`  ${DOCKER_EXPORT_LICENSE_NOTICE}`))
    console.log()
    console.log(chalk.bold('  To run:'))
    console.log(
      chalk.cyan(`    cd "${result.outputDir}" && docker compose up -d`),
    )
    console.log()
  } catch (error) {
    exportSpinner.fail('Export failed')
    console.log(uiError((error as Error).message))
  }

  await pressEnterToContinue()
  await showContainerSubmenu(containerName, showMainMenu)
}

async function handleCreateUser(
  containerName: string,
  activeDatabase?: string,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.log(uiError(`Container "${containerName}" not found`))
    await pressEnterToContinue()
    return
  }

  try {
    // Prompt for username
    const defaultUser = getDefaultUsername(config.engine)
    const { username } = await escapeablePrompt<{ username: string }>([
      {
        type: 'input',
        name: 'username',
        message: 'Username:',
        default: defaultUser,
        validate: (input: string) => {
          if (!input.trim()) return 'Username is required'
          if (!isValidUsername(input)) {
            return 'Must start with a letter, contain only letters/numbers/underscores'
          }
          return true
        },
      },
    ])

    // Check for existing credentials
    if (credentialsExist(containerName, config.engine, username)) {
      const overwrite = await promptConfirm(
        `Credentials for "${username}" already exist. Overwrite?`,
        false,
      )
      if (!overwrite) {
        console.log(chalk.yellow('Credential creation cancelled.'))
        await pressEnterToContinue()
        return
      }
    }

    const password = generatePassword({
      length: DEFAULT_PASSWORD_LENGTH,
      alphanumericOnly: true,
    })
    const engine = getEngine(config.engine)

    const spinner = createSpinner(`Creating user "${username}"...`)
    spinner.start()

    let credentials
    try {
      credentials = await engine.createUser(config, {
        username,
        password,
        database: activeDatabase || config.database,
      })
      spinner.succeed(`Created user "${username}"`)
    } catch (error) {
      spinner.fail(`Failed to create user "${username}"`)
      throw error
    }

    // Save credentials (non-fatal — credentials are already created)
    let credentialFile: string | undefined
    try {
      credentialFile = await saveCredentials(
        containerName,
        config.engine,
        credentials,
      )
    } catch (error) {
      console.log(
        uiWarning(
          `Could not save credentials to disk: ${(error as Error).message}`,
        ),
      )
    }

    console.log()
    if (credentials.apiKey) {
      console.log(`  ${chalk.gray('Key name:')}  ${credentials.username}`)
      console.log(`  ${chalk.gray('API key:')}   ${credentials.apiKey}`)
      console.log(
        `  ${chalk.gray('API URL:')}   ${credentials.connectionString}`,
      )
    } else {
      console.log(`  ${chalk.gray('Username:')}  ${credentials.username}`)
      console.log(`  ${chalk.gray('Password:')}  ${credentials.password}`)
      if (credentials.database) {
        console.log(`  ${chalk.gray('Database:')}  ${credentials.database}`)
      }
      console.log(
        `  ${chalk.gray('URL:')}       ${credentials.connectionString}`,
      )
    }
    if (credentialFile) {
      console.log()
      console.log(`  ${chalk.gray('Saved to:')} ${credentialFile}`)
    }
    console.log()

    // Offer to copy to clipboard
    try {
      const copyText = credentials.apiKey || credentials.connectionString
      const copied = await platformService.copyToClipboard(copyText)
      if (copied) {
        console.log(
          uiSuccess(
            credentials.apiKey
              ? 'API key copied to clipboard'
              : 'Connection string copied to clipboard',
          ),
        )
      }
    } catch {
      // Clipboard failure is non-critical — credentials are already displayed above
    }
  } catch (error) {
    if (error instanceof UnsupportedOperationError) {
      console.log(uiError('User management is not supported for this engine'))
    } else {
      console.log(uiError((error as Error).message))
    }
  }

  await pressEnterToContinue()
}

async function handleCreateDatabase(containerName: string): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.log(uiError(`Container "${containerName}" not found`))
    await pressEnterToContinue()
    return
  }

  const isRunning = await processManager.isRunning(containerName, {
    engine: config.engine,
  })
  if (!isRunning) {
    console.log(
      uiError(
        `Container "${containerName}" is not running. Start it first with: spindb start ${containerName}`,
      ),
    )
    await pressEnterToContinue()
    return
  }

  // Prompt for name — Escape returns to submenu
  let dbName: string
  try {
    const result = await escapeablePrompt<{ dbName: string }>([
      {
        type: 'input',
        name: 'dbName',
        message: 'New database name:',
        validate: (input: string) => {
          if (!input.trim()) return 'Database name is required'
          if (/\s/.test(input)) return 'Database name cannot contain spaces'
          return true
        },
      },
    ])
    dbName = result.dbName
  } catch (error) {
    if (error instanceof EscapeError) return
    throw error
  }

  // Check if already exists
  const rawDatabases = config.databases || []
  const trackedDatabases = [...new Set([config.database, ...rawDatabases])]
  if (trackedDatabases.includes(dbName)) {
    console.log(
      uiError(`Database "${dbName}" already exists in "${containerName}"`),
    )
    await pressEnterToContinue()
    return
  }

  const engine = getEngine(config.engine)

  // Check if database exists on the server (not just tracking)
  try {
    const serverDatabases = await engine.listDatabases(config)
    if (serverDatabases.includes(dbName)) {
      console.log(
        uiError(
          `Database "${dbName}" already exists on the server. Use "spindb databases add ${containerName} ${dbName}" to track it.`,
        ),
      )
      await pressEnterToContinue()
      return
    }
  } catch {
    // listDatabases not supported for all engines — proceed
  }

  try {
    const spinner = createSpinner(
      `Creating database "${dbName}" in "${containerName}"...`,
    )
    spinner.start()

    try {
      await engine.createDatabase(config, dbName)
      spinner.succeed(`Created database "${dbName}"`)
    } catch (error) {
      spinner.fail(`Failed to create database "${dbName}"`)
      throw error
    }

    await containerManager.addDatabase(containerName, dbName)

    const connectionString = engine.getConnectionString(config, dbName)
    console.log()
    console.log(uiSuccess(`Database "${dbName}" created in "${containerName}"`))
    console.log()
    console.log(chalk.gray('  Connection:'), chalk.cyan(connectionString))
  } catch (error) {
    console.log(uiError((error as Error).message))
  }

  await pressEnterToContinue()
}

async function handleSetDefaultDatabase(containerName: string): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.log(uiError(`Container "${containerName}" not found`))
    await pressEnterToContinue()
    return
  }

  const isRunning = await processManager.isRunning(containerName, {
    engine: config.engine,
  })
  if (!isRunning) {
    console.log(
      uiError(
        `Container "${containerName}" is not running. Start it first with: spindb start ${containerName}`,
      ),
    )
    await pressEnterToContinue()
    return
  }

  const engine = getEngine(config.engine)

  // Query the server for actual databases, fall back to tracked list
  let availableDatabases: string[]
  try {
    availableDatabases = await engine.listDatabases(config)
  } catch {
    const rawDatabases = config.databases || []
    availableDatabases = [...new Set([config.database, ...rawDatabases])]
  }

  // Filter out the current default
  const selectable = availableDatabases.filter((db) => db !== config.database)

  if (selectable.length === 0) {
    console.log(
      uiWarning(
        `No other databases found in "${containerName}". Create one first with: spindb databases create ${containerName}`,
      ),
    )
    await pressEnterToContinue()
    return
  }

  console.log(chalk.gray(`  Current default: ${chalk.cyan(config.database)}`))

  let dbName: string
  try {
    const result = await escapeablePrompt<{ dbName: string }>([
      {
        type: 'list',
        name: 'dbName',
        message: 'Select new default database:',
        choices: selectable.map((db) => ({ name: db, value: db })),
        pageSize: getPageSize(),
      },
    ])
    dbName = result.dbName
  } catch (error) {
    if (error instanceof EscapeError) return
    throw error
  }

  // Add to tracking if not already tracked
  const trackedDatabases = config.databases || []
  if (!trackedDatabases.includes(dbName) && dbName !== config.database) {
    await containerManager.addDatabase(containerName, dbName)
  }

  await containerManager.updateConfig(containerName, { database: dbName })

  console.log()
  console.log(
    uiSuccess(
      `Default database changed from "${config.database}" to "${dbName}"`,
    ),
  )
  await pressEnterToContinue()
}

async function handleRenameDatabase(
  containerName: string,
  targetDatabase?: string,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.log(uiError(`Container "${containerName}" not found`))
    await pressEnterToContinue()
    return
  }

  const isRunning = await processManager.isRunning(containerName, {
    engine: config.engine,
  })
  if (!isRunning) {
    console.log(
      uiError(
        `Container "${containerName}" is not running. Start it first with: spindb start ${containerName}`,
      ),
    )
    await pressEnterToContinue()
    return
  }

  const rawDatabases = config.databases || []
  const trackedDatabases = [...new Set([config.database, ...rawDatabases])]

  if (trackedDatabases.length === 0) {
    console.log(uiError(`No databases to rename in "${containerName}"`))
    await pressEnterToContinue()
    return
  }

  // Select database to rename — skip prompt if targetDatabase provided
  let oldName: string
  if (targetDatabase) {
    oldName = targetDatabase
  } else {
    try {
      const result = await escapeablePrompt<{ oldName: string }>([
        {
          type: 'list',
          name: 'oldName',
          message: 'Select database to rename:',
          choices: trackedDatabases.map((db) => {
            const isDefault = db === config.database
            return {
              name: isDefault ? `${db} (default)` : db,
              value: db,
            }
          }),
        },
      ])
      oldName = result.oldName
    } catch (error) {
      if (error instanceof EscapeError) return
      throw error
    }
  }

  // Enter new name — Escape returns to submenu
  let newName: string
  try {
    const result = await escapeablePrompt<{ newName: string }>([
      {
        type: 'input',
        name: 'newName',
        message: `New name for "${oldName}":`,
        validate: (input: string) => {
          if (!input.trim()) return 'Database name is required'
          if (/\s/.test(input)) return 'Database name cannot contain spaces'
          if (input === oldName) return 'New name must be different'
          if (trackedDatabases.includes(input))
            return `"${input}" already exists`
          return true
        },
      },
    ])
    newName = result.newName
  } catch (error) {
    if (error instanceof EscapeError) return
    throw error
  }

  try {
    const isPrimaryRename = oldName === config.database
    if (isPrimaryRename) {
      console.log(
        uiWarning(
          `This will rename the default database. The default will be updated to "${newName}".`,
        ),
      )
    }

    const caps = getDatabaseCapabilities(config.engine)
    const engine = getEngine(config.engine)
    let shouldDrop = true
    let dropSucceeded = false
    let backupPath: string | undefined

    if (caps.supportsRename === 'native') {
      // Native rename (PostgreSQL, ClickHouse, CockroachDB, Meilisearch) — instant, no backup needed
      const spinner = createSpinner(`Renaming "${oldName}" to "${newName}"...`)
      spinner.start()
      try {
        await engine.renameDatabase(config, oldName, newName)
        spinner.succeed(`Renamed "${oldName}" to "${newName}"`)
        dropSucceeded = true // Native rename atomically replaces the old name
      } catch (error) {
        spinner.fail(`Failed to rename database`)
        throw error
      }
    } else {
      // Backup/restore rename — explain strategy to user
      console.log()
      console.log(
        uiInfo(
          `${engine.displayName} does not support native database renaming.`,
        ),
      )
      console.log(
        chalk.gray(
          `  We'll clone "${oldName}" to a new database named "${newName}",`,
        ),
      )
      console.log(
        chalk.gray(`  then ask if you'd like to delete the original.`),
      )
      console.log()

      await mkdir(paths.renameBackups, { recursive: true })

      const format = getDefaultFormat(config.engine)
      const extension = getBackupExtension(config.engine, format)
      const timestamp = new Date()
        .toISOString()
        .replace(/[:.]/g, '')
        .slice(0, 15)
      const backupFileName = `${containerName}-${oldName}-rename-${timestamp}${extension}`
      backupPath = join(paths.renameBackups, backupFileName)

      const spinner = createSpinner(`Backing up "${oldName}"...`)
      spinner.start()

      // Step 1: Backup
      try {
        await engine.backup(config, backupPath, {
          database: oldName,
          format,
        })
      } catch (error) {
        spinner.fail(`Failed to backup "${oldName}"`)
        throw error
      }

      // Step 2: Create new database
      spinner.text = `Creating database "${newName}"...`
      try {
        await engine.createDatabase(config, newName)
      } catch (error) {
        spinner.fail(`Failed to create database "${newName}"`)
        throw error
      }

      // Step 3: Restore data
      spinner.text = `Restoring data to "${newName}"...`
      try {
        await engine.restore({ ...config, database: newName }, backupPath, {
          database: newName,
        })
      } catch (error) {
        spinner.fail(`Failed to restore data to "${newName}"`)
        // Rollback: drop new DB, keep backup
        try {
          await engine.dropDatabase(config, newName)
        } catch {
          console.log(
            uiWarning(
              `Could not remove partially-created database "${newName}" — manual cleanup may be needed`,
            ),
          )
        }
        console.log(uiWarning(`Safety backup retained at: ${backupPath}`))
        throw error
      }

      spinner.succeed(`Cloned "${oldName}" to "${newName}"`)

      // Ask whether to delete the original
      console.log()
      console.log(uiSuccess('Database clone successful.'))
      try {
        shouldDrop = await promptConfirm(
          `Delete the original database "${oldName}"?`,
          true,
        )
      } catch (error) {
        if (error instanceof EscapeError) {
          shouldDrop = false // Escape = keep the original
        } else {
          throw error
        }
      }

      if (shouldDrop) {
        const dropSpinner = createSpinner(
          `Dropping old database "${oldName}"...`,
        )
        dropSpinner.start()
        try {
          await engine.terminateConnections(config, oldName)
          await engine.dropDatabase(config, oldName)
          dropSpinner.succeed(`Dropped old database "${oldName}"`)
          dropSucceeded = true
        } catch (error) {
          dropSpinner.warn(
            `Could not drop "${oldName}": ${(error as Error).message}`,
          )
          // Non-fatal — data is safely in new database
        }
      } else {
        console.log(
          chalk.gray(`  Kept "${oldName}" — both databases now exist.`),
        )
      }
    }

    // Update tracking
    await updateRenameTracking(containerName, oldName, newName, {
      shouldDrop: dropSucceeded,
      isPrimaryRename,
    })

    // Summary
    const connectionString = engine.getConnectionString(
      { ...config, database: newName },
      newName,
    )
    console.log()
    console.log(uiSuccess(`Renamed "${oldName}" → "${newName}"`))
    console.log()
    console.log(chalk.gray('  Connection:'), chalk.cyan(connectionString))
    if (backupPath) {
      console.log(chalk.gray('  Backup:    '), chalk.white(backupPath))
    }
    if (isPrimaryRename) {
      console.log(chalk.gray(`  Default database updated to "${newName}".`))
    }
  } catch (error) {
    console.log(uiError((error as Error).message))
  }

  await pressEnterToContinue()
}

async function handleDropDatabase(
  containerName: string,
  targetDatabase?: string,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.log(uiError(`Container "${containerName}" not found`))
    await pressEnterToContinue()
    return
  }

  const isRunning = await processManager.isRunning(containerName, {
    engine: config.engine,
  })
  if (!isRunning) {
    console.log(
      uiError(
        `Container "${containerName}" is not running. Start it first with: spindb start ${containerName}`,
      ),
    )
    await pressEnterToContinue()
    return
  }

  // Select database to drop — skip prompt if targetDatabase provided
  let dbName: string
  if (targetDatabase) {
    if (targetDatabase === config.database) {
      console.log(
        uiError(
          `Cannot drop the default database. Use "spindb delete" to remove the container.`,
        ),
      )
      await pressEnterToContinue()
      return
    }
    dbName = targetDatabase
  } else {
    const rawDatabases = config.databases || []
    const trackedDatabases = [...new Set([config.database, ...rawDatabases])]
    const droppable = trackedDatabases.filter((db) => db !== config.database)

    if (droppable.length === 0) {
      console.log(
        uiError(
          `No databases to drop. The default database cannot be dropped.`,
        ),
      )
      await pressEnterToContinue()
      return
    }

    try {
      console.log(
        chalk.gray(
          `  Default database "${config.database}" is excluded — use "spindb delete" to remove the container.`,
        ),
      )
      const result = await escapeablePrompt<{ dbName: string }>([
        {
          type: 'list',
          name: 'dbName',
          message: 'Select database to drop:',
          choices: droppable.map((db) => ({ name: db, value: db })),
        },
      ])
      dbName = result.dbName
    } catch (error) {
      if (error instanceof EscapeError) return
      throw error
    }
  }

  // Confirm — Escape cancels
  let confirm: boolean
  try {
    confirm = await promptConfirm(
      `Drop database "${dbName}" from ${config.engine} container "${containerName}"? This cannot be undone.`,
      false,
    )
  } catch (error) {
    if (error instanceof EscapeError) return
    throw error
  }
  if (!confirm) {
    console.log(chalk.gray('Cancelled.'))
    await pressEnterToContinue()
    return
  }

  try {
    const engine = getEngine(config.engine)

    const spinner = createSpinner(
      `Dropping database "${dbName}" from "${containerName}"...`,
    )
    spinner.start()

    try {
      await engine.terminateConnections(config, dbName)
      await engine.dropDatabase(config, dbName)
      spinner.succeed(`Dropped database "${dbName}"`)
    } catch (error) {
      spinner.fail(`Failed to drop database "${dbName}"`)
      throw error
    }

    await containerManager.removeDatabase(containerName, dbName)

    console.log()
    console.log(
      uiSuccess(`Database "${dbName}" dropped from "${containerName}"`),
    )
  } catch (error) {
    console.log(uiError((error as Error).message))
  }

  await pressEnterToContinue()
}
