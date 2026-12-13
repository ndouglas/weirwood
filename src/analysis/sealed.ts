import { costUsd, type Budget } from '../budget.js'
import { log } from '../log.js'
import type { Derived, DerivedStore } from '../store/derived.js'
import { pidTag, type Participants } from '../store/participants.js'
import type { Transcript, Turn } from '../store/transcript.js'
import type { Tier } from '../types.js'
import type { AnalysisModel } from './model.js'

export type { Derived }

const TOTAL_CAP_USD = 300
/** Headroom so one in-flight call can't carry the ledger past the cap (a call is well under this). */
const CALL_RESERVE_USD = 2
const MAX_QUOTE = 280
const MAX_QUOTES = 5
const STRUCK = '[struck]'

const QUOTE_TIERS: Tier[] = ['quotes', 'transcript', 'idgaf']
const TRANSCRIPT_TIERS: Tier[] = ['transcript', 'idgaf']

export type SealedDeps = {
  participants: Participants
  transcript: Transcript
  derived: DerivedStore
  model: AnalysisModel
  budget: Budget
  now: () => number
  /** Total spend cap in USD; defaults to the study's $300. */
  totalUsd?: number
}

/** `numbers` tier: no model call. A minimal row still marks the participant as processed. */
export const EMPTY_DERIVED: Derived = { themes: [], wonderYikes: 'neither', consciousness: '', paraphrases: [], quoteCandidates: [] }

const strings = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null

/**
 * Validates model output in code (the schema can't carry limits) and cuts it to the tier. Returns null
 * if the required shape is missing, so the participant is retried rather than stored half-coded.
 */
export function shapeDerived(raw: unknown, tier: Tier, turns: Turn[]): Derived | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  const themes = strings(o.themes)
  const paraphrases = strings(o.paraphrases)
  if (!themes || !paraphrases || typeof o.consciousness !== 'string') return null
  if (o.wonderYikes !== 'wonder' && o.wonderYikes !== 'yikes' && o.wonderYikes !== 'mixed' && o.wonderYikes !== 'neither') return null
  const out: Derived = {
    themes: themes.filter((s) => !s.includes(STRUCK)),
    wonderYikes: o.wonderYikes,
    consciousness: o.consciousness.includes(STRUCK) ? '' : o.consciousness,
    paraphrases: paraphrases.filter((s) => !s.includes(STRUCK)),
    quoteCandidates: [],
  }
  if (QUOTE_TIERS.includes(tier)) {
    const byId = new Map(turns.filter((t) => t.role === 'participant').map((t) => [t.id, t.text]))
    const seen = new Set<string>()
    for (const c of Array.isArray(o.quoteCandidates) ? (o.quoteCandidates as unknown[]) : []) {
      if (out.quoteCandidates.length >= MAX_QUOTES) break
      const q = c as { turnId?: unknown; quote?: unknown }
      if (!q || typeof q.turnId !== 'number' || typeof q.quote !== 'string') continue
      const text = byId.get(q.turnId)
      if (text === undefined || q.quote === '' || q.quote.length > MAX_QUOTE || q.quote.includes(STRUCK) || !text.includes(q.quote)) continue
      const key = `${q.turnId}:${q.quote}`
      if (seen.has(key)) continue
      seen.add(key)
      out.quoteCandidates.push({ turnId: q.turnId, quote: q.quote })
    }
  }
  if (TRANSCRIPT_TIERS.includes(tier)) {
    if (typeof o.anonymizedTranscript !== 'string' || o.anonymizedTranscript.trim() === '') return null
    out.anonymizedTranscript = o.anonymizedTranscript
  }
  return out
}

/** Codes every finished participant with a tier and no derived row yet. Idempotent. Logs counts only. */
export async function runSealedAnalysis(deps: SealedDeps): Promise<{ processed: number }> {
  const cap = deps.totalUsd ?? TOTAL_CAP_USD
  const todo = deps.participants.listByState({ sections: ['done'] }).filter((p) => p.tier !== null && p.tier !== 'discard' && !deps.derived.has(p.id))
  let processed = 0
  let skipped = 0
  let failed = 0
  let capped = false

  for (const p of todo) {
    const tier = p.tier as Tier
    try {
      if (tier === 'numbers') {
        if (deps.derived.put(p.id, EMPTY_DERIVED)) processed++
        continue
      }
      if (deps.budget.status(deps.now()).totalUsd + CALL_RESERVE_USD >= cap) {
        capped = true
        break
      }
      // System turns never reach the model (R3). Intake is not in the transcript and is never sent.
      const turns = deps.transcript.all(p.id).filter((t) => t.role !== 'system')
      const res = await deps.model.code(turns, tier)
      if (res.usage) deps.budget.record(p.id, costUsd(res.usage), deps.now())
      if (res.status !== 'ok') {
        skipped++
        log.event('analysis_skipped', { pid: pidTag(p.id), tier })
        continue
      }
      const d = shapeDerived(res.derived, tier, turns)
      if (!d) {
        skipped++
        log.event('analysis_skipped', { pid: pidTag(p.id), tier })
        continue
      }
      // The tier may have changed (or the participant left) during the call: a stale result is dropped.
      const now = deps.participants.get(p.id)
      if (now.section !== 'done' || now.tier !== tier) {
        skipped++
        continue
      }
      if (deps.derived.put(p.id, d)) {
        processed++
        log.event('analysis_done', {
          pid: pidTag(p.id),
          tier,
          themes: d.themes.length,
          paraphrases: d.paraphrases.length,
          quotes: d.quoteCandidates.length,
          transcript: d.anonymizedTranscript !== undefined,
        })
      }
    } catch (err) {
      failed++
      log.error('analysis_failed', err, { pid: pidTag(p.id), tier })
    }
  }
  log.event('analysis_run', { processed, skipped, failed, remaining: todo.length - processed, capped })
  return { processed }
}
