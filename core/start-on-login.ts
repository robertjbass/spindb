/**
 * Opt-in "start on login".
 *
 * Off by default. Nothing touches the OS until the user runs
 * `spindb config start-on-login enable`, and `disable` removes everything
 * `enable` created. No other command (branch init, branch sync, the menu,
 * layerbase's `repo init`) turns it on by itself.
 *
 * One login item per user runs `spindb config start-on-login run`, which
 * starts:
 *   - for each registered git repo, the database of its checked-out branch
 *     (the same container `spindb branch sync` would put on the stable port),
 *   - each registered plain container.
 * The run only ever starts. It never creates, resets, stops or deletes a
 * database, never reassigns a port (strict port), and skips with a log line
 * anything it cannot start instead of failing the whole run.
 *
 * Login items:
 *   macOS   ~/Library/LaunchAgents/<label>.plist (RunAtLoad; loaded at next login)
 *   Linux   systemd user unit (WantedBy=default.target), or an XDG autostart
 *           .desktop file when there is no user systemd
 *   Windows HKCU\...\CurrentVersion\Run value (no admin needed)
 *
 * The item records absolute node and spindb paths captured at enable. Node
 * version managers (fnm, nvm) move those on upgrade: `status` reports stale
 * paths and re-running `enable` rewrites them.
 *
 * The generators and the planner are pure and unit-tested; the installer
 * and the run executor are thin I/O around them.
 */

import { existsSync, realpathSync } from 'fs'
import { appendFile, mkdir, rename, rm, stat, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { dirname, isAbsolute, join, resolve } from 'path'
import { paths } from '../config/paths'
import { configManager } from './config-manager'
import { spawnAsync } from './spawn-utils'
import {
  containerNameForBranch,
  type RepoBranchConfig,
} from './git-branch-sync'
import type { StartOnLoginSettings } from '../types'

export const LOGIN_ITEM_LABEL = 'com.layerbase.spindb.start-on-login'
const UNIT_NAME = 'spindb-start-on-login.service'
const DESKTOP_FILE = 'spindb-start-on-login.desktop'
const WINDOWS_RUN_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const WINDOWS_RUN_VALUE = 'SpinDBStartOnLogin'
export const RUN_ARGS = ['config', 'start-on-login', 'run']
const LOG_MAX_BYTES = 256 * 1024

export type LaunchCommand = NonNullable<StartOnLoginSettings['launch']>
export type LoginMechanism =
  | 'launchd'
  | 'systemd'
  | 'xdg-autostart'
  | 'windows-run'

// ---- settings ----

export function emptySettings(): StartOnLoginSettings {
  return { enabled: false, repos: [], containers: [] }
}

export async function getSettings(): Promise<StartOnLoginSettings> {
  const config = await configManager.getConfig()
  const s = config.startOnLogin
  return {
    enabled: s?.enabled === true,
    repos: [...(s?.repos ?? [])],
    containers: [...(s?.containers ?? [])],
    ...(s?.launch ? { launch: s.launch } : {}),
  }
}

export async function saveSettings(
  settings: StartOnLoginSettings,
): Promise<void> {
  const config = await configManager.getConfig()
  config.startOnLogin = settings
  await configManager.save()
}

// ---- launch command ----

/**
 * The exact command the login item runs: this node binary and this spindb
 * entry, resolved through symlinks (fnm's per-shell node path vanishes when
 * the shell exits). PATH is pinned to node's directory plus system dirs
 * because login environments (launchd especially) have a minimal PATH.
 */
export function resolveLaunchCommand(): LaunchCommand {
  const node = realpathSync(process.execPath)
  const entry = realpathSync(process.argv[1])
  const env: Record<string, string> = {}
  if (process.env.SPINDB_HOME) env.SPINDB_HOME = process.env.SPINDB_HOME
  if (process.platform !== 'win32') {
    env.PATH = [
      dirname(node),
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(':')
  }
  return { node, args: [...process.execArgv, entry, ...RUN_ARGS], env }
}

/** Absolute paths in the launch command that no longer exist. */
export function missingLaunchPaths(
  launch: LaunchCommand,
  exists: (path: string) => boolean = existsSync,
): string[] {
  return [launch.node, ...launch.args.filter((a) => isAbsolute(a))].filter(
    (p) => !exists(p),
  )
}

// ---- pure generators ----

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function launchdPlist(launch: LaunchCommand, outLog: string): string {
  const program = [launch.node, ...launch.args]
    .map((a) => `    <string>${xmlEscape(a)}</string>`)
    .join('\n')
  const envEntries = Object.entries(launch.env)
    .map(
      ([k, v]) =>
        `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`,
    )
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LOGIN_ITEM_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${program}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(outLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(outLog)}</string>
</dict>
</plist>
`
}

/**
 * systemd quoting: double quotes, escape \ and ", double % (specifiers).
 * `$` is expanded only on ExecStart lines, so only those double it.
 */
function systemdQuote(value: string, options: { exec: boolean }): string {
  let inner = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
  if (options.exec) inner = inner.replace(/\$/g, '$$$$')
  return `"${inner}"`
}

export function systemdUnit(launch: LaunchCommand): string {
  const exec = [launch.node, ...launch.args]
    .map((a) => systemdQuote(a, { exec: true }))
    .join(' ')
  const env = Object.entries(launch.env)
    .map(
      ([k, v]) => `Environment=${systemdQuote(`${k}=${v}`, { exec: false })}`,
    )
    .join('\n')
  return `[Unit]
Description=Start spindb databases at login (spindb config start-on-login)

[Service]
Type=oneshot
# The databases are detached children of this run. Without these, systemd
# kills everything left in the unit's cgroup the moment the run exits.
RemainAfterExit=yes
KillMode=process
${env}
ExecStart=${exec}

[Install]
WantedBy=default.target
`
}

/**
 * XDG Desktop Entry Exec quoting: each argument double-quoted with \ " ` $
 * backslash-escaped, then the whole value string-escaped (\ doubled) and
 * % doubled (field codes).
 */
function desktopExecArg(value: string): string {
  const quoted = `"${value.replace(/([\\"`$])/g, '\\$1')}"`
  return quoted.replace(/\\/g, '\\\\').replace(/%/g, '%%')
}

export function xdgDesktopEntry(launch: LaunchCommand): string {
  const envArgs = Object.entries(launch.env).map(([k, v]) => `${k}=${v}`)
  const argv = [
    ...(envArgs.length > 0 ? ['env', ...envArgs] : []),
    launch.node,
    ...launch.args,
  ]
  return `[Desktop Entry]
Type=Application
Name=spindb start on login
Comment=Start spindb databases at login (spindb config start-on-login)
Exec=${argv.map(desktopExecArg).join(' ')}
Terminal=false
NoDisplay=true
X-GNOME-Autostart-enabled=true
`
}

/** Windows command-line quoting (CommandLineToArgvW rules). */
function windowsQuote(value: string): string {
  if (value !== '' && !/[\s"]/.test(value)) return value
  const inner = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  return `"${inner}"`
}

export function windowsRunCommand(launch: LaunchCommand): string {
  return [launch.node, ...launch.args].map(windowsQuote).join(' ')
}

// ---- pure planner ----

export type RepoProbe = {
  path: string
  exists: boolean
  config: RepoBranchConfig | null
  // null when HEAD is detached
  branch: string | null
  // set when reading the repo failed (e.g. an unparsable branch.json)
  error?: string
}

export type ContainerProbe = {
  running: boolean
  // why it can never be started (file-based, linked remote), if so
  unstartable?: string
}

export type LoginTarget = {
  name: string
  // the repo path, or 'container' for a plainly registered container
  source: string
}

export type LoginSkip = { source: string; name?: string; reason: string }

export type LoginPlan = {
  start: LoginTarget[]
  alreadyRunning: LoginTarget[]
  skip: LoginSkip[]
}

export function planLoginStart(options: {
  repos: RepoProbe[]
  containers: string[]
  known: Map<string, ContainerProbe>
}): LoginPlan {
  const plan: LoginPlan = { start: [], alreadyRunning: [], skip: [] }
  const seen = new Set<string>()

  const consider = (name: string, source: string): void => {
    if (seen.has(name)) return
    seen.add(name)
    const probe = options.known.get(name)
    if (!probe) {
      plan.skip.push({
        source,
        name,
        reason:
          source === 'container'
            ? `container "${name}" does not exist. Remove it with: spindb config start-on-login remove ${name}`
            : `container "${name}" does not exist yet. Run "spindb branch sync" in the repo once to create it`,
      })
      return
    }
    if (probe.unstartable) {
      plan.skip.push({ source, name, reason: probe.unstartable })
      return
    }
    if (probe.running) {
      plan.alreadyRunning.push({ name, source })
      return
    }
    plan.start.push({ name, source })
  }

  for (const repo of options.repos) {
    if (!repo.exists) {
      plan.skip.push({
        source: repo.path,
        reason: `repository not found. Remove it with: spindb config start-on-login remove --repo "${repo.path}"`,
      })
      continue
    }
    if (repo.error) {
      plan.skip.push({ source: repo.path, reason: repo.error })
      continue
    }
    if (!repo.config) {
      plan.skip.push({
        source: repo.path,
        reason:
          'no .spindb/branch.json. Run "spindb branch init" in the repo, or remove it from start on login',
      })
      continue
    }
    if (repo.branch === null) {
      plan.skip.push({
        source: repo.path,
        reason: 'detached HEAD: no branch is checked out',
      })
      continue
    }
    consider(containerNameForBranch(repo.config, repo.branch), repo.path)
  }

  for (const name of options.containers) consider(name, 'container')

  return plan
}

// ---- login item install / uninstall ----

function xdgConfigHome(): string {
  return process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
}

export function loginItemPath(mechanism: LoginMechanism): string {
  switch (mechanism) {
    case 'launchd':
      return join(
        homedir(),
        'Library',
        'LaunchAgents',
        `${LOGIN_ITEM_LABEL}.plist`,
      )
    case 'systemd':
      return join(xdgConfigHome(), 'systemd', 'user', UNIT_NAME)
    case 'xdg-autostart':
      return join(xdgConfigHome(), 'autostart', DESKTOP_FILE)
    case 'windows-run':
      return `${WINDOWS_RUN_KEY}\\${WINDOWS_RUN_VALUE}`
  }
}

export function startOnLoginLogPath(): string {
  return join(paths.root, 'logs', 'start-on-login.log')
}

async function hasUserSystemd(): Promise<boolean> {
  try {
    await spawnAsync('systemctl', ['--user', 'show-environment'])
    return true
  } catch {
    return false
  }
}

async function windowsRunValueExists(): Promise<boolean> {
  try {
    await spawnAsync('reg', ['query', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE])
    return true
  } catch {
    return false
  }
}

function unsupportedPlatformError(): Error {
  return new Error(
    `Start on login is not supported on ${process.platform}. Supported: macOS, Linux, Windows.`,
  )
}

/** The mechanism this machine would use for a new login item. */
export async function detectMechanism(): Promise<LoginMechanism> {
  switch (process.platform) {
    case 'darwin':
      return 'launchd'
    case 'win32':
      return 'windows-run'
    case 'linux':
      return (await hasUserSystemd()) ? 'systemd' : 'xdg-autostart'
    default:
      throw unsupportedPlatformError()
  }
}

/** Login items of ours that currently exist on this machine. */
export async function installedMechanisms(): Promise<LoginMechanism[]> {
  switch (process.platform) {
    case 'darwin':
      return existsSync(loginItemPath('launchd')) ? ['launchd'] : []
    case 'win32':
      return (await windowsRunValueExists()) ? ['windows-run'] : []
    case 'linux':
      return (['systemd', 'xdg-autostart'] as const).filter((m) =>
        existsSync(loginItemPath(m)),
      )
    default:
      return []
  }
}

/**
 * Install (or rewrite) the login item. Never starts anything now: the plist
 * is not bootstrapped and the unit is enabled, not started.
 */
export async function installLoginItem(
  launch: LaunchCommand,
): Promise<{ mechanism: LoginMechanism; path: string }> {
  const mechanism = await detectMechanism()
  const path = loginItemPath(mechanism)
  // Replace any item of ours first so a mechanism switch leaves no leftovers
  await uninstallLoginItem()
  switch (mechanism) {
    case 'launchd':
      await mkdir(dirname(path), { recursive: true })
      await mkdir(dirname(startOnLoginLogPath()), { recursive: true })
      await writeFile(
        path,
        launchdPlist(
          launch,
          join(paths.root, 'logs', 'start-on-login.out.log'),
        ),
      )
      break
    case 'systemd':
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, systemdUnit(launch))
      await spawnAsync('systemctl', ['--user', 'daemon-reload'])
      await spawnAsync('systemctl', ['--user', 'enable', UNIT_NAME])
      break
    case 'xdg-autostart':
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, xdgDesktopEntry(launch))
      break
    case 'windows-run':
      if (launch.env.SPINDB_HOME) {
        throw new Error(
          'Start on login on Windows does not support a custom SPINDB_HOME. Unset SPINDB_HOME and run enable again.',
        )
      }
      await spawnAsync('reg', [
        'add',
        WINDOWS_RUN_KEY,
        '/v',
        WINDOWS_RUN_VALUE,
        '/t',
        'REG_SZ',
        '/d',
        windowsRunCommand(launch),
        '/f',
      ])
      break
  }
  return { mechanism, path }
}

/** Remove every login item of ours. Missing items are not an error. */
export async function uninstallLoginItem(): Promise<LoginMechanism[]> {
  const removed = await installedMechanisms()
  for (const mechanism of removed) {
    const path = loginItemPath(mechanism)
    switch (mechanism) {
      case 'launchd':
        // Only loaded if the user logged in since enabling; ignore "not loaded"
        try {
          await spawnAsync('launchctl', [
            'bootout',
            `gui/${process.getuid?.() ?? ''}`,
            path,
          ])
        } catch {
          // not loaded
        }
        await rm(path, { force: true })
        break
      case 'systemd':
        try {
          await spawnAsync('systemctl', ['--user', 'disable', UNIT_NAME])
        } catch {
          // already disabled
        }
        await rm(path, { force: true })
        try {
          await spawnAsync('systemctl', ['--user', 'daemon-reload'])
        } catch {
          // no user systemd any more
        }
        break
      case 'xdg-autostart':
        await rm(path, { force: true })
        break
      case 'windows-run':
        await spawnAsync('reg', [
          'delete',
          WINDOWS_RUN_KEY,
          '/v',
          WINDOWS_RUN_VALUE,
          '/f',
        ])
        break
    }
  }
  return removed
}

// ---- probing and running ----

export async function probeRepos(repoPaths: string[]): Promise<RepoProbe[]> {
  const { loadConfig, getCurrentBranch } = await import('./git-branch-sync')
  const probes: RepoProbe[] = []
  for (const path of repoPaths) {
    if (!existsSync(path)) {
      probes.push({ path, exists: false, config: null, branch: null })
      continue
    }
    try {
      const config = await loadConfig(path)
      const branch = config ? await getCurrentBranch(path) : null
      probes.push({
        path,
        exists: true,
        config,
        branch: branch === 'HEAD' ? null : branch,
      })
    } catch (error) {
      probes.push({
        path,
        exists: true,
        config: null,
        branch: null,
        error: (error as Error).message,
      })
    }
  }
  return probes
}

export async function probeContainers(): Promise<Map<string, ContainerProbe>> {
  const { containerManager } = await import('./container-manager')
  const { processManager } = await import('./process-manager')
  const { isFileBasedEngine, isRemoteContainer } = await import('../types')
  const known = new Map<string, ContainerProbe>()
  for (const c of await containerManager.list()) {
    if (isFileBasedEngine(c.engine)) {
      known.set(c.name, {
        running: false,
        unstartable: `"${c.name}" is a file-based ${c.engine} database; there is no server to start`,
      })
    } else if (isRemoteContainer(c)) {
      known.set(c.name, {
        running: false,
        unstartable: `"${c.name}" is a linked remote database; there is nothing local to start`,
      })
    } else {
      known.set(c.name, {
        running: await processManager.isRunning(c.name, { engine: c.engine }),
      })
    }
  }
  return known
}

/** What would start right now, without starting anything. */
export async function previewLoginStart(
  settings: StartOnLoginSettings,
): Promise<LoginPlan> {
  return planLoginStart({
    repos: await probeRepos(settings.repos),
    containers: settings.containers,
    known: await probeContainers(),
  })
}

async function appendLog(line: string): Promise<void> {
  const path = startOnLoginLogPath()
  try {
    await mkdir(dirname(path), { recursive: true })
    try {
      if ((await stat(path)).size > LOG_MAX_BYTES) {
        await rename(path, `${path}.1`)
      }
    } catch {
      // no log yet
    }
    await appendFile(path, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // logging must never fail the run
  }
}

export type LoginRunResult = LoginPlan & {
  started: LoginTarget[]
  failed: Array<LoginTarget & { error: string }>
  disabled: boolean
}

/**
 * What the login item runs. Starts each planned container on its own port
 * (strict: never reassigned) and logs every outcome.
 */
export async function runLoginStart(): Promise<LoginRunResult> {
  const settings = await getSettings()
  if (!settings.enabled) {
    await appendLog('start on login is disabled; nothing to do')
    return {
      start: [],
      alreadyRunning: [],
      skip: [],
      started: [],
      failed: [],
      disabled: true,
    }
  }

  const plan = await previewLoginStart(settings)
  const result: LoginRunResult = {
    ...plan,
    started: [],
    failed: [],
    disabled: false,
  }

  for (const s of plan.skip) {
    await appendLog(`skip ${s.name ?? s.source}: ${s.reason}`)
  }
  for (const t of plan.alreadyRunning) {
    await appendLog(`already running ${t.name}`)
  }
  if (plan.start.length === 0) {
    if (plan.skip.length === 0 && plan.alreadyRunning.length === 0) {
      await appendLog('nothing registered to start')
    }
    return result
  }

  const { containerManager } = await import('./container-manager')
  const { startWithRetry } = await import('./start-with-retry')
  const { getEngine } = await import('../engines')

  // Sequential: repos share stable ports, and parallel cold starts of
  // several engines at login compete for disk and CPU.
  for (const target of plan.start) {
    try {
      const config = await containerManager.getConfig(target.name)
      if (!config) throw new Error('container disappeared')
      const outcome = await startWithRetry({
        engine: getEngine(config.engine),
        config,
        strictPort: true,
      })
      if (!outcome.success) {
        const { isPortInUseError } = await import('./fs-error-utils')
        throw isPortInUseError(outcome.error)
          ? new Error(`port ${config.port} is in use by another process`)
          : (outcome.error ?? new Error('start failed'))
      }
      await containerManager.updateConfig(config.name, { status: 'running' })
      result.started.push(target)
      await appendLog(`started ${target.name} on port ${config.port}`)
    } catch (error) {
      const message = (error as Error).message
      result.failed.push({ ...target, error: message })
      await appendLog(`failed ${target.name}: ${message}`)
    }
  }
  return result
}

/** Normalize a repo path argument the way it is stored. */
export function normalizeRepoPath(path: string): string {
  const absolute = resolve(path)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}
