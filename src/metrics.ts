// Prometheus text exposition. Counters that cannot be derived from the database (turns, starts,
// discards: discarding deletes the rows) are in memory and reset on restart, as Prometheus expects.
// Consent counts and every gauge are read from the database at scrape time. The only label is the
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

  render(db: Database.Database, budget: Budget, now: number): string {
    const slots = new Slots(db)
    const spend = budget.status(now)
    const byTier = new Map(
      (db.prepare('SELECT tier, COUNT(*) AS n FROM participants WHERE tier IS NOT NULL GROUP BY tier').all() as { tier: Tier; n: number }[]).map((r) => [r.tier, r.n]),
    )
    const lines = [
      `turns_total ${this.turns}`,
      `participants_started_total ${this.starts}`,
      ...TIERS.map((t) => `participants_consented_total{tier="${t}"} ${byTier.get(t) ?? 0}`),
      `discards_total ${this.discards}`,
      `active_interviews ${slots.active(now)}`,
      `queued_interviews ${slots.queued().length}`,
      `spend_usd_total ${spend.totalUsd.toFixed(4)}`,
      `spend_usd_today ${spend.todayUsd.toFixed(4)}`,
    ]
    return lines.join('\n') + '\n'
  }
}
