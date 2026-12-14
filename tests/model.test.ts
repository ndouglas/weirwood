import { describe, expect, it } from 'vitest'
import { AnthropicModel, FakeModel } from '../src/model.js'
import type { Turn } from '../src/store/transcript.js'
import { INTERVIEWER_PROMPT, STIMULUS } from '../src/guide/guide.js'
import { COPY } from '../src/guide/copy.js'
import { costUsd } from '../src/budget.js'

type Body = Record<string, any>

function fakeFetch(respond: (body: Body) => { text?: string; stop?: string }) {
  const bodies: Body[] = []
  const f = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as Body
    bodies.push(body)
    const { text = '', stop = 'end_turn' } = respond(body)
    const msg = {
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
      content: [{ type: 'text', text }], stop_reason: stop, stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 40,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 40 } },
    }
    const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
    const sse =
      ev('message_start', { message: { ...msg, content: [] } }) +
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }) +
      ev('content_block_stop', { index: 0 }) +
      ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: msg.usage }) +
      ev('message_stop', {})
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof fetch
  return { f, bodies }
}

const T = (id: number, role: Turn['role'], text: string, section: Turn['section'] = 'open'): Turn => ({ id, role, text, section, at: 0 })
const good = JSON.stringify({
  reply: 'hello there', sectionDone: true,
  captured: { pDoom: 0.15, cardRatings: [{ cardId: 'c05', rating: 6 }] }, strikeSpans: [{ turnId: 3, quote: 'x' }],
})

describe('AnthropicModel', () => {
  it('times a call out after 2 minutes with one retry (I4)', () => {
    const m = new AnthropicModel({ apiKey: 'k' })
    expect(m.client.timeout).toBe(120_000)
    expect(m.client.maxRetries).toBe(1)
  })

  it('sends the configured request and parses the sidecar', async () => {
    const { f, bodies } = fakeFetch(() => ({ text: good }))
    const m = new AnthropicModel({ apiKey: 'k', fetch: f })
    const history = [T(1, 'participant', 'hi'), T(2, 'interviewer', 'hello'), T(3, 'participant', 'more'), T(4, 'system', 'NOTE A')]
    const r = await m.turn({ history, section: 'open' })
    const b = bodies[0]!
    expect(b.model).toBe('claude-opus-5-5')
    expect(b.thinking.type).toBe('adaptive')
    expect(b.output_config.effort).toBe('medium')
    expect(b.output_config.format.type).toBe('json_schema')
    expect(b.max_tokens).toBe(16000)
    expect(b.stream).toBe(true)
    expect(b.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    expect(b.system[0].text).toBe(INTERVIEWER_PROMPT + STIMULUS)
    expect(b.system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    expect(b.fallbacks).toBe('default')
    expect(b.messages.map((x: Body) => x.role)).toEqual(['user', 'assistant', 'user', 'system'])
    expect(b.messages[3].content).toBe('NOTE A')
    expect(r.reply).toBe('hello there')
    expect(r.sidecar).toEqual({ sectionDone: true, captured: { pDoom: 0.15, cardRatings: { c05: 6 } }, strikeSpans: [{ turnId: 3, quote: 'x' }] })
    expect(costUsd(r.usage)).toBeCloseTo((10 * 4 + 5 * 20 + 100 * 0.2 + 40 * 8) / 1e6)
  })

  it('validates system turn placement', async () => {
    const { f } = fakeFetch(() => ({ text: good }))
    const m = new AnthropicModel({ apiKey: 'k', fetch: f })
    const run = (history: Turn[]) => m.turn({ history, section: 'open' })
    const u = T(1, 'participant', 'u'), a = T(2, 'interviewer', 'a'), s = T(3, 'system', 's'), u2 = T(4, 'participant', 'u2')
    await expect(run([u, a, s])).rejects.toThrow()
    await expect(run([u, s, u2])).rejects.toThrow()
    await expect(run([u, s])).resolves.toBeDefined()
    await expect(run([u, s, T(5, 'interviewer', 'a2'), T(6, 'participant', 'u3')])).resolves.toBeDefined()
  })

  it('sends no numeric-constraint keywords in the schema', async () => {
    const { f, bodies } = fakeFetch(() => ({ text: good }))
    await new AnthropicModel({ apiKey: 'k', fetch: f }).turn({ history: [T(1, 'participant', 'hi')], section: 'open' })
    expect(JSON.stringify(bodies[0]!.output_config.format.schema)).not.toMatch(/"(minimum|maximum|multipleOf)"/)
  })

  it('drops out-of-range captured values', async () => {
    const bad = JSON.stringify({ reply: 'r', sectionDone: false, strikeSpans: [], captured: {
      pDoom: 150, pFoom: 'declined', pZoo: -1, stimulusWonderYikes: 9, wrongAbout: 'zoo',
      cardRatings: [{ cardId: 'a', rating: 8 }, { cardId: 'b', rating: 3 }, { cardId: 'c', rating: 2.5 }] } })
    const { f } = fakeFetch(() => ({ text: bad }))
    const r = await new AnthropicModel({ apiKey: 'k', fetch: f }).turn({ history: [T(1, 'participant', 'hi')], section: 'open' })
    expect(r.sidecar.captured).toEqual({ pFoom: 'declined', wrongAbout: 'zoo', cardRatings: { b: 3 } })
  })

  it('never sends JSON fragments or truncated output to the participant', async () => {
    const h = [T(1, 'participant', 'hi')]
    for (const r of [{ text: '{"reply": "half', stop: 'end_turn' }, { text: good, stop: 'max_tokens' }]) {
      const { f } = fakeFetch(() => r)
      const out = await new AnthropicModel({ apiKey: 'k', fetch: f }).turn({ history: h, section: 'open' })
      expect(out.reply).toBe(COPY.modelGlitch)
      expect(out.sidecar).toEqual({ sectionDone: false, captured: {} })
    }
  })

  it('folds leading system turns into the system prompt after the cached prefix', async () => {
    const { f, bodies } = fakeFetch(() => ({ text: good }))
    await new AnthropicModel({ apiKey: 'k', fetch: f }).turn({ history: [T(1, 'system', 'BRIEF', 'warmup')], section: 'warmup' })
    const b = bodies[0]!
    expect(b.system[0].text).toBe(INTERVIEWER_PROMPT + STIMULUS)
    expect(b.system[1].text).toBe('BRIEF')
    expect(b.system[1].cache_control).toBeUndefined()
    expect(b.messages[0].role).toBe('user')
  })

  it('labels participant turns in the strike section only, and folds same-role turns', async () => {
    const { f, bodies } = fakeFetch(() => ({ text: good }))
    const m = new AnthropicModel({ apiKey: 'k', fetch: f })
    const history = [T(7, 'participant', 'a'), T(8, 'participant', 'b'), T(9, 'interviewer', 'c'), T(10, 'participant', 'd')]
    await m.turn({ history, section: 'strike' })
    await m.turn({ history, section: 'open' })
    expect(bodies[0]!.messages).toEqual([
      { role: 'user', content: '[turn 7] a\n\n[turn 8] b' }, { role: 'assistant', content: 'c' }, { role: 'user', content: '[turn 10] d' },
    ])
    expect(bodies[1]!.messages[0].content).toBe('a\n\nb')
  })

  it('contains no identifiers beyond what history holds', async () => {
    const { f, bodies } = fakeFetch(() => ({ text: good }))
    await new AnthropicModel({ apiKey: 'k', fetch: f }).turn({ history: [T(1, 'participant', 'hi')], section: 'open' })
    expect(Object.keys(bodies[0]!).sort()).toEqual(
      ['cache_control', 'fallbacks', 'max_tokens', 'messages', 'model', 'output_config', 'stream', 'system', 'thinking'],
    )
    expect(JSON.stringify(bodies[0])).not.toMatch(/did:|\.bsky\.social|participant_id|participantId/)
  })

  it('returns the apology on refusal', async () => {
    const { f } = fakeFetch(() => ({ text: '', stop: 'refusal' }))
    const r = await new AnthropicModel({ apiKey: 'k', fetch: f }).turn({ history: [T(1, 'participant', 'hi')], section: 'open' })
    expect(r.reply).toBe(COPY.modelRefusal)
    expect(r.sidecar).toEqual({ sectionDone: false, captured: {} })
  })

  it('falls back to raw text on malformed JSON', async () => {
    const { f } = fakeFetch(() => ({ text: 'just words' }))
    const r = await new AnthropicModel({ apiKey: 'k', fetch: f }).turn({ history: [T(1, 'participant', 'hi')], section: 'open' })
    expect(r.reply).toBe('just words')
    expect(r.sidecar).toEqual({ sectionDone: false, captured: {} })
  })

  it('refuses a history that ends on the interviewer', async () => {
    const { f } = fakeFetch(() => ({ text: good }))
    await expect(new AnthropicModel({ apiKey: 'k', fetch: f }).turn({ history: [T(1, 'participant', 'hi'), T(2, 'interviewer', 'yo')], section: 'open' })).rejects.toThrow()
  })
})

describe('FakeModel', () => {
  it('replays a script and records requests', async () => {
    const res = { reply: 'r', sidecar: { sectionDone: false, captured: {} }, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 } }
    const m = new FakeModel([res])
    const req = { history: [], section: 'open' as const }
    expect((await m.turn(req)).reply).toBe('r')
    expect(m.requests).toHaveLength(1)
    await expect(m.turn(req)).rejects.toThrow()
  })
})
