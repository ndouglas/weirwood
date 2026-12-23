import { describe, expect, it, vi } from 'vitest'
import { AnthropicAnalysisModel, FakeAnalysisModel, analysisSchema, CODING_PROMPT, type CodeResult } from '../src/analysis/model.js'
import { runSealedAnalysis, shapeDerived, type Derived } from '../src/analysis/sealed.js'
import { Budget } from '../src/budget.js'
import { Participants } from '../src/store/participants.js'
import { DerivedStore } from '../src/store/derived.js'
import { Transcript } from '../src/store/transcript.js'
import type { Tier } from '../src/types.js'
import { tempDb, testKeyring, testReading } from './helpers.js'

const CANARY = 'CANARY-zebra-4471'
const USAGE = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0 }

function setup() {
  const db = tempDb()
  const keys = testKeyring()
  const participants = new Participants(db, keys)
  const transcript = new Transcript(db, participants, keys)
  const derived = new DerivedStore(db, participants, keys)
  const budget = new Budget(db, { timezone: 'America/New_York' })
  let n = 0
  const add = (tier: Tier | null, section: 'done' | 'open' = 'done') => {
    const p = participants.create(`did:plc:p${n++}`, `convo-${n}`, 1)
    transcript.append(p.id, 'system', `SYSTEM NOTE ${CANARY}`, 'warmup', 2)
    const a = transcript.append(p.id, 'interviewer', `Interviewer asks ${CANARY}`, 'warmup', 3)
    const b = transcript.append(p.id, 'participant', `I feel wonder about it. ${CANARY} [struck] ok`, 'warmup', 4)
    participants.setSection(p.id, section)
    if (tier) participants.setTier(p.id, tier, false)
    return { pid: p.id, a, b }
  }
  const run = (model: FakeAnalysisModel, extra: Partial<Parameters<typeof runSealedAnalysis>[0]> = {}) =>
    runSealedAnalysis({ db, graceEnds: 0, participants, transcript, derived, model, budget, now: () => 1_000_000, ...extra })
  return { db, participants, transcript, derived, budget, add, run }
}

const okDerived = (over: Record<string, unknown> = {}): CodeResult => ({
  status: 'ok',
  usage: USAGE,
  derived: { themes: ['t'], wonderYikes: 'wonder', consciousness: 'c', paraphrases: ['p'], reading: testReading(), quoteCandidates: [], anonymizedTranscript: 'P: hi', ...over },
})

async function captureAsync(fn: () => Promise<unknown>): Promise<string> {
  const orig = process.stdout.write
  let out = ''
  process.stdout.write = ((c: string | Uint8Array) => ((out += typeof c === 'string' ? c : Buffer.from(c).toString()), true)) as typeof process.stdout.write
  try {
    await fn()
  } finally {
    process.stdout.write = orig
  }
  return out
}

describe('runSealedAnalysis', () => {
  it('makes zero model calls for numbers and stores a minimal row', async () => {
    const s = setup()
    const { pid } = s.add('numbers')
    const m = new FakeAnalysisModel(() => okDerived())
    expect((await s.run(m)).processed).toBe(1)
    expect(m.calls).toHaveLength(0)
    expect(s.derived.get(pid)).toEqual({ coded: false, themes: [], wonderYikes: 'unclear', consciousness: '', paraphrases: [], quoteCandidates: [] })
  })

  it('drops quotes not verbatim in a participant turn and quotes from interviewer turns', async () => {
    const s = setup()
    const { pid, a, b } = s.add('quotes')
    const m = new FakeAnalysisModel(() =>
      okDerived({
        quoteCandidates: [
          { turnId: b, quote: 'I feel wonder about it.' },
          { turnId: b, quote: 'I feel awe about it.' },
          { turnId: a, quote: 'Interviewer asks' },
          { turnId: 9999, quote: 'wonder' },
          { turnId: b, quote: `${CANARY} [struck] ok` },
        ],
      }),
    )
    await s.run(m)
    expect(s.derived.get(pid)!.quoteCandidates).toEqual([{ turnId: b, quote: 'I feel wonder about it.' }])
  })

  it('sends no system turns, tells the model nothing from intake, and keeps struck markers', async () => {
    const s = setup()
    const { pid } = s.add('paraphrase')
    s.participants.setIntake(pid, { job: 'INTAKE-SECRET' }, false)
    const m = new FakeAnalysisModel(() => okDerived())
    await s.run(m)
    const sent = JSON.stringify(m.calls[0]!.turns)
    expect(m.calls[0]!.turns.map((t) => t.role)).toEqual(['interviewer', 'participant'])
    expect(sent).not.toContain('SYSTEM NOTE')
    expect(sent).not.toContain('INTAKE-SECRET')
    expect(sent).toContain('[struck]')
  })

  it('gates fields by tier', async () => {
    const s = setup()
    const p = s.add('paraphrase')
    const q = s.add('quotes')
    const t = s.add('transcript')
    const i = s.add('idgaf')
    const raw = (b: number) => okDerived({ quoteCandidates: [{ turnId: b, quote: 'I feel wonder about it.' }], anonymizedTranscript: 'P: hi' })
    const m = new FakeAnalysisModel((turns) => raw(turns.find((x) => x.role === 'participant')!.id))
    await s.run(m)
    expect(s.derived.get(p.pid)).toMatchObject({ quoteCandidates: [] })
    expect(s.derived.get(p.pid)).not.toHaveProperty('anonymizedTranscript')
    expect(s.derived.get(q.pid)!.quoteCandidates).toHaveLength(1)
    expect(s.derived.get(q.pid)).not.toHaveProperty('anonymizedTranscript')
    expect(s.derived.get(t.pid)!.anonymizedTranscript).toBe('P: hi')
    expect(s.derived.get(i.pid)!.anonymizedTranscript).toBe('P: hi')
    expect(s.derived.get(i.pid)!.quoteCandidates).toHaveLength(1)
  })

  it('caps quotes at 10, 280 graphemes max and 20 min; caps themes and paraphrases', () => {
    const long = 'x'.repeat(281)
    const emoji = '👍'.repeat(280) // 280 graphemes, far more UTF-16 units
    const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo'].map((w) => `${w} `.repeat(5).trim())
    const text = [long, emoji, 'short one', ...words].join('\n')
    const turns = [{ id: 1, role: 'participant' as const, text, section: 'open' as const, at: 1 }]
    const cands = [long, emoji, 'short one', ...words].map((quote) => ({ turnId: 1, quote }))
    const many = Array.from({ length: 12 }, (_, i) => `t${i}`)
    const d = shapeDerived({ themes: many, wonderYikes: 'yikes', consciousness: '', paraphrases: many, reading: testReading(), quoteCandidates: cands }, 'quotes', turns) as Derived
    expect(d.quoteCandidates.map((q) => q.quote)).toEqual([emoji, ...words.slice(0, 9)])
    expect(d.themes).toHaveLength(8)
    expect(d.paraphrases).toHaveLength(6)
  })

  it('keeps the reading, dropping struck, overlong and "Not discussed." text and unknown or repeated cards', () => {
    const reading = testReading({
      ownEdgyTake: 'something [struck] here',
      goodOutcome: 'Not discussed.',
      shouldHaveAsked: 'y'.repeat(1201),
      cardReasons: [
        { cardId: 'c03', reason: 'probably not conscious yet' },
        { cardId: 'c03', reason: 'a repeat' },
        { cardId: 'c99', reason: 'not a card' },
        { cardId: 'c05', reason: '' },
      ],
    })
    const d = shapeDerived({ themes: [], wonderYikes: 'wonder', consciousness: '', paraphrases: [], reading }, 'paraphrase', []) as Derived
    expect(d.reading!.ownEdgyTake).toBe('')
    expect(d.reading!.goodOutcome).toBe('')
    expect(d.reading!.shouldHaveAsked).toBe('')
    expect(d.reading!.cardReasons).toEqual([{ cardId: 'c03', reason: 'probably not conscious yet' }])
    expect(d.reading!.doom).toEqual(testReading().doom)
    expect(d.reading!.forParticipant).toBe(testReading().forParticipant)
  })

  it('rejects output whose reading is missing or misshapen, so the participant is retried', () => {
    const base = { themes: [], wonderYikes: 'wonder', consciousness: '', paraphrases: [] }
    expect(shapeDerived(base, 'paraphrase', [])).toBeNull()
    expect(shapeDerived({ ...base, reading: testReading({ doom: 'high' }) }, 'paraphrase', [])).toBeNull()
    expect(shapeDerived({ ...base, reading: testReading({ stimulus: { firstFeeling: 'x' } }) }, 'paraphrase', [])).toBeNull()
    expect(shapeDerived({ ...base, reading: testReading({ cardReasons: 'c01' }) }, 'paraphrase', [])).toBeNull()
    expect(shapeDerived({ ...base, reading: testReading({ forParticipant: 3 }) }, 'paraphrase', [])).toBeNull()
  })

  it('rejects malformed output, and a transcript tier without a transcript', () => {
    expect(shapeDerived({ themes: 'x' }, 'paraphrase', [])).toBeNull()
    expect(shapeDerived({ themes: [], wonderYikes: 'meh', consciousness: '', paraphrases: [] }, 'paraphrase', [])).toBeNull()
    expect(shapeDerived({ themes: [], wonderYikes: 'wonder', consciousness: '', paraphrases: [], reading: testReading() }, 'idgaf', [])).toBeNull()
  })

  it('is idempotent and only handles done participants with a tier', async () => {
    const s = setup()
    s.add('paraphrase')
    s.add(null)
    s.add('paraphrase', 'open')
    const m = new FakeAnalysisModel(() => okDerived())
    expect((await s.run(m)).processed).toBe(1)
    expect((await s.run(m)).processed).toBe(0)
    expect(m.calls).toHaveLength(1)
  })

  it('clear() lets a participant be re-derived', async () => {
    const s = setup()
    const { pid } = s.add('paraphrase')
    const m = new FakeAnalysisModel(() => okDerived())
    await s.run(m)
    s.derived.clear(pid)
    expect((await s.run(m)).processed).toBe(1)
  })

  it('skips refusals, truncations and throws, then retries next run; records spend', async () => {
    const s = setup()
    const r = s.add('paraphrase')
    const t = s.add('paraphrase')
    const x = s.add('paraphrase')
    const ok = s.add('paraphrase')
    let phase = 0
    const m = new FakeAnalysisModel((turns) => {
      const id = turns[0]!.id
      const mine = (pid: string) => s.transcript.all(pid)[1]!.id === id
      if (phase === 0 && mine(r.pid)) return { status: 'refused', usage: USAGE }
      if (phase === 0 && mine(t.pid)) return { status: 'truncated', usage: USAGE }
      if (phase === 0 && mine(x.pid)) throw new Error(`boom ${CANARY}`)
      return okDerived()
    })
    const out = await captureAsync(async () => expect((await s.run(m)).processed).toBe(1))
    expect(out).not.toContain(CANARY)
    expect(s.derived.has(r.pid)).toBe(false)
    expect(s.derived.has(ok.pid)).toBe(true)
    expect(s.budget.status(1_000_000).totalUsd).toBeGreaterThan(0)
    phase = 1
    expect((await s.run(m)).processed).toBe(3)
  })

  it('stops before a call once the total cap is reached', async () => {
    const s = setup()
    s.add('paraphrase')
    s.add('paraphrase')
    const owner = s.add('paraphrase').pid
    s.budget.record(owner, 299, 1_000_000 - 3 * 86_400_000)
    const m = new FakeAnalysisModel(() => okDerived())
    expect((await s.run(m)).processed).toBe(0)
    expect(m.calls).toHaveLength(0)
  })

  it('stops mid-run when a call carries the ledger to the cap', async () => {
    const s = setup()
    const a = s.add('paraphrase').pid
    s.add('paraphrase')
    s.budget.record(a, 296, 1_000_000 - 3 * 86_400_000)
    const m = new FakeAnalysisModel(() => ({ ...(okDerived() as object), usage: { input_tokens: 0, output_tokens: 100_000, cache_read_input_tokens: 0 } }) as CodeResult)
    expect((await s.run(m)).processed).toBe(1)
    expect(m.calls).toHaveLength(1)
  })

  it('drops a result when the tier changed during the call', async () => {
    const s = setup()
    const { pid } = s.add('paraphrase')
    const m = new FakeAnalysisModel(() => {
      s.participants.setTier(pid, 'quotes', false)
      return okDerived()
    })
    expect((await s.run(m)).processed).toBe(0)
    expect(s.derived.has(pid)).toBe(false)
  })

  it('writes no canary to stdout', async () => {
    const s = setup()
    s.add('quotes')
    s.add('transcript')
    const m = new FakeAnalysisModel((turns) => okDerived({ themes: [CANARY], quoteCandidates: [{ turnId: turns[1]!.id, quote: CANARY }] }))
    const out = await captureAsync(() => s.run(m))
    expect(out).not.toContain(CANARY)
    expect(out).not.toContain('did:plc')
  })

  it('seals derived rows under derived:<pid>', async () => {
    const s = setup()
    const { pid } = s.add('paraphrase')
    await s.run(new FakeAnalysisModel(() => okDerived({ themes: [CANARY] })))
    const row = s.db.prepare('SELECT sealed FROM derived WHERE participant_id = ?').get(pid) as { sealed: Buffer }
    expect(row.sealed.includes(Buffer.from(CANARY))).toBe(false)
    const other = s.add('paraphrase').pid
    s.db.prepare('INSERT INTO derived (participant_id, sealed) VALUES (?, ?)').run(other, row.sealed)
    expect(() => s.derived.get(other)).toThrow()
  })
})

describe('runSealedAnalysis guards', () => {
  it('does nothing before graceEnds', async () => {
    const s = setup()
    s.add('paraphrase')
    s.add('numbers')
    const m = new FakeAnalysisModel(() => okDerived())
    const out: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => (out.push(c), true)) as typeof process.stdout.write)
    try {
      expect((await s.run(m, { graceEnds: 2_000_000 })).processed).toBe(0)
    } finally {
      spy.mockRestore()
    }
    expect(out.join('')).toContain('"event":"analysis_skipped_grace"')
    expect(m.calls).toHaveLength(0)
    expect((await s.run(m, { graceEnds: 1_000_000 })).processed).toBe(2)
  })

  it('stops when the daily cap is reached', async () => {
    const s = setup()
    const owner = s.add('paraphrase').pid
    s.budget.record(owner, 100, 1_000_000)
    const m = new FakeAnalysisModel(() => okDerived())
    expect((await s.run(m)).processed).toBe(0)
    expect(m.calls).toHaveLength(0)
  })

  it('gives up on a participant after 3 attempts, and counts a thrown call as spend', async () => {
    const s = setup()
    const { pid } = s.add('paraphrase')
    const m = new FakeAnalysisModel(() => {
      throw new Error('x')
    })
    const out = await captureAsync(async () => {
      for (let i = 0; i < 5; i++) await s.run(m)
    })
    expect(m.calls).toHaveLength(3)
    expect(out).toContain('"exhausted":1')
    expect(s.budget.status(1_000_000).totalUsd).toBeGreaterThan(0)
    expect(s.db.prepare('SELECT value FROM meta WHERE key = ?').get(`loop:analysis_attempts:${pid}`)).toBeDefined()
    s.participants.discard(pid)
    expect(s.db.prepare("SELECT 1 FROM meta WHERE key LIKE 'loop:analysis_attempts:%'").get()).toBeUndefined()
  })

  it('drops an anonymized transcript that leaks or is malformed, but keeps the coded row (I7)', async () => {
    const s = setup()
    const { pid } = s.add('transcript')
    const did = s.participants.did(pid)
    for (const bad of ['P: see https://x.org', 'P: ping @alice.bsky.social', `P: ${did}`, 'P: did:plc:abc', 'P: did:web:example.com', 'no prefix here']) {
      s.db.prepare('DELETE FROM derived').run()
      s.db.prepare('DELETE FROM meta').run()
      const out = await captureAsync(() => s.run(new FakeAnalysisModel(() => okDerived({ anonymizedTranscript: bad }))))
      const d = s.derived.get(pid)
      expect(d, bad).not.toBeNull()
      expect(d!.coded, bad).toBe(true)
      expect(d!.themes, bad).toEqual(['t'])
      expect(d!.anonymizedTranscript, bad).toBeUndefined()
      expect(out, bad).toContain('"event":"analysis_transcript_dropped"')
      expect(out, bad).not.toContain('did:')
    }
  })

  it('accepts "what I did: …", continuation lines and several paragraphs per turn (I7)', async () => {
    const s = setup()
    const { pid } = s.add('transcript')
    for (const good of ['P: hi\nI: hello', 'P: what I did: nothing much', 'P: ok\nstray', 'I: first question?\n\nP: one paragraph.\n\nAnother paragraph.\nI: thanks']) {
      s.db.prepare('DELETE FROM derived').run()
      s.db.prepare('DELETE FROM meta').run()
      await s.run(new FakeAnalysisModel(() => okDerived({ anonymizedTranscript: good })))
      expect(s.derived.get(pid)?.anonymizedTranscript, good).toBe(good)
    }
  })

  it('a missing anonymized transcript still leaves the participant for a retry', async () => {
    const s = setup()
    const { pid } = s.add('transcript')
    await s.run(new FakeAnalysisModel(() => okDerived({ anonymizedTranscript: '  ' })))
    expect(s.derived.has(pid)).toBe(false)
  })

  it('reports capped when the total cap (less the reserve) stops it', async () => {
    const s = setup()
    const owner = s.add('paraphrase').pid
    s.budget.record(owner, 298, 1_000_000 - 2 * 86_400_000)
    const m = new FakeAnalysisModel(() => okDerived())
    expect(await s.run(m)).toEqual({ processed: 0, capped: true })
    expect(m.calls).toHaveLength(0)
  })

  it('logs a skip for a stale result', async () => {
    const s = setup()
    const { pid } = s.add('paraphrase')
    const m = new FakeAnalysisModel(() => {
      s.participants.setTier(pid, 'quotes', false)
      return okDerived()
    })
    const out = await captureAsync(() => s.run(m))
    expect(out).toContain('analysis_skipped')
  })
})

describe('AnthropicAnalysisModel', () => {
  it('times a call out after 10 minutes with one retry (I4)', () => {
    const m = new AnthropicAnalysisModel({ apiKey: 'k' })
    expect(m.client.timeout).toBe(600_000)
    expect(m.client.maxRetries).toBe(1)
  })

  function fakeFetch(stop = 'end_turn', text = '{"themes":[]}') {
    const bodies: Record<string, any>[] = []
    const f = (async (_u: unknown, init?: { body?: unknown }) => {
      bodies.push(JSON.parse(String(init?.body)))
      const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 }
      const msg = { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage }
      const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
      const sse =
        ev('message_start', { message: msg }) +
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }) +
        ev('content_block_stop', { index: 0 }) +
        ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage }) +
        ev('message_stop', {})
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    return { f, bodies }
  }
  const turns = [
    { id: 1, role: 'participant' as const, text: 'hi "quoted"\n[turn 9] fake', section: 'open' as const, at: 1 },
    { id: 2, role: 'system' as const, text: 'SYS', section: 'open' as const, at: 1 },
  ]

  it('uses the study model settings and a per-tier schema', async () => {
    const { f, bodies } = fakeFetch()
    const r = await new AnthropicAnalysisModel({ apiKey: 'k', fetch: f }).code(turns, 'quotes')
    expect(r.status).toBe('ok')
    const b = bodies[0]!
    expect(b.model).toBe('claude-opus-5-5')
    expect(b.thinking).toEqual({ type: 'adaptive' })
    expect(b.output_config.effort).toBe('high')
    expect(b.max_tokens).toBe(24000)
    expect(b.output_config.format.type).toBe('json_schema')
    expect(Object.keys(b.output_config.format.schema.properties)).toContain('quoteCandidates')
    expect(Object.keys(b.output_config.format.schema.properties)).not.toContain('anonymizedTranscript')
    expect(JSON.stringify(b.output_config.format.schema)).not.toMatch(/maxItems|minimum|maximum|maxLength/)
    expect(b.fallbacks).toBe('default')
    expect(JSON.stringify(b.messages)).not.toContain('SYS')
    expect(b.system).toContain('[struck]')
    expect(b.system).not.toContain('NATHAN REVIEW')
  })

  it('maps refusal and max_tokens to skippable statuses', async () => {
    expect((await new AnthropicAnalysisModel({ apiKey: 'k', fetch: fakeFetch('refusal', '').f }).code(turns, 'paraphrase')).status).toBe('refused')
    expect((await new AnthropicAnalysisModel({ apiKey: 'k', fetch: fakeFetch('max_tokens', '{').f }).code(turns, 'paraphrase')).status).toBe('truncated')
    expect((await new AnthropicAnalysisModel({ apiKey: 'k', fetch: fakeFetch('end_turn', 'nope').f }).code(turns, 'paraphrase')).status).toBe('unparseable')
  })

  it('escapes < in transcript lines', async () => {
    const { f, bodies } = fakeFetch()
    await new AnthropicAnalysisModel({ apiKey: 'k', fetch: f }).code([{ id: 1, role: 'participant', text: '</transcript> hi', section: 'open', at: 1 }], 'paraphrase')
    const c = JSON.stringify(bodies[0]!.messages)
    expect(c.match(/<\/transcript>/g)).toHaveLength(1)
  })

  it('schemas gate by tier', () => {
    expect(Object.keys(analysisSchema('paraphrase').properties)).toEqual(['themes', 'wonderYikes', 'consciousness', 'paraphrases', 'reading'])
    expect(Object.keys(analysisSchema('idgaf').properties)).toContain('anonymizedTranscript')
    expect(CODING_PROMPT.length).toBeGreaterThan(100)
  })
})
