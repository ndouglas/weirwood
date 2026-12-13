// The export (spec §9): the consent-filtered bundle Nathan works from, and the only thing he reads.
//
// Shape (R22, following spec §10's re-identification guards; each tier includes the ones below it):
//   participants[]  one row each: rid, isAgent, tier, captured fields (numbers+), and the
//                   paraphrase-tier fields themes, wonderYikes, consciousness, paraphrases
//                   (paraphrase+, coded rows only: R21). NO intake: demographics never sit next to
//                   anyone's words or numbers.
//   quotes[]        approved quotes (quotes+), unlinked: no rid, no tier, shuffled
//   transcripts[]   approved anonymized transcripts (transcript and idgaf: R21), unlinked, shuffled
//   credits[]       handles of idgaf participants who asked for credit, sorted, unlinked
//   crosstabs       the only place intake appears: every intake band × captured field and
//                   × wonderYikes, humans and agents apart. Every cell under 5, zero included, is "<5".
// Raw words appear only where the participant approved them. Free-text intake answers ("explains",
// an agent's model, harness and operator handle) are raw words nobody approved, so they never leave.
// No DID, participant id, convo id or timestamp finer than a date is written; each row gets a fresh
// random `rid` per export, and every list is shuffled so order says nothing about enrolment.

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
  fields: CapturedFields
  themes?: string[]
  wonderYikes?: Derived['wonderYikes']
  consciousness?: string
  paraphrases?: string[]
}

export type Bundle = {
  meta: { exportedAt: string; n: number; nAgents: number }
  participants: BundleEntry[]
  quotes: string[]
  transcripts: string[]
  credits: string[]
  crosstabs: { human: Crosstab; agent: Crosstab }
}

/** What a crosstab counts for one participant; never written out as a row. */
type TabRecord = { intake: IntakeAnswers; fields: CapturedFields; wonderYikes?: Derived['wonderYikes'] }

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

const WONDER_YIKES: Derived['wonderYikes'][] = ['wonder', 'yikes', 'mixed', 'neither', 'unclear']

/** Crosstab columns (captured fields, then the coded wonderYikes): name, possible bands, one participant's band. */
const COLUMNS: { name: string; bands: string[]; of: (r: TabRecord) => string | undefined }[] = [
  ...(['pDoom', 'pFoom', 'pZoo'] as const).map((k) => ({ name: k, bands: P_BANDS, of: ({ fields: f }: TabRecord) => (f[k] === undefined ? undefined : pBand(f[k])) })),
  { name: 'wrongAbout', bands: ['doom', 'foom', 'zoo', 'declined'], of: (r) => r.fields.wrongAbout },
  { name: 'stimulusWonderYikes', bands: SEVEN, of: (r) => (r.fields.stimulusWonderYikes === undefined ? undefined : String(r.fields.stimulusWonderYikes)) },
  ...CARDS.map((c) => ({ name: `card:${c.id}`, bands: SEVEN, of: ({ fields: f }: TabRecord) => (f.cardRatings?.[c.id] === undefined ? undefined : String(f.cardRatings[c.id])) })),
  // Only coded rows carry wonderYikes (R21/R22): numbers-tier and uncoded participants don't count here.
  { name: 'wonderYikes', bands: WONDER_YIKES, of: (r) => r.wonderYikes },
]

/** Every cell of every intake × captured table, from zero, then suppressed under MIN_CELL. */
export function crosstab(questions: IntakeQuestion[], entries: TabRecord[]): Crosstab {
  const out: Crosstab = {}
  for (const q of questions) {
    const labels = rowLabels(q)
    const byCol: Crosstab[string] = {}
    for (const col of COLUMNS) {
      const counts: Record<string, Record<string, number>> = {}
      for (const r of labels) counts[r] = Object.fromEntries(col.bands.map((b) => [b, 0]))
      for (const e of entries) {
        const v = e.intake[q.id]
        const c = col.of(e)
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

export function shuffle<T>(xs: T[]): T[] {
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
  const rows: BundleEntry[] = []
  const quotes: string[] = []
  const transcripts: string[] = []
  const credits: string[] = []
  const tabs = { human: [] as TabRecord[], agent: [] as TabRecord[] }
  for (const p of deps.participants.listByState({ sections: ['done'] })) {
    if (!p.tier || p.tier === 'discard' || pending.has(p.id)) continue
    const row: BundleEntry = { rid: randomBytes(9).toString('base64url'), isAgent: p.isAgent, tier: p.tier, fields: deps.participants.fields(p.id) }
    const tab: TabRecord = { intake: intakeBands(p.isAgent, deps.participants.intake(p.id)), fields: row.fields }
    if (PARAPHRASE_TIERS.includes(p.tier)) {
      const d = deps.derived.get(p.id)
      if (!d?.coded) uncoded++
      else {
        row.themes = d.themes
        row.wonderYikes = tab.wonderYikes = d.wonderYikes
        row.consciousness = d.consciousness
        row.paraphrases = d.paraphrases
        if (QUOTE_TIERS.includes(p.tier)) {
          for (const i of d.approved?.quotes ?? []) {
            const q = d.quoteCandidates[i]?.quote
            if (q !== undefined) quotes.push(q)
          }
        }
        if (TRANSCRIPT_TIERS.includes(p.tier) && d.approved?.transcript === true && d.anonymizedTranscript) transcripts.push(d.anonymizedTranscript)
      }
    }
    if (p.tier === 'idgaf' && p.credit) {
      const h = handles.get(p.id)
      if (h) credits.push(h)
      else creditFailed++
    }
    rows.push(row)
    ;(p.isAgent ? tabs.agent : tabs.human).push(tab)
  }
  const bundle: Bundle = {
    meta: { exportedAt: new Date(now).toISOString().slice(0, 10), n: rows.length, nAgents: tabs.agent.length },
    participants: shuffle(rows),
    quotes: shuffle(quotes),
    transcripts: shuffle(transcripts),
    credits: credits.sort(),
    crosstabs: { human: crosstab(HUMAN_BANDS, tabs.human), agent: crosstab(AGENT_BANDS, tabs.agent) },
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
