/**
 * MySQL Binary Manager
 *
 * Handles downloading, extracting, and managing MySQL binaries from hostdb.
 */

import {
  BaseServerBinaryManager,
  type ServerBinaryManagerConfig,
} from '../../core/base-server-binary-manager'
import { join } from 'path'
import { paths } from '../../config/paths'
import { assertLibrariesPresent } from '../../core/library-env'
import { getBinaryUrl } from './binary-urls'
import { normalizeVersion } from './version-maps'
import { Engine, type Platform, type Arch } from '../../types'

class MySQLBinaryManager extends BaseServerBinaryManager {
  protected readonly config: ServerBinaryManagerConfig = {
    engine: Engine.MySQL,
    engineName: 'mysql',
    displayName: 'MySQL',
    serverBinaryNames: ['mysqld'],
  }

  override async verify(
    version: string,
    platform: Platform,
    arch: Arch,
  ): Promise<boolean> {
    const bin = join(
      paths.getBinaryPath({
        engine: 'mysql',
        version: this.getFullVersion(version),
        platform,
        arch,
      }),
      'bin',
    )
    await assertLibrariesPresent(
      [join(bin, 'mysqld'), join(bin, 'mysql')],
      'MySQL',
    )
    return super.verify(version, platform, arch)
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
    // Extract version from output like "mysqld  Ver 8.0.40"
    const match = stdout.match(/Ver\s+([\d.]+)/)
    return match?.[1] ?? null
  }
}

export const mysqlBinaryManager = new MySQLBinaryManager()
