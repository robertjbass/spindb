/**
 * Redis restore module
 * Supports two backup formats:
 * - RDB: Binary snapshot (restored by copying to data dir)
 * - Text: Redis commands (.redis file, restored by piping to redis-cli)
 */

import { spawn } from 'child_process'
import { once } from 'events'
import { copyFile, open, readFile } from 'fs/promises'
import { existsSync, statSync, createReadStream } from 'fs'
import { createInterface } from 'readline'
import { join } from 'path'
import { paths } from '../../config/paths'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import { logDebug } from '../../core/error-handler'
import { detectLibraryError } from '../../core/library-env'
import { replaceFile } from '../../core/replace-file'
import { getRedisCliPath, REDIS_CLI_NOT_FOUND_ERROR } from './cli-utils'
import {
  buildRedisCliArgs,
  buildRedisCliEnv,
  hasRedisCliError,
  type RedisCliAuth,
  isAppendOnlyEnabled,
  isCompleteRdb,
} from './cli-common'
import { configHasInclude } from './online-branch'
import { Engine, type BackupFormat, type RestoreResult } from '../../types'

/**
 * Common Redis commands used to detect text-based backup files
 * These are the commands typically found at the start of a Redis command dump
 */
const REDIS_COMMANDS = [
  'SET',
  'GET',
  'DEL',
  'MSET',
  'MGET',
  'SETNX',
  'SETEX',
  'PSETEX',
  'APPEND',
  'HSET',
  'HGET',
  'HMSET',
  'HDEL',
  'HGETALL',
  'HSETNX',
  'LPUSH',
  'RPUSH',
  'LPOP',
  'RPOP',
  'LSET',
  'LINSERT',
  'LREM',
  'SADD',
  'SREM',
  'SMEMBERS',
  'SPOP',
  'ZADD',
  'ZREM',
  'ZINCRBY',
  'ZRANGE',
  'EXPIRE',
  'EXPIREAT',
  'PEXPIRE',
  'TTL',
  'PERSIST',
  'FLUSHDB',
  'FLUSHALL',
  'SELECT',
  'PFADD',
  'GEOADD',
  'XADD',
]

/**
 * Check if file content looks like Redis commands
 * Returns true if the first non-comment, non-empty lines start with valid Redis commands
 * Only reads first 4KB to avoid loading large files into memory
 */
async function looksLikeRedisCommands(filePath: string): Promise<boolean> {
  try {
    // Read only first 4KB - enough for several lines of Redis commands
    const HEADER_SIZE = 4096
    const buffer = Buffer.alloc(HEADER_SIZE)

    const fd = await open(filePath, 'r')
    let bytesRead: number
    try {
      const result = await fd.read(buffer, 0, HEADER_SIZE, 0)
      bytesRead = result.bytesRead
    } finally {
      await fd.close()
    }

    const content = buffer.toString('utf-8', 0, bytesRead)
    // Use /\r?\n/ to handle both Unix (\n) and Windows (\r\n) line endings
    const lines = content.split(/\r?\n/)

    let commandsFound = 0
    const linesToCheck = 10 // Check first 10 non-empty, non-comment lines

    for (const line of lines) {
      const trimmed = line.trim()

      // Skip empty lines and comments
      if (!trimmed || trimmed.startsWith('#')) continue

      // Get the first word (command)
      const firstWord = trimmed.split(/\s+/)[0].toUpperCase()

      if (REDIS_COMMANDS.includes(firstWord)) {
        commandsFound++
        if (commandsFound >= 2) {
          // Found at least 2 valid Redis commands - likely a Redis dump
          return true
        }
      } else {
        // Found a line that doesn't start with a Redis command
        // Could be binary data or different format
        return false
      }

      if (commandsFound >= linesToCheck) break
    }

    // If we found at least one command and no invalid lines, treat as Redis
    return commandsFound > 0
  } catch {
    return false
  }
}

/**
 * Detect backup format from file
 * Supports:
 * - RDB: Binary format starting with "REDIS"
 * - Text: Redis commands (detected by .redis extension OR content analysis)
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
      description: 'Directory found - Redis uses single file backups',
      restoreCommand: 'Redis requires a single .rdb or .redis file for restore',
    }
  }

  // Check file extension first for .redis text files
  if (filePath.endsWith('.redis')) {
    return {
      format: 'text',
      description: 'Redis text commands',
      restoreCommand:
        'Pipe commands to redis-cli (spindb restore handles this)',
    }
  }

  // Check file contents for RDB format (binary, starts with "REDIS")
  try {
    const buffer = Buffer.alloc(5)
    const fd = await open(filePath, 'r')
    try {
      await fd.read(buffer, 0, 5, 0)
      const header = buffer.toString('ascii')

      if (header === 'REDIS') {
        return {
          format: 'rdb',
          description: 'Redis RDB snapshot',
          restoreCommand:
            'Copy to data directory and restart Redis (spindb restore handles this)',
        }
      }
    } finally {
      await fd.close().catch(() => {})
    }
  } catch (error) {
    logDebug(`Error reading backup file header: ${error}`)
  }

  // Check file extension as fallback for RDB
  if (filePath.endsWith('.rdb')) {
    return {
      format: 'rdb',
      description: 'Redis RDB snapshot (detected by extension)',
      restoreCommand:
        'Copy to data directory and restart Redis (spindb restore handles this)',
    }
  }

  // Content-based detection: check if file contains Redis commands
  // This allows files like "users.txt" or "data" to be detected as Redis text dumps
  if (await looksLikeRedisCommands(filePath)) {
    return {
      format: 'text',
      description: 'Redis text commands (detected by content)',
      restoreCommand:
        'Pipe commands to redis-cli (spindb restore handles this)',
    }
  }

  return {
    format: 'unknown',
    description: 'Unknown backup format',
    restoreCommand: 'Use .rdb (RDB snapshot) or file with Redis commands',
  }
}

// Restore options for Redis
export type RestoreOptions = {
  containerName: string
  dataDir?: string
  // Port for running Redis instance (required for text restore)
  port?: number
  // Database number to restore to (default: 0)
  database?: string
  // Clear database before restoring (FLUSHDB)
  flush?: boolean
}

/**
 * Restore from text backup (.redis file)
 * Streams commands to redis-cli on the running Redis instance
 */
async function restoreTextBackup(
  backupPath: string,
  port: number,
  database: string,
  auth?: RedisCliAuth,
  flush: boolean = false,
): Promise<RestoreResult> {
  const redisCli = await getRedisCliPath()
  if (!redisCli) {
    throw new Error(REDIS_CLI_NOT_FOUND_ERROR)
  }

  return new Promise<RestoreResult>((resolve, reject) => {
    const args = buildRedisCliArgs(port, auth, database)
    const proc = spawn(redisCli, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildRedisCliEnv(auth, redisCli),
    })

    let stdout = ''
    let stderr = ''
    let streamError: Error | null = null

    proc.stdout.on('data', (data) => {
      stdout += data.toString()
    })

    proc.stderr.on('data', (data) => {
      stderr += data.toString()
    })

    proc.on('close', (code, signal) => {
      // If there was a stream error, report it
      if (streamError) {
        reject(streamError)
        return
      }

      const combinedOutput = `${stdout}\n${stderr}`.trim()
      const hasCliError = hasRedisCliError(stdout, stderr, true)
      const libraryError = detectLibraryError(combinedOutput, 'Redis')

      if (libraryError) {
        reject(new Error(libraryError))
      } else if (code === 0 && !hasCliError) {
        resolve({
          format: 'text',
          stdout: stdout || 'Redis commands executed successfully',
          stderr: stderr || undefined,
          code: 0,
        })
      } else {
        reject(
          new Error(
            combinedOutput ||
              `redis-cli exited with code ${code} and signal ${signal ?? 'none'}`,
          ),
        )
      }
    })

    proc.on('error', (error) => {
      reject(new Error(`Failed to spawn redis-cli: ${error.message}`))
    })

    // Prepend FLUSHDB if requested (clear database before restore)
    if (flush) {
      logDebug('Prepending FLUSHDB to clear database before restore')
      proc.stdin.write('FLUSHDB\n')
    }

    // Stream backup commands to redis-cli stdin, skipping comments/blank lines.
    const fileStream = createReadStream(backupPath, { encoding: 'utf-8' })
    const lineReader = createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    })

    fileStream.on('error', (error) => {
      streamError = new Error(`Failed to read backup file: ${error.message}`)
      fileStream.destroy()
      lineReader.close()
      proc.stdin.end()
    })

    proc.stdin.on('error', (error) => {
      // Handle stdin errors (e.g., process closed unexpectedly)
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') {
        streamError = new Error(
          `Failed to write to redis-cli stdin: ${error.message}`,
        )
      }
      fileStream.destroy()
      lineReader.close()
    })
    ;(async () => {
      try {
        for await (const rawLine of lineReader) {
          const line = rawLine.trim()
          if (!line || line.startsWith('#')) {
            continue
          }
          if (proc.stdin.destroyed) {
            break
          }
          if (!proc.stdin.write(rawLine + '\n')) {
            await once(proc.stdin, 'drain')
          }
        }
      } catch (error) {
        streamError = new Error(
          `Failed to stream backup commands: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      } finally {
        proc.stdin.end()
      }
    })().catch((error) => {
      streamError = new Error(
        `Failed to process backup commands: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      proc.stdin.end()
    })
  })
}

/**
 * Restore from RDB backup
 *
 * IMPORTANT: Redis must be stopped before RDB restore.
 * The RDB file is copied to the data directory, then Redis should be restarted.
 */
async function restoreRdbBackup(
  backupPath: string,
  containerName: string,
  dataDir?: string,
): Promise<RestoreResult> {
  const targetDir =
    dataDir || paths.getContainerDataPath(containerName, { engine: 'redis' })
  const targetPath = join(targetDir, 'dump.rdb')

  logDebug(`Restoring RDB to: ${targetPath}`)

  const config = await readFile(
    join(
      paths.getContainerPath(containerName, { engine: 'redis' }),
      'redis.conf',
    ),
    'utf8',
  ).catch(() => '')
  if (configHasInclude(config)) {
    throw new Error(
      `"${containerName}" uses "include" in its redis.conf, which could turn appendonly on and make Redis ignore this RDB snapshot. Move the included settings into redis.conf, then restore again.`,
    )
  }
  if (isAppendOnlyEnabled(config)) {
    throw new Error(
      `"${containerName}" has appendonly enabled, so Redis would start from its append-only file and ignore this RDB snapshot. Set "appendonly no" in its redis.conf, then restore again.`,
    )
  }

  if (!(await isCompleteRdb(backupPath))) {
    throw new Error(
      `${backupPath} is not a complete RDB snapshot (it may have been cut off while copying). Nothing was changed. Copy or create the backup again.`,
    )
  }

  // The database is stopped, so dump.rdb is the only copy of its data: replace
  // it in one step, never leaving it half-written.
  await replaceFile(targetPath, (temporaryPath) =>
    copyFile(backupPath, temporaryPath),
  )

  return {
    format: 'rdb',
    stdout: `Restored RDB to ${targetPath}. Restart Redis to load the data.`,
    code: 0,
  }
}

/**
 * Restore from backup
 * Supports:
 * - RDB: Copy to data directory (requires Redis to be stopped)
 * - Text: Pipe commands to redis-cli (requires Redis to be running)
 */
export async function restoreBackup(
  backupPath: string,
  options: RestoreOptions,
): Promise<RestoreResult> {
  const {
    containerName,
    dataDir,
    port,
    database = '0',
    flush = false,
  } = options
  const creds = await loadCredentials(
    containerName,
    Engine.Redis,
    getDefaultUsername(Engine.Redis),
  )
  const auth = creds
    ? { username: creds.username, password: creds.password }
    : undefined

  if (!existsSync(backupPath)) {
    throw new Error(`Backup file not found: ${backupPath}`)
  }

  // Detect backup format
  const format = await detectBackupFormat(backupPath)
  logDebug(`Detected backup format: ${format.format}`)

  if (format.format === 'text') {
    // Text format - pipe to redis-cli (Redis must be running)
    if (!port) {
      throw new Error(
        'Port is required for restoring .redis text files. Redis must be running.',
      )
    }
    return restoreTextBackup(backupPath, port, database, auth, flush)
  }

  if (format.format === 'rdb') {
    // RDB format - copy to data directory (Redis should be stopped)
    // Note: RDB restore always replaces everything (full snapshot)
    return restoreRdbBackup(backupPath, containerName, dataDir)
  }

  throw new Error(
    `Invalid backup format: ${format.format}. Use .rdb (RDB snapshot) or .redis (text commands).`,
  )
}

/**
 * Parse Redis connection string
 * Format: redis://[user:password@]host[:port][/database]
 *
 * Redis databases are numbered 0-15 (default is 0)
 */
export function parseConnectionString(connectionString: string): {
  host: string
  port: number
  database: string
  password?: string
} {
  if (!connectionString || typeof connectionString !== 'string') {
    throw new Error(
      'Invalid Redis connection string: expected a non-empty string',
    )
  }

  let url: URL
  try {
    url = new URL(connectionString)
  } catch (error) {
    // Mask credentials in error message if present
    const sanitized = connectionString.replace(
      /\/\/([^:]+):([^@]+)@/,
      '//***:***@',
    )
    throw new Error(
      `Invalid Redis connection string: "${sanitized}". ` +
        `Expected format: redis://[password@]host[:port][/database]`,
      { cause: error },
    )
  }

  // Validate protocol
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error(
      `Invalid Redis connection string: unsupported protocol "${url.protocol}". ` +
        `Expected "redis://" or "rediss://"`,
    )
  }

  const host = url.hostname || '127.0.0.1'
  const port = parseInt(url.port, 10) || 6379

  // Database is in pathname (e.g., /0, /1, etc.)
  const dbStr = url.pathname.replace(/^\//, '') || '0'
  const dbNum = parseInt(dbStr, 10)

  // Validate database number (0-15)
  if (isNaN(dbNum) || dbNum < 0 || dbNum > 15) {
    throw new Error(`Invalid Redis database number: ${dbStr}. Must be 0-15.`)
  }

  // Redis uses password only (no username), but URL might have username field
  const password = url.password || url.username || undefined

  return {
    host,
    port,
    database: String(dbNum),
    password,
  }
}
