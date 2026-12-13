import type Database from 'better-sqlite3'
import type { Keyring } from '../crypto.js'
import type { Participants } from '../store/participants.js'

export type Span = { turnId: number; quote: string }

const key = (kind: 'stop' | 'strike' | 'backtomorrow', pid: string) => `engine:${kind}:${pid}`

/**
 * Small per-participant engine state kept in `meta`: when "stop" was first sent, the strike spans
 * awaiting "yes" (sealed with the participant's key, never plaintext), and the local day the
 * backTomorrow note was last queued. Meta rows don't cascade: `clear` removes them on discard.
 */
export class EngineState {
  constructor(
    private readonly db: Database.Database,
    private readonly participants: Participants,
    private readonly keys: Keyring,
  ) {}

  private get(k: string): string | null {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(k) as { value: string } | undefined)?.value ?? null
  }

  private set(k: string, v: string | null): void {
    if (v === null) this.db.prepare('DELETE FROM meta WHERE key = ?').run(k)
    else this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v)
  }

  stopAt(pid: string): number | null {
    const v = this.get(key('stop', pid))
    return v === null ? null : Number(v)
  }

  setStopAt(pid: string, at: number | null): void {
    this.set(key('stop', pid), at === null ? null : String(at))
  }

  strike(pid: string): Span[] | null {
    const v = this.get(key('strike', pid))
    if (v === null) return null
    return JSON.parse(this.keys.open(this.participants.dataKey(pid), Buffer.from(v, 'base64'), `${pid}:strike`)) as Span[]
  }

  setStrike(pid: string, spans: Span[] | null): void {
    const v = spans === null ? null : this.keys.seal(this.participants.dataKey(pid), JSON.stringify(spans), `${pid}:strike`).toString('base64')
    this.set(key('strike', pid), v)
  }

  backTomorrowDay(pid: string): string | null {
    return this.get(key('backtomorrow', pid))
  }

  setBackTomorrowDay(pid: string, day: string): void {
    this.set(key('backtomorrow', pid), day)
  }

  clear(pid: string): void {
    for (const k of ['stop', 'strike', 'backtomorrow'] as const) this.set(key(k, pid), null)
  }
}
