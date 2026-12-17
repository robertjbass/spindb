/**
 * Git-driven database branching.
 *
 * Ties a git branch to a database branch the way Neon/Vercel preview branches
 * do, but locally: as you switch git branches, the matching database branch is
 * swapped onto a **stable port** so your app's connection string never changes.
 *
 * Model (chosen with the user): one database branch is live at a time on a
 * fixed port (the base container's port). On `git checkout`, a `post-checkout`
 * hook runs `spindb branch sync`, which:
 *   1. computes the container name for the current git branch (deterministic),
 *   2. creates it (copy-on-write) from its fork parent if it doesn't exist yet,
 *      applying the repo's mode (Local or Mirror, see RepoBranchConfig),
 *   3. stops (or, with onSwitch "delete", deletes) whichever repo branch is
 *      currently on the stable port,
 *   4. starts the target on the stable port.
 *
 * The decision is a pure function (`planSync`) so every mode is unit-tested.
 *
 * All git-branch databases carry the same `stablePort` in their container.json;
 * since spindb only treats *running* containers as occupying a port, the
 * stopped siblings sharing a port is fine.
 *
 * State is intentionally minimal: the only persisted file is
 * `.spindb/branch.json` at the repo root (shareable). Everything else
 * (which branches exist, which is active) is derived from spindb's container
 * registry, so there's no machine-local bookkeeping to drift.
 *
 * Server engines only — the stable-port model doesn't apply to file-based
 * engines (SQLite/DuckDB), which have no port.
 */

import { existsSync } from 'fs'
import { mkdir, readFile, writeFile, rm, chmod } from 'fs/promises'
import { join, isAbsolute } from 'path'
import { spawnAsync } from './spawn-utils'
import { containerManager } from './container-manager'
import { processManager } from './process-manager'
import { startWithRetry } from './start-with-retry'
import { isPortInUseError } from './fs-error-utils'
import { branchManager } from './branch-manager'
import { getEngine } from '../engines'
import { logDebug } from './error-handler'
import type { ContainerConfig, Engine } from '../types'
import {
  assertExhaustive,
  isFileBasedEngine,
  isRemoteContainer,
} from '../types'

export type BranchMode = 'local' | 'mirror'
export type OnSwitch = 'stop' | 'delete'

export const BRANCH_MODES: readonly BranchMode[] = ['local', 'mirror']
export const ON_SWITCH_POLICIES: readonly OnSwitch[] = ['stop', 'delete']

/**
 * `.spindb/branch.json`, always handled in its normalized v2 shape.
 *
 * - Local Mode (default): the base container is the local staging database and
 *   the primary. The staging branch and (optionally) the production branch both
 *   map to it; every other branch forks from it.
 * - Mirror Mode: the production branch maps to the base container, the staging
 *   branch gets its own database forked from it, and feature branches fork
 *   from `forkFrom` (any git branch name).
 */
export type RepoBranchConfig = {
  version: 2
  mode: BranchMode
  /** The container that backs this repo (staging in Local, production in Mirror). */
  baseContainer: string
  engine: Engine
  /** Fixed port the active branch always listens on (= base's port at init). */
  stablePort: number
  stagingBranch: string
  productionBranch?: string
  /** Git branch whose database new feature databases are forked from. */
  forkFrom: string
  onSwitch: OnSwitch
  /** Mirror Mode only: re-fork staging from production before each new feature DB. */
  resetStagingOnNewFeature: boolean
  /**
   * Compatibility copy for spindb < 0.72, which maps this branch to the base
   * and forks everything else from the base.
   */
  mainBranch: string
}

/** The pre-0.72 file shape. */
type RepoBranchConfigV1 = {
  version: 1
  baseContainer: string
  engine: Engine
  stablePort: number
  mainBranch: string
}

/** Read either file version into the v2 shape. v1 files behave exactly as before. */
export function normalizeConfig(
  raw: RepoBranchConfigV1 | RepoBranchConfig,
): RepoBranchConfig {
  if (raw.version === 2) return raw
  return {
    version: 2,
    mode: 'local',
    baseContainer: raw.baseContainer,
    engine: raw.engine,
    stablePort: raw.stablePort,
    stagingBranch: raw.mainBranch,
    forkFrom: raw.mainBranch,
    onSwitch: 'stop',
    resetStagingOnNewFeature: false,
    mainBranch: raw.mainBranch,
  }
}

export type RepoModeOptions = {
  mode?: string
  stagingBranch?: string
  productionBranch?: string
  forkFrom?: string
  onSwitch?: string
  resetStagingOnNewFeature?: boolean
}

/**
 * Validate `branch init` answers and build the config. Pure, so every flag
 * combination is unit-tested without a repo or a database.
 */
export function buildRepoConfig(options: {
  baseContainer: string
  engine: Engine
  stablePort: number
  currentBranch: string
  modeOptions: RepoModeOptions
}): RepoBranchConfig {
  const { baseContainer, engine, stablePort, currentBranch } = options
  const o = options.modeOptions
  const mode = (o.mode ?? 'local') as BranchMode
  if (!BRANCH_MODES.includes(mode)) {
    throw new Error(`Invalid --mode "${o.mode}". Use "local" or "mirror".`)
  }
  const onSwitch = (o.onSwitch ?? 'stop') as OnSwitch
  if (!ON_SWITCH_POLICIES.includes(onSwitch)) {
    throw new Error(
      `Invalid --on-switch "${o.onSwitch}". Use "stop" (keep the database) or "delete".`,
    )
  }

  if (mode === 'local') {
    const stagingBranch = o.stagingBranch ?? currentBranch
    if (o.forkFrom && o.forkFrom !== stagingBranch) {
      throw new Error(
        '--fork-from only applies to Mirror Mode; in Local Mode every branch forks from the staging database. Drop it or add --mode mirror.',
      )
    }
    if (o.resetStagingOnNewFeature) {
      throw new Error(
        '--reset-staging-on-new-feature only applies to Mirror Mode (Local Mode has no production database to reset from). Drop it or add --mode mirror.',
      )
    }
    const productionBranch =
      o.productionBranch && o.productionBranch !== stagingBranch
        ? o.productionBranch
        : undefined
    return {
      version: 2,
      mode,
      baseContainer,
      engine,
      stablePort,
      stagingBranch,
      ...(productionBranch ? { productionBranch } : {}),
      forkFrom: stagingBranch,
      onSwitch,
      resetStagingOnNewFeature: false,
      mainBranch: stagingBranch,
    }
  }

  if (!o.productionBranch || !o.stagingBranch) {
    throw new Error(
      'Mirror Mode needs both branch names, e.g. --production-branch main --staging-branch dev.',
    )
  }
  if (o.productionBranch === o.stagingBranch) {
    throw new Error(
      'In Mirror Mode --production-branch and --staging-branch must be different branches. For a single primary database use --mode local.',
    )
  }
  return {
    version: 2,
    mode,
    baseContainer,
    engine,
    stablePort,
    stagingBranch: o.stagingBranch,
    productionBranch: o.productionBranch,
    forkFrom: o.forkFrom ?? o.stagingBranch,
    onSwitch,
    resetStagingOnNewFeature: Boolean(o.resetStagingOnNewFeature),
    mainBranch: o.productionBranch,
  }
}

const HOOK_START = '# >>> spindb branch sync (managed) >>>'
const HOOK_END = '# <<< spindb branch sync (managed) <<<'

// post-checkout receives: $1 prev HEAD, $2 new HEAD, $3 flag (1 = branch checkout).
const POST_CHECKOUT_BLOCK = [
  HOOK_START,
  '# Swap the active spindb database branch to match the checked-out git branch.',
  'if [ "$3" = "1" ]; then',
  '  if command -v spindb >/dev/null 2>&1; then',
  '    spindb branch sync --git-checkout >/dev/null 2>&1 || true',
  '  fi',
  'fi',
  HOOK_END,
].join('\n')

// ---- git helpers ----

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await spawnAsync('git', args, { cwd })
  return stdout.trim()
}

export async function findRepoRoot(
  cwd: string = process.cwd(),
): Promise<string | null> {
  try {
    return await git(cwd, ['rev-parse', '--show-toplevel'])
  } catch {
    return null
  }
}

export async function getCurrentBranch(repoRoot: string): Promise<string> {
  return git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])
}

async function listLocalBranches(repoRoot: string): Promise<string[]> {
  const out = await git(repoRoot, [
    'branch',
    '--list',
    '--format=%(refname:short)',
  ])
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

// ---- local opt-in for destructive settings ----

/**
 * `.spindb/branch.json` is committed, so any branch you check out can change
 * it. Settings that drop data (`onSwitch: delete`, `resetStagingOnNewFeature`)
 * therefore only take effect when this clone opted in through its own,
 * never-committed git config. `branch init` writes these keys.
 */
export const LOCAL_ON_SWITCH_KEY = 'spindb.onSwitch'
export const LOCAL_RESET_STAGING_KEY = 'spindb.resetStagingOnNewFeature'

export type LocalOptIn = {
  onSwitch?: string
  resetStagingOnNewFeature?: string
}

/**
 * The config sync actually runs with: destructive repo settings fall back to
 * the safe behavior unless the local opt-in matches. Pure, so it is unit-tested.
 */
export function applyLocalOptIn(
  config: RepoBranchConfig,
  local: LocalOptIn,
): { config: RepoBranchConfig; notices: string[] } {
  const notices: string[] = []
  let effective = config
  if (config.onSwitch === 'delete' && local.onSwitch !== 'delete') {
    effective = { ...effective, onSwitch: 'stop' }
    notices.push(
      `onSwitch "delete" in .spindb/branch.json is not enabled on this clone, so the database you leave is stopped. Enable it with: git config ${LOCAL_ON_SWITCH_KEY} delete`,
    )
  }
  if (
    config.resetStagingOnNewFeature &&
    local.resetStagingOnNewFeature !== 'true'
  ) {
    effective = { ...effective, resetStagingOnNewFeature: false }
    notices.push(
      `resetStagingOnNewFeature in .spindb/branch.json is not enabled on this clone, so staging is kept. Enable it with: git config ${LOCAL_RESET_STAGING_KEY} true`,
    )
  }
  return { config: effective, notices }
}

async function readLocalGitConfig(
  repoRoot: string,
  key: string,
): Promise<string | undefined> {
  try {
    return (
      (await git(repoRoot, ['config', '--local', '--get', key])) || undefined
    )
  } catch {
    return undefined
  }
}

export async function readLocalOptIn(repoRoot: string): Promise<LocalOptIn> {
  return {
    onSwitch: await readLocalGitConfig(repoRoot, LOCAL_ON_SWITCH_KEY),
    resetStagingOnNewFeature: await readLocalGitConfig(
      repoRoot,
      LOCAL_RESET_STAGING_KEY,
    ),
  }
}

async function writeLocalOptIn(
  repoRoot: string,
  config: RepoBranchConfig,
): Promise<void> {
  const entries: [string, string | undefined][] = [
    [LOCAL_ON_SWITCH_KEY, config.onSwitch === 'delete' ? 'delete' : undefined],
    [
      LOCAL_RESET_STAGING_KEY,
      config.resetStagingOnNewFeature ? 'true' : undefined,
    ],
  ]
  for (const [key, value] of entries) {
    if (value) {
      await git(repoRoot, ['config', '--local', key, value])
    } else {
      // Exits non-zero when the key is already unset.
      await git(repoRoot, ['config', '--local', '--unset', key]).catch(() => {})
    }
  }
}

// ---- repo config (.spindb/branch.json) ----

function configDir(repoRoot: string): string {
  return join(repoRoot, '.spindb')
}

function configPath(repoRoot: string): string {
  return join(configDir(repoRoot), 'branch.json')
}

export async function loadConfig(
  repoRoot: string,
): Promise<RepoBranchConfig | null> {
  const path = configPath(repoRoot)
  if (!existsSync(path)) return null
  try {
    return normalizeConfig(JSON.parse(await readFile(path, 'utf8')))
  } catch (error) {
    throw new Error(
      `Failed to parse ${path}: ${(error as Error).message}. Re-run "spindb branch init".`,
    )
  }
}

async function saveConfig(
  repoRoot: string,
  config: RepoBranchConfig,
): Promise<void> {
  await mkdir(configDir(repoRoot), { recursive: true })
  await writeFile(configPath(repoRoot), JSON.stringify(config, null, 2) + '\n')
}

// ---- naming ----

/**
 * Turn a git branch name into the alphanumeric-with-dashes suffix used in a
 * container name. `feature/foo.bar` -> `feature-foo-bar`.
 */
export function sanitizeBranchName(gitBranch: string): string {
  const cleaned = gitBranch
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'branch'
}

/** The container name for a given git branch. */
export function containerNameForBranch(
  config: RepoBranchConfig,
  gitBranch: string,
): string {
  const { baseContainer } = config
  if (gitBranch === config.productionBranch) return baseContainer
  if (gitBranch === config.stagingBranch && config.mode === 'local') {
    return baseContainer
  }
  return `${baseContainer}__${sanitizeBranchName(gitBranch)}`
}

/**
 * Databases that are never deleted by `onSwitch: delete` or `prune`: the base,
 * the staging database and the fork parent.
 */
export function protectedContainers(config: RepoBranchConfig): Set<string> {
  return new Set([
    config.baseContainer,
    containerNameForBranch(config, config.stagingBranch),
    containerNameForBranch(config, config.forkFrom),
  ])
}

/** Whether a registry entry belongs to this repo's git branching. */
export function isRepoContainer(
  config: RepoBranchConfig,
  container: Pick<ContainerConfig, 'name' | 'gitBranch'>,
): boolean {
  return (
    container.name === config.baseContainer ||
    (Boolean(container.gitBranch) &&
      container.name.startsWith(`${config.baseContainer}__`))
  )
}

export type SyncAction =
  | { type: 'create'; name: string; parent: string; gitBranch: string }
  | { type: 'reset'; name: string }
  | { type: 'stop'; name: string }
  | { type: 'delete'; name: string }
  | { type: 'start'; name: string }

/**
 * Decide what a sync does, given the registry state. Pure: the executor in
 * `sync()` carries the actions out in order.
 */
export function planSync(options: {
  config: RepoBranchConfig
  gitBranch: string
  /** Names of repo containers that exist. */
  existing: ReadonlySet<string>
  /** Names of repo containers that are running. */
  running: ReadonlySet<string>
  /** Names of containers that have child branches. */
  withChildren: ReadonlySet<string>
  /** Container name -> the git branch recorded on it, when one is. */
  owners?: ReadonlyMap<string, string | undefined>
}): SyncAction[] {
  const { config, gitBranch, existing, running, withChildren } = options
  const owners = options.owners ?? new Map<string, string | undefined>()
  // Different git branches can sanitize to the same container name
  // (`dev/test` and `dev-test`). Never reuse, reset or fork from a database
  // that belongs to another git branch.
  const assertOwnedBy = (name: string, branch: string) => {
    if (name === config.baseContainer) return
    const owner = owners.get(name)
    if (existing.has(name) && owner && owner !== branch) {
      throw new Error(
        `Database "${name}" belongs to git branch "${owner}", but "${branch}" maps to the same name. Rename one of the git branches, or delete "${name}" with "spindb branch delete ${name}" if its data is no longer needed.`,
      )
    }
  }
  if (gitBranch === 'HEAD') {
    // Detached HEAD (rebase, bisect, tag or sha checkout) is not a branch:
    // treating it as one would create "<base>__HEAD" and could delete or reset
    // the databases being left.
    throw new Error(
      'Detached HEAD: nothing to sync. Check out a branch, then run "spindb branch sync".',
    )
  }
  const base = config.baseContainer
  const target = containerNameForBranch(config, gitBranch)
  const staging = containerNameForBranch(config, config.stagingBranch)
  const actions: SyncAction[] = []
  const created = new Set<string>()

  assertOwnedBy(target, gitBranch)
  if (!existing.has(target)) {
    const isStaging = target === staging
    const parentBranch = isStaging ? config.productionBranch! : config.forkFrom
    let parent = isStaging ? base : containerNameForBranch(config, parentBranch)
    if (parent === target) parent = base
    if (parent !== base) assertOwnedBy(parent, parentBranch)

    if (!existing.has(parent)) {
      // The fork parent was never checked out: fork it from the base first.
      actions.push({
        type: 'create',
        name: parent,
        parent: base,
        gitBranch: parentBranch,
      })
      created.add(parent)
    }
    if (
      !isStaging &&
      config.mode === 'mirror' &&
      config.resetStagingOnNewFeature &&
      existing.has(staging) &&
      !created.has(staging)
    ) {
      assertOwnedBy(staging, config.stagingBranch)
      actions.push({ type: 'reset', name: staging })
    }
    actions.push({ type: 'create', name: target, parent, gitBranch })
  }

  const keep = protectedContainers(config)
  for (const name of running) {
    if (name === target) continue
    const deletable =
      config.onSwitch === 'delete' && !keep.has(name) && !withChildren.has(name)
    actions.push({ type: deletable ? 'delete' : 'stop', name })
  }

  actions.push({ type: 'start', name: target })
  return actions
}

// ---- post-checkout hook management (chain-safe) ----

async function hooksDir(repoRoot: string): Promise<string> {
  const path = await git(repoRoot, ['rev-parse', '--git-path', 'hooks'])
  return isAbsolute(path) ? path : join(repoRoot, path)
}

function stripManagedBlock(content: string): string {
  const start = content.indexOf(HOOK_START)
  const end = content.indexOf(HOOK_END)
  if (start === -1 || end === -1) return content
  const before = content.slice(0, start).replace(/\n+$/, '')
  const after = content.slice(end + HOOK_END.length).replace(/^\n+/, '')
  return [before, after].filter(Boolean).join('\n\n')
}

export async function hooksInstalled(repoRoot: string): Promise<boolean> {
  const file = join(await hooksDir(repoRoot), 'post-checkout')
  if (!existsSync(file)) return false
  return (await readFile(file, 'utf8')).includes(HOOK_START)
}

export async function installHooks(repoRoot: string): Promise<void> {
  const dir = await hooksDir(repoRoot)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'post-checkout')

  let existing = existsSync(file) ? await readFile(file, 'utf8') : ''
  // Drop any previous managed block so re-installs are idempotent.
  existing = stripManagedBlock(existing).trim()

  let content: string
  if (existing === '') {
    content = `#!/bin/sh\n${POST_CHECKOUT_BLOCK}\n`
  } else if (existing.startsWith('#!')) {
    // Preserve the user's existing hook; append our managed block.
    content = `${existing}\n\n${POST_CHECKOUT_BLOCK}\n`
  } else {
    content = `#!/bin/sh\n${existing}\n\n${POST_CHECKOUT_BLOCK}\n`
  }

  await writeFile(file, content)
  await chmod(file, 0o755).catch(() => {})
}

export async function uninstallHooks(repoRoot: string): Promise<void> {
  const file = join(await hooksDir(repoRoot), 'post-checkout')
  if (!existsSync(file)) return
  const content = await readFile(file, 'utf8')
  if (!content.includes(HOOK_START)) return

  const remaining = stripManagedBlock(content)
  // If nothing but a shebang/whitespace is left, remove the file entirely.
  if (remaining.replace(/^#!.*$/m, '').trim() === '') {
    await rm(file, { force: true })
  } else {
    await writeFile(
      file,
      remaining.endsWith('\n') ? remaining : `${remaining}\n`,
    )
  }
}

// ---- container lifecycle (mirrors branch-manager; kept local to avoid a cycle) ----

async function startContainer(config: ContainerConfig): Promise<void> {
  // Strict: every repo DB shares the stable port, so a busy port must fail
  // loudly instead of moving this DB to a port the app never connects to.
  const result = await startWithRetry({
    engine: getEngine(config.engine),
    config,
    strictPort: true,
  })
  if (!result.success) {
    if (isPortInUseError(result.error)) {
      throw new Error(
        `Port ${config.port} is in use by another process, so ${config.name} cannot take the stable port. Free it (see: lsof -i :${config.port}) and run "spindb branch sync" again.`,
      )
    }
    throw (
      result.error ??
      new Error(`Failed to start ${config.name} on port ${config.port}`)
    )
  }
  await containerManager.updateConfig(config.name, { status: 'running' })
}

async function stopContainer(config: ContainerConfig): Promise<void> {
  await getEngine(config.engine).stop(config)
  await containerManager.updateConfig(config.name, { status: 'stopped' })
}

/** The base plus all git-managed branches of this repo. */
async function repoContainers(
  config: RepoBranchConfig,
): Promise<ContainerConfig[]> {
  const all = await containerManager.list()
  return all.filter((c) => isRepoContainer(config, c))
}

async function requireRepoConfig(cwd: string): Promise<{
  repoRoot: string
  config: RepoBranchConfig
}> {
  const repoRoot = await findRepoRoot(cwd)
  if (!repoRoot) {
    throw new Error('Not a git repository.')
  }
  const config = await loadConfig(repoRoot)
  if (!config) {
    throw new Error(
      'No branch config for this repo. Run "spindb branch init <base>" first.',
    )
  }
  return { repoRoot, config }
}

// ---- public operations ----

export async function initRepo(options: {
  baseContainer: string
  modeOptions?: RepoModeOptions
  /** Install the post-checkout hook (default true). */
  hooks?: boolean
  cwd?: string
}): Promise<{ repoRoot: string; config: RepoBranchConfig }> {
  const cwd = options.cwd ?? process.cwd()
  const repoRoot = await findRepoRoot(cwd)
  if (!repoRoot) {
    throw new Error(
      'Not a git repository. Run "spindb branch init" inside one.',
    )
  }

  const base = await containerManager.getConfig(options.baseContainer)
  if (!base) {
    throw new Error(
      `Container "${options.baseContainer}" not found. Pass --engine <engine> to create it in this step, or pick an existing container from "spindb list".`,
    )
  }
  if (isRemoteContainer(base)) {
    throw new Error('Cannot use a linked remote container as a branch base.')
  }
  if (isFileBasedEngine(base.engine)) {
    throw new Error(
      'Git branching uses a stable port and is not applicable to file-based engines (SQLite/DuckDB).',
    )
  }
  if (!base.port || base.port <= 0) {
    throw new Error(
      `Container "${options.baseContainer}" has no port to use as the stable port.`,
    )
  }

  const config = buildRepoConfig({
    baseContainer: base.name,
    engine: base.engine,
    stablePort: base.port,
    currentBranch: await getCurrentBranch(repoRoot),
    modeOptions: options.modeOptions ?? {},
  })
  await saveConfig(repoRoot, config)
  // Whoever runs init chose these settings, so this clone opts in.
  await writeLocalOptIn(repoRoot, config)
  if (options.hooks !== false) {
    await installHooks(repoRoot)
  }
  return { repoRoot, config }
}

export type SyncResult = {
  gitBranch: string
  container: string
  isBase: boolean
  created: boolean
  /** Databases created by this sync (the target and any missing fork parent). */
  createdContainers: string[]
  /** Staging database re-forked from production before the new feature DB. */
  resetContainers: string[]
  stopped: string[]
  deleted: string[]
  /** Destructive repo settings skipped because this clone did not opt in. */
  notices: string[]
  connectionString: string
}

export async function sync(options: {
  cwd?: string
  fromHook?: boolean
}): Promise<SyncResult> {
  const { repoRoot, config: repoConfig } = await requireRepoConfig(
    options.cwd ?? process.cwd(),
  )
  const { config, notices } = applyLocalOptIn(
    repoConfig,
    await readLocalOptIn(repoRoot),
  )

  if (!(await containerManager.exists(config.baseContainer))) {
    throw new Error(`Base container "${config.baseContainer}" not found.`)
  }

  const gitBranch = await getCurrentBranch(repoRoot)
  const all = await containerManager.list()
  const mine = all.filter((c) => isRepoContainer(config, c))
  const running = new Set<string>()
  for (const c of mine) {
    if (await processManager.isRunning(c.name, { engine: c.engine })) {
      running.add(c.name)
    }
  }
  const actions = planSync({
    config,
    gitBranch,
    existing: new Set(mine.map((c) => c.name)),
    running,
    withChildren: new Set(
      all.filter((c) => c.branchParent).map((c) => c.branchParent!),
    ),
    owners: new Map(mine.map((c) => [c.name, c.gitBranch])),
  })

  const result: Omit<SyncResult, 'connectionString'> = {
    gitBranch,
    container: containerNameForBranch(config, gitBranch),
    isBase: containerNameForBranch(config, gitBranch) === config.baseContainer,
    created: false,
    createdContainers: [],
    resetContainers: [],
    stopped: [],
    deleted: [],
    notices,
  }

  for (const action of actions) {
    switch (action.type) {
      case 'create':
        await branchManager.createBranch({
          source: action.parent,
          name: action.name,
          port: config.stablePort,
          start: false,
          gitBranch: action.gitBranch,
        })
        result.createdContainers.push(action.name)
        if (action.name === result.container) result.created = true
        break
      case 'reset':
        await branchManager.resetBranch(action.name)
        result.resetContainers.push(action.name)
        break
      case 'stop':
      case 'delete': {
        const c = await containerManager.getConfig(action.name)
        if (!c) break
        if (action.type === 'delete') {
          await branchManager.deleteBranch(action.name, { cascade: false })
          result.deleted.push(action.name)
        } else if (
          await processManager.isRunning(c.name, { engine: c.engine })
        ) {
          await stopContainer(c)
          result.stopped.push(action.name)
        }
        break
      }
      case 'start': {
        const c = await containerManager.getConfig(action.name)
        if (!c) {
          throw new Error(
            `Target container "${action.name}" not found after sync.`,
          )
        }
        if (!(await processManager.isRunning(c.name, { engine: c.engine }))) {
          await startContainer(c)
        }
        break
      }
      default:
        assertExhaustive(action)
    }
  }

  const targetConfig = await containerManager.getConfig(result.container)
  if (!targetConfig) {
    throw new Error(
      `Target container "${result.container}" not found after sync.`,
    )
  }
  logDebug(
    `git-branch-sync: ${gitBranch} -> ${result.container} on port ${config.stablePort}`,
  )
  return {
    ...result,
    connectionString: getEngine(targetConfig.engine).getConnectionString(
      targetConfig,
    ),
  }
}

export type PruneSkip = { name: string; reason: string }

/**
 * Decide what `prune` deletes. A database is deleted only when its git branch
 * is gone AND every database branched from it (at any depth) is deletable for
 * the same reason, so a database whose git branch still exists is never
 * removed through its parent. Returns deletions children-first. Pure.
 */
export function planPrune(options: {
  config: RepoBranchConfig
  /** Every registered container (not only this repo's). */
  containers: ReadonlyArray<
    Pick<ContainerConfig, 'name' | 'gitBranch' | 'branchParent'>
  >
  /** Local git branch names (includes branches checked out in worktrees). */
  gitBranches: ReadonlySet<string>
  currentBranch: string
}): { deletions: string[]; skipped: PruneSkip[] } {
  const { config, containers, gitBranches, currentBranch } = options
  const keep = protectedContainers(config)
  keep.add(containerNameForBranch(config, currentBranch))

  const isGone = (c: (typeof containers)[number]) =>
    isRepoContainer(config, c) &&
    !keep.has(c.name) &&
    Boolean(c.gitBranch) &&
    !gitBranches.has(c.gitBranch!)

  const children = new Map<string, string[]>()
  for (const c of containers) {
    if (!c.branchParent) continue
    children.set(c.branchParent, [
      ...(children.get(c.branchParent) ?? []),
      c.name,
    ])
  }
  const byName = new Map(containers.map((c) => [c.name, c]))

  /** Descendants, children before parents. */
  const descendants = (name: string, seen = new Set<string>()): string[] => {
    const out: string[] = []
    for (const child of children.get(name) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      out.push(...descendants(child, seen), child)
    }
    return out
  }

  const deletions: string[] = []
  const skipped: PruneSkip[] = []
  for (const c of containers) {
    if (!isGone(c)) continue
    const subtree = descendants(c.name)
    const blocker = subtree.find((d) => {
      const dc = byName.get(d)
      return !dc || !isGone(dc)
    })
    if (blocker) {
      skipped.push({
        name: c.name,
        reason: `"${blocker}" was branched from it and is still in use`,
      })
      continue
    }
    for (const name of [...subtree, c.name]) {
      if (!deletions.includes(name)) deletions.push(name)
    }
  }
  return { deletions, skipped }
}

export async function prune(options: {
  cwd?: string
}): Promise<{ deleted: string[]; skipped: PruneSkip[] }> {
  const { repoRoot, config } = await requireRepoConfig(
    options.cwd ?? process.cwd(),
  )

  const { deletions, skipped } = planPrune({
    config,
    containers: await containerManager.list(),
    gitBranches: new Set(await listLocalBranches(repoRoot)),
    currentBranch: await getCurrentBranch(repoRoot),
  })

  const deleted: string[] = []
  for (const name of deletions) {
    // Children come first, so no deletion ever cascades.
    await branchManager.deleteBranch(name, { cascade: false })
    deleted.push(name)
  }
  return { deleted, skipped }
}

export type GitBranchStatus = {
  repoRoot: string
  config: RepoBranchConfig
  gitBranch: string
  target: string
  hooksInstalled: boolean
  active?: string
  /** Destructive repo settings this clone has not opted in to. */
  notices: string[]
}

export async function status(options: {
  cwd?: string
}): Promise<GitBranchStatus | null> {
  const cwd = options.cwd ?? process.cwd()
  const repoRoot = await findRepoRoot(cwd)
  if (!repoRoot) return null
  const config = await loadConfig(repoRoot)
  if (!config) return null

  const gitBranch = await getCurrentBranch(repoRoot)
  let active: string | undefined
  for (const c of await repoContainers(config)) {
    if (await processManager.isRunning(c.name, { engine: c.engine })) {
      active = c.name
      break
    }
  }

  return {
    repoRoot,
    config,
    gitBranch,
    target: containerNameForBranch(config, gitBranch),
    hooksInstalled: await hooksInstalled(repoRoot),
    active,
    notices: applyLocalOptIn(config, await readLocalOptIn(repoRoot)).notices,
  }
}
