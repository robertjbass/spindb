/**
 * MariaDB -> MySQL Dump Normalization
 *
 * A dump taken from a MariaDB source with `mariadb-dump` is valid SQL for
 * MariaDB, not for MySQL. Four things in it need converting for a MySQL 8 or 9
 * target, and all four are mechanical rewrites of statements MySQL has an exact or a
 * near-exact equivalent for:
 *
 * 1. **uca1400 collations.** MariaDB 11.4 made `utf8mb4_uca1400_ai_ci` the
 *    default database collation, so nearly every `CREATE TABLE` in a modern
 *    MariaDB dump names a collation MySQL has never had. MySQL's UCA 9.0.0
 *    collations are the same Unicode collation algorithm at a newer UCA
 *    version, so `utf8mb4_0900_ai_ci` is the honest counterpart.
 * 2. **`NO_AUTO_CREATE_USER` in `SET sql_mode`.** MariaDB still emits it around
 *    triggers and routines; MySQL removed the mode in 8.0 and answers
 *    ERROR 1231 (Variable 'sql_mode' can't be set to the value of
 *    'NO_AUTO_CREATE_USER').
 * 3. **The sandbox directive.** `mariadb-dump` 11.x opens every dump with
 *    `/*M!999999\- enable the sandbox mode *\/`. MySQL reads it as a comment
 *    and is unharmed, but it is MariaDB-only noise in a file we are converting.
 * 4. **Generated column values.** The rows carry a value for every generated
 *    column, which MySQL rejects with ERROR 3105. This is the one rule that
 *    edits rows; it lives in `generated-columns.ts`.
 *
 * What is deliberately NOT rewritten: sequences (`CREATE SEQUENCE`, `nextval()`
 * defaults) and MariaDB-only column types (`UUID`, `INET4`, `INET6`,
 * `VECTOR`). MySQL has no equivalent, and quietly substituting one would put
 * different data in the target than the source holds. Those statements are left
 * to fail with the server's own error, which names the object that could not be
 * converted. `json_valid()` CHECK constraints need no rewrite: MySQL has
 * `json_valid()`.
 *
 * Every rule is line-oriented, so a multi-gigabyte dump is rewritten as a
 * stream and never held in memory. The rules are applied through a small
 * statement-aware wrapper (`createMariaDbDumpNormalizer`) rather than to each
 * line in isolation, because `mariadb-dump` writes an extended insert across
 * many lines and only the first of them starts with the `INSERT` keyword the
 * row guard matches on.
 */

import { createReadStream, createWriteStream } from 'fs'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { createGunzip } from 'zlib'
import { createGeneratedColumnRewriter } from './generated-columns'

/**
 * How many times each rule fired. Reported to the user and included in
 * `--json`, because a silent rewrite of someone's schema is not acceptable.
 */
export type DumpNormalizationCounts = {
  collationsMapped: number
  sqlModeFlagsRemoved: number
  sandboxDirectivesDropped: number
  /** Generated columns whose dumped values were left for MySQL to compute. */
  generatedColumnsRecalculated: number
}

export type NormalizedDumpLine = {
  /** The rewritten line, or null when the line is dropped entirely. */
  line: string | null
  counts: DumpNormalizationCounts
}

export function emptyNormalizationCounts(): DumpNormalizationCounts {
  return {
    collationsMapped: 0,
    sqlModeFlagsRemoved: 0,
    sandboxDirectivesDropped: 0,
    generatedColumnsRecalculated: 0,
  }
}

export function totalRewrites(counts: DumpNormalizationCounts): number {
  return (
    counts.collationsMapped +
    counts.sqlModeFlagsRemoved +
    counts.sandboxDirectivesDropped +
    counts.generatedColumnsRecalculated
  )
}

// MySQL's UCA 9.0.0 counterparts, keyed by MariaDB's accent/case suffix.
// MySQL has no accent-insensitive-but-case-sensitive utf8mb4 collation, so
// `ai_cs` maps to `as_cs`: the case sensitivity the schema asked for is kept,
// and accent sensitivity is the property that cannot be honored.
const UCA1400_SUFFIX_MAP: Record<string, string> = {
  ai_ci: 'utf8mb4_0900_ai_ci',
  as_cs: 'utf8mb4_0900_as_cs',
  as_ci: 'utf8mb4_0900_as_ci',
  ai_cs: 'utf8mb4_0900_as_cs',
}

// The two suffixes that ask for case sensitivity. MariaDB spells accent and
// case sensitivity separately; only the case half survives a utf8mb3 target.
const CASE_SENSITIVE_SUFFIXES = new Set(['as_cs', 'ai_cs'])

const UTF8MB4_FALLBACK = 'utf8mb4_0900_ai_ci'
const UTF8MB3_FALLBACK = 'utf8mb3_unicode_ci'
// MySQL has no utf8mb3 UCA collation that is case sensitive, so a schema that
// asked for one gets `utf8mb3_bin`. Binary ordering is not UCA ordering, but it
// is the only utf8mb3 collation that keeps case sensitivity, and losing case
// sensitivity silently changes which rows a comparison matches.
const UTF8MB3_CASE_SENSITIVE = 'utf8mb3_bin'

const UTF8MB4_UCA1400 = /\butf8mb4_uca1400_([a-z0-9_]+)/gi
const UTF8MB3_UCA1400 = /\b(?:utf8mb3|utf8)_uca1400_([a-z0-9_]+)/gi
// Not `@sql_mode`, a user variable that may hold any text
const SQL_MODE_ASSIGNMENT = /(?<!(?<!@)@)\bsql_mode\s*=\s*'/i
const ROW_STATEMENT = /^\s*(?:INSERT|REPLACE)\b/i
const DELIMITER_LINE = /^DELIMITER\s+(\S+)\s*$/i
const STATEMENT_START = /^(?:-- |\/\*M?!|(?:CREATE|DROP|INSERT|LOCK|UNLOCK) )/
const ROUTINE_SQL_MODE = /^\/\*!50003 SET sql_mode\s*=\s*(.*)/i
const SANDBOX_DIRECTIVE = /^\s*\/\*M!\d+\\?-.*sandbox mode.*\*\/\s*;?\s*$/i
const NO_AUTO_CREATE_USER = 'NO_AUTO_CREATE_USER'
const CONVERTED_MARKER = '-- Converted for MySQL by SpinDB'
const HEADER_BYTES = 1024
// Older MariaDB clients call their own output a MySQL dump
const MARIADB_HEADER =
  /^-- (?:MariaDB dump |MySQL dump .*-MariaDB|Server version.*-MariaDB)/

/**
 * Map one MariaDB uca1400 collation name to its MySQL counterpart.
 *
 * `nopad_` is a padding variant MySQL does not spell out in the collation
 * name, so it is stripped and the remaining suffix decides the target. Any
 * suffix that is not one of the four accent/case combinations (locale-specific
 * collations such as `utf8mb4_uca1400_swedish_ai_ci`) falls back to the
 * default `utf8mb4_0900_ai_ci`, because MySQL's locale-tailored collations do
 * not line up one-for-one with MariaDB's.
 */
export function mapUca1400Collation(suffix: string): string {
  return UCA1400_SUFFIX_MAP[normalizeUca1400Suffix(suffix)] ?? UTF8MB4_FALLBACK
}

/**
 * Map one MariaDB utf8mb3 uca1400 collation name to a utf8mb3 collation MySQL
 * has.
 *
 * Same suffix parsing as `mapUca1400Collation`, different target set: MySQL's
 * UCA 9.0.0 collations are utf8mb4 only, so a utf8mb3 column cannot follow the
 * charset it declared into `utf8mb4_0900_*`. What it can keep is case
 * sensitivity, so `_as_cs` and `_ai_cs` (and their `nopad_` forms) map to
 * `utf8mb3_bin` rather than being flattened into a `_ci` collation that would
 * quietly start matching rows the source did not.
 */
export function mapUca1400Utf8mb3Collation(suffix: string): string {
  return CASE_SENSITIVE_SUFFIXES.has(normalizeUca1400Suffix(suffix))
    ? UTF8MB3_CASE_SENSITIVE
    : UTF8MB3_FALLBACK
}

/**
 * `nopad_` is a padding variant MySQL does not spell out in the collation name,
 * so it is stripped before the accent/case suffix is read.
 */
function normalizeUca1400Suffix(suffix: string): string {
  return suffix.toLowerCase().replace(/^nopad_/, '')
}

const COLLATION_CONTEXT = /\bcollat(?:e|ion\w*)\s*=?\s*$/i
// `/*!` and `/*M!` are not comments: the server runs what is inside.
const HIDDEN_START = /['"`]|\/\*(?!M?!)|#|--(?=\s|$)/g

/** Where one line of a dump leaves off, for the line after it. */
export type QuoteState = {
  /** What ends the quoted text or comment that is still open, or null. */
  open: "'" | '"' | '`' | '*/' | null
  /** The last code was `COLLATE`, so a quoted name is a collation. */
  afterCollate: boolean
  /** False under the sql_mode NO_BACKSLASH_ESCAPES. */
  backslashEscapes: boolean
}

export function newQuoteState(): QuoteState {
  return { open: null, afterCollate: false, backslashEscapes: true }
}

/** The index just past what ends the open text in `line`, or -1. */
function findEnd(line: string, from: number, state: QuoteState): number {
  const end = state.open!
  const canEscape = state.backslashEscapes && (end === "'" || end === '"')
  for (
    let at = line.indexOf(end, from);
    at !== -1;
    at = line.indexOf(end, at + 1)
  ) {
    let slashes = 0
    if (canEscape) {
      while (at - slashes > from && line[at - slashes - 1] === '\\') slashes++
    }
    if (slashes % 2 === 0) return at + end.length
  }
  return -1
}

/**
 * Apply `rewrite` to the parts of a schema line that are not quoted and not a
 * comment. A default, a comment or a trigger may hold a collation name as text,
 * and that text must arrive unchanged. `COLLATE 'name'` is still a collation.
 * `state` carries what is open from one line to the next.
 */
export function replaceOutsideQuotes(
  line: string,
  rewrite: (code: string) => string,
  state: QuoteState = newQuoteState(),
): string {
  let result = ''
  let at = 0
  if (state.open) {
    at = findEnd(line, 0, state)
    if (at === -1) return line
    state.open = null
    result = line.slice(0, at)
  }
  for (;;) {
    HIDDEN_START.lastIndex = at
    const start = HIDDEN_START.exec(line)
    const code = line.slice(at, start?.index)
    result += rewrite(code)
    if (code.trim() !== '') {
      // The `=` of `COLLATE = 'name'` can be on a line of its own.
      state.afterCollate = COLLATION_CONTEXT.test(
        state.afterCollate ? `collate ${code}` : code,
      )
    }
    if (!start) return result
    const [opener] = start
    if (opener === '#' || opener === '--') {
      return result + line.slice(start.index)
    }
    const isComment = opener === '/*'
    const isCollation = !isComment && state.afterCollate
    if (!isComment) state.afterCollate = false
    state.open = isComment ? '*/' : (opener as QuoteState['open'])
    at = findEnd(line, start.index + opener.length, state)
    if (at === -1) return result + line.slice(start.index)
    state.open = null
    const text = line.slice(start.index, at)
    result += isCollation ? rewrite(text) : text
  }
}

/**
 * Rewrite one line of a MariaDB dump so a MySQL server accepts it.
 *
 * Pure: the whole contract of the conversion lives here, so it is unit tested
 * line by line rather than by diffing a real dump.
 */
export function normalizeMariaDbDumpForMysql(
  line: string,
  state: QuoteState = newQuoteState(),
): NormalizedDumpLine {
  const counts = emptyNormalizationCounts()

  if (SANDBOX_DIRECTIVE.test(line)) {
    counts.sandboxDirectivesDropped = 1
    return { line: null, counts }
  }

  // A row is data, never DDL. A collation name is an ordinary string that a
  // user is entitled to store (a migration log, a schema-tracking table, an
  // ORM's own bookkeeping), and rewriting it would put different bytes in the
  // target than the source holds - the exact outcome the sql_mode rule below
  // already refuses. No INSERT or REPLACE in a dump carries a collation that
  // needs converting, so the whole line is left alone.
  //
  // This guard only sees the line that carries the keyword. An extended insert
  // spans many lines and only the first one starts with `INSERT`, so the rest
  // of the statement is protected by `createMariaDbDumpNormalizer`, not here.
  // Call that, not this, to rewrite a real dump.
  if (!state.open && ROW_STATEMENT.test(line)) {
    return { line, counts }
  }

  let result = replaceOutsideQuotes(
    line,
    (code) =>
      code
        .replace(UTF8MB4_UCA1400, (_match, suffix: string) => {
          counts.collationsMapped++
          return mapUca1400Collation(suffix)
        })
        .replace(UTF8MB3_UCA1400, (_match, suffix: string) => {
          counts.collationsMapped++
          return mapUca1400Utf8mb3Collation(suffix)
        }),
    state,
  )

  if (
    result.includes(NO_AUTO_CREATE_USER) &&
    SQL_MODE_ASSIGNMENT.test(result)
  ) {
    result = result.replace(/'([^']*)'/g, (match, contents: string) => {
      if (!contents.includes(NO_AUTO_CREATE_USER)) return match

      const kept = contents
        .split(',')
        .filter((mode) => mode.trim() !== NO_AUTO_CREATE_USER)
      const removed = contents.split(',').length - kept.length
      if (removed === 0) return match

      counts.sqlModeFlagsRemoved += removed
      return `'${kept.join(',')}'`
    })
  }

  return { line: result, counts }
}

/**
 * A statement-aware normalizer over the pure line rules.
 *
 * `mariadb-dump` 11.x writes an extended insert as one statement spread over
 * many lines, one row per line:
 *
 * ```sql
 * INSERT INTO `t_text` VALUES
 * (1,'moved the table to utf8mb4_uca1400_ai_ci last week'),
 * (2,'sql_mode was STRICT_TRANS_TABLES,NO_AUTO_CREATE_USER before');
 * ```
 *
 * Only the first line starts with `INSERT`, so a per-line row guard protects
 * that line and none of the rows under it: a row whose own text names a
 * uca1400 collation was rewritten and arrived in MySQL saying something the
 * source never said. (The `NO_AUTO_CREATE_USER` rule survived this only
 * because it is anchored to a `SET sql_mode` context, which a row line has
 * no reason to match.)
 *
 * So the row guard is carried across lines: once a row statement opens, every
 * line passes through untouched until the statement terminates.
 *
 * **Termination is "the trimmed line ends with `;`".** That is safe for a
 * dump, and only for a dump: `mariadb-dump` (and `mysqldump`) escape `\n` and
 * `\r` inside string literals, so a value never ends a physical line, and the
 * generator always closes the statement at the end of its own line. A
 * hand-written SQL file could end a line with a `;` inside a string literal
 * and close the guard early; a dump cannot, and a dump is the only input this
 * converts.
 *
 * Quoted text and comments that span lines are carried in a `QuoteState`. Only
 * routine bodies need that, so the rows of the dump itself are not scanned.
 * Losing track must never leave the rest of the dump unconverted, so the state
 * starts fresh wherever a dump starts something new.
 *
 * Deliberately unchanged: `LOAD DATA` and a bare `VALUES` statement are not
 * treated as row statements (`mariadb-dump` emits neither in the output we
 * convert, and the rules do not corrupt them), and `/*!...*\/` versioned
 * comment lines keep taking the ordinary rules, which is what strips
 * `NO_AUTO_CREATE_USER` out of the `/*!50003 SET sql_mode = ... *\/` line
 * around every trigger.
 */
export function createMariaDbDumpNormalizer(
  normalizeLine: (
    line: string,
    state: QuoteState,
  ) => NormalizedDumpLine = normalizeMariaDbDumpForMysql,
): {
  next: (line: string) => NormalizedDumpLine
} {
  const state = newQuoteState()
  let inRowStatement = false
  let inRoutine = false

  return {
    next(line: string): NormalizedDumpLine {
      // The rows of the dump, which are nearly all of it.
      if (inRowStatement && !inRoutine) {
        inRowStatement = !line.trim().endsWith(';')
        return { line, counts: emptyNormalizationCounts() }
      }

      const delimiter = DELIMITER_LINE.exec(line)
      if (delimiter) inRoutine = delimiter[1] !== ';'
      if (
        delimiter ||
        (!inRoutine && state.open && STATEMENT_START.test(line))
      ) {
        state.open = null
        state.afterCollate = false
      }
      // Each routine is dumped after the sql_mode it was created with.
      const mode = inRoutine ? null : ROUTINE_SQL_MODE.exec(line)
      if (mode) {
        state.backslashEscapes = !mode[1].includes('NO_BACKSLASH_ESCAPES')
      }

      const isRow = inRowStatement || (!state.open && ROW_STATEMENT.test(line))
      if (!isRow) return normalizeLine(line, state)

      if (inRoutine) replaceOutsideQuotes(line, (code) => code, state)
      inRowStatement = state.open !== null || !line.trim().endsWith(';')
      return { line, counts: emptyNormalizationCounts() }
    },
  }
}

/**
 * Stream a mariadb-dump file through `createMariaDbDumpNormalizer`, writing the
 * result to a new file. The rules default to MariaDB -> MySQL;
 * `engines/mariadb/dump-normalize.ts` passes the reverse ones.
 *
 * Line by line with backpressure: a dump is routinely larger than the
 * process can hold, so it is never read into a string.
 *
 * **Read and written as `latin1`, never `utf8`.** A dump is not guaranteed to
 * be valid UTF-8: a `latin1` column, or a BLOB that `mariadb-dump` writes as
 * escaped bytes rather than a hex literal, puts arbitrary bytes above 0x7F in
 * the file. Decoding those as UTF-8 replaces every invalid sequence with
 * U+FFFD, so the conversion silently rewrote the user's data (a `0x80 0xFF`
 * BLOB came out as six `EF BF BD` bytes). `latin1` maps bytes 1:1 to code
 * points 0-255 and back, so the file round-trips byte for byte and only the
 * ASCII tokens the rules match are ever changed. Line splitting stays correct
 * because MySQL escapes `\n` and `\r` inside string literals, so a raw
 * newline byte never appears in dump data.
 */
export async function normalizeMariaDbDumpFile(options: {
  inputPath: string
  outputPath: string
  normalizeLine?: (line: string, state: QuoteState) => NormalizedDumpLine
  /**
   * The output goes to MySQL: also recalculate generated columns (MariaDB
   * accepts the dumped values) and mark the file as converted.
   */
  forMysql?: boolean
}): Promise<DumpNormalizationCounts> {
  const { inputPath, outputPath, normalizeLine, forMysql } = options
  const counts = emptyNormalizationCounts()

  // `pipeline` turns a failed write (a full disk) into a rejection; a bare
  // stream would raise it as an uncaught exception.
  await pipeline(
    convertDumpLines({
      input: createReadStream(inputPath),
      counts,
      normalizeLine,
      forMysql,
    }),
    createWriteStream(outputPath),
  )

  return counts
}

/**
 * The lines of a dump, read only as fast as they are used. readline queues about
 * a thousand lines, and a line of a dump can be megabytes.
 */
async function* splitLines(input: Readable): AsyncGenerator<string> {
  let rest = ''
  for await (const chunk of input.setEncoding('latin1')) {
    const parts = (chunk as string).split('\n')
    parts[0] = rest + parts[0]
    rest = parts.pop() ?? ''
    for (const line of parts) yield line.replace(/\r$/, '')
  }
  if (rest) yield rest.replace(/\r$/, '')
}

/** The conversion itself. `counts` is final once the output has ended. */
async function* convertDumpLines(options: {
  input: Readable
  counts: DumpNormalizationCounts
  normalizeLine?: (line: string, state: QuoteState) => NormalizedDumpLine
  forMysql?: boolean
}): AsyncGenerator<Buffer> {
  const { input, counts } = options
  const normalizer = createMariaDbDumpNormalizer(options.normalizeLine)
  const generatedColumns = options.forMysql
    ? createGeneratedColumnRewriter()
    : null
  // The loop below throws a read error, but one can come before it starts.
  input.on('error', () => {})

  try {
    if (options.forMysql) yield Buffer.from(`${CONVERTED_MARKER}\n`)
    for await (const dumpLine of splitLines(input)) {
      let line = dumpLine
      if (generatedColumns) {
        const rewritten = generatedColumns.next(dumpLine)
        line = rewritten.line
        counts.generatedColumnsRecalculated += rewritten.columns
      }
      const normalized = normalizer.next(line)
      counts.collationsMapped += normalized.counts.collationsMapped
      counts.sqlModeFlagsRemoved += normalized.counts.sqlModeFlagsRemoved
      counts.sandboxDirectivesDropped +=
        normalized.counts.sandboxDirectivesDropped

      if (normalized.line !== null) {
        yield Buffer.from(`${normalized.line}\n`, 'latin1')
      }
    }
  } finally {
    input.destroy()
  }
}

/** Convert a MariaDB dump for MySQL while it is being read. */
export function createMysqlDumpStream(input: Readable): {
  stream: Readable
  counts: DumpNormalizationCounts
} {
  const counts = emptyNormalizationCounts()
  return {
    stream: Readable.from(convertDumpLines({ input, counts, forMysql: true })),
    counts,
  }
}

/**
 * Whether a dump file still has to be converted for MySQL: its header comments
 * name MariaDB, and SpinDB has not converted it already (as it does for
 * `--from-url`). Reads only the start of the file.
 */
export async function needsMysqlConversion(options: {
  filePath: string
  compressed: boolean
}): Promise<boolean> {
  const file = createReadStream(options.filePath)
  const input = options.compressed ? file.pipe(createGunzip()) : file
  // `pipe` does not pass on a read error
  if (input !== file) file.once('error', (error) => input.destroy(error))

  let header = ''
  try {
    for await (const chunk of input) {
      header += (chunk as Buffer).toString('latin1')
      if (header.length >= HEADER_BYTES) break
    }
  } finally {
    file.destroy()
  }

  // Only the comments before the first statement: later text can be a value
  const headerLines = header.slice(0, HEADER_BYTES).split(/\r?\n/)
  const firstStatement = headerLines.findIndex(
    (line) => line.trim() !== '' && !/^(?:--|\/\*)/.test(line),
  )
  const comments =
    firstStatement === -1 ? headerLines : headerLines.slice(0, firstStatement)
  return (
    !comments.includes(CONVERTED_MARKER) &&
    comments.some((line) => MARIADB_HEADER.test(line))
  )
}

/** What a conversion changed, for the user. */
export function describeMysqlConversion(
  counts: DumpNormalizationCounts,
): string {
  return (
    `Converted the dump for MySQL: ${counts.collationsMapped} uca1400 collations mapped, ` +
    `${counts.sqlModeFlagsRemoved} NO_AUTO_CREATE_USER sql_mode flags removed, ` +
    `${counts.sandboxDirectivesDropped} MariaDB sandbox directives dropped, ` +
    `${counts.generatedColumnsRecalculated} generated columns recalculated by MySQL`
  )
}
