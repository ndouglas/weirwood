// The web side: /about, one-time intake and consent pages, healthz and metrics. No admin or transcript
// routes exist. Tokens are in URLs, so every response is no-store with no referrer, and nothing here
// logs a path. Server-side validation is authoritative: unknown fields or values are 400 and store
// nothing. Slow loop work (kick, discard) is fired and not awaited.

import type Database from 'better-sqlite3'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { applyApproval, approvalItems, approvalSentKey, cutPhrases, markReexportIfExported, READING_CHECKS, unmatchedCuts, type ApprovalItems, type ReadingCheck } from '../analysis/approval.js'
import { analysisAttemptsKey } from '../analysis/sealed.js'
import { COPY } from '../guide/copy.js'
import { AGENT_ANSWER, choicesFor, HUMAN_ANSWER, INTAKE_AGENT, INTAKE_HUMAN, PREFER_NOT, SECTION_ORDER, type IntakeQuestion } from '../guide/guide.js'
import { log } from '../log.js'
import type { Metrics } from '../metrics.js'
import type { DerivedStore } from '../store/derived.js'
import { pidTag, type Participants } from '../store/participants.js'
import type { Tokens, TokenKind } from '../tokens.js'
import type { IntakeAnswers, Section, Tier } from '../types.js'
import {
  aboutPage, approveClosedPage, approveDonePage, approvePage, consentDonePage, consentPage, CSP, discardedPage, expiredPage, formatDate, intakeDonePage,
  intakePage, invalidPage, MAX_CUT, MAX_TEXT, messagePage, notYetPage, TIER_ORDER,
} from './pages.js'

export type WebDeps = {
  db: Database.Database
  participants: Participants
  derived: DerivedStore
  tokens: Tokens
  metrics: Pick<Metrics, 'consented'>
  /** R6: callbacks into the Loop, not the Loop itself. */
  kick: (pid: string) => Promise<void>
  notify: (pid: string, text: string) => void
  discard: (pid: string) => Promise<void>
  deleteBy: Date
  publishedAt: Date | null
  clock?: () => number
}

type Body = Record<string, string | string[]>

/** Tier changes (after the first choice) that reset the analysis attempt counter. `loop:*:<pid>`, so discard removes it. */
export const MAX_TIER_CHANGE_RESETS = 3
export const tierChangesKey = (pid: string): string => `loop:tier_changes:${pid}`

/** Fire and forget: never awaited in a handler, failures logged without content. */
function fire(fn: () => Promise<void>): void {
  const bad = (e: unknown) => log.error('web_error', e)
  try {
    void fn().catch(bad)
  } catch (e) {
    bad(e)
  }
}

async function readBody(c: Context): Promise<Body | null> {
  let raw: Record<string, unknown>
  try {
    raw = await c.req.parseBody({ all: true })
  } catch {
    return null
  }
  const out: Body = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v
    else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) out[k] = v as string[]
    else return null // a file, or anything else
  }
  return out
}

type Checked = { ok: true; answers: IntakeAnswers } | { ok: false; operator: boolean }

/** Validate a posted form against the question definitions. Rejects unknown ids and values. */
export function validateIntake(qs: IntakeQuestion[], body: Body): Checked {
  const bad = { ok: false, operator: false } as const
  const ids = new Set(qs.map((q) => q.id))
  if (Object.keys(body).some((k) => !ids.has(k))) return bad
  const agentForm = qs === INTAKE_AGENT
  if (agentForm) {
    const oc = body.operator_consent
    const given = oc === undefined ? [] : Array.isArray(oc) ? oc : [oc]
    if (given.length === 0) return { ok: false, operator: true }
  }
  const answers: IntakeAnswers = {}
  for (const q of qs) {
    const v = body[q.id]
    const allowed = choicesFor(q)
    const absent = v === undefined || (typeof v === 'string' && v === '') || (Array.isArray(v) && v.length === 0)
    if (absent) {
      if (q.required) return bad
      answers[q.id] = PREFER_NOT
      continue
    }
    switch (q.kind) {
      case 'choice': {
        if (typeof v !== 'string' || !allowed.includes(v)) return bad
        answers[q.id] = v
        break
      }
      case 'scale': {
        if (typeof v !== 'string') return bad
        if (v === PREFER_NOT && !q.required) {
          answers[q.id] = v
          break
        }
        if (!/^\d{1,3}$/.test(v)) return bad
        const n = Number(v)
        if (n < (q.min ?? 1) || n > (q.max ?? 5)) return bad
        answers[q.id] = n
        break
      }
      case 'multi': {
        const vs = Array.isArray(v) ? v : [v]
        if (new Set(vs).size !== vs.length || vs.some((x) => !allowed.includes(x))) return bad
        if (vs.length > 1 && vs.some((x) => x === PREFER_NOT || q.exclusive?.includes(x))) return bad
        answers[q.id] = vs
        break
      }
      case 'text': {
        if (typeof v !== 'string' || v.length > MAX_TEXT) return bad
        answers[q.id] = v.trim() === '' ? PREFER_NOT : v.trim()
        break
      }
    }
  }
  return { ok: true, answers }
}

const INTERVIEWING = new Set<Section>(SECTION_ORDER)
const html = (c: Context, body: string, status: 200 | 400 | 404 | 409 | 410 | 422 = 200) => c.html(body, status)

/** /metrics and /healthz only, for a separate port the ingress never routes (tier counts and activity are timing-sensitive). */
export function buildMetricsApp(metrics: Metrics, clock: () => number = Date.now): Hono {
  const app = new Hono()
  app.get('/metrics', (c) => c.text(metrics.render(clock()), 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }))
  app.get('/healthz', (c) => c.text('ok'))
  app.notFound((c) => c.text('Not found', 404))
  app.onError((e, c) => {
    log.error('web_error', e)
    return c.text('Something went wrong', 500)
  })
  return app
}

export function buildApp(deps: WebDeps): Hono {
  const app = new Hono()
  const now = () => (deps.clock ?? Date.now)()

  app.use('*', async (c, next) => {
    await next()
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Robots-Tag', 'noindex, nofollow')
    c.header('Content-Security-Policy', CSP)
    c.header('X-Content-Type-Options', 'nosniff')
  })
  app.use('*', bodyLimit({ maxSize: 32 * 1024, onError: (c) => c.text('Too large', 413) }))

  const expired = (c: Context) => html(c, expiredPage(), 410)

  /** The participant a live token names, with the page to show instead if it can't be used now. */
  const lookup = (c: Context, kind: TokenKind, allowed: (s: Section) => boolean): { pid: string } | { page: Response } => {
    const pid = deps.tokens.peek(c.req.param('t') ?? '', kind, now())
    if (!pid) return { page: expired(c) }
    let section: Section
    try {
      section = deps.participants.get(pid).section
    } catch {
      return { page: expired(c) }
    }
    if (allowed(section)) return { pid }
    // Before the step the token is for: "not yet". After it: expired. Either way nothing changes.
    const early = kind === 'consent' ? section === 'awaiting_intake' || INTERVIEWING.has(section) : false
    return { page: early ? html(c, notYetPage(), 409) : expired(c) }
  }

  app.get('/about', (c) => c.html(aboutPage(deps.deleteBy, deps.publishedAt)))
  app.get('/healthz', (c) => c.text('ok'))

  // ---- intake ----
  const intakeOpen = (s: Section) => s === 'awaiting_intake'

  app.get('/intake/:t', (c) => {
    const r = lookup(c, 'intake', intakeOpen)
    return 'page' in r ? r.page : c.html(intakePage(c.req.query('as') === 'agent'))
  })

  app.post('/intake/:t', async (c) => {
    const r = lookup(c, 'intake', intakeOpen)
    if ('page' in r) return r.page
    const body = await readBody(c)
    if (!body) return html(c, invalidPage(), 400)
    const agent = body.is_agent === AGENT_ANSWER
    if (!agent && body.is_agent !== HUMAN_ANSWER) return html(c, invalidPage(), 400)
    // They switched the is_agent answer on the form they were shown: the fields are the other form's.
    // Show the form that matches their answer (token kept, nothing stored) instead of an error.
    const fits = (qs: IntakeQuestion[]) => Object.keys(body).every((k) => qs.some((q) => q.id === k))
    if (!fits(agent ? INTAKE_AGENT : INTAKE_HUMAN) && fits(agent ? INTAKE_HUMAN : INTAKE_AGENT)) return c.html(intakePage(agent))
    const checked = validateIntake(agent ? INTAKE_AGENT : INTAKE_HUMAN, body)
    if (!checked.ok) return html(c, checked.operator ? messagePage('Operator needed', COPY.agentNeedsOperator) : invalidPage(), 400)
    // Consume the token and write in one transaction: a second POST finds no token. The section is
    // re-checked after redeeming: sync better-sqlite3 means nothing can interleave inside this callback,
    // so this only matters if a future change makes the handler async between peek and redeem.
    const ok = deps.db.transaction(() => {
      const pid = deps.tokens.redeem(c.req.param('t') ?? '', 'intake', now())
      if (pid !== r.pid || deps.participants.get(pid).section !== 'awaiting_intake') return false
      deps.participants.setIntake(pid, checked.answers, agent)
      deps.participants.setSection(pid, 'warmup')
      deps.participants.touch(pid, now())
      return true
    })()
    if (!ok) return expired(c)
    fire(() => deps.kick(r.pid))
    return c.html(intakeDonePage())
  })

  // ---- consent ----
  // Open at awaiting_consent, and at done so "change" (which issues a consent link) works until publication.
  const consentOpen = (s: Section) => s === 'awaiting_consent' || (s === 'done' && (deps.publishedAt === null || now() < deps.publishedAt.getTime()))

  app.get('/consent/:t', (c) => {
    const r = lookup(c, 'consent', consentOpen)
    return 'page' in r ? r.page : c.html(consentPage())
  })

  app.post('/consent/:t', async (c) => {
    const r = lookup(c, 'consent', consentOpen)
    if ('page' in r) return r.page
    const body = await readBody(c)
    if (!body || Object.keys(body).some((k) => k !== 'tier' && k !== 'credit')) return html(c, invalidPage(), 400)
    const tier = body.tier
    const credit = body.credit
    if (typeof tier !== 'string' || !TIER_ORDER.includes(tier as Tier)) return html(c, invalidPage(), 400)
    if (credit !== undefined && credit !== '1') return html(c, invalidPage(), 400)
    if (credit === '1' && tier !== 'idgaf') return html(c, messagePage("That didn't work", 'Credit by handle is only available with "Whatever you want". Nothing was saved. Go back and untick it, or pick that choice.'), 400)
    const t = tier as Tier

    const ok = deps.db.transaction(() => {
      const pid = deps.tokens.redeem(c.req.param('t') ?? '', 'consent', now())
      if (pid !== r.pid) return false
      const before = deps.participants.get(pid)
      if (!consentOpen(before.section)) return false
      if (t === 'discard') {
        // Durable: if the process dies before the fired discard runs, the Loop's next tick finishes it.
        // (Participants.discard flags a re-export.)
        deps.participants.markDiscardPending(pid)
        return true
      }
      deps.participants.setTier(pid, t, credit === '1')
      // R8: a choice made after an export makes it stale. A different tier also invalidates the
      // analysis (re-derived under the new tier) and with it any approval and approve link.
      markReexportIfExported(deps.db)
      if (before.tier !== t) {
        deps.derived.clear(pid)
        deps.db.prepare('DELETE FROM meta WHERE key = ?').run(approvalSentKey(pid))
        deps.tokens.revoke(pid, 'approve')
        if (before.tier !== null) {
          // A fresh derivation gets fresh attempts (Task 13 caps them), but only for the first
          // MAX_TIER_CHANGE_RESETS changes: endless flipping can't buy endless model calls. After
          // that the attempts counter stands, and a participant past it stays uncoded (numbers only).
          const n = deps.db
            .prepare("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value")
            .get(tierChangesKey(pid)) as { value: string | number }
          if (Number(n.value) <= MAX_TIER_CHANGE_RESETS) deps.db.prepare('DELETE FROM meta WHERE key = ?').run(analysisAttemptsKey(pid))
        }
      }
      deps.participants.setSection(pid, 'done')
      // Inside the transaction: if the goodbye can't be queued, the choice isn't recorded and the link still works.
      deps.notify(
        pid,
        COPY.goodbye(t, {
          deleteBy: formatDate(deps.deleteBy),
          changeUntil: deps.publishedAt ? formatDate(deps.publishedAt) : undefined,
          credit: credit === '1',
        }),
      )
      return true
    })()
    if (!ok) return expired(c)
    deps.metrics.consented(t)
    if (t === 'discard') {
      fire(() => deps.discard(r.pid))
      return c.html(discardedPage())
    }
    return c.html(consentDonePage(t))
  })

  // ---- approve ----
  // Open while the participant is done, at quotes or above, with a coded row not yet approved, and
  // before publication (Review Focus 4: an approval after publication could never reach the report).
  const published = () => deps.publishedAt !== null && now() >= deps.publishedAt.getTime()
  const approvable = (pid: string): ApprovalItems | null => {
    const p = deps.participants.get(pid)
    return p.section === 'done' ? approvalItems(p.tier, deps.derived.get(pid)) : null
  }
  const approveLookup = (c: Context): { pid: string; items: ApprovalItems } | { page: Response } => {
    const pid = deps.tokens.peek(c.req.param('t') ?? '', 'approve', now())
    if (!pid) return { page: expired(c) }
    if (published()) return { page: html(c, approveClosedPage(), 410) }
    let items: ApprovalItems | null
    try {
      items = approvable(pid)
    } catch {
      return { page: expired(c) }
    }
    return items ? { pid, items } : { page: expired(c) }
  }

  app.get('/approve/:t', (c) => {
    const r = approveLookup(c)
    return 'page' in r ? r.page : c.html(approvePage(r.items))
  })

  app.post('/approve/:t', async (c) => {
    const r = approveLookup(c)
    if ('page' in r) return r.page
    const body = await readBody(c)
    if (!body || Object.keys(body).some((k) => k !== 'q' && k !== 'transcript' && k !== 'cut' && k !== 'check')) return html(c, invalidPage(), 400)
    if (body.check !== undefined && (r.items.summary === null || typeof body.check !== 'string' || !READING_CHECKS.includes(body.check as ReadingCheck))) return html(c, invalidPage(), 400)
    const check = body.check as ReadingCheck | undefined
    const qs = body.q === undefined ? [] : Array.isArray(body.q) ? body.q : [body.q]
    if (qs.some((q) => !/^\d{1,2}$/.test(q) || Number(q) >= r.items.quotes.length) || new Set(qs).size !== qs.length) return html(c, invalidPage(), 400)
    if (body.transcript !== undefined && (body.transcript !== '1' || r.items.transcript === null)) return html(c, invalidPage(), 400)
    if (body.cut !== undefined && (typeof body.cut !== 'string' || body.cut.length > MAX_CUT)) return html(c, invalidPage(), 400)
    const cutRaw = typeof body.cut === 'string' ? body.cut : ''
    const choice = { quotes: qs.map(Number), transcript: body.transcript === '1', cut: cutPhrases(cutRaw), check }
    // A cut that matches nothing they were shown would silently do nothing: ask again, keep the token, store nothing.
    const unmatched = unmatchedCuts(r.items, choice.cut)
    if (unmatched.length > 0) return html(c, approvePage(r.items, { unmatched, cut: cutRaw, quotes: choice.quotes, transcript: choice.transcript, check }), 422)

    // Redeem and write in one transaction, re-checking everything against the row as it is now.
    const stored = deps.db.transaction(() => {
      const pid = deps.tokens.redeem(c.req.param('t') ?? '', 'approve', now())
      if (pid !== r.pid || published()) return null
      const p = deps.participants.get(pid)
      const d = deps.derived.get(pid)
      if (p.section !== 'done' || !p.tier || !d || !approvalItems(p.tier, d)) return null
      const next = applyApproval(d, p.tier, choice)
      if (!deps.derived.replace(pid, next)) return null
      deps.db.prepare('DELETE FROM meta WHERE key = ?').run(approvalSentKey(pid))
      markReexportIfExported(deps.db)
      return next.approved!
    })()
    if (!stored) return expired(c)
    log.event('approval_recorded', { pid: pidTag(r.pid), quotes: stored.quotes.length, transcript: stored.transcript, cuts: choice.cut.length })
    return c.html(approveDonePage())
  })

  app.notFound((c) => c.text('Not found', 404))
  app.onError((e, c) => {
    log.error('web_error', e)
    return c.text('Something went wrong', 500)
  })
  return app
}
