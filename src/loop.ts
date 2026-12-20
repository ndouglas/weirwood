// The DM loop: poll → persist inbound → run turns → drain the outbox. It ties the chat client, the
// engine, the stores and the budget together, and owns the gate, the queue, the window and the limits.
//
// Crash safety (Review Focus 2): every inbound message is persisted (sealed) before processing, keyed
// on message_id, and the poll cursor only advances past messages that were persisted. A participant's
// unprocessed inbound is taken under a DB lease, joined into one engine.handle call, and Engine.apply
// writes the turns, the processed mark and the outbound rows in one transaction. A crash before apply
// leaves the lease to expire and the turn is recomputed; a crash after apply leaves rows in the
// outbox, which the drainer sends exactly once.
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
import type { MetricsSink } from './metrics.js'
import { normalize, type Effects, type Engine } from './engine.js'
import { graphemes } from './engine/text.js'
import { COPY } from './guide/copy.js'
import { SECTION_ORDER } from './guide/guide.js'
import { log } from './log.js'
import { Arrivals, type Pass } from './loop/arrivals.js'
import { InboundQueue } from './loop/inbound.js'
import { IDLE_MS, MAX_ACTIVE, Slots } from './loop/slots.js'
import { Outbox, type Outbound } from './store/outbox.js'
import { NoSuchParticipant, pidTag, type Participants } from './store/participants.js'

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
  /** Counters for /metrics (Task 11). */
  metrics?: MetricsSink
  /** True while new interviews are paused by hand (the PAUSE_NEW file): new senders are refused politely. */
  paused?: () => boolean
  /** Interviews allowed at once right now (the MAX_ACTIVE file); default MAX_ACTIVE. Read on every check, so no restart. */
  maxActive?: () => number
  /** Accounts let in past the account gate by hand (the ALLOW file). Read on every arrival. */
  allowed?: (did: string) => boolean
}

/** What the lifecycle may do, handed out only inside the Loop's serial chain (see Loop.exclusive). */
export type LifecycleOps = {
  started(pid: string): boolean
  /** Unprocessed inbound waits for the tick; lifecycle leaves that participant to it. */
  hasPendingInbound(pid: string): boolean
  /** With `unlessDone`, the done check and the delete happen with no await between (a web consent POST can't slip in). */
  discard(pid: string, farewell: string, unlessDone?: boolean): Promise<void>
  /** Move a pre-strike participant into strike via the engine (no model call). False if it threw. */
  strike(pid: string, now: number): Promise<boolean>
  nudged(pid: string): boolean
  /** The one mid-window reminder (separate from the closing nudge). */
  reminded(pid: string): boolean
  /** Enqueue the reminder and record it, in one transaction. */
  remind(pid: string, text: string, now: number): void
  /** Enqueue the texts (plus a fresh consent link if asked) and record the nudge, in one transaction. */
  nudge(pid: string, texts: string[], now: number, withConsentLink: boolean): void
}

export const TICK_MS = 5000
/** Participant turns per hour (§9); more waits in `inbound` until the hour rolls. */
export const TURNS_PER_HOUR = 120
/** Joined text per turn; later messages wait for the next turn. At least one message is always taken. */
export const MAX_TURN_GRAPHEMES = 4000
const HOUR_MS = 60 * 60 * 1000
/** After a failed begin, wait this long before retrying. */
const RETRY_MS = 2 * 60 * 1000
const MIN_MS = 60 * 1000
/** After the n-th consecutive failed turn, wait min(2^n minutes, this) before retrying the participant. */
const MAX_BACKOFF_MS = 30 * MIN_MS
/** After this many consecutive failed turns, stop retrying until a new message arrives. */
const MAX_FAILURES = 5
/** Pages of chat log drained per tick. */
const MAX_POLL_PAGES = 50
const CURSOR_KEY = 'loop:cursor'
const PRE_STRIKE = SECTION_ORDER.slice(0, SECTION_ORDER.indexOf('strike'))
const nudgedKey = (pid: string) => `loop:nudged:${pid}`
const remindedKey = (pid: string) => `loop:reminded:${pid}`
const admittedKey = (pid: string) => `loop:admitted:${pid}`

export class Loop {
  private readonly inbound: InboundQueue
  private readonly outbox: Outbox
  private readonly slots: Slots
  private readonly arrivals: Arrivals
  private readonly clock: () => number
  private readonly retryAt = new Map<string, number>()
  /** Consecutive failed turns per participant (in memory: a restart retries once, under the lease). */
  private readonly failures = new Map<string, { n: number; until: number; abandoned: boolean; lastId: number }>()
  /** Daily cap reached: the participant's turn waits until the next local midnight. */
  private readonly holdUntil = new Map<string, number>()
  /** Log state transitions only: participants currently rate-limited, and those whose sends are failing. */
  private readonly limited = new Set<string>()
  private readonly sendFailing = new Set<string>()
  private chain: Promise<unknown> = Promise.resolve()
  private timer: NodeJS.Timeout | undefined
  private busy = false

  constructor(private readonly d: LoopDeps) {
    this.outbox = new Outbox(d.db, d.participants, d.keys)
    this.inbound = new InboundQueue(d.db, d.participants, d.keys, this.outbox)
    this.slots = new Slots(d.db)
    this.arrivals = new Arrivals({ ...d, inbound: this.inbound, outbox: this.outbox })
    this.clock = d.clock ?? Date.now
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      if (this.busy) return
      this.busy = true
      this.tick(this.clock())
        .catch((e: unknown) => log.error('turn_failed', e))
        .finally(() => (this.busy = false))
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
      // Finish discards the consent page recorded but a crash interrupted.
      // One failure (busy checkpoint, VACUUM, DB error) must not block the rest of the tick.
      for (const pid of this.d.participants.pendingDiscards()) {
        try {
          try {
            this.d.participants.get(pid)
          } catch (e) {
            if (!(e instanceof NoSuchParticipant)) throw e // keep the marker: retried next tick
            this.d.participants.clearDiscardPending(pid) // orphaned marker: the row is already gone
            continue
          }
          await this.discardNow(pid, COPY.stopDone)
        } catch (e) {
          log.error('turn_failed', e, { pid: pidTag(pid) })
        }
      }
      let polled = true
      try {
        await this.poll(now)
      } catch (e) {
        polled = false
        log.error('chat_error', e)
      }
      await this.schedule(now)
      // One participant's failure (or slow model call) must not hold up the others: each turn is
      // isolated, and each participant's replies go out as soon as their own turn is done.
      await Promise.all(
        this.inbound.ready(now).map(async (pid) => {
          try {
            await this.turn(pid, now)
          } catch (e) {
            log.error('turn_failed', e, { pid: pidTag(pid) })
          }
          await this.drainOne(pid, now)
        }),
      )
      await this.drain(now)
      if (polled) this.d.metrics?.tickSucceeded?.(now)
    })
  }

  /** After intake (R6): start the interview if a slot is free, else join the line. */
  kick(pid: string, now: number = this.clock()): Promise<void> {
    return this.serial(() => this.admit(pid, now))
  }

  /** Queue a message for the participant (goodbye, nudges, approval requests). The next tick sends it. */
  notify(pid: string, text: string, now: number = this.clock()): void {
    this.outbox.enqueue(pid, { text }, now)
  }

  /**
   * Queue several messages in one transaction, resolving any `{link}` to a fresh URL first (as run()
   * does), so the outbox stores the final text. `also` runs in the same transaction (e.g. a marker).
   */
  notifyItems(pid: string, items: Outbound[], now: number = this.clock(), also?: () => void): void {
    this.d.db.transaction(() => {
      for (const o of items) this.outbox.enqueue(pid, 'link' in o ? { text: this.d.linkFor(pid, o.link) } : o, now)
      also?.()
    })()
  }

  /** The one discard entry point (R5): delete everything, send the farewell, then best-effort leave the DM thread. */
  discard(pid: string, farewell: string = COPY.stopDone): Promise<void> {
    return this.serial(() => this.discardNow(pid, farewell))
  }

  /** Run `fn` inside the serial chain, so it never interleaves with a tick, kick or discard. */
  exclusive<T>(fn: (ops: LifecycleOps) => Promise<T>): Promise<T> {
    const ops: LifecycleOps = {
      started: (pid) => this.slots.started(pid),
      hasPendingInbound: (pid) => this.inbound.pending(pid),
      discard: (pid, farewell, unlessDone) => this.discardNow(pid, farewell, unlessDone),
      strike: async (pid, now) => (await this.run(pid, now, () => this.d.engine.forceStrike(pid, null, now), [])) !== 'failed',
      nudged: (pid) => this.meta(nudgedKey(pid)) !== null,
      reminded: (pid) => this.meta(remindedKey(pid)) !== null,
      remind: (pid, text, now) =>
        this.d.db.transaction(() => {
          this.outbox.enqueue(pid, { text }, now)
          this.setMeta(remindedKey(pid), '1')
        })(),
      nudge: (pid, texts, now, withConsentLink) =>
        this.d.db.transaction(() => {
          for (const text of texts) this.outbox.enqueue(pid, { text }, now)
          if (withConsentLink) this.outbox.enqueue(pid, { text: this.d.linkFor(pid, 'consent') }, now)
          this.setMeta(nudgedKey(pid), '1')
        })(),
    }
    return this.serial(() => fn(ops))
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  /**
   * The single discard path. The data goes first, so a farewell can never outlive a failed discard
   * (R17 as amended). The farewell is sent directly (the outbox went with the data), and the convo is
   * left last, because a bot that has left a convo can no longer send to it.
   */
  private async discardNow(pid: string, farewell?: string, unlessDone = false): Promise<void> {
    let convoId: string
    try {
      convoId = this.d.participants.convoId(pid)
      if (unlessDone && this.d.participants.get(pid).section === 'done') return // chose meanwhile: keep it
    } catch {
      return // already gone
    }
    this.d.participants.discard(pid)
    this.d.metrics?.discarded()
    this.retryAt.delete(pid)
    this.failures.delete(pid)
    this.holdUntil.delete(pid)
    this.limited.delete(pid)
    this.sendFailing.delete(pid)
    log.event('discarded', { pid: pidTag(pid) })
    if (farewell !== undefined) await this.arrivals.bestEffort(() => this.d.chat.send(convoId, farewell))
    await this.arrivals.bestEffort(() => this.d.chat.leave(convoId))
  }

  // ---- polling ----

  private async poll(now: number): Promise<void> {
    let cursor = this.meta(CURSOR_KEY)
    if (cursor === null) {
      // R18: a fresh database never replays retained history.
      cursor = await this.d.chat.seedCursor()
      this.setMeta(CURSOR_KEY, cursor)
      log.event('cursor_seeded')
    }
    // One pass spans every page of this drain, so a sender is answered once however their messages page.
    const pass: Pass = { settled: new Set(), arrived: new Set() }
    for (let page = 0; page < MAX_POLL_PAGES; page++) {
      const r = await this.d.chat.pollLog(cursor)
      // A message that couldn't be persisted keeps the old cursor: the next tick re-reads the page
      // (message_id dedupes what was already stored).
      if (!(await this.arrivals.handle(r.events, now, pass))) return
      cursor = r.cursor
      this.setMeta(CURSOR_KEY, cursor)
      if (!r.more) break
    }
  }

  // ---- slots and turns ----

  /**
   * Every path to a slot goes through admit(): kick, the line, and warmup participants found waiting
   * for a first turn (a crash between intake and kick). A first turn needs the window still in grace,
   * the budget still accepting new interviews, nobody ahead in line and a free slot. A participant who
   * can never start (budget closed, or GRACE_ENDS passed) is told and discarded: all we hold is their
   * intake. A queued participant who already started (back after 48 h idle) just gets the slot back,
   * and after GRACE_ENDS goes on to strike.
   */
  private async admit(pid: string, now: number): Promise<void> {
    let p
    try {
      p = this.d.participants.get(pid)
    } catch {
      return
    }
    const started = this.slots.started(pid)
    const afterGrace = now >= this.d.window.graceEnds.getTime()
    if (!started) {
      if (p.section !== 'warmup') return // not past intake
      if (afterGrace || !this.d.budget.status(now).acceptingNew) {
        log.event('closed_before_start', { pid: pidTag(pid) })
        return this.discardNow(pid, COPY.closedBeforeStart)
      }
      if (!p.queued && this.meta(admittedKey(pid)) !== null) return this.begin(pid, now) // admitted; begin pending
    } else if (!p.queued) return
    if (!afterGrace && this.mustWait(pid, p.queued, now)) {
      if (!p.queued) this.enqueueInLine(pid, now)
      return
    }
    this.d.db.transaction(() => {
      this.d.participants.setQueued(pid, false)
      this.d.participants.touch(pid, now)
      if (!started) this.setMeta(admittedKey(pid), '1')
    })()
    if (p.queued) log.event('participant_promoted', { pid: pidTag(pid) })
    if (!started) return this.begin(pid, now)
    if (afterGrace && PRE_STRIKE.includes(p.section) && !this.inbound.pending(pid)) {
      await this.run(pid, now, () => this.d.engine.forceStrike(pid, null, now), [])
    }
  }

  /** Someone is ahead in line, or every slot is taken. */
  private mustWait(pid: string, queued: boolean, now: number): boolean {
    const line = this.slots.queued()
    const ahead = queued ? line.indexOf(pid) : line.length
    return ahead > 0 || this.slots.active(now, pid) >= (this.d.maxActive?.() ?? MAX_ACTIVE)
  }

  /** The line, FIFO, then anyone past intake still waiting for a first turn. One failure doesn't stop the rest. */
  private async schedule(now: number): Promise<void> {
    for (const pid of [...this.slots.queued(), ...this.slots.awaitingBegin()]) {
      try {
        await this.admit(pid, now)
      } catch (e) {
        log.error('turn_failed', e, { pid: pidTag(pid) })
      }
    }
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
    const r = await this.run(pid, now, () => this.d.engine.begin(pid, now), [])
    if (r === 'failed') this.retryAt.set(pid, now + RETRY_MS)
    // Daily cap: nothing changes before the next local day, so don't ask again until then.
    else if (r === 'deferred') this.retryAt.set(pid, this.d.budget.nextDay(now))
    else this.retryAt.delete(pid)
  }

  /**
   * Compute, resolve links, apply. 'failed' if it threw (logged); 'stale' if apply refused (nothing
   * sent); 'deferred' for the daily cap's effects. Spend is metered whatever apply does: a model call
   * that was paid for is recorded even if its effects are stale or apply throws.
   */
  private async run(
    pid: string,
    now: number,
    compute: () => Promise<Effects>,
    ids: number[],
  ): Promise<'applied' | 'stale' | 'deferred' | 'discarded' | 'failed'> {
    try {
      const e = await compute()
      // Never speculative (R17): handle may act ("yes" in strike redacts), so act on what it returns.
      if (e.struck) this.inbound.resetGuard(pid)
      if (e.discard) {
        await this.discardNow(pid, COPY.stopDone)
        return 'discarded'
      }
      let applied: boolean
      try {
        applied = this.d.engine.apply(pid, this.resolve(pid, e), ids)
      } catch (err) {
        this.meterLost(pid, e)
        throw err
      }
      if (!applied) {
        this.meterLost(pid, e)
        return 'stale'
      }
      if (e.deferred) return 'deferred'
      if (ids.length > 0) this.d.metrics?.turn()
      return 'applied'
    } catch (err) {
      log.error('turn_failed', err, { pid: pidTag(pid) })
      return 'failed'
    }
  }

  /** Effects that weren't applied still cost what their model call cost: record it on its own. */
  private meterLost(pid: string, e: Effects): void {
    if (!e.spendUsd) return
    try {
      this.d.budget.record(pid, e.spendUsd, e.now)
    } catch (err) {
      log.error('turn_failed', err, { pid: pidTag(pid) })
    }
  }

  /**
   * Why the participant's inbound must wait (null: it needn't). Waiting in line, no first turn yet,
   * back after 48 h idle with every slot taken ('requeue'), rate-limited, held by the daily cap, or
   * backing off after failed turns.
   */
  private held(pid: string, p: { queued: boolean; section: string; lastActiveAt: number }, now: number, lastId: number): 'wait' | 'requeue' | null {
    if (p.queued || (p.section === 'warmup' && !this.slots.started(pid))) return 'wait'
    const afterGrace = now >= this.d.window.graceEnds.getTime()
    if (!afterGrace && (SECTION_ORDER as string[]).includes(p.section) && now - p.lastActiveAt >= IDLE_MS && this.mustWait(pid, false, now)) {
      return 'requeue'
    }
    if (this.inbound.turnsSince(pid, now - HOUR_MS) >= TURNS_PER_HOUR) {
      if (!this.limited.has(pid)) {
        // Say why it's quiet, once per stretch: silence reads as a crash.
        log.event('rate_limited', { pid: pidTag(pid) })
        this.outbox.enqueue(pid, { text: COPY.slowDown }, now)
      }
      this.limited.add(pid)
      return 'wait'
    }
    this.limited.delete(pid)
    const hold = this.holdUntil.get(pid)
    if (hold !== undefined) {
      if (hold > now) return 'wait'
      this.holdUntil.delete(pid)
    }
    const f = this.failures.get(pid)
    if (f) {
      if (f.abandoned && lastId <= f.lastId) return 'wait'
      if (!f.abandoned && f.until > now) return 'wait'
    }
    return null
  }

  /** A failed turn: back off exponentially; after MAX_FAILURES, wait for a new message. */
  private failed(pid: string, now: number, lastId: number): void {
    const f = this.failures.get(pid) ?? { n: 0, until: 0, abandoned: false, lastId: 0 }
    if (f.abandoned) f.n = MAX_FAILURES - 1 // a new message earned one more try
    f.n++
    f.lastId = lastId
    f.abandoned = f.n >= MAX_FAILURES
    f.until = now + Math.min(2 ** f.n * MIN_MS, MAX_BACKOFF_MS)
    this.failures.set(pid, f)
    if (f.abandoned) log.event('turn_abandoned', { pid: pidTag(pid) })
  }

  /** One turn for one participant: unprocessed inbound, joined (up to MAX_TURN_GRAPHEMES), in one engine call. */
  private async turn(pid: string, now: number): Promise<void> {
    let p
    try {
      p = this.d.participants.get(pid)
    } catch {
      return
    }
    const all = this.inbound.take(pid, now)
    if (!all) return
    const lastId = all[all.length - 1]!.id
    const hold = this.held(pid, p, now, lastId)
    if (hold !== null) {
      // "stop" is honoured whatever holds the rest (the welcome promises "say stop any time"): only
      // the stop messages go to the engine, one at a time (stopConfirm, then stop → discard). The
      // engine's stop flow makes no model call and never begins or promotes anyone.
      for (const m of all) {
        if (normalize(m.text) !== 'stop') continue
        const r = await this.run(pid, now, async () => ({ ...(await this.d.engine.handle(pid, m.text, now)), noTouch: true }), [m.id])
        if (r === 'discarded') return
        if (r !== 'applied') break
      }
      this.inbound.release(pid)
      if (hold === 'requeue') this.enqueueInLine(pid, now) // back after giving up the slot, and it's busy
      return
    }
    const afterGrace = now >= this.d.window.graceEnds.getTime()
    const batch = [all[0]!]
    for (let i = 1, n = graphemes(all[0]!.text); i < all.length; i++) {
      n += 2 + graphemes(all[i]!.text)
      if (n > MAX_TURN_GRAPHEMES) break
      batch.push(all[i]!)
    }
    const text = batch.map((m) => m.text).join('\n\n')
    const r = await this.run(pid, now, () => (afterGrace ? this.d.engine.forceStrike(pid, text, now) : this.d.engine.handle(pid, text, now)), batch.map((m) => m.id))
    if (r === 'discarded') return
    if (r === 'failed') {
      // The lease stays too (it outlives a restart, which forgets the backoff).
      this.failed(pid, now, lastId)
      return
    }
    this.failures.delete(pid)
    this.inbound.release(pid)
    if (r === 'deferred') {
      // Daily cap: the message waits, unanswered, until the next local day (backTomorrow went once).
      this.holdUntil.set(pid, this.d.budget.nextDay(now))
      log.event('turn_deferred', { pid: pidTag(pid) })
      return
    }
    if (r === 'applied') log.event('turn_sent', { pid: pidTag(pid) })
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
    for (const pid of this.outbox.pending()) await this.drainOne(pid, now)
  }

  /** Send one participant's unsent rows, in order. Never throws. */
  private async drainOne(pid: string, now: number): Promise<void> {
    let convoId: string
    try {
      convoId = this.d.participants.convoId(pid)
    } catch {
      return
    }
    try {
      for (let row = this.next(pid); row; row = this.next(pid)) {
        const text = 'text' in row.item ? row.item.text : this.d.linkFor(pid, row.item.link)
        try {
          await this.d.chat.send(convoId, text)
        } catch (err) {
          if (!this.sendFailing.has(pid)) log.error('chat_error', err, { pid: pidTag(pid) })
          this.sendFailing.add(pid)
          break
        }
        this.sendFailing.delete(pid)
        this.outbox.markSent(row.id, now)
      }
    } catch (err) {
      log.error('chat_error', err, { pid: pidTag(pid) })
    }
  }

  private next(pid: string): ReturnType<Outbox['next']> {
    try {
      return this.outbox.next(pid)
    } catch {
      return null // the participant was discarded mid-drain
    }
  }

  private meta(key: string): string | null {
    return (this.d.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null
  }

  private setMeta(key: string, value: string): void {
    this.d.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }
}
