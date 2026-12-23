import type Database from 'better-sqlite3'
import type { Keyring } from '../crypto.js'
import type { Participants } from './participants.js'

/** How one participant held one of the three p's, in the coder's words. */
export type PReading = { meaning: string; reasoning: string; wouldMoveIt: string; feeling: string }

/**
 * The guide's sections as the coder read them (coding.md, "reading"), all in the coder's own words: paraphrase
 * tier and up. Each string is "" when the participant didn't discuss it. `forParticipant` is addressed to the
 * participant and shown only to them, on their approve page; it never goes into the export.
 */
export type Reading = {
  doom: PReading
  foom: PReading
  zoo: PReading
  wrongAboutWhy: string
  goodOutcome: string
  stimulus: { firstFeeling: string; sinceThen: string; stillMath: string }
  ownEdgyTake: string
  cardReasons: { cardId: string; reason: string }[]
  shouldHaveAsked: string
  beingInterviewed: string
  forParticipant: string
}

/** What the sealed analysis keeps about one participant (spec: derived results only, never raw transcript). */
export type Derived = {
  /** false for rows with no model coding (the numbers tier); export must skip them. */
  coded: boolean
  themes: string[]
  wonderYikes: 'wonder' | 'yikes' | 'mixed' | 'neither' | 'unclear'
  consciousness: string
  paraphrases: string[]
  /** Absent on numbers-tier rows and on rows coded before the reading existed. */
  reading?: Reading
  quoteCandidates: { turnId: number; quote: string }[]
  anonymizedTranscript?: string
  /**
   * Set once by the participant on the approve page (Task 14). `quotes` holds indexes into
   * `quoteCandidates` (stable: the row is only ever replaced by the approval itself, and a tier
   * change clears the whole row). Absent means "not yet approved": the export ships no raw words.
   */
  approved?: { quotes: number[]; transcript: boolean; /** "Did we get you right?" on the approve page; absent if unanswered. */ check?: 'yes' | 'mostly' | 'no' }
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

  /** Overwrites an existing row (the approval). False if there is none. */
  replace(pid: string, d: Derived): boolean {
    const sealed = this.keys.seal(this.participants.dataKey(pid), JSON.stringify(d), this.aad(pid))
    return this.db.prepare('UPDATE derived SET sealed = ? WHERE participant_id = ?').run(sealed, pid).changes === 1
  }

  /** Invalidates one participant's row so the next run re-derives it (Task 14, on tier change). */
  clear(pid: string): void {
    this.db.prepare('DELETE FROM derived WHERE participant_id = ?').run(pid)
  }
}
