import { open, stat } from 'fs/promises'
import { existsSync } from 'fs'
import { exec } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
import { configManager } from '../../core/config-manager'
import { findBinary } from '../../core/dependency-manager'
import { platformService } from '../../core/platform-service'
import { paths } from '../../config/paths'
import { validateRestoreCompatibility } from './version-validator'
import { normalizeVersion } from './version-maps'
import { SpinDBError, ErrorCodes } from '../../core/error-handler'
import { parsePgRestoreDiagnostics } from './restore-diagnostics'
import type { BackupFormat, RestoreResult } from '../../types'

const execAsync = promisify(exec)

/**
 * Detect the format of a PostgreSQL backup file
 *
 * Also detects MySQL/MariaDB dumps to provide helpful error messages.
 * Only reads the first 263 bytes needed for format detection.
 */
export async function detectBackupFormat(
  filePath: string,
): Promise<BackupFormat> {
  // Directory-format dump (pg_dump -Fd): a directory containing toc.dat
  try {
    const st = await stat(filePath)
    if (st.isDirectory()) {
      if (existsSync(join(filePath, 'toc.dat'))) {
        return {
          format: 'directory',
          description: 'PostgreSQL directory format (pg_dump -Fd)',
          restoreCommand: 'pg_restore',
        }
      }
      throw new Error(
        `"${filePath}" is a directory but not a PostgreSQL directory-format dump (no toc.dat)`,
      )
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    // Fall through: missing paths get the normal open() error below
  }

  // Read only the bytes needed for format detection (up to offset 262 for tar magic)
  const HEADER_SIZE = 263
  const buffer = Buffer.alloc(HEADER_SIZE)

  const fd = await open(filePath, 'r')
  let bytesRead: number
  try {
    const result = await fd.read(buffer, 0, HEADER_SIZE, 0)
    bytesRead = result.bytesRead
  } finally {
    await fd.close()
  }

  const header = buffer.toString('utf8', 0, Math.min(128, bytesRead))

  // Check for MySQL/MariaDB dump markers (before PostgreSQL checks)
  if (header.includes('-- MySQL dump') || header.includes('-- MariaDB dump')) {
    return {
      format: 'mysql_sql',
      description: 'MySQL/MariaDB SQL dump (incompatible with PostgreSQL)',
      restoreCommand: 'mysql',
    }
  }

  // Check for PostgreSQL custom format magic number
  // Custom format starts with "PGDMP"
  if (buffer.toString('ascii', 0, 5) === 'PGDMP') {
    return {
      format: 'custom',
      description: 'PostgreSQL custom format (pg_dump -Fc)',
      restoreCommand: 'pg_restore',
    }
  }

  // Check for tar format (directory dumps are usually tar)
  // Tar files have "ustar" at offset 257
  if (bytesRead > 262) {
    const tarMagic = buffer.toString('ascii', 257, 262)
    if (tarMagic === 'ustar') {
      return {
        format: 'tar',
        description: 'PostgreSQL tar format (pg_dump -Ft)',
        restoreCommand: 'pg_restore',
      }
    }
  }

  // Check for gzip compression
  if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
    return {
      format: 'compressed',
      description: 'Gzip compressed (likely SQL or custom format)',
      restoreCommand: 'auto',
    }
  }

  // Check if it looks like SQL (starts with common SQL statements)
  const textStart = buffer.toString('utf8', 0, 16).toLowerCase()
  if (
    textStart.startsWith('--') ||
    textStart.startsWith('/*') ||
    textStart.startsWith('set ') ||
    textStart.startsWith('create') ||
    textStart.startsWith('drop') ||
    textStart.startsWith('begin') ||
    textStart.startsWith('pg_dump')
  ) {
    return {
      format: 'sql',
      description: 'Plain SQL format (pg_dump -Fp)',
      restoreCommand: 'psql',
    }
  }

  // A hand-written file can start with anything. pg_restore reads no such file.
  if (filePath.toLowerCase().endsWith('.sql')) {
    return {
      format: 'sql',
      description: 'Plain SQL file',
      restoreCommand: 'psql',
    }
  }

  // Default to trying custom format
  return {
    format: 'unknown',
    description: 'Unknown format - will attempt custom format restore',
    restoreCommand: 'pg_restore',
  }
}

// Check if the backup file is from the wrong engine and throw helpful error
export function assertCompatibleFormat(format: BackupFormat): void {
  if (format.format === 'mysql_sql') {
    throw new SpinDBError(
      ErrorCodes.WRONG_ENGINE_DUMP,
      `This appears to be a MySQL/MariaDB dump file, but you're trying to restore it to PostgreSQL.`,
      'fatal',
      `Create a MySQL container instead:\n  spindb create mydb --engine mysql --from <dump-file>`,
      {
        detectedFormat: format.format,
        expectedEngine: 'postgresql',
        detectedEngine: 'mysql',
      },
    )
  }
}

export type RestoreOptions = {
  port: number
  database: string
  user?: string
  password?: string
  format?: string
  pgRestorePath?: string
  containerVersion?: string
  /**
   * Restore INTO an existing database without dropping it first (the caller
   * already guarantees the database exists). When set, `pg_restore` is given
   * `--clean --if-exists` so each object is dropped and recreated, replacing the
   * database's contents while leaving the database itself (and any live
   * connections to it) untouched. Used by the non-destructive `restore
   * --into-existing` path. Only affects the custom/tar (`pg_restore`) format;
   * plain-SQL dumps carry their own DROP statements (or not) and are replayed
   * as-is.
   */
  clean?: boolean
  /** Parallel restore workers (pg_restore -j). Only for custom/tar/directory formats. */
  jobs?: number
  /**
   * Replay the dump's GRANT/REVOKE statements instead of dropping them
   * (`spindb restore --with-privileges`). Default (unset) keeps
   * `--no-privileges`, which is why a restore never fails on a role the target
   * does not have - and why every access grant in the dump is discarded
   * without a word. `--no-owner` is kept either way: object ownership is the
   * local superuser's, since the dump's owning role does not exist here.
   *
   * A GRANT to a role this server does not have then fails as an object-level
   * error, which the restore diagnostics report rather than swallow. Only
   * affects the custom/tar/directory (`pg_restore`) path; a plain-SQL dump is
   * replayed by `psql` exactly as written, so its GRANTs always ran and the
   * option is a no-op there.
   */
  withPrivileges?: boolean
}

/**
 * Build the `pg_restore` command for a custom/tar/directory dump. Pure (no
 * I/O) so the argument construction - especially the `--clean --if-exists`
 * that makes `--into-existing` a faithful replace - is unit-testable.
 */
export function buildPgRestoreCommand(args: {
  restorePath: string
  port: number
  user: string
  database: string
  formatFlag: string
  backupPath: string
  clean?: boolean
  jobs?: number
  withPrivileges?: boolean
}): string {
  // --no-owner always: the roles that owned the objects upstream do not exist
  // here. --no-privileges unless the caller asked for the dump's GRANTs.
  const ownershipFlags = args.withPrivileges
    ? '--no-owner'
    : '--no-owner --no-privileges'
  const cleanFlags = args.clean ? ' --clean --if-exists' : ''
  const jobsFlag = args.jobs && args.jobs > 1 ? ` -j ${args.jobs}` : ''
  return `"${args.restorePath}" -h 127.0.0.1 -p ${args.port} -U ${args.user} -d ${args.database} ${ownershipFlags}${cleanFlags}${jobsFlag} ${args.formatFlag} "${args.backupPath}"`
}

/**
 * Get psql path for a specific PostgreSQL version.
 *
 * Prioritizes SpinDB-managed binaries that match the container's version,
 * falling back to system psql only if no matching version is found.
 *
 * @param containerVersion - The container's PostgreSQL version (e.g., "18" or "18.1.0")
 * @returns Path to the version-matched psql binary
 */
async function getPsqlPath(containerVersion?: string): Promise<string> {
  if (containerVersion) {
    // Normalize to full version (e.g., "18" -> "18.1.0")
    const fullVersion = normalizeVersion(containerVersion)

    // Get platform info for building the binary path
    const platformInfo = platformService.getPlatformInfo()
    const ext = platformInfo.platform === 'win32' ? '.exe' : ''

    // Try to find SpinDB-managed psql for the matching version
    const versionedBinPath = paths.getBinaryPath({
      engine: 'postgresql',
      version: fullVersion,
      platform: platformInfo.platform,
      arch: platformInfo.arch,
    })

    const versionedPsql = join(versionedBinPath, 'bin', `psql${ext}`)

    if (existsSync(versionedPsql)) {
      return versionedPsql
    }

    // Try to find any installed version for this major version
    const majorVersion = containerVersion.split('.')[0]
    const installed = paths.findInstalledBinaryForMajor(
      'postgresql',
      majorVersion,
      platformInfo.platform,
      platformInfo.arch,
    )

    if (installed) {
      const installedPsql = join(installed.path, 'bin', `psql${ext}`)
      if (existsSync(installedPsql)) {
        return installedPsql
      }
    }
  }

  // Fall back to globally registered psql (system binary)
  const systemPsql = await configManager.getBinaryPath('psql')
  if (systemPsql) {
    return systemPsql
  }

  throw new Error(
    'psql not found. Download PostgreSQL binaries:\n' +
      '  spindb engines download postgresql',
  )
}

/**
 * Get pg_restore path for a specific PostgreSQL version.
 *
 * Prioritizes SpinDB-managed binaries that match the container's version,
 * falling back to system pg_restore only if no matching version is found.
 *
 * @param containerVersion - The container's PostgreSQL version (e.g., "18" or "18.1.0")
 * @returns Path to the version-matched pg_restore binary
 */
async function getPgRestorePath(containerVersion?: string): Promise<string> {
  if (containerVersion) {
    // Normalize to full version (e.g., "18" -> "18.1.0")
    const fullVersion = normalizeVersion(containerVersion)

    // Get platform info for building the binary path
    const platformInfo = platformService.getPlatformInfo()
    const ext = platformInfo.platform === 'win32' ? '.exe' : ''

    // Try to find SpinDB-managed pg_restore for the matching version
    const versionedBinPath = paths.getBinaryPath({
      engine: 'postgresql',
      version: fullVersion,
      platform: platformInfo.platform,
      arch: platformInfo.arch,
    })

    const versionedPgRestore = join(versionedBinPath, 'bin', `pg_restore${ext}`)

    if (existsSync(versionedPgRestore)) {
      return versionedPgRestore
    }

    // Try to find any installed version for this major version
    const majorVersion = containerVersion.split('.')[0]
    const installed = paths.findInstalledBinaryForMajor(
      'postgresql',
      majorVersion,
      platformInfo.platform,
      platformInfo.arch,
    )

    if (installed) {
      const installedPgRestore = join(installed.path, 'bin', `pg_restore${ext}`)
      if (existsSync(installedPgRestore)) {
        return installedPgRestore
      }
    }
  }

  // Fall back to globally registered pg_restore (system binary)
  const configPath = await configManager.getBinaryPath('pg_restore')
  if (configPath) {
    return configPath
  }

  // Fall back to finding it on the system PATH
  const result = await findBinary('pg_restore')
  if (!result) {
    throw new Error(
      'pg_restore not found. Download PostgreSQL binaries:\n' +
        '  spindb engines download postgresql\n\n' +
        'Or configure manually: spindb config set pg_restore /path/to/pg_restore',
    )
  }
  return result.path
}

// Restore a backup to a PostgreSQL database
export async function restoreBackup(
  _binPath: string, // Not used - using config manager instead
  backupPath: string,
  options: RestoreOptions,
): Promise<RestoreResult> {
  const {
    port,
    database,
    user = 'postgres',
    password,
    format,
    pgRestorePath,
    containerVersion,
    clean,
    jobs,
    withPrivileges,
  } = options
  const execOptions = {
    maxBuffer: 50 * 1024 * 1024,
    env: password ? { ...process.env, PGPASSWORD: password } : process.env,
  }

  // Detect format and check for wrong engine
  const detectedBackupFormat = await detectBackupFormat(backupPath)
  assertCompatibleFormat(detectedBackupFormat)

  const detectedFormat = format || detectedBackupFormat.format

  // For pg_restore formats, validate version compatibility
  if (detectedFormat !== 'sql') {
    const restorePath =
      pgRestorePath || (await getPgRestorePath(containerVersion))

    // This will throw SpinDBError if versions are incompatible
    await validateRestoreCompatibility({
      dumpPath: backupPath,
      format: detectedFormat,
      pgRestorePath: restorePath,
    })
  }

  if (detectedFormat === 'sql') {
    const psqlPath = await getPsqlPath(containerVersion)

    const result = await execAsync(
      `"${psqlPath}" -h 127.0.0.1 -p ${port} -U ${user} -d ${database} -f "${backupPath}"`,
      execOptions,
    )

    // psql exited 0. Say so explicitly: spreading execAsync's {stdout, stderr}
    // left `code` undefined on EVERY successful restore, which every caller
    // reads as "not zero" - so a clean restore reported "completed with
    // warnings" 100% of the time and a real partial restore looked identical.
    return {
      format: 'sql',
      ...result,
      code: 0,
      diagnostics: parsePgRestoreDiagnostics(result.stderr || ''),
    }
  } else {
    // Use custom path if provided, otherwise find version-matched binary
    const restorePath =
      pgRestorePath || (await getPgRestorePath(containerVersion))

    try {
      const formatFlag =
        detectedFormat === 'custom'
          ? '-Fc'
          : detectedFormat === 'tar'
            ? '-Ft'
            : detectedFormat === 'directory'
              ? '-Fd'
              : ''
      const result = await execAsync(
        buildPgRestoreCommand({
          restorePath,
          port,
          user,
          database,
          formatFlag,
          backupPath,
          clean,
          jobs,
          withPrivileges,
        }),
        execOptions,
      )

      return {
        format: detectedFormat,
        ...result,
        code: 0,
        diagnostics: parsePgRestoreDiagnostics(result.stderr || ''),
      }
    } catch (error) {
      const e = error as Error & { stdout?: string; stderr?: string }
      // pg_restore returns non-zero on partial success too: it keeps going past
      // an object it could not create and prints one error line per failure.
      // The diagnostics are what let the caller tell those two apart.
      const stderr = e.stderr || e.message
      // It could not read the file at all, so nothing was restored.
      if (/does not appear to be a valid (?:tar )?archive/.test(stderr)) {
        throw new SpinDBError(
          ErrorCodes.BACKUP_FORMAT_UNKNOWN,
          `pg_restore cannot read this file: ${stderr.trim()}`,
          'error',
          'Use a pg_dump archive or a plain .sql file. Unzip a .sql.gz file first.',
        )
      }
      return {
        format: detectedFormat,
        stdout: e.stdout || '',
        stderr,
        code: 1,
        diagnostics: parsePgRestoreDiagnostics(stderr),
      }
    }
  }
}
