import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Budget } from '../src/budget.js'
import { FakeChat, type ChatEvent } from '../src/chat.js'
import type { Keyring } from '../src/crypto.js'
import { Engine } from '../src/engine.js'
import { COPY } from '../src/guide/copy.js'
import { Loop, TURNS_PER_HOUR, type LoopEngine } from '../src/loop.js'
import { MAX_ACTIVE, parseMaxActive } from '../src/loop/slots.js'
import { FakeModel, type TurnRequest } from '../src/model.js'
import { Metrics } from '../src/metrics.js'
import { Outbox } from '../src/store/outbox.js'
import { Participants } from '../src/store/participants.js'
import { Transcript } from '../src/store/transcript.js'
import { tempDb, testKeyring } from './helpers.js'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const T0 = Date.UTC(2027, 0, 4, 15, 0, 0) // 10:00 in New York, inside the window
const WINDOW = { opens: new Date(T0 - DAY), closes: new Date(T0 + 7 * DAY), graceEnds: new Date(T0 + 11 * DAY) }
const usage = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0 }
const OLD = { createdAt: new Date(T0 - 400 * DAY), postsCount: 100 }

type World = ReturnType<typeof world>

function world(opts: { db?: Database.Database; keys?: Keyring; chat?: FakeChat; wrap?: (e: Engine) => LoopEngine; paused?: () => boolean; maxActive?: () => number; allowed?: (did: string) => boolean } = {}) {
  const db = opts.db ?? tempDb()
  const keys = opts.keys ?? testKeyring()
  const chat = opts.chat ?? new FakeChat()
  const participants = new Participants(db, keys)
  const transcript = new Transcript(db, participants, keys)
  const budget = new Budget(db, { timezone: 'America/New_York' })
  const outbox = new Outbox(db, participants, keys)
  let n = 0
  const model = new FakeModel(() => ({ reply: `reply ${++n}`, sidecar: { sectionDone: false, captured: {} }, usage }))
  const engine = new Engine({ db, participants, transcript, budget, model, keys, publishedAt: null })
  const links: { pid: string; kind: string }[] = []
  const metrics = new Metrics(db, budget)
  const loop = new Loop({
    db,
    chat,
    engine: opts.wrap ? opts.wrap(engine) : engine,
    participants,
    budget,
    keys,
    window: WINDOW,
    metrics,
    paused: opts.paused,
    maxActive: opts.maxActive,
    allowed: opts.allowed,
    copy: { aboutUrl: 'https://w.test/about', deleteBy: 'June 30, 2027' },
    linkFor: (pid, kind) => {
      links.push({ pid, kind })
      return `https://w.test/${kind}/tok${links.length}`
    },
  })
  let msg = 0
  const message = (convoId: string, senderDid: string, text: string, sentAt = T0): ChatEvent => ({
    kind: 'message',
    convoId,
    senderDid,
    messageId: `msg-${convoId}-${++msg}-${Math.random()}`,
    text,
    sentAt: new Date(sentAt),
  })
  /** Texts sent to a convo, in order. */
  const sentTo = (convoId: string) => chat.sent.filter((s) => s.convoId === convoId).map((s) => s.text)
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  return { db, keys, chat, participants, transcript, budget, outbox, model, engine, loop, links, metrics, message, sentTo, count }
}

/** First tick seeds the cursor (FakeChat drops anything queued before it). */
async function ready(w: World, now = T0) {
  await w.loop.tick(now)
}

/** DM in, welcome out, intake done, kicked: the participant has had begin's first turn. */
async function join(w: World, i: number, now = T0): Promise<{ pid: string; convo: string; did: string }> {
  const did = `did:plc:p${i}`
  const convo = `convo-${i}`
  w.chat.setProfile(did, OLD)
  w.chat.queueEvents([w.message(convo, did, 'hello there')])
  await w.loop.tick(now)
  const pid = w.participants.byDid(did)!.id
  w.participants.setIntake(pid, {}, false)
  w.participants.setSection(pid, 'warmup')
  await w.loop.kick(pid, now)
  await w.loop.tick(now)
  return { pid, convo, did }
}

// Keep test output pristine; the logging test installs its own capture.
let stdout: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write)
})
const logged = (event: string) => stdout.mock.calls.filter((c: unknown[]) => String(c[0]).includes(`"event":"${event}"`)).length
afterEach(() => vi.restoreAllMocks())

describe('Loop: arrivals', () => {
  it('seeds the cursor once on a fresh database, then polls from it, draining while more', async () => {
    const w = world()
    const poll = vi.spyOn(w.chat, 'pollLog')
    await w.loop.tick(T0)
    expect(w.chat.seeded).toBe(1)
    expect(poll).toHaveBeenCalledWith('seed')
    w.chat.nextMore = true
    await w.loop.tick(T0)
    expect(w.chat.seeded).toBe(1)
    expect(poll).toHaveBeenCalledTimes(3)
  })

  it('welcomes an eligible sender with the welcome copy and an intake link, and accepts the convo', async () => {
    const w = world()
    await ready(w)
    w.chat.setProfile('did:plc:new', OLD)
    w.chat.queueEvents([w.message('c1', 'did:plc:new', 'hi')])
    await w.loop.tick(T0)
    const p = w.participants.byDid('did:plc:new')!
    expect(p.section).toBe('awaiting_intake')
    expect(w.chat.accepted).toEqual(['c1'])
    expect(w.sentTo('c1')).toEqual([COPY.welcome({ aboutUrl: 'https://w.test/about', deleteBy: 'June 30, 2027' }), 'https://w.test/intake/tok1'])
    expect(w.links).toEqual([{ pid: p.id, kind: 'intake' }])
    // The arrival message is consumed by the welcome: no reply to it, no content kept.
    expect(w.model.requests).toHaveLength(0)
    const rows = w.db.prepare('SELECT processed_at, length(sealed) AS n FROM inbound').all() as { processed_at: number; n: number }[]
    expect(rows).toEqual([{ processed_at: T0, n: 0 }])
    await w.loop.tick(T0)
    expect(w.sentTo('c1')).toHaveLength(2)
    // Before intake is done, a message gets the intake link again.
    w.chat.queueEvents([w.message('c1', 'did:plc:new', 'where was that form?')])
    await w.loop.tick(T0 + MIN)
    expect(w.sentTo('c1').at(-1)).toBe('https://w.test/intake/tok2')
  })

  it('refuses a sender after windowCloses with COPY.closed; no participant row exists', async () => {
    const w = world()
    const late = WINDOW.closes.getTime() + MIN
    await ready(w, late)
    w.chat.setProfile('did:plc:late', OLD)
    w.chat.queueEvents([w.message('c-late', 'did:plc:late', 'hi')])
    await w.loop.tick(late)
    expect(w.sentTo('c-late')).toEqual([COPY.closed])
    expect(w.participants.byDid('did:plc:late')).toBeNull()
    expect(w.count('participants')).toBe(0)
    expect(w.chat.left).toEqual(['c-late'])
  })

  it('refuses a gated sender once, leaves the convo, and stores nothing', async () => {
    const w = world()
    await ready(w)
    w.chat.setProfile('did:plc:young', { createdAt: new Date(T0 - 29 * DAY), postsCount: 100 })
    w.chat.queueEvents([w.message('c-y', 'did:plc:young', 'hi'), w.message('c-y', 'did:plc:young', 'hello?')])
    await w.loop.tick(T0)
    expect(w.sentTo('c-y')).toEqual([COPY.gateRefused])
    expect(w.chat.left).toEqual(['c-y'])
    expect(w.count('participants')).toBe(0)
    expect(w.count('inbound')).toBe(0)
    expect(w.count('outbox')).toBe(0)
  })

  it('refuses new senders with COPY.closed once the budget stops accepting new interviews', async () => {
    const w = world()
    await ready(w)
    w.db.prepare('INSERT INTO ledger (day, usd) VALUES (?, ?)').run('2027-01-01', 255)
    w.chat.setProfile('did:plc:b', OLD)
    w.chat.queueEvents([w.message('c-b', 'did:plc:b', 'hi')])
    await w.loop.tick(T0)
    expect(w.sentTo('c-b')).toEqual([COPY.closed])
    expect(w.count('participants')).toBe(0)
  })

  it('tells a sender before WINDOW_OPENS that it is not open yet, and stores nothing', async () => {
    const w = world()
    const early = WINDOW.opens.getTime() - MIN
    await ready(w, early)
    w.chat.setProfile('did:plc:early', OLD)
    w.chat.queueEvents([w.message('c-e', 'did:plc:early', 'hi')])
    await w.loop.tick(early)
    expect(w.sentTo('c-e')).toEqual([COPY.notOpenYet])
    expect(w.count('participants')).toBe(0)
  })

  it('refuses once even when leaving fails: later passes only retry the leave', async () => {
    const w = world()
    await ready(w)
    w.chat.setProfile('did:plc:young', { createdAt: new Date(T0 - DAY), postsCount: 100 })
    const leave = vi.spyOn(w.chat, 'leave').mockRejectedValue(new Error('nope'))
    const profile = vi.spyOn(w.chat, 'profile')
    w.chat.queueEvents([w.message('c-y', 'did:plc:young', 'hi')])
    await w.loop.tick(T0)
    w.chat.queueEvents([{ kind: 'begin', convoId: 'c-y' }])
    await w.loop.tick(T0 + MIN)
    w.chat.queueEvents([w.message('c-y', 'did:plc:young', 'hello?')])
    await w.loop.tick(T0 + 2 * MIN)
    expect(w.sentTo('c-y')).toEqual([COPY.gateRefused])
    expect(profile).toHaveBeenCalledTimes(1)
    expect(leave).toHaveBeenCalledTimes(3)
    expect(w.count('participants')).toBe(0)
  })

  it("welcomes once when the sender's messages span two pages of one drain", async () => {
    const w = world()
    await ready(w)
    w.chat.setProfile('did:plc:pg', OLD)
    w.chat.setMembers('c-pg', ['did:plc:pg'])
    const a = w.message('c-pg', 'did:plc:pg', 'hi')
    const b = w.message('c-pg', 'did:plc:pg', 'are you there?')
    vi.spyOn(w.chat, 'pollLog')
      .mockResolvedValueOnce({ events: [a], cursor: 'p1', more: true })
      .mockResolvedValueOnce({ events: [b], cursor: 'p2', more: false })
    await w.loop.tick(T0)
    await w.loop.tick(T0 + MIN)
    expect(w.sentTo('c-pg')).toHaveLength(2)
    expect(w.links).toHaveLength(1)
  })

  it('does not advance the cursor past a message it failed to persist', async () => {
    const w = world()
    await ready(w)
    const { convo } = await join(w, 1)
    const cursor = () => (w.db.prepare("SELECT value FROM meta WHERE key = 'loop:cursor'").get() as { value: string }).value
    const before = cursor()
    vi.spyOn(w.keys, 'seal').mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    const poll = vi.spyOn(w.chat, 'pollLog')
    w.chat.queueEvents([w.message(convo, 'did:plc:p1', 'hello')])
    await w.loop.tick(T0 + MIN)
    expect(cursor()).toBe(before)
    await w.loop.tick(T0 + 2 * MIN)
    expect(poll).toHaveBeenLastCalledWith(before)
  })

  it('(I2a) a message that fails to persist three times in a row is skipped, so the cursor moves on', async () => {
    const w = world()
    await ready(w)
    const a = await join(w, 1)
    const b = await join(w, 2)
    const cursor = () => (w.db.prepare("SELECT value FROM meta WHERE key = 'loop:cursor'").get() as { value: string }).value
    const before = cursor()
    const bad = w.message(a.convo, a.did, 'poison')
    const good = w.message(b.convo, b.did, 'fine')
    const real = w.keys.seal.bind(w.keys)
    vi.spyOn(w.keys, 'seal').mockImplementation((dek, text, aad) => {
      if (text === 'poison') throw new Error('bad row')
      return real(dek, text, aad)
    })
    vi.spyOn(w.chat, 'pollLog').mockImplementation(async () => ({ events: [bad, good], cursor: 'after', more: false }))
    await w.loop.tick(T0 + MIN)
    await w.loop.tick(T0 + 2 * MIN)
    expect(cursor()).toBe(before)
    expect(logged('inbound_skipped')).toBe(0)
    await w.loop.tick(T0 + 3 * MIN)
    expect(cursor()).toBe('after')
    expect(logged('inbound_skipped')).toBe(1)
    expect(w.sentTo(b.convo).at(-1)).toMatch(/^reply \d+$/)
  })

  it('while paused, a new sender is told politely and nothing is stored; a retry after the pause lifts is welcomed', async () => {
    let paused = true
    const w = world({ paused: () => paused })
    await ready(w)
    w.chat.setProfile('did:plc:new', OLD)
    w.chat.queueEvents([w.message('c-n', 'did:plc:new', 'hi')])
    await w.loop.tick(T0)
    expect(w.sentTo('c-n')).toEqual([COPY.paused])
    expect(w.count('participants')).toBe(0)
    expect(logged('refused_paused')).toBe(1)
    w.chat.queueEvents([w.message('c-n', 'did:plc:new', 'again?')])
    await w.loop.tick(T0 + MIN)
    expect(w.sentTo('c-n')).toEqual([COPY.paused]) // still paused: not answered twice
    paused = false
    w.chat.queueEvents([w.message('c-n', 'did:plc:new', 'now?')])
    await w.loop.tick(T0 + 2 * MIN)
    expect(w.participants.byDid('did:plc:new')).not.toBeNull()
    expect(w.sentTo('c-n')[1]).toBe(COPY.welcome({ aboutUrl: 'https://w.test/about', deleteBy: 'June 30, 2027' }))
  })

  it('an allowlisted account skips the account gate (only the gate); others are still refused', async () => {
    const w = world({ allowed: (did) => did === 'did:plc:friend' })
    await ready(w)
    w.chat.setProfile('did:plc:friend', { createdAt: new Date(T0 - DAY), postsCount: 1 })
    w.chat.setProfile('did:plc:young', { createdAt: new Date(T0 - DAY), postsCount: 1 })
    w.chat.queueEvents([w.message('c-f', 'did:plc:friend', 'hi'), w.message('c-y', 'did:plc:young', 'hi')])
    await w.loop.tick(T0)
    expect(w.participants.byDid('did:plc:friend')).not.toBeNull()
    expect(w.sentTo('c-y')).toEqual([COPY.gateRefused])
    // After the close, an allowlisted account still gets in; anyone else is told it's closed.
    const w3 = world({ allowed: (did) => did === 'did:plc:friend' })
    await ready(w3)
    const late = WINDOW.closes.getTime() + MIN
    w3.chat.queueEvents([w3.message('c-f', 'did:plc:friend', 'hi'), w3.message('c-o', 'did:plc:other', 'hi')])
    await w3.loop.tick(late)
    expect(w3.participants.byDid('did:plc:friend')).not.toBeNull()
    expect(w3.participants.byDid('did:plc:other')).toBeNull()
    expect(w3.sentTo('c-o')).toEqual([COPY.closed])
    expect(logged('late_allowed')).toBe(1)
    // The allowlist never lifts a pause (or the opening, or the budget).
    const w2 = world({ paused: () => true, allowed: () => true })
    await ready(w2)
    w2.chat.setProfile('did:plc:friend', { createdAt: new Date(T0 - DAY), postsCount: 1 })
    w2.chat.queueEvents([w2.message('c-f', 'did:plc:friend', 'hi')])
    await w2.loop.tick(T0)
    expect(w2.sentTo('c-f')).toEqual([COPY.paused])
  })

  it('a pause does not touch someone already in an interview', async () => {
    let paused = false
    const w = world({ paused: () => paused })
    await ready(w)
    const { convo } = await join(w, 1)
    paused = true
    const before = w.sentTo(convo).length
    w.chat.queueEvents([w.message(convo, 'did:plc:p1', 'still here')])
    await w.loop.tick(T0 + 5 * MIN)
    expect(w.sentTo(convo).length).toBe(before + 1)
    expect(w.sentTo(convo).at(-1)).toMatch(/^reply \d+$/)
  })

  it('(I9) a "not open yet" refusal is forgotten when the window opens', async () => {
    const w = world()
    const early = WINDOW.opens.getTime() - MIN
    await ready(w, early)
    w.chat.setProfile('did:plc:early', OLD)
    w.chat.queueEvents([w.message('c-e', 'did:plc:early', 'hi')])
    await w.loop.tick(early)
    expect(w.sentTo('c-e')).toEqual([COPY.notOpenYet])
    w.chat.queueEvents([w.message('c-e', 'did:plc:early', 'open now?')])
    await w.loop.tick(WINDOW.opens.getTime())
    expect(w.participants.byDid('did:plc:early')).not.toBeNull()
    expect(w.sentTo('c-e')[1]).toBe(COPY.welcome({ aboutUrl: 'https://w.test/about', deleteBy: 'June 30, 2027' }))
  })

  it('leaves a convo with no other members', async () => {
    const w = world()
    await ready(w)
    w.chat.setMembers('c-0', [])
    w.chat.queueEvents([{ kind: 'begin', convoId: 'c-0' }])
    await w.loop.tick(T0)
    expect(w.chat.left).toEqual(['c-0'])
    expect(w.chat.sent).toEqual([])
  })

  it('ignores and leaves group convos', async () => {
    const w = world()
    await ready(w)
    w.chat.setProfile('did:plc:g', OLD)
    w.chat.setMembers('c-g', ['did:plc:g', 'did:plc:h'])
    w.chat.queueEvents([w.message('c-g', 'did:plc:g', 'hi all')])
    await w.loop.tick(T0)
    expect(w.chat.sent).toEqual([])
    expect(w.chat.left).toEqual(['c-g'])
    expect(w.count('participants')).toBe(0)
  })

  it('handles a level-triggered begin: an unknown request is welcomed once; a known one is only accepted', async () => {
    const w = world()
    await ready(w)
    w.chat.setProfile('did:plc:r', OLD)
    w.chat.setMembers('c-r', ['did:plc:r'])
    w.chat.queueEvents([{ kind: 'begin', convoId: 'c-r' }])
    await w.loop.tick(T0)
    expect(w.participants.byDid('did:plc:r')).not.toBeNull()
    expect(w.sentTo('c-r')).toHaveLength(2)
    const profile = vi.spyOn(w.chat, 'profile')
    w.chat.queueEvents([{ kind: 'begin', convoId: 'c-r' }])
    await w.loop.tick(T0)
    expect(profile).not.toHaveBeenCalled()
    expect(w.sentTo('c-r')).toHaveLength(2)
    expect(w.chat.accepted).toEqual(['c-r', 'c-r'])
    expect(w.count('participants')).toBe(1)
  })
})

describe('Loop: turns (Review Focus 2)', () => {
  it('two messages arriving in one poll produce exactly one model call with both texts', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    const before = w.model.requests.length
    w.chat.queueEvents([w.message(convo, 'did:plc:p1', 'first thought'), w.message(convo, 'did:plc:p1', 'second thought')])
    await w.loop.tick(T0 + MIN)
    expect(w.model.requests.length).toBe(before + 1)
    const last = w.model.requests.at(-1) as TurnRequest
    const turn = last.history.filter((t) => t.role === 'participant').at(-1)!
    expect(turn.text).toBe('first thought\n\nsecond thought')
    expect(w.sentTo(convo).at(-1)).toBe(`reply ${before + 1}`)
    const rows = w.db.prepare('SELECT processed_at, length(sealed) AS n, lease_until FROM inbound WHERE participant_id = ? AND processed_at = ?').all(pid, T0 + MIN)
    expect(rows).toEqual([
      { processed_at: T0 + MIN, n: 0, lease_until: null },
      { processed_at: T0 + MIN, n: 0, lease_until: null },
    ])
  })

  it('a crash after handle but before apply: a new Loop with the lease expired replies once', async () => {
    const db = tempDb()
    const keys = testKeyring()
    let crash = false
    const w1 = world({
      db,
      keys,
      wrap: (e) => ({
        handle: (pid, text, now) => e.handle(pid, text, now),
        begin: (pid, now) => e.begin(pid, now),
        forceStrike: (pid, text, now) => e.forceStrike(pid, text, now),
        apply: (pid, eff, ids) => {
          if (crash) throw new Error('simulated crash')
          return e.apply(pid, eff, ids)
        },
      }),
    })
    await ready(w1)
    const { pid, convo } = await join(w1, 1)
    crash = true
    w1.chat.queueEvents([w1.message(convo, 'did:plc:p1', 'are you there')])
    await w1.loop.tick(T0 + MIN)
    expect(w1.model.requests).toHaveLength(2) // begin + the crashed turn
    const lease = (db.prepare('SELECT lease_until FROM inbound WHERE processed_at IS NULL').get() as { lease_until: number }).lease_until
    expect(lease).toBe(T0 + 3 * MIN)

    const chat2 = new FakeChat()
    const w2 = world({ db, keys, chat: chat2 })
    await w2.loop.tick(T0 + 2 * MIN) // lease still live
    expect(w2.model.requests).toHaveLength(0)
    await w2.loop.tick(T0 + 3 * MIN) // lease expired
    expect(w2.model.requests).toHaveLength(1)
    await w2.loop.tick(T0 + 4 * MIN)
    expect(chat2.sent.filter((s) => s.convoId === convo).map((s) => s.text)).toEqual(['reply 1'])
    expect(w2.transcript.all(pid).filter((t) => t.role === 'participant').map((t) => t.text)).toEqual(['are you there'])
  })

  it('a crash after apply but before sending: the new Loop sends from the outbox once, with no new model call', async () => {
    const db = tempDb()
    const keys = testKeyring()
    const w1 = world({ db, keys })
    await ready(w1)
    const { convo } = await join(w1, 1)
    vi.spyOn(w1.chat, 'send').mockRejectedValue(new Error('pod died'))
    w1.chat.queueEvents([w1.message(convo, 'did:plc:p1', 'are you there')])
    await w1.loop.tick(T0 + MIN)
    expect(w1.model.requests).toHaveLength(2)

    const chat2 = new FakeChat()
    const w2 = world({ db, keys, chat: chat2 })
    await w2.loop.tick(T0 + 10 * MIN)
    await w2.loop.tick(T0 + 11 * MIN)
    expect(w2.model.requests).toHaveLength(0)
    expect(chat2.sent.map((s) => s.text)).toEqual(['reply 2'])
  })

  it('apply returning false (stale) sends nothing', async () => {
    const w = world({
      wrap: (e) => ({
        handle: (pid, text, now) => e.handle(pid, text, now),
        begin: (pid, now) => e.begin(pid, now),
        forceStrike: (pid, text, now) => e.forceStrike(pid, text, now),
        apply: (pid, eff, ids) => (ids.length ? false : e.apply(pid, eff, ids)),
      }),
    })
    await ready(w)
    const { convo } = await join(w, 1)
    const sent = w.sentTo(convo).length
    w.chat.queueEvents([w.message(convo, 'did:plc:p1', 'hello')])
    await w.loop.tick(T0 + MIN)
    expect(w.sentTo(convo)).toHaveLength(sent)
    expect(w.count('outbox')).toBe(sent)
    expect(w.db.prepare('SELECT lease_until FROM inbound WHERE processed_at IS NULL').get()).toEqual({ lease_until: null })
  })

  it('one message past the hourly cap is not processed until the hour rolls', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    const calls0 = w.model.requests.length
    for (let i = 0; i < TURNS_PER_HOUR + 1; i++) {
      w.chat.queueEvents([w.message(convo, 'did:plc:p1', `message ${i}`)])
      await w.loop.tick(T0 + (i + 1) * 25_000)
    }
    expect(w.model.requests.length - calls0).toBe(TURNS_PER_HOUR)
    expect(w.sentTo(convo).at(-1)).toBe(COPY.slowDown)
    const pending = () => (w.db.prepare('SELECT COUNT(*) AS n FROM inbound WHERE participant_id = ? AND processed_at IS NULL').get(pid) as { n: number }).n
    expect(pending()).toBe(1)
    await w.loop.tick(T0 + 60 * MIN)
    expect(pending()).toBe(1)
    expect(logged('rate_limited')).toBe(1) // a transition, not every tick
    expect(w.sentTo(convo).filter((t) => t === COPY.slowDown)).toHaveLength(1) // said once, not every tick
    await w.loop.tick(T0 + 61 * MIN + 1)
    expect(pending()).toBe(0)
    expect(w.model.requests.length - calls0).toBe(TURNS_PER_HOUR + 1)
    expect(w.sentTo(convo).at(-1)).toBe(`reply ${calls0 + TURNS_PER_HOUR + 1}`)
  })

  it('loop guard: a repeating pair pauses the participant until a different message arrives', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    const calls0 = w.model.requests.length
    let t = T0
    const say = async (text: string) => {
      t += 20_000
      w.chat.queueEvents([w.message(convo, 'did:plc:p1', text, t)])
      await w.loop.tick(t)
    }
    await say('ping')
    await say('pong')
    await say('ping')
    expect(w.model.requests.length - calls0).toBe(3)
    await say('pong') // repeats the previous two: paused, not processed
    await say('ping')
    await say('pong')
    expect(w.model.requests.length - calls0).toBe(3)
    // One content-free notice when the pause starts, not one per dropped message.
    expect(w.sentTo(convo).filter((x) => x === COPY.loopPaused)).toHaveLength(1)
    await say('something new')
    expect(w.model.requests.length - calls0).toBe(4)
    // The guard state is content-free.
    const meta = JSON.stringify(w.db.prepare('SELECT key, value FROM meta').all())
    expect(meta).not.toMatch(/ping|pong|something/)
    expect(meta).toContain(pid)
  })

  it('loop guard: times messages by when they were sent, not when they were polled', async () => {
    const w = world()
    await ready(w)
    const { convo } = await join(w, 1)
    const calls0 = w.model.requests.length
    // Sent minutes apart (a human), but all seen by one poll after an outage.
    w.chat.queueEvents([1, 2, 3, 4].map((i) => w.message(convo, 'did:plc:p1', 'same', T0 + i * MIN)))
    await w.loop.tick(T0 + 10 * MIN)
    expect(w.model.requests.length - calls0).toBe(1)
    expect(w.sentTo(convo)).not.toContain(COPY.loopPaused)
  })

  it('loop guard: the same answer four times over minutes is a human, not a loop', async () => {
    const w = world()
    await ready(w)
    const { convo } = await join(w, 1)
    const calls0 = w.model.requests.length
    for (let i = 1; i <= 4; i++) {
      w.chat.queueEvents([w.message(convo, 'did:plc:p1', '4', T0 + i * MIN)])
      await w.loop.tick(T0 + i * MIN)
    }
    expect(w.model.requests.length - calls0).toBe(4)
    expect(w.sentTo(convo)).not.toContain(COPY.loopPaused)
  })

  it('a confirmed strike clears the loop guard hashes', async () => {
    const w = world({
      wrap: (e) => ({
        handle: async (pid, text, now) => ({ ...(await e.handle(pid, text, now)), ...(text === 'yes' ? { struck: true } : {}) }),
        begin: (pid, now) => e.begin(pid, now),
        forceStrike: (pid, text, now) => e.forceStrike(pid, text, now),
        apply: (pid, eff, ids) => e.apply(pid, eff, ids),
      }),
    })
    await ready(w)
    const { pid, convo } = await join(w, 1)
    const guard = () => w.db.prepare('SELECT 1 FROM meta WHERE key = ?').get(`loop:guard:${pid}`)
    w.chat.queueEvents([w.message(convo, 'did:plc:p1', 'something')])
    await w.loop.tick(T0 + MIN)
    expect(guard()).toBeDefined()
    w.chat.queueEvents([w.message(convo, 'did:plc:p1', 'yes')])
    await w.loop.tick(T0 + 2 * MIN)
    expect(guard()).toBeUndefined()
  })

  it('caps one turn at 4000 graphemes of joined text; the rest waits for the next turn', async () => {
    const w = world()
    await ready(w)
    const { convo } = await join(w, 1)
    const calls0 = w.model.requests.length
    w.chat.queueEvents([1, 2, 3, 4, 5].map((i) => w.message(convo, 'did:plc:p1', String(i).repeat(1000))))
    await w.loop.tick(T0 + MIN)
    const lastText = () => (w.model.requests.at(-1) as TurnRequest).history.filter((t) => t.role === 'participant').at(-1)!.text
    expect(w.model.requests.length - calls0).toBe(1)
    expect(lastText()).toBe(['1', '2', '3'].map((d) => d.repeat(1000)).join('\n\n'))
    await w.loop.tick(T0 + 2 * MIN)
    expect(w.model.requests.length - calls0).toBe(2)
    expect(lastText()).toBe(['4', '5'].map((d) => d.repeat(1000)).join('\n\n'))
  })

  it('after graceEnds, an inbound message in an interview section jumps to strike', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    const calls0 = w.model.requests.length
    const late = WINDOW.graceEnds.getTime() + MIN
    w.chat.queueEvents([w.message(convo, 'did:plc:p1', 'back again')])
    await w.loop.tick(late)
    expect(w.model.requests.length).toBe(calls0)
    expect(w.participants.get(pid).section).toBe('strike')
    expect(w.sentTo(convo).at(-1)).toBe(COPY.strikePrompt)
  })
})

describe('parseMaxActive', () => {
  it('takes a whole number from 1 to 200 and otherwise falls back to the default', () => {
    expect(parseMaxActive('30\n')).toBe(30)
    expect(parseMaxActive(' 1 ')).toBe(1)
    expect(parseMaxActive('200')).toBe(200)
    for (const bad of [null, '', '0', '201', '-5', '2.5', 'forty', '30 40']) expect(parseMaxActive(bad), String(bad)).toBe(MAX_ACTIVE)
  })
})

describe('Loop: concurrency', () => {
  it('the 21st participant is queued with position 1 and promoted when an active one goes idle for 48 h', async () => {
    const w = world()
    await ready(w)
    const ps = []
    for (let i = 1; i <= 20; i++) ps.push(await join(w, i))
    for (const p of ps) expect(w.sentTo(p.convo).at(-1)).toMatch(/^reply \d+$/)
    const calls20 = w.model.requests.length
    const x = await join(w, 21)
    expect(w.participants.get(x.pid).queued).toBe(true)
    expect(w.sentTo(x.convo).at(-1)).toBe(COPY.queued(1))
    expect(w.model.requests.length).toBe(calls20)
    // A message while queued waits.
    w.chat.queueEvents([w.message(x.convo, x.did, 'waiting')])
    await w.loop.tick(T0 + HOUR)
    expect(w.model.requests.length).toBe(calls20)

    // 19 stay active; participant 1 goes idle for 48 h.
    const later = T0 + 48 * HOUR
    for (const p of ps.slice(1)) w.participants.touch(p.pid, later - HOUR)
    await w.loop.tick(later - MIN)
    expect(w.participants.get(x.pid).queued).toBe(true)
    await w.loop.tick(later)
    expect(w.participants.get(x.pid).queued).toBe(false)
    // Promoted: begin's first turn is sent, then the held message is answered.
    expect(w.model.requests.length).toBe(calls20 + 2)
    expect(w.sentTo(x.convo).slice(-2)).toEqual([`reply ${calls20 + 1}`, `reply ${calls20 + 2}`])
  })

  it('raising the slot count by hand promotes the line on the next tick, with no restart', async () => {
    let max = 2
    const w = world({ maxActive: () => max })
    await ready(w)
    await join(w, 1)
    await join(w, 2)
    const a = await join(w, 3)
    const b = await join(w, 4)
    expect(w.participants.get(a.pid).queued).toBe(true)
    expect(w.participants.get(b.pid).queued).toBe(true)
    max = 3
    await w.loop.tick(T0 + MIN)
    expect(w.participants.get(a.pid).queued).toBe(false)
    expect(w.participants.get(b.pid).queued).toBe(true)
    // Lowering it never evicts anyone: the three keep going, nobody new is let in.
    max = 1
    await w.loop.tick(T0 + 2 * MIN)
    expect(w.participants.get(a.pid).queued).toBe(false)
    expect(w.participants.get(b.pid).queued).toBe(true)
  })

  it('a participant in warmup that was never kicked is still held to the cap (schedule/kick race)', async () => {
    const w = world()
    await ready(w)
    for (let i = 1; i <= 20; i++) await join(w, i)
    const calls = w.model.requests.length
    const did = 'did:plc:racer'
    w.chat.setProfile(did, OLD)
    w.chat.queueEvents([w.message('c-race', did, 'hi')])
    await w.loop.tick(T0)
    const pid = w.participants.byDid(did)!.id
    w.participants.setIntake(pid, {}, false)
    w.participants.setSection(pid, 'warmup') // the web layer crashed before kick
    await w.loop.tick(T0)
    expect(w.model.requests.length).toBe(calls)
    expect(w.participants.get(pid).queued).toBe(true)
    expect(w.sentTo('c-race').at(-1)).toBe(COPY.queued(1))
    await w.loop.kick(pid, T0) // the late kick changes nothing
    expect(w.model.requests.length).toBe(calls)
  })

  it('a first turn waits on the budget: kicked after it closes to new interviews, the participant is told and discarded', async () => {
    const w = world()
    await ready(w)
    const did = 'did:plc:late'
    w.chat.setProfile(did, OLD)
    w.chat.queueEvents([w.message('c-late', did, 'hi')])
    await w.loop.tick(T0)
    const pid = w.participants.byDid(did)!.id
    w.participants.setIntake(pid, {}, false)
    w.participants.setSection(pid, 'warmup')
    w.db.prepare('INSERT INTO ledger (day, usd) VALUES (?, ?)').run('2027-01-01', 255)
    await w.loop.kick(pid, T0)
    expect(w.model.requests).toHaveLength(0)
    expect(w.sentTo('c-late').at(-1)).toBe(COPY.closedBeforeStart)
    expect(w.count('participants')).toBe(0)
    expect(w.chat.left).toEqual(['c-late'])
  })

  it('a queued participant promoted after the budget closes is told and discarded, not started', async () => {
    const w = world()
    await ready(w)
    const ps = []
    for (let i = 1; i <= 20; i++) ps.push(await join(w, i))
    const x = await join(w, 21)
    const calls = w.model.requests.length
    w.db.prepare('INSERT INTO ledger (day, usd) VALUES (?, ?)').run('2027-01-01', 255)
    await w.loop.tick(T0 + 48 * HOUR)
    expect(w.model.requests.length).toBe(calls)
    expect(w.sentTo(x.convo).at(-1)).toBe(COPY.closedBeforeStart)
    expect(() => w.participants.get(x.pid)).toThrow()
  })

  it('at GRACE_ENDS, queued participants without turns are told and discarded; with turns, they go to strike', async () => {
    const w = world()
    await ready(w)
    const ps = []
    for (let i = 1; i <= 20; i++) ps.push(await join(w, i))
    const fresh = await join(w, 21)
    const started = ps[0]!.pid
    w.participants.setQueued(started, true) // came back idle into a full house
    const calls = w.model.requests.length
    const late = WINDOW.graceEnds.getTime() + MIN
    await w.loop.tick(late)
    expect(w.model.requests.length).toBe(calls)
    expect(w.sentTo(fresh.convo).at(-1)).toBe(COPY.closedBeforeStart)
    expect(() => w.participants.get(fresh.pid)).toThrow()
    const s = w.participants.get(started)
    expect([s.queued, s.section]).toEqual([false, 'strike'])
    expect(w.sentTo('convo-1').at(-1)).toBe(COPY.strikePrompt)
  })

  it('a second queued participant is told position 2', async () => {
    const w = world()
    await ready(w)
    for (let i = 1; i <= 20; i++) await join(w, i)
    await join(w, 21)
    const y = await join(w, 22)
    expect(w.sentTo(y.convo).at(-1)).toBe(COPY.queued(2))
  })
})

describe('Loop: outbox and discard', () => {
  it('notify queues text that the drainer sends; a row that vanishes mid-drain is a no-op', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    w.loop.notify(pid, 'one', T0)
    w.loop.notify(pid, 'two', T0)
    w.loop.notify(pid, 'three', T0)
    const real = w.chat.send.bind(w.chat)
    vi.spyOn(w.chat, 'send').mockImplementation(async (c, text) => {
      await real(c, text)
      // As a strike "yes" would: every outbox row for the participant is deleted while a send is in flight.
      if (text === 'one') w.outbox.deleteAll(pid)
    })
    await w.loop.tick(T0 + MIN)
    await w.loop.tick(T0 + 2 * MIN)
    expect(w.sentTo(convo).slice(-1)).toEqual(['one'])
    expect(w.sentTo(convo)).not.toContain('two')
  })

  it('a send failure leaves the row for the next pass, in order', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    w.loop.notify(pid, 'a', T0)
    w.loop.notify(pid, 'b', T0)
    w.chat.failNextSend()
    await w.loop.tick(T0 + MIN)
    expect(w.sentTo(convo)).not.toContain('a')
    await w.loop.tick(T0 + 2 * MIN)
    expect(w.sentTo(convo).slice(-2)).toEqual(['a', 'b'])
  })

  it('"stop" twice discards everything, then sends stopDone directly, then leaves', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    w.chat.queueEvents([w.message(convo, 'did:plc:p1', 'stop')])
    await w.loop.tick(T0 + MIN)
    expect(w.sentTo(convo).at(-1)).toBe(COPY.stopConfirm)
    const real = w.chat.send.bind(w.chat)
    const atSend: number[] = []
    vi.spyOn(w.chat, 'send').mockImplementation(async (c, text) => {
      if (text === COPY.stopDone) atSend.push(w.count('participants') + w.count('turns') + w.count('inbound') + w.count('outbox'))
      await real(c, text)
    })
    w.chat.queueEvents([w.message(convo, 'did:plc:p1', 'stop')])
    await w.loop.tick(T0 + 2 * MIN)
    expect(atSend).toEqual([0])
    expect(w.sentTo(convo).at(-1)).toBe(COPY.stopDone)
    expect(w.chat.left).toEqual([convo])
    expect(w.db.prepare('SELECT COUNT(*) AS n FROM meta WHERE key LIKE ?').get(`%${pid}`)).toEqual({ n: 0 })
  })

  it('Loop.discard leaves the convo and deletes the participant', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    await w.loop.discard(pid)
    expect(w.chat.left).toEqual([convo])
    expect(w.count('participants')).toBe(0)
    await w.loop.discard(pid) // already gone: a no-op
  })

  it('Loop.discard sends the stopDone farewell by default, or a custom one, before leaving', async () => {
    const w = world()
    await ready(w)
    const a = await join(w, 1)
    await w.loop.discard(a.pid)
    expect(w.sentTo(a.convo).at(-1)).toBe(COPY.stopDone)
    const b = await join(w, 2)
    await w.loop.discard(b.pid, 'custom bye')
    expect(w.sentTo(b.convo).at(-1)).toBe('custom bye')
    expect(w.chat.left).toEqual([a.convo, b.convo])
  })

  it('a discard-pending marker (consent page, then a crash) is finished by the next tick', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    w.participants.markDiscardPending(pid)
    await w.loop.tick(T0 + MIN)
    expect(w.count('participants')).toBe(0)
    expect(w.participants.pendingDiscards()).toEqual([])
    expect(w.chat.left).toEqual([convo])
  })

  it('a throwing participants.discard does not stop the rest of the tick (poll, turns, drain)', async () => {
    const w = world()
    await ready(w)
    const a = await join(w, 1)
    const b = await join(w, 2)
    w.participants.markDiscardPending(a.pid)
    const real = w.participants.discard.bind(w.participants)
    vi.spyOn(w.participants, 'discard').mockImplementationOnce(() => {
      throw new Error('SECRET busy')
    })
    w.chat.queueEvents([w.message(b.convo, b.did, 'still here')])
    await expect(w.loop.tick(T0 + MIN)).resolves.toBeUndefined()
    expect(w.model.requests.length).toBeGreaterThan(0)
    expect(w.sentTo(b.convo).length).toBeGreaterThan(1)
    expect(stdout.mock.calls.map((c: unknown[]) => String(c[0])).join('')).not.toContain('SECRET')
    expect(w.participants.pendingDiscards()).toEqual([a.pid]) // retried next tick
    vi.mocked(w.participants.discard).mockImplementation(real)
    await w.loop.tick(T0 + 2 * MIN)
    expect(w.participants.pendingDiscards()).toEqual([])
  })

  it('an orphaned discard marker (row already gone) is cleared', async () => {
    const w = world()
    await ready(w)
    w.db.prepare("INSERT INTO meta (key, value) VALUES ('loop:discard:ghost', '1')").run()
    await w.loop.tick(T0 + MIN)
    expect(w.participants.pendingDiscards()).toEqual([])
  })

  it('feeds the metrics sink: started, turns and discards', async () => {
    const w = world()
    await ready(w)
    const { pid, convo, did } = await join(w, 1)
    const line = (n: string) => w.metrics.render(T0).split('\n').find((l) => l.startsWith(n + ' '))
    expect(line('participants_started_total')).toBe('participants_started_total 1')
    expect(line('turns_total')).toBe('turns_total 0')
    w.chat.queueEvents([w.message(convo, did, 'my answer')])
    await w.loop.tick(T0 + MIN)
    expect(line('turns_total')).toBe('turns_total 1')
    await w.loop.discard(pid)
    expect(line('discards_total')).toBe('discards_total 1')
  })
})

describe('Loop: start and stop', () => {
  it('ticks every 5 s once started, and stops', async () => {
    vi.useFakeTimers()
    try {
      const w = world()
      w.loop.start()
      await vi.advanceTimersByTimeAsync(4999)
      expect(w.chat.seeded).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(w.chat.seeded).toBe(1)
      await w.loop.stop()
      const poll = vi.spyOn(w.chat, 'pollLog')
      await vi.advanceTimersByTimeAsync(20_000)
      expect(poll).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Loop: logging', () => {
  it('never writes DIDs, convo ids or text to stdout', async () => {
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      out += String(chunk)
      return true
    }) as typeof process.stdout.write)
    const w = world()
    await ready(w)
    const { convo } = await join(w, 1)
    w.chat.setProfile('did:plc:young', { createdAt: new Date(T0 - DAY), postsCount: 1 })
    w.chat.queueEvents([w.message(convo, 'did:plc:p1', 'CANARY-TEXT'), w.message('convo-young', 'did:plc:young', 'CANARY-TWO')])
    w.chat.failNextSend()
    await w.loop.tick(T0 + MIN)
    await w.loop.tick(T0 + 2 * MIN)
    expect(out).not.toMatch(/did:plc|convo-|CANARY|reply \d/)
    expect(out).toContain('inbound_received')
  })
})


describe('Loop: final review fixes', () => {
  /** A world whose engine handle can be scripted per participant. */
  const scripted = (over: Partial<LoopEngine> & { onHandle?: (pid: string) => void | Promise<void> }) =>
    world({
      wrap: (e) => ({
        handle: async (pid, text, now) => {
          await over.onHandle?.(pid)
          return e.handle(pid, text, now)
        },
        begin: over.begin ?? ((pid, now) => e.begin(pid, now)),
        forceStrike: (pid, text, now) => e.forceStrike(pid, text, now),
        apply: over.apply ?? ((pid, eff, ids) => e.apply(pid, eff, ids)),
      }),
    })

  async function fill(w: World) {
    for (let i = 1; i <= 20; i++) await join(w, i)
    return join(w, 21)
  }

  it('(I1) "stop" is honoured while queued: stop, stop discards with stopDone, and nobody is begun', async () => {
    const w = world()
    await ready(w)
    const x = await fill(w)
    expect(w.participants.get(x.pid).queued).toBe(true)
    const calls = w.model.requests.length
    w.chat.queueEvents([w.message(x.convo, x.did, 'Stop.')])
    await w.loop.tick(T0 + MIN)
    expect(w.sentTo(x.convo).at(-1)).toBe(COPY.stopConfirm)
    expect(w.participants.get(x.pid).queued).toBe(true)
    w.chat.queueEvents([w.message(x.convo, x.did, 'stop')])
    await w.loop.tick(T0 + 2 * MIN)
    expect(w.participants.byDid(x.did)).toBeNull()
    expect(w.sentTo(x.convo).at(-1)).toBe(COPY.stopDone)
    expect(w.chat.left).toContain(x.convo)
    expect(w.model.requests.length).toBe(calls)
  })

  it('(I1) a queued participant\'s other messages still wait when a stop arrives with them', async () => {
    const w = world()
    await ready(w)
    const x = await fill(w)
    const calls = w.model.requests.length
    w.chat.queueEvents([w.message(x.convo, x.did, 'hello?'), w.message(x.convo, x.did, 'stop')])
    await w.loop.tick(T0 + MIN)
    expect(w.sentTo(x.convo).at(-1)).toBe(COPY.stopConfirm)
    expect(w.participants.get(x.pid).queued).toBe(true)
    const pending = w.db.prepare('SELECT COUNT(*) AS n FROM inbound WHERE participant_id = ? AND processed_at IS NULL AND lease_until IS NULL').get(x.pid) as { n: number }
    expect(pending.n).toBe(1)
    expect(w.model.requests.length).toBe(calls)
  })

  it('(N1) a queued participant\'s unconfirmed "stop" keeps their place in line', async () => {
    const w = world()
    await ready(w)
    const x = await fill(w)
    const y = await join(w, 22)
    const before = w.participants.get(x.pid).lastActiveAt
    expect(before).toBeLessThanOrEqual(w.participants.get(y.pid).lastActiveAt)
    w.chat.queueEvents([w.message(x.convo, x.did, 'stop')])
    await w.loop.tick(T0 + HOUR)
    expect(w.sentTo(x.convo).at(-1)).toBe(COPY.stopConfirm)
    expect(w.participants.get(x.pid).queued).toBe(true)
    expect(w.participants.get(x.pid).lastActiveAt).toBe(before)
  })

  it('(N1) an idle participant back to full slots who says "stop" is re-queued, not let past the cap', async () => {
    const w = world()
    await ready(w)
    const ps = []
    for (let i = 1; i <= 20; i++) ps.push(await join(w, i))
    const x = await join(w, 21) // queued; promoted when p1 goes idle
    const later = T0 + 48 * HOUR
    for (const p of ps.slice(1)) w.participants.touch(p.pid, later - HOUR)
    await w.loop.tick(later)
    expect(w.participants.get(x.pid).queued).toBe(false)
    const p1 = ps[0]!
    const calls = w.model.requests.length
    w.chat.queueEvents([w.message(p1.convo, p1.did, 'stop')])
    await w.loop.tick(later + MIN)
    expect(w.sentTo(p1.convo).slice(-2)).toEqual([COPY.stopConfirm, COPY.queued(1)])
    expect(w.participants.get(p1.pid).queued).toBe(true)
    w.chat.queueEvents([w.message(p1.convo, p1.did, 'never mind, carry on')])
    await w.loop.tick(later + 20 * MIN)
    expect(w.model.requests.length).toBe(calls)
    expect(w.participants.get(p1.pid).queued).toBe(true)
  })

  it('(I1) a rate-limited participant can still stop', async () => {
    const w = world()
    await ready(w)
    const { pid, convo, did } = await join(w, 1)
    for (let i = 0; i < 30; i++) {
      w.chat.queueEvents([w.message(convo, did, `message ${i}`)])
      await w.loop.tick(T0 + (i + 1) * MIN)
    }
    const calls = w.model.requests.length
    w.chat.queueEvents([w.message(convo, did, 'stop')])
    await w.loop.tick(T0 + 32 * MIN)
    expect(w.sentTo(convo).at(-1)).toBe(COPY.stopConfirm)
    w.chat.queueEvents([w.message(convo, did, 'stop')])
    await w.loop.tick(T0 + 33 * MIN)
    expect(w.sentTo(convo).at(-1)).toBe(COPY.stopDone)
    expect(() => w.participants.get(pid)).toThrow()
    expect(w.model.requests.length).toBe(calls)
  })

  it('(I2b) one participant failing in schedule does not stop the others being begun', async () => {
    const w = world()
    await ready(w)
    const mk = async (i: number) => {
      const did = `did:plc:s${i}`
      w.chat.setProfile(did, OLD)
      w.chat.queueEvents([w.message(`cs${i}`, did, 'hi')])
      await w.loop.tick(T0)
      return w.participants.byDid(did)!.id
    }
    const a = await mk(1)
    const b = await mk(2)
    for (const pid of [a, b]) {
      w.participants.setIntake(pid, {}, false)
      w.participants.setSection(pid, 'warmup') // never kicked: schedule finds them
    }
    const real = w.participants.touch.bind(w.participants)
    vi.spyOn(w.participants, 'touch').mockImplementation((pid, now) => {
      if (pid === a) throw new Error('bad row')
      return real(pid, now)
    })
    await expect(w.loop.tick(T0 + MIN)).resolves.toBeUndefined()
    expect(w.transcript.all(b).length).toBeGreaterThan(0)
    expect(w.sentTo('cs2').at(-1)).toMatch(/^reply \d+$/)
  })

  it('(I2c) one participant\'s turn throwing does not stop the others or the drain', async () => {
    const w = world()
    await ready(w)
    const a = await join(w, 1)
    const b = await join(w, 2)
    const inbound = (w.loop as unknown as { inbound: { take: (pid: string, now: number) => unknown } }).inbound
    const real = inbound.take.bind(inbound)
    vi.spyOn(inbound, 'take').mockImplementation((pid: string, now: number) => {
      if (pid === a.pid) throw new Error('bad row')
      return real(pid, now)
    })
    w.chat.queueEvents([w.message(a.convo, a.did, 'one'), w.message(b.convo, b.did, 'two')])
    await expect(w.loop.tick(T0 + MIN)).resolves.toBeUndefined()
    expect(w.sentTo(b.convo).at(-1)).toMatch(/^reply \d+$/)
  })

  it('(I4) each participant\'s reply goes out as soon as their turn is done, not after the slowest', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let slow = ''
    const w = scripted({ onHandle: (pid) => (pid === slow ? gate : undefined) })
    await ready(w)
    const a = await join(w, 1)
    const b = await join(w, 2)
    slow = a.pid
    w.chat.queueEvents([w.message(a.convo, a.did, 'slow one'), w.message(b.convo, b.did, 'fast one')])
    const before = w.sentTo(b.convo).length
    const tick = w.loop.tick(T0 + MIN)
    for (let i = 0; i < 50 && w.sentTo(b.convo).length === before; i++) await new Promise((r) => setImmediate(r))
    expect(w.sentTo(b.convo).length).toBe(before + 1)
    release()
    await tick
    expect(w.sentTo(a.convo).at(-1)).toMatch(/^reply \d+$/)
  })

  it('(I5) a failing turn backs off 2, 4, 8, 16 minutes, gives up after 5, and retries on a new message', async () => {
    let handles = 0
    const w = scripted({
      onHandle: () => {
        handles++
        throw new Error('model down')
      },
    })
    await ready(w)
    const { convo, did } = await join(w, 1)
    const T1 = T0 + 10 * MIN
    w.chat.queueEvents([w.message(convo, did, 'anyone?')])
    const at = async (m: number) => w.loop.tick(T1 + m * MIN)
    await at(0)
    expect(handles).toBe(1)
    await at(2)
    expect(handles).toBe(2)
    await at(5)
    expect(handles).toBe(2)
    await at(6)
    expect(handles).toBe(3)
    await at(13)
    expect(handles).toBe(3)
    await at(14)
    expect(handles).toBe(4)
    await at(30)
    expect(handles).toBe(5)
    expect(logged('turn_abandoned')).toBe(1)
    await at(90)
    await at(200)
    expect(handles).toBe(5)
    w.chat.queueEvents([w.message(convo, did, 'hello again')])
    await at(201)
    expect(handles).toBe(6)
  })

  it('(I5) spend is metered even when apply throws after a successful model call', async () => {
    const w = scripted({
      apply: undefined,
    })
    await ready(w)
    const { convo, did } = await join(w, 1)
    const engine = w.engine
    const spy = vi.spyOn(engine, 'apply')
    // The loop holds the wrapper, which calls the real engine.apply: make that throw for the turn.
    spy.mockImplementation(() => {
      throw new Error('disk full')
    })
    const before = w.budget.status(T0).totalUsd
    w.chat.queueEvents([w.message(convo, did, 'expensive')])
    await w.loop.tick(T0 + MIN)
    expect(w.budget.status(T0).totalUsd - before).toBeCloseTo((1000 * 4 + 100 * 20) / 1e6, 10)
  })

  it('(I10) at the daily cap a participant is held until the next local midnight; no turn_sent, turns_total unchanged', async () => {
    let handles = 0
    const w = scripted({ onHandle: () => void handles++ })
    await ready(w)
    const { convo, did } = await join(w, 1)
    w.db.prepare('INSERT INTO ledger (day, usd) VALUES (?, 100) ON CONFLICT(day) DO UPDATE SET usd = 100').run(w.budget.day(T0))
    const sent0 = logged('turn_sent')
    const turns = () => w.metrics.render(T0).split('\n').find((l) => l.startsWith('turns_total '))
    const turns0 = turns()
    w.chat.queueEvents([w.message(convo, did, 'are you there')])
    await w.loop.tick(T0 + MIN)
    expect(handles).toBe(1)
    expect(w.sentTo(convo).at(-1)).toBe(COPY.backTomorrow)
    for (let h = 1; h <= 13; h++) await w.loop.tick(T0 + h * HOUR)
    expect(handles).toBe(1)
    expect(logged('turn_sent')).toBe(sent0)
    expect(turns()).toBe(turns0)
    // 00:00 in New York is 05:00 UTC: T0 (15:00 UTC) + 14 h.
    await w.loop.tick(T0 + 14 * HOUR)
    expect(handles).toBe(2)
    expect(w.sentTo(convo).at(-1)).toMatch(/^reply \d+$/)
    expect(logged('turn_sent')).toBe(sent0 + 1)
  })

  it('(minor) a discard marker whose participant lookup fails for another reason is kept', async () => {
    const w = world()
    await ready(w)
    const a = await join(w, 1)
    w.participants.markDiscardPending(a.pid)
    const real = w.participants.get.bind(w.participants)
    const spy = vi.spyOn(w.participants, 'get').mockImplementation((pid) => {
      if (pid === a.pid) throw new Error('disk I/O error')
      return real(pid)
    })
    await w.loop.tick(T0 + MIN)
    expect(w.participants.pendingDiscards()).toEqual([a.pid])
    spy.mockRestore()
    await w.loop.tick(T0 + 2 * MIN)
    expect(w.participants.pendingDiscards()).toEqual([])
  })

  it('(I2d) records the last successful tick for /metrics, but not when the poll fails', async () => {
    const w = world()
    const line = () => w.metrics.render(T0).split('\n').find((l) => l.startsWith('last_tick_success_timestamp_seconds '))
    expect(line()).toBe('last_tick_success_timestamp_seconds 0')
    await w.loop.tick(T0)
    expect(line()).toBe(`last_tick_success_timestamp_seconds ${T0 / 1000}`)
    vi.spyOn(w.chat, 'pollLog').mockRejectedValue(new Error('down'))
    await w.loop.tick(T0 + MIN)
    expect(line()).toBe(`last_tick_success_timestamp_seconds ${T0 / 1000}`)
  })
})
