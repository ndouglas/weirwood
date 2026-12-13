// The end of the study (spec: everything deleted by DELETE_BY). Leaves every DM conversation the
// database records, deletes every participant row (cascading to turns, inbound, outbox, tokens and
// derived), VACUUMs, closes the database and deletes the file with its -wal and -shm. Logs counts only.
//
// It must not run while `serve` has the database open: serve would keep writing to a file that is
// about to vanish (and on Linux an unlinked file stays alive for the open handle). SQLite can't tell
// us about another process's connection in WAL mode, so serve writes a heartbeat to meta every
// HEARTBEAT_MS, and purge refuses while the heartbeat is fresher than HEARTBEAT_STALE_MS. Serve
// clears it on a graceful stop. Operators still stop serve first (scale to zero) — this is a guard.

import type Database from 'better-sqlite3'
import { rmSync } from 'node:fs'
import type { Chat } from './chat.js'
import { log } from './log.js'
import type { Participants } from './store/participants.js'

export const HEARTBEAT_KEY = 'serve:heartbeat'
export const HEARTBEAT_MS = 30_000
export const HEARTBEAT_STALE_MS = 2 * 60 * 1000

export function heartbeat(db: Database.Database, now: number): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(HEARTBEAT_KEY, String(now))
}

export function clearHeartbeat(db: Database.Database): void {
  db.prepare('DELETE FROM meta WHERE key = ?').run(HEARTBEAT_KEY)
}

/** True if a serving process wrote its heartbeat recently. */
export function serveIsLive(db: Database.Database, now: number): boolean {
  const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(HEARTBEAT_KEY) as { value: string } | undefined
  return r !== undefined && now - Number(r.value) < HEARTBEAT_STALE_MS
}

export class ServeRunning extends Error {
  constructor() {
    super('serve is running against this database')
    this.name = 'ServeRunning'
  }
}

export type PurgeDeps = {
  db: Database.Database
  /** The database file; its -wal and -shm are removed with it. */
  dbPath: string
  participants: Participants
  /** Logged in: leaving needs a session. */
  chat: Pick<Chat, 'leave'>
  now: () => number
}

export type PurgeStats = { participants: number; left: number; leaveFailed: number }

/** Irreversible. Throws ServeRunning (changing nothing) if serve's heartbeat is fresh. Closes `db`. */
export async function purge(d: PurgeDeps): Promise<PurgeStats> {
  if (serveIsLive(d.db, d.now())) throw new ServeRunning()
  const all = d.participants.listByState()
  let left = 0
  let leaveFailed = 0
  for (const p of all) {
    try {
      await d.chat.leave(d.participants.convoId(p.id))
      left++
    } catch (e) {
      // Best effort: the data goes regardless. The count tells the operator to leave by hand.
      leaveFailed++
      log.error('chat_error', e)
    }
  }
  d.db.prepare('DELETE FROM participants').run()
  // Everything else is study bookkeeping (ledger, meta), but the file is going anyway.
  d.db.exec('VACUUM')
  d.db.pragma('wal_checkpoint(TRUNCATE)')
  d.db.close()
  if (d.dbPath !== ':memory:' && d.dbPath !== '') {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(d.dbPath + suffix, { force: true })
  }
  const stats = { participants: all.length, left, leaveFailed }
  log.event('purged', stats)
  return stats
}
