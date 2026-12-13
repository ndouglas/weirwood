import type Database from 'better-sqlite3'
import type { Keyring } from '../crypto.js'
import type { Participants } from './participants.js'

/** A message for the participant: text, or a link the loop resolves to a fresh URL (Task 11). */
export type Outbound = { text: string } | { link: 'intake' | 'consent' | 'approve' }

/**
 * Messages waiting to go out. Each row is sealed with the participant's key and bound to its
 * participant and row id. The loop's drainer (Task 10) sends unsent rows and sets sent_at.
 */
export class Outbox {
  constructor(
    private readonly db: Database.Database,
    private readonly participants: Participants,
    private readonly keys: Keyring,
  ) {}

  enqueue(pid: string, item: Outbound, now: number, dek: Buffer = this.participants.dataKey(pid)): number {
    return this.db.transaction(() => {
      const id = Number(
        this.db.prepare('INSERT INTO outbox (participant_id, sealed, created_at) VALUES (?, zeroblob(0), ?)').run(pid, now).lastInsertRowid,
      )
      this.db.prepare('UPDATE outbox SET sealed = ? WHERE id = ?').run(this.keys.seal(dek, JSON.stringify(item), `${pid}:outbox:${id}`), id)
      return id
    })()
  }

  unsent(pid: string): { id: number; item: Outbound }[] {
    const dek = this.participants.dataKey(pid)
    const rows = this.db
      .prepare('SELECT id, sealed FROM outbox WHERE participant_id = ? AND sent_at IS NULL ORDER BY id')
      .all(pid) as { id: number; sealed: Buffer }[]
    return rows.map((r) => ({ id: r.id, item: JSON.parse(this.keys.open(dek, r.sealed, `${pid}:outbox:${r.id}`)) as Outbound }))
  }

  /** The oldest unsent row, read fresh: the drainer calls this before every send and holds nothing across sends. */
  next(pid: string): { id: number; item: Outbound } | null {
    const r = this.db
      .prepare('SELECT id, sealed FROM outbox WHERE participant_id = ? AND sent_at IS NULL ORDER BY id LIMIT 1')
      .get(pid) as { id: number; sealed: Buffer } | undefined
    if (!r) return null
    return { id: r.id, item: JSON.parse(this.keys.open(this.participants.dataKey(pid), r.sealed, `${pid}:outbox:${r.id}`)) as Outbound }
  }

  /** Mark a row sent. False if it vanished meanwhile (a strike "yes" or a discard deleted it): a no-op. */
  markSent(id: number, now: number): boolean {
    return this.db.prepare('UPDATE outbox SET sent_at = ? WHERE id = ? AND sent_at IS NULL').run(now, id).changes === 1
  }

  /** Participants with unsent rows, oldest row first. */
  pending(): string[] {
    const rows = this.db
      .prepare('SELECT participant_id AS pid FROM outbox WHERE sent_at IS NULL GROUP BY participant_id ORDER BY MIN(id)')
      .all() as { pid: string }[]
    return rows.map((r) => r.pid)
  }

  /** Drop every row for the participant, sent or not (they may quote words about to be struck). Caller VACUUMs. */
  deleteAll(pid: string): void {
    this.db.prepare('DELETE FROM outbox WHERE participant_id = ?').run(pid)
  }
}
