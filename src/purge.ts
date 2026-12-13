// The end of the study (spec §12.8: leave the DMs and delete everything by DELETE_BY). Purge:
//   1. refuses if `serve` is running (fresh heartbeat), changing nothing;
//   2. logs the bot in and lists its convos; a failure here aborts with nothing changed, because
//      once the rows are gone the database can no longer say which DMs to leave;
//   3. leaves every convo, the union of those the database records and those Bluesky lists (so it
//      still works if rows were already lost); a single failed leave is counted and the purge goes on;
//   4. deletes every participant row (cascading), VACUUMs, closes the database and deletes the file
//      with its -wal and -shm. Logs counts only.
// `leaveAll` is the recovery path for DMs a purge couldn't leave: Bluesky's list alone, no database.
//
// The serve guard: in WAL mode SQLite can't see another process's connection, so `serve` keeps a
// heartbeat (an instance id and a time) in meta, refreshed every HEARTBEAT_MS and cleared on a
// graceful stop. A heartbeat fresher than HEARTBEAT_STALE_MS means a serve is live: purge refuses,
// and a second serve refuses to start. It is a guard, not a lock; operators still stop serve first.

import type Database from 'better-sqlite3'
import { rmSync } from 'node:fs'
import type { Chat } from './chat.js'
import { log } from './log.js'
import type { Participants } from './store/participants.js'

export const HEARTBEAT_KEY = 'serve:heartbeat'
export const HEARTBEAT_MS = 30_000
export const HEARTBEAT_STALE_MS = 2 * 60 * 1000

type Beat = { id: string; at: number }

function readBeat(db: Database.Database): Beat | null {
  const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(HEARTBEAT_KEY) as { value: string } | undefined
  if (!r) return null
  try {
    const b = JSON.parse(r.value) as Partial<Beat>
    return typeof b.id === 'string' && typeof b.at === 'number' ? { id: b.id, at: b.at } : null
  } catch {
    return null
  }
}

export function heartbeat(db: Database.Database, now: number, id: string): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(HEARTBEAT_KEY, JSON.stringify({ id, at: now }))
}

/** Clears the heartbeat, but only if it is `id`'s (another instance's is left alone). */
export function clearHeartbeat(db: Database.Database, id: string): void {
  if (readBeat(db)?.id === id) db.prepare('DELETE FROM meta WHERE key = ?').run(HEARTBEAT_KEY)
}

/** True if a serving process other than `self` wrote its heartbeat recently. */
export function serveIsLive(db: Database.Database, now: number, self?: string): boolean {
  const b = readBeat(db)
  return b !== null && b.id !== self && now - b.at < HEARTBEAT_STALE_MS
}

/** Check and write in one IMMEDIATE transaction, so two starting instances can't both win. */
export function claimHeartbeat(db: Database.Database, now: number, id: string): boolean {
  return db
    .transaction(() => {
      if (serveIsLive(db, now, id)) return false
      heartbeat(db, now, id)
      return true
    })
    .immediate()
}

export class ServeRunning extends Error {
  constructor() {
    super('serve is running against this database')
    this.name = 'ServeRunning'
  }
}

/** Login or the convo list failed: nothing was changed. */
export class PurgeAborted extends Error {
  constructor() {
    super('could not reach Bluesky to leave the DMs; nothing was changed')
    this.name = 'PurgeAborted'
  }
}

export type PurgeChat = Pick<Chat, 'login' | 'leave' | 'listConvoIds'>

export type PurgeDeps = {
  db: Database.Database
  /** The database file; its -wal and -shm are removed with it. */
  dbPath: string
  participants: Participants
  chat: PurgeChat
  now: () => number
}

export type PurgeStats = { participants: number; left: number; leaveFailed: number }

async function leaveEach(chat: PurgeChat, ids: Iterable<string>): Promise<{ left: number; leaveFailed: number }> {
  let left = 0
  let leaveFailed = 0
  for (const id of ids) {
    try {
      await chat.leave(id)
      left++
    } catch (e) {
      leaveFailed++
      log.error('chat_error', e)
    }
  }
  return { left, leaveFailed }
}

/**
 * Irreversible. Throws ServeRunning or PurgeAborted with nothing changed. Otherwise deletes
 * everything and closes `db`, even if some leaves failed (see `leaveFailed`; `leaveAll` retries).
 */
export async function purge(d: PurgeDeps): Promise<PurgeStats> {
  if (serveIsLive(d.db, d.now())) throw new ServeRunning()
  let listed: string[]
  try {
    await d.chat.login()
    listed = await d.chat.listConvoIds()
  } catch (e) {
    log.error('chat_error', e)
    throw new PurgeAborted()
  }
  const all = d.participants.listByState()
  const convos = new Set(listed)
  for (const p of all) {
    try {
      convos.add(d.participants.convoId(p.id))
    } catch (e) {
      log.error('chat_error', e) // unreadable row: Bluesky's list is the backstop
    }
  }
  const { left, leaveFailed } = await leaveEach(d.chat, convos)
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

/** Recovery: leave every convo Bluesky lists for the bot. Needs no database. Throws PurgeAborted if it can't list. */
export async function leaveAll(chat: PurgeChat): Promise<{ left: number; leaveFailed: number }> {
  let ids: string[]
  try {
    await chat.login()
    ids = await chat.listConvoIds()
  } catch (e) {
    log.error('chat_error', e)
    throw new PurgeAborted()
  }
  const stats = await leaveEach(chat, ids)
  log.event('left_all', stats)
  return stats
}
