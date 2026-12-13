// The DM loop: poll → persist inbound → run turns → drain the outbox. It ties the chat client, the
// engine, the stores and the budget together, and owns the gate, the queue, the window and the limits.
//
// Crash safety (Review Focus 2): every inbound message is persisted (sealed) before processing, keyed
// on message_id. A participant's unprocessed inbound is taken under a DB lease, joined into one
// engine.handle call, and Engine.apply writes the turns, the processed mark and the outbound rows in
// one transaction. A crash before apply leaves the lease to expire and the turn is recomputed; a crash
// after apply leaves rows in the outbox, which the drainer sends exactly once.
//
// Links: outbound `{link: kind}` entries are resolved to URLs by `linkFor` BEFORE apply, so the outbox
// stores the final text and a resend sends the same link. (The drainer resolves any link row it meets
// too, for rows enqueued elsewhere.)
//
// Never logs content: only event names and pidTag(id).

import type Database from 'better-sqlite3'
import type { Budget } from './budget.js'
import type { Chat, ChatEvent } from './chat.js'
import type { Keyring } from './crypto.js'
import type { Effects, Engine } from './engine.js'
import { gate } from './gate.js'
import { COPY } from './guide/copy.js'
import { SECTION_ORDER } from './guide/guide.js'
import { log } from './log.js'
import { InboundQueue } from './loop/inbound.js'
import { IDLE_MS, MAX_ACTIVE, Slots } from './loop/slots.js'
import { Outbox, type Outbound } from './store/outbox.js'
import { AlreadyParticipating, pidTag, type Participants } from './store/participants.js'

export type LinkKind = Extract<Outbound, { link: string }>['link']
export type LoopEngine = Pick<Engine, 'handle' | 'begin' | 'apply' | 'forceStrike'>

export type LoopDeps = {
  db: Database.Database
  chat: Chat
  engine: LoopEngine
  participants: Participants
  budget: Budget
  keys: Keyring
  window: { opens: Date; closes: Date; graceEnds: Date }
  /** For COPY.welcome: preformatted by the caller (R12). */
  copy: { aboutUrl: string; deleteBy: string }
  /** A fresh one-time URL for the participant (Task 11's Tokens). */
  linkFor: (pid: string, kind: LinkKind) => string
  clock?: () => number
}

export const TICK_MS = 5000
/** Participant turns per hour (§9); more waits in `inbound` until the hour rolls. */
export const TURNS_PER_HOUR = 30
const HOUR_MS = 60 * 60 * 1000
/** After a failed begin, wait this long before retrying (handle failures wait out their lease instead). */
const RETRY_MS = 2 * 60 * 1000
/** Pages of chat log drained per tick. */
const MAX_POLL_PAGES = 50
const CURSOR_KEY = 'loop:cursor'

/** Per-poll bookkeeping: convos settled this pass (refused, left, welcomed), so each gets one answer. */
type Pass = { settled: Set<string>; arrived: Set<string> }

export class Loop {
  private readonly inbound: InboundQueue
  private readonly outbox: Outbox
  private readonly slots: Slots
  private readonly clock: () => number
  private readonly retryAt = new Map<string, number>()
  private chain: Promise<unknown> = Promise.resolve()
  private timer: NodeJS.Timeout | undefined
  private busy = false

  constructor(private readonly d: LoopDeps) {
    this.inbound = new InboundQueue(d.db, d.participants, d.keys)
    this.outbox = new Outbox(d.db, d.participants, d.keys)
    this.slots = new Slots(d.db)
    this.clock = d.clock ?? Date.now
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      if (this.busy) return
      this.busy = true
      void this.tick(this.clock()).finally(() => (this.busy = false))
    }, TICK_MS)
  }

  async stop(): Promise<void> {
    clearInterval(this.timer)
    this.timer = undefined
    await this.chain
  }

  /** One poll plus processing. Ticks, kicks and discards run one at a time. */
  tick(now: number): Promise<void> {
    return this.serial(async () => {
      try {
        await this.poll(now)
      } catch (e) {
        log.error('chat_error', e)
      }
      await this.schedule(now)
      await Promise.all(this.inbound.ready(now).map((pid) => this.turn(pid, now)))
      await this.drain(now)
    })
  }

  /** After intake (R6): start the interview if a slot is free, else join the line. */
  kick(pid: string, now: number = this.clock()): Promise<void> {
    return this.serial(async () => {
      const p = this.d.participants.get(pid)
      if (p.section !== 'warmup' || p.queued) return
      if (this.slots.active(now, pid) >= MAX_ACTIVE || this.slots.queued().length > 0) {
        this.enqueueInLine(pid, now)
        return
      }
      await this.begin(pid, now)
    })
  }

  /** Queue a message for the participant (goodbye, nudges, approval requests). The next tick sends it. */
  notify(pid: string, text: string, now: number = this.clock()): void {
    this.outbox.enqueue(pid, { text }, now)
  }

  /** The one discard entry point (R5): best-effort leave of the DM thread, then delete everything. */
  discard(pid: string): Promise<void> {
    return this.serial(async () => {
      let convoId: string
      try {
        convoId = this.d.participants.convoId(pid)
      } catch {
        return // already gone
      }
      await this.bestEffort(() => this.d.chat.leave(convoId))
      this.d.participants.discard(pid)
      log.event('discarded', { pid: pidTag(pid) })
    })
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  // ---- polling and arrivals ----

  private async poll(now: number): Promise<void> {
    let cursor = this.meta(CURSOR_KEY)
    if (cursor === null) {
      // R18: a fresh database never replays retained history.
      cursor = await this.d.chat.seedCursor()
      this.setMeta(CURSOR_KEY, cursor)
      log.event('cursor_seeded')
    }
    for (let page = 0; page < MAX_POLL_PAGES; page++) {
      const r = await this.d.chat.pollLog(cursor)
      await this.events(r.events, now)
      // Persisted after the events are handled: a crash re-delivers them, and message_id dedupes.
      cursor = r.cursor
      this.setMeta(CURSOR_KEY, cursor)
      if (!r.more) break
    }
  }

  private async events(events: ChatEvent[], now: number): Promise<void> {
    const pass: Pass = { settled: new Set(), arrived: new Set() }
    for (const e of events) {
      if (e.kind !== 'message') continue
      try {
        await this.message(e, now, pass)
      } catch (err) {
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
  }

  private async message(e: Extract<ChatEvent, { kind: 'message' }>, now: number, pass: Pass): Promise<void> {
    if (pass.settled.has(e.convoId) && !pass.arrived.has(e.convoId)) return
    const p = this.d.participants.byDid(e.senderDid)
    if (!p) return this.arrival(e.convoId, e.senderDid, now, pass, e.messageId)
    if (pass.arrived.has(e.convoId)) {
      // More from the same poll as the welcome: the welcome answers them too.
      this.inbound.consume(p.id, e.messageId, now)
      return
    }
    if (this.d.participants.convoId(p.id) !== e.convoId) return this.stray(e.convoId, pass)
    if (this.inbound.persist(p.id, e.messageId, e.text, now) === 'stored') log.event('inbound_received', { pid: pidTag(p.id) })
  }

  /** A begin event is level-triggered (R18): check the DB before any profile fetch, accept or welcome. */
  private async begun(convoId: string, now: number, pass: Pass): Promise<void> {
    const members = await this.d.chat.members(convoId)
    if (members.length > 1) return this.leaveGroup(convoId, pass)
    if (members.length !== 1) return
    const p = this.d.participants.byDid(members[0]!)
    if (p) {
      if (this.d.participants.convoId(p.id) === convoId) await this.bestEffort(() => this.d.chat.accept(convoId))
      return
    }
    return this.arrival(convoId, members[0]!, now, pass, null, true)
  }

  /** A participant's message in a convo that isn't their interview's: leave it if it's a group. */
  private async stray(convoId: string, pass: Pass): Promise<void> {
    pass.settled.add(convoId)
    if ((await this.d.chat.members(convoId)).length > 1) await this.leaveGroup(convoId, pass)
  }

  private async leaveGroup(convoId: string, pass: Pass): Promise<void> {
    pass.settled.add(convoId)
    await this.bestEffort(() => this.d.chat.leave(convoId))
    log.event('group_left')
  }

  /**
   * Someone with no participant row. Checks in order: one-to-one convo, window open, budget accepting,
   * account gate. Refused: the refusal copy, sent directly, then leave the convo so the request doesn't
   * re-surface, and store nothing. Accepted: create the participant, queue welcome + intake link, accept.
   */
  private async arrival(convoId: string, did: string, now: number, pass: Pass, messageId: string | null, membersChecked = false): Promise<void> {
    pass.settled.add(convoId)
    if (!membersChecked && (await this.d.chat.members(convoId)).length > 1) return this.leaveGroup(convoId, pass)
    const { opens, closes } = this.d.window
    let refusal: string | null = null
    if (now < opens.getTime() || now >= closes.getTime() || !this.d.budget.status(now).acceptingNew) refusal = COPY.closed
    // A profile failure is transient: no answer now; the request re-surfaces and is retried.
    else if (gate(await this.d.chat.profile(did), now) !== 'ok') refusal = COPY.gateRefused
    if (refusal !== null) {
      await this.bestEffort(() => this.d.chat.send(convoId, refusal))
      await this.bestEffort(() => this.d.chat.leave(convoId))
      log.event(refusal === COPY.closed ? 'refused_closed' : 'refused_gate')
      return
    }
    let pid: string
    try {
      pid = this.d.db.transaction(() => {
        const id = this.d.participants.create(did, convoId, now).id
        this.outbox.enqueue(id, { text: COPY.welcome(this.d.copy) }, now)
        this.outbox.enqueue(id, { text: this.d.linkFor(id, 'intake') }, now)
        if (messageId !== null) this.inbound.consume(id, messageId, now)
        return id
      })()
    } catch (e) {
      if (e instanceof AlreadyParticipating) return
      throw e
    }
    pass.arrived.add(convoId)
    await this.bestEffort(() => this.d.chat.accept(convoId))
    log.event('participant_started', { pid: pidTag(pid) })
  }

  // ---- slots and turns ----

  /** Fill free slots FIFO (until GRACE_ENDS), then give everyone waiting for a first turn their begin. */
  private async schedule(now: number): Promise<void> {
    if (now < this.d.window.graceEnds.getTime()) {
      const free = MAX_ACTIVE - this.slots.active(now)
      for (const pid of this.slots.queued().slice(0, Math.max(0, free))) {
        this.d.participants.setQueued(pid, false)
        this.d.participants.touch(pid, now)
        log.event('participant_promoted', { pid: pidTag(pid) })
      }
    }
    await Promise.all(this.slots.awaitingBegin().map((pid) => this.begin(pid, now)))
  }

  private enqueueInLine(pid: string, now: number): void {
    this.d.db.transaction(() => {
      this.d.participants.setQueued(pid, true)
      this.d.participants.touch(pid, now)
      const position = this.slots.queued().indexOf(pid) + 1
      this.outbox.enqueue(pid, { text: COPY.queued(position) }, now)
    })()
    log.event('participant_queued', { pid: pidTag(pid) })
  }

  private async begin(pid: string, now: number): Promise<void> {
    if ((this.retryAt.get(pid) ?? 0) > now) return
    try {
      const e = await this.d.engine.begin(pid, now)
      this.d.engine.apply(pid, this.resolve(pid, e), [])
      this.retryAt.delete(pid)
    } catch (err) {
      this.retryAt.set(pid, now + RETRY_MS)
      log.error('turn_failed', err, { pid: pidTag(pid) })
    }
  }

  /** One turn for one participant: every unprocessed inbound message, joined, in one engine call. */
  private async turn(pid: string, now: number): Promise<void> {
    try {
      const p = this.d.participants.get(pid)
      // Waiting in line, or the first turn hasn't happened: the inbound waits.
      if (p.queued || (p.section === 'warmup' && this.slots.awaitingBegin().includes(pid))) return
      const afterGrace = now >= this.d.window.graceEnds.getTime()
      if (!afterGrace && SECTION_ORDER.includes(p.section) && now - p.lastActiveAt >= IDLE_MS && this.slots.active(now) >= MAX_ACTIVE) {
        this.enqueueInLine(pid, now) // back after giving up the slot, and it's busy
        return
      }
      if (this.inbound.turnsSince(pid, now - HOUR_MS) >= TURNS_PER_HOUR) {
        log.event('rate_limited', { pid: pidTag(pid) })
        return
      }
      const batch = this.inbound.take(pid, now)
      if (!batch) return
      const text = batch.map((m) => m.text).join('\n\n')
      const ids = batch.map((m) => m.id)
      // Never speculative (R17): this call may act ("yes" in strike redacts).
      const e = afterGrace ? await this.d.engine.forceStrike(pid, text, now) : await this.d.engine.handle(pid, text, now)
      if (e.discard) return await this.stopConfirmed(pid)
      // False: stale effects (already applied); send nothing.
      this.d.engine.apply(pid, this.resolve(pid, e), ids)
      this.inbound.release(pid)
      log.event('turn_sent', { pid: pidTag(pid) })
    } catch (err) {
      // The lease stays and expires: the retry waits LEASE_MS instead of hammering a failing model.
      log.error('turn_failed', err, { pid: pidTag(pid) })
    }
  }

  /**
   * "stop" confirmed (R17): the data goes first, so the confirmation can never outlive a failed
   * discard. COPY.stopDone is then sent directly (the outbox went with the data), and the convo is left
   * last, because a bot that has left a convo can no longer send to it.
   */
  private async stopConfirmed(pid: string): Promise<void> {
    const convoId = this.d.participants.convoId(pid)
    this.d.participants.discard(pid)
    this.retryAt.delete(pid)
    log.event('discarded', { pid: pidTag(pid) })
    await this.bestEffort(() => this.d.chat.send(convoId, COPY.stopDone))
    await this.bestEffort(() => this.d.chat.leave(convoId))
  }

  private resolve(pid: string, e: Effects): Effects {
    if (!e.outbound.some((o) => 'link' in o)) return e
    return { ...e, outbound: e.outbound.map((o) => ('link' in o ? { text: this.d.linkFor(pid, o.link) } : o)) }
  }

  // ---- outbox ----

  /**
   * Send unsent rows, oldest first. Each row is re-read right before its send, so nothing unsent is
   * held across an await; a row that vanished meanwhile (strike "yes", discard) is skipped. A failed
   * send stops that participant's drain for this pass, keeping order.
   */
  private async drain(now: number): Promise<void> {
    for (const pid of this.outbox.pending()) {
      let convoId: string
      try {
        convoId = this.d.participants.convoId(pid)
      } catch {
        continue
      }
      for (let row = this.next(pid); row; row = this.next(pid)) {
        const text = 'text' in row.item ? row.item.text : this.d.linkFor(pid, row.item.link)
        try {
          await this.d.chat.send(convoId, text)
        } catch (err) {
          log.error('chat_error', err, { pid: pidTag(pid) })
          break
        }
        this.outbox.markSent(row.id, now)
      }
    }
  }

  private next(pid: string): ReturnType<Outbox['next']> {
    try {
      return this.outbox.next(pid)
    } catch {
      return null // the participant was discarded mid-drain
    }
  }

  private async bestEffort(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn()
    } catch (err) {
      log.error('chat_error', err)
    }
  }

  private meta(key: string): string | null {
    return (this.d.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null
  }

  private setMeta(key: string, value: string): void {
    this.d.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }
}
