/**
 * MySQL -> MariaDB dump normalization, the reverse of
 * `engines/mysql/dump-normalize.ts`.
 *
 * MySQL 8 puts a `utf8mb4_0900_*` collation on nearly every table. MariaDB
 * reads those names from 11.4.5 on, as aliases of its own NO PAD UCA 14.0.0
 * collations; an older server stops at the first `CREATE TABLE` with
 * ERROR 1273 (Unknown collation). So the names are written as the uca1400
 * collation MariaDB itself aliases them to. A server that knows a name keeps
 * it, and the few languages no MariaDB version has are mapped everywhere.
 */

import { compareVersions } from '../../core/version-utils'
import {
  emptyNormalizationCounts,
  newQuoteState,
  replaceOutsideQuotes,
  type NormalizedDumpLine,
  type QuoteState,
} from '../mysql/dump-normalize'

const FIRST_VERSION_WITH_0900_NAMES = '11.4.5'

// MySQL language code -> MariaDB uca1400 language name.
const LANGUAGES: Record<string, string> = {
  cs: 'czech',
  da: 'danish',
  de_pb: 'german2',
  eo: 'esperanto',
  es: 'spanish',
  es_trad: 'spanish2',
  et: 'estonian',
  hr: 'croatian',
  hu: 'hungarian',
  is: 'icelandic',
  la: 'roman',
  lt: 'lithuanian',
  lv: 'latvian',
  pl: 'polish',
  ro: 'romanian',
  sk: 'slovak',
  sl: 'slovenian',
  sv: 'swedish',
  tr: 'turkish',
  vi: 'vietnamese',
}

// Languages MariaDB has under no name, mapped to the one that sorts the same
// alphabet. The rest (bg, ja, mn_cyrl, ru, zh) use the language-neutral order.
const NEAREST_LANGUAGES: Record<string, string> = {
  bs: 'croatian',
  gl: 'spanish',
  nb: 'danish',
  nn: 'danish',
  sr_latn: 'croatian',
}

const MYSQL_0900 =
  /\butf8mb4_(?:([a-z]{2}(?:_[a-z]+)?)_)?0900_(bin|ai_ci|as_ci|as_cs)(?:_ks)?\b/gi
const ROW_STATEMENT = /^\s*(?:INSERT|REPLACE)\b/i

/**
 * Rewrite one line of a MySQL dump for a MariaDB target. Without a target
 * version every name is mapped, which any supported MariaDB accepts.
 *
 * Row lines are data and pass through; run it through
 * `createMariaDbDumpNormalizer` so continuation lines of an insert do too.
 */
export function normalizeMysqlDumpForMariaDb(
  line: string,
  targetVersion?: string,
  state: QuoteState = newQuoteState(),
): NormalizedDumpLine {
  const counts = emptyNormalizationCounts()
  if (!state.open && ROW_STATEMENT.test(line)) return { line, counts }

  const targetKnows0900 =
    targetVersion !== undefined &&
    compareVersions(targetVersion, FIRST_VERSION_WITH_0900_NAMES) >= 0

  const result = replaceOutsideQuotes(
    line,
    (sql) =>
      sql.replace(
        MYSQL_0900,
        (name: string, code: string | undefined, suffix: string) => {
          const language = code?.toLowerCase()
          if (targetKnows0900 && (!language || LANGUAGES[language])) return name

          counts.collationsMapped++
          if (suffix.toLowerCase() === 'bin') return 'utf8mb4_nopad_bin'
          const mapped =
            language && (LANGUAGES[language] ?? NEAREST_LANGUAGES[language])
          return `utf8mb4_uca1400_${mapped ? `${mapped}_` : ''}nopad_${suffix.toLowerCase()}`
        },
      ),
    state,
  )
  return { line: result, counts }
}
