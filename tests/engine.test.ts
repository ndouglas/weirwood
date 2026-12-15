import { describe, expect, it } from 'vitest'
import { Budget, INTERVIEW_HARD_STOP_USD } from '../src/budget.js'
import { capReply, Engine, REPLY_MAX_GRAPHEMES, STRIKE_MAX_CALLS, type Effects } from '../src/engine.js'
import { excerpt, graphemes, splitForDm } from '../src/engine/text.js'
import { COPY } from '../src/guide/copy.js'
import { CARDS } from '../src/guide/deck.js'
import { SECTION_ORDER, STIMULUS_PARAGRAPH, sectionBrief } from '../src/guide/guide.js'
import { buildMessages, FakeModel, type TurnRequest, type TurnResult } from '../src/model.js'
import { Outbox } from '../src/store/outbox.js'
import { Participants } from '../src/store/participants.js'
import { Transcript } from '../src/store/transcript.js'
import type { Section } from '../src/types.js'
import { tempDb, testKeyring } from './helpers.js'

const T0 = Date.UTC(2026, 11, 14, 15, 0, 0) // 10:00 in New York
const MIN = 60_000
const usage = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0 }

type Script = (req: TurnRequest, n: number) => { reply?: string; sidecar?: unknown }

function setup(opts: { isAgent?: boolean; publishedAt?: Date | null; script?: Script } = {}) {
  const db = tempDb()
  const keys = testKeyring()
  const participants = new Participants(db, keys)
  const transcript = new Transcript(db, participants, keys)
  const budget = new Budget(db, { timezone: 'America/New_York' })
  const outbox = new Outbox(db, participants, keys)
  const script: Script = opts.script ?? ((_, n) => ({ reply: `reply ${n}`, sidecar: { sectionDone: true, captured: {} } }))
  let calls = 0
  const model = new FakeModel((req) => {
    const r = script(req, ++calls)
    return { reply: r.reply ?? `reply ${calls}`, sidecar: (r.sidecar ?? { sectionDone: false, captured: {} }) as TurnResult['sidecar'], usage }
  })
  const pid = participants.create('did:plc:enginecanary', 'convo-e', T0).id
  participants.setIntake(pid, {}, opts.isAgent ?? false)
  let seq = 0
  const rng = () => ((seq = (seq * 9301 + 49297) % 233280) / 233280)
  const engine = new Engine({ db, participants, transcript, budget, model, keys, publishedAt: opts.publishedAt ?? null, rng })
  let msg = 0
  const inbound = (now: number) =>
    Number(
      db
        .prepare('INSERT INTO inbound (participant_id, message_id, sealed, received_at) VALUES (?, ?, ?, ?)')
        .run(pid, `m${++msg}`, Buffer.from('sealed'), now).lastInsertRowid,
    )
  /** Assert the stored transcript satisfies R15 (buildMessages throws otherwise). */
  const checkR15 = () => {
    const section = participants.get(pid).section
    const history = [...transcript.all(pid), { id: 0, role: 'participant' as const, text: 'next', section, at: 0 }]
    expect(() => buildMessages({ history, section })).not.toThrow()
  }
  const say = async (text: string, now = T0): Promise<Effects> => {
    const id = inbound(now)
    const e = await engine.handle(pid, text, now)
    engine.apply(pid, e, [id])
    checkR15()
    return e
  }
  const begin = async (now = T0) => {
    participants.setSection(pid, 'warmup')
    const e = await engine.begin(pid, now)
    engine.apply(pid, e, [])
    checkR15()
    return e
  }
  return { db, keys, participants, transcript, budget, outbox, model, engine, pid, say, begin, inbound, checkR15, section: () => participants.get(pid).section }
}

const texts = (e: Effects) => e.outbound.map((o) => ('text' in o ? o.text : `<link:${o.link}>`))

describe('Engine: sections', () => {
  it('walks the happy path from warmup to awaiting_consent along SECTION_ORDER', async () => {
    const s = setup()
    const visited: Section[] = []
    await s.begin()
    visited.push(s.section())
    const outs: Effects[] = []
    while (s.section() !== 'strike') {
      outs.push(await s.say(`answer in ${s.section()}`))
      visited.push(s.section())
    }
    const last = await s.say('nothing')
    visited.push(s.section())
    expect(visited).toEqual([...SECTION_ORDER, 'awaiting_consent'])
    expect(last.outbound).toEqual([{ link: 'consent' }])

    // Every model call in a section carried that section's brief before its first reply in that section.
    const p = s.participants.get(s.pid)
    for (const sec of SECTION_ORDER.slice(0, -1)) {
      const req = s.model.requests.find((r) => r.section === sec)!
      expect(req.history.some((t) => t.role === 'system' && t.text === sectionBrief(sec, { isAgent: false, dealt: CARDS.filter((c) => p.dealt.includes(c.id)) }))).toBe(true)
    }
    // The edgy reminder was sent on entering edgy, after the reply, and precedes the first edgy model turn.
    const intoEdgy = outs.find((e) => e.section === 'edgy')!
    expect(texts(intoEdgy).at(-1)).toBe(COPY.edgyReminder)
    const firstEdgy = s.model.requests.find((r) => r.section === 'edgy')!
    const at = firstEdgy.history.findIndex((t) => t.text === COPY.edgyReminder)
    expect(at).toBeGreaterThan(-1)
    expect(firstEdgy.history.slice(at + 1).some((t) => t.role === 'interviewer')).toBe(false)
    // The stimulus paragraph is sent by code, on entering stimulus, and stored as an interviewer turn.
    const intoStim = outs.find((e) => e.section === 'stimulus')!
    expect(texts(intoStim).at(-1)).toBe(STIMULUS_PARAGRAPH)
    expect(s.transcript.all(s.pid).some((t) => t.role === 'interviewer' && t.section === 'stimulus' && t.text === STIMULUS_PARAGRAPH)).toBe(true)
    // Entering strike sends the strike prompt; cards were dealt on entering edgy.
    expect(texts(outs.find((e) => e.section === 'strike')!).at(-1)).toBe(COPY.strikePrompt)
    expect(p.dealt).toHaveLength(4)
  })

  it('(Review Focus 5) a malformed sidecar advances one step at most, stores nothing bogus and still replies', async () => {
    const s = setup({ script: () => ({ reply: 'hi back', sidecar: { sectionDone: true, captured: { pDoom: 'lots', bogus: 1 } } }) })
    await s.begin()
    const e = await s.say('hello')
    expect(s.section()).toBe('outlook')
    expect(e.outbound).toEqual([{ text: 'hi back' }, { text: COPY.progress(1, 'how you see AI going', true) }])
    expect(s.participants.fields(s.pid)).toEqual({})
    expect(s.participants.fields(s.pid)).not.toHaveProperty('pDoom')
  })

  it('(Review Focus 5) ignores a sidecar that is not an object, claims a section, or has a non-boolean sectionDone', async () => {
    const bad: unknown[] = [null, 'done', { sectionDone: 'yes', captured: null }, { sectionDone: false, section: 'done', captured: { pDoom: 2000 } }]
    let i = 0
    const s = setup({ script: () => ({ reply: 'still here', sidecar: bad[i++] }) })
    await s.begin()
    for (let k = 1; k < bad.length; k++) {
      const e = await s.say('hello')
      expect(s.section()).toBe('warmup')
      expect(e.outbound).toEqual([{ text: 'still here' }])
    }
    expect(s.participants.fields(s.pid)).toEqual({})
  })

  it('each finished part gets a code-sent progress line after the closing reply, not stored, none before strike', async () => {
    const s = setup({ script: () => ({ reply: 'closing', sidecar: { sectionDone: true, captured: {} } }) })
    await s.begin()
    const lines: string[] = []
    for (let i = 0; i < 6; i++) {
      const e = await s.say(`message ${i}`)
      expect(e.outbound[0]).toEqual({ text: 'closing' })
      lines.push(...e.outbound.map((o) => ('text' in o ? o.text : '')).filter((t) => t.startsWith('✓')))
    }
    expect(s.section()).toBe('strike')
    expect(lines).toEqual([
      "✓ Part 1 of 6 done. Next: how you see AI going. Reply whenever you're ready.",
      '✓ Part 2 of 6 done. Next: a short passage to react to.',
      "✓ Part 3 of 6 done. Next: ethics. Reply whenever you're ready.",
      '✓ Part 4 of 6 done. Next: edgy takes.',
      "✓ Part 5 of 6 done. Next: open floor. Reply whenever you're ready.",
    ])
    expect(s.transcript.all(s.pid).some((t) => t.text.startsWith('✓'))).toBe(false)
    s.checkR15()
  })

  it('the progress line comes before the stimulus passage', async () => {
    const s = setup({ script: () => ({ reply: 'closing', sidecar: { sectionDone: true, captured: {} } }) })
    await s.begin()
    s.participants.setSection(s.pid, 'outlook')
    const e = await s.say('done with outlook')
    expect(e.outbound.map((o) => ('text' in o ? o.text : ''))).toEqual(['closing', COPY.progress(2, 'a short passage to react to', false), ...splitForDm(STIMULUS_PARAGRAPH)])
  })

  it('a sidecar can never reach awaiting_consent or done except through the strike flow', async () => {
    const s = setup({
      script: () => ({ reply: 'r', sidecar: { sectionDone: true, captured: {}, section: 'done', next: 'awaiting_consent' } }),
    })
    await s.begin()
    // 6 turns reach strike; stay under STRIKE_MAX_CALLS there (that cap is a code-owned exit).
    for (let i = 0; i < 6 + STRIKE_MAX_CALLS - 1; i++) {
      await s.say(`message ${i}`)
      expect(['awaiting_consent', 'done']).not.toContain(s.section())
    }
    expect(s.section()).toBe('strike')
  })

  it('drops card ratings for cards not dealt and normalizes captured values', async () => {
    let captured: unknown = {}
    const s = setup({ script: () => ({ reply: 'r', sidecar: { sectionDone: false, captured } }) })
    await s.begin()
    s.participants.setSection(s.pid, 'edgy')
    s.db.prepare('UPDATE participants SET dealt_json = ? WHERE id = ?').run(JSON.stringify(['c01', 'c02', 'c03', 'c04']), s.pid)
    captured = { cardRatings: { c01: 6, c09: 2, c02: 9, c03: 2.5 }, pDoom: 45, pFoom: '30%', pZoo: 'declined', stimulusWonderYikes: 8, wrongAbout: 'zoo' }
    await s.say('ratings')
    expect(s.participants.fields(s.pid)).toEqual({ cardRatings: { c01: 6 }, pDoom: 0.45, pFoom: 0.3, pZoo: 'declined', wrongAbout: 'zoo' })
  })

  it('deals cards on entering edgy and persists them', async () => {
    const s = setup()
    await s.begin()
    s.participants.setSection(s.pid, 'ethics')
    await s.say('ethics answer')
    expect(s.section()).toBe('edgy')
    const dealt = s.participants.get(s.pid).dealt
    expect(dealt).toHaveLength(4)
    for (const id of dealt) expect(CARDS.map((c) => c.id)).toContain(id)
  })

  it('begin makes the first turn once, with the warmup brief, and ignores sectionDone', async () => {
    const s = setup()
    const e = await s.begin()
    expect(e.outbound).toEqual([{ text: 'reply 1' }])
    expect(s.section()).toBe('warmup')
    expect(s.model.requests[0]!.history.map((t) => t.role)).toEqual(['system'])
    const again = await s.engine.begin(s.pid, T0)
    expect(again.outbound).toEqual([])
    expect(s.model.requests).toHaveLength(1)
  })

  it('splits long replies into DM-sized messages', async () => {
    // Over one DM, under REPLY_MAX_GRAPHEMES.
    const long = Array.from({ length: 22 }, (_, i) => `Sentence number ${i} is here to make this reply long.`).join(' ')
    expect(graphemes(long)).toBeGreaterThan(1000)
    expect(graphemes(long)).toBeLessThanOrEqual(REPLY_MAX_GRAPHEMES)
    const s = setup({ script: () => ({ reply: long, sidecar: { sectionDone: false, captured: {} } }) })
    const e = await s.begin()
    expect(e.outbound.length).toBeGreaterThan(1)
    for (const t of texts(e)) expect(graphemes(t)).toBeLessThanOrEqual(1000)
    expect(texts(e).join(' ')).toBe(long)
  })
})

describe('Engine: commands', () => {
  it('stop, stop discards', async () => {
    const s = setup()
    await s.begin()
    const first = await s.say('stop')
    expect(first.outbound).toEqual([{ text: COPY.stopConfirm }])
    expect(first.discard).toBeFalsy()
    const second = await s.say('  STOP ', T0 + 5 * MIN)
    expect(second.discard).toBe(true)
    expect(second.outbound).toEqual([{ text: COPY.stopDone }])
    expect(s.model.requests).toHaveLength(1)
  })

  it('stop, hello, stop does not discard; nor does a second stop after 10 minutes', async () => {
    const s = setup()
    await s.begin()
    await s.say('stop')
    await s.say('hello')
    const third = await s.say('stop')
    expect(third.discard).toBeFalsy()
    expect(third.outbound).toEqual([{ text: COPY.stopConfirm }])
    const late = await s.say('stop', T0 + 11 * MIN)
    expect(late.discard).toBeFalsy()
  })

  it('stop works before intake too', async () => {
    const s = setup()
    expect((await s.say('stop')).outbound).toEqual([{ text: COPY.stopConfirm }])
    expect((await s.say('stop')).discard).toBe(true)
  })

  it('pause acks without a model call; link re-issues the current link', async () => {
    const s = setup()
    expect((await s.say('hello?')).outbound).toEqual([{ link: 'intake' }])
    expect((await s.say('link')).outbound).toEqual([{ link: 'intake' }])
    await s.begin()
    const n = s.model.requests.length
    expect((await s.say('Pause')).outbound).toEqual([{ text: COPY.pauseAck }])
    expect((await s.say('link')).outbound).toEqual([{ text: COPY.noLinkNow }])
    expect(s.model.requests).toHaveLength(n)
    s.participants.setSection(s.pid, 'awaiting_consent')
    expect((await s.say('link')).outbound).toEqual([{ link: 'consent' }])
  })

  it('skip adds the skip note after the participant turn and acks', async () => {
    const s = setup({ script: () => ({ reply: 'next question', sidecar: { sectionDone: false, captured: {} } }) })
    await s.begin()
    const e = await s.say('skip')
    expect(e.outbound).toEqual([{ text: COPY.skipAck }, { text: 'next question' }])
    const h = s.model.requests.at(-1)!.history
    expect(h.at(-1)).toMatchObject({ role: 'system', text: COPY.skipNote })
    expect(h.at(-2)).toMatchObject({ role: 'participant', text: 'skip' })
  })

  it('change issues a consent link in done before publication, and the after-publish note otherwise', async () => {
    const pub = new Date(T0 + 60 * MIN)
    const s = setup({ publishedAt: pub })
    s.participants.setSection(s.pid, 'done')
    expect((await s.say('change')).outbound).toEqual([{ link: 'consent' }])
    expect((await s.say('Change', pub.getTime())).outbound).toEqual([{ text: COPY.changeAfterPublish }])
    const unpublished = setup({ publishedAt: null })
    unpublished.participants.setSection(unpublished.pid, 'done')
    expect((await unpublished.say('change')).outbound).toEqual([{ link: 'consent' }])
  })
})

describe('Engine: budget', () => {
  it('an agent at $4.00 jumps to strike on its next message', async () => {
    const s = setup({ isAgent: true })
    await s.begin()
    s.budget.record(s.pid, 4.0 - s.participants.get(s.pid).spentUsd, T0)
    const n = s.model.requests.length
    const e = await s.say('another thought')
    expect(s.section()).toBe('strike')
    expect(e.outbound).toEqual([{ text: COPY.strikePrompt }])
    expect(s.model.requests).toHaveLength(n)
  })

  it('adds the wrap-up note once', async () => {
    const s = setup({ script: () => ({ reply: 'r', sidecar: { sectionDone: false, captured: {} } }) })
    await s.begin()
    s.budget.record(s.pid, 6.5, T0)
    await s.say('one')
    await s.say('two')
    const notes = s.transcript.all(s.pid).filter((t) => t.text === COPY.wrapUp)
    expect(notes).toHaveLength(1)
  })

  it('records spend for each model call', async () => {
    const s = setup()
    await s.begin()
    expect(s.participants.get(s.pid).spentUsd).toBeCloseTo((1000 * 4 + 100 * 20) / 1e6)
  })

  it('at the daily cap, defers: backTomorrow once a day, inbound left unprocessed, nothing stored', async () => {
    const s = setup()
    await s.begin()
    const before = s.transcript.all(s.pid).length
    s.budget.record(s.pid, 0, T0)
    s.db.prepare('UPDATE ledger SET usd = 100').run()
    const e = await s.say('hello')
    expect(e.deferred).toBe(true)
    await s.say('hello again')
    expect(s.transcript.all(s.pid)).toHaveLength(before)
    expect(s.outbox.unsent(s.pid).map((r) => r.item)).toEqual([{ text: 'reply 1' }, { text: COPY.backTomorrow }])
    const unprocessed = s.db.prepare('SELECT COUNT(*) AS n FROM inbound WHERE processed_at IS NULL').get() as { n: number }
    expect(unprocessed.n).toBe(2)
  })
})

describe('Engine: R23 interview hard stop ($270)', () => {
  const spendTo = (s: ReturnType<typeof setup>, usd: number) => s.db.prepare('UPDATE ledger SET usd = ?').run(usd)

  it('a pre-strike participant is force-struck with the code-sent strike prompt, no model call', async () => {
    const s = setup()
    await s.begin()
    spendTo(s, INTERVIEW_HARD_STOP_USD)
    const n = s.model.requests.length
    const e = await s.say('another thought')
    expect(s.model.requests).toHaveLength(n)
    expect(s.section()).toBe('strike')
    expect(e.outbound).toEqual([{ text: COPY.strikePrompt }])
  })

  it('in strike, a new request goes to consent through the strikeLimit path, no model call', async () => {
    const s = setup()
    await s.begin()
    s.participants.setSection(s.pid, 'strike')
    spendTo(s, INTERVIEW_HARD_STOP_USD + 1)
    const n = s.model.requests.length
    const e = await s.say('cut the bit about my job')
    expect(s.model.requests).toHaveLength(n)
    expect(e.outbound).toEqual([{ text: COPY.strikeLimit }, { link: 'consent' }])
    expect(s.section()).toBe('awaiting_consent')
  })

  it('a pending strike confirmation is still answered in code', async () => {
    const s = setup({
      script: (req) =>
        req.section === 'strike'
          ? { reply: 'found it', sidecar: { sectionDone: false, captured: {}, strikeSpans: [{ turnId: -1, quote: 'Alice is a fraud' }] } }
          : { reply: 'r', sidecar: { sectionDone: false, captured: {} } },
    })
    await s.begin()
    s.participants.setSection(s.pid, 'strike')
    await s.say('my boss Alice is a fraud')
    spendTo(s, INTERVIEW_HARD_STOP_USD)
    const n = s.model.requests.length
    const e = await s.say('yes')
    expect(s.model.requests).toHaveLength(n)
    expect(e.struck).toBe(true)
    expect(texts(e)).toEqual([COPY.strikeDone])
  })

  it('begin makes no model call once interviews are closed', async () => {
    const s = setup()
    spendTo(s, 0)
    s.budget.record(s.pid, INTERVIEW_HARD_STOP_USD, T0)
    const e = await s.begin()
    expect(s.model.requests).toHaveLength(0)
    expect(e.outbound).toEqual([])
  })
})

describe('Engine: reply length cap', () => {
  it(`cuts a reply over REPLY_MAX_GRAPHEMES at a sentence boundary before storing and sending`, async () => {
    const sentence = 'This is a sentence of moderate length that keeps going. '
    const long = sentence.repeat(Math.ceil((REPLY_MAX_GRAPHEMES * 2) / sentence.length))
    const s = setup({ script: () => ({ reply: long, sidecar: { sectionDone: false, captured: {} } }) })
    const e = await s.begin()
    const stored = s.transcript.all(s.pid).filter((t) => t.role === 'interviewer')[0]!.text
    expect(graphemes(stored)).toBeLessThanOrEqual(REPLY_MAX_GRAPHEMES)
    expect(stored.endsWith('keeps going.')).toBe(true)
    expect(texts(e).join(' ').length).toBeLessThanOrEqual(REPLY_MAX_GRAPHEMES)
  })

  it('leaves a reply at or under the cap alone, and cuts at a word with an ellipsis when there is no sentence end', async () => {
    expect(capReply('short. reply')).toBe('short. reply')
    const words = 'word '.repeat(REPLY_MAX_GRAPHEMES)
    const cut = capReply(words)
    expect(graphemes(cut)).toBeLessThanOrEqual(REPLY_MAX_GRAPHEMES)
    expect(cut.endsWith('word…')).toBe(true)
  })
})

describe('Engine: apply and crash safety', () => {
  it('handle twice for the same inbound without apply stores no duplicate turns', async () => {
    const s = setup({ script: () => ({ reply: 'r', sidecar: { sectionDone: false, captured: {} } }) })
    await s.begin()
    const id = s.inbound(T0)
    await s.engine.handle(s.pid, 'hello', T0) // crash before apply
    const e = await s.engine.handle(s.pid, 'hello', T0)
    s.engine.apply(s.pid, e, [id])
    s.checkR15()
    const turns = s.transcript.all(s.pid)
    expect(turns.filter((t) => t.role === 'participant')).toHaveLength(1)
    expect(turns.map((t) => t.role)).toEqual(['system', 'interviewer', 'participant', 'interviewer'])
    const row = s.db.prepare('SELECT processed_at, length(sealed) AS n FROM inbound WHERE id = ?').get(id) as { processed_at: number; n: number }
    expect(row.processed_at).toBe(T0)
    expect(row.n).toBe(0) // the transcript holds the only copy
  })

  it('stores outbound sealed in the outbox', async () => {
    const s = setup({ script: () => ({ reply: 'outbox-canary', sidecar: { sectionDone: false, captured: {} } }) })
    await s.begin()
    const rows = s.db.prepare('SELECT sealed FROM outbox').all() as { sealed: Buffer }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.sealed.includes(Buffer.from('outbox-canary'))).toBe(false)
    expect(s.outbox.unsent(s.pid)[0]!.item).toEqual({ text: 'outbox-canary' })
  })

  it('keeps R15 through skip, wrap-up, ceiling, strike and consent', async () => {
    let done = true
    const s = setup({ script: (req) => ({ reply: 'r', sidecar: { sectionDone: done, captured: {}, strikeSpans: req.section === 'strike' ? [{ turnId: req.history.find((t) => t.role === 'participant')!.id, quote: 'first' }] : [] } }) })
    await s.begin()
    await s.say('first words')
    await s.say('skip')
    await s.say('pause')
    s.budget.record(s.pid, 6.5, T0)
    done = false
    await s.say('more')
    await s.say('skip')
    s.budget.record(s.pid, 4, T0)
    await s.say('at ceiling') // jumps to strike
    expect(s.section()).toBe('strike')
    await s.say('cut my first words')
    await s.say('no')
    await s.say('cut my first words')
    await s.say('yes')
    await s.say('nothing')
    expect(s.section()).toBe('awaiting_consent')
  })
})

describe('Engine: strike', () => {
  async function toStrike(script: Script) {
    const s = setup({ script })
    await s.begin()
    await s.say('my boss Alice is a fraud and I hate my job')
    s.participants.setSection(s.pid, 'open')
    await s.say('that is all') // sectionDone in open: enters strike
    expect(s.section()).toBe('strike')
    return s
  }

  const noCuts: Script = (req) => ({ reply: req.section === 'strike' ? 'Got it, nothing cut.' : 'r', sidecar: { sectionDone: req.section !== 'strike', captured: {}, strikeSpans: [] } })

  it('a free-text answer with no cuts gets the model reply plus the code-sent way out', async () => {
    const s = await toStrike(noCuts)
    const e = await s.say('nah you can use all of it')
    expect(s.section()).toBe('strike')
    expect(e.outbound).toEqual([{ text: 'Got it, nothing cut.' }, { text: COPY.strikeNext }])
    // The way out is not stored, so the transcript keeps its alternation.
    expect(s.transcript.all(s.pid).some((t) => t.text === COPY.strikeNext)).toBe(false)
  })

  for (const word of ['link', 'Nah', 'none', 'nothing else', 'all good!', 'Done.']) {
    it(`"${word}" in strike, nothing pending, goes to consent with no model call`, async () => {
      const s = await toStrike(noCuts)
      const calls = s.model.requests.length
      const e = await s.say(word)
      expect(s.section()).toBe('awaiting_consent')
      expect(e.outbound).toEqual([{ link: 'consent' }])
      expect(s.model.requests.length).toBe(calls)
    })
  }

  it('"link" outside strike still says there is no link yet', async () => {
    const s = setup()
    await s.begin()
    expect((await s.say('link')).outbound).toEqual([{ text: COPY.noLinkNow }])
  })

  it('shows excerpts, applies them on "yes" before consent, and stores pending spans sealed', async () => {
    const s = await toStrike((req) => {
      if (req.section !== 'strike') return { reply: 'r', sidecar: { sectionDone: true, captured: {} } }
      const ps = req.history.filter((t) => t.role === 'participant')
      const target = ps.find((t) => t.text.includes('Alice is a fraud'))!
      const desc = ps.at(-1)!
      return {
        reply: 'Found it.',
        sidecar: {
          sectionDone: true,
          captured: {},
          strikeSpans: [
            { turnId: target.id, quote: 'Alice is a fraud' },
            { turnId: desc.id, quote: 'Alice' }, // the description itself (not yet stored)
            { turnId: target.id, quote: 'not in the text' },
            { turnId: 999999, quote: 'Alice' },
          ],
        },
      }
    })
    const shown = await s.say('cut the bit about Alice')
    expect(texts(shown)[0]).toBe('Found it.')
    expect(texts(shown).slice(1).join('\n')).toContain('Alice is a fraud')
    expect(texts(shown).join('\n')).not.toContain('not in the text')
    expect(s.section()).toBe('strike')
    // Pending spans are in meta, sealed.
    const meta = s.db.prepare('SELECT key, value FROM meta').all() as { key: string; value: string }[]
    expect(meta.length).toBeGreaterThan(0)
    for (const m of meta) {
      expect(m.value).not.toContain('Alice')
      expect(Buffer.from(m.value, 'base64').includes(Buffer.from('Alice'))).toBe(false)
    }
    // Excerpts are not stored as turns (they would escape redaction).
    expect(s.transcript.all(s.pid).filter((t) => t.role !== 'participant').some((t) => t.text.includes('Alice'))).toBe(false)

    s.engine.apply(s.pid, { now: T0, turns: [], outbound: [] }, []) // no-op
    s.db.prepare('UPDATE outbox SET sent_at = ?').run(T0)
    const yes = await s.say('yes')
    expect(yes.outbound).toEqual([{ text: COPY.strikeDone }])
    expect(yes.struck).toBe(true)
    const all = s.transcript.all(s.pid)
    expect(all.some((t) => t.text.includes('Alice'))).toBe(false)
    expect(all.some((t) => t.text === 'my boss [struck] and I hate my job')).toBe(true)
    expect(all.some((t) => t.text === 'cut the bit about [struck]')).toBe(true)
    // Sent outbox rows carrying the excerpts are gone.
    expect((s.db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NOT NULL').get() as { n: number }).n).toBe(0)

    const end = await s.say('nothing')
    expect(end.outbound).toEqual([{ link: 'consent' }])
    expect(s.section()).toBe('awaiting_consent')
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'engine:strike:%'").get()).toEqual({ n: 0 })
  })

  it('"no" leaves the text and asks again; "done" with nothing pending goes to consent', async () => {
    const s = await toStrike((req) => {
      if (req.section !== 'strike') return { reply: 'r', sidecar: { sectionDone: true, captured: {} } }
      const target = req.history.find((t) => t.role === 'participant' && t.text.includes('Alice'))!
      return { reply: 'This?', sidecar: { sectionDone: false, captured: {}, strikeSpans: [{ turnId: target.id, quote: 'Alice' }] } }
    })
    await s.say('cut Alice')
    expect((await s.say('No')).outbound).toEqual([{ text: COPY.strikeAgain }])
    expect(s.transcript.all(s.pid).some((t) => t.text.includes('Alice is a fraud'))).toBe(true)
    // "yes" with nothing pending is just more description for the model.
    const n = s.model.requests.length
    await s.say('yes')
    expect(s.model.requests).toHaveLength(n + 1)
    await s.say('no') // clears the new pending set
    expect((await s.say('done')).outbound).toEqual([{ link: 'consent' }])
    expect(s.transcript.all(s.pid).some((t) => t.text.includes('Alice is a fraud'))).toBe(true)
  })
})

describe('Engine: review fixes', () => {
  /** In strike, with spans pending on "my boss Alice is a fraud". */
  async function pendingStrike(extra: (req: TurnRequest) => { reply?: string; sidecar?: unknown } | null = () => null) {
    const s = setup({
      script: (req) => {
        const x = extra(req)
        if (x) return x
        if (req.section !== 'strike') return { reply: 'r', sidecar: { sectionDone: true, captured: {} } }
        const target = req.history.find((t) => t.role === 'participant' && t.text.includes('Alice is a fraud'))
        return { reply: 'This?', sidecar: { sectionDone: false, captured: {}, strikeSpans: target ? [{ turnId: target.id, quote: 'Alice is a fraud' }] : [] } }
      },
    })
    await s.begin()
    await s.say('my boss Alice is a fraud')
    s.participants.setSection(s.pid, 'open')
    await s.say('that is all')
    await s.say('cut the bit about my boss')
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'engine:strike:%'").get()).toEqual({ n: 1 })
    return s
  }
  const hasAlice = (s: Awaited<ReturnType<typeof pendingStrike>>) => s.transcript.all(s.pid).some((t) => t.text.includes('Alice is a fraud'))

  for (const yes of ['Yes.', 'yes please', 'y', '👍', 'OK!', 'Do it', 'yeah 👍', 'Sure', 'yes, cut it']) {
    it(`accepts "${yes}" as confirming the cut`, async () => {
      const s = await pendingStrike()
      const e = await s.say(yes)
      expect(e.outbound).toEqual([{ text: COPY.strikeDone }])
      expect(hasAlice(s)).toBe(false)
    })
  }

  for (const no of ['No.', 'nope', 'n', 'Not that']) {
    it(`accepts "${no}" as declining the cut`, async () => {
      const s = await pendingStrike()
      expect((await s.say(no)).outbound).toEqual([{ text: COPY.strikeAgain }])
      expect(hasAlice(s)).toBe(true)
    })
  }

  for (const other of ['done', 'nothing', 'hmm, what?']) {
    it(`re-sends the confirmation on "${other}" with spans pending, keeping them`, async () => {
      const s = await pendingStrike()
      const n = s.model.requests.length
      const e = await s.say(other)
      expect(s.model.requests).toHaveLength(n)
      expect(s.section()).toBe('strike')
      expect(texts(e).join('\n')).toContain('Alice is a fraud')
      expect(texts(e).at(-1)).toContain(COPY.strikeConfirm)
      await s.say('yes')
      expect(hasAlice(s)).toBe(false)
    })
  }

  it('strikes interviewer echoes too (R16)', async () => {
    const s = await pendingStrike((req) =>
      req.section === 'warmup' && req.history.some((t) => t.text.includes('Alice'))
        ? { reply: 'So Alice is a fraud, you say?', sidecar: { sectionDone: true, captured: {} } }
        : null,
    )
    expect(s.transcript.all(s.pid).some((t) => t.role === 'interviewer' && t.text.includes('Alice is a fraud'))).toBe(true)
    await s.say('yes')
    expect(s.transcript.all(s.pid).some((t) => t.text.includes('Alice is a fraud'))).toBe(false)
  })

  it('handle("yes") twice then one apply is idempotent', async () => {
    const s = await pendingStrike()
    const id = s.inbound(T0)
    await s.engine.handle(s.pid, 'yes', T0) // crash before apply
    const e = await s.engine.handle(s.pid, 'yes', T0)
    expect(s.engine.apply(s.pid, e, [id])).toBe(true)
    s.checkR15()
    const all = s.transcript.all(s.pid)
    expect(all.filter((t) => t.text === COPY.strikeDone)).toHaveLength(1)
    expect(hasAlice(s)).toBe(false)
  })

  it('on "yes" drops every queued or sent outbox row (they carried the excerpts)', async () => {
    const s = await pendingStrike()
    expect(s.outbox.unsent(s.pid).some((r) => 'text' in r.item && r.item.text.includes('Alice'))).toBe(true)
    await s.say('yes')
    expect(s.outbox.unsent(s.pid).map((r) => r.item)).toEqual([{ text: COPY.strikeDone }])
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()).toEqual({ n: 1 })
  })

  it('rejects quotes under 3 graphemes and fragments of the marker', async () => {
    const s = setup({
      script: (req) => {
        if (req.section !== 'strike') return { reply: 'r', sidecar: { sectionDone: true, captured: {} } }
        const t = req.history.find((x) => x.role === 'participant' && x.text.includes('Al'))!
        return { reply: 'r', sidecar: { sectionDone: false, captured: {}, strikeSpans: [{ turnId: t.id, quote: 'Al' }, { turnId: t.id, quote: 'ruck' }] } }
      },
    })
    await s.begin()
    await s.say('Al [struck] me')
    s.participants.setSection(s.pid, 'strike')
    const e = await s.say('cut Al')
    expect(e.outbound).toEqual([{ text: 'r' }, { text: COPY.strikeNext }])
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'engine:strike:%'").get()).toEqual({ n: 0 })
  })

  it(`caps strike-section model calls at STRIKE_MAX_CALLS, then moves to consent`, async () => {
    const s = setup({ script: () => ({ reply: "can't find it", sidecar: { sectionDone: false, captured: {} } }) })
    await s.begin()
    s.participants.setSection(s.pid, 'strike')
    for (let i = 0; i < STRIKE_MAX_CALLS; i++) await s.say(`cut thing ${i}`)
    const n = s.model.requests.length
    const e = await s.say('cut one more thing')
    expect(s.model.requests).toHaveLength(n)
    expect(e.outbound).toEqual([{ text: COPY.strikeLimit }, { link: 'consent' }])
    expect(s.section()).toBe('awaiting_consent')
  })

  it('apply(discard) writes and clears nothing; Participants.discard clears engine meta', async () => {
    const s = setup()
    await s.begin()
    await s.say('stop')
    const id = s.inbound(T0)
    const e = await s.engine.handle(s.pid, 'stop', T0 + MIN)
    expect(e.discard).toBe(true)
    const snapshot = () => ['meta', 'outbox', 'turns', 'inbound'].map((t) => s.db.prepare(`SELECT * FROM ${t}`).all())
    const before = snapshot()
    expect(s.engine.apply(s.pid, e, [id])).toBe(true)
    expect(snapshot()).toEqual(before)
    // A crash before Loop.discard: the retry still discards.
    expect((await s.engine.handle(s.pid, 'stop', T0 + 2 * MIN)).discard).toBe(true)
    s.participants.discard(s.pid)
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM meta').get()).toEqual({ n: 0 })
  })

  it('a second apply of the same effects is refused: no duplicate turns, no double spend', async () => {
    const s = setup({ script: () => ({ reply: 'r', sidecar: { sectionDone: false, captured: {} } }) })
    const b = (s.participants.setSection(s.pid, 'warmup'), await s.engine.begin(s.pid, T0))
    expect(s.engine.apply(s.pid, b, [])).toBe(true)
    expect(s.engine.apply(s.pid, b, [])).toBe(false)
    const id = s.inbound(T0)
    const e = await s.engine.handle(s.pid, 'hello', T0)
    expect(s.engine.apply(s.pid, e, [id])).toBe(true)
    const spent = s.participants.get(s.pid).spentUsd
    const turns = s.transcript.all(s.pid).length
    expect(s.engine.apply(s.pid, e, [id])).toBe(false)
    expect(s.participants.get(s.pid).spentUsd).toBe(spent)
    expect(s.transcript.all(s.pid)).toHaveLength(turns)
    expect(s.outbox.unsent(s.pid)).toHaveLength(2)
  })

  it('matches commands with trailing punctuation', async () => {
    const s = setup()
    await s.begin()
    expect((await s.say('Stop.')).outbound).toEqual([{ text: COPY.stopConfirm }])
    expect((await s.say('stop!')).discard).toBe(true)
    expect((await s.say('Pause...')).outbound).toEqual([{ text: COPY.pauseAck }])
  })

  it('stop, <deferred message>, stop does not discard', async () => {
    const s = setup()
    await s.begin()
    await s.say('stop')
    s.db.prepare('UPDATE ledger SET usd = 100').run()
    expect((await s.say('hello')).deferred).toBe(true)
    const e = await s.say('stop')
    expect(e.discard).toBeFalsy()
    expect(e.outbound).toEqual([{ text: COPY.stopConfirm }])
  })
})

describe('text helpers', () => {
  it('excerpts are at most 200 graphemes and keep both ends', () => {
    const long = 'start ' + '👩‍👩‍👧'.repeat(400) + ' end'
    const e = excerpt(long)
    expect(graphemes(e)).toBeLessThanOrEqual(200)
    expect(e.startsWith('start')).toBe(true)
    expect(e.endsWith('end')).toBe(true)
    expect(excerpt('short')).toBe('short')
  })

  it('splitForDm keeps every piece within 1000 graphemes', () => {
    const s = 'x'.repeat(2500)
    const parts = splitForDm(s)
    expect(parts.join('')).toBe(s)
    for (const p of parts) expect(graphemes(p)).toBeLessThanOrEqual(1000)
  })
})

describe('Engine: forceStrike (after GRACE_ENDS)', () => {
  it('moves a pre-strike section straight to strike without a model call', async () => {
    const s = setup({ script: () => ({ sidecar: { sectionDone: false, captured: {} } }) })
    await s.begin()
    const calls = s.model.requests.length
    const id = s.inbound(T0)
    const e = await s.engine.forceStrike(s.pid, 'still here', T0)
    expect(s.model.requests.length).toBe(calls)
    expect(e.section).toBe('strike')
    expect(texts(e)).toEqual([COPY.strikePrompt])
    expect(s.engine.apply(s.pid, e, [id])).toBe(true)
    s.checkR15()
    expect(s.section()).toBe('strike')
    const all = s.transcript.all(s.pid)
    expect(all.slice(-2).map((t) => [t.role, t.text, t.section])).toEqual([
      ['participant', 'still here', 'warmup'],
      ['interviewer', COPY.strikePrompt, 'strike'],
    ])
  })
  it('with no message, sends just the strike prompt (and nothing outside the pre-strike sections)', async () => {
    const s = setup({ script: () => ({ sidecar: { sectionDone: false, captured: {} } }) })
    await s.begin()
    const e = await s.engine.forceStrike(s.pid, null, T0)
    expect(texts(e)).toEqual([COPY.strikePrompt])
    expect(s.engine.apply(s.pid, e, [])).toBe(true)
    s.checkR15()
    expect(s.section()).toBe('strike')
    expect((await s.engine.forceStrike(s.pid, null, T0)).outbound).toEqual([])
  })
  it('still honours stop, and behaves like handle outside the pre-strike sections', async () => {
    const s = setup({ script: () => ({ sidecar: { sectionDone: false, captured: {} } }) })
    await s.begin()
    expect(texts(await s.engine.forceStrike(s.pid, 'stop', T0))).toEqual([COPY.stopConfirm])
    s.participants.setSection(s.pid, 'awaiting_consent')
    expect((await s.engine.forceStrike(s.pid, 'hi', T0)).outbound).toEqual([{ link: 'consent' }])
  })
})
