// Redis 7.0+ and every Valkey release default these three to `no`, which
// refuses CONFIG SET of protected paths (dir, dbfilename, ...), MODULE LOAD
// and DEBUG for every client. Writing them explicitly pins that refusal
// against a future default change or a hand-edited config, and keeps the
// intent visible in the generated file. Values equal the defaults, so a
// server that loads them behaves exactly as before.
export const HARDENING_DIRECTIVES: ReadonlyArray<readonly [string, string]> = [
  ['enable-protected-configs', 'no'],
  ['enable-module-command', 'no'],
  ['enable-debug-command', 'no'],
]

export const HARDENING_DIRECTIVES_BLOCK =
  '# Refuse CONFIG SET of protected paths, MODULE and DEBUG for all clients\n' +
  HARDENING_DIRECTIVES.map(([key, value]) => `${key} ${value}\n`).join('')

// Linux only (the only platform with an OOM killer score). Redis 6.2+ and
// every Valkey release accept these. With them the server raises its fork
// children (BGSAVE, AOF rewrite, replication) to a higher oom_score_adj than
// the main process, so when a container's memory limit is hit during a fork
// the kernel kills the child, not the database: the save fails (MISCONF until
// a later save succeeds) and no data or client connection is lost. Values are
// relative to the score the server started with: primary 0, replica 200,
// background child 800 (the server defaults).
export const OOM_SCORE_DIRECTIVES: ReadonlyArray<readonly [string, string]> = [
  ['oom-score-adj', 'yes'],
  ['oom-score-adj-values', '0 200 800'],
]

export function oomScoreDirectivesBlock(
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'linux') return ''
  return (
    '# Let the OOM killer pick a fork child before the database process\n' +
    OOM_SCORE_DIRECTIVES.map(([key, value]) => `${key} ${value}\n`).join('')
  )
}

// Config-file engines patch existing configs on restart and never regenerate
// them, so a directive the file lacks is appended. A directive already present
// is left as it is, whatever its value: an operator who chose a value keeps it.
export function appendMissingHardeningDirectives(
  config: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const managed =
    platform === 'linux'
      ? [...HARDENING_DIRECTIVES, ...OOM_SCORE_DIRECTIVES]
      : HARDENING_DIRECTIVES
  const missing = managed.filter(
    ([key]) => !new RegExp(`^\\s*${key}\\s`, 'mi').test(config),
  )
  if (missing.length === 0) return config
  const separator = config.endsWith('\n') ? '' : '\n'
  return (
    config +
    separator +
    missing.map(([key, value]) => `${key} ${value}\n`).join('')
  )
}
