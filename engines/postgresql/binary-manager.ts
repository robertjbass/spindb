/**
 * PostgreSQL Binary Manager
 *
 * Handles downloading, extracting, and managing PostgreSQL binaries from hostdb.
 * PostgreSQL binaries include both server (postgres, pg_ctl, initdb) and client
 * tools (psql, pg_dump, pg_restore, pg_basebackup).
 *
 * All platforms (macOS, Linux, Windows) download from hostdb - Windows uses
 * EDB binaries that are uploaded to hostdb for consistency.
 */

import {
  BaseServerBinaryManager,
  type ServerBinaryManagerConfig,
} from '../../core/base-server-binary-manager'
import { paths } from '../../config/paths'
import { assertLibrariesPresent } from '../../core/library-env'
import { spawnAsync } from '../../core/spawn-utils'
import { getBinaryUrl } from './binary-urls'
import { normalizeVersion } from './version-maps'
import {
  isPrereleaseVersion,
  prereleaseVersionMatches,
} from '../../core/version-utils'
import { Engine, Platform, type Arch } from '../../types'

class PostgreSQLBinaryManager extends BaseServerBinaryManager {
  protected readonly config: ServerBinaryManagerConfig = {
    engine: Engine.PostgreSQL,
    engineName: 'postgresql',
    displayName: 'PostgreSQL',
    serverBinaryNames: ['postgres'],
  }

  protected getBinaryUrlFromModule(
    version: string,
    platform: Platform,
    arch: Arch,
  ): string {
    return getBinaryUrl(version, platform, arch)
  }

  protected normalizeVersionFromModule(version: string): string {
    return normalizeVersion(version)
  }

  protected parseVersionFromOutput(stdout: string): string | null {
    // Extract version from output like "postgres (PostgreSQL) 18.1" or a
    // prerelease like "postgres (PostgreSQL) 19beta1".
    const match = stdout.match(
      /postgres \(PostgreSQL\) ([\d.]+(?:(?:alpha|beta|rc)\d+)?)/,
    )
    return match?.[1] ?? null
  }

  /**
   * Verify that PostgreSQL binaries are working
   *
   * PostgreSQL outputs version in format: "postgres (PostgreSQL) X.Y" or
   * "postgres (PostgreSQL) X.Y - Percona Server for PostgreSQL X.Y.Z"
   * This differs from MySQL/MariaDB's "Ver X.Y.Z" format.
   */
  async verify(
    version: string,
    platform: Platform,
    arch: Arch,
  ): Promise<boolean> {
    const fullVersion = this.getFullVersion(version)
    const binPath = paths.getBinaryPath({
      engine: this.config.engineName,
      version: fullVersion,
      platform,
      arch,
    })
    const ext = platform === Platform.Win32 ? '.exe' : ''

    const serverPath = this.findServerBinaryPath(binPath, ext)

    if (!serverPath) {
      throw new Error(
        `${this.config.displayName} binary not found at ${binPath}/bin/`,
      )
    }

    await assertLibrariesPresent([serverPath], this.config.displayName)

    let stdout: string
    try {
      const result = await spawnAsync(serverPath, ['--version'])
      stdout = result.stdout
    } catch (error) {
      // Only wrap spawn/OS errors, not our validation errors
      const err = error as Error
      throw new Error(
        `Failed to verify ${this.config.displayName} binaries: ${err.message}`,
      )
    }

    const reportedVersion = this.parseVersionFromOutput(stdout)
    if (!reportedVersion) {
      throw new Error(`Could not parse version from: ${stdout.trim()}`)
    }
    const upstreamVersion = fullVersion.split('+')[0].replace(/-cron\.\d+$/, '')
    const expectedNormalized = this.stripTrailingZero(upstreamVersion)
    const reportedNormalized = this.stripTrailingZero(reportedVersion)

    // Check if versions match (e.g., "18.1.0" vs "18.1")
    if (reportedNormalized === expectedNormalized) {
      return true
    }

    // Also accept if major.minor matches (e.g., expected "18.1.0", got "18.1").
    // GA only: "19.0.0-beta.3" also yields "19.0", and a prerelease must match
    // its exact alpha/beta/rc build because their data directories can differ.
    const isPrerelease =
      isPrereleaseVersion(upstreamVersion) ||
      isPrereleaseVersion(reportedVersion)
    const expectedMajorMinor = upstreamVersion.split('.').slice(0, 2).join('.')
    const reportedMajorMinor = reportedVersion.split('.').slice(0, 2).join('.')
    if (!isPrerelease && expectedMajorMinor === reportedMajorMinor) {
      return true
    }

    // Prerelease binaries self-report the upstream form (e.g. "19beta1") which
    // maps to hostdb's canonical "19.0.0-beta.1".
    if (prereleaseVersionMatches(upstreamVersion, reportedVersion)) {
      return true
    }

    throw new Error(
      `Version mismatch: expected ${fullVersion}, got ${reportedVersion}`,
    )
  }
}

export const postgresqlBinaryManager = new PostgreSQLBinaryManager()
