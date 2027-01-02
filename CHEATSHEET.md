# SpinDB Cheatsheet

Quick reference for all SpinDB commands.

## Container Lifecycle

```bash
spindb create mydb                      # Create PostgreSQL (default engine, PostgreSQL 19)
spindb create mydb -e mysql             # Create MySQL
spindb create mydb -e mysql --memory-budget-mb 256  # Lean MySQL (perf_schema off + small buffer pool)
spindb create mydb -e mariadb           # Create MariaDB
spindb create mydb -e sqlite            # Create SQLite
spindb create mydb -e duckdb            # Create DuckDB
spindb create mydb -e mongodb           # Create MongoDB
spindb create mydb -e ferretdb          # Create FerretDB (v2 on macOS/Linux, v1 on Windows)
spindb create mydb -e ferretdb --db-version 1  # FerretDB v1 (plain PG backend, all platforms)
spindb create mydb -e ferretdb --db-version 2  # FerretDB v2 (DocumentDB backend, macOS/Linux only)
spindb create mydb -e documentdb        # Create standalone DocumentDB (Linux x64/ARM64, Apple Silicon macOS 14+)
spindb create mydb -e documentdb --database app  # DocumentDB with a named primary database
spindb create mydb -e redis             # Create Redis
spindb create mydb -e valkey            # Create Valkey
spindb create mydb -e clickhouse        # Create ClickHouse
spindb create mydb -e qdrant            # Create Qdrant
spindb create mydb -e meilisearch       # Create Meilisearch
spindb create mydb -e couchdb           # Create CouchDB
spindb create mydb -e cockroachdb       # Create CockroachDB (no longer actively tested)
spindb create mydb -e surrealdb         # Create SurrealDB (no longer actively tested)
spindb create mydb -e questdb           # Create QuestDB
spindb create mydb -e typedb            # Create TypeDB (default 3.14.1)
spindb create mydb -e influxdb          # Create InfluxDB
spindb create mydb -e weaviate          # Create Weaviate
spindb create mydb -e tigerbeetle       # Create TigerBeetle
spindb create mydb -e libsql            # Create LibSQL (macOS/Linux only)
spindb create mydb --db-version 17      # Specific version (any prefix works)
spindb create mydb --start              # Create and start
spindb create mydb --no-start           # Create without starting (skip prompt)
spindb create mydb --connect            # Create, start and open a shell
spindb create mydb -p 5440 --strict-port  # Fail if the port is taken instead of moving to a free one
spindb create mydb -e sqlite --path ./data/app.sqlite  # File location for SQLite/DuckDB
spindb create mydb --from backup.sql    # Create from backup
spindb create mydb --show-deprecated    # Show deprecated versions in picker

spindb start mydb --no-scheduled-jobs    # PostgreSQL: temporary start with jobs paused
spindb start mydb                       # Start container (offers to download missing binaries on a TTY)
spindb start mydb -f                    # Start (download missing binaries without asking)
spindb start mydb --bind 0.0.0.0        # Listen on all interfaces, not just localhost (persisted)
spindb start mydb --auth                # Enable auth: MongoDB --auth, FerretDB SCRAM (persisted)
spindb start mydb --no-auth             # Disable auth: restore default no-auth mode (persisted)
spindb start mydb --memory-budget-mb 256  # Run lean within a 256MB budget (0 clears it, persisted)
spindb start mydb --no-recreate-database  # Leave a dropped primary database missing (default recreates it)
spindb start mydb --strict-port         # Fail if the configured port is in use instead of moving
spindb start --was-running              # Start everything that was running before a restart (same ports)
spindb start --was-running --dry-run --json  # Only list them, for scripts
spindb stop mydb                        # Stop container
spindb stop --all                       # Stop all containers
spindb delete mydb -f                   # Force delete (stops if running, skips prompt)
spindb list                             # List all containers
spindb list --running                   # Only containers running now
spindb list --was-running               # Running when the machine last shut down or restarted
spindb info mydb                        # Show container details
spindb ports                            # Show ports for all containers
spindb ports mydb                       # Show ports for one container
spindb ports --running                  # Only running containers
spindb ports --json                     # JSON output
```

### Redis and Valkey stop waits for the snapshot

`spindb stop` on Redis or Valkey runs `SHUTDOWN SAVE` and waits for the process to exit. The wait scales with the dataset (`used_memory` or `dump.rdb`, whichever is larger: 30 s plus 1 s per 10 MB) and keeps going while the snapshot's `temp-*.rdb` is still growing, so a large dataset is never killed mid-save. If stopping could lose data (the save failed, the server rejected `SHUTDOWN SAVE` for auth or ACL reasons, or the snapshot stopped changing), `stop` exits non-zero and leaves the server running with its data intact. `stop` never SIGKILLs Redis or Valkey; `stop --all` reports such a container and carries on with the rest.

### A dropped primary database is reported, not hidden

`spindb start` makes sure the container's primary database exists. On
PostgreSQL, MySQL, MariaDB, CockroachDB, and ClickHouse (where a database is
listed even when empty) it first checks whether the database is there, so a
primary dropped inside the server (`DROP DATABASE appdb`) no longer comes back
silently. By default start still recreates it, empty, and prints a warning;
`--no-recreate-database` leaves it missing and start still succeeds. `--json`
reports what happened:

```json
{ "success": true, "name": "mydb", "primaryDatabase": { "name": "appdb", "state": "recreated" } }
```

| `state` | Meaning |
|---|---|
| `present` | Listed before start touched it (an empty database counts) |
| `created` | First start of a container made with `create --no-start`; it never existed |
| `recreated` | It was missing and start created it again, empty |
| `missing` | It is missing and start left it (`--no-recreate-database`, or the create failed) |
| `unknown` | The engine cannot tell (MongoDB, FerretDB, and every non-SQL engine), or the listing failed |

`unknown` never means absent: those engines keep the old behavior exactly, and
`--no-recreate-database` has no effect on them. On a durable engine whose
listing failed, `--no-recreate-database` skips the create rather than risk
recreating a dropped database.

### Version selection (`--db-version`)

`--db-version` accepts a full version or any prefix of one, for every engine.
A major version resolves to the release hostdb pins as that line's default,
which is not always the newest one (PostgreSQL `18` stays on 18.6.0 while
18.7.0 is opt-in). Any other prefix resolves to the newest available release
that matches it. The container stores the resolved full version so later spindb
upgrades never move it onto a different binary.

```bash
spindb create mydb -e postgresql --db-version 19       # 19 default     -> 19.0.0 (stable)
spindb create mydb -e postgresql --db-version 18       # 18 default     -> 18.6.0
spindb create mydb -e postgresql --db-version 18.7     # newest 18.7.x  -> 18.7.0
spindb create mydb -e postgresql --db-version 18.4.0   # exact version, pinned as-is
spindb create mydb -e influxdb --db-version 3.10       # newest 3.10.x  -> 3.10.5
spindb create mydb -e clickhouse --db-version 25.12    # 4-part scheme  -> 25.12.3.21
```

Matching happens on version-segment boundaries, never as a substring: `3.1`
does not match `3.10.5`, it is simply an unknown version. Prereleases stay
opt-in, so `19` resolves to the stable 19.0.0, never to a release candidate;
ask for the channel (`--db-version 19.0.0-rc` resolves to `19.0.0-rc.2`) or the
exact token to get one. A prefix that matches nothing reports the versions that
do exist.

Run `spindb engines download <engine>` with no version to browse the versions
an engine offers.

DuckDB 2.0 GA is available explicitly with
`spindb create analytics -e duckdb --db-version 2` or
`spindb engines download duckdb 2.0.0`. The default remains on the 1.x line at 1.5.6;
existing file pins and explicit older-version creation are preserved.

New DuckDB databases save the selected exact patch. Connect (including `--ui`),
the menu Web UI and shell, query, backup, restore, branch, reset, and rename
preserve that pin, even when another DuckDB
version becomes the preferred binary. Older/imported files without a saved pin
keep their existing behavior. If the pinned binary is missing, the error gives
`spindb engines download duckdb <exact>`; install that patch and retry. SpinDB
does not silently substitute another patch. Keep pinned binaries installed;
there is currently no supported command to change a file's pin.

## Connect & Query

```bash
spindb connect mydb                     # Open database shell
spindb connect mydb -d otherdb          # Connect to specific database
spindb connect mydb --pgcli             # Use pgcli (PostgreSQL/CockroachDB)
spindb connect mydb --mycli             # Use mycli (MySQL/MariaDB)
spindb connect mydb --litecli           # Use litecli (SQLite)
spindb connect mydb --iredis            # Use iredis (Redis/Valkey)
spindb connect mydb --dblab             # Use dblab visual TUI
spindb connect mydb --install-dblab     # Download dblab + connect
spindb connect mydb --ui                # Open built-in Web UI (DuckDB only)

spindb run mydb -c "SELECT 1"           # Run inline SQL/JS/command
spindb run mydb ./schema.sql            # Run SQL file
spindb run mydb -d analytics ./init.sql # Run on specific database
spindb run myredis -c "SET foo bar"     # Run Redis command
spindb run mych -c "SELECT 1"           # Run ClickHouse SQL
spindb run mycrdb -c "SELECT 1"         # Run CockroachDB SQL
spindb run mysurreal -c "SELECT * FROM users"  # Run SurrealQL
spindb run myquest -c "SELECT * FROM sensors"  # Run QuestDB SQL

# Query with structured output (table or JSON)
spindb query mydb "SELECT * FROM users"                 # Table output
spindb query mydb "SELECT * FROM users" --json          # JSON output
spindb query mydb "SELECT * FROM users" -d analytics    # Specific database
spindb query myferret "users.find({}).sort({id: 1})"    # MongoDB/FerretDB query
spindb query myferret "users.find({age: {\$gt: 25}})" --json  # FerretDB JSON output
```

> **`run` vs `query`:** Use `run` for executing scripts and fire-and-forget commands (migrations, seeds, DDL). Use `query` when you need structured results back: it outputs a formatted table by default, or JSON with `--json`.
>
> **REST API Engines:** Qdrant, Meilisearch, CouchDB, InfluxDB, Weaviate, and LibSQL use REST APIs instead of CLI shells.
> `spindb connect` shows REST API info (LibSQL shows curl examples). Qdrant, Meilisearch, CouchDB, and Weaviate have web dashboards. InfluxDB and LibSQL are API-only (no web UI). `spindb run` is not available for these engines via the interactive menu.

## Web Panels

Some engines have browser-based interfaces available from the console menu (`spindb connect` or interactive menu → Open console).

| Engine | Web Panel | Notes |
|--------|-----------|-------|
| PostgreSQL | pgweb | Downloaded on first use, runs as background process |
| CockroachDB | pgweb | Same pgweb binary, uses PG wire protocol |
| FerretDB | pgweb | Same pgweb binary, connects to PG backend |
| DuckDB | Web UI | Built-in extension at `http://localhost:4213` |
| ClickHouse | Play UI | Built-in at `http://localhost:{http_port}/play` |
| Qdrant | Web UI | Downloaded separately, served by Qdrant |
| Meilisearch | Dashboard | Built-in at `http://localhost:{port}/` |
| CouchDB | Fauxton | Built-in at `http://localhost:{port}/_utils` |
| QuestDB | Web Console | Built-in at `http://localhost:{http_port}/` |

**pgweb** is a standalone web panel for browsing and querying PostgreSQL-compatible databases. It runs as a background process and opens in your browser.

- **Start**: Select "Open pgweb" from the console menu (downloads automatically on first use)
- **Stop**: Select "Stop pgweb" from the container submenu or console menu, or it stops automatically when the database stops
- **Port**: Dynamically allocated starting at 8081

## Link Remote Databases

Link external databases (cloud-hosted or local non-SpinDB instances) to manage through SpinDB.

```bash
# Link by connection string (engine auto-detected from scheme)
spindb link "postgresql://user:pass@ep-cool-123.neon.tech/mydb"
spindb link "mysql://root:pass@db.planetscale.com/mydb"
spindb link "mongodb+srv://user:pass@cluster.mongodb.net/mydb"
spindb link "redis://default:pass@us1-cat.upstash.io:6379"

# Custom name
spindb link "postgresql://user:pass@host/db" production-pg

# Specify engine when scheme is ambiguous (http/https)
spindb link "http://localhost:6333" --engine qdrant

# Override database name
spindb link "postgresql://user:pass@host/db" -d analytics

# JSON output
spindb link "postgresql://user:pass@host/db" --json

# Connect to linked database
spindb connect production-pg

# View connection string
spindb url production-pg               # Redacted (password hidden)
spindb url production-pg --password    # Full connection string

# Unlink (removes local metadata only, remote database not affected)
spindb delete production-pg
```

**Auto-detected providers:** Neon, Supabase, PlanetScale, Upstash, Railway, Aiven, CockroachDB Cloud

**Supported operations:** `connect`, `url`, `info`, `list`, `delete` (unlink), `databases`, `query`

**Not yet supported:** `backup`, `run`, `restore`, `export`, `clone`, `branch`, `start`, `stop`, `logs`

## Connection Strings

```bash
spindb url mydb                         # Print connection string
spindb url mydb --copy                  # Copy to clipboard
spindb url mydb -d analytics            # URL for specific database
spindb url mydb --json                  # JSON with host/port/user details
spindb url mydb --password              # Full URL with password (remote only)
```

## Find Container

Find which container matches a port or connection URL. Useful for scripting.

```bash
spindb which --port 5432                # Find container on port 5432
spindb which --url "$DATABASE_URL"      # Find container matching URL
spindb which --port 5432 --running      # Only match running containers
spindb which --port 5432 --json         # JSON output for scripting

# Use in scripts to auto-detect container
CONTAINER=$(spindb which --url "$DATABASE_URL")
spindb pull "$CONTAINER" --from-env PROD_DB_URL
```

## Resolve Binary Paths

Find the absolute path to an engine's binary. Useful for scripting when you need to call tools directly.

```bash
spindb bin-path postgresql                   # Default tool (psql)
spindb bin-path postgresql --tool pg_dump    # Specific tool
spindb bin-path redis --tool redis-server    # Server binary
spindb bin-path pg                           # Aliases work (pg, mongo, etc.)
spindb bin-path postgresql --json            # JSON output

# Use in scripts
PSQL=$(spindb bin-path postgresql)
PG_DUMP=$(spindb bin-path pg --tool pg_dump)
$PG_DUMP -Fc mydb > backup.dump
```

## Backup & Restore

```bash
spindb backup mydb                      # Backup (default format)
spindb backup mydb --format sql         # Plain SQL backup
spindb backup mydb --format custom      # PostgreSQL custom format
spindb backup mydb -o ~/backups         # Custom output directory
spindb backup mydb -d analytics         # Backup specific database
                                        # A database the server proves absent fails fast with
                                        # code "database_not_found" (see below)

spindb backups                          # List backups in current directory
spindb backups --all                    # Include ~/.spindb/backups
spindb backups ./data --limit 50        # List backups in specific directory

spindb restore mydb ./backup.sql        # Restore from file
spindb restore mydb ./backup.dump -f    # Force overwrite (saves a copy, then drop + recreate the DB)
spindb restore mydb ./backup.dump -f --no-backup  # Do not save a copy first
spindb restore mylibsql ./app.db -f     # Turn an ordinary SQLite file into a libSQL database
spindb restore mydb ./backup.dump --into-existing  # In-place: restore INTO the existing DB
                                        # (no DROP DATABASE; safe with live connections / a pooler).
                                        # Replaces the backed-up objects; objects added after the
                                        # backup survive. Wire engines only (pg/mysql/mariadb/mongo/
                                        # ferret/cockroach/clickhouse/questdb).
spindb restore mydb ./backup.dump --pre-sql ./shims.sql  # Run a SQL file against the target
                                        # AFTER it is created and BEFORE the restore. For the
                                        # compatibility shims a dump needs and the target lacks:
                                        # a missing extension, roles the dump grants to, a
                                        # function a column default calls. PostgreSQL, MySQL and
                                        # MariaDB. Works with --into-existing too (it runs before
                                        # that restore as well). A shim that fails aborts the
                                        # restore, and rolls back the database this restore
                                        # created (never one you already had).
spindb restore mydb ./backup.dump --with-privileges  # Replay the dump's GRANT/REVOKE statements
                                        # instead of dropping them. PostgreSQL only, and only for
                                        # custom/tar/directory dumps (a plain-SQL dump is replayed
                                        # by psql exactly as written, so its grants always ran and
                                        # the flag is a no-op). Object OWNERSHIP is still stripped.
                                        # A grant to a role this container does not have becomes a
                                        # reported object error instead of silence - pair it with
                                        # --pre-sql to create those roles first. Reported as
                                        # privilegesRestored: true in --json.

# Restore from remote database (not Meilisearch, Weaviate or TigerBeetle: they cannot send a copy)
spindb restore mydb --from-url "postgresql://user:pass@host:5432/db"
spindb restore mydb --from-url "mysql://root:pass@host:3306/db"
spindb restore mydb --from-url "mongodb://user:pass@host:27017/db"
spindb restore mydb --from-url "redis://:password@host:6379/0"
spindb restore mydb --from-url "clickhouse://default:pass@host:8123/db"
spindb restore mydb --from-url "http://host:6333?api_key=KEY"  # Qdrant
spindb restore mydb --from-url "http://user:pass@host:5984/db" # CouchDB
spindb restore mydb --from-url "postgresql://root@host:26257/db?sslmode=disable"  # CockroachDB
spindb restore mydb --from-url "ws://root:root@host:8000/ns/db"  # SurrealDB
spindb restore mydb --from-url "postgresql://admin:quest@host:8812/qdb"  # QuestDB
spindb restore mydb --from-url "http://host:8086/db?token=TOKEN"       # InfluxDB
spindb restore mydb --from-url "libsql://host?authToken=TOKEN"         # libSQL
```

The tool that takes a remote dump follows the SOURCE server, not the container
you are restoring into. A `mysql://` URL can reach either MySQL or MariaDB, so
spindb reads the server's greeting first and dumps a MariaDB source with
`mariadb-dump` (downloading MariaDB's client tools if you have none), then
converts the dump for the MySQL target: MariaDB's `uca1400` collations become
their MySQL `0900` counterparts, the `NO_AUTO_CREATE_USER` sql_mode MySQL 8+
rejects is dropped, and generated columns are recalculated by MySQL. What was
converted is printed, and reported under `remoteSource` in `--json`. MariaDB-only objects (sequences, `UUID`, `INET4`,
`INET6`, `VECTOR`) have no MySQL equivalent and are left to fail with the
server's own error rather than silently changed. A dump file taken from MariaDB
(`.sql` or gzipped) gets the same conversion when you restore it into MySQL, and
`--json` reports it under `rewrites`. The other way round, a MySQL
source going into MariaDB is dumped with `mariadb-dump`, and the MySQL `0900`
collations that the target version does not know become `uca1400` ones. Encode
special characters in the user name and password (`p@ss` is `p%40ss`).
PostgreSQL already worked this way, swapping in a `pg_dump` that can read the remote major version.

A remote MySQL or MariaDB dump is compressed on the wire. `mysqldump` is run
with `--compression-algorithms=zlib`, and a source that the greeting identifies
as MariaDB is dumped with `mariadb-dump --compress`. Row data compresses
heavily, so a slow or distant source finishes in a fraction of the transfer: a
23 MB dump measured here moved 342 KB across the connection instead of 23 MB.
Compression is negotiated, so a server without it is dumped uncompressed as
before, and it applies only to a dump taken from a connection string, never to
`spindb backup` on a local container. A non-MariaDB source is never dumped with
`mariadb-dump --compress`, because that combination can hang instead of
reporting a connection error.

A MySQL or MariaDB `spindb backup` (both formats, and the database copy and
export paths built on it) includes stored procedures, functions and scheduled
events, not only tables, views and triggers. DEFINER clauses are kept as
written, so restore as an account that may create objects for those owners
(the local root account does). Restoring an event does not turn the event
scheduler on: MariaDB starts with it off, MySQL with it on.

`restore --from-url`, `pull` and `create --from` copy them from a MySQL or
MariaDB source too, one by one, after the tables and rows are in place. Events
arrive switched off, so that they do not run on two servers at once: switch one
on with `ALTER EVENT <name> ENABLE`. Procedures and functions get
`SQL SECURITY INVOKER`, so they run with the rights of the user who calls them.
One that the target already has is kept. What cannot be copied never fails the
import. It is printed, and listed in `warnings` in `--json` (omitted when there
is nothing to report): an object the target does not accept, or routines and
events the source login may not read.

On PostgreSQL, MySQL, MariaDB, CockroachDB, and ClickHouse, `spindb backup -d
<name>` checks that the database exists before dumping. When the server's
listing proves it absent, the backup exits non-zero instead of passing the dump
tool's raw error through:

```json
{
  "error": "Database \"appdb\" does not exist in container \"mydb\". Available databases: otherdb. Back up one of those with -d <name>. To refresh the tracked list, run: spindb databases refresh mydb",
  "code": "database_not_found",
  "database": "appdb",
  "availableDatabases": ["otherdb"]
}
```

`availableDatabases` excludes system databases. A listing that fails or cannot
speak for the name (another engine, a system database) never blocks the
backup: it proceeds exactly as before.

Remote MySQL/MariaDB imports reassign explicit object `DEFINER` accounts to the
importing login (`CURRENT_USER`). Row bytes and `SQL SECURITY` settings are
preserved. The human-readable warning and
`remoteSource.rewrites.definersRewritten` in `--json` report the number changed.
Restoring a local backup keeps its original definers.

If a `--from-url` restore is interrupted (Ctrl-C, or a `SIGTERM`/`SIGHUP` from
whatever is supervising it), the partial dump it was writing to
`$TMPDIR/spindb-dump-<timestamp>.dump` is deleted, the dump client is killed,
and spindb exits with the conventional signal code (143 for SIGTERM, 130 for
SIGINT, 129 for SIGHUP) instead of leaving a large temp file behind. On Windows
only Ctrl-C is covered: a `SIGTERM` there ends the process before any cleanup
can run.

### Redis and Valkey migrate across engine families

`spindb restore <container> --from-url redis://...` copies the keyspace with
`SCAN` + `DUMP` -> `RESTORE`, which moves the source server's own serialization
and is exact and fast. That only works while the target understands the source's
RDB version, and Redis and Valkey have stopped sharing one:

| Server | RDB version its `DUMP` stamps |
| --- | --- |
| Redis 7.2 | 11 |
| Redis 8.x | 12 |
| Upstash (reports `redis_version:8.4.0`) | 14 |
| Valkey 8.0 | 11 |
| Valkey 9.0 | 80 |

`RESTORE` refuses a payload outside the format it knows, so a Valkey 9 source
cannot be moved byte for byte into any Redis, and a Redis 8 or Upstash source
cannot be moved into Redis 7.2 or into Valkey. There is no version you can pick
to fix that.

When the target refuses the payload format - or the source does not implement
`DUMP`, which a serverless provider may not - the copy switches for the rest of
the run to a type-aware walk that reads each key with `TYPE`/`GET`/`HSCAN`/
`SSCAN`/`ZSCAN`/`LRANGE`/`XRANGE`/`PTTL` and rewrites it with `SET`/`HSET`/
`SADD`/`ZADD`/`RPUSH`/`XADD`/`PEXPIRE`. Strings, hashes, lists, sets, sorted
sets and streams cross over with their values, order, stream ids and TTLs
intact, and binary keys and values stay binary. Module types (`ReJSON-RL`,
`TSDB-TYPE`, `MBbloom--`) have no portable read/write pair and are reported
rather than dropped silently.

A target with a `maxmemory` smaller than the source's data is the one failure
neither strategy can work around: both write to the same server, so the copy
stops partway with the target's `OOM` refusal restated as a sentence naming
`maxmemory`, and the keyspace is left half-copied. Raise the target's limit, or
reduce what is being copied, before running it again.

A text (`.redis`) restore is judged by the SERVER's replies, not by the cli's
exit code - `redis-cli` and `valkey-cli` reading from stdin exit 0 even when
every command was refused. An `OOM`, `MISCONF`, `READONLY`, `NOAUTH` or other
refusal in the reply stream fails the restore instead of reporting a success
over a database that took nothing.

```bash
spindb restore mykv --from-url "rediss://default:pw@host:6379" --json
```

```json
{
  "success": true,
  "keysCopied": 1252,
  "strategy": "logical",
  "skipped": 2,
  "skippedTypes": ["ReJSON-RL"]
}
```

`strategy` is `dump-restore` when the fast path was used and `logical` when it
fell back; `skipped`/`skippedTypes` appear only when something could not be
carried. The container must be RUNNING, and the copy REPLACES the keys it
carries without emptying the rest of the target first.

### A restore that lost objects says so

`pg_restore` keeps going past an object it cannot create. A dump that references
an extension the target does not have (`uuid-ossp`, PostGIS) or roles it does not
have (`authenticated`, `service_role` in a Supabase dump) can therefore fail every
`CREATE TABLE` whose column default calls that extension, skip every `COPY` into
those tables, and still end with a zero exit code. The restore now reports what
the tool actually said:

```bash
spindb restore mydb ./supabase.dump -d app --force --json
```

```json
{
  "success": true,
  "status": "completed_with_errors",
  "restoreErrorCount": 9,
  "restoreErrors": ["pg_restore: error: could not execute query: ERROR:  extension \"uuid-ossp\" is not available"],
  "restoreWarningCount": 1,
  "restoreIgnoredErrors": 819,
  "restoreErrorsTruncated": false
}
```

- `status` is `completed` or `completed_with_errors`, and is always present.
- The five `restore*` fields appear ONLY when objects failed. `restoreErrors` is
  deduplicated and capped at 200 entries; `restoreErrorCount` is the uncapped
  total of the error lines the tool printed, so it is the number to trust over
  the length of the list.
- `restoreIgnoredErrors` is a different number: `pg_restore`'s own
  `errors ignored on restore: N` summary, which counts every ignored failure
  rather than the lines it chose to print. It is normally the larger of the two,
  and is `null` when the tool printed no summary.
- `success` stays `true` and the exit code stays 0 for a partial restore: the
  database exists and holds what could be restored. Check `status`, not the exit
  code, when you need to know whether everything arrived.
- A restore that genuinely failed (a `FATAL`, or a non-zero exit with no object
  errors to explain it) exits 1 with an `error` field, as before.
- `preSqlApplied: true` appears when `--pre-sql` ran.
- `privilegesRestored: true` appears when `--with-privileges` ran.

A PostgreSQL custom/tar/directory dump is restored by `pg_restore`, which spindb
gives `--no-owner --no-privileges`, so every GRANT and REVOKE in the dump is
discarded without a word: the roles they name do not exist in a fresh local
container, and failing on that would make most dumps unrestorable.
`--with-privileges` drops the `--no-privileges` half (ownership is still
stripped, since the owning role does not exist locally) and replays them, which
is the honest option: a grant to a role this server does not have fails as an
object-level error and is reported in the diagnostics above, rather than
vanishing. Create the roles with `--pre-sql` and both halves succeed:

```bash
cat > roles.sql <<'SQL'
CREATE ROLE app_readonly NOLOGIN;
CREATE ROLE app_writer NOLOGIN;
SQL
spindb restore mydb ./prod.dump -d app --force --pre-sql roles.sql --with-privileges --json
```

`spindb create <name> --from <dump> --with-privileges` accepts the same flag on
the restore it runs.

A plain-SQL dump has no such switch: `psql` replays the file as written, so
whatever ownership and grant statements `pg_dump -Fp` put in it run, and fail on
their own if the roles are missing. `--with-privileges` is a no-op there.

### `--force` drops the target first, and says why if it cannot

Without `--into-existing`, a restore over an existing database DROPS and
recreates it. On PostgreSQL 13+ that drop is `DROP DATABASE ... WITH (FORCE)`,
which terminates whatever is attached (a pooler holding a server connection, an
open query console, your app) inside the same statement, so a restore no longer
fails with `database "x" is being accessed by other users`. Older servers
terminate the sessions in a separate statement and retry the drop once.

A drop that still cannot happen reports the server's own reason and stops before
anything is destroyed:

```json
{
  "error": "Failed to drop database \"app\": ERROR:  cannot drop a template database",
  "phase": "drop-target"
}
```

`phase: "drop-target"` says the restore never started: the existing database is
untouched. Without `--json` the same label and detail are written to stderr.

### A failed `--force` restore puts your data back

Before the drop, `--force` saves a copy of the database in the container's
folder and names it in the output (`previousDataPath` with `--json`). If the
restore fails, the copy is restored and `previousDataRestored` says whether all
of it came back. Stop apps that write to the database first: what they write
while the restore runs is not in the copy. To go back after a restore that worked, restore that file.

Only a later restore that fully works removes older copies, and it never removes
one from a failed or partial restore. `--no-backup` skips the copy.

A file that belongs to another engine, that creates, drops, switches to or
inserts into another database, or that ends inside a value or a table's rows, is
refused before anything changes.

Qdrant, Meilisearch, Weaviate and TigerBeetle backups replace the whole
container, running or stopped. The old data stays beside the new as
`data.before-restore` (Qdrant: `storage.before-restore`). If SpinDB is killed
during such a restore, the next start goes back to the old data and sets the new
data aside as `data.interrupted-restore-<time>`. Delete that
folder once you do not need it.

The usual fix for a partial restore is to create the missing pieces first:

```bash
cat > shims.sql <<'SQL'
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
SQL
spindb restore mydb ./supabase.dump -d app --force --pre-sql shims.sql --json
```

## Clone

```bash
spindb stop mydb                        # Must stop first
spindb clone mydb mydb-copy             # Clone container
spindb start mydb-copy                  # Start on new port
```

## Branch (copy-on-write)

Instant, near-zero-space forks (reflink on APFS / Btrfs / XFS-reflink / ZFS; full-copy fallback on ext4 / NTFS). A running source is auto stop → snapshot → restart'ed, so there is no need to stop it first.

```bash
spindb branch mydb mydb-exp             # Fork mydb -> mydb-exp (auto-starts it)
spindb branch mydb mydb-exp --no-start  # Create without starting
spindb branch mydb mydb-exp --port 6000 # Run the branch on a specific port
spindb branch mydb mydb-exp --json      # Scriptable: { method: "reflink"|"copy", online, port, ... }; refusals add errorCode
spindb branch mydb mydb-exp --offline   # Stop, copy, restart even when the engine can branch a running source live

# MariaDB, without stopping it: hold writes while you take an atomic snapshot
spindb branch hold mydb --max-seconds 10 --json   # Send "done" after the snapshot
spindb branch mydb mydb-exp --data-copy <folder>  # <folder>: the data folder copied out of the snapshot

spindb branch list                      # Lineage tree (--json for the forest)
spindb branch info mydb-exp             # Parent + children
spindb branch reset mydb-exp            # Discard the branch's changes, re-fork from parent (a failed reset puts the branch back)
spindb branch reset mydb-exp --offline  # Same, but stop the parent instead of copying it live
spindb branch rename mydb-exp mydb-x    # Rename (repoints children)
spindb branch delete mydb-exp           # Delete (refuses if it has child branches)
spindb branch delete mydb --cascade     # Delete a branch and its whole subtree
```

### Git-driven branching (Neon/Vercel-style)

Your git branch drives your database branch on a **stable port**, so your `DATABASE_URL` never changes. Server engines only.

```bash
spindb branch init mydb                 # Wire this repo (Local Mode): writes .spindb/branch.json + post-checkout hook
spindb branch init mydb --engine postgresql --port 5432   # Create the base in the same step
spindb branch init mydb --mode mirror --production-branch main --staging-branch dev
#   --fork-from <branch>  --on-switch stop|delete  --reset-staging-on-new-feature  --no-hooks  --json
# from now on, just use git:
git checkout -b feature/x               # hook swaps mydb__feature-x onto the stable port
git checkout main                       # hook swaps the base back

spindb branch status                    # Config, current git branch, active DB, hook state
spindb branch sync                      # Manually swap to the current git branch
spindb branch prune                     # Delete DB branches whose git branch is gone
spindb branch hooks install             # (Re)install the post-checkout hook (e.g. after cloning)
spindb branch hooks uninstall
```

See [docs/BRANCHING.md](docs/BRANCHING.md) and [docs/BRANCHING-INTEGRATION.md](docs/BRANCHING-INTEGRATION.md).

## Pull (Sync from Remote)

Pull remote database data into a local container with automatic backup.

If a pull fails, the original data is put back, or the error says where it is kept. SQLite, DuckDB and TypeDB are not supported. Redis, Valkey, QuestDB, libSQL and TigerBeetle cannot hold a backup database, so they need `--no-backup --force`. For all of these, use `spindb restore` instead; the error shows the command.

```bash
# Replace mode (default): backs up original, then replaces with remote data
spindb pull mydb --from "postgresql://user:pass@prod.example.com/db"

# Read URL from environment variable (keeps credentials out of shell history)
spindb pull mydb --from-env CLONE_FROM_DATABASE_URL

# Clone mode: pull to new database, leave original untouched
spindb pull mydb --from-env PROD_DB_URL --as mydb_prod

# Target specific database (default: container's default database)
spindb pull mydb --from-env PROD_DB_URL -d analytics

# Skip backup (dangerous, requires --force)
spindb pull mydb --from-env PROD_DB_URL --no-backup -f

# Preview changes without executing
spindb pull mydb --from-env PROD_DB_URL --dry-run

# Run script after pull (e.g., sync credentials)
spindb pull mydb --from-env PROD_DB_URL --post-script ./sync-creds.ts

# Skip tables/collections (repeatable). --exclude-table omits the table
# entirely; --exclude-table-data keeps its schema but skips the rows
# (PostgreSQL only), ideal for analytics/event tables that dominate the bytes
spindb pull mydb --from-env PROD_DB_URL --exclude-table debug_log
spindb pull mydb --from-env PROD_DB_URL --exclude-table-data 'traffic_*'

# Parallel dump/restore (PostgreSQL only, 1-8 workers). Splits tables across
# N connections, a big speedup on latency-bound remotes. Requires the DIRECT
# endpoint: connection poolers (Neon -pooler hosts, pgbouncer) are refused
spindb pull mydb --from-env PROD_DB_URL --jobs 4

# The fast path for large production databases: exclude the bulk, parallelize the rest
spindb pull mydb --from-env PROD_DB_URL --exclude-table-data 'traffic_*' --jobs 4

# JSON output for scripting (includes connection URLs)
spindb pull mydb --from-env PROD_DB_URL --json
```

**Table exclusion engine support:** `--exclude-table` works on PostgreSQL, MySQL, MariaDB (bare names auto-qualified as `db.table`), MongoDB, and FerretDB (collections). `--exclude-table-data` and `--jobs` are PostgreSQL only. Unsupported engines fail with a clear error before anything is dumped or dropped. Exclusions apply only to the remote dump; the local pre-pull backup stays complete. `--jobs` parallelizes across tables (one large table still rides a single connection), so it pairs best with exclusions.

**JSON output includes connection URLs for scripting:**
```json
{
  "success": true,
  "mode": "replace",
  "container": "mydb",
  "port": 5432,
  "database": "efficientdb",
  "databaseUrl": "postgresql://postgres@127.0.0.1:5432/efficientdb",
  "backupDatabase": "efficientdb_20260129_143052",
  "backupUrl": "postgresql://postgres@127.0.0.1:5432/efficientdb_20260129_143052",
  "source": "postgresql://user:***@prod.example.com/db"
}
```

When exclusions are used, the JSON also carries `excludedTables` / `excludedTableData` arrays (omitted otherwise). A MySQL or MariaDB pull can add a `warnings` array: see `restore --from-url`.

> **vs restore --from-url:** `restore` directly overwrites without backup. `pull` automatically creates a timestamped backup (e.g., `mydb_20260129_143052`) before replacing, so you can always revert.

### Post-Pull Scripts

Post-pull scripts run after the pull completes, with access to both the new data and your original data (backup). This is useful for syncing credentials from your local database to the pulled production data.

SpinDB writes a JSON context file and sets `SPINDB_CONTEXT` env var pointing to it:

```json
{
  "container": "myapp",
  "engine": "postgresql",
  "mode": "replace",
  "port": 5432,
  "newDatabase": "mydb",
  "newUrl": "postgresql://postgres@127.0.0.1:5432/mydb",
  "originalDatabase": "mydb_20260129_143052",
  "originalUrl": "postgresql://postgres@127.0.0.1:5432/mydb_20260129_143052"
}
```

### Example: Sync user credentials after pulling production data

```typescript
#!/usr/bin/env tsx
// sync-credentials.ts - Preserves local passwords after pulling prod
import { readFileSync } from 'fs'
import pg from 'pg'

const ctx = JSON.parse(readFileSync(process.env.SPINDB_CONTEXT!, 'utf-8'))
const { originalUrl, newUrl } = ctx

const originalPool = new pg.Pool({ connectionString: originalUrl })
const newPool = new pg.Pool({ connectionString: newUrl })

async function syncCredentials() {
  const originalClient = await originalPool.connect()
  const newClient = await newPool.connect()

  try {
    // Get credentials from original (backup) database
    const { rows } = await originalClient.query(`
      SELECT email, password_hash, password_salt, refresh_token_hash
      FROM users WHERE email IS NOT NULL
    `)

    if (!rows.length) return

    // Build batch UPDATE
    const values: string[] = []
    const params: string[] = []

    rows.forEach((u, i) => {
      const base = i * 4
      values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`)
      params.push(u.email, u.password_hash, u.password_salt, u.refresh_token_hash)
    })

    await newClient.query('BEGIN')
    await newClient.query(`
      UPDATE users AS n SET
        password_hash = v.password_hash,
        password_salt = v.password_salt,
        refresh_token_hash = v.refresh_token_hash,
        updated_at = NOW()
      FROM (VALUES ${values.join(',')}) AS v(email, password_hash, password_salt, refresh_token_hash)
      WHERE n.email = v.email
    `, params)
    await newClient.query('COMMIT')

    console.log(`Synced credentials for ${rows.length} users`)
  } catch (e) {
    await newClient.query('ROLLBACK')
    throw e
  } finally {
    originalClient.release()
    newClient.release()
    await originalPool.end()
    await newPool.end()
  }
}

syncCredentials()
```

> **Note:** When using `--no-backup` with `--post-script`, SpinDB still creates a temporary backup so your script can access the original data, then drops it after the script succeeds.

## Database Management

### Create, Rename, and Drop Databases

```bash
# Create a new database in a running container
spindb databases create mydb analytics
spindb databases create mydb                    # Interactive: prompts for name

# Rename a database (backup/restore strategy for safety)
spindb databases rename mydb old_name new_name
spindb databases rename mydb                    # Interactive: select + name
spindb databases rename mydb old new --backup   # Force backup even for native-rename engines
spindb databases rename mydb old new --no-drop  # Keep old database after copying

# Drop a database (with confirmation)
spindb databases drop mydb analytics
spindb databases drop mydb analytics --force    # Skip confirmation

# JSON output for scripting
spindb databases create mydb analytics --json
spindb databases rename mydb old new --json
spindb databases drop mydb analytics --json
```

> **Rename strategy:** For engines that support native rename (PostgreSQL, ClickHouse, CockroachDB, Meilisearch),
> the operation is instant. For all others (MySQL, MongoDB, etc.), SpinDB
> performs a safe backup → create → restore → drop sequence. A safety backup is always
> created at `~/.spindb/backups/rename/` and retained after the operation.
>
> **Not supported:** SQLite, DuckDB (file-based), Redis, Valkey (fixed-numbered DBs),
> QuestDB (single-database), TigerBeetle (single ledger), LibSQL (single database per instance).
> These engines show a clear error with alternative instructions.

### Database Tracking

SpinDB tracks which databases exist within each container. Use these commands to keep tracking in sync after external changes (e.g., SQL renames, scripts that create/drop databases).

```bash
spindb databases list                   # List all containers with their databases
spindb databases list mydb              # List tracked databases in a container
spindb databases list mydb --default    # Show only the default database name
spindb databases add mydb analytics     # Add database to tracking
spindb databases remove mydb old_backup # Remove from tracking
spindb databases sync mydb old new      # Sync after rename (remove old, add new)
spindb databases set-default mydb prod  # Change the default database
spindb databases refresh mydb           # Query server and sync registry

# JSON output for scripting
spindb databases list --json            # All containers with databases as JSON
spindb databases list mydb --json
spindb databases list mydb --default --json  # {"database": "mydb"}
spindb databases add mydb newdb --json
spindb databases set-default mydb prod --json
spindb databases refresh mydb --json    # {"databases": [...], "changes": {...}}
```

> **Note:** `list`, `add`, `remove`, `sync`, and `set-default` only update SpinDB's tracking. They do NOT create or drop actual databases. Use `spindb databases create`/`drop` or `spindb run` for that.
>
> **`databases refresh`** queries the actual database server and syncs the registry with what exists. Works on all engines. Called automatically on `spindb start` and after `spindb pull`.

The **default database** is used when no `-d` flag is provided to commands like `spindb run`, `spindb backup`, etc. Change it via CLI or the interactive menu's "Change default database" option.

**Scripting pattern** - Get the default database for use in scripts:
```bash
DB=$(spindb databases list myapp --default)
spindb run myapp -d "$DB" -c "SELECT * FROM users"
```

## User Management

```bash
spindb users create mydb                # Create user (default: "spindb")
spindb users create mydb devuser        # Create user with specific name
spindb users create mydb --password p   # Use specific password
printf '%s\n' "$PW" | spindb users create mydb devuser --password-stdin  # Read the password from piped stdin
                                        # (kept out of process arguments; one line, at most 4096 bytes;
                                        # cannot be combined with --password)
spindb users create mydb devuser -d analytics  # Target database for the grants (default: container's database)
spindb users create mydocs admin2 --database admin --password-stdin  # DocumentDB: administrator user
spindb users create mydb --copy         # Copy connection string to clipboard
spindb users create mydb --json         # JSON output for scripting
spindb users create mydb --no-save      # Don't save credential file
spindb users create mydb --force        # Overwrite existing credential file

spindb users list mydb                  # List saved credentials
spindb users list mydb --json           # JSON output
```

> **Supported engines:** PostgreSQL, MySQL, MariaDB, CockroachDB, ClickHouse, MongoDB, FerretDB, DocumentDB, Redis, Valkey, SurrealDB, CouchDB, Meilisearch, Qdrant, TypeDB, InfluxDB, Weaviate, LibSQL. Not supported: SQLite, DuckDB, QuestDB, TigerBeetle.
>
> **DocumentDB** requires `--database admin` and creates a full administrator; database-scoped grants are not supported. The connection string it returns is `mongodb://<user>:<password>@127.0.0.1:<port>/admin?authSource=admin`.
>
> **Credentials** are saved as `.env.{username}` files in `~/.spindb/containers/{engine}/{name}/credentials/`.
>
> **API key / token engines** (Meilisearch, Qdrant) generate API keys; LibSQL generates JWT tokens via Ed25519 key pairs.

## Edit & Configure

```bash
spindb edit mydb -n newname             # Rename container
spindb edit mydb -p 5555                # Change port
spindb edit mydb --set-config max_connections=500  # PostgreSQL config

# SQLite only
spindb edit mydb --relocate ./data/     # Move database file
```

## File-Based Databases (SQLite, DuckDB)

Register database files that already exist so the rest of SpinDB (connect,
query, backup, branch) can manage them. The engine is detected from the
extension (`.sqlite`, `.db`, `.sqlite3`, `.duckdb`, `.ddb`).

```bash
spindb attach ./data/app.sqlite         # Register an existing file (name defaults to the filename)
spindb attach ./data/app.sqlite -n app  # Register under a specific name
spindb attach ./warehouse.duckdb --json # JSON output
spindb detach app                       # Unregister (the file stays on disk; prompts)
spindb detach app -f                    # Unregister without confirmation

# Engine-specific helpers (same for `spindb duckdb ...`)
spindb sqlite scan                      # List unregistered SQLite files in the current directory
spindb sqlite scan -p ./data            # Scan another directory
spindb sqlite ignore ./fixtures         # Skip a folder when scanning the current directory
spindb sqlite unignore ./fixtures       # Stop skipping it
spindb sqlite ignored                   # List ignored folders
spindb sqlite attach ./app.sqlite -n app  # Alias for `spindb attach`
spindb sqlite detach app -f             # Alias for `spindb detach`
```

`scan`, `ignore`, `unignore` and `ignored` all take `--json`. A folder argument
to `ignore`/`unignore` defaults to the current directory.

## Logs

```bash
spindb logs mydb                        # Last 50 lines
spindb logs mydb -n 200                 # Last 200 lines
spindb logs mydb -f                     # Follow (tail -f)
spindb logs mydb --editor               # Open in $EDITOR
```

## Engine Management

```bash
spindb engines                          # List downloaded engines
spindb engines --json                   # List engines as JSON
spindb engines list                     # Same as `spindb engines`
spindb engines supported                # List every engine SpinDB supports (--all adds pending/planned)
spindb engines download postgresql 18   # Download specific version
spindb engines download postgresql 18.7.0 --refresh  # PostgreSQL only: replace a cached copy with the current build
spindb engines delete postgresql 17     # Delete engine version (prompts)
spindb engines delete postgresql 17 -y  # Delete engine version (skip prompt)
spindb deps check                       # Check required tools
spindb deps install                     # Install missing tools
```

### PostgreSQL pg_cron (opt-in)

hostdb includes pg_cron in its standard Linux x64 builds of PostgreSQL 18 and
newer (18.6.0, 18.7.0, 19.0.0 and the 19 prereleases). SpinDB checks the
installed binary for pg_cron, never the version name, and does nothing until
you opt in:

```bash
spindb engines download postgresql 19.0.0 --refresh   # Only if the cached copy predates pg_cron
                                                      # (prints "pg_cron: included" when it has it)
spindb run mydb -c "ALTER SYSTEM SET shared_preload_libraries = 'pg_cron'"  # Keep any other libraries in the list
spindb stop mydb && spindb start mydb
spindb run mydb -c "SHOW cron.database_name"         # The database that holds the cron catalog
spindb run mydb -d mydb -c "CREATE EXTENSION pg_cron"  # Replace mydb with the name SHOW returned
```

If the binary lacks pg_cron, start removes only that preload, pauses jobs, and
prints how to fix it (on Linux x64, `--refresh` with the database stopped).
`--refresh` is for a local SpinDB binary store only. It renames and deletes the
version's directory under any server using it, so never run it against a store
shared by other containers or hosts (for example a read-only bind-mounted
shared store).
Copies, branches and restores keep jobs paused until you run
`ALTER SYSTEM SET cron.launch_active_jobs = on` and `SELECT pg_reload_conf()`.
Databases created on the earlier `18.6.0-cron.1` / `19.0.0-beta.3-cron.1`
builds keep using them; those builds are no longer offered.

### PostgreSQL pgvector (Linux x64)

The Linux x64 builds of PostgreSQL 18.7.0, 19.0.0 and 19.0.0-rc.2 include
pgvector 0.8.7. It needs no preload; enable it per database:

```bash
spindb run mydb -c "CREATE EXTENSION vector"
```

PostgreSQL 18.6.0 (the `18` default) does not include it: use
`--db-version 18.7` or 19. The 18.7.0 and 19.0.0-rc.2 archives were rebuilt in
place to add pgvector under the same version, so a copy downloaded before that
keeps its old contents. Stop the databases on that version, then replace the
cached copy:

```bash
spindb engines download postgresql 18.7.0 --refresh
```

The same local-store-only warning as for pg_cron applies to `--refresh`.

### DocumentDB background jobs

Native DocumentDB (`--engine documentdb`) runs TTL expiry and background index
builds itself; there is nothing to enable. A `createIndex` on a populated
collection, or a `mongorestore` of a collection with secondary indexes, builds
in the background and takes longer as collections grow. TTL expiry runs about
once a minute. `--no-scheduled-jobs` is PostgreSQL only.

## Network & Authentication

```bash
# Bind address: expose database beyond localhost (e.g., for Docker, LAN access)
spindb start mydb --bind 0.0.0.0        # Listen on all interfaces
spindb start mydb --bind 192.168.1.50   # Listen on specific IP
# Default is 127.0.0.1 (localhost only). Persisted across restarts.

# Authentication flags: MongoDB and FerretDB v2 (DocumentDB auth is always on)
spindb start mymongo --auth             # Require credentials (passes --auth to mongod)
spindb start myferret --auth            # Enable SCRAM auth (FerretDB v2)
spindb start myferret --no-auth         # Disable SCRAM auth (default)
# Persisted across restarts. Other engines ignore --auth/--no-auth with a warning.
# DocumentDB always requires SCRAM auth: --no-auth is refused, and --bind accepts
# only 127.0.0.1 or 0.0.0.0. Its generated admin credential is saved as
# credentials/.env.spindb in the container directory.

# LibSQL JWT auth: generate Ed25519 token (restarts sqld with --auth-jwt-key-file)
spindb users create mylibsql auth_token # Generate JWT for LibSQL
```

## Configuration

```bash
spindb config show                      # Show current config
spindb config detect                    # Re-detect tool paths
spindb config set psql /opt/pg/bin/psql # Set custom binary path
spindb config unset psql                # Remove custom path
spindb config path psql                 # Show path for a tool
spindb config update-check              # Show update check status
spindb config update-check on           # Enable update checks
spindb config update-check off          # Disable update checks
```

### Environment variables

```bash
SPINDB_HOME=/path/to/dir spindb         # Use this directory instead of ~/.spindb
SPINDB_BRAND=Layerbase spindb           # Main menu title reads "Layerbase - Local Database Manager"
```

`SPINDB_BRAND` is for wrapper CLIs (the `layerbase` CLI sets it). It changes the
interactive menu title only: commands, paths, and `--json` output are unchanged.

## Doctor

```bash
spindb doctor                           # Interactive health check
spindb doctor --fix                     # Auto-fix all issues
spindb doctor --dry-run                 # Preview fixes without applying
spindb doctor --json                    # JSON output for scripting
```

**Checks performed:**
- Configuration validity and stale binary cache
- Container status across all engines
- SQLite/DuckDB registry orphaned entries
- Database tool availability
- Outdated container versions (updates config, removes unused binaries)
- Orphaned test container directories

## Version & Updates

```bash
spindb version                          # Print the installed version
spindb version --check                  # Also check npm for a newer release
spindb version --check --json           # {"current": "...", "latest": "...", "updateAvailable": false}
spindb self-update                      # Update spindb to the latest version (alias: spindb update)
spindb self-update -y                   # Skip the confirmation prompt
spindb self-update -f                   # Reinstall even when already on the latest version
spindb menu                             # Open the interactive menu (also: plain `spindb`)
```

## Default Ports

| Engine      | Default | Range         | Notes |
|-------------|---------|---------------|-------|
| PostgreSQL  | 5432    | 5432-5500     | |
| MySQL       | 3306    | 3306-3400     | |
| MariaDB     | 3307    | 3307-3400     | |
| MongoDB     | 27017   | 27017-27100   | Shared with FerretDB, DocumentDB |
| FerretDB    | 27017   | 27017-27100   | Shared with MongoDB, DocumentDB |
| DocumentDB  | 27017   | 27017-27100   | Shared with MongoDB, FerretDB |
| Redis       | 6379    | 6379-6400     | Shared with Valkey |
| Valkey      | 6379    | 6379-6479     | Shared with Redis |
| ClickHouse  | 9000    | 9000-9100     | HTTP UI on 8123 |
| Qdrant      | 6333    | 6333-6400     | gRPC on port+1 |
| Meilisearch | 7700    | 7700-7800     | |
| CouchDB     | 5984    | 5984-6084     | Fauxton UI included |
| CockroachDB | 26257   | 26257-26357   | HTTP UI on port+1 |
| SurrealDB   | 8000    | 8000-8100     | HTTP/WebSocket |
| QuestDB     | 8812    | 8812-8912     | Web Console at PG+188 |
| TypeDB      | 1729    | 1729-1829     | HTTP on port+6271 |
| InfluxDB    | 8086    | 8086-8186     | REST API only |
| Weaviate    | 8080    | 8080-8180     | gRPC on port+1 |
| TigerBeetle | 3000    | 3000-3100     | Custom binary protocol |
| LibSQL      | 8080    | 8080-8180     | HTTP API (Hrana) |
| SQLite      | N/A     | File-based    | |
| DuckDB      | N/A     | File-based    | |

> **Port Conflicts:** MongoDB/FerretDB/DocumentDB and Redis/Valkey share default ports. LibSQL and Weaviate share default port 8080. Use different ports if running both concurrently.

## Connection String Formats

```
PostgreSQL:  postgresql://postgres@127.0.0.1:5432/mydb
MySQL:       mysql://root@127.0.0.1:3306/mydb
MariaDB:     mysql://root@127.0.0.1:3307/mydb
MongoDB:     mongodb://127.0.0.1:27017/mydb
FerretDB:    mongodb://127.0.0.1:27017/mydb
DocumentDB:  mongodb://spindb:<password>@127.0.0.1:27017/?authSource=admin
Redis:       redis://127.0.0.1:6379/0
Valkey:      redis://127.0.0.1:6379/0
ClickHouse:  clickhouse://default@127.0.0.1:9000/default
Qdrant:      http://127.0.0.1:6333
Meilisearch: http://127.0.0.1:7700
CouchDB:     http://admin:admin@127.0.0.1:5984/mydb
CockroachDB: postgresql://root@127.0.0.1:26257/defaultdb?sslmode=disable
SurrealDB:   ws://root:root@127.0.0.1:8000/test/test
QuestDB:     postgresql://admin:quest@127.0.0.1:8812/qdb
TypeDB:      typedb://127.0.0.1:1729
InfluxDB:    http://127.0.0.1:8086
Weaviate:    http://127.0.0.1:8080
TigerBeetle: 127.0.0.1:3000
LibSQL:      http://127.0.0.1:8080
SQLite:      sqlite:///path/to/file.sqlite
DuckDB:      duckdb:///path/to/file.duckdb
```

> **DocumentDB:** MongoDB wire protocol with mandatory SCRAM auth. The password is generated at create and saved with the full URI in the container's `credentials/.env.spindb`; `spindb url` prints the host, port and database without credentials. Use the MongoDB client tools (`spindb engines download mongodb 8` provides `mongosh`, `mongodump` and `mongorestore`).
> **CockroachDB:** Uses PostgreSQL wire protocol. Add `?sslmode=disable` for local insecure connections.
> **SurrealDB:** Format is `ws://user:pass@host:port/namespace/database`. Defaults: root/root, test/test.
> **CouchDB:** Default credentials are admin/admin.
> **QuestDB:** Uses PostgreSQL wire protocol. Default credentials are admin/quest. Single database `qdb`.
> **TypeDB:** Uses gRPC protocol. Default credentials: admin/password.
> **InfluxDB:** REST API only. Databases created implicitly on first write. No authentication in local dev mode.
> **Weaviate:** REST/GraphQL API on HTTP port, gRPC on port+1. No authentication in local dev mode.
> **LibSQL:** HTTP API (Hrana protocol). Single database per instance ('main'). JWT auth via `spindb users create`. macOS/Linux only. Query results up to 50 MB per response (100 MB across in-flight responses; sqld's own default is 10 MB). sqld runs with `--checkpoint-interval-s 60` (WAL truncated every minute; writes may get `SQLITE_BUSY` while a checkpoint runs, so retry it).
> **TigerBeetle:** Custom binary protocol (no URI scheme). Single binary serves as both server and REPL client.

## Export to Docker

Export a container to a Docker-ready package that runs SpinDB inside Docker.

```bash
# Basic export
spindb export docker mydb                    # Export to ~/.spindb/containers/{engine}/mydb/docker/
spindb export docker mydb -o ./deploy        # Custom output directory (recommended)
spindb export docker mydb -f                 # Overwrite existing export

# Schema only vs full data
spindb export docker mydb --no-data          # Schema only (empty database)
spindb export docker mydb                    # Full data (default)

# Port and TLS options
spindb export docker mydb -p 5433            # Override port (default: engine's standard port)
spindb export docker mydb --no-tls           # Skip TLS certificates

# Scripting options
spindb export docker mydb --copy             # Copy password to clipboard
spindb export docker mydb --json             # JSON output for scripting
```

**Build and run the exported container:**
```bash
cd ./deploy
docker compose build --no-cache              # Build image
docker compose up -d                         # Start container
docker compose logs -f                       # Watch startup logs
docker compose down                          # Stop container
```

**Connect from host machine:**
```bash
# Get credentials from .env
source .env
psql "postgresql://$SPINDB_USER:$SPINDB_PASSWORD@localhost:$PORT/$DATABASE"
```

> **Default output path:** For server-based engines (PostgreSQL, MySQL, etc.), exports go to `~/.spindb/containers/{engine}/{name}/docker/`. For file-based engines (**SQLite** and **DuckDB**), data lives in your project directory (CWD), so use `-o` to specify where to export.
>
> **DocumentDB:** Docker export is not available yet; `spindb export docker` refuses DocumentDB containers.
>
> **Port behavior:** Docker exports default to the engine's standard port (5432 for PostgreSQL, 3306 for MySQL, etc.). If your local container uses a different port, you'll be prompted to choose.

**Generated files:**
- `Dockerfile` - Ubuntu 22.04 base with Node.js, pnpm, SpinDB
- `docker-compose.yml` - Container orchestration with health checks
- `entrypoint.sh` - Startup script with user creation and data restore
- `.env` - Auto-generated credentials (spindb user + random password)
- `certs/` - Self-signed TLS certificates
- `data/` - Database backup for initialization
- `README.md` - Usage instructions and connection strings

**To deploy:**
```bash
# Navigate to the output directory (shown in export output)
cd ~/.spindb/containers/postgresql/mydb/docker && docker compose up -d

# Or use -o to export to a custom directory
spindb export docker mydb -o ./mydb-docker
cd mydb-docker && docker compose up -d
```

> **File-based databases:** SQLite and DuckDB are supported but don't have network servers. Inside Docker, they work as local files. For managing SQLite/DuckDB registry entries, see `spindb attach` and `spindb detach`.

## Docker Commands (after export)

After exporting with `spindb export docker`, use these commands to manage the container:

```bash
# Container lifecycle
docker compose up -d                    # Start container
docker compose down                     # Stop container
docker compose down -v                  # Stop and remove volume (DATA LOSS!)
docker compose restart                  # Restart (safe, idempotent)
docker compose logs -f                  # Follow logs
docker compose ps                       # Show status

# Build/rebuild
docker compose build                    # Build image
docker compose build --no-cache         # Rebuild from scratch

# Execute commands inside container (use bash -l for PATH)
docker exec spindb-mydb bash -l -c "psql --version"
docker exec spindb-mydb bash -l -c "which psql"
docker exec spindb-mydb bash -l -c 'PGPASSWORD=$SPINDB_PASSWORD psql -U spindb -d mydb'
docker exec spindb-mydb bash -l -c 'PGPASSWORD=$SPINDB_PASSWORD psql -U spindb -d mydb -c "SELECT 1"'

# Health and inspection
docker inspect spindb-mydb --format='{{.State.Health.Status}}'
docker inspect spindb-mydb --format='{{json .State}}'
docker inspect spindb-mydb --format='{{.RestartCount}}'
```

> **Login shell required:** Use `bash -l` to ensure database binaries are in PATH. Without `-l`, tools like `psql` won't be found.

## JSON Output (for scripting)

Most commands support `--json` / `-j` for machine-readable output:

```bash
spindb list --json
spindb engines --json
spindb create mydb --json
spindb query mydb "SELECT 1" --json
spindb url mydb --json
spindb backup mydb --json
spindb backups --json
spindb users create mydb --json
spindb users list mydb --json
spindb export docker mydb --json
spindb bin-path postgresql --json
```

`spindb list --json` and `spindb --version` load only the code they need, so they are cheap enough to poll (for example a per-container health probe). Root `--help` still loads every command.

## Common Workflows

```bash
# Dev database setup
spindb create dev-db --start && spindb run dev-db ./schema.sql

# Test with clone
spindb stop prod && spindb clone prod test && spindb start test

# Quick backup before changes
spindb backup mydb --format sql -o ~/backups

# Reset database
spindb delete mydb -f && spindb create mydb --start
```

## Scripting & Automation

### Bring databases back after a restart

spindb never installs anything that runs at login. A database counts as "was running" when its saved status is still running but its process is gone: it was up when the machine shut down, restarted or crashed, and was never stopped with `spindb stop`.

```bash
spindb list --was-running               # See what was running
spindb start --was-running              # Start it all again, each on its own port
```

To do this automatically at login, add that command to your own login setup, for example:

```bash
# macOS or Linux shell profile (~/.zprofile, ~/.profile): runs once per login shell
spindb start --was-running >/dev/null 2>&1 &

# Linux, systemd user unit (~/.config/systemd/user/spindb-was-running.service), then:
#   systemctl --user enable spindb-was-running
# [Service]
# Type=oneshot
# RemainAfterExit=yes
# KillMode=process        # keep the started databases alive when the run exits
# ExecStart=/absolute/path/to/spindb start --was-running
# [Install]
# WantedBy=default.target
```

On macOS a LaunchAgent with `RunAtLoad` works the same way; on Windows, a Task Scheduler task "At log on" running `spindb start --was-running`. Use absolute paths there: login environments have a minimal `PATH`.

### Scripting Patterns

```bash
# Export connection string to environment
export DATABASE_URL=$(spindb url mydb)

# Use in psql
psql $(spindb url mydb)

# Backup all PostgreSQL containers
for container in $(spindb list --json | jq -r '.[] | select(.engine=="postgresql") | .name'); do
  spindb backup "$container" --output ./backups/
done

# Start all stopped containers
spindb list --json | jq -r '.[] | select(.status=="stopped") | .name' | while read name; do
  spindb start "$name"
done

# Check if container is running
if spindb info mydb --json | jq -e '.status == "running"' > /dev/null; then
  echo "Container is running"
fi

# Create test database, run migrations, seed data
spindb create testdb --start --database app
spindb run testdb ./migrations/schema.sql --database app
spindb run testdb ./seeds/test-data.sql --database app

# Switch between database versions
spindb stop pgdb
spindb create pgdb-16 --db-version 16 --port 5433
spindb clone pgdb pgdb-backup
spindb start pgdb-16

# Clean up old engine versions
spindb engines                              # List installed
spindb engines delete postgresql 14         # Remove old version
spindb engines delete postgresql 15         # Remove another
```

### TestDatabase Helper

A reusable helper class for integration tests that manages SpinDB containers:

```javascript
// test/helpers/db.js
import { execSync } from 'node:child_process'
import pg from 'pg'

export class TestDatabase {
  constructor(name) {
    this.containerName = `test-${name}-${Date.now()}`
    this.connectionString = null
    this.client = null
  }

  async setup() {
    const output = execSync(
      `spindb create ${this.containerName} --start --json`,
      { encoding: 'utf-8' },
    )
    const result = JSON.parse(output)
    this.connectionString = result.connectionString
    this.client = new pg.Client({ connectionString: this.connectionString })
    await this.client.connect()
    return this.client
  }

  async run(sql) {
    return this.client.query(sql)
  }

  loadSchema(schemaPath) {
    execSync(`spindb run ${this.containerName} ${schemaPath}`)
  }

  async teardown() {
    if (this.client) await this.client.end()
    execSync(`spindb delete ${this.containerName} --force --yes`, {
      stdio: 'ignore',
    })
  }
}
```

Use in tests. Each test file gets its own isolated database:

```javascript
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert'
import { TestDatabase } from './helpers/db.js'

describe('User Tests', () => {
  const db = new TestDatabase('users')

  before(async () => {
    await db.setup()
    db.loadSchema('./schema/users.sql')
  })

  after(async () => {
    await db.teardown()
  })

  it('should create user', async () => {
    const result = await db.run(
      `INSERT INTO users (email, name) VALUES ('test@example.com', 'Test') RETURNING *`,
    )
    assert.strictEqual(result.rows[0].email, 'test@example.com')
  })
})
```

### CI/CD Integration

```yaml
# .github/workflows/test.yml
name: Tests
on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - name: Install SpinDB
        run: npm install -g spindb
      - name: Install database tools
        run: spindb deps install --engine postgresql
      - name: Run tests
        run: npm test
      - name: Show containers
        if: failure()
        run: spindb list
```

### package.json Scripts

```json
{
  "scripts": {
    "db:create": "spindb create myapp --start",
    "db:drop": "spindb delete myapp --force --yes",
    "db:reset": "npm run db:drop && npm run db:create && npm run db:migrate && npm run db:seed",
    "db:migrate": "spindb run myapp ./migrations/*.sql",
    "db:seed": "spindb run myapp ./seeds/dev-data.sql",
    "db:backup": "spindb backup myapp --format sql --output ./backups"
  }
}
```

### Snapshot Testing with Clones

Test migrations without risk by cloning:

```javascript
// scripts/test-migration.js
import { execSync } from 'node:child_process'

const PROD = 'production'
const TEST = 'migration-test-' + Date.now()

execSync(`spindb stop ${PROD}`)
execSync(`spindb clone ${PROD} ${TEST}`)
execSync(`spindb start ${TEST}`)
execSync(`spindb start ${PROD}`)

try {
  execSync(`spindb run ${TEST} ./migrations/005-add-users-table.sql`)
  execSync(`spindb run ${TEST} -c "SELECT * FROM users LIMIT 1"`)
  console.log('Migration successful!')
} catch (error) {
  console.error('Migration failed:', error.message)
} finally {
  execSync(`spindb delete ${TEST} --force --yes`)
}
```

## Development-Only Scripts

These scripts are for SpinDB development only. They use `pnpm start` to run the local source code.

```bash
# Generate test databases with sample data
pnpm generate:db <engine> [name] [--port <port>]

# Supported engines (with aliases):
pnpm generate:db postgresql    # postgres, pg
pnpm generate:db mysql
pnpm generate:db mariadb       # maria
pnpm generate:db mongodb       # mongo
pnpm generate:db ferretdb      # ferret
pnpm generate:db redis
pnpm generate:db valkey
pnpm generate:db clickhouse    # ch
pnpm generate:db sqlite        # lite (file-based, no --port)
pnpm generate:db duckdb        # duck (file-based, no --port)
pnpm generate:db qdrant        # qd (REST API)
pnpm generate:db meilisearch   # meili, ms (REST API)
pnpm generate:db couchdb       # couch (REST API)
pnpm generate:db cockroachdb   # crdb, cockroach
pnpm generate:db surrealdb     # surreal
pnpm generate:db questdb       # quest
pnpm generate:db typedb        # tdb
pnpm generate:db influxdb      # influx (REST API)
pnpm generate:db weaviate      # weav (REST/GraphQL API)
pnpm generate:db tigerbeetle   # tb
pnpm generate:db libsql        # lsql (REST API)

# Examples:
pnpm generate:db pg                      # Create "demo-postgresql" with seed data
pnpm generate:db pg mydb                 # Seed existing container "mydb"
pnpm generate:db mysql --port 3333       # Create on specific port
pnpm generate:db mongo mydb --port 27027 # Create "mydb" on port 27027

# Generate backup fixtures
pnpm generate:backup qdrant              # Generate Qdrant snapshot fixture
pnpm generate:backup qdrant my-snapshot  # With custom snapshot name

# Create demo containers for missing engines (quick bulk setup)
pnpm generate:missing                    # Create one demo-* container per missing engine
pnpm generate:missing --all              # Create demo containers for ALL engines
pnpm generate:missing --dry-run          # Preview what would be created

# Delete all demo containers (cleanup)
pnpm delete:demos                        # Stop and delete all demo-* containers
pnpm delete:demos --dry-run              # Preview what would be deleted
```

> **Note:** These scripts require running from the SpinDB project root and use the local development code via `pnpm start`.
>
> **`generate:missing`** is useful for quickly creating one container of each engine type for testing. It skips engines that already have containers (unless `--all` is used). If `demo-postgresql` exists, it creates `demo-postgresql-2`, etc. Containers are created but NOT started.
>
> **`delete:demos`** cleans up all containers with names starting with `demo-`. It stops running containers before deleting them.
