import type Database from 'better-sqlite3'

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
}

export const ALERT_THRESHOLDS = [0.5, 0.75, 0.9]
const EPS = 1e-9

export class Budget {
  private readonly cfg: Required<BudgetConfig>
  private readonly fmt: Intl.DateTimeFormat

  constructor(
    private readonly db: Database.Database,
    config: BudgetConfig,
  ) {
    this.cfg = { totalUsd: 300, dailyUsd: 100, closeAt: 0.85, humanCeiling: 10, agentCeiling: 4, wrapUpAt: 0.6, ...config }
    this.fmt = new Intl.DateTimeFormat('en-CA', { timeZone: this.cfg.timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
  }

  /** The budget's local day (YYYY-MM-DD) for `now`. */
  day(now: number): string {
    return this.fmt.format(new Date(now))
  }

  /** Adds to the participant and the local-day ledger atomically (nests inside an outer transaction). */
  record(pid: string, usd: number, now: number): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE participants SET spent_usd = spent_usd + ? WHERE id = ?').run(usd, pid)
      this.db
        .prepare('INSERT INTO ledger (day, usd) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET usd = usd + excluded.usd')
        .run(this.day(now), usd)
    })()
  }

  status(now: number): { totalUsd: number; todayUsd: number; acceptingNew: boolean; dailyOpen: boolean } {
    const total = (this.db.prepare('SELECT COALESCE(SUM(usd), 0) AS s FROM ledger').get() as { s: number }).s
    const today =
      (this.db.prepare('SELECT usd FROM ledger WHERE day = ?').get(this.day(now)) as { usd: number } | undefined)?.usd ?? 0
    return {
      totalUsd: total,
      todayUsd: today,
      acceptingNew: total + EPS < this.cfg.totalUsd * this.cfg.closeAt,
      dailyOpen: today + EPS < this.cfg.dailyUsd,
    }
  }

  participant(pid: string, isAgent: boolean): { spent: number; ceiling: number; shouldWrapUp: boolean; atCeiling: boolean } {
    const spent =
      (this.db.prepare('SELECT spent_usd FROM participants WHERE id = ?').get(pid) as { spent_usd: number } | undefined)
        ?.spent_usd ?? 0
    const ceiling = isAgent ? this.cfg.agentCeiling : this.cfg.humanCeiling
    return {
      spent,
      ceiling,
      shouldWrapUp: spent + EPS >= ceiling * this.cfg.wrapUpAt,
      atCeiling: spent + EPS >= ceiling,
    }
  }

  /** `before` and `after` are total USD spent; returns the alert fractions crossed, ascending. */
  crossedAlertThresholds(before: number, after: number): number[] {
    return ALERT_THRESHOLDS.filter((t) => before + EPS < this.cfg.totalUsd * t && after + EPS >= this.cfg.totalUsd * t)
  }
}
