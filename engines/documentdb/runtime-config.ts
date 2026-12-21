import { isAbsolute } from 'path'

// DocumentDB's GA gateway authenticates its PostgreSQL connections with peer
// authentication. The MongoDB listener has its own SCRAM credentials.
export const DOCUMENTDB_GATEWAY_ROLE = 'spindb_gateway'

function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid DocumentDB port: ${port}`)
  }
}

function pgLiteral(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(
      'PostgreSQL configuration values cannot contain control characters',
    )
  }
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
}

export function buildPostgresConfig(options: {
  socketDirectory: string
  port: number
}): string {
  assertPort(options.port)
  if (!isAbsolute(options.socketDirectory)) {
    throw new Error('DocumentDB requires an absolute private socket directory')
  }
  // The longest PostgreSQL socket filename is /.s.PGSQL.65535. Linux sockaddr_un
  // has a 108-byte limit, including the terminating NUL (104 on Darwin).
  if (
    Buffer.byteLength(options.socketDirectory) + 15 >=
    (process.platform === 'darwin' ? 104 : 108)
  ) {
    throw new Error(
      'DocumentDB socket path is too long; use a shorter SPINDB_HOME',
    )
  }
  return [
    "listen_addresses = ''",
    `port = ${options.port}`,
    `unix_socket_directories = ${pgLiteral(options.socketDirectory)}`,
    'unix_socket_permissions = 0700',
    `documentdb.localhost_connection_string = ${pgLiteral("host='" + options.socketDirectory.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'")}`,
    "shared_preload_libraries = 'pg_cron,pg_documentdb_core,pg_documentdb,pg_documentdb_extended_rum'",
    // DocumentDB schedules its own work as pg_cron jobs: TTL expiry, two
    // background index builders (every createIndexes on a non-empty
    // collection, including each mongorestore) and cursor cleanup. With jobs
    // paused, those builds queue forever and the client hangs. Customer roles
    // have no access to the cron schema, so these are the only jobs.
    "cron.database_name = 'postgres'",
    'cron.launch_active_jobs = on',
    // TCP is disabled, so jobs cannot open a libpq connection to localhost.
    // Background workers need no connection or authentication.
    'cron.use_background_workers = on',
    // Worker slots: 3 always-on workers (pg_cron launcher, DocumentDB
    // bg_worker_leader, logical replication launcher) + 4 cron jobs that
    // can run at once (TTL, 2 index builders, cursor cleanup) + 4 parallel
    // workers (2 concurrent builds x max_parallel_maintenance_workers 2)
    // = 11. Capping parallel workers at 4 keeps queries from taking the cron
    // slots. Idle slots cost only a few KB of shared memory each.
    'cron.max_running_jobs = 4',
    'max_worker_processes = 11',
    'max_parallel_workers = 4',
    "log_statement = 'none'",
    "log_min_error_statement = 'panic'",
    // The two index-build jobs run every 2 seconds. pg_cron's defaults write
    // a start and a completion line per run to postgres.log (about 120 lines a
    // minute, forever) and a row per run to cron.job_run_details, which pg_cron
    // never cleans up. Both only record history: a failing job still logs its
    // error from its own worker, and pg_cron reads neither to schedule. Both
    // are read only at server start; this file is rewritten on every start.
    'cron.log_statement = off',
    'cron.log_run = off',
    'log_checkpoints = off',
    '',
  ].join('\n')
}

export function buildPeerAuthentication(osUsername: string): {
  hba: string
  ident: string
} {
  // PostgreSQL ident records are whitespace-delimited. Reject unsupported OS
  // account names rather than interpolating an additional mapping or rule.
  if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*\$?$/.test(osUsername)) {
    throw new Error(
      'Unsupported OS account name for DocumentDB peer authentication',
    )
  }
  const roles = [
    'postgres',
    DOCUMENTDB_GATEWAY_ROLE,
    'documentdb_bg_worker_role',
    '+documentdb_admin_role',
    '+documentdb_readwrite_role',
    '+documentdb_readonly_role',
  ]
  return {
    hba: 'local all all peer map=spindb_documentdb\n',
    ident:
      roles
        .map((role) => `spindb_documentdb ${osUsername} ${role}`)
        .join('\n') + '\n',
  }
}

export function buildGatewayConfig(options: {
  socketDirectory: string
  backendPort: number
  port: number
  bindAddress?: string
}): Record<string, unknown> {
  assertPort(options.port)
  assertPort(options.backendPort)
  // Explicit external binding is for a trusted network behind a TLS terminator.
  // The gateway always requires SCRAM; PostgreSQL stays on its private socket.
  if (
    options.bindAddress &&
    !['127.0.0.1', '0.0.0.0'].includes(options.bindAddress)
  ) {
    throw new Error('DocumentDB supports --bind 127.0.0.1 or 0.0.0.0')
  }
  return {
    NodeHostName: 'localhost',
    BlockedRolePrefixes: [
      'documentdb',
      'citus',
      'pg',
      'internal_role',
      'spindb_',
    ],
    PostgresSystemUser: DOCUMENTDB_GATEWAY_ROLE,
    PostgresDataUser: DOCUMENTDB_GATEWAY_ROLE,
    PostgresHostName: options.socketDirectory,
    PostgresPort: options.backendPort,
    PostgresDatabase: 'postgres',
    GatewayListenPort: options.port,
    UseLocalHost: options.bindAddress !== '0.0.0.0',
    EnforceTls: false,
    EnableV2Runtime: true,
    AsyncRuntimeWorkerThreads: 2,
    CertificateOptions: { CertType: 'PemAutoGenerated' },
    TelemetryOptions: {
      ServiceName: 'documentdb_gateway',
      Metrics: { Enabled: false },
      Tracing: { Enabled: false },
    },
  }
}
