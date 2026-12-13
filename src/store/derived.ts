import type Database from 'better-sqlite3'
import type { Keyring } from '../crypto.js'
import type { Participants } from './participants.js'

/** What the sealed analysis keeps about one participant (spec: derived results only, never raw transcript). */
export type Derived = {
  /** false for rows with no model coding (the numbers tier); export must skip them. */
  coded: boolean
  themes: string[]
  wonderYikes: 'wonder' | 'yikes' | 'mixed' | 'neither' | 'unclear'
  consciousness: string
  paraphrases: string[]
  quoteCandidates: { turnId: number; quote: string }[]
  anonymizedTranscript?: string
}

/** One sealed row per participant, under the participant's DEK. A row's presence means "processed". */
export class DerivedStore {
  constructor(
    private readonly db: Database.Database,
    private readonly participants: Participants,
    private readonly keys: Keyring,
  ) {}

  private aad(pid: string): string {
    return `derived:${pid}`
  }

  has(pid: string): boolean {
    return this.db.prepare('SELECT 1 FROM derived WHERE participant_id = ?').get(pid) !== undefined
  }

  /** Stores once; an existing row is kept (the job is idempotent). Throws if the participant is gone (FK). */
  put(pid: string, d: Derived): boolean {
    const sealed = this.keys.seal(this.participants.dataKey(pid), JSON.stringify(d), this.aad(pid))
    return this.db.prepare('INSERT INTO derived (participant_id, sealed) VALUES (?, ?) ON CONFLICT DO NOTHING').run(pid, sealed).changes === 1
  }

  get(pid: string): Derived | null {
    const r = this.db.prepare('SELECT sealed FROM derived WHERE participant_id = ?').get(pid) as { sealed: Buffer } | undefined
    if (!r) return null
    return JSON.parse(this.keys.open(this.participants.dataKey(pid), r.sealed, this.aad(pid))) as Derived
  }

  /** Invalidates one participant's row so the next run re-derives it (Task 14, on tier change). */
  clear(pid: string): void {
    this.db.prepare('DELETE FROM derived WHERE participant_id = ?').run(pid)
  }
}
