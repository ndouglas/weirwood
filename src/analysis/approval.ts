// The approval round (spec §9, tier 4 quotes and tier 5/6 transcripts). After the sealed analysis,
// each participant who allowed quotes or a transcript is DMed a one-time link to a page showing their
// own candidates and anonymized transcript. What they tick is stored inside their sealed derived row
// (`approved`); the export ships raw words only from there. No model calls. Logs counts only.

import type Database from 'better-sqlite3'
import { COPY } from '../guide/copy.js'
import { log } from '../log.js'
import type { Loop } from '../loop.js'
import { CARDS } from '../guide/deck.js'
import type { Derived, DerivedStore, Reading } from '../store/derived.js'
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

export type ReadingCheck = 'yes' | 'mostly' | 'no'
export const READING_CHECKS: ReadingCheck[] = ['yes', 'mostly', 'no']

/** One labelled line of what the study would say about the participant, as the approve page lists it. */
export type ReadLine = { label: string; text: string }

/**
 * What this participant is shown. `summary` is the coder's note to them (never exported); `about` is every
 * exported line of their coding (themes, paraphrases, consciousness, reading), so they can check it and cut from it.
 */
export type ApprovalItems = { quotes: string[]; transcript: string | null; summary: string | null; about: ReadLine[] }

const P_LABEL = { meaning: 'what you mean by it', reasoning: 'why', wouldMoveIt: 'what would move it', feeling: 'how it feels' } as const
const CARD_TEXT = new Map(CARDS.map((c) => [c.id, c.text]))

/** The reading as labelled lines, empty fields left out. `forParticipant` is not among them: it is the summary. */
export function readingLines(r: Reading): ReadLine[] {
  const out: ReadLine[] = []
  const add = (label: string, text: string) => {
    if (text) out.push({ label, text })
  }
  for (const k of ['doom', 'foom', 'zoo'] as const) for (const f of Object.keys(P_LABEL) as (keyof typeof P_LABEL)[]) add(`p(${k}), ${P_LABEL[f]}`, r[k][f])
  add('Why you\'d most like to be wrong about it', r.wrongAboutWhy)
  add('A good outcome', r.goodOutcome)
  add('The GRH proof, first feeling', r.stimulus.firstFeeling)
  add('The GRH proof, since then', r.stimulus.sinceThen)
  add('The GRH proof, is it still mathematics', r.stimulus.stillMath)
  add('Your own edgy take', r.ownEdgyTake)
  for (const c of r.cardReasons) add(`Card: \u201c${CARD_TEXT.get(c.cardId) ?? c.cardId}\u201d`, c.reason)
  add('What I should have asked', r.shouldHaveAsked)
  add('Being interviewed by a model', r.beingInterviewed)
  return out
}

function aboutLines(d: Derived): ReadLine[] {
  const out: ReadLine[] = []
  if (d.themes.length) out.push({ label: 'Themes', text: d.themes.join('; ') })
  for (const p of d.paraphrases) out.push({ label: 'A view of yours', text: p })
  if (d.consciousness) out.push({ label: 'On machine consciousness', text: d.consciousness })
  if (d.reading) out.push(...readingLines(d.reading))
  return out
}

/** What this participant is asked to approve, or null if nothing (wrong tier, not coded, already approved, or nothing to show). */
export function approvalItems(tier: Tier | null, d: Derived | null): ApprovalItems | null {
  if (!tier || !d || !d.coded || d.approved) return null
  const quotes = QUOTE_TIERS.includes(tier) ? d.quoteCandidates.map((q) => q.quote) : []
  const transcript = TRANSCRIPT_TIERS.includes(tier) && d.anonymizedTranscript ? d.anonymizedTranscript : null
  if (quotes.length === 0 && transcript === null) return null
  return { quotes, transcript, summary: d.reading?.forParticipant || null, about: aboutLines(d) }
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

/** Typographic variants folded to one form, so a cut typed with straight quotes hits curly ones. */
const FOLD: Record<string, string> = {
  '‘': "'", '’': "'", '‚': "'", '‛': "'", 'ʼ': "'", '′': "'", '`': "'", '´': "'",
  '“': '"', '”': '"', '„': '"', '‟': '"', '″': '"', '«': '"', '»': '"',
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '―': '-', '−': '-',
}
// Limitation: whole-word matching assumes spaces between words. In scripts written without them
// (Chinese, Japanese, Thai) a phrase inside a run of letters never has a boundary, so it reports as
// unmatched and the participant is asked again (422) rather than silently missed; they can cut the
// whole run instead.
const WORD = /[\p{L}\p{N}\p{M}_]/u

/**
 * A normalized copy of `s` (folded punctuation, lower case, whitespace runs as one space) with, for
 * each of its code units, the index in `s` it came from. `at[n.length]` is `s.length`.
 */
function normalize(s: string): { n: string; at: number[] } {
  let n = ''
  const at: number[] = []
  let i = 0
  let prevSpace = false
  for (const ch of s) {
    if (/\s/u.test(ch)) {
      if (!prevSpace) {
        n += ' '
        at.push(i)
      }
      prevSpace = true
    } else {
      const f = (FOLD[ch] ?? ch).toLowerCase()
      for (let k = 0; k < f.length; k++) at.push(i)
      n += f
      prevSpace = false
    }
    i += ch.length
  }
  at.push(s.length)
  return { n, at }
}

const normPhrase = (p: string): string => normalize(p.trim()).n

/** Original-index ranges in `s` where any phrase occurs as whole words (Unicode boundaries), after normalizing both. */
function findAll(s: string, phrases: string[]): [number, number][] {
  const { n, at } = normalize(s)
  const out: [number, number][] = []
  for (const p of phrases.map(normPhrase)) {
    if (!p) continue
    for (let j = n.indexOf(p); j !== -1; j = n.indexOf(p, j + 1)) {
      const before = j === 0 ? '' : n[j - 1]!
      const after = n[j + p.length] ?? ''
      // A boundary is needed only where the phrase itself starts or ends with a word character.
      if (WORD.test(p[0]!) && WORD.test(before)) continue
      if (WORD.test(p[p.length - 1]!) && WORD.test(after)) continue
      out.push([at[j]!, at[j + p.length]!])
    }
  }
  return out
}

/** `s` with every match replaced by [struck] (overlaps merged). */
function strikeAll(s: string, phrases: string[]): string {
  const ranges = findAll(s, phrases).sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const r of ranges) {
    const last = merged[merged.length - 1]
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1])
    else merged.push([...r])
  }
  let out = ''
  let pos = 0
  for (const [a, b] of merged) {
    out += s.slice(pos, a) + STRUCK
    pos = b
  }
  return out + s.slice(pos)
}

const hits = (s: string, phrases: string[]): boolean => findAll(s, phrases).length > 0

/** Cut phrases that match nothing the participant was shown: the page asks again rather than silently ignore them. */
export function unmatchedCuts(items: ApprovalItems, phrases: string[]): string[] {
  const shown = [...items.quotes, ...(items.transcript !== null ? [items.transcript] : []), ...items.about.map((l) => l.text)]
  return phrases.filter((p) => !shown.some((s) => hits(s, [p])))
}

/**
 * The participant's choices applied to their row. Cut phrases become [struck] in the anonymized
 * transcript, matched as whole words after folding case, curly/straight quotes, dashes and whitespace;
 * a quote, theme or paraphrase containing one is dropped (consciousness is emptied), so a cut holds
 * whatever else is exported. Quotes are approved by index into quoteCandidates; a transcript only at
 * transcript and idgaf.
 */
export function applyApproval(d: Derived, tier: Tier, choice: { quotes: number[]; transcript: boolean; cut: string[]; check?: ReadingCheck }): Derived {
  const hit = (s: string) => hits(s, choice.cut)
  const quotes = QUOTE_TIERS.includes(tier)
    ? [...new Set(choice.quotes)].filter((i) => Number.isInteger(i) && i >= 0 && i < d.quoteCandidates.length && !hit(d.quoteCandidates[i]!.quote)).sort((a, b) => a - b)
    : []
  const out: Derived = {
    ...d,
    themes: d.themes.filter((s) => !hit(s)),
    paraphrases: d.paraphrases.filter((s) => !hit(s)),
    consciousness: hit(d.consciousness) ? '' : d.consciousness,
    approved: { quotes, transcript: false, ...(choice.check ? { check: choice.check } : {}) },
  }
  if (d.reading) out.reading = cutReading(d.reading, hit)
  // "Not really": the coder's account of their views is withheld; their numbers, quotes and transcript are not.
  if (choice.check === 'no') {
    out.paraphrases = []
    out.consciousness = ''
    delete out.reading
  }
  if (d.anonymizedTranscript !== undefined) {
    out.anonymizedTranscript = strikeAll(d.anonymizedTranscript, choice.cut)
    out.approved!.transcript = choice.transcript && TRANSCRIPT_TIERS.includes(tier)
  }
  return out
}

/** The reading with every field containing a cut emptied (and such card reasons dropped). */
function cutReading(r: Reading, hit: (s: string) => boolean): Reading {
  const clear = (s: string) => (hit(s) ? '' : s)
  const p = (x: Reading['doom']) => ({ meaning: clear(x.meaning), reasoning: clear(x.reasoning), wouldMoveIt: clear(x.wouldMoveIt), feeling: clear(x.feeling) })
  return {
    doom: p(r.doom),
    foom: p(r.foom),
    zoo: p(r.zoo),
    wrongAboutWhy: clear(r.wrongAboutWhy),
    goodOutcome: clear(r.goodOutcome),
    stimulus: { firstFeeling: clear(r.stimulus.firstFeeling), sinceThen: clear(r.stimulus.sinceThen), stillMath: clear(r.stimulus.stillMath) },
    ownEdgyTake: clear(r.ownEdgyTake),
    cardReasons: r.cardReasons.filter((c) => !hit(c.reason)),
    shouldHaveAsked: clear(r.shouldHaveAsked),
    beingInterviewed: clear(r.beingInterviewed),
    forParticipant: clear(r.forParticipant),
  }
}

/** After an export, anything that changes what it would contain marks it stale. Call inside the writing transaction. */
export function markReexportIfExported(db: Database.Database): void {
  const r = db.prepare(`INSERT OR REPLACE INTO meta (key, value) SELECT '${REEXPORT_KEY}', '1' WHERE EXISTS (SELECT 1 FROM meta WHERE key = '${EXPORTED_AT_KEY}')`).run()
  if (r.changes > 0) log.event('reexport_flagged')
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
    if (!p.tier || !QUOTE_TIERS.includes(p.tier)) continue
    try {
      // Marker check, eligibility, messages and marker in one transaction.
      const queued = deps.db.transaction(() => {
        if (has.get(approvalSentKey(p.id)) || !approvalItems(p.tier, deps.derived.get(p.id))) return false
        deps.loop.notifyItems(p.id, [{ text: COPY.approvalRequest }, { link: 'approve' }], now, () => mark.run(approvalSentKey(p.id)))
        return true
      })()
      if (queued) sent++
    } catch (err) {
      failed++
      log.error('approval_round', err, { pid: pidTag(p.id) })
    }
  }
  log.event('approval_round', { sent, failed })
  return { sent }
}
