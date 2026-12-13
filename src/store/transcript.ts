import type Database from 'better-sqlite3'
import type { Keyring } from '../crypto.js'
import type { Section } from '../types.js'
import type { Participants } from './participants.js'

export type Role = 'participant' | 'interviewer' | 'system'
export type Turn = { id: number; role: Role; text: string; section: Section; at: number }

const STRUCK = '[struck]'

export class Transcript {
  constructor(
    private readonly db: Database.Database,
    private readonly participants: Participants,
    private readonly keys: Keyring,
  ) {}

  /** The sealed row is bound to its participant and turn id, so rows can't be swapped. */
  append(pid: string, role: Role, text: string, section: Section, now: number): number {
    const dek = this.participants.dataKey(pid)
    return this.db.transaction(() => {
      const id = Number(
        this.db
          .prepare('INSERT INTO turns (participant_id, role, section, sealed, at) VALUES (?, ?, ?, zeroblob(0), ?)')
          .run(pid, role, section, now).lastInsertRowid,
      )
      this.db.prepare('UPDATE turns SET sealed = ? WHERE id = ?').run(this.keys.seal(dek, text, `${pid}:${id}`), id)
      return id
    })()
  }

  all(pid: string): Turn[] {
    const dek = this.participants.dataKey(pid)
    const rows = this.db
      .prepare('SELECT id, role, section, sealed, at FROM turns WHERE participant_id = ? ORDER BY id')
      .all(pid) as { id: number; role: Role; section: Section; sealed: Buffer; at: number }[]
    return rows.map((r) => ({ id: r.id, role: r.role, text: this.keys.open(dek, r.sealed, `${pid}:${r.id}`), section: r.section, at: r.at }))
  }

  /**
   * Replace each verbatim occurrence of every quote with "[struck]" in participant turns only.
   * A span is rejected if its turn is missing, belongs to someone else, is not a participant
   * turn, or does not contain the quote verbatim. Afterwards VACUUM and truncate the WAL so no
   * copy of the old sealed row survives on disk. Must not be called inside a transaction.
   */
  redact(pid: string, spans: { turnId: number; quote: string }[]): { applied: number; rejected: number } {
    const dek = this.participants.dataKey(pid)
    let applied = 0
    let rejected = 0
    this.db.transaction(() => {
      const texts = new Map<number, string>()
      const dirty = new Set<number>()
      for (const { turnId, quote } of spans) {
        let text = texts.get(turnId)
        if (text === undefined) {
          const r = this.db.prepare('SELECT sealed FROM turns WHERE id = ? AND participant_id = ? AND role = ?').get(turnId, pid, 'participant') as
            | { sealed: Buffer }
            | undefined
          if (!r) {
            rejected++
            continue
          }
          text = this.keys.open(dek, r.sealed, `${pid}:${turnId}`)
        }
        if (quote === '' || !text.includes(quote)) {
          texts.set(turnId, text)
          rejected++
          continue
        }
        texts.set(turnId, text.replaceAll(quote, STRUCK))
        dirty.add(turnId)
        applied++
      }
      for (const turnId of dirty) {
        this.db.prepare('UPDATE turns SET sealed = ? WHERE id = ?').run(this.keys.seal(dek, texts.get(turnId)!, `${pid}:${turnId}`), turnId)
      }
    })()
    if (applied > 0) {
      this.db.exec('VACUUM')
      const r = this.db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]
      if (r[0]?.busy) throw new Error('wal checkpoint busy after redaction')
    }
    return { applied, rejected }
  }
}
