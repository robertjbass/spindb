/**
 * Library environment utilities for dynamically-linked engine binaries.
 *
 * MariaDB, Redis, and Valkey hostdb binaries are linked against Homebrew's
 * OpenSSL at absolute paths (e.g. /opt/homebrew/opt/openssl@3/lib/libssl.3.dylib).
 * On systems without that library, they fail with cryptic dyld errors.
 *
 * This module provides:
 * - getLibraryEnv(): sets DYLD_FALLBACK_LIBRARY_PATH / LD_LIBRARY_PATH so
 *   the dynamic linker checks {binPath}/lib first (preparing for when hostdb
 *   bundles dylibs alongside binaries).
 * - detectLibraryError(): scans process output for library-loading patterns
 *   and returns an actionable error message.
 */

import { execFile } from 'child_process'
import { promisify } from 'util'
import { platform as osPlatform } from 'os'
import { existsSync } from 'fs'
import { mkdir, rm, symlink } from 'fs/promises'
import { dirname, join } from 'path'

/**
 * Returns env vars that point the dynamic linker at {binPath}/lib.
 * On macOS: DYLD_FALLBACK_LIBRARY_PATH
 * On Linux: LD_LIBRARY_PATH
 * On Windows: returns undefined (not applicable).
 *
 * {binPath}/lib is PREPENDED to any value the caller already has, never
 * substituted for it. Callers spread the result over process.env
 * (`{ ...process.env, ...getLibraryEnv(binPath) }`), so returning a bare
 * value silently dropped a user's own LD_LIBRARY_PATH / DYLD_FALLBACK_LIBRARY_PATH
 * for the spawned engine - which breaks anyone who relies on it to resolve
 * their own libraries. Prepending keeps our bundled copy winning while
 * leaving their search path intact behind it.
 *
 * Usage: spread into spawn env: `{ ...process.env, ...getLibraryEnv(binPath) }`
 */
export function getLibraryEnv(
  binPath: string,
): Record<string, string> | undefined {
  const plat = osPlatform()
  const libDir = join(binPath, 'lib')

  if (plat === 'darwin') {
    return {
      DYLD_FALLBACK_LIBRARY_PATH: prependPath(
        libDir,
        process.env.DYLD_FALLBACK_LIBRARY_PATH,
        ':',
      ),
    }
  }
  if (plat === 'linux') {
    return {
      LD_LIBRARY_PATH: prependPath(libDir, process.env.LD_LIBRARY_PATH, ':'),
    }
  }
  return undefined
}

/**
 * Puts `dir` at the front of an existing search path, preserving whatever was
 * already there. An absent or empty existing value yields just `dir`, so no
 * caller ever gets a stray leading or trailing separator.
 *
 * Exported for tests: it is the whole of the prepend-not-replace behavior, and
 * testing it directly is the only way to cover the Windows separator on a
 * non-Windows CI runner.
 */
export function prependPath(
  dir: string,
  existing: string | undefined,
  separator: string,
): string {
  return existing ? `${dir}${separator}${existing}` : dir
}

/**
 * Returns env vars that add a directory to the Windows DLL search path.
 * PREPENDS the directory to the existing PATH environment variable.
 * Returns undefined on non-Windows platforms (not needed).
 *
 * Use for engines that bundle DLLs in subdirectories that aren't on the
 * default search path (e.g., InfluxDB's python/ directory containing
 * python313.dll needed at load time).
 *
 * Prepend rather than append: this exists to make OUR bundled DLL resolve,
 * and appending loses to any same-named DLL already reachable on PATH. A
 * stray python313.dll of a different build then wins, which produces a
 * second, harder-to-read failure than the missing-DLL one this fixes.
 *
 * Usage: spread into spawn env: `{ ...process.env, ...getWindowsDllEnv(dllDir) }`
 */
export function getWindowsDllEnv(
  dllDir: string,
): Record<string, string> | undefined {
  if (osPlatform() !== 'win32') return undefined
  return { PATH: prependPath(dllDir, process.env.PATH, ';') }
}

const LINUX_LIBRARY_FIXES: Record<string, string> = {
  'libaio.so.1':
    'sudo apt-get install libaio1\n' +
    'On Ubuntu 24.04 or Debian 13 and newer: sudo apt-get install libaio1t64',
  'libncurses.so.6': 'sudo apt-get install libncurses6',
  'libnuma.so.1': 'sudo apt-get install libnuma1',
}

/**
 * Ubuntu 24.04 and Debian 13 renamed libaio.so.1 to libaio.so.1t64. On 64-bit
 * systems it is the same library, so link the old name to it in the engine's
 * own lib/private folder, where MySQL's programs look first.
 */
async function linkRenamedLibaio(program: string): Promise<boolean> {
  const triplet = { x64: 'x86_64', arm64: 'aarch64' }[process.arch as string]
  const library = `/usr/lib/${triplet}-linux-gnu/libaio.so.1t64`
  if (!triplet || !existsSync(library)) return false
  const libDir = join(dirname(program), '..', 'lib', 'private')
  const link = join(libDir, 'libaio.so.1')
  try {
    await mkdir(libDir, { recursive: true })
    await rm(link, { force: true })
    await symlink(library, link)
    return true
  } catch (error) {
    throw new Error(
      `MySQL needs libaio.so.1, and SpinDB could not link it in ${libDir}: ${(error as Error).message}\n` +
        `Fix: sudo ln -s ${library} ${dirname(library)}/libaio.so.1`,
    )
  }
}

/**
 * Throws when a program cannot start on this Linux system because a shared
 * library is missing. Without this, a client that cannot run looks like a
 * server that never becomes ready.
 */
export async function assertLibrariesPresent(
  programs: string[],
  engineName: string,
): Promise<void> {
  if (osPlatform() !== 'linux') return
  async function libraryError(program: string): Promise<string> {
    try {
      await promisify(execFile)(program, ['--version'], { timeout: 15000 })
      return ''
    } catch (error) {
      return (error as { stderr?: string }).stderr ?? ''
    }
  }
  for (const program of programs) {
    let output = await libraryError(program)
    if (output.includes('libaio.so.1:') && (await linkRenamedLibaio(program))) {
      output = await libraryError(program)
    }
    const message = detectLibraryError(output, engineName)
    if (message) throw new Error(message)
  }
}

/**
 * Scans stderr/log output for dynamic library loading errors and returns
 * an actionable message, or null if no library error was detected.
 */
export function detectLibraryError(
  output: string,
  engineName: string,
): string | null {
  if (!output) return null

  const plat = osPlatform()
  const lower = output.toLowerCase()

  // macOS dyld errors
  if (
    lower.includes('library not loaded') ||
    lower.includes('dyld:') ||
    lower.includes('dyld[')
  ) {
    const needsOpenssl = lower.includes('libssl') || lower.includes('libcrypto')

    if (needsOpenssl && plat === 'darwin') {
      return (
        `${engineName} failed to start: missing OpenSSL libraries.\n` +
        `The downloaded binary requires OpenSSL 3 which is not installed.\n` +
        `Fix: brew install openssl@3\n` +
        `Alternatively, re-download binaries after hostdb ships relocatable builds.`
      )
    }

    return (
      `${engineName} failed to start: a required dynamic library could not be loaded.\n` +
      `This typically means the hostdb binary was built against libraries not present on this system.\n` +
      (plat === 'darwin'
        ? `Try: brew install openssl@3\n`
        : `Try: sudo apt-get install libssl-dev  (or the equivalent for your distro)\n`) +
      `See: https://github.com/robertjbass/hostdb/issues`
    )
  }

  // Linux GLIBC version errors
  if (lower.includes('glibc') || lower.includes('libc.so')) {
    return (
      `${engineName} failed to start: incompatible system C library (GLIBC).\n` +
      `The downloaded binary requires a newer GLIBC version than is installed.\n` +
      `Options:\n` +
      `  - Upgrade your OS to a newer version\n` +
      `  - Use Docker: spindb can run inside containers with newer GLIBC\n` +
      `See: https://github.com/robertjbass/hostdb/issues`
    )
  }

  // Generic shared library errors on Linux
  if (
    lower.includes('error while loading shared libraries') ||
    lower.includes('cannot open shared object file')
  ) {
    const needsOpenssl = lower.includes('libssl') || lower.includes('libcrypto')

    if (needsOpenssl) {
      return (
        `${engineName} failed to start: it needs OpenSSL 3, which this system does not have.\n` +
        `Fix: sudo apt-get install libssl-dev   (Debian/Ubuntu)\n` +
        `     sudo pacman -S openssl-3          (Arch)\n` +
        `     sudo dnf install openssl3-libs    (Fedora 45 and newer)\n` +
        `     sudo dnf install openssl-libs     (older Fedora, RHEL)\n` +
        `OpenSSL 4 does not replace it. Both can be installed together.\n` +
        `See: https://github.com/robertjbass/hostdb/issues`
      )
    }

    const library = output.match(/([\w+.-]+\.so[\d.]*): cannot open/)?.[1]
    const fix = library ? LINUX_LIBRARY_FIXES[library] : undefined
    if (fix) {
      return `${engineName} needs ${library}, which this system does not have.\nFix: ${fix}`
    }

    return (
      `${engineName} failed to start: a required shared library is missing.\n` +
      `Check the error output above for the specific library name and install it.\n` +
      `See: https://github.com/robertjbass/hostdb/issues`
    )
  }

  return null
}
