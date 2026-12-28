import { describe, it } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'
import { gzipSync } from 'zlib'
import { Readable } from 'stream'
import {
  createMysqlDumpStream,
  createMariaDbDumpNormalizer,
  normalizeMariaDbDumpForMysql,
  normalizeMariaDbDumpFile,
  mapUca1400Collation,
  mapUca1400Utf8mb3Collation,
  needsMysqlConversion,
  totalRewrites,
} from '../../engines/mysql/dump-normalize'
import { createGeneratedColumnRewriter } from '../../engines/mysql/generated-columns'
import { assert, assertEqual } from '../utils/assertions'

function rewrite(line: string): string {
  const result = normalizeMariaDbDumpForMysql(line)
  assert(result.line !== null, `line should be kept: ${line}`)
  return result.line!
}

describe('MariaDB dump normalization: collations', () => {
  it('maps the MariaDB 11 default collation to its MySQL counterpart', () => {
    // MariaDB 11.4 made utf8mb4_uca1400_ai_ci the default database collation,
    // so nearly every CREATE TABLE in a modern dump carries it and every one
    // of them fails on MySQL, which has never had a uca1400 collation.
    const result = normalizeMariaDbDumpForMysql(
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;',
    )

    assertEqual(
      result.line,
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;',
      'the table collation should become MySQL 0900',
    )
    assertEqual(result.counts.collationsMapped, 1, 'one collation mapped')
  })

  it('keeps the accent and case sensitivity the schema asked for', () => {
    assertEqual(
      mapUca1400Collation('as_cs'),
      'utf8mb4_0900_as_cs',
      'accent and case sensitive',
    )
    assertEqual(
      mapUca1400Collation('as_ci'),
      'utf8mb4_0900_as_ci',
      'accent sensitive, case insensitive',
    )
    assertEqual(
      mapUca1400Collation('ai_ci'),
      'utf8mb4_0900_ai_ci',
      'accent and case insensitive',
    )
  })

  it('maps ai_cs to as_cs, the closest MySQL has', () => {
    // MySQL has no accent-insensitive-but-case-sensitive utf8mb4 collation, so
    // the case sensitivity is honored and the accent handling is not.
    assertEqual(
      mapUca1400Collation('ai_cs'),
      'utf8mb4_0900_as_cs',
      'closest available',
    )
  })

  it('treats a nopad variant as its padded equivalent', () => {
    assertEqual(
      rewrite(
        '`name` varchar(64) COLLATE utf8mb4_uca1400_nopad_as_cs NOT NULL',
      ),
      '`name` varchar(64) COLLATE utf8mb4_0900_as_cs NOT NULL',
      'nopad_as_cs follows as_cs',
    )
  })

  it('falls back to the default collation for a locale-specific one', () => {
    // MySQL's locale-tailored collations do not line up one-for-one with
    // MariaDB's, so a Swedish uca1400 collation takes the default rather than
    // a wrong-looking exact-sounding name.
    assertEqual(
      rewrite('COLLATE=utf8mb4_uca1400_swedish_ai_ci;'),
      'COLLATE=utf8mb4_0900_ai_ci;',
      'unknown suffix takes the default',
    )
  })

  it('maps utf8mb3 uca1400 collations to a utf8mb3 collation MySQL has', () => {
    assertEqual(
      rewrite('COLLATE=utf8mb3_uca1400_ai_ci;'),
      'COLLATE=utf8mb3_unicode_ci;',
      'utf8mb3 target',
    )
    assertEqual(
      rewrite('COLLATE=utf8_uca1400_as_ci;'),
      'COLLATE=utf8mb3_unicode_ci;',
      'the utf8 alias takes the same target',
    )
  })

  it('keeps case sensitivity on a utf8mb3 collation', () => {
    // MySQL's UCA 9.0.0 collations are utf8mb4 only, so a case-sensitive
    // utf8mb3 column has nowhere to go but utf8mb3_bin. Flattening it into
    // utf8mb3_unicode_ci would silently start matching rows the source did
    // not.
    assertEqual(
      mapUca1400Utf8mb3Collation('as_cs'),
      'utf8mb3_bin',
      'accent and case sensitive',
    )
    assertEqual(
      mapUca1400Utf8mb3Collation('ai_cs'),
      'utf8mb3_bin',
      'case sensitive is the half that can be kept',
    )
    assertEqual(
      mapUca1400Utf8mb3Collation('nopad_as_cs'),
      'utf8mb3_bin',
      'a nopad variant follows its padded equivalent',
    )
    assertEqual(
      mapUca1400Utf8mb3Collation('ai_ci'),
      'utf8mb3_unicode_ci',
      'case insensitive keeps UCA ordering',
    )
    assertEqual(
      mapUca1400Utf8mb3Collation('swedish_ai_ci'),
      'utf8mb3_unicode_ci',
      'a locale-specific collation takes the default',
    )
    assertEqual(
      rewrite('`name` varchar(64) COLLATE utf8mb3_uca1400_ai_cs NOT NULL'),
      '`name` varchar(64) COLLATE utf8mb3_bin NOT NULL',
      'through the line rewrite too',
    )
  })

  it('maps every collation on a line, not just the first', () => {
    const result = normalizeMariaDbDumpForMysql(
      '`a` text COLLATE utf8mb4_uca1400_ai_ci, `b` text COLLATE utf8mb4_uca1400_as_cs',
    )

    assertEqual(
      result.line,
      '`a` text COLLATE utf8mb4_0900_ai_ci, `b` text COLLATE utf8mb4_0900_as_cs',
      'both collations rewritten',
    )
    assertEqual(result.counts.collationsMapped, 2, 'two collations mapped')
  })

  it('does not touch row data that happens to name a uca1400 collation', () => {
    // A collation name is an ordinary string a user is entitled to store (a
    // migration log, a schema-tracking table). Rewriting it would put
    // different bytes in the target than the source holds, which is worse
    // than the error the rule exists to avoid.
    const line =
      "INSERT INTO `migration_log` VALUES (1,'moved the table to utf8mb4_uca1400_ai_ci');"
    const result = normalizeMariaDbDumpForMysql(line)

    assertEqual(result.line, line, 'row data is untouched')
    assertEqual(result.counts.collationsMapped, 0, 'nothing mapped')
  })

  it('does not touch a REPLACE row either', () => {
    const line =
      "REPLACE INTO `notes` VALUES (2,'utf8mb3_uca1400_as_cs is MariaDB only');"
    const result = normalizeMariaDbDumpForMysql(line)

    assertEqual(result.line, line, 'row data is untouched')
    assertEqual(totalRewrites(result.counts), 0, 'nothing rewritten')
  })

  it('leaves a collation MySQL already has alone', () => {
    const line =
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;'
    const result = normalizeMariaDbDumpForMysql(line)

    assertEqual(result.line, line, 'unchanged')
    assertEqual(totalRewrites(result.counts), 0, 'nothing rewritten')
  })
})

describe('MariaDB dump normalization: sql_mode', () => {
  it('leaves a user variable named sql_mode alone', () => {
    const line = "SET @sql_mode = 'NO_AUTO_CREATE_USER';"
    assertEqual(rewrite(line), line, 'user variable text is not a mode list')
  })

  it('removes NO_AUTO_CREATE_USER from the middle of a mode list', () => {
    // MySQL 8 removed the mode and answers ERROR 1231 for it, which is what
    // breaks every trigger and routine in a MariaDB dump.
    const result = normalizeMariaDbDumpForMysql(
      "/*!50003 SET sql_mode = 'STRICT_TRANS_TABLES,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION' */ ;",
    )

    assertEqual(
      result.line,
      "/*!50003 SET sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION' */ ;",
      'the mode is removed and the commas stay balanced',
    )
    assertEqual(result.counts.sqlModeFlagsRemoved, 1, 'one mode removed')
  })

  it('removes it from the front of a mode list', () => {
    assertEqual(
      rewrite("SET sql_mode='NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION';"),
      "SET sql_mode='NO_ENGINE_SUBSTITUTION';",
      'no leading comma left behind',
    )
  })

  it('removes it from the end of a mode list', () => {
    assertEqual(
      rewrite("SET sql_mode='STRICT_TRANS_TABLES,NO_AUTO_CREATE_USER';"),
      "SET sql_mode='STRICT_TRANS_TABLES';",
      'no trailing comma left behind',
    )
  })

  it('leaves an empty mode list when it was the only mode', () => {
    assertEqual(
      rewrite("SET sql_mode='NO_AUTO_CREATE_USER';"),
      "SET sql_mode='';",
      'an empty sql_mode is valid; a dangling comma is not',
    )
  })

  it('does not touch row data that happens to contain the name', () => {
    // Rewriting a user's data would be far worse than the error we are
    // avoiding, so the rule only fires on a sql_mode assignment.
    const line =
      "INSERT INTO `audit` VALUES (1,'sql_mode=\\'NO_AUTO_CREATE_USER\\' was removed');"
    const result = normalizeMariaDbDumpForMysql(line)

    assertEqual(result.line, line, 'row data is untouched')
    assertEqual(result.counts.sqlModeFlagsRemoved, 0, 'nothing removed')
  })

  it('leaves a mode list that does not contain it alone', () => {
    const line =
      "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;"
    const result = normalizeMariaDbDumpForMysql(line)

    assertEqual(result.line, line, 'unchanged')
    assertEqual(totalRewrites(result.counts), 0, 'nothing rewritten')
  })
})

describe('MariaDB dump normalization: sandbox directive', () => {
  it('drops the sandbox line mariadb-dump opens every dump with', () => {
    const result = normalizeMariaDbDumpForMysql(
      '/*M!999999\\- enable the sandbox mode */',
    )

    assertEqual(result.line, null, 'the line is dropped entirely')
    assertEqual(result.counts.sandboxDirectivesDropped, 1, 'counted')
  })

  it('leaves an ordinary MariaDB versioned comment alone', () => {
    const line = '/*M!100616 SET @@SESSION.SQL_LOG_BIN=0 */;'
    const result = normalizeMariaDbDumpForMysql(line)

    assertEqual(result.line, line, 'unchanged')
    assertEqual(totalRewrites(result.counts), 0, 'nothing rewritten')
  })
})

describe('MariaDB dump normalization: statements left to fail', () => {
  it('does not invent a MySQL equivalent for MariaDB-only objects', () => {
    // Sequences and MariaDB-only types have no MySQL counterpart. Substituting
    // one would put different data in the target than the source holds, so
    // they are left to fail with the server's own error.
    const untouched = [
      'CREATE SEQUENCE `order_seq` START WITH 1 INCREMENT BY 1;',
      '`id` uuid NOT NULL DEFAULT uuid(),',
      '`addr` inet6 DEFAULT NULL,',
      '`embedding` vector(1536) NOT NULL,',
      '`counter` bigint NOT NULL DEFAULT nextval(`order_seq`),',
      // MySQL has json_valid(), so a CHECK constraint using it needs no help.
      '`doc` json DEFAULT NULL CHECK (json_valid(`doc`)),',
    ]

    for (const line of untouched) {
      const result = normalizeMariaDbDumpForMysql(line)
      assertEqual(result.line, line, `unchanged: ${line}`)
      assertEqual(totalRewrites(result.counts), 0, `no rewrites: ${line}`)
    }
  })

  it('leaves an ordinary line untouched', () => {
    const line = "INSERT INTO `test_user` VALUES (1,'Ada','ada@example.com');"
    const result = normalizeMariaDbDumpForMysql(line)

    assertEqual(result.line, line, 'unchanged')
    assertEqual(totalRewrites(result.counts), 0, 'nothing rewritten')
  })
})

describe('collation names in quoted text', () => {
  const cases: Array<[string, string]> = [
    [
      "  `v` varchar(64) COLLATE utf8mb4_uca1400_ai_ci DEFAULT 'it''s utf8mb4_uca1400_ai_ci' COMMENT 'utf8mb3_uca1400_ai_ci',",
      "  `v` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT 'it''s utf8mb4_uca1400_ai_ci' COMMENT 'utf8mb3_uca1400_ai_ci',",
    ],
    [
      "SET NEW.a = \"utf8mb4_uca1400_ai_ci\", NEW.b = 'x\\' utf8mb4_uca1400_ai_ci';",
      "SET NEW.a = \"utf8mb4_uca1400_ai_ci\", NEW.b = 'x\\' utf8mb4_uca1400_ai_ci';",
    ],
    [
      "IF NEW.a = 'x' COLLATE 'utf8mb4_uca1400_ai_ci' THEN",
      "IF NEW.a = 'x' COLLATE 'utf8mb4_0900_ai_ci' THEN",
    ],
  ]
  for (const [line, expected] of cases) {
    it(`converts only the collation: ${line.trim().slice(0, 40)}`, () => {
      assertEqual(rewrite(line), expected, 'quoted text should not change')
    })
  }
})

describe('quoted text and comments that span lines', () => {
  const NAME = 'utf8mb4_uca1400_ai_ci'
  const MAPPED = 'utf8mb4_0900_ai_ci'

  function convert(lines: string[]): string {
    const normalizer = createMariaDbDumpNormalizer()
    return lines.map((line) => normalizer.next(line).line).join('\n')
  }
  // Every collation in these lines is text, except the ones written as REAL.
  function check(lines: string[]): void {
    assertEqual(
      convert(lines.map((line) => line.replaceAll('REAL', NAME))),
      lines.join('\n').replaceAll('REAL', MAPPED),
      'only real collations should change',
    )
  }
  const routine = (...body: string[]) => [
    'DELIMITER ;;',
    '/*!50003 CREATE*/ /*!50003 TRIGGER `t` BEFORE INSERT ON `a` FOR EACH ROW BEGIN',
    ...body,
    'IF NEW.a COLLATE REAL = 1 THEN SET @x = 1; END IF;',
    'END */;;',
    'DELIMITER ;',
    '/*!50003 SET collation_connection = REAL */ ;',
  ]

  const bodies: Array<[string, string[]]> = [
    ['a string', ["SET NEW.a = 'one", `${NAME} it''s \\' ${NAME}`, "';"]],
    ['a line that ends in a backslash', ["SET NEW.a = 'one\\", `${NAME}';`]],
    ['a double-quoted string', ['SET NEW.a = "it\'s', `INSERT ${NAME}`, '";']],
    [
      'a string in an INSERT',
      ["INSERT INTO log VALUES ('one;", `two ${NAME};`, "');"],
    ],
    ['line comments', ["-- it's", "# it's", "SET @a = 1; -- it's"]],
    ['block comments', ["/* it's */ SET @a = 1;", '/* one', "it's", '*/']],
    ['a decrement', ["SET @a = 1--1, @b = 'x';"]],
    [
      'a collation name on its own line',
      ["IF NEW.a = 'x' COLLATE", "  -- it's", "  'REAL' THEN", 'END IF;'],
    ],
  ]
  for (const [name, body] of bodies) {
    it(`follows ${name}`, () => check(routine(...body)))
  }

  it('follows a routine created with NO_BACKSLASH_ESCAPES', () => {
    check([
      "/*!50003 SET sql_mode              = 'NO_BACKSLASH_ESCAPES' */ ;",
      ...routine("SET NEW.a = '\\';", "SET NEW.a = 'one", `${NAME}';`),
      '/*!50003 SET sql_mode              = @saved_sql_mode */ ;',
      ...routine("SET NEW.a = '\\'", `${NAME}';`),
    ])
  })

  it('converts the rest of the dump after text it could not follow', () => {
    check([
      '`left open',
      '-- Table structure',
      'CREATE TABLE `a` (`b` text) COLLATE=REAL;',
      ...routine().slice(0, 2),
      "SET NEW.a = 'left open;",
      'DELIMITER ;',
      'CREATE TABLE `c` (`b` text) COLLATE=REAL;',
    ])
  })
})

describe('normalizeMariaDbDumpFile', () => {
  it('rewrites a whole dump as a stream and reports what it changed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spindb-normalize-'))
    const inputPath = join(dir, 'source.sql')
    const outputPath = join(dir, 'converted.sql')

    const dump = [
      '/*M!999999\\- enable the sandbox mode */',
      '-- MariaDB dump 10.19  Distrib 11.8.8-MariaDB',
      '/*!40101 SET NAMES utf8mb4 */;',
      'CREATE TABLE `test_user` (',
      '  `id` int NOT NULL AUTO_INCREMENT,',
      '  `name` varchar(64) COLLATE utf8mb4_uca1400_ai_ci NOT NULL,',
      '  PRIMARY KEY (`id`)',
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;',
      "INSERT INTO `test_user` VALUES (1,'Ada');",
      "/*!50003 SET sql_mode = 'STRICT_TRANS_TABLES,NO_AUTO_CREATE_USER' */ ;",
      'CREATE TRIGGER `stamp` BEFORE INSERT ON `test_user` FOR EACH ROW SET @x = 1;',
    ].join('\n')
    await writeFile(inputPath, `${dump}\n`)

    const counts = await normalizeMariaDbDumpFile({ inputPath, outputPath })
    const converted = await readFile(outputPath, 'utf8')

    try {
      assertEqual(counts.collationsMapped, 2, 'both collations mapped')
      assertEqual(counts.sqlModeFlagsRemoved, 1, 'one sql_mode flag removed')
      assertEqual(counts.sandboxDirectivesDropped, 1, 'sandbox line dropped')

      assert(
        !converted.includes('uca1400'),
        'no uca1400 collation should survive',
      )
      assert(
        !converted.includes('NO_AUTO_CREATE_USER'),
        'no removed sql_mode should survive',
      )
      assert(
        !converted.includes('sandbox mode'),
        'the sandbox directive should be gone',
      )
      assert(
        converted.includes("INSERT INTO `test_user` VALUES (1,'Ada');"),
        'row data should be carried through unchanged',
      )
      assert(
        converted.includes('CREATE TRIGGER `stamp`'),
        'the trigger should be carried through',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('carries bytes that are not valid UTF-8 through untouched', async () => {
    // mariadb-dump writes a BLOB (and a latin1 column) as escaped raw bytes,
    // not as a hex literal, so a dump is not guaranteed to be valid UTF-8.
    // Reading it as UTF-8 turned every invalid sequence into U+FFFD, which is
    // silent corruption of the user's data.
    const dir = await mkdtemp(join(tmpdir(), 'spindb-normalize-bytes-'))
    const inputPath = join(dir, 'source.sql')
    const outputPath = join(dir, 'converted.sql')

    const source = Buffer.concat([
      Buffer.from(') ENGINE=InnoDB COLLATE=utf8mb4_uca1400_ai_ci;\n'),
      Buffer.from("INSERT INTO `blobs` VALUES (1,'"),
      Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x80, 0xff]),
      Buffer.from("');\n"),
    ])
    await writeFile(inputPath, source)

    try {
      const counts = await normalizeMariaDbDumpFile({ inputPath, outputPath })
      const converted = await readFile(outputPath)

      assertEqual(counts.collationsMapped, 1, 'the DDL line is still rewritten')
      assertEqual(
        converted.toString('latin1'),
        source
          .toString('latin1')
          .replace('utf8mb4_uca1400_ai_ci', 'utf8mb4_0900_ai_ci'),
        'every byte outside the rewritten token survives unchanged',
      )
      assert(
        converted.includes(Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x80, 0xff])),
        'the raw blob bytes should survive byte for byte',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// The shape mariadb-dump 11.x actually writes an extended insert in: the
// keyword on one line, then one row per line, then the terminator. Only the
// first line starts with INSERT.
const EXTENDED_INSERT_DUMP = [
  'CREATE TABLE `t_text` (',
  '  `id` int NOT NULL AUTO_INCREMENT,',
  '  `note` text COLLATE utf8mb4_uca1400_ai_ci NOT NULL,',
  '  PRIMARY KEY (`id`)',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;',
  '/*!40000 ALTER TABLE `t_text` DISABLE KEYS */;',
  'INSERT INTO `t_text` VALUES',
  "(1,'moved the table to utf8mb4_uca1400_ai_ci last week'),",
  "(2,'sql_mode was STRICT_TRANS_TABLES,NO_AUTO_CREATE_USER before'),",
  "(3,'crémant and rosé, naïve café');",
  '/*!40000 ALTER TABLE `t_text` ENABLE KEYS */;',
  'CREATE TABLE `t_after` (',
  '  `id` int NOT NULL,',
  '  `label` varchar(64) COLLATE utf8mb4_uca1400_as_cs NOT NULL',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;',
]

// The three row lines and the keyword line, by index into the fixture above.
const ROW_STATEMENT_LINES = [6, 7, 8, 9]

describe('MariaDB dump normalization: multi-line row statements', () => {
  it('leaves every line of an extended insert untouched, not just the first', () => {
    // mariadb-dump writes one row per line and only the first line carries the
    // INSERT keyword, so a per-line row guard protected the keyword line and
    // none of the rows under it. Row 1 here names a collation and row 2 names
    // a sql_mode; both are the user's own text and must arrive verbatim.
    const normalizer = createMariaDbDumpNormalizer()
    const output = EXTENDED_INSERT_DUMP.map((line) => normalizer.next(line))

    for (const index of ROW_STATEMENT_LINES) {
      assertEqual(
        output[index].line,
        EXTENDED_INSERT_DUMP[index],
        `row statement line ${index} should be byte-identical`,
      )
      assertEqual(
        totalRewrites(output[index].counts),
        0,
        `nothing should be rewritten on row statement line ${index}`,
      )
    }
  })

  it('still rewrites the DDL before the insert and after its terminator', () => {
    const normalizer = createMariaDbDumpNormalizer()
    const output = EXTENDED_INSERT_DUMP.map((line) => normalizer.next(line))

    assertEqual(
      output[2].line,
      '  `note` text COLLATE utf8mb4_0900_ai_ci NOT NULL,',
      'the column collation before the insert is rewritten',
    )
    assertEqual(
      output[4].line,
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;',
      'the table collation before the insert is rewritten',
    )

    // The `;` on the last row line closes the statement, so the guard must be
    // released: a CREATE TABLE after it is DDL again.
    assertEqual(
      output[13].line,
      '  `label` varchar(64) COLLATE utf8mb4_0900_as_cs NOT NULL',
      'the column collation after the insert is rewritten again',
    )
    assertEqual(
      output[14].line,
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;',
      'the table collation after the insert is rewritten again',
    )

    const mapped = output.reduce(
      (total, result) => total + result.counts.collationsMapped,
      0,
    )
    assertEqual(mapped, 4, 'four DDL collations mapped, no row ones')
  })

  it('holds the guard across CRLF line endings', () => {
    // A dump taken on Windows, or read by a splitter that keeps the carriage
    // return, ends every line with \r. The terminator check trims first, so
    // `);\r` still closes the statement and `\r` alone does not open it.
    const normalizer = createMariaDbDumpNormalizer()
    const output = EXTENDED_INSERT_DUMP.map(
      (line) => normalizer.next(`${line}\r`).line,
    )

    for (const index of ROW_STATEMENT_LINES) {
      assertEqual(
        output[index],
        `${EXTENDED_INSERT_DUMP[index]}\r`,
        `row statement line ${index} should be byte-identical, CR included`,
      )
    }
    assertEqual(
      output[14],
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;\r',
      'the guard was released by the CRLF-terminated row line',
    )
  })

  it('does not open the guard on a single-line insert', () => {
    // A one-line INSERT is already terminated, so the DDL on the next line
    // must still be rewritten.
    const normalizer = createMariaDbDumpNormalizer()

    const row = normalizer.next(
      "INSERT INTO `t_text` VALUES (1,'utf8mb4_uca1400_ai_ci');",
    )
    assertEqual(
      row.line,
      "INSERT INTO `t_text` VALUES (1,'utf8mb4_uca1400_ai_ci');",
      'the row is untouched',
    )
    assertEqual(totalRewrites(row.counts), 0, 'nothing rewritten on the row')

    const ddl = normalizer.next('COLLATE=utf8mb4_uca1400_ai_ci;')
    assertEqual(
      ddl.line,
      'COLLATE=utf8mb4_0900_ai_ci;',
      'the next line is DDL again',
    )
    assertEqual(ddl.counts.collationsMapped, 1, 'one collation mapped')
  })

  it('protects a multi-line REPLACE the same way', () => {
    const normalizer = createMariaDbDumpNormalizer()
    const lines = [
      'REPLACE INTO `notes` VALUES',
      "(1,'utf8mb3_uca1400_as_cs is MariaDB only');",
    ]

    const output = lines.map((line) => normalizer.next(line).line)
    assertEqual(output[0], lines[0], 'the keyword line is untouched')
    assertEqual(output[1], lines[1], 'the row line is untouched')
  })

  it('carries an extended insert through the whole file conversion', async () => {
    // The regression as it actually shipped: normalizeMariaDbDumpFile is the
    // only caller a real dump goes through.
    const dir = await mkdtemp(join(tmpdir(), 'spindb-normalize-extended-'))
    const inputPath = join(dir, 'source.sql')
    const outputPath = join(dir, 'converted.sql')
    await writeFile(inputPath, `${EXTENDED_INSERT_DUMP.join('\n')}\n`, 'utf8')

    try {
      const counts = await normalizeMariaDbDumpFile({ inputPath, outputPath })
      const converted = await readFile(outputPath, 'utf8')

      assertEqual(counts.collationsMapped, 4, 'only the DDL collations mapped')
      assert(
        converted.includes(
          "(1,'moved the table to utf8mb4_uca1400_ai_ci last week'),",
        ),
        'the row keeps the collation name the user stored',
      )
      assert(
        converted.includes(
          "(2,'sql_mode was STRICT_TRANS_TABLES,NO_AUTO_CREATE_USER before'),",
        ),
        'the row keeps the sql_mode name the user stored',
      )
      assert(
        converted.includes("(3,'crémant and rosé, naïve café');"),
        'non-ASCII row data survives',
      )
      assert(
        !converted.includes('COLLATE=utf8mb4_uca1400_ai_ci;'),
        'no DDL collation should survive',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('generated column values', () => {
  function rewriteDump(lines: string[]): { lines: string[]; columns: number } {
    const rewriter = createGeneratedColumnRewriter()
    const results = lines.map((line) => rewriter.next(line))
    return {
      lines: results.map((result) => result.line),
      columns: results.reduce((total, result) => total + result.columns, 0),
    }
  }

  const PRODUCTS = [
    'CREATE TABLE `products` (',
    '  `id` int(11) NOT NULL,',
    "  `full, \"na``me` varchar(200) GENERATED ALWAYS AS (concat(`label`,' (',coalesce(`note`,'none;'),')\\n')) VIRTUAL,",
    "  `label` varchar(80) DEFAULT 'AS (x) STORED' COMMENT 'it''s, GENERATED ALWAYS AS (1) STORED',",
    "  `tax` decimal(10,2) GENERATED ALWAYS AS (`id` * 0.2) STORED COMMENT 'a, (b',",
    '  PRIMARY KEY (`id`),',
    '  KEY `k` (`tax`)',
    ') ENGINE=InnoDB;',
  ]

  it('replaces only the generated values, whatever the row text holds', () => {
    const result = rewriteDump([
      ...PRODUCTS,
      'INSERT INTO `products` VALUES',
      "(1,'a (b),\\'\\n;','plain',2.00),",
      "(2,NULL,'comma, \\' \\\" ),( back\\\\',-4.11),(3,'x','\\\\',NULL);",
      "INSERT INTO `products` VALUES (4,'y','z',1.00);",
    ])

    assertEqual(
      result.lines.slice(PRODUCTS.length).join('\n'),
      [
        'INSERT INTO `products` VALUES',
        "(1,DEFAULT,'plain',DEFAULT),",
        "(2,DEFAULT,'comma, \\' \\\" ),( back\\\\',DEFAULT),(3,DEFAULT,'\\\\',DEFAULT);",
        "INSERT INTO `products` VALUES (4,DEFAULT,'z',DEFAULT);",
      ].join('\n'),
      'only the two generated values should change',
    )
    assertEqual(
      result.lines.slice(0, PRODUCTS.length).join('\n'),
      PRODUCTS.join('\n'),
      'the table definition should not change',
    )
    assertEqual(result.columns, 2, 'each column is counted once')
  })

  it('follows the column list written for a table with an INVISIBLE column', () => {
    const result = rewriteDump([
      ...PRODUCTS,
      "INSERT INTO `products` (`tax`, `id`, `label`) VALUES (1.00,5,'a'),",
      "(2.00,6,'b');",
    ])
    assertEqual(
      result.lines.slice(PRODUCTS.length).join('\n'),
      "INSERT INTO `products` (`tax`, `id`, `label`) VALUES (DEFAULT,5,'a'),\n(DEFAULT,6,'b');",
      'positions should come from the column list',
    )
  })

  it('handles a line break inside a table or column name', () => {
    const table = [
      'CREATE TABLE `line',
      'break` (',
      '  `id` int(11) NOT NULL,',
      '  `dou',
      'bled` int(11) GENERATED ALWAYS AS (`id` * 2) STORED',
      ');',
    ]
    const result = rewriteDump([
      ...table,
      'INSERT INTO `line',
      'break` VALUES (3,6),',
      '(4,8);',
      'INSERT INTO `line',
      'break` (`dou',
      'bled`, `id`) VALUES (10,5);',
    ])
    assertEqual(
      result.lines.slice(table.length).join('\n'),
      [
        'INSERT INTO `line',
        'break` VALUES (3,DEFAULT),',
        '(4,DEFAULT);',
        'INSERT INTO `line',
        'break` (`dou',
        'bled`, `id`) VALUES (DEFAULT,5);',
      ].join('\n'),
      'both forms should be rewritten',
    )
  })

  it('does not read DELIMITER inside a quoted name as a directive', () => {
    const table = [
      'CREATE TABLE `t` (',
      '  `id` int(11) NOT NULL,',
      '  `g',
      'DELIMITER $$',
      'x` int(11) GENERATED ALWAYS AS (`id` * 2) STORED',
      ');',
    ]
    const result = rewriteDump([...table, 'INSERT INTO `t` VALUES (1,2);'])
    assertEqual(
      result.lines.at(-1),
      'INSERT INTO `t` VALUES (1,DEFAULT);',
      'the value should be rewritten',
    )
  })

  it('leaves other tables, trigger bodies and unexpected rows alone', () => {
    const untouched = [
      'CREATE TABLE `plain` (',
      "  `a` varchar(80) DEFAULT 'GENERATED ALWAYS AS (1)',",
      "  `b` int(11) DEFAULT (cast('1' as signed)),",
      '  CONSTRAINT `c` CHECK (`b` > 0)',
      ') ENGINE=InnoDB;',
      "INSERT INTO `plain` VALUES ('x',1);",
      "INSERT INTO `products` VALUES (1,'one value short','x');",
      'DELIMITER ;;',
      'INSERT INTO `products` VALUES (1,2,3,4);',
      'END */;;',
      'DELIMITER ;',
    ]
    const result = rewriteDump([...PRODUCTS, ...untouched])
    assertEqual(
      result.lines.slice(PRODUCTS.length).join('\n'),
      untouched.join('\n'),
      'nothing should change',
    )
    assertEqual(result.columns, 0, 'nothing counted')
  })
})

describe('needsMysqlConversion', () => {
  const MARIADB_11 =
    '/*M!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19-11.4.13-MariaDB, for Linux (x86_64)\n--\n'
  const cases: Array<[string, string | Buffer, boolean]> = [
    ['a MariaDB 11 dump', MARIADB_11, true],
    ['a gzipped MariaDB dump', gzipSync(MARIADB_11), true],
    [
      'a large gzipped MariaDB dump',
      // Incompressible, so the reader stops long before the end of the file
      gzipSync(
        Buffer.concat([Buffer.from(MARIADB_11), randomBytes(1_000_000)]),
      ),
      true,
    ],
    [
      'an old MariaDB client',
      '-- MySQL dump 10.17  Distrib 10.3.39-MariaDB, for Linux (x86_64)\n',
      true,
    ],
    [
      'a MySQL dump that only mentions MariaDB',
      "-- MySQL dump 10.13  Distrib 8.4.11, for Linux (x86_64)\n--\n-- Host: MariaDB    Database: from-MariaDB\n-- Server version\t8.4.11\nINSERT INTO `t` VALUES ('\\n-- MariaDB dump 10.19');\n",
      false,
    ],
    [
      'a file with a MariaDB header inside a value',
      "SET @note = 'hello\n-- MariaDB dump 10.19\nworld';\n",
      false,
    ],
    ['a plain SQL file', 'CREATE TABLE t (id INT);\n', false],
    ['an empty file', '', false],
  ]

  for (const [name, content, expected] of cases) {
    it(`${expected ? 'converts' : 'leaves alone'} ${name}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'spindb-header-'))
      try {
        const filePath = join(dir, 'dump.sql')
        await writeFile(filePath, content)
        assertEqual(
          await needsMysqlConversion({
            filePath,
            compressed: typeof content !== 'string',
          }),
          expected,
          name,
        )
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }

  it('does not convert a dump twice', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spindb-header-'))
    try {
      const inputPath = join(dir, 'source.sql')
      const outputPath = join(dir, 'converted.sql')
      await writeFile(inputPath, MARIADB_11)
      await normalizeMariaDbDumpFile({ inputPath, outputPath, forMysql: true })
      assertEqual(
        await needsMysqlConversion({ filePath: outputPath, compressed: false }),
        false,
        'the converted file should be recognized',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('MariaDB dump conversion: memory', () => {
  it('reads the dump only as fast as MySQL takes it', async () => {
    const row = `INSERT INTO t VALUES ('${'x'.repeat(200_000)}');\n`
    let read = 0
    async function* rows() {
      for (; read < 500; read++) yield Buffer.from(row)
    }
    const { stream } = createMysqlDumpStream(Readable.from(rows()))
    let taken = 0
    for await (const _part of stream) {
      if (++taken === 5) break
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert(read < 100, `${read} rows were read for ${taken} parts`)
  })
})
