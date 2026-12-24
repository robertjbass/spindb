/**
 * Weaviate restore module
 * Supports snapshot-based restore using Weaviate's filesystem backup API.
 *
 * Weaviate only restores through its API, into a server that does not have the
 * classes yet, so the backup is loaded into a new data folder.
 */

import { cp, open, readdir, readFile } from 'fs/promises'
import { existsSync, statSync } from 'fs'
import { join } from 'path'
import { paths } from '../../config/paths'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import { logDebug } from '../../core/error-handler'
import {
  replaceDataFolder,
  type InstanceServer,
} from '../../core/instance-swap'
import { Engine, type BackupFormat, type RestoreResult } from '../../types'
import { weaviateApiRequest } from './api-client'

/**
 * Detect backup format from file or directory.
 * Weaviate backups are directories containing backup metadata and class data.
 */
export async function detectBackupFormat(
  filePath: string,
): Promise<BackupFormat> {
  if (!existsSync(filePath)) {
    throw new Error(`Backup file not found: ${filePath}`)
  }

  const stats = statSync(filePath)

  // Weaviate filesystem backups are directories
  if (stats.isDirectory()) {
    // Check if it contains a backup_config.json (Weaviate backup marker)
    const configPath = join(filePath, 'backup_config.json')
    if (existsSync(configPath)) {
      return {
        format: 'snapshot',
        description: 'Weaviate filesystem backup directory',
        restoreCommand:
          'Copy to backups directory and use Weaviate restore API (spindb restore handles this)',
      }
    }

    return {
      format: 'snapshot',
      description: 'Weaviate backup directory',
      restoreCommand:
        'Copy to backups directory and use Weaviate restore API (spindb restore handles this)',
    }
  }

  // Check file extension for .snapshot files
  if (filePath.endsWith('.snapshot')) {
    return {
      format: 'snapshot',
      description: 'Weaviate snapshot file',
      restoreCommand:
        'Copy to backups directory and use Weaviate API (spindb restore handles this)',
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
          description: 'Weaviate snapshot file (detected by magic bytes)',
          restoreCommand:
            'Copy to backups directory and use Weaviate API (spindb restore handles this)',
        }
      }
    } finally {
      await fd.close().catch(() => {})
    }
  } catch (error) {
    logDebug(`Error reading backup file header: ${error}`)
  }

  // Check for JSON backup metadata
  if (filePath.endsWith('.json')) {
    return {
      format: 'snapshot',
      description: 'Weaviate backup metadata file',
      restoreCommand: 'Use Weaviate restore API (spindb restore handles this)',
    }
  }

  return {
    format: 'unknown',
    description: 'Unknown backup format',
    restoreCommand: 'Use a Weaviate backup directory for restore',
  }
}

// Restore options for Weaviate
export type RestoreOptions = {
  containerName: string
  port: number
  server: InstanceServer
  /** Start so that the cluster state is saved right after the backup loads. */
  startForLoad: () => Promise<void>
}

/** Throw if this file cannot be restored here. */
export function assertCompatibleFormat(format: BackupFormat): void {
  if (format.format === 'snapshot') return
  throw new Error(
    `Invalid backup format: ${format.description}. Use a Weaviate backup directory for restore.`,
  )
}

/** The backup's ID, which its folder must be named after, and its nodes. */
async function readBackupConfig(
  backupPath: string,
): Promise<{ id: string; nodes: string[] }> {
  const configPath = join(backupPath, 'backup_config.json')
  if (!existsSync(configPath)) {
    throw new Error(
      `"${backupPath}" is not a Weaviate backup: it has no backup_config.json. Use a folder made by "spindb backup".`,
    )
  }
  const config = JSON.parse(await readFile(configPath, 'utf-8')) as {
    id?: string
    nodes?: Record<string, unknown>
  }
  // It becomes a folder name and part of a URL.
  if (!config.id || !/^[a-z0-9_-]+$/.test(config.id)) {
    throw new Error(`"${configPath}" has no valid backup ID.`)
  }
  return { id: config.id, nodes: Object.keys(config.nodes ?? {}) }
}

const RESTORE_TIMEOUT_MS = 30 * 60 * 1000

/** Ask a running, empty server to load the backup, and wait until it has. */
async function loadBackup(options: {
  containerName: string
  port: number
  backup: { id: string; nodes: string[] }
}): Promise<void> {
  const { containerName, port, backup } = options
  const credentials = await loadCredentials(
    containerName,
    Engine.Weaviate,
    getDefaultUsername(Engine.Weaviate),
  )
  async function request(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const response = await weaviateApiRequest(
      port,
      method,
      path,
      body,
      undefined,
      credentials?.apiKey,
    )
    if (response.status !== 200) {
      throw new Error(
        `Weaviate refused the backup: ${JSON.stringify(response.data)}`,
      )
    }
    return response.data
  }

  // A backup names the node it came from, which has another name here.
  const { nodes } = (await request('GET', '/v1/nodes')) as {
    nodes?: Array<{ name: string }>
  }
  const [source] = backup.nodes
  const target = nodes?.[0]?.name
  const restorePath = `/v1/backups/filesystem/${backup.id}/restore`
  await request('POST', restorePath, {
    ...(source && target && source !== target
      ? { node_mapping: { [source]: target } }
      : {}),
  })

  const deadline = Date.now() + RESTORE_TIMEOUT_MS
  while (Date.now() < deadline) {
    const { status, error } = (await request('GET', restorePath)) as {
      status?: string
      error?: string
    }
    if (status === 'SUCCESS') {
      // The cluster state is only saved after a change, and it may have been
      // saved just before the restored classes were added. Make one more.
      const name = `SpindbRestoreCheck${Date.now()}`
      const loadedAt = Date.now()
      await request('POST', '/v1/schema', { class: name, vectorizer: 'none' })
      await request('DELETE', `/v1/schema/${name}`)
      await waitForSavedClusterState(containerName, loadedAt)
      return
    }
    if (status === 'FAILED' || status === 'CANCELED') {
      throw new Error(
        `Weaviate could not load the backup: ${error ?? status.toLowerCase()}`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error('Weaviate did not finish loading the backup in 30 minutes.')
}

/**
 * Wait until the restored classes are in a saved snapshot of the cluster state.
 * Until then they are only log entries, and Weaviate loses those when it later
 * starts on another port (see RAFT_ENABLE_ONE_NODE_RECOVERY in index.ts).
 */
async function waitForSavedClusterState(
  containerName: string,
  loadedAt: number,
): Promise<void> {
  const folder = join(
    paths.getContainerDataPath(containerName, { engine: Engine.Weaviate }),
    'raft',
    'snapshots',
  )
  while (Date.now() - loadedAt < 30_000) {
    // Named <term>-<index>-<milliseconds>, with .tmp while being written.
    const saved = await readdir(folder).catch(() => [])
    if (saved.some((name) => Number(name.split('-')[2]) > loadedAt)) return
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error('Weaviate did not save the restored classes in 30 seconds.')
}

/**
 * Restore from a backup directory. It replaces everything in the instance, and
 * a backup Weaviate rejects changes nothing.
 */
export async function restoreBackup(
  backupPath: string,
  options: RestoreOptions,
): Promise<RestoreResult> {
  const { containerName, port, server, startForLoad } = options
  assertCompatibleFormat(await detectBackupFormat(backupPath))
  const backup = await readBackupConfig(backupPath)
  const previousDataPath = await replaceDataFolder({
    containerName,
    engine: Engine.Weaviate,
    ports: [port, port + 1],
    server,
    stage: ({ dataDir }) =>
      cp(backupPath, join(dataDir, 'backups', backup.id), { recursive: true }),
    load: async () => {
      await startForLoad()
      await loadBackup({ containerName, port, backup })
    },
  })
  return {
    format: 'snapshot',
    stdout: 'Restored the backup.',
    code: 0,
    ...(previousDataPath ? { previousDataPath } : {}),
  }
}

/**
 * Parse Weaviate connection string
 * Format: http://host[:port], https://host[:port]
 *
 * Weaviate uses classes/collections instead of traditional databases
 */
export function parseConnectionString(connectionString: string): {
  host: string
  port: number
  protocol: 'http' | 'https'
} {
  if (!connectionString || typeof connectionString !== 'string') {
    throw new Error(
      'Invalid Weaviate connection string: expected a non-empty string',
    )
  }

  let url: URL
  try {
    url = new URL(connectionString)
  } catch (error) {
    throw new Error(
      `Invalid Weaviate connection string: "${connectionString}". ` +
        `Expected format: http://host[:port]`,
      { cause: error },
    )
  }

  // Validate protocol
  let protocol: 'http' | 'https'
  if (url.protocol === 'http:') {
    protocol = 'http'
  } else if (url.protocol === 'https:') {
    protocol = 'https'
  } else {
    throw new Error(
      `Invalid Weaviate connection string: unsupported protocol "${url.protocol}". ` +
        `Expected "http://" or "https://"`,
    )
  }

  const host = url.hostname || '127.0.0.1'
  const port = parseInt(url.port, 10) || 8080

  return {
    host,
    port,
    protocol,
  }
}
