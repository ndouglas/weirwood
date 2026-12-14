// Prometheus text exposition. All counters (turns, starts, consents, discards) are in memory and reset
// on restart, as Prometheus expects; discarding deletes rows, so the DB can't give monotonic counts.
// Gauges are read from the database at scrape time. The only label is the
// tier. Nothing here can carry a participant id, handle or text.
//
// Wiring: Loop and its arrivals take an optional `metrics` sink and call turn(), started() and
// discarded(); main (Task 15) passes the same Metrics instance to the Loop and to buildApp.

import type Database from 'better-sqlite3'
import type { Budget } from './budget.js'
import { Slots, MAX_ACTIVE } from './loop/slots.js'
import type { Tier } from './types.js'

export const TIERS: Tier[] = ['discard', 'numbers', 'paraphrase', 'quotes', 'transcript', 'idgaf']

export type MetricsSink = { turn(): void; started(): void; discarded(): void; tickSucceeded?(now: number): void }

export class Metrics implements MetricsSink {
  constructor(
    private readonly db: Database.Database,
    private readonly budget: Budget,
    private readonly paused: () => boolean = () => false,
    private readonly maxActive: () => number = () => MAX_ACTIVE,
  ) {}

  private readonly consents = new Map<Tier, number>()
  private turns = 0
  private starts = 0
  private discards = 0
  /** Epoch ms of the last tick whose poll succeeded and that ran to the end (0: none yet). */
  private lastTick = 0

  turn(): void {
    this.turns++
  }
  started(): void {
    this.starts++
  }
  discarded(): void {
    this.discards++
  }
  tickSucceeded(now: number): void {
    this.lastTick = now
  }

  /** A consent click was recorded (including "discard"). Monotonic: later stops and changes don't lower it. */
  consented(tier: Tier): void {
    this.consents.set(tier, (this.consents.get(tier) ?? 0) + 1)
  }

  render(now: number): string {
    const slots = new Slots(this.db)
    const spend = this.budget.status(now)
    const lines = [
      `turns_total ${this.turns}`,
      `participants_started_total ${this.starts}`,
      ...TIERS.map((t) => `participants_consented_total{tier="${t}"} ${this.consents.get(t) ?? 0}`),
      `discards_total ${this.discards}`,
      `active_interviews ${slots.active(now)}`,
      `queued_interviews ${slots.queued().length}`,
      // 1 while new interviews are paused by hand (the PAUSE_NEW file next to the database).
      `intake_paused ${this.paused() ? 1 : 0}`,
      // Interviews allowed at once (the MAX_ACTIVE file next to the database, else 20).
      `max_active ${this.maxActive()}`,
      `spend_usd_total ${spend.totalUsd.toFixed(4)}`,
      `spend_usd_today ${spend.todayUsd.toFixed(4)}`,
      // 0 until the first good tick after a (re)start; the alert waits out a startup.
      `last_tick_success_timestamp_seconds ${Math.floor(this.lastTick / 1000)}`,
      // 1 once a consent change, a discard or a cleared derived row has made the last export stale.
      `reexport_needed ${this.db.prepare("SELECT 1 FROM meta WHERE key = 'reexport_needed'").get() ? 1 : 0}`,
    ]
    return lines.join('\n') + '\n'
  }
}
