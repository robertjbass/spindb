/**
 * Cut a copied MariaDB data directory off from its source's replication.
 *
 * mariadbd opens the replica connections it finds in the data directory on
 * every start. A copy of a replica therefore connects to the same server with
 * the same server id, and that server drops the original each time the copy
 * connects. The connection files are removed rather than held back with
 * `--skip-slave-start`, so every later start stays disconnected whoever
 * launches it, and a connection the owner sets up on the copy survives a
 * restart. The GTID position is kept (it is in `mysql.gtid_slave_pos`).
 *
 * Events need nothing here: MariaDB starts with its event scheduler off and
 * cannot persist it on.
 */

import { randomInt } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * `master.info` and `relay-log.info`, `-<connection>` added for a named
 * connection, the list of named connections, and the relay logs, which are
 * named after the PID file (`mariadb-relay-bin.000001`) or the host.
 */
const REPLICA_FILE =
  /^(?:multi-master\.info|(?:master|relay-log)(?:-.+)?\.info|.+-relay-bin(?:-.+)?\.(?:\d{6,}|index|state))$/

export async function removeReplicaConnections(dataDir: string): Promise<void> {
  for (const entry of await readdir(dataDir, { withFileTypes: true })) {
    // A database is a directory, so its name can never match by accident.
    if (!entry.isDirectory() && REPLICA_FILE.test(entry.name)) {
      await rm(join(dataDir, entry.name))
    }
  }
}

/** A server id no other server is likely to use. The default is 1. */
export function newServerId(): number {
  return randomInt(2 ** 16, 2 ** 32 - 1)
}
