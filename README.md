# SpinDB

<p align="center">
  <a href="https://layerbase.com/docs/cli">
    <img src="https://raw.githubusercontent.com/robertjbass/spindb/main/assets/social-preview.png" alt="SpinDB: 22 database engines, one CLI, no Docker" width="100%" />
  </a>
</p>

[![npm version](https://img.shields.io/npm/v/spindb.svg)](https://www.npmjs.com/package/spindb)
[![npm downloads](https://img.shields.io/npm/dm/spindb.svg)](https://www.npmjs.com/package/spindb)
[![License: PolyForm Noncommercial](https://img.shields.io/badge/License-PolyForm%20Noncommercial-blue.svg)](LICENSE)
[![Platform: macOS | Linux | Windows](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg)](#supported-engines--platforms)

**Run 22 database engines locally, without Docker.**

Every database has its own installer, config and tools, and running two versions side by side is worse. SpinDB replaces all of that with one CLI that runs each database as a native process on your machine.

- **22 engines, one set of commands:** PostgreSQL, MySQL, MongoDB, Redis, DuckDB, Qdrant and more
- **No Docker or VMs:** native binaries, downloaded when you need them
- **Versions side by side:** each database keeps its exact version and its own data directory
- **Branch like code:** fork a database, change it, then reset or delete it (instant on copy-on-write filesystems)
- **Backup, restore and clone:** built in, along with connection strings and client shells
- **Made for scripts and agents:** JSON output with `--json`

[Quick start](#quick-start) | [Engines](#supported-engines--platforms) | [Branching](#branching-copy-on-write) | [Why SpinDB?](#why-spindb) | [All commands](CHEATSHEET.md) | [License](#license)

## Quick Start

```bash
npm install -g spindb

# Create, start and open a PostgreSQL database
spindb create myapp --start --connect

# Run other engines next to it
spindb create cache --engine redis --start
spindb create vectors --engine qdrant --start
```

Data persists in `~/.spindb/containers/`. SpinDB requires Node.js 22 or newer. To install with pnpm 10+, run `pnpm setup` first, then `pnpm add -g spindb`.

SpinDB is free for noncommercial use; [commercial use requires a license](#license). It is built and sponsored by [Layerbase](https://layerbase.com).

---

## Supported Engines & Platforms

SpinDB supports **22 database engines** across **5 platform architectures**, all with a consistent API. Most engines run on every platform; DocumentDB, ClickHouse, LibSQL and FerretDB v2 have platform limits, noted below the table.

| Engine | Type | macOS ARM | macOS Intel | Linux x64 | Linux ARM | Windows |
|--------|------|:---------:|:-----------:|:---------:|:---------:|:-------:|
| 🐘 **PostgreSQL** | Relational SQL | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🐬 **MySQL** | Relational SQL | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🦭 **MariaDB** | Relational SQL | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🪶 **SQLite** | Embedded SQL | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🦆 **DuckDB** | Embedded OLAP | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🍃 **MongoDB** | Document Store | ✅ | ✅ | ✅ | ✅ | ✅ |
| 📄 **DocumentDB** | Document Store | ✅ | ❌ | ✅ | ✅ | ❌ |
| 🦔 **FerretDB** | Document Store | ✅ | ✅ | ✅ | ✅ | ⚠️ |
| 🔴 **Redis** | Key-Value | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🔷 **Valkey** | Key-Value | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🏠 **ClickHouse** | Columnar OLAP | ✅ | ✅ | ✅ | ✅ | ❌ |
| 🧭 **Qdrant** | Vector Search | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🔍 **Meilisearch** | Full-Text Search | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🛋️ **CouchDB** | Document Store | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🪳 **CockroachDB** ¹ | Distributed SQL | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🌀 **SurrealDB** ¹ | Multi-Model | ✅ | ✅ | ✅ | ✅ | ✅ |
| ⏱️ **QuestDB** | Time-Series | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🤖 **TypeDB** | Knowledge Graph | ✅ | ✅ | ✅ | ✅ | ✅ |
| 📈 **InfluxDB** | Time-Series | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🔮 **Weaviate** | Vector Database | ✅ | ✅ | ✅ | ✅ | ✅ |
| 🐯 **TigerBeetle** | Financial Ledger | ✅ | ✅ | ✅ | ✅ | ✅ |
| 📚 **LibSQL** | Embedded SQL Server | ✅ | ✅ | ✅ | ✅ | ❌ |

> ¹ No longer actively tested. CockroachDB and SurrealDB still work, but new SpinDB releases are not tested against them and no new versions are planned. Existing versions stay available.

> DocumentDB supports Linux x64/ARM64 and macOS 14+ ARM64, with an authenticated loopback listener by default. Explicit external binding is available for trusted networks behind a TLS terminator. See [its engine notes](engines/documentdb/README.md) for connection and platform details.

> ClickHouse and LibSQL are available on Windows via WSL. FerretDB v1 is natively supported on Windows (uses plain PostgreSQL backend); v2 requires macOS/Linux.

---

## Basic Usage

### PostgreSQL

```bash
spindb create myapp                              # Create (default engine)
spindb start myapp                               # Start
spindb connect myapp                             # Open psql shell
spindb run myapp -c "SELECT version()"           # Run inline SQL
spindb run myapp ./schema.sql                    # Run SQL file
spindb backup myapp --format sql                 # Backup
spindb url myapp --copy                          # Copy connection string
spindb restore myapp dump.sql --pre-sql shims.sql # Create missing extensions/roles first
spindb restore myapp dump.dump --with-privileges # Replay the dump's GRANTs (dropped by default)
```

<details>
<summary><strong>Scheduled jobs with pg_cron</strong></summary>

pg_cron is opt-in. A binary that contains it does not enable it.
hostdb includes pg_cron in the standard Linux x64 builds of PostgreSQL 18.6.0
and 19.0.0-beta.3; SpinDB checks the installed binary itself, not its version
name. Binaries are cached per version, so a copy downloaded before that build
gained pg_cron lacks it: stop the databases on that version and run
`spindb engines download postgresql 18.6.0 --refresh` to replace the cached
copy (the output reports `pg_cron: included` or `not included`). `--refresh`
is for a local SpinDB binary store only: it renames and deletes the version's
directory under any server using it, so never run it against a store shared
with other containers or hosts (for example a read-only bind-mounted shared
store). Databases
created on the earlier separate `18.6.0-cron.1` / `19.0.0-beta.3-cron.1`
builds keep using them; those builds are no longer offered for new databases.
To enable it, add `pg_cron` to your existing `shared_preload_libraries` setting,
restart the database, then run `CREATE EXTENSION pg_cron` in the database named by
`SHOW cron.database_name`. Preserve other libraries when changing the list.
SpinDB configures background workers only after this explicit preload opt-in.
It never copies the effective preload list into `postgresql.auto.conf` on normal
starts. PostgreSQL's own `ALTER SYSTEM` precedence still applies if you set the
list there; use `ALTER SYSTEM RESET shared_preload_libraries` before managing it
in `postgresql.conf` instead. If the installed binary lacks pg_cron or max_worker_processes is below 2, SpinDB reports the reason (with the refresh command when a newer build may include it), removes
only that preload and pauses jobs so the database still starts; catalog rows remain, and re-enabling is explicit.
Copied databases and restored schedules stay paused. Inspect `cron.job`, then
explicitly reactivate with `ALTER SYSTEM SET cron.launch_active_jobs = on` and
`SELECT pg_reload_conf()`. A restore with cron enabled pauses scheduling the same
way (`ALTER SYSTEM` plus a configuration reload, no restart), waits until the pause
is in effect and ends any job still running before replacing data, so other
connections to the server stay open. For a temporary export, start with
`spindb start myapp --no-scheduled-jobs`, then stop it when finished.

Logical dumps from databases with pg_cron include `CREATE EXTENSION pg_cron`.
Before restoring such a dump elsewhere, install a compatible pg_cron build,
configure its preload and restart the target. Enable the extension in the target
cron catalog database first; otherwise extension creation and cron objects can
fail during restore. Review restore diagnostics rather than assuming every
object was copied.

</details>

### MongoDB

```bash
spindb create logs --engine mongodb --start
spindb run logs -c "db.users.insertOne({name: 'Alice'})"
spindb run logs -c "db.users.find().pretty()"
spindb connect logs                              # Open mongosh
spindb backup logs --format archive
```

### Redis

```bash
spindb create cache --engine redis --start
spindb run cache -c "SET mykey myvalue"
spindb run cache -c "GET mykey"
spindb connect cache                             # Open redis-cli
spindb connect cache --iredis                    # Enhanced shell
```

### InfluxDB

```bash
spindb create tsdata --engine influxdb --start
spindb run tsdata ./seed.lp                      # Seed with line protocol
spindb run tsdata -c "SHOW TABLES"               # Run inline SQL
spindb run tsdata ./queries.sql                   # Run SQL file
spindb connect tsdata                             # Interactive SQL console
```

> InfluxDB supports two file formats: `.lp` (line protocol) for writing data, `.sql` for queries.

### Weaviate

```bash
spindb create vectors --engine weaviate --start
spindb query vectors "GET /v1/schema"             # Query via REST API
spindb connect vectors                            # Open web dashboard
```

> Weaviate is an AI-native vector database. REST API on default port 8080, gRPC on port+1. Uses classes/collections.

### TigerBeetle

```bash
spindb create ledger --engine tigerbeetle --start
spindb connect ledger                            # Open REPL
```

> TigerBeetle is a high-performance financial ledger database. Custom binary protocol on default port 3000. Uses REPL for interaction.

### LibSQL

```bash
spindb create mydata --engine libsql --start
curl http://127.0.0.1:8080/health                 # Health check
spindb connect mydata                              # Show HTTP API endpoints
```

> LibSQL is a SQLite fork by Turso that runs as a server. HTTP API (Hrana protocol) on default port 8080. Query via REST API.

### Enhanced Shells & Visual Tools

```bash
spindb connect myapp --pgcli                     # Enhanced PostgreSQL shell
spindb connect myapp --dblab                     # Visual TUI (table browser)
spindb connect mydb --mycli                      # Enhanced MySQL/MariaDB shell
spindb connect mydb --ui                         # Built-in Web UI (DuckDB)
```

### Any Engine

```bash
spindb create mydb --engine [postgresql|mysql|mariadb|mongodb|documentdb|ferretdb|redis|valkey|clickhouse|sqlite|duckdb|qdrant|meilisearch|couchdb|cockroachdb|surrealdb|questdb|typedb|influxdb|weaviate|tigerbeetle|libsql]
spindb start mydb
spindb connect mydb
spindb backup mydb
spindb restore mydb backup.dump
spindb restore mydb backup.dump --force          # Replace a database (keeps a copy)
spindb restore mydb backup.dump --into-existing  # In-place restore (no DROP DATABASE)
spindb clone mydb mydb-copy
spindb delete mydb -f

# Database management within containers
spindb databases create mydb analytics          # Create a new database
spindb databases rename mydb old_name new_name  # Rename (backup/restore or native)
spindb databases drop mydb analytics --force    # Drop a database
```

Every engine works the same way. Learn one, use them all.

> See [CHEATSHEET.md](CHEATSHEET.md) for the complete command reference, connection strings, backup formats, scripting patterns, and more.

### Branching (copy-on-write)

Fork a database instantly, the way Neon/Vercel do, but locally and for **every engine**:

```bash
spindb branch myapp myapp-feature   # fork it; a running PostgreSQL, Redis or Valkey source stays online
spindb branch list                  # see the lineage tree
spindb branch reset myapp-feature   # discard the branch's changes, re-fork from parent
spindb branch delete myapp-feature
```

On copy-on-write filesystems (APFS on macOS; Btrfs / XFS-reflink / ZFS on Linux) a branch is instant and shares disk blocks with its source until they diverge; elsewhere it falls back to a full copy.

A running source keeps serving reads and writes while it is branched on PostgreSQL (all platforms) and on Redis and Valkey (Linux and macOS); a live branch is a full copy rather than shared blocks. Other engines briefly stop a running source, copy it and restart it. `--offline` forces that stop path on any engine. See [docs/BRANCHING.md](docs/BRANCHING.md).

#### Follow your git branches

`spindb branch init` ties a local server database to a git repo. A git hook runs `spindb branch sync` when you switch branches, so the matching database uses one stable port and your connection string stays the same.

Choose one setup, then run `sync` and `status` for the current branch.

```bash
# Local Mode
spindb branch init myapp --engine postgresql --staging-branch main
```

```bash
# Or Mirror Mode
spindb branch init myapp --engine postgresql --mode mirror \
  --production-branch main --staging-branch dev
```

```bash
spindb branch sync
spindb branch status
```

Local Mode (default) keeps the base as your local staging database. An optional production branch shares it, and feature branches fork from it. Mirror Mode gives production and staging their own local databases and forks feature branches from staging by default.

`--on-switch stop|delete` chooses what happens to the database you leave. The default is to stop it. Deletion only applies to feature databases without child branches and requires this clone's opt-in (`git config spindb.onSwitch delete`). `branch init` sets it when you choose deletion.

[layerbase-cli](https://github.com/Layerbase-LLC/layerbase-cli) offers the same setup as a walkthrough with `lbase repo init`. See [docs/BRANCHING.md](docs/BRANCHING.md).

### Restart what was running

```bash
spindb list --running       # only containers running now
spindb list --was-running   # previously running servers that are now down
spindb start --was-running  # start them again, one at a time, each on its own port
```

After a reboot or crash, `--was-running` finds local servers still marked as running whose processes are gone. An explicit `spindb stop` clears that status.

All three commands support `--json`. Use `spindb start --was-running --dry-run` to preview the list. SpinDB installs nothing that runs at login. See [CHEATSHEET.md](CHEATSHEET.md) for a recipe to add it to yours.

---

## Why SpinDB?

### The Problem with Current Tools

**Docker** is powerful but heavy: it requires a daemon, runs containers in a VM (on macOS/Windows), and adds complexity for simple local databases.

**GUI tools** like DBngin and Postgres.app are great but platform-specific, don't support scripting, and lack a unified interface across engines.

**System package managers** (brew, apt, etc.) work but create version conflicts, require manual configuration, and don't provide consistent management across databases.

### SpinDB's Approach

SpinDB runs databases as **native processes** with **isolated data directories**:

- **No Docker daemon or VM overhead** - Direct process execution
- **No system installation conflicts** - Each database version lives in `~/.spindb/bin/`
- **No manual configuration** - Databases start with sensible defaults
- **Cross-platform consistency** - Same commands work on macOS, Linux, and Windows
- **Multi-version support** - Run PostgreSQL 14 and 18 side-by-side
- **Unified interface** - Manage PostgreSQL, MongoDB, and Redis the same way

<details>
<summary><strong>Compare SpinDB with GUI tools, Docker and package managers</strong></summary>

### Comparison: Database GUI Tools

*For developers who prefer visual interfaces or use macOS-native tools.*

| Feature | SpinDB | DBngin | Postgres.app | Laragon |
|---------|--------|--------|--------------|---------|
| **Engines supported** | 22 | 3 (PG/MySQL/Redis) | 1 (PostgreSQL) | 4 (PG/MySQL/MariaDB/MongoDB) |
| CLI-first | ✅ | ❌ GUI-only | ❌ GUI-only | ⚠️ Limited CLI |
| Multi-version support | ✅ | ✅ | ✅ | ✅ |
| Built-in backup/restore | ✅ | ✅ | ❌ | ⚠️ Manual |
| Clone databases | ✅ | ✅ | ❌ | ❌ |
| macOS | ✅ | ✅ | ✅ | ❌ |
| Linux | ✅ | ❌ | ❌ | ❌ |
| Windows | ✅ | ❌ | ❌ | ✅ |
| Free for commercial use | ❌ | ✅ | ✅ | ✅ |

### Comparison: Docker & Containers

*For developers already using containerization.*

| Feature | SpinDB | Docker Desktop | Podman | OrbStack |
|---------|--------|----------------|--------|----------|
| **Engines supported** | 22 unified | Any (manual setup) | Any (manual setup) | Any (manual setup) |
| Daemon required | ❌ | ✅ | ❌ (rootless) | ✅ |
| Resource overhead | Native | VM + containers | VM + containers | VM + containers |
| Built-in backup/restore | ✅ | ❌ Manual | ❌ Manual | ❌ Manual |
| Connection strings | ✅ Auto-generated | ❌ Manual | ❌ Manual | ❌ Manual |
| Version switching | ✅ Instant | ⚠️ Pull images | ⚠️ Pull images | ⚠️ Pull images |
| Database-specific CLI | ✅ Included | ❌ Exec into container | ❌ Exec into container | ❌ Exec into container |
| Prod parity | ⚠️ Native binaries | ✅ Exact images | ✅ Exact images | ✅ Exact images |
| Free for commercial use | ❌ | ⚠️ Paid for orgs | ✅ | ⚠️ Paid tiers |

### Comparison: Package Managers

*For developers who "just install" databases system-wide.*

| Feature | SpinDB | Homebrew | apt/winget | asdf-vm |
|---------|--------|----------|------------|---------|
| **Engines supported** | 22 unified | Many (separate formulas) | Many (separate packages) | Many (plugins) |
| Multi-version side-by-side | ✅ | ⚠️ Complex | ❌ | ✅ |
| Isolated data directories | ✅ | ❌ System-wide | ❌ System-wide | ❌ |
| Built-in backup/restore | ✅ | ❌ | ❌ | ❌ |
| Unified CLI across engines | ✅ | ❌ | ❌ | ❌ |
| No root/sudo required | ✅ | ✅ | ❌ | ✅ |
| macOS | ✅ | ✅ | ❌ | ✅ |
| Linux | ✅ | ✅ | ✅ | ✅ |
| Windows | ✅ | ❌ | ✅ (winget) | ⚠️ WSL |
| Free for commercial use | ❌ | ✅ | ✅ | ✅ |

</details>

> **Note on licensing:** SpinDB requires a commercial license for business use. For personal projects, education, research, nonprofits, and government use, SpinDB is free. See [License](#license) for details.

---

## How It Works

SpinDB uses "container" terminology loosely: there's no Docker involved. When you create a container, SpinDB:

1. **Resolves the version** via the [`hostdb` npm package](https://www.npmjs.com/package/hostdb), which is pinned as a SpinDB dependency. `hostdb` bundles a registry snapshot (`databases.json` + `releases.json`) at publish time, so the resolution is offline and deterministic: `spindb create postgresql 18` always picks the exact same patch for a given SpinDB release.
2. **Downloads database binaries** from `registry.layerbase.host` (Cloudflare R2 mirror of [hostdb](https://github.com/robertjbass/hostdb)). When a new database version is published to hostdb, SpinDB picks it up on the next release (we bump the `hostdb` dep and republish SpinDB).
3. **Creates isolated data directories** at `~/.spindb/containers/{engine}/{name}/`
4. **Runs databases as native processes** on your machine

The container config persists the **full resolved version** (e.g. `18.4.0`), not the shorthand (`18`). This means a future SpinDB upgrade will not silently switch your existing data to a different patch: the binary you originally built against is what your container keeps running on. Use `spindb doctor --dry-run` to see version drift; `spindb doctor` (interactive) or `spindb doctor --fix` to migrate older containers created before this guarantee was in place.

### Storage Layout

```bash
~/.spindb/
├── bin/                                    # Downloaded binaries
│   ├── postgresql-18.1.0-darwin-arm64/     # ~45 MB
│   ├── mysql-9.0.1-darwin-arm64/           # ~200 MB
│   └── mongodb-8.0-darwin-arm64/           # ~200 MB
├── containers/                             # Server-based databases
│   ├── postgresql/
│   │   └── myapp/
│   │       ├── container.json
│   │       ├── data/
│   │       ├── credentials/              # User credential .env.<username> files
│   │       └── postgres.log
│   ├── mysql/
│   └── mongodb/
├── logs/                                   # SpinDB error logs
└── config.json                             # Tool paths and settings

# File-based databases (SQLite, DuckDB) store in project directories
./myproject/
└── app.sqlite                              # Created with: spindb create app -e sqlite
```

### Data Persistence

Databases run as **native processes**, and **data persists across restarts**. Your data is never deleted unless you explicitly run `spindb delete`.

### Export to Docker

SpinDB doesn't require Docker for local development, but it can repackage your database as a Docker image for deployment:

```bash
spindb export docker mydb -o ./deploy
cd ./deploy && docker compose build --no-cache && docker compose up -d
```

See [DEPLOY.md](DEPLOY.md) for comprehensive deployment documentation.

---

## Limitations

- **Local by default** - Databases bind to `127.0.0.1`. Use `spindb link` to connect to remote databases (supports `connect`, `query`, `url`, `info`, `list`, `delete`).
- **ClickHouse Windows** - Not supported (hostdb doesn't build for Windows).
- **FerretDB Windows** - v1 supported natively (plain PostgreSQL backend). v2 not supported (postgresql-documentdb has startup issues); use WSL for v2.
- **Qdrant, Meilisearch, CouchDB, Weaviate, LibSQL** - Use REST API instead of CLI shell. Access via HTTP at the configured port.
- **LibSQL Windows** - Not supported (hostdb doesn't build for Windows). Use WSL.
- **TigerBeetle** - Custom binary protocol only. No SQL or REST API. Interact via REPL (`spindb connect`) or client libraries.

---

## Troubleshooting

### Port Already in Use

```bash
spindb create mydb --port 5433
```

### Container Won't Start

```bash
spindb logs mydb
```

### Client Tool Not Found

```bash
spindb deps install
spindb deps check
```

### Health Check

```bash
spindb doctor          # Interactive health check
spindb doctor --fix    # Auto-fix all issues
```

### Reset Everything

```bash
rm -rf ~/.spindb
```

This deletes all containers, binaries, and configuration. Use with caution.

---

## Roadmap

See [TODO.md](TODO.md) for the complete roadmap and future plans.

---

## Use Cases

### Migration & Portability

- **Cloud Migration Pipeline** - Create a SpinDB container, restore from an existing database, export to Docker, deploy to any cloud provider
- **Cross-Platform Migration** - Move databases between ARM Mac, x64 Linux, Windows, and Apple Silicon transparently via backup/restore
- **MongoDB to FerretDB** - Test MongoDB-to-FerretDB migration locally before infrastructure changes

### Development Workflow

- **Multiple Database Versions** - Run PostgreSQL 14 and 18 side-by-side for compatibility testing
- **Git-Driven Database Branching** - Each feature branch gets its own database on one stable port, in Local or Mirror Mode (`spindb branch init`)
- **Environment Synchronization** - Pull production data locally for realistic development
- **Rapid Prototyping** - Spin up PostgreSQL, MongoDB, and Redis in minutes, compare patterns, delete without cleanup

### Testing & CI/CD

- **Ephemeral Test Databases** - Fresh database instances for each test run with automatic teardown
- **Schema Migration Testing** - Clone production, run migrations, validate, iterate without risk
- **Data Validation** - Use DuckDB or PostgreSQL to validate data pipelines with aggregate queries

### Platform Gaps

- **Redis/Valkey on Windows** - No official Windows builds exist; SpinDB provides them
- **ClickHouse on macOS** - No Homebrew complexity
- **FerretDB anywhere** - MongoDB-compatible without Docker

### Embedding & Integration

- **LLM Agent Integration** - Connect AI agents to databases via CLI with JSON output mode
- **AI Tool Embedding** - Qdrant for vector search, DuckDB for analytics, SQLite for conversation history
- **Desktop Applications** - Ship relocatable database binaries inside apps

### Deployment

- **Local-to-Cloud** - Export to Docker image, push to registry, deploy to any container platform
- **Production Data Anonymization** - Clone production, anonymize, develop safely
- **Disaster Recovery Practice** - Practice restore workflows without production risk

### Infrastructure

SpinDB can serve as the database layer for larger systems:

- **Backend-as-a-Service** - A database-agnostic Neon/Supabase-style platform using SpinDB primitives (`create`, `clone`, `backup`, `restore`)
- **Desktop GUI** - A cross-platform database management app (Tauri/Electron) wrapping SpinDB
- **Team Environments** - Export/import container configurations for consistent team setups

---

## Contributing

We welcome contributions! SpinDB is built with:

- **Runtime:** Node.js 22+ with TypeScript
- **Execution:** `tsx` for direct TypeScript execution
- **Package Manager:** pnpm (strictly enforced)
- **CLI Framework:** Commander.js
- **Interactive UI:** Inquirer.js, Chalk, Ora

See [TODO.md](TODO.md#contributing) for development setup, PR requirements, and testing guidelines.

See [ARCHITECTURE.md](ARCHITECTURE.md) for project architecture details.

See [AGENTS.md](AGENTS.md) for AI-assisted development context.

See [ENGINE_CHECKLIST.md](ENGINE_CHECKLIST.md) for adding new database engines.

---

## Acknowledgments

SpinDB is powered by:

- **[hostdb](https://github.com/robertjbass/hostdb)** - Pre-compiled database binaries for 22 engines on macOS, Linux and Windows. Makes Docker-free multi-version database support possible.

---

## License

[PolyForm Noncommercial 1.0.0](LICENSE)

SpinDB is **free** for:
- Personal use and hobby projects
- Educational institutions and students
- Academic and scientific research
- Nonprofit organizations
- Government agencies

**Commercial use requires a separate license.** For commercial licensing inquiries, please open an issue or contact the maintainer.

---

## Links

- **GitHub:** [github.com/robertjbass/spindb](https://github.com/robertjbass/spindb)
- **npm:** [npmjs.com/package/spindb](https://www.npmjs.com/package/spindb)
- **hostdb:** [github.com/robertjbass/hostdb](https://github.com/robertjbass/hostdb)
- **Issues:** [github.com/robertjbass/spindb/issues](https://github.com/robertjbass/spindb/issues)

---

**Questions? Found a bug? Have a feature request?**

Open an issue: [github.com/robertjbass/spindb/issues](https://github.com/robertjbass/spindb/issues)
