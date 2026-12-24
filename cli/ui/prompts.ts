import inquirer from 'inquirer'
import inquirerAutocomplete from 'inquirer-autocomplete-prompt'
import chalk from 'chalk'

// Register the autocomplete prompt type
inquirer.registerPrompt('autocomplete', inquirerAutocomplete)
import ora from 'ora'
import { existsSync, statSync } from 'fs'
import { resolve, join } from 'path'
import { homedir } from 'os'
import { listEngines, getEngine } from '../../engines'
import {
  getDeprecatedVersions,
  getAvailableVersions,
  getPrereleaseVersions,
} from '../../core/hostdb-metadata'
import type { ReleaseType } from 'hostdb'
import { defaults, getEngineDefaults } from '../../config/defaults'
import { portManager } from '../../core/port-manager'
import { containerManager } from '../../core/container-manager'
import { getEngineDependencies } from '../../config/os-dependencies'
import { getEngineIcon, getEngineTestingLabel, getPageSize } from '../constants'
import {
  getMajorVersionMarkers,
  resolveDefaultMajorVersion,
} from './version-picker-defaults'
import { filterVersionMapForPlatform } from '../../core/version-platforms'
import { platformService } from '../../core/platform-service'
import {
  BACKUP_FORMATS,
  supportsFormatChoice,
  getDefaultFormat,
} from '../../config/backup-formats'
import {
  type ContainerConfig,
  type Engine,
  type BackupFormatType,
} from '../../types'

// Navigation sentinel values for menu navigation
export const BACK_VALUE = '__back__'
export const MAIN_MENU_VALUE = '__main__'
export const ESCAPE_VALUE = '__escape__'
export const TOGGLE_PREFIX = '__toggle__:'

// Global escape handler state
let globalEscapeEnabled = false
let escapeTriggered = false
let escapeReject: ((error: Error) => void) | null = null
// Store the raw UI object so we can access activePrompt dynamically
// (activePrompt may not be set at capture time due to async initialization)
let currentPromptUi: Record<string, unknown> | null = null

// Toggle handler state (Shift+Tab to toggle container start/stop)
let toggleEnabled = false
// Set of values that are valid toggle targets (container names)
let toggleValidTargets: Set<string> = new Set()

// Custom error class for escape
export class EscapeError extends Error {
  constructor() {
    super('Escape pressed')
    this.name = 'EscapeError'
  }
}

// Custom error class for toggle (Shift+Tab)
export class ToggleError extends Error {
  targetValue: string
  constructor(targetValue: string) {
    super('Toggle pressed')
    this.name = 'ToggleError'
    this.targetValue = targetValue
  }
}

// Module-scoped stdin data handler for escape key and special key detection
// Defined at module scope so disableGlobalEscape() can remove it
function onEscapeData(data: Buffer): void {
  // Ctrl+C is byte 3 - handle graceful exit
  if (data.length === 1 && data[0] === 3) {
    console.log(chalk.gray('\n  Goodbye!\n'))
    process.exit(0)
  }

  // Handle multi-byte escape sequences (arrow keys, Shift+Tab)
  // These start with ESC (27) followed by '[' (91) and a letter
  if (data.length === 3 && data[0] === 27 && data[1] === 91) {
    const keyCode = data[2]

    // Shift+Tab: \x1b[Z (27, 91, 90)
    // Access inquirer's internal state to get the currently highlighted value
    if (keyCode === 90 && toggleEnabled && currentPromptUi) {
      try {
        // Access activePrompt dynamically (it may not be set at capture time)
        // inquirer-autocomplete-prompt uses 'selected' for cursor index
        // and currentChoices.getChoice(index) to get the choice object
        const activePrompt = currentPromptUi.activePrompt as
          | {
              selected?: number
              currentChoices?: {
                getChoice?: (
                  index: number,
                ) => { value?: string; type?: string } | undefined
              }
            }
          | undefined

        if (
          activePrompt?.currentChoices?.getChoice &&
          activePrompt.selected !== undefined
        ) {
          const currentChoice = activePrompt.currentChoices.getChoice(
            activePrompt.selected,
          )

          // Check if the highlighted item is a valid toggle target (a container)
          // Skip separators (type === 'separator') and non-container items
          if (
            currentChoice &&
            currentChoice.value &&
            currentChoice.type !== 'separator' &&
            toggleValidTargets.has(currentChoice.value)
          ) {
            // Reject the prompt with the container value to toggle
            if (escapeReject) {
              const reject = escapeReject
              escapeReject = null
              reject(new ToggleError(currentChoice.value))
            }

            // Close the prompt UI
            if (typeof currentPromptUi.close === 'function') {
              try {
                currentPromptUi.close()
              } catch {
                // Swallow errors from inquirer internals
              }
              currentPromptUi = null
            }
          }
        }
      } catch {
        // Ignore errors accessing inquirer internals - the prompt state
        // may be inconsistent during filtering or other operations
      }
      return
    }

    return // Don't process other escape sequences as standalone escape
  }

  // Escape key is byte 27 (0x1b) by itself
  // Arrow keys and other sequences start with 27 but have more bytes
  if (data.length === 1 && data[0] === 27) {
    escapeTriggered = true
    // First reject the escape promise to interrupt the prompt
    if (escapeReject) {
      const reject = escapeReject
      escapeReject = null
      reject(new EscapeError())
    }
    // Then close the prompt UI to stop it from rendering
    // Do this after rejecting so the error propagates first
    // Wrap in try/catch as inquirer internals may change between versions
    if (currentPromptUi && typeof currentPromptUi.close === 'function') {
      try {
        currentPromptUi.close()
      } catch {
        // Swallow errors from inquirer internals - close() behavior may vary
      }
      currentPromptUi = null
    }
    // Clear the screen
    console.clear()
  }
}

/**
 * Enable global escape key handling for the interactive menu.
 * When escape is pressed, the current prompt is closed and escapeTriggered flag is set.
 * Call this once at the start of the interactive menu session.
 */
export function enableGlobalEscape(): void {
  if (globalEscapeEnabled) return
  globalEscapeEnabled = true
  process.stdin.on('data', onEscapeData)
}

/**
 * Disable global escape key handling and clean up state.
 * Call this when exiting interactive mode or in tests to remove the stdin listener.
 */
export function disableGlobalEscape(): void {
  if (!globalEscapeEnabled) return
  process.stdin.off('data', onEscapeData)
  globalEscapeEnabled = false
  escapeTriggered = false
  escapeReject = null
  currentPromptUi = null
}

/**
 * Check if escape was triggered and reset the flag.
 * Call this at the start of main menu to handle escape from anywhere.
 */
export function checkAndResetEscape(): boolean {
  const wasTriggered = escapeTriggered
  escapeTriggered = false
  return wasTriggered
}

/**
 * Enable toggle tracking for the container list.
 * @param validTargets - Set of values that are valid toggle targets (container names)
 */
export function enableToggleTracking(validTargets: Set<string>): void {
  toggleEnabled = true
  toggleValidTargets = validTargets
}

/**
 * Disable toggle tracking and clean up state.
 */
export function disableToggleTracking(): void {
  toggleEnabled = false
  toggleValidTargets = new Set()
}

/**
 * Wrapper around inquirer.prompt that registers/unregisters with global escape handler.
 * Use this instead of inquirer.prompt() directly for escape key support.
 *
 * Automatically detects non-interactive mode (piped input, scripts, CI) and throws
 * a clear error instead of hanging on user input that can never come.
 */
export async function escapeablePrompt<T extends Record<string, unknown>>(
  questions: Parameters<typeof inquirer.prompt>[0],
): Promise<T> {
  // Detect non-interactive mode (piped input, scripts, CI environments)
  if (!process.stdin.isTTY) {
    throw new Error(
      'Cannot prompt in non-interactive mode. Use appropriate flags (--force, --yes, --json) or provide required arguments.',
    )
  }

  // Create a promise that rejects when escape is pressed
  const escapePromise = new Promise<never>((_, reject) => {
    escapeReject = reject
  })

  try {
    const p = inquirer.prompt(questions)
    // Register the prompt UI so we can close it on escape
    // Use runtime guard to safely access inquirer's internal ui property
    // which may change between versions.
    // Validated against inquirer@9.3.7 - the prompt object exposes a .ui
    // property with a .close() method for programmatic prompt termination.
    const promptWithUi = p as unknown as Record<string, unknown>
    if (
      promptWithUi.ui &&
      typeof promptWithUi.ui === 'object' &&
      promptWithUi.ui !== null &&
      typeof (promptWithUi.ui as Record<string, unknown>).close === 'function'
    ) {
      currentPromptUi = promptWithUi.ui as Record<string, unknown>
    } else {
      currentPromptUi = null
    }

    // Race the prompt against the escape promise
    const result = (await Promise.race([p, escapePromise])) as T
    return result
  } finally {
    escapeReject = null
    currentPromptUi = null
  }
}

/**
 * Type for autocomplete choices - must have name and value
 */
export type FilterableChoice = {
  name: string
  value: string
  short?: string
}

/**
 * Filterable list prompt using inquirer-autocomplete-prompt.
 * Allows typing to filter items while still using arrow keys to navigate.
 *
 * @param choices - Array of choices (items to filter + navigation items)
 * @param message - Prompt message
 * @param options.filterableCount - Number of items at the start that should be filterable
 *                                  (remaining items like Back/separators are always shown)
 * @param options.pageSize - Number of items to show at once
 * @param options.emptyText - Text to show when filter matches nothing
 * @param options.enableToggle - Enable Shift+Tab to toggle items (returns TOGGLE_PREFIX + value)
 */
export async function filterableListPrompt(
  choices: (FilterableChoice | inquirer.Separator)[],
  message: string,
  options: {
    filterableCount: number
    pageSize?: number
    emptyText?: string
    enableToggle?: boolean
    defaultValue?: string // Pre-select this value (cursor starts here)
    headerItems?: (FilterableChoice | inquirer.Separator)[] // Shown above filterable items
  },
): Promise<string> {
  // Split choices into filterable items and static footer (separators, back buttons, etc.)
  const filterableItems = choices.slice(
    0,
    options.filterableCount,
  ) as FilterableChoice[]
  const footerItems = choices.slice(options.filterableCount)

  // Enable toggle tracking if requested
  // Build a set of valid toggle targets (the container values from filterable items)
  if (options.enableToggle) {
    const validTargets = new Set(filterableItems.map((item) => item.value))
    enableToggleTracking(validTargets)
  }

  // Source function for autocomplete - filters items based on input
  const header = options.headerItems || []
  async function source(
    _answers: Record<string, unknown>,
    input: string | undefined,
  ): Promise<(FilterableChoice | inquirer.Separator)[]> {
    const searchTerm = (input || '').toLowerCase().trim()

    let result: (FilterableChoice | inquirer.Separator)[]

    if (!searchTerm) {
      // No filter - show all items
      result = [...header, ...filterableItems, ...footerItems]
    } else {
      // Filter items by matching search term against the display name
      // Strip ANSI codes for matching but keep them for display
      // eslint-disable-next-line no-control-regex
      const ansiPattern = /\x1b\[[0-9;]*m/g
      const filtered = filterableItems.filter((item) => {
        // Strip ANSI escape codes for matching
        const plainName = item.name.replace(ansiPattern, '')
        return plainName.toLowerCase().includes(searchTerm)
      })

      if (filtered.length === 0) {
        // No matches - show empty message and footer
        result = [
          new inquirer.Separator(
            chalk.gray(options.emptyText || `No matches for "${input}"`),
          ),
          ...footerItems,
        ]
      } else {
        result = [...header, ...filtered, ...footerItems]
      }
    }

    return result
  }

  // Create escape promise for escape key handling
  const escapePromise = new Promise<never>((_, reject) => {
    escapeReject = reject
  })

  try {
    const p = inquirer.prompt([
      {
        type: 'autocomplete',
        name: 'selection',
        message,
        source,
        pageSize: options.pageSize || getPageSize(),
        emptyText: options.emptyText || 'No matches',
        suggestOnly: false,
        // Suppress the default "(Use arrow keys or type to search)" suffix
        // since we include custom instructions in the message
        suffix: '',
        // Pre-select a value (cursor starts on this item)
        default: options.defaultValue,
      },
    ])

    // Register the prompt UI for escape and toggle handling
    // Store the raw UI object so we can access activePrompt dynamically
    // (activePrompt contains selected and currentChoices for the highlighted item)
    const promptWithUi = p as unknown as Record<string, unknown>
    if (
      promptWithUi.ui &&
      typeof promptWithUi.ui === 'object' &&
      promptWithUi.ui !== null &&
      typeof (promptWithUi.ui as Record<string, unknown>).close === 'function'
    ) {
      currentPromptUi = promptWithUi.ui as Record<string, unknown>
    } else {
      currentPromptUi = null
    }

    const result = (await Promise.race([p, escapePromise])) as {
      selection: string
    }
    return result.selection
  } catch (error) {
    // Handle toggle (Shift+Tab) - return special value so caller can handle it
    if (error instanceof ToggleError) {
      return TOGGLE_PREFIX + error.targetValue
    }
    throw error
  } finally {
    escapeReject = null
    currentPromptUi = null
    if (options.enableToggle) {
      disableToggleTracking()
    }
  }
}

/**
 * Check if a prompt result indicates escape was pressed
 */
export function wasEscapePressed(result: unknown): boolean {
  if (typeof result === 'string') return result === ESCAPE_VALUE
  if (typeof result === 'object' && result !== null) {
    return Object.values(result).some((v) => v === ESCAPE_VALUE)
  }
  return false
}

/**
 * Prompt for container name
 * @param defaultName - Default value for the container name
 * @param options.allowBack - Allow empty input to go back (returns null)
 */
export function promptContainerName(
  defaultName?: string,
  options?: { allowBack?: false },
): Promise<string>
export function promptContainerName(
  defaultName: string | undefined,
  options: { allowBack: true },
): Promise<string | null>
export async function promptContainerName(
  defaultName?: string,
  options?: { allowBack?: boolean },
): Promise<string | null> {
  const { name } = await escapeablePrompt<{ name: string }>([
    {
      type: 'input',
      name: 'name',
      message: 'Container name:',
      default: options?.allowBack ? undefined : defaultName,
      validate: (input: string) => {
        if (options?.allowBack && !input) return true // Allow empty for back
        if (!input) return 'Name is required'
        if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(input)) {
          return 'Name must start with a letter and contain only letters, numbers, hyphens, and underscores'
        }
        return true
      },
    },
  ])

  if (options?.allowBack && !name) return null
  return name
}

/**
 * Prompt for database engine selection
 * @param options.includeBack - Include back/main menu navigation options
 * @returns Engine name, or BACK_VALUE/MAIN_MENU_VALUE for navigation
 */
export async function promptEngine(options?: {
  includeBack?: boolean
}): Promise<string> {
  const engines = listEngines()

  // Fetch available + deprecated versions per engine (single databases.json fetch, cached)
  const nonDeprecatedMajors = new Map<string, string[]>()
  await Promise.all(
    engines.map(async (e) => {
      try {
        const [available, deprecated] = await Promise.all([
          getAvailableVersions(e.name),
          getDeprecatedVersions(e.name),
        ])
        if (!available || deprecated.size === 0) return
        // Group available versions by major, keep majors that have at least one non-deprecated version
        const kept = e.supportedVersions.filter((major) => {
          const versionsUnderMajor = available.filter((v) =>
            v.startsWith(`${major}.`),
          )
          return versionsUnderMajor.some((v) => !deprecated.has(v))
        })
        if (kept.length < e.supportedVersions.length) {
          nonDeprecatedMajors.set(e.name, kept)
        }
      } catch {
        // Silently ignore — show all versions if fetch fails
      }
    }),
  )

  const engineChoices: FilterableChoice[] = engines.map((e) => {
    const displayVersions =
      nonDeprecatedMajors.get(e.name) ?? e.supportedVersions
    return {
      name: `${getEngineIcon(e.name)} ${e.displayName} ${chalk.gray(`(versions: ${displayVersions.join(', ')})`)}${getEngineTestingLabel(e.name)}`,
      value: e.name,
      short: e.displayName,
    }
  })

  const footerChoices: (FilterableChoice | inquirer.Separator)[] = [
    new inquirer.Separator(),
    new inquirer.Separator(
      chalk.gray(`  ${engines.length} engines — type to filter`),
    ),
  ]

  if (options?.includeBack) {
    footerChoices.push(new inquirer.Separator())
    footerChoices.push({
      name: `${chalk.blue('←')} Back`,
      value: BACK_VALUE,
    })
    footerChoices.push({
      name: `${chalk.blue('⌂')} Back to main menu ${chalk.gray('(esc)')}`,
      value: MAIN_MENU_VALUE,
    })
  }

  footerChoices.push(new inquirer.Separator())

  const allChoices = [...engineChoices, ...footerChoices]

  const engine = await filterableListPrompt(
    allChoices,
    'Select database engine:',
    {
      filterableCount: engineChoices.length,
      pageSize: getPageSize(),
      emptyText: 'No engines match filter',
    },
  )

  return engine
}

/**
 * Prompt for database version
 * Two-step selection: first major version, then specific minor version (if available)
 * @param options.includeBack - Include back/main menu navigation options
 * @returns Version string, or BACK_VALUE/MAIN_MENU_VALUE for navigation
 */
export async function promptVersion(
  engineName: string,
  options?: { includeBack?: boolean; showDeprecated?: boolean },
): Promise<string> {
  const engine = getEngine(engineName)
  const majorVersions = engine.supportedVersions

  // Fetch available versions and deprecation info with a loading indicator
  const spinner = ora({
    text: 'Fetching available versions...',
    color: 'cyan',
  }).start()

  let availableVersions: Record<string, string[]>
  let deprecatedVersions: Set<string> = new Set()
  let prereleaseVersions: Map<string, ReleaseType> = new Map()
  let platformHiddenMajors: Set<string> = new Set()
  try {
    const [versions, deprecated, prereleases] = await Promise.all([
      engine.fetchAvailableVersions(),
      getDeprecatedVersions(engineName),
      getPrereleaseVersions(engineName),
    ])
    // Hide versions hostdb does not build for this platform (for example a
    // Linux-only build revision on macOS): selecting one could only 404.
    const { platform, arch } = platformService.getPlatformInfo()
    const filtered = filterVersionMapForPlatform(
      engine.name,
      versions,
      `${platform}-${arch}`,
    )
    availableVersions = filtered.versions
    platformHiddenMajors = filtered.hiddenMajors
    deprecatedVersions = deprecated
    prereleaseVersions = prereleases
    spinner.stop()
  } catch {
    spinner.stop()
    // Fall back to major versions only
    availableVersions = {}
    for (const v of majorVersions) {
      availableVersions[v] = []
    }
  }

  // Step 1: Select major version
  type Choice =
    | { name: string; value: string; short?: string }
    | inquirer.Separator

  const majorChoices: Choice[] = []
  // First entry in supportedVersions is the latest major in the engine's own
  // format (1-part for PG, 2-part for MySQL/MongoDB/etc). Comes from the
  // hostdb-driven wrapper, so it stays current automatically.
  const latestMajor = majorVersions[0]
  let hiddenDeprecatedCount = 0

  // Prerelease majors (e.g. PostgreSQL '19' while only 19.0.0-beta.1 exists) are
  // deliberately absent from supportedVersions. Surface them so users can opt
  // into a prerelease by selecting it - they are never the default or "latest".
  const prereleaseMajors = Object.keys(availableVersions).filter(
    (major) =>
      !majorVersions.includes(major) &&
      availableVersions[major].some((v) => prereleaseVersions.has(v)),
  )
  const allMajors = [...majorVersions, ...prereleaseMajors].filter(
    (major) => !platformHiddenMajors.has(major),
  )

  // Labels are applied after the loop: the preselected entry depends on which
  // lines survive the deprecation filter, which is only known once it has run.
  type MajorEntry = {
    major: string
    countLabel: string
    deprecatedLabel: string
    prereleaseLabel: string
  }
  const majorEntries: MajorEntry[] = []

  for (const major of allMajors) {
    const fullVersions = availableVersions[major] || []
    const versionCount = fullVersions.length
    const allDeprecated =
      fullVersions.length > 0 &&
      fullVersions.every((v) => deprecatedVersions.has(v))
    const firstPrerelease = fullVersions.find((v) => prereleaseVersions.has(v))
    const allPrerelease =
      fullVersions.length > 0 &&
      fullVersions.every((v) => prereleaseVersions.has(v))

    // Hide all-deprecated major versions unless --show-deprecated is set
    // TODO: If an engine has ALL majors deprecated, majorChoices will be empty.
    // Add a fallback to re-include deprecated majors so the picker isn't blank.
    // Only affects interactive wizard — CLI `spindb create --version` bypasses this.
    if (allDeprecated && !options?.showDeprecated) {
      hiddenDeprecatedCount++
      continue
    }

    const countLabel =
      versionCount > 0
        ? chalk.gray(
            `(${versionCount} version${versionCount === 1 ? '' : 's'})`,
          )
        : ''
    const deprecatedLabel = allDeprecated ? chalk.yellow(' [deprecated]') : ''
    const prereleaseLabel =
      allPrerelease && firstPrerelease
        ? chalk.yellow(` [${prereleaseVersions.get(firstPrerelease)}]`)
        : ''

    majorEntries.push({ major, countLabel, deprecatedLabel, prereleaseLabel })
  }

  const selectableMajors = majorEntries.map((entry) => entry.major)
  // Preselect the engine's configured default line (spindb policy), which is
  // not always the newest line hostdb offers - see version-picker-defaults.ts.
  const defaultMajor = resolveDefaultMajorVersion({
    selectableMajors,
    // engine.name is canonical: engineName may be an alias ('pg', 'sqld').
    configuredDefault: getEngineDefaults(engine.name).defaultVersion,
    prereleaseMajors,
  })

  for (const entry of majorEntries) {
    const markers = getMajorVersionMarkers({
      major: entry.major,
      newestMajor: latestMajor,
      defaultMajor,
    })
    const latestLabel = markers.isNewest ? ` ${chalk.green('← latest')}` : ''
    const defaultLabel = markers.isDefault ? ` ${chalk.cyan('← default')}` : ''

    majorChoices.push({
      name: `${engine.displayName} ${entry.major} ${entry.countLabel}${entry.deprecatedLabel}${entry.prereleaseLabel}${latestLabel}${defaultLabel}`,
      value: entry.major,
      short: `${engine.displayName} ${entry.major}`,
    })
  }

  // Show hint about hidden deprecated versions
  if (hiddenDeprecatedCount > 0) {
    majorChoices.push(new inquirer.Separator())
    majorChoices.push(
      new inquirer.Separator(
        chalk.gray(
          `  ${hiddenDeprecatedCount} deprecated version${hiddenDeprecatedCount > 1 ? 's' : ''} hidden`,
        ),
      ),
    )
  }

  if (options?.includeBack) {
    majorChoices.push(new inquirer.Separator())
    majorChoices.push({ name: `${chalk.blue('←')} Back`, value: BACK_VALUE })
    majorChoices.push({
      name: `${chalk.blue('⌂')} Back to main menu ${chalk.gray('(esc)')}`,
      value: MAIN_MENU_VALUE,
    })
  }

  const { majorVersion } = await escapeablePrompt<{ majorVersion: string }>([
    {
      type: 'list',
      name: 'majorVersion',
      message: 'Select major version:',
      choices: majorChoices,
      default: defaultMajor ?? latestMajor, // Engine's configured default line
    },
  ])

  // Handle navigation (including escape)
  if (
    majorVersion === ESCAPE_VALUE ||
    majorVersion === BACK_VALUE ||
    majorVersion === MAIN_MENU_VALUE
  ) {
    return majorVersion === ESCAPE_VALUE ? MAIN_MENU_VALUE : majorVersion
  }

  // Step 2: Select specific version within the major version
  const minorVersions = availableVersions[majorVersion] || []

  if (minorVersions.length === 0) {
    // No versions fetched, return major version (will use fallback)
    return majorVersion
  }

  const minorChoices: Choice[] = minorVersions.map((v, i) => {
    const isDeprecated = deprecatedVersions.has(v)
    const prereleaseType = prereleaseVersions.get(v)
    const deprecatedTag = isDeprecated ? chalk.yellow(' [deprecated]') : ''
    const prereleaseTag = prereleaseType
      ? chalk.yellow(` [${prereleaseType}]`)
      : ''
    // A prerelease is never "latest" even if it sorts first in its major.
    const latestTag =
      i === 0 && !prereleaseType ? ` ${chalk.green('← latest')}` : ''
    return {
      name: `${v}${latestTag}${deprecatedTag}${prereleaseTag}`,
      value: v,
      short: v,
    }
  })

  if (options?.includeBack) {
    minorChoices.push(new inquirer.Separator())
    minorChoices.push({
      name: `${chalk.blue('←')} Back to major versions`,
      value: BACK_VALUE,
    })
    minorChoices.push({
      name: `${chalk.blue('⌂')} Back to main menu ${chalk.gray('(esc)')}`,
      value: MAIN_MENU_VALUE,
    })
  }

  const { version } = await escapeablePrompt<{ version: string }>([
    {
      type: 'list',
      name: 'version',
      message: `Select ${engine.displayName} ${majorVersion} version:`,
      choices: minorChoices,
      default: minorVersions[0], // Default to latest
    },
  ])

  // Handle navigation from minor version selection (including escape)
  if (version === ESCAPE_VALUE) {
    return MAIN_MENU_VALUE
  }
  if (version === BACK_VALUE) {
    // Go back to major version selection (recursive call)
    return promptVersion(engineName, options)
  }
  if (version === MAIN_MENU_VALUE) {
    return MAIN_MENU_VALUE
  }

  return version
}

/**
 * Prompt for port with conflict detection
 * @param defaultPort - Default port number
 * @param engine - Engine name for port range lookup
 */
export async function promptPort(
  defaultPort: number = defaults.port,
  engine?: string,
): Promise<number> {
  // Get engine-specific port range
  const portRange = engine
    ? getEngineDefaults(engine).portRange
    : defaults.portRange

  // Get running container ports for conflict detection
  // Stopped containers don't block ports - users can manage conflicts themselves
  const existingContainers = await containerManager.list()
  const containerPorts = new Map<number, string>()
  for (const c of existingContainers) {
    if (c.port > 0 && c.status === 'running') {
      containerPorts.set(c.port, c.name)
    }
  }

  // Check if default port has a conflict and find a better default
  let suggestedPort = defaultPort
  const defaultPortContainer = containerPorts.get(defaultPort)
  const defaultPortInUse =
    !defaultPortContainer && !(await portManager.isPortAvailable(defaultPort))

  if (defaultPortContainer || defaultPortInUse) {
    // Find next available port in the engine's port range
    try {
      const result = await portManager.findAvailablePortExcludingContainers({
        preferredPort: defaultPort,
        portRange,
      })
      suggestedPort = result.port
    } catch {
      // Fall back to default if no ports available
      suggestedPort = defaultPort
    }
  }

  const { port } = await escapeablePrompt<{ port: number }>([
    {
      type: 'input',
      name: 'port',
      message: 'Port:',
      default: String(suggestedPort),
      validate: (input: string) => {
        const num = parseInt(input, 10)
        if (isNaN(num) || num < 1 || num > 65535) {
          return 'Port must be a number between 1 and 65535'
        }
        return true
      },
      filter: (input: string) => parseInt(input, 10),
    },
  ])

  // Check for conflicts after selection
  const conflictContainer = containerPorts.get(port)
  if (conflictContainer) {
    console.log()
    console.log(
      chalk.yellow(
        `  ⚠ Warning: Port ${port} is already assigned to container "${conflictContainer}"`,
      ),
    )
    console.log(
      chalk.gray('    Only one container can run on this port at a time.'),
    )
    console.log()

    const { proceed } = await escapeablePrompt<{ proceed: string }>([
      {
        type: 'list',
        name: 'proceed',
        message: 'What would you like to do?',
        choices: [
          { name: `Use port ${port} anyway`, value: 'continue' },
          { name: 'Choose a different port', value: 'retry' },
        ],
      },
    ])

    if (proceed === 'retry') {
      return promptPort(defaultPort, engine)
    }
  } else {
    // Check if port is in use by something else
    const portAvailable = await portManager.isPortAvailable(port)
    if (!portAvailable) {
      console.log()
      console.log(chalk.yellow(`  ⚠ Warning: Port ${port} is currently in use`))
      console.log(
        chalk.gray(
          '    The container will be created but may fail to start until the port is freed.',
        ),
      )
      console.log()

      const { proceed } = await escapeablePrompt<{ proceed: string }>([
        {
          type: 'list',
          name: 'proceed',
          message: 'What would you like to do?',
          choices: [
            { name: `Use port ${port} anyway`, value: 'continue' },
            { name: 'Choose a different port', value: 'retry' },
          ],
        },
      ])

      if (proceed === 'retry') {
        return promptPort(defaultPort, engine)
      }
    }
  }

  return port
}

// Prompt for confirmation using arrow-key selection
export async function promptConfirm(
  message: string,
  defaultValue: boolean = true,
): Promise<boolean> {
  const { confirmed } = await escapeablePrompt<{ confirmed: string }>([
    {
      type: 'list',
      name: 'confirmed',
      message,
      choices: [
        { name: 'Yes', value: 'yes' },
        { name: 'No', value: 'no' },
      ],
      default: defaultValue ? 'yes' : 'no',
    },
  ])

  return confirmed === 'yes'
}

/**
 * Prompt for container selection from a list with type-to-filter support
 * @param containers - List of containers to choose from
 * @param message - Prompt message
 * @param options - Optional settings
 * @param options.includeBack - Include back/main menu navigation options (returns null when selected)
 */
export async function promptContainerSelect(
  containers: ContainerConfig[],
  message: string = 'Select container:',
  options: { includeBack?: boolean } = {},
): Promise<string | null> {
  if (containers.length === 0) {
    return null
  }

  // Build filterable container choices
  const containerChoices: FilterableChoice[] = containers.map((c) => ({
    name: `${c.name} ${chalk.gray(`(${getEngineIcon(c.engine)}${c.engine} ${c.version}, port ${c.port})`)} ${
      c.status === 'running'
        ? chalk.green('● running')
        : chalk.gray('○ stopped')
    }`,
    value: c.name,
    short: c.name,
  }))

  // Build footer with navigation options
  const footerChoices: (FilterableChoice | inquirer.Separator)[] = []
  if (options.includeBack) {
    footerChoices.push(new inquirer.Separator())
    footerChoices.push({ name: `${chalk.blue('←')} Back`, value: BACK_VALUE })
    footerChoices.push({
      name: `${chalk.blue('⌂')} Back to main menu ${chalk.gray('(esc)')}`,
      value: MAIN_MENU_VALUE,
    })
    footerChoices.push(new inquirer.Separator())
  }

  const allChoices = [...containerChoices, ...footerChoices]

  const container = await filterableListPrompt(allChoices, message, {
    filterableCount: containerChoices.length,
    pageSize: getPageSize(),
    emptyText: 'No containers match filter',
  })

  // Handle navigation (including escape)
  if (
    container === ESCAPE_VALUE ||
    container === BACK_VALUE ||
    container === MAIN_MENU_VALUE
  ) {
    return null
  }

  return container
}

/**
 * Sanitize a string to be a valid database name
 * Replaces invalid characters with underscores
 */
function sanitizeDatabaseName(name: string): string {
  // Replace invalid characters with underscores
  // Note: hyphens are excluded because they require quoting in SQL
  let sanitized = name.replace(/[^a-zA-Z0-9_]/g, '_')
  // Ensure it starts with a letter or underscore
  if (sanitized && !/^[a-zA-Z_]/.test(sanitized)) {
    sanitized = '_' + sanitized
  }
  // Collapse multiple underscores
  sanitized = sanitized.replace(/_+/g, '_')
  // Trim trailing underscores
  sanitized = sanitized.replace(/_+$/, '')
  // Fallback if result is empty (e.g., input was "---")
  if (!sanitized) {
    sanitized = 'db'
  }
  return sanitized
}

/**
 * Prompt for database name
 * @param defaultName - Default value for the database name
 * @param engine - Database engine (mysql shows "schema" terminology)
 * @param options.allowBack - Allow empty input to go back (returns null)
 * @param options.existingDatabases - List of existing database names for context
 * @param options.disallowExisting - Validate that name is not in existingDatabases
 */
export function promptDatabaseName(
  defaultName?: string,
  engine?: string,
  options?: {
    allowBack?: false
    existingDatabases?: string[]
    disallowExisting?: boolean
  },
): Promise<string>
export function promptDatabaseName(
  defaultName: string | undefined,
  engine: string | undefined,
  options: {
    allowBack: true
    existingDatabases?: string[]
    disallowExisting?: boolean
  },
): Promise<string | null>
export async function promptDatabaseName(
  defaultName?: string,
  engine?: string,
  options?: {
    allowBack?: boolean
    existingDatabases?: string[]
    disallowExisting?: boolean
  },
): Promise<string | null> {
  // MySQL uses "schema" terminology (database and schema are synonymous)
  const baseLabel =
    engine === 'mysql' ? 'Database (schema) name' : 'Database name'

  // Sanitize the default name to ensure it's valid
  const sanitizedDefault = defaultName
    ? sanitizeDatabaseName(defaultName)
    : undefined

  // When allowBack is true, show the default in the message (since we can't use inquirer's default)
  const label =
    options?.allowBack && sanitizedDefault
      ? `${baseLabel} [${sanitizedDefault}]:`
      : `${baseLabel}:`

  const { database } = await escapeablePrompt<{ database: string }>([
    {
      type: 'input',
      name: 'database',
      message: label,
      default: options?.allowBack ? undefined : sanitizedDefault,
      validate: (input: string) => {
        if (options?.allowBack && !input) return true // Allow empty for back
        if (!input) return 'Database name is required'
        // PostgreSQL database naming rules (also valid for MySQL)
        // Hyphens excluded to avoid requiring quoted identifiers in SQL
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(input)) {
          return 'Database name must start with a letter or underscore and contain only letters, numbers, and underscores'
        }
        if (input.length > 63) {
          return 'Database name must be 63 characters or less'
        }
        if (
          options?.disallowExisting &&
          options.existingDatabases?.includes(input)
        ) {
          return `Database "${input}" already exists. Choose a different name.`
        }
        return true
      },
    },
  ])

  if (options?.allowBack && !database) return null
  return database
}

/**
 * Prompt to select a database from a list of databases in a container
 * @param options.includeBack - Include a back option (returns null when selected)
 */
export function promptDatabaseSelect(
  databases: string[],
  message?: string,
  options?: { includeBack?: false },
): Promise<string>
export function promptDatabaseSelect(
  databases: string[],
  message: string | undefined,
  options: { includeBack: true },
): Promise<string | null>
export async function promptDatabaseSelect(
  databases: string[],
  message: string = 'Select database:',
  options?: { includeBack?: boolean },
): Promise<string | null> {
  if (databases.length === 0) {
    throw new Error('No databases available to select')
  }

  if (databases.length === 1 && !options?.includeBack) {
    return databases[0]
  }

  type Choice =
    | { name: string; value: string; short?: string }
    | inquirer.Separator

  const choices: Choice[] = databases.map((db, index) => ({
    name: index === 0 ? `${db} ${chalk.gray('(primary)')}` : db,
    value: db,
    short: db,
  }))

  if (options?.includeBack) {
    choices.push(new inquirer.Separator())
    choices.push({ name: `${chalk.blue('←')} Back`, value: BACK_VALUE })
  }

  const { database } = await escapeablePrompt<{ database: string }>([
    {
      type: 'list',
      name: 'database',
      message,
      choices,
    },
  ])

  if (database === BACK_VALUE) return null
  return database
}

/**
 * Prompt for backup format selection
 * Uses centralized format configuration from config/backup-formats.ts
 * Dynamically builds choices from engine-specific format definitions
 * @param options.includeBack - Include a back option (returns null when selected)
 */
export function promptBackupFormat(
  engine: Engine,
  options?: { includeBack?: false },
): Promise<BackupFormatType>
export function promptBackupFormat(
  engine: Engine,
  options: { includeBack: true },
): Promise<BackupFormatType | null>
export async function promptBackupFormat(
  engine: Engine,
  options?: { includeBack?: boolean },
): Promise<BackupFormatType | null> {
  // If engine doesn't support format choice (e.g., ClickHouse), return default
  if (!supportsFormatChoice(engine)) {
    return getDefaultFormat(engine)
  }

  const engineFormats = BACKUP_FORMATS[engine]

  type Choice =
    | { name: string; value: string; short?: string }
    | inquirer.Separator

  // Build choices dynamically from the engine's format definitions
  const choices: Choice[] = Object.entries(engineFormats.formats).map(
    ([key, info]) => ({
      name: `${info.label} ${chalk.gray(`- ${info.description}`)}`,
      value: key,
    }),
  )

  if (options?.includeBack) {
    choices.push(new inquirer.Separator())
    choices.push({ name: `${chalk.blue('←')} Back`, value: BACK_VALUE })
  }

  const { format } = await escapeablePrompt<{ format: string }>([
    {
      type: 'list',
      name: 'format',
      message: 'Select backup format:',
      choices,
      default: engineFormats.defaultFormat,
    },
  ])

  if (format === BACK_VALUE) return null
  return format as BackupFormatType
}

/**
 * Prompt for backup output directory
 * @returns Directory path or null if cancelled
 */
export async function promptBackupDirectory(): Promise<string | null> {
  const cwd = process.cwd()

  const { choice } = await escapeablePrompt<{ choice: string }>([
    {
      type: 'list',
      name: 'choice',
      message: 'Where to save the backup?',
      choices: [
        {
          name: `${chalk.cyan('.')} Current directory ${chalk.gray(`(${cwd})`)}`,
          value: 'cwd',
        },
        {
          name: `${chalk.yellow('...')} Choose different directory`,
          value: 'custom',
        },
        new inquirer.Separator(),
        { name: `${chalk.blue('←')} Back`, value: BACK_VALUE },
      ],
    },
  ])

  if (choice === BACK_VALUE) return null
  if (choice === 'cwd') return cwd

  const { customPath } = await escapeablePrompt<{ customPath: string }>([
    {
      type: 'input',
      name: 'customPath',
      message: 'Enter directory path:',
      default: cwd,
      validate: (input: string) => {
        if (!input.trim()) return 'Directory path is required'
        const resolved = resolve(input.replace(/^~/, process.env.HOME || ''))
        if (existsSync(resolved)) {
          if (!statSync(resolved).isDirectory()) {
            return 'Path is not a directory'
          }
        }
        // Directory will be created if it doesn't exist
        return true
      },
    },
  ])

  return resolve(customPath.replace(/^~/, process.env.HOME || ''))
}

/**
 * Prompt for backup filename
 * @param options.allowBack - Allow empty input to go back (returns null)
 */
export function promptBackupFilename(
  defaultName: string,
  options?: { allowBack?: false },
): Promise<string>
export function promptBackupFilename(
  defaultName: string,
  options: { allowBack: true },
): Promise<string | null>
export async function promptBackupFilename(
  defaultName: string,
  options?: { allowBack?: boolean },
): Promise<string | null> {
  // Show the default in the message when allowBack is true
  const message = options?.allowBack
    ? `Backup filename [${defaultName}]:`
    : 'Backup filename:'

  const { filename } = await escapeablePrompt<{ filename: string }>([
    {
      type: 'input',
      name: 'filename',
      message,
      default: options?.allowBack ? undefined : defaultName,
      validate: (input: string) => {
        if (options?.allowBack && !input) return true // Allow empty for back
        if (!input) return 'Filename is required'
        if (!/^[a-zA-Z0-9_-]+$/.test(input)) {
          return 'Filename must contain only letters, numbers, underscores, and hyphens'
        }
        return true
      },
    },
  ])

  if (options?.allowBack && !filename) return null
  return filename
}

export type CreateOptions = {
  name: string
  engine: string
  version: string
  port: number
  database: string
  path?: string // SQLite file path
}

/**
 * Prompt for file-based database (SQLite/DuckDB) file location
 * Similar to the relocate logic in container-handlers.ts
 */
export async function promptFileDatabasePath(
  containerName: string,
  extension: string = '.sqlite',
): Promise<string | undefined> {
  const defaultPath = `./${containerName}${extension}`
  const dbType = extension === '.duckdb' ? 'DuckDB' : 'SQLite'

  console.log(
    chalk.gray(
      `  ${dbType} databases are stored as files in your project directory.`,
    ),
  )
  console.log(chalk.gray(`  Default: ${defaultPath}`))
  console.log()

  const { useDefault } = await escapeablePrompt<{ useDefault: string }>([
    {
      type: 'list',
      name: 'useDefault',
      message: 'Where should the database file be created?',
      choices: [
        { name: `Use default location (${defaultPath})`, value: 'default' },
        { name: 'Specify custom path', value: 'custom' },
      ],
    },
  ])

  if (useDefault === 'default') {
    return undefined // Use default
  }

  const { inputPath } = await escapeablePrompt<{ inputPath: string }>([
    {
      type: 'input',
      name: 'inputPath',
      message: 'File path:',
      default: defaultPath,
      validate: (input: string) => {
        if (!input) return 'Path is required'
        return true
      },
    },
  ])

  // Expand ~ to home directory
  let expandedPath = inputPath
  if (inputPath === '~') {
    expandedPath = homedir()
  } else if (inputPath.startsWith('~/')) {
    expandedPath = join(homedir(), inputPath.slice(2))
  }

  // Convert relative paths to absolute
  if (!expandedPath.startsWith('/')) {
    expandedPath = resolve(process.cwd(), expandedPath)
  }

  // Check if path looks like a file (has db extension) or directory
  const hasDbExtension = /\.(sqlite3?|db|duckdb|ddb)$/i.test(expandedPath)

  // Treat as directory if:
  // - ends with /
  // - exists and is a directory
  // - doesn't have a database file extension (assume it's a directory path)
  const isDirectory =
    expandedPath.endsWith('/') ||
    (existsSync(expandedPath) && statSync(expandedPath).isDirectory()) ||
    !hasDbExtension

  let finalPath: string
  if (isDirectory) {
    // Remove trailing slash if present, then append filename
    const dirPath = expandedPath.endsWith('/')
      ? expandedPath.slice(0, -1)
      : expandedPath
    finalPath = join(dirPath, `${containerName}${extension}`)
  } else {
    finalPath = expandedPath
  }

  // Check if file already exists
  if (existsSync(finalPath)) {
    console.log(chalk.yellow(`  Warning: File already exists: ${finalPath}`))
    const { overwrite } = await escapeablePrompt<{ overwrite: string }>([
      {
        type: 'list',
        name: 'overwrite',
        message:
          'A file already exists at this location. What would you like to do?',
        choices: [
          { name: 'Choose a different path', value: 'different' },
          { name: 'Cancel', value: 'cancel' },
        ],
      },
    ])

    if (overwrite === 'cancel') {
      throw new Error('Creation cancelled')
    }

    // Recursively prompt again
    return promptFileDatabasePath(containerName, extension)
  }

  return finalPath
}

// Full interactive create flow
export async function promptCreateOptions(promptOptions?: {
  showDeprecated?: boolean
}): Promise<CreateOptions> {
  console.log(chalk.cyan('\n  ▣  Create New Database Container\n'))

  const engine = await promptEngine()
  const version = await promptVersion(engine, {
    showDeprecated: promptOptions?.showDeprecated,
  })
  const name = await promptContainerName()
  // Redis, Valkey, and TigerBeetle use numeric identifiers — skip the prompt
  const database =
    engine === 'redis' || engine === 'valkey' || engine === 'tigerbeetle'
      ? '0'
      : await promptDatabaseName(name, engine) // Default to container name

  // File-based databases (SQLite/DuckDB) don't need a port but need a path
  let port = 0
  let path: string | undefined
  if (engine === 'sqlite') {
    path = await promptFileDatabasePath(name, '.sqlite')
  } else if (engine === 'duckdb') {
    path = await promptFileDatabasePath(name, '.duckdb')
  } else {
    const engineDefaults = getEngineDefaults(engine)
    port = await promptPort(engineDefaults.defaultPort, engine)
  }

  return { name, engine, version, port, database, path }
}

/**
 * Prompt user to install missing database client tools
 *
 * All engine binaries (including client tools) are bundled with hostdb downloads.
 * This function directs users to `spindb engines download <engine>` instead of
 * trying to install via system package managers.
 *
 * @param missingTool - The name of the missing tool (e.g., 'psql', 'pg_dump', 'redis-cli')
 * @param engine - The database engine (defaults to 'postgresql')
 * @returns Always returns false (tools must be downloaded via `spindb engines download`)
 */
export async function promptInstallDependencies(
  missingTool: string,
  engine: string = 'postgresql',
): Promise<boolean> {
  const engineDeps = getEngineDependencies(engine)
  const engineName = engineDeps?.displayName || engine

  console.log()
  console.log(
    chalk.yellow(`  Database client tool "${missingTool}" is not installed.`),
  )
  console.log()
  console.log(
    chalk.cyan(
      `  ${engineName} tools are bundled with the engine binaries from hostdb.`,
    ),
  )
  console.log(
    chalk.cyan(`  Download them with: spindb engines download ${engine}`),
  )
  console.log()
  return false
}
