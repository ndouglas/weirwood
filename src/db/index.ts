import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'

const SCHEMA = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
/** How long a write waits for another connection's lock (the export Job beside the Deployment) before SQLITE_BUSY. */
export const BUSY_TIMEOUT_MS = 15_000

/** `mustExist`: throw instead of creating a new, empty database file. */
export function openDb(path: string, opts: { mustExist?: boolean } = {}): Database.Database {
  const db = new Database(path, { fileMustExist: opts.mustExist === true })
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`)
  db.pragma('journal_mode = WAL')
  db.pragma('secure_delete = ON')
  db.pragma('foreign_keys = ON')
  db.pragma('temp_store = MEMORY')
  db.exec(SCHEMA)
  return db
}
