import type Database from 'better-sqlite3'
import type { Keyring } from '../crypto.js'
import type { Section } from '../types.js'
import { log } from '../log.js'
import { pidTag, type Participants } from './participants.js'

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
   * Strike spans (R16). Each span is validated against the ORIGINAL text of a participant turn: it is
   * rejected if its turn is missing, is someone else's, is not a participant turn, or the quote is
   * empty, equals the marker, or is not in that text. Each accepted quote is then struck wherever it
   * appears verbatim in any of this participant's participant or interviewer turns (system turns are
   * untouched). Per turn, the union of all matched ranges in the original text (overlapping or
   * adjacent ranges merged) is replaced by one "[struck]" each, so the result does not depend on span
   * order. Identical {turnId, quote} pairs count once. Afterwards VACUUM and truncate the WAL
   * (retried) so no copy of the old sealed rows survives; `scrubbed` is false if the checkpoint
   * stayed busy. Must not be called inside a transaction.
   */
  redact(pid: string, spans: { turnId: number; quote: string }[]): { applied: number; rejected: number; scrubbed: boolean } {
    if (this.db.inTransaction) throw new Error('redact must not run inside a transaction')
    const dek = this.participants.dataKey(pid)
    let applied = 0
    let rejected = 0
    const unique = new Map<string, { turnId: number; quote: string }>()
    for (const s of spans) unique.set(JSON.stringify([s.turnId, s.quote]), s)

    const rows = this.db
      .prepare("SELECT id, role, sealed FROM turns WHERE participant_id = ? AND role IN ('participant', 'interviewer') ORDER BY id")
      .all(pid) as { id: number; role: Role; sealed: Buffer }[]
    const texts = new Map(rows.map((r) => [r.id, { role: r.role, text: this.keys.open(dek, r.sealed, `${pid}:${r.id}`) }]))
    const quotes = new Set<string>()
    for (const { turnId, quote } of unique.values()) {
      const t = texts.get(turnId)
      if (!t || t.role !== 'participant' || quote === '' || quote === STRUCK || !t.text.includes(quote)) {
        rejected++
        continue
      }
      quotes.add(quote)
      applied++
    }

    if (applied === 0) return { applied, rejected, scrubbed: true }

    this.db.transaction(() => {
      for (const [turnId, { text }] of texts) {
        const list: [number, number][] = []
        for (const quote of quotes) {
          for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) list.push([at, at + quote.length])
        }
        if (list.length === 0) continue
        list.sort((a, b) => a[0] - b[0])
        const merged: [number, number][] = []
        for (const r of list) {
          const last = merged[merged.length - 1]
          if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1])
          else merged.push([r[0], r[1]])
        }
        let out = ''
        let pos = 0
        for (const [a, b] of merged) {
          out += text.slice(pos, a) + STRUCK
          pos = b
        }
        out += text.slice(pos)
        this.db.prepare('UPDATE turns SET sealed = ? WHERE id = ?').run(this.keys.seal(dek, out, `${pid}:${turnId}`), turnId)
      }
    })()

    this.db.exec('VACUUM')
    let scrubbed = false
    for (let attempt = 0; attempt < 3 && !scrubbed; attempt++) {
      if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt)
      const r = this.db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]
      scrubbed = !r[0]?.busy
    }
    if (!scrubbed) log.event('scrub_incomplete', { pid: pidTag(pid) })
    return { applied, rejected, scrubbed }
  }
}
