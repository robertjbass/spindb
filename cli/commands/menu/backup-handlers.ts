import chalk from 'chalk'
import inquirer from 'inquirer'
import { existsSync } from 'fs'
import { mkdir } from 'fs/promises'
import { join } from 'path'
import { containerManager } from '../../../core/container-manager'
import { getMissingDependencies } from '../../../core/dependency-manager'
import { platformService } from '../../../core/platform-service'
import { processManager } from '../../../core/process-manager'
import { previousDataLines } from '../../../engines/redis/cli-common'
import { getEngine } from '../../../engines'
import {
  getBackupExtension,
  getBackupSpinnerLabel,
  getDefaultFormat,
} from '../../../config/backup-formats'
import {
  generateBackupTimestamp,
  estimateBackupSize,
  checkBackupSize,
} from '../../../core/backup-restore'
import {
  classifyRestoreOutcome,
  restoreErrorReportLines,
} from '../../../core/restore-outcome'
import {
  promptContainerSelect,
  promptDatabaseName,
  promptDatabaseSelect,
  promptBackupFormat,
  promptBackupFilename,
  promptBackupDirectory,
  promptInstallDependencies,
  promptConfirm,
  escapeablePrompt,
} from '../../ui/prompts'
import { createSpinner } from '../../ui/spinner'
import {
  uiSuccess,
  uiError,
  uiInfo,
  uiWarning,
  connectionBox,
  formatBytes,
} from '../../ui/theme'
import {
  Engine,
  isFileBasedEngine,
  restoreCreatesDatabase,
  WHOLE_INSTANCE_RESTORE_ENGINES,
  type ContainerConfig,
} from '../../../types'
import { pressEnterToContinue } from './shared'
import { defaultBackupFilename } from '../../../core/backup-filename'
import {
  registerTempDump,
  removeTempDump,
  tempDumpPathFor,
} from '../../../core/temp-dump-cleanup'
import { validateConnectionString } from './validators'
import { assertDumpFitsDatabase } from '../../../core/dump-target'
import { replaceDatabase, replaceKeys } from '../../../core/restore-safety'

// Strip surrounding quotes from paths (handles drag-and-drop paths)
function stripQuotes(path: string): string {
  return path.replace(/^['"]|['"]$/g, '').trim()
}

/**
 * Mask the password portion of a connection string for display.
 * Example: postgresql://user:secretpass@host:5432/db → postgresql://user:****@host:5432/db
 * Handles passwords containing '@' characters by using URL parsing.
 */
function maskConnectionStringPassword(connectionString: string): string {
  if (!connectionString) return connectionString
  try {
    // Use URL constructor for robust parsing (handles @ in passwords)
    const url = new URL(connectionString)
    if (url.password) {
      url.password = '****'
      return url.toString()
    }
    return connectionString
  } catch {
    // Fallback for malformed URLs - use greedy regex that captures everything up to last @
    try {
      return connectionString.replace(
        /^([a-z+]+:\/\/[^:]*:)(.+)(@[^@]+)$/i,
        (_, prefix, _password, suffix) => `${prefix}****${suffix}`,
      )
    } catch {
      return connectionString
    }
  }
}

/**
 * Prompt for a connection string with validation and password masking.
 * Shows a hint about pressing Enter to go back and Escape for main menu.
 *
 * @param engine - The database engine for connection string validation
 * @returns The connection string, or null if empty/escaped
 */
async function promptConnectionString(engine: Engine): Promise<string | null> {
  console.log(
    chalk.gray(
      '  Enter connection string, or press Enter to go back (esc - main menu)',
    ),
  )
  const { connectionString } = await escapeablePrompt<{
    connectionString: string
  }>([
    {
      type: 'input',
      name: 'connectionString',
      message: 'Connection string:',
      transformer: (input: string) =>
        maskConnectionStringPassword(input.trim()),
      validate: (input: string) =>
        validateConnectionString(input.trim(), engine),
    },
  ])

  const trimmed = connectionString.trim()
  return trimmed || null
}

/**
 * A SQL dump only adds to what a libSQL database already holds, and libSQL has
 * no way to drop the database first, so the menu's promise to overwrite it
 * would not be kept.
 */
async function refuseLibsqlSqlDump(backupPath: string): Promise<void> {
  console.log()
  console.log(
    uiError(
      'A SQL dump cannot replace a libSQL database, so nothing was changed.',
    ),
  )
  console.log(
    uiInfo(
      `Turn it into a SQLite file first: sqlite3 restored.db < "${backupPath}". Then restore restored.db.`,
    ),
  )
  await pressEnterToContinue()
}

function overwriteQuestion(config: ContainerConfig, database: string): string {
  return WHOLE_INSTANCE_RESTORE_ENGINES.has(config.engine)
    ? `This will replace everything in the container "${config.name}". Continue?`
    : `This will overwrite all data in "${database}". Continue?`
}

/**
 * Shared backup flow for both main menu and container submenu
 * Reduces code duplication between handleBackup and handleBackupForContainer
 *
 * @param containerName - The container to backup
 * @param database - Optional database name (skips database selection if provided)
 */
async function performBackupFlow(
  containerName: string,
  database?: string,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.log(uiError(`Container "${containerName}" not found`))
    return
  }

  const engine = getEngine(config.engine)

  // Check dependencies
  const depsSpinner = createSpinner('Checking required tools...')
  depsSpinner.start()

  let missingDeps = await getMissingDependencies(config.engine)
  if (missingDeps.length > 0) {
    depsSpinner.warn(
      `Missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
    )

    const installed = await promptInstallDependencies(
      missingDeps[0].binary,
      config.engine,
    )

    if (!installed) {
      return
    }

    missingDeps = await getMissingDependencies(config.engine)
    if (missingDeps.length > 0) {
      console.log(
        uiError(
          `Still missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
        ),
      )
      return
    }

    console.log(chalk.green('  ✓ All required tools are now available'))
    console.log()
  } else {
    depsSpinner.succeed('Required tools available')
  }

  // Use provided database or select from available databases
  const databases = config.databases || [config.database]
  let databaseName: string

  if (database) {
    // Use the pre-selected database from the container submenu
    databaseName = database
  } else if (databases.length > 1) {
    databaseName = await promptDatabaseSelect(
      databases,
      'Select database to backup:',
    )
  } else {
    databaseName = databases[0]
  }

  // Show estimated size
  const estimatedSize = await estimateBackupSize(config)
  if (estimatedSize !== null) {
    console.log(
      chalk.gray(`  Estimated database size: ${formatBytes(estimatedSize)}`),
    )
    console.log()
  }

  // Select format
  const format = await promptBackupFormat(config.engine)

  // Select output directory
  const outputDir = await promptBackupDirectory()
  if (!outputDir) return

  // Ensure directory exists
  if (!existsSync(outputDir)) {
    await mkdir(outputDir, { recursive: true })
  }

  // Get filename
  const defaultFilename = defaultBackupFilename({
    containerName,
    engine: config.engine,
    database: databaseName,
    timestamp: generateBackupTimestamp(),
  })
  const filename = await promptBackupFilename(defaultFilename)

  const extension = getBackupExtension(config.engine, format)
  const outputPath = join(outputDir, `${filename}${extension}`)

  const spinnerLabel = getBackupSpinnerLabel(config.engine, format)
  const backupSpinner = createSpinner(
    `Creating ${spinnerLabel} backup of "${databaseName}"...`,
  )
  backupSpinner.start()

  try {
    const result = await engine.backup(config, outputPath, {
      database: databaseName,
      format,
    })

    backupSpinner.succeed('Backup created successfully')

    console.log()
    console.log(uiSuccess('Backup complete'))
    console.log()
    console.log(chalk.gray('  Saved to:'), chalk.cyan(result.path))
    console.log(chalk.gray('  Size:'), chalk.white(formatBytes(result.size)))
    console.log(chalk.gray('  Format:'), chalk.white(result.format))
    console.log()
  } catch (error) {
    const e = error as Error
    backupSpinner.fail('Backup failed')
    console.log()
    console.log(uiError(e.message))
    console.log()
  }
}

export async function handleBackup(): Promise<void> {
  const containers = await containerManager.list()
  const running = containers.filter((c) => c.status === 'running')

  if (running.length === 0) {
    console.log(uiWarning('No running containers. Start a container first.'))
    await pressEnterToContinue()
    return
  }

  const containerName = await promptContainerSelect(
    running,
    'Select container to backup:',
    { includeBack: true },
  )
  if (!containerName) return

  await performBackupFlow(containerName)
  await pressEnterToContinue()
}

/**
 * Handle backup for a specific container (used from container submenu)
 * Skips container selection since we already know which container
 */
export async function handleBackupForContainer(
  containerName: string,
  database?: string,
): Promise<void> {
  await performBackupFlow(containerName, database)
  await pressEnterToContinue()
}

/**
 * Handle restore for a specific container (used from container submenu)
 * Skips container selection since we already know which container
 *
 * @param containerName - The container to restore to
 * @param database - Optional database name (pre-selects target database if provided)
 */
export async function handleRestoreForContainer(
  containerName: string,
  database?: string,
): Promise<void> {
  const config = await containerManager.getConfig(containerName)
  if (!config) {
    console.log(uiError(`Container "${containerName}" not found`))
    await pressEnterToContinue()
    return
  }

  const engine = getEngine(config.engine)

  // Check dependencies
  const depsSpinner = createSpinner('Checking required tools...')
  depsSpinner.start()

  let missingDeps = await getMissingDependencies(config.engine)
  if (missingDeps.length > 0) {
    depsSpinner.warn(
      `Missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
    )

    const installed = await promptInstallDependencies(
      missingDeps[0].binary,
      config.engine,
    )

    if (!installed) {
      return
    }

    missingDeps = await getMissingDependencies(config.engine)
    if (missingDeps.length > 0) {
      console.log(
        uiError(
          `Still missing tools: ${missingDeps.map((d) => d.name).join(', ')}`,
        ),
      )
      return
    }

    console.log(chalk.green('  ✓ All required tools are now available'))
    console.log()
  } else {
    depsSpinner.succeed('Required tools available')
  }

  // Restore source selection (file or connection string)
  // All engines now support dumpFromConnectionString
  const restoreChoices: Array<
    { name: string; value: string } | inquirer.Separator
  > = [
    {
      name: `${chalk.magenta('☰')} Dump file (drag and drop or enter path)`,
      value: 'file',
    },
    {
      name: `${chalk.cyan('↗')} Connection string ${chalk.gray('(pull from remote database)')}`,
      value: 'connection',
    },
  ]

  restoreChoices.push(new inquirer.Separator(), {
    name: `${chalk.blue('←')} Back`,
    value: '__back__',
  })

  const { restoreSource } = await escapeablePrompt<{
    restoreSource: 'file' | 'connection' | '__back__'
  }>([
    {
      type: 'list',
      name: 'restoreSource',
      message: 'Restore from:',
      choices: restoreChoices,
    },
  ])

  if (restoreSource === '__back__') {
    return
  }

  let backupPath = ''
  let isTempFile = false
  let fromUrl: string | undefined

  if (restoreSource === 'connection') {
    const connectionString = await promptConnectionString(config.engine)
    if (!connectionString) {
      return
    }

    const dumpExtension = getBackupExtension(
      config.engine,
      getDefaultFormat(config.engine),
    )
    const tempDumpPath = tempDumpPathFor(dumpExtension)
    // Ctrl-C during a long remote dump skips every cleanup path below.
    registerTempDump(tempDumpPath)

    const dumpSpinner = createSpinner('Creating dump from remote database...')
    dumpSpinner.start()

    try {
      const dumpResult = await engine.dumpFromConnectionString(
        connectionString,
        tempDumpPath,
        // Prefer a client tool matching this container's version when the
        // engine keeps several installed.
        { targetVersion: config.version },
      )
      dumpSpinner.succeed('Dump created from remote database')
      if (dumpResult.warnings?.length) {
        for (const warning of dumpResult.warnings) {
          console.log(chalk.yellow(`  ${warning}`))
        }
      }
      backupPath = tempDumpPath
      isTempFile = true
      fromUrl = connectionString
    } catch (error) {
      const e = error as Error
      dumpSpinner.fail('Failed to create dump')
      console.log(uiError(e.message))
      await pressEnterToContinue()
      return
    }
  } else {
    // Handle file restore
    console.log(
      chalk.gray(
        '  Drag & drop, enter path (abs or rel), or press Enter to go back (esc - main menu)',
      ),
    )
    const { backupPath: rawBackupPath } = await escapeablePrompt<{
      backupPath: string
    }>([
      {
        type: 'input',
        name: 'backupPath',
        message: 'Backup file path:',
        validate: (input: string) => {
          if (!input) return true
          const cleanPath = stripQuotes(input)
          if (!existsSync(cleanPath)) return 'File not found'
          return true
        },
      },
    ])

    if (!rawBackupPath.trim()) {
      return
    }

    backupPath = stripQuotes(rawBackupPath)
  }

  // Check backup file size and warn if large
  const sizeCheck = checkBackupSize(backupPath)
  if (sizeCheck.level === 'very_large') {
    console.log()
    console.log(
      chalk.yellow(`  ⚠ Large backup file: ${formatBytes(sizeCheck.size)}`),
    )
    console.log(chalk.gray('  This restore may take a while.'))
    console.log()
    const confirmed = await promptConfirm('Continue with restore?', true)
    if (!confirmed) {
      if (isTempFile) {
        removeTempDump(backupPath)
      }
      return
    }
  } else if (sizeCheck.level === 'large') {
    console.log(
      chalk.gray(`  Backup file size: ${formatBytes(sizeCheck.size)}`),
    )
  }

  // Detect backup format
  const format = await engine.detectBackupFormat(backupPath)
  console.log(chalk.gray(`  Detected format: ${format.description}`))
  console.log()

  // Get existing databases in this container
  const existingDatabases = config.databases || [config.database]

  // They use numbered databases 0-15, so "create new" doesn't apply
  const isRedis =
    config.engine === Engine.Redis || config.engine === Engine.Valkey
  // One database per instance: nothing to choose, drop or create
  const isSingleDatabase =
    isRedis ||
    config.engine === 'libsql' ||
    WHOLE_INSTANCE_RESTORE_ENGINES.has(config.engine)

  const engineName = config.engine
  /** Refuse, before anything changes, a file that cannot or must not be used. */
  async function checkRestoreFile(target: string): Promise<boolean> {
    try {
      engine.assertCompatibleBackup(format)
      if (!isTempFile) {
        await assertDumpFitsDatabase(backupPath, {
          database: target,
          engine: engineName,
          format: format.format,
        })
      }
      return true
    } catch (error) {
      console.log(uiError((error as Error).message))
      if (isTempFile) removeTempDump(backupPath)
      await pressEnterToContinue()
      return false
    }
  }

  // Restore mode selection
  type RestoreMode = 'new' | 'replace' | '__back__'
  let restoreMode: RestoreMode

  if (isSingleDatabase) {
    // Always restore over the existing database
    restoreMode = 'replace'
  } else {
    const result = await escapeablePrompt<{ restoreMode: RestoreMode }>([
      {
        type: 'list',
        name: 'restoreMode',
        message: 'How would you like to restore?',
        choices: [
          {
            name: `${chalk.green('➕')} Create new database ${chalk.gray('(keeps existing databases intact)')}`,
            value: 'new',
          },
          {
            name: `${chalk.yellow('↻')} Replace existing database ${chalk.gray('(overwrites data)')}`,
            value: 'replace',
            disabled:
              existingDatabases.length === 0 ? 'No existing databases' : false,
          },
          new inquirer.Separator(),
          {
            name: `${chalk.blue('←')} Back`,
            value: '__back__',
          },
        ],
      },
    ])
    restoreMode = result.restoreMode
  }

  if (restoreMode === '__back__') {
    if (isTempFile) {
      removeTempDump(backupPath)
    }
    return
  }

  let databaseName: string

  if (restoreMode === 'new') {
    // Show existing databases for context
    if (existingDatabases.length > 0) {
      console.log()
      console.log(chalk.gray('  Existing databases in this container:'))
      for (const db of existingDatabases) {
        console.log(chalk.gray(`    • ${db}`))
      }
      console.log()
    }

    // Prompt for new database name
    const result = await promptDatabaseName(containerName, config.engine, {
      existingDatabases,
    })
    if (!result) {
      if (isTempFile) {
        removeTempDump(backupPath)
      }
      return
    }
    databaseName = result
    if (!(await checkRestoreFile(databaseName))) return

    // Create the new database
    const createDbSpinner = createSpinner(
      `Creating database "${databaseName}"...`,
    )
    createDbSpinner.start()
    try {
      if (!restoreCreatesDatabase(config.engine)) {
        await engine.createDatabase(config, databaseName)
      }
      createDbSpinner.succeed(`Database "${databaseName}" created`)

      // Update container config with new database
      const updatedDbs = [...existingDatabases, databaseName]
      await containerManager.updateConfig(containerName, {
        databases: updatedDbs,
      })
    } catch (error) {
      const e = error as Error
      createDbSpinner.fail('Failed to create database')
      console.log(uiError(e.message))
      if (isTempFile) {
        removeTempDump(backupPath)
      }
      await pressEnterToContinue()
      return
    }
  } else {
    // Replace existing database - use pre-selected or auto-select if only one
    if (database) {
      // Use the pre-selected database from the container submenu
      databaseName = database
      console.log(chalk.gray(`  Target database: ${databaseName}`))
    } else if (existingDatabases.length === 1) {
      databaseName = existingDatabases[0]
      console.log(chalk.gray(`  Using database: ${databaseName}`))
    } else {
      const { database: selectedDb } = await escapeablePrompt<{
        database: string
      }>([
        {
          type: 'list',
          name: 'database',
          message: 'Select database to replace:',
          choices: existingDatabases.map((db) => ({ name: db, value: db })),
        },
      ])
      databaseName = selectedDb
    }
    if (!(await checkRestoreFile(databaseName))) return
  }

  if (config.engine === 'libsql' && format.format !== 'binary') {
    await refuseLibsqlSqlDump(backupPath)
    return
  }
  // A running server writes its old data over the snapshot when it stops.
  if (
    isRedis &&
    format.format === 'rdb' &&
    (await processManager.isRunning(containerName, { engine: config.engine }))
  ) {
    console.log(
      uiError(
        `"${containerName}" must be stopped to restore an RDB snapshot. Run: spindb stop ${containerName}, then: spindb restore ${containerName} "${backupPath}"`,
      ),
    )
    await pressEnterToContinue()
    return
  }
  if (restoreMode === 'replace' && !(isRedis && format.format === 'text')) {
    const confirmed = await promptConfirm(
      overwriteQuestion(config, databaseName),
      false,
    )
    if (!confirmed) {
      if (isTempFile) {
        removeTempDump(backupPath)
      }
      return
    }
  }

  // For Redis .redis text files, ask about merge vs replace behavior
  let flushBeforeRestore = false
  if (isRedis && format.format === 'text') {
    const { restoreBehavior } = await escapeablePrompt<{
      restoreBehavior: 'replace' | 'merge'
    }>([
      {
        type: 'list',
        name: 'restoreBehavior',
        message: 'How should existing data be handled?',
        choices: [
          {
            name: `${chalk.yellow('↻')} Replace all ${chalk.gray('(FLUSHDB - clear database first)')}`,
            value: 'replace',
          },
          {
            name: `${chalk.green('➕')} Merge ${chalk.gray('(add/update keys, keep others)')}`,
            value: 'merge',
          },
        ],
      },
    ])
    flushBeforeRestore = restoreBehavior === 'replace'
  }

  // Perform restore
  const restoreSpinner = createSpinner(
    `Restoring to "${databaseName}" in ${containerName}...`,
  )
  restoreSpinner.start()

  try {
    const { result, previousDataPath } =
      restoreMode === 'replace' && !isSingleDatabase
        ? await replaceDatabase(
            {
              engine,
              config,
              // A file's own path is too long for the name of a folder.
              database: isFileBasedEngine(config.engine)
                ? containerName
                : databaseName,
            },
            backupPath,
          )
        : flushBeforeRestore
          ? await replaceKeys(
              { engine, config, database: databaseName },
              backupPath,
            )
          : {
              result: await engine.restore(config, backupPath, {
                database: databaseName,
                createDatabase: false,
              }),
              previousDataPath: undefined,
            }
    const outcome = classifyRestoreOutcome(result)
    const warnings =
      fromUrl && !outcome.failed
        ? await engine.copyRemoteStoredCode(config, {
            fromUrl,
            database: databaseName,
          })
        : []
    if (previousDataPath) {
      console.log()
      console.log(chalk.gray(`  Previous data kept at: ${previousDataPath}`))
    }

    if (!outcome.failed && !outcome.hadObjectErrors) {
      restoreSpinner.succeed('Restore completed successfully')

      const connectionString = engine.getConnectionString(config, databaseName)
      console.log()
      console.log(uiSuccess(`Database "${databaseName}" restored`))
      if (result.previousDataPath) {
        for (const line of previousDataLines(
          config.name,
          result.previousDataPath,
        )) {
          console.log(chalk.gray(`  ${line}`))
        }
      }
      console.log(chalk.gray('  Connection string:'))
      console.log(chalk.cyan(`  ${connectionString}`))

      const copied = await platformService.copyToClipboard(connectionString)
      if (copied) {
        console.log(chalk.gray('  ✓ Connection string copied to clipboard'))
      }
      console.log()
    } else {
      restoreSpinner.warn(outcome.summary)
      const reportLines = outcome.hadObjectErrors
        ? restoreErrorReportLines(outcome.diagnostics, 10)
        : (result.stderr || '').split('\n').filter((l) => l.trim())
      if (reportLines.length > 0) {
        console.log()
        console.log(
          chalk.yellow(
            outcome.hadObjectErrors
              ? '  Objects that failed to restore:'
              : '  Warnings/Errors:',
          ),
        )
        for (const line of reportLines.slice(0, 10)) {
          console.log(chalk.gray(`  ${line}`))
        }
        if (reportLines.length > 10) {
          console.log(
            chalk.gray(`  ... and ${reportLines.length - 10} more lines`),
          )
        }
      }
    }
    for (const warning of warnings) console.log(chalk.yellow(`  ${warning}`))
  } catch (error) {
    const e = error as Error
    restoreSpinner.fail('Restore failed')
    console.log()
    console.log(uiError(e.message))
    console.log()
  }
  if (isTempFile) removeTempDump(backupPath)

  await pressEnterToContinue()
}

export async function handleClone(): Promise<void> {
  const containers = await containerManager.list()
  const stopped = containers.filter((c) => c.status !== 'running')

  if (containers.length === 0) {
    console.log(uiWarning('No containers found'))
    return
  }

  if (stopped.length === 0) {
    console.log(
      uiWarning(
        'All containers are running. Stop a container first to clone it.',
      ),
    )
    return
  }

  const sourceName = await promptContainerSelect(
    stopped,
    'Select container to clone:',
    { includeBack: true },
  )
  if (!sourceName) return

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
  } catch (error) {
    const e = error as Error
    spinner.fail(`Failed to clone "${sourceName}"`)
    console.log(uiError(e.message))
  }
}
