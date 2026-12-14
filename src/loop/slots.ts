import type Database from 'better-sqlite3'
import { SECTION_ORDER } from '../guide/guide.js'

/** Interviews running at once; the rest wait in line (§9). */
export const MAX_ACTIVE = 20
/** Bounds for a hand-set slot count (the MAX_ACTIVE file); anything outside them is ignored. */
export const MAX_ACTIVE_LIMIT = 200

/** The slot count in `text` (a file's contents), or MAX_ACTIVE if it isn't a whole number from 1 to MAX_ACTIVE_LIMIT. */
export function parseMaxActive(text: string | null): number {
  const t = (text ?? '').trim()
  if (!/^\d+$/.test(t)) return MAX_ACTIVE
  const n = Number(t)
  return n >= 1 && n <= MAX_ACTIVE_LIMIT ? n : MAX_ACTIVE
}

/** A participant idle this long gives up their slot. */
export const IDLE_MS = 48 * 60 * 60 * 1000

const IN = SECTION_ORDER.map(() => '?').join(',')

/**
 * Interview slots. Active: a section in warmup..strike, not queued, active within 48 h. Queued
 * participants are served FIFO by the time they joined the line: queueing touches last_active_at, and
 * nothing else touches a queued participant (their inbound waits), so it is their place in line.
 */
export class Slots {
  constructor(private readonly db: Database.Database) {}

  active(now: number, except?: string): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM participants WHERE queued = 0 AND section IN (${IN}) AND last_active_at > ? AND id != ?`)
      .get(...SECTION_ORDER, now - IDLE_MS, except ?? '') as { n: number }
    return r.n
  }

  queued(): string[] {
    return (this.db.prepare('SELECT id FROM participants WHERE queued = 1 ORDER BY last_active_at, rowid').all() as { id: string }[]).map((r) => r.id)
  }

  started(pid: string): boolean {
    return this.db.prepare('SELECT 1 FROM turns WHERE participant_id = ? LIMIT 1').get(pid) !== undefined
  }

  /** Participants past intake whose first turn hasn't happened yet (kicked, promoted, or begin deferred or failed). */
  awaitingBegin(): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM participants p WHERE section = 'warmup' AND queued = 0
         AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.participant_id = p.id) ORDER BY last_active_at, rowid`,
      )
      .all() as { id: string }[]
    return rows.map((r) => r.id)
  }
}
