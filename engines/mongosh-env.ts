/**
 * Environment for the mongosh processes SpinDB runs itself (readiness pings,
 * scripts, queries). mongosh sends telemetry on a sample of its launches and
 * does not exit until that is done, which can take over 10 seconds after the
 * script has finished. A 5 second readiness ping then counts as failed.
 *
 * The switch applies to the one process and never touches the user's mongosh
 * configuration. mongosh's documented settings are all persistent: they live
 * in the user's home or in a system-wide file. It is named for testing, but
 * has worked in every release since 2.3.0; a mongosh that does not know it
 * ignores it. Do not use this for an interactive shell, where the user's own
 * telemetry setting applies.
 */
export function mongoshScriptEnv(): NodeJS.ProcessEnv {
  return { ...process.env, MONGOSH_FORCE_DISABLE_TELEMETRY_FOR_TESTING: '1' }
}
