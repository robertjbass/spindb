import { Command } from 'commander'
import chalk from 'chalk'
import { containerManager } from '../../core/container-manager'
import { branchManager } from '../../core/branch-manager'
import { processManager } from '../../core/process-manager'
import { spawn } from 'child_process'
import { createInterface } from 'readline'
import { getEngine } from '../../engines'
import {
  COPY_LOCK_DEFAULT_SECONDS,
  COPY_LOCK_ERROR_CODES,
  COPY_LOCK_MAX_SECONDS,
} from '../../engines/mariadb/copy-lock'
import {
  ALL_ENGINES,
  type ContainerConfig,
  type Engine,
  isFileBasedEngine,
  isRemoteContainer,
} from '../../types'
import { renderBranchTree } from '../ui/branch-tree'
import {
  promptContainerSelect,
  promptContainerName,
  promptConfirm,
} from '../ui/prompts'
import { createSpinner } from '../ui/spinner'
import {
  connectionBox,
  header,
  keyValue,
  uiWarning,
  uiSuccess,
} from '../ui/theme'
import { exitWithError, SpinDBError } from '../../core/error-handler'
import {
  initRepo,
  sync as gitSync,
  prune as gitPrune,
  status as gitStatus,
  installHooks,
  uninstallHooks,
  findRepoRoot,
  getCurrentBranch,
  buildRepoConfig,
  containerNameForBranch,
  type RepoBranchConfig,
} from '../../core/git-branch-sync'

export const branchCommand = new Command('branch').description(
  'Branch a database — an instant copy-on-write fork (Neon/Vercel-style)',
)

// ---- branch create (default) ----
branchCommand
  .command('create [source] [name]', { isDefault: true })
  .description(
    'Create a branch of a container (auto stop/snapshot/restart of a running source)',
  )
  .option('-j, --json', 'Output result as JSON')
  .option('--no-start', "Don't start the branch after creating it")
  .option('-p, --port <port>', 'Run the branch on a specific port')
  .option(
    '--path <path>',
    'File-based engines (SQLite/DuckDB) only: write the branch file to this path instead of the default container dir',
  )
  .option(
    '--offline',
    'Stop, copy and restart a running source even when the engine can branch it live',
  )
  .option(
    '--data-copy <folder>',
    'MariaDB only: use this point-in-time copy of the data folder, taken during "branch hold", instead of copying. The folder is moved',
  )
  .action(
    async (
      source: string | undefined,
      name: string | undefined,
      options: {
        json?: boolean
        start?: boolean
        port?: string
        path?: string
        offline?: boolean
        dataCopy?: string
      },
    ) => {
      try {
        let sourceName = source
        if (!sourceName) {
          if (options.json) {
            return exitWithError({
              message: 'Source container name is required',
              json: true,
            })
          }
          const containers = await containerManager.list()
          if (containers.length === 0) {
            console.log(
              uiWarning('No containers found. Create one with: spindb create'),
            )
            return
          }
          // Branching can stop+restart a running source, so all local
          // containers are eligible (remote/linked are not).
          const branchable = containers.filter((c) => !isRemoteContainer(c))
          const selected = await promptContainerSelect(
            branchable,
            'Select container to branch:',
          )
          if (!selected) return
          sourceName = selected
        }

        const sourceConfig = await containerManager.getConfig(sourceName)
        if (!sourceConfig) {
          return exitWithError({
            message: `Container "${sourceName}" not found`,
            json: options.json,
          })
        }
        if (isRemoteContainer(sourceConfig)) {
          return exitWithError({
            message:
              'Cannot branch a linked remote container. Use "spindb backup" to export data, then "spindb restore" to import it locally.',
            json: options.json,
          })
        }

        let branchName = name
        if (!branchName) {
          if (options.json) {
            return exitWithError({
              message: 'Branch name is required',
              json: true,
            })
          }
          const picked = await promptContainerName(`${sourceName}-branch`)
          if (!picked) return
          branchName = picked
        }

        let port: number | undefined
        if (options.port !== undefined) {
          port = parseInt(options.port, 10)
          if (Number.isNaN(port) || port <= 0) {
            return exitWithError({
              message: `Invalid port: ${options.port}`,
              json: options.json,
            })
          }
        }

        const spinner = options.json
          ? null
          : createSpinner(`Branching ${sourceName} → ${branchName}...`)
        spinner?.start()

        const result = await branchManager.createBranch({
          source: sourceName,
          name: branchName,
          start: options.start !== false,
          port,
          ...(options.path ? { path: options.path } : {}),
          offline: options.offline === true,
          dataCopy: options.dataCopy,
        })

        const methodNote = result.method === 'reflink' ? ' (copy-on-write)' : ''
        spinner?.succeed(
          `Created branch "${branchName}" from "${sourceName}"${methodNote}`,
        )

        if (options.json) {
          console.log(
            JSON.stringify({
              success: true,
              source: sourceName,
              name: branchName,
              engine: result.config.engine,
              port: result.config.port,
              started: result.started,
              method: result.method,
              online: result.online,
              branchParent: result.config.branchParent,
              connectionString: result.connectionString,
              ...(result.warning ? { warning: result.warning } : {}),
            }),
          )
        } else {
          if (result.warning) console.log(uiWarning(result.warning))
          console.log()
          console.log(
            connectionBox(
              branchName,
              result.connectionString,
              result.config.port,
            ),
          )
          console.log()
          if (!result.started) {
            console.log(chalk.gray('  Start the branch:'))
            console.log(chalk.cyan(`  spindb start ${branchName}`))
            console.log()
          }
        }
      } catch (error) {
        return exitWithError({
          message: (error as Error).message,
          json: options.json,
          errorCode: error instanceof SpinDBError ? error.code : undefined,
        })
      }
    },
  )

// ---- branch list ----
branchCommand
  .command('list')
  .description('Show the branch lineage tree')
  .option('-j, --json', 'Output as JSON')
  .action(async (options: { json?: boolean }) => {
    try {
      const tree = await branchManager.getBranchTree()
      if (options.json) {
        console.log(JSON.stringify(tree, null, 2))
        return
      }
      if (tree.length === 0) {
        console.log(
          uiWarning('No containers found. Create one with: spindb create'),
        )
        return
      }
      console.log()
      console.log(header('Branch tree'))
      renderBranchTree(tree)
      console.log()
    } catch (error) {
      return exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

// ---- branch delete ----
branchCommand
  .command('delete <name>')
  .description(
    'Delete a branch (use --cascade to also delete its child branches)',
  )
  .option('--cascade', 'Also delete all child branches')
  .option('-f, --force', 'Skip confirmation prompt')
  .option('-j, --json', 'Output result as JSON')
  .action(
    async (
      name: string,
      options: { cascade?: boolean; force?: boolean; json?: boolean },
    ) => {
      try {
        const config = await containerManager.getConfig(name)
        if (!config) {
          return exitWithError({
            message: `Container "${name}" not found`,
            json: options.json,
          })
        }

        if (!options.json && !options.force) {
          const children = await branchManager.childrenOf(name)
          const message =
            children.length > 0 && options.cascade
              ? `Delete branch "${name}" and its ${children.length} child branch(es)?`
              : `Delete branch "${name}"?`
          const confirmed = await promptConfirm(message, false)
          if (!confirmed) {
            console.log(chalk.gray('Cancelled'))
            return
          }
        }

        const spinner = options.json
          ? null
          : createSpinner(`Deleting ${name}...`)
        spinner?.start()
        const result = await branchManager.deleteBranch(name, {
          cascade: options.cascade,
        })
        spinner?.succeed(
          result.deleted.length === 1
            ? `Deleted "${name}"`
            : `Deleted ${result.deleted.length} branches`,
        )

        if (options.json) {
          console.log(
            JSON.stringify({ success: true, deleted: result.deleted }),
          )
        }
      } catch (error) {
        return exitWithError({
          message: (error as Error).message,
          json: options.json,
          errorCode: error instanceof SpinDBError ? error.code : undefined,
        })
      }
    },
  )

/**
 * Asks, after a reset, whether the parent ran before it and does not now. Seen
 * from outside, so it holds however the reset ended.
 */
async function watchParent(
  branch: ContainerConfig,
): Promise<() => Promise<{ parentStopped?: true }>> {
  const { engine, branchParent } = branch
  const isUp = async () =>
    branchParent !== undefined &&
    !isFileBasedEngine(engine) &&
    (await processManager.isRunning(branchParent, { engine }))
  const wasUp = await isUp()
  return async () => (wasUp && !(await isUp()) ? { parentStopped: true } : {})
}

// ---- branch reset ----
branchCommand
  .command('reset <name>')
  .description(
    "Discard a branch's changes and re-fork from its parent's current state",
  )
  .option('-f, --force', 'Skip confirmation prompt')
  .option('-j, --json', 'Output result as JSON')
  .option(
    '--offline',
    'Stop, copy and restart a running source even when the engine can branch it live',
  )
  .option(
    '--data-copy <folder>',
    'MariaDB only: use this point-in-time copy of the data folder, taken during "branch hold", instead of copying. The folder is moved',
  )
  .action(
    async (
      name: string,
      options: {
        force?: boolean
        json?: boolean
        offline?: boolean
        dataCopy?: string
      },
    ) => {
      let parentDown = async (): Promise<{ parentStopped?: true }> => ({})
      try {
        const config = await containerManager.getConfig(name)
        if (!config) {
          return exitWithError({
            message: `Container "${name}" not found`,
            json: options.json,
          })
        }
        if (!config.branchParent) {
          return exitWithError({
            message: `"${name}" is not a branch (no parent to reset from).`,
            json: options.json,
          })
        }

        if (!options.json && !options.force) {
          const confirmed = await promptConfirm(
            `Reset branch "${name}" to match "${config.branchParent}"? This discards all changes in the branch.`,
            false,
          )
          if (!confirmed) {
            console.log(chalk.gray('Cancelled'))
            return
          }
        }

        const spinner = options.json
          ? null
          : createSpinner(`Resetting ${name}...`)
        spinner?.start()
        parentDown = await watchParent(config)
        const result = await branchManager.resetBranch(name, {
          offline: options.offline === true,
          dataCopy: options.dataCopy,
        })
        spinner?.succeed(`Reset "${name}" to "${config.branchParent}"`)

        if (options.json) {
          console.log(
            JSON.stringify({
              success: true,
              name,
              branchParent: result.config.branchParent,
              method: result.method,
              started: result.started,
              online: result.online,
              connectionString: result.connectionString,
              ...(result.warning ? { warning: result.warning } : {}),
              ...(await parentDown()),
            }),
          )
        } else if (result.warning) {
          console.log(uiWarning(result.warning))
        }
      } catch (error) {
        return exitWithError({
          message: (error as Error).message,
          json: options.json,
          errorCode: error instanceof SpinDBError ? error.code : undefined,
          details: await parentDown(),
        })
      }
    },
  )

// ---- branch hold ----
branchCommand
  .command('hold <source>')
  .description(
    'Hold a running MariaDB still while you take a filesystem snapshot for --data-copy',
  )
  .option(
    '--max-seconds <seconds>',
    `Longest time writes may wait (1-${COPY_LOCK_MAX_SECONDS})`,
    String(COPY_LOCK_DEFAULT_SECONDS),
  )
  .option('-j, --json', 'Output each step as one line of JSON')
  .action(
    async (source: string, options: { maxSeconds: string; json?: boolean }) => {
      try {
        const maxSeconds = Number(options.maxSeconds)
        if (
          !Number.isInteger(maxSeconds) ||
          maxSeconds < 1 ||
          maxSeconds > COPY_LOCK_MAX_SECONDS
        ) {
          throw new Error(
            `--max-seconds must be a whole number from 1 to ${COPY_LOCK_MAX_SECONDS}.`,
          )
        }
        const config = await containerManager.getConfig(source)
        if (!config || isRemoteContainer(config)) {
          throw new Error(`Local container "${source}" not found`)
        }
        const engine = getEngine(config.engine)
        if (!engine.supportsDataCopy) {
          throw new Error(
            `"branch hold" is not supported for ${config.engine}.`,
          )
        }
        await engine.assertFileCopyable(config)
        // Listen first: the caller may finish, or die, at any moment.
        const done = new Promise<boolean>((resolve) => {
          const input = createInterface({ input: process.stdin })
          input.once('line', (line) => resolve(line.trim() === 'done'))
          input.once('close', () => resolve(false))
          process.stdin.once('error', () => resolve(false))
        })
        const lock = await engine.holdForCopy(config, { maxSeconds })
        console.log(
          options.json
            ? JSON.stringify({
                held: true,
                waitedMs: lock.waitedMs,
                maxSeconds,
              })
            : uiWarning(
                `Writes to "${source}" now wait, for at most ${maxSeconds} s. Take the snapshot, then type "done" and press Enter.`,
              ),
        )
        const confirmed = await Promise.race([
          done,
          lock.expired.then(() => null),
        ])
        const { heldMs } = await lock.release()
        // Without its time limit the lock counts as lost, even if it was there.
        if (confirmed === null) {
          throw new SpinDBError(
            COPY_LOCK_ERROR_CODES.lost,
            'The lock ended before "done". Discard the snapshot',
          )
        }
        if (!confirmed) {
          throw new SpinDBError(
            COPY_LOCK_ERROR_CODES.canceled,
            'The hold ended without "done". Writes go on again; discard the snapshot',
          )
        }
        console.log(
          options.json
            ? JSON.stringify({ released: true, heldMs })
            : uiSuccess(`Released after ${heldMs} ms. The snapshot is good.`),
        )
        process.stdin.destroy()
      } catch (error) {
        return exitWithError({
          message: (error as Error).message,
          json: options.json,
          errorCode: error instanceof SpinDBError ? error.code : undefined,
        })
      }
    },
  )

// ---- branch rename ----
branchCommand
  .command('rename <oldName> <newName>')
  .description('Rename a branch (repoints its children to the new name)')
  .option('-j, --json', 'Output result as JSON')
  .action(
    async (oldName: string, newName: string, options: { json?: boolean }) => {
      try {
        const spinner = options.json
          ? null
          : createSpinner(`Renaming ${oldName} → ${newName}...`)
        spinner?.start()
        const config = await branchManager.renameBranch(oldName, newName)
        spinner?.succeed(`Renamed "${oldName}" to "${newName}"`)
        if (options.json) {
          console.log(
            JSON.stringify({
              success: true,
              oldName,
              newName,
              engine: config.engine,
            }),
          )
        }
      } catch (error) {
        return exitWithError({
          message: (error as Error).message,
          json: options.json,
          errorCode: error instanceof SpinDBError ? error.code : undefined,
        })
      }
    },
  )

// ---- branch info ----
branchCommand
  .command('info <name>')
  .description("Show a branch's lineage (parent and children)")
  .option('-j, --json', 'Output as JSON')
  .action(async (name: string, options: { json?: boolean }) => {
    try {
      const info = await branchManager.getBranchInfo(name)
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              name: info.config.name,
              engine: info.config.engine,
              port: info.config.port,
              status: info.config.status,
              branchParent: info.parent,
              branchedAt: info.config.branchedAt,
              gitBranch: info.config.gitBranch,
              children: info.children,
            },
            null,
            2,
          ),
        )
        return
      }
      console.log()
      console.log(header(`Branch: ${name}`))
      console.log(keyValue('Engine', info.config.engine))
      if (info.parent) console.log(keyValue('Branched from', info.parent))
      if (info.config.branchedAt) {
        console.log(keyValue('Branched at', info.config.branchedAt))
      }
      if (info.config.gitBranch) {
        console.log(keyValue('Git branch', info.config.gitBranch))
      }
      console.log(
        keyValue(
          'Children',
          info.children.length > 0 ? info.children.join(', ') : '(none)',
        ),
      )
      console.log()
    } catch (error) {
      return exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

/**
 * Render the branch forest as an indented tree. Roots have no glyph; children
 * are drawn with ├─ / └─ connectors.
 */
// ---- git-driven branching ----

type InitOptions = {
  base?: string
  mode?: string
  stagingBranch?: string
  productionBranch?: string
  forkFrom?: string
  onSwitch?: string
  resetStagingOnNewFeature?: boolean
  engine?: string
  dbVersion?: string
  port?: string
  database?: string
  hooks?: boolean
  json?: boolean
}

/**
 * Create the base container by running this same spindb's `create --json` in
 * a child process. Reusing the full create flow (binary download, deps,
 * port selection) without its process.exit and stdout writes leaking into
 * `branch init --json`.
 */
async function createBaseContainer(
  name: string,
  options: InitOptions,
): Promise<void> {
  const args = [
    ...process.execArgv,
    process.argv[1],
    'create',
    name,
    '--engine',
    options.engine!,
    '--no-start',
    '--json',
  ]
  if (options.dbVersion) args.push('--db-version', options.dbVersion)
  if (options.port) args.push('--port', options.port, '--strict-port')
  if (options.database) args.push('--database', options.database)

  const { stdout, code } = await new Promise<{ stdout: string; code: number }>(
    (resolvePromise, reject) => {
      const child = spawn(process.execPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString()
      })
      child.stderr.on('data', (chunk: Buffer) => {
        out += chunk.toString()
      })
      child.on('error', reject)
      child.on('close', (exitCode) =>
        resolvePromise({ stdout: out, code: exitCode ?? 1 }),
      )
    },
  )
  if (code !== 0) {
    let message = stdout.trim()
    const jsonLine = stdout
      .split('\n')
      .reverse()
      .find((line) => line.trim().startsWith('{'))
    if (jsonLine) {
      try {
        message = (JSON.parse(jsonLine) as { error?: string }).error ?? message
      } catch {
        // keep the raw output
      }
    }
    throw new Error(
      `Could not create base container "${name}": ${message || `spindb create exited with code ${code}`}`,
    )
  }
}

branchCommand
  .command('init [base]')
  .description(
    'Set up git-driven branching for this repo (writes .spindb/branch.json + installs a post-checkout hook)',
  )
  .option('--base <name>', 'Base database container (same as [base])')
  .option(
    '--mode <mode>',
    'local (default): the base is your local staging DB and every branch forks from it; mirror: production branch -> base, staging branch -> its own DB',
  )
  .option(
    '--staging-branch <branch>',
    'Git branch for staging (Local Mode default: the current branch; required in Mirror Mode)',
  )
  .option(
    '--production-branch <branch>',
    'Git branch for production (Local Mode: optional, reuses the staging DB; required in Mirror Mode)',
  )
  .option(
    '--fork-from <branch>',
    'Mirror Mode: git branch whose DB new feature DBs fork from (default: the staging branch)',
  )
  .option(
    '--on-switch <policy>',
    'What happens to the DB you leave on checkout: stop (default) or delete (feature DBs only)',
  )
  .option(
    '--reset-staging-on-new-feature',
    'Mirror Mode: re-fork staging from production before each new feature DB (wipes staging data)',
  )
  .option(
    '-e, --engine <engine>',
    'Create the base container with this engine in the same step',
  )
  .option('--db-version <version>', 'With --engine: database version')
  .option('-p, --port <port>', 'With --engine: port (becomes the stable port)')
  .option('-d, --database <database>', 'With --engine: database name')
  .option('--no-hooks', 'Write the config without installing the git hook')
  .option('-j, --json', 'Output result as JSON')
  .addHelpText(
    'after',
    `
Modes:
  local   (default) The base container is your local staging database and the
          primary. The staging branch and the production branch (if given)
          both use it, so checking out production locally reuses the staging
          DB. Every other branch forks from it.
  mirror  Copies a production flow: the production branch uses the base, the
          staging branch gets its own DB forked from it, and feature branches
          fork from --fork-from (default: staging).

Commit .spindb/branch.json; teammates run "spindb branch hooks install" after cloning.

Examples:
  spindb branch init myapp
  spindb branch init myapp --engine postgresql --port 5432 --json
  spindb branch init myapp --mode mirror --production-branch main --staging-branch dev
`,
  )
  .action(async (base: string | undefined, options: InitOptions) => {
    try {
      if (base && options.base && base !== options.base) {
        return exitWithError({
          message: `Two different base names given ("${base}" and --base "${options.base}"). Pass one.`,
          json: options.json,
        })
      }
      let baseContainer = base ?? options.base
      const createOnly = ['dbVersion', 'port', 'database'] as const
      if (!options.engine && createOnly.some((k) => options[k])) {
        return exitWithError({
          message:
            '--db-version, --port and --database only apply when creating the base with --engine.',
          json: options.json,
        })
      }

      if (!baseContainer) {
        if (options.json || options.engine || !process.stdin.isTTY) {
          return exitWithError({
            message:
              'Base database name is required. Pass an existing container (spindb branch init <name>) or create one with spindb branch init <name> --engine <engine>.',
            json: options.json,
          })
        }
        const containers = await containerManager.list()
        const eligible = containers.filter(
          (c) => !isRemoteContainer(c) && c.status !== 'linked' && c.port > 0,
        )
        if (eligible.length === 0) {
          console.log(
            uiWarning(
              'No server-based containers found. Create one with: spindb branch init <name> --engine <engine>',
            ),
          )
          return
        }
        const selected = await promptContainerSelect(
          eligible,
          'Select the base container for this repo:',
        )
        if (!selected) return
        baseContainer = selected
      }

      const modeOptions = {
        mode: options.mode,
        stagingBranch: options.stagingBranch,
        productionBranch: options.productionBranch,
        forkFrom: options.forkFrom,
        onSwitch: options.onSwitch,
        resetStagingOnNewFeature: options.resetStagingOnNewFeature,
      }

      const repoRoot = await findRepoRoot()
      if (!repoRoot) {
        return exitWithError({
          message: 'Not a git repository. Run "spindb branch init" inside one.',
          json: options.json,
        })
      }
      // Validate the mode flags before any lookup or download.
      buildRepoConfig({
        baseContainer,
        engine: (options.engine ?? 'postgresql') as Engine,
        stablePort: 1,
        currentBranch: await getCurrentBranch(repoRoot),
        modeOptions,
      })

      let createdBase = false
      if (options.engine) {
        if (!(ALL_ENGINES as readonly string[]).includes(options.engine)) {
          return exitWithError({
            message: `Unknown engine "${options.engine}". Use one of: ${ALL_ENGINES.join(', ')}`,
            json: options.json,
          })
        }
        if (isFileBasedEngine(options.engine as Engine)) {
          return exitWithError({
            message:
              'Git branching uses a stable port and is not applicable to file-based engines (SQLite/DuckDB).',
            json: options.json,
          })
        }
        if (await containerManager.getConfig(baseContainer)) {
          return exitWithError({
            message: `Container "${baseContainer}" already exists. Drop --engine to use it as the base, or pick a new name.`,
            json: options.json,
          })
        }
        const spinner = options.json
          ? null
          : createSpinner(
              `Creating ${options.engine} container "${baseContainer}"...`,
            )
        spinner?.start()
        try {
          await createBaseContainer(baseContainer, options)
        } catch (error) {
          spinner?.fail()
          throw error
        }
        spinner?.succeed(`Created base container "${baseContainer}"`)
        createdBase = true
      }

      const { config } = await initRepo({
        baseContainer,
        modeOptions,
        hooks: options.hooks,
      })
      const hooksOn = options.hooks !== false
      if (options.json) {
        console.log(
          JSON.stringify({
            success: true,
            repoRoot,
            ...config,
            createdBase,
            hooksInstalled: hooksOn,
          }),
        )
      } else {
        console.log(uiSuccess('Git branching enabled for this repo'))
        console.log(chalk.gray('  Mode:           ') + chalk.cyan(config.mode))
        console.log(
          chalk.gray('  Base container: ') + chalk.cyan(config.baseContainer),
        )
        console.log(
          chalk.gray('  Stable port:    ') +
            chalk.green(String(config.stablePort)) +
            chalk.gray('  (your DATABASE_URL never changes)'),
        )
        for (const line of describeBranchRoles(config)) {
          console.log(chalk.gray('  ') + line)
        }
        console.log(
          chalk.gray('  On switch:      ') + chalk.cyan(config.onSwitch),
        )
        console.log()
        console.log(
          chalk.gray(
            '  Switch git branches and the matching database follows automatically.',
          ),
        )
        if (!hooksOn) {
          console.log(
            chalk.gray('  Hook not installed; run ') +
              chalk.cyan('spindb branch hooks install') +
              chalk.gray(' when ready.'),
          )
        }
        console.log(
          chalk.gray('  Commit .spindb/branch.json; teammates run ') +
            chalk.cyan('spindb branch hooks install') +
            chalk.gray(' after cloning.'),
        )
      }
    } catch (error) {
      return exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

/** Human lines describing which git branch uses which database. */
function describeBranchRoles(config: RepoBranchConfig): string[] {
  const lines: string[] = []
  const name = (b: string) => containerNameForBranch(config, b)
  if (config.productionBranch) {
    lines.push(
      chalk.gray('Production:     ') +
        chalk.cyan(config.productionBranch) +
        chalk.gray(' -> ') +
        name(config.productionBranch),
    )
  }
  lines.push(
    chalk.gray('Staging:        ') +
      chalk.cyan(config.stagingBranch) +
      chalk.gray(' -> ') +
      name(config.stagingBranch),
  )
  lines.push(
    chalk.gray('Other branches: ') +
      chalk.gray('fork from ') +
      name(config.forkFrom),
  )
  return lines
}

branchCommand
  .command('sync')
  .description(
    'Swap the active database branch to match the current git branch',
  )
  .option('--git-checkout', 'Invoked from the post-checkout hook (quieter)')
  .option('-j, --json', 'Output result as JSON')
  .action(async (options: { gitCheckout?: boolean; json?: boolean }) => {
    try {
      const result = await gitSync({ fromHook: options.gitCheckout })
      if (options.json) {
        console.log(JSON.stringify({ success: true, ...result }))
      } else if (!options.gitCheckout) {
        const what = result.isBase
          ? `base "${result.container}"`
          : `branch "${result.container}"`
        console.log(
          uiSuccess(
            `Active database is now ${what}${result.created ? ' (created)' : ''}`,
          ),
        )
        console.log(chalk.gray('  ') + chalk.cyan(result.connectionString))
        for (const notice of result.notices) {
          console.log(uiWarning(notice))
        }
      }
    } catch (error) {
      return exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

branchCommand
  .command('status')
  .description('Show git-branching config and the active database branch')
  .option('-j, --json', 'Output as JSON')
  .action(async (options: { json?: boolean }) => {
    try {
      const st = await gitStatus({})
      if (!st) {
        if (options.json) {
          console.log(JSON.stringify({ configured: false }))
          return
        }
        console.log(
          uiWarning(
            'Git branching is not set up here. Run: spindb branch init <container>',
          ),
        )
        return
      }
      if (options.json) {
        console.log(JSON.stringify({ configured: true, ...st }))
        return
      }
      console.log()
      console.log(header('Git branching'))
      console.log(keyValue('Mode', st.config.mode))
      console.log(keyValue('Base', st.config.baseContainer))
      console.log(keyValue('Stable port', String(st.config.stablePort)))
      if (st.config.productionBranch) {
        console.log(keyValue('Production branch', st.config.productionBranch))
      }
      console.log(keyValue('Staging branch', st.config.stagingBranch))
      console.log(keyValue('Fork from', st.config.forkFrom))
      console.log(keyValue('On switch', st.config.onSwitch))
      if (st.config.resetStagingOnNewFeature) {
        console.log(keyValue('Reset staging', 'on each new feature branch'))
      }
      console.log(keyValue('Current branch', st.gitBranch))
      console.log(keyValue('Maps to', st.target))
      console.log(keyValue('Active now', st.active ?? '(none running)'))
      console.log(keyValue('Hook installed', st.hooksInstalled ? 'yes' : 'no'))
      for (const notice of st.notices) {
        console.log(uiWarning(notice))
      }
      console.log()
    } catch (error) {
      return exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

branchCommand
  .command('prune')
  .description('Delete database branches whose git branch no longer exists')
  .option('-j, --json', 'Output as JSON')
  .action(async (options: { json?: boolean }) => {
    try {
      const spinner = options.json
        ? null
        : createSpinner('Pruning orphaned branches...')
      spinner?.start()
      const { deleted, skipped } = await gitPrune({})
      spinner?.succeed(
        deleted.length > 0
          ? `Pruned ${deleted.length} branch(es)`
          : 'Nothing to prune',
      )
      if (options.json) {
        console.log(JSON.stringify({ success: true, deleted, skipped }))
      } else {
        for (const name of deleted) {
          console.log(chalk.gray('  removed ') + name)
        }
        for (const skip of skipped) {
          console.log(
            chalk.gray('  kept ') + skip.name + chalk.gray(`: ${skip.reason}`),
          )
        }
      }
    } catch (error) {
      return exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

branchCommand
  .command('hooks <action>')
  .description(
    'Install or uninstall the git post-checkout hook (action: install | uninstall)',
  )
  .option('-j, --json', 'Output as JSON')
  .action(async (action: string, options: { json?: boolean }) => {
    try {
      if (action !== 'install' && action !== 'uninstall') {
        return exitWithError({
          message: `Unknown action "${action}". Use "install" or "uninstall".`,
          json: options.json,
        })
      }
      const repoRoot = await findRepoRoot()
      if (!repoRoot) {
        return exitWithError({
          message: 'Not a git repository.',
          json: options.json,
        })
      }
      if (action === 'install') {
        await installHooks(repoRoot)
      } else {
        await uninstallHooks(repoRoot)
      }
      if (options.json) {
        console.log(JSON.stringify({ success: true, action }))
      } else {
        console.log(
          uiSuccess(
            `post-checkout hook ${action === 'install' ? 'installed' : 'removed'}`,
          ),
        )
      }
    } catch (error) {
      return exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })
