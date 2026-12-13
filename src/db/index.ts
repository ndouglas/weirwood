import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'

const SCHEMA = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
/** How long a write waits for another connection's lock (the export Job beside the Deployment) before SQLITE_BUSY. */
export const BUSY_TIMEOUT_MS = 15_000

export function openDb(path: string): Database.Database {
  const db = new Database(path)
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`)
  db.pragma('journal_mode = WAL')
  db.pragma('secure_delete = ON')
  db.pragma('foreign_keys = ON')
  db.pragma('temp_store = MEMORY')
  db.exec(SCHEMA)
  return db
}
