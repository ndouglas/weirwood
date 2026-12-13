// Prometheus text exposition. All counters (turns, starts, consents, discards) are in memory and reset
// on restart, as Prometheus expects; discarding deletes rows, so the DB can't give monotonic counts.
// Gauges are read from the database at scrape time. The only label is the
// tier. Nothing here can carry a participant id, handle or text.
//
// Wiring: Loop and its arrivals take an optional `metrics` sink and call turn(), started() and
// discarded(); main (Task 15) passes the same Metrics instance to the Loop and to buildApp.

import type Database from 'better-sqlite3'
import type { Budget } from './budget.js'
import { Slots } from './loop/slots.js'
import type { Tier } from './types.js'

export const TIERS: Tier[] = ['discard', 'numbers', 'paraphrase', 'quotes', 'transcript', 'idgaf']

export type MetricsSink = { turn(): void; started(): void; discarded(): void }

export class Metrics implements MetricsSink {
  constructor(
    private readonly db: Database.Database,
    private readonly budget: Budget,
  ) {}

  private readonly consents = new Map<Tier, number>()
  private turns = 0
  private starts = 0
  private discards = 0

  turn(): void {
    this.turns++
  }
  started(): void {
    this.starts++
  }
  discarded(): void {
    this.discards++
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
      `spend_usd_total ${spend.totalUsd.toFixed(4)}`,
      `spend_usd_today ${spend.todayUsd.toFixed(4)}`,
    ]
    return lines.join('\n') + '\n'
  }
}
