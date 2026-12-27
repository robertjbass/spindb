import { existsSync, realpathSync } from 'fs'
import { dirname, join } from 'path'
import { isWindows } from '../../core/platform-service'

/**
 * The client plugin directory that ships beside a MariaDB client tool.
 *
 * The hostdb builds carry the login plugins (`caching_sha2_password`, the
 * MySQL 8 default, `sha256_password`, `client_ed25519`), but the compiled-in
 * path points at the machine that built them, so the client cannot find its
 * own files unless `--plugin-dir` names the directory.
 *
 * Returns undefined when the plugins are not there (for example a system
 * install, whose compiled-in path is right), so the flag is left out.
 */
export function findMariaDbClientPluginDir(
  toolPath: string,
): string | undefined {
  try {
    const root = dirname(dirname(realpathSync(toolPath)))
    const pluginDir = join(root, 'lib', 'plugin')
    const plugin = `caching_sha2_password.${isWindows() ? 'dll' : 'so'}`
    return existsSync(join(pluginDir, plugin)) ? pluginDir : undefined
  } catch {
    return undefined
  }
}
