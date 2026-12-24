/**
 * Meilisearch restore module
 * Supports snapshot-based restore using Meilisearch's snapshot files
 */

import { copyFile, open, rm, writeFile } from 'fs/promises'
import { existsSync, statSync } from 'fs'
import { join } from 'path'
import { paths } from '../../config/paths'
import { logDebug } from '../../core/error-handler'
import {
  replaceDataFolder,
  type InstanceServer,
} from '../../core/instance-swap'
import { Engine, type BackupFormat, type RestoreResult } from '../../types'

/**
 * Detect backup format from file
 * Meilisearch uses snapshot files which are compressed archives
 */
export async function detectBackupFormat(
  filePath: string,
): Promise<BackupFormat> {
  if (!existsSync(filePath)) {
    throw new Error(`Backup file not found: ${filePath}`)
  }

  const stats = statSync(filePath)

  if (stats.isDirectory()) {
    return {
      format: 'unknown',
      description: 'Directory found - Meilisearch uses single snapshot files',
      restoreCommand:
        'Meilisearch requires a single .snapshot file for restore',
    }
  }

  // Check file extension for .snapshot files
  if (filePath.endsWith('.snapshot')) {
    return {
      format: 'snapshot',
      description: 'Meilisearch snapshot file',
      restoreCommand:
        'Copy to snapshots directory and restart Meilisearch (spindb restore handles this)',
    }
  }

  // Check file contents for gzip magic bytes (snapshot files are compressed)
  try {
    const buffer = Buffer.alloc(4)
    const fd = await open(filePath, 'r')
    try {
      await fd.read(buffer, 0, 4, 0)
      // Gzip magic bytes: 1f 8b
      if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
        return {
          format: 'snapshot',
          description: 'Meilisearch snapshot file (detected by magic bytes)',
          restoreCommand:
            'Copy to snapshots directory and restart Meilisearch (spindb restore handles this)',
        }
      }
    } finally {
      await fd.close().catch(() => {})
    }
  } catch (error) {
    logDebug(`Error reading backup file header: ${error}`)
  }

  return {
    format: 'unknown',
    description: 'Unknown backup format',
    restoreCommand: 'Use .snapshot file for restore',
  }
}

// Restore options for Meilisearch
export type RestoreOptions = {
  containerName: string
  port: number
  server: InstanceServer
}

/** Throw if this file cannot be restored here. */
export function assertCompatibleFormat(format: BackupFormat): void {
  if (format.format === 'snapshot') return
  throw new Error(
    `Invalid backup format: ${format.description}. Use a .snapshot file for restore.`,
  )
}

/**
 * Restore from a snapshot. It replaces everything in the instance. The server
 * loads it before this returns, so a snapshot it rejects changes nothing.
 */
export async function restoreBackup(
  backupPath: string,
  options: RestoreOptions,
): Promise<RestoreResult> {
  const { containerName, port, server } = options
  assertCompatibleFormat(await detectBackupFormat(backupPath))

  const containerDir = paths.getContainerPath(containerName, {
    engine: Engine.Meilisearch,
  })
  // start() reads the snapshot's path from this file.
  const marker = join(containerDir, 'pending-snapshot-import')
  const previousDataPath = await replaceDataFolder({
    containerName,
    engine: Engine.Meilisearch,
    ports: [port],
    server,
    stage: ({ workDir }) =>
      copyFile(backupPath, join(workDir, 'restore.snapshot')),
    load: async ({ workDir }) => {
      try {
        await writeFile(marker, join(workDir, 'restore.snapshot'), 'utf-8')
        await server.start()
      } finally {
        await rm(marker, { force: true })
      }
    },
  })
  return {
    format: 'snapshot',
    stdout: 'Restored the snapshot.',
    code: 0,
    ...(previousDataPath ? { previousDataPath } : {}),
  }
}

/**
 * Parse Meilisearch connection string
 * Format: http://host[:port], https://host[:port], or meilisearch://host[:port]
 *
 * The meilisearch:// scheme is an alias for http://
 * Meilisearch uses indexes instead of traditional databases
 */
export function parseConnectionString(connectionString: string): {
  host: string
  port: number
  protocol: 'http' | 'https'
} {
  if (!connectionString || typeof connectionString !== 'string') {
    throw new Error(
      'Invalid Meilisearch connection string: expected a non-empty string',
    )
  }

  let url: URL
  try {
    url = new URL(connectionString)
  } catch (error) {
    throw new Error(
      `Invalid Meilisearch connection string: "${connectionString}". ` +
        `Expected format: http://host[:port] or meilisearch://host[:port]`,
      { cause: error },
    )
  }

  // Validate protocol (meilisearch:// is an alias for http://)
  let protocol: 'http' | 'https'
  if (url.protocol === 'http:' || url.protocol === 'meilisearch:') {
    protocol = 'http'
  } else if (url.protocol === 'https:') {
    protocol = 'https'
  } else {
    throw new Error(
      `Invalid Meilisearch connection string: unsupported protocol "${url.protocol}". ` +
        `Expected "http://", "https://", or "meilisearch://"`,
    )
  }

  const host = url.hostname || '127.0.0.1'
  const port = parseInt(url.port, 10) || 7700

  return {
    host,
    port,
    protocol,
  }
}
