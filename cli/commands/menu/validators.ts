import { Engine, assertExhaustive } from '../../../types'

export function validateTypedbConnectionString(input: string): string | null {
  const hostPortPattern = /^(?:[\w.-]+|\[[\da-fA-F:]+\]):\d+(?:\/.*)?$/
  const schemeHostPattern = /^(?:typedb|typedb-core|https?):\/\/[^/]+/
  if (!hostPortPattern.test(input) && !schemeHostPattern.test(input)) {
    return 'Connection string must be host:port, [IPv6]:port, typedb://, typedb-core://, or http(s):// with a host'
  }
  return null
}

/**
 * Validate a connection string for the given engine.
 * Returns true if valid, or an error message string if invalid.
 *
 * Empty input is intentionally allowed (returns true) to support the
 * "press Enter to go back" UX pattern. Callers must check for empty
 * input after the prompt returns (e.g., `if (!connectionString.trim()) return`).
 */
export function validateConnectionString(
  input: string,
  engine: Engine,
): true | string {
  // Allow empty input for "press Enter to go back" UX - callers handle this case
  if (!input) return true

  switch (engine) {
    case Engine.PostgreSQL:
      if (
        !input.startsWith('postgresql://') &&
        !input.startsWith('postgres://')
      ) {
        return 'Connection string must start with postgresql:// or postgres://'
      }
      break
    case Engine.MySQL:
      if (!input.startsWith('mysql://')) {
        return 'Connection string must start with mysql://'
      }
      break
    case Engine.MariaDB:
      if (!input.startsWith('mysql://') && !input.startsWith('mariadb://')) {
        return 'Connection string must start with mysql:// or mariadb://'
      }
      break
    case Engine.MongoDB:
    case Engine.DocumentDB:
    case Engine.FerretDB:
      if (
        !input.startsWith('mongodb://') &&
        !input.startsWith('mongodb+srv://')
      ) {
        return 'Connection string must start with mongodb:// or mongodb+srv://'
      }
      break
    case Engine.Redis:
      if (!input.startsWith('redis://') && !input.startsWith('rediss://')) {
        return 'Connection string must start with redis:// or rediss://'
      }
      break
    case Engine.Valkey:
      if (
        !input.startsWith('redis://') &&
        !input.startsWith('rediss://') &&
        !input.startsWith('valkey://') &&
        !input.startsWith('valkeys://')
      ) {
        return 'Connection string must start with redis://, rediss://, valkey://, or valkeys://'
      }
      break
    case Engine.ClickHouse:
      if (
        !input.startsWith('clickhouse://') &&
        !input.startsWith('http://') &&
        !input.startsWith('https://')
      ) {
        return 'Connection string must start with clickhouse://, http://, or https://'
      }
      break
    case Engine.Qdrant:
      if (
        !input.startsWith('qdrant://') &&
        !input.startsWith('http://') &&
        !input.startsWith('https://')
      ) {
        return 'Connection string must start with qdrant://, http://, or https://'
      }
      break
    case Engine.Meilisearch:
      if (
        !input.startsWith('meilisearch://') &&
        !input.startsWith('http://') &&
        !input.startsWith('https://')
      ) {
        return 'Connection string must start with meilisearch://, http://, or https://'
      }
      break
    case Engine.CouchDB:
      if (
        !input.startsWith('couchdb://') &&
        !input.startsWith('http://') &&
        !input.startsWith('https://')
      ) {
        return 'Connection string must start with couchdb://, http://, or https://'
      }
      break
    case Engine.CockroachDB:
      if (
        !input.startsWith('postgresql://') &&
        !input.startsWith('postgres://')
      ) {
        return 'Connection string must start with postgresql:// or postgres://'
      }
      break
    case Engine.SurrealDB:
      if (
        !input.startsWith('surrealdb://') &&
        !input.startsWith('ws://') &&
        !input.startsWith('wss://') &&
        !input.startsWith('http://') &&
        !input.startsWith('https://')
      ) {
        return 'Connection string must start with surrealdb://, ws://, wss://, http://, or https://'
      }
      break
    case Engine.QuestDB:
      // QuestDB uses PostgreSQL wire protocol
      if (
        !input.startsWith('postgresql://') &&
        !input.startsWith('postgres://')
      ) {
        return 'Connection string must start with postgresql:// or postgres://'
      }
      break
    case Engine.TypeDB:
      {
        const typedbError = validateTypedbConnectionString(input)
        if (typedbError) return typedbError
      }
      break
    case Engine.InfluxDB:
      if (
        !input.startsWith('influxdb://') &&
        !input.startsWith('http://') &&
        !input.startsWith('https://')
      ) {
        return 'Connection string must start with influxdb://, http://, or https://'
      }
      break
    case Engine.Weaviate:
      if (!input.startsWith('http://') && !input.startsWith('https://')) {
        return 'Connection string must start with http:// or https://'
      }
      break
    case Engine.TigerBeetle:
      return 'TigerBeetle does not support remote dumps (custom binary protocol)'
    case Engine.LibSQL:
      if (
        !input.startsWith('libsql://') &&
        !input.startsWith('http://') &&
        !input.startsWith('https://')
      ) {
        return 'Connection string must start with libsql://, http://, or https://'
      }
      break
    case Engine.SQLite:
    case Engine.DuckDB:
      return 'File-based engines do not support remote connection strings'
    default:
      assertExhaustive(engine)
  }
  return true
}
