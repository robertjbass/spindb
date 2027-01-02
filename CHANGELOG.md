# Changelog

## [Unreleased]

## [0.85.2] - 2027-01-01

### Fixed

- **`spindb branch hold` could keep MariaDB commits waiting past `--max-seconds` when its database clients were frozen or starved at the same time.** The server now has the whole time limit from the start and ends the lock by itself.

## [0.85.1] - 2027-01-01

### Fixed

- **A branch or clone of a stopped PostgreSQL database that archives its WAL wrote its own WAL into the original's archive.** The copy kept `archive_mode` and `archive_command`, and its segments have the same names as the original's. Archiving is now off in every copy, as it already was in branches of a running database. To archive a copy, set its own `archive_command` with `ALTER SYSTEM`, turn `archive_mode` on, and restart it.

## [0.85.0] - 2027-01-01

### Added

- **A running MariaDB can be branched from a filesystem snapshot, without stopping it.** `spindb branch hold <source>` pauses commits while you take the snapshot, and lets them go again when you type `done`, when the caller dies, or after `--max-seconds` (10 by default, 60 at most). `spindb branch <source> <name> --data-copy <folder>` and `spindb branch reset <name> --data-copy <folder>` then build the branch from that copy of the data folder. The snapshot must be atomic (ZFS, Btrfs, LVM). A source with its binary log on is refused. Ordinary MariaDB branches still stop the source briefly.

### Fixed

- A branch or clone of a MySQL database could run a scheduled event once while it started.
- A branch or clone of a MySQL database could start with the original's settings, including its server id, when an interrupted `SET PERSIST` had left `mysqld-auto.cnf.backup` behind.
- A relative symbolic link that leaves the container's folder and comes back through the folder's own name is now refused: in the copy it still pointed at the original.
- A table that keeps its data outside the data folder was missed when its MariaDB database folder is a link, or when MySQL crashed while the table's redo record spanned two log files.
- A Redis or Valkey `replicaof` or `include` line with quotes inside the word is now recognized.

## [0.84.16] - 2027-01-01

### Fixed

- **A branch reset that failed could leave the branch without its data.** When the new copy could not be made or did not start, SpinDB kept it (or nothing) in the branch's place and could still exit with 0. Now the branch goes back to what it was, and runs again if it ran before. The command exits with an error and `errorCode` `branch_reset_failed`. If the branch cannot be put back, nothing is deleted, the error names the folder, and the code is `branch_reset_rollback_failed`. This covers every engine, with and without `--offline`. If the parent could not be started again, `--json` output now says so with `parentStopped: true`; before, this was not reported, and the parent could also come back on another port. Where the filesystem has no copy-on-write, a reset now needs free space for a second copy of the branch.

## [0.84.15] - 2027-01-01

### Fixed

- **A branch or clone of a MariaDB or MySQL database could damage a table in the original.** An InnoDB table made with `DATA DIRECTORY`, or a MySQL tablespace with a path of its own, keeps its data outside the container's folder. The copy used the original's file, and a write in one could corrupt the table in the other. SpinDB now refuses to branch, reset or clone such a database before anything is stopped, and names the file. MySQL allows such files only in folders listed in `innodb_directories`, which is empty by default. After a crash of MySQL, SpinDB can also ask you to start the database and stop it once first. If you already have such a branch, do not write to that table or drop it there.

## [0.84.14] - 2027-01-01

### Fixed

- **A branch of a database that replicates from another server connected to that server too.** On MariaDB and MySQL it had the original's identity, so the two kept disconnecting each other. A Redis or Valkey branch replaced its data with the other server's. A PostgreSQL branch made from a stopped database could take over the original's subscription. A branch, a reset branch or a clone now starts with replication off and its own server ID, and stays that way after a restart.
- **A MySQL branch ran the original's scheduled events a second time.** They are now off on a branch or clone. MariaDB events were already off.
- **A branch could change the original's files through a symbolic link.** SpinDB now refuses to branch or clone a container that has a symbolic link to something outside its own folder, or an absolute link.
- SpinDB also refuses to branch or clone what else it cannot keep apart from the original: a PostgreSQL standby (when it is not running, or with `--offline`), and a Redis or Valkey configuration that uses `include`. Every refusal comes before anything is stopped or deleted.
- To turn replication or events back on, see [docs/BRANCHING.md](docs/BRANCHING.md#replication-and-scheduled-events). A branch made with an older version is not changed: reset it, or turn replication off in it.

## [0.84.13] - 2026-12-30

### Fixed

- **A copied stored procedure or function could keep administrator rights when the target stopped answering at the wrong moment.** SpinDB creates it and then switches it to the rights of the caller. If the switch timed out, the procedure stayed as it was. SpinDB now removes it, and if that fails too, it tells you the statement to run.
- A remote source with an unusual grant could make the copy of its procedures hang.

## [0.84.12] - 2026-12-30

### Fixed

- **Copying a remote MySQL or MariaDB database lost its stored procedures, functions and scheduled events, without a word.** `restore --from-url`, `create --from`, `pull` and the menu now copy them after the tables and rows. One that the target does not accept no longer matters to the rest: SpinDB names it and the import still succeeds. If the source login may not read them, SpinDB says so. In `--json` these messages are in a new `warnings` list. Events arrive switched off, so that they do not run on two servers at once. Switch one on with `ALTER EVENT <name> ENABLE`. Copied procedures and functions run with the rights of the user who calls them (`SQL SECURITY INVOKER`). One that the target already has is kept.
- **Two imports started at the same moment could use the same temporary file, and both failed.** Each now has its own.

## [0.84.11] - 2026-12-30

### Changed

- When a DocumentDB server does not become ready, `spindb start` and `spindb branch` now say why: the port never opened, or the error of the last check, such as a refused login or a timeout.

### Fixed

- **`mongosh` telemetry could delay SpinDB by over 10 seconds.** On about 1 in 100 launches, `mongosh` sends usage data before it exits. A MongoDB, FerretDB or DocumentDB start could then take longer, and a status check could report a running server as down. SpinDB now turns this off for the commands it runs itself. Your own `mongosh` settings are not changed, and `spindb connect` still follows them.

## [0.84.10] - 2026-12-29

### Fixed

- **"Replace existing database" in the menu's restore did not replace anything.** It loaded the backup on top of the old data, so rows of a table without a primary key were stored twice and newer tables stayed. It now asks first, saves a copy, clears the database and restores, as `spindb restore` does. If the restore fails, the old data is put back. A dump that is cut off or writes to another database is refused before anything changes, and so is replacing a built-in database such as `default` in ClickHouse.
- **The menu restored a Redis RDB snapshot into a running server**, which wrote its old data over it at the next stop. It now asks you to stop the container first. For a Redis or Valkey text backup, it now asks whether to replace the old data or merge, instead of always merging. Replacing saves a copy first.
- **Copying a remote ClickHouse database could store rows twice, without an error.** `restore --from-url`, `pull` and `create --from` did this when a materialized view writes `TO` another table. With a view, a copy under another database name failed. They now use the same export as `spindb backup`. If you copied such a database, check the tables its views write to.
- **Copying a remote SurrealDB database from an `https://` or `wss://` address sent the password unencrypted.** The connection now uses TLS, on port 443 when the address has no port. If you used such an address, change that password.
- On a full disk, the first start of an older PostgreSQL database could leave an empty `postgresql.conf`. The file is now replaced in one step.
- **A port that the system refuses counted as free**, such as a port below 1024 or a range that Windows reserves, so the server then failed to start. SpinDB now picks another port, and `spindb create --port` says that the port is blocked.

## [0.84.9] - 2026-12-28

### Fixed

- **One large libSQL sort or index build could use all the memory of the machine.** The libSQL server sorts in memory only and never spills to disk. A container with `--memory-budget-mb` now fails such a query with "out of memory" and keeps serving everything else. Containers without a budget are unchanged. The limit applies at the next start.
- **Restoring a `.sql` dump into libSQL said "Backup restored successfully" when statements had failed.** It now says that the restore completed with errors and names each statement that failed, also in `--json`. If no statement worked, the restore fails. Settings and planner statistics that libSQL does not accept are still skipped, because nothing is missing without them.

## [0.84.8] - 2026-12-28

### Changed

- **`spindb pull` refuses engines where it could delete data.** SQLite and DuckDB are refused: there it deleted your local file. Redis, Valkey, QuestDB, libSQL and TigerBeetle are refused in the default mode, because they cannot hold the backup database it promised. The error names the `spindb restore` command to use instead. `--no-backup --force` still works on that second group.
- Copying a remote libSQL database refuses to send its auth token over plain `http://` to a public host, where it would not be encrypted. Use `https://` or `libsql://`. Local and private addresses work as before.
- **Restore refuses more unsafe dump files, before anything is changed.** It now notices most PostgreSQL, MySQL and MariaDB dumps that were cut off partway, and a MySQL or MariaDB `UPDATE` with a join that changes another database.

### Fixed

- **A failed `spindb pull` could lose your local data.** If loading the remote data or the post-script failed, the original was not put back, and its backup was deleted. The original is now put back. If that is not possible, the backup is kept and the error says where it is.
- **`spindb pull --as <database> --force` deleted the existing copy before contacting the remote server**, so an unreachable server lost it. The remote is now copied first, and the old copy is put back if a later step fails.
- `spindb pull --as <database>` could delete a database of that name that SpinDB did not know about. It is now refused without `--force`.
- **A failed QuestDB restore left the tables it had added** while saying that everything was put back. It now names them, also as `leftoverTables` in `--json`, so you can drop them.
- **A ClickHouse dictionary restored under another database name kept reading the original database.** It now reads the restored one. A dictionary whose source is a `QUERY` still reads the database named in the query.
- SQLite and DuckDB: if replacing a database file failed and could not be undone, the log with the most recent writes was deleted. It is now kept, and the error says where it is.
- A CockroachDB backup with a sequence that was never used could not be restored. Take a new backup.
- `spindb stop` on TigerBeetle could end another program that used its port or its old process ID. It now ends only its own server.
- **Copying a MariaDB database into MySQL failed on any table with a generated column**, with "ERROR 3105: The value specified for generated column ... is not allowed". This affected `restore --from-url`, `pull` and `create --from`. Stored and virtual columns are now recreated as generated columns and MySQL computes their values. `restore` says how many, and its `--json` output reports it as `generatedColumnsRecalculated` under `remoteSource.rewrites`. All other values are copied unchanged.
- **A MariaDB dump file could not be restored into MySQL** if it had generated columns, a trigger, or the default collation of MariaDB 11.4 or newer. `spindb restore <file>` now converts such a file while reading it, as `--from-url` already did, gzipped files included. Your file is not changed. The output says what was converted, and `--json` reports it as `rewrites`. Dumps taken from MySQL are restored exactly as before.
- Copying between MySQL and MariaDB, in either direction, no longer changes a collation name that is only text, such as a column default, a comment or a string in a trigger, also when that text spans several lines.

## [0.84.7] - 2026-12-27

### Fixed

- **Copying a MySQL 8 or newer database into MariaDB failed at login.** `restore --from-url`, `pull` and `create --from` stopped with "Plugin caching_sha2_password could not be loaded" for any MySQL user with the default login method. The login plugin was installed with MariaDB all along; it is now used.
- **MariaDB older than 11.4.5 rejected the tables of a MySQL 8 database** with "Unknown collation: 'utf8mb4_0900_ai_ci'". Collation names the target does not know are converted to MariaDB's own version of them, and the output says how many. Languages that no MariaDB version has, such as Russian or Japanese, are converted on every version. Stored rows are never changed.
- **A MySQL or MariaDB source URL with an encoded password was refused.** A password such as `p@ss`, written `p%40ss` in the URL, was sent without decoding it. The same applies to the user and database names.

## [0.84.6] - 2026-12-24

### Fixed

- **A ClickHouse table whose column default reads a dictionary could not be restored.** The backup wrote the table before the dictionary. Restored under another database name, such a table or a view kept reading the dictionary of the old one. Take a new backup, or move the `CREATE DICTIONARY` statement above the table in an old one.
- **PostgreSQL names the package to install when OpenSSL 3 is missing**, as on Arch and Fedora 45, which moved to OpenSSL 4. It used to show only a loader error. For the engines that did name a package, the one for Fedora was wrong.

## [0.84.5] - 2026-12-24

### Changed

- **CockroachDB and SurrealDB are no longer actively tested.** Both still work, and every published version stays available, but new releases are not tested against them and no new versions are planned. `spindb create`, `spindb engines` and the interactive menu show a short label. JSON output is unchanged.

### Fixed

- **Restoring a ClickHouse backup could store rows twice, without an error.** It happened with a materialized view that has a space in its name and writes `TO` another table. **If you have such a view, take a new backup, and check that table if you restored one made with 0.84.0 to 0.84.3.**
- **A ClickHouse backup could not be restored after a view was replaced** while a materialized view read from it. Views are now written after the ones they read. Take a new backup.
- **`spindb restore --into-existing` on ClickHouse deleted tables that are not in the backup.** In 0.84.3 and older, a table you added after taking the backup was lost. Tables and views added later are now kept, as documented, and a materialized view among them does not copy the restored rows again. With a SQL file that SpinDB did not write, nothing is removed first.
- `spindb restore --into-existing` on ClickHouse failed or stored rows twice if the backup held a view with a space in its name, or a dictionary.
- `spindb backup` for SQLite and DuckDB works without `-n`. The default name held the full path of the file, so the backup failed.
- Restoring a SQL dump over a libSQL database is refused at once, with what to do instead. It used to save a copy, fail, and say that data may be missing, although nothing had changed.
- Cloning a container after an interrupted restore no longer copies the unfinished restore's files.
- The check for a dump that writes to another database now also sees statements sent with psql commands such as `\g`.

## [0.84.3] - 2026-12-24

### Fixed

- **Copying a remote libSQL database with full-text search tables failed**, and SQL backups of one did not restore cleanly. Both now work, and the search results still point to the right rows. A full-text table that does not keep its text (`content=''`), or does not record which rows it holds, is refused with a clear message.
- **Copying a remote libSQL database with a vector index failed.** The index is now created in the copy.
- **Restoring a libSQL SQL backup lost every trigger**, and only a "statements failed" count showed it. The backups themselves are fine: restore them again with this version.
- **MySQL now starts on Ubuntu 24.04 and Debian 13 after `sudo apt-get install libaio1t64`.** You no longer need to create a link to the library by hand.

## [0.84.2] - 2026-12-24

### Fixed

- **`spindb restore --from-url` works for every engine that can send a copy.** It accepted only PostgreSQL, MySQL and Redis addresses.
- **InfluxDB restores moved every timestamp by your computer's time zone** and dropped everything past a millisecond. Backups made before such a restore hold the right times and restore correctly with this version; backups made after it can hold the moved ones.
- InfluxDB backups lost rows with a line break in their text, rounded very large whole numbers, and turned some decimals and texts such as `007` into whole numbers. **Take new backups of InfluxDB databases with values like these.**
- **`spindb restore --force` and `spindb databases drop` on InfluxDB left the old data in place.** They now remove it, and a restore keeps the retention period.
- **Restoring a CouchDB backup into a database with another name emptied that database and reported success.** A backup of one database now goes into the database you name; a backup of several is refused before anything changes if none has that name.
- **A copy from a remote libSQL server read the same port on your own computer.** It now reads the address you give, accepts `libsql://` and `?authToken=`, and replaces the database like a file restore does.
- libSQL SQL backups failed to restore for tables with generated columns, and left out tables such as `sqlitecache`.
- A copy from a remote InfluxDB ignored a database name in the path, and reported success when it had copied nothing.
- **Starting PostgreSQL on Windows took 30 seconds**, although the server was ready within one or two.
- **MySQL on Linux without `libaio` or `libncurses6` waited until it timed out**, or showed a loader error. It now names the missing library and the command that installs it.
- **SQL with characters such as `é` or `你` failed on Windows** for PostgreSQL, MySQL and MariaDB.
- A copy from a remote Meilisearch now says at once that Meilisearch cannot send one, and how to restore from a snapshot file.

## [0.84.1] - 2026-12-24

### Fixed

- **CouchDB backups were missing the content of attachments, without an error.** A forced restore of such a backup lost them. Backups now include it, and a backup without it is refused before anything changes. **If your CouchDB documents have attachments, take new backups.**
- A CouchDB restore now fails if the server refuses some of the documents. It used to report success.
- **QuestDB backups changed or lost some values, without an error.** Text with a line break or a `|` broke its row, text such as `007` came back as a number, and empty text came back as NULL. **If you have QuestDB backups made by SpinDB, take new ones.** A table with values in a `BINARY` column cannot be written as SQL, so its backup now fails and says so.
- `spindb restore --force` on QuestDB added the backup's rows to the ones already there. It now replaces the tables in the backup, and a failed restore puts them back. Restoring into a QuestDB container under a new database name also asks for `--force`, because every name opens the same tables.
- `spindb restore --from-url` copied only the table definitions of a QuestDB database, not its rows.
- A copy of a remote CouchDB database left out attachments and design documents.
- Creating a MariaDB container sometimes failed on macOS with `Unknown table 'mysql.tmp_...'` while another MariaDB was starting.

## [0.84.0] - 2026-12-23

### Added

- **`spindb restore --force` keeps your data if the restore fails.** It saves a copy of the database first and puts it back when the restore fails. The copy stays in the container's folder (`before-restore/<database>/`), is named in the output, and is `previousDataPath` with `--json`; a failed restore also reports `previousDataRestored`. Each restore that fully works removes the older copies of that database; a copy from a failed or partial restore is never removed. `--no-backup` skips the copy, and `--into-existing` does not make one. Redis and Valkey text restores keep the copy but do not put it back automatically.

### Changed

- **Restoring a Qdrant, Meilisearch, Weaviate or TigerBeetle backup is one step and works while the container runs.** The server loads the backup before the command returns, and a backup it rejects leaves the old data in place. The replaced data is kept as `data.before-restore` (Qdrant: `storage.before-restore`) until the next restore. These restores replace everything in the container, so they now ask for `--force` when it has data.
- A file that writes to another database (`pg_dump --create`, `mysqldump --databases`, `USE other`, `INSERT INTO other.table`) or ends inside a value, a comment or a table's rows, is refused before anything changes, for PostgreSQL, MySQL, MariaDB, ClickHouse and CockroachDB. `--into-existing` and `--from-url` skip this check.
- A file `pg_restore` cannot read at all is now an error. It was reported as completed with errors, after the database had been emptied.
- A clone or branch no longer includes the copies kept by restores.

### Fixed

- **CockroachDB backups were missing rows, without an error.** Every row of a table without a primary key was left out, and so was any row with a line break in it. A text value `NULL` came back as a real NULL. Backups now also include other schemas, enums, foreign keys, views, functions, triggers and sequence positions. **If you have CockroachDB backups made by SpinDB, take new ones.**
- ClickHouse backups of a database with views could not be restored.
- A cut-off or unreadable PostgreSQL archive is now a failed restore, not "completed with errors", and `spindb create --from` removes the new container when that happens.
- CouchDB backups now include design documents (views and validation rules).
- A CockroachDB, ClickHouse, InfluxDB or QuestDB backup now fails if part of the database cannot be read. It used to skip that part and report success.
- `spindb restore --force` with a dump for another engine deleted the database before noticing.
- `spindb restore` failed for Qdrant, Meilisearch, Weaviate and TigerBeetle, and `spindb backup` for TigerBeetle.
- Weaviate could lose restored collections when it was restarted.
- PostgreSQL restores any `.sql` file, not only one that starts with a comment, `SET`, `CREATE`, `DROP` or `BEGIN`.
- `spindb restore --json` printed a line that is not JSON when a restore failed.

## [0.83.0] - 2026-12-23

### Added

- **`spindb restore` turns an ordinary SQLite file into a libSQL database.** `spindb restore mylibsql app.db --force` works while an app has the file open, and it is checked on a private server (every table's row count, then a committed write) before it replaces anything. The old data is kept as `data.db.before-restore`.

### Fixed

- Restoring a binary backup into a libSQL container from the command line or the menu always failed, because it tried to drop the database first, which libSQL does not support.
- Copying a SQLite database no longer stalls while another process keeps writing to it.
- `spindb backup --format rdb` on Redis or Valkey could copy an old `dump.rdb` and report it as a new backup when the engine saves under another file name or folder. It now succeeds only if the save it asked for rewrote `dump.rdb`; otherwise it fails and writes nothing.
- Restoring an RDB snapshot into a Redis or Valkey container with a custom `dbfilename` reported success while the engine kept loading the other file. It is now refused before anything changes, with the steps to fix it. A config file that exists but cannot be read also stops the restore with nothing changed.

## [0.82.7] - 2026-12-23

### Fixed

- **Backing up a SQLite or DuckDB database no longer misses recent rows.** Both engines keep recent writes in a log file beside the database, and `spindb backup` in the binary format copied only the main file, without an error. A database that an app had open could lose everything since its last checkpoint. The backup is now one complete file and can be taken while the app runs. If you have binary backups of a database that was in use, take new ones.
- Restoring a SQLite or DuckDB file replaces the database in one step and removes the old database's log, which could otherwise have been applied to the restored data. A restore from a file that still has its own log beside it includes that log.
- `spindb edit --relocate` and the menu's move option work again for SQLite and DuckDB. They moved the file, then failed with "no such file or directory" and kept pointing at the old path. A move now writes a complete copy, records the new path, and deletes the original only if nothing was written to it meanwhile. Docker export from the menu uses the same complete copy.

## [0.82.6] - 2026-12-21

### Fixed

- Two `spindb` commands running at the same moment no longer lose each other's changes to `~/.spindb/config.json`. Creating a SQLite and a DuckDB database together could report success for both and forget the SQLite one (its file was kept, but `spindb list` no longer showed it). Each change is now applied to the current file under a lock and written in one step, so an interrupted write can no longer corrupt the file and reset it to defaults.
- `spindb restore <container> <file>.rdb --force` works for an existing Redis or Valkey database. It asked for the container to be stopped, then failed with "Connection refused" while trying to clear it. The snapshot now replaces the data file in one step, so a failed restore leaves the old data in place, and the replaced file is kept beside it as `dump.rdb.before-restore` (named in the output, and as `previousDataPath` with `--json`) until the next restore. An incomplete snapshot file is refused, and so is a container with `appendonly yes` or an `include` in its config, because it could ignore the snapshot on its next start. `--force` is now required whenever an RDB snapshot would replace saved data, whichever `--database` number is named, because it replaces all of them.

## [0.82.5] - 2026-12-21

### Changed

- **Quieter, smaller server logs.** These logs are never rotated, so routine lines used to pile up for as long as a database existed. Errors and warnings are still logged. Existing databases pick up each change on their next start, and a value you set yourself is kept.
  - PostgreSQL: `log_min_error_statement = panic` (a failing statement's text is no longer copied into `postgres.log`; the error line still is) and `log_checkpoints = off`. With pg_cron enabled, `cron.log_statement = off`, so job runs no longer log their command and a completion line; run history stays in `cron.job_run_details`. Set any of them in `postgresql.conf` or with `ALTER SYSTEM` to override.
  - DocumentDB: the backend sets `cron.log_statement = off`, `cron.log_run = off` and `log_checkpoints = off`. Its background index-build jobs run every 2 seconds and wrote two log lines and one `cron.job_run_details` row per run. The gateway starts with `RUST_LOG=warn` (unless `RUST_LOG` is set), so it no longer logs every client connection.
  - CouchDB: `[log] level = warning` instead of `info`, which logged every HTTP request with its document id and query string. An existing `level = info` is moved to `warning`; any other level is kept.

## [0.82.4] - 2026-12-20

### Fixed

- Creating or downloading a QuestDB database no longer fails with "QuestDB binaries are not yet available in hostdb" when the binary registry is slow or unreachable. That message now appears only when the registry's release list was read and has no QuestDB entry; otherwise the download proceeds and reports its own error.

## [0.82.3] - 2026-12-20

### Changed

- `spindb export docker` now states the licensing terms: the exported image runs SpinDB, which is free for noncommercial use, and commercial use (including self-hosting for a business) requires a commercial license. The notice appears in the command's output, at the top of the generated `Dockerfile` and in a License section of the generated `README.md`. `--json` output is unchanged.

## [0.82.2] - 2026-12-19

### Fixed

- A DocumentDB container whose gateway died while its PostgreSQL backend kept running can be started and stopped again. `spindb start` stops the leftover backend cleanly and starts both processes, instead of failing on the backend's `postmaster.pid` lock on every attempt, and `spindb stop` stops the backend instead of reporting the container as not running. A container in this state shows as running in `spindb list`, and `delete`, `clone` and `rename` refuse it until it is stopped.
- DocumentDB start and stop never signal a process that only reuses the backend's recorded PID after an unclean shutdown: on Linux the backend must be working in this container's data directory, and a `postmaster.pid` naming any other live process is removed as stale (a process whose working directory SpinDB cannot read is never treated as foreign). An empty gateway PID file, left by a start killed mid-write, no longer blocks `start` or `stop`, and the gateway PID is now written atomically.

## [0.82.1] - 2026-12-18

### Fixed

- Live Redis and Valkey branches and resets run one at a time per SpinDB home. Two started together could both pass the memory check and together exhaust the container's memory; the second now waits up to 10 minutes for the first to finish, then refuses with `branch_live_busy` without stopping the source. A lock left by a process that is gone is taken over; a lock whose process is still running never is, however long it runs.
- A live Redis or Valkey branch refuses with `branch_live_unsupported_config` when the source configuration uses `include` (quoted or escaped too), which could switch AOF back on and start the branch empty. `--offline` still branches it.
- A live Redis or Valkey branch copies linked files (configuration, credentials) as real files, so rewriting the branch's port or AOF setting can no longer change the source's files. A link to a directory, or to a file over 1 MiB, in the source container is refused with `branch_live_unsupported_config` instead of being copied.

## [0.82.0] - 2026-12-18

### Added

- `spindb branch` and `spindb branch reset` keep a running Redis or Valkey source online: SpinDB takes its own fresh BGSAVE, pins the finished RDB and builds the branch around it. The branch starts with AOF off and turns AOF back on after loading when the source uses it. Refusals (not enough memory or disk, unreadable memory on Linux, failed save or copy) never stop the source and report an `errorCode` in `--json` output (`branch_live_insufficient_memory`, `branch_live_memory_unknown`, `branch_live_insufficient_disk`, `branch_live_save_failed`, `branch_live_copy_failed`). Runtime settings changed with `CONFIG SET` but not saved with `CONFIG REWRITE` are not carried to the branch.
- `--offline` on `spindb branch` and `spindb branch reset` forces the stop, copy, restart path on every engine (PostgreSQL included) even when a live branch is possible. Without it nothing changes.
- `spindb branch --json` and `spindb branch reset --json` report `online`: `true` when a running source was copied without stopping it.

### Fixed

- Redis and Valkey branches and clones point their saved credential `DB_URL` at their own port.
- A live Redis or Valkey branch removes snapshot pins older than one hour that an earlier killed run left in the source data directory.

## [0.81.3] - 2026-12-18

### Changed

- SurrealDB now writes its server output to the container log (`spindb logs`), and a failed start says whether the server exited and shows the last lines of that log, the port and the log path. If the server exits during start, spindb reports it right away instead of waiting out the 60s readiness timeout.

### Fixed

- **Redis and Valkey: the OOM killer now picks a fork child, not the database.** On Linux, generated configs set `oom-score-adj yes` with `oom-score-adj-values 0 200 800`, and existing configs gain both lines on their next start (an operator-set value is kept). When memory runs out during a BGSAVE or AOF rewrite, the save fails instead of the server being killed.
- **Commands no longer stall without internet access.** `spindb list`, `start`, `stop` and other direct commands no longer start the background npm update check, which kept the process alive for 10 s or more when DNS was unreachable. The interactive menu still checks for updates.
- `spindb stop` (and branch/reset paths that stop a server) no longer kills client processes connected to the database port: port cleanup now targets only the listening process on macOS and Linux.
- `spindb branch` without `--port` now picks a port from the source engine's own range (for example 3306+ for MySQL) instead of PostgreSQL's 5432.
- On Linux, a stopped engine left as a zombie by a non-reaping PID 1 (for example `sleep` in a container) now counts as exited, so `spindb stop` and `spindb branch` no longer fail with "Source recovery requires attention" or "gateway PID belongs to another process".

## [0.81.2] - 2026-12-17

### Fixed

- CouchDB no longer rejects a newly saved admin while it starts. CouchDB 3.5 hashes a new admin password in the background after its HTTP API is already answering, and until then that admin's logins fail. On a slow machine, spindb's readiness check could reach it first and stop with "Name or password is incorrect" even though the password was right. spindb now waits until CouchDB has written the hash to `local.ini` before logging in, so no failed login is sent and the brute-force lockout is not touched.
- When CouchDB rejects the saved credentials during start on macOS or Linux, spindb now waits for the CouchDB process to exit (force-killing it after a grace period) instead of leaving it shutting down in the background, where it could block the next start on the same port.

## [0.81.1] - 2026-12-17

### Changed

- When CouchDB rejects the saved admin credentials while starting, the error now names the request it rejected, the HTTP status and CouchDB's reason (for example `GET /_up: 401 unauthorized (Name or password is incorrect.)`, or a 403 when the brute-force lockout tripped), so a wrong password and a lockout are told apart.

## [0.81.0] - 2026-12-17

### Added

- `spindb list --running` lists only containers running now, and `spindb list --was-running` lists the ones that were running when the machine last shut down or restarted (saved status still running, no live process; `spindb stop` clears it). Both support `--json`.
- `spindb start --was-running` starts all of those again, one at a time, each on its own port (never moved). With `--dry-run` it only lists them, and `--json` reports `started` and `failed`. spindb installs nothing that runs at login; CHEATSHEET.md has a short recipe for adding it to your own login setup.

### Fixed

- `branch sync` no longer moves a repo database to another port when the stable port is busy. It now fails with an error, so your app's connection string keeps pointing at the right database. Previously, an engine-reported port conflict could restart the database on a new port and save that port.

## [0.80.0] - 2026-12-17

### Added

- New opt-in version lines from hostdb 0.52.0, selectable by exact version or line prefix: MariaDB 13.1 (13.1.2), Redis 8.12 (8.12.2), Valkey 9.2 (9.2.2) and MySQL 26.10 (26.10.0.1, no Intel Mac build). Other aliases are unchanged unless listed below.
- New patch releases by exact version: DuckDB 2.0.1, MariaDB 10.11.20 and 11.4.14, Meilisearch 1.57.0, Redis 8.4.10 and 7.4.12.

### Changed

- SQLite `3`, the default, now resolves to 3.55.0.

### Security

- The Valkey `8`, `8.0`, `9` and `9.0` aliases now select 8.0.14 and 9.0.9, the releases with the December 2026 security fixes. Existing containers keep their pinned binary until they are recreated or repinned.

### Fixed

- Git-driven branching no longer drops data because of a setting in the committed `.spindb/branch.json`. `onSwitch: "delete"` and `resetStagingOnNewFeature` now also need this clone's own opt-in (`git config spindb.onSwitch delete`, `git config spindb.resetStagingOnNewFeature true`); `branch init` sets it for the clone that runs it. Without it, sync stops the database you leave, keeps staging and prints a notice.
- `branch sync` refuses, with an error naming both branches, when two git branches map to the same database name (`dev/test` and `dev-test`), instead of resetting or forking from the other branch's data.
- `branch prune` never deletes a database whose git branch still exists. Previously pruning a gone fork parent cascaded into its children; now that parent is kept and reported in `skipped` while a child is in use.

## [0.79.0] - 2026-12-17

### Added

- `spindb branch init` modes. Local Mode (default) keeps the base as the local staging database and primary: the staging branch and the optional `--production-branch` both use it, and every other branch forks from it. Mirror Mode (`--mode mirror --production-branch main --staging-branch dev`) maps production to the base, gives staging its own database, and forks feature branches from `--fork-from` (default: staging).
- `branch init` flags `--on-switch stop|delete`, `--reset-staging-on-new-feature` (Mirror Mode), `--no-hooks`, `--base`, and `--engine` with `--db-version`, `--port`, `--database` to create the base container in the same step. Every walkthrough answer is now a flag, and `--json` returns the full config.
- `branch sync --json` reports `createdContainers`, `resetContainers`, `stopped` and `deleted`; `branch status` shows the mode and branch roles.

### Changed

- `.spindb/branch.json` is written as version 2. Version 1 files keep working unchanged as Local Mode, and version 2 files keep a `mainBranch` field so older spindb still reads them.
- `branch init` without a base name errors with a fix hint when there is no TTY, instead of failing on a prompt.

## [0.78.13] - 2026-12-16

### Fixed

- CouchDB restarts use saved credentials when the health endpoint requires authentication. The readiness check leaves existing probe databases intact.

## [0.78.12] - 2026-12-10

### Fixed

- MariaDB start, status and stop run the `mariadb` client shipped beside the container's own server binary for the instance identity check, falling back to the globally registered client only when that file is missing. Previously a `~/.spindb/config.json` without a usable `mariadb` path made `spindb start` wait 60 seconds and fail with "MariaDB readiness could not be confirmed before timeout" while the server was healthy, and made `spindb stop` refuse. MySQL readiness, status and stop now pick the `mysql` client the same way.

## [0.78.11] - 2026-12-09

### Security

- Select Valkey 9.0.9 and 8.0.14 by exact version (hostdb 0.51.5). They carry the upstream fixes for the December 2026 Valkey security advisories. The 8, 8.0, 9 and 9.0 aliases continue to select 8.0.10 and 9.0.5, so existing instances keep their binary.

## [0.78.10] - 2026-12-04

### Fixed

- MySQL and MariaDB backups include stored procedures, functions and scheduled events. `spindb backup` (SQL and compressed formats) and the database copy and export paths built on it now pass `--routines` and `--events` to `mysqldump` and `mariadb-dump`; previously they kept tables, views and triggers but dropped routines and events. Restores apply them, including `--into-existing`. Backups taken before this release still lack them.

## [0.78.9] - 2026-12-03

### Fixed

- MariaDB start, stop and delete remove a `mysql.sock` left by a server that is no longer running (an aborted startup or a killed process) when no instance PID is alive and the socket refuses connections, as mariadbd itself does. Previously the leftover socket blocked every later start, stop and delete with an identity refusal. A live PID or a socket that accepts connections still requires a confirmed instance identity.

## [0.78.8] - 2026-12-02

### Added

- Select standalone DocumentDB 1.2.0 by exact version on Linux x64 and ARM64. The existing major 1 alias continues to select 1.0.0.

### Fixed

- Windows CockroachDB startup uses the server-written PID file and reports early exits with a startup log.

## [0.78.7] - 2026-11-28

### Security

- Select Valkey 9.0.8 by exact version on all five supported platforms. Historical 9 and 9.0 aliases retain Valkey 9.0.5.

## [0.78.6] - 2026-11-28

### Security

- Select MariaDB 11.8.10 or 12.3.4 by exact version on all five supported platforms, or Redis 7.2.17 on Linux and macOS. The MariaDB 11.8 and 12.3 aliases still select 11.8.9 and 12.3.3. Redis 7.2 stays on 7.2.15, including on Windows.

### Fixed

- Redis startup and RDB restore commands exit after the Windows server is ready. Startup diagnostics remain in the database log.

- MariaDB verifies the server's data directory and port before reporting startup or requesting shutdown. An unverified stop preserves the process and its files and reports what to check.

## [0.78.5] - 2026-11-28

### Fixed

- Redis and Valkey now load an RDB snapshot before the first server start during `create --from`, so the imported keys are available immediately and survive restart. Redis and Valkey also ignore port conflicts from previous starts when retrying on a free port.

## [0.78.4] - 2026-11-28

### Security

- MySQL 8.4.13.1 and 9.7.4.1 are available by exact version on Linux x64 and ARM64, Apple Silicon, and Windows x64. The existing 8.4 and 9.7 aliases keep resolving to 8.4.11 and 9.7.2, including on Intel Macs.

## [0.78.3] - 2026-11-24

### Security

- **MariaDB confines server-side file access to a per-container directory.** `spindb start` now passes `--secure-file-priv=<container>/secure-files` to mariadbd (created on every start, beside the data directory, never inside it). `LOAD_FILE`, `SELECT ... INTO OUTFILE/DUMPFILE` and `LOAD DATA INFILE` work only on files in that directory. Without the flag MariaDB reports `@@secure_file_priv` as NULL, which on MariaDB means no restriction (unlike MySQL, where NULL disables these statements): any account with the FILE privilege could read or write any file the server's OS user could reach. MariaDB has no value that disables them: `--secure-file-priv=NULL` makes mariadbd exit at startup (measured on 10.11.19 and 13.0.2), so a directory is the only restriction available. `LOAD DATA LOCAL INFILE`, which reads the file on the client, is unchanged. Existing containers pick the flag up on their next start; nothing is restarted. MySQL is unchanged: its builds already restrict these statements by their compiled default, and pinning a path would change that default's behavior.
- **Redis and Valkey configs pin `enable-protected-configs no`, `enable-module-command no` and `enable-debug-command no`.** These equal the defaults of Redis 7.0+ and every Valkey release, so behavior does not change: `CONFIG SET dir`/`dbfilename`, `MODULE LOAD` and `DEBUG` stay refused for every client. Writing them makes that explicit and survives a future default change. New configs carry them; an existing config gets any missing directive appended on its next start, and a directive already present keeps its value.

### Testing

- `tests/unit/redis-config.test.ts` covers appending the directives to an older config, idempotence across restarts and keeping an operator-set value.

## [0.78.2] - 2026-11-23

### Changed

- **MySQL and MariaDB `spindb start` report ready about 0.6 s sooner.** Start waited a fixed 1 s after launching the server before its first ping, then pinged every 0.5 s. It now pings at once and retries after 50 ms, doubling to at most 250 ms (`core/readiness-poll.ts`). The readiness check is unchanged (MySQL: an authenticated `SELECT 1`; MariaDB: `mysqladmin ping`), and the deadline is 60 s of wall-clock time, which covers the former budget (60 polls 0.5 s apart plus each poll's own time, 36 s or more), so a slow cold start that used to succeed still does. Locally on macOS ARM64 (MySQL 9.7.2, MariaDB 12.3.3, 8 starts each), the median `spindb start` went from 1.69 s to 1.08 s for MySQL and from 1.74 s to 1.10 s for MariaDB; the time from the server accepting TCP connections to start returning went from about 0.75 s to 0.15 s.
- **DocumentDB `spindb start` returns about 0.4 s sooner locally (one `mongosh` launch fewer).** After the authenticated readiness ping, start ran two more `mongosh` processes: one to ensure the primary database exists and one to list databases for the registry sync. DocumentDB now does both in one session (`createDatabaseAndList`): the same `_spindb_init` create-and-drop, then the same `listDatabases` with `admin`, `config` and `local` filtered out. Each part is caught on its own, so a failed create still warns "Failed to create database" as before, and a failed listing (or a failed session) makes the sync list on its own exactly as before. The synced registry is unchanged. Readiness still requires its own authenticated `ping`, which now waits for the gateway's TCP listener first and retries with the same 50-250 ms backoff inside the existing 30 s budget. Locally (DocumentDB 1.0.0, 8 starts, two rounds) the median `spindb start` went from 2.09-2.23 s to 1.66-1.75 s, and the time after the gateway accepts connections from 1.22-1.32 s to 0.87-0.90 s. Other engines keep their separate create and list steps.

### Testing

- `tests/unit/readiness-poll.test.ts` covers the immediate first check, the backoff steps, the deadline and early stop.
- `tests/unit/primary-database.test.ts` covers the one-session ensure step: a failed create, a failed listing and a failed session, and the parsing of its output.

## [0.78.1] - 2026-11-22

### Changed

- Redesigned the README: a banner, a plain summary and Quick Start at the top, with long reference sections collapsed. Corrected engine counts and the Node.js requirement, and updated the package description. No CLI behavior changes.

## [0.78.0] - 2026-11-19

### Changed

- New PostgreSQL databases default to PostgreSQL 19.0 stable on all five platforms through hostdb 0.49.0. Existing databases keep their pinned versions. Explicit older releases and prereleases remain available locally.

### Fixed

- Windows engine downloads use the system archive extractor for ZIP files.

## [0.77.9] - 2026-11-15

### Changed

- hostdb 0.48.4: the PostgreSQL 18.7.0 and 19.0.0-rc.2 Linux x64 archives now include pgvector 0.8.7 (`CREATE EXTENSION vector`, no preload). These are in-place rebuilds under the same version, so an existing local copy keeps its old contents until `spindb engines download postgresql <version> --refresh` (local stores only).

### Fixed

- Preserve failed PostgreSQL table identities in restore diagnostics without including column defaults or row values. Errors on different tables no longer collapse when they share a missing extension type.

## [0.77.8] - 2026-11-12

### Added

- PostgreSQL 18.7.0 on all five platforms and opt-in PostgreSQL 19.0.0-rc.2 on Linux and macOS x64/ARM64 through the hostdb 0.48.2 registry. PostgreSQL 19 RC2 Linux x64 includes PostGIS 3.7.0 and pg_cron. Windows RC2 is unavailable.
- The PostgreSQL `18` default remains 18.6.0; existing databases retain their exact version pins. Request `18.7.0` or `19.0.0-rc.2` explicitly to use these releases.

## [0.77.7] - 2026-11-03

### Fixed

- **DocumentDB background index builds and TTL expiry now run; restores of collections with secondary indexes no longer hang.** DocumentDB does its own background work as pg_cron jobs: TTL expiry (`delete_expired_rows`), two background index builders (`build_index_concurrently`, used by every `createIndexes` on a non-empty collection, which is what `mongorestore` does after loading data) and cursor cleanup. SpinDB wrote `cron.launch_active_jobs = off` into the DocumentDB `postgresql.conf`, so none of them ever ran: a `createIndex` on a populated collection, or a `mongorestore` of a collection with a secondary index, queued a build that never started and the client waited forever, and documents under a TTL index never expired. Turning jobs on alone is not enough, because pg_cron connects over TCP to localhost by default and the DocumentDB backend listens only on its private Unix socket. The backend now runs with `cron.launch_active_jobs = on` and `cron.use_background_workers = on`, so jobs run as background workers with no connection or authentication (`engines/documentdb/runtime-config.ts`). The setting was copied from the PostgreSQL engine, where it keeps copied or restored user schedules paused; that does not apply to DocumentDB, whose customer roles cannot use the `cron` schema, so the only jobs are DocumentDB's own. `--no-scheduled-jobs` stays PostgreSQL only. `postgresql.conf` is rewritten on every start, so existing DocumentDB databases are fixed on their next start with this version.

### Changed

- **DocumentDB reserves a worker slot for each of its jobs.** `max_worker_processes = 11`: 3 always-on workers (pg_cron launcher, DocumentDB `bg_worker_leader`, logical replication launcher), plus the 4 DocumentDB jobs that can run at once (`cron.max_running_jobs = 4`), plus 4 parallel workers (2 concurrent index builds times `max_parallel_maintenance_workers` 2). `max_parallel_workers = 4` keeps parallel queries from taking the job slots. An idle slot costs only a few KB of shared memory.

### Testing

- `tests/unit/documentdb-runtime-config.test.ts` asserts jobs are on, run as background workers, and the worker, parallel and running-job limits.
- `tests/integration/documentdb.test.ts` creates an index on a populated collection through the CLI and requires it to finish within 60s.
- End to end on macOS ARM64 with DocumentDB 1.0.0, in an isolated `SPINDB_HOME`, using `mongosh`, `mongodump` and `mongorestore`. Published 0.77.6: after inserting 20,000 documents, `createIndex({k: 1})` never returned (killed at 90s) with the build left in `documentdb_index_queue` and no row in `cron.job_run_details`; `mongorestore --drop` of that collection loaded every document and then hung on its `k_1` index for 11 minutes until killed; 100 documents under a 1 second TTL index were all still present after 150s. This branch: `createIndex` finished in 3s, `mongodump` and `mongorestore --drop` finished in 1s with 20,000 documents and both indexes, and all TTL documents were gone within 39s; every `cron.job_run_details` row succeeded. The database created by 0.77.6, stopped and started with this branch, built its stuck queued index and expired its TTL documents with no other action. `tests/integration/documentdb.test.ts` passed locally.

## [0.77.6] - 2026-11-01

### Fixed

- **FerretDB v2 and DocumentDB explain Intel Mac support instead of failing a download.** hostdb stopped building Intel Mac (darwin-x64) PostgreSQL-DocumentDB on 2026-11-01. The published 17-0.107.0 Intel archive stays downloadable, so existing setups keep working, but for a backend version with no Intel archive spindb now says FerretDB v2 is not supported on Intel Macs and points at FerretDB v1 (`--db-version 1`), instead of attempting a download that 404s (`engines/ferretdb/binary-urls.ts`). Native DocumentDB on an Intel Mac now says Intel Macs are not supported.

### Changed

- **hostdb pin 0.47.0 to 0.48.0.** hostdb 0.48.0 records postgresql-documentdb 17-0.107.0's darwin-x64 archive under `retiredPlatforms` instead of `platforms`; the archive stays downloadable, which `isDocumentDBBuiltForPlatform` honors. No database versions change; hostdb 0.47.1, 0.47.2 and 0.48.0 otherwise change only hostdb's build and release tooling.

### Testing

- `tests/unit/ferretdb-binary-urls.test.ts` covers a retired darwin-x64 archive staying downloadable, a version with no Intel archive being reported as not built with the Intel Mac message, a version-level platform list narrowing the engine list, unknown versions staying available, and the published 17-0.107.0 darwin-x64 URL still resolving.

## [0.77.5] - 2026-11-01

### Fixed

- **A binary download that stops receiving data is retried instead of hanging.** The engine binary managers waited for a stalled registry download until their 5 minute timeout (the server-style and embedded managers stopped timing the download once the response headers arrived, so a stalled body could hang forever). All four base binary managers now share `core/archive-download.ts`: an attempt that receives no bytes for 30 s is aborted and the archive is downloaded again from scratch, up to 3 attempts; a body that breaks mid-flight is retried the same way. HTTP errors (including the 404 that means the version is not published) are never retried, and the 5 minute timeout is one deadline for the whole download across every attempt. When every attempt stalls, including before the response headers arrive, the error says the download stalled. This was the cause of an intermittent `engines download mongodb 8` hang on macOS CI.

### Testing

- `tests/unit/archive-download.test.ts` serves archives from a local HTTP server: a body that stalls is retried and the fresh archive replaces the partial one, every attempt stalling gives up with a stall error, a 404 is not retried, the overall timeout is final while bytes are still arriving, a server that never sends headers ends with the stall error, and the overall timeout bounds the retries together.

## [0.77.4] - 2026-11-01

### Fixed

- **libSQL serves query results up to 50 MB.** sqld's default limit is 10 MB per response and about 32 MB across all in-flight responses, so a `SELECT` returning more than 10 MB failed with `Response is too large`. spindb now starts sqld with `--max-response-size 50MB` and `--max-total-response-size 100MB` (`engines/libsql/sqld-args.ts`). 50 MB matches the per-query result ceiling Cloudflare D1 enforces from 2026-11-04. The total is sized from measurement: sqld buffers each response, peaking at about 3.3x its size in RSS, so 100 MB in flight stays near 330 MB. The new limits apply the next time a libSQL container starts.

### Testing

- `tests/unit/libsql-sqld-args.test.ts` checks both flags are passed on every start and that the total is never below the per-response limit.
- Measured against sqld 0.24.32: a 49,997,255-byte result is served and a 52 MB one is refused; one 50 MB response peaks at about 190 MB RSS, four at about 580 MB, eight at about 1.2 GB.

## [0.77.3] - 2026-10-29

### Fixed

- Remote MySQL and MariaDB imports reassign object `DEFINER` accounts to the importing login, so views, triggers, routines, and events no longer depend on source-only accounts. The streaming rewrite preserves row bytes and `SQL SECURITY` settings, reports `remoteSource.rewrites.definersRewritten`, and leaves local backup restores unchanged.

## [0.77.2] - 2026-10-28

### Fixed

- **Redis and Valkey `stop` no longer kills a server in the middle of its snapshot.** `stop` ran `SHUTDOWN SAVE` with a 10 s client timeout, waited 2 s, sent SIGTERM and SIGKILLed 2 s later. A large dataset's foreground save takes far longer (a 1.4 GB Valkey takes about 25 s), so the kill discarded the temp RDB, the previous `dump.rdb` loaded on the next start, and with `appendonly no` every write since the last background save was lost. Both engines now share `core/kv-shutdown.ts`: the wait budget scales with the dataset (30 s plus 1 s per 10 MB of `used_memory` or `dump.rdb`), a timed-out CLI keeps waiting on the pid, and a snapshot the server is writing (`temp-<pid>.rdb`) is always waited out while it changes. A server that is neither answering nor writing a snapshot gets SIGTERM, which saves under the save rules and refuses to exit if that save fails. `stop` never sends SIGKILL to Redis or Valkey.
- **`stop` now refuses, and leaves the server running, whenever stopping could lose data.** It throws `KvStopRefusedError` (or its subclass `KvSaveFailedError`) when the save is refused (`Errors trying to SHUTDOWN`), when `SHUTDOWN SAVE` is rejected for auth or ACL reasons, when the server is still serving after the shutdown, when its snapshot has not changed for 30 s past the budget, when the process cannot be found after a timed-out shutdown or after a shutdown that never reached the server while its port is not proven free, or when it does not exit after SIGTERM. Deleting a Redis or Valkey container (`delete`, `create --force`, the `create` rollback) now refuses while its own server may still hold its port. A port is free when a TCP connect is refused on every bind address plus both loopbacks; a listener that does answer is identified by its working directory (Redis and Valkey chdir to their data dir; read from `/proc` on Linux, `lsof` on macOS), so a different server that reused the port lets the delete through, while the container's own server, or any listener that cannot be identified, is refused. The answer must be complete: every listening socket on Linux must map to a cwd, and on macOS (where `lsof` cannot see other users' processes) every address that answered must be covered by a visible listener with a resolved cwd. A server whose pid file went missing (one bound only to `::1`, say) is never orphaned with its directory deleted. `create --force` and the `create` rollback also no longer delete a container whose stop was refused, and `stop --all` reports a refused container, keeps going, and exits 1.

- A forced delete of a running Redis or Valkey container (`containerManager.delete` with `force`) now stops it first through the safe stop, then deletes; it no longer removes the directory under a live server. On Windows, which has no `/proc` or `lsof`, a listener on the port is identified by the config file in its command line (`netstat -ano` plus the process command line; spindb starts the server with the container's config file), so port reuse by another server does not block a delete there either. A listener counts as a different server only when proven: its path must resolve and differ from this container's both as written and after `realpath` (so a `.spindb` behind a directory junction or symlink still matches its own server), with case-insensitive comparison on Windows and macOS; anything unresolvable is treated as possibly its own. A Linux listener scan that cannot read `/proc/net/tcp` (or an existing `tcp6`) fails closed, and a refused stop during the `create` rollback is reported on stderr.

### Testing

- `tests/unit/kv-shutdown.test.ts` covers the budget formula, the progress-aware wait, every refusal, and the signal escalation order on a fake clock.
- Checked against real binaries with a 300,000-key dataset and `rdb-key-save-delay` making the save take about 30 s: Valkey 9.0.5 and Redis 8.4.5 stop in about 40 s and keep a write made after the last snapshot. The previous code stopped Valkey in 13 s and lost that write. With the data dir made read-only, `stop` exits 1 with the refusal and Valkey keeps serving its data.

## [0.77.1] - 2026-10-27

### Changed

- **Faster startup for cheap commands.** The CLI used to import every command module, and through them every engine (about 377 modules), on each invocation. Commands now load only when dispatched (`COMMAND_ENTRIES` in `cli/index.ts`), and `core/container-manager.ts` plus `spindb list` load just the engines they touch through the new `loadEngine()` (`engines/loader.ts`), which returns the same singleton as `getEngine()`. `spindb list --json` now loads 59 modules and `spindb --version` 21. On an Apple Silicon Mac (median of 21 runs, built CLI, Node 24) `list --json` went from 0.23 s wall / 0.31 CPU-seconds to 0.05 s / 0.06, and `--version` from 0.23 s / 0.30 to 0.03 s / 0.03. Layerbase Cloud runs `spindb list --json` in every container once a minute on a 0.5-CPU budget, where startup dominated the probe. Root help, `help <command>`, unknown commands and options still load every command in the original order, so all output, help text and errors are unchanged; `list --json` output is byte-identical.
- `containerManager.getConnectionString()` is now async (it had no callers).

### Testing

- `tests/unit/cli-lazy-load.test.ts` pins every registry entry to its command's real name and aliases, checks which commands load for a given argv, and checks that `loadEngine()` returns the `getEngine()` instance for every engine, aliases and unknown names included.

## [0.77.0] - 2026-10-23

### Changed

- TypeDB defaults to stable 3.14.1 through the exact HostDB 0.47.0 pin. Explicit older-version creation and existing exact runtime pins remain available.
- TypeDB release qualification includes native Linux ARM64 and Intel macOS alongside Linux x64, Apple Silicon and Windows.

## [0.76.0] - 2026-10-23

### Added

- Native standalone DocumentDB 1.0 on Apple Silicon running macOS 14 or newer, without Docker. Native Linux x64/ARM64 support is retained; Intel Mac and native Windows remain unavailable.
- Normal platform discovery requires the exact runtime artifact in the pinned HostDB snapshot. Native CI exercises fresh registry downloads, authenticated queries, restart, branch/reset, backup/restore, rename and exact-pin refusal on both Linux architectures and Mac ARM64.

## [0.75.1] - Unreleased

- Add owner-authorized DocumentDB administrator provisioning through `users create --database admin` and optional `--password-stdin` input.
- Prepare DocumentDB for Cloud with explicit external gateway binding, mandatory authentication, and a short private socket path that supports Cloud UUID names.
- Prepare exact-process gateway shutdown for macOS; native macOS support remains unavailable pending artifact qualification.

## [0.75.0] - 2026-10-22

- Add standalone DocumentDB 1.0 for native Linux x64 and ARM64, separate from FerretDB. Includes an authenticated MongoDB wire gateway and private PostgreSQL backend, exact runtime pins, lifecycle operations and archive backup/restore. Loopback only initially.

All notable changes to SpinDB will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.74.0] - 2026-10-21

### Added

- DuckDB 2.0.0 GA is available with `--db-version 2`, `2.0` or `2.0.0` through hostdb 0.45.0. The default stays on the 1.x line and advances to 1.5.6; all earlier exact DuckDB versions remain available.
- DuckDB integration qualification covers 1.4.3, 1.5.5, 1.5.6 and 2.0.0 with exact file pins, branch/reset/rename, SQL and binary restore, and missing-binary refusal on all five supported platforms.

### Fixed

- Renaming a managed DuckDB database updates its registered file path after moving its directory, keeping queries and backups usable. External database files retain their original paths and exact version pins.

### Testing

- Qdrant integration helpers wait for point writes to complete and use the exact
  count endpoint, avoiding a race against asynchronous writes and approximate
  collection metadata in the Windows integration job.

## [0.73.2] - 2026-10-21

### Fixed

- Newly created DuckDB databases retain their selected exact binary version
  through queries, scripts, SQL backups/restores, UI and shell launches, and branching instead of
  following the last cached DuckDB binary. A missing pinned binary reports the
  exact download command. Legacy/imported files without a saved version retain
  their existing behavior; this change does not infer or migrate their pins.
- DuckDB WAL branches refuse a missing pinned binary before copying data, with
  the exact recovery command. CI explicitly installs both preservation-drill
  patches alongside the current 1.x version.

## [0.73.1] - 2026-10-20

### Fixed

- **libSQL no longer locks up all writes after a burst of concurrent writes.** sqld (libsql-server 0.24.32) is now always started with `--checkpoint-interval-s 60` (`engines/libsql/sqld-args.ts`). With the default frame-count auto-checkpoint, a writer already queued for the write lock could wake while another connection's PASSIVE auto-checkpoint held it, return `SQLITE_BUSY` and leave a stale entry in sqld's write queue. The scheduler later handed the lock to that departed writer and never took it back, so every later write and checkpoint waited forever (spinning on CPU) while `/health` stayed 200; requests stuck that way held sqld's admission permits, so once 128 were stuck even reads got `429 Timed out while opening database connection`. Reproduced locally with a burst of 128 concurrent single-row inserts. The flag sets SQLite's auto-checkpoint to 0 and checkpoints from a timer in TRUNCATE mode, a path that removes every queued writer from the queue before it checkpoints. Takes effect on the next start of each libSQL database. Trade-offs: `data-wal` now grows by up to one minute of writes before it is truncated to zero (about 20 KB per single-row commit on an indexed table), and while a checkpoint runs, concurrent writes fail with `SQLITE_BUSY` (measured about 0.2% of writes at 128 concurrent writers; a client holding a read transaction open can make one checkpoint wait up to 5 s). Retry `SQLITE_BUSY` in clients. See `engines/libsql/README.md`, "Checkpoint Interval".

### Testing

- `tests/unit/libsql-sqld-args.test.ts`: every sqld start carries `--checkpoint-interval-s` with a positive value, plus the listen address, data path and JWT key handling.
- Local load against sqld 0.24.32 (benchmark reconstruction with 15 s client abandonment, and plain 128-writer stress): without the flag writes wedged in 4 of 10 reconstructions and in 13 of 13 stress runs (including runs with only 16 writers); with it, none wedged across 21 reconstructions and 24 stress runs, the first write after load succeeded at once, and every acknowledged insert was present.

## [0.73.0] - 2026-10-15

### Changed

- **hostdb pinned to 0.44.2.** hostdb rebuilt its Linux x64 PostgreSQL 18.6.0 and 19.0.0-beta.3 archives in place to include pg_cron 1.6.8, under the same version names and URLs with new sha256 values, and 0.44.2 carries those sha256 values in its bundled release data. A fresh download of either version on Linux x64 now reports `pg_cron: included`; a copy cached before the rebuild still lacks pg_cron until `spindb engines download postgresql <version> --refresh`. No version was added or removed.
- **PostgreSQL pg_cron now comes from the standard builds, detected by capability, not version name.** hostdb rebuilt its Linux x64 PostgreSQL 18.6.0 and 19.0.0-beta.3 in place to include pg_cron (hostdb 0.44.2, above), replacing the separate `18.6.0-cron.1` / `19.0.0-beta.3-cron.1` builds. Opting a database in (adding `pg_cron` to `shared_preload_libraries`, then restarting) now works on any version whose installed binary contains `lib/pg_cron.so` (or `.dylib`) plus the `pg_cron.control` extension file (`hasPgCron`, `engines/postgresql/cron-config.ts`). A copy of 18.6.0 or 19.0.0-beta.3 cached before the rebuild has no pg_cron: opt-in on it is refused cleanly (below) until the copy is refreshed. Databases that did not opt in are unchanged: no preload, no extension, no restart, no new files.
- **Opting in on a binary without pg_cron says how to fix it.** Start already removed only the pg_cron preload and paused jobs so the database still came up; the message used to say only "the installed binary lacks pg_cron". It now names the version and binary path and, on Linux x64, says that a copy cached before hostdb added pg_cron stays without it and to stop the database and run `spindb engines download postgresql <version> --refresh`. On other platforms it says hostdb includes pg_cron only in Linux x64 builds.
- **Self-heal keeps an opted-in database on a pg_cron binary.** When a PostgreSQL database's exact binary is missing, start heals onto an installed same-major binary. For a database opted into pg_cron (marker `.spindb-pg-cron.json`, or `pg_cron` in the preload list of `postgresql.auto.conf` / `postgresql.conf`), only binaries that contain pg_cron qualify now; without one it re-downloads the database's own pinned version and keeps the pin (falling back to the current version for that major only when the registry does not have the pinned version), so it is never moved to a newer build that may lack pg_cron. Databases that did not opt in heal exactly as before.
- **The `-cron.N` build revisions are a compatibility shim only.** They are no longer offered by the PostgreSQL version list or the interactive picker. A database created on `18.6.0-cron.1` or `19.0.0-beta.3-cron.1` with 0.72.0 keeps its pinned version, still re-downloads that exact build if its binary is missing (the archives stay on the registry), and is never moved to the standard build. No other database is ever healed onto a `-cron.N` build.

### Added

- **`spindb engines download postgresql <version> --refresh`** replaces an already downloaded PostgreSQL version with the current hostdb build. Binaries are cached by directory, so a version hostdb republishes in place (PostgreSQL 18.6.0 gaining pg_cron) was never fetched again. The cached copy is moved aside, the version is downloaded and verified, and the old copy is deleted only after that; a failed download puts it back (if even that fails, the error keeps the download failure and names where the previous copy is). Refused, naming the databases and the `spindb stop` commands, while any running database uses that version. `engines download` for PostgreSQL now also prints `pg_cron: included` or `pg_cron: not included`. `--refresh` on other engines errors and points to `engines delete` plus `download`. `--refresh` is for a local SpinDB binary store only: it renames and deletes the version's directory under any server using it, so it must never be run against a store shared by other containers or hosts (for example a read-only bind-mounted shared store); the help text, README and CHEATSHEET say so.

### Fixed

- **A transient download failure no longer moves an opted-in pg_cron database off its version.** When an opted-in database's binary was missing and re-downloading its pinned version failed for any reason (network blip, timeout, full disk, read-only bin directory), self-heal fell back to the newest version for that major, which repinned the database and, on a build without pg_cron, removed the preload, deleted the marker and paused jobs. It now falls back only when the registry does not have that version (a download 404, or a version not built for this platform), surfaced as the new `BinaryVersionNotFoundError` (`core/version-resolver.ts`) that every binary manager throws on a 404 and `assertVersionBuiltForPlatform` throws for a platform-narrowed version; the fallback notice carries the registry error. Any other failure is rethrown with the original error text and the `spindb engines download postgresql <version>` command, leaving the pin, preload and marker untouched.
- **`hasPgCron` requires only the pg_cron library and `pg_cron.control`.** It also required `pg_cron--1.0.sql` and `pg_cron--1.5--1.6.sql`; install and upgrade script names change between pg_cron releases, so a future build could have been reported as lacking pg_cron, and a missing script already fails `CREATE EXTENSION pg_cron` with PostgreSQL's own error.
- **`spindb start` now prints PostgreSQL start notices, including the pg_cron disable reason.** Since 0.72.0, PostgreSQL start reported "pg_cron disabled: ..." through its progress callback, but `startWithRetry` called `engine.start` without one, so the reason was never shown and the database silently came up without pg_cron. `startWithRetry` takes an `onNotice` callback that receives only `info`-stage progress (only PostgreSQL emits it: the pg_cron reasons and "Container version updated to match available binaries" after a self-heal), and `spindb start` prints each notice as a warning, or to stderr with `--json` so JSON output is unchanged. Other engines and their output are unaffected.

### Testing

- `tests/unit/postgresql-binary-heal.test.ts`: an opted-in pinned version that 404s still falls back to the major default and the notice carries the 404 text; a network failure, timeout, full disk or read-only bin directory is rethrown with the original text and the download command, with no second download, no repin, and the pg_cron marker and preload untouched.
- `tests/unit/postgresql-binary-refresh.test.ts`: the offered-versions filter is fed `18.6.0-cron.1` and `19.0.0-beta.3-cron.1` and hides them while keeping the plain versions (a major left empty is dropped); the earlier check never saw a cron revision in its input.
- `tests/unit/postgresql-cli-refresh-and-notices.test.ts`: `--refresh` is refused while a database runs from that version, naming it and its `spindb stop` command, and allowed when only other versions or engines run; start notices go to stderr (nothing on stdout, exit code unchanged) under `--json` and to stdout as warnings otherwise.
- `tests/unit/postgresql-cron-config.test.ts`: `hasPgCron` is true for the library plus control file and false for an install script without the control file.
- `tests/unit/start-with-retry.test.ts`: only `info`-stage progress from `engine.start` reaches `onNotice`.
- `tests/unit/postgresql-cron-config.test.ts`: `hasPgCron` requires the library and the control file and accepts the macOS suffix; the missing-pg_cron reason carries the version, path and refresh command on Linux x64 and no refresh elsewhere; opt-in detection from the marker and from the effective preload assignment (comments ignored, last `postgresql.auto.conf` assignment wins over `postgresql.conf`).
- `tests/unit/postgresql-binary-heal.test.ts`: an opted-in plain container heals onto a pg_cron-capable binary past a newer one without it, re-downloads its own pinned version (config untouched) instead of healing onto a binary without pg_cron, falls back to the major default only when that download fails, and a container that did not opt in heals as before. The existing `-cron.N` pinning tests are unchanged and pass.
- `tests/unit/postgresql-binary-refresh.test.ts`: refresh replaces the cached copy and leaves nothing behind, restores the cached copy when the download fails, and downloads a version not yet cached; the offered PostgreSQL versions contain no `-cron.N` revision.
- End to end on Linux x64 (Docker `linux/amd64` Ubuntu 22.04, SpinDB CLI from this branch, published spindb 0.72.0 for the legacy setup). Legacy: 0.72.0 created `18.6.0-cron.1`, opted in and scheduled a 1-second job; the new code started it on its pinned `-cron.1` binary with `pg_cron` preloaded and the job inserting rows, and after deleting only that binary directory it re-downloaded `18.6.0-cron.1` (container version unchanged, postmaster from the `-cron.1` path, job still running). Published 18.6.0 (no pg_cron): `engines download` printed `pg_cron: not included`; a database that never opted in had an empty preload, no extension, no marker and no cron settings; opting in and restarting printed the new reason with the `--refresh` command, the database started, the preload was removed and `cron.launch_active_jobs = 'off'` persisted. `--refresh` was refused naming both running databases, then with them stopped replaced the directory (new inode) and printed `pg_cron: not included`; `--refresh` for redis was rejected. Rebuilt 18.6.0 (stand-in: the `18.6.0-cron.1` build, which is the rebuild's exact content, copied to the `postgresql-18.6.0-linux-x64` directory): `pg_cron: included`; re-adding the preload and restarting configured workers and the marker, `CREATE EXTENSION pg_cron` worked, a 1-second job recorded succeeded runs and kept running after stop/start; the database that never opted in, started on the same binary, still had no preload, extension, marker, cron settings or pg_cron workers. The offered 18.x list is `18.6.0, 18.4.0, 18.1.0`.

## [0.72.0] - 2026-10-14

- Verify URL-safe immutable PostgreSQL -cron.N artifact revisions against the upstream version without changing cache identity. Pause scheduling and report recovery instructions if worker capacity is below two or pg_cron files are missing.

### Added

- PostgreSQL pg_cron is explicitly opt-in through its preload configuration. Normal starts leave the preload list unchanged. Enabled clusters use at most two job workers; falling back to an artifact missing pg_cron removes only that preload and pauses jobs without deleting catalog data.
- `spindb start --no-scheduled-jobs` suppresses PostgreSQL jobs for that server process. Ordinary subsequent starts retain the persisted scheduling policy.
- PostgreSQL copies keep schedule definitions paused. Restores pause active cron scheduling by configuration reload before replacement and leave it paused for deliberate review and reactivation.

### Fixed

- **A PostgreSQL container pinned to a pg_cron build revision is never self-healed onto a plain binary, and the reverse.** When a container's exact binaries were missing, start resolved onto any installed same-major binary and repinned the container (or downloaded the plain version for that major), so an `18.6.0-cron.1` database that preloads pg_cron could be moved to plain `18.6.0`. A `-cron.N` version now downloads its own pinned revision and keeps its configured version, and the pre-start compatibility check accepts only that exact revision. A plain container is no longer healed onto an installed `-cron.N` binary. Client tool lookups (`psql`, `pg_dump`, `pg_restore`) and other engines are unchanged.
- PostgreSQL binary verification now reads the full version from a `-cron.N` binary directory (`postgresql-18.6.0-cron.1-linux-x64` yields `18.6.0-cron.1`, not `18.6.0`).
- **A PostgreSQL restore with pg_cron scheduling active no longer restarts the server.** Restore preparation (every `spindb restore` path, including `--into-existing`, which deliberately keeps live connections) used to stop and restart the whole server to pause jobs, disconnecting every client, including sessions on other databases. It now runs `ALTER SYSTEM SET cron.launch_active_jobs = off` and `pg_reload_conf()` (pg_cron 1.6.8 defines the setting as `PGC_SIGHUP`), waits until new sessions report `off`, then terminates any `pg_cron` job worker still running and requires two consecutive polls with none before the restore begins. If the pause is not in effect within 10s the restore does not begin; the saved `off` keeps jobs paused once it applies. Scheduling stays paused after the restore, as before.
- **PostgreSQL prerelease binaries must match their exact prerelease.** Binary verification accepted any binary with the same major.minor, and `19.0.0-beta.3` and a GA `19.0` binary both yield `19.0`. That fallback now applies only when neither side is a prerelease, so `19.0.0-beta.3` and `19.0.0-beta.3-cron.1` verify only against a binary reporting `19beta3`. GA versions, including `18.6.0-cron.1` against a binary reporting `18.6`, verify as before. The fallback predates 0.72.0.
- **The per-start pg_cron preload probe can no longer fail `spindb start`.** Every PostgreSQL start runs `postgres -D <data> -C shared_preload_libraries` to see whether pg_cron is opted in. A failure or its 10s timeout used to fail the start, including for databases that never opted in. It is now logged at debug level and the start continues; the pg_cron marker and `postgresql.auto.conf` are left exactly as they were, so an opted-in database is never disabled by a failed probe.
- **Versions hostdb does not build for this platform are hidden and fail early.** A hostdb version entry can narrow its own `platforms` (the `-cron.1` PostgreSQL build revisions are Linux x64 only; PostgreSQL 19 betas have no Windows build). The interactive `spindb create` version picker now hides those versions on other platforms, and drops a major line with nothing left, instead of offering a choice that can only 404. Building a download URL for such a version (`getBinaryUrl`, `spindb engines download`, `create --db-version`) now throws `<engine> <version> is not built for <platform> (built for: ...)` with how to pick another version. Versions without a version-level list, versions unknown to the bundled hostdb data, and retired platforms whose artifact still exists are unaffected (`core/version-platforms.ts`).
- README names the URL-safe artifact revisions `18.6.0-cron.1` and `19.0.0-beta.3-cron.1`.

### Changed

- **hostdb pinned to 0.44.0.** Its bundled release data adds the Linux x64 only PostgreSQL build revisions `18.6.0-cron.1` and `19.0.0-beta.3-cron.1` (PostgreSQL 18.6.0 and 19.0.0-beta.3 with pg_cron 1.6.8), so `spindb create --db-version 18.6.0-cron.1` and `--db-version 19.0.0-beta.3-cron.1` resolve on Linux x64 and fail early with the platform message elsewhere. `18`, `18.6` and `18.6.0` still resolve to plain 18.6.0.

### Testing

- `tests/unit/postgresql-cron-restore.test.ts` covers the reload pause: no statements beyond the probe when scheduling is off or pg_cron is absent, no stop or start when it is on, `ALTER SYSTEM` then `pg_reload_conf()`, in-flight workers ended only after the pause is confirmed, and refusal to begin when the pause never applies or workers keep running. `tests/integration/postgresql-cron-cli.test.ts` adds an `--into-existing` restore with a session held open on another database.
- `tests/unit/postgresql-binary-heal.test.ts` covers a cron-pinned container with only a plain same-major binary installed (downloads the pinned revision, config unchanged, not startable from the plain binary), a plain container with only a cron revision installed (not healed onto it), a plain container still healing onto a plain same-major binary past a newer cron revision, and version extraction from plain, prerelease, cron and prerelease cron binary paths. End to end on Linux x64 (Docker `linux/amd64` Ubuntu 22.04): with plain `18.6.0` and an opted-in `18.6.0-cron.1` database running a scheduled job, deleting only the `18.6.0-cron.1` binary directory and starting re-downloaded `18.6.0-cron.1`, kept the configured version, started the postmaster from the cron binary with `pg_cron` preloaded, and the job kept running.
- `tests/unit/binary-manager.test.ts` rejects `19beta1`, `19beta2`, `19rc1` and a GA `19.0` binary for `19.0.0-beta.3-cron.1`, and still accepts `18.6` for `18.6.0` and `18.6.0-cron.1`.
- `tests/unit/postgresql-cron-config.test.ts` covers a failing preload probe: start configuration returns without throwing and leaves the marker and `postgresql.auto.conf` untouched.
- `tests/unit/version-platforms.test.ts` covers version-level platform filtering for the picker map, the early download-URL error, retired platforms, unknown versions, and (when the bundled hostdb data includes them) the Linux-only `-cron.1` revisions. With hostdb 0.44.0 bundled, the `-cron.1` case now runs instead of skipping.
- End to end on Linux x64 (Docker `linux/amd64` Ubuntu 22.04, SpinDB CLI from source): for each of `18.6.0-cron.1` and `19.0.0-beta.3-cron.1`, SpinDB downloaded the registry artifact (sha256 matched the hostdb manifest), the database was opted in by adding `pg_cron` to `shared_preload_libraries`, `CREATE EXTENSION pg_cron` succeeded, a `* * * * *` job recorded succeeded runs in `cron.job_run_details` and inserted rows, and the job kept running after stop/start. A plain `18.6.0` database that did not opt in started with no `pg_cron` preload, no extension, no marker and no cron settings in `postgresql.auto.conf`.

## [0.71.3] - 2026-10-08

### Fixed

- Running PostgreSQL sources are branched with a native streamed-WAL backup instead of stop/copy/restart. This prevents a logical replication sender waiting for its final acknowledgement from taking the source offline during branch creation or reset. There is no fallback that stops the source after an online backup failure.
- Online reset finishes its replacement before stopping the existing child. The parent stays running; the previous child data is retained if starting the replacement fails.
- Online copies use full backup space, reject external tablespaces/configuration and unsafe archive entries, and disable inherited replication subscriptions, archive commands, and preload background workers. Copied credentials target the child's port. A preflight requires room for three source copies plus 256 MiB; ordinary filesystem copies remain available for stopped sources.

- Branch creation and reset now report source-recovery failures explicitly after a stop error. If the original server exits within a bounded recovery window, it is restarted on its existing port and the copy still fails. A live process, replacement process, invalid PID or unreadable PID file prevents automatic restart. Reset also restores an untouched branch when stopping its parent fails. No force-stop escalation is performed.

### Testing

- Focused tests cover source continuity, independent writes, logical slot isolation, permission failure, external-path refusal, reset, and archive validation. A disposable PostgreSQL 18.6 reproduction also verifies online branching while a logical receiver withholds flush acknowledgement.


## [0.71.2] - 2026-10-08

### Fixed

- **`spindb start` offers to download missing binaries for every engine, not only PostgreSQL.** A container pinned to a version whose binaries are not on disk (a MariaDB container pinned to 10.11.16 with only 10.11.15 installed, a restored container whose `~/.spindb/bin` was never repopulated) used to die inside `engine.start()` with `<Engine> server binary not found`, while PostgreSQL alone got a download offer in `cli/commands/start.ts`. That PostgreSQL-only block is replaced by one check for all server engines (`core/start-binaries.ts`, `ensureStartBinaries`), run before `engine.start()` by both `spindb start` and the interactive menu's Start action. On a TTY it asks `<Engine> <version> is not installed. Download now?` (default yes); on no it prints `spindb engines download <engine> <version>` and exits without starting. With `--json`, `--force`, or stdin that is not a TTY (Layerbase Desktop, the layerbase TUI, Docker entrypoints) it downloads without a prompt instead of throwing `Cannot prompt in non-interactive mode`. The download is always the EXACT pinned version: 10.11.15 is never substituted for 10.11.16. A failed download reports `<Engine> <version> not available: <reason>` plus the manual command, the same wording `spindb create` uses, so callers that parse one parse both. File-based engines (SQLite, DuckDB) are untouched, and the throw inside `engine.start()` remains as a backstop.
- **`BaseEngine.hasStartableBinaries(version)`** is the hook the check asks. Its default is the exact-version `isBinaryInstalled()`. PostgreSQL overrides it with its existing same-major `hasCompatibleBinaries()` because its `start()` self-heals onto same-major binaries and repins the container, so PostgreSQL's start behavior is unchanged for Layerbase Cloud's shared binary store.

### Testing

- `tests/unit/start-binaries.test.ts` covers the skip rules (file-based engines, `unknown`/missing version), installed vs missing, exact-version check and download, prompt wording and the declined path, non-interactive download, the failure message shape, a throwing check falling back to `engine.start()`, and the default hook vs the PostgreSQL override.

## [0.71.1] - 2026-09-27

### Fixed

- **A failed PostgreSQL start now says why.** When `pg_ctl start` failed, the error carried only pg_ctl's own stderr (`pg_ctl: could not start server` / `Examine the log output.`), while the actual reason sat in the server log passed via `-l`, so callers such as Layerbase Cloud could only show a generic failure. Start now records the log size before spawning, and on failure reads the log written since then (bounded to the last 64KB) and appends the most recent `FATAL:` or `PANIC:` entry plus its `DETAIL:` / `HINT:` / `CONTEXT:` lines, for example `pg_ctl start failed with code 1: pg_ctl: could not start server\nExamine the log output.\nPostgreSQL log: FATAL:  could not access file "auto_explain,pg_stat_statements": No such file or directory`. If this attempt wrote no FATAL line it falls back to the last one in the tail. Applies to the Unix path and both Windows failure paths (pg_ctl error and the readiness timeout). The log read is best-effort and never throws; with no log file or no FATAL line the message is unchanged.

### Testing

- `tests/unit/postgres-start-log.test.ts` covers FATAL/PANIC extraction with continuation lines, the offset (stale entries ignored), the fallback, the bounded tail, a missing log file, and a fake `pg_ctl` end to end.

## [0.71.0] - 2026-09-23

### Added

- **`spindb start` reports what it found for the primary database, and no longer recreates a dropped one silently.** Start has always run `CREATE DATABASE IF NOT EXISTS` for the container's primary database, so a primary dropped inside the server came back empty on the next start with nothing said, and every backup after that succeeded on an empty shell (a Layerbase Cloud MariaDB customer, 2026-09-23). Start now probes first on the engines where a database exists even when it holds no data (PostgreSQL, MySQL, MariaDB, CockroachDB, ClickHouse) and adds `primaryDatabase: { name, state }` to the `--json` success object, with `state` one of `present`, `created`, `recreated`, `missing`, or `unknown`. **Default behavior is unchanged**: a missing primary is still created, now reported as `recreated` with a warning line in human output. `created` is the first start of a container made with `create --no-start` (the database never existed, so creating it is not a recreation). Every other engine keeps the old behavior exactly and reports `unknown`.
- **`--no-recreate-database` on `spindb start`.** Leaves a missing primary database missing (state `missing`) instead of creating an empty one; the start itself still succeeds. On a durable engine whose listing failed it also skips the create, since that create could be the recreation the caller asked to avoid. It never blocks the first start of a `--no-start` container, and it has no effect on engines that cannot detect a missing database.
- **`spindb backup` refuses a database the server proves absent with a structured error.** `spindb backup -d <name>` on those same engines now checks the listing before dumping and exits non-zero with `{ "error", "code": "database_not_found", "database", "availableDatabases" }` (system databases excluded), instead of passing through the dump tool's raw error (MariaDB's was `Unknown database ... (1049)`). A listing that fails or cannot speak for the name proceeds exactly as before.
- **`durableDatabaseExistence` capability and `engine.databaseExists()`.** The per-engine capability in `core/database-capabilities.ts` says whether a successful listing that omits a database proves it is gone (false for MongoDB and FerretDB, which list a database only once it has data, and for every non-SQL engine). `databaseExists(container, name)` on the base engine is built on `listDatabases`, never throws, and returns `'unknown'` rather than `false` whenever the answer is not proof: the capability is off, the listing failed or was malformed, the name is a system database the listing filters out, or it matches only case-insensitively. An empty database counts as present, including a primary literally named `test`.
- **The presence probe is time-bounded.** The listing behind `databaseExists()` (and so behind every `spindb start` and every backup on those engines) is raced against `DATABASE_PRESENCE_TIMEOUT_MS` (10 seconds). A listing that has not answered by then yields `'unknown'`, never `false`, so start and backup behave exactly as before instead of stalling a start or wake on a hung client. The timer is always cleared once the race settles (it is deliberately not unref'd, since that lets the event loop drain while a never-settling listing is awaited), and a listing that settles after the deadline (resolve or reject) is ignored.
- **A timed-out probe kills its client process.** A listing client left running with piped stdio keeps Node alive, and the CLI exits naturally on success, so a hung `psql` / `mariadb` / `mysql` / `cockroach sql` / `clickhouse client` would have kept `spindb start` from ever returning even after the probe gave up. `listDatabases` takes an optional `{ signal }`, honored only by those five engines (passed to `spawn`, which kills the child, and the listing rejects); the probe aborts it on timeout and still reports `'unknown'`. Every other engine and every existing caller is unchanged.
- **`containerManager.syncDatabasesWithStatus()`** returns the synced registry list plus `primaryMissing`, true when a durable engine listed successfully without the primary. The registry list itself is unchanged (the primary stays first, which backup and the menus rely on), and `syncDatabases()` still returns just the list, so every existing caller behaves identically.

### Fixed

- **A missing `mariadb-dump` now gets the missing-tool treatment in `spindb backup`.** MariaDB's error (`mariadb-dump or mysqldump not found`) only matched the generic `mysqldump` pattern, so the hint named the wrong tool, and the install hint named PostgreSQL for every engine. The hint now names `mariadb-dump` and the container's own engine.

### Testing

- `tests/unit/primary-database.test.ts` covers the capability for every engine, the presence rules (empty primary and a primary named `test` present, a failed or malformed listing `unknown`, a non-durable engine never listed so a synthetic fallback cannot prove absence, filtered system names and case-only matches `unknown`), every start state including the flag and the first start, the sync `primaryMissing` flag, and the backup refusal.
- The MariaDB and PostgreSQL integration suites gain a dropped-primary scenario with real binaries, driven through the CLI the way Layerbase Cloud drives it: `create --no-start`, then `start --json` reports `created`, a restart reports `present` for the empty primary, `DROP DATABASE` then `start --json` reports `recreated`, another drop then `start --no-recreate-database --json` reports `missing`, `backup -d <dropped>` returns `database_not_found` listing the sibling database, and a backup of the sibling still succeeds.

## [0.70.4] - 2026-09-21

### Fixed

- **A remote MySQL or MariaDB dump is now compressed on the wire.** `spindb restore --from-url` / `pull` / `create --from` ran `mysqldump` and `mariadb-dump` with no protocol compression, so every byte of a dump crossed the network uncompressed. That is what it costs: a customer's MariaDB 10.11 source in Europe pulled to a US box at about 250 KB/s hit its supervisor's 30-minute deadline with 450 MB written and nothing to show for it (2026-09-21). `mysqldump` now runs with `--compression-algorithms=zlib` (the non-deprecated form; `-C, --compress` has warned on stderr since MySQL 8.0.18, and every mysqldump spindb ships is 8.0.40 or newer), and a source the greeting identifies as MariaDB is dumped with `mariadb-dump --compress`. Measured against a local MariaDB 11.8.9 source, a 23,432,254-byte dump moved 341,890 bytes across the connection instead of 23,453,950, a 68x reduction, with a byte-identical dump file. Compression is negotiated during the handshake, so a server without the capability is dumped uncompressed exactly as before. It applies only to the connection-string path: a local `spindb backup` would spend the CPU for nothing, so those arguments are untouched.
- **`mariadb-dump --compress` is deliberately NOT used against a non-MariaDB source.** Measured against a MySQL 8.4 source whose `caching_sha2_password` plugin this client cannot load, `--compress` turns a one-second, fully explained `Plugin caching_sha2_password could not be loaded` failure into a process that never returns, which on a deadline is far worse than a slow dump. The MariaDB engine therefore probes the source's greeting (`core/server-handshake.ts`, the same probe MySQL already used) and compresses only a MariaDB server; a source that cannot be probed reports `unknown` and stays uncompressed, so a probe failure can never stop a dump. `mysqldump --compression-algorithms=zlib` needs no such guard: it was verified against both a MySQL and a MariaDB source.
- **An interrupted `--from-url` restore no longer orphans its partial temp dump.** The temp dump (`$TMPDIR/spindb-dump-<timestamp>.dump`, and `spindb-remote-<timestamp>.dump` for `pull`) was removed in a `finally` block, which a signal skips entirely: the 450 MB partial dump from the incident above was still sitting in the customer's container after the supervisor killed the restore. The path is now registered with `core/temp-dump-cleanup.ts`, which removes it on `SIGTERM`, `SIGINT`, and `SIGHUP`, kills the dump client instead of orphaning it, and exits with the conventional signal code (143 / 130 / 129). The registry is engine-agnostic: every path that writes one of those temp dumps registers it, so this is not a MySQL-family fix. The normal success and failure paths still clean up as before and release the registration.

### Testing

- `tests/unit/temp-dump-cleanup.test.ts` covers the registration and release contract, and spawns a real child that registers a temp dump plus a slow fake dump client, SIGTERMs it, then asserts the file is gone, the client is dead, and the exit code is 143. That case is skipped on Windows, which has no catchable SIGTERM (a `kill` there ends the process before any handler runs), so on Windows only Ctrl-C triggers the cleanup.
- The MySQL and MariaDB remote-dump argument tests pin the compression flags, including that `mariadb-dump` compression stays opt-in per source flavor and that the deprecated `--compress` form is never passed to `mysqldump`. A new version-floor test fails if spindb ever ships a mysqldump older than the 8.0.18 that introduced `--compression-algorithms`.

## [0.70.3] - 2026-09-18

### Added

- **`--strict-port` on `spindb start` and `spindb create`.** When a start hits "port in use", spindb retries on a new port from the engine's default range and PERSISTS that port into `container.json`. That is the right call on a desktop, and wrong for any caller that owns port allocation: a managed host publishes one fixed port per database, so the reassigned port is unreachable, and because it is persisted every later start binds it again and the caller's own start then answers "already running" forever. It happened to six Layerbase Cloud databases during a container-recreate race (2026-09-18). With `--strict-port` a port conflict fails the start and `container.json` is never touched. Default behavior is unchanged. Mechanism: `strictPort` in `core/start-with-retry.ts`.

## [0.70.2] - 2026-09-18

### Fixed

- **MariaDB refuses to start a server from a different release line than its data directory.** `start()` picked the server binary from `container.json`'s `version` alone, so a container.json edited, restored, or hand-repaired onto another line pointed mariadbd at a data directory it would upgrade IN PLACE on first boot - irreversible, because MariaDB has no cross-major downgrade. Both MariaDB and MySQL record the last server version that opened a data directory in a one-line file at its root (`data/mariadb_upgrade_info` on MariaDB 11+, `data/mysql_upgrade_info` on MariaDB 10.x and MySQL 5.7 and older), so start now reads it and refuses when the two name different major.minor lines, naming the pinned version, the recorded version, the data directory, the file the claim came from, and the fix (put the version back on the recorded line, or restore a backup into a new container on the other line - spindb cannot move a data directory across lines). A newer PATCH on the same line is still fine (11.8.8 data under an 11.8.9 server), a data directory with no such file starts exactly as before (which is every MySQL 8+ container: 8.0 moved that state into the data dictionary and writes no file), and a legacy container.json pinned to a bare major compares majors only, so an unknowable minor cannot produce a false refusal. Same check on both engines: `core/mysql-family-datadir-version.ts`.

### Changed

- **`Docker Linux ARM64` is now part of the `CI Success` gate.** The native arm64 job (0.70.1) has passed on consecutive runs across the full 20-engine set, so it is in the `ci-success` needs list and a red arm64 leg fails the PR instead of only reporting. CLAUDE.md's hostdb-bump checklist and TESTING_STRATEGY.md say so; reading the job by name on a hostdb bump is still worthwhile, since that is when arm64 binaries change.

### Testing

- **The integration suites no longer leak containers.** The MariaDB and MySQL memory-budget tests each left a `<engine>-memory-budget_<hex>` container behind on every run, and the CLI git-branching e2e left a `gitbase_<hex>` one, because none of those names match the prefix pattern `cleanupTestContainers()` reaps - 18 of them had piled up on one dev machine. Each suite now tracks every container it creates through a `createContainerLeakGuard()` helper, force-deletes them in `after()` (which runs even when a test threw), and then FAILS the suite if any survived, so a future leak is a red suite rather than silent disk growth. The shared cleanup pattern also recognizes those three prefixes now, which reaps leftovers from earlier runs.

## [0.70.1] - 2026-09-18

### Changed

- **CI: the linux-arm64 smoke job now runs on a native arm64 runner instead of QEMU, on every PR and the nightly cron.** `Docker Linux ARM64` moved from `docker/setup-qemu-action` + `--platform linux/arm64` on an x64 runner to GitHub's hosted `ubuntu-24.04-arm` runner, which is free for public repositories. The QEMU version had failed **every dispatch since it was enabled**: TigerBeetle requires io_uring and QEMU user-mode emulation does not implement io_uring at all (`error(io): io_uring is not available ... SystemOutdated`), so 16 of 17 engines passed and the job was permanently red - unable to show a real regression, and the hostdb 0.43.0 bump shipped against it. First run on the native runner (PR #340): all 20 engines passed, TigerBeetle included, in under five minutes. On real hardware the engine matrix is identical to the x64 Docker leg: TigerBeetle is included, the SurrealDB and ClickHouse emulation skips are gone, and the 5x-inflated `START_TIMEOUT`/`STARTUP_TIMEOUT` overrides are gone. The tests still run inside the Ubuntu 22.04 E2E image (that image is the minimal-Linux test environment, pinned to 22.04 for hostdb's ICU 70 PostgreSQL binaries), and still with `--security-opt seccomp=unconfined`, which is what Docker's default seccomp profile needs for io_uring regardless of architecture. Because it has no green history yet it is still outside the `CI Success` gate, so it reports on every PR without being able to block a release; the hostdb-bump checklist in CLAUDE.md now says to read it by name rather than to dispatch CI by hand.

## [0.70.0] - 2026-09-17

### Added

- **MariaDB 12.3 (LTS) and 13.0 (GA rolling) support** via the hostdb `0.43.0` pin, on all 5 platforms (linux-x64, linux-arm64, darwin-x64, darwin-arm64, win32-x64). `spindb create -e mariadb --db-version 12.3` resolves to `12.3.3` and `--db-version 13.0` to `13.0.2`, and both lines appear in the interactive version picker (13.0 as the newest line).
- **MariaDB 10.11.19, 11.4.13, and 11.8.9 patch refresh** from the same pin, all 5 platforms. The `10.11`, `11.4`, and `11.8` lines now resolve to those patches (were 10.11.16, 11.4.10, and 11.8.8). Every earlier patch stays resolvable, and existing containers keep the full version pinned in their `container.json`, so nothing already created moves.
- Note: MariaDB's `defaultVersion` deliberately stays `11.8`. 11.8 is the current long-term line spindb recommends, so a bare `spindb create -e mariadb` and the picker's preselection still land there even though 13.0 is newer.
- Note: the hostdb MariaDB archives deliberately do NOT ship the DuckDB or VIDEX storage engine plugins on any platform. Neither is loadable in a spindb MariaDB container, and `SHOW ENGINES` / `SHOW PLUGINS` lists neither.

### Changed

- **Pin `hostdb` to `0.43.0`** (was 0.42.0).
- **The interactive version picker now preselects the engine's configured default version line** rather than always landing on the newest one. The list is still newest-first and the newest line keeps its `latest` label, but the cursor starts on `getEngineDefaults(engine).defaultVersion` - MySQL 8.4 (LTS) rather than 9.x, MongoDB 8.0, MariaDB 11.8 - and that entry carries a `default` label whenever it is not also the newest. A line that exists only as a prerelease is never preselected, and an engine whose configured default is missing from the offered list falls back to the previous newest-line behavior.

## [0.69.6] - 2026-09-17

### Added

- **`SPINDB_BRAND` sets the interactive menu's title.** A wrapper CLI that hands the terminal to spindb (the `layerbase` CLI does) can set `SPINDB_BRAND=Layerbase` in the child environment and the main menu header reads "Layerbase - Local Database Manager" instead of "SpinDB - Local Database Manager". It is display only and scoped to that one title: command names, hints, paths, and `--json` output are unchanged, and with the variable unset or blank nothing changes at all.

## [0.69.5] - 2026-09-17

### Fixed

- **Migrating from a PostgreSQL prerelease server failed before it started.** `spindb migrate` against a PostgreSQL 19 beta source died with `Failed to detect remote database version: Cannot parse version from: pg_dump (PostgreSQL) 19beta3`. The tool-version parser only recognized `X.Y`, and a prerelease binary reports `19beta3` with no minor; the remote `server_version` parser and the dump-header parser had the same gap. All three now share one version pattern that accepts `X.Y`, `X.Y.Z`, and `X<alpha|beta|rc>N`, reporting a prerelease as major `X` with minor and patch 0 and the tag in a new optional `prerelease` field. A bare number with neither a dot nor a tag is still rejected, so a stray digit elsewhere in the line cannot pass for the version.

## [0.69.4] - 2026-09-16

### Fixed

- **`spindb users create` on a CouchDB container failed with a 500 on Linux, and nothing was logged.** CouchDB runs `validate_doc_update` and map functions in an external JavaScript query server, and the `_users` database ships a `_design/_auth` that has one, so a query server that cannot start turns every write to `_users` into an `internal_server_error`. spindb pointed `COUCHDB_QUERY_SERVER_JAVASCRIPT` at the bare `<binDir>/bin/couchjs` binary, which is a value CouchDB's own launcher never uses: its default is the binary PLUS a script (`./bin/couchjs ./share/server/main.js`), and the bare binary just prints usage and exits. On top of that the Linux tarballs' `bin/couchjs` is linked against a `libmozjs-78.so.0` that is not shipped with them, and the macOS 3.5.2 artifact has no `bin/couchjs` at all. CouchDB 3.5 bundles a self-contained QuickJS query server instead, at `<binDir>/lib/couch_quickjs-<version>/priv/couchjs_mainjs`, with no mozjs dependency, and spindb now points at that (plus `couchjs_coffee` for the CoffeeScript slot). It is found by globbing the `lib` directory rather than by interpolating the container's version, so a build whose bundled `couch_quickjs` version differs from the CouchDB version cannot silently break it. An install with no QuickJS build sets neither variable and inherits the launcher's own default, which resolves correctly because the launcher changes into the install root first; the bare-binary value is never produced again.
- **CouchDB threw away its own log.** The generated `local.ini` set `[log] file` but never `writer = file`, and CouchDB's default writer is stderr - which spindb redirects to `/dev/null` when it spawns the server. Every line, including the reason a request failed, was lost, which is why the 500 above left no trace anywhere. New containers declare `writer = file`, and an existing container's config gains it on its next start (a `writer` line that is already there is a deliberate choice and is left alone).
- **A CouchDB install carrying more than one bundled QuickJS build could pick the older one.** The `lib/couch_quickjs-*` directories were ordered as strings, and a string sort puts `couch_quickjs-3.10.0` BELOW `couch_quickjs-3.9.0`, so the first double-digit minor would have quietly downgraded the query server. The version components are now compared as numbers, highest wins, and a component that is not a plain integer (a prerelease suffix, anything unparsable) sorts last so it never outranks a real release.
- **A `restore --from-url` Redis copy that a MISCONF stopped now points at persistence instead of memory.** `MISCONF` and `OOM` both refuse the write and leave the same half-copied keyspace, so they were restated with the same sentence - which told the operator to raise `maxmemory` when the actual cause is that the target's RDB/AOF background save is failing. A MISCONF now says so and names what to check on the target server: its disk space and its `stop-writes-on-bgsave-error` / `save` settings. The OOM wording is unchanged, and both keep the server's own message in parentheses.
- **Every Valkey text restore failed on its own backup header.** 0.69.3 made the Valkey restore judge the server's reply text rather than the exit code, which is what it should do - but the Valkey path still piped the backup file to `valkey-cli` verbatim, header comments included, and the server answers a `# Valkey backup generated by SpinDB` line with `ERR unknown command '#'`. Harmless while nobody read the replies, fatal once they were read: a restore that wrote every key still reported the header's error and failed. Comment and blank lines are now skipped before the file reaches `valkey-cli`, exactly as the Redis path has always done, so the reply text again describes only real commands. RDB restores were never affected.
- **A copy that hit a write refusal mid-batch reported whichever error arrived first.** One pipeline can come back with several failures, and an earlier per-key complaint (a payload-format refusal, say) was reported ahead of the `OOM`/`MISCONF` that is the reason the copy stopped and the thing the operator has to act on. The target-side refusal is now preferred when one is present; with no refusal in the batch, the first failure is reported exactly as before.

## [0.69.3] - 2026-09-10

### Fixed

- **A Redis or Valkey text restore reported success when the server had refused every command.** `redis-cli` and `valkey-cli` reading commands from stdin print whatever the server answered and still exit 0, so the exit code says nothing about whether anything was written. The Redis path did inspect the reply text, but its marker list only knew `ERR`, `NOAUTH`, `WRONGPASS`, `NOPERM` and `ACL` - and the most common refusal does not start with any of them: `(error) OOM command not allowed when used memory > 'maxmemory'.` A restore into a server with a `maxmemory` set therefore resolved with `code: 0` and an empty or half-populated database behind it. The Valkey path was worse: it inspected the reply text not at all and treated exit 0 as success unconditionally, so every server-side refusal - auth, OOM, wrong type - was swallowed. Both now judge the reply, and the marker list covers the write-refusal classes that fail this way (`OOM`, `MISCONF`, `READONLY`, `WRONGTYPE`, `NOSCRIPT`, `EXECABORT`, `LOADING`, `BUSY`, `MOVED`, `ASK` and the rest), matched as a reply LINE with or without the `(error) ` prefix the cli prints. The original unanchored markers are kept exactly as they were, so nothing that used to be caught stops being caught.
- **A `restore --from-url` copy that filled the target now says so in words.** Both copy strategies write to the same server, so a target that is out of memory is the one failure there is no falling back FROM - retrying with the logical walk only reaches the same ceiling more slowly. An `OOM` or `MISCONF` refusal from the target is now restated as "the target database is out of memory and refused the write, so only part of the keyspace was copied", naming `maxmemory` as the thing to change, with the server's own message kept in parentheses. Every other error is passed through exactly as the server sent it, and the DUMP-payload-format fallback is unchanged.

## [0.69.2] - 2026-09-09

### Fixed

- **`spindb restore --force` over a PostgreSQL database something is still connected to no longer loses the race.** PostgreSQL refuses `DROP DATABASE` while any session is attached to the target, and the destructive restore path drops the target before restoring it. 0.62.10 made `dropDatabase` terminate the attached backends first, which fixes a session that just sits there, but terminating and then dropping are two separate statements: anything that reconnects on its own between them - a pgbouncer pool re-opening its server connection, a query console, the customer's app - re-attaches inside that window and the drop fails again. On PostgreSQL 13+ the drop is now `DROP DATABASE "x" WITH (FORCE)`, which terminates the sessions inside the same statement, so there is no window to reconnect in; older servers keep the two-step and get one retry after a short delay. The version gate reads the container's pinned version (an unrecorded or unparseable version is treated as pre-13, the safe direction), and a server that turns out not to understand the option falls back to the two-step rather than reporting a syntax error. The drop connection targets the maintenance database as before, and `template1` in the one case where the target IS `postgres`. MySQL and MariaDB need none of this: their `DROP DATABASE` does not refuse on account of open connections, so their drop path is unchanged.
- **A restore that could not drop the target now says why.** The failure was reported as the bare label `Failed to drop database` and rethrown into the generic handler, which printed `exec`'s `Command failed: <the whole psql command line>` - so the server's actual reason (a session still attached, a permission the caller does not have, a template database) never reached anyone. A cloud migration failed three times in a row on exactly this with nothing to go on. `--json` now emits `{ error: 'Failed to drop database "x": <the server's text>', errorName?, errorCode?, phase: "drop-target" }` and non-`--json` writes both the label and the detail to stderr, so a pipe keeps them together. `phase: "drop-target"` is the useful part for a caller: the restore never started, so the existing database is untouched. The PostgreSQL admin statements behind it (drop, terminate) moved from a shell command string to `spawn`, which is what makes the error text available at all, and drops the separate Windows quoting branch.
- **A Redis or Valkey migration between two different engine families always failed, and could not be made to work by choosing versions.** `restore --from-url` moved a keyspace with `SCAN` + `DUMP` -> `RESTORE`, which carries the source server's own serialization. `RESTORE` verifies the RDB version stamped in that payload and refuses anything outside the format it knows, and Redis and Valkey no longer stamp from the same number space. Measured against live servers on 2026-09-09: Redis 7.2 writes RDB 11, Redis 8.x writes 12, Upstash (which reports `redis_version:8.4.0`) writes 14, Valkey 8.0 writes 11, and Valkey 9.0 writes 80. So a Valkey 9 source could not be copied into ANY Redis, a Redis 8 or Upstash source could not be copied into Redis 7.2 or into Valkey, and every one of those failed on the first batch with `ERR DUMP payload version or checksum are wrong` and zero keys moved. The advice spindb printed - provision the target at the same major version or newer - was unactionable, because no version of the other engine accepts the payload. The copy now falls back automatically: the moment the target refuses the payload format (or the source does not implement `DUMP` at all, as a serverless provider may not), it switches for the rest of the run to a type-aware walk that READS each key with `TYPE`/`GET`/`HSCAN`/`SSCAN`/`ZSCAN`/`LRANGE`/`XRANGE`/`PTTL` and REWRITES it with `SET`/`HSET`/`SADD`/`ZADD`/`RPUSH`/`XADD`/`PEXPIRE`, in cursor-sized chunks so one enormous key cannot blow up a single request. Strings, hashes, lists, sets, sorted sets and streams cross over with their values, their order, their stream ids and their TTLs intact; binary keys and binary values stay binary. `DUMP`/`RESTORE` remains the fast path whenever the target accepts it, and nothing about a same-family migration changes. `--json` reports which one ran as `strategy: "dump-restore" | "logical"`. Module types (`ReJSON-RL`, `TSDB-TYPE`, `MBbloom--`) have no portable read/write pair, so they are counted and named in `skipped`/`skippedTypes` rather than silently dropped.
- **A source that accepted the TCP connection and then never spoke RESP hung the migration forever.** The reply parser waits for a CRLF before it decides anything, and the bytes a TLS-only endpoint sends back over a plain `redis://` connection (a TLS alert record) contain none - so the copy sat with commands in flight until something outside spindb killed it, with no error, no output and no exit. Two guards: a reply whose first byte is not one RESP2 can produce now fails immediately, naming the byte and pointing at `rediss://`, and the socket carries an idle deadline that fails the connection when it goes silent with commands outstanding.
- **A malformed reply took the whole process down instead of failing the command.** The parser threw from inside the socket's `data` handler, where nothing catches it - an uncaught exception, so `--json` printed nothing at all and the exit code was all a caller had. It is now surfaced as a normal connection failure.
- **A `-` reply with no text produced an `Error` whose message was the empty string**, which serializes to nothing and reads downstream as no error at all. It now carries text.
- **The common handshake refusals say what to change.** `WRONGPASS`, `NOAUTH`, `AUTH` against a server with no password, a two-argument `AUTH` sent to a pre-ACL server, and a `/N` database suffix the source does not have each keep the server's own message and gain one sentence naming the fix. A rejected handshake also no longer leaks the socket.

## [0.69.1] - 2026-09-09

### Added

- **`spindb restore --with-privileges`** (and the same flag on `spindb create --from`) replays the `GRANT`/`REVOKE` statements in a PostgreSQL dump instead of dropping them. A PostgreSQL custom/tar/directory dump is restored by `pg_restore`, which spindb gives `--no-owner --no-privileges`, so by default the whole access-control half of such a dump is discarded without a word - which is what keeps an ordinary dump restorable, since the roles it grants to do not exist in a fresh local container, but it also means a restore quietly does not reproduce the permissions you dumped. The flag drops the `--no-privileges` half only: ownership is still stripped, because the owning role does not exist locally either. A grant to a role this server does not have then fails as an object-level error and rides the restore diagnostics added in 0.69.0 (`status: completed_with_errors` plus the `restoreError*` fields), rather than vanishing - create the roles with `--pre-sql` and both halves succeed. `privilegesRestored: true` is reported in `--json` when it was used. PostgreSQL only, and only for custom/tar/directory dumps: a plain-SQL dump has no such switch - `psql` replays the file as written, so its ownership and grant statements always ran, and the flag is a documented no-op there; another engine refuses the flag with a message naming what it is for. The default is unchanged, so no existing caller behaves differently.

### Fixed

- **`spindb create --from` no longer leaves a container behind when the restore fails outright.** Creating a container is transactional: every failure between the container being created and the final commit rolls the transaction back, so the container, its data directory and its running server are cleaned up. The failed-restore verdict added in 0.69.0 threw from inside that transaction without rolling it back first, and the outer handler only reports the error (the transaction is scoped to the block that threw), so a `FATAL` restore - a connection that died mid-import, a server that went away - exited non-zero while leaving a running container holding a half-imported database, and the next `create` of that name refused to run without `--force`. The rollback now runs before the error propagates, exactly as the container-create, data-dir-init, start and create-database failures beside it already did. Rolling back twice is harmless (the rollback drains its own stack), so the paths that were already correct are unchanged. A PARTIAL restore still keeps the container on purpose: the objects that landed are usable, `status` is `completed_with_errors`, and the diagnostics say what did not arrive.

## [0.69.0] - 2026-09-09

### Added

- **A restore that could not create every object now says so, in `--json` too.** `pg_restore` keeps going past an object it cannot create, so a dump that references an extension the target does not have failed every `CREATE TABLE` whose column default called it, skipped every `COPY` into those tables, and still ended with spindb printing `success: true` and exiting 0. That is how a Supabase migration lost 19 tables without a single visible error: `CREATE EXTENSION "uuid-ossp"` was unavailable, every default calling `extensions.uuid_generate_v4()` failed, 218 grants named a `role "authenticated"` that did not exist, and `pg_restore` reported `errors ignored on restore: 819` on its way to a zero exit code. `engines/postgresql/restore-diagnostics.ts` reads what the tool actually said (its own `pg_restore: error:` lines, the `psql:<file>:<line>: ERROR:` lines of the plain-SQL branch, whose path is read as psql echoed it and so may carry a Windows drive letter, its warnings, and the ignored-errors summary), and `core/restore-outcome.ts` turns that into one verdict every restore path shares. The `--json` object gains `status` (`completed` or `completed_with_errors`, always present) plus, ONLY when objects failed, `restoreErrorCount`, `restoreErrors` (deduplicated, capped at 200), `restoreWarningCount`, `restoreIgnoredErrors` and `restoreErrorsTruncated`. `success` stays `true` and the exit code stays 0 for a partial restore, because the database exists and holds what could be restored and a rollback would throw that away: check `status`, not the exit code, to know whether everything arrived. Additive on purpose - no existing field changed shape, so layerbase-desktop and layerbase-cloud keep working unchanged.
- **`spindb restore --pre-sql <file>`** runs a SQL file against the target database after it is created and BEFORE the restore, which is the fix for the failure above: create the extension, the roles, or the function a column default calls, then restore. It runs inside the same rollback scope as the restore, so a shim that fails takes down the database THIS restore created and never one you already had; with `--into-existing` it runs before that restore too, where there is nothing to roll back. PostgreSQL, MySQL and MariaDB (the engines whose client can be told to keep its chatter off stdout, which `--json` requires). A missing file fails before anything else runs, and `preSqlApplied: true` is reported in `--json`.

### Fixed

- **`code` was undefined on EVERY successful PostgreSQL restore.** `engines/postgresql/restore.ts` spread `promisify(exec)`'s `{stdout, stderr}` into its result and never set `code`, so every caller's `result.code === 0` check was false and a perfectly clean restore printed "Restore completed with warnings" 100% of the time. Because that warning was normal, the one that meant something was invisible. Both success paths now set `code: 0` explicitly, and all three paths attach the parsed diagnostics.
- **A failed restore is now distinguished from a partial one.** The old rule failed only on a literal `FATAL` in stderr, which is why a restore that lost 19 tables passed for a success. A `FATAL`, or a non-zero exit with no object errors to explain it, is now a failure that throws and rolls back; object errors are a partial restore that reports itself. The same classifier is used by `spindb restore`, `spindb create --from-url`, the interactive restore handlers, and `core/backup-restore.ts`, so the four paths cannot drift apart again - and each of them reports a failed restore as a failure: an engine's `restore()` RESOLVES on one (it returns the non-zero exit rather than throwing), so a path that only asks whether objects failed hands its caller `success: true` on a `FATAL` and nothing downstream catches it.
- **`--json` output could not be parsed exactly when something went wrong.** The "Warnings:" block after a restore wrote to STDOUT unconditionally, so a partial restore emitted human text ahead of the JSON object. Every such block is now gated on `!options.json`, including the remote-dump warnings `create --from-url` printed before its own JSON object (they are reported as `remoteDumpWarnings` in the payload instead, so nothing is lost).
- **A failed `restore --from-url` printed nothing at all in `--json` mode** and, without `--json`, split the label onto stderr and the detail onto stdout so no pipe kept them together. It now prints `{ error, errorName?, errorCode?, phase: "remote-dump", tool }` in JSON mode and writes both halves to stderr otherwise. The connection-string validation, missing-backup-file, RDB-state and dump-retry exits nearby gained the JSON branch they were missing.
- **A failed Redis keyspace migration printed `{}`.** The catch used `(error as Error).message` on a rejection that is not always an `Error`, and `JSON.stringify` drops `undefined`, so a `--json` caller got an empty object. `describeThrown` (`core/error-handler.ts`) describes anything a catch can receive - an `Error`, a thrown string, a rejected `{ code }` object, null - and always yields a non-empty message. The Redis failure now reports `{ error, errorName?, errorCode?, phase: "redis-keyspace-copy", keysCopied }`, with the progress counter hoisted so it can say how far the copy got.
- **An InfluxDB restore where some tables wrote and others did not is now reported as partial** rather than being read as an unexplained failure under the stricter rule above (which would have rolled back a database holding most of the data). Its per-table errors moved from `stdout` to `stderr`, where every caller looks for them.

### Documentation

- CHEATSHEET.md documents `--pre-sql`, the new `--json` fields, and the "a restore that lost objects says so" contract, with the Supabase shim recipe. README.md lists `--pre-sql` alongside `--into-existing`.

## [0.68.10] - 2026-09-08

### Fixed

- **The MariaDB to MySQL dump conversion no longer rewrites the rows of a multi-line insert.** 0.68.9 stopped the collation rules from touching row data by skipping any line that starts with `INSERT` or `REPLACE`, which covers a single-line insert and nothing else. `mariadb-dump` 11.x writes an extended insert as one statement spread over many lines, with the keyword alone on the first line and one row per line after it, so the guard protected the keyword line and every row under it was still rewritten: a row reading `moved the table to utf8mb4_uca1400_ai_ci last week` arrived in MySQL saying `utf8mb4_0900_ai_ci`. The `NO_AUTO_CREATE_USER` rule was never exposed to this, because it is anchored to a `SET sql_mode` context a row line has no reason to match. The row guard is now carried across lines by `createMariaDbDumpNormalizer`: once a row statement opens, every line passes through untouched until one ends the statement, and DDL after the terminator is rewritten again as before. `normalizeMariaDbDumpForMysql` stays pure and single-line, so the rules themselves are still unit tested line by line. Termination is read as "the trimmed line ends with `;`", which holds for a dump and only for a dump: `mariadb-dump` escapes `\n` and `\r` inside string literals, so a value never ends a physical line, and the generator always closes the statement at the end of its own line. Covered by unit tests over the exact multi-line shape, its CRLF variant and a single-line insert, and by the `mysql-mariadb-interop` test against real binaries, whose source table now stores the literal text `utf8mb4_uca1400_ai_ci` and `NO_AUTO_CREATE_USER` in rows that are not the first of their insert, which is the fixture that would have caught this.

## [0.68.9] - 2026-09-08

### Fixed

- **The MariaDB to MySQL dump conversion no longer rewrites a collation name that appears in a data row.** The `uca1400` collation rules matched anywhere on a line, including inside the string literals of an `INSERT`, so a row whose own text happened to contain `utf8mb4_uca1400_ai_ci` (a migration log, a schema-tracking table, an ORM's bookkeeping) arrived in MySQL saying `utf8mb4_0900_ai_ci`. That is the target holding different data than the source, which is exactly what the `NO_AUTO_CREATE_USER` rule already refused to do by skipping row statements. Both collation rules now skip `INSERT` and `REPLACE` lines too: no row in a dump carries a collation that needs converting, so the whole line is left alone.
- **The conversion no longer corrupts bytes that are not valid UTF-8.** The dump was streamed through a `utf8` decode and re-encode, so every byte sequence the decoder could not read became U+FFFD: a `latin1` column, or a BLOB that `mariadb-dump` writes as escaped raw bytes rather than a hex literal, came out of the conversion with its contents silently replaced (a six-byte blob ending `0x80 0xFF` arrived as nine bytes of `EF BF BD`). The dump is now read and written as `latin1`, which maps bytes 1:1 to code points 0-255 and back, so the file round-trips byte for byte and only the ASCII tokens the rules match are ever changed. Line splitting is unaffected: MySQL escapes `\n` and `\r` inside string literals, so a raw newline byte never appears in dump data.
- **A greeting that carries no server version string is classified immediately instead of stalling the probe for the full timeout.** `parseMysqlWireHandshake` returned `incomplete` when the version string had no NUL terminator, but at that point the header's declared payload length has already been satisfied, so no more bytes are coming: the probe sat waiting on a server that would never speak again, adding the whole 5 second timeout to every remote dump against such a front end. It is now reported as a failed read, which the best-effort probe already degrades to an unknown flavor and the unchanged `mysqldump` path, the same reasoning the empty-payload case shipped with in 0.68.8.

## [0.68.8] - 2026-09-08

### Fixed

- **`spindb restore <mysql-container> --from-url mysql://...` now works when the server on the other end is MariaDB.** It could not work before, and no flag could make it: the dump ran `mysqldump`, and `mysqldump` 9 cannot even authenticate against a MariaDB server, because MySQL 9 removed the `mysql_native_password` client plugin that MariaDB's root user still uses. The restore died on `Got error: 2059: Authentication plugin 'mysql_native_password' cannot be loaded` before reading a single table, on a `mysql://` URL that gave no hint the source was not MySQL. The dump tool now follows the SOURCE server instead of the container being restored into, which is what PostgreSQL has always done (`validateDumpCompatibility` swaps in a `pg_dump` that can read the remote major version). The MySQL family extends that rule with flavor, because MySQL and MariaDB share both a wire protocol and the `mysql://` scheme, so nothing but the server itself can say which one is answering.
- **The source is identified from its own greeting, before any credentials are sent.** `core/server-handshake.ts` opens a TCP connection, reads the initial handshake packet a MySQL-protocol server sends unprompted, and closes. It never writes to the socket, so it works against a server that requires TLS (TLS is negotiated in the client's reply) and it cannot fail authentication. `parseMysqlWireHandshake` is pure and unit tested against fixture packets, including a greeting split across two reads, an `ERR` packet sent instead of a greeting, and a non-MySQL protocol. `classifyMysqlFamilyServer` sees through the `5.5.5-` replication prefix MariaDB 10 announces itself with, which would otherwise read as MySQL 5.5. A source that cannot be probed is treated as unknown and takes the unchanged `mysqldump` path, so a probe failure is never the reason a dump does not happen. This lives in `core/`, not in the MySQL engine: it is the shape any engine family with non-interchangeable client tools needs.
- **A MariaDB dump is converted for the MySQL target instead of failing statement by statement.** Even with the right tool, a MariaDB dump is not MySQL SQL. MariaDB 11.4 made `utf8mb4_uca1400_ai_ci` the default database collation, so nearly every `CREATE TABLE` names a collation MySQL has never had, and each one fails; MariaDB still emits `NO_AUTO_CREATE_USER` in the `SET sql_mode` around triggers and routines, which MySQL 8+ answers with ERROR 1231. `engines/mysql/dump-normalize.ts` maps each `uca1400` collation to its MySQL UCA 9.0.0 counterpart (`ai_ci`, `as_cs` and `as_ci` exactly; `ai_cs` to `as_cs`, the closest MySQL has; `nopad_` variants to their padded equivalent; anything else to the default), maps `utf8mb3` uca1400 collations to `utf8mb3_unicode_ci`, or to `utf8mb3_bin` when the suffix asked for case sensitivity (`as_cs`, `ai_cs`, and their `nopad_` forms), since MySQL's UCA 9.0.0 collations are utf8mb4 only and `utf8mb3_bin` is the one utf8mb3 collation that keeps case sensitive comparison, strips `NO_AUTO_CREATE_USER` with the comma bookkeeping that leaves a valid mode list, and drops the MariaDB sandbox directive. It runs line by line over a stream, so a multi-gigabyte dump is never held in memory, and it reports per-rule counts that are printed after the dump and carried into `--json` as `remoteSource`, because a silent rewrite of someone's schema is not acceptable. What is deliberately NOT rewritten: sequences and MariaDB-only column types (`UUID`, `INET4`, `INET6`, `VECTOR`), which have no MySQL equivalent and are left to fail with the server's own error naming the object; `json_valid()` CHECK constraints need no help, since MySQL has `json_valid()`.
- **The remote dump no longer runs an arbitrary installed version of its client tool.** A MySQL 9.7.2 container took its remote dump through `mysql-9.6.0/bin/mysqldump`, with both installed. Nothing was wrong with the 9.6 binary: `configManager.getBinaryPath('mysqldump')` keeps ONE path per tool name with no version dimension, so it returns whichever was registered first and still exists on disk, and the remote dump path asked it directly while the local backup path had its own version-aware lookup. `core/mysql-family-binary-resolver.ts` is now that lookup for both, the MySQL-family twin of `core/pg-binary-resolver.ts`: the requested version exactly, then the newest install on that version line (matched on version segments, so `11.8` never matches `11.80`), then the newest installed, with the globally registered path as the last resort. `spindb restore`, `pull`, `create` and the interactive menu all pass the target container's version, and a MariaDB source picks a `mariadb-dump` on the source's own version line.
- **A machine with no MariaDB installed downloads the client tools rather than failing.** Restoring a MariaDB source into MySQL needs `mariadb-dump` even though MariaDB is not the engine being used, so spindb fetches MariaDB's default line through the same binary download path `spindb engines download` uses. If that download is unavailable the error names the source version and points at `spindb engines download mariadb`, instead of surfacing as a raw spawn failure.
- **A server whose greeting declares an empty packet is reported as an unprobeable source instead of taking the process down.** `parseMysqlWireHandshake` read the protocol byte out of the packet payload without checking that the header had declared one, so a packet header carrying a payload length of zero left it reading `undefined` and throwing a `TypeError` while formatting the "unexpected protocol version" message. That throw happened inside the socket's `data` listener, which makes it an uncaught exception rather than a rejected promise, so the best-effort `probeMysqlFamilyServer` wrapper could not catch it and a probe of a misbehaving front end crashed the command instead of falling back. An empty payload is now classified before any byte of it is read, and the data listener wraps the parser so no future parse failure can escape as an uncaught exception either: both end as a failed read, which the probe already reports as an unknown flavor and the unchanged `mysqldump` path. Covered by a fixture packet and by a socket test serving that packet to the real probe.
- The `selectInstalledVersion` segment-matching test now proves what it claims. Its fixture installed only `11.80.1` and `10.11.15` and asked for `11.8`, so `11.80.1` was both the substring match and the newest install: a resolver that matched on substrings would have passed it. It now asks for `9.6` with `9.6.0` and `9.60.1` installed, where the two rules disagree, and asserts the older `9.6.0` wins.
- Proven end to end against real binaries by a new `mysql-mariadb-interop` integration test (`pnpm test:engine mysql-mariadb-interop`, and in the MySQL CI job, which now downloads both engines): a real MariaDB 11.8 source with its real default `uca1400` collation, a `json_valid()` CHECK constraint and a trigger, dumped through the MySQL engine and restored into a real MySQL 9 container, asserting the rows arrive (non-ASCII included), the collation is `utf8mb4_0900_ai_ci` on the target, the trigger fires, and the CHECK constraint survives unconverted.

## [0.68.7] - 2026-09-08

### Fixed

- **A MariaDB dump taken from a remote connection string is now a consistent snapshot instead of a table-by-table read of a moving source.** `mariadb-dump` was invoked with the connection details and nothing else, so it read each table at whatever point in time it reached it. On a busy source that is enough to copy one table before a write and the next table after it, and the restored copy then contains rows that reference rows that are not there. Every restore-from-URL into a MariaDB target went through this path, which includes the MySQL to MariaDB conversion and the guided MySQL/MariaDB imports, so the inconsistency landed in the new database without anything failing. The dump now runs with `--single-transaction`, which reads the InnoDB tables inside one REPEATABLE READ transaction without locking the source. The local `spindb backup` paths for MariaDB, both the plain SQL and the gzipped one, were missing the same flag and now pass it too.
- The remote argument list moved into an exported `buildMariaDbRemoteDumpArgs`, matching the MySQL builder, so the flags are unit tested rather than only exercised by a real dump. The two builders stay separate on purpose: `--set-gtid-purged` and `--column-statistics` are MySQL-only and `mariadb-dump` rejects both, so the MariaDB builder must never grow them.

## [0.68.6] - 2026-09-08

### Fixed

- **A remote MySQL dump taken from a MariaDB source no longer fails before it writes anything.** Converting a MariaDB database to MySQL runs `mysqldump` in the MySQL target against the MariaDB source, and every `mysqldump` from 8.0.2 onward reads `information_schema.COLUMN_STATISTICS` on its way to dumping histogram data. MariaDB has no such table, so the dump aborted with an information_schema error that named a table nobody asked about, on a conversion that had otherwise lined up correctly. The remote dump now passes `--column-statistics=0`, which only omits histogram statements - statements a fresh target cannot replay anyway - so a MySQL source is unaffected. Every `mysqldump` spindb ships is 8.0.40 or newer, so the flag needs no version guard, and a unit test holds the version map to that.
- **The restore-time tool check now knows MariaDB exists.** `config/os-dependencies.ts` had entries for PostgreSQL, MySQL, SQLite, MongoDB, Redis, Valkey, and ClickHouse, and none for MariaDB, so `spindb restore` against a MariaDB container looked up an engine the list had never heard of, found no dependencies at all, and reported "Required tools available" no matter what was actually on disk. A real missing binary then surfaced later as a raw spawn failure. MariaDB now has its own entry naming the binaries the engine actually registers (`mariadbd`, `mariadb`, `mariadb-dump`, `mariadb-admin`) rather than the mysql-prefixed compatibility names, which is why the existing MySQL entry never covered it.
- **A failed `spindb restore --from-url` now names the tool that ran instead of guessing `pg_dump`.** The label was hard-coded as `mysqldump` for MySQL and `pg_dump` for everything else, so a MariaDB restore whose `mariadb-dump` was missing reported a `pg_dump` error and offered to install PostgreSQL's client tools. The name is now taken from the engine's own declared client tools, the same resolution `spindb create` already uses, so the error, and the install prompt it leads to, both point at the right tool and the right `spindb engines download` target.

## [0.68.5] - 2026-09-01

### Fixed

- **A Heroku Redis URL with the legacy `h` username now authenticates through the `redis-cli` paths too, not just the RESP client.** 0.68.4 taught the RESP client that Heroku's classic `rediss://h:<password>@host:port` carries a placeholder rather than an ACL user, but the `redis-cli` call sites still passed `--user h`, which those servers reject with `WRONGPASS` even though the password is correct. So a Heroku URL migrated fine and then failed on a query, which is a confusing place to hit the same bug twice. Both paths now read the same list of placeholder usernames, `default` and `h`, so a query, a remote connection-string dump, and a migration all authenticate the same way. Matching is exact, so a real ACL user whose name merely starts with `h`, such as `hasura`, still gets `--user` as before.
- **A failed remote dump during `spindb create` now names the tool that actually ran instead of always blaming `pg_dump`.** The retry loop around `dumpFromConnectionString` labelled every engine's failure as `pg_dump error:`, so importing into a MariaDB container from a MySQL 8.4 source reported a `pg_dump` error for a failure that happened inside `mariadb-dump`. That sent you looking at the wrong tool, and at PostgreSQL, on a create that never involved either. The label is now taken from the engine being created, so you see `mariadb-dump error:`, `mysqldump error:`, or `pg_dump error:` as appropriate, and an engine with no dump utility of its own reads as a neutral `dump error:`. The matching "not installed" prompt names the same tool and points at the right `spindb engines download <engine>`, and MariaDB's client tool names are now recognized by the missing-tool detection that previously only knew the PostgreSQL and MySQL ones.

## [0.68.4] - 2026-09-01

### Fixed

- **A remote MySQL dump from a GTID-enabled source now restores as a normal user instead of failing on `SET @@GLOBAL.GTID_PURGED`.** `spindb pull` and the remote-URL backup paths built their `mysqldump` invocation without `--set-gtid-purged=OFF`, so a dump taken from a managed MySQL that runs with GTIDs on (Aiven documents requiring this flag, and it is the norm across managed MySQL) embedded a `SET @@GLOBAL.GTID_PURGED` statement in the output. Replaying that statement takes privileges a normal application user does not have, so the restore into a spindb container failed on a dump that had itself succeeded, with an error that named GTIDs rather than the flag that caused it. The local backup path in `engines/mysql/backup.ts` has always passed the flag; the remote path simply never got it.
- **A remote MySQL dump no longer locks the source tables while it reads them.** The same invocation was missing `--single-transaction`, so a dump from a live database held read locks for its whole duration instead of reading from one consistent InnoDB snapshot. Both flags are MySQL-only: `mariadb-dump` rejects `--set-gtid-purged`, and MariaDB builds its own arguments, so nothing changed for that engine.
- **A Heroku Redis URL with the legacy `h` username now authenticates.** Heroku's classic Redis add-on minted URLs shaped like `rediss://h:<password>@host:port`, where `h` is a placeholder rather than an ACL user. The RESP client treated any username other than `default` as real and sent `AUTH h <password>`, which those servers reject with `WRONGPASS` even though the password is correct. A lone `h` is now handled the same way an absent username already was, with a one-argument `AUTH`. Modern Heroku Key-Value URLs leave the username empty and were never affected, and every other username, including a real ACL user whose name merely starts with `h`, is unchanged.

## [0.68.3] - 2026-08-26

### Changed

- **CI: the QuestDB and FerretDB v1 Windows jobs moved off the blocking matrix to a weekly schedule.** They were the two slowest jobs on every PR to main - QuestDB pays a JVM cold start per test, FerretDB v1 boots a full PostgreSQL backend behind its proxy, and Windows is the slowest runner class for both - and neither has ever failed Windows-specifically. They now run from `.github/workflows/weekly-windows-engines.yml` on Mondays at 07:23 UTC plus manual dispatch, and a failure shows red in the Actions tab. Their Linux and macOS legs are untouched and still blocking, so the `CI Success` gate still waits on both jobs; it just no longer waits on their Windows halves. **Deliberately narrow:** every other Windows engine job stays blocking. The DuckDB Windows job caught a real data-correctness bug the day before this split (0.68.2, C-142), which is exactly what that lane is for. No product code changed.

## [0.68.2] - 2026-08-26

### Fixed

- **Branching a DuckDB database a writer still holds now fails loudly on Windows instead of crashing with a raw `EBUSY`.** Windows locks an open DuckDB file exclusively, so the copy that carries the write-ahead log across cannot run at all; POSIX allows copying an open file, which is why 0.68.1 passed everywhere except Windows. There is no way to invent the bytes the OS will not hand over, so the branch now reports what is wrong and what to do about it ("another process has `<file>` open ... close every connection, or run CHECKPOINT in the session that holds it") and leaves nothing behind - never a half-made or empty branch, which is the outcome the whole C-142 fix exists to prevent. The copy is retried three times 300ms apart first, which absorbs the momentary holds a virus scanner or indexer takes on a freshly written file without pretending a bounded wait can outlast a real connection.
- **A DuckDB source that checkpoints midway through being branched no longer yields a file and a WAL that describe different states.** When the source cannot be quiesced, the branch takes its main file and then its WAL; a checkpoint landing between those two steps moves writes into neither copy (not in the clone, taken before; not in the WAL, truncated after). The WAL is now measured on both sides of the copy, and a WAL that shrank or vanished means the pair is discarded and re-taken (up to three times, after which the branch fails rather than shipping an unprovable copy). A WAL that only grew is safe and is accepted: DuckDB writes the main file at checkpoint time only, so nothing moved behind the clone.
- **Resetting a file-based branch no longer destroys the branch's data before it knows the replacement copy can be made.** The reset dropped the branch's file and then copied the parent's, so a copy that failed (a locked parent on Windows, a source that kept checkpointing) left the branch with nothing at all. The copy now lands in a scratch file beside the branch and is swapped in only once it is complete on disk.

### Changed

- **A locked or unreadable database file is now reported as a branch-level error naming the container**, rather than surfacing the underlying `fs` error. `isFileLockedError` reads EPERM/EACCES as a lock only on Windows: on POSIX those still mean a genuine permission problem and are surfaced unchanged.

## [0.68.1] - 2026-08-26

### Fixed

- **Branching a file-based database (SQLite, DuckDB) no longer silently drops everything still in the write-ahead log.** `spindb branch` cloned only the backing file. SQLite in WAL mode and DuckDB both keep committed-but-not-checkpointed writes in a sibling file (`<db>-wal`, `<db>.wal`), so whenever a writer holds the database open - which is the normal state for a proxy serving it, and any live `spindb query` session - the clone was a database that opened cleanly, answered queries, and contained none of the recent data. A two-row SQLite table lived entirely in its WAL: the clone's main file was a bare 4KB header and the branch answered `no such table`. DuckDB gave `Catalog Error: Table with name ... does not exist` for the same reason. Nothing failed, so nothing surfaced. The copy is now WAL-complete: SQLite is snapshotted through the online `.backup` API (consistent even against a live writer, and requiring the sqlite3 binary - a source with pending WAL data that has none fails with a `spindb engines download sqlite` message rather than falling back to a lossy raw copy), and DuckDB is CHECKPOINTed before the clone. When DuckDB cannot be checkpointed because another process holds its exclusive file lock, its WAL is copied alongside the database and the result carries a warning saying the source could not be quiesced. A database with no pending WAL still takes the instant reflink path, unchanged.
- **Resetting a file-based branch no longer leaves the branch's own WAL beside the fresh copy.** `spindb branch reset` removed the branch's backing file but not its `-wal`/`.wal` siblings, so the next open replayed the branch's discarded writes over the parent's data it had just been reset to.

## [0.68.0] - 2026-08-26

### Added

- **PostgreSQL 17.11.0, 16.15.0, and 15.19.0 support** via the hostdb `0.42.0` pin - the old-major half of the upstream 2026-08-13 security release, the same 28-CVE batch 18.6.0 carried in spindb 0.66.0 (CVE-2026-14664 regexp heap overflow, CVE-2026-16239 cursor type confusion, CVE-2026-19385 pg_dump heap overflow, CVE-2026-15741 EXTRACT deparse SQLi, among others). The 15/16/17 lines were deferred out of that wave and were still resolving to the pre-CVE May 2026 patches. All three ship on all 5 platforms.

### Changed

- **PostgreSQL's `15`, `16`, and `17` lines now resolve to `15.19.0`, `16.15.0`, and `17.11.0`** (were 15.18.0, 16.14.0, 17.10.0): `spindb create -e postgresql --db-version 17` and explicit prefixes like `17.11` get the patched build. The `18` line is unchanged at 18.6.0. 15.15.0, 15.18.0, 16.11.0, 16.14.0, 17.7.0, and 17.10.0 remain resolvable; existing containers self-pin their stored full version, so nothing running is disturbed. Minor bump because the resolved defaults changed.
- **Pin `hostdb` to `0.42.0`** (was 0.41.0).

## [0.67.0] - 2026-08-26

### Fixed

- **`--db-version` now accepts a version prefix on every engine, and resolves it the same way the default version path does.** An explicit `--db-version 3.10` (InfluxDB) or `--db-version 18.6` (PostgreSQL) could resolve differently from - or fail where - the same engine's default version succeeded, because the two paths did not share a resolver. PostgreSQL was the worst case at HEAD: `resolveFullVersion()` short-circuited on `/^\d+\.\d+/` and returned `18.6` verbatim, so `spindb create -e postgresql --db-version 18.6 --start` downloaded `postgresql-18.6.0` (the download path resolved the prefix) and then looked for binaries under `postgresql-18.6`, failing with `spawn .../postgresql-18.6-darwin-arm64/bin/initdb ENOENT` after the container had already been created. On an older hostdb pin the same divergence surfaced as the reported InfluxDB 404: the bundled registry could not resolve `3.10`, so the literal string went into the download URL. Every engine now resolves versions through one shared ladder (`core/version-resolver.ts`): exact match first, then newest release matching the request as a version prefix, then a real "not found" that lists what IS available. Matching is on version-segment boundaries, so `3.1` still does not match `3.10.5`, and 4-part ClickHouse versions (`25.12` -> `25.12.3.21`) work like everything else. Prereleases stay opt-in: a prefix only considers them when the request names a channel, so `19` never silently resolves to `19.0.0-beta.3`.
- **A 404 on a binary download now lists the versions that exist.** All four base binary managers shared a message that said the version "may have been removed from hostdb" and left the user to go look up what was still there.

### Changed

- **PostgreSQL, MySQL, and MariaDB version resolution now goes through the shared resolver** instead of their own regex short-circuits and per-engine fallbacks (`${version}.0.0` for PostgreSQL, `${version}.0` for MariaDB). An unresolvable version is passed through unchanged, as on every other engine, instead of being reshaped into a guess that cannot exist. PostgreSQL's binary-URL builder keeps its legacy "X.Y means X.Y.0" fallback, but only after the registry has had a chance to resolve the prefix properly.

### Documentation

- **CHEATSHEET.md documents `--db-version` prefix resolution** in a new "Version selection" subsection: what a prefix resolves to, the segment-boundary rule, the prerelease opt-in, and how to browse an engine's versions.

## [0.66.0] - 2026-08-25

### Added

- **PostgreSQL 18.6.0 and 19.0.0-beta.3 support** via the hostdb `0.41.0` pin - the upstream 2026-08-13 security release fixing 28 CVEs (~12 at CVSS 8.8 arbitrary-code-execution, including CVE-2026-14664 regexp heap overflow, CVE-2026-16239 cursor type confusion, CVE-2026-19385 pg_dump heap overflow, CVE-2026-15741 EXTRACT deparse SQLi). 18.5 was skipped upstream due to a regression. 18.6.0 ships all 5 platforms; 19.0.0-beta.3 ships 4 (no win32 until EDB publishes RC binaries) and resolves only by exact version token, like beta.1. Note: beta.3 is NOT binary-compatible with beta.1 data dirs (catalog version can change between betas) - beta.1 containers need dump/restore, never a binary swap.

### Changed

- **PostgreSQL's `18` line now resolves to `18.6.0`** (was 18.4.0): `spindb create --engine postgresql` and explicit `18`/`18.6` requests get the patched build. 18.1.0 and 18.4.0 remain resolvable; existing containers self-pin their stored full version, so nothing running is disturbed. Minor bump because the resolved default changed.
- **Pin `hostdb` to `0.41.0`** (was 0.40.0).
- **CI: the linux-arm64 QEMU smoke job is enabled, gated to manual dispatch only.** It was fully written but commented out, leaving linux-arm64 with zero automated coverage. It now runs when CI is triggered from the Actions tab — the intended cadence is per hostdb bump (the moment arm64 binaries actually change; spindb's own code paths are arch-validated by macOS ARM64 in every PR). Never runs on PRs or the nightly cron, and is not part of the `CI Success` gate, so it can neither slow nor block a release.

### Documentation

- **CHEATSHEET.md's Pull section now covers the 0.64/0.65 flags**: `--exclude-table`, `--exclude-table-data` (with wildcard patterns), `--jobs` (with the direct-endpoint/pooler requirement), the combined fast path for large production databases, per-engine support notes, and the `excludedTables`/`excludedTableData` JSON fields. CLAUDE.md's "After Adding Any Feature" checklist now names CHEATSHEET.md so CLI surface changes can't silently skip it again.

## [0.65.0] - 2026-08-25

### Added

- **`spindb pull --jobs <n>`** (PostgreSQL only, 1-8): parallel dump and restore. `--jobs 2+` switches the remote dump to `pg_dump -Fd -j N` (directory format, one connection per worker, tables split across workers) and the local load to `pg_restore -j N`. On latency-bound remotes (e.g. Neon cross-region) where a single connection is the bottleneck, aggregate throughput scales with workers. Requires a direct endpoint: parallel dump coordinates workers with synchronized snapshots, which connection poolers reject — pooler hostnames (Neon `-pooler`, pgbouncer) are detected up front with an actionable error. Composes with `--exclude-table` / `--exclude-table-data` (the combination is the fast path for large databases with excludable bulk tables). Non-PostgreSQL engines reject the flag with a clear error. PostgreSQL restore now also auto-detects directory-format (`-Fd`) dumps by their `toc.dat`.

### Fixed

- **`spindb pull` no longer reports success when the restore actually failed.** PostgreSQL's restore layer signals failure by resolving with a non-zero exit code (pg_restore can exit non-zero on partial success), and pull discarded that result — a completely failed pg_restore produced "Pull complete!" over an empty database, and a failed backup-side restore produced an empty "backup". All three pull restore steps (remote data into the target in both modes, and the original into the backup database) now check the exit code and abort with pg_restore's stderr, triggering the existing transaction rollback that preserves the original data. Real-engine integration confirms pg_restore exits 0 on normal pulls, so the happy path is unaffected. This bug predated the new pull flags.
- **Malformed `--jobs` values are rejected instead of silently truncated.** The CLI parsed `--jobs` with `parseInt`, so `2.5` became 2 and `4abc` became 4 before validation could refuse them; the parser now uses `Number()` and hands invalid input to validation as-is.

## [0.64.1] - 2026-08-25

No runtime changes — identical package code to 0.64.0. This release exists to activate the CI overhaul below (release-PR workflows and the nightly cron only take effect from `main`).

### Changed

- **CI: darwin-x64 (Intel Mac) demoted to a two-job smoke set** (PostgreSQL + Redis; Redis is the canonical dyld-linked engine covering the `/usr/local` Intel Homebrew path). Binaries remain fully built and supported — only the per-release test matrix shrank. Rationale and sunset plan in `TESTING_STRATEGY.md` and the `ci.yml` header.
- **CI: nightly scheduled full-matrix run** keeps Actions binary caches warm (7-day TTL, 10 GB LRU cap) so release PRs stop re-downloading engines on the slowest Windows jobs, and surfaces platform/registry breakage before release day.
- **CI: `test-rename-clone` shares `test-postgresql`'s binary cache** instead of storing a duplicate 285 MB PostgreSQL cache per platform.

## [0.64.0] - 2026-08-25

### Added

- **`spindb pull --exclude-table <name>` and `--exclude-table-data <name>`** (both repeatable): skip tables/collections when pulling a remote database. `--exclude-table` omits the table entirely; `--exclude-table-data` (PostgreSQL only) keeps the table's schema but skips its rows — the right tool for cloning a production database whose analytics/event tables are most of the bytes but useless locally. Supported engines for `--exclude-table`: PostgreSQL (`pg_dump --exclude-table`), MySQL/MariaDB (`--ignore-table`, bare names are auto-qualified with the dumped database), MongoDB/FerretDB (`mongodump --excludeCollection`). Unsupported engines fail fast with a clear error before anything is dumped or dropped. Exclusion applies only to the remote dump — the local pre-pull backup remains complete. Pull results (including `--json`) now report `excludedTables` / `excludedTableData` when used. Covered by unit tests for the engine allowlist validation and a real-engine PostgreSQL integration round trip proving the excluded table is absent and the schema-only table restores empty.

### Documentation

- **CLAUDE.md/AGENTS.md now record the layerbase-cli cross-repo dependency**: spindb CLI surface changes should trigger a docs review of `~/dev/layerbase-cli`, whose README/help present spindb's commands as their own and whose collision checker validates layerbase verbs against `spindb --help`.

## [0.63.0] - 2026-08-25

### Added

- **QuestDB 10.0.1 support** via the hostdb `0.40.0` pin (upstream patch of the 10.0 line, published 2026-08-24). All 5 platforms; the JRE-bundled platforms (darwin-arm64, darwin-x64, linux-arm64) carry Temurin JRE 25, and 10.0.1's launcher flags are the same set as 9.4.x, verified against that JRE. Real-binary integration tests now run QuestDB on the `10` line.

### Changed

- **QuestDB's default line is now `10`** (was `9`): `spindb create --engine questdb` without an explicit version resolves to 10.0.1. The 9 line (9.2.3, 9.4.3) remains fully supported and resolvable; existing 9.x containers are untouched. Minor bump because the recommended default changed.
- **Pin `hostdb` to `0.40.0`** (was 0.39.0).

## [0.62.10] - 2026-08-18

### Fixed

- **`spindb restore --force` no longer fails on a PostgreSQL database something is still connected to.** PostgreSQL refuses `DROP DATABASE` with `database "<name>" is being accessed by other users` while ANY session is attached, and the Postgres `dropDatabase` issued the drop without clearing sessions first. Anything the user left connected (a psql shell, a pooler holding an idle session, their own app) was enough to abort the restore, which is how a Neon import over a connected database died. `dropDatabase` now terminates the target's backends first (`pg_terminate_backend` over `pg_stat_activity` for that `datname`, excluding its own connection), the same call the sibling `renameDatabase` already made and that `core/pull-manager.ts` and the `databases` command already made at their own call sites. Putting it inside `dropDatabase` rather than at the one restore call site means every present and future caller inherits it; the existing call-site terminations stay (they also cover MySQL/MariaDB) and are harmless twice. Covered by a real-engine integration test that holds an open session against the target database and then drops it; the test was verified to fail against the previous implementation with the exact "being accessed by other users" error.

## [0.62.9] - 2026-08-15

### Fixed

- **A branched or cloned Weaviate now serves its parent's data instead of coming up EMPTY.** Weaviate's raft store owns the schema and the shard-to-node assignments, keyed by the node name - and SpinDB derived that name from the port (`node-${port}`) while ALSO wiping `data/raft` whenever the bind:port identity changed between starts. A branch always lands on a new port, so it lost the raft store (the schema) and its objects sat inaccessible on disk. The node identity is now persisted in `.cluster-node-name` at the container-dir level: it rides along with a container-directory copy (`spindb branch`, `spindb clone`), so a branch keeps its parent's node name and loads the parent's raft store, while each instance still gossips alone (empty `CLUSTER_JOIN`, per-port gossip/raft binds). The wipe-raft-on-identity-change guard is retired - it silently emptied a database whenever its port moved - and `RAFT_ENABLE_ONE_NODE_RECOVERY=true` handles the advertise-address change instead (always single-node here, so it can never mask a real quorum). Legacy containers migrate on first start: if raft state exists, the old node name is recovered from the retired `.last-cluster-identity` tracker, so an existing database keeps its schema even across a later port change (previously the wipe destroyed it).

## [0.62.8] - 2026-08-15

### Changed

- **`spindb branch`, `spindb branch reset` and `spindb clone` now REFUSE CouchDB** instead of producing a copy that silently writes to the original. CouchDB 3.x is a cluster even as a single node and keeps its identity inside the data (`_nodes.couch` plus the `_dbs` shard map, which records the owning Erlang node per shard range), so a duplicated data directory duplicates the cluster: the two instances find each other over epmd, form one cluster, and the copy - owning no shards - proxies every read and write to the source. A document written to the copy reads back on the original. It fails silently, because the copy starts, `/_up` returns 200, and reads look correct precisely because they are the parent's data. Unlike the port and `database_dir` (re-asserted on start since 0.62.7), this cannot be repaired by editing a config file: CouchDB has no supported in-place node rename. The isolated path is to create a fresh container and replicate into it (`POST /_replicate`), which is the direction tracked in #275. The refusal is raised before anything is stopped, copied or removed: `createBranch` refuses before the source is stopped, and `resetBranch` refuses before either server is stopped and before the branch's data directory is deleted. `deleteBranch` is deliberately NOT guarded - deletion copies nothing, and a branch created before this refusal existed must still be removable.

## [0.62.7] - 2026-08-15

### Fixed

- **A branched CouchDB no longer opens the PARENT's data files.** `generateCouchDBConfig` writes `database_dir` and `view_index_dir` as ABSOLUTE paths, and a branch is a byte copy of the container directory, so a branched container's `local.ini` still named the source's data dir: two CouchDB nodes ran against one set of files. It looked healthy - the branch starts and `/_up` returns 200 - and only surfaced when reading a document through the branch, as `read_beyond_eof` on the parent's `_dbs.couch`. `patchCouchDBConfig` now takes `dataDir` (and optional `logDir`) and re-asserts those keys on every start, which also self-heals a container branched before this fix. Same class as the qdrant `storage_path` fix. Found while validating CouchDB for Layerbase Cloud's branching allowlist (tracker C-109); CouchDB stays off that allowlist until this ships and the validation is re-run.

## [0.62.6] - 2026-08-12

### Changed

- Bump `hostdb` to 0.39.0: adds TypeDB 3.12.2 (all platforms) and moves the TypeDB 3.x default to 3.12.2. Also picks up hostdb 0.38.4's release-pipeline hardening (no artifact changes) and the Redis 7.4.10 deprecation flag.

## [0.62.5] - 2026-08-10

### Fixed

- **Spawning an engine no longer discards your own `LD_LIBRARY_PATH` /
  `DYLD_FALLBACK_LIBRARY_PATH`.** `getLibraryEnv()` returned a bare
  `{ LD_LIBRARY_PATH: <binPath>/lib }`, and every call site spreads it over
  `process.env` (`{ ...process.env, ...getLibraryEnv(binPath) }`), so the
  caller's existing value was replaced rather than extended for MariaDB, Redis
  and Valkey child processes. Anyone relying on that variable to resolve their
  own libraries lost it for the spawned engine. The bundled `lib` directory is
  now PREPENDED, so it still wins while the caller's search path survives
  behind it.
- **`getWindowsDllEnv()` now prepends to `PATH` instead of appending.** It
  exists to make a bundled DLL resolve (InfluxDB's `python/python313.dll`),
  but appending loses to any same-named DLL already reachable on `PATH`. A
  stray `python313.dll` from another install would win, turning a clear
  missing-DLL failure into a harder-to-read version-mismatch one.

Both paths are covered by `tests/unit/library-env.test.ts`, including the
Windows separator (exercised directly through the extracted `prependPath`
helper, since `getWindowsDllEnv` early-returns off Windows and that branch
would otherwise never run in CI). The prepend assertion was verified to fail
against the previous implementation.

## [0.62.4] - 2026-08-06

### Changed

- **Pin `hostdb` to `0.38.3`** (was 0.36.0). Picks up the QuestDB bump from
  hostdb 0.37.0 and the thirteen-engine security + feature wave from hostdb
  0.38.0, plus the 0.38.1 metadata republish, the 0.38.2 QuestDB JRE fix and the
  0.38.3 Linux fixes for Qdrant and CouchDB. Nineteen new engine versions across
  thirteen engines; no version was removed, every prior version still resolves,
  and existing containers self-pin their stored full version, so nothing running
  is disturbed. The version-map wrappers rebuild from hostdb's bundled snapshot
  at load time, so no MAP edits were needed.

  **Pin `0.38.3`.** Every earlier release of this wave is unsafe to pin, each
  for a different reason:
  - `0.38.0` published to npm while four release workflows were still building,
    so its bundled `releases.json` snapshot is missing `valkey 9.0.5`,
    `redis 8.4.5`, `influxdb 3.10.5` and `mariadb 11.8.8`. On that snapshot
    `getReleaseInfo` returns null for those four and the binaries cannot be
    downloaded even though they are on R2.
  - `0.38.1` fixed the snapshot but still bundled an Adoptium Temurin **21** JRE
    with QuestDB 9.4.3 on darwin-arm64, darwin-x64 and linux-arm64, which cannot
    start it (see below).
  - `0.38.2` fixed the JRE but shipped two broken Linux artifacts: the Qdrant
    1.18.3 `linux-x64` build required `GLIBC_2.38`, so it failed its own
    `--version` verify on Ubuntu 22.04 (glibc 2.35) and inside the Docker E2E
    image, and CouchDB 3.5.2 `linux-x64` failed to start at all on both Ubuntu
    22.04 and 24.04. `0.38.3` reworks both: Qdrant `linux-x64` moves to the
    static musl asset, and CouchDB is rebuilt from the official Apache jammy
    package instead of a docker-extract that had inherited Debian 13's glibc
    2.41 and OpenSSL 3.5. Both rebuilt artifacts are verified booting on
    `ubuntu:22.04`.

  **Security fixes in this wave:**
  - **Valkey 9.0.5 and 8.0.10** - `CVE-2026-56684` (TLS use-after-free reachable
    by an authenticated client via `CLIENT KILL`) and `CVE-2026-63639` (corrupt
    stream RDB sharing a NACK across consumers, leading to RCE).
  - **Redis 7.2.15, 8.4.5 and 7.4.10** - `CVE-2026-66373` (a crafted stream
    `RESTORE` payload makes two consumers share a NACK, a use-after-free leading
    to RCE). 7.2.15 stays BSD-3-Clause, so the managed-service-safe line takes
    the fix without a license change.
  - **MongoDB 8.0.28, 8.2.12 and 7.0.39** - the July 2026 MongoDB security
    batch, including `CVE-2026-13072` and `CVE-2026-13074`.
  - **MySQL 8.4.11 and 9.7.2** - the July 2026 Oracle Critical Patch Update for
    the MySQL Server tree, including `CVE-2026-60311`.
  - **MariaDB 11.8.8** - `CVE-2026-44171`.

  **Also new:** QuestDB 9.4.3, TypeDB 3.12.1, Meilisearch 1.52.0, Qdrant 1.18.3,
  Weaviate 1.38.8, InfluxDB 3.10.5, SQLite 3.53.4, CouchDB 3.5.2.

  **Default patches shifted** so a bare major resolves to the fixed or newest
  patch: valkey `'9'` 9.0.4 to 9.0.5 and `'8'` 8.0.9 to 8.0.10; redis `'7'`
  7.2.14 to 7.2.15 and `'8'` 8.4.0 to 8.4.5; mongodb `'8'` 8.0.23 to 8.0.28 and
  `'7'` 7.0.34 to 7.0.39 (`'8'` deliberately stays on the 8.0 LTS line and is
  NOT pointed at 8.2.x); mysql `'8'` 8.4.9 to 8.4.11 and `'9'` 9.6.0 to 9.7.2;
  mariadb `'11'` 11.8.6 to 11.8.8 (the 10.11 line is untouched); questdb `'9'`
  9.2.3 to 9.4.3; typedb `'3'` 3.12.0 to 3.12.1; meilisearch `'1'` 1.43.1 to
  1.52.0; qdrant `'1'` 1.16.3 to 1.18.3; weaviate `'1'` 1.35.7 to 1.38.8;
  influxdb `'3'` 3.8.0 to 3.10.5; sqlite `'3'` 3.53.1 to 3.53.4; couchdb `'3'`
  3.5.1 to 3.5.2.

  The bundled snapshot matches the live registry, so the hostdb-sync integration
  test stays green.

### Fixed

- **QuestDB 9.4.3 now starts on darwin-arm64, darwin-x64 and linux-arm64**
  (via the hostdb 0.38.2 JRE fix). QuestDB 9.4.3's own `questdb.sh` launcher
  passes `--sun-misc-unsafe-memory-access=allow`, a flag that only exists on
  JDK 24 and newer, but hostdb 0.38.0/0.38.1 bundled an Adoptium Temurin **21**
  JRE for exactly those three platforms. The JVM refused the option and exited
  with `Unrecognized option: --sun-misc-unsafe-memory-access=allow` /
  `Could not create the Java Virtual Machine`, so a bare `spindb create questdb`
  would have failed on macOS the moment 9.4.3 became the default for major `9`.
  hostdb 0.38.2 bundles a JDK 25 JRE on those platforms. `linux-x64` and
  `win32-x64` use QuestDB's official `-rt-` runtime bundles, which always
  carried a correct JRE, and were never affected.

## [0.62.3] - 2026-07-24

### Fixed

- **File-based creates now honor the exact requested binary version.** DuckDB
  and SQLite creation ensure the resolved version before checking tools, and
  versioned binary lookup no longer accepts a differently versioned cached
  executable. This prevents a request for DuckDB 1.5.5 from recording 1.5.5
  metadata while silently running a cached DuckDB 1.4.x binary.

## [0.62.2] - 2026-07-24

### Changed

- **Pin `hostdb` to `0.36.0`** (was 0.35.0). Adds **DuckDB 1.5.5** and makes it
  the default for the `1` major: `defaults["1"]` now resolves to 1.5.5, so a bare
  `spindb create duckdb` (or `--db-version 1`) provisions 1.5.5 instead of 1.4.4.
  The 1.4 line stays fully supported (`1.4` still resolves to `1.4.4`), and
  existing containers self-pin their stored full version, so nothing on 1.4 is
  disturbed. The bundled snapshot matches the live registry, so the hostdb-sync
  integration test stays green.

## [0.62.1] - 2026-07-13

### Documentation

- Add a "Sponsored by Layerbase" banner to the README, with the Layerbase icon
  vendored to `assets/` and a link to [layerbase.com](https://layerbase.com).

## [0.62.0] - 2026-07-13

### Added

- **Prerelease (alpha/beta/rc) database support, starting with PostgreSQL
  19.0.0-beta.1.** hostdb now publishes prerelease binaries, and spindb can
  create containers from them without ever treating them as GA. The support is
  end to end:
  - **Exact-token resolution only.** A prerelease resolves only by its full
    token: `19.0.0-beta.1` resolves to itself, while `19` resolves to nothing
    (no bare-major key is created for a prerelease). GA majors are unaffected,
    so `18` still resolves to `18.4.0`. `SUPPORTED_MAJOR_VERSIONS` deliberately
    excludes the prerelease major `19`.
  - **Beta tag in the version picker.** The interactive create flow surfaces
    prerelease versions with a channel tag so users can opt in explicitly.
  - **Non-blocking create warning.** Choosing a prerelease prints a yellow
    caution (via stderr, so `--json` output stays clean) noting it is not
    recommended for production and that its data directory is not compatible
    with the GA release.
  - **Prerelease-aware binary verification.** PostgreSQL prerelease binaries
    self-report the upstream form (for example `19beta1`), which is matched
    against hostdb's canonical `19.0.0-beta.1` instead of failing the version
    check.
  - **Migration guard.** A prerelease counts as a supported value (identity
    map) so it is not flagged as outdated, but it exposes no GA migration
    target for its major, so nothing auto-upgrades onto or off of it.
  - **`prereleaseVersions` in `engines supported --json`.** PostgreSQL now
    reports `"prereleaseVersions": { "19.0.0-beta.1": "beta" }` alongside its
    unchanged `supportedVersions` major buckets (which still omit `19`).

### Changed

- **Pin `hostdb` to `0.35.0`** (was 0.34.1). Adds the PostgreSQL
  19.0.0-beta.1 prerelease entry and the `getReleaseType` /
  `listVersions({ includePrerelease })` surface the wrappers now consume. The
  bundled snapshot matches the live registry, so the hostdb-sync integration
  check passes against `registry.layerbase.host`.

## [0.61.7] - 2026-07-10

### Added

- **TypeDB 3.12 `loader` binary is now installed.** TypeDB 3.12 archives bundle a
  new top-level `loader/typedb_loader_bin` alongside the launcher, server, and
  console. spindb previously relocated only the launcher, server, and console at
  extract time and discarded the rest, so `typedb loader` errored with "loader
  was not included in this distribution." The binary manager now relocates
  `loader/` into `bin/loader/` (matching the launcher's expected relative path,
  `${TYPEDB_HOME}/loader/typedb_loader_bin`) whenever the archive contains it, so
  `typedb loader` works for 3.12+ containers. The relocation is conditional:
  TypeDB 3.8 and 3.11 archives do not ship a loader, and those extractions stay
  clean with no failure and no new warnings.
- The 3.12 `admin` tool (`admin/typedb_admin_bin`) is **deliberately excluded**.
  spindb disables the 3.12+ admin service (`adminConfigLines()` sets
  `enabled: false`), so the admin tool cannot connect to a spindb-managed server;
  shipping it would only present users a tool that always fails to connect. Users
  and databases continue to be managed through the console binary.

## [0.61.6] - 2026-07-10

### Changed

- Formatting-only release: applied `pnpm format` (prettier) across the repo to
  clear accumulated drift. No functional changes.

## [0.61.5] - 2026-07-10

### Fixed

- **TypeDB 3.12 clone / backup-restore now works on Windows.** TypeDB 3.12 moved
  the local admin service off the network onto an OS socket (UDS on Unix, a
  DACL-guarded named object on Windows) and made it **off by default**:
  `server.admin.port` was replaced by `server.admin.socket-path`. spindb still
  generated `admin: { enabled: true, port: <unique> }`, which 3.12 accepts for a
  single server but — because the `port` no longer selects a distinct endpoint —
  makes two concurrent containers collide on the same default admin socket. On
  Windows the second server exited early (`TypeDB process exited early (code: 0)`),
  breaking `clone` and backup/restore (both start a second server while the source
  is running); connection-refused (os error 10061) cascaded from there. spindb
  never uses the admin tool (users/databases go through the console binary), so
  the admin block is now version-gated: **3.11.x** keeps its unique TCP admin
  port, **3.12+** explicitly disables the admin service (matching the vendor
  default), and pre-3.11 still omits the block. Fixes the `TypeDB 🪟 Win x64`
  clone/backup-restore integration failures.

### Changed

- **Pin `hostdb` to `0.34.0`** (was 0.33.5). Adds **TypeDB 3.12.0** and makes it
  the default for the `3` major: `defaults["3"]` now resolves to 3.12.0, so new
  `typedb 3` containers provision the current release instead of 3.11.5. TypeDB
  **3.11.5** is deprecated in hostdb (hidden from discovery) but remains fully
  resolvable and downloadable for existing containers. The TypeDB version-map
  wrapper rebuilds from hostdb's bundled snapshot at load time, so no MAP edits
  were needed; `TYPEDB_VERSION_MAP["3"]` is now `3.12.0`. `pnpm test:hostdb-sync`
  and the unit suite pass against the new snapshot.

## [0.61.4] - 2026-07-07

### Fixed

- **`spindb branch` now works for DuckDB (and any file-based engine) when the
  engine is passed explicitly.** Branching a DuckDB container failed
  deterministically with `Failed to read branched container config`:
  after cloning the backing file and registering the new entry,
  `branch-manager` reads the config back via
  `containerManager.getConfig(name, { engine })`, but that engine-scoped
  lookup only special-cased SQLite. DuckDB fell through to the filesystem
  `container.json` path, which never exists for a file-based engine, so
  `getConfig` returned `null` and the branch aborted. SQLite branched fine
  purely because it was the one engine handled. `getConfig` (and the matching
  `exists`) now resolve both file-based engines from their registry when an
  engine is specified. Surfaced via Layerbase cloud branching of DuckDB
  databases; also affected `branch reset` for DuckDB.

### Fixed

- **QuestDB create no longer fails with EROFS on a read-only binary store.**
  `QuestDBEngine.ensureBinaries` runs `postExtract()` even when binaries are
  already installed (the cached path), and `postExtract` chmod-ed
  `questdb.sh` unconditionally. On hosts that mount a shared binary store
  read-only at `~/.spindb/bin` (e.g. Layerbase cloud user containers), that
  chmod threw `EROFS` even though the script was already `0o755`, failing
  every QuestDB create. Post-extract setup is now a no-op against an
  already-correct read-only store: the new shared `ensureExecutable()`
  helper (`core/fs-error-utils.ts`) skips the chmod when the executable bits
  are already set, tolerates `EROFS`/`EPERM`/`EACCES` only when an
  `access(X_OK)` check confirms the file is executable, and fails loudly
  otherwise. Engine-agnostic: any engine needing post-extract exec bits
  should use the same helper.

## [0.61.2] - 2026-07-04

### Fixed

- **Interactive version picker no longer says "(1 versions)".** In the create
  wizard's major-version list, the count label is now pluralized correctly, so
  a major with a single available build reads "(1 version)" instead of
  "(1 versions)". Most visible on pre-v1 engines, which commonly have just one
  build available.

## [0.61.1] - 2026-07-04

### Changed

- **Licensing:** standardized the commercial-licensing language in `LICENSE`.
  The PolyForm Noncommercial 1.0.0 grant is unchanged; the commercial-use
  notice now explicitly enumerates commercial use (commercial
  products/services/SaaS, internal for-profit operations, and using the
  software, its source, or its output to train, fine-tune, evaluate, or
  retrieval-augment AI/ML models, systems, or agents for any for-profit
  purpose), states that a one-time commercial license fee applies, and lists
  the licensing contact as bob@layerbase.com.

## [0.61.0] - 2026-06-29

### Added

- **`spindb start --memory-budget-mb <n>`**: set or update a container's memory
  budget on start (0 clears it), persisted like `--bind`. Complements
  `create --memory-budget-mb` so an existing database can be brought under (or
  out of) a budget by restarting it, no recreate needed. The engine applies it
  on that start and every future start.

## [0.60.0] - 2026-06-29

### Added

- **`spindb create --memory-budget-mb <n>`**: a soft memory budget (MB)
  persisted on the container and re-applied on every start. Engine-agnostic seam
  (`core/memory-budget.ts`): MySQL turns off `performance_schema` and shrinks the
  InnoDB buffer pool; MariaDB trims its InnoDB buffer pool and Aria pagecache;
  other engines run at their defaults (no-op). Lets a caller run MySQL-family
  databases lean - a default MySQL measured ~547 MB RSS vs ~169 MB for MariaDB,
  the difference being `performance_schema` (MySQL ships it on, MariaDB off).

## [0.59.1] - 2026-06-23

### Fixed

- **Updated Publishing Docs** to explain the re-publish command that needs to be run locally.


## [0.59.0] - 2026-06-18

### Added

- **Migrate a Redis or Valkey database from a `redis://`/`rediss://` connection string** via `restore --from-url`, the same way the Postgres/MySQL paths work (any provider: Upstash, ElastiCache, self-hosted, or another spindb container). A new dependency-free RESP2 client (`engines/redis/resp-client.ts`) does a binary-safe `SCAN` + `DUMP`/`PTTL` -> `RESTORE` copy streamed straight into the running target, so every type and TTL is preserved and binary keys/values round-trip exactly. We speak RESP directly because `redis-cli` cannot move binary `DUMP` payloads and the `--rdb`/`BGSAVE` snapshot shortcut is blocked on Upstash and most managed Redis. `DUMP`/`RESTORE` is version-locked, so the target engine version must be at least the source's; a version mismatch surfaces an actionable error instead of a raw checksum error.

## [0.58.6] - 2026-06-17

### Fixed

- **MongoDB backup/restore now authenticate correctly regardless of where the auth user lives (`<database>` vs `admin`).** `mongodump`/`mongorestore` always built their connection with `authSource = savedCreds.database || 'admin'`, i.e. they authenticated against the TARGET database. That is correct for a spindb-created mongo (spindb's `createUser` puts the user in `<database>`), but WRONG when an external provisioner creates the root user in `admin` - e.g. Layerbase Cloud runs `MONGO_INITDB_ROOT` (`root@admin`; its connection strings use `?authSource=admin`). Against such a deployment every delegated `mongodump`/`mongorestore` failed `AuthenticationFailed`. Two-part fix so spindb is correct in BOTH environments, with the caller able to say which:
  - **Explicit contract:** `UserCredentials` gains an optional `authSource`, persisted as `DB_AUTH_SOURCE` in the credential file. A caller that provisions the user outside `<database>` (the cloud) sets it to `admin`, and backup/restore authenticate against it with no guessing. When unset (a normal local `spindb create`), behavior is unchanged.
  - **Fallback:** when `authSource` is not set, backup/restore try `<database>` then `admin`, retrying ONLY on an authentication failure (`resolveMongoAuthSources` / `isMongoAuthError`). This keeps local spindb mongos correct by default AND makes an already-provisioned cloud mongo (whose credential file predates the field) work with no backfill. MongoDB has no failed-auth lockout, so the extra attempt is safe.
  - `getLocalAuth` (the mongosh/console path) also honors the explicit `authSource`.
  Found by the Layerbase Cloud e2e canary running REAL mongodb (the restore-drill SKIPs mongo under SSPL and had only proxied it via FerretDB, which authenticates differently).

## [0.58.5] - 2026-06-17

### Fixed

- **CouchDB: the readiness WRITE probe authenticated with the `admin:admin` DEFAULT and retried ~60x, tripping the brute-force lockout. This was the ACTUAL root cause of the `403 "Account is temporarily locked"` (0.58.1-0.58.4 each fixed a contributing factor but not this).** `waitForReady`'s write probe (`PUT /spindb_writeprobe`, plus its DELETE) called `couchdbApiRequest` WITHOUT an auth argument - which defaults to `{username: 'admin', password: 'admin'}`. CouchDB is initially created with the `admin:admin` default, so the FIRST start's probe succeeds; but once a deployment rotates `[admins]` to a real password (Layerbase Cloud patches it out-of-band, then restarts), the probe's `admin:admin` PUT is a FAILED auth for `admin`. The probe retries every 500ms for up to 30s, so ~60 failed auths pile up on the restart and trip CouchDB's brute-force protection - which then rejects even the CORRECT credentials for the lockout window, breaking a backup/restore that runs right after create. The probes now use the database's SAVED admin credentials (which are written together with the `[admins]` password, so they match), and `waitForReady` treats a 401/403 on the write probe as "node is up and auth-gating" (ready) instead of retrying. Net effect: zero failed `admin` auths during startup, so the account is never locked. Confirmed by a real-engine local reproduction: rotating a running couchdb's `[admins]` password and then issuing ~60 `admin:admin` PUTs (what the old probe did) produces the exact `403 "Account is temporarily locked"`, while the rotated credentials authenticate cleanly across a stop/start with the fix. Found by the Layerbase Cloud restore-drill.

## [0.58.4] - 2026-06-16

### Fixed

- **CouchDB: the start-time admin-auth probe tripped CouchDB's brute-force lockout when credentials are managed out-of-band - removed it.** `start` gated readiness on BOTH the anonymous `waitForReady` (`/_up` + a read probe + a write probe) AND an authenticated `waitForAdminReady` (`GET /_all_dbs` with the saved admin creds). When a deployment patches `[admins]` out-of-band (Layerbase Cloud writes the saved credential file and then patches `local.ini` to the per-database password in a different step), the admin probe races that write: on at least one of the several starts during provisioning it authenticates with a password that does not yet match `local.ini` and gets a 401. Across the create + bind-restart + post-patch restart (and again on container recreation), those failures accumulate and trip CouchDB's brute-force protection, which then returns `403 "Account is temporarily locked due to multiple authentication failures"` for the lockout window - long enough to break a backup/restore that runs right after create. The 0.58.1/0.58.2 "stop retrying on 401/403" mitigations reduced but could not eliminate this (one failed auth per start still accumulates). Readiness now uses the anonymous `waitForReady` ONLY - CouchDB is configured with `require_valid_user = false`, so the anonymous read+write probes fully confirm the node is serving, and the admin password (managed by the deployment) is never probed at start. This removes every spindb-originated failed auth, so the account is never locked. Found by the Layerbase Cloud restore-drill.

## [0.58.3] - 2026-06-16

### Fixed

- **CouchDB: `spindb start` appended a duplicate `[admins]` entry, tripping CouchDB's brute-force lockout.** `patchCouchDBConfig` re-asserts the admin on every start by regenerating local.ini. Its section-matching regex (`/\[admins\][\s\S]*?(?=\n\[|$)/m`) used the `m` flag, so `$` matched end-of-LINE and the pattern captured only the `[admins]` HEADER, not the section body. It then appended a fresh `admin =` line instead of replacing the existing one - leaving TWO conflicting admin passwords. A deployment that manages the admin password out-of-band (Layerbase Cloud rotates it to a per-database password) ends up with spindb's password AND the cloud's; CouchDB authenticates against the wrong one, and after a few failed logins returns `403 "Account is temporarily locked due to multiple authentication failures"`, breaking backup/restore. `patchCouchDBConfig` now PRESERVES an existing admin entry (it is the source of truth) and only writes the managed admin when none exists - the admin is set once at create (`generateCouchDBConfig`) and never re-asserted on later starts. Found by the Layerbase Cloud restore-drill; covered by a new `couchdb-config-patch` unit test.

## [0.58.2] - 2026-06-16

### Fixed

- **TypeDB restore failed with `[DBC6] Database '...' already exists` because the restore CLI pre-created the database before TypeDB's `database import` (which creates it itself).** Unlike every other engine, TypeDB's restore command (`typedb console ... database import <db> <schema> <data>`) creates the target database as part of the import, so the CLI's own `createDatabase` step left a database for `import` to collide with. Added a `restoreCreatesDatabase(engine)` capability (`RESTORE_CREATES_DATABASE_ENGINES`, currently just TypeDB); the restore CLI now skips its `createDatabase` call for those engines. The destructive `DROP DATABASE` still runs first (so a re-restore starts clean) and the drop-on-failure rollback still applies (a failed import rolls back the partially-imported database), so this is a targeted skip of the redundant pre-create, not a change to restore safety. Found by the Layerbase Cloud restore-drill.

- **TypeDB `createDatabase` / `dropDatabase` authenticated with the hardcoded `admin`/`password` default instead of the database's saved credentials.** Every other TypeDB console operation (`backup`/`database export`, `restore`/`database import`) already loads the saved credentials, but these two console calls passed no auth and so always used the built-in default. When the admin password has been rotated out-of-band (Layerbase Cloud rotates it to a per-database password during setup), the default no longer authenticates and both ops fail with a generic "Failed to drop database" / "Failed to create database" - which broke restore's drop+recreate step on a credential-rotated TypeDB. Both now load the saved credentials via the same `loadCredentials(...)` path as backup/restore. Found by the Layerbase Cloud restore-drill.

- **CouchDB admin readiness probe also treats 403 as terminal** (follow-up to 0.58.1). The brute-force-lockout fix stopped retrying on 401; 403 is the status CouchDB returns once the account is ALREADY locked (e.g. locked by a prior run before the probe starts), so it must end the retry loop too - otherwise the probe keeps hammering the locked account and extends the lockout. The probe now returns "ready" on 401 or 403.

## [0.58.1] - 2026-06-16

### Fixed

- **CouchDB: stale admin-credential health probe could brute-force-lock the account, breaking restore.** On start, `waitForAdminReady` polled `GET /_all_dbs` with spindb's saved admin credentials every 500ms for up to 30s. When a deployment patches CouchDB's `[admins]` in `local.ini` out-of-band and restarts (as Layerbase Cloud does for per-database credentials), spindb's saved creds no longer match, so each poll is a 401 - ~60 failed authentications in 30s, which trips CouchDB's brute-force protection and "temporarily locks" the admin account. The CORRECT credentials then also get 401/403 for the lockout window, so a subsequent backup/restore fails. The probe now treats a 401 as a definitive "node is up, credentials managed elsewhere" answer and stops immediately (anonymous `/_up` already confirmed readiness) instead of hammering until lockout. Found by the Layerbase Cloud restore-drill.

### Added

- **`restore --into-existing`: non-destructive, in-place restore.** Restores a backup INTO an existing database without dropping/recreating it, so it is safe to run against a live database with open connections (a connection pooler, a health monitor). The destructive `DROP DATABASE` + recreate lives in the restore CLI, not the per-engine restore; `--into-existing` skips the drop, the recreate, AND the drop-on-failure rollback (a failed in-place restore must never drop the caller's data), and passes object-level clean so the result REPLACES the contents rather than merging into them. Gated to an engine allowlist that only includes engines proven to replace-in-place (never a silent merge): **postgresql, mysql, mariadb, mongodb, ferretdb, cockroachdb, clickhouse, questdb** (the wire/HTTP engines). PostgreSQL gained `pg_restore --clean --if-exists` support (via a pure, unit-tested `buildPgRestoreCommand`); mysql/mariadb self-clean via the dump's `DROP TABLE IF EXISTS`; cockroachdb/clickhouse/questdb use their existing per-table `clean`; mongodb/ferretdb use the default `mongorestore --drop`. Each engine has a real-engine integration round-trip test (back up, insert a row/doc not in the backup, restore into the existing DB, assert the extra is gone and the database was never dropped). Additive: the existing drop-and-recreate restore is unchanged when the flag is absent. The file-swap engines (redis/sqlite/duckdb/qdrant/meilisearch/weaviate/tigerbeetle/libsql) and the additive REST engines (surrealdb/typedb/influxdb/couchdb) are intentionally NOT yet in the allowlist - they need a different restore path and are tracked as follow-ups.

### Fixed

- **MongoDB could not restore an uncompressed (`archive-plain`) backup - including its own.** `mongorestore`'s restore detected the uncompressed mongodump archive magic (`0x8199e26d` -> `6d e2 99 81` on disk) as an `'unknown'` format and defaulted to `--archive --gzip`, failing with `gzip: invalid header` on the non-gzipped file. Restore now recognizes the archive magic as an uncompressed archive (no `--gzip`), and the `'unknown'` fallback no longer adds `--gzip` (a gzipped archive is reliably caught by its `1f 8b` magic). FerretDB's restore was already correct here; it gained the same explicit magic check for symmetry. **This makes MongoDB and FerretDB backups fully interchangeable** (a backup from either restores into the other), proven by a new real-engine `mongo-ferret-interop` integration test that round-trips `archive-plain` in BOTH directions, plus a unit regression test for the format detection. Found while adding that interoperability test.

## [0.57.0] - 2026-06-15

### Added

- **`archive-plain` backup format for MongoDB and FerretDB (uncompressed single-file archive).** `mongodump --archive=<file>` WITHOUT `--gzip`. The existing `archive` format (gzipped) stays the default, so nothing changes for current callers. The new format exists for consumers whose restore path runs a plain `mongorestore --archive` (no `--gzip`) and therefore cannot read a gzipped archive - notably Layerbase Cloud, whose legacy restore command and existing stored backups are uncompressed. Restore is unaffected: `detectBackupFormat` already sniffs the gzip magic bytes and restores compressed or plain archives transparently. Verified end-to-end: `--format archive` produces a gzipped file (magic `1f8b`), `--format archive-plain` produces an uncompressed mongodump archive.

## [0.56.0] - 2026-06-15

### Added

- **`engines supported --json` now surfaces `dataSubdir` and `auxPorts`.** These engine-config facts (the per-engine data subdirectory, and each engine's static auxiliary-port offsets) were previously hand-mirrored by downstream consumers and could drift. They are now exposed from spindb as the single source of truth: `dataSubdir` was already in `engine-defaults`, and `auxPorts` is a new `EngineDefaults` field listing fixed offsets from the primary port (cockroachdb HTTP UI +1; qdrant gRPC +1; questdb HTTP/HTTP-min/ILP-TCP +188/+191/+197; weaviate gRPC/gossip/cluster-data/RAFT/RAFT-internal-RPC +1/+100/+101/+200/+201). Offsets are verified against each engine's start config. TypeDB is intentionally excluded because its HTTP-API offset is runtime-configurable via `SPINDB_TYPEDB_HTTP_OFFSET`. Additive only - no existing JSON field changed - so existing consumers (the desktop app, Layerbase Cloud) keep working.
- **Credential-generator conformance tests.** `core/credential-generator.ts` previously had no tests. Added a conformance suite asserting the shared credential spec (alphanumeric, fixed length, no shell/SQL/URL-dangerous characters) plus generator mechanics (length, charset, uniqueness), mirroring the equivalent suite in Layerbase Cloud so the two security-sensitive generators cannot re-drift.

### Fixed

- **`create --no-start` no longer aborts when an engine's client tool is missing (C-009).** Client tools (psql, sqlite3, mongosh, ...) are only needed to start and connect to a database, not to prebake its on-disk data dir, so `--no-start` now skips the client-tool check. The server-binary download (`ensureBinaries`) still runs, so data-dir init is unaffected. This lets a Docker image prebake a file-based engine before its client tool is fetched. Verified end-to-end: `create --engine sqlite --no-start --json` succeeds with sqlite3 absent from PATH.

### Changed

- **Standard generated credential length 20 -> 24, plus rejection sampling.** `generateCredentials` now produces a 24-character password (via a new `DEFAULT_PASSWORD_LENGTH` constant the other DB-password call sites also use), matching Layerbase Cloud and ADR-001. `generatePassword` now uses rejection sampling to eliminate the small modulo bias the previous implementation documented as "acceptable." Existing stored credentials are unaffected; only newly generated passwords change.

## [0.55.4] - 2026-06-07

### Added

- **TigerBeetle: opt-in grid-cache cap via `SPINDB_TIGERBEETLE_CACHE_GRID`.** TigerBeetle preallocates its grid cache; the default (even with `--development`) is ~1.5 GiB resident, which OOM-kills small or shared containers — e.g. Layerbase Cloud's 2 GiB per-user container, where TB coexists with other databases. When `SPINDB_TIGERBEETLE_CACHE_GRID` is set to a valid size (e.g. `512MiB`), it is passed through to `tigerbeetle start --cache-grid`. Unset → behavior is unchanged (no regression for desktop or existing callers); the value is format-validated (`/^\d+(KiB|MiB|GiB)$/`) so a bad env value can't break `tigerbeetle start`. A consolidated TigerBeetle alpha-workarounds audit note was added alongside the change. Tested locally: with the env set the running process gets `--cache-grid=256MiB` and RSS stays bounded; without it no flag is added (uncapped RSS climbs past 600 MB toward ~1.5 GiB).

## [0.55.3] - 2026-06-06

### Changed

- **CI: move the remaining GitHub Actions off the deprecated Node 20 runtime.** A prior pass bumped `actions/checkout`/`setup-node` to v6, but several actions were still on Node 20: `pnpm/action-setup@v4 -> v6`, `actions/cache@v4 -> v5`, `actions/github-script@v7 -> v9`, `docker/setup-buildx-action@v3 -> v4`, `docker/setup-qemu-action@v3 -> v4`. This clears the "Node.js 20 actions are deprecated" warnings entirely.
- **Pin `hostdb` to `0.33.5`** (was 0.33.4). Picks up hostdb's latest release; it's a CI-only maintenance bump on the hostdb side with no package-content change (same resolved versions / `releases.json`), so this is dependency hygiene only - no behavior change.

## [0.55.2] - 2026-06-06

CI, test, and dependency maintenance — no change to resolvable versions or binaries.

### Added

- **Qdrant branch-start regression test.** A new integration test in the `test-qdrant` job branches a running Qdrant container and asserts the branch server actually starts and serves the source's data on its own port. This locks in the 0.55.0 fix where a branched Qdrant inherited the source's absolute `storage_path` and failed to boot — the bug previously shipped without a CI guard.

### Changed

- **Bumped `hostdb` `0.33.2 → 0.33.4`.** Picks up hostdb's own CI/build improvements (its Node-20→24 runner move in 0.33.3 and parallelized `releases.json` build in 0.33.4). The bundled `databases.json` / `releases.json` / `downloads.json` are byte-identical to 0.33.2, so there is no change to resolvable versions or binaries; `pnpm test:hostdb-sync` and the full unit suite pass against the new snapshot.
- **Dropped the `macos-15-intel` (darwin-x64) leg from the CockroachDB CI job.** It was the most expensive macOS-Intel engine run on GitHub's scarcest, queue-forming runner. CockroachDB stays covered on macOS ARM64, Linux, and Windows, and the darwin-x64 binary is still validated by the other Intel engine jobs.
- **Corrected the rename/clone and clickhouse-rename CI matrix comments** to match the code: `clone` uses a full `fs.cp` copy (not copy-on-write), `rename` has no macOS-specific branch (only a Windows `EBUSY` retry plus an `EXDEV` cross-filesystem fallback), and ClickHouse `config.xml` path regeneration depends on Node `path.join` + literal forward slashes rather than being "platform-agnostic POSIX logic." The CoW/reflink path is covered separately by `zfs-reflink.yml`.
- **Bumped `actions/checkout` and `actions/setup-node` from `v4` to `v6`** across all workflows, moving the GitHub Action runtime off the deprecated Node 20 onto Node 24 (matching layerbase-desktop). The `node-version` that actually runs spindb (`22`, plus `24` for the OIDC publish job) is unchanged.

### Removed

- **`ci-full.yml`.** It was a manually-synced duplicate of `ci.yml` that had already drifted (it was missing the `test-libsql` job). `ci.yml` already runs the full matrix on PRs to `main` and supports manual `workflow_dispatch`, so nothing is lost.

## [0.55.0] - 2026-06-06

### Added

- **`spindb branch create --path <path>`** for file-based engines (SQLite/DuckDB): writes the branch's backing file to an explicit path (creating its parent dir if needed) instead of the default container dir. Lets an embedding host that serves SQLite/DuckDB through a shim (e.g. layerbase-cloud's pgsqlite/duckgres) place the branch file exactly where the shim looks. `--path` is rejected for server engines, and refuses to write onto an existing file (so it never clobbers a pre-existing or source file).

### Fixed

- **Qdrant branches now start + serve.** On start, `patchQdrantConfig` re-points `storage_path`/`snapshots_path` at the container's own dirs. Previously a branched Qdrant inherited the source's absolute storage path (the cloned config was only port-patched), so it opened the source's (locked) storage and timed out starting — leaving the branch stopped (and, in an embedding host, rolled back).
- File-based branch creation no longer removes the **target directory** on copy failure when an explicit `--path` is given — it removes only the file it wrote (the directory may be shared, e.g. the user's home dir).

## [0.54.2] - 2026-06-06

### Changed

- **Pin `hostdb` to `0.33.2`.** hostdb 0.33.2 disables MySQL **8.4.3** (`enabled: false`) - it is superseded by 8.4.9 (the current 8.4 LTS patch, a minimal build). The MySQL version-map wrappers rebuild from hostdb's snapshot, so 8.4.3 is automatically dropped from the resolvable/listed versions; `'8.4'` continues to resolve to 8.4.9. No functional change to any other version.

## [0.54.1] - 2026-06-05

### Changed

- **Pin `hostdb` to `0.33.1`.** Picks up the re-hosted MySQL 8.4.9 and 9.6.0 `linux-x64` binaries, now MySQL's official `-minimal` build (~872 MB → 135 MB and ~1042 MB → 138 MB). Same `mysqld`/`mysql`/`mysqldump`/`mysqladmin` binaries and the same resolved versions — only the `linux-x64` download payload shrinks. Verified end-to-end (`spindb create → seed → backup → restore`) against the minimal build.

## [0.54.0] - 2026-06-03

### Added

- **Configurable TypeDB HTTP-port offset (`SPINDB_TYPEDB_HTTP_OFFSET`).** TypeDB binds its HTTP API at the gRPC port plus an offset, defaulting to 6271 (so the stock 1729 gRPC maps to TypeDB's default 8000 HTTP). Set `SPINDB_TYPEDB_HTTP_OFFSET` to a positive integer to move it — a host that publishes a fixed port block (e.g. a managed cloud) can put the HTTP port at a small in-block offset so it's reachable directly on the host instead of through a container shell. The default is unchanged, so local and desktop usage is unaffected. All HTTP-port derivations — `config.yml` generation, the start-time port-availability guard, the status `/health` probe, the HTTP query client, and `spindb ports` — go through a single helper so they stay consistent under an override, and the offset is read fresh on every start.

## [0.53.0] - 2026-06-03

### Added

- **TypeDB queries return structured conceptRows over the HTTP API.** Structured callers (`spindb query --json`, the desktop/cloud consoles) now run TypeDB 3.x queries through its HTTP `/v1/query` API and get back **conceptRows** — entities, attributes, and types as JSON objects — instead of the console's text dump, matching the result shape the managed cloud already renders. A new `QueryOptions.structured` flag (set by `--json`) gates the path; the human table output (no `--json`) stays on the console text, byte-for-byte unchanged. Falls back to the console on any transport/availability failure, and genuine query errors (bad TypeQL, type-inference) surface instead of being retried. TypeDB-only — `executeQuery` is per-engine, so no other engine is affected.

## [0.52.0] - 2026-06-03

### Added

- **TypeDB 3.11.5** (via hostdb 0.33.0). `defaults["3"]` now resolves to 3.11.5, so new `typedb 3` containers provision the current release. TypeDB 3.11 raised the network protocol version from 7 to 8, so the previously bundled 3.8.0 (protocol 7) could not interoperate with current TypeDB 3.11.x servers/drivers. 3.8.0 remains resolvable + downloadable for existing containers (deprecated in hostdb).

### Fixed

- **TypeDB start no longer adopts a foreign server on the port.** `start()` previously decided the server was up using only `GET /health`, so if a different TypeDB process already held the gRPC/HTTP port (e.g. a developer's own TypeDB on the default 1729 / 8000), spindb's console silently talked to *that* server. Combined with the old 3.8.0 (protocol 7) vs current 3.11.x (protocol 8) split, this surfaced as opaque "incompatible driver version" errors. Now: a **pre-spawn port guard** refuses to start when the port is already in use (reporting the occupant), a **post-spawn PID-ownership check** confirms the listening process is the one spindb launched, and **`waitForReady()` / `status()` verify `GET /v1/version`** matches the container's expected version before reporting ready/running.
- **Multiple TypeDB 3.11+ containers can run concurrently.** TypeDB 3.11 added a mandatory localhost admin port that defaults to a fixed 1728 for every server, so a second 3.11 container failed to bind it. spindb now writes a unique per-container `server.admin` port (derived from the container port) for 3.11+, and includes it in the start-time port guard. Containers < 3.11 are unaffected (no `server.admin` block, so existing 3.8.x configs stay valid when regenerated).

### Changed

- Bumped `hostdb` 0.32.0 → 0.33.0.

### Fixed

- **TypeDB `spindb query` now picks the right transaction type (schema / write
  were impossible before):** the TypeDB `executeQuery` path — what `spindb query`
  runs — hardcoded `transaction read`, so every schema query (`define` /
  `undefine` / `redefine`) failed with `[TSV8]` and every data write (`insert` /
  `delete` / `update` / `put`, including `match …; insert (…) isa rel;` relation
  pipelines) failed with `[TSV9]`. Only read queries worked. `executeQuery` now
  detects the required transaction type from the whole query buffer and opens a
  `schema`, `write`, or `read` transaction accordingly (committing for
  schema/write, closing for read). This unblocks creating schema and data —
  including relations — through `spindb query` (and any GUI built on it, e.g.
  Layerbase Desktop).
- The detection lives in a new shared `detectTypedbTxType()` helper
  (`engines/typedb/cli-utils.ts`): `define`/`undefine`/`redefine` → schema, a
  data-mutation clause (`insert`/`delete`/`update`/`put`) anywhere → write,
  otherwise read. It scans the full buffer (not just the leading keyword) so a
  `match … insert` pipeline is correctly classified as a write, and strips `#` /
  `//` line comments and string literals first (so a keyword inside a value like
  `has title "define the roadmap"` doesn't cause a false match). `runScript`
  (`spindb run`) now uses the same helper,
  so `spindb run` and `spindb query` classify identically (and `run` gains
  `redefine`/`update` recognition plus pure-read detection it lacked before; an
  explicit `transactionType` still overrides). The logic mirrors
  layerbase-cloud's `detectTypedbTxType` and the two are kept in lockstep.
- **TypeDB `spindb query -d <database>` is now honored.** TypeDB's `executeQuery`
  read only the container's default database and ignored the `-d` / `--database`
  flag, so queries always ran against the default. It now uses
  `options.database || container.database`, matching every other engine.

## [0.51.6] - 2026-06-02

### Fixed

- **libSQL start no longer attempts (and fails) to "create database":** `spindb
  start` unconditionally called `engine.createDatabase()` to ensure the target
  database exists, but single-database engines — libSQL, SQLite, Redis, Valkey,
  QuestDB, TigerBeetle, DuckDB — reject it because the instance/file IS the
  database. For libSQL this surfaced `✖ Failed to create database "<name>"` plus a
  `createDatabase error` log on every start/wake, and callers that scrape start
  output (e.g. the cloud setup-database.sh wake/migration path) read it as a
  failure signal. The call is now gated on `canCreateDatabase(engine)`, so
  single-database engines skip it entirely — a clean start with no spurious error.

## [0.51.5] - 2026-06-02

### Fixed

- **Branching on ZFS (follow-up to 0.51.4):** `spindb branch` still silently fell
  back to a full byte copy on ZFS hosts. The `sync -f` added in 0.51.4 flushes the
  file but does **not** force the block-clone-ready transaction group — only
  `zpool sync` does, which an unprivileged container can't run. So
  `cp --reflink=always` kept losing the race to ZFS's txg commit, failing with
  `EAGAIN` ("Resource temporarily unavailable") and producing `method: "copy"`
  instead of `"reflink"` — defeating instant branching, the whole point of a ZFS
  host. The reflink is now retried across the txg-commit window (~5s); a genuine
  no-reflink-support failure (e.g. `ENOTSUP` on ext4) still falls back to a full
  copy immediately. Verified on a ZFS host (a retry loop succeeds once the txg
  commits and `feature@block_cloning` activates).

## [0.51.4] - 2026-05-30

### Fixed

- **Branching on ZFS:** `spindb branch` now flushes the source filesystem
  (`sync -f`) before attempting a reflink on Linux. ZFS block cloning refuses to
  clone a source whose blocks aren't on disk yet, returning `EAGAIN` — which made
  `cp --reflink=always` fail and silently fall back to a full byte copy. Syncing
  first lets the reflink proceed, so a branch on a ZFS volume is the intended
  instant copy-on-write (`method: "reflink"`) instead of a hidden full copy.

## [0.51.3] - 2026-05-30

### Fixed

- **Branching:** a full (non-reflink) branch copy no longer fails on socket or
  FIFO files inside a data directory — e.g. a running PgBouncer's `.s.PGSQL`
  unix socket in a Postgres data dir. These ephemeral runtime files are now
  skipped (the branch's own processes recreate them on start) instead of
  aborting the whole copy with `ERR_FS_CP_SOCKET`.

## [0.51.2] - 2026-05-29

### Fixed

- **Branching (and cloning) no longer reuses the source container's port.** To take a consistent snapshot, a running source is briefly stopped before its data dir is copied. Port allocation for the new container only excluded the ports of *running* containers, so the source's just-freed port could be handed to the branch/clone; the source then restarted and reclaimed it, leaving the new container unable to start (`started: false`, e.g. "pg_ctl ... could not start server"). `copyContainerData` now passes the source's own port through a new `excludePorts` option to the allocator, so a copy is never assigned the source's port regardless of the source's transient running state. Branching with an explicit `--port` was already unaffected.

## [0.51.1] - 2026-05-29

### Added

- **`spindb branch` documented in CHEATSHEET.md** — a new Branch (copy-on-write) section covering create/list/info/reset/rename/delete plus the git-driven workflow; `branch` also added to the remote-not-supported list.
- **Interactive menu manages branches end-to-end.** A new top-level **Branches** view renders the lineage tree and lets you drill into any branch to manage it; and, when a repo is git-branch-configured, a **Git branching** view shows status (base, stable port, current branch, active DB, hook state) and offers sync / prune / hook install-uninstall. The per-container **Delete** is now branch-aware — deleting a container that has child branches prompts to cascade instead of silently orphaning them. The tree renderer is shared between `spindb branch list` and the menu.
- **docs/BRANCHING-INTEGRATION.md** — a concrete integration playbook for layerbase-desktop and layerbase-cloud: which `spindb branch` commands to wrap, the `POST /v1/databases/:id/branch` endpoint shape, port allocation, and the copy-on-write filesystem requirement for instant cloud branches.

## [0.51.0] - 2026-05-28

### Added

- **Database branching (`spindb branch`) — Neon/Vercel-style copy-on-write forks, local, for every engine.** A branch duplicates a container's data directory via a filesystem reflink/clonefile (APFS on macOS; Btrfs / XFS-reflink / ZFS on Linux), so it's effectively instant and shares disk blocks with its source until the two diverge. Where the filesystem can't do copy-on-write (ext4, NTFS) it transparently falls back to a full copy; `--json` reports `"method": "reflink"` vs `"copy"` either way. A running source is handled with an automatic stop → snapshot → restart cycle so the snapshot is consistent and downtime is minimal; file-based engines (SQLite/DuckDB) clone the backing file with no server involved. Branches record their parent and form a lineage tree.
  - New commands: `spindb branch <source> [name]` (create; `--no-start`, `--port`, `--json`), `branch list` (lineage tree, `--json`), `branch info`, `branch reset` (discard a branch's changes and re-fork from the parent's current state), `branch rename` (repoints children), and `branch delete` (`--cascade` to delete a subtree; refuses to orphan children otherwise).
  - Lineage surfaces across the CLI: `spindb info` shows **Branched From / Branched At / Git Branch**, and `spindb list --json` includes `branchParent`.
  - Interactive menu: a container's actions now include **Branch container** (works whether running or stopped) and **Reset branch to "&lt;parent&gt;"** for containers that are themselves branches.
  - `spindb clone` is unchanged (explicit full copy of a stopped container); branching shares its copy/config-rewrite path via the new `containerManager.copyContainerData()`. New modules: `core/cow-copy.ts` (reflink primitive + fallback) and `core/branch-manager.ts` (lifecycle orchestration). Engines that bake identity into their data dir fix it up via a new `prepareBranchedDataDir()` hook (ClickHouse regenerates `config.xml`; others are no-ops or self-heal on start).
  - Not yet supported: time-travel (branch-from-history) and merge. Linked/remote databases cannot be branched locally.
  - See [docs/BRANCHING.md](docs/BRANCHING.md).

- **Git-driven branching — your git branch drives your database branch (Neon/Vercel-style), locally.** `spindb branch init --base <container>` wires a repo to a base container: it writes `.spindb/branch.json` and installs a chain-safe `post-checkout` git hook. From then on, switching git branches swaps the matching database branch onto a **stable port** (the base's port), so your app's `DATABASE_URL` never changes — one database branch is live at a time, created copy-on-write from the base on first checkout. New subcommands: `branch init`, `branch sync` (the hook entrypoint; also runnable manually), `branch status`, `branch prune` (delete DB branches whose git branch is gone), and `branch hooks install|uninstall`. Server engines only (the stable-port model needs a port). The git→DB mapping is deterministic (`main`→base, `feature/x`→`<base>__feature-x`), so the only persisted state is the shareable `.spindb/branch.json`. New module `core/git-branch-sync.ts`; interactive menu gains a **Set up git branching here** action. The POSIX-sh hook runs under Git Bash on Windows and never blocks a checkout.

## [0.50.8] - 2026-05-24

### Fixed

- **CouchDB `waitForReady` returned ready before the cluster writer machinery was up, causing intermittent macOS x64 GHA failures on integration tests that immediately PUT a database.** Bug history: the May 16 BUG-9 fix (`commit 65804be`) added a `/_up` probe + a synthetic GET-404 probe to confirm CouchDB's chttpd routing layer was reachable. That gates layer 1 (HTTP listener) and layer 2 (mem3/fabric reads). The May 22 run [26302468589](https://github.com/robertjbass/spindb/actions/runs/26302468589) failed on `should backup and restore with password-authenticated local admin credentials` at `tests/integration/couchdb.test.ts:471` — `waitForReady` returned true and the next-line `createCouchDBDatabase` PUT hit 5xx with `no_majority`. Root cause: a third layer — the cluster writer / shard-creation machinery (`mem3_shards`, `couch_replicator`) — initializes after the read path and was not gated. Fix: extend `waitForReady` in both `engines/couchdb/index.ts` (runtime path used by spindb CLI / desktop / cloud) and `tests/integration/helpers.ts` (test-helper path used by the failing assertion) to add a synthetic PUT + DELETE on `/spindb_writeprobe` after the existing two probes. Probe name uses no underscore prefix because CouchDB reserves underscore-prefixed names for system DBs and rejects user-PUTs on them. PUT accepts `201` (freshly created) or `412` (leftover from a previous probe — still proves writes work). DELETE is best-effort. Local verification: CouchDB integration suite ran 3 consecutive times green, 12/12 each, ~17.5s per run.

## [0.50.7] - 2026-05-23

### Tests

- **New `tests/integration/redis-version-smoke.test.ts` for non-canonical Redis majors.** The existing `redis.test.ts` hardcodes `TEST_VERSION='8'`, so 21 lifecycle / clone / restore / auth tests all run on 8.x only. When hostdb 0.32.0 shipped the BSD-licensed `redis-7.2.14` binary and `spindb@0.50.6` cascaded it into production, no automated test ever booted the new binary - the suite was 100% green because it just never tested the new version. Manual smoke caught it during cloud rollout; could just as easily have shipped a broken binary. The new smoke iterates `SUPPORTED_MAJOR_VERSIONS` minus the canonical version and runs a minimal lifecycle (ensureBinaries -> create -> initDataDir -> start -> waitForReady -> SET smoke:key value -> GET smoke:key -> stop -> waitForStopped -> delete) for each. ~2.6s per version on Apple Silicon. Future Redis majors added to hostdb pick up smoke coverage automatically with no test edits. Scope is intentionally minimal - backup/restore/clone coverage stays on the canonical version; we just need proof the binary boots and serves traffic on this platform. Verified locally against Redis 7 before merge.

## [0.50.6] - 2026-05-23

### Changed

- **`hostdb` dep bumped: `0.31.1` → `0.32.0` (exact pin).** Highlights:
  - Adds the BSD-3-Clause `redis-7.2.14` binary (built in `hostdb#192`) to the registry, alongside the existing `7.4.7` / `7.4.9` / `8.4.0` builds.
  - Flips the `redis` major-version default: `resolveVersion('redis', '7')` now returns `7.2.14` (was `7.4.9`).
  - Redis license posture per the registry (`license: "BSD-3-Clause (7.2.x), RSALv2/SSPLv1 (7.4+), AGPL-3.0 (8.0+)"`):
    - `7.2.x` — BSD-3-Clause (safe to host as a managed service).
    - `7.4+` — RSALv2/SSPLv1 dual (forbids competing managed services).
    - `8.0+` — AGPL-3.0 also applies (network-service source disclosure on top of RSAL/SSPL).
  - Existing `spindb create redis 7.4.x` / `redis 8.x` calls keep working for desktop and self-contained app use; the canonical `redis 7` default now lands on the BSD line.
  - `redis 7.4.9` / `7.4.7` remain resolvable in `releases.json` but are flagged `deprecated: true`.
  - Integration test suite (`pnpm test`, 44 tests) ran clean against `hostdb@0.32.0` on `chore/hostdb-0.32.0-bump` before publish.

## [0.50.5] - 2026-05-22

### Fixed

- **Hostdb fetch had zero retry logic, producing recurring `"<engine> <version> not available: fetch failed"` errors during cloud provisioning.** A single transient network blip (`TypeError: fetch failed` from Node's undici on `ECONNRESET` / `ETIMEDOUT` / `EAI_AGAIN`) would kill the entire `spindb create`, with no second chance. Combined with `ENABLE_GITHUB_FALLBACK = false`, even the URL fallback was disabled. Two layers of retry now in place: (1) `fetchWithRetries` in `core/hostdb-client.ts` wraps every fetch with up to 3 attempts at `0/300/900 ms` backoff on transient network errors and HTTP 5xx/408/429; used by both `fetchWithRegistryFallback` and `fetchFromRegistryUrls`. (2) `core/base-binary-manager.ts` wraps the entire binary download — `fetch()` + stream pipeline to disk — in an outer 3-attempt retry at `0/1/3 s` backoff, catching stream-mid-flight failures (socket reset after the body started streaming). `AbortError` still propagates immediately so caller timeouts work; 4xx other than 408/429 are not retried since they won't change.

## [0.50.4] - 2026-05-17

### Fixed

- **ClickHouse `waitForReady` now detects auth-required as "server up" (BUG-18 from `~/dev/qa-sweep-bug-tracker.md`).** The readiness probe at `engines/clickhouse/index.ts:waitForReady` spawned `clickhouse client --query "SELECT 1"` without `--user/--password`. Once the ClickHouse user has a password set (which layerbase-cloud's `setup-database.sh` does on first provision by editing `users.xml`), every subsequent restart's unauthenticated probe returned exit code 4 — and `waitForReady` blindly looped until the full 240s timeout fired and fell back to "treating as started". On layerbase-cloud's wake codepath, three chained spindb starts (cloud-side + setup-database.sh's universal restart + setup-database.sh's ClickHouse case-block restart) each burned that 240s, adding ~12 minutes of wall-clock to every ClickHouse hibernate→wake cycle. Fix: capture the probe's stderr, and if it matches the well-known auth-failure patterns (`Authentication failed`, `password is incorrect`, `UNKNOWN_USER`, `AUTHENTICATION_FAILED`, `there is no user with such name`), trust the response as proof the server is listening and return ready immediately. End-to-end impact: ClickHouse wake on layerbase-cloud drops from ~12 minutes to ~30 seconds.

## [0.50.3] - 2026-05-16

### Fixed

- **TypeDB user password rotation against an existing user always failed (BUG-13 from `~/dev/qa-sweep-bug-tracker.md`).** `engines/typedb/index.ts:1234` invoked `user password-update <name> <pw>` via the `--command` flag of `typedb_console_bin`. The TypeDB 3.x console registers the subcommand as `update-password` (verified against `typedb/typedb-console` `main.rs` from 3.8.0 through 3.10.1), so the call surfaced as `Unrecognised 'user' subcommand: 'password-update …'` and the close handler bubbled `Failed to update user password`. The `createUser` flow's `user create` → on-"already exists" → password-update fallback was therefore broken for every admin-password rotation, which in layerbase-cloud surfaces as a 401 AUT1 on the very first query (cloud's stored credential is the rotated one, but TypeDB still has `admin/password`). Fix: swap the subcommand to the canonical `update-password`.

## [0.50.2] - 2026-05-16

### Fixed

- **TigerBeetle integration test flakiness (~25% failure rate on CI).** Two distinct races in `engines/tigerbeetle/index.ts` were causing intermittent CI failures on macOS arm64, macOS x64, and Windows x64 runners (BUG-7 from `~/dev/qa-sweep-bug-tracker.md`). (1) **Format timeout race**: `tigerbeetle format` allocates ~1.06 GiB on disk even with `--development`; the old 30s `execFileSync` budget was too tight for cold CI disks, surfacing as `ETIMEDOUT` during format. (2) **Start readiness race + unconditional kill**: `waitForReady` used `portManager.isPortAvailable`, which flips false the moment anything binds the port (including a half-bound socket not yet accepting); follow-on TCP connects raced and observed `ECONNREFUSED`. When the probe timed out the code unconditionally killed `proc.pid`, terminating actually-alive daemons. Fix: format runs via async `spawnAsync` with a 120s budget + `waitForDataFileReady` poll; start retries the data-file existence check, uses real TCP connect probing with port-bound fallback (60s wait budget), and — mirroring spindb 0.50.1's ClickHouse PID-race fix — treats "port has a listener" as ready when the probe times out instead of killing the daemon. New `tests/unit/tigerbeetle-startup-race.test.ts` adds 7 regression tests covering both races.

### Changed

- **`hostdb` dep bumped: `0.31.0` → `0.31.1` (exact pin).** `hostdb@0.31.1` moves `tsx` from `dependencies` to `devDependencies` (no API surface change). End users installing spindb no longer get a transitive `tsx` install, which removes the platform-specific `@esbuild/<platform>` binaries that previously broke electron-builder's universal-macOS merge in layerbase-desktop. Spindb's compiled `dist/` doesn't need tsx at runtime.

## [0.50.1] - 2026-05-16

### Fixed

- **ClickHouse PID-file race in `engine.start()`.** Previously the PID file was written only after `waitForReady` succeeded; on cold-start timeouts or `findProcessByPort` hiccups the daemon was left running but PID-fileless, which downstream consumers (notably layerbase-cloud's `health-monitor` task that runs `spindb list --json` every 60s and derives status from PID-file existence) interpreted as `stopped`. That stuck ClickHouse cloud databases in a Stopped → Start → Stopped loop they couldn't escape. Fixed by introducing a `writePidFromPort(port, pidFile, options?)` helper that scrapes the listening port and writes the PID file independently of `waitForReady` — invoked both before AND after `waitForReady` for belt-and-suspenders. If `waitForReady` times out but the PID file was successfully written, treat the daemon as started (it's bound and the readiness handshake will retry on the next client query). Only throw `"failed to start within timeout"` when neither signal saw the daemon. Surfaced by the 2026-05-16 prod QA sweep; tracked as BUG-2 in `~/dev/qa-sweep-bug-tracker.md`.

### Tests

- New `tests/unit/clickhouse-pid-write.test.ts` with 3 regression tests covering the PID-write helper (port-bound → file written, no listener → no file + returns false, bounded retry honors maxAttempts/intervalMs).

## [0.50.0] - 2026-05-15

### Changed — hostdb is now an npm dependency

SpinDB no longer hand-maintains 21 `engines/<X>/version-maps.ts` MAP files. They're now thin wrappers over the `hostdb` npm package (pinned exactly at `0.31.0`). To get new database versions, bump the `hostdb` dep — the wrappers rebuild automatically.

- **Wrapper pattern.** `engines/<X>/version-maps.ts` exports (`<ENGINE>_VERSION_MAP`, `SUPPORTED_MAJOR_VERSIONS`, `getFullVersion`, `normalizeVersion`) preserved; values now sourced from hostdb's resolver at module-load time.
- **Offline metadata.** `core/hostdb-metadata.ts` reads `databases.json` / `downloads.json` from the bundled `hostdb` package — no runtime network call for registry metadata. Binary downloads still hit R2.
- **Eager version resolution at create.** `spindb create postgresql 18` now resolves to the full version (`18.4.0`) via hostdb BEFORE writing `container.json`. New containers persist the full version and are immune to future drift.
- **Auto-migrate on start.** Legacy containers with shorthand `version: '17'` are auto-pinned to the full version on next `spindb start`. One-time migration; silent thereafter.

### Migration

If you have existing containers created by spindb <0.50.0, no action required — they self-pin on next start. To inspect or batch-migrate explicitly: `spindb doctor --dry-run` shows containers that will migrate; `spindb doctor --fix` performs the migration interactively.

### Removed

- `config/engines.json` no longer carries `supportedVersions` / `defaultVersion` / `versionPlatforms` (those fields drifted from hostdb's truth). The JSON output of `spindb engines supported --json` preserves the same shape, enriched at output time from hostdb.
- `config/engine-defaults.ts:latestVersion` deleted. Callers now read `engine.supportedVersions[0]` (sourced from the hostdb-driven wrapper).
- `filterEnginesByPlatform` in `config/engines-registry.ts` removed (only used by deleted `tests/unit/engines-registry.test.ts`).

## [0.49.0] - 2026-05-15

### Changed

- **Tracked latest hostdb engine releases.** Version maps repointed to the patches now live on `registry.layerbase.host`:
  - SQLite: `3.51.2` → `3.53.1`
  - Meilisearch: `1.33.1` → `1.43.1`
  - DuckDB: `1.4.3` → `1.4.4`
  - Redis: `7.4.7` → `7.4.9` (8.4 line stays at 8.4.0)
  - Valkey: `8.0.6` → `8.0.9`, `9.0.1` → `9.0.4`
  - MariaDB: `10.11.15` → `10.11.16`, `11.4.5` → `11.4.10`, `11.8.5` → `11.8.6`
  - MongoDB: `7.0.28` → `7.0.34`, `8.0.17` → `8.0.23`, `8.2.3` → `8.2.9`
  - MySQL: `8.4.3` → `8.4.9`
  - PostgreSQL: `15.15` → `15.18`, `16.11` → `16.14`, `17.7` → `17.10`, `18.1` → `18.4`
- Old patch versions remain in each engine's `VERSION_MAP` so previously-provisioned containers keep resolving to the binary they were created with. The 1-part and 2-part major.minor keys now point at the new defaults; the cloud universal image consumes them automatically on its next rebuild.

## [0.48.1] - 2026-04-20

### Fixed

- **`spindb which` picks a stopped container when multiple share a port** — When two or more containers were registered on the same port (e.g., one stopped from an earlier project and one currently running an app's database), `spindb which --url <DATABASE_URL>` could return either, because the resolver was a naive `containers.find(c => c.port === targetPort)` with no preference for running state or which container actually hosted the requested database. Scripts downstream (e.g., `pnpm db:clone` tooling) then had to self-heal the wrong answer. Fixed by ranking candidates: running containers score higher than stopped, and containers that host the database named in the URL path score higher still. The first candidate wins ties so behavior stays deterministic.

### Added

- **URL-path database parsing in `spindb which`** — `parseConnectionUrl` now extracts the database name from the URL pathname (e.g., `postgresql://localhost:5433/offlabelinsight` → `offlabelinsight`) and passes it through to the candidate ranker as `targetDatabase`. Previously the pathname was discarded.
- **`selectContainerForWhich` helper** — The ranking logic is extracted from the command action into a pure, testable helper exported from `cli/commands/which.ts`. Covered by `tests/unit/which-select.test.ts` (8 cases including the original regression: running vs stopped on the same port, running+hosts-database preference, and stable tiebreakers).

## [0.48.0] - 2026-04-20

### Fixed

- **`spindb pull` no longer requires Homebrew for PostgreSQL version mismatches** — When pulling from a remote PostgreSQL server whose major version is newer than the currently-registered `pg_dump`, the resolver would only look for compatible client tools under `/opt/homebrew/opt/postgresql@<major>/bin` and `/usr/lib/postgresql/<major>/bin`. If the user hadn't run `brew install postgresql@18` (or the APT equivalent), the pull failed with an install-via-homebrew error message — even though spindb had already downloaded the matching binaries into `~/.spindb/bin/postgresql-18.1.0-*`. `pg_dump`, `pg_restore`, `psql`, and `pg_basebackup` are now resolved exclusively from spindb's bundled binary cache.

### Changed

- **Removed system package manager fallback for PostgreSQL client tools.** spindb is responsible for every database binary it uses — the Homebrew/APT/YUM detection paths were legacy scaffolding from before hostdb shipped complete PostgreSQL packages. Renamed `core/homebrew-version-manager.ts` → `core/pg-binary-resolver.ts` and reduced it to only scan `~/.spindb/bin/` via `paths.findInstalledBinaryForMajor`. Deleted `isHomebrewAvailable`, `getCurrentLinkedVersion`, `switchHomebrewVersion`, and the Homebrew/APT probing inside `detectInstalledPostgres` / `getDirectBinaryPath`.
- **`DumpCompatibilityResult` shape.** `requiredAction` enum tightened from `'none' | 'use_direct_path' | 'switch_homebrew' | 'install'` to `'none' | 'use_bundled' | 'download'`, and `switchTarget` renamed to `targetMajor`. The `switch_homebrew` branch in `getCompatiblePgDumpPath` (which would call `brew link --overwrite postgresql@X`) is gone.
- **Error message remediation hints** — Every PostgreSQL and FerretDB code path that previously surfaced `brew install postgresql@X` / `apt install postgresql-client` now points at `spindb engines download postgresql <major>` instead.

### Added

- **`tests/unit/pg-binary-resolver.test.ts`** — Unit coverage for `getBundledBinaryPath` and `findCompatibleVersion`, plus a source-grep regression guard that fails compilation if any PostgreSQL code path reintroduces a `brew install postgresql` or `apt install postgresql-client` hint.
- **CLAUDE.md gotcha** — Documented the bundled-only invariant for PostgreSQL client tools so future work doesn't silently reintroduce the system-package-manager fallback.

## [0.47.18] - 2026-04-15

### Fixed

- **InfluxDB Windows DLL loading** — Fixed InfluxDB failing to start on Windows with exit code 0xC0000135 (STATUS_DLL_NOT_FOUND). The `influxdb3.exe` binary has a load-time dependency on `python313.dll` (bundled PYO3 runtime) which lives in the co-located `python/` subdirectory, but Windows only searches the application directory by default. Now adds `python/` to the PATH in the spawn environment for all InfluxDB process launches (start, verify, token creation). Added `getWindowsDllEnv()` to `library-env.ts` and a `getSpawnEnv()` hook to `BaseBinaryManager` for engine-specific library paths.

## [0.47.17] - 2026-04-15

### Improvements

- **InfluxDB Windows DLL diagnostic in CI** — Added diagnostic step to InfluxDB CI jobs that captures DLL dependencies, file layout, and system DLL availability on Windows runners. Investigating exit code 0xC0000135 (STATUS_DLL_NOT_FOUND) on `windows-latest` when cache misses force a fresh binary download from hostdb.

## [0.47.16] - 2026-04-15

### Fixed

- **MySQL/MariaDB host cache poisoning** — Added `--host-cache-size=0` to MySQL and MariaDB start args to disable the host cache. Stale ProxySQL processes from deleted databases could poison MySQL's `performance_schema.host_cache`, causing intermittent connection blocks for all clients on the Docker bridge IP after 100 accumulated handshake errors. Uses `--host-cache-size=0` instead of the deprecated `--skip-host-cache` (removed in MySQL 8.3+).

## [0.47.14] - 2026-04-03

### Fixed

- **Query command JSON output** — `spindb query --json` now outputs the full result object (`{ columns, rows, rowCount, commandTag }`) instead of just the rows array. Consumers like Layerbase Cloud can distinguish SELECT results from write operation confirmations.
- **PostgreSQL write query parsing** — `parseCSVToQueryResult` now detects PostgreSQL command tags (`INSERT 0 1`, `CREATE TABLE`, `UPDATE 3`, etc.) instead of misinterpreting them as CSV column headers. Affected all PG-wire engines: PostgreSQL, CockroachDB, DuckDB, SQLite, QuestDB.

## [0.47.13] - 2026-04-01

### Fixed

- **MongoDB waitForReady with --auth** — Health check falls back to TCP port probe when `mongosh` fails due to auth requirements, so PID tracking works correctly for auth-enabled instances.

## [0.47.12] - 2026-04-01

### Fixed

- **SurrealDB namespace via CLI** — Added `--namespace` flag to `spindb query`. `executeQuery` now accepts `options.namespace` to override the default container-name-derived namespace. Cloud passes `--namespace default`.

## [0.47.11] - 2026-04-01

### Fixed

- **SurrealDB query uses 'default' namespace** — `executeQuery` now defaults to `'default'` namespace instead of deriving from container name. Cloud environments use `'default'` as the standard namespace.

## [0.47.10] - 2026-03-31

### Fixed

- **SurrealDB start reads saved credentials** — `start()` now reads credentials from the SpinDB credential file (written by cloud setup) instead of hardcoding `root/root`. Falls back to `root/root` for local development when no credential file exists.

## [0.47.9] - 2026-03-31

### Fixed

- **Weaviate start timeout** — Increased `waitForReady` from 90s to 120s for resource-constrained servers (2GB RAM).

## [0.47.8] - 2026-03-31

### Fixed

- **Weaviate RAFT cluster identity** — Use stable `node1` hostname and set `RAFT_BOOTSTRAP_EXPECT=1`, `CLUSTER_ADVERTISE_ADDR`, `RAFT_JOIN`, and `CLUSTER_JOIN` env vars on start. Previously the hostname was `node-{port}` which mismatched the identity from setup-database.sh, causing RAFT to treat restarts as new node joins.

## [0.47.7] - 2026-03-31

### Fixed

- **Weaviate RAFT cleanup on bind address change** — `start()` now tracks the last-used bind address and wipes RAFT state when it changes, preventing startup hangs from stale cluster state.
- **SurrealDB credential flags on restart** — `--user/--pass` flags are now only passed on first boot (empty data dir). On restart with existing data, the flags are skipped since SurrealDB ignores them anyway and credentials are already persisted in SurrealKV.

## [0.47.6] - 2026-03-31

### Fixed

- **DuckDB create uses container directory** — `spindb create --engine duckdb` now defaults the `.duckdb` file path to the SpinDB container directory instead of the current working directory. Fixes cloud containers where CWD is `/` and the file was created at the wrong location.

## [0.47.5] - 2026-03-31

### Fixed

- **DuckDB initDataDir binary lookup** — `initDataDir` now passes the version to `getDuckDBPath()` so it can locate the downloaded binary. Previously the version was unused (`_version`), causing `requireDuckDBPath()` to fail when no cached path existed (e.g. in cloud containers).

## [0.47.4] - 2026-03-30

### Fixed

- **CouchDB start with external credentials** — Skip admin auth verification during `start()` when no saved credentials exist, preventing 401 failures and account lockout after credentials are changed externally (e.g. cloud setup).
- **ClickHouse cold start timeout** — Increased health check timeout from 120s to 240s to accommodate cold starts on resource-constrained VMs.

## [0.47.2] - 2026-03-30

### Fixed

- **MongoDB local host normalization** — `listDatabases` now normalizes `0.0.0.0` bind addresses to `127.0.0.1`, consistent with the FerretDB fix in 0.47.1.

## [0.47.3] - 2026-04-01

### Fixed

- **MongoDB executeQuery host handling** — All local `executeQuery` flows now normalize the bind address before calling `buildMongoUri`, preventing `mongosh` from seeing `0.0.0.0` when credentials are enforced and ensuring the stored `.env.spindb` credentials match the requested host.

## [0.47.1] - 2026-03-29

### Fixed

- **PostgreSQL auth-aware database creation** — Restore/setup paths now honor the authenticated username passed into `createDatabase()` instead of always forcing the default superuser.
- **Redis backup/restore CLI error handling** — Local backup and restore now share the same auth-aware `redis-cli` invocation, reject signal-terminated runs, and avoid misclassifying valid data output as auth failures.
- **MariaDB restore credential fallback** — Corrupt or unreadable saved credential files no longer abort restore when explicit credentials were provided.
- **FerretDB local host normalization** — Local query/restore flows now normalize `0.0.0.0` to `127.0.0.1` consistently, and archive restore fallback no longer wrongly assumes gzip compression.
- **Meilisearch auth test cleanup** — Auth integration test container names now consistently include `-test`, so shared cleanup checks can detect leaks reliably.

## [0.47.0] - 2026-03-29

### Added

- **Secure local CockroachDB mode** — Local CockroachDB containers now generate per-container TLS certificates, start with `--certs-dir`, use root client-cert auth for internal admin flows, and support password-authenticated local backup/restore.
- **Focused auth-backed backup/restore coverage across the remaining auth-sensitive engines** — CockroachDB, QuestDB, TypeDB, InfluxDB, Meilisearch, Weaviate, Qdrant, and LibSQL now have explicit verification instead of relying on anonymous localhost assumptions.
- **SurrealDB auth regression coverage** — Added unit tests for explicit `authLevel` handling and quote-safe backup sanitization.
- **First-class remote origin metadata** — Linked remotes now persist `remote.origin` as either `external` or `layerbase-cloud`, so cloud-linked databases can be distinguished from generic third-party remotes without relying only on provider-name heuristics.

### Changed

- **FerretDB backups are now Mongo-native** — New FerretDB backups use Mongo-style archive/BSON semantics instead of PostgreSQL dump formats. Restore remains backward-compatible with older artifacts.
- **SurrealDB non-root connection strings must be explicit** — Non-root `surrealdb://` URLs now require `?authLevel=namespace|database` instead of guessing `database`.
- **InfluxDB local auth now persists admin tokens** — Local auth-backed startup and restore now rely on `admin-token.json`, not ad hoc token creation at query time.
- **Meilisearch local auth now persists a master key** — `createUser()` configures a stable `master.key` so local auth-backed backup/restore can restart cleanly.

### Fixed

- **Auth-backed local backup/restore** — PostgreSQL, MySQL, MariaDB, MongoDB, FerretDB, Redis, Valkey, CouchDB, SurrealDB, ClickHouse, QuestDB, TypeDB, InfluxDB, Meilisearch, Weaviate, Qdrant, LibSQL, and CockroachDB now reuse saved credentials instead of assuming passwordless localhost access.
- **FerretDB restore robustness** — Namespace remapping now uses documented `mongorestore` placeholders, and directory scans fail safely instead of throwing on unreadable backups.
- **Linked-container toggle feedback in the TUI** — Pressing `Shift+Tab` on a linked database in the containers menu now keeps the "managed externally" warning visible across the redraw instead of flashing and disappearing.
- **Cloud-vs-external linked container display** — `spindb list`, `spindb info`, and the interactive containers menu now show Layerbase Cloud links distinctly from generic linked remotes while staying backward-compatible with older configs that only have `provider`.
- **MariaDB and Valkey shell safety** — Credential-bearing local admin calls now use argv-based process execution rather than interpolated shell strings.
- **InfluxDB token parsing errors** — Malformed or unreadable persisted admin token files now raise clear errors that include the file path.
- **SurrealDB backup sanitization** — Auth-defining statements are stripped without breaking on semicolons inside quoted values.

## [0.46.5] - 2026-03-26

### Fixed

- **Redis/Valkey managed auth** — `redis-cli` no longer passes `--user default` for password-only local and linked connections, fixing `NOAUTH Authentication required.` against Layerbase-managed Redis and Valkey databases that rely on the implicit default user

## [0.46.4] - 2026-03-25

### Bug Fixes

- **`spindb query` now authenticates against local password-protected containers** — The query command loads stored credentials from the container's credential files before calling `executeQuery()`, fixing `NOAUTH` and similar auth errors when running queries against containers that have authentication enabled (e.g., inside Layerbase Cloud)

### Improved

- **MongoDB/FerretDB** — `executeQuery` builds authenticated `mongodb://` URI for local connections when credentials are provided
- **ClickHouse** — `executeQuery` passes `--user` and `--password` flags when credentials are provided
- **CouchDB** — `executeQuery` forwards stored credentials to REST API requests instead of always using defaults
- **SurrealDB** — `executeQuery` uses stored credentials instead of hardcoded `root/root`
- **CockroachDB** — `executeQuery` uses authenticated `--url` connection when credentials are provided, falls back to `--insecure`
- **Meilisearch** — `executeQuery` passes API key via `Authorization: Bearer` header
- **Qdrant** — `executeQuery` passes API key via `api-key` header
- **InfluxDB** — `executeQuery` passes token via `Authorization: Token` header
- **Weaviate** — `executeQuery` passes API key via `Authorization: Bearer` header

## [0.46.3] - 2026-03-24

### Added

- **"Set default database" in interactive menu** — Container submenu now shows a `★ Set default database` option for engines that support multiple databases. Queries the server for actual databases, lets the user pick, and automatically adds untracked databases to tracking. Available in both single-db and multi-db views.

## [0.46.2] - 2026-03-19

### Fixed

- **TigerBeetle interactive creation fails with numeric cluster ID** — Interactive menu and `promptCreateOptions` called `promptDatabaseName` for TigerBeetle, which rejects numeric input. TigerBeetle now defaults to `'0'` like Redis/Valkey, skipping the prompt entirely.

## [0.46.1] - 2026-03-18

### Improved

- **`bin-path` command** — Extract error helper to reduce duplication, align engine aliases with `which` command (`mysql`, `maria`, `meili`, `couch`, `influx`, `weav`, `tb`, `lsql`), pretty-print error JSON, document global tool resolution behavior
- **LibSQL `clientTools`** — Add `sqld` to LibSQL's `clientTools` in `engines.json` so `spindb bin-path libsql` resolves correctly

## [0.46.0] - 2026-03-18

### Added

- **`spindb bin-path` command** — Resolve the absolute path to an engine's binary tool for scripting (e.g., `PSQL=$(spindb bin-path postgresql)`, `spindb bin-path pg --tool pg_dump --json`). Supports engine aliases, `--tool` flag, and `--json` output.

## [0.45.2] - 2026-03-17

### Added

- **Layerbase Cloud provider detection** — `spindb link` auto-detects `provider: 'layerbase'` from `*.layerbase.dev` hostnames
- **`--provider-id` option for `spindb link`** — stores a provider-specific identifier (e.g., cloud database UUID) in `remote.providerId`
- **`providerId` field on `RemoteConnectionConfig`** — optional field for provider-specific database identifiers

## [0.45.1] - 2026-03-12

### Fixed

- **LibSQL blob backup encoding** — SQL dump backup now correctly converts blob values from base64 to hex for `X'...'` literals (was outputting raw base64)
- **LibSQL SQL restore double-quote escaping** — SQL statement splitter now handles escaped double-quotes (`""`) inside quoted identifiers, matching the existing single-quote (`''`) handling
- **LibSQL version parsing** — Replaced permissive `parseInt` with strict regex validation, rejecting malformed version strings like `"32-beta"`
- **LibSQL Windows download guard** — `spindb engines download libsql` now exits early with a clear message on Windows, matching the ClickHouse pattern
- **LibSQL engines.json schema** — Fixed `clientTools` from `null` to `[]` for schema compliance with `EngineConfig` type

## [0.45.0] - 2026-03-12

### Added

- **LibSQL engine** — Engine #21. LibSQL (sqld) is a SQLite fork by Turso that runs as a server with an HTTP API (Hrana protocol). Supports binary and SQL backup/restore formats. macOS and Linux only (no Windows). Default port 8080.
- **LibSQL JWT authentication** — `createUser()` generates Ed25519 key pairs and signs JWT tokens, following the same pattern as Meilisearch API keys. Credentials stored via credential-manager.
- **Database creation guard** — `canCreateDatabase()` now gates the `createDatabase` call during container creation, preventing errors for engines that don't support it (LibSQL, TigerBeetle, QuestDB).

## [0.44.1] - 2026-03-12

### Added

- **MongoDB `--auth` support** — `spindb start <name> --auth` passes `--auth` to mongod, requiring clients to authenticate. Persisted across restarts. Default remains no-auth (backwards-compatible).
- **FerretDB auth toggle** — `spindb start <name> --auth` enables SCRAM authentication on FerretDB v2 (omits `--no-auth` flag). `spindb start <name> --no-auth` restores the default. Persisted across restarts.
- **Hide deprecated versions** — Version selection prompts now hide major versions where all versions are deprecated. Use `spindb create --show-deprecated` to see them. Individual deprecated versions within non-deprecated majors still show with `[deprecated]` tag.

### Fixed

- **TigerBeetle create fails with numeric cluster ID** — `spindb create --engine tigerbeetle --database 0` failed validation because the generic branch requires names starting with a letter. TigerBeetle now has its own validation branch accepting non-negative integer cluster IDs, defaulting to `'0'`. Leading zeros are normalized (`'007'` → `'7'`).
- **CouchDB health check timeout after credential change** — `waitForReady()` and `status()` sent `admin:admin` credentials by default. After credentials are changed (e.g., by layerbase-cloud's setup-database.sh), CouchDB returns 401 even though it's running. Health checks now use anonymous requests and accept any non-5xx HTTP response as proof CouchDB is running (fixes `spindb list --json` misreporting when `require_valid_user = true`).
- **QuestDB health check timeout after credential change** — `waitForReady()` used psql with hardcoded `admin`/`quest` credentials. After custom credentials are configured in `server.conf`, psql auth fails and loops for the full timeout. Now always uses the HTTP health check endpoint which doesn't require authentication.
- **QuestDB startup timeout** — increased from 60s to 120s (90s → 150s on Windows) to accommodate JVM cold-start times that can take 60-120s
- **databases.json schema compatibility** — fixed parsing of hostdb's `databases.json` which now wraps engines under a `databases` key. This was silently breaking deprecated version detection, version availability lookups, and CLI tool metadata from hostdb.
- **Engine preview shows deprecated versions** — the engine selection list (`Select database engine`) now filters deprecated major versions from the version preview (e.g., MySQL shows `8.4, 9.6` instead of `8.0, 8.4, 9.1, 9.5, 9.6`).
- **Create wizard Back button crash** — pressing Back from version selection to return to engine selection crashed with `Cannot read properties of null (reading 'toLowerCase')`. Fixed wizard state machine to properly reset to engine step.
- **Redis/Valkey config patch bind regex** — `patchRedisConfig`/`patchValkeyConfig` bind address regex now replaces the full `bind` line to handle multi-address configs (e.g., `bind 127.0.0.1 ::1`).
- **FerretDB timeout comment mismatch** — corrected comment that stated 60s timeout for Windows pg_ctl start; actual timeout is 30s.

## [0.44.0] - 2026-03-11

### Added

- **Deprecated version awareness** — spindb now reads the `deprecated` flag from hostdb's `databases.json` and `releases.json`
  - Version selection prompts show `[deprecated]` tag on deprecated versions
  - Major version groups where all versions are deprecated are labeled accordingly
  - New `isVersionDeprecated()` helper in `hostdb-metadata.ts`
  - New `getDeprecatedVersions()` fetches deprecated version sets from hostdb
  - `hostdb-releases-factory` exposes `fetchDeprecatedVersions()` for programmatic use
- **MySQL 9.6.0** — added as the latest Innovation Release

### Changed

- **MySQL defaults** — default version updated to `8.4` (LTS), latest version updated to `9.6`

### Deprecated

- **MySQL 8.0.40** — use 8.4.x LTS instead
- **MySQL 9.1.0** — superseded by 9.6.0
- **MySQL 9.5.0** — superseded by 9.6.0

## [0.43.1] - 2026-03-08

### Fixed
- **Redis/Valkey config patch missing dir/logfile/pidfile** — Config preservation now patches `dir`, `logfile`, and `pidfile` in addition to `port`, `bind`, and `daemonize`. Fixes crash after container rename when config still referenced old container directory paths.

## [0.43.0] - 2026-03-07

### Added
- **`--bind` flag for `spindb start`** — Set bind address for database servers (e.g., `spindb start --bind 0.0.0.0 mydb`). Persisted to container config for subsequent starts without needing to re-specify.
- **`bindAddress` in `ContainerConfig`** — New optional field stored in container `config.json`. All 18 server engines read `container.bindAddress` and pass it to their spawn args or config files.

### Changed
- **Config preservation on restart** — Redis, Valkey, CouchDB, and Qdrant no longer regenerate config files from scratch on every start. Existing configs are patched (port, bind address, daemonize) while preserving user modifications like `requirepass`, `[admins]` credentials, and API keys.
- **ClickHouse bind address** — `generateClickHouseConfig` accepts `bindAddress`; `start()` patches `<listen_host>` in `config.xml` when bindAddress is set.
- **TypeDB bind address** — Config YAML now uses `bindAddress` from container config for both server and HTTP addresses.

### Fixed
- **FerretDB daemonization** — Changed FerretDB spawn stdio from `['ignore', 'pipe', 'pipe']` to `['ignore', 'ignore', 'ignore']` for clean process detachment. Removes stream listener cleanup code that couldn't fully prevent event loop hangs.

## [0.42.7] - 2026-03-07

### Bug Fixes
- **FerretDB start hang** — Unref piped stdout/stderr streams after FerretDB is ready so the Node.js event loop can exit, fixing `spindb start --json` hanging indefinitely

## [0.42.6] - 2026-03-04

### Bug Fixes
- **SQLite/DuckDB default location** — Changed default database file location from CWD to `~/.spindb/containers/` for consistency with server-based engines

## [0.42.5] - 2026-03-02

### Documentation
- **CLAUDE.md** — Added link to ecosystem invariants (`INVARIANTS.md`), updated web app description to reflect cloud dashboard is live
- **TODO.md** — Added `create --no-start` tool check bypass issue for file-based engines

## [0.42.4] - 2026-02-25

### Bug Fixes
- **Rename bypass message** — Backup/restore rename now shows "native rename bypassed via flags" instead of incorrectly claiming the engine lacks native rename support when `--backup` or `--no-drop` is used

## [0.42.3] - 2026-02-25

### Bug Fixes
- **JSON rename drop error reporting** — Rename `--json` output now includes `oldDatabaseDropped` and `oldDropError` fields instead of silently swallowing drop failures
- **Meilisearch task poll redundant re-fetch** — Polling loop now tracks success and skips the final re-fetch when the task already succeeded, preventing transient network errors from failing a completed rename

## [0.42.2] - 2026-02-25

### Bug Fixes
- **`--no-drop` with native rename** — Native rename path now respects `--no-drop` flag by falling back to backup-restore strategy, preserving the original database
- **Positional arg validation** — `databases create`, `drop`, and `rename` now validate database names from CLI positional arguments (not just interactive prompts), rejecting path traversal, spaces, and invalid characters
- **Meilisearch taskUid guard** — Throw descriptive error when Meilisearch returns 202 without a `taskUid` instead of silently succeeding

### Documentation
- **CHEATSHEET.md** — Fixed "fixed numbered" to "fixed-numbered" compound adjective

## [0.42.1] - 2026-02-24

### Bug Fixes
- **Native rename tracking** — Fixed bug where native rename (PostgreSQL, ClickHouse, CockroachDB, Meilisearch) never removed the old database name from tracking
- **Drop success tracking** — Menu rename handler now tracks actual drop outcome instead of user intent, preventing stale tracking entries when drop fails
- **Null guard after drop** — Added null guard when re-fetching config after database drop in case the container was deleted externally
- **Orphaned database warning** — Show warning when rollback cleanup fails during rename, so users know manual cleanup may be needed
- **Reserved database guards** — Block renaming reserved databases: ClickHouse (`default`, `system`), CockroachDB (`defaultdb`, `postgres`, `system`), PostgreSQL (`postgres`, `template0`, `template1`)
- **Meilisearch async task polling** — Poll task status after rename (202 response) instead of assuming success; log warnings on non-200 poll responses
- **MongoDB exit code handling** — Unconditionally reject on non-zero mongosh exit code instead of silently succeeding

### Improvements
- **Non-interactive mode guards** — `databases create`, `drop`, and `rename` now error with usage hints when arguments are missing in non-interactive (piped) mode instead of hanging
- **`disabledItem()` deduplication** — Extracted duplicated helper from two closures to module scope
- **CHEATSHEET.md** — Moved `query` to supported operations for remote containers; updated "primary" to "default" terminology

## [0.42.0] - 2026-02-24

### Added
- **Hybrid database submenu** — Multi-database containers now show a "Databases (N)" entry that opens a database list, where selecting a database opens a per-database action menu (shell, run SQL, copy URL, rename, drop, backup, restore). Single-database containers keep all actions inline with zero extra clicks.
- **Native rename for PostgreSQL** — Uses `ALTER DATABASE "old" RENAME TO "new"` (atomic, instant, available since PG 7.4). Terminates active connections first since PostgreSQL requires zero connections to the target database.
- **Native rename for Meilisearch** — Uses `PATCH /indexes/{uid}` with `{"uid": "new-name"}` (atomic, available since Meilisearch v1.18.0).
- **Capability/implementation consistency tests** — New unit tests verify every native-rename engine overrides `renameDatabase()` and backup-restore engines do not, catching misclassifications automatically.

### Fixed
- **MongoDB shell injection** — `executeQuery()` replaced `execAsync(cmd)` with `spawn(mongosh, args)`, preventing shell injection via crafted query strings.
- **REST API URL encoding** — Added `encodeURIComponent(database)` to URL path segments in Qdrant, Weaviate, and Meilisearch engines, preventing errors with special characters in collection/index names.
- **Stale status checks in database handlers** — `handleCreateDatabase`, `handleRenameDatabase`, and `handleDropDatabase` now use live `processManager.isRunning()` instead of cached `config.status` which could be stale.
- **Config mutation in query command** — Remote container port override now uses `config = { ...config, port }` instead of mutating the shared config object directly.

### Improved
- **"Set as default" in per-database menu** — Multi-database containers can set any database as the default directly from the per-database action menu.
- **Rename/drop accept target database** — `handleRenameDatabase` and `handleDropDatabase` accept an optional `targetDatabase` parameter, skipping the selection prompt when called from the per-database action menu.
- **"Primary" → "default" terminology** — Consistent use of "default" instead of "primary" across all database operation UI strings.

### Removed
- **`handleSelectDatabase`** and **`handleChangeDefaultDatabase`** — Replaced by the databases submenu and "Set as default" action in the per-database menu.

## [0.41.0] - 2026-02-24

### Added
- **Database create/rename/drop commands** — `spindb databases create`, `spindb databases rename`, and `spindb databases drop` perform real database operations on running containers. Supports 14 of 20 engines with full `--json` output for scripting.
- **Rename strategies** — Native `ALTER DATABASE`/`RENAME DATABASE` for ClickHouse and CockroachDB. All other engines use a safe backup → create → restore → drop sequence with safety backups retained at `~/.spindb/backups/rename/`. Includes `--backup` flag to force backup strategy and `--no-drop` to keep the old database after copying.
- **Database capabilities system** — `core/database-capabilities.ts` provides a static capability map for all 20 engines with per-engine unsupported messages. Unsupported engines (SQLite, DuckDB, Redis, Valkey, QuestDB, TigerBeetle) show clear error messages with alternative instructions.
- **Interactive menu integration** — Container submenu shows "Create database", "Rename database", and "Drop database" options when the engine supports them, with running-state guards and server-side duplicate detection.
- **Shared rename tracking** — `updateRenameTracking()` in `core/container-manager.ts` centralizes the add-new/remove-old/update-primary logic used by CLI commands and menu handlers.

### Improved
- **Rename explains strategy** — Backup/restore renames now tell the user why cloning is needed (e.g., "MariaDB does not support native database renaming") and offer to keep the original after cloning.
- **Escape key in database operations** — Pressing Escape during create/rename/drop prompts returns to the container submenu instead of jumping to the main menu. Mid-operation Escape (e.g., on "Delete the original?") is treated as cancel/no, completing the operation safely.
- **Post-operation summaries** — Create, rename, and drop handlers now show consistent success messages with connection strings and backup paths matching the existing backup handler pattern.
- **Drop excludes primary with explanation** — The drop database list notes that the primary is excluded and suggests `spindb delete` for full removal.

## [0.40.1] - 2026-02-22

### Fixed
- **PostgreSQL remote SSL** — `--set=sslmode=require` was a psql variable, not a libpq setting, so TLS was never actually enabled for remote queries. Now uses `PGSSLMODE=require` environment variable.
- **MongoDB/FerretDB SRV conflation** — `ssl: true` incorrectly forced `mongodb+srv://` scheme, breaking self-hosted TLS and DocumentDB connections. SRV is now determined by the original connection string scheme; non-SRV TLS connections use `mongodb://host:port?tls=true`.
- **MySQL/MariaDB credential exposure** — Password was passed via `-p` command-line argument, visible in process listings. Now uses `MYSQL_PWD` environment variable.
- **Redis/Valkey credential exposure** — Password was passed via `-a` command-line argument. Now uses `REDISCLI_AUTH` environment variable (matching existing `dumpFromConnectionString` pattern). Also adds `--user` flag for ACL username support.
- **Valkey missing `--raw` flag** — `valkey-cli` output was not raw, causing the Redis result parser to receive formatted output.

## [0.40.0] - 2026-02-22

### Added
- **Remote container query support** — `spindb query` now works with linked remote containers. Loads credentials from the credential manager, parses the connection string, and passes host/port/password/username/SSL to the engine's native CLI client (psql, mysql, mongosh, redis-cli, etc.). Supported for PostgreSQL, MySQL, MariaDB, MongoDB, FerretDB, Redis, and Valkey engines.

### Changed
- **QueryOptions type** — Added optional `host`, `password`, `username`, and `ssl` fields for remote container connections. Local queries are unaffected (all fields default to existing behavior).
- **`query` no longer listed as unsupported for remote containers** — Remote containers now support `connect`, `url`, `info`, `list`, `delete`, and `query`. Remaining unsupported operations: `backup`, `run`, `restore`, `export`, `clone`, `start`, `stop`, `logs`.

## [0.39.0] - 2026-02-21

### Added
- **Remote database linking** — `spindb link <connection-string>` connects external databases (cloud-hosted or local non-SpinDB instances) to SpinDB. Auto-detects engine from URL scheme (postgresql://, mysql://, mongodb://, redis://) and provider from hostname (Neon, Supabase, PlanetScale, Upstash, Railway, Aiven, CockroachDB Cloud). Linked containers appear in `spindb list` with `↔ linked` status and provider name. Supports `spindb connect`, `spindb url`, `spindb info`, `spindb delete` (metadata-only unlink).
- **Interactive linking** — "Link remote database" option in the interactive menu with connection string masking (passwords auto-redacted while typing), duplicate name re-prompting, and direct navigation to the container submenu after linking.
- **Remote container console** — `spindb connect` and the interactive console menu work with linked containers. CLI shells (psql, pgcli, usql, mongosh, mysql, redis-cli, etc.) receive the remote connection string. Web panels (pgweb, dblab, DuckDB UI, ClickHouse Play, QuestDB Console) are hidden for remote containers since they require local servers.
- **`spindb url --password`** — Shows the full unredacted connection string for linked containers. Default output redacts passwords with `***`.
- **New `RemoteConnectionConfig` type** and `isRemoteContainer()` type guard in `types/index.ts`. New `'linked'` container status.
- **New `core/remote-container.ts`** — Connection string parsing, engine/provider auto-detection, name generation, redaction, and remote config builder utilities.

### Changed
- **Graceful rejection for unsupported operations** — `start`, `stop`, `clone`, `logs`, `restore`, `export`, `backup`, `run` show clear messages for linked containers instead of errors. `stop` exits non-zero for linked containers.
- **Container manager** — `list()` preserves `'linked'` status without process checks. `delete()` removes only local metadata for remote containers. `syncDatabases()` returns stored databases for remote containers.
- **Menu reordering** — "Ports" moved below "Link remote database" in the main menu. Ports only shown when containers exist.
- **Separated `tsc` type checking** — New `pnpm check` script for `tsc --noEmit`, `pnpm lint` now runs ESLint then type checking.

### Fixed
- **TigerBeetle default port** — `getDefaultPortForEngine` returned 3001 instead of 3000 (matching `engines.json`).
- **Redis/Valkey remote database index** — Remote iredis, redis-cli, and valkey-cli connections now pass `-n database` flag.
- **Empty database from Redis URLs** — `redis://host:6379` no longer resolves to empty string; falls back to `'default'`.
- **`spindb url --json` error handling** — Container-not-found and catch errors now honor `--json` flag.
- **Clone source list** — Linked containers no longer appear in the interactive clone source picker.

## [0.38.1] - 2026-02-21

### Fixed
- **Windows Redis/Valkey creation failure** — Creating Redis, Valkey, and other non-PostgreSQL containers failed on Windows because the dependency check ran before binaries were downloaded. Since Windows has no system fallback paths for these engines, `getMissingDependencies()` always reported them as missing. Binary download now runs first for all engines (not just PostgreSQL), ensuring tools are registered before the dependency check.

## [0.38.0] - 2026-02-20

### Added
- **TigerBeetle engine** — 20th database engine. High-performance financial ledger database written in Zig. Apache-2.0 license. Full lifecycle support: create, start, stop, backup/restore, clone, rename, delete. Custom binary protocol on default port 3000. Uses REPL for interaction (`spindb connect`). Two-step init with `tigerbeetle format` + `tigerbeetle start`. Stop-and-copy backup of single data file. Uses `--development` flag for local dev.
- **Compiled build pipeline** — SpinDB now ships compiled JavaScript (`dist/`) instead of TypeScript source. Removes tsx as a runtime dependency, reducing install size and improving startup time. Uses `tsc` + `tsc-alias` build pipeline with auto-generated version constant.
- **FerretDB fallback binary search** — `pg_dump`, `pg_restore`, and `psql` now search all installed PostgreSQL and postgresql-documentdb versions (newest first) when the container's specific backend binary is missing. Falls back to system binaries registered via `spindb config set`. Eliminates "pg_dump not found" errors when the exact backend version isn't installed but another compatible version is available.

### Changed
- **Simplified dependency install prompts** — `promptInstallDependencies` now directs users to `spindb engines download <engine>` instead of attempting system package manager installation. All engine binaries (including client tools) are bundled with hostdb downloads.
- **Redis Windows package reference** — Updated winget package from `tporadowski.redis` to `Redis.Redis` (official Redis package)

### Removed
- **System package manager installation** — Removed `_installEngineViaPackageManager` and related helpers (`displayManualInstallInstructions`). Engine binaries should be installed via `spindb engines download` instead.

## [0.37.2] - 2026-02-17

### Fixed
- **`--engine` help text derived from `ALL_ENGINES`** — The `create --help` engine list was hardcoded and missing Weaviate and TigerBeetle. Now dynamically generated from the `ALL_ENGINES` array so new engines appear automatically. Also fixed the hardcoded engine list in the `engines download` error message.

## [0.37.1] - 2026-02-16

### Added
- **Engine metadata in `--json` output** — All commands that return engine or container data now include `queryLanguage`, `runtime`, and `connectionScheme` fields. Allows consumers like layerbase-desktop to read engine semantics directly from SpinDB output instead of maintaining a separate mapping. Affected commands: `list`, `info`, `create`, `start`, `delete`, `restore`, `url`, `engines`, `databases`.

## [0.36.2] - 2026-02-16

### Fixed
- **macOS dylib error detection** — MariaDB, Redis, and Valkey now detect `dyld: Library not loaded` errors at startup and surface actionable messages (e.g., `brew install openssl@3`) instead of cryptic timeouts. Also detects GLIBC and missing shared library errors on Linux.
- **Library path fallback for hostdb binaries** — MariaDB, Redis, and Valkey spawn calls now set `DYLD_FALLBACK_LIBRARY_PATH` (macOS) / `LD_LIBRARY_PATH` (Linux) to `{binPath}/lib`, preparing for when hostdb ships relocatable builds with bundled dylibs.

## [0.36.1] - 2026-02-16

### Fixed
- **Weaviate Windows spawn stdio** — Changed Windows spawn from piped stdio to `['ignore','ignore','ignore']` to prevent Node.js process hangs in Docker/CI, matching the pattern used by all other engines.
- **Weaviate createUser flag tracking** — Fixed `createUser` to track each authentication setting independently instead of using a single flag that could miss settings when only some existed in the env file.
- **Weaviate Nerd Font icon collision** — Changed Weaviate Nerd Font glyph from `\uf14e` (shared with Qdrant) to `\uf0e8` (nf-fa-sitemap) for a unique icon.
- **Weaviate restore redundant import** — Replaced dynamic `import('fs/promises')` with static import for `copyFile`.
- **CI debug log safety** — Replaced `ls | grep` pipe with glob pattern `ls weaviate-*` in Weaviate CI debug steps to avoid broken pipe issues.
- **README engine counts** — Updated all references from 18 to 19 engines, added `weaviate` to engine list and limitations section.
- **Weaviate README code blocks** — Added language specifiers to fenced code blocks (MD040).
- **Weaviate connection string error leak** — `parseWeaviateConnectionString` now redacts query params (including `api_key`) from error messages to avoid exposing secrets in logs.
- **Weaviate port check shared timestamp** — gRPC and HTTP port availability checks now use independent start timestamps so each gets its full timeout window.
- **Weaviate startup log capture** — Spawn now redirects stdout/stderr to the log file via file descriptor instead of discarding, so `checkLogForError` can actually find startup errors (e.g., "Address already in use").

## [0.36.0] - 2026-02-16

### Added
- **Weaviate engine** — 19th database engine. AI-native vector database with REST/GraphQL and gRPC APIs. BSD-3-Clause license. Full lifecycle support: create, start, stop, backup/restore, clone, rename, delete. REST API on port 8080, gRPC on port+1. Uses classes/collections instead of traditional databases. Unique internal cluster ports (gossip, data, raft) derived from HTTP port to avoid conflicts between containers.
- **Weaviate backup/restore** — Directory-based filesystem backups via Weaviate REST API. Restore reads `backup_config.json` to match the internal backup ID (Weaviate validates the directory name). Cross-container restore uses `node_mapping` for hostname translation.
- **Weaviate CI** — Integration tests on all 5 platforms in `ci.yml` and `ci-full.yml` with binary caching.
- **Weaviate backup generator** — `pnpm generate:backup weaviate` script for creating test fixture backups on demand.

### Fixed
- **Weaviate backup timeout detection** — Backup creation and restore polling loops now fail explicitly on timeout instead of silently continuing. Backup generator script also fails with actionable error if the backup directory is missing after API reports success.
- **Weaviate remote dump guard** — `dumpFromConnectionString` now throws a clear error explaining that Weaviate filesystem backups can't be downloaded over HTTP, with alternative approaches listed.
- **Weaviate batch insert validation** — Demo seed script now checks per-object results from the batch API (which returns 200 even when individual objects fail).
- **Weaviate auth persistence** — `start()` now reads `weaviate.env` file so API key/auth settings from `createUser` persist across restarts.

### Changed
- **Alphabetical engine ordering** — Engine selection prompt and `spindb engines list` now display engines in alphabetical order instead of insertion order. Previously engines were listed in the order they were added to the codebase.

## [0.35.4] - 2026-02-15

### Fixed
- **CI injection hardening** — `version-check.yml` now uses environment variables instead of direct `${{ }}` interpolation in shell/JS to prevent injection from crafted version strings.
- **CI failure reporting** — `ci-success` gateway job now prints which specific jobs failed instead of a generic error message.

### Changed
- **Restore individual CI workflow files** — Brought back `ci-fast.yml`, `ci-full.yml`, and `version-check.yml` so individual job checks are visible on PRs. Removed weekly schedule from `ci-full.yml` (manual dispatch only).
- **CI full matrix parity** — Added missing `test-influxdb` and `test-ferretdb-v1` jobs to `ci-full.yml` with full 5-runner matrices.

## [0.35.3] - 2026-02-15

### Added
- **Platform-aware engine filtering** — `spindb engines supported` now filters engines and versions by the current platform. ClickHouse is hidden on Windows; FerretDB v2 is hidden on Windows (only v1 shown). Engines with no platform restrictions are unaffected.
- **`platforms` and `versionPlatforms` fields in engines.json** — New optional schema fields allow declaring engine-level and per-version platform support in the registry.

## [0.35.2] - 2026-02-15

### Fixed
- **FerretDB v1 Windows auto-selection bypass** — Moved the Windows v1 guard in `create.ts` to run after both CLI and interactive prompt paths resolve engine + version. Previously, selecting FerretDB via the interactive menu on Windows would bypass the v2→v1 fallback. Also catches explicit `--db-version 2` on Windows (uses `isFerretDBv1()` instead of `!options.dbVersion`).
- **`formatBytes` out-of-bounds** — Clamped unit index to prevent array overflow on extremely large byte values.

### Changed
- **Type-safe engine names** — QuestDB and SurrealDB `binary-urls.ts` now use `Engine` enum instead of string literals for `buildHostdbUrl` calls.
- **Registry fetch timeout** — `fetchFromRegistryUrls()` now accepts an optional per-request timeout (default 5s) to prevent hanging on unresponsive registries.

### Docs
- **CLAUDE.md** — Fixed stale reference to removed `edb-binary-urls.ts`; PostgreSQL/Windows now correctly documented as EDB-sourced binaries uploaded to hostdb.

## [0.35.1] - 2026-02-15

### Changed
- **Migrate remaining engines to hostdb-releases factory pattern** — CockroachDB, SurrealDB, QuestDB, and TypeDB `hostdb-releases.ts` files replaced with the standard `createHostdbReleases()` factory (same as Redis, PostgreSQL, etc.). Eliminates ~400 lines of duplicated fetch/cache/fallback logic across the four engines.
- **SQLite and DuckDB version lookups use factory** — Both file-based engines now delegate `fetchAvailableVersions()` to their existing factory-based `hostdb-releases.ts` modules instead of calling `fetchHostdbReleases()` (releases.json) directly.
- **Version source migrated from releases.json to databases.json** — All engine version lookups now go through `databases.json` (via `core/hostdb-metadata.ts`) instead of the legacy `releases.json`. This provides a better offline fallback chain: databases.json → locally installed binaries → hardcoded version map.

### Docs
- **CLAUDE.md** — New "Version Lookups (hostdb-releases factory pattern)" section documenting the factory, the three-tier fallback chain, all three hostdb data files, and the canonical template.
- **PRE_RELEASE_TASKS.md** — New "hostdb Data Sync" section with tasks for a GitHub Actions cron job to sync `databases.json`, `releases.json`, and `downloads.json` from hostdb, and long-term merge of hostdb into spindb.

## [0.35.0] - 2026-02-15

### Changed
- **Layerbase registry as primary binary source** - All binary downloads and `releases.json` fetches now use `registry.layerbase.host` as the primary registry, replacing direct GitHub hostdb downloads. GitHub remains available as a fallback, controlled by the `ENABLE_GITHUB_FALLBACK` constant in `core/hostdb-client.ts`.
- **Centralized registry URL management** - All engine-specific `hostdb-releases.ts` files now use the shared `getReleasesUrls()` helper from `core/hostdb-client.ts` instead of hardcoding registry URLs. This ensures the fallback toggle is respected consistently across all 18 engines.

### Added
- **`ENABLE_GITHUB_FALLBACK` toggle** - New constant in `core/hostdb-client.ts` to enable/disable the GitHub fallback for testing the Layerbase registry in isolation. Currently set to `false` for pre-release registry testing.
- **`PRE_RELEASE_TASKS.md`** - Tracking file for tasks that must be addressed before the next release (re-enable GitHub fallback, document registry data files).
- **`spindb query` in cheatsheet** - Documented the `query` command with table and JSON output modes, including MongoDB/FerretDB query syntax.

### Docs
- **FerretDB v1 vs v2 documentation** - CLAUDE.md, ARCHITECTURE.md, and CHEATSHEET.md now document v1/v2 differences: backend type (plain PG vs DocumentDB), platform support (v1 includes Windows), cascade delete behavior (v1 does not delete shared PG binaries), auth/SSL differences, and startup sequences.
- **Registry migration** - CLAUDE.md and ARCHITECTURE.md updated to reflect Layerbase as the primary binary source with GitHub as fallback. Platform support table in ARCHITECTURE.md now splits FerretDB into v1/v2 columns.

## [0.34.10] - 2026-02-15

### Fixed
- **Socket leak in FerretDB v1 test** - Added `socket.destroy()` in the error handler for the PostgreSQL backend connectivity check, preventing lingering handles.
- **CI comment accuracy** - Updated OS Coverage Strategy comment to clarify that only FerretDB v2 (not v1) lacks Windows support.

### Changed
- **Type-safe engine names in binary URLs** - CockroachDB and TypeDB `binary-urls.ts` now use the `Engine` enum instead of string literals for `buildHostdbUrl` calls.
- **Shared registry fetch utility** - Extracted the multi-URL fetch loop from QuestDB's `hostdb-releases.ts` into `fetchFromRegistryUrls()` in `core/hostdb-client.ts`.

## [0.34.9] - 2026-02-14

### Fixed
- **FerretDB Windows process termination** - `stopFerretDBProcess()` now force-kills the proxy directly on Windows. Previously, `taskkill` without `/F` sent `WM_CLOSE` (ignored by console processes), throwing an error that made the force-kill fallback and PID file cleanup unreachable. This caused the proxy to stay alive, blocking restores (0 documents), stops (`waitForStopped` timeout), and deletes (EBUSY file locks).
- **FerretDB Windows PostgreSQL stop** - `stopPostgreSQLProcess()` now uses `exec()` on Windows instead of `spawnAsync()` with piped stdio, preventing pipe-related hangs (same pattern as the `pg_ctl start` Windows fix).

## [0.34.8] - 2026-02-14

### Fixed
- **FerretDB v1 Windows startup** - `pg_ctl -w` (wait mode) hangs indefinitely on Windows even after PostgreSQL reports ready. Now omits `-w` on Windows and relies on `waitForPort()` for readiness detection.

## [0.34.7] - 2026-02-14

### Fixed
- **FerretDB restore data visibility** - After `pg_restore`, the FerretDB proxy is now automatically restarted so it picks up the restored collections and documents. Previously, FerretDB's in-memory metadata cache would show 0 documents after a restore because the proxy didn't know about data written directly to PostgreSQL.

## [0.34.6] - 2026-02-14

### Added
- **FerretDB v1 support** - FerretDB now supports both v1 (1.24.2) and v2 (2.7.0). v1 uses plain PostgreSQL as backend (lighter, all platforms including Windows), v2 uses postgresql-documentdb (macOS/Linux only). Version number determines which backend is used automatically.
- **FerretDB Windows support** - FerretDB v1 enables Windows compatibility. `spindb create` auto-selects v1 on Windows when no version is specified.
- **FerretDB v1 integration tests** - Full integration test suite for FerretDB v1 (`tests/integration/ferretdb-v1.test.ts`) covering container lifecycle, seed, backup/restore, rename, port conflict, and partial shutdown recovery. v1 restore asserts exact row count (no DocumentDB metadata conflicts).
- **FerretDB v1 CI job** - New `test-ferretdb-v1` CI job runs on all 5 platforms including Windows. Runs after v2 job to avoid backend port conflicts.
- **FerretDB binary URL unit tests** - New `tests/unit/ferretdb-binary-urls.test.ts` tests v1 vs v2 platform support (5 vs 4 platforms), Windows support, and binary URL generation differences.
- **FerretDB v1 version validator tests** - Added `isV1()`, `FERRETDB_VERSION_MAP['1']`, and `DEFAULT_V1_POSTGRESQL_VERSION` test coverage to existing version validator test file.
- **FerretDB v1 test runner support** - `pnpm test:engine ferretdb-v1` (aliases: ferret-v1, fdb-v1, fdb1) runs v1 integration tests independently from v2.
- **FerretDB v1 demo containers** - `pnpm generate:missing` now creates both `demo-ferretdb` (v2) and `demo-ferretdb-v1` (v1) via `VERSION_OVERRIDES` map.

### Changed
- **FerretDB engine download** - `spindb engines download ferretdb` now supports version selection. On Windows, v2 is blocked with a helpful message suggesting v1.
- **FerretDB engine deletion** - v1 installations skip PostgreSQL backend cleanup (shared with standalone PostgreSQL containers). v2 continues to clean up postgresql-documentdb as before.
- **FerretDB platform support** - Removed blanket Windows block; platform checks are now version-aware.

### Fixed
- **FerretDB v1 startup** - Auth flag (`--no-auth`) only passed for v2 (v1 has auth disabled by default). PostgreSQL URL includes `sslmode=disable` for v1 (pgx driver defaults to TLS).
- **FerretDB database creation** - When psql is unavailable in the PostgreSQL backend, uses `postgres --single` mode pre-start to create the ferretdb database.
- **Menu container creation** - Added error handling around engine start in interactive menu. On start failure, orphaned containers are now cleaned up automatically.

## [0.34.5] - 2026-02-11

### Added
- **`spindb duckdb` command group** - New `spindb duckdb scan/attach/detach/ignore/unignore/ignored` subcommands, mirroring the existing `spindb sqlite` command group
- **DuckDB CWD scanning** - `spindb list` now scans for unregistered `.duckdb` and `.ddb` files in the current directory (alongside existing SQLite scanning)
- **DuckDB backup detection** - `.duckdb` and `.ddb` files are now recognized in `spindb backups`
- **Centralized file-based engine utilities** - New `engines/file-based-utils.ts` module as single source of truth for extension mapping, engine detection, registry access, container name derivation, and file scanning. Adding a future file-based engine requires changes in only one file.

### Changed
- **Generalized file-based engine support** - All SQLite-specific behavior (attach, detach, connect, edit relocate, list, info, doctor) now applies to all file-based engines (SQLite and DuckDB) via `isFileBasedEngine()` checks
- **`spindb attach`** - Now auto-detects engine from file extension (`.sqlite/.sqlite3/.db` → SQLite, `.duckdb/.ddb` → DuckDB) instead of assuming SQLite
- **`spindb detach`** - Works with any file-based container, not just SQLite
- **`spindb edit --relocate`** - Extension validation is now engine-aware (SQLite containers only accept SQLite extensions, DuckDB only DuckDB)
- **Extension guards on engine-specific attach** - `spindb sqlite attach foo.duckdb` and `spindb duckdb attach foo.sqlite` now reject with helpful error messages pointing to the correct command
- **SQLite/DuckDB scanners refactored** - Both are now thin wrappers around the centralized `file-based-utils` module, eliminating code duplication

### Fixed
- **`generate:missing` demo databases** - File-based engines (SQLite, DuckDB) now create demo databases in `~/.spindb/demo/` instead of polluting the current working directory

## [0.34.3] - 2026-02-10

### Added
- **InfluxDB script file support** - `spindb run` now supports both `.lp` (line protocol) and `.sql` files for InfluxDB. Line protocol files write data via REST API, SQL files execute queries.
- **InfluxDB auto-database creation** - Databases are automatically created before running scripts or inline SQL, so SQL queries work without prior LP seeding.
- **InfluxDB database discovery** - Console and "Run SQL/LP file" menu now discover real databases via REST API instead of relying on the container's configured database name (which may not exist yet in InfluxDB).
- **InfluxDB test fixtures** - Added `sample-db.lp` seed fixture and `sample-queries.sql` verification queries.

## [0.34.2] - 2026-02-10

### Added
- **InfluxDB query shell** - InfluxDB console now offers `influxdb3 query` as the default shell, using the same binary as the server. Supports SQL queries via stdin.
- **QuestDB Web Console** - QuestDB console menu now shows "Open Web Console" under the Web Panel section, launching the built-in browser-based SQL IDE on the HTTP port (PG port + 188).

### Fixed
- **InfluxDB usql removed** - InfluxDB was incorrectly offered `usql` as a console option. InfluxDB 3.x only supports HTTP REST API / FlightSQL, not a SQL wire protocol that usql can connect to. Changed `queryLanguage` from `sql` to `rest`.
- **Console menu icon alignment** - Replaced wide emoji icons (`⚡`, `>_`) with consistent single-width characters (`★`, `▸`) so menu items align properly across terminals.

## [0.34.1] - 2026-02-10

### Added
- **dblab visual TUI** - Interactive terminal UI for browsing tables, editing queries, and viewing results. Downloaded on-demand from GitHub releases (v0.34.2, MIT license). Supports PostgreSQL, MySQL, MariaDB, CockroachDB, SQLite, QuestDB. Available from the console menu and via `spindb connect --dblab` / `--install-dblab` CLI flags.
- **DuckDB built-in Web UI** - Open DuckDB's built-in browser UI (port 4213) from the console menu under "Web Panel" section. Also available via `spindb connect --ui` CLI flag.
- **Branding assets** - SVG logo concepts in `assets/` (tray icon, gradient, wordmark, smark) and `assets/concepts/` for future finalization
- **Ports status column** - `spindb ports` now shows a colored status indicator (running/available/missing/stopped) for each port

### Changed
- **Dynamic menu page sizing** - Interactive menu lists now scale with terminal height (10–30 visible items) instead of a fixed 15 or 20, making better use of tall terminals

## [0.34.0] - 2026-02-10

### Added
- **pgweb web panel** - Browser-based database viewer for PostgreSQL, CockroachDB, and FerretDB. Downloaded on-demand from GitHub releases (v0.17.0, MIT license). Spawns as a background process per container, auto-stops when the database stops. Available from the console menu under "Web Panel" section.
- **`spindb ports` command** - Show all ports used by containers (primary, secondary HTTP/gRPC/ILP, and pgweb). Supports `--json` and `--running` flags. Also available as "Ports" in the interactive main menu.
- **pgweb stop in container submenu** - Stop pgweb directly from the container view without navigating into the console submenu

### Fixed
- **FerretDB pgweb connection** - pgweb was connecting to the wrong database (user's MongoDB database name instead of `ferretdb`) and falling back to the MongoDB port (27017) when `backendPort` was unset
- **FerretDB start with orphaned PostgreSQL backend** - Starting a FerretDB container no longer fails if the PostgreSQL backend is still running from a previous partial shutdown. Uses `pg_ctl status` to detect and skip redundant backend startup.

### Changed
- **"Open shell" renamed to "Open console"** - Container menu and submenu labels updated to reflect that both CLI shells and web panels are available
- **Console menu grouping** - Web panels (pgweb, ClickHouse Play UI) are separated from CLI tools with a labeled "Web Panel" section header
- **Container list toggle hint** - Shift+Tab hint moved above container list for better visibility

## [0.33.1] - 2026-02-10

### Fixed
- **SurrealDB rename test** - Fixed ENOENT error when verifying data after container rename. The `getSurrealDBRowCount` test helper used the original container name for `cwd`, but the directory moves to the new name during rename. Added `actualContainerName` parameter to resolve the correct path.

### Changed
- **Documentation cleanup** - Consolidated CLI examples into CHEATSHEET.md, removed redundant CONTRIBUTING.md, EXAMPLES.md, and USE_CASES.md files. Updated ARCHITECTURE.md, README.md, LICENSE, and other docs.

## [0.33.0] - 2026-02-09

### Added
- **InfluxDB engine support** - 18th database engine. REST API time-series database (InfluxDB 3.x Rust rewrite) with SQL query support via HTTP API. Default port 8086, binary `influxdb3`. Databases created implicitly on first write, no auth by default for local development. Health check via `GET /health`, queries via `POST /api/v3/query_sql`, writes via `POST /api/v3/write_lp` (line protocol). Version 3.8.0, all 5 platforms supported (macOS ARM/x64, Linux ARM/x64, Windows x64). License: Apache-2.0 AND MIT.
- **InfluxDB backup/restore** - SQL-based backup exports data as INSERT statements with tag column metadata; restore parses SQL, converts to line protocol, and writes via write_lp endpoint for faithful round-trip including tag/field distinction
- **InfluxDB remote dump** - `dumpFromConnectionString` queries remote InfluxDB instances via REST API and exports SQL backup files
- **InfluxDB connection string detection** - `influxdb://` scheme recognized in `detectLocationType` for `spindb create` from connection strings

### Fixed
- **InfluxDB node-id stability** - Fixed `--node-id` to `"spindb"` instead of container name so data persists through container renames
- **InfluxDB identifier escaping** - Escape single quotes in SQL WHERE clauses and double quotes in SQL identifiers defensively in backup and remote dump
- **InfluxDB remote dump warnings** - Failed table exports now surfaced in warnings array instead of silently logged

## [0.32.2] - 2026-02-08

### Added
- **TypeDB engine support** - 17th database engine. Knowledge graph database with TypeQL query language, Rust-native binary, port 1729. Supports backup/restore via TypeQL export/import, database management, and interactive console via `spindb connect`. Version 3.8.0, all 5 platforms supported.

### Fixed
- **TypeDB console commands** - Use temp script files with `--script` instead of `--command` for transaction-based operations (queries, schema changes, data modifications). TypeDB console `--command` mode only supports standalone top-level commands, not multi-step transaction flows.
- **TypeDB backup/restore** - Handle schema/data pair files (`-schema.typeql`, `-data.typeql`) in format detection and file existence checks
- **TypeDB rename/port change** - Regenerate `config.yml` on every start to ensure paths and port are correct after rename or port reassignment
- **CI full matrix** - Added `test-typedb` job to `ci-full.yml` weekly workflow and wired into `ci-success` gate
- **TEST_COVERAGE.md** - Corrected FerretDB Windows exception reason (postgresql-documentdb startup issues, not missing binaries)
- **Docker E2E log paths** - Use `${SPINDB_HOME:-$HOME/.spindb}` for container log directory instead of hardcoded `$HOME/.spindb`

## [0.32.1] - 2026-02-07

### Fixed
- **FerretDB darwin-x64 support** - Fixed initdb and server startup for Homebrew-derived PostgreSQL-DocumentDB binaries by resolving compiled-in paths (sharedir, pkglibdir, libdir) via symlinks, adding `DYLD_FALLBACK_LIBRARY_PATH`, and scanning extension dylibs for missing Homebrew dependencies with `otool -L`
- **Redis createUser** - Pass ACL command via stdin instead of argv to avoid exposing passwords in process listings
- **Valkey createUser** - Pass container version to `getValkeyCliPath()` for version-aware CLI resolution
- **Qdrant createUser** - Set config file permissions to 0600 after writing API key
- **Credential manager** - Parse .env values from original line to preserve whitespace; set credentials directory mode to 0700
- **Startup timeouts** - Increased readiness timeouts for engines that spawn CLI binaries per health check (Redis/Valkey/SurrealDB: 30s → 60s, MySQL/MariaDB: 15s → 30s) to prevent false failures under slow environments like QEMU ARM64 emulation
- **Docker E2E smoke test** - Use `timeout --foreground` to only kill the child process on timeout, preventing the test script itself from being killed and swallowing error output
- **FerretDB path fixup errors** - Distinguish permission errors from other failures when creating symlinks in system directories, with actionable warning messages

### Changed
- **TEST_COVERAGE.md** - Updated export docker status from "full gap" to covered (CI job `test-docker-export` exists); clarified user management gaps column

## [0.32.0] - 2026-02-06

### Added
- **User management commands** (`spindb users create`, `spindb users list`) - Create database users, API keys, and manage credentials across all supported engines:
  ```bash
  spindb users create mydb              # Create user with auto-generated password
  spindb users create mydb --copy       # Copy connection string to clipboard
  spindb users create mydb --json               # JSON output for scripting
  spindb users list mydb                        # List saved credentials
  ```
  Supports 13 engines: PostgreSQL, MySQL, MariaDB, CockroachDB, ClickHouse, MongoDB, FerretDB, Redis, Valkey, SurrealDB, CouchDB, Meilisearch, and Qdrant. Credentials saved as `.env.<username>` files in `~/.spindb/containers/{engine}/{name}/credentials/`.
- **Credential manager** (`core/credential-manager.ts`) - Persistent credential storage with save, load, list, and exists operations
- **Username validation** - `assertValidUsername()` enforces `^[a-zA-Z][a-zA-Z0-9_]{0,62}$` pattern to prevent SQL injection
- **Interactive menu integration** - "Create user" option in container submenu under Data Operations

## [0.31.4] - 2026-02-05

### Added
- **`pnpm generate:db <engine>` scripts** - Create demo databases with sample data for development and testing:
  ```bash
  pnpm generate:db postgres   # Create PostgreSQL container with sample data
  pnpm generate:db mysql      # Create MySQL container with sample data
  pnpm generate:db mongo      # Create MongoDB container with sample data
  # ... supports all 16 engines with aliases
  ```
  Each script creates a container named `demo-<engine>`, populates it with realistic sample data (users, products, orders), and displays the connection string.

### Changed
- **Smoother Shift+Tab toggle UX** - When toggling a container's start/stop state with Shift+Tab, the cursor now returns to the same container after the operation completes instead of resetting to the top of the list.

### Fixed
- **Shift+Tab toggle in container list** - Fixed the keyboard shortcut to start/stop containers which was broken due to separator positioning. Now correctly accesses inquirer's internal state to identify the highlighted container regardless of list position.
- **Type-to-filter crash in container list** - Fixed crash when typing to filter containers caused by separator being incorrectly included in filterable items.
- **FerretDB telemetry files in wrong location** - FerretDB now runs with `cwd` set to the container directory, so `telemetry.json` and `state.json` are written there instead of polluting the user's project directory.

## [0.31.3] - 2026-02-04

### Added
- **Automatic database registry sync** - The `databases` array in container config now automatically syncs with the actual database server:
  - On `spindb start` - syncs after container starts successfully
  - After `spindb pull` operations - syncs after restore completes
  - Manual sync via `spindb databases refresh <container>`
  - Works on all 16 engines (queries system catalogs, excludes system databases)
- **`spindb databases refresh` command** - Manually sync the database registry with the actual server state:
  ```bash
  spindb databases refresh mydb        # Query server, update registry
  spindb databases refresh mydb --json # JSON output with changes
  ```
- **`listDatabases()` method for all engines** - Each engine now implements `listDatabases()` to query actual databases from the server, excluding system databases (e.g., `template0`/`template1`/`postgres` for PostgreSQL, `information_schema`/`mysql`/`performance_schema`/`sys` for MySQL)

### Changed
- **Improved test output** - Test scripts now use `--test-reporter=spec` for cleaner hierarchical output with pass/fail summary at the end

### Added
- **`spindb query` command** - Execute queries against database containers and return results in tabular or JSON format:
  ```bash
  spindb query <container> "<query>" [-d database] [--json]
  ```

  **SQL Engines** (PostgreSQL, MySQL, MariaDB, SQLite, DuckDB, ClickHouse, CockroachDB, QuestDB):
  ```bash
  spindb query mypostgres "SELECT * FROM users LIMIT 10"
  spindb query mypostgres "SELECT * FROM users" --json
  spindb query mypostgres "SELECT * FROM orders" -d sales
  ```

  **MongoDB/FerretDB** (JavaScript - auto-prepends `db.` if missing):
  ```bash
  spindb query mymongo "users.find({active: true})"
  spindb query mymongo "db.orders.countDocuments()"
  ```

  **Redis/Valkey** (Redis commands):
  ```bash
  spindb query myredis "KEYS user:*"
  spindb query myredis "HGETALL session:123"
  spindb query myvalkey "SMEMBERS active_users"
  ```

  **SurrealDB** (SurrealQL):
  ```bash
  spindb query mysurreal "SELECT * FROM users"
  spindb query mysurreal "SELECT * FROM products WHERE price > 100"
  ```

  **REST API Engines** (Qdrant, Meilisearch, CouchDB - format: `METHOD /path [JSON body]`):
  ```bash
  spindb query myqdrant "GET /collections"
  spindb query myqdrant 'POST /collections/movies/points/search {"vector": [0.1, 0.2], "limit": 5}'
  spindb query mymeili "GET /indexes"
  spindb query mymeili 'POST /indexes/movies/search {"q": "action"}'
  spindb query mycouch "GET /_all_dbs"
  spindb query mycouch 'POST /mydb/_find {"selector": {"type": "user"}}'
  ```

  **Output formats**:
  - **Tabular (default)**: Formatted table with column headers
  - **JSON (`--json`)**: Array of row objects for scripting

## [0.31.1] - 2026-02-03

### Fixed
- **MongoDB/FerretDB database creation failing** - Fixed `createDatabase` failing with `TypeError: Cannot read properties of undefined (reading 'drop')`. The issue was that mongosh doesn't support shorthand notation (`db._collectionName`) for collection names starting with underscore. Changed to use `db.getCollection("_spindb_init")` instead.

## [0.31.0] - 2026-02-01

### Added
- **Docker export connection string retrieval** - Get connection strings from existing Docker exports for scripting and automation:
  ```bash
  # CLI command for scripting
  spindb export docker-url mydb                    # Returns connection string
  spindb export docker-url mydb --copy             # Copy to clipboard
  spindb export docker-url mydb --json             # JSON with all credentials
  spindb export docker-url mydb --host myserver    # Override hostname
  ```
- **Interactive menu Docker export status** - Export menu now shows:
  - "Get Docker connection string" option when export exists (copies to clipboard)
  - "(Re-export - invalidates original credentials)" warning on Docker option when export exists

### Fixed
- **Docker export container recreation on restart** - Fixed JSON grep pattern to match actual `"name": "..."` format (with space after colon). Containers were being recreated on every restart because the existence check always failed.
- **Docker export PATH duplication** - PATH setup now checks if entry exists before appending to `.profile`, and uses overwrite for `/etc/profile.d/spindb-bins.sh`
- **Docker export data re-initialization** - Added initialization marker file (`.initialized-{name}`) so user creation and data restore only run on first start, not on every container restart

### Changed
- **Documentation updates**:
  - DEPLOY.md: Added container restart idempotency and `docker exec` examples
  - CHEATSHEET.md: Added comprehensive "Docker Commands (after export)" section

## [0.30.8] - 2026-02-01

### Fixed
- **Docker export psql not working inside container** - Fixed `psql` and other database binaries not being accessible inside exported Docker containers via `docker exec bash`. The previous symlink approach broke because binaries like `psql` are wrapper scripts that use `dirname "$0"` for relative path resolution. Now adds the actual bin directory directly to PATH and persists to `~/.profile` and `/etc/profile.d/spindb-bins.sh` for interactive shells.

## [0.30.7] - 2026-02-01

### Fixed
- **Docker export table permissions** - Automatically grant table/sequence permissions to `spindb` user after restore (tables are owned by `postgres` after restore, now `spindb` user can access them)
- **Docker export binary symlinks** - Symlink database binaries to `~/.local/bin` so users can run `psql`, `pg_dump`, etc. directly in the container

### Added
- **Docker deployment documentation** - Comprehensive "EXPORT FOR DOCKER" section in DEPLOY.md with step-by-step guide, schema-only vs full data export options, and deployment instructions
- **README deployment section** - Added "Deploying Your Container" section explaining Docker export workflow and future plans for Neon/Supabase exports

## [0.30.6] - 2026-02-01

### Fixed
- **Docker export network connectivity** - PostgreSQL and CockroachDB containers now accept connections from external clients:
  - Configure `listen_addresses = '*'` in postgresql.conf
  - Add `host all all 0.0.0.0/0 scram-sha-256` rule to pg_hba.conf
  - Fix config file path to include `/data/` subdirectory
- **Docker export user creation** - Use temp file instead of heredoc (spindb run doesn't read from stdin)
- **Docker export healthcheck** - Fix grep patterns to handle JSON whitespace (`"status": "running"` vs `"status":"running"`)
- **Restore to primary database** - Remove unnecessary tracking removal during restore overwrite (fixes "Cannot remove primary database from tracking" error)

## [0.30.5] - 2026-02-01

### Changed
- **Container list toggle hint** - Moved Shift+Tab toggle hint from bottom summary line to a persistent separator at the top of the container list. Now displays as a cyan-colored separator for better visibility.

## [0.30.4] - 2026-02-01

### Changed
- **Main menu simplified** - Removed Start, Stop, Backup, Restore, and Clone shortcuts from main menu. These operations are now accessed through the Containers list → container submenu. Main menu now shows only: Containers, Create container, Settings, and Exit.

## [0.30.3] - 2026-02-01

### Changed
- **Container submenu reorganization** - Improved menu layout with labeled section separators:
  - Separators now show state ("Running", "Stopped", "Available") or required action ("Start container first", "Stop container first")
  - "View logs" moved to container state section (always accessible, not gated by running status)
  - "Export" moved to data operations section (logical grouping with backup/restore)
- **Main menu simplification** - Moved system tasks to Settings submenu:
  - "Manage engines", "Health check", and "Check for updates" now in Settings
  - Exit icon changed from ⏻ to ⎋ (ESC symbol) for consistent character width
- **Post-create navigation** - After creating a container, navigates directly to its submenu instead of returning to main menu
- **Non-intrusive update notifications** - Update check runs once in background on interactive CLI startup (if enabled). Shows "Update to vX.X.X" option on main menu when new version available. Respects `spindb config update-check off` setting. Never runs during scripts.

### Fixed
- **Settings menu page size** - Settings prompts now use correct `pageSize` for consistent display
- **Documentation** - Added `spindb config update-check off` to README and CHEATSHEET

## [0.30.2] - 2026-02-01

### Added
- **`--force` flag for `spindb create`** - Overwrites existing containers without prompting. Useful for scripting and Docker entrypoints where interactive prompts aren't available. Stops running containers before deletion.
  ```bash
  spindb create mydb --engine postgresql --force
  ```

### Fixed
- **Docker export container startup** - Fixed multiple issues preventing Docker containers from starting:
  - Added `libnuma1` dependency required by PostgreSQL binaries on Linux
  - Added `gosu` for running database processes as non-root user (PostgreSQL refuses to run as root)
  - Fixed volume permissions with `chown` at container startup
  - Fixed shell escaping in grep patterns for container status checks
- **Docker export TLS handling** - TLS is now properly conditional:
  - Only generates certificates when OpenSSL is available and `--skip-tls` is not set
  - README now correctly reflects TLS status (no misleading `certs/` references when TLS is disabled)
  - Dockerfile only includes COPY certs when TLS is enabled
- **Docker export password safety** - Generated passwords now use alphanumeric characters only to avoid shell/SQL escaping issues. Added runtime validation that fails fast if user-supplied passwords contain problematic characters.
- **Docker export transaction safety** - Export now checks if output directory pre-exists before registering cleanup rollback, preventing accidental deletion of user directories on failure.
- **Qdrant stop race condition** - Added 1-second wait after process termination on Linux/macOS to prevent race conditions when checking ports after killing processes.
- **Windows CI test timeout** - Increased `doctor --json` test timeout from 30s to 60s for slower Windows CI environments.

## [0.30.1] - 2026-01-31

### Changed
- **Static imports refactoring** - Converted unnecessary dynamic `await import()` patterns to static imports across 12 files. Improves module load time and code clarity. No functional changes.
- **Self-update verification** - After updating, runs `spindb --version` in a new process to verify the update worked. Replaces the confusing "restart your terminal" message with immediate confirmation.

### Fixed
- **Self-update false failure with fnm/nvm** - Fixed issue where self-update reported failure even when install succeeded. The verification step (`npm list -g`) could fail with stale cwd errors when using Node version managers. Install and verification are now separate, and verification uses fallbacks.

## [0.30.0] - 2026-01-31

### Added
- **`spindb export docker` command** - Export a local SpinDB container to a Docker-ready package:
  ```bash
  spindb export docker myapp
  # Generates: ./myapp-docker/
  #   ├── Dockerfile
  #   ├── docker-compose.yml
  #   ├── .env (auto-generated credentials)
  #   ├── certs/ (TLS certificates)
  #   ├── data/ (database backup)
  #   ├── entrypoint.sh
  #   └── README.md
  ```
  - **All 16 engines supported** - PostgreSQL, MySQL, MariaDB, MongoDB, FerretDB, Redis, Valkey, ClickHouse, SQLite, DuckDB, Qdrant, Meilisearch, CouchDB, CockroachDB, SurrealDB, QuestDB
  - **Multi-database export** - Containers with multiple databases export all databases by default
  - **TLS enabled by default** - Auto-generates self-signed certificates for secure connections
  - **Credential generation** - Auto-generates shell-safe passwords (avoids problematic characters like `#$&*?`)
  - **Port selection** - Interactive prompt when local port differs from engine default
  - **JSON output** - `--json` flag for scripting
- **"Export" menu option** - Available in the interactive container menu with submenu for export formats (currently Docker, extensible for future deployment targets)

## [0.28.2] - 2026-01-31

### Fixed
- **Version-matched backup/restore binaries** - `pg_dump`, `pg_restore`, `psql`, `mysqldump`, `mysql`, `mongodump`, and `mongorestore` now use the same version as the container being backed up/restored. Previously, a version mismatch (e.g., pg_dump v17 with PostgreSQL 18 container) would cause "server version mismatch" errors. The fix implements a fallback chain: exact version match → major version match → globally cached binary → system binary.

## [0.28.1] - 2026-01-29

### Added
- **Type-to-filter in container selection** - Container list prompts now support typing to filter by name
- **Type-to-filter in restore container selection** - Restore workflow container selection now supports filtering
- **Shift+Tab to toggle containers** - Press Shift+Tab on the container list to start/stop the highlighted container without entering its menu

### Changed
- **Container menu reorganized into 4 sections** - Clearer grouping: (1) Start/Stop & database selection, (2) Data operations (shell, run, copy URL, backup, restore, logs), (3) Container management (edit, clone, delete), (4) Navigation
- **Port conflict UX improved** - Instead of "Press Enter to continue", now shows actionable dropdown: update to next available port and start, go back, or return to main menu
- **Container list prompt hints updated** - Shows `(↑↓ pick, type to filter)` at top, `Shift+Tab: Toggle` at bottom for clearer instructions
- **CI workflow improvements**:
  - Disabled `fail-fast` so all matrix jobs run even when one fails
  - Clearer platform labels: `Linux x64 22.04`, `macOS ARM64`, `Win x64` instead of `Ubuntu 22`, `ARM`, `Windows`
- **`spindb which` command improvements**:
  - JSON output is now pretty-printed with indentation
  - Invalid `--engine` values now show helpful error with list of valid options
  - Unrecognized URL protocols now error instead of defaulting to port 5432

### Fixed
- **SQL injection in `terminateConnections`** - Database names are now validated in PostgreSQL, MySQL, and MariaDB before use in SQL queries
- **Pull command backup format** - Now uses engine-appropriate format instead of hardcoded PostgreSQL `custom` format
- **Redis/Valkey shell database parameter** - Shell now correctly uses the passed database parameter
- **Documentation fixes** - Markdown lint issues in CHEATSHEET.md, ENGINE_CHECKLIST.md, and CLONE_FEATURE.md

### Documentation
- Added `spindb pull` command examples to README "Pull from Remote Database" section
- Added custom keyboard shortcut pattern documentation to CLAUDE.md for future development

## [0.28.0] - 2026-01-29

### Added
- **`spindb pull` command** - Pull remote database data into a local container with automatic backup:
  ```bash
  # Replace mode: backup original, pull remote data (connection string unchanged)
  spindb pull myapp --from postgresql://user:pass@prod.example.com/db

  # Read URL from environment variable (keeps credentials out of shell history)
  spindb pull myapp --from-env CLONE_FROM_DATABASE_URL

  # Clone mode: create new database with remote data
  spindb pull myapp --from-env PROD_DB_URL --as mydb_prod

  # Preview changes without executing
  spindb pull myapp --from-env PROD_DB_URL --dry-run

  # Run post-pull script (e.g., credential sync)
  spindb pull myapp --from-env PROD_DB_URL --post-script ./sync-credentials.ts
  ```
  - **Replace mode** (default): Backs up original database with timestamp, pulls remote data into original database name - your connection string never changes
  - **Clone mode** (`--as`): Pulls remote data into a new database, leaves original untouched
  - **JSON output** with `--json` returns `databaseUrl` and `backupUrl` for scripting
  - **Post-pull scripts** receive context via `SPINDB_CONTEXT` JSON file (container, database, backupDatabase, port, engine)
  - Supports PostgreSQL, MySQL, and MariaDB (more engines planned)
- **`spindb which` command** - Find containers by port or connection URL for scripting:
  ```bash
  spindb which --port 5432              # Find container on port 5432
  spindb which --url "$DATABASE_URL"    # Find container matching URL
  CONTAINER=$(spindb which --port 5432) # Use in scripts
  ```
- **`terminateConnections()` engine method** - Safely disconnect clients before dropping databases (PostgreSQL, MySQL, MariaDB)
- **`databases set-default` command** - Change the default/primary database for a container: `spindb databases set-default mydb prod`
- **`databases list --default` flag** - Show only the default database name: `spindb databases list mydb --default` outputs just `efficientdb`
- **`databases list` all containers** - Running without a container argument now lists all containers with their databases
- **Database selection in container menu** - Containers with multiple databases now show a "Set database" option to select which database to operate on
- **Dynamic menu page sizing** - Menu lists now adapt to terminal height (20 items for tall terminals, 15 for shorter)

### Changed
- **Menu UI improvements**:
  - Container submenu header simplified to `🐘 container → database` format (respects icon preference)
  - Database-specific actions (shell, backup, restore, copy URL) now require database selection for multi-database containers
  - "Set database" menu item shows current selection and count: `Set database | Current: efficientdb (1 of 2)`
  - Disabled menu items show clear hints (e.g., "Select database first", "Start container first")
- **JSON output** - All `--json` output is now pretty-printed with indentation for readability
- **Documentation reorganization**:
  - README: Platform matrix moved to top with cleaner "Type" column, comparison tables split by category
  - Deleted redundant ENGINES.md (content consolidated in README and engines.json)
  - Moved MIGRATION.md to docs/historical-refactor-notes/ for historical reference
  - Updated ARCHITECTURE.md with SurrealDB, QuestDB details
  - Added `spindb pull` and `spindb which` commands to CHEATSHEET.md
  - New plans/CLONE_FEATURE.md tracking engine support for pull command

### Fixed
- **Double parentheses in disabled menu items** - Fixed menu items showing "(Stop container first) (Disabled)" by passing hint to inquirer's disabled property directly
- **SurrealDB history.txt pollution** - SurrealDB shell now writes history to container directory instead of user's working directory

## [0.27.6] - 2026-01-28

### Fixed
- **JSON error handling in `url` command** - `spindb url --json` without a container argument now outputs JSON error and exits 1 instead of trying to prompt interactively
- **JSON error handling in `info` command** - `spindb info <name> --json` for nonexistent container now correctly outputs JSON error instead of returning empty array

## [0.27.5] - 2026-01-28

### Added
- **Configurable icon modes** - Engine icons now support three display modes via `SPINDB_ICONS` environment variable or `spindb config icons`:
  - `ascii` (default): `[PG]`, `[MY]`, etc. - works in any terminal
  - `nerd`: Nerd Font glyphs - requires a [patched font](https://nerdfonts.com)
  - `emoji`: Original emoji icons
- **Settings menu** - New "Settings" option in main menu for configuring icon mode preference
- **Doctor preferences check** - `spindb doctor` now verifies icon mode is configured and offers auto-fix
- **JSON output tests** - Added tests to ensure all `--json` commands output valid parseable JSON

### Fixed
- **--json flag on engine subcommands** - Fixed `spindb engines supported --json` and other subcommands not outputting JSON (flags were consumed by parent command)

### Changed
- **Consolidated documentation** - Combined FEATURE.md and CHECKLIST.md into single ENGINE_CHECKLIST.md (~2,600 lines)
- **Removed obsolete docs** - Deleted evaluations/ directory and plans/FERRETDB.md (content moved to ENGINE_CHECKLIST.md or obsolete)

## [0.27.4] - 2026-01-28

### Changed
- **Removed deprecated function** - Removed `getEngineIconPadded()` alias; use `getEngineIcon()` directly

## [0.27.3] - 2026-01-28

### Fixed
- **Main Menu** - Updated verbiage in main menu

## [0.27.2] - 2026-01-27

### Fixed
- **Emoji alignment in CLI** - Fixed inconsistent emoji widths across terminals (VS Code, Ghostty, iTerm2) by detecting terminal and applying appropriate padding
- **Removed variation selectors** - Stripped U+FE0F from couchdb (🛋) and questdb (⏱) emojis that caused rendering inconsistencies

### Changed
- **Centralized emoji handling** - All engine icons now use `getEngineIcon()` from `cli/constants.ts` with terminal-aware padding
- **Removed duplicate code** - Eliminated `padWithEmoji()` functions and hardcoded emojis across CLI commands
- **Documentation** - Added engine icon guidelines to STYLEGUIDE.md and updated FEATURE.md

## [0.27.1] - 2026-01-27

### Fixed
- **QuestDB PID handling** - Fixed process tracking for JRE-based engines where shell script forks and exits immediately; now finds actual Java process by port after startup
- **QuestDB multi-port conflicts** - All 4 QuestDB ports (PG, HTTP, HTTP Min, ILP) now configured uniquely per container via environment variables, fixing "could not bind socket" errors when running multiple containers
- **QuestDB backup format** - Fixed SQL export: use double quotes for identifiers, avoid double semicolons, don't quote numeric values, detect designated timestamp column dynamically
- **QuestDB binary extraction** - Preserve QuestDB's unique directory structure (questdb.sh at root) instead of incorrectly moving it to bin/ subdirectory

### Added
- **Cross-engine dependency warning** - Deleting PostgreSQL now warns if QuestDB containers exist (psql required for backup/restore/shell)

### Changed
- Updated documentation (CLAUDE.md, FEATURE.md, CHECKLIST.md, ENGINES.md, README.md) with JRE/shell script engine patterns and cross-engine dependency notes

## [0.27.0] - 2026-01-26

### Added
- **QuestDB engine support** - Full integration for QuestDB time-series database:
  - High-performance time-series database optimized for fast ingestion
  - PostgreSQL wire protocol on port 8812, Web Console at port 9000
  - Default credentials: `admin`/`quest`
  - Single database model (`qdb`)
  - SQL-based backup/restore via bundled PostgreSQL tools (psql, pg_dump)
  - Java-based with bundled JRE (no Java installation required)
  - Version 9 from hostdb
  - Aliases: `questdb`, `quest`
  - Full cross-platform support (macOS, Linux, Windows)

### Fixed
- **QuestDB emoji** - Use stopwatch emoji (⏱️) with variation selector for consistent terminal width rendering

## [0.26.2] - 2026-01-26

### Fixed
- **Windows spawn reliability** - CockroachDB and SurrealDB now use a fixed delay instead of unreliable `spawn` event on Windows, fixing 30-second spawn timeouts
- **CockroachDB startup cleanup** - Failed startups now properly kill orphaned processes and remove PID files
- **CockroachDB credential security** - Connection strings are sanitized in error messages to prevent credential exposure
- **CockroachDB table discovery** - Now uses CSV parser to properly handle quoted table identifiers
- **CockroachDB PID file handling** - PID file write failure on Windows is now fatal (kills process, throws error)
- **SurrealDB error messages** - Removed misleading "Check logs at" reference since no logs are written
- **SurrealDB PID file handling** - PID file write failure on Windows is now fatal (kills process, throws error)
- **SurrealDB import signal handling** - Signal termination (code === null) now properly treated as error

### Changed
- Windows tests now run in parallel across engine matrices instead of sequentially
- Removed redundant Windows tests from Fresh Install and Upgrade jobs

## [0.26.1] - 2026-01-26

### Fixed
- **SurrealDB backup signal handling** - Backup close handler now properly treats `code === null` as signal termination error instead of success
- **SurrealDB credential security** - Connection strings are now sanitized in error messages to prevent credential leaks
- **SurrealDB health check** - `waitForReady` now returns false when binary is not found instead of incorrectly assuming success
- **SurrealDB history file location** - `surreal sql` commands now use container directory as cwd so `history.txt` is stored in `~/.spindb/containers/surrealdb/<name>/` instead of polluting the user's working directory
- **Docker E2E SurrealDB tests** - Fixed verify-seed to use correct database name ("test" not "testdb") and corrected misleading restore comment

### Changed
- Updated README engine count from 14 to 15 to reflect SurrealDB addition

## [0.26.0] - 2026-01-26

### Added
- **SurrealDB engine support** - Full integration for SurrealDB multi-model database:
  - Multi-model database supporting documents, graphs, and relational data
  - Default port 8000, version 2.3.2 from hostdb
  - SurrealQL-based backup/restore via `surreal export` and `surreal import`
  - Default user `root` with password `root`, namespace/database structure
  - WebSocket connection scheme (`ws://`)
  - Single binary: `surreal`
  - Aliases: `surrealdb`, `surreal`
  - Full cross-platform support (macOS, Linux, Windows)

### Fixed
- **CockroachDB CSV backup parsing** - Fixed empty string vs NULL handling in SQL backups. Quoted empty strings are now preserved as empty strings, while unquoted empty strings become SQL NULL
- **CockroachDB health check** - `waitForReady` now properly returns false when binary is not found instead of incorrectly assuming success
- **CockroachDB binary lookup** - `dumpFromConnectionString` now tries multiple methods to locate the cockroach binary (config keys, dependency manager, downloaded versions)
- **CockroachDB port conflict test** - Integration test now actually starts the container to verify port conflict behavior
- Added CockroachDB and SurrealDB to `spindb engines download` command

### Changed
- Centralized test version constants in `tests/integration/helpers.ts` (`TEST_VERSIONS.cockroachdb`, `TEST_VERSIONS.surrealdb`)

## [0.25.0] - 2026-01-25

### Added
- **CockroachDB engine support** - Full integration for CockroachDB distributed SQL database:
  - PostgreSQL wire protocol compatible (uses `postgresql://` connection scheme)
  - Default port 26257, HTTP admin UI on port+1
  - SQL-based backup/restore via `cockroach sql` and `cockroach dump`
  - Default user `root`, default database `defaultdb`
  - Version 25.4.2 from hostdb
  - Single binary: `cockroach`
  - Aliases: `cockroachdb`, `crdb`
  - Full cross-platform support (macOS, Linux, Windows)

## [0.24.0] - 2026-01-25

### Added
- **CouchDB engine support** - Full integration for CouchDB document database:
  - REST API-based engine (like Qdrant and Meilisearch)
  - Default port 5984, version 3.5.1 from hostdb
  - JSON-based backup/restore via `_all_docs` and `_bulk_docs` REST API endpoints
  - Fauxton dashboard opens at `/_utils` in browser via `spindb connect`
  - Uses "databases" for data organization
  - Health check at `/` endpoint (returns welcome JSON with version)
  - Aliases: `couchdb`, `couch`
  - Full cross-platform support (macOS, Linux, Windows)

## [0.23.5] - 2026-01-24

### Fixed
- Re-sign FerretDB and postgresql-documentdb binaries on macOS after download to fix Gatekeeper code signature issues

### Changed
- Improved error message when postgresql-documentdb binaries fail to execute due to library loading issues

## [0.23.4] - 2026-01-23

### Fixed
- FerretDB binary downloads now skip already-installed components and clean up partial installations
- FerretDB engine deletion now also removes the postgresql-documentdb backend
- Added ENOTEMPTY to filesystem fallback errors for better extraction handling

## [0.23.3] - 2026-01-23

### Fixed
- Added FerretDB to interactive engines menu

## [0.23.2] - 2026-01-23

### Fixed
- Added FerretDB to `--engine` help text in create command
- Added FerretDB to Docker E2E test suite

## [0.23.1] - 2026-01-23

### Changed
- **FerretDB Windows binaries added** - hostdb now provides win32-x64 builds for ferretdb and postgresql-documentdb, completing cross-platform support

## [0.23.0] - 2026-01-23

### Added
- **FerretDB engine support** - MongoDB-compatible database using PostgreSQL as backend:
  - First composite engine requiring two binaries: `ferretdb` proxy + `postgresql-documentdb` backend
  - Two processes per container: PostgreSQL backend + FerretDB proxy
  - Two ports per container: external (27017 for MongoDB) + internal (54320+ for PostgreSQL)
  - Uses `mongodb://` connection scheme, compatible with mongosh
  - Backup/restore via pg_dump/pg_restore on PostgreSQL backend (formats: `sql`, `custom`)
  - Aliases: `ferretdb`, `ferret`
  - Supported architectures: darwin-arm64, darwin-x64, linux-arm64, linux-x64 (win32-x64 added in 0.23.1)
  - Version 2.7.0 with postgresql-documentdb 17-0.107.0 from hostdb

### Changed
- **Port allocation for stopped containers** - Stopped containers no longer block port suggestions when creating new containers. Previously, a stopped MongoDB container on port 27017 would cause new containers to suggest 27018. Now only running containers are considered port conflicts, giving users more control over port management.

## [0.22.1] - 2026-01-23

### Changed
- Updated documentation

## [0.22.0] - 2026-01-22

### Added
- **Meilisearch engine support** - Full integration for Meilisearch full-text search engine:
  - REST API-based engine (like Qdrant)
  - Default port 7700, version 1.33.1 from hostdb
  - Snapshot-based backup/restore via REST API (`POST /snapshots`)
  - Dashboard opens at root URL (/) in browser via `spindb connect`
  - Uses "indexes" instead of traditional databases (index UID auto-converted from container name with dashes → underscores)
  - Health check at `/health` endpoint
  - Aliases: `meilisearch`, `meili`, `ms`
  - Full cross-platform support (macOS, Linux, Windows)

## [0.21.3] - 2026-01-21

### Fixed
- **Qdrant start command hang on Linux** - Fixed `spindb start` not exiting on Linux/Docker due to piped stdio streams keeping Node.js event loop alive. Now uses `['ignore', 'ignore', 'ignore']` stdio on non-Windows platforms (matching MySQL/MariaDB pattern)
- **Qdrant snapshot path** - Fixed snapshot storage location by explicitly setting `snapshots_path` in Qdrant config to `{dataDir}/snapshots`, ensuring backups are created and found in the expected location. Also ensures snapshots directory is created during container initialization and startup
- **Redis/Valkey database validation** - Now throws RangeError for invalid database numbers outside 0-15 range instead of silently defaulting to 0
- **Redis/Valkey shell escaping** - Fixed POSIX quoting for values containing single quotes using standard `'...'\''..'` pattern
- **JSON error format consistency** - Removed redundant `success: false` from restore command error output to match other commands
- **Version sorting edge case** - Fixed handling of non-numeric version segments (e.g., "1.0.0-beta") which previously caused NaN comparison issues
- **SQL handlers casing** - Fixed inconsistent casing in script type terminology (`'SQL'` → `'sql'`)

### Changed
- **Redis/Valkey password security** - Password now passed via `REDISCLI_AUTH` environment variable instead of `-a` command-line flag to avoid exposure in process listings
- **Redis/Valkey remote timeout** - Added 30-second timeout to remote commands to prevent indefinite hanging on unresponsive servers
- **Qdrant remote timeout** - Added AbortController-based timeout handling to `remoteQdrantRequest` (30s default)
- **Qdrant API info menu** - Added distinct `'api-info'` ShellChoice, separated from `'browser'` for clearer intent
- **Shell handlers imports** - Converted dynamic imports (`paths`, `fs/promises`) to static imports for consistency
- **Shell handlers path resolution** - Replaced `join(targetPath, '..')` with `dirname(targetPath)` for clarity

### Improved
- **Qdrant listSnapshots performance** - Parallelized `stat()` calls using `Promise.all` for better performance with many snapshots
- **Engine handlers documentation** - Enhanced comment explaining reverse-parsing strategy for Windows paths with colons
- **Test output cleanup** - Removed verbose `[DEBUG]` logs from PostgreSQL integration tests for cleaner output

### Added
- **`spindb databases` command** - New CLI command for managing database tracking within containers:
  - `spindb databases list <container>` - List tracked databases
  - `spindb databases add <container> <database>` - Add database to tracking
  - `spindb databases remove <container> <database>` - Remove database from tracking
  - `spindb databases sync <container> <old> <new>` - Sync tracking after SQL rename operations
  - All subcommands support `--json` flag for scripting
  - Useful for keeping SpinDB's registry in sync after external changes (SQL renames, scripts that create/drop databases)

- **PostgreSQL self-healing binary resolution** - Containers now automatically recover from missing binaries:
  - If exact version binaries are missing, SpinDB finds compatible binaries with the same major version
  - If no compatible binaries exist, prompts to download the current supported version for that major
  - Container config is automatically updated to reflect the actual version used
  - Prevents ENOENT errors when binaries are deleted or moved
  - Start command now checks for any compatible binaries (same major version) instead of requiring exact version match

## [0.21.2] - 2026-01-21

### Fixed
- **JSON output pollution** - Update notification banner no longer appears before JSON output when using `--json` flag. The banner now only displays once when entering the interactive menu.
- **JSON error handling** - Commands with `--json` flag now output proper JSON for error cases instead of human-readable messages:
  - `info` - Empty containers returns `[]`, not found returns `{ "error": "..." }`
  - `create` - Validation errors (invalid format, missing tools, etc.) return JSON
  - `list` - Errors return JSON
  - `start` - No containers, not found, already running errors return JSON
  - `stop` - No running containers, not found, not running errors return JSON
  - `delete` - No containers, not found, running errors return JSON; skips confirmation prompt in JSON mode
  - `backup` - No containers, not running, invalid format errors return JSON
  - `restore` - No containers, not running errors return JSON

### Changed
- **Update notification style** - Simplified from bordered box to clean header lines for better terminal compatibility

## [0.21.1] - 2026-01-21

### Added
- **Universal remote dump support** - All engines now support `dumpFromConnectionString()` for `spindb restore --from-url`:
  - **Redis/Valkey** - Scans all keys from remote server, exports data types (strings, hashes, lists, sets, sorted sets) with TTL preservation
  - **ClickHouse** - Uses HTTP API to fetch schema and export data as SQL INSERT statements
  - **Qdrant** - Creates snapshot on remote server, downloads it, then cleans up
- **FEATURE.md improvements** - Comprehensive documentation for adding REST API engines:
  - REST API engine sub-type documentation
  - Connection string validation guidance for backup-handlers.ts
  - Flat archive handling for server-based engines
  - Docker E2E test patterns for curl-based testing

### Changed
- **Engine management menu UX** - Replaced grouped engine list with flat selectable list showing all installed engines. Added interactive submenu for individual engine management (delete, back navigation).
- **Binary manager flat archive handling** - `BaseBinaryManager.moveExtractedEntries()` now correctly handles flat archives (executables at root) for both Unix and Windows, creating `bin/` subdirectory structure as needed
- **engines.schema.json** - Added "rest" to `queryLanguage` enum for REST API engines

### Fixed
- **Qdrant API response parsing** - Fixed JSON parsing errors for non-JSON endpoints like `/healthz`
- **Qdrant "Run SQL file" menu option** - Hidden for Qdrant since it uses REST API, not CLI
- **Connection string validation** - Added validation for all engines (Qdrant, ClickHouse, Redis, Valkey, MariaDB) in restore menu handlers

### Notes
- Integration tests for `dumpFromConnectionString()` are pending remote database test infrastructure
- Docker E2E backup/restore tests skipped for Qdrant (covered by integration tests)

## [0.21.0] - 2026-01-21

### Added
- **Qdrant engine support** - Full container lifecycle for Qdrant, the vector similarity search engine
  - Downloadable binaries for all platforms (macOS Intel/ARM, Linux x64/ARM, Windows)
  - Version 1 supported (1.16.3 from hostdb)
  - Default port 6333 (REST/HTTP), gRPC port 6334
  - Uses `http://` connection scheme for REST API
  - Backup format: `.snapshot` (Qdrant native snapshot)
  - Collections-based data model (no traditional databases)
  - Full integration tests across all platforms in CI
  - Docker E2E tests included
  - Apache-2.0 licensed
- **Qdrant in Manage Engines menu** - Can now download, list, and delete Qdrant engine versions

### Notes
- Qdrant uses REST API for all operations (no CLI shell like psql/mysql)
- Connect shows API endpoint information instead of launching a shell
- Backup/restore uses Qdrant's snapshot API

## [0.20.1] - 2026-01-20

### Added
- **Docker E2E rename and clone tests** - Extended `pnpm test:docker` to test container rename and clone operations for all server-based engines. Tests verify data persists after rename/clone.
- **Docker E2E idempotency tests** - Added tests for double-start and double-stop operations to verify they warn but don't error.
- **GH Actions rename/clone tests** - Added `test-rename-clone` job testing PostgreSQL rename and clone on Ubuntu, macOS, and Windows.
- **GH Actions ClickHouse rename test** - Added `test-clickhouse-rename` job specifically testing ClickHouse config.xml path regeneration on Ubuntu and macOS.
- **CLI E2E URL command tests** - Added tests for `spindb url` command including `--json` output.
- **CLI E2E connection string tests** - Added tests for `spindb create --from <connection-string>` engine inference.
- **MariaDB version validator tests** - Added unit tests for `parseVersion`, `extractDumpVersion`, and `validateRestoreCompatibility`.
- **MongoDB version validator tests** - Added unit tests for `parseVersion`, `compareVersions`, `isVersionCompatible`, and `getMajorMinorVersion`.
- **ClickHouse version validator tests** - Added unit tests for `parseVersion`, `compareVersions`, `getMajorVersion`, `isVersionSupported`, and `isVersionCompatible`.

### Fixed
- **ClickHouse data loss after rename/clone** - Fixed ClickHouse containers appearing to lose data after rename or clone. The `config.xml` file contained hardcoded absolute paths that weren't updated when the container directory moved. Added `regenerateConfig()` method that rewrites `config.xml` with correct paths after rename/clone operations.

## [0.20.0] - 2026-01-20

### Breaking Changes
- **Removed `--sql` and `--dump` shorthand flags** - The `spindb backup` command no longer accepts `--sql` or `--dump` flags. Use `--format <format>` with engine-specific format names instead.
- **Engine-specific backup format names** - Each engine now has semantically meaningful format names instead of universal `sql`/`dump`:

  | Engine | Formats | Default |
  |--------|---------|---------|
  | PostgreSQL | `sql`, `custom` | `sql` |
  | MySQL/MariaDB | `sql`, `compressed` | `sql` |
  | SQLite/DuckDB | `sql`, `binary` | `binary` |
  | MongoDB | `bson`, `archive` | `archive` |
  | Redis/Valkey | `text`, `rdb` | `rdb` |
  | ClickHouse | `sql` | `sql` |

### Added
- **Docker E2E data lifecycle tests** - Extended `pnpm test:docker` to test full backup/restore cycles for all engines. Tests now seed data, create backups in multiple formats, restore to new databases, and verify data integrity.
- **Self-update E2E test in Docker** - Added `pnpm test:docker -- self-update` to test the update command in a clean Linux environment.
- **Engine-specific backup format types** - Added `PostgreSQLFormat`, `MySQLFormat`, `MongoDBFormat`, `RedisFormat`, etc. type definitions in `types/index.ts` for type-safe format handling.
- **Format validation helpers** - Added `isValidFormat()` and `getValidFormats()` functions in `config/backup-formats.ts` for engine-aware format validation.

### Changed
- **backup-formats.ts refactored** - Complete restructure with dynamic format keys per engine. Uses `formats: Record<string, BackupFormatInfo>` instead of hardcoded `sql`/`dump` keys.
- **backup-formats.ts uses Engine enum** - Keys in `BACKUP_FORMATS` now use `[Engine.PostgreSQL]:` bracket notation instead of string literals for better type safety.
- **CLI format validation** - The backup command now validates format names against the engine's supported formats and provides helpful error messages listing valid options.

### Fixed
- **SQLite/DuckDB restore in Docker** - Fixed SQL file restore failing silently in Docker. Changed from `-init` flag approach to explicit `stdin.end(fileContent)` which works reliably across macOS and Linux.
- **DuckDB SQL dump table names** - Fixed `.mode insert` producing `INSERT INTO "table"` instead of actual table name. Now uses `.mode insert <tablename>` for each table.
- **SQLite/DuckDB restore prompts** - Fixed restore command prompting for database name on file-based engines. Now uses container name directly since the file IS the database.
- **SQLite/DuckDB container tracking** - Fixed restore failing with "container.json not found" by skipping `containerManager.addDatabase()` for file-based engines which use registry instead.
- **SQLite/DuckDB default backup format** - Fixed fallback format defaulting to `'dump'` instead of `'binary'` for file-based engines.
- **MariaDB backup extension** - Fixed backup command producing `.dump` instead of `.sql.gz` for MariaDB compressed backups. Added missing `mariadb` case in `getExtension()`.
- **Docker E2E DuckDB count parsing** - Fixed count extraction matching "64" from "int64" column type instead of actual row count.
- **Redis/Valkey backup format checks** - Fixed format comparisons using `'sql'` instead of `'text'` in backup implementations.
- **MongoDB backup format checks** - Fixed format comparisons using `'dump'` instead of `'archive'` in backup and clone implementations.
- **ClickHouse backup portability** - Fixed backup SQL containing hardcoded database names (e.g., `CREATE TABLE testdb.test_user`) which prevented restoring to different target databases. Backups now generate portable SQL without database prefixes.
- **Redis/Valkey backup and restore format names** - Updated backup and restore modules to return `format: 'text'` instead of `format: 'redis'` or `format: 'valkey'` for consistency with the new semantic format naming.

## [0.19.7] - 2026-01-20

### Added
- **MySQL 9.1 support** - Added MySQL 9.1.0 to version maps and supported versions.

### Changed
- **PostgreSQL now uses BaseServerBinaryManager** - Refactored PostgreSQL binary management to use the same base class as MySQL, MariaDB, Redis, Valkey, and ClickHouse. This consolidates ~600 lines of PostgreSQL-specific code into a ~40-line subclass.
- **PostgreSQL Windows binaries from hostdb** - Windows PostgreSQL binaries now download from hostdb instead of EnterpriseDB (EDB). All platforms now use a unified download source.
- **PostgreSQL client tools bundled** - Client tools (psql, pg_dump, pg_restore) are now bundled in hostdb downloads for all platforms, removing the need for system package manager fallbacks.
- **Platform/Arch enums** - Introduced `Platform` and `Arch` enums in `types/index.ts` for type-safe platform and architecture checks. Refactored all string literal comparisons (`'darwin'`, `'linux'`, `'win32'`, `'arm64'`, `'x64'`) to use enum values across the codebase.
- **Engine enum keys** - `engineDefaults` now uses `Engine` enum values as keys (`[Engine.PostgreSQL]`) instead of string literals for better type safety.
- **Version source consolidation** - Removed duplicated `supportedVersions` from `engineDefaults`. Engines now use `SUPPORTED_MAJOR_VERSIONS` from their respective `version-maps.ts` files as the single source of truth.
- **Logging cleanup** - Changed `console.warn` to `logDebug` in all engine version-maps.ts files to avoid polluting stdout/stderr.
- **Type safety improvements** - Added `isValidEngine()` type guard for safer engine validation. Removed unsafe `as Engine` casts.

### Fixed
- **PostgreSQL version verification** - Fixed version parsing for hostdb PostgreSQL binaries which output `postgres (PostgreSQL) X.Y - Percona Server for PostgreSQL X.Y.Z`. The base class regex expected MySQL/MariaDB format; PostgreSQL now overrides `verify()` with its own format-specific parser.
- **SQLite/DuckDB version fallback** - `getLatestVersion()` now falls back to a sensible major-based version when hostdb or version maps lack an entry, instead of throwing.
- **Partial install cleanup** - MariaDB and MongoDB binary downloads now remove `binPath` on failure to avoid leaving partially extracted installs.

### Removed
- **Dead code** - Removed unused `getPostgresHomebrewBinPath()` function from `engine-defaults.ts`.
- **Obsolete PostgreSQL files** - Removed `core/binary-manager.ts` (PostgreSQL-specific, replaced by base class) and `engines/postgresql/edb-binary-urls.ts` (no longer needed since hostdb hosts Windows binaries).
- **Zonky.io fallback code** - Removed legacy fallback code in PostgreSQL engine that installed client tools via system package managers.

## [0.19.4] - 2026-01-19

### Fixed
- **Self-update now uses correct package manager** - The `spindb update` command now detects which package manager (npm, pnpm, yarn, or bun) was used to install spindb and uses the same one for updates. Previously it always used npm, which failed when spindb was installed with a different package manager.

### Added
- **Self-update E2E test in CI** - New GitHub Actions job that installs spindb@0.19.4 via pnpm and verifies `spindb update -y` works correctly. Runs on PRs to main and via manual workflow dispatch.

## [0.19.3] - 2026-01-19

### Changed
- **README rewrite** - Completely rewrote README.md with stronger value proposition positioning SpinDB as a universal database management tool:
  - New tagline: "One CLI for all your local databases"
  - Added "What is SpinDB?" section defining three core capabilities: database package manager, unified API, and native client
  - Prominent platform coverage table showing 9 engines × 5 platforms = 45 combinations
  - Reframed "Why SpinDB?" to focus on unique strengths rather than defending against Docker
  - Better structure: Quick Start → Why → Commands → Engines → Advanced
  - Stronger examples showing multi-engine/multi-version workflows
  - Emphasizes universality: one consistent API across SQL, NoSQL, key-value, and analytics engines
  - Comprehensive comparison matrix with Docker, DBngin, Postgres.app, and XAMPP
  - Improved organization while preserving all technical depth

## [0.19.2] - 2026-01-18

### Fixed
- **DuckDB engine inference** - Removed `.db` extension from DuckDB file detection. This extension is commonly used by SQLite, so inferring DuckDB was causing misidentification. Now only `.duckdb` and `.ddb` trigger DuckDB inference.
- **DuckDB engines display** - Fixed `spindb engines list` showing DuckDB as "system-installed" even when downloaded from hostdb. Now correctly displays platform, architecture, and size like other engines.
- **DuckDB container rename** - Fixed rename leaving orphaned container directories. Now properly moves the directory before updating the registry (matching SQLite behavior).
- **DuckDB registry race conditions** - Added file-based locking for registry mutations to prevent corruption when multiple processes access the registry concurrently.
- **DuckDB SQL dump escaping** - Fixed potential SQL injection in table names by properly escaping embedded double quotes during backup.
- **ClickHouse multiquery support** - Added `--multiquery` flag to ClickHouse client for running scripts with multiple statements.
- **ClickHouse test reliability** - Improved `waitForMutationsComplete` to distinguish transient errors (connection refused, network issues) from unexpected errors, reducing flaky test failures.
- **DuckDB test isolation** - Fixed tests using shared directory that could cause conflicts. Each test run now uses a unique timestamped directory.

### Changed
- **DuckDB version display** - Updated CLAUDE.md to show full version "1.4.3" instead of just "1" in the Supported Versions table.
- **DuckDB version validation** - `compareVersions()` now throws `TypeError` for invalid version strings instead of silently returning 0. Renamed `getSupportedVersions()` to `getSupportedMajorVersions()` for clarity.
- **Logging guidelines** - Added logging section to CLAUDE.md: use `logDebug()` from `core/error-handler.ts` instead of `console.warn`/`console.log` to avoid polluting stdout/stderr and breaking JSON output modes.
- **FEATURE.md audit** - Fixed incomplete engine lists (added MariaDB, ClickHouse), clarified file counts, fixed incorrect `paths.binaries` reference, added ClickHouse to reference implementations table.
- **FerretDB planning** - Expanded FERRETDB.md with Windows support decision, detailed platform support table, hostdb build guide, and stretch goals section.

## [0.19.2] - 2026-01-18

### Added
- **MIGRATION.md** - Historical guide for migrating engines from system binaries to hostdb, extracted from CLAUDE.md for reference.

### Changed
- **Docker E2E single-engine testing** - Run Docker tests for a single engine with `pnpm test:docker -- {engine}` for faster debugging cycles.
- **CLAUDE.md refactored** - Reduced from 1043 to 271 lines (74% reduction). Added Related Documentation table, Supported Versions table with query languages, Container Config type, critical patterns (KNOWN_BINARY_TOOLS, version-maps sync), engine aliases, test port allocation, and platform philosophy. Moved migration guide to MIGRATION.md.
- **Platform philosophy documented** - Engines no longer require universal OS/architecture support. Future: hostdb and SpinDB will merge to dynamically show available engines per platform.

## [0.19.1] - 2026-01-18

### Changed
- **Faster menu startup** - Parallelized async operations in the interactive menu for faster startup:
  - Container list and engine checks now run concurrently
  - All 9 engine detection checks (PostgreSQL, MySQL, MariaDB, etc.) now run in parallel
  - Container status checks (`isRunning`) now run in parallel instead of sequentially

## [0.19.0] - 2026-01-18

### Added
- **DuckDB engine support** - Full container lifecycle for DuckDB, the embedded OLAP database
  - Downloadable binaries for all platforms (macOS Intel/ARM, Linux x64/ARM, Windows)
  - File-based database (like SQLite) - no server process, no port management
  - Version 1 supported (1.4.3 from hostdb)
  - Uses `duckdb://` connection scheme
  - Backup formats: `.sql` (SQL dump), `.duckdb` (binary copy)
  - Full integration with SpinDB registry for tracking database files
  - MIT licensed

### Fixed
- **Binary extraction for flat archives** - DuckDB hostdb archive has flat structure (binary at root, no `bin/` subdirectory). Updated binary managers for both DuckDB and SQLite to detect flat archives and create the `bin/` subdirectory during extraction for consistent structure across all engines.
- **Container manager registry handling** - Added DuckDB registry support to container-manager.ts for `getConfig`, `exists`, `list`, `rename`, and `delete` operations. File-based databases (SQLite, DuckDB) use registries instead of container directories.
- **MySQL CI cache version mismatch** - CI was caching MySQL version 9 but engines.json default is 8.0.40, causing Docker tests to re-download MySQL every run. Fixed by aligning CI cache key to `mysql-8.0`.
- **ClickHouse binary not found after download** - `KNOWN_BINARY_TOOLS` in dependency-manager.ts was missing 'clickhouse' and several other tools. This caused `findBinary()` to skip the config lookup and fall back to PATH search only. Fixed by adding all missing tools: clickhouse, postgres, pg_ctl, initdb, mariadb tools, and sqlite tools.
- **DuckDB "not running" error** - The `spindb run` command only checked for SQLite as a file-based database, causing DuckDB containers to fail with "not running" error. Fixed by adding DuckDB to the file-based engine check.

### Changed
- **Test reliability for file-based databases** - SQLite and DuckDB integration tests now verify they're using downloaded binaries (`source: 'bundled'`), not system binaries (`source: 'system'`). Tests fail fast with clear instructions if system binaries are configured, ensuring extraction bugs are caught.
- **Docker E2E tests** - Added ClickHouse and DuckDB to the Docker test suite (`pnpm test:docker`). Updated FEATURE.md with clearer guidance on adding new engines to Docker tests, including file-based engine handling.

## [0.18.1] - 2026-01-18

### Fixed
- **ClickHouse engine** - Fixed unstable tests
  - Added timeout to connection attempts
  - Added retry logic for connection attempts


## [0.18.0] - 2026-01-17

### Added
- **ClickHouse engine support** - Full container lifecycle for ClickHouse, the column-oriented OLAP database
  - Downloadable binaries for macOS and Linux (Intel/ARM) from hostdb
  - Note: Windows not supported (hostdb doesn't provide Windows binaries)
  - Version 25.12 supported (YY.MM format versioning)
  - Uses unified `clickhouse` binary with subcommands (server, client)
  - Default port 9000 (native TCP), HTTP port 8123
  - Uses SQL query language (ClickHouse SQL dialect)
  - XML configuration files (config.xml, users.xml)
  - Backup format: `.sql` (DDL + INSERT statements)
  - Full integration tests across macOS and Linux CI
  - Apache-2.0 licensed

## [0.17.3] - 2026-01-16

### Fixed
- **`pnpx spindb` now works correctly** - Fixed "tsx loader not found" error when running via pnpx
  - Root cause: pnpm's content-addressable store places dependencies in different paths than npm/yarn
  - Changed from hardcoded `node_modules/tsx/` path lookup to Node's module resolution via `createRequire`
  - Now works with npm, pnpm, yarn, and any node_modules structure

## [0.17.2] - 2026-01-14

### Fixed
- **Windows Redis and Valkey CI tests** - Fixed servers failing to start on Windows with "Connection refused" errors
  - Root cause: MSYS2/Cygwin-built binaries expect paths in `/cygdrive/c/...` format, not `C:\...`
  - Added `toCygwinPath()` helper to convert Windows paths for Redis and Valkey config files
  - Added Promise-based spawn with proper error handling (following MySQL's working pattern)
  - Added diagnostic output capturing stderr/stdout and log file content on failure

### Changed
- **Valkey port conflict test** - Aligned with Redis test behavior (verifies container creation without attempting conflicting start)
- **CI workflow** - Added Valkey to commented-out Linux ARM64 test section for future enablement
- **FEATURE.md** - Added documentation notes:
  - Updating ARM64 tests when adding new engines
  - Adding engine keyword to package.json for npm discoverability

## [0.17.1] - 2026-01-14

### Changed
- **CI workflow improvements**
  - Add `hostdb-sync` to ci-status job dependencies array
  - Add `hostdb-sync` result check to final status validation
  - Update feature branch trigger to valkey branch
  - Update TODO comment formatting for dev branch push

### Fixed
- **Documentation updates**
  - Add file-based engine edge cases table to FEATURE.md (start/stop/port/status behavior differences)
  - Various code quality improvements from CodeRabbit review suggestions

## [0.17.0] - 2026-01-14

### Added
- **Valkey engine support** - Full container lifecycle for Valkey, the Redis fork with BSD-3 licensing
  - Downloadable binaries for all platforms (macOS Intel/ARM, Linux x64/ARM, Windows)
  - Multi-version support: Run Valkey 8 and 9 simultaneously
  - Supported versions: 8, 9 (synced with hostdb releases.json)
  - Tools bundled: valkey-server, valkey-cli
  - Default port 6379 (same as Redis, auto-increments if occupied)
  - Uses `redis://` connection scheme for client compatibility
  - Backup formats: `.valkey` (text commands) and `.rdb` (RDB snapshot)
  - Full integration tests across macOS, Linux, and Windows CI
  - Support for `iredis` enhanced CLI (Redis-protocol compatible)
- **MongoDB binary downloads from hostdb** - MongoDB now uses pre-built binaries from [hostdb](https://github.com/robertjbass/hostdb) instead of system package managers
  - Downloadable binaries for all platforms (macOS, Linux, Windows)
  - Multi-version support: Run MongoDB 7.0 and 8.0 simultaneously
  - No more dependency on Homebrew, apt, or Chocolatey for MongoDB
  - Supported versions: 7.0, 8.0, 8.2 (synced with hostdb releases.json)
  - All tools bundled: mongod, mongosh, mongodump, mongorestore
- **Redis binary downloads from hostdb** - Redis now uses pre-built binaries from [hostdb](https://github.com/robertjbass/hostdb) instead of system package managers
  - Downloadable binaries for all platforms (macOS, Linux, Windows)
  - Multi-version support: Run Redis 7 and 8 simultaneously
  - No more dependency on Homebrew, apt, or package managers for Redis
  - Supported versions: 7, 8 (synced with hostdb releases.json)
  - Tools bundled: redis-server, redis-cli
- **SQLite binary downloads from hostdb** - SQLite now uses pre-built binaries from [hostdb](https://github.com/robertjbass/hostdb) instead of system binaries
  - Downloadable binaries for all platforms (macOS Intel/ARM, Linux x64/ARM, Windows)
  - No more dependency on system-installed sqlite3
  - Supported version: 3 (synced with hostdb releases.json)
  - Tools bundled: sqlite3, sqldiff, sqlite3_analyzer, sqlite3_rsync
- **MongoDB, Redis, and SQLite in Manage Engines menu** - Can now download, list, and delete engine versions for all databases

### Changed
- **MongoDB, Redis, and SQLite now use downloaded binaries** - No longer requires system-installed binaries
  - Legacy containers created with system binaries are treated as orphaned and will prompt to download matching version
- **CI workflow** - All engine tests now use downloaded binaries from hostdb on all platforms

### Removed
- **Legacy binary detection code** - Old system binary detection code for MongoDB and Redis (available in git history if needed)

## [0.16.0] - 2026-01-09

### Added
- **MySQL binary downloads from hostdb** - MySQL now uses pre-built binaries from [hostdb](https://github.com/robertjbass/hostdb) instead of system package managers
  - Downloadable binaries for all platforms (macOS Intel/ARM, Linux x64/ARM, Windows)
  - Multi-version support: Run MySQL 8.0 on port 3306 and MySQL 9 on port 3307 simultaneously
  - No more dependency on Homebrew, apt, or Chocolatey for MySQL
  - Supported versions: 8.0, 8.4, 9 (synced with hostdb releases.json)
  - Client tools (mysql, mysqldump, mysqladmin) bundled with binaries
- **MySQL in Manage Engines menu** - Can now download, list, and delete MySQL engine versions like PostgreSQL and MariaDB
- **`getMysqlClientPath()` method in BaseEngine** - Engine-specific client path method for bundled MySQL binaries

### Changed
- **MySQL now uses downloaded binaries** - No longer requires system-installed MySQL
  - Removed Linux workaround that used MariaDB as MySQL replacement
  - All platforms now use genuine MySQL binaries from hostdb
  - Legacy containers created with system MySQL are treated as orphaned and will prompt to download matching version
- **MySQL default version** - Changed from 9.0 to 9 (matching hostdb release naming)
- **MySQL supported versions** - Updated to 8.0, 8.4, 9 (matching what's available in hostdb)
- **CI workflow** - MySQL tests now run on all platforms (Linux added) using downloaded binaries

### Removed
- **MariaDB as MySQL fallback on Linux** - No longer needed since hostdb provides MySQL binaries for Linux
- **System package manager dependency for MySQL** - No more brew install mysql or apt install mysql-server required

## [0.15.2] - 2026-01-09

### Fixed
- **MariaDB Linux/Windows CI failures** - Fixed MariaDB engine failing on Linux and Windows in GitHub Actions
  - Added `--no-defaults` to MariaDB server startup to prevent reading config files with MySQL X Protocol options (`mysqlx-bind-address`) that MariaDB doesn't support
  - Removed unsupported options (`--auth-root-authentication-method`, `--basedir`) from Windows `mariadb-install-db.exe` initialization

### Changed
- **TODO.md updated** - Added parallel CI matrix item for all 5 platform/arch combinations and fixed missing `linux-arm64` in Homebrew binary platforms

## [0.15.1] - 2026-01-09

### Fixed
- **MariaDB/MySQL binary conflict resolved** - MariaDB now registers binaries under native names (`mariadb`, `mariadb-dump`, `mariadb-admin`) instead of mysql-named binaries
  - Prevents MariaDB binaries from being used by MySQL engine (caused authentication plugin errors)
  - Each engine now has completely separate binary registrations
  - Test helpers updated to call correct client path method for each engine
- **Emoji spacing in CLI** - Fixed narrow rendering of SQLite (🪶) and MariaDB (🦭) icons by adding trailing space

### Changed
- **MariaDB versions synced with hostdb** - Now supports all versions available in hostdb releases.json:
  - 10.11 (LTS), 11.4 (LTS), 11.8 (latest)
- **PostgreSQL 14 removed** - Version 14 is no longer available in hostdb releases, removed from supported versions
  - Supported versions: 15, 16, 17, 18
- **MariaDB now appears in Manage Engines menu** - Can download, list, and delete MariaDB engine versions like PostgreSQL

### Added
- **`getMariadbClientPath()` method in BaseEngine** - Engine-specific client path method for MariaDB
- **Documentation for hostdb engine migration** - CLAUDE.md now includes comprehensive guide for migrating system-installed engines to hostdb downloadable binaries

## [0.15.0] - 2026-01-08

### Added
- **MariaDB engine support** - Full container lifecycle for MariaDB using pre-compiled binaries from [hostdb](https://github.com/robertjbass/hostdb)
  - Downloadable binaries for all platforms (macOS Intel/ARM, Linux x64/ARM, Windows)
  - Create, start, stop, delete containers
  - Backup with mariadb-dump in SQL (`.sql`) or compressed (`.sql.gz`) format
  - Restore from SQL or compressed backups
  - Clone containers
  - Run SQL files or inline SQL via `spindb run`
  - Client tools (mariadb, mariadb-dump, mariadb-admin) bundled with binaries
  - Version 11.8 supported (more versions coming as hostdb expands)
  - Default port 3307 to avoid conflict with MySQL
  - Full integration tests across macOS, Linux, and Windows CI
- New alias `maria` for MariaDB engine (e.g., `spindb create mydb -e maria`)

### Changed
- Updated documentation to reflect MariaDB as a first-class engine with downloadable binaries
- Roadmap updated: MariaDB moved from "planned" to "shipped"

## [0.14.0] - 2026-01-08

### Changed
- **PostgreSQL binary source migration** - Replaced zonky.io with [hostdb](https://github.com/robertjbass/hostdb) for macOS/Linux binaries
  - Downloads from GitHub Releases instead of Maven Central
  - Same PostgreSQL versions supported (14, 15, 16, 17, 18)
  - Windows continues to use EnterpriseDB (EDB) binaries
  - macOS binaries now include client tools (psql, pg_dump, pg_restore)
- **Engine deletion now stops running containers first** - Before deleting a PostgreSQL engine, all running containers using that version are gracefully stopped
  - Shows warning about which containers will be stopped
  - Falls back to direct process kill (SIGTERM/SIGKILL) if pg_ctl fails
  - Prompts for confirmation if any containers fail to stop

### Added
- **Orphaned container support** - PostgreSQL containers can now exist without their engine binary installed
  - Deleting an engine no longer requires deleting containers first
  - Container data is preserved in `~/.spindb/containers/`
  - Starting an orphaned container prompts to download the missing engine
  - Stopping an orphaned container uses direct process kill instead of pg_ctl
- **`killProcess()` method in ProcessManager** - Direct process termination via SIGTERM/SIGKILL for cases where pg_ctl is unavailable
  - Sends SIGTERM first for graceful shutdown
  - Waits up to 10 seconds, then sends SIGKILL if needed
  - Used as fallback when engine binary is missing

### Fixed
- **Binary extraction for nested tar.gz structures** - Some hostdb releases package binaries in a nested `postgresql/` directory
  - Extraction now detects and handles both flat (`bin/`, `lib/`, `share/` at root) and nested (`postgresql/bin/`, etc.) structures
  - Fixes "PostgreSQL binary not found" errors when downloading certain versions

### Documentation
- Updated CLAUDE.md to reflect hostdb migration and orphaned container support
- Updated code comments in `version-maps.ts`, `binary-manager.ts`, and `binary-urls.ts` to reference hostdb instead of zonky.io

## [0.13.4] - 2026-01-02

### Added
- **Version-specific binary validation for system engines** - MySQL, MongoDB, and Redis now validate that the requested version is actually installed
  - Container creation fails with helpful error if requested version is not available
  - Error message lists available versions with install commands (e.g., `brew install redis@7`)
  - Stores binary path in container config to ensure version consistency across restarts

### Changed
- **Binary path stored in container config** - System-installed engines (MySQL, MongoDB, Redis) now store the exact binary path used during creation
  - Containers use the stored binary path when starting, preventing silent fallback to different versions
  - Legacy containers without `binaryPath` fall back to version detection with clear error messages
- **Version-specific Homebrew path detection** - Added comprehensive path detection for versioned Homebrew formulas:
  - MySQL: `mysql@5.7`, `mysql@8.0`, `mysql@8.4`, `mysql@9.0`
  - MongoDB: `mongodb-community@6.0`, `mongodb-community@7.0`, `mongodb-community@8.0`
  - Redis: `redis@6.2`, `redis@7.0`, `redis@7.2`, `redis@8.0`, `redis@8.2`

### Fixed
- **Silent version fallback bug** - Previously, containers could silently use a different version than requested if the exact version wasn't installed. Now throws a clear error with available versions.
- **Homebrew formula suggestions in error messages** - Install commands now suggest correct versioned formulas:
  - Redis: `redis@7.2`, `redis@8.2` (was incorrectly suggesting `redis@7`, `redis@8`)
  - MySQL: `mysql@8.0` (was incorrectly suggesting `mysql@8.0.0`)
  - MongoDB: `mongodb-community@7.0` (was incorrectly suggesting `mongodb-community@7.0.0`)
- **Integration tests use dynamic versions** - Tests now detect installed engine versions instead of hardcoding, preventing failures when specific versions aren't installed

## [0.13.3] - 2026-01-02

### Added
- **`backups` command** - List backup files in the current directory or a specified directory
  - Detects backup format from file extension (`.sql`, `.dump`, `.sqlite`, `.archive`, `.rdb`, `.redis`, `.sql.gz`)
  - Shows filename, size, modified time, format, and engine icon
  - `--all` flag to include backups from `~/.spindb/backups`
  - `--limit` to control number of results (default: 20)
  - `--json` for machine-readable output
- **Redis text backup format (`.redis`)** - New human-readable backup format for Redis
  - Exports all keys as Redis commands that can be replayed
  - Supports strings, hashes, lists, sets, and sorted sets
  - Preserves TTLs on keys
  - Can be edited manually and restored with `spindb restore`
  - Restore pipes commands to running Redis instance (no restart required)
  - Interactive prompt for merge vs replace behavior (FLUSHDB)
  - Content-based detection: Files with Redis commands are recognized regardless of extension (e.g., `users.txt`, `data`)
- **Backup/restore in container submenu** - Access backup and restore directly from a container's menu
- **Restore from connection string in submenu** - Pull data from remote PostgreSQL, MySQL, or MongoDB databases
- **Backup directory selection** - Choose output directory (current directory or custom path) in interactive backup flow
- **Backup size estimate** - Shows estimated database size before backup starts
- **Large backup confirmation** - Warns and prompts for confirmation when restoring files >1GB
- **Auto-select single database** - Automatically selects the database when container has only one during restore
- **Centralized backup format configuration** - New `config/backup-formats.ts` provides consistent format metadata across CLI

### Changed
- **Engine-specific backup format prompts** - Interactive backup now shows appropriate formats per engine:
  - PostgreSQL: `.sql` / `.dump`
  - MySQL: `.sql` / `.sql.gz`
  - SQLite: `.sql` / `.sqlite`
  - MongoDB: `.bson` / `.archive`
  - Redis: `.redis` / `.rdb`
- **Backup/restore icon swap** - Now uses `↓` for backup (download) and `↑` for restore (upload) for intuitive visual metaphor
- **Refactored backup handlers** - Reduced code duplication with shared `performBackupFlow` function
- **Redis restore UX** - Skips "Create new database" prompt since Redis uses numbered databases (0-15)
- **Redis integration tests expanded** - New tests for text format backup/restore, merge vs replace modes, and content-based format detection

### Fixed
- **Redis text backup shell escaping** - Fixed `KEYS *` and other commands with special characters being incorrectly expanded by shell

## [0.13.2] - 2026-01-01

### Added
- **Windows CI support for Redis** - Full Redis integration tests now run on Windows
  - Direct download from GitHub releases (memurai-io/redis) instead of Chocolatey for reliability
  - Comprehensive path detection across multiple installation locations
  - Enhanced error handling with detailed diagnostics when Redis binaries aren't found

### Changed
- Redis Windows installation in CI now uses direct GitHub download approach for faster, more reliable builds

## [0.13.0] - 2026-01-01

### Added
- **Redis support** - Full container lifecycle for Redis 6, 7, and 8
  - Create, start, stop, delete containers
  - Backup with BGSAVE/RDB and restore from RDB files
  - Clone containers via backup/restore
  - Run Redis commands via files or inline via `spindb run`
  - System binary detection for `redis-server` and `redis-cli`
  - Support for `--iredis` enhanced CLI flag
  - Multi-version support via Homebrew versioned formulas (`redis@7`, `redis@6`)
  - Full macOS and Linux CI integration tests (Windows to follow)
- Redis and MongoDB added to `spindb engines` list output

### Changed
- **`run` command:** Added `-c, --command` flag for inline commands (preferred over `--sql` which is now deprecated but still works)
- **`create` command:** Changed `--version` to `--db-version` to avoid conflict with global `-v, --version` flag

## [0.12.4] - 2025-12-30

### Added
- **Redis engine specification** - Added REDIS-SPEC.md documenting the implementation plan for Redis support

## [0.12.3] - 2025-12-30

### Added
- **CHEATSHEET.md** - Quick reference card with common commands, workflows, and scripting patterns (EXAMPLES.md content consolidated here)

## [0.12.2] - 2025-12-30

### Fixed
- **Windows MongoDB test failures** - Test helpers now use platform-aware shell quoting (double quotes on Windows, single quotes on Unix) for `mongosh --eval` commands

### Changed
- **Simplified test scripts** - Removed redundant `--test-concurrency=1` flag from all test scripts; `--experimental-test-isolation=none` is sufficient to disable worker isolation
- **CI: Added MongoDB binary verification on Windows** - Post-install step verifies `mongod`, `mongosh`, and `mongodump` are usable before running tests

## [0.12.0] - 2025-12-30

### Added
- **MongoDB support** - Full container lifecycle for MongoDB 6.0, 7.0, and 8.0
  - Create, start, stop, delete containers
  - Backup with `mongodump` and restore with `mongorestore`
  - Clone containers
  - Run JavaScript files or inline scripts via `spindb run`
  - System binary detection for `mongod`, `mongosh`, `mongodump`, `mongorestore`
  - Full cross-platform support (macOS, Linux, Windows) with CI integration tests

## [0.11.2] - 2025-12-29

### Changed
- CI: Parallelized test execution with caching for faster builds
- CI: Updated to Node.js 22
- CI: Added `--test-concurrency=1` flag to all test scripts to prevent macOS Node 22 serialization bug

## [0.11.0] - 2025-12-29

### Highlights

**PostgreSQL 18 is now supported and is the new default version.** PostgreSQL 18 was released on September 25, 2025 and brings significant performance improvements including up to 3x faster I/O operations, virtual generated columns, and the new `uuidv7()` function.

### Added
- **PostgreSQL 18 support** - Added PostgreSQL 18.1.0 as a supported version (now the default for new containers)
- **Pre-commit hook for new PostgreSQL versions** - Automatically alerts when new PostgreSQL major versions are available on zonky.io but not yet supported by SpinDB (`scripts/check-pg-versions.ts`)
- **Unit tests for `getInstallCommand()`** - 3 new tests verifying cross-platform install command generation
- **CLI E2E tests for backup/restore/clone** - 15 new tests covering:
  - SQL backup creation and JSON output
  - Restore to new database
  - Restore with `--force` flag to replace existing database
  - Data verification after restore
  - Clone stopped container
  - Clone metadata (`clonedFrom` field)

### Changed
- Exported `getInstallCommand()` from `engines/postgresql/version-validator.ts` for testability
- Added clarifying comment for retry loop behavior in restore flow

### Fixed
- **Interactive restore "press Enter to go back" now works correctly** - Empty input at connection string and file path prompts now returns to container selection instead of exiting the wizard
- **Fixed inaccurate navigation comments** - Updated comments to accurately describe `continue` behavior (returns to container selection, not source selection)
- **Consistent use of `pressEnterToContinue()` helper** - Replaced 6 manual `inquirer.prompt` patterns with the shared helper for consistent UX

## [0.10.6] - 2025-12-29

### Changed
- **Refactored `handleRestore` from recursive to loop-driven** - Back navigation now uses `while(true)` with `continue` instead of recursive calls, eliminating stack growth
- **`dumpFromConnectionString` no longer logs warnings directly** - Warnings are now returned in the result object; CLI callers handle display (better separation of concerns)
- **Cross-platform install command generation** - `getInstallCommand` now uses `detectPackageManager()` to generate appropriate commands for apt, yum, dnf, pacman, and brew
- **Renamed `detectInstalledHomebrewPostgres` to `detectInstalledPostgres`** - Name now reflects cross-platform behavior (macOS Homebrew + Linux APT)
- **Consolidated `MISSING_DEPENDENCY` error code** - Removed redundant alias, now only uses `DEPENDENCY_MISSING`

### Fixed
- **Container creation duplicate-name loop** - Users can now cancel by pressing Enter (was previously stuck requiring Ctrl+C)
- **Added `warnings` field to `DumpResult` type** - Proper type safety for warning propagation

## [0.10.5] - 2025-12-29

### Added
- **Menu navigation improvements** - All interactive menus now have "Back" and "Back to main menu" options
  - Container creation wizard: step-by-step flow with back navigation at each step (engine, version, name, port, database)
  - Backup/restore flows: back options at container selection, source selection, and format prompts
  - Consistent navigation using `←` for back and `⌂` for main menu
- **Restore mode selection** - Interactive restore now prompts for restore mode
  - "Create new database" - Restore into a new database without affecting existing data
  - "Replace existing database" - Overwrite an existing database (with confirmation)
  - Shows existing databases in container before prompting for target name

### Changed
- Standardized menu icon from `🏠` to `⌂` for consistent terminal width

### Fixed
- TypeScript function overloads added to prompt functions for proper type inference when using `allowBack` option

## [0.10.4] - 2025-12-28

### Changed
- Updated tagline from "Local databases without the Docker baggage" to "The first npm CLI for running local databases without Docker"
- Added XAMPP to feature comparison table in README
- Added new "Platform Support vs Alternatives" comparison table showing architecture-specific support across macOS, Linux, and Windows

## [0.10.3] - 2025-12-28

### Added
- **Automatic PostgreSQL client tools installation** - SpinDB now auto-installs psql, pg_dump, pg_restore when missing from zonky.io binaries
  - macOS: Installs via Homebrew (`postgresql@17`) and registers tool paths
  - Linux: Downloads from PostgreSQL apt repository and extracts to binary directory
  - CI environments: Auto-installs without prompting (detects `CI`, `GITHUB_ACTIONS` env vars)
- **`engines download` command expanded** - Now supports MySQL and SQLite installation via system package managers
  - `spindb engines download mysql` - Installs via Homebrew (macOS), apt/mariadb (Linux), or Chocolatey (Windows)
  - `spindb engines download sqlite` - Installs via system package manager
  - PostgreSQL continues to download binaries from zonky.io (macOS/Linux) or EDB (Windows)

### Changed
- CI workflow now uses SpinDB for all engine installations instead of direct package manager calls
- Dependency manager allows passwordless sudo in CI environments (GitHub Actions, GitLab CI, etc.)

## [0.10.2] - 2025-12-27

### Added
- **Unified CI workflow** - Consolidated GitHub Actions workflow (`ci.yml`) replacing separate platform workflows
  - Runs unit tests, PostgreSQL, MySQL, SQLite integration tests across Ubuntu, macOS, and Windows
  - Includes lint and type checking job
  - CLI E2E test job for full command workflow validation
  - Concurrency controls to cancel in-progress runs on new pushes
- **CLI end-to-end tests** (`tests/integration/cli-e2e.test.ts`) - Tests actual CLI commands rather than core modules
  - Version, help, doctor, and engines command tests
  - Full PostgreSQL workflow: create → list → start → info → url → run SQL → stop → delete
  - Full SQLite workflow: create → list → info → run SQL → delete
  - Error handling tests for invalid inputs
- `test:cli` npm script for running CLI E2E tests independently

### Changed
- Test container name generation uses underscores instead of hyphens for PostgreSQL compatibility (database names can't contain hyphens)
- Moved `EVALUATION.md` to `evaluations/` directory

### Removed
- Separate Windows test workflow (`test-windows.yml`) - functionality merged into unified CI workflow

## [0.10.1] - 2025-12-27

### Added
- **--json flag for all data-outputting commands** - Enable scriptable, machine-readable output across the CLI
  - `spindb backup --json` - Returns backup path, size, format, database, and container
  - `spindb restore --json` - Returns success status, database, format, source type, and connection string
  - `spindb create --json` - Returns container name, engine, version, port, database, and connection string
  - `spindb start --json` - Returns container name, port, connection string, and port change status
  - `spindb stop --json` - Returns stopped container names and count
  - `spindb delete --json` - Returns deleted container name and engine
  - `spindb clone --json` - Returns source, target, new port, and connection string
  - `spindb edit --json` - Returns container name and changes made (rename, port, relocate, config)
- **--force flag for restore command** - Overwrite existing databases without confirmation
  - `spindb restore <container> <backup> -d <database> --force` - Drops and recreates database
  - Interactive confirmation prompt when database exists (unless --force or --json mode)
  - Automatic cleanup of old database before restoration

### Changed
- **Restore command now checks for existing databases** - Prevents accidental data loss
  - Prompts user for confirmation before overwriting existing database
  - Drops existing database and removes from tracking before restoration
  - In --json mode, exits with error if database exists without --force flag

## [0.10.0] - 2025-12-26

### Added
- **Windows support** - Full cross-platform support for Windows x64
  - PostgreSQL binaries from EnterpriseDB (EDB) official distribution
  - Platform abstraction via `Win32PlatformService` class
  - Process management using `taskkill` instead of Unix signals
  - MySQL skips Unix socket on Windows (TCP only)
  - SQLite cross-platform binary detection
  - Windows package managers: Chocolatey, winget, Scoop
  - GitHub Actions Windows CI workflow
- `unzipper` dependency for cross-platform ZIP extraction
- `engines/postgresql/edb-binary-urls.ts` - EDB binary URL builder for Windows

### Changed
- Binary manager now uses `unzipper` npm package instead of shell commands for ZIP extraction
- Platform service extended with `getNullDevice()`, `getExecutableExtension()`, `terminateProcess()`, `isProcessRunning()` methods
- MySQL process termination now uses platform service abstraction
- Process manager now uses `platformService.getNullDevice()` instead of hardcoded `/dev/null`

## [0.9.3] - 2025-12-07

### Added
- **SQLite registry migration** - Registry moved from `~/.spindb/sqlite-registry.json` into `~/.spindb/config.json`
  - Centralized storage under `registry.sqlite` with `version`, `entries`, and `ignoreFolders` fields
  - Backwards compatible: registry facade API unchanged for existing code
- **CWD scanning for SQLite files** - Auto-detect unregistered `.sqlite`, `.sqlite3`, `.db` files
  - `spindb list` now scans current directory and prompts to register discovered files
  - `--no-scan` flag to skip CWD scanning
  - Option to ignore folder permanently ("don't ask again for this folder")
- **`attach` command** - Register existing SQLite database files with SpinDB
  - `spindb attach <path> [--name <name>] [--json]`
  - Auto-derives container name from filename if not specified
- **`detach` command** - Unregister SQLite database (keeps file on disk)
  - `spindb detach <name> [--force] [--json]`
  - Confirmation prompt unless `--force` flag used
- **`sqlite` subcommand group** - SQLite-specific operations
  - `spindb sqlite scan [--path <dir>]` - Scan folder for unregistered files
  - `spindb sqlite ignore [folder]` - Add folder to ignore list (defaults to CWD)
  - `spindb sqlite unignore [folder]` - Remove folder from ignore list (defaults to CWD)
  - `spindb sqlite ignored` - List all ignored folders
  - `spindb sqlite attach` - Alias for top-level attach
  - `spindb sqlite detach` - Alias for top-level detach
- **Detach option in interactive menu** - SQLite containers now show "Detach from SpinDB" in submenu
- Unit tests for `ignoreFolders` functionality (8 new tests)
- Unit tests for `deriveContainerName` scanner function (8 new tests)

### Changed
- Doctor command now shows ignored folders count in SQLite registry details
- SQLite registry now uses O(1) lookup for ignored folders via `Record<string, true>`

### Removed
- `~/.spindb/sqlite-registry.json` file (migrated to config.json)
- `getSqliteRegistryPath()` function from paths.ts (no longer needed)

## [0.9.2] - 2025-12-07

### Added
- STYLEGUIDE.md documenting coding conventions for OSS contributors
- ESLint rule `@typescript-eslint/consistent-type-imports` to enforce type import conventions

### Changed
- Renamed UI theme helper functions from generic names to `ui*` prefix for clarity:
  - `success` → `uiSuccess`
  - `error` → `uiError`
  - `warning` → `uiWarning`
  - `info` → `uiInfo`
- Standardized error variable naming: all catch blocks now use `error` instead of `err`

## [0.9.1] - 2025-12-06

### Added
- `--start` flag for `create` command to start container immediately after creation (skip prompt)
- `--no-start` flag for `create` command to skip starting container after creation
- `--connect` flag for `create` command to open shell connection after creation (implies `--start`)
- SQLite now appears in `engines` list (CLI and interactive menu)
- `handleSqliteInfo()` function in interactive menu to display SQLite installation details
- Database name validation functions (`isValidDatabaseName`, `assertValidDatabaseName`) for SQL injection prevention
- Unit tests for database name validation (15 new tests)
- Throw assertion to dependency-manager test to verify error is actually thrown
- Mock restoration to port-manager test to prevent test pollution

### Fixed
- Column alignment in engines list now properly handles emoji width with `padWithEmoji()` helper
- SQL injection vulnerability via unsanitized database names in PostgreSQL and MySQL engines
- Resource leak in port manager where socket wasn't closed on non-EADDRINUSE errors
- MySQL start promise that could hang indefinitely when `mysqladmin` path is null
- MySQL backup pipeline double-rejection causing unhandled rejection errors
- Restore command now uses TransactionManager for proper rollback on failure
- Clone and rename operations now use TransactionManager for atomicity
- Init cleanup now properly removes data directory on initialization failure
- Restore success check now properly requires exit code 0 (previously could hide failures with no stderr)
- Clone command now validates target name doesn't already exist before starting clone operation
- Clone operation in menu now properly handles errors with spinner feedback
- SQLite file extension validation now case-insensitive (accepts .SQLITE, .DB, etc.)
- Edit command `--set-config` now properly fails if engine doesn't support config editing (previously silent no-op)
- SQLite integration tests now use `execFile` instead of shell interpolation to prevent command injection
- BinarySource type check in config-manager tests now validates actual type union (`bundled | system | custom`)

### Changed
- Engines list display now uses consistent `padWithEmoji()` function across CLI and menu
- Emoji width detection upgraded from limited Unicode range to `\p{Emoji}` property escape for full coverage
- MySQL compressed backup now properly waits for both pipeline AND process exit before resolving
- Database name validation now rejects hyphens (require quoted identifiers in SQL, causing user confusion)

## [0.9.0] - 2025-12-06

### Added
- **SQLite engine support** - File-based database engine, no server process required
  - Databases stored in project directories (CWD by default), not ~/.spindb/
  - Registry system at `~/.spindb/sqlite-registry.json` to track database file locations
  - Full lifecycle support: create, delete, connect, backup, restore, rename
  - Create with `--path` option for custom file location
  - Enhanced CLI support with `litecli`
  - Relocate databases with `spindb edit mydb --relocate ~/new/path`
  - Status shows "available"/"missing" instead of "running"/"stopped"
- **`doctor` command** - System health checks and diagnostics
  - Checks configuration validity and binary cache staleness
  - Reports container status across all engines
  - Detects orphaned SQLite registry entries (files deleted outside SpinDB)
  - Verifies database tool availability
  - Interactive action menu to fix issues
  - JSON output with `--json` flag
  - Available in both CLI (`spindb doctor`) and interactive menu
- `logs` command to view container logs (`--follow`, `-n`, `--editor` options)
- `--json` flag for `config show` and `url` commands
- `status` alias for `info` command
- `shell` alias for `connect` command
- Port availability validation in `edit` command
- `--max-connections` flag for `create` command to customize connection limits
- `--set-config` flag for `edit` command to modify PostgreSQL config values
- Interactive config editing in `edit` menu for PostgreSQL containers
- Higher default `max_connections` (200) for new PostgreSQL and MySQL containers to support parallel builds (Next.js, etc.)
- `--relocate` flag for `edit` command to move SQLite database files
  - Supports tilde expansion (`~/path`), relative paths, and directories
  - Auto-creates destination directories if needed
  - Updates both container config and SQLite registry
  - `--overwrite` flag to replace existing destination file
  - Cross-filesystem moves supported (copy+delete fallback for EXDEV)

### Changed
- Refactored interactive menu from single 2749-line file into modular handler structure
  - New `cli/commands/menu/` directory with feature-specific handler modules
  - Extracted: `container-handlers.ts`, `backup-handlers.ts`, `shell-handlers.ts`, `sql-handlers.ts`, `engine-handlers.ts`, `update-handlers.ts`
  - Shared utilities in `shared.ts` (`MenuChoice` type, `pressEnterToContinue`)
- Converted dynamic imports to static top-level imports across codebase for better maintainability
- SQLite containers now properly rename via registry instead of container directories
- Container list display improved for narrow terminals with emoji width handling

### Fixed
- SQLite container deletion now properly cleans up container directories in `~/.spindb/containers/sqlite/`
- SQLite relocation now updates both container config and registry (prevents "missing" status)
- Tilde expansion in paths (`~/path` now correctly expands to home directory)
- SQLite creation no longer prompts for port
- SQLite shell options now show sqlite3/litecli instead of psql/pgcli
- Container rename now works correctly for SQLite containers

## [0.7.1] - 2025-11-30

### Changed
- Improved file path prompt UX by moving instructions above input field

## [0.7.0] - 2025-11-29

### Added
- `run` command to execute SQL files against containers
- Inline SQL support with `--sql` flag
- Engine enum for improved type safety

### Changed
- Replaced EngineName type with Engine enum across codebase

## [0.6.0] - 2025-11-29

### Added
- `self-update` command with automatic update notifications
- Version management and update checking (`spindb version --check`)
- Homebrew binary distribution plan (Bun compilation)

## [0.5.5] - 2025-11-29

### Added
- `backup` command with multi-database support
- Format options: SQL (plain text) and dump (compressed)
- Database size column in container listings

### Changed
- PostgreSQL binary management to use full versions instead of major versions only
- Config management to support MySQL tools and enhanced shells

## [0.5.0] - 2025-11-27

### Added
- MySQL/MariaDB engine support
- Enhanced shell options (pgcli, mycli, usql)
- Comprehensive CLI commands for container management
- Integration test suite for PostgreSQL and MySQL

### Changed
- Multi-engine architecture with abstract BaseEngine class

## [0.4.0] - 2025-11-26

### Added
- Dependency management system with automatic installation (`spindb deps`)
- Create-with-restore feature (`--from` flag)
- Interactive restore workflow with auto-detection

## [0.3.0] - 2025-11-26

### Added
- Clone container functionality
- Edit command for renaming and port changes
- Port conflict detection with auto-increment
- GitHub Actions workflow for automated npm publishing

### Changed
- License updated to PolyForm Noncommercial 1.0.0

## [0.2.0] - 2025-11-25

### Added
- Interactive menu with arrow-key navigation
- Multiple PostgreSQL versions (14, 15, 16, 17)
- Connection string output and clipboard support

### Changed
- Refactored project structure to remove TypeScript path aliases

## [0.1.0] - 2025-11-25

### Added
- Initial release
- PostgreSQL container management (create, start, stop, delete)
- Binary download from zonky.io
- Basic backup and restore
