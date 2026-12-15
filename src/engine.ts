// The interview state machine. Code, never the model, decides section transitions and the path to
// consent: the model's sidecar can only ask to finish the current section, which advances exactly
// one step along SECTION_ORDER and never past strike. Only the strike flow reaches awaiting_consent.
//
// handle()/begin() compute (one model call, no writes); apply() writes everything in one
// transaction (R4) and refuses to apply the same effects twice. The one exception is the strike
// confirmation: Transcript.redact runs VACUUM, which can't run in a transaction, so it runs in
// handle() on "yes". It is idempotent: a retry finds the quotes gone and rejects them.

import type Database from 'better-sqlite3'
import { approvalSentKey } from './analysis/approval.js'
import { costUsd, type Budget } from './budget.js'
import type { Keyring } from './crypto.js'
import { validateCaptured } from './engine/fields.js'
import { EngineState, type Span } from './engine/state.js'
import { excerptMessages, graphemes, splitForDm } from './engine/text.js'
import { COPY } from './guide/copy.js'
import { CARDS, deal } from './guide/deck.js'
import { PART_NAMES, SECTION_ORDER, sectionBrief, STIMULUS_PARAGRAPH } from './guide/guide.js'
import type { InterviewModel } from './model.js'
import { Outbox, type Outbound } from './store/outbox.js'
import type { Participant, Participants } from './store/participants.js'
import type { Role, Transcript, Turn } from './store/transcript.js'
import type { CapturedFields, Section } from './types.js'

export type { Outbound }

export type NewTurn = { role: Role; text: string; section: Section }

/**
 * What one inbound message (or begin) does. R4's shape, plus:
 * - `now`: the time used throughout (turn timestamps, spend day, processed_at);
 * - `stopAt`: set (a time) or clear (null) the pending "stop" confirmation;
 * - `pendingStrike`: set or clear the strike spans awaiting "yes";
 * - `begin`: these are begin()'s effects (apply refuses them once the transcript has turns).
 * Turns not yet stored are referred to by provisional ids: turns[i] is -(i + 1). The model sees those
 * ids in strike (R13 labels), so a span may cut the very message that describes the cut; apply()
 * maps them to real ids.
 */
export type Effects = {
  now: number
  turns: NewTurn[]
  section?: Section
  fields?: Partial<CapturedFields>
  dealt?: string[]
  spendUsd?: number
  outbound: Outbound[]
  deferred?: boolean
  discard?: boolean
  stopAt?: number | null
  pendingStrike?: Span[] | null
  begin?: boolean
  /** A strike was confirmed and redacted in handle(): the loop clears anything derived from past messages. */
  struck?: boolean
  /** Not participant activity (a stop handled while held): keep last_active_at, which is their place in line. */
  noTouch?: boolean
}

export type EngineDeps = {
  db: Database.Database
  participants: Participants
  transcript: Transcript
  budget: Budget
  model: InterviewModel
  keys: Keyring
  /** config.publishedAt: "change" works until then (null: not yet published). */
  publishedAt: Date | null
  rng?: () => number
}

const STOP_WINDOW_MS = 10 * 60 * 1000
/**
 * Model calls allowed in the strike section. Strike runs past the per-participant ceiling (cuts must
 * stay possible), so this bounds it instead; then the participant goes on to consent.
 */
export const STRIKE_MAX_CALLS = 12
const STRUCK = '[struck]'
/**
 * A model reply longer than this is cut at a sentence boundary before it is stored or sent (§9: a cap
 * on reply length, so another bot can't be fed walls of text). About one DM and a bit.
 */
export const REPLY_MAX_GRAPHEMES = 1200
/** Whole-message command form: trimmed, lowercased, trailing punctuation dropped ("Stop." is stop). */
export const normalize = (text: string): string => text.trim().toLowerCase().replace(/[\s\p{P}]+$/u, '')

/**
 * `reply` cut to at most REPLY_MAX_GRAPHEMES: after the last sentence end that fits, else at the last
 * word with an ellipsis, else hard.
 */
export function capReply(reply: string, max = REPLY_MAX_GRAPHEMES): string {
  const g = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(reply)].map((x) => x.segment)
  if (g.length <= max) return reply
  const head = g.slice(0, max).join('')
  let end = -1
  for (const m of head.matchAll(/[.!?…]["'”’)\]]*(?=\s|$)/gu)) end = m.index + m[0].length
  if (end > 0) return head.slice(0, end)
  const word = g.slice(0, max - 1).join('')
  const at = word.search(/\s+\S*$/u)
  return (at > 0 ? word.slice(0, at) : word) + '…'
}
const YES = new Set(['yes', 'y', 'yep', 'yeah', 'yup', 'sure', 'ok', 'okay', 'do it', 'please'])
const NO = new Set(['no', 'n', 'nope', 'not that'])
/** An answer to the strike confirmation, tolerant of punctuation, emoji and "yes, …"; null if neither. */
function confirmation(text: string): 'yes' | 'no' | null {
  const raw = text.trim().toLowerCase()
  if (raw.startsWith('👍')) return 'yes'
  const w = raw.replace(/[\s\p{P}\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]+$/u, '')
  if (YES.has(w) || /^yes\b/.test(w)) return 'yes'
  return NO.has(w) ? 'no' : null
}
const PRE_STRIKE = SECTION_ORDER.slice(0, SECTION_ORDER.indexOf('strike'))
/** In strike with no cut pending, these (normalized) end the section and send the consent link. */
const NOTHING_TO_CUT = new Set(['nothing', 'done', 'no', 'nope', 'nah', 'none', 'nothing else', 'all good', 'link'])

const say = (text: string): Outbound[] => splitForDm(text).map((t) => ({ text: t }))

export class Engine {
  private readonly state: EngineState
  private readonly outbox: Outbox
  private readonly rng: () => number

  constructor(private readonly d: EngineDeps) {
    this.state = new EngineState(d.db, d.participants, d.keys)
    this.outbox = new Outbox(d.db, d.participants, d.keys)
    this.rng = d.rng ?? Math.random
  }

  /** The first model turn after intake. A no-op once the interview has started. */
  async begin(pid: string, now: number): Promise<Effects> {
    const p = this.d.participants.get(pid)
    const none: Effects = { now, turns: [], outbound: [] }
    if ((p.section !== 'awaiting_intake' && p.section !== 'warmup') || this.d.transcript.all(pid).length > 0) return none
    // R23: no first turn once interviews are closed (the loop tells them and discards: acceptingNew closed first).
    if (!this.d.budget.status(now).interviewsOpen) return none
    if (!this.d.budget.status(now).dailyOpen) return { ...none, deferred: true, outbound: [{ text: COPY.backTomorrow }] }
    const turns: NewTurn[] = [{ role: 'system', text: this.brief('warmup', p), section: 'warmup' }]
    const r = await this.call([], turns, 'warmup', now)
    turns.push({ role: 'interviewer', text: r.reply, section: 'warmup' })
    return { now, begin: true, turns, section: 'warmup', fields: validateCaptured(r.captured, p.dealt), spendUsd: r.spendUsd, outbound: say(r.reply) }
  }

  async handle(pid: string, text: string, now: number): Promise<Effects> {
    const p = this.d.participants.get(pid)
    const cmd = normalize(text)
    const stopAt = this.state.stopAt(pid)
    if (cmd === 'stop') {
      if (stopAt !== null && now - stopAt <= STOP_WINDOW_MS) return { now, turns: [], outbound: [{ text: COPY.stopDone }], discard: true }
      return { now, turns: [], outbound: [{ text: COPY.stopConfirm }], stopAt: now }
    }
    const e = await this.route(p, text, cmd, now)
    return stopAt !== null ? { ...e, stopAt: null } : e
  }

  /**
   * After GRACE_ENDS (the loop decides when): a message in a pre-strike section goes straight to
   * strike, with no model call. "stop" still works, and other sections behave as in handle().
   * `text` null (no message: the loop moving a waiting participant along) sends just the strike prompt.
   */
  async forceStrike(pid: string, text: string | null, now: number): Promise<Effects> {
    const p = this.d.participants.get(pid)
    if (!PRE_STRIKE.includes(p.section)) return text === null ? { now, turns: [], outbound: [] } : this.handle(pid, text, now)
    if (text !== null && normalize(text) === 'stop') return this.handle(pid, text, now)
    const e = toStrike(p.section, text, now)
    return this.state.stopAt(pid) !== null ? { ...e, stopAt: null } : e
  }

  private async route(p: Participant, text: string, cmd: string, now: number): Promise<Effects> {
    const reply = (o: Outbound): Effects => ({ now, turns: [], outbound: [o] })
    switch (p.section) {
      case 'awaiting_intake':
        return reply({ link: 'intake' })
      case 'awaiting_consent':
        return reply({ link: 'consent' })
      case 'done': {
        const open = this.d.publishedAt === null || now < this.d.publishedAt.getTime()
        // COPY.approvalRequest promises a fresh link on "link" while the approval is outstanding.
        if (cmd === 'link' && open && this.d.db.prepare('SELECT 1 FROM meta WHERE key = ?').get(approvalSentKey(p.id))) return reply({ link: 'approve' })
        if (cmd !== 'change') return reply({ text: COPY.doneHelp })
        return open ? reply({ link: 'consent' }) : reply({ text: COPY.changeAfterPublish })
      }
    }
    if (cmd === 'pause') return reply({ text: COPY.pauseAck })
    if (p.section === 'strike') return this.strike(p, text, cmd, now)
    if (cmd === 'link') return reply({ text: COPY.noLinkNow })
    return this.interview(p, text, cmd === 'skip', now)
  }

  private async interview(p: Participant, text: string, skip: boolean, now: number): Promise<Effects> {
    const s = p.section
    const history = this.d.transcript.all(p.id)
    const turns: NewTurn[] = [{ role: 'participant', text, section: s }]
    const bud = this.d.budget.participant(p.id, p.isAgent)
    const status = this.d.budget.status(now)
    // At the participant's ceiling, or (R23) the study's interview hard stop: straight to strike, code-sent.
    if (bud.atCeiling || !status.interviewsOpen) return toStrike(s, text, now)
    if (!status.dailyOpen) return this.deferred(now)
    if (this.briefDue(history, s)) turns.push({ role: 'system', text: this.brief(s, p), section: s })
    if (bud.shouldWrapUp && !history.some((t) => t.role === 'system' && t.text === COPY.wrapUp)) turns.push({ role: 'system', text: COPY.wrapUp, section: s })
    if (skip) turns.push({ role: 'system', text: COPY.skipNote, section: s })

    const r = await this.call(history, turns, s, now)
    turns.push({ role: 'interviewer', text: r.reply, section: s })
    // skipAck goes out first but isn't stored: between the participant turn and the skip note it would break R15.
    const outbound: Outbound[] = [...(skip ? [{ text: COPY.skipAck }] : []), ...say(r.reply)]
    const e: Effects = { now, turns, outbound, spendUsd: r.spendUsd, fields: validateCaptured(r.captured, p.dealt) }
    if (!r.sectionDone) return e

    const next = PRE_STRIKE.includes(s) ? SECTION_ORDER[SECTION_ORDER.indexOf(s) + 1]! : s
    if (next === s) return e
    e.section = next
    const sendCopy = (t: string) => {
      turns.push({ role: 'interviewer', text: t, section: next })
      outbound.push(...say(t))
    }
    if (next !== 'strike') {
      // Not stored: a code-sent status line, like skipAck (the next part's own copy, below, is stored).
      outbound.push({ text: COPY.progress(SECTION_ORDER.indexOf(s) + 1, PART_NAMES[next]!, next !== 'stimulus' && next !== 'edgy') })
    }
    if (next === 'stimulus') sendCopy(STIMULUS_PARAGRAPH)
    if (next === 'edgy') {
      if (p.dealt.length === 0) e.dealt = deal(this.d.participants.dealtCounts(), this.rng).map((c) => c.id)
      sendCopy(COPY.edgyReminder)
    }
    if (next === 'strike') sendCopy(COPY.strikePrompt)
    return e
  }

  private async strike(p: Participant, text: string, cmd: string, now: number): Promise<Effects> {
    const pending = this.state.strike(p.id)
    const pair = (t: string): NewTurn[] => [
      { role: 'participant', text, section: 'strike' },
      { role: 'interviewer', text: t, section: 'strike' },
    ]
    const toConsent = (pre: Outbound[] = []): Effects => ({ now, turns: [], section: 'awaiting_consent', outbound: [...pre, { link: 'consent' }], pendingStrike: null })
    if (pending) {
      const answer = confirmation(text)
      if (answer === 'yes') {
        // Every outbox row may quote the struck words (the excerpts did, sent or still queued), and the
        // participant has answered them: drop them all so redact's VACUUM scrubs them too.
        this.outbox.deleteAll(p.id)
        this.d.transcript.redact(p.id, pending)
        return { now, turns: pair(COPY.strikeDone), outbound: say(COPY.strikeDone), pendingStrike: null, struck: true }
      }
      if (answer === 'no') return { now, turns: pair(COPY.strikeAgain), outbound: say(COPY.strikeAgain), pendingStrike: null }
      // Anything else, "done" included, gets the question again: a pending cut is never dropped silently.
      return { now, turns: [], outbound: excerptMessages(pending.map((x) => x.quote)).map((t) => ({ text: t })) }
    }
    // Only the participant's own word ends strike (a sidecar never does); "link" asks for the next page.
    if (NOTHING_TO_CUT.has(cmd)) return toConsent()

    const history = this.d.transcript.all(p.id)
    const fixed = new Set<string>([COPY.strikePrompt, COPY.strikeDone, COPY.strikeAgain])
    const calls = history.filter((t) => t.section === 'strike' && t.role === 'interviewer' && !fixed.has(t.text)).length
    const status = this.d.budget.status(now)
    // R23: past the interview hard stop, strike makes no model calls either: on to consent.
    if (calls >= STRIKE_MAX_CALLS || !status.interviewsOpen) return toConsent([{ text: COPY.strikeLimit }])
    if (!status.dailyOpen) return this.deferred(now)
    const turns: NewTurn[] = [{ role: 'participant', text, section: 'strike' }]
    if (this.briefDue(history, 'strike')) turns.push({ role: 'system', text: this.brief('strike', p), section: 'strike' })
    const r = await this.call(history, turns, 'strike', now)
    turns.push({ role: 'interviewer', text: r.reply, section: 'strike' })
    const spans = validSpans(r.strikeSpans, [...history, ...provisional(turns, now)])
    // No cut proposed: say, in code, how to move on (not stored, like the excerpts).
    if (spans.length === 0) return { now, turns, outbound: [...say(r.reply), { text: COPY.strikeNext }], spendUsd: r.spendUsd, pendingStrike: null }
    const outbound = [...say(r.reply), ...excerptMessages(spans.map((x) => x.quote)).map((t) => ({ text: t }))]
    // The excerpts are sent but not stored as turns, so the transcript gains no extra copy to strike.
    return { now, turns, outbound, spendUsd: r.spendUsd, pendingStrike: spans }
  }

  private deferred(now: number): Effects {
    return { now, turns: [], outbound: [{ text: COPY.backTomorrow }], deferred: true }
  }

  /** A section's brief is due until a system turn for that section exists; it's always the first one. */
  private briefDue(history: Turn[], s: Section): boolean {
    return !history.some((t) => t.role === 'system' && t.section === s)
  }

  private brief(s: Section, p: Participant): string {
    return sectionBrief(s, { isAgent: p.isAgent, dealt: CARDS.filter((c) => p.dealt.includes(c.id)) })
  }

  private async call(history: Turn[], turns: NewTurn[], section: Section, now: number) {
    const res = await this.d.model.turn({ history: [...history, ...provisional(turns, now)], section })
    const sc: Record<string, unknown> = typeof res.sidecar === 'object' && res.sidecar !== null ? (res.sidecar as Record<string, unknown>) : {}
    return {
      reply: typeof res.reply === 'string' && res.reply.trim() ? capReply(res.reply) : COPY.modelGlitch,
      sectionDone: sc.sectionDone === true,
      captured: sc.captured,
      strikeSpans: sc.strikeSpans,
      spendUsd: res.usage ? costUsd(res.usage) : 0,
    }
  }

  /**
   * Apply `e` in one transaction. Returns false, writing nothing, if these effects are stale: an
   * inbound message was already processed (or is gone), or begin's effects meet a started transcript.
   * Discard effects write nothing: the loop sends e.outbound directly, then Loop.discard (R5), whose
   * Participants.discard also clears the engine's meta state. A crash in between just discards on retry.
   */
  apply(pid: string, e: Effects, inboundIds: number[]): boolean {
    const { db, participants, transcript, budget } = this.d
    if (e.discard) return true
    return db.transaction((): boolean => {
      if (inboundIds.length) {
        const q = `SELECT COUNT(*) AS n FROM inbound WHERE participant_id = ? AND processed_at IS NULL AND id IN (${inboundIds.map(() => '?').join(',')})`
        if ((db.prepare(q).get(pid, ...inboundIds) as { n: number }).n !== new Set(inboundIds).size) return false
      }
      if (e.begin && db.prepare('SELECT 1 FROM turns WHERE participant_id = ? LIMIT 1').get(pid)) return false
      if (e.stopAt !== undefined) this.state.setStopAt(pid, e.stopAt)
      const dek = participants.dataKey(pid)
      if (e.deferred) {
        const day = budget.day(e.now)
        if (this.state.backTomorrowDay(pid) !== day) {
          for (const o of e.outbound) this.outbox.enqueue(pid, o, e.now, dek)
          this.state.setBackTomorrowDay(pid, day)
        }
        return true
      }
      const ids = new Map<number, number>()
      e.turns.forEach((t, i) => ids.set(-(i + 1), transcript.append(pid, t.role, t.text, t.section, e.now)))
      if (e.section) participants.setSection(pid, e.section)
      if (e.fields && Object.keys(e.fields).length) participants.setFields(pid, e.fields)
      if (e.dealt) participants.setDealt(pid, e.dealt)
      if (e.spendUsd) budget.record(pid, e.spendUsd, e.now)
      if (e.pendingStrike !== undefined) {
        this.state.setStrike(pid, e.pendingStrike && e.pendingStrike.map((s) => ({ ...s, turnId: s.turnId < 0 ? ids.get(s.turnId)! : s.turnId })))
      }
      if (!e.noTouch) participants.touch(pid, e.now)
      // The transcript now holds the canonical copy; empty the inbound copy so redaction can reach every copy.
      const mark = db.prepare('UPDATE inbound SET processed_at = ?, sealed = zeroblob(0) WHERE id = ? AND participant_id = ?')
      for (const id of inboundIds) mark.run(e.now, id, pid)
      for (const o of e.outbound) this.outbox.enqueue(pid, o, e.now, dek)
      return true
    })()
  }
}

/** The participant's message in section `s`, then the strike prompt: straight to strike (ceiling, or after grace). */
function toStrike(s: Section, text: string | null, now: number): Effects {
  const turns: NewTurn[] = [
    ...(text === null ? [] : [{ role: 'participant' as const, text, section: s }]),
    { role: 'interviewer', text: COPY.strikePrompt, section: 'strike' },
  ]
  return { now, turns, section: 'strike', outbound: say(COPY.strikePrompt) }
}

/** Unsaved turns as the model sees them, with provisional ids -(i + 1). */
function provisional(turns: NewTurn[], now: number): Turn[] {
  return turns.map((t, i) => ({ id: -(i + 1), ...t, at: now }))
}

/**
 * Spans that quote a participant turn verbatim, at least 3 graphemes long and not a fragment of the
 * marker, deduplicated; anything else is dropped.
 */
function validSpans(raw: unknown, history: Turn[]): Span[] {
  if (!Array.isArray(raw)) return []
  const byId = new Map(history.filter((t) => t.role === 'participant').map((t) => [t.id, t.text]))
  const seen = new Set<string>()
  const out: Span[] = []
  for (const s of raw as { turnId?: unknown; quote?: unknown }[]) {
    if (!s || typeof s.turnId !== 'number' || typeof s.quote !== 'string' || graphemes(s.quote.trim()) < 3 || STRUCK.includes(s.quote)) continue
    const t = byId.get(s.turnId)
    const k = JSON.stringify([s.turnId, s.quote])
    if (t === undefined || !t.includes(s.quote) || seen.has(k)) continue
    seen.add(k)
    out.push({ turnId: s.turnId, quote: s.quote })
  }
  return out
}
