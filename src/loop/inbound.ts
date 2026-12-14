import type Database from 'better-sqlite3'
import type { Keyring } from '../crypto.js'
import { COPY } from '../guide/copy.js'
import { log } from '../log.js'
import type { Outbox } from '../store/outbox.js'
import { pidTag, type Participants } from '../store/participants.js'

/** How long a tick holds a participant's inbound while it computes the turn (R2). A crash leaves it to expire. */
export const LEASE_MS = 2 * 60 * 1000
/** The loop guard trips only when the four repeating messages all arrive within this span: bots, not people. */
export const LOOP_GUARD_WINDOW_MS = 2 * 60 * 1000

type Guard = { h: string[]; t: number[]; paused: boolean }
const guardKey = (pid: string) => `loop:guard:${pid}`

/**
 * The `inbound` table: messages persisted (sealed with the participant's key) before any processing,
 * deduplicated on message_id, and taken per participant under a DB lease.
 *
 * Loop guard: when a message and the one before it repeat the two before them (A B A B, or A A A A),
 * all four within LOOP_GUARD_WINDOW_MS, the participant is paused, the repeat dropped and COPY.loopPaused
 * queued once; while paused, repeats of the last two are dropped, and any different message ends the pause. The guard runs once per message, at insertion, in the
 * same transaction, so it's idempotent. It compares keyed hashes only (never plaintext) and lives in
 * meta under `loop:guard:<pid>`, which Participants.discard deletes.
 */
export class InboundQueue {
  constructor(
    private readonly db: Database.Database,
    private readonly participants: Participants,
    private readonly keys: Keyring,
    private readonly outbox: Outbox,
  ) {}

  /**
   * Persist a participant's message once. 'dropped' (loop guard) rows are stored processed and empty.
   * `sentAt` (when the participant sent it) times the loop guard; it defaults to `now`.
   */
  persist(pid: string, messageId: string, text: string, now: number, sentAt: number = now): 'stored' | 'duplicate' | 'dropped' {
    return this.db.transaction((): 'stored' | 'duplicate' | 'dropped' => {
      if (this.exists(messageId)) return 'duplicate'
      if (this.guard(pid, text, now, sentAt)) {
        this.insertEmpty(pid, messageId, now)
        return 'dropped'
      }
      const sealed = this.keys.seal(this.participants.dataKey(pid), text, `${pid}:inbound:${messageId}`)
      this.db.prepare('INSERT INTO inbound (participant_id, message_id, sealed, received_at) VALUES (?, ?, ?, ?)').run(pid, messageId, sealed, now)
      return 'stored'
    })()
  }

  /** Record a message as already handled, keeping no content (the arrival message the welcome answers). */
  consume(pid: string, messageId: string, now: number): void {
    if (!this.exists(messageId)) this.insertEmpty(pid, messageId, now)
  }

  /** Participants with unprocessed inbound and no live lease, oldest message first. */
  ready(now: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT participant_id AS pid FROM inbound WHERE processed_at IS NULL
         GROUP BY participant_id HAVING MAX(COALESCE(lease_until, 0)) <= ? ORDER BY MIN(id)`,
      )
      .all(now) as { pid: string }[]
    return rows.map((r) => r.pid)
  }

  /** Lease all of the participant's unprocessed inbound and return it in order; null if none or leased. */
  take(pid: string, now: number): { id: number; text: string }[] | null {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare('SELECT id, message_id, sealed, lease_until FROM inbound WHERE participant_id = ? AND processed_at IS NULL ORDER BY id')
        .all(pid) as { id: number; message_id: string; sealed: Buffer; lease_until: number | null }[]
      if (rows.length === 0 || rows.some((r) => r.lease_until !== null && r.lease_until > now)) return null
      this.db.prepare('UPDATE inbound SET lease_until = ? WHERE participant_id = ? AND processed_at IS NULL').run(now + LEASE_MS, pid)
      const dek = this.participants.dataKey(pid)
      return rows.map((r) => ({ id: r.id, text: this.keys.open(dek, r.sealed, `${pid}:inbound:${r.message_id}`) }))
    })()
  }

  release(pid: string): void {
    this.db.prepare('UPDATE inbound SET lease_until = NULL WHERE participant_id = ?').run(pid)
  }

  /** Participant turns processed since `since` (the rate limit counts turns: a batch is one). */
  turnsSince(pid: string, since: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE participant_id = ? AND role = 'participant' AND at > ?").get(pid, since) as { n: number }).n
  }

  private exists(messageId: string): boolean {
    return this.db.prepare('SELECT 1 FROM inbound WHERE message_id = ?').get(messageId) !== undefined
  }

  private insertEmpty(pid: string, messageId: string, now: number): void {
    this.db
      .prepare('INSERT INTO inbound (participant_id, message_id, sealed, received_at, processed_at) VALUES (?, ?, zeroblob(0), ?, ?)')
      .run(pid, messageId, now, now)
  }

  /** Forget the guard's hashes (a confirmed strike: nothing derived from struck words survives, R16). */
  resetGuard(pid: string): void {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(guardKey(pid))
  }

  /** Whether the participant has unprocessed inbound. */
  pending(pid: string): boolean {
    return this.db.prepare('SELECT 1 FROM inbound WHERE participant_id = ? AND processed_at IS NULL').get(pid) !== undefined
  }

  /** Update the guard with this message; true if it should be dropped. */
  private guard(pid: string, text: string, now: number, sentAt: number): boolean {
    const raw = (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(guardKey(pid)) as { value: string } | undefined)?.value
    const g: Guard = raw ? (JSON.parse(raw) as Guard) : { h: [], t: [], paused: false }
    const h = this.keys.lookupHash(`loop-guard\n${pid}\n${text}`).slice(0, 32)
    let drop = false
    if (g.paused) {
      if (g.h.slice(-2).includes(h)) drop = true
      else g.paused = false
    }
    g.h = [...g.h, h].slice(-4)
    g.t = [...g.t, sentAt].slice(-4)
    if (!drop && g.h.length === 4 && g.h[0] === g.h[2] && g.h[1] === g.h[3] && Math.abs(sentAt - g.t[0]!) <= LOOP_GUARD_WINDOW_MS) {
      g.paused = true
      drop = true
      this.outbox.enqueue(pid, { text: COPY.loopPaused }, now)
      log.event('loop_guard_paused', { pid: pidTag(pid) })
    }
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(guardKey(pid), JSON.stringify(g))
    return drop
  }
}
