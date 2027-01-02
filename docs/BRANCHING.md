# Database Branching

SpinDB can **branch** a database the way [Neon](https://neon.tech) and Vercel do — fork it instantly into an independent copy you can diverge, throw away, or reset — but locally and for **every engine SpinDB supports**.

## How it works (and why it's instant)

Neon makes branching instant by storing data in a custom copy-on-write (CoW) storage layer. We can't rebuild 21 storage engines, so SpinDB gets the same effect from a layer that sits **below** the database and is therefore engine-agnostic: the **filesystem**.

For stopped sources and engines using filesystem copies, a branch is a copy of the container's data directory created with a filesystem **reflink / clonefile** instead of a byte-for-byte copy. The branch shares disk blocks with its source until one side is written, so creating it is effectively instant and uses almost no extra space — until the branch and its source diverge.

Where the filesystem can't do CoW, SpinDB transparently falls back to a full copy. The result is always correct; only the speed/space benefit depends on the filesystem:

| Host filesystem | Branch is… |
| --- | --- |
| **APFS** (every modern macOS volume) | instant, copy-on-write |
| **Btrfs**, **XFS** (with reflink), **ZFS** (Linux) | instant, copy-on-write |
| **ext4** (common Linux default), **NTFS** (Windows) | a full copy (works, but not instant/free) |

`spindb branch … --json` reports `"method": "reflink"` (CoW) or `"method": "copy"` (full copy) so you always know which happened.

## Live sources

Running **PostgreSQL** sources use the bundled `pg_basebackup` with streamed WAL. The source stays online, including its replication connections. The result reports `method: "copy"`: it is a full physical backup, even on a reflink filesystem. Preflight requires free space for three copies of the source plus 256 MiB because temporary archives and the extracted cluster coexist. Backup failure never falls back to stopping the source.

Online PostgreSQL branching requires local administrator access and self-contained data/configuration. External tablespaces, symlinks and configuration includes outside the data directory are refused. The child does not inherit replication slots; subscription workers, preload libraries and archive commands are disabled to prevent the fork from consuming or writing the parent's external resources. Applications that require preload extensions must configure those deliberately on the child. Saved credential URLs are updated to the child's port.

Reset from a live PostgreSQL parent creates the replacement first, then stops and replaces only the existing child. A failed replacement start retains the previous child data and reports its location for recovery. Renames refresh the online child's data/authentication paths before startup.

Running **Redis** and **Valkey** sources (Linux and macOS) stay online too. SpinDB waits out any background save already in progress, issues its own `BGSAVE`, and accepts it only when `rdb_saves` advances and `rdb_last_bgsave_status` is `ok`; the save timeout grows with the dataset. The finished RDB is hard-linked at once so a scheduled save cannot replace it during the copy, and the link is removed on every path. The branch gets the source's container files (configuration, users, credentials) and that RDB only, never the AOF. It starts with `appendonly no`; when the source runs with AOF, the branch switches AOF on with `CONFIG SET appendonly yes` once the RDB is loaded and persists it with `CONFIG REWRITE` after the rewrite finishes (a branch that started with a copied `appendonly yes` and no AOF files would start empty). Before saving, SpinDB sets `oom-score-adj yes` on a Linux source that has it off, and refuses (`errorCode` in `--json`) instead of stopping when free memory is below 2 x the source RSS + 128 MiB (`branch_live_insufficient_memory`: cgroup limit minus anonymous memory, capped by host `MemAvailable`), when free memory cannot be read on Linux (`branch_live_memory_unknown`), when disk space is short (`branch_live_insufficient_disk`), when the source configuration uses `include` (`branch_live_unsupported_config`: an included file could switch AOF back on), or when the save or copy fails (`branch_live_save_failed`, `branch_live_copy_failed`). Live Redis and Valkey branches and resets run one at a time per SpinDB home, so two cannot pass the memory check together: a second one waits up to 10 minutes, then refuses with `branch_live_busy`. Linked files in the source container are copied as real files, so the branch's rewrites never reach the source; a link to a directory or to a file over 1 MiB is refused (`branch_live_unsupported_config`). A lock is taken over only when its process is gone. Saved credential URLs are updated to the branch's port. Reset from a running parent uses the same path. A pin left behind by an earlier run that was killed before its cleanup (`.spindb-branch-pin-*.rdb` in the source data directory, older than one hour) is removed at the start of the next live branch; the active RDB and AOF are never touched.

The branch is built from the source's configuration file and its RDB, so runtime settings changed with `CONFIG SET` and never written back with `CONFIG REWRITE` (for example `maxmemory` or `save`) are not carried to the branch: it starts with the settings in the file. Run `CONFIG REWRITE` on the source first if the branch needs them.

### MariaDB from a snapshot (`hold` and `--data-copy`)

A running **MariaDB** source can be branched without stopping it, if you can take an **atomic** snapshot of its data folder (ZFS, Btrfs, LVM). SpinDB holds the writes and builds the branch; the snapshot is yours. Copying the files one by one is not enough, even during the hold, because InnoDB keeps writing pages.

1. `spindb branch hold <source> --max-seconds 10 --json` waits for running statements, pauses commits (`BACKUP STAGE BLOCK_COMMIT`), flushes the logs and prints `{"held":true,"waitedMs":...,"maxSeconds":10}`. Reads continue.
2. Take the snapshot.
3. Send the line `done` to the command. It releases the writes and prints `{"released":true,"heldMs":...}`. Use the snapshot only after that line. Anything else, closed input included, releases the writes too, but fails with `branch_live_hold_canceled`.
4. Copy the data folder out of the snapshot to a place on the same filesystem as the SpinDB containers, then run `spindb branch <source> <name> --data-copy <folder>`, or `spindb branch reset <name> --data-copy <folder>`. The folder is moved into the branch, not copied, and is used up even when the command then fails: copy it out of the snapshot again for another try.

The hold cannot outlive its limit: a second connection ends it after `--max-seconds` (10 by default, 60 at most), even when a statement is stuck, and it ends at once when the command or its caller dies. If it ended early, the command fails with `branch_live_lock_lost`: discard that snapshot.

Refusals have an `errorCode` with `--json`: `branch_live_binary_log` (the source's binary log is on, so the copy might not start without it), `branch_live_lock_failed`, `branch_live_lock_lost` and `branch_live_hold_canceled`. A data copy that overlaps any database's folder, or that holds hard links to the source's files, is refused too. SpinDB never stops the source instead. Without `--data-copy`, a MariaDB branch stops the source briefly, as before.

### Forcing the stop path (`--offline`)

`spindb branch <source> <name> --offline` and `spindb branch reset <name> --offline` skip the live path on every engine, PostgreSQL included: a running source is briefly stopped, copied and restarted, exactly as for engines without live support. Without the flag the behavior is unchanged. File-based engines ignore it. `--json` output reports which path ran in `online` (`true` only when a running source was copied without stopping it).

Other running server sources are briefly stopped, copied, and restarted. Stopped PostgreSQL sources retain the filesystem copy path. File-based engines (SQLite/DuckDB) have no server, so there is no stop/restart.

File-based engines have a different consistency hazard instead: SQLite in WAL mode and DuckDB both keep committed-but-not-yet-checkpointed writes in a sibling file (`<db>-wal`, `<db>.wal`), so cloning the backing file alone can produce a branch that opens cleanly and is missing the parent's most recent data. When a source has a pending write-ahead log, SQLite is snapshotted through the online `.backup` API (which needs the sqlite3 binary: run `spindb engines download sqlite` if it is missing, since branching such a source fails rather than falling back to a lossy raw copy) and DuckDB is CHECKPOINTed before the clone. If DuckDB cannot be checkpointed because another process holds its exclusive lock, its WAL is copied alongside the database and the branch result carries a `warning`. On Windows that copy is not possible at all - an open DuckDB file is locked exclusively - so the branch fails with an actionable error naming the container instead of producing a partial one; close the connections (or CHECKPOINT from the session holding them) and branch again. A source with nothing outstanding still takes the instant reflink path.

## Replication and scheduled events

A branch (and a `spindb clone`) never connects to the server its source replicates from and never runs the source's scheduled events. That holds after every restart, until you turn them on in the branch. A reset turns them off again.

| Engine | What the copy changes | Turn replication back on | Turn events back on |
| --- | --- | --- | --- |
| MariaDB | Removes the replica connections (the GTID position stays) and passes its own `--server-id` on every start | `CHANGE MASTER TO ...; START SLAVE;` | `SET GLOBAL event_scheduler = ON;` (MariaDB always starts with it off) |
| MySQL | Saves `skip_replica_start = ON`, `event_scheduler = OFF` and its own `server_id` in `mysqld-auto.cnf`, starts with `--persisted-globals-load=ON` so an option file cannot switch that file off, and gets a new server UUID | `START REPLICA; RESET PERSIST skip_replica_start;` | `SET PERSIST event_scheduler = ON;` |
| PostgreSQL | Saves `max_logical_replication_workers = 0` and `cron.launch_active_jobs = off` | `ALTER SYSTEM RESET max_logical_replication_workers;` and restart. Give the subscription a replication slot of its own first | `ALTER SYSTEM SET cron.launch_active_jobs = on;` and restart. In a branch of a running source, first add `pg_cron` back: `ALTER SYSTEM SET shared_preload_libraries = 'pg_cron';` (with any other library it needs) |
| Redis, Valkey | Removes `replicaof` from the configuration | `REPLICAOF <host> <port>` and `CONFIG REWRITE` | n/a |

Some sources are refused before anything is stopped or changed, because a file copy of them could not be kept apart:

- a PostgreSQL physical standby (branched while stopped, with `--offline`, or cloned): promote it first, or branch the primary
- a Redis or Valkey configuration that uses `include`: move the included settings into the main file
- any container with a symbolic link that is absolute or leads outside its folder: replace the link with the real files
- a MariaDB or MySQL database with an InnoDB table made with `DATA DIRECTORY`, or a MySQL tablespace outside the data folder: move it into the data folder
- a MySQL `mysqld-auto.cnf` in a format SpinDB does not know

Not covered: a Meilisearch branch keeps the source's webhooks, and a ClickHouse branch keeps its Kafka tables.

## `branch` vs `clone`

Both fork a container, but they're different tools:

- **`spindb clone`** — an explicit, full byte-for-byte copy. Requires the source to be stopped. No lineage beyond `clonedFrom`.
- **`spindb branch`** — a copy-on-write fork (instant where supported) that records its **parent**, so branches form a lineage tree, can be **reset** to their parent, and auto-handle a running source.

## Command reference

```bash
# Create and start a branch (PostgreSQL sources remain online)
spindb branch <source> [name]
spindb branch myapp myapp-feature
spindb branch myapp myapp-feature --no-start      # create but don't start
spindb branch myapp myapp-feature --port 6000     # run on a specific port
spindb branch myapp myapp-feature --json          # scriptable output
spindb branch myapp myapp-feature --offline       # stop, copy and restart even when a live branch is possible

# Inspect lineage
spindb branch list                 # the branch tree
spindb branch list --json
spindb branch info myapp-feature

# Reset a branch back to its parent's current state (discards the branch's changes)
spindb branch reset myapp-feature
spindb branch reset myapp-feature --force          # skip confirmation
spindb branch reset myapp-feature --offline        # stop path even from a live parent

# Rename (children are repointed automatically)
spindb branch rename myapp-feature myapp-exp

# Delete
spindb branch delete myapp-feature                 # refuses if it has children
spindb branch delete myapp --cascade               # delete a branch and its subtree
```

Lineage also shows up in the rest of the CLI: `spindb info <name>` prints **Branched From / Branched At**, and `spindb list --json` includes the `branchParent` field. Branches are normal containers — `start`, `stop`, `query`, `backup`, etc. all work on them.

### Interactive menu

In `spindb` (interactive), a container's action menu includes **Branch container** (works whether or not it's running) and, for containers that are themselves branches, **Reset branch to "&lt;parent&gt;"**.

## `--json` contract (for consumers)

`spindb branch <source> <name> --json` returns:

```json
{
  "success": true,
  "source": "myapp",
  "name": "myapp-feature",
  "engine": "postgresql",
  "port": 5455,
  "started": true,
  "method": "reflink",
  "online": false,
  "branchParent": "myapp",
  "connectionString": "postgresql://postgres@127.0.0.1:5455/myapp",
  "warning": "optional non-fatal note (e.g. source failed to restart)"
}
```

`online` is `true` when a running source was copied live, without being stopped, and `false` when it was stopped and restarted, was not running, `--offline` was passed, or the engine is file-based. `branch reset <name> --json` returns `{ success, name, branchParent, method, started, online, connectionString, warning? }`. A typed refusal adds `errorCode` next to `error`.

A reset that fails (the new copy cannot be made, or does not start) puts the branch back as it was, running if it ran before, and exits with `errorCode` `branch_reset_failed`. If that is not possible either, it exits with `branch_reset_rollback_failed`, deletes nothing, and the error names the folder with the previous data. If the parent ran before a reset and does not run after it, the output carries `"parentStopped": true`, on success and on failure.

`branch list --json` returns the lineage forest (`{ name, engine, status, port, branchParent, branchedAt, gitBranch, children: [...] }`). Errors are `{ "error": "..." }` with a non-zero exit code, like every other SpinDB command.

## Per-engine notes

- **SQLite / DuckDB** — the best case: a branch is a clone of the single database file, registered as a new entry. Instant on APFS.
- **PostgreSQL, MySQL, MariaDB, MongoDB, FerretDB, Redis, Valkey, CockroachDB, SurrealDB, QuestDB, TypeDB, InfluxDB, LibSQL** — the data directory is cloned and the container starts on a fresh port.
- **ClickHouse** — `config.xml` embeds absolute paths, so it is regenerated for the branch's name/port (handled automatically).
- **Weaviate** — RAFT cluster state is keyed to the port; the branch starts on a new port and Weaviate's startup re-initializes its single-node cluster automatically.
- **Linked / remote databases** (`spindb link`) — cannot be branched locally (there's no local data dir). Use `spindb backup` + `spindb restore` to copy data locally first.

## Limitations

- **No time-travel.** You can branch the *current* state, not an arbitrary point in history — that would require per-engine WAL archiving / point-in-time recovery. (Future, PostgreSQL-first.)
- **No merge.** Databases don't merge cleanly; branches are independent forks.
- **Cloud filesystems.** Instant branching needs a CoW filesystem on the host. Managed/cloud volumes on ext4 will fall back to a full copy.

## Cloud & desktop

Branching lives entirely in SpinDB so every consumer gets it for free: **layerbase-desktop** calls `spindb branch` over IPC, and **layerbase-cloud** execs it inside the user's container. Running PostgreSQL sources use full online backups. A consumer that must keep an engine on the stop path until it has qualified live branching passes `--offline`. For filesystem-copy paths, provision a copy-on-write filesystem (ZFS/Btrfs/XFS-reflink) for the data volumes, otherwise branches there are full copies.

See **[BRANCHING-INTEGRATION.md](BRANCHING-INTEGRATION.md)** for the concrete desktop/cloud playbook — which commands to wrap, the `POST /branch` endpoint shape, port allocation, and the filesystem requirement.

## Git-driven branching

Tie your **git branch** to a **database branch** automatically, the way Neon/Vercel preview branches work. As you switch git branches, the matching database branch is swapped onto a **stable port**, so your app's `DATABASE_URL` never changes.

```bash
# One-time, from your project repo: name the container that backs this repo
spindb branch init myapp                       # existing container; writes .spindb/branch.json + installs a post-checkout hook
spindb branch init myapp --engine postgresql   # or create the container in the same step

# From now on, just use git:
git checkout -b feature/login          # hook → DB branch "myapp__feature-login" goes live on the stable port
#   ... your app keeps connecting to the same DATABASE_URL ...
git checkout dev                       # hook → the base DB is live again on the stable port

spindb branch status                   # show config, current git branch, active DB, hook state
spindb branch prune                    # delete DB branches whose git branch is gone
spindb branch hooks install            # (re)install the hook — teammates run this after cloning
spindb branch hooks uninstall
```

### Modes

`branch init` takes the base database name (required) and a mode. Everything the `lbase repo init` walkthrough asks is also a flag, so setup is scriptable.

| | Local Mode (default) | Mirror Mode (`--mode mirror`) |
| --- | --- | --- |
| Base container | your local staging DB, the primary | your production copy |
| Staging branch (`--staging-branch`) | uses the base. Default: the current branch | gets its own DB, `<base>__<staging>`, forked from the base |
| Production branch (`--production-branch`) | optional; **reuses the staging (base) DB**, there is no separate production DB locally | uses the base |
| Feature branches fork from | the base | `--fork-from <branch>` (default: staging; production or any named branch works) |
| `--reset-staging-on-new-feature` | not available | opt-in: re-fork staging from production before each new feature DB (wipes staging data) |

```bash
spindb branch init myapp                                  # Local Mode on the current branch
spindb branch init myapp --production-branch main --staging-branch dev
spindb branch init myapp --mode mirror --production-branch main --staging-branch dev
spindb branch init myapp --mode mirror --production-branch main --staging-branch dev --fork-from main
spindb branch init myapp --engine postgresql --db-version 17 --port 5432 --json
```

Other flags: `--on-switch stop|delete` (what happens to the DB you leave; `delete` only ever removes feature DBs without child branches, never the base, staging or fork-parent DB), `--no-hooks` (write the config only), `--json`. Create-only flags (`--db-version`, `--port`, `--database`) need `--engine`; `--engine` refuses a name that already exists. Without a name, `branch init` shows a container picker in a terminal and errors with a fix hint in `--json` mode or without a TTY.

Mirror Mode requires both `--production-branch` and `--staging-branch`; spindb does not guess them.

**Settings that drop data need a local opt-in.** `.spindb/branch.json` is committed, so any branch you check out can change it. `onSwitch: "delete"` and `resetStagingOnNewFeature` only take effect on a clone whose own git config enables them; otherwise sync stops the DB you leave, keeps staging and prints a notice. `branch init` sets the opt-in on the clone that runs it; teammates who want the same behavior run `git config spindb.onSwitch delete` or `git config spindb.resetStagingOnNewFeature true`.

**Name collisions are refused.** Two git branches that sanitize to the same container name (`dev/test` and `dev-test`) never share, reset or fork from each other's DB: sync stops with an error naming both branches.

### How it works

- **One live at a time.** Every git-branch DB is created from the base with the base's port baked in, but only the branch for the current git branch is *running* on that port. spindb only treats running containers as occupying a port, so the stopped siblings sharing it is fine.
- **Deterministic naming.** Branches that use the base (see Modes) map to the base container itself; other branches map to `<base>__<sanitized-branch>` (e.g. `feature/login` → `myapp__feature-login`). A fork parent that was never checked out is created from the base first.
- **On switch.** The DB you leave is stopped (default) or, with `--on-switch delete`, deleted when it is a feature DB without child branches. Gone git branches are cleaned by `spindb branch prune`, which never deletes a DB whose git branch still exists: a gone DB that has a child still in use is kept and listed as `skipped`.
- **Minimal state.** The only file written is `.spindb/branch.json` at the repo root (`version: 2`, `mode`, `baseContainer`, `engine`, `stablePort`, `stagingBranch`, `productionBranch`, `forkFrom`, `onSwitch`, `resetStagingOnNewFeature`, plus `mainBranch` for older spindb). **Commit it** (it is not gitignored); teammates run `spindb branch hooks install` after cloning. Version 1 files keep working as Local Mode. Which branches exist and which is active are derived from spindb's registry, so there's nothing to drift.
- **Chain-safe hook.** `branch init` adds a managed block to `.git/hooks/post-checkout` (preserving any existing hook). The block is POSIX `sh`, so it also runs under Git Bash on Windows, and it only fires on a branch checkout — never blocking the checkout if spindb isn't installed.
- **Server engines only.** The stable-port model doesn't apply to file-based engines (SQLite/DuckDB), which have no port — `branch init` rejects them.
- **The stable port never moves.** If another process holds it, `branch sync` fails with an error instead of starting the database on a different port your app would not connect to.
