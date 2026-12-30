/**
 * Copies stored procedures, functions and scheduled events from a remote
 * MySQL-family source, after its tables and rows have been restored.
 *
 * They are kept out of the main dump on purpose. `--events` makes that dump
 * fail for a login without the EVENT privilege, and one routine the target
 * cannot parse stops the restore before the rows are loaded. Here every object
 * is created by itself, so a failure costs that one object and becomes a
 * warning. Nothing in this file throws to its caller.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { describeThrown, logDebug } from './error-handler'
import { MysqlImportDefiners } from './mysql-import-definers'
import { platformService } from './platform-service'
import { trackDumpProcess } from './temp-dump-cleanup'
import {
  createMariaDbDumpNormalizer,
  type NormalizedDumpLine,
  type QuoteState,
} from '../engines/mysql/dump-normalize'

// The data is already in place, so this step must not hold up a caller that
// works to a deadline.
const TOTAL_TIMEOUT_MS = 180_000
const LIST_TIMEOUT_MS = 30_000
const DUMP_TIMEOUT_MS = 60_000
const CREATE_TIMEOUT_MS = 30_000
// Not part of the total: a routine that must go is removed even when time is up.
const REMOVE_TIMEOUT_MS = 15_000

const MAX_NAMES = 20
const MAX_REASON = 300

const READ_ADVICE =
  'Use a login that created them, or one with SHOW_ROUTINE (MySQL) or SELECT on mysql.proc (MariaDB).'

export type MysqlServerLogin = {
  host: string
  port: string
  user: string
  password?: string
  database: string
}

export type StoredCodeCopy = {
  source: MysqlServerLogin
  target: MysqlServerLogin
  /** The mysqldump or mariadb-dump that made the main dump. */
  dumpPath: string
  /** Flags every client of `dumpPath`'s package needs, such as --plugin-dir. */
  sourceClientArgs?: string[]
  /** Flags only `dumpPath` needs. */
  dumpArgs?: string[]
  targetClientPath: string
  isMariaDbTarget: boolean
  /** The same line conversion the main dump got. */
  normalizeLine?: (line: string, state: QuoteState) => NormalizedDumpLine
}

type CodeKind = 'procedure' | 'function' | 'package' | 'package body' | 'event'

export type StoredObject = {
  kind: CodeKind
  name: string
  /** The session settings the object was created with, as dumped. */
  settings: string[]
  create: string
  /** An event that was switched on at the source. */
  wasEnabled: boolean
}

type Listed = { kind: CodeKind; name: string }

type SourceListing = {
  routines: Listed[] | null
  events: Listed[] | null
  /** The login may see every routine, so an empty list means there are none. */
  seesAllRoutines: boolean
  error: string
}

type Failure = Listed & { reason: string }

// A table with this name makes the dump tool skip its walk over every real
// table, which takes four queries each. It reports the missing table and, with
// --force, goes on to the routines and events.
const NO_TABLE = '__spindb_no_table__'

const SETTING =
  /^\/\*!50003 SET (sql_mode|character_set_client|collation_connection|time_zone)\s*=\s*(\w+|'[\w,:+/ -]*')\s*\*\/ ;;?$/
const ROUTINE_START = /^CREATE /
const EVENT_START = /^\/\*!50106 CREATE\*\//
const ROUTINE_END = /^\/\*!50003 SET sql_mode\s*=\s*@saved_sql_mode \*\/ ;$/
const EVENT_END = /^\/\*!50003 SET time_zone\s*=\s*@saved_time_zone \*\/ ;;?$/

const ALREADY_EXISTS = /^ERROR (?:1304|1537)\b/m

const QUOTED_NAME = '(`(?:[^`]|``)+`|"(?:[^"]|"")+")'
const ROUTINE_HEADER = new RegExp(
  `^CREATE (?:OR REPLACE )?(?:DEFINER=.+? )?(?:AGGREGATE )?(PROCEDURE|FUNCTION|PACKAGE BODY|PACKAGE) ${QUOTED_NAME}`,
)
const WRAPPED_EVENT =
  /^\/\*!50106 CREATE\*\/ (?:\/\*!50117 (DEFINER=.+?)\*\/ )?\/\*!50106 (EVENT [\s\S]+?)\s*\*\/$/
const EVENT_HEADER = new RegExp(
  `^(CREATE (?:DEFINER=.+? )?EVENT ${QUOTED_NAME} ON SCHEDULE [\\s\\S]+? ON COMPLETION (?:NOT )?PRESERVE )(ENABLE|DISABLE ON SLAVE|DISABLE ON REPLICA|DISABLE)\\b`,
)

function unquote(quoted: string): string {
  const mark = quoted[0]
  const name = quoted.slice(1, -1).replaceAll(mark + mark, mark)
  return Buffer.from(name, 'latin1').toString('utf8')
}

function quoteName(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``
}

function parseRoutine(create: string): Omit<StoredObject, 'settings'> | null {
  const header = ROUTINE_HEADER.exec(create)
  if (!header) return null
  return {
    kind: header[1].toLowerCase() as CodeKind,
    name: unquote(header[2]),
    create,
    wasEnabled: false,
  }
}

/**
 * The version comments around an event end at the first comment in its body, so
 * they are removed. The event is created switched off: the source may still be
 * in use, and an event that runs on both servers does its work twice.
 */
function parseEvent(dumped: string): Omit<StoredObject, 'settings'> | null {
  const wrapped = WRAPPED_EVENT.exec(dumped)
  if (!wrapped) return null
  const [, definer, event] = wrapped
  const create = `CREATE ${definer ? `${definer} ` : ''}${event}`
  const header = EVENT_HEADER.exec(create)
  if (!header) return null
  return {
    kind: 'event',
    name: unquote(header[2]),
    create: `${header[1]}DISABLE${create.slice(header[0].length)}`,
    wasEnabled: header[3] === 'ENABLE',
  }
}

/**
 * Take a routines-and-events dump apart. Newer versions of mariadb-dump end the
 * `;;` delimiter after every event, older ones and mysqldump after the last. The text is latin1, so that a body in
 * any character set keeps its bytes.
 *
 * `ALTER DATABASE` lines are left out: they name the source database, which can
 * be another database on the target.
 */
export function parseStoredCodeDump(dump: string): StoredObject[] {
  const lines = dump.split(/\r?\n/)
  const objects: StoredObject[] = []
  let settings = new Map<string, string>()

  for (let at = 0; at < lines.length; at++) {
    const setting = SETTING.exec(lines[at])
    if (setting) {
      settings.set(
        setting[1],
        `/*!50003 SET ${setting[1]} = ${setting[2]} */ ;`,
      )
      continue
    }
    const isEvent = EVENT_START.test(lines[at])
    if (!isEvent && !ROUTINE_START.test(lines[at])) continue

    let end = at + 1
    while (
      end < lines.length &&
      !(isEvent && EVENT_END.test(lines[end])) &&
      !(
        lines[end] === 'DELIMITER ;' &&
        (isEvent ? EVENT_END : ROUTINE_END).test(lines[end + 1] ?? '')
      )
    ) {
      end++
    }
    // A dump that was cut off
    if (end >= lines.length) break

    const text = lines
      .slice(at, end)
      .join('\n')
      .replace(/\s*;;\s*$/, '')
    const parsed = isEvent ? parseEvent(text) : parseRoutine(text)
    if (parsed) objects.push({ ...parsed, settings: [...settings.values()] })
    settings = new Map()
    at = end
  }
  return objects
}

/**
 * SQL `LIKE`. Not a RegExp: the pattern comes from the source server, and one
 * with many `%` would make a RegExp run for minutes.
 */
function matchesLike(text: string, pattern: string): boolean {
  const tokens = pattern.match(/\\[%_\\]|[\s\S]/g) ?? []
  let at = 0
  let token = 0
  let lastPercent = -1
  let retryAt = 0
  while (at < text.length) {
    const wanted = tokens[token]
    if (wanted === '%') {
      lastPercent = token++
      retryAt = at
    } else if (
      wanted !== undefined &&
      (wanted === '_' || wanted.at(-1) === text[at])
    ) {
      token++
      at++
    } else if (lastPercent !== -1) {
      token = lastPercent + 1
      at = ++retryAt
    } else {
      return false
    }
  }
  return tokens.slice(token).every((rest) => rest === '%')
}

/**
 * Whether these `SHOW GRANTS` lines let the login see every routine of a
 * database. The server leaves out the ones it may not see without an error.
 */
export function grantsShowAllRoutines(
  grants: string[],
  database: string,
): boolean {
  return grants.some((grant) => {
    const match =
      /^GRANT (.+) ON (?:(\*)\.\*|(?:`((?:[^`]|``)+)`|"((?:[^"]|"")+)")\.\*) TO /.exec(
        grant,
      )
    if (!match) return false
    const [, list, global, backticked, doubleQuoted] = match
    const privileges = list.split(', ')
    const enough = [
      'ALL PRIVILEGES',
      'EXECUTE',
      'CREATE ROUTINE',
      'ALTER ROUTINE',
      'SHOW CREATE ROUTINE',
    ]
    if (global) enough.push('SELECT', 'SHOW_ROUTINE')
    if (!privileges.some((name) => enough.includes(name))) return false
    if (global) return true

    // A database in a grant is a LIKE pattern.
    const pattern =
      backticked?.replaceAll('``', '`') ??
      doubleQuoted?.replaceAll('""', '"') ??
      ''
    return matchesLike(database, pattern)
  })
}

class ClientTimeout extends Error {}

type ClientResult = { code: number | null; stdout: string; stderr: string }

function runClient(options: {
  path: string
  args: string[]
  password?: string
  input?: Buffer
  timeoutMs: number
}): Promise<ClientResult> {
  const { path, args, password, input, timeoutMs } = options
  const env = { ...process.env }
  if (password) env.MYSQL_PWD = password
  else delete env.MYSQL_PWD

  return new Promise((resolve, reject) => {
    if (timeoutMs <= 0) {
      reject(new Error('Not tried, because this step took too long'))
      return
    }
    const proc = spawn(path, args, { stdio: ['pipe', 'pipe', 'pipe'], env })
    const untrack = trackDumpProcess(proc)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      proc.kill('SIGKILL')
    }, timeoutMs)
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    proc.stdout.on('data', (data: Buffer) => stdout.push(data))
    proc.stderr.on('data', (data: Buffer) => stderr.push(data))
    // A client that stopped at an error no longer reads; stderr says why.
    proc.stdin.on('error', () => {})
    proc.stdin.end(input)
    proc.on('error', (error) => {
      clearTimeout(timer)
      untrack()
      reject(error)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      untrack()
      if (timedOut) {
        reject(
          new ClientTimeout(
            `No answer within ${Math.ceil(timeoutMs / 1000)} s`,
          ),
        )
        return
      }
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString('latin1'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    })
  })
}

function shorten(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON)}...` : line
}

/** The server's own error, without the line number of a script nobody sees. */
function serverError(result: ClientResult): string {
  const lines = result.stderr.split('\n').filter((line) => line.trim())
  // MariaDB repeats the failed statement above the error.
  const at = lines.findIndex((line) => /^ERROR \d+/.test(line))
  const text = at === -1 ? lines.at(-1) : lines.slice(at).join(' ')
  return shorten(
    text?.replace(/ at line \d+(?=(?: in file: '[^']*')?:)/, '') ??
      `the client exited with code ${result.code}`,
  )
}

/** Why a statement failed, or null when it worked. */
async function problemOf(
  run: () => Promise<ClientResult>,
): Promise<string | null> {
  try {
    const result = await run()
    return result.code === 0 ? null : serverError(result)
  } catch (error) {
    return shorten(describeThrown(error).message)
  }
}

function loginArgs(login: MysqlServerLogin): string[] {
  return ['-h', login.host, '-P', login.port, '-u', login.user]
}

// Sections in order of how unlikely they are to be refused: the client stops at
// the first error. Unlike information_schema, SHOW EVENTS fails for a login
// that may not see events. Names are hex, so any character is safe.
const LIST_SQL = [
  "SELECT '@grants'",
  'SHOW GRANTS',
  "SELECT '@routines'",
  'SELECT ROUTINE_TYPE, HEX(ROUTINE_NAME) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()',
  "SELECT '@check'",
  'SHOW EVENTS',
  "SELECT '@events'",
  "SELECT 'EVENT', HEX(EVENT_NAME) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()",
  "SELECT '@end'",
].join('; ')

function parseListing(stdout: string, database: string): SourceListing {
  const sections = new Map<string, string[]>()
  let current: string[] = []
  for (const line of stdout.split(/\r?\n/)) {
    if (/^@(?:grants|routines|check|events|end)$/.test(line)) {
      current = []
      sections.set(line, current)
    } else if (line) current.push(line)
  }
  // A section is complete once the next one has started.
  const read = (section: string, next: string): Listed[] | null =>
    sections.has(next)
      ? (sections.get(section) ?? []).flatMap((line) => {
          const match = /^([A-Z ]+)\t([0-9A-F]+)$/.exec(line)
          return match
            ? {
                kind: match[1].toLowerCase() as CodeKind,
                name: Buffer.from(match[2], 'hex').toString('utf8'),
              }
            : []
        })
      : null

  return {
    routines: read('@routines', '@check'),
    events: read('@events', '@end'),
    seesAllRoutines: grantsShowAllRoutines(
      sections.get('@grants') ?? [],
      database,
    ),
    error: '',
  }
}

async function listSource(
  copy: StoredCodeCopy,
  timeoutMs: number,
): Promise<SourceListing> {
  const { source, dumpPath } = copy
  const ext = platformService.getExecutableExtension()
  const clientPath = ['mariadb', 'mysql']
    .map((tool) => join(dirname(dumpPath), `${tool}${ext}`))
    .find((path) => existsSync(path))
  if (!clientPath) throw new Error(`No client found beside ${dumpPath}`)

  const result = await runClient({
    path: clientPath,
    args: [
      ...loginArgs(source),
      ...(copy.sourceClientArgs ?? []),
      '--batch',
      '--raw',
      '--skip-column-names',
      `--database=${source.database}`,
      '-e',
      LIST_SQL,
    ],
    password: source.password,
    timeoutMs,
  })
  return {
    ...parseListing(result.stdout, source.database),
    error: result.code === 0 ? '' : serverError(result),
  }
}

async function dumpSource(
  copy: StoredCodeCopy,
  options: { routines: boolean; events: boolean; timeoutMs: number },
): Promise<{ objects: StoredObject[]; error: string }> {
  const { source, dumpPath } = copy
  // The exit code says nothing here: NO_TABLE alone makes it 6. What is missing
  // is found by comparing with the list.
  const result = await runClient({
    path: dumpPath,
    args: [
      ...loginArgs(source),
      ...(copy.sourceClientArgs ?? []),
      ...(copy.dumpArgs ?? []),
      '--force',
      '--single-transaction', // Never lock the source
      '--no-tablespaces', // Needs the PROCESS privilege
      '--no-create-info',
      '--no-data',
      '--skip-triggers', // Already in the main dump
      ...(options.routines ? ['--routines'] : []),
      ...(options.events ? ['--events'] : []),
      '--',
      source.database,
      NO_TABLE,
    ],
    password: source.password,
    timeoutMs: options.timeoutMs,
  })
  const lines = result.stderr
    .split('\n')
    .filter((line) => line.trim() && !line.includes(NO_TABLE))
  return {
    objects: parseStoredCodeDump(result.stdout),
    error: lines.some((line) => line.includes('insufficient privileges'))
      ? `this login may not read their definitions. ${READ_ADVICE}`
      : shorten(lines.at(-1) ?? 'their definitions are not in the dump'),
  }
}

/**
 * The script that creates one object, converted like the main dump. Null when
 * its text cannot be sent as exactly one statement.
 *
 * The text comes from the source server and runs here as the administrator:
 * - The delimiter is random, so nothing in the text can end the statement.
 * - The client also obeys the word `delimiter` in the middle of a statement,
 *   so text that has it is refused. Callers run the client in binary mode,
 *   which turns off its other commands (`\\!`, `source`).
 *
 * A `;` can still start a second statement, because the client allows several
 * in one query. No real server stores such a routine, and a fake one already
 * writes the main dump.
 */
export async function buildCreateScript(
  object: StoredObject,
  options: { normalizeLine?: StoredCodeCopy['normalizeLine'] } = {},
): Promise<Buffer | null> {
  const { normalizeLine } = options
  if (/delimiter\s/i.test([...object.settings, object.create].join('\n')))
    return null
  // Clients cut a delimiter off after 16 characters.
  const mark = `q${randomUUID().replaceAll('-', '').slice(0, 14)}`
  let lines = [
    ...object.settings,
    `DELIMITER ${mark}`,
    ...object.create.split('\n'),
    mark,
    'DELIMITER ;',
    '',
  ]
  if (normalizeLine) {
    const normalizer = createMariaDbDumpNormalizer(normalizeLine)
    lines = lines.flatMap((line) => normalizer.next(line).line ?? [])
  }
  const chunks: Buffer[] = []
  const script = Buffer.from(lines.join('\n'), 'latin1')
  for await (const chunk of Readable.from([script]).pipe(
    new MysqlImportDefiners(),
  )) {
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

const KIND_LABELS: Record<CodeKind, [one: string, many: string]> = {
  procedure: ['stored procedure', 'stored procedures'],
  function: ['stored function', 'stored functions'],
  package: ['package', 'packages'],
  'package body': ['package body', 'package bodies'],
  event: ['scheduled event', 'scheduled events'],
}

function capped(items: string[]): string {
  const more = items.length - MAX_NAMES
  return more > 0
    ? `${items.slice(0, MAX_NAMES).join(', ')} and ${more} more`
    : items.join(', ')
}

function countOf(kind: CodeKind, count: number): string {
  return `${count} ${KIND_LABELS[kind][count === 1 ? 0 : 1]}`
}

/** One warning per kind, naming the objects. */
function describeByKind<T extends Listed>(
  objects: T[],
  describe: (count: string, objects: T[]) => string,
): string[] {
  return [...new Set(objects.map((object) => object.kind))].map((kind) => {
    const ofKind = objects.filter((object) => object.kind === kind)
    return describe(countOf(kind, ofKind.length), ofKind)
  })
}

function describeEnabledEvents(
  events: StoredObject[],
  isMariaDbTarget: boolean,
): string[] {
  if (events.length === 0) return []
  const names = events.map((event) => quoteName(event.name))
  return [
    `${countOf('event', events.length)} copied but switched off, so that nothing runs on both servers: ${capped(names)}. ` +
      `Switch one on with: ALTER EVENT ${names[0]} ENABLE` +
      (isMariaDbTarget
        ? '. MariaDB runs events only while event_scheduler is ON.'
        : ''),
  ]
}

/** The warning for a step that could not even start. */
export function storedCodeNotCopied(error: unknown): string {
  return `Stored procedures, functions and scheduled events of the source were not copied (${shorten(describeThrown(error).message)})`
}

/** Returns what the user has to know; an empty list means all was copied. */
export async function copyStoredCode(copy: StoredCodeCopy): Promise<string[]> {
  const warnings: string[] = []
  const deadline = Date.now() + TOTAL_TIMEOUT_MS
  const timeLeft = (limit: number) => Math.min(limit, deadline - Date.now())

  let listing: SourceListing
  try {
    listing = await listSource(copy, timeLeft(LIST_TIMEOUT_MS))
  } catch (error) {
    listing = {
      routines: null,
      events: null,
      seesAllRoutines: false,
      error: shorten(describeThrown(error).message),
    }
  }
  const { routines, events } = listing
  if (!routines) {
    warnings.push(
      `Stored procedures and functions could not be read from the source, so any it has were not copied (${listing.error})`,
    )
  } else if (!listing.seesAllRoutines) {
    warnings.push(
      routines.length === 0
        ? `Stored procedures and functions could not be read from the source, so any it has were not copied: this login may not see them. ${READ_ADVICE}`
        : `This login may not see every stored procedure and function of the source, so some may be missing. ${READ_ADVICE}`,
    )
  }
  if (!events) {
    warnings.push(
      `Scheduled events could not be read from the source, so any it has were not copied (${listing.error})`,
    )
  }

  const listed = [...(routines ?? []), ...(events ?? [])]
  if (listed.length === 0) return warnings

  let objects: StoredObject[] = []
  let dumpError: string
  try {
    const dump = await dumpSource(copy, {
      routines: !!routines?.length,
      events: !!events?.length,
      timeoutMs: timeLeft(DUMP_TIMEOUT_MS),
    })
    objects = dump.objects
    dumpError = dump.error
  } catch (error) {
    dumpError = shorten(describeThrown(error).message)
  }

  const keyOf = (object: Listed) => `${object.kind} ${object.name}`
  const dumped = new Set(objects.map(keyOf))
  const unread = listed.filter((object) => !dumped.has(keyOf(object)))
  const failures: Failure[] = []

  const enabledEvents: StoredObject[] = []
  for (const object of objects) {
    const run = (input: Buffer, timeoutMs = timeLeft(CREATE_TIMEOUT_MS)) =>
      runClient({
        path: copy.targetClientPath,
        args: [
          ...loginArgs(copy.target),
          '--default-character-set=utf8mb4',
          '--comments', // Else the client strips them from the body
          '--binary-mode', // No client commands from the text
          `--database=${copy.target.database}`,
        ],
        password: copy.target.password,
        input,
        timeoutMs,
      })
    const fail = (reason: string) => failures.push({ ...object, reason })
    try {
      // Its owner is now the administrator, so it must run with the rights of
      // whoever calls it. Packages have no ALTER to say so. An event gets the
      // user who switches it on as its owner.
      if (object.kind === 'package' || object.kind === 'package body') {
        fail('create it on the target yourself')
        continue
      }
      const script = await buildCreateScript(object, copy)
      if (!script) {
        fail('its text contains the word DELIMITER')
        continue
      }
      const result = await run(script)
      if (ALREADY_EXISTS.test(result.stderr)) {
        fail('the target already has one, which was kept')
        continue
      }
      if (result.code !== 0) {
        fail(serverError(result))
        continue
      }
      if (object.kind === 'event') {
        if (object.wasEnabled) enabledEvents.push(object)
        continue
      }
      const target = `${object.kind.toUpperCase()} ${quoteName(object.name)}`
      const problem = await problemOf(() =>
        run(Buffer.from(`ALTER ${target} SQL SECURITY INVOKER;`)),
      )
      if (problem) {
        // It would run with the administrator's rights for whoever calls it.
        const drop = `DROP ${target};`
        const left = await problemOf(() =>
          run(Buffer.from(drop), REMOVE_TIMEOUT_MS),
        )
        fail(
          left
            ? `${problem}; it may still be on the target with administrator rights, so remove it with ${drop}`
            : problem,
        )
      }
    } catch (error) {
      const reason = shorten(describeThrown(error).message)
      fail(
        error instanceof ClientTimeout
          ? `${reason}; check whether the target has it, because it would run with administrator rights`
          : reason,
      )
    }
  }

  logDebug('Copied stored code from the remote source', {
    listed: listed.length,
    dumped: objects.length,
    unread: unread.length,
    failed: failures.length,
  })
  return [
    ...warnings,
    ...describeByKind(
      unread,
      (count, objects) =>
        `${count} could not be read from the source, so not copied: ${capped(objects.map((object) => quoteName(object.name)))} (${dumpError})`,
    ),
    ...describeByKind(
      failures,
      (count, objects) =>
        `${count} could not be created: ${capped(objects.map((object) => `${quoteName(object.name)} (${object.reason})`))}`,
    ),
    ...describeEnabledEvents(enabledEvents, copy.isMariaDbTarget),
  ]
}
