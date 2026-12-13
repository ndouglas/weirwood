// The approval round (spec §9, tier 4 quotes and tier 5/6 transcripts). After the sealed analysis,
// each participant who allowed quotes or a transcript is DMed a one-time link to a page showing their
// own candidates and anonymized transcript. What they tick is stored inside their sealed derived row
// (`approved`); the export ships raw words only from there. No model calls. Logs counts only.

import type Database from 'better-sqlite3'
import { COPY } from '../guide/copy.js'
import { log } from '../log.js'
import type { Loop } from '../loop.js'
import type { Derived, DerivedStore } from '../store/derived.js'
import { pidTag, type Participants } from '../store/participants.js'
import type { Tier } from '../types.js'
import { QUOTE_TIERS, TRANSCRIPT_TIERS } from './sealed.js'

/** Set when the request is queued; cleared by the approval and by a tier change. `loop:*:<pid>`, so discard removes it. */
export const approvalSentKey = (pid: string): string => `loop:approval_sent:${pid}`
export const EXPORTED_AT_KEY = 'exported_at'
export const REEXPORT_KEY = 'reexport_needed'

const STRUCK = '[struck]'
const MIN_CUT = 3
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const graphemes = (s: string): number => [...segmenter.segment(s)].length

export type ApprovalItems = { quotes: string[]; transcript: string | null }

/** What this participant is asked to approve, or null if nothing (wrong tier, not coded, already approved, or nothing to show). */
export function approvalItems(tier: Tier | null, d: Derived | null): ApprovalItems | null {
  if (!tier || !d || !d.coded || d.approved) return null
  const quotes = QUOTE_TIERS.includes(tier) ? d.quoteCandidates.map((q) => q.quote) : []
  const transcript = TRANSCRIPT_TIERS.includes(tier) && d.anonymizedTranscript ? d.anonymizedTranscript : null
  return quotes.length > 0 || transcript !== null ? { quotes, transcript } : null
}

/** The "anything else to cut" field: each non-empty line is a phrase; phrases under 3 graphemes are ignored. */
export function cutPhrases(raw: string): string[] {
  const out: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    const p = line.trim()
    if (graphemes(p) >= MIN_CUT && !out.includes(p)) out.push(p)
  }
  return out
}

const pattern = (phrases: string[]): RegExp | null =>
  phrases.length === 0
    ? null
    : new RegExp(
        [...phrases]
          .sort((a, b) => b.length - a.length)
          .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('|'),
        'giu',
      )

/**
 * The participant's choices applied to their row. Cut phrases (any case) become [struck] in the
 * anonymized transcript; a quote, theme or paraphrase containing one is dropped (consciousness is
 * emptied), so a cut holds whatever else is exported. Quotes are approved by index into
 * quoteCandidates, and only below the tier's ceiling: a transcript only at transcript and idgaf.
 */
export function applyApproval(d: Derived, tier: Tier, choice: { quotes: number[]; transcript: boolean; cut: string[] }): Derived {
  const re = pattern(choice.cut)
  const hit = (s: string) => (re ? new RegExp(re.source, 'iu').test(s) : false)
  const quotes = QUOTE_TIERS.includes(tier)
    ? [...new Set(choice.quotes)].filter((i) => Number.isInteger(i) && i >= 0 && i < d.quoteCandidates.length && !hit(d.quoteCandidates[i]!.quote)).sort((a, b) => a - b)
    : []
  const out: Derived = {
    ...d,
    themes: d.themes.filter((s) => !hit(s)),
    paraphrases: d.paraphrases.filter((s) => !hit(s)),
    consciousness: hit(d.consciousness) ? '' : d.consciousness,
    approved: { quotes, transcript: false },
  }
  if (d.anonymizedTranscript !== undefined) {
    out.anonymizedTranscript = re ? d.anonymizedTranscript.replace(re, STRUCK) : d.anonymizedTranscript
    out.approved!.transcript = choice.transcript && TRANSCRIPT_TIERS.includes(tier)
  }
  return out
}

/** After an export, anything that changes what it would contain marks it stale. Call inside the writing transaction. */
export function markReexportIfExported(db: Database.Database): void {
  db.prepare(`INSERT OR REPLACE INTO meta (key, value) SELECT '${REEXPORT_KEY}', '1' WHERE EXISTS (SELECT 1 FROM meta WHERE key = '${EXPORTED_AT_KEY}')`).run()
}

export type ApprovalDeps = {
  db: Database.Database
  participants: Participants
  derived: DerivedStore
  loop: Pick<Loop, 'notifyItems'>
  now: () => number
  /** After publication nothing more can be approved, so nothing is sent. */
  publishedAt: Date | null
}

/**
 * DMs COPY.approvalRequest plus an approve link to every done participant with something to approve
 * and no approval yet. Idempotent: a participant is asked once per derived row (the marker goes with
 * a tier change or the approval; "link" in the DM re-sends the link meanwhile). Task 15's CLI calls it.
 */
export function startApprovalRound(deps: ApprovalDeps): { sent: number } {
  const now = deps.now()
  if (deps.publishedAt && now >= deps.publishedAt.getTime()) return { sent: 0 }
  const has = deps.db.prepare('SELECT 1 FROM meta WHERE key = ?')
  const mark = deps.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, '1')")
  let sent = 0
  let failed = 0
  for (const p of deps.participants.listByState({ sections: ['done'] })) {
    if (!p.tier || !QUOTE_TIERS.includes(p.tier) || has.get(approvalSentKey(p.id))) continue
    try {
      if (!approvalItems(p.tier, deps.derived.get(p.id))) continue
      deps.loop.notifyItems(p.id, [{ text: COPY.approvalRequest }, { link: 'approve' }], now, () => mark.run(approvalSentKey(p.id)))
      sent++
    } catch (err) {
      failed++
      log.error('approval_round', err, { pid: pidTag(p.id) })
    }
  }
  log.event('approval_round', { sent, failed })
  return { sent }
}
