/**
 * MySQL Backup
 *
 * Creates database backups in SQL or compressed (.dump = gzipped SQL) format using mysqldump.
 */

import { spawn, type SpawnOptions } from 'child_process'
import { createWriteStream } from 'fs'
import { stat } from 'fs/promises'
import { createGzip } from 'zlib'
import { pipeline } from 'stream/promises'
import { configManager } from '../../core/config-manager'
import { resolveBundledMysqlFamilyBinary } from '../../core/mysql-family-binary-resolver'
import { getWindowsSpawnOptions, isWindows } from '../../core/platform-service'
import { getEngineDefaults } from '../../config/defaults'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import {
  Engine,
  type ContainerConfig,
  type BackupOptions,
  type BackupResult,
} from '../../types'

const engineDef = getEngineDefaults('mysql')

/**
 * Get mysqldump path for a specific MySQL version.
 *
 * Prioritizes SpinDB-managed binaries that match the container's version,
 * falling back to the globally registered mysqldump only if no bundled binary
 * carries the tool. The version preference itself lives in
 * `core/mysql-family-binary-resolver.ts`, shared with the remote dump path, so
 * "which mysqldump" is answered the same way everywhere.
 *
 * @param containerVersion - The container's MySQL version (e.g., "8" or "8.4.3")
 * @returns Path to the version-matched mysqldump binary
 */
async function getMysqldumpPath(containerVersion: string): Promise<string> {
  const bundled = resolveBundledMysqlFamilyBinary({
    engine: 'mysql',
    tool: 'mysqldump',
    preferVersion: containerVersion,
  })
  if (bundled) return bundled.path

  // Fall back to globally registered mysqldump (system binary)
  const systemMysqldump = await configManager.getBinaryPath('mysqldump')
  if (systemMysqldump) {
    return systemMysqldump
  }

  const majorVersion = containerVersion.split('.')[0]
  throw new Error(
    `mysqldump not found for MySQL ${containerVersion}. ` +
      `Either download MySQL binaries with 'spindb create --engine mysql --version ${majorVersion}' ` +
      'or ensure MySQL binaries are downloaded:\n' +
      '  spindb engines download mysql',
  )
}

/**
 * Build the mysqldump argument list for a local backup. Without `--routines`
 * and `--events` the dump keeps tables, views and triggers but silently drops
 * stored procedures, functions and scheduled events. Owners (DEFINER clauses)
 * are kept as written: a local backup restores into a server where the same
 * accounts exist. `outputPath` writes the dump to a file; without it the dump
 * goes to stdout for the compressed format.
 */
export function buildMysqlBackupArgs(options: {
  port: number
  user: string
  database: string
  outputPath?: string
}): string[] {
  const { port, user, database, outputPath } = options
  return [
    '-h',
    '127.0.0.1',
    '-P',
    String(port),
    '-u',
    user,
    '--set-gtid-purged=OFF', // Allows restoring to different MySQL instances
    '--routines', // Stored procedures and functions
    '--events', // Scheduled events
    ...(outputPath ? ['--result-file', outputPath] : []),
    database,
  ]
}

/**
 * Create a backup of a MySQL database
 *
 * CLI equivalent:
 * - SQL format: mysqldump -h 127.0.0.1 -P {port} -u root --set-gtid-purged=OFF --routines --events --result-file={outputPath} {database}
 * - Dump format: mysqldump -h 127.0.0.1 -P {port} -u root --set-gtid-purged=OFF --routines --events {database} | gzip > {outputPath}
 */
export async function createBackup(
  container: ContainerConfig,
  outputPath: string,
  options: BackupOptions,
): Promise<BackupResult> {
  const { name, port, version } = container
  const { database, format } = options

  const mysqldump = await getMysqldumpPath(version)
  const savedCreds = await loadCredentials(
    name,
    Engine.MySQL,
    getDefaultUsername(Engine.MySQL),
  )
  const user = savedCreds?.username || engineDef.superuser
  const password = savedCreds?.password

  if (format === 'sql') {
    return createSqlBackup(mysqldump, port, database, outputPath, {
      user,
      password,
    })
  } else {
    return createCompressedBackup(mysqldump, port, database, outputPath, {
      user,
      password,
    })
  }
}

// Create a plain SQL backup
async function createSqlBackup(
  mysqldump: string,
  port: number,
  database: string,
  outputPath: string,
  auth: { user: string; password?: string },
): Promise<BackupResult> {
  return new Promise((resolve, reject) => {
    let settled = false
    const safeResolve = (value: BackupResult) => {
      if (!settled) {
        settled = true
        resolve(value)
      }
    }
    const safeReject = (err: Error) => {
      if (!settled) {
        settled = true
        reject(err)
      }
    }

    const args = buildMysqlBackupArgs({
      port,
      user: auth.user,
      database,
      outputPath,
    })

    const spawnOptions: SpawnOptions = {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: auth.password
        ? { ...process.env, MYSQL_PWD: auth.password }
        : process.env,
      ...getWindowsSpawnOptions(),
    }

    // On Windows with shell: true, paths with spaces must be quoted
    const command = isWindows() ? `"${mysqldump}"` : mysqldump
    const proc = spawn(command, args, spawnOptions)

    let stderr = ''

    proc.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString()
    })

    proc.on('error', (err: NodeJS.ErrnoException) => {
      safeReject(err)
    })

    proc.on('close', async (code) => {
      if (code === 0) {
        try {
          const stats = await stat(outputPath)
          safeResolve({
            path: outputPath,
            format: 'sql',
            size: stats.size,
          })
        } catch (error) {
          safeReject(
            new Error(
              `Backup completed but failed to read output file: ${error instanceof Error ? error.message : String(error)}`,
            ),
          )
        }
      } else {
        const errorMessage = stderr || `mysqldump exited with code ${code}`
        safeReject(new Error(errorMessage))
      }
    })
  })
}

/**
 * Create a compressed (gzipped) backup
 * Uses Node's zlib for compression instead of relying on system gzip
 */
async function createCompressedBackup(
  mysqldump: string,
  port: number,
  database: string,
  outputPath: string,
  auth: { user: string; password?: string },
): Promise<BackupResult> {
  const args = buildMysqlBackupArgs({ port, user: auth.user, database })

  const spawnOptions: SpawnOptions = {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: auth.password
      ? { ...process.env, MYSQL_PWD: auth.password }
      : process.env,
    ...getWindowsSpawnOptions(),
  }

  // On Windows with shell: true, paths with spaces must be quoted
  const command = isWindows() ? `"${mysqldump}"` : mysqldump
  const proc = spawn(command, args, spawnOptions)

  const gzip = createGzip()
  const output = createWriteStream(outputPath)

  let stderr = ''

  proc.stderr?.on('data', (data: Buffer) => {
    stderr += data.toString()
  })

  const pipelinePromise = pipeline(proc.stdout!, gzip, output)

  const exitPromise = new Promise<void>((resolve, reject) => {
    proc.on('error', (err: NodeJS.ErrnoException) => {
      reject(err)
    })

    proc.on('close', (code) => {
      if (code === 0) {
        resolve()
      } else {
        const errorMessage = stderr || `mysqldump exited with code ${code}`
        reject(new Error(errorMessage))
      }
    })
  })

  // Wait for both pipeline AND process exit to complete
  // Use allSettled to handle case where both reject (avoids unhandled rejection)
  const results = await Promise.allSettled([pipelinePromise, exitPromise])

  // Check for any rejections - prefer exitPromise error as it has more context
  const [pipelineResult, exitResult] = results
  if (exitResult.status === 'rejected') {
    throw exitResult.reason
  }
  if (pipelineResult.status === 'rejected') {
    throw pipelineResult.reason
  }

  try {
    const stats = await stat(outputPath)
    return {
      path: outputPath,
      format: 'compressed',
      size: stats.size,
    }
  } catch (error) {
    throw new Error(
      `Backup completed but failed to read output file: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
