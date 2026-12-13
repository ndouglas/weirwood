import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Budget } from '../src/budget.js'
import { FakeChat, type ChatEvent } from '../src/chat.js'
import type { Keyring } from '../src/crypto.js'
import { Engine } from '../src/engine.js'
import { COPY } from '../src/guide/copy.js'
import { Loop, type LoopEngine } from '../src/loop.js'
import { FakeModel, type TurnRequest } from '../src/model.js'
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

function world(opts: { db?: Database.Database; keys?: Keyring; chat?: FakeChat; wrap?: (e: Engine) => LoopEngine } = {}) {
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
  const loop = new Loop({
    db,
    chat,
    engine: opts.wrap ? opts.wrap(engine) : engine,
    participants,
    budget,
    keys,
    window: WINDOW,
    copy: { aboutUrl: 'https://w.test/about', deleteBy: 'June 30, 2027' },
    linkFor: (pid, kind) => {
      links.push({ pid, kind })
      return `https://w.test/${kind}/tok${links.length}`
    },
  })
  let msg = 0
  const message = (convoId: string, senderDid: string, text: string): ChatEvent => ({
    kind: 'message',
    convoId,
    senderDid,
    messageId: `msg-${convoId}-${++msg}-${Math.random()}`,
    text,
    sentAt: new Date(T0),
  })
  /** Texts sent to a convo, in order. */
  const sentTo = (convoId: string) => chat.sent.filter((s) => s.convoId === convoId).map((s) => s.text)
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  return { db, keys, chat, participants, transcript, budget, outbox, model, engine, loop, links, message, sentTo, count }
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
beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write)
})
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

  it('the 31st message in an hour is not processed until the hour rolls', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    const calls0 = w.model.requests.length
    for (let i = 0; i < 31; i++) {
      w.chat.queueEvents([w.message(convo, 'did:plc:p1', `message ${i}`)])
      await w.loop.tick(T0 + (i + 1) * MIN)
    }
    expect(w.model.requests.length - calls0).toBe(30)
    const pending = () => (w.db.prepare('SELECT COUNT(*) AS n FROM inbound WHERE participant_id = ? AND processed_at IS NULL').get(pid) as { n: number }).n
    expect(pending()).toBe(1)
    await w.loop.tick(T0 + 60 * MIN)
    expect(pending()).toBe(1)
    await w.loop.tick(T0 + 61 * MIN + 1)
    expect(pending()).toBe(0)
    expect(w.model.requests.length - calls0).toBe(31)
    expect(w.sentTo(convo).at(-1)).toBe(`reply ${calls0 + 31}`)
  })

  it('loop guard: a repeating pair pauses the participant until a different message arrives', async () => {
    const w = world()
    await ready(w)
    const { pid, convo } = await join(w, 1)
    const calls0 = w.model.requests.length
    let t = T0
    const say = async (text: string) => {
      w.chat.queueEvents([w.message(convo, 'did:plc:p1', text)])
      await w.loop.tick((t += MIN))
    }
    await say('ping')
    await say('pong')
    await say('ping')
    expect(w.model.requests.length - calls0).toBe(3)
    await say('pong') // repeats the previous two: paused, not processed
    await say('ping')
    await say('pong')
    expect(w.model.requests.length - calls0).toBe(3)
    await say('something new')
    expect(w.model.requests.length - calls0).toBe(4)
    // The guard state is content-free.
    const meta = JSON.stringify(w.db.prepare('SELECT key, value FROM meta').all())
    expect(meta).not.toMatch(/ping|pong|something/)
    expect(meta).toContain(pid)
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

