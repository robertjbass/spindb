/**
 * Unit tests for patchCouchDBConfig's [admins] handling.
 *
 * CouchDB's local.ini is regenerated on every `spindb start`. The cloud
 * (Layerbase Cloud) rotates the admin password in [admins] out-of-band, so the
 * patch MUST preserve an existing admin entry rather than re-assert spindb's
 * own. The old regex captured only the `[admins]` header and appended a second
 * `admin =` line, leaving two conflicting admin passwords - CouchDB then locks
 * the account ("temporarily locked due to multiple authentication failures").
 * These tests pin the preserve-not-duplicate behavior.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  generateCouchDBConfig,
  hasUnhashedAdmin,
  patchCouchDBConfig,
} from '../../engines/couchdb/index'

const adminLines = (config: string): string[] =>
  config.split('\n').filter((l) => /^admin\s*=/.test(l))

describe('patchCouchDBConfig [admins] handling', () => {
  it('preserves an existing admin entry and never duplicates it', () => {
    const existing = [
      '[chttpd]',
      'port = 5984',
      '',
      '[admins]',
      '; CouchDB 3.x requires admin account for privileged API operations',
      'admin = -pbkdf2:sha256-deadbeef,salt,10',
    ].join('\n')

    const patched = patchCouchDBConfig(existing, {
      port: 11500,
      adminUsername: 'admin',
      adminPassword: 'a-different-password',
    })

    const lines = adminLines(patched)
    assert.equal(lines.length, 1, 'must keep exactly one admin line')
    assert.match(
      lines[0],
      /-pbkdf2:sha256-deadbeef/,
      'existing value preserved',
    )
    assert.doesNotMatch(
      patched,
      /a-different-password/,
      'spindb must not re-assert its own password over the cloud-managed one',
    )
  })

  it('preserves an existing admin even when [admins] is the trailing section', () => {
    // Reproduces the original bug: a trailing [admins] section made the old
    // regex (with the `m` flag) match only the header and append a duplicate.
    const existing = [
      '[log]',
      'level = info',
      '',
      '[admins]',
      'admin = cloudpw',
    ].join('\n')
    const patched = patchCouchDBConfig(existing, {
      port: 11500,
      adminUsername: 'admin',
      adminPassword: 'spindbpw',
    })
    assert.equal(adminLines(patched).length, 1)
    assert.match(adminLines(patched)[0], /cloudpw/)
  })

  it('adds the admin under an existing [admins] header that has no entry', () => {
    const existing = ['[admins]', '; placeholder, no admin yet'].join('\n')
    const patched = patchCouchDBConfig(existing, {
      port: 11500,
      adminUsername: 'admin',
      adminPassword: 'freshpw',
    })
    const lines = adminLines(patched)
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^admin = freshpw$/)
  })

  it('creates an [admins] section when none exists', () => {
    const existing = ['[chttpd]', 'port = 5984'].join('\n')
    const patched = patchCouchDBConfig(existing, {
      port: 11500,
      adminUsername: 'admin',
      adminPassword: 'freshpw',
    })
    assert.match(patched, /\[admins\]\nadmin = freshpw/)
    assert.equal(adminLines(patched).length, 1)
  })

  it('still patches the port', () => {
    const existing = ['[chttpd]', 'port = 5984', '[admins]', 'admin = x'].join(
      '\n',
    )
    const patched = patchCouchDBConfig(existing, { port: 11500 })
    assert.match(patched, /^port = 11500$/m)
  })
})

/**
 * Data-path re-pointing (Layerbase C-109, 2026-08-15).
 *
 * generateCouchDBConfig writes `database_dir` / `view_index_dir` as ABSOLUTE
 * paths, and a branch is a byte copy of the container directory - so before this,
 * a branched container's local.ini still named the PARENT's data dir and two
 * CouchDB nodes ran against one set of files. It looked healthy (the branch
 * starts, /_up returns 200) and only showed up as `read_beyond_eof` on the
 * parent's `_dbs.couch` when reading a document through the branch.
 */
describe('patchCouchDBConfig data-path re-pointing', () => {
  const parent = [
    '; SpinDB generated CouchDB configuration',
    '[couchdb]',
    'database_dir = /data/containers/couchdb/parent/data',
    'view_index_dir = /data/containers/couchdb/parent/data',
    '',
    '[chttpd]',
    'port = 5984',
    'bind_address = 127.0.0.1',
    '',
    '[log]',
    'file = /data/containers/couchdb/parent/logs/couchdb.log',
    'level = info',
    '',
    '[admins]',
    'admin = -pbkdf2:sha256-deadbeef,salt,10',
  ].join('\n')

  const BRANCH = '/data/containers/couchdb/branch/data'

  it('re-points both data keys at this container', () => {
    const patched = patchCouchDBConfig(parent, {
      port: 11500,
      dataDir: BRANCH,
    })
    assert.match(patched, new RegExp(`^database_dir = ${BRANCH}$`, 'm'))
    assert.match(patched, new RegExp(`^view_index_dir = ${BRANCH}$`, 'm'))
    assert.doesNotMatch(
      patched,
      /couchdb\/parent\/data/,
      'no key may still point at the parent',
    )
  })

  it('re-points the log file when a logDir is given', () => {
    const patched = patchCouchDBConfig(parent, {
      port: 11500,
      dataDir: BRANCH,
      logDir: '/data/containers/couchdb/branch/logs',
    })
    assert.match(
      patched,
      /^file = \/data\/containers\/couchdb\/branch\/logs\/couchdb\.log$/m,
    )
  })

  it('leaves paths alone when no dataDir is passed (unchanged callers)', () => {
    const patched = patchCouchDBConfig(parent, { port: 11500 })
    assert.match(
      patched,
      /^database_dir = \/data\/containers\/couchdb\/parent\/data$/m,
    )
    assert.match(patched, /^port = 11500$/m)
  })

  it('inserts the keys into a hand-written config that lacks them', () => {
    const handWritten = ['[chttpd]', 'port = 5984'].join('\n')
    const patched = patchCouchDBConfig(handWritten, {
      port: 11500,
      dataDir: BRANCH,
    })
    assert.match(patched, /^\[couchdb\]$/m)
    assert.match(patched, new RegExp(`^database_dir = ${BRANCH}$`, 'm'))
    assert.match(patched, new RegExp(`^view_index_dir = ${BRANCH}$`, 'm'))
    assert.match(patched, /^port = 11500$/m, 'the port patch still applies')
  })

  it('still preserves the existing admin entry while re-pointing paths', () => {
    // The two behaviours must not interfere: path re-pointing is new, admin
    // preservation is the reason this function exists at all.
    const patched = patchCouchDBConfig(parent, {
      port: 11500,
      dataDir: BRANCH,
      adminUsername: 'admin',
      adminPassword: 'a-different-password',
    })
    assert.equal(adminLines(patched).length, 1)
    assert.match(patched, /-pbkdf2:sha256-deadbeef/)
    assert.match(patched, new RegExp(`^database_dir = ${BRANCH}$`, 'm'))
  })

  it('is idempotent across repeated starts', () => {
    const once = patchCouchDBConfig(parent, { port: 11500, dataDir: BRANCH })
    const twice = patchCouchDBConfig(once, { port: 11500, dataDir: BRANCH })
    assert.equal(once, twice)
  })
})

/**
 * Log writer.
 *
 * CouchDB's default log writer is stderr, and spindb spawns the server with
 * stderr set to 'ignore' - so a config that names a `[log] file` but never sets
 * `writer = file` sends every line to /dev/null. That is why the query-server
 * 500s on `_users` writes left no trace anywhere. New configs declare the
 * writer, and an older container's config gains it on its next start.
 */
describe('CouchDB [log] writer', () => {
  it('generateCouchDBConfig declares writer = file', () => {
    const config = generateCouchDBConfig({
      port: 5984,
      dataDir: '/c/data',
      logDir: '/c/log',
    })
    assert.match(config, /^writer = file$/m)
    assert.match(config, /^file = \/c\/log\/couchdb\.log$/m)
    // The writer must sit inside [log], before the next section.
    const logSection = config.split('[log]')[1].split('\n[')[0]
    assert.match(logSection, /^writer = file$/m)
  })

  it('adds writer = file to an older container config that lacks it', () => {
    const existing = [
      '[chttpd]',
      'port = 5984',
      '',
      '[log]',
      'file = /c/log/couchdb.log',
      'level = info',
    ].join('\n')

    const patched = patchCouchDBConfig(existing, { port: 11500 })
    assert.match(patched, /\[log\]\nwriter = file\n/)
    assert.equal(
      patched.split('\n').filter((l) => /^writer =/.test(l)).length,
      1,
    )
  })

  it('is idempotent - a second start adds no second writer line', () => {
    const existing = ['[log]', 'file = /c/log/couchdb.log'].join('\n')
    const once = patchCouchDBConfig(existing, { port: 11500 })
    const twice = patchCouchDBConfig(once, { port: 11500 })
    assert.equal(once, twice)
    assert.equal(once.split('\n').filter((l) => /^writer =/.test(l)).length, 1)
  })

  it('leaves a deliberate writer choice alone', () => {
    const existing = ['[log]', 'writer = stderr', 'level = debug'].join('\n')
    const patched = patchCouchDBConfig(existing, { port: 11500 })
    assert.match(patched, /^writer = stderr$/m)
    assert.doesNotMatch(patched, /^writer = file$/m)
  })

  it('creates a [log] section when the config has none and a logDir is known', () => {
    const existing = ['[chttpd]', 'port = 5984'].join('\n')
    const patched = patchCouchDBConfig(existing, {
      port: 11500,
      dataDir: '/c/data',
      logDir: '/c/log',
    })
    assert.match(patched, /^\[log\]$/m)
    assert.match(patched, /^writer = file$/m)
    assert.match(patched, /^file = \/c\/log\/couchdb\.log$/m)
  })

  it('adds no [log] section when no logDir is known', () => {
    const existing = ['[chttpd]', 'port = 5984'].join('\n')
    const patched = patchCouchDBConfig(existing, { port: 11500 })
    assert.doesNotMatch(patched, /\[log\]/)
  })
})

describe('hasUnhashedAdmin', () => {
  const ini = [
    '[chttpd]',
    'require_valid_user = true',
    '',
    '[admins]',
    '; CouchDB 3.x requires admin account for privileged API operations',
    'newadmin = plainpw',
    'admin = -pbkdf2:sha256-6db893ca9ea6,abc,600000',
    'legacy = -pbkdf2-abc,def,10',
    '',
    '[log]',
    'newadmin = not-an-admin-line',
  ].join('\n')

  it('flags an admin CouchDB has not hashed yet', () => {
    assert.equal(hasUnhashedAdmin(ini, 'newadmin'), true)
  })

  it('treats hashed admins as ready', () => {
    assert.equal(hasUnhashedAdmin(ini, 'admin'), false)
    assert.equal(hasUnhashedAdmin(ini, 'legacy'), false)
  })

  it('ignores users outside [admins] and missing sections', () => {
    assert.equal(hasUnhashedAdmin(ini, 'someone'), false)
    assert.equal(hasUnhashedAdmin('[chttpd]\nport = 1', 'admin'), false)
  })

  it('reads an [admins] section at the end of the file', () => {
    assert.equal(hasUnhashedAdmin('[admins]\nadmin = admin\n', 'admin'), true)
  })
})

describe('CouchDB [log] level', () => {
  it('generates level = warning', () => {
    const config = generateCouchDBConfig({
      port: 5984,
      dataDir: '/data',
      logDir: '/logs',
    })
    assert.match(config, /^level = warning$/m)
    assert.doesNotMatch(config, /^level = info$/m)
  })

  it('moves the old generated info level to warning on start', () => {
    const existing =
      '[chttpd]\nport = 5984\n\n[log]\nwriter = file\nfile = /logs/couchdb.log\nlevel = info\n\n[admins]\nadmin = x\n'
    const patched = patchCouchDBConfig(existing, { port: 5984 })
    assert.match(
      patched,
      /\[log\]\nwriter = file\nfile = \/logs\/couchdb.log\nlevel = warning\n/,
    )
  })

  it('keeps a level the user chose and info keys outside [log]', () => {
    const existing = '[log]\nlevel = debug\n\n[other]\nlevel = info\n'
    const patched = patchCouchDBConfig(existing, { port: 5984 })
    assert.match(patched, /^level = debug$/m)
    assert.match(patched, /\[other\]\nlevel = info/)
  })
})
