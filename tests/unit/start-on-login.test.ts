import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  planLoginStart,
  launchdPlist,
  systemdUnit,
  xdgDesktopEntry,
  windowsRunCommand,
  missingLaunchPaths,
  LOGIN_ITEM_LABEL,
  type ContainerProbe,
  type LaunchCommand,
  type RepoProbe,
} from '../../core/start-on-login'
import {
  normalizeConfig,
  type RepoBranchConfig,
} from '../../core/git-branch-sync'
import { Engine } from '../../types'

function repoConfig(): RepoBranchConfig {
  return normalizeConfig({
    version: 2,
    mode: 'mirror',
    baseContainer: 'app',
    engine: Engine.PostgreSQL,
    stablePort: 5432,
    productionBranch: 'main',
    stagingBranch: 'dev',
    forkFrom: 'dev',
    onSwitch: 'stop',
    resetStagingOnNewFeature: false,
    mainBranch: 'dev',
  })
}

function repo(overrides: Partial<RepoProbe>): RepoProbe {
  return {
    path: '/work/app',
    exists: true,
    config: repoConfig(),
    branch: 'main',
    ...overrides,
  }
}

function known(
  entries: Record<string, ContainerProbe>,
): Map<string, ContainerProbe> {
  return new Map(Object.entries(entries))
}

describe('start-on-login: planLoginStart', () => {
  it("starts the checked-out branch's database for a repo", () => {
    const plan = planLoginStart({
      repos: [repo({ branch: 'feat/x' })],
      containers: [],
      known: known({ 'app__feat-x': { running: false } }),
    })
    assert.deepEqual(plan.start, [{ name: 'app__feat-x', source: '/work/app' }])
    assert.deepEqual(plan.skip, [])
  })

  it('maps the production branch to the base and staging to its DB', () => {
    const plan = planLoginStart({
      repos: [
        repo({ path: '/a', branch: 'main' }),
        repo({
          path: '/b',
          branch: 'dev',
          config: { ...repoConfig(), baseContainer: 'other' },
        }),
      ],
      containers: [],
      known: known({
        app: { running: false },
        other__dev: { running: false },
      }),
    })
    assert.deepEqual(
      plan.start.map((t) => t.name),
      ['app', 'other__dev'],
    )
  })

  it('reports running databases without starting them', () => {
    const plan = planLoginStart({
      repos: [repo({})],
      containers: ['cache'],
      known: known({ app: { running: true }, cache: { running: true } }),
    })
    assert.deepEqual(plan.start, [])
    assert.deepEqual(
      plan.alreadyRunning.map((t) => t.name),
      ['app', 'cache'],
    )
  })

  it('never creates: a missing branch database is skipped with a fix hint', () => {
    const plan = planLoginStart({
      repos: [repo({ branch: 'feat/new' })],
      containers: [],
      known: known({ app: { running: false } }),
    })
    assert.deepEqual(plan.start, [])
    assert.equal(plan.skip.length, 1)
    assert.equal(plan.skip[0].name, 'app__feat-new')
    assert.match(plan.skip[0].reason, /spindb branch sync/)
  })

  it('skips a missing repo, a repo without branch.json, a detached HEAD and a read error', () => {
    const plan = planLoginStart({
      repos: [
        repo({ path: '/gone', exists: false, config: null, branch: null }),
        repo({ path: '/plain', config: null }),
        repo({ path: '/detached', branch: null }),
        repo({ path: '/broken', config: null, error: 'Failed to parse' }),
      ],
      containers: [],
      known: known({ app: { running: false } }),
    })
    assert.deepEqual(plan.start, [])
    assert.deepEqual(
      plan.skip.map((s) => s.source),
      ['/gone', '/plain', '/detached', '/broken'],
    )
    assert.match(plan.skip[0].reason, /remove --repo/)
    assert.match(plan.skip[1].reason, /branch init/)
    assert.match(plan.skip[2].reason, /detached HEAD/)
    assert.equal(plan.skip[3].reason, 'Failed to parse')
  })

  it('skips unknown and unstartable plain containers', () => {
    const plan = planLoginStart({
      repos: [],
      containers: ['gone', 'notes', 'db'],
      known: known({
        notes: { running: false, unstartable: 'file-based' },
        db: { running: false },
      }),
    })
    assert.deepEqual(plan.start, [{ name: 'db', source: 'container' }])
    assert.deepEqual(
      plan.skip.map((s) => [s.name, s.reason.slice(0, 10)]),
      [
        ['gone', 'container '],
        ['notes', 'file-based'],
      ],
    )
  })

  it('starts a database once when both a repo and a plain entry name it', () => {
    const plan = planLoginStart({
      repos: [repo({})],
      containers: ['app'],
      known: known({ app: { running: false } }),
    })
    assert.deepEqual(plan.start, [{ name: 'app', source: '/work/app' }])
  })
})

const LAUNCH: LaunchCommand = {
  node: '/opt/node/bin/node',
  args: ['/opt/spindb & co/bin.js', 'config', 'start-on-login', 'run'],
  env: { SPINDB_HOME: '/home/u/50%$x', PATH: '/opt/node/bin:/usr/bin' },
}

describe('start-on-login: login item generators', () => {
  it('builds a RunAtLoad launchd plist with escaped arguments', () => {
    const plist = launchdPlist(LAUNCH, '/home/u/out.log')
    assert.match(plist, new RegExp(`<string>${LOGIN_ITEM_LABEL}</string>`))
    assert.match(plist, /<key>RunAtLoad<\/key>\n {2}<true\/>/)
    assert.match(plist, /<string>\/opt\/spindb &amp; co\/bin\.js<\/string>/)
    assert.match(plist, /<key>SPINDB_HOME<\/key>/)
    assert.doesNotMatch(plist, /KeepAlive/)
  })

  it('builds a oneshot systemd user unit with quoted, escaped args', () => {
    const unit = systemdUnit(LAUNCH)
    assert.match(unit, /Type=oneshot/)
    assert.match(unit, /RemainAfterExit=yes/)
    assert.match(unit, /KillMode=process/)
    assert.match(unit, /WantedBy=default\.target/)
    assert.match(
      unit,
      /ExecStart="\/opt\/node\/bin\/node" "\/opt\/spindb & co\/bin\.js" "config"/,
    )
    // % and $ would otherwise be expanded by systemd
    assert.match(unit, /Environment="SPINDB_HOME=\/home\/u\/50%%\$x"/)
  })

  it('builds an XDG autostart entry that sets env through env(1)', () => {
    const entry = xdgDesktopEntry(LAUNCH)
    assert.match(entry, /^\[Desktop Entry\]/)
    assert.match(
      entry,
      /Exec="env" "SPINDB_HOME=\/home\/u\/50%%\\\\\$x" "PATH=/,
    )
    assert.match(entry, /"\/opt\/spindb & co\/bin\.js"/)
  })

  it('quotes Windows arguments only when needed', () => {
    const cmd = windowsRunCommand({
      node: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['C:\\spindb\\bin.js', 'config', 'start-on-login', 'run'],
      env: {},
    })
    assert.equal(
      cmd,
      '"C:\\Program Files\\nodejs\\node.exe" C:\\spindb\\bin.js config start-on-login run',
    )
    assert.equal(
      windowsRunCommand({ node: 'n', args: ['a "b"', 'c\\ d\\'], env: {} }),
      'n "a \\"b\\"" "c\\ d\\\\"',
    )
  })
})

describe('start-on-login: missingLaunchPaths', () => {
  it('reports the node binary and absolute args that no longer exist', () => {
    const present = new Set(['/opt/node/bin/node'])
    assert.deepEqual(
      missingLaunchPaths(LAUNCH, (p) => present.has(p)),
      ['/opt/spindb & co/bin.js'],
    )
  })
})
