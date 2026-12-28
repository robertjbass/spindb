# libSQL Engine Implementation

## Overview

libSQL (sqld) is a SQLite fork by Turso that runs as a server with an HTTP API. Like Meilisearch and Qdrant, it is a REST API engine -- there is no native CLI shell.

## Platform Support

| Platform | Architecture | Status | Notes |
|----------|--------------|--------|-------|
| darwin | arm64 | Supported | Uses hostdb binaries (Apple Silicon) |
| darwin | x64 | Supported | Uses hostdb binaries |
| linux | arm64 | Supported | Uses hostdb binaries |
| linux | x64 | Supported | Uses hostdb binaries |
| win32 | x64 | Not supported | No Windows binaries available |

## Binary Packaging

### Archive Format
- **Unix (macOS/Linux)**: `tar.gz`

### Archive Structure
```
libsql/
└── bin/
    └── sqld           # Server binary
```

### Version Map Sync

```typescript
export const LIBSQL_VERSION_MAP: Record<string, string> = {
  '0': '0.24.32',
}
```

## Implementation Details

### Binary Manager

libSQL uses `BaseBinaryManager` with standard configuration. The server binary is `sqld`.

### Version Parsing

- **Version output format**: `sqld 0.24.32` or `v0.24.32`
- **Parse pattern**: `/(?:sqld\s+)?v?(\d+\.\d+\.\d+)/`

### REST API Engine

libSQL is a **REST API engine**:
- `spindb run` is **NOT applicable** (throws `UnsupportedOperationError`)
- `spindb connect` prints curl examples (no web dashboard)
- All query operations use the Hrana over HTTP protocol

### Single Port

libSQL only uses a single HTTP port:
- **HTTP Port** (default 8080): REST API (Hrana protocol)

### Default Configuration

- **Default Port**: 8080 (auto-increments on conflict)
- **Health Endpoint**: `/health`
- **Query Endpoint**: `/v2/pipeline` (Hrana over HTTP)
- **PID File**: `libsql.pid` in container directory
- **Data File**: `data/data.db` (SQLite file inside container data dir)

### Single Database Per Instance

libSQL runs a single SQLite database per server instance:
- `listDatabases()` always returns `['main']`
- `createDatabase()` throws `UnsupportedOperationError`
- `dropDatabase()` throws `UnsupportedOperationError`
- Use `spindb create` to make a new instance instead

### JWT Authentication

libSQL supports Ed25519 JWT authentication via `createUser()`:
- Generates an Ed25519 key pair, writes public key as `jwt-key.pem`
- Creates a JWT with `{"a":"rw","exp":...}` payload (10-year TTL for local dev)
- Restarts sqld with `--auth-jwt-key-file` to enable authentication
- Token stored via credential-manager (same pattern as Meilisearch API keys)

### Connection String Format

```
http://127.0.0.1:{port}
```

### Start Command

```bash
sqld --http-listen-addr {bind}:{port} --db-path {dataDir}/data.db --checkpoint-interval-s 60 --max-response-size 50MB --max-total-response-size 100MB [--hard-heap-limit-mb {limit}] [--auth-jwt-key-file {containerDir}/jwt-key.pem]
```

Arguments are built in `sqld-args.ts`. See "Checkpoint interval" and "Response size limits" below for why those flags are always passed.

### Server Process Management

- Spawned as a detached process with `stdio: ['ignore', 'ignore', 'ignore']` (prevents fd leaks)
- Health check loop polls `GET /health` up to 30 times at 500ms intervals
- Checks log file for startup errors (e.g., "Address already in use")
- Stop uses PID file first, then falls back to port-based process lookup

## Hrana HTTP Protocol

libSQL uses the Hrana over HTTP protocol for queries. All SQL goes through `POST /v2/pipeline`.

### Request Format

```json
{
  "requests": [
    { "type": "execute", "stmt": { "sql": "SELECT 1" } },
    { "type": "close" }
  ]
}
```

### Response Format

```json
{
  "results": [
    {
      "type": "ok",
      "response": {
        "type": "execute",
        "result": {
          "cols": [{ "name": "1", "decltype": null }],
          "rows": [[{ "type": "integer", "value": "1" }]],
          "affected_row_count": 0,
          "last_insert_rowid": null
        }
      }
    },
    { "type": "ok", "response": { "type": "close" } }
  ],
  "baton": null
}
```

### Value Types

| Hrana Type | Example |
|-----------|---------|
| `null` | `{ "type": "null" }` |
| `integer` | `{ "type": "integer", "value": "42" }` |
| `float` | `{ "type": "float", "value": 3.14 }` |
| `text` | `{ "type": "text", "value": "hello" }` |
| `blob` | `{ "type": "blob", "base64": "AQID" }` |

### Reference

See the [Hrana 3 spec](https://github.com/tursodatabase/libsql/blob/main/docs/HRANA_3_SPEC.md) for full protocol details.

## Backup & Restore

### Backup Formats

| Format | Extension | Method | Server State |
|--------|-----------|--------|--------------|
| binary | `.db` | File copy of `data.db` | Running or stopped |
| sql | `.sql` | HTTP API dump via `sqlite_master` queries | Must be running |

### Binary Backup

Copies the `data/data.db` file directly. Simple and fast.

### SQL Backup

Queries the running server via the HTTP API:
1. Reads `sqlite_master` for table schemas, indexes, views, and triggers
2. Dumps all rows with `SELECT *` per table
3. Outputs standard SQL statements wrapped in a transaction

### Restore

| Format | Method | Server State |
|--------|--------|--------------|
| binary | Swap `data/data.db` for the backup folder or SQLite file | Running or stopped |
| sql | Execute statements via HTTP API | Must be running |

A binary restore replaces the whole database. The new data is prepared beside the old, a running server is stopped only for the swap, and the old data stays in `data/data.db.before-restore`. The auth key lives outside `data/`, so tokens keep working.

### Restoring an ordinary SQLite file

`spindb restore mylibsql app.db --force` accepts any SQLite file, also while an app has it open. `import-sqlite.ts`:

1. Copies it with SQLite's online backup, so rows still in `app.db-wal` are included, and runs `PRAGMA integrity_check`.
2. Rebuilds it with 4096-byte pages when it uses another size: sqld 0.24.32 aborts on the first committed write to any other page size. `VACUUM INTO` keeps implicit row ids; plain `VACUUM` renumbers them.
3. Puts it at `dbs/default/data` in a fresh folder. sqld builds its replication log from the file, and an old log would not match it.
4. Starts a private sqld on that folder and compares the row count of every table, then commits a create and a drop of an empty table. A write that is rolled back proves nothing: sqld aborts only when one commits.

Any failure leaves the current database untouched. Needs `sqlite3` (`spindb engines download sqlite`).

### Format Detection

- `.sql` extension -> SQL format
- `.db` extension -> binary format
- Unknown extension -> defaults to binary

## Integration Test Notes

### REST API Testing

Integration tests use `fetch()` against the Hrana HTTP endpoint.

### curl Examples

```bash
# Health check
curl http://localhost:8080/health

# Execute a query
curl -s http://localhost:8080/v2/pipeline \
  -H "Content-Type: application/json" \
  -d '{"requests":[{"type":"execute","stmt":{"sql":"SELECT 1"}},{"type":"close"}]}'

# Create a table
curl -s http://localhost:8080/v2/pipeline \
  -H "Content-Type: application/json" \
  -d '{"requests":[{"type":"execute","stmt":{"sql":"CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)"}},{"type":"close"}]}'

# Insert data
curl -s http://localhost:8080/v2/pipeline \
  -H "Content-Type: application/json" \
  -d '{"requests":[{"type":"execute","stmt":{"sql":"INSERT INTO users (name) VALUES ('\''Alice'\'')"}},{"type":"close"}]}'
```

## Docker E2E Test Notes

libSQL Docker E2E uses `curl` against the Hrana HTTP endpoint.

### GitHub Actions Cache Step

```yaml
- name: Cache libSQL binaries
  uses: actions/cache@v4
  with:
    path: ~/.spindb/bin
    key: spindb-libsql-0.24-${{ runner.os }}-${{ runner.arch }}
```

## Known Issues & Gotchas

### 1. No CLI Shell

`spindb run` throws `UnsupportedOperationError`. Use the HTTP API or a libSQL SDK (e.g., `@libsql/client`).

### 2. No Web Dashboard

Unlike Meilisearch (dashboard at `/`) or Qdrant (dashboard at `/dashboard`), libSQL has no built-in web UI. `spindb connect` prints curl examples instead of opening a browser.

### 3. Single Database Per Instance

Each sqld server manages exactly one SQLite database file (`data.db`). There is no concept of multiple databases within a single server. Create separate containers for separate databases.

### 4. No Windows Support

libSQL (sqld) binaries are not available for Windows. The `SUPPORTED_PLATFORMS` set in `binary-urls.ts` only includes darwin and linux variants.

### 5. JWT Authentication

sqld supports JWT authentication via Ed25519 key pairs. Tokens include a 10-year expiration by default. Without `createUser()`, all requests are unauthenticated.

### 6. SQL Restore Skips Transaction Control

When restoring from SQL dumps, `BEGIN TRANSACTION`, `COMMIT`, and `ROLLBACK` statements are skipped because sqld handles transactions differently via the Hrana protocol. A statement that fails does not stop the rest: the restore ends as `completed_with_errors` and names it.

### 7. Checkpoint Interval (Write Lock-Up in sqld 0.24.32)

sqld is always started with `--checkpoint-interval-s 60`. With sqld's default frame-count auto-checkpoint, a burst of concurrent writes could leave a departed writer at the head of sqld's write-lock scheduler (`connection_manager.rs` `acquire()` returns `SQLITE_BUSY` during a PASSIVE auto-checkpoint without leaving the write queue). After that every write and checkpoint waits forever while `/health` and reads still answer, until the stuck requests use up the 128 admission permits and every request gets `429 Timed out while opening database connection`. The flag turns SQLite auto-checkpoint off and checkpoints every 60 s in TRUNCATE mode, a path that clears the write queue before it runs.

What to expect with it:

- **WAL size is bounded by one interval of writes.** `dbs/default/data-wal` grows until the next checkpoint truncates it to zero, roughly 20 KB per single-row commit on an indexed table: about 150 MB for a minute at 125 commits/s. It counts toward disk usage and is copied by file-level backups and branches (SQLite replays it on open). An idle database checkpoints in microseconds.
- **Writes can get `SQLITE_BUSY` during a checkpoint.** While the checkpoint holds the write lock, new writes fail at once with `SQLITE_BUSY` and queued writes with `SQLITE_BUSY_SNAPSHOT` (sqld sets no busy handler and rejects `PRAGMA busy_timeout`). Measured locally: about 0.2% of writes at 128 concurrent writers, a few per checkpoint at low concurrency. A client that keeps a read transaction open makes the checkpoint wait up to 5 s for it, and writes fail for that time. Retry `SQLITE_BUSY` in the client.
- Clients cannot start a checkpoint themselves: sqld rejects `PRAGMA wal_checkpoint` and setting `wal_autocheckpoint`.

### 8. Response Size Limits

sqld refuses a response larger than `--max-response-size` (default 10 MB) and fails every in-flight response once their combined size passes `--max-total-response-size` (default about 32 MB), with `Response is too large`. spindb passes 50 MB and 100 MB. 50 MB matches the per-query result ceiling Cloudflare D1 enforces from 2026-11-04. The size counted is the serialized result (sqld reads "MB" as 1,000,000 bytes).

sqld holds a response in memory while it sends it. Measured on 0.24.32 (macOS, Apple Silicon): one 50 MB response peaks at about 190 MB RSS from a 26 MB baseline, four concurrent ones at about 580 MB, eight at about 1.2 GB (with the total limit raised to allow them). The 100 MB total keeps one sqld near 330 MB at worst, inside the smallest Layerbase Cloud memory budget (512 MB). Results larger than 50 MB should be paged with `LIMIT` and a keyset `WHERE id > ?`.

### 9. Large Sorts Stay in Memory

The published sqld binaries are compiled with `SQLITE_TEMP_STORE=2` and sqld refuses `PRAGMA temp_store = ...`, so a sort, `CREATE INDEX`, `GROUP BY` or `DISTINCT` never spills to disk. By default nothing bounds it.

With `--memory-budget-mb <n>` spindb starts sqld with `--hard-heap-limit-mb` (the budget minus 330 MB for responses, or minus a quarter when that is less) and `MALLOC_ARENA_MAX=1`. A statement that needs more fails with `out of memory`; the server and other connections keep working. A query that runs at the moment the limit is reached can fail too, so retry it. Inside a transaction, a read that runs out of memory rolls back the whole transaction: stop there and start it again, because statements sent after the error are saved one by one. Building an index needs its keys plus roughly 30-60 bytes per row in memory: 3 million 32-character keys fit under 192 MB, 3 million 272-byte keys need more than 384 MB and fit under 900 MB. If an index does not fit, raise the budget.

## License

libSQL is licensed under the MIT License.
