import { Command } from 'commander'
import chalk from 'chalk'
import { exitWithError } from '../../core/error-handler'
import { header, keyValue, uiInfo, uiSuccess, uiWarning } from '../ui/theme'

// The core module pulls in the branching code (and through it the engines),
// so it is loaded only when one of these subcommands actually runs.
async function core() {
  return import('../../core/start-on-login')
}

type JsonOption = { json?: boolean }
type TargetOptions = JsonOption & { repo?: string | boolean }

function printPlan(
  plan: Awaited<
    ReturnType<Awaited<ReturnType<typeof core>>['previewLoginStart']>
  >,
): void {
  if (plan.start.length + plan.alreadyRunning.length + plan.skip.length === 0) {
    console.log(chalk.gray('  Nothing registered yet.'))
    return
  }
  for (const t of plan.start) {
    console.log(
      `  ${chalk.green('start')}    ${t.name}${sourceLabel(t.source)}`,
    )
  }
  for (const t of plan.alreadyRunning) {
    console.log(`  ${chalk.cyan('running')}  ${t.name}${sourceLabel(t.source)}`)
  }
  for (const s of plan.skip) {
    console.log(
      `  ${chalk.yellow('skip')}     ${s.name ?? s.source}${chalk.gray(`: ${s.reason}`)}`,
    )
  }
}

function sourceLabel(source: string): string {
  return source === 'container' ? '' : chalk.gray(` (repo ${source})`)
}

function usageHint(): void {
  console.log(chalk.gray('  Register what starts at login:'))
  console.log(
    chalk.gray(
      '    spindb config start-on-login add              # this git repo (after spindb branch init)',
    ),
  )
  console.log(
    chalk.gray(
      '    spindb config start-on-login add <name>       # one database',
    ),
  )
}

async function resolveRepoRoot(path: string): Promise<string | null> {
  const { findRepoRoot } = await import('../../core/git-branch-sync')
  const { normalizeRepoPath } = await core()
  const root = await findRepoRoot(path)
  return root ? normalizeRepoPath(root) : null
}

const statusCommand = new Command('status')
  .description('Show whether start on login is on and what it would start')
  .option('--json', 'Output as JSON')
  .action(async (options: JsonOption) => {
    try {
      const m = await core()
      const settings = await m.getSettings()
      const installed = await m.installedMechanisms()
      const stalePaths = settings.launch
        ? m.missingLaunchPaths(settings.launch)
        : []
      const plan = await m.previewLoginStart(settings)
      const mechanism = installed[0] ?? null
      const itemPath = mechanism ? m.loginItemPath(mechanism) : null

      if (options.json) {
        console.log(
          JSON.stringify({
            enabled: settings.enabled,
            installed: installed.length > 0,
            mechanism,
            itemPath,
            stalePaths,
            repos: settings.repos,
            containers: settings.containers,
            plan,
            logPath: m.startOnLoginLogPath(),
          }),
        )
        return
      }

      console.log()
      console.log(header('Start on login'))
      console.log(
        keyValue(
          'Status',
          settings.enabled ? chalk.green('on') : chalk.yellow('off'),
        ),
      )
      console.log(
        keyValue(
          'Login item',
          itemPath ? `${itemPath} ${chalk.gray(`(${mechanism})`)}` : 'none',
        ),
      )
      if (settings.enabled && installed.length === 0) {
        console.log(
          uiWarning(
            'On, but the login item is missing. Run: spindb config start-on-login enable',
          ),
        )
      }
      if (!settings.enabled && installed.length > 0) {
        console.log(
          uiWarning(
            'Off, but a login item is still installed. Run: spindb config start-on-login disable',
          ),
        )
      }
      if (settings.enabled && stalePaths.length > 0) {
        console.log(
          uiWarning(
            `The login item points at paths that no longer exist (${stalePaths.join(', ')}), likely after a Node upgrade. Run: spindb config start-on-login enable`,
          ),
        )
      }
      console.log()
      console.log(chalk.bold('  At login:'))
      printPlan(plan)
      console.log()
      if (settings.repos.length + settings.containers.length === 0) {
        usageHint()
        console.log()
      }
      console.log(chalk.gray(`  Log: ${m.startOnLoginLogPath()}`))
      console.log()
    } catch (error) {
      await exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

const enableCommand = new Command('enable')
  .description(
    'Install the login item so registered databases start when you log in',
  )
  .option('--json', 'Output as JSON')
  .action(async (options: JsonOption) => {
    try {
      const m = await core()
      const settings = await m.getSettings()
      const launch = m.resolveLaunchCommand()
      const { mechanism, path } = await m.installLoginItem(launch)
      await m.saveSettings({ ...settings, enabled: true, launch })

      if (options.json) {
        console.log(
          JSON.stringify({
            success: true,
            enabled: true,
            mechanism,
            itemPath: path,
            repos: settings.repos,
            containers: settings.containers,
          }),
        )
        return
      }
      console.log()
      console.log(uiSuccess('Start on login is on'))
      console.log(
        keyValue('Login item', `${path} ${chalk.gray(`(${mechanism})`)}`),
      )
      console.log(
        chalk.gray(
          '  Nothing starts now; registered databases start at your next login.',
        ),
      )
      if (settings.repos.length + settings.containers.length === 0) {
        console.log()
        usageHint()
      }
      console.log()
    } catch (error) {
      await exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

const disableCommand = new Command('disable')
  .description('Remove the login item (registered databases are kept)')
  .option('--json', 'Output as JSON')
  .action(async (options: JsonOption) => {
    try {
      const m = await core()
      const settings = await m.getSettings()
      const removed = await m.uninstallLoginItem()
      await m.saveSettings({
        enabled: false,
        repos: settings.repos,
        containers: settings.containers,
      })
      if (options.json) {
        console.log(JSON.stringify({ success: true, enabled: false, removed }))
        return
      }
      console.log()
      console.log(uiInfo('Start on login is off'))
      if (removed.length > 0) {
        console.log(
          chalk.gray(`  Removed the login item (${removed.join(', ')}).`),
        )
      }
      console.log()
    } catch (error) {
      await exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

const addCommand = new Command('add')
  .description(
    'Register a database, or a git repo set up with "spindb branch init" (defaults to the current repo)',
  )
  .argument('[name]', 'Database (container) name')
  .option('--repo [path]', 'Git repo path (default: current directory)')
  .option('--json', 'Output as JSON')
  .action(async (name: string | undefined, options: TargetOptions) => {
    try {
      if (name && options.repo) {
        throw new Error('Pass either a database name or --repo, not both.')
      }
      const m = await core()
      const settings = await m.getSettings()
      let added: { repo?: string; container?: string }

      if (name) {
        const known = await m.probeContainers()
        const probe = known.get(name)
        if (!probe) {
          throw new Error(
            `Database "${name}" not found. See your databases with: spindb list`,
          )
        }
        if (probe.unstartable) throw new Error(probe.unstartable)
        if (!settings.containers.includes(name)) settings.containers.push(name)
        added = { container: name }
      } else {
        const path = typeof options.repo === 'string' ? options.repo : '.'
        const root = await resolveRepoRoot(path)
        if (!root) {
          throw new Error(
            `${path} is not inside a git repository. Pass a database name, or --repo <path to a git repo>.`,
          )
        }
        const { loadConfig } = await import('../../core/git-branch-sync')
        if (!(await loadConfig(root))) {
          throw new Error(
            `${root} has no .spindb/branch.json. Run "spindb branch init" there first.`,
          )
        }
        if (!settings.repos.includes(root)) settings.repos.push(root)
        added = { repo: root }
      }

      await m.saveSettings(settings)
      if (options.json) {
        console.log(
          JSON.stringify({
            success: true,
            ...added,
            enabled: settings.enabled,
            repos: settings.repos,
            containers: settings.containers,
          }),
        )
        return
      }
      console.log()
      console.log(
        uiSuccess(
          added.repo
            ? `Registered repo ${added.repo}: its checked-out branch's database starts at login`
            : `Registered ${added.container}: it starts at login`,
        ),
      )
      if (!settings.enabled) {
        console.log(
          chalk.gray(
            '  Start on login is off. Turn it on with: spindb config start-on-login enable',
          ),
        )
      }
      console.log()
    } catch (error) {
      await exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

const removeCommand = new Command('remove')
  .alias('rm')
  .description(
    'Unregister a database, or a git repo (defaults to the current repo)',
  )
  .argument('[name]', 'Database (container) name')
  .option('--repo [path]', 'Git repo path (default: current directory)')
  .option('--json', 'Output as JSON')
  .action(async (name: string | undefined, options: TargetOptions) => {
    try {
      if (name && options.repo) {
        throw new Error('Pass either a database name or --repo, not both.')
      }
      const m = await core()
      const settings = await m.getSettings()
      let removed: { repo?: string; container?: string }

      if (name) {
        if (!settings.containers.includes(name)) {
          throw new Error(
            `"${name}" is not registered. See what is with: spindb config start-on-login status`,
          )
        }
        settings.containers = settings.containers.filter((c) => c !== name)
        removed = { container: name }
      } else {
        const path = typeof options.repo === 'string' ? options.repo : '.'
        // The repo may already be gone, so match the literal path too
        const candidates = new Set([m.normalizeRepoPath(path)])
        const root = await resolveRepoRoot(path)
        if (root) candidates.add(root)
        const match = settings.repos.find((r) => candidates.has(r))
        if (!match) {
          throw new Error(
            `${[...candidates][candidates.size - 1]} is not registered. See what is with: spindb config start-on-login status`,
          )
        }
        settings.repos = settings.repos.filter((r) => r !== match)
        removed = { repo: match }
      }

      await m.saveSettings(settings)
      if (options.json) {
        console.log(
          JSON.stringify({
            success: true,
            removed,
            enabled: settings.enabled,
            repos: settings.repos,
            containers: settings.containers,
          }),
        )
        return
      }
      console.log()
      console.log(uiInfo(`Unregistered ${removed.repo ?? removed.container}`))
      console.log()
    } catch (error) {
      await exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

// What the OS login item runs. Hidden: users never need to call it.
const runCommand = new Command('run')
  .description('Start the registered databases now (what the login item runs)')
  .option('--json', 'Output as JSON')
  .action(async (options: JsonOption) => {
    try {
      const m = await core()
      const result = await m.runLoginStart()
      if (options.json) {
        console.log(
          JSON.stringify({ success: result.failed.length === 0, ...result }),
        )
      } else if (result.disabled) {
        console.log(uiInfo('Start on login is off; nothing to do'))
      } else {
        for (const t of result.started)
          console.log(uiSuccess(`started ${t.name}`))
        for (const t of result.alreadyRunning) {
          console.log(uiInfo(`already running ${t.name}`))
        }
        for (const s of result.skip) {
          console.log(uiWarning(`skipped ${s.name ?? s.source}: ${s.reason}`))
        }
        for (const f of result.failed) {
          console.log(uiWarning(`failed ${f.name}: ${f.error}`))
        }
      }
      if (result.failed.length > 0) process.exit(1)
    } catch (error) {
      await exitWithError({
        message: (error as Error).message,
        json: options.json,
      })
    }
  })

export const startOnLoginCommand = new Command('start-on-login')
  .description(
    'Opt-in: start your databases when you log in (off until you run enable)',
  )
  .addHelpText(
    'after',
    `
Off by default. "enable" installs one login item for your user (macOS
LaunchAgent, Linux systemd user unit or XDG autostart entry, Windows
HKCU Run value); "disable" removes it.

At login it starts, and only starts, each registered database and, for each
registered git repo (set up with "spindb branch init"), the database of the
branch that is checked out, on its usual port. It never creates, resets,
stops or deletes anything, and skips what it cannot start.

Examples:
  spindb config start-on-login add            # this repo
  spindb config start-on-login add mydb       # one database
  spindb config start-on-login enable
  spindb config start-on-login status
  spindb config start-on-login disable
`,
  )
  .addCommand(statusCommand, { isDefault: true })
  .addCommand(enableCommand)
  .addCommand(disableCommand)
  .addCommand(addCommand)
  .addCommand(removeCommand)
  .addCommand(runCommand, { hidden: true })
