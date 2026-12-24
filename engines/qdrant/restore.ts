/**
 * Qdrant restore module
 * Supports snapshot-based restore using Qdrant's snapshot files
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
 * Qdrant uses snapshot files which are tar.gz archives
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
      description: 'Directory found - Qdrant uses single snapshot files',
      restoreCommand: 'Qdrant requires a single .snapshot file for restore',
    }
  }

  // Check file extension for .snapshot files
  if (filePath.endsWith('.snapshot')) {
    return {
      format: 'snapshot',
      description: 'Qdrant snapshot file',
      restoreCommand:
        'Copy to snapshots directory and use Qdrant API (spindb restore handles this)',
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
          description: 'Qdrant snapshot file (detected by magic bytes)',
          restoreCommand:
            'Copy to snapshots directory and use Qdrant API (spindb restore handles this)',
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

// Restore options for Qdrant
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
    engine: Engine.Qdrant,
  })
  // start() reads the snapshot's path from this file.
  const marker = join(containerDir, 'pending-storage-snapshot')
  const previousDataPath = await replaceDataFolder({
    containerName,
    engine: Engine.Qdrant,
    ports: [port, port + 1],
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
 * Parse Qdrant connection string
 * Format: http://host[:port], https://host[:port], or grpc://host[:port]
 *
 * Qdrant uses collections instead of traditional databases
 */
export function parseConnectionString(connectionString: string): {
  host: string
  port: number
  protocol: 'http' | 'https' | 'grpc'
} {
  if (!connectionString || typeof connectionString !== 'string') {
    throw new Error(
      'Invalid Qdrant connection string: expected a non-empty string',
    )
  }

  let url: URL
  try {
    url = new URL(connectionString)
  } catch (error) {
    throw new Error(
      `Invalid Qdrant connection string: "${connectionString}". ` +
        `Expected format: http://host[:port] or grpc://host[:port]`,
      { cause: error },
    )
  }

  // Validate protocol
  let protocol: 'http' | 'https' | 'grpc'
  if (url.protocol === 'http:') {
    protocol = 'http'
  } else if (url.protocol === 'https:') {
    protocol = 'https'
  } else if (url.protocol === 'grpc:') {
    protocol = 'grpc'
  } else {
    throw new Error(
      `Invalid Qdrant connection string: unsupported protocol "${url.protocol}". ` +
        `Expected "http://", "https://", or "grpc://"`,
    )
  }

  const host = url.hostname || '127.0.0.1'
  const defaultPort = protocol === 'grpc' ? 6334 : 6333
  const port = parseInt(url.port, 10) || defaultPort

  return {
    host,
    port,
    protocol,
  }
}
