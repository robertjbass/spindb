/**
 * Finds a SQL dump that writes to a database other than the one being restored.
 *
 * `pg_dump --create` and `mysqldump --databases` switch to the databases they
 * were made from, and a hand-written file can name another database in any
 * statement. Restoring one would change a database nobody asked to change.
 */

import { assertBackupIncludesAttachments } from '../engines/couchdb/restore'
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
  /** False when the file ends inside a string, a comment or a table's rows. */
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

  function otherIn(statement: string): string | null {
    const text = statement
      .replace(/\/\*M?!\d*/g, ' ')
      .replace(/\*\//g, ' ')
      .trimStart()
    for (const pattern of patterns) {
      const name = firstGroup(pattern.exec(text))
      if (name && name !== options.database) return name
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
      (isPostgres && /^\s*COPY\s/i.test(head))
    )
  }

  for await (const line of lines) {
    if (inCopyRows) {
      inCopyRows = line !== '\\.'
      continue
    }
    if (!hidden && dialect === 'mysql') {
      // mariadb-dump's first line. It is not SQL and has no delimiter.
      if (/^\/\*M!999999\\-.*\*\/\s*;?\s*$/.test(line)) continue
      const changed = /^\s*DELIMITER\s+(\S+)\s*$/i.exec(line)
      if (changed) {
        delimiter = changed[1]
        tokens = tokenPattern(dialect, delimiter)
        head = ''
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
      if (wantsMore()) {
        head += line.slice(at, token ? token.index : undefined)
      }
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
          head = ''
        }
      }
      if (token[0] === delimiter || (command && PSQL_SEND.test(command))) {
        const other = otherIn(head)
        if (other) return { otherDatabase: other, isComplete: true }
        if (isPostgres && /^\s*COPY\s[^]*\sFROM\s+stdin/i.test(head)) {
          inCopyRows = true
        }
        head = ''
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
    isComplete: !hidden && !inCopyRows,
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
      'This file ends in the middle of a statement, so it is not a complete dump. Nothing was changed.',
      'error',
      'Create the dump again, or copy the whole file.',
      { database },
    )
  }
}
