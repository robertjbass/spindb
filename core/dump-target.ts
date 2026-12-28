/**
 * Finds a SQL dump that writes to a database other than the one being restored.
 *
 * `pg_dump --create` and `mysqldump --databases` switch to the databases they
 * were made from, and a hand-written file can name another database in any
 * statement. Restoring one would change a database nobody asked to change.
 */

import { assertBackupIncludesAttachments } from '../engines/couchdb/restore'
import { BACKUP_HEADER } from '../engines/clickhouse/backup'
import { createReadStream } from 'fs'
import { StringDecoder } from 'string_decoder'
import { createGunzip } from 'zlib'
import { Engine } from '../types'
import { ErrorCodes, SpinDBError } from './error-handler'

type Dialect = 'postgresql' | 'cockroachdb' | 'mysql' | 'clickhouse'

const DIALECTS: Partial<Record<Engine, Dialect>> = {
  [Engine.PostgreSQL]: 'postgresql',
  [Engine.CockroachDB]: 'cockroachdb',
  [Engine.MySQL]: 'mysql',
  [Engine.MariaDB]: 'mysql',
  [Engine.ClickHouse]: 'clickhouse',
}

// One name, quoted or not. Each use adds three groups, one of which matches.
const NAME = '(?:`([^`]+)`|"([^"]+)"|([^\\s;,.()`"\']+))'
const DATABASE_DDL = new RegExp(
  `^(?:CREATE|DROP|ALTER)\\s+(?:DATABASE|SCHEMA)\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?${NAME}`,
  'i',
)
// ALTER is left out: it changes a setting, not data, and has other forms.
const POSTGRES_DATABASE_DDL = new RegExp(
  `^(?:CREATE|DROP)\\s+DATABASE\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?${NAME}`,
  'i',
)
const USE = new RegExp(`^USE\\s+(?:DATABASE\\s+)?${NAME}`, 'i')
const SET_DATABASE = new RegExp(
  `^SET\\s+(?:SESSION\\s+)?DATABASE\\s*(?:=|TO)\\s*(?:'([^']+)'|${NAME})`,
  'i',
)
const PSQL_CONNECT = /^\\c(?:onnect)?\s+(?:-\S+\s+)*(?:"([^"]+)"|(\S+))/

// psql commands that send the statement typed so far, as `;` does.
const PSQL_SEND =
  /^\\(?:;|(?:g|gx|gset|gexec|gdesc|crosstabview|watch)(?![A-Za-z_]))/
const PSQL_RESET = /^\\r(?:eset)?(?=\s|\\|$)/

// Everything between the verb and the object a statement changes.
const CHANGES =
  '^(?:(?:CREATE|DROP|ALTER|RENAME)\\b[^(]*?\\b(?:TABLE|VIEW|TRIGGER|PROCEDURE|FUNCTION|EVENT|SEQUENCE|DICTIONARY)|' +
  '(?:INSERT|REPLACE|UPSERT|UPDATE|DELETE|TRUNCATE|LOCK))\\s+' +
  '(?:(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY|QUICK|IGNORE|INTO|FROM|TABLES?|IF|NOT|EXISTS)\\s+)*'
const TWO_PART = new RegExp(`${CHANGES}${NAME}\\s*\\.\\s*${NAME}`, 'i')
// `a.b` is schema.table in CockroachDB, so only three parts name a database.
const THREE_PART = new RegExp(
  `${CHANGES}${NAME}\\s*\\.\\s*${NAME}\\s*\\.\\s*${NAME}`,
  'i',
)

// These can name several objects, so every name in them counts.
const NAMES_A_LIST = /^\s*(?:DROP|TRUNCATE|LOCK|RENAME)\s/i
const EVERY_TWO_PART = new RegExp(`${NAME}\\s*\\.\\s*${NAME}`, 'g')
const EVERY_THREE_PART = new RegExp(
  `${NAME}\\s*\\.\\s*${NAME}\\s*\\.\\s*${NAME}`,
  'g',
)

const STATEMENT_PATTERNS: Record<Dialect, RegExp[]> = {
  postgresql: [POSTGRES_DATABASE_DDL],
  cockroachdb: [POSTGRES_DATABASE_DDL, USE, SET_DATABASE, THREE_PART],
  mysql: [DATABASE_DDL, USE, TWO_PART],
  clickhouse: [POSTGRES_DATABASE_DDL, USE, TWO_PART],
}

const UPDATE_TOKEN = /`[^`]*`|"(?:[^"\\]|\\.)*"|[\w$\u0080-\uffff]+|[^\s]/g
// What can follow a table in a list of tables without being its alias.
const NOT_AN_ALIAS =
  /^(?:INNER|CROSS|LEFT|RIGHT|NATURAL|JOIN|STRAIGHT_JOIN|ON|USING|SET|USE|IGNORE|FORCE|PARTITION|FOR)$/i

/**
 * The databases a MySQL `UPDATE a JOIN other.b ... SET b.x = 1` changes. Only a
 * qualified column tells which table changes, so a bare one names nothing.
 */
function databasesUpdated(statement: string): string[] {
  if (!/^UPDATE\s/i.test(statement)) return []
  const tokens = statement.slice(0, UPDATE_LENGTH).match(UPDATE_TOKEN) ?? []
  const isName = (token: string | undefined) =>
    token !== undefined && /^[`"\w$\u0080-\uffff]/.test(token)
  const unquote = (token: string) => token.replace(/^([`"])(.*)\1$/s, '$2')

  /** The parts of the dotted name at `from`. */
  function nameAt(from: number): string[] {
    const parts: string[] = []
    for (let i = from; isName(tokens[i]); i += 2) {
      parts.push(unquote(tokens[i]))
      if (tokens[i + 1] !== '.') break
    }
    return parts
  }

  // Table or alias to database. Undefined for this database, and for a name
  // used twice, which cannot be told apart.
  const databaseOf = new Map<string, string | undefined>()
  // For each open parenthesis, whether it holds a list of tables.
  const holdsTables = [true]
  let expectsTable = true
  let at = 1
  while (/^(?:LOW_PRIORITY|IGNORE)$/i.test(tokens[at] ?? '')) at++
  for (; at < tokens.length; at++) {
    const token = tokens[at]
    if (token === '(') {
      holdsTables.push(expectsTable && !/^SELECT$/i.test(tokens[at + 1] ?? ''))
      expectsTable = holdsTables[holdsTables.length - 1]
    } else if (token === ')') {
      holdsTables.pop()
      expectsTable = false
    } else if (token === ',') {
      expectsTable = holdsTables[holdsTables.length - 1] ?? false
    } else if (holdsTables.length === 1 && /^SET$/i.test(token)) {
      break
    } else if (/^(?:STRAIGHT_)?JOIN$/i.test(token)) {
      expectsTable = holdsTables[holdsTables.length - 1] ?? false
    } else if (expectsTable && isName(token)) {
      expectsTable = false
      const parts = nameAt(at)
      at += parts.length * 2 - 2
      let alias = parts[parts.length - 1]
      const next = /^AS$/i.test(tokens[at + 1] ?? '') ? at + 2 : at + 1
      if (isName(tokens[next]) && !NOT_AN_ALIAS.test(tokens[next])) {
        alias = unquote(tokens[next])
        at = next
      }
      const isRepeated = databaseOf.has(alias)
      databaseOf.set(
        alias,
        isRepeated || parts.length < 2 ? undefined : parts[0],
      )
    }
  }

  const changed: string[] = []
  let depth = 0
  let expectsColumn = true
  for (at++; at < tokens.length; at++) {
    const token = tokens[at]
    if (expectsColumn) {
      expectsColumn = false
      const parts = nameAt(at)
      const database =
        parts.length === 3
          ? parts[0]
          : parts.length === 2
            ? databaseOf.get(parts[0])
            : undefined
      if (database) changed.push(database)
      at += Math.max(parts.length * 2 - 2, 0)
    } else if (token === '(') depth++
    else if (token === ')') depth--
    else if (depth === 0 && token === ',') expectsColumn = true
    else if (depth === 0 && /^(?:WHERE|ORDER|LIMIT)$/i.test(token)) break
  }
  return changed
}

// What pg_dump, mysqldump and mariadb-dump write first and last. The setting
// mysqldump puts back at the end counts too: people remove the dated last line.
const DUMP_START = /^-- (?:PostgreSQL database dump$|(?:MySQL|MariaDB) dump \d)/
const DUMP_END =
  /^(?:-- PostgreSQL database dump complete|-- Dump completed|\/\*!40111 SET SQL_NOTES=@OLD_SQL_NOTES \*\/)/

// What can hide text from the server: strings, quoted names, function bodies
// and comments. MySQL runs the inside of `/*! */` (MariaDB also `/*M! */`), so
// those are not listed.
const OPENERS: Record<Dialect, string> = {
  postgresql: `\\\\|[eE]?'|"|\\$(?:[A-Za-z_]\\w*)?\\$|--|/\\*`,
  cockroachdb: `\\\\|[eE]?'|"|\\$(?:[A-Za-z_]\\w*)?\\$|--|/\\*`,
  mysql: `'|"|\`|--(?=\\s|$)|#|/\\*(?!M?!)`,
  clickhouse: `'|"|\`|--|/\\*`,
}

// Far past any verb and object name, and short enough to skip row data.
const HEAD_LENGTH = 600
// Its tables and columns come early. A bulk update can be as large as the file.
const UPDATE_LENGTH = 1_000_000

type Hidden = { end: string; backslash: boolean; isName: boolean }

function hiddenAfter(opener: string, isPostgres: boolean): Hidden {
  if (opener === '/*') return { end: '*/', backslash: false, isName: false }
  if (/^e'$/i.test(opener)) return { end: "'", backslash: true, isName: false }
  const isQuote = opener === "'" || opener === '"'
  return {
    end: opener,
    backslash: !isPostgres && isQuote,
    isName: opener === '"' || opener === '`',
  }
}

/** Where `hidden` ends in `line`, or -1. */
function findEnd(line: string, from: number, hidden: Hidden): number {
  let at = from
  for (;;) {
    const end = line.indexOf(hidden.end, at)
    if (end === -1) return -1
    if (hidden.backslash) {
      let slashes = 0
      while (end - slashes > from && line[end - slashes - 1] === '\\') slashes++
      if (slashes % 2 === 1) {
        at = end + 1
        continue
      }
    }
    return end + hidden.end.length
  }
}

function firstGroup(
  match: RegExpExecArray | RegExpMatchArray | null,
): string | undefined {
  return match?.slice(1).find((group) => group !== undefined)
}

export type DumpScan = {
  /** Another database this dump writes to, or null. */
  otherDatabase: string | null
  /** False when the file was certainly cut off. */
  isComplete: boolean
}

/** Read a whole SQL dump and report where it writes. */
export async function scanDump(
  lines: AsyncIterable<string> | Iterable<string>,
  options: { database: string; engine: Engine },
): Promise<DumpScan> {
  const dialect = DIALECTS[options.engine]
  if (!dialect) return { otherDatabase: null, isComplete: true }
  const isPostgres = dialect === 'postgresql' || dialect === 'cockroachdb'
  const patterns = STATEMENT_PATTERNS[dialect]

  let delimiter = ';'
  let tokens = tokenPattern(dialect, delimiter)
  let hidden: Hidden | null = null
  let inCopyRows = false
  // The start of the current statement, without strings and comments.
  let head = ''
  // Its last words, to see at the end of the file what is still missing.
  let tail = ''
  let openParentheses = 0
  let inVersionComment = false
  let inDump = false
  let isSpindbBackup = false
  let isFirst = true

  function readCode(code: string): void {
    if (code.trim() !== '') tail = code
    for (let i = 0; i < code.length; i++) {
      const char = code.charCodeAt(i)
      if (char === 40) openParentheses++
      else if (char === 41 && openParentheses > 0) openParentheses--
    }
    if (dialect === 'mysql' && code.includes('*')) {
      for (const [mark] of code.matchAll(/\/\*M?!|\*\//g)) {
        inVersionComment = mark !== '*/'
      }
    }
  }

  function startStatement(): void {
    head = ''
    tail = ''
    openParentheses = 0
  }

  /** Whether the last statement, which has no delimiter, is only half there. */
  function endsHalfway(): boolean {
    // ClickHouse accepts a comma at the end, and rows in any format.
    if (dialect === 'clickhouse') return isSpindbBackup && head.trim() !== ''
    return (
      openParentheses > 0 ||
      /,\s*$/.test(tail) ||
      (/^\s*(?:INSERT|REPLACE|UPSERT)\s/i.test(head) &&
        /\bVALUES\s*$/i.test(tail))
    )
  }

  function otherIn(statement: string): string | null {
    const text = statement
      .replace(/\/\*M?!\d*/g, ' ')
      .replace(/\*\//g, ' ')
      .trimStart()
    for (const pattern of patterns) {
      const name = firstGroup(pattern.exec(text))
      if (name && name !== options.database) return name
    }
    if (dialect === 'mysql') {
      const name = databasesUpdated(text).find(
        (updated) => updated !== options.database,
      )
      if (name) return name
    }
    if (dialect !== 'postgresql' && NAMES_A_LIST.test(text)) {
      const every =
        dialect === 'cockroachdb' ? EVERY_THREE_PART : EVERY_TWO_PART
      for (const match of text.matchAll(every)) {
        const name = firstGroup(match)
        if (name && name !== options.database) return name
      }
    }
    return null
  }

  function wantsMore(): boolean {
    // `FROM stdin` comes after every column of a wide table.
    return (
      head.length < HEAD_LENGTH ||
      NAMES_A_LIST.test(head) ||
      (dialect === 'mysql' &&
        head.length < UPDATE_LENGTH &&
        /^\s*UPDATE\s/i.test(head)) ||
      (isPostgres && /^\s*COPY\s/i.test(head))
    )
  }

  for await (const line of lines) {
    if (inCopyRows) {
      inCopyRows = line !== '\\.'
      continue
    }
    if (isFirst) {
      isFirst = false
      isSpindbBackup = line === BACKUP_HEADER
    }
    if (!hidden) {
      if (DUMP_START.test(line)) inDump = true
      else if (DUMP_END.test(line)) inDump = false
    }
    if (!hidden && dialect === 'mysql') {
      // mariadb-dump's first line. It is not SQL and has no delimiter.
      if (/^\/\*M!999999\\-.*\*\/\s*;?\s*$/.test(line)) continue
      const changed = /^\s*DELIMITER\s+(\S+)\s*$/i.exec(line)
      if (changed) {
        delimiter = changed[1]
        tokens = tokenPattern(dialect, delimiter)
        startStatement()
        continue
      }
    }

    let at = 0
    for (;;) {
      if (hidden) {
        const end = findEnd(line, at, hidden)
        if (hidden.isName && wantsMore()) {
          head += line.slice(at, end === -1 ? undefined : end)
        }
        if (end === -1) break
        at = end
        hidden = null
      }
      tokens.lastIndex = at
      const token = tokens.exec(line)
      const code = line.slice(at, token ? token.index : undefined)
      readCode(code)
      if (wantsMore()) head += code
      if (!token || token[0] === '--' || token[0] === '#') break
      at = tokens.lastIndex
      // Outside a string, a backslash starts a psql command.
      const command = token[0] === '\\' ? line.slice(token.index) : null
      if (command) {
        const name = firstGroup(PSQL_CONNECT.exec(command))?.replace(
          /^dbname='(.*)'$/,
          '$1',
        )
        // `\connect -` keeps the current database.
        if (name && name !== '-' && name !== options.database) {
          return { otherDatabase: name, isComplete: true }
        }
        // `\r` throws the statement away, but not inside a skipped `\if`, so
        // look at it first.
        if (PSQL_RESET.test(command)) {
          const other = otherIn(head)
          if (other) return { otherDatabase: other, isComplete: true }
          startStatement()
        }
      }
      if (token[0] === delimiter || (command && PSQL_SEND.test(command))) {
        const other = otherIn(head)
        if (other) return { otherDatabase: other, isComplete: true }
        if (isPostgres && /^\s*COPY\s[^]*\sFROM\s+stdin/i.test(head)) {
          inCopyRows = true
        }
        startStatement()
        if (inCopyRows) break
        if (!command) continue
      }
      if (command) {
        // The rest of the line belongs to the command, except after `\;`.
        if (!command.startsWith('\\;')) break
        at++
        continue
      }
      hidden = hiddenAfter(token[0], isPostgres)
      if (token[0] !== '/*') tail = ''
      // CockroachDB's `SET database = 'name'` puts the name in a string.
      if (
        dialect === 'cockroachdb' &&
        /\bDATABASE\s*(?:=|TO)\s*$/i.test(head)
      ) {
        hidden.isName = true
      }
      // A string leaves a mark, so the words around it stay apart.
      if (wantsMore()) head += hidden.isName ? token[0] : ' '
    }
    if (head.length > 0 && wantsMore()) head += '\n'
  }

  return {
    otherDatabase: otherIn(head),
    isComplete:
      !hidden && !inCopyRows && !inVersionComment && !inDump && !endsHalfway(),
  }
}

function tokenPattern(dialect: Dialect, delimiter: string): RegExp {
  const escaped = delimiter.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  return new RegExp(`${escaped}|${OPENERS[dialect]}`, 'g')
}

/** The lines of a dump, unzipped when it is gzip. */
export async function* readDumpLines(
  file: string,
  options: { isGzip: boolean },
): AsyncGenerator<string> {
  const source = createReadStream(file)
  let stream: NodeJS.ReadableStream = source
  if (options.isGzip) {
    const gunzip = createGunzip()
    source.on('error', (error) => gunzip.destroy(error))
    stream = source.pipe(gunzip)
  }
  const decoder = new StringDecoder('utf8')
  let rest = ''
  try {
    for await (const chunk of stream) {
      const parts = decoder.write(chunk as Buffer).split('\n')
      parts[0] = rest + parts[0]
      rest = parts.pop() ?? ''
      for (const line of parts) yield line.replace(/\r$/, '')
    }
    rest += decoder.end()
    if (rest) yield rest.replace(/\r$/, '')
  } finally {
    source.destroy()
  }
}

/**
 * Refuse a dump that writes to another database or was cut off. `format` is
 * what the engine detected; anything its tools read as an archive is skipped,
 * because pg_restore ignores the database named inside.
 */
export async function assertDumpFitsDatabase(
  file: string,
  options: { database: string; engine: Engine; format: string },
): Promise<void> {
  const { database, engine, format } = options
  if (engine === Engine.CouchDB) {
    await assertBackupIncludesAttachments(file, database)
    return
  }
  if (!DIALECTS[engine]) return
  if (format === 'unknown' && engine === Engine.PostgreSQL) {
    throw new SpinDBError(
      ErrorCodes.BACKUP_FORMAT_UNKNOWN,
      'This is not a PostgreSQL backup or a .sql file. Nothing was changed.',
      'error',
      'Use a pg_dump archive or a plain .sql file.',
      { database },
    )
  }
  // The other engines run a file they do not recognize as SQL.
  if (!['sql', 'compressed', 'unknown'].includes(format)) return

  let isArchive = false
  async function* sqlLines(): AsyncGenerator<string> {
    let isFirst = true
    for await (const line of readDumpLines(file, {
      isGzip: format === 'compressed',
    })) {
      // A zipped pg_dump archive.
      if (isFirst && line.startsWith('PGDMP')) {
        isArchive = true
        return
      }
      isFirst = false
      yield line
    }
  }

  const scan = await scanDump(sqlLines(), { database, engine })
  if (isArchive) return
  if (scan.otherDatabase) {
    throw new SpinDBError(
      ErrorCodes.DUMP_TARGETS_OTHER_DATABASE,
      `This file writes to the database "${scan.otherDatabase}", not "${database}". Nothing was changed.`,
      'error',
      `Create the dump again without --create (pg_dump) or --databases (mysqldump), or remove "${scan.otherDatabase}" from the file.`,
      { database, otherDatabase: scan.otherDatabase },
    )
  }
  if (!scan.isComplete) {
    throw new SpinDBError(
      ErrorCodes.DUMP_INCOMPLETE,
      'This file ends before the dump is finished, so it is not a complete dump. Nothing was changed.',
      'error',
      'Create the dump again, or copy the whole file.',
      { database },
    )
  }
}
