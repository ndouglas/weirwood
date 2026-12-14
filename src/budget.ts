import type Database from 'better-sqlite3'
import { log } from './log.js'

/** Prices in USD per million tokens (Opus 5.5). */
const PRICE = { input: 4, output: 20, cacheRead: 0.2, write5m: 5, write1h: 8 }

export type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation?: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number }
}

export function costUsd(u: Usage): number {
  const bare = (u as { cache_creation_input_tokens?: number }).cache_creation_input_tokens
  // Without the TTL breakdown, price all writes at the 1h rate (conservative).
  const w5 = u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens ?? 0) : 0
  const w1 = u.cache_creation ? (u.cache_creation.ephemeral_1h_input_tokens ?? 0) : (bare ?? 0)
  return (
    ((u.input_tokens ?? 0) * PRICE.input +
      (u.output_tokens ?? 0) * PRICE.output +
      (u.cache_read_input_tokens ?? 0) * PRICE.cacheRead +
      w5 * PRICE.write5m +
      w1 * PRICE.write1h) /
    1e6
  )
}

export type BudgetConfig = {
  timezone: string
  totalUsd?: number
  dailyUsd?: number
  closeAt?: number
  humanCeiling?: number
  agentCeiling?: number
  wrapUpAt?: number
  /** Defaults to INTERVIEW_HARD_STOP_USD. */
  interviewHardStop?: number
}

/** R23: once total spend reaches this, interviews make no more model calls; the rest of the $300 is analysis's. */
export const INTERVIEW_HARD_STOP_USD = 270
/** Recorded instead of an amount that isn't a finite, non-negative number (never trust a bad cost to be zero). */
export const BAD_USD_FALLBACK = 0.5
const EPS = 1e-9
const HOUR_MS = 60 * 60 * 1000

export class Budget {
  private readonly cfg: Required<BudgetConfig>
  private readonly fmt: Intl.DateTimeFormat

  constructor(
    private readonly db: Database.Database,
    config: BudgetConfig,
  ) {
    // An explicit `undefined` must not override a default.
    const given = Object.fromEntries(Object.entries(config).filter(([, v]) => v !== undefined)) as BudgetConfig
    this.cfg = {
      totalUsd: 300,
      dailyUsd: 100,
      closeAt: 0.85,
      humanCeiling: 10,
      agentCeiling: 4,
      wrapUpAt: 0.6,
      interviewHardStop: INTERVIEW_HARD_STOP_USD,
      ...given,
    }
    this.fmt = new Intl.DateTimeFormat('en-CA', { timeZone: this.cfg.timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
  }

  /** The budget's local day (YYYY-MM-DD) for `now`. */
  day(now: number): string {
    return this.fmt.format(new Date(now))
  }

  /** The first instant of the next local day after `now` (the daily cap reopens then). */
  nextDay(now: number): number {
    const today = this.day(now)
    let hi = now + HOUR_MS
    while (this.day(hi) === today) hi += HOUR_MS
    let lo = hi - HOUR_MS
    if (lo < now) lo = now
    // day(lo) is today, day(hi) is not: find the first ms of the new day.
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2)
      if (this.day(mid) === today) lo = mid
      else hi = mid
    }
    return hi
  }

  /**
   * Adds to the participant and the local-day ledger atomically (nests inside an outer transaction).
   * An amount that isn't finite and non-negative is recorded as BAD_USD_FALLBACK instead.
   */
  record(pid: string, usd: number, now: number): void {
    if (!Number.isFinite(usd) || usd < 0) {
      log.event('budget_bad_usd')
      usd = BAD_USD_FALLBACK
    }
    this.db.transaction(() => {
      this.db.prepare('UPDATE participants SET spent_usd = spent_usd + ? WHERE id = ?').run(usd, pid)
      this.db
        .prepare('INSERT INTO ledger (day, usd) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET usd = usd + excluded.usd')
        .run(this.day(now), usd)
    })()
  }

  /**
   * `acceptingNew`: new interviews may start. `interviewsOpen`: interviews may still make model calls
   * (R23, below INTERVIEW_HARD_STOP_USD). `dailyOpen`: under today's cap.
   */
  status(now: number): { totalUsd: number; todayUsd: number; acceptingNew: boolean; interviewsOpen: boolean; dailyOpen: boolean } {
    const total = (this.db.prepare('SELECT COALESCE(SUM(usd), 0) AS s FROM ledger').get() as { s: number }).s
    const today =
      (this.db.prepare('SELECT usd FROM ledger WHERE day = ?').get(this.day(now)) as { usd: number } | undefined)?.usd ?? 0
    return {
      totalUsd: total,
      todayUsd: today,
      acceptingNew: total + EPS < this.cfg.totalUsd * this.cfg.closeAt,
      interviewsOpen: total + EPS < this.cfg.interviewHardStop,
      dailyOpen: today + EPS < this.cfg.dailyUsd,
    }
  }

  /** Throws if there is no such participant. */
  participant(pid: string, isAgent: boolean): { spent: number; ceiling: number; shouldWrapUp: boolean; atCeiling: boolean } {
    const row = this.db.prepare('SELECT spent_usd FROM participants WHERE id = ?').get(pid) as { spent_usd: number } | undefined
    if (!row) throw new Error('no such participant')
    const spent = row.spent_usd
    const ceiling = isAgent ? this.cfg.agentCeiling : this.cfg.humanCeiling
    return {
      spent,
      ceiling,
      shouldWrapUp: spent + EPS >= ceiling * this.cfg.wrapUpAt,
      atCeiling: spent + EPS >= ceiling,
    }
  }
}
