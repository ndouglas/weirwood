import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Budget } from '../src/budget.js'
import { FakeChat } from '../src/chat.js'
import { Engine } from '../src/engine.js'
import { COPY } from '../src/guide/copy.js'
import { runLifecycle } from '../src/lifecycle.js'
import { Loop } from '../src/loop.js'
import { FakeModel } from '../src/model.js'
import { Participants } from '../src/store/participants.js'
import { Transcript } from '../src/store/transcript.js'
import { tempDb, testKeyring } from './helpers.js'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const T0 = Date.UTC(2027, 0, 4, 15, 0, 0)
const GRACE = T0 + 11 * DAY
const WINDOW = { opens: new Date(T0 - DAY), closes: new Date(T0 + 7 * DAY), graceEnds: new Date(GRACE) }
const usage = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0 }
const OLD = { createdAt: new Date(T0 - 400 * DAY), postsCount: 100 }

function world(shared?: { db: ReturnType<typeof tempDb>; keys: ReturnType<typeof testKeyring>; chat: FakeChat }) {
  const db = shared?.db ?? tempDb()
  const keys = shared?.keys ?? testKeyring()
  const chat = shared?.chat ?? new FakeChat()
  const participants = new Participants(db, keys)
  const transcript = new Transcript(db, participants, keys)
  const budget = new Budget(db, { timezone: 'America/New_York' })
  let n = 0
  const model = new FakeModel(() => ({ reply: `reply ${++n}`, sidecar: { sectionDone: false, captured: {} }, usage }))
  const engine = new Engine({ db, participants, transcript, budget, model, keys, publishedAt: null })
  const loop = new Loop({
    db, chat, engine, participants, budget, keys, window: WINDOW,
    copy: { aboutUrl: 'https://w.test/about', deleteBy: 'June 30, 2027' },
    linkFor: (_pid, kind) => `https://w.test/${kind}/tok-${Math.random().toString(36).slice(2)}`,
  })
  const sentTo = (c: string) => chat.sent.filter((s) => s.convoId === c).map((s) => s.text)
  const life = (now: number) => runLifecycle(now, { loop, participants, window: WINDOW })
  return { db, keys, chat, participants, model, loop, sentTo, life }
}
type World = ReturnType<typeof world>

async function join(w: World, i: number) {
  const did = `did:plc:p${i}`
  const convo = `convo-${i}`
  w.chat.setProfile(did, OLD)
  w.chat.queueEvents([{ kind: 'message', convoId: convo, senderDid: did, messageId: `m-${i}`, text: 'hi', sentAt: new Date(T0) }])
  await w.loop.tick(T0)
  const pid = w.participants.byDid(did)!.id
  w.participants.setIntake(pid, {}, false)
  w.participants.setSection(pid, 'warmup')
  await w.loop.kick(pid, T0)
  await w.loop.tick(T0)
  return { pid, convo }
}

let stdout: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('lifecycle', () => {
  it('does nothing before GRACE_ENDS', async () => {
    const w = world()
    await w.loop.tick(T0)
    const a = await join(w, 1)
    const sent0 = w.sentTo(a.convo).length
    await w.life(GRACE - MIN)
    await w.loop.tick(GRACE - MIN)
    expect(w.participants.get(a.pid).section).toBe('warmup')
    expect(w.sentTo(a.convo)).toHaveLength(sent0)
  })

  it('moves a pre-strike participant into strike (not consent) and nudges once, across 3 runs, with no model call', async () => {
    const w = world()
    await w.loop.tick(T0)
    const a = await join(w, 1)
    const calls = w.model.requests.length
    const sent0 = w.sentTo(a.convo).length
    for (let i = 0; i < 3; i++) {
      await w.life(GRACE + MIN * (i + 1))
      await w.loop.tick(GRACE + MIN * (i + 1))
    }
    expect(w.participants.get(a.pid).section).toBe('strike')
    expect(w.sentTo(a.convo).slice(sent0)).toEqual([COPY.strikePrompt, COPY.wrappingUp])
    expect(w.model.requests.length).toBe(calls)
  })

  it('a participant already in strike gets the nudge only', async () => {
    const w = world()
    await w.loop.tick(T0)
    const a = await join(w, 1)
    w.participants.setSection(a.pid, 'strike')
    const sent0 = w.sentTo(a.convo).length
    await w.life(GRACE + MIN)
    await w.loop.tick(GRACE + MIN)
    expect(w.sentTo(a.convo).slice(sent0)).toEqual([COPY.wrappingUp])
    expect(w.participants.get(a.pid).section).toBe('strike')
  })

  it('awaiting_consent gets the nudge plus a consent link, once, even across a restart', async () => {
    const w = world()
    await w.loop.tick(T0)
    const a = await join(w, 1)
    w.participants.setSection(a.pid, 'awaiting_consent')
    const sent0 = w.sentTo(a.convo).length
    await w.life(GRACE + MIN)
    await w.loop.tick(GRACE + MIN)
    const w2 = world(w) // a new Loop on the same database
    await w2.life(GRACE + 2 * MIN)
    await w2.loop.tick(GRACE + 2 * MIN)
    await w2.life(GRACE + 3 * MIN)
    await w2.loop.tick(GRACE + 3 * MIN)
    const out = w.sentTo(a.convo).slice(sent0)
    expect(out).toHaveLength(2)
    expect(out[0]).toBe(COPY.wrappingUp)
    expect(out[1]).toMatch(/^https:\/\/w\.test\/consent\//)
  })

  it('never-started participants are discarded at GRACE_ENDS with closedBeforeStart, once', async () => {
    const w = world()
    await w.loop.tick(T0)
    const did = 'did:plc:fresh'
    w.chat.setProfile(did, OLD)
    w.chat.queueEvents([{ kind: 'message', convoId: 'c-f', senderDid: did, messageId: 'mf', text: 'hi', sentAt: new Date(T0) }])
    await w.loop.tick(T0)
    const pid = w.participants.byDid(did)!.id
    expect(w.participants.get(pid).section).toBe('awaiting_intake')
    await w.life(GRACE + MIN)
    await w.life(GRACE + 2 * MIN)
    expect(() => w.participants.get(pid)).toThrow()
    expect(w.sentTo('c-f').filter((t) => t === COPY.closedBeforeStart)).toHaveLength(1)
  })

  it('at GRACE_ENDS + 3 d everyone not done is discarded with the lifecycle farewell; done is untouched', async () => {
    const w = world()
    await w.loop.tick(T0)
    const a = await join(w, 1)
    const b = await join(w, 2)
    const c = await join(w, 3)
    w.participants.setSection(a.pid, 'awaiting_consent')
    w.participants.setSection(b.pid, 'done')
    w.participants.setTier(b.pid, 'quotes', false)
    w.participants.setSection(c.pid, 'strike')
    const calls = w.model.requests.length
    await w.life(GRACE + 3 * DAY - MIN)
    expect(w.participants.get(a.pid).section).toBe('awaiting_consent')
    await w.life(GRACE + 3 * DAY + 1000)
    expect(() => w.participants.get(a.pid)).toThrow()
    expect(() => w.participants.get(c.pid)).toThrow()
    expect(w.participants.get(b.pid).section).toBe('done')
    expect(w.sentTo(a.convo).at(-1)).toBe(COPY.unconsentedDiscarded)
    expect(w.sentTo(c.convo).at(-1)).toBe(COPY.unconsentedDiscarded)
    expect(w.sentTo(b.convo).at(-1)).not.toBe(COPY.unconsentedDiscarded)
    expect(w.sentTo(a.convo)).not.toContain(COPY.stopDone)
    expect(w.model.requests.length).toBe(calls)
    expect((w.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'loop:nudged:%'").get() as { n: number }).n).toBe(0)
  })
})

describe('lifecycle: races and skips', () => {
  it('a participant who chooses during an earlier farewell send survives the +3d discard, tier intact', async () => {
    const w = world()
    await w.loop.tick(T0)
    const a = await join(w, 1)
    const b = await join(w, 2)
    w.participants.setSection(a.pid, 'awaiting_consent')
    w.participants.setSection(b.pid, 'awaiting_consent')
    const send = w.chat.send.bind(w.chat)
    let survivor: typeof a | undefined
    w.chat.send = async (convo: string, text: string) => {
      if (text === COPY.unconsentedDiscarded && !survivor) {
        // the web consent POST lands for the other participant while this farewell is in flight
        survivor = convo === a.convo ? b : a
        w.participants.setTier(survivor.pid, 'quotes', false)
        w.participants.setSection(survivor.pid, 'done')
      }
      return send(convo, text)
    }
    await w.life(GRACE + 3 * DAY + 1000)
    const gone = survivor === a ? b : a
    expect(() => w.participants.get(gone.pid)).toThrow()
    const kept = w.participants.get(survivor!.pid)
    expect([kept.section, kept.tier]).toEqual(['done', 'quotes'])
    expect(w.sentTo(survivor!.convo)).not.toContain(COPY.unconsentedDiscarded)
  })

  it('a queued, started participant is struck by the tick and nudged exactly once', async () => {
    const w = world()
    await w.loop.tick(T0)
    const a = await join(w, 1)
    w.participants.setQueued(a.pid, true)
    const sent0 = w.sentTo(a.convo).length
    await w.life(GRACE + MIN) // skipped: queued
    expect(w.sentTo(a.convo)).toHaveLength(sent0)
    await w.loop.tick(GRACE + MIN) // admit un-queues and strikes
    await w.life(GRACE + 2 * MIN)
    await w.life(GRACE + 3 * MIN)
    await w.loop.tick(GRACE + 3 * MIN)
    expect(w.participants.get(a.pid).section).toBe('strike')
    expect(w.sentTo(a.convo).slice(sent0)).toEqual([COPY.strikePrompt, COPY.wrappingUp])
  })

  it('a pre-strike participant with pending inbound is left to the tick, then nudged exactly once', async () => {
    const w = world()
    await w.loop.tick(T0)
    const a = await join(w, 1)
    const before = w.sentTo(a.convo).length
    vi.spyOn(Engine.prototype, 'forceStrike').mockRejectedValueOnce(new Error('boom')) // the turn fails: inbound stays pending
    w.chat.queueEvents([{ kind: 'message', convoId: a.convo, senderDid: 'did:plc:p1', messageId: 'late-1', text: 'one more thing', sentAt: new Date(GRACE) }])
    await w.loop.tick(GRACE + MIN)
    await w.life(GRACE + 2 * MIN)
    expect(w.sentTo(a.convo)).toHaveLength(before) // lifecycle skipped: no strike prompt, no nudge
    await w.loop.tick(GRACE + 2 * 60 * MIN) // the lease has expired; the tick answers with the strike prompt
    await w.life(GRACE + 2 * 60 * MIN + MIN)
    await w.life(GRACE + 2 * 60 * MIN + 2 * MIN)
    await w.loop.tick(GRACE + 2 * 60 * MIN + 2 * MIN)
    const out = w.sentTo(a.convo).slice(before)
    expect(out.filter((t) => t === COPY.wrappingUp)).toHaveLength(1)
    expect(out.filter((t) => t === COPY.strikePrompt)).toHaveLength(1)
    expect(w.participants.get(a.pid).section).toBe('strike')
  })
})

describe('lifecycle: the one mid-window reminder', () => {
  const LABEL = 'Monday, January 11'
  const remindLife = (w: World, now: number) =>
    runLifecycle(now, { loop: w.loop, participants: w.participants, window: { graceEnds: WINDOW.graceEnds, closes: WINDOW.closes }, closesLabel: LABEL })

  async function arrive(w: World, i: number) {
    const did = `did:plc:p${i}`
    const convo = `convo-${i}`
    w.chat.setProfile(did, OLD)
    w.chat.queueEvents([{ kind: 'message', convoId: convo, senderDid: did, messageId: `m-${i}`, text: 'hi', sentAt: new Date(T0) }])
    await w.loop.tick(T0)
    return { pid: w.participants.byDid(did)!.id, convo }
  }

  it('reminds someone partway once, after a quiet day, with their part number', async () => {
    const w = world()
    await w.loop.tick(T0)
    const a = await join(w, 1)
    w.participants.setSection(a.pid, 'ethics')
    const sent0 = w.sentTo(a.convo).length
    const quiet = w.participants.get(a.pid).lastActiveAt
    await remindLife(w, quiet + DAY - MIN)
    await w.loop.tick(quiet + DAY - MIN)
    expect(w.sentTo(a.convo)).toHaveLength(sent0)
    for (let i = 0; i < 3; i++) {
      await remindLife(w, quiet + DAY + i * 60 * MIN)
      await w.loop.tick(quiet + DAY + i * 60 * MIN)
    }
    expect(w.sentTo(a.convo).slice(sent0)).toEqual([COPY.reminder(4, LABEL)])
    expect(w.participants.get(a.pid).section).toBe('ethics')
  })

  it('reminds someone who never filled in intake with the intake version', async () => {
    const w = world()
    await w.loop.tick(T0)
    const a = await arrive(w, 1)
    expect(w.participants.get(a.pid).section).toBe('awaiting_intake')
    const sent0 = w.sentTo(a.convo).length
    await remindLife(w, T0 + DAY + MIN)
    await w.loop.tick(T0 + DAY + MIN)
    expect(w.sentTo(a.convo).slice(sent0)).toEqual([COPY.reminderIntake(LABEL)])
  })

  it('skips strike, awaiting consent, done, the queued, and everyone once the window has closed', async () => {
    const w = world()
    await w.loop.tick(T0)
    const ps = [await join(w, 1), await join(w, 2), await join(w, 3), await join(w, 4), await join(w, 5)]
    w.participants.setSection(ps[0]!.pid, 'strike')
    w.participants.setSection(ps[1]!.pid, 'awaiting_consent')
    w.participants.setSection(ps[2]!.pid, 'done')
    w.db.prepare('UPDATE participants SET queued = 1 WHERE id = ?').run(ps[3]!.pid)
    const sent0 = ps.map((p) => w.sentTo(p.convo).length)
    await remindLife(w, T0 + DAY + MIN)
    await w.loop.tick(T0 + DAY + MIN)
    expect(ps.slice(0, 4).map((p, i) => w.sentTo(p.convo).length - sent0[i]!)).toEqual([0, 0, 0, 0])
    // The fifth was reminded during the window; a sixth, quiet past the close, never is.
    expect(w.sentTo(ps[4]!.convo).slice(sent0[4]!)).toEqual([COPY.reminder(1, LABEL)])
    const late = await join(w, 6)
    const late0 = w.sentTo(late.convo).length
    await remindLife(w, WINDOW.closes.getTime() + MIN)
    await w.loop.tick(WINDOW.closes.getTime() + MIN)
    expect(w.sentTo(late.convo)).toHaveLength(late0)
  })
})
