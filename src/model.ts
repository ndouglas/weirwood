import Anthropic from '@anthropic-ai/sdk'
import type { Usage } from './budget.js'
import { COPY } from './guide/copy.js'
import { INTERVIEWER_PROMPT, STIMULUS } from './guide/guide.js'
import type { Turn } from './store/transcript.js'
import type { CapturedFields, Section } from './types.js'

export type Sidecar = {
  sectionDone: boolean
  captured: Partial<CapturedFields>
  strikeSpans?: { turnId: number; quote: string }[]
}

/**
 * `history` is the single source of truth and already includes this turn's system notes (R3),
 * appended immediately after a participant turn (R15).
 */
export type TurnRequest = { history: Turn[]; section: Section }
export type TurnResult = { reply: string; sidecar: Sidecar; usage: Usage }

export interface InterviewModel {
  turn(req: TurnRequest): Promise<TurnResult>
}

export const MODEL_ID = 'claude-opus-5-5'
const SYSTEM_TEXT = INTERVIEWER_PROMPT + STIMULUS
const CACHE = { type: 'ephemeral', ttl: '1h' } as const
/** The API needs a user message first; used when history has none to start from (the first turn after intake). */
const OPENING_USER = '[Note from the study software] The participant has finished intake and is ready. Begin.'

// No minimum/maximum: structured outputs reject numerical constraints; ranges are enforced in parseSidecar.
const rating = { type: 'integer' }
const probability = { anyOf: [{ type: 'number' }, { type: 'string', enum: ['declined'] }] }

/** Structured-output schema. cardRatings is an array here because strict schemas can't have free-form keys. */
export const SIDECAR_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    sectionDone: { type: 'boolean' },
    captured: {
      type: 'object',
      properties: {
        pDoom: probability,
        pFoom: probability,
        pZoo: probability,
        wrongAbout: { type: 'string', enum: ['doom', 'foom', 'zoo', 'declined'] },
        stimulusWonderYikes: rating,
        cardRatings: {
          type: 'array',
          items: {
            type: 'object',
            properties: { cardId: { type: 'string' }, rating },
            required: ['cardId', 'rating'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    strikeSpans: {
      type: 'array',
      items: {
        type: 'object',
        properties: { turnId: { type: 'integer' }, quote: { type: 'string' } },
        required: ['turnId', 'quote'],
        additionalProperties: false,
      },
    },
  },
  required: ['reply', 'sectionDone', 'captured', 'strikeSpans'],
  additionalProperties: false,
} as const

type Msg = { role: 'user' | 'assistant' | 'system'; content: string }

/** Maps stored turns to API messages and the system-prompt tail. Exported for tests. */
export function buildMessages(req: TurnRequest): { messages: Msg[]; systemTail: string[] } {
  const turns = req.history
  const messages: Msg[] = []
  const systemTail: string[] = []
  for (const t of turns) {
    const role: Msg['role'] = t.role === 'participant' ? 'user' : t.role === 'interviewer' ? 'assistant' : 'system'
    // System messages must follow a user message; earlier ones go to the system prompt (after the cached prefix).
    if (role === 'system' && !messages.some((m) => m.role === 'user')) {
      systemTail.push(t.text)
      continue
    }
    // R13: the labels change the message prefix when entering and leaving strike, so the message cache
    // misses twice per interview (the system prefix stays cached).
    const text = role === 'user' && req.section === 'strike' ? `[turn ${t.id}] ${t.text}` : t.text
    const last = messages[messages.length - 1]
    if (last && last.role === role) last.content += `\n\n${text}`
    else messages.push({ role, content: text })
  }
  if (messages.length === 0 || messages[0]!.role !== 'user') messages.unshift({ role: 'user', content: OPENING_USER })
  if (messages[messages.length - 1]!.role === 'assistant') throw new Error('history must end on a participant or system turn')
  // API rule: a system message follows a user message and is last or followed by an assistant message.
  messages.forEach((m, i) => {
    if (m.role !== 'system') return
    if (messages[i - 1]?.role !== 'user' || (messages[i + 1] && messages[i + 1]!.role !== 'assistant'))
      throw new Error('system turn must follow a participant turn and precede an interviewer turn or the end')
  })
  return { messages, systemTail }
}

const empty = (): Sidecar => ({ sectionDone: false, captured: {} })

// Percentages (up to 100) pass through: the engine converts them (src/engine/fields.ts).
const isProb = (v: unknown): v is number | 'declined' => v === 'declined' || (typeof v === 'number' && v >= 0 && v <= 100)
const isLikert = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 7

function parseSidecar(raw: unknown): { reply: string; sidecar: Sidecar } | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (typeof o.reply !== 'string') return null
  const c = (typeof o.captured === 'object' && o.captured !== null ? o.captured : {}) as Record<string, unknown>
  const captured: Partial<CapturedFields> = {}
  if (isProb(c.pDoom)) captured.pDoom = c.pDoom
  if (isProb(c.pFoom)) captured.pFoom = c.pFoom
  if (isProb(c.pZoo)) captured.pZoo = c.pZoo
  if (c.wrongAbout === 'doom' || c.wrongAbout === 'foom' || c.wrongAbout === 'zoo' || c.wrongAbout === 'declined') captured.wrongAbout = c.wrongAbout
  if (isLikert(c.stimulusWonderYikes)) captured.stimulusWonderYikes = c.stimulusWonderYikes
  if (Array.isArray(c.cardRatings)) {
    const rec: Record<string, number> = {}
    for (const e of c.cardRatings as { cardId?: unknown; rating?: unknown }[]) {
      if (e && typeof e.cardId === 'string' && isLikert(e.rating)) rec[e.cardId] = e.rating
    }
    if (Object.keys(rec).length) captured.cardRatings = rec
  }
  const spans = Array.isArray(o.strikeSpans)
    ? (o.strikeSpans as { turnId?: unknown; quote?: unknown }[]).filter(
        (s): s is { turnId: number; quote: string } => !!s && typeof s.turnId === 'number' && typeof s.quote === 'string',
      )
    : []
  return { reply: o.reply, sidecar: { sectionDone: o.sectionDone === true, captured, strikeSpans: spans } }
}

/** Maps SDK usage to the budget's Usage shape. */
export function toUsage(u: {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null
}): Usage {
  return {
    input_tokens: u.input_tokens ?? 0,
    output_tokens: u.output_tokens ?? 0,
    cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
    ...(u.cache_creation
      ? {
          cache_creation: {
            ephemeral_5m_input_tokens: u.cache_creation.ephemeral_5m_input_tokens ?? 0,
            ephemeral_1h_input_tokens: u.cache_creation.ephemeral_1h_input_tokens ?? 0,
          },
        }
      : u.cache_creation_input_tokens
        ? { cache_creation_input_tokens: u.cache_creation_input_tokens }
        : {}),
  } as Usage
}

/**
 * A tick waits for its slowest turn, so an interview call gets 2 minutes and one retry (the SDK
 * default is 10 minutes and two retries). A failed turn is retried later by the loop's backoff.
 */
export const INTERVIEW_CLIENT = { timeout: 120_000, maxRetries: 1 } as const

export class AnthropicModel implements InterviewModel {
  /** Exposed for tests. */
  readonly client: Anthropic

  constructor(opts: { apiKey: string; fetch?: typeof fetch; baseURL?: string }) {
    this.client = new Anthropic({ apiKey: opts.apiKey, fetch: opts.fetch, baseURL: opts.baseURL, ...INTERVIEW_CLIENT })
  }

  async turn(req: TurnRequest): Promise<TurnResult> {
    const { messages, systemTail } = buildMessages(req)
    const system = [
      { type: 'text' as const, text: SYSTEM_TEXT, cache_control: CACHE },
      ...(systemTail.length ? [{ type: 'text' as const, text: systemTail.join('\n\n') }] : []),
    ]
    const stream = this.client.beta.messages.stream({
      model: MODEL_ID,
      max_tokens: 16000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SIDECAR_SCHEMA } },
      cache_control: CACHE,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system,
      messages,
    })
    const msg = await stream.finalMessage()
    const u = msg.usage
    // Note: if a fallback model served the turn, its tokens are still priced at Opus rates here.
    const usage = toUsage(u)
    if (msg.stop_reason === 'refusal') return { reply: COPY.modelRefusal, sidecar: empty(), usage }
    const text = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
    if (msg.stop_reason === 'max_tokens') return { reply: COPY.modelGlitch, sidecar: empty(), usage }
    try {
      const parsed = parseSidecar(JSON.parse(text))
      if (parsed) return { ...parsed, usage }
    } catch {
      // fall through: raw text becomes the reply
    }
    // Unparseable: never send JSON fragments to a participant.
    if (text.trimStart().startsWith('{')) return { reply: COPY.modelGlitch, sidecar: empty(), usage }
    return { reply: text, sidecar: empty(), usage }
  }
}

/** Scriptable stand-in for tests: a list of results (consumed in order) or a function. Records requests. */
export class FakeModel implements InterviewModel {
  readonly requests: TurnRequest[] = []
  private i = 0

  constructor(private readonly script: TurnResult[] | ((req: TurnRequest) => TurnResult | Promise<TurnResult>)) {}

  async turn(req: TurnRequest): Promise<TurnResult> {
    this.requests.push(structuredClone(req))
    if (typeof this.script === 'function') return this.script(req)
    const r = this.script[this.i++]
    if (!r) throw new Error('FakeModel script exhausted')
    return r
  }
}
