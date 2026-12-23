import type Database from 'better-sqlite3'
import { costUsd, type Budget } from '../budget.js'
import { log } from '../log.js'
import type { Derived, DerivedStore, PReading, Reading } from '../store/derived.js'
import { CARDS } from '../guide/deck.js'
import { pidTag, type Participants } from '../store/participants.js'
import type { Transcript, Turn } from '../store/transcript.js'
import type { Tier } from '../types.js'
import type { AnalysisModel } from './model.js'

export type { Derived }

/** R23: analysis may spend up to the study's $300 total, less CALL_RESERVE_USD. Interviews stop at $270. */
const TOTAL_CAP_USD = 300
/** Headroom so one in-flight call can't carry the ledger past the cap (a call is well under this). */
const CALL_RESERVE_USD = 2
const MAX_QUOTE = 280
const MIN_QUOTE = 20
const MAX_THEMES = 8
const MAX_PARAPHRASES = 6
const MAX_ATTEMPTS = 3
/** Rough chars-per-token for the spend estimate after a failed call. */
const CHARS_PER_TOKEN = 3
const INPUT_USD_PER_TOKEN = 4 / 1e6
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const graphemes = (s: string): number => [...segmenter.segment(s)].length
const MAX_QUOTES = 10
/** A reading field longer than this is dropped (the guide asks for one to three sentences). */
const MAX_READING = 1200
const MAX_CARD_REASONS = 12
const STRUCK = '[struck]'

export const QUOTE_TIERS: Tier[] = ['quotes', 'transcript', 'idgaf']
export const TRANSCRIPT_TIERS: Tier[] = ['transcript', 'idgaf']

export type SealedDeps = {
  db: Database.Database
  participants: Participants
  transcript: Transcript
  derived: DerivedStore
  model: AnalysisModel
  budget: Budget
  now: () => number
  /** Epoch ms of GRACE_ENDS: nothing runs before it, so analysis can't starve live interviews (R20). */
  graceEnds: number
  /** Total spend cap in USD; defaults to the study's $300. */
  totalUsd?: number
}

/** `numbers` tier: no model call. A minimal row still marks the participant as processed. */
export const EMPTY_DERIVED: Derived = { coded: false, themes: [], wonderYikes: 'unclear', consciousness: '', paraphrases: [], quoteCandidates: [] }

const strings = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null

/**
 * Format and leak checks on an anonymized transcript: no DIDs, handles, URLs or the participant's own
 * DID; each turn's first line starts `P:` or `I:`, and other lines (a turn's later paragraphs) may
 * follow one. ("what I did: …" is not a DID.)
 */
export function cleanTranscript(t: string, ownDid: string): boolean {
  if (/\bdid:(plc|web):|https?:\/\/|www\.|@[\w-]+\.[\w-]+/i.test(t)) return false
  if (ownDid && t.includes(ownDid)) return false
  const first = t.split('\n').find((l) => l.trim() !== '')
  return first !== undefined && /^[PI]:/.test(first)
}

/** One reading string: '' if absent, struck or over length. Null if not a string at all (malformed output). */
function readingText(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t.includes(STRUCK) || graphemes(t) > MAX_READING || /^not discussed\.?$/i.test(t) ? '' : t
}

function readingObject<K extends string>(v: unknown, keys: readonly K[]): Record<K, string> | null {
  if (typeof v !== 'object' || v === null) return null
  const out = {} as Record<K, string>
  for (const k of keys) {
    const t = readingText((v as Record<string, unknown>)[k])
    if (t === null) return null
    out[k] = t
  }
  return out
}

const P_KEYS = ['meaning', 'reasoning', 'wouldMoveIt', 'feeling'] as const
const CARD_IDS = new Set(CARDS.map((c) => c.id))

/** The reading, checked field by field; null if its shape is wrong, so the participant is retried. */
export function shapeReading(raw: unknown): Reading | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  const doom = readingObject(o.doom, P_KEYS) as PReading | null
  const foom = readingObject(o.foom, P_KEYS) as PReading | null
  const zoo = readingObject(o.zoo, P_KEYS) as PReading | null
  const stimulus = readingObject(o.stimulus, ['firstFeeling', 'sinceThen', 'stillMath'] as const)
  const flat = readingObject(o, ['wrongAboutWhy', 'goodOutcome', 'ownEdgyTake', 'shouldHaveAsked', 'beingInterviewed', 'forParticipant'] as const)
  if (!doom || !foom || !zoo || !stimulus || !flat || !Array.isArray(o.cardReasons)) return null
  const cardReasons: Reading['cardReasons'] = []
  const seen = new Set<string>()
  for (const c of o.cardReasons as unknown[]) {
    const r = readingObject(c, ['cardId', 'reason'] as const)
    if (!r || !CARD_IDS.has(r.cardId) || seen.has(r.cardId) || r.reason === '') continue
    seen.add(r.cardId)
    cardReasons.push(r)
    if (cardReasons.length >= MAX_CARD_REASONS) break
  }
  return { doom, foom, zoo, stimulus, cardReasons, ...flat }
}

/** Spend after a thrown call: unknown whether the request was sent, so assume it was and bill the input only. */
const estimateFailedSpend = (turns: Turn[]): number =>
  (turns.reduce((n, t) => n + t.text.length, 0) / CHARS_PER_TOKEN) * INPUT_USD_PER_TOKEN

/**
 * Validates model output in code (the schema can't carry limits) and cuts it to the tier. Returns null
 * if the required shape is missing, so the participant is retried rather than stored half-coded. An
 * anonymized transcript that fails the leak or format checks is dropped: the rest is still stored.
 */
export function shapeDerived(raw: unknown, tier: Tier, turns: Turn[], ownDid = ''): Derived | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  const themes = strings(o.themes)
  const paraphrases = strings(o.paraphrases)
  if (!themes || !paraphrases || typeof o.consciousness !== 'string') return null
  if (o.wonderYikes !== 'wonder' && o.wonderYikes !== 'yikes' && o.wonderYikes !== 'mixed' && o.wonderYikes !== 'neither' && o.wonderYikes !== 'unclear') return null
  const reading = shapeReading(o.reading)
  if (!reading) return null
  const out: Derived = {
    coded: true,
    themes: themes.filter((s) => !s.includes(STRUCK)).slice(0, MAX_THEMES),
    wonderYikes: o.wonderYikes,
    consciousness: o.consciousness.includes(STRUCK) ? '' : o.consciousness,
    paraphrases: paraphrases.filter((s) => !s.includes(STRUCK)).slice(0, MAX_PARAPHRASES),
    reading,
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
      if (text === undefined || graphemes(q.quote) < MIN_QUOTE || graphemes(q.quote) > MAX_QUOTE || q.quote.includes(STRUCK) || !text.includes(q.quote)) continue
      const key = `${q.turnId}:${q.quote}`
      if (seen.has(key)) continue
      seen.add(key)
      out.quoteCandidates.push({ turnId: q.turnId, quote: q.quote })
    }
  }
  if (TRANSCRIPT_TIERS.includes(tier)) {
    if (typeof o.anonymizedTranscript !== 'string' || o.anonymizedTranscript.trim() === '') return null
    if (cleanTranscript(o.anonymizedTranscript, ownDid)) out.anonymizedTranscript = o.anonymizedTranscript
  }
  return out
}

export const analysisAttemptsKey = (pid: string): string => `loop:analysis_attempts:${pid}`

/**
 * Codes every finished participant with a tier and no derived row yet. Idempotent. Logs counts only.
 * Does nothing before graceEnds, and stops at the total-cap reserve or when the daily cap is reached.
 * Each participant gets at most 3 attempts (meta `loop:analysis_attempts:<pid>`, cleaned up by discard).
 */
export async function runSealedAnalysis(deps: SealedDeps): Promise<{ processed: number; capped: boolean }> {
  if (deps.now() < deps.graceEnds) {
    log.event('analysis_skipped_grace')
    return { processed: 0, capped: false }
  }
  const cap = deps.totalUsd ?? TOTAL_CAP_USD
  const todo = deps.participants.listByState({ sections: ['done'] }).filter((p) => p.tier !== null && p.tier !== 'discard' && !deps.derived.has(p.id))
  const getAttempts = deps.db.prepare('SELECT value FROM meta WHERE key = ?')
  const bump = deps.db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1",
  )
  let processed = 0
  let skipped = 0
  let failed = 0
  let exhausted = 0
  let capped = false

  for (const p of todo) {
    const tier = p.tier as Tier
    try {
      if (tier === 'numbers') {
        if (deps.derived.put(p.id, EMPTY_DERIVED)) processed++
        continue
      }
      const attempts = Number((getAttempts.get(analysisAttemptsKey(p.id)) as { value: string } | undefined)?.value ?? 0)
      if (attempts >= MAX_ATTEMPTS) {
        exhausted++
        continue
      }
      const st = deps.budget.status(deps.now())
      if (st.totalUsd + CALL_RESERVE_USD >= cap || !st.dailyOpen) {
        capped = true
        break
      }
      bump.run(analysisAttemptsKey(p.id))
      // System turns never reach the model (R3). Intake is not in the transcript and is never sent.
      const turns = deps.transcript.all(p.id).filter((t) => t.role !== 'system')
      let res
      try {
        res = await deps.model.code(turns, tier)
      } catch (err) {
        deps.budget.record(p.id, estimateFailedSpend(turns), deps.now())
        throw err
      }
      if (res.usage) deps.budget.record(p.id, costUsd(res.usage), deps.now())
      const d = res.status === 'ok' ? shapeDerived(res.derived, tier, turns, deps.participants.did(p.id)) : null
      if (!d) {
        skipped++
        log.event('analysis_skipped', { pid: pidTag(p.id), tier })
        continue
      }
      // The tier may have changed (or the participant left) during the call: a stale result is dropped.
      const now = deps.participants.get(p.id)
      if (now.section !== 'done' || now.tier !== tier) {
        skipped++
        log.event('analysis_skipped', { pid: pidTag(p.id), tier })
        continue
      }
      if (TRANSCRIPT_TIERS.includes(tier) && d.anonymizedTranscript === undefined) {
        log.event('analysis_transcript_dropped', { pid: pidTag(p.id), tier })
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
  log.event('analysis_run', { processed, skipped, failed, exhausted, remaining: todo.length - processed, capped })
  return { processed, capped }
}
