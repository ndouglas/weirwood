import type Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import type { Keyring } from '../crypto.js'
import { log } from '../log.js'
import type { CapturedFields, IntakeAnswers, PidTag, Section, Tier } from '../types.js'

export type { Section, Tier }

export type Participant = {
  id: string
  section: Section
  isAgent: boolean
  tier: Tier | null
  credit: boolean
  createdAt: number
  lastActiveAt: number
  spentUsd: number
  queued: boolean
  dealt: string[]
}

export class AlreadyParticipating extends Error {
  constructor() {
    super('already participating')
    this.name = 'AlreadyParticipating'
  }
}

/** The participant row doesn't exist (never did, or was discarded). */
export class NoSuchParticipant extends Error {
  constructor() {
    super('no such participant')
    this.name = 'NoSuchParticipant'
  }
}

/** Short, non-reversible-to-identity tag for logs. Ids are random, so a prefix is safe. */
export function pidTag(id: string): PidTag {
  return id.slice(0, 8) as PidTag
}

type Row = {
  id: string
  section: Section
  is_agent: number
  tier: Tier | null
  credit: number
  created_at: number
  last_active_at: number
  spent_usd: number
  queued: number
  dealt_json: string
}

const COLS = 'id, section, is_agent, tier, credit, created_at, last_active_at, spent_usd, queued, dealt_json'

function toParticipant(r: Row): Participant {
  return {
    id: r.id,
    section: r.section,
    isAgent: r.is_agent === 1,
    tier: r.tier,
    credit: r.credit === 1,
    createdAt: r.created_at,
    lastActiveAt: r.last_active_at,
    spentUsd: r.spent_usd,
    queued: r.queued === 1,
    dealt: JSON.parse(r.dealt_json) as string[],
  }
}

export class Participants {
  constructor(
    private readonly db: Database.Database,
    private readonly keys: Keyring,
  ) {}

  create(did: string, convoId: string, now: number): Participant {
    const hash = this.keys.lookupHash(did)
    if (this.db.prepare('SELECT 1 FROM participants WHERE did_hash = ?').get(hash)) {
      throw new AlreadyParticipating()
    }
    const id = randomBytes(16).toString('hex')
    const { dek, wrapped } = this.keys.newDataKey(id)
    this.db
      .prepare(
        `INSERT INTO participants (id, did_hash, did_sealed, wrapped_key, convo_id_sealed, created_at, last_active_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, hash, this.keys.seal(dek, did, `${id}:did`), wrapped, this.keys.seal(dek, convoId, `${id}:convo_id`), now, now)
    return this.get(id)
  }

  byDid(did: string): Participant | null {
    const r = this.db.prepare(`SELECT ${COLS} FROM participants WHERE did_hash = ?`).get(this.keys.lookupHash(did)) as Row | undefined
    return r ? toParticipant(r) : null
  }

  get(id: string): Participant {
    const r = this.db.prepare(`SELECT ${COLS} FROM participants WHERE id = ?`).get(id) as Row | undefined
    if (!r) throw new NoSuchParticipant()
    return toParticipant(r)
  }

  setSection(id: string, s: Section): void {
    this.db.prepare('UPDATE participants SET section = ? WHERE id = ?').run(s, id)
  }

  setIntake(id: string, answers: IntakeAnswers, isAgent: boolean): void {
    this.db
      .prepare('UPDATE participants SET intake_sealed = ?, is_agent = ? WHERE id = ?')
      .run(this.keys.seal(this.dataKey(id), JSON.stringify(answers), `${id}:intake`), isAgent ? 1 : 0, id)
  }

  /** Merge `patch` into the stored fields; cardRatings merge per card. */
  setFields(id: string, patch: CapturedFields): void {
    const cur = this.fields(id)
    const next: CapturedFields = { ...cur, ...patch }
    if (cur.cardRatings || patch.cardRatings) next.cardRatings = { ...cur.cardRatings, ...patch.cardRatings }
    this.db
      .prepare('UPDATE participants SET fields_sealed = ? WHERE id = ?')
      .run(this.keys.seal(this.dataKey(id), JSON.stringify(next), `${id}:fields`), id)
  }

  setDealt(id: string, cardIds: string[]): void {
    this.db.prepare('UPDATE participants SET dealt_json = ? WHERE id = ?').run(JSON.stringify(cardIds), id)
  }

  /** Times each card has been dealt, across everyone (for even exposure). */
  dealtCounts(): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const r of this.db.prepare('SELECT dealt_json FROM participants').all() as { dealt_json: string }[]) {
      for (const c of JSON.parse(r.dealt_json) as string[]) counts[c] = (counts[c] ?? 0) + 1
    }
    return counts
  }

  fields(id: string): CapturedFields {
    const r = this.db.prepare('SELECT fields_sealed FROM participants WHERE id = ?').get(id) as { fields_sealed: Buffer | null } | undefined
    if (!r) throw new NoSuchParticipant()
    return r.fields_sealed ? (JSON.parse(this.keys.open(this.dataKey(id), r.fields_sealed, `${id}:fields`)) as CapturedFields) : {}
  }

  intake(id: string): IntakeAnswers | null {
    const r = this.db.prepare('SELECT intake_sealed FROM participants WHERE id = ?').get(id) as { intake_sealed: Buffer | null } | undefined
    if (!r) throw new NoSuchParticipant()
    return r.intake_sealed ? (JSON.parse(this.keys.open(this.dataKey(id), r.intake_sealed, `${id}:intake`)) as IntakeAnswers) : null
  }

  setTier(id: string, tier: Tier, credit: boolean): void {
    if (credit && tier !== 'idgaf') throw new Error('credit is valid only with idgaf')
    this.db.prepare('UPDATE participants SET tier = ?, credit = ? WHERE id = ?').run(tier, credit ? 1 : 0, id)
  }

  setQueued(id: string, queued: boolean): void {
    this.db.prepare('UPDATE participants SET queued = ? WHERE id = ?').run(queued ? 1 : 0, id)
  }

  touch(id: string, now: number): void {
    this.db.prepare('UPDATE participants SET last_active_at = ? WHERE id = ?').run(now, id)
  }

  did(id: string): string {
    const r = this.db.prepare('SELECT did_sealed FROM participants WHERE id = ?').get(id) as { did_sealed: Buffer } | undefined
    if (!r) throw new NoSuchParticipant()
    return this.keys.open(this.dataKey(id), r.did_sealed, `${id}:did`)
  }

  convoId(id: string): string {
    const r = this.db.prepare('SELECT convo_id_sealed FROM participants WHERE id = ?').get(id) as { convo_id_sealed: Buffer } | undefined
    if (!r) throw new NoSuchParticipant()
    return this.keys.open(this.dataKey(id), r.convo_id_sealed, `${id}:convo_id`)
  }

  dataKey(id: string): Buffer {
    const r = this.db.prepare('SELECT wrapped_key FROM participants WHERE id = ?').get(id) as { wrapped_key: Buffer } | undefined
    if (!r) throw new NoSuchParticipant()
    return this.keys.unwrap(r.wrapped_key, id)
  }

  listByState(filter: { sections?: Section[]; queued?: boolean } = {}): Participant[] {
    const where: string[] = []
    const args: (string | number)[] = []
    if (filter.sections) {
      if (filter.sections.length === 0) return []
      where.push(`section IN (${filter.sections.map(() => '?').join(',')})`)
      args.push(...filter.sections)
    }
    if (filter.queued !== undefined) {
      where.push('queued = ?')
      args.push(filter.queued ? 1 : 0)
    }
    const sql = `SELECT ${COLS} FROM participants${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY created_at, id`
    return (this.db.prepare(sql).all(...args) as Row[]).map(toParticipant)
  }

  /**
   * Durable "discard me" marker (consent page's discard). Lives in meta under a `loop:*:<pid>` key, so
   * `discard` clears it with everything else; the Loop's tick finishes any discard a crash interrupted.
   */
  markDiscardPending(id: string): void {
    this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('loop:discard:' || ?, '1')").run(id)
  }

  clearDiscardPending(id: string): void {
    this.db.prepare("DELETE FROM meta WHERE key = 'loop:discard:' || ?").run(id)
  }

  pendingDiscards(): string[] {
    const rows = this.db.prepare("SELECT key FROM meta WHERE key LIKE 'loop:discard:%'").all() as { key: string }[]
    return rows.map((r) => r.key.slice('loop:discard:'.length))
  }

  /**
   * Delete the participant and everything dependent (ON DELETE CASCADE), then VACUUM and
   * checkpoint-truncate the WAL so no deleted page survives in the db or -wal file.
   * Must not be called inside a transaction (VACUUM cannot run in one).
   * Once the delete has committed, a busy checkpoint doesn't throw (the farewell and the leave must
   * still happen): it is retried like Transcript.redact's, then logged as `scrub_incomplete`; the next
   * discard, redact or SQLite's own checkpoint finishes the job. Returns whether the scrub completed.
   */
  discard(id: string): boolean {
    let flagged = false
    this.db.transaction(() => {
      const gone = this.db.prepare('DELETE FROM participants WHERE id = ? RETURNING tier').get(id) as { tier: Tier | null } | undefined
      // Someone who had chosen a tier may be in the last export: it is now out of date (Task 14).
      if (gone?.tier) {
        flagged = this.db.prepare("INSERT OR REPLACE INTO meta (key, value) SELECT 'reexport_needed', '1' WHERE EXISTS (SELECT 1 FROM meta WHERE key = 'exported_at')").run().changes > 0
      }
      // Engine and loop state (src/engine/state.ts, src/loop/inbound.ts) live in meta, which has no foreign key to cascade.
      this.db.prepare("DELETE FROM meta WHERE key LIKE 'engine:%:' || ? OR key LIKE 'loop:%:' || ?").run(id, id)
    })()
    if (flagged) log.event('reexport_flagged')
    let scrubbed = false
    try {
      this.db.exec('VACUUM')
      for (let attempt = 0; attempt < 3 && !scrubbed; attempt++) {
        if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt)
        const r = this.db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]
        scrubbed = !r[0]?.busy
      }
    } catch (e) {
      // VACUUM itself can fail (SQLITE_BUSY): the delete is committed, so this is a scrub problem only.
      log.error('scrub_incomplete', e, { pid: pidTag(id) })
      return false
    }
    if (!scrubbed) log.event('scrub_incomplete', { pid: pidTag(id) })
    return scrubbed
  }
}
