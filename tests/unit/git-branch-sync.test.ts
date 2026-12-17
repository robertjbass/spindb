import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, mkdir, stat } from 'fs/promises'
import { existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { execFileSync } from 'child_process'
import {
  sanitizeBranchName,
  containerNameForBranch,
  installHooks,
  uninstallHooks,
  hooksInstalled,
  loadConfig,
  normalizeConfig,
  buildRepoConfig,
  planSync,
  isRepoContainer,
  protectedContainers,
  applyLocalOptIn,
  planPrune,
  type RepoBranchConfig,
  type RepoModeOptions,
} from '../../core/git-branch-sync'
import { Engine } from '../../types'

const MARKER = '# >>> spindb branch sync (managed) >>>'

describe('git-branch-sync: sanitizeBranchName', () => {
  it('keeps simple names', () => {
    assert.equal(sanitizeBranchName('main'), 'main')
    assert.equal(sanitizeBranchName('develop'), 'develop')
  })

  it('replaces slashes, dots, and underscores with dashes', () => {
    assert.equal(sanitizeBranchName('feature/foo.bar'), 'feature-foo-bar')
    assert.equal(sanitizeBranchName('JIRA-123/thing'), 'JIRA-123-thing')
    assert.equal(sanitizeBranchName('a//b__c'), 'a-b-c')
  })

  it('trims and collapses separators', () => {
    assert.equal(sanitizeBranchName('--weird--'), 'weird')
  })

  it('falls back to "branch" when nothing usable remains', () => {
    assert.equal(sanitizeBranchName('///'), 'branch')
  })
})

describe('git-branch-sync: containerNameForBranch', () => {
  const config = normalizeConfig({
    version: 1,
    baseContainer: 'app',
    engine: Engine.PostgreSQL,
    stablePort: 5432,
    mainBranch: 'main',
  })

  it('maps the main branch to the base container', () => {
    assert.equal(containerNameForBranch(config, 'main'), 'app')
  })

  it('maps a feature branch to a sanitized child name', () => {
    assert.equal(containerNameForBranch(config, 'feature/x'), 'app__feature-x')
    assert.equal(
      containerNameForBranch(config, 'fix/bug-42'),
      'app__fix-bug-42',
    )
  })
})

describe('git-branch-sync: post-checkout hook management', () => {
  let repo: string

  before(async () => {
    repo = await mkdtemp(join(tmpdir(), 'spindb-git-'))
    execFileSync('git', ['init', '-q', repo])
  })

  after(async () => {
    await rm(repo, { recursive: true, force: true })
  })

  const hookFile = () => join(repo, '.git', 'hooks', 'post-checkout')

  it('installs a post-checkout hook with the managed marker', async () => {
    await installHooks(repo)
    assert.equal(await hooksInstalled(repo), true)
    assert.ok(existsSync(hookFile()))
    const content = await readFile(hookFile(), 'utf8')
    assert.ok(content.includes('spindb branch sync --git-checkout'))
    if (process.platform !== 'win32') {
      const mode = (await stat(hookFile())).mode
      assert.ok(mode & 0o100, 'hook should be executable')
    }
  })

  it('is idempotent (a single managed block after repeated installs)', async () => {
    await installHooks(repo)
    await installHooks(repo)
    const content = await readFile(hookFile(), 'utf8')
    const occurrences = content.split(MARKER).length - 1
    assert.equal(occurrences, 1)
  })

  it('preserves a pre-existing hook (chain-safe)', async () => {
    await uninstallHooks(repo)
    await writeFile(hookFile(), '#!/bin/sh\necho "my custom hook"\n')
    await installHooks(repo)
    const content = await readFile(hookFile(), 'utf8')
    assert.ok(content.includes('my custom hook'), 'existing hook body kept')
    assert.ok(content.includes(MARKER), 'managed block added')
  })

  it('uninstall removes the managed block but keeps the custom hook', async () => {
    // Self-contained: seed a hook with both a custom body and our managed block.
    await writeFile(hookFile(), '#!/bin/sh\necho "my custom hook"\n')
    await installHooks(repo)
    await uninstallHooks(repo)
    const content = await readFile(hookFile(), 'utf8')
    assert.ok(content.includes('my custom hook'))
    assert.ok(!content.includes(MARKER))
    assert.equal(await hooksInstalled(repo), false)
  })
})

describe('git-branch-sync: repo config', () => {
  it('loads a written config', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'spindb-git-'))
    try {
      await mkdir(join(repo, '.spindb'), { recursive: true })
      await writeFile(
        join(repo, '.spindb', 'branch.json'),
        JSON.stringify({
          version: 1,
          baseContainer: 'app',
          engine: 'postgresql',
          stablePort: 5432,
          mainBranch: 'main',
        }),
      )
      const loaded = await loadConfig(repo)
      assert.equal(loaded?.baseContainer, 'app')
      assert.equal(loaded?.stablePort, 5432)
      assert.equal(loaded?.mainBranch, 'main')
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('returns null when no config exists', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'spindb-git-'))
    try {
      assert.equal(await loadConfig(repo), null)
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })
})

function build(modeOptions: RepoModeOptions, currentBranch = 'dev') {
  return buildRepoConfig({
    baseContainer: 'app',
    engine: Engine.PostgreSQL,
    stablePort: 5432,
    currentBranch,
    modeOptions,
  })
}

const LOCAL = build({ productionBranch: 'main' })
const MIRROR = build({
  mode: 'mirror',
  productionBranch: 'main',
  stagingBranch: 'dev',
})

describe('git-branch-sync: normalizeConfig', () => {
  it('reads a v1 file as Local Mode with the old main branch as staging', () => {
    const config = normalizeConfig({
      version: 1,
      baseContainer: 'app',
      engine: Engine.PostgreSQL,
      stablePort: 5432,
      mainBranch: 'main',
    })
    assert.equal(config.mode, 'local')
    assert.equal(config.stagingBranch, 'main')
    assert.equal(config.forkFrom, 'main')
    assert.equal(config.onSwitch, 'stop')
    assert.equal(config.productionBranch, undefined)
  })
})

describe('git-branch-sync: buildRepoConfig', () => {
  it('defaults to Local Mode on the current branch', () => {
    const config = build({}, 'develop')
    assert.equal(config.mode, 'local')
    assert.equal(config.stagingBranch, 'develop')
    assert.equal(config.forkFrom, 'develop')
    assert.equal(config.mainBranch, 'develop')
    assert.equal(config.onSwitch, 'stop')
  })

  it('maps both production and staging to the base in Local Mode', () => {
    assert.equal(containerNameForBranch(LOCAL, 'main'), 'app')
    assert.equal(containerNameForBranch(LOCAL, 'dev'), 'app')
    assert.equal(containerNameForBranch(LOCAL, 'feat/x'), 'app__feat-x')
  })

  it('gives staging its own DB in Mirror Mode', () => {
    assert.equal(MIRROR.forkFrom, 'dev')
    assert.equal(MIRROR.mainBranch, 'main')
    assert.equal(containerNameForBranch(MIRROR, 'main'), 'app')
    assert.equal(containerNameForBranch(MIRROR, 'dev'), 'app__dev')
  })

  it('requires both branch names in Mirror Mode', () => {
    assert.throws(
      () => build({ mode: 'mirror', productionBranch: 'main' }),
      /--production-branch main --staging-branch dev/,
    )
    assert.throws(
      () =>
        build({
          mode: 'mirror',
          productionBranch: 'main',
          stagingBranch: 'main',
        }),
      /must be different/,
    )
  })

  it('rejects Mirror-only flags in Local Mode', () => {
    assert.throws(() => build({ forkFrom: 'main' }), /--fork-from/)
    assert.throws(
      () => build({ resetStagingOnNewFeature: true }),
      /--reset-staging-on-new-feature/,
    )
  })

  it('rejects unknown mode and on-switch values', () => {
    assert.throws(() => build({ mode: 'cloud' }), /Invalid --mode/)
    assert.throws(() => build({ onSwitch: 'drop' }), /Invalid --on-switch/)
  })
})

describe('git-branch-sync: isRepoContainer', () => {
  it('matches the base and git-tagged children of any depth', () => {
    assert.equal(isRepoContainer(MIRROR, { name: 'app' }), true)
    assert.equal(
      isRepoContainer(MIRROR, { name: 'app__feat-x', gitBranch: 'feat/x' }),
      true,
    )
    assert.equal(isRepoContainer(MIRROR, { name: 'app__manual' }), false)
    assert.equal(
      isRepoContainer(MIRROR, { name: 'other__x', gitBranch: 'x' }),
      false,
    )
  })
})

describe('git-branch-sync: planSync', () => {
  function plan(
    config: RepoBranchConfig,
    gitBranch: string,
    state: { existing: string[]; running?: string[]; withChildren?: string[] },
  ) {
    return planSync({
      config,
      gitBranch,
      existing: new Set(state.existing),
      running: new Set(state.running ?? []),
      withChildren: new Set(state.withChildren ?? []),
    })
  }

  it('Local: new feature forks from the base and stops the running base', () => {
    assert.deepEqual(
      plan(LOCAL, 'feat/x', { existing: ['app'], running: ['app'] }),
      [
        {
          type: 'create',
          name: 'app__feat-x',
          parent: 'app',
          gitBranch: 'feat/x',
        },
        { type: 'stop', name: 'app' },
        { type: 'start', name: 'app__feat-x' },
      ],
    )
  })

  it('Local: checking out production reuses the base', () => {
    assert.deepEqual(
      plan(LOCAL, 'main', {
        existing: ['app', 'app__feat-x'],
        running: ['app__feat-x'],
      }),
      [
        { type: 'stop', name: 'app__feat-x' },
        { type: 'start', name: 'app' },
      ],
    )
  })

  it('Mirror: first staging checkout forks staging from production', () => {
    assert.deepEqual(
      plan(MIRROR, 'dev', { existing: ['app'], running: ['app'] }),
      [
        { type: 'create', name: 'app__dev', parent: 'app', gitBranch: 'dev' },
        { type: 'stop', name: 'app' },
        { type: 'start', name: 'app__dev' },
      ],
    )
  })

  it('Mirror: a feature creates the missing staging parent first', () => {
    assert.deepEqual(plan(MIRROR, 'feat/x', { existing: ['app'] }), [
      { type: 'create', name: 'app__dev', parent: 'app', gitBranch: 'dev' },
      {
        type: 'create',
        name: 'app__feat-x',
        parent: 'app__dev',
        gitBranch: 'feat/x',
      },
      { type: 'start', name: 'app__feat-x' },
    ])
  })

  it('Mirror: fork from production when configured', () => {
    const config = build({
      mode: 'mirror',
      productionBranch: 'main',
      stagingBranch: 'dev',
      forkFrom: 'main',
    })
    assert.deepEqual(plan(config, 'feat/x', { existing: ['app'] }), [
      {
        type: 'create',
        name: 'app__feat-x',
        parent: 'app',
        gitBranch: 'feat/x',
      },
      { type: 'start', name: 'app__feat-x' },
    ])
  })

  it('Mirror: resets staging before a new feature only when opted in', () => {
    const config = { ...MIRROR, resetStagingOnNewFeature: true }
    assert.deepEqual(
      plan(config, 'feat/x', {
        existing: ['app', 'app__dev'],
        running: ['app__dev'],
      }),
      [
        { type: 'reset', name: 'app__dev' },
        {
          type: 'create',
          name: 'app__feat-x',
          parent: 'app__dev',
          gitBranch: 'feat/x',
        },
        { type: 'stop', name: 'app__dev' },
        { type: 'start', name: 'app__feat-x' },
      ],
    )
    // An existing feature DB is reused untouched: no reset.
    assert.deepEqual(
      plan(config, 'feat/x', { existing: ['app', 'app__dev', 'app__feat-x'] }),
      [{ type: 'start', name: 'app__feat-x' }],
    )
  })

  it('onSwitch delete removes only unprotected feature DBs without children', () => {
    const config = { ...LOCAL, onSwitch: 'delete' as const }
    assert.deepEqual(
      plan(config, 'feat/y', {
        existing: ['app', 'app__feat-x', 'app__feat-y'],
        running: ['app__feat-x'],
      }),
      [
        { type: 'delete', name: 'app__feat-x' },
        { type: 'start', name: 'app__feat-y' },
      ],
    )
    assert.deepEqual(
      plan(config, 'feat/y', {
        existing: ['app', 'app__feat-x', 'app__feat-y'],
        running: ['app__feat-x'],
        withChildren: ['app__feat-x'],
      })[0],
      { type: 'stop', name: 'app__feat-x' },
    )
    assert.deepEqual(
      plan(config, 'feat/y', {
        existing: ['app', 'app__feat-y'],
        running: ['app'],
      })[0],
      { type: 'stop', name: 'app' },
    )
  })

  it('refuses a detached HEAD instead of treating it as a branch', () => {
    const config = {
      ...MIRROR,
      onSwitch: 'delete' as const,
      resetStagingOnNewFeature: true,
    }
    assert.throws(
      () =>
        plan(config, 'HEAD', {
          existing: ['app', 'app__dev', 'app__feat-x'],
          running: ['app__feat-x'],
        }),
      /Detached HEAD/,
    )
  })

  it('protects base, staging and the fork parent', () => {
    const config = build({
      mode: 'mirror',
      productionBranch: 'main',
      stagingBranch: 'dev',
      forkFrom: 'release',
    })
    assert.deepEqual([...protectedContainers(config)].sort(), [
      'app',
      'app__dev',
      'app__release',
    ])
  })
})

describe('git-branch-sync: destructive settings need local opt-in', () => {
  const repo = {
    ...MIRROR,
    onSwitch: 'delete' as const,
    resetStagingOnNewFeature: true,
  }

  it('falls back to stop and keep staging without a local opt-in', () => {
    const { config, notices } = applyLocalOptIn(repo, {})
    assert.equal(config.onSwitch, 'stop')
    assert.equal(config.resetStagingOnNewFeature, false)
    assert.equal(notices.length, 2)
  })

  it('keeps the repo settings when this clone opted in', () => {
    const { config, notices } = applyLocalOptIn(repo, {
      onSwitch: 'delete',
      resetStagingOnNewFeature: 'true',
    })
    assert.equal(config.onSwitch, 'delete')
    assert.equal(config.resetStagingOnNewFeature, true)
    assert.deepEqual(notices, [])
  })
})

describe('git-branch-sync: container name collisions', () => {
  it('refuses to reset a staging name owned by another git branch', () => {
    const config = {
      ...build({
        mode: 'mirror',
        productionBranch: 'main',
        stagingBranch: 'dev-test',
      }),
      resetStagingOnNewFeature: true,
    }
    assert.throws(
      () =>
        planSync({
          config,
          gitBranch: 'feat/x',
          existing: new Set(['app', 'app__dev-test']),
          running: new Set(),
          withChildren: new Set(),
          owners: new Map([['app__dev-test', 'dev/test']]),
        }),
      /belongs to git branch "dev\/test"/,
    )
  })
})

describe('git-branch-sync: planPrune', () => {
  const config = build({
    mode: 'mirror',
    productionBranch: 'main',
    stagingBranch: 'dev',
    forkFrom: 'release2',
  })

  it('never deletes a database whose git branch still exists via its parent', () => {
    const result = planPrune({
      config,
      containers: [
        { name: 'app' },
        { name: 'app__release', gitBranch: 'release', branchParent: 'app' },
        {
          name: 'app__feat-x',
          gitBranch: 'feat/x',
          branchParent: 'app__release',
        },
      ],
      gitBranches: new Set(['main', 'dev', 'feat/x']),
      currentBranch: 'dev',
    })
    assert.deepEqual(result.deletions, [])
    assert.equal(result.skipped[0]?.name, 'app__release')
  })

  it('deletes a gone subtree children first', () => {
    const result = planPrune({
      config,
      containers: [
        { name: 'app' },
        { name: 'app__release', gitBranch: 'release', branchParent: 'app' },
        {
          name: 'app__feat-x',
          gitBranch: 'feat/x',
          branchParent: 'app__release',
        },
      ],
      gitBranches: new Set(['main', 'dev']),
      currentBranch: 'dev',
    })
    assert.deepEqual(result.deletions, ['app__feat-x', 'app__release'])
    assert.deepEqual(result.skipped, [])
  })
})
