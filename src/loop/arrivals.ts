import type Database from 'better-sqlite3'
import type { Budget } from '../budget.js'
import type { Chat, ChatEvent } from '../chat.js'
import type { Keyring } from '../crypto.js'
import { gate } from '../gate.js'
import { COPY } from '../guide/copy.js'
import { log } from '../log.js'
import type { Outbox, Outbound } from '../store/outbox.js'
import { AlreadyParticipating, pidTag, type Participants } from '../store/participants.js'
import type { InboundQueue } from './inbound.js'

/** How long a refused convo is remembered (in memory, by keyed hash) so it is never answered twice. */
export const REFUSED_TTL_MS = 60 * 60 * 1000
/** A message that fails to persist this many times in a row is skipped, so one bad row can't pin the cursor. */
export const MAX_PERSIST_FAILURES = 3

/** Per-drain bookkeeping: convos settled in this drain (refused, left, welcomed), so each gets one answer. */
export type Pass = { settled: Set<string>; arrived: Set<string> }

export type ArrivalDeps = {
  db: Database.Database
  chat: Chat
  participants: Participants
  budget: Budget
  keys: Keyring
  inbound: InboundQueue
  outbox: Outbox
  window: { opens: Date; closes: Date }
  copy: { aboutUrl: string; deleteBy: string }
  metrics?: { started(): void }
  linkFor: (pid: string, kind: Extract<Outbound, { link: string }>['link']) => string
  /** True while new interviews are paused by hand; people already in an interview are unaffected. */
  paused?: () => boolean
  /** Accounts let in by hand (the ALLOW file): past the account gate and the window's close; opening, pause and budget still apply. */
  allowed?: (did: string) => boolean
}

class PersistFailed extends Error {}

/**
 * Chat events → inbound rows and new participants. The DB is checked before anything else (R18): a
 * known sender's message is persisted; a level-triggered begin for a known participant is only
 * accepted. Unknown senders are checked in order: one-to-one convo, window open, not paused by hand, budget accepting
 * new interviews, account gate. Refused: the refusal copy, sent directly, then leave the convo, and
 * nothing is stored. The convo is remembered in memory (a keyed hash, for REFUSED_TTL_MS) so a failed
 * leave is retried without answering again. Accepted: create the participant, queue the welcome and
 * the intake link, accept.
 */
export class Arrivals {
  private readonly refused = new Map<string, { until: number; left: boolean; paused?: boolean }>()
  /** Consecutive persist failures per message (keyed hash of the message id, in memory). */
  private readonly persistFailures = new Map<string, number>()

  constructor(private readonly d: ArrivalDeps) {}

  /** Handle one page of events. False if a message couldn't be persisted: the caller keeps its cursor. */
  async handle(events: ChatEvent[], now: number, pass: Pass): Promise<boolean> {
    // A "paused" refusal is forgotten as soon as the pause lifts, so a retry then is welcomed.
    const paused = this.d.paused?.() ?? false
    for (const [k, v] of this.refused) if (v.until <= now || (v.paused && !paused)) this.refused.delete(k)
    for (const e of events) {
      if (e.kind !== 'message') continue
      try {
        await this.message(e, now, pass)
      } catch (err) {
        if (err instanceof PersistFailed) {
          const k = this.persistKey(e.messageId)
          const n = (this.persistFailures.get(k) ?? 0) + 1
          if (n >= MAX_PERSIST_FAILURES) {
            // Deterministic, most likely: skip it so everyone else's messages get through.
            this.persistFailures.delete(k)
            log.error('inbound_skipped', err.cause, { failures: n })
            continue
          }
          if (this.persistFailures.size > 1000) this.persistFailures.clear()
          this.persistFailures.set(k, n)
          log.error('persist_failed', err.cause)
          return false
        }
        log.error('chat_error', err)
      }
    }
    for (const e of events) {
      if (e.kind !== 'begin' || pass.settled.has(e.convoId)) continue
      try {
        await this.begun(e.convoId, now, pass)
      } catch (err) {
        log.error('chat_error', err)
      }
    }
    return true
  }

  async bestEffort(fn: () => Promise<unknown>): Promise<boolean> {
    try {
      await fn()
      return true
    } catch (err) {
      log.error('chat_error', err)
      return false
    }
  }

  private async message(e: Extract<ChatEvent, { kind: 'message' }>, now: number, pass: Pass): Promise<void> {
    if (await this.wasRefused(e.convoId, pass)) return
    if (pass.settled.has(e.convoId) && !pass.arrived.has(e.convoId)) return
    const p = this.d.participants.byDid(e.senderDid)
    if (!p) return this.arrival(e.convoId, e.senderDid, now, pass, e.messageId)
    if (pass.arrived.has(e.convoId)) {
      // More from the same drain as the welcome: the welcome answers them too.
      this.d.inbound.consume(p.id, e.messageId, now)
      return
    }
    if (this.d.participants.convoId(p.id) !== e.convoId) return this.stray(e.convoId, pass)
    let r
    // The loop guard times messages by when they were sent, not when this poll saw them.
    const sentAt = e.sentAt.getTime()
    try {
      r = this.d.inbound.persist(p.id, e.messageId, e.text, now, Number.isFinite(sentAt) ? sentAt : now)
    } catch (err) {
      throw new PersistFailed('persist', { cause: err })
    }
    if (this.persistFailures.size > 0) this.persistFailures.delete(this.persistKey(e.messageId))
    if (r === 'stored') log.event('inbound_received', { pid: pidTag(p.id) })
  }

  /** A begin event is level-triggered (R18): check the DB before any profile fetch, accept or welcome. */
  private async begun(convoId: string, now: number, pass: Pass): Promise<void> {
    if (await this.wasRefused(convoId, pass)) return
    const members = await this.d.chat.members(convoId)
    if (members.length !== 1) return this.leaveConvo(convoId, pass)
    const p = this.d.participants.byDid(members[0]!)
    if (p) {
      if (this.d.participants.convoId(p.id) === convoId) await this.bestEffort(() => this.d.chat.accept(convoId))
      return
    }
    return this.arrival(convoId, members[0]!, now, pass, null, true)
  }

  /** A refused convo seen again: only retry the leave if it failed; never answer or fetch the profile again. */
  private async wasRefused(convoId: string, pass: Pass): Promise<boolean> {
    const r = this.refused.get(this.refusedKey(convoId))
    if (!r) return false
    pass.settled.add(convoId)
    if (!r.left) r.left = await this.bestEffort(() => this.d.chat.leave(convoId))
    return true
  }

  private persistKey(messageId: string): string {
    return this.d.keys.lookupHash(`persist\n${messageId}`)
  }

  private refusedKey(convoId: string): string {
    return this.d.keys.lookupHash(`refused\n${convoId}`)
  }

  /** A participant's message in a convo that isn't their interview's: leave it unless it's one-to-one. */
  private async stray(convoId: string, pass: Pass): Promise<void> {
    pass.settled.add(convoId)
    if ((await this.d.chat.members(convoId)).length !== 1) await this.leaveConvo(convoId, pass)
  }

  /** Group convos (or empty ones) are not interviews: leave them. */
  private async leaveConvo(convoId: string, pass: Pass): Promise<void> {
    pass.settled.add(convoId)
    await this.bestEffort(() => this.d.chat.leave(convoId))
    log.event('group_left')
  }

  private async arrival(convoId: string, did: string, now: number, pass: Pass, messageId: string | null, membersChecked = false): Promise<void> {
    pass.settled.add(convoId)
    if (!membersChecked && (await this.d.chat.members(convoId)).length !== 1) return this.leaveConvo(convoId, pass)
    const { opens, closes } = this.d.window
    let refusal: string | null = null
    if (now < opens.getTime()) refusal = COPY.notOpenYet
    else if (this.d.paused?.()) refusal = COPY.paused
    else if (!this.d.budget.status(now).acceptingNew) refusal = COPY.closed
    else if (this.d.allowed?.(did)) log.event(now >= closes.getTime() ? 'late_allowed' : 'gate_allowed')
    else if (now >= closes.getTime()) refusal = COPY.closed
    // A profile failure is transient: no answer now; the request re-surfaces and is retried.
    else if (gate(await this.d.chat.profile(did), now) !== 'ok') refusal = COPY.gateRefused
    if (refusal !== null) {
      const text = refusal
      await this.bestEffort(() => this.d.chat.send(convoId, text))
      const left = await this.bestEffort(() => this.d.chat.leave(convoId))
      // "Not open yet" is forgotten when the window opens, so a retry then is welcomed.
      const until = refusal === COPY.notOpenYet ? Math.min(now + REFUSED_TTL_MS, opens.getTime()) : now + REFUSED_TTL_MS
      this.refused.set(this.refusedKey(convoId), { until, left, paused: refusal === COPY.paused })
      log.event(refusal === COPY.gateRefused ? 'refused_gate' : refusal === COPY.paused ? 'refused_paused' : 'refused_closed')
      return
    }
    let pid: string
    try {
      pid = this.d.db.transaction(() => {
        const id = this.d.participants.create(did, convoId, now).id
        this.d.outbox.enqueue(id, { text: COPY.welcome(this.d.copy) }, now)
        this.d.outbox.enqueue(id, { text: this.d.linkFor(id, 'intake') }, now)
        if (messageId !== null) this.d.inbound.consume(id, messageId, now)
        return id
      })()
    } catch (e) {
      if (e instanceof AlreadyParticipating) return
      throw e
    }
    pass.arrived.add(convoId)
    await this.bestEffort(() => this.d.chat.accept(convoId))
    this.d.metrics?.started()
    log.event('participant_started', { pid: pidTag(pid) })
  }
}
