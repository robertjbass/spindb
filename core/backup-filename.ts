import { type Engine, isFileBasedEngine } from '../types'

/** The name a backup gets when the user gives none, without its extension. */
export function defaultBackupFilename(options: {
  containerName: string
  engine: Engine
  /** For a file-based engine this is the path of its file, so it is left out. */
  database: string
  timestamp: string
}): string {
  const { containerName, engine, database, timestamp } = options
  const parts = isFileBasedEngine(engine)
    ? [containerName]
    : [containerName, database]
  return `${parts.join('-')}-backup-${timestamp}`
}
