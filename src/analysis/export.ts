// The export (spec §9): the consent-filtered bundle Nathan works from, and the only thing he reads.
//
// Per participant, by tier (each tier includes the ones below it):
//   numbers     intake bands and captured fields
//   paraphrase  + themes, wonder/yikes, consciousness, paraphrases (coded rows only, R21)
//   quotes      + the quotes they approved
//   transcript  + their anonymized transcript, if they approved it (idgaf too: R21)
//   idgaf       + credit by handle, if they asked
// Raw words appear only where the participant approved them; anything unapproved is an absent key.
// Intake goes out as bands only: free-text answers ("explains", an agent's model, harness and
// operator handle) are raw words nobody approved, so they never leave. No DID, participant id,
// convo id or timestamp finer than a date is written; each entry gets a fresh random `rid` per
// export, and entries are shuffled so their order says nothing about when people took part.
//
// Crosstabs count every intake question against every captured field, humans and agents apart
// (agents are never mixed into human numbers). Every cell under 5, zero included, is "<5".

import type Database from 'better-sqlite3'
import { randomBytes, randomInt } from 'node:crypto'
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { CARDS } from '../guide/deck.js'
import { choicesFor, INTAKE_AGENT, INTAKE_HUMAN, PREFER_NOT, type IntakeQuestion } from '../guide/guide.js'
import { fetchJson as defaultFetchJson, type FetchJson } from '../http.js'
import { log } from '../log.js'
import type { Derived, DerivedStore } from '../store/derived.js'
import { pidTag, type Participants } from '../store/participants.js'
import type { CapturedFields, IntakeAnswers, Tier } from '../types.js'
import { EXPORTED_AT_KEY, REEXPORT_KEY } from './approval.js'
import { QUOTE_TIERS, TRANSCRIPT_TIERS } from './sealed.js'

export const MIN_CELL = 5
const PROFILE_URL = 'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor='
const HANDLE = /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i
const PARAPHRASE_TIERS: Tier[] = ['paraphrase', ...QUOTE_TIERS]
/** Intake questions that are not bands: the form switch and the operator's agreement. */
const NOT_BANDS = new Set(['is_agent', 'operator_consent'])

export type Cell = number | '<5'
/** intake question → captured field → intake answer → captured band → count. */
export type Crosstab = Record<string, Record<string, Record<string, Record<string, Cell>>>>

export type BundleEntry = {
  rid: string
  isAgent: boolean
  tier: Exclude<Tier, 'discard'>
  intake: IntakeAnswers
  fields: CapturedFields
  themes?: string[]
  wonderYikes?: Derived['wonderYikes']
  consciousness?: string
  paraphrases?: string[]
  quotes?: string[]
  transcript?: string
  credit?: string
}

export type Bundle = {
  meta: { exportedAt: string; n: number; nAgents: number }
  participants: BundleEntry[]
  crosstabs: { human: Crosstab; agent: Crosstab }
}

export type ExportDeps = {
  db: Database.Database
  participants: Participants
  derived: DerivedStore
  now: () => number
  fetchJson?: FetchJson
}

export type ExportStats = { n: number; nAgents: number; creditFailed: number; uncoded: number }

const bandQuestions = (qs: IntakeQuestion[]) => qs.filter((q) => q.kind !== 'text' && !NOT_BANDS.has(q.id))
const HUMAN_BANDS = bandQuestions(INTAKE_HUMAN)
const AGENT_BANDS = bandQuestions(INTAKE_AGENT)

/** A question's possible answers as crosstab row labels. */
function rowLabels(q: IntakeQuestion): string[] {
  if (q.kind !== 'scale') return choicesFor(q)
  const out: string[] = []
  for (let i = q.min ?? 1; i <= (q.max ?? 5); i++) out.push(String(i))
  return q.required ? out : [...out, PREFER_NOT]
}

/** The answer as stored, if it is a valid band for the question; anything else is dropped. */
function band(q: IntakeQuestion, v: IntakeAnswers[string] | undefined): IntakeAnswers[string] | undefined {
  const labels = rowLabels(q)
  if (q.kind === 'multi') return Array.isArray(v) && v.every((x) => labels.includes(x)) ? v : undefined
  if (q.kind === 'scale') return (typeof v === 'number' || v === PREFER_NOT) && labels.includes(String(v)) ? v : undefined
  return typeof v === 'string' && labels.includes(v) ? v : undefined
}

function intakeBands(isAgent: boolean, answers: IntakeAnswers | null): IntakeAnswers {
  const out: IntakeAnswers = {}
  for (const q of isAgent ? AGENT_BANDS : HUMAN_BANDS) {
    const v = band(q, answers?.[q.id])
    if (v !== undefined) out[q.id] = v
  }
  return out
}

const P_BANDS = ['<1%', '1–9%', '10–49%', '50–89%', '90–100%', 'declined']
const pBand = (v: number | 'declined'): string =>
  v === 'declined' ? 'declined' : v < 0.01 ? '<1%' : v < 0.1 ? '1–9%' : v < 0.5 ? '10–49%' : v < 0.9 ? '50–89%' : '90–100%'
const SEVEN = ['1', '2', '3', '4', '5', '6', '7']

/** Captured fields as crosstab columns: name, possible bands, and one participant's band (if any). */
const COLUMNS: { name: string; bands: string[]; of: (f: CapturedFields) => string | undefined }[] = [
  ...(['pDoom', 'pFoom', 'pZoo'] as const).map((k) => ({ name: k, bands: P_BANDS, of: (f: CapturedFields) => (f[k] === undefined ? undefined : pBand(f[k])) })),
  { name: 'wrongAbout', bands: ['doom', 'foom', 'zoo', 'declined'], of: (f) => f.wrongAbout },
  { name: 'stimulusWonderYikes', bands: SEVEN, of: (f) => (f.stimulusWonderYikes === undefined ? undefined : String(f.stimulusWonderYikes)) },
  ...CARDS.map((c) => ({ name: `card:${c.id}`, bands: SEVEN, of: (f: CapturedFields) => (f.cardRatings?.[c.id] === undefined ? undefined : String(f.cardRatings[c.id])) })),
]

/** Every cell of every intake × captured table, from zero, then suppressed under MIN_CELL. */
export function crosstab(questions: IntakeQuestion[], entries: Pick<BundleEntry, 'intake' | 'fields'>[]): Crosstab {
  const out: Crosstab = {}
  for (const q of questions) {
    const labels = rowLabels(q)
    const byCol: Crosstab[string] = {}
    for (const col of COLUMNS) {
      const counts: Record<string, Record<string, number>> = {}
      for (const r of labels) counts[r] = Object.fromEntries(col.bands.map((b) => [b, 0]))
      for (const e of entries) {
        const v = e.intake[q.id]
        const c = col.of(e.fields)
        if (v === undefined || c === undefined) continue
        for (const r of Array.isArray(v) ? v : [String(v)]) if (counts[r]?.[c] !== undefined) counts[r][c]++
      }
      byCol[col.name] = Object.fromEntries(
        Object.entries(counts).map(([r, cs]) => [r, Object.fromEntries(Object.entries(cs).map(([b, n]) => [b, n < MIN_CELL ? '<5' : n] as const))]),
      )
    }
    out[q.id] = byCol
  }
  return out
}

/** A participant's handle from the public API, or null. Errors are logged as class and code only. */
async function lookupHandle(fetch: FetchJson, pid: string, did: string): Promise<string | null> {
  try {
    const r = await fetch<{ did?: unknown; handle?: unknown }>(PROFILE_URL + encodeURIComponent(did))
    if (r.did === did && typeof r.handle === 'string' && r.handle !== 'handle.invalid' && HANDLE.test(r.handle)) return r.handle
    log.event('credit_failed', { pid: pidTag(pid) })
  } catch (err) {
    log.error('credit_failed', err, { pid: pidTag(pid) })
  }
  return null
}

function shuffle<T>(xs: T[]): T[] {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[xs[i], xs[j]] = [xs[j]!, xs[i]!]
  }
  return xs
}

/** Write via a temp file in the same directory, mode 0600, fsynced, then rename over the target. */
function writeAtomic(outPath: string, data: string): void {
  const tmp = join(dirname(outPath), `.${basename(outPath)}.${randomBytes(6).toString('hex')}.tmp`)
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    try {
      writeSync(fd, data)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, outPath)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // already gone
    }
    throw err
  }
}

/**
 * Builds and writes the bundle, then records `exported_at` and clears `reexport_needed`. The handle
 * lookups (the only awaits) run first; everything after them is synchronous, so a consent or approval
 * POST lands either wholly before the bundle is read (and is in it) or after `exported_at` is set
 * (and flags a re-export). Task 15's CLI calls it. Logs counts only.
 */
export async function runExport(deps: ExportDeps, outPath: string): Promise<ExportStats> {
  const fetch = deps.fetchJson ?? defaultFetchJson
  const handles = new Map<string, string>()
  for (const p of deps.participants.listByState({ sections: ['done'] })) {
    if (p.tier !== 'idgaf' || !p.credit) continue
    const h = await lookupHandle(fetch, p.id, deps.participants.did(p.id))
    if (h) handles.set(p.id, h)
  }

  // ---- synchronous from here ----
  const now = deps.now()
  const pending = new Set(deps.participants.pendingDiscards())
  let creditFailed = 0
  let uncoded = 0
  const entries: BundleEntry[] = []
  for (const p of deps.participants.listByState({ sections: ['done'] })) {
    if (!p.tier || p.tier === 'discard' || pending.has(p.id)) continue
    const e: BundleEntry = {
      rid: randomBytes(9).toString('base64url'),
      isAgent: p.isAgent,
      tier: p.tier,
      intake: intakeBands(p.isAgent, deps.participants.intake(p.id)),
      fields: deps.participants.fields(p.id),
    }
    if (PARAPHRASE_TIERS.includes(p.tier)) {
      const d = deps.derived.get(p.id)
      if (!d?.coded) uncoded++
      else {
        e.themes = d.themes
        e.wonderYikes = d.wonderYikes
        e.consciousness = d.consciousness
        e.paraphrases = d.paraphrases
        const quotes = QUOTE_TIERS.includes(p.tier) ? (d.approved?.quotes ?? []).map((i) => d.quoteCandidates[i]?.quote).filter((q) => q !== undefined) : []
        if (quotes.length > 0) e.quotes = quotes
        if (TRANSCRIPT_TIERS.includes(p.tier) && d.approved?.transcript === true && d.anonymizedTranscript) e.transcript = d.anonymizedTranscript
      }
    }
    if (p.tier === 'idgaf' && p.credit) {
      const h = handles.get(p.id)
      if (h) e.credit = h
      else creditFailed++
    }
    entries.push(e)
  }
  shuffle(entries)
  const bundle: Bundle = {
    meta: { exportedAt: new Date(now).toISOString().slice(0, 10), n: entries.length, nAgents: entries.filter((e) => e.isAgent).length },
    participants: entries,
    crosstabs: {
      human: crosstab(HUMAN_BANDS, entries.filter((e) => !e.isAgent)),
      agent: crosstab(AGENT_BANDS, entries.filter((e) => e.isAgent)),
    },
  }
  writeAtomic(outPath, JSON.stringify(bundle, null, 2) + '\n')
  deps.db.transaction(() => {
    deps.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(EXPORTED_AT_KEY, String(now))
    deps.db.prepare('DELETE FROM meta WHERE key = ?').run(REEXPORT_KEY)
  })()
  const stats: ExportStats = { n: bundle.meta.n, nAgents: bundle.meta.nAgents, creditFailed, uncoded }
  log.event('export_written', stats)
  return stats
}
