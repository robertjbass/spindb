/**
 * MariaDB source -> MySQL target restore-from-URL.
 *
 * `spindb restore <mysql-container> --from-url mysql://...` cannot tell from
 * the URL whether the server on the other end is MySQL or MariaDB: they share
 * a wire protocol and a scheme. Getting it wrong is not a degraded dump, it is
 * no dump at all - `mysqldump` 9 cannot even authenticate against MariaDB,
 * because MySQL 9 dropped the `mysql_native_password` client plugin MariaDB's
 * root user still uses.
 *
 * This proves the whole path against real binaries: a real MariaDB server, its
 * real default `utf8mb4_uca1400_ai_ci` collation (which MySQL has never had),
 * a real `json_valid()` CHECK constraint and a real trigger, dumped by the
 * MySQL engine's own `dumpFromConnectionString` and restored into a real
 * MySQL container.
 *
 * The last test covers the reverse direction, a MySQL source with its default
 * login method into MariaDB.
 *
 * Needs BOTH engines' binaries, so it lives outside either engine's suite:
 * `pnpm test:engine mysql-mariadb-interop`.
 */

import { describe, it, before, after } from 'node:test'
import { join } from 'path'
import { tmpdir } from 'os'
import { readFile, rm, writeFile } from 'fs/promises'
import { gzipSync } from 'zlib'
import {
  cleanupTestContainers,
  findConsecutiveFreePorts,
  generateTestName,
  getConnectionString,
  waitForReady,
  runScriptSQL,
  executeQuery,
  TEST_PORTS,
} from './helpers'
import { assert, assertEqual } from '../utils/assertions'
import { containerManager } from '../../core/container-manager'
import { getEngine } from '../../engines'
import { getEngineDefaults } from '../../config/defaults'
import { Engine } from '../../types'

const DATABASE = 'testdb'
const MYSQL_VERSION = '9'
const MARIADB_VERSION = getEngineDefaults('mariadb').defaultVersion

// A schema that is ordinary on MariaDB and, statement for statement, illegal
// on MySQL until the dump is converted:
// - the table collation is MariaDB 11's default, which MySQL does not have,
// - the trigger drags a `NO_AUTO_CREATE_USER` sql_mode through the dump, which
//   MySQL 8+ answers with ERROR 1231,
// - the json_valid() CHECK is the control: MySQL has json_valid(), so it must
//   survive untouched,
// - two of the rows store the literal text `utf8mb4_uca1400_ai_ci` and
//   `NO_AUTO_CREATE_USER`, which is data the conversion must NOT touch. They
//   are the last rows of the insert on purpose: mariadb-dump writes an
//   extended insert one row per line, and only the first line carries the
//   INSERT keyword, so a row guard that reads a single line in isolation
//   protects the first row and rewrites the rest.
const MARIADB_SCHEMA = String.raw`
CREATE TABLE catalog_item (
  id INT NOT NULL AUTO_INCREMENT,
  name VARCHAR(120) NOT NULL,
  attributes JSON DEFAULT NULL CHECK (json_valid(attributes)),
  touched_by VARCHAR(40) DEFAULT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;

CREATE TRIGGER catalog_item_stamp BEFORE INSERT ON catalog_item
FOR EACH ROW SET NEW.touched_by = 'trigger';

INSERT INTO catalog_item (name, attributes) VALUES
  ('bordeaux', '{"color":"red"}'),
  ('crémant', '{"color":"white"}'),
  ('rosé', '{"color":"pink"}'),
  ('moved the table to utf8mb4_uca1400_ai_ci last week', '{"color":"none"}'),
  ('sql_mode was STRICT_TRANS_TABLES,NO_AUTO_CREATE_USER before', '{"color":"none"}');

CREATE TABLE priced (
  id INT PRIMARY KEY,
  label VARCHAR(80) COMMENT 'GENERATED ALWAYS AS (1) STORED',
  summary VARCHAR(200) GENERATED ALWAYS AS (CONCAT(label, ' (', note, ')\n')) VIRTUAL,
  price DECIMAL(10,2),
  tax DECIMAL(10,2) GENERATED ALWAYS AS (price * 0.2) STORED,
  note TEXT,
  raw BLOB,
  KEY by_tax (tax)
);
INSERT INTO priced (id, label, price, note, raw) VALUES
  (1, 'plain', 10, 'x', NULL),
  (2, 'comma, '' " ),( back\\slash', 20.55, 'line1\nline2\r\n(3,''z''),;', x'00FF80275C2C290A0D'),
  (3, NULL, NULL, '\\', x'');

CREATE TABLE noted (
  id INT PRIMARY KEY,
  stamp VARCHAR(64),
  fallback VARCHAR(64) DEFAULT 'utf8mb4_uca1400_ai_ci'
);
CREATE TRIGGER noted_stamp BEFORE INSERT ON noted
FOR EACH ROW SET NEW.stamp = 'it''s
utf8mb4_uca1400_ai_ci';

CREATE TABLE hidden (
  id INT PRIMARY KEY,
  secret INT INVISIBLE DEFAULT 7,
  doubled INT GENERATED ALWAYS AS (id * 2) STORED
);
INSERT INTO hidden (id, secret) VALUES (1, 5), (2, 6);
`

const GENERATED_ROWS = `
SELECT id, HEX(label) AS label, HEX(summary) AS summary, price, tax,
       HEX(note) AS note, HEX(raw) AS raw_hex, NULL AS secret
FROM priced
UNION ALL
SELECT id + 100, NULL, NULL, NULL, doubled, NULL, NULL, secret FROM hidden
ORDER BY id`

async function startContainer(options: {
  engine: Engine
  version: string
  port: number
  name: string
}): Promise<void> {
  const engine = getEngine(options.engine)
  await engine.ensureBinaries(options.version, ({ message }) => {
    console.log(`   ${message}`)
  })
  await containerManager.create(options.name, {
    engine: options.engine,
    version: options.version,
    port: options.port,
    database: DATABASE,
  })
  await engine.initDataDir(options.name, options.version, {
    superuser: 'root',
  })

  const config = await containerManager.getConfig(options.name)
  assert(config !== null, `${options.engine} config should exist`)
  await engine.start(config!)
  await containerManager.updateConfig(options.name, { status: 'running' })

  const ready = await waitForReady(options.engine, options.port)
  assert(ready, `${options.engine} should be ready`)
  await engine.createDatabase(config!, DATABASE)
}

describe('MariaDB source -> MySQL target restore', () => {
  let mariadbPort: number
  let mysqlPort: number
  let mariadbName: string
  let mysqlName: string

  before(async () => {
    await cleanupTestContainers()

    const mariadbPorts = await findConsecutiveFreePorts(
      3,
      TEST_PORTS.mariadb.base,
    )
    const mysqlPorts = await findConsecutiveFreePorts(3, TEST_PORTS.mysql.base)
    mariadbPort = mariadbPorts[0]
    mysqlPort = mysqlPorts[0]
    // The '-test' in the name is what `cleanupTestContainers` matches on, so
    // a crashed run does not leave a container (and a held port) behind.
    mariadbName = generateTestName('mariadb-source-test')
    mysqlName = generateTestName('mysql-target-test')

    console.log(`\n🦭 Starting MariaDB ${MARIADB_VERSION} source...`)
    await startContainer({
      engine: Engine.MariaDB,
      version: MARIADB_VERSION,
      port: mariadbPort,
      name: mariadbName,
    })
    await runScriptSQL(mariadbName, MARIADB_SCHEMA, DATABASE)

    console.log(`\n🐬 Starting MySQL ${MYSQL_VERSION} target...`)
    await startContainer({
      engine: Engine.MySQL,
      version: MYSQL_VERSION,
      port: mysqlPort,
      name: mysqlName,
    })
  })

  after(async () => {
    await cleanupTestContainers()
  })

  it('the source really does use a collation MySQL does not have', async () => {
    // If this stops being true the rest of the test proves nothing.
    const result = await executeQuery(
      mariadbName,
      `SELECT table_collation AS collation_name FROM information_schema.tables
       WHERE table_schema = '${DATABASE}' AND table_name = 'catalog_item'`,
      DATABASE,
    )
    const collation = String(result.rows[0]?.collation_name ?? '')

    assert(
      collation.includes('uca1400'),
      `expected a uca1400 collation on the MariaDB source, got: ${collation}`,
    )
  })

  it('dumps a MariaDB source with mariadb-dump and reports the conversion', async () => {
    console.log('\n📤 Dumping the MariaDB source through the MySQL engine...')
    const mysqlEngine = getEngine(Engine.MySQL)
    const dumpPath = join(tmpdir(), `interop-dump-${Date.now()}.sql`)
    const mysqlConfig = await containerManager.getConfig(mysqlName)
    assert(mysqlConfig !== null, 'MySQL config should exist')

    try {
      const dump = await mysqlEngine.dumpFromConnectionString(
        getConnectionString(Engine.MariaDB, mariadbPort, DATABASE),
        dumpPath,
        { targetVersion: mysqlConfig!.version },
      )

      assertEqual(
        dump.remoteSource?.flavor,
        'mariadb',
        'the source should be recognized as MariaDB from its greeting',
      )
      assertEqual(
        dump.remoteSource?.dumpTool,
        'mariadb-dump',
        'a MariaDB source must be dumped with mariadb-dump',
      )
      assert(
        (dump.remoteSource?.rewrites?.collationsMapped ?? 0) > 0,
        'the uca1400 collation should have been rewritten',
      )

      console.log('\n📥 Restoring into the MySQL target...')
      await mysqlEngine.restore(mysqlConfig!, dumpPath, {
        database: DATABASE,
        createDatabase: false,
      })
    } finally {
      await rm(dumpPath, { force: true })
    }
  })

  it('lands the rows in MySQL', async () => {
    const result = await executeQuery(
      mysqlName,
      'SELECT name AS item_name FROM catalog_item ORDER BY id',
      DATABASE,
    )
    const names = result.rows.map((row) => String(row.item_name))

    assertEqual(names.length, 5, 'all five rows should have crossed engines')
    assert(
      names.includes('crémant'),
      `non-ASCII data should survive the collation rewrite, got: ${names.join(', ')}`,
    )
  })

  it('recreates generated columns and computes the same values', async () => {
    const source = await executeQuery(mariadbName, GENERATED_ROWS, DATABASE)
    const target = await executeQuery(mysqlName, GENERATED_ROWS, DATABASE)
    assertEqual(source.rows.length, 5, 'the source should hold five rows')
    assertEqual(
      JSON.stringify(target.rows),
      JSON.stringify(source.rows),
      'every value should match the MariaDB source',
    )

    const columns = await executeQuery(
      mysqlName,
      `SELECT CONCAT(column_name, ':', extra) AS col
       FROM information_schema.columns
       WHERE table_schema = '${DATABASE}' AND generation_expression <> ''
       ORDER BY column_name`,
      DATABASE,
    )
    assertEqual(
      columns.rows.map((row) => String(row.col)).join('|'),
      'doubled:STORED GENERATED|summary:VIRTUAL GENERATED|tax:STORED GENERATED',
      'the columns should still be generated on MySQL',
    )
  })

  it('leaves row data that names a collation or a sql_mode verbatim', async () => {
    // The conversion rewrites DDL, never data. Both of these are ordinary
    // strings a user is entitled to store (a migration log, a schema-tracking
    // table), and they sit in the middle of an extended insert, where
    // mariadb-dump puts one row per line and only the first line starts with
    // the INSERT keyword the row guard matches on. A guard applied to each
    // line in isolation therefore protected the first row only, and the
    // collation row arrived saying `utf8mb4_0900_ai_ci`: the target holding
    // something the source never said.
    const result = await executeQuery(
      mysqlName,
      `SELECT name AS item_name FROM catalog_item
       WHERE name LIKE '%uca1400%' OR name LIKE '%NO_AUTO_CREATE_USER%'
       ORDER BY id`,
      DATABASE,
    )
    const names = result.rows.map((row) => String(row.item_name))

    assert(
      names.includes('moved the table to utf8mb4_uca1400_ai_ci last week'),
      `the stored collation name should be untouched, got: ${names.join(' | ')}`,
    )
    assert(
      names.includes(
        'sql_mode was STRICT_TRANS_TABLES,NO_AUTO_CREATE_USER before',
      ),
      `the stored sql_mode name should be untouched, got: ${names.join(' | ')}`,
    )
  })

  it('rewrites the collation to one MySQL has', async () => {
    const result = await executeQuery(
      mysqlName,
      `SELECT table_collation AS collation_name FROM information_schema.tables
       WHERE table_schema = '${DATABASE}' AND table_name = 'catalog_item'`,
      DATABASE,
    )
    const collation = String(result.rows[0]?.collation_name ?? '')

    assertEqual(
      collation,
      'utf8mb4_0900_ai_ci',
      'the MariaDB uca1400 collation should have become the MySQL 0900 one',
    )
  })

  it('carries the trigger across, working', async () => {
    const triggers = await executeQuery(
      mysqlName,
      `SELECT trigger_name AS name FROM information_schema.triggers
       WHERE trigger_schema = '${DATABASE}'`,
      DATABASE,
    )
    assert(
      triggers.rows.some((row) => String(row.name) === 'catalog_item_stamp'),
      'the trigger should exist on the MySQL target',
    )

    // The NO_AUTO_CREATE_USER sql_mode around the trigger is what MySQL
    // rejects with ERROR 1231; a working trigger proves it was stripped.
    await runScriptSQL(
      mysqlName,
      'INSERT INTO catalog_item (name, attributes) VALUES (\'muscat\', \'{"color":"amber"}\');',
      DATABASE,
    )
    const stamped = await executeQuery(
      mysqlName,
      "SELECT touched_by AS stamp FROM catalog_item WHERE name = 'muscat'",
      DATABASE,
    )
    assertEqual(
      String(stamped.rows[0]?.stamp ?? ''),
      'trigger',
      'the restored trigger should fire on the MySQL target',
    )
  })

  it('keeps a collation name that is only text in a trigger or default', async () => {
    await runScriptSQL(
      mysqlName,
      'INSERT INTO noted (id) VALUES (9);',
      DATABASE,
    )
    const result = await executeQuery(
      mysqlName,
      'SELECT stamp, fallback FROM noted WHERE id = 9',
      DATABASE,
    )
    assertEqual(
      `${result.rows[0]?.stamp}|${result.rows[0]?.fallback}`,
      // The mysql client prints a line break as `\n`.
      "it's\\nutf8mb4_uca1400_ai_ci|utf8mb4_uca1400_ai_ci",
      'the text should be what the source schema says',
    )
  })

  it('keeps the json_valid CHECK constraint, which MySQL also has', async () => {
    const checks = await executeQuery(
      mysqlName,
      `SELECT check_clause AS clause FROM information_schema.check_constraints
       WHERE constraint_schema = '${DATABASE}'`,
      DATABASE,
    )
    assert(
      checks.rows.some((row) => String(row.clause).includes('json_valid')),
      'the json_valid CHECK should survive unconverted',
    )
  })

  for (const compressed of [false, true]) {
    const kind = compressed ? 'gzipped' : 'plain'
    it(`restores a ${kind} MariaDB dump file into MySQL`, async () => {
      const target = `filedb_${kind}`
      const mysqlEngine = getEngine(Engine.MySQL)
      const mysqlConfig = await containerManager.getConfig(mysqlName)
      const mariadbConfig = await containerManager.getConfig(mariadbName)
      assert(
        mysqlConfig !== null && mariadbConfig !== null,
        'both configs should exist',
      )
      const dumpPath = join(tmpdir(), `interop-file-${kind}-${Date.now()}.sql`)
      try {
        await getEngine(Engine.MariaDB).backup(mariadbConfig!, dumpPath, {
          database: DATABASE,
          format: 'sql',
        })
        const dump = await readFile(dumpPath)
        const file = compressed ? gzipSync(dump) : dump
        await writeFile(dumpPath, file)

        const result = await mysqlEngine.restore(mysqlConfig!, dumpPath, {
          database: target,
        })
        assertEqual(
          result.conversion?.rewrites.generatedColumnsRecalculated,
          3,
          'the conversion should be reported',
        )
        assert(
          (await readFile(dumpPath)).equals(file),
          'the dump file itself should not change',
        )
      } finally {
        await rm(dumpPath, { force: true })
      }

      const names =
        'SELECT id, HEX(name) AS name_hex FROM catalog_item ORDER BY id'
      for (const query of [GENERATED_ROWS, names]) {
        const source = await executeQuery(mariadbName, query, DATABASE)
        const restored = await executeQuery(mysqlName, query, target)
        assertEqual(
          JSON.stringify(restored.rows),
          JSON.stringify(source.rows),
          'every value should match the MariaDB source',
        )
      }
    })
  }

  it('imports a MySQL source that uses its default login into MariaDB', async () => {
    // The reverse direction. The MySQL user has no plugin named, so it gets
    // `caching_sha2_password`, which mariadb-dump can only answer with the
    // client plugin that ships beside it. `utf8mb4_ru_0900_ai_ci` is a
    // collation no MariaDB version knows, so it must be converted everywhere.
    const reverse = 'reversedb'
    const user = 'mover'
    const password = 'made/up@1#'
    const mariadbEngine = getEngine(Engine.MariaDB)
    const mysqlConfig = await containerManager.getConfig(mysqlName)
    const mariadbConfig = await containerManager.getConfig(mariadbName)
    assert(
      mysqlConfig !== null && mariadbConfig !== null,
      'both configs should exist',
    )
    await getEngine(Engine.MySQL).createDatabase(mysqlConfig!, reverse)
    await mariadbEngine.createDatabase(mariadbConfig!, reverse)

    await runScriptSQL(
      mysqlName,
      `CREATE USER '${user}'@'%' IDENTIFIED BY '${password}';
       GRANT ALL ON ${reverse}.* TO '${user}'@'%';
       GRANT PROCESS ON *.* TO '${user}'@'%';
       CREATE TABLE owner (
         id INT PRIMARY KEY,
         name VARCHAR(80) COLLATE utf8mb4_ru_0900_ai_ci,
         prefs JSON
       ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
       CREATE TABLE pet (
         id INT PRIMARY KEY,
         owner_id INT NOT NULL,
         label VARCHAR(80),
         CONSTRAINT pet_owner FOREIGN KEY (owner_id) REFERENCES owner (id)
       ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
       CREATE TRIGGER pet_label BEFORE INSERT ON pet
         FOR EACH ROW SET NEW.label = CONCAT('pet ', NEW.id);
       CREATE VIEW pet_names AS
         SELECT pet.id, owner.name, pet.label FROM pet
         JOIN owner ON owner.id = pet.owner_id;
       INSERT INTO owner VALUES
         (1, 'Zoë', '{"a":1}'), (2, 'utf8mb4_ru_0900_ai_ci', NULL);
       INSERT INTO pet (id, owner_id) VALUES (1, 1), (2, 2);`,
      reverse,
    )

    const dumpPath = join(tmpdir(), `interop-reverse-${Date.now()}.sql`)
    try {
      const dump = await mariadbEngine.dumpFromConnectionString(
        `mysql://${user}:${encodeURIComponent(password)}@127.0.0.1:${mysqlPort}/${reverse}`,
        dumpPath,
        { targetVersion: mariadbConfig!.version },
      )
      assertEqual(
        dump.remoteSource?.flavor,
        'mysql',
        'the source should be recognized as MySQL from its greeting',
      )
      await mariadbEngine.restore(mariadbConfig!, dumpPath, {
        database: reverse,
        createDatabase: false,
      })
    } finally {
      await rm(dumpPath, { force: true })
    }

    // A trigger that was carried over labels this row on the target.
    await runScriptSQL(
      mariadbName,
      'INSERT INTO pet (id, owner_id) VALUES (3, 1);',
      reverse,
    )
    const result = await executeQuery(
      mariadbName,
      'SELECT id, name AS owner_name, label FROM pet_names ORDER BY id',
      reverse,
    )
    assertEqual(
      result.rows
        .map((row) => `${row.id}:${row.owner_name}:${row.label}`)
        .join('|'),
      '1:Zoë:pet 1|2:utf8mb4_ru_0900_ai_ci:pet 2|3:Zoë:pet 3',
      'rows, view and trigger should match the MySQL source',
    )

    // MariaDB has no `->>`, and MySQL runs an enabled event right away.
    await runScriptSQL(
      mysqlName,
      `CREATE PROCEDURE mysql_only() SELECT prefs->>'$.a' FROM owner;
       CREATE FUNCTION twice(n INT) RETURNS INT DETERMINISTIC RETURN n * 2;
       CREATE EVENT tidy ON SCHEDULE EVERY 1 DAY DO DELETE FROM pet;`,
      reverse,
    )
    async function copyAs(login: string): Promise<string[]> {
      return mariadbEngine.copyRemoteStoredCode(mariadbConfig!, {
        fromUrl: `mysql://${login}@127.0.0.1:${mysqlPort}/${reverse}`,
        database: reverse,
      })
    }
    const unread = await copyAs(`${user}:${encodeURIComponent(password)}`)
    assert(
      unread.some((warning) => /could not be read.*`twice`/.test(warning)),
      `a login that may not read a routine should be told: ${unread.join()}`,
    )
    const warnings = await copyAs('root')
    assertEqual(
      warnings.length,
      2,
      `one refused procedure, one event: ${warnings.join()}`,
    )
    assert(warnings[0].includes('`mysql_only`'), warnings[0])
    const copied = await executeQuery(
      mariadbName,
      `SELECT twice(4) AS doubled, status FROM information_schema.events
       WHERE event_schema = '${reverse}' AND event_name = 'tidy'`,
      reverse,
    )
    assertEqual(String(copied.rows[0]?.doubled), '8', 'the function works')
    assertEqual(copied.rows[0]?.status, 'DISABLED', 'the event is off')
  })
})
