// The export (spec §9): the consent-filtered bundle Nathan works from, and the only thing he reads.
//
// Shape (R22, following spec §10's re-identification guards; each tier includes the ones below it):
//   participants[]  one row each: rid, isAgent, captured fields (numbers+; p-values rounded to whole
//                   percent), and the
//                   paraphrase-tier fields themes, wonderYikes, consciousness, paraphrases, reading
//                   (reading without forParticipant, which only the participant ever sees)
//                   (paraphrase+, coded rows only: R21). NO intake: demographics never sit next to
//                   anyone's words or numbers.
//   quotes[]        approved quotes (quotes+), unlinked: no rid, no tier, shuffled
//   transcripts[]   approved anonymized transcripts (transcript and idgaf: R21), unlinked, shuffled
//   credits[]       handles of idgaf participants who asked for credit, sorted, unlinked
//   crosstabs       the only place intake appears: every intake band × captured field and
//                   × wonderYikes, humans and agents apart, with primary and secondary suppression
//                   (R22a, see crosstab()).
// Raw words appear only where the participant approved them. The intake forms have no free-text questions
// (every answer is a fixed option), so no intake raw words exist; a 'text' question, if one is ever added,
// is excluded from the bands below and never leaves.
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
import type { Derived, DerivedStore, Reading } from '../store/derived.js'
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
  fields: CapturedFields
  themes?: string[]
  wonderYikes?: Derived['wonderYikes']
  consciousness?: string
  paraphrases?: string[]
  /** The coder's section-by-section reading (paraphrase+, coded rows only). `forParticipant` never leaves. */
  reading?: Omit<Reading, 'forParticipant'>
}

export const SUPPRESSION_NOTE = '"<5" means suppressed for privacy, not necessarily fewer than 5'

export type Bundle = {
  meta: {
    exportedAt: string
    n: number
    nAgents: number
    suppressionNote: typeof SUPPRESSION_NOTE
    /** Answers to "Did we get you right?" on the approve page, over coded participants. Totals only, never per row. */
    readingCheck: { yes: number; mostly: number; no: number; unanswered: number }
  }
  participants: BundleEntry[]
  quotes: string[]
  transcripts: string[]
  credits: string[]
  crosstabs: { human: Crosstab; agent: Crosstab }
}

/** What a column reads: a published row has exactly this (so column totals are what the rows reveal). */
type Columnar = { fields: CapturedFields; wonderYikes?: Derived['wonderYikes'] }
/** What a crosstab counts for one participant; the intake half is never written out as a row. */
type TabRecord = Columnar & { intake: IntakeAnswers }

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
const COLUMNS: { name: string; bands: string[]; of: (r: Columnar) => string | undefined }[] = [
  ...(['pDoom', 'pFoom', 'pZoo'] as const).map((k) => ({ name: k, bands: P_BANDS, of: ({ fields: f }: Columnar) => (f[k] === undefined ? undefined : pBand(f[k])) })),
  { name: 'wrongAbout', bands: ['doom', 'foom', 'zoo', 'declined'], of: (r) => r.fields.wrongAbout },
  { name: 'stimulusWonderYikes', bands: SEVEN, of: (r) => (r.fields.stimulusWonderYikes === undefined ? undefined : String(r.fields.stimulusWonderYikes)) },
  ...CARDS.map((c) => ({ name: `card:${c.id}`, bands: SEVEN, of: ({ fields: f }: Columnar) => (f.cardRatings?.[c.id] === undefined ? undefined : String(f.cardRatings[c.id])) })),
  // Only coded rows carry wonderYikes (R21/R22): numbers-tier and uncoded participants don't count here.
  { name: 'wonderYikes', bands: WONDER_YIKES, of: (r) => r.wonderYikes },
]

/**
 * One intake × column table, suppressed (R22a, R22b). `counts` is row (intake answer) → band → n;
 * `totals` is band → T, the column total anyone can count from the published rows.
 * - A cell is shown only if n ≥ 5 and T − n ≥ 5: otherwise it is a small cell, or it tells you who is
 *   NOT in it (a homogeneous column, n == T, is the worst case). Zero cells are hidden too.
 * - Column totals are public, and so, effectively, are row totals: a row's total is the same in every
 *   table everyone answers (pDoom, pFoom, pZoo, wrongAbout), so a fully shown row in one table gives it
 *   away. A line (row or column) with exactly one hidden cell would make that cell its total minus the
 *   shown cells, so its smallest shown cell is hidden too. Repeated over rows and columns until stable.
 */
export function suppressTable(counts: Record<string, Record<string, number>>, totals: Record<string, number>): Record<string, Record<string, Cell>> {
  const rows = Object.keys(counts)
  const bands = rows.length ? Object.keys(counts[rows[0]!]!) : []
  const key = (r: string, b: string) => `${r}\u0000${b}`
  const hidden = new Set<string>()
  for (const r of rows) for (const b of bands) {
    const n = counts[r]![b]!
    if (n < MIN_CELL || (totals[b] ?? 0) - n < MIN_CELL) hidden.add(key(r, b))
  }
  /** If the line has exactly one hidden cell and any shown one, hide its smallest shown cell. */
  const fix = (cells: [string, string][]): boolean => {
    if (cells.filter(([r, b]) => hidden.has(key(r, b))).length !== 1) return false
    const next = cells.filter(([r, b]) => !hidden.has(key(r, b))).sort((x, y) => counts[x[0]]![x[1]]! - counts[y[0]]![y[1]]!)[0]
    if (!next) return false
    hidden.add(key(next[0], next[1]))
    return true
  }
  for (let changed = true; changed; ) {
    changed = false
    for (const b of bands) changed = fix(rows.map((r) => [r, b])) || changed
    for (const r of rows) changed = fix(bands.map((b) => [r, b])) || changed
  }
  return Object.fromEntries(rows.map((r) => [r, Object.fromEntries(bands.map((b) => [b, hidden.has(key(r, b)) ? '<5' : counts[r]![b]!] as const))]))
}

/** One column on its own (a table with one band): the column rules of suppressTable. */
export function suppressColumn(cells: Record<string, number>, total: number): Record<string, Cell> {
  const t = suppressTable(Object.fromEntries(Object.entries(cells).map(([r, n]) => [r, { x: n }])), { x: total })
  return Object.fromEntries(Object.keys(cells).map((r) => [r, t[r]!.x!] as const))
}

/**
 * Every cell of every intake × column table, enumerated from zero. `published` are the rows as
 * written to participants[] for this group, from which the column totals are taken.
 */
export function crosstab(questions: IntakeQuestion[], entries: TabRecord[], published: Columnar[]): Crosstab {
  const totals = new Map<string, Record<string, number>>()
  for (const col of COLUMNS) {
    const t: Record<string, number> = Object.fromEntries(col.bands.map((b) => [b, 0]))
    for (const r of published) {
      const b = col.of(r)
      if (b !== undefined && t[b] !== undefined) t[b]++
    }
    totals.set(col.name, t)
  }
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
      byCol[col.name] = suppressTable(counts, totals.get(col.name)!)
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

/** p-values to whole percent (R22a): an exact unusual value someone posted publicly could identify them. */
function roundFields(f: CapturedFields): CapturedFields {
  const out = { ...f }
  for (const k of ['pDoom', 'pFoom', 'pZoo'] as const) {
    const v = out[k]
    if (typeof v === 'number') out[k] = Math.round(v * 100) / 100
  }
  return out
}

/** Write via a temp file in the same directory, mode 0600, fsynced, then rename over the target and fsync the directory. */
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
  const dir = openSync(dirname(outPath), 'r')
  try {
    fsyncSync(dir)
  } finally {
    closeSync(dir)
  }
}

/**
 * Builds and writes the bundle, records `exported_at` and clears `reexport_needed`. The handle lookups
 * (the only awaits) run first, outside any transaction. Everything else (re-reading every participant,
 * building the bundle, writing the file, setting the flags) runs in one IMMEDIATE transaction, so no
 * other connection or process (the export Job beside the Deployment) can commit between the read and
 * the flag clear: a consent or approval lands wholly before (and is in the bundle) or after (and flags
 * a re-export). A credit counts only if the participant is still idgaf with credit inside the
 * transaction. Task 15's CLI calls it. Logs counts only.
 */
export async function runExport(deps: ExportDeps, outPath: string): Promise<ExportStats> {
  const fetch = deps.fetchJson ?? defaultFetchJson
  const handles = new Map<string, string>()
  for (const p of deps.participants.listByState({ sections: ['done'] })) {
    if (p.tier !== 'idgaf' || !p.credit) continue
    let did: string
    try {
      did = deps.participants.did(p.id)
    } catch {
      continue // discarded meanwhile
    }
    const h = await lookupHandle(fetch, p.id, did)
    if (h) handles.set(p.id, h)
  }

  const stats = deps.db.transaction((): ExportStats => {
    const now = deps.now()
    const pending = new Set(deps.participants.pendingDiscards())
    let creditFailed = 0
    let uncoded = 0
    const rows: BundleEntry[] = []
    const quotes: string[] = []
    const transcripts: string[] = []
    const credits: string[] = []
    const tabs = { human: [] as TabRecord[], agent: [] as TabRecord[] }
    const readingCheck = { yes: 0, mostly: 0, no: 0, unanswered: 0 }
    for (const p of deps.participants.listByState({ sections: ['done'] })) {
      if (!p.tier || p.tier === 'discard' || pending.has(p.id)) continue
      const row: BundleEntry = { rid: randomBytes(9).toString('base64url'), isAgent: p.isAgent, fields: roundFields(deps.participants.fields(p.id)) }
      // The crosstab reads the same rounded fields as the row, so its column totals match the rows'.
      const tab: TabRecord = { intake: intakeBands(p.isAgent, deps.participants.intake(p.id)), fields: row.fields }
      if (PARAPHRASE_TIERS.includes(p.tier)) {
        const d = deps.derived.get(p.id)
        if (!d?.coded) uncoded++
        else {
          readingCheck[d.approved?.check ?? 'unanswered']++
          row.themes = d.themes
          row.wonderYikes = tab.wonderYikes = d.wonderYikes
          row.consciousness = d.consciousness
          row.paraphrases = d.paraphrases
          if (d.reading) {
            const { forParticipant: _private, ...reading } = d.reading
            row.reading = reading
          }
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
      meta: { exportedAt: new Date(now).toISOString().slice(0, 10), n: rows.length, nAgents: tabs.agent.length, suppressionNote: SUPPRESSION_NOTE, readingCheck },
      participants: shuffle(rows),
      quotes: shuffle(quotes),
      transcripts: shuffle(transcripts),
      credits: credits.sort(),
      crosstabs: {
        human: crosstab(HUMAN_BANDS, tabs.human, rows.filter((r) => !r.isAgent)),
        agent: crosstab(AGENT_BANDS, tabs.agent, rows.filter((r) => r.isAgent)),
      },
    }
    writeAtomic(outPath, JSON.stringify(bundle, null, 2) + '\n')
    deps.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(EXPORTED_AT_KEY, String(now))
    deps.db.prepare('DELETE FROM meta WHERE key = ?').run(REEXPORT_KEY)
    return { n: bundle.meta.n, nAgents: bundle.meta.nAgents, creditFailed, uncoded }
  }).immediate()
  log.event('export_written', stats)
  return stats
}
