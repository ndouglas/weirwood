import Anthropic from '@anthropic-ai/sdk'
import { readFileSync } from 'node:fs'
import type { Usage } from '../budget.js'
import { MODEL_ID, toUsage } from '../model.js'
import type { Turn } from '../store/transcript.js'
import type { Tier } from '../types.js'

export type CodeResult =
  | { status: 'ok'; derived: unknown; usage: Usage | null }
  /** The model declined, ran out of tokens, or returned something unusable: the participant is retried next run. */
  | { status: 'refused' | 'truncated' | 'unparseable'; usage: Usage | null }

/** Codes one finished transcript. `turns` must already exclude system turns; the model never sees intake. */
export interface AnalysisModel {
  code(turns: Turn[], tier: Tier): Promise<CodeResult>
}

const CODING_RAW = readFileSync(new URL('./coding.md', import.meta.url), 'utf8')
/** Review markers are for Nathan, not the model. */
export const CODING_PROMPT = CODING_RAW.replace(/<!--[\s\S]*?-->\s*/g, '').trim()

const WITH_QUOTES: Tier[] = ['quotes', 'transcript', 'idgaf']
const WITH_TRANSCRIPT: Tier[] = ['transcript', 'idgaf']

/**
 * Structured-output schema for a tier. No minimum/maximum/maxItems/maxLength: those constraints are
 * unsupported there, so counts and lengths are enforced in code (sealed.ts). Fields above the tier are not requested.
 */
const str = { type: 'string' } as const
const obj = (keys: string[]) => ({
  type: 'object',
  properties: Object.fromEntries(keys.map((k) => [k, str])),
  required: keys,
  additionalProperties: false,
})
const P_READING = obj(['meaning', 'reasoning', 'wouldMoveIt', 'feeling'])
const READING_KEYS = ['wrongAboutWhy', 'goodOutcome', 'ownEdgyTake', 'shouldHaveAsked', 'beingInterviewed', 'forParticipant'] as const
export const READING_SCHEMA = {
  type: 'object',
  properties: {
    doom: P_READING,
    foom: P_READING,
    zoo: P_READING,
    stimulus: obj(['firstFeeling', 'sinceThen', 'stillMath']),
    cardReasons: { type: 'array', items: obj(['cardId', 'reason']) },
    ...Object.fromEntries(READING_KEYS.map((k) => [k, str])),
  },
  required: ['doom', 'foom', 'zoo', 'stimulus', 'cardReasons', ...READING_KEYS],
  additionalProperties: false,
}

export function analysisSchema(tier: Tier) {
  const properties: Record<string, unknown> = {
    themes: { type: 'array', items: { type: 'string' } },
    wonderYikes: { type: 'string', enum: ['wonder', 'yikes', 'mixed', 'neither', 'unclear'] },
    consciousness: { type: 'string' },
    paraphrases: { type: 'array', items: { type: 'string' } },
    reading: READING_SCHEMA,
  }
  if (WITH_QUOTES.includes(tier)) {
    properties.quoteCandidates = {
      type: 'array',
      items: {
        type: 'object',
        properties: { turnId: { type: 'integer' }, quote: { type: 'string' } },
        required: ['turnId', 'quote'],
        additionalProperties: false,
      },
    }
  }
  if (WITH_TRANSCRIPT.includes(tier)) properties.anonymizedTranscript = { type: 'string' }
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

/** The transcript as JSON lines: structure the participant's text cannot forge. System turns are excluded (R3). */
export function transcriptInput(turns: Turn[]): string {
  return turns
    .filter((t) => t.role !== 'system')
    // `<` is escaped so participant text can't close the <transcript> wrapper.
    .map((t) => JSON.stringify({ turnId: t.id, role: t.role, text: t.text }).replace(/</g, '\\u003c'))
    .join('\n')
}

function tierNote(tier: Tier): string {
  const parts = ['Fill themes, wonderYikes, consciousness, paraphrases and reading.']
  if (WITH_QUOTES.includes(tier)) parts.push('Also fill quoteCandidates.')
  if (WITH_TRANSCRIPT.includes(tier)) parts.push('Also fill anonymizedTranscript.')
  return parts.join(' ')
}

/** Analysis runs in its own Job and codes whole transcripts: 10 minutes a call, one retry. */
export const ANALYSIS_CLIENT = { timeout: 600_000, maxRetries: 1 } as const

export class AnthropicAnalysisModel implements AnalysisModel {
  /** Exposed for tests. */
  readonly client: Anthropic

  constructor(opts: { apiKey: string; fetch?: typeof fetch; baseURL?: string }) {
    this.client = new Anthropic({ apiKey: opts.apiKey, fetch: opts.fetch, baseURL: opts.baseURL, ...ANALYSIS_CLIENT })
  }

  async code(turns: Turn[], tier: Tier): Promise<CodeResult> {
    const stream = this.client.beta.messages.stream({
      model: MODEL_ID,
      max_tokens: WITH_TRANSCRIPT.includes(tier) ? 64000 : 24000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high', format: { type: 'json_schema', schema: analysisSchema(tier) } },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: `${CODING_PROMPT}\n\n${tierNote(tier)}`,
      messages: [{ role: 'user', content: `Code this interview.\n\n<transcript>\n${transcriptInput(turns)}\n</transcript>` }],
    })
    const msg = await stream.finalMessage()
    const usage = toUsage(msg.usage)
    if (msg.stop_reason === 'refusal') return { status: 'refused', usage }
    if (msg.stop_reason === 'max_tokens') return { status: 'truncated', usage }
    try {
      return { status: 'ok', derived: JSON.parse(msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('')), usage }
    } catch {
      return { status: 'unparseable', usage }
    }
  }
}

/** Scriptable stand-in for tests. Records the turns and tier of each call. */
export class FakeAnalysisModel implements AnalysisModel {
  readonly calls: { turns: Turn[]; tier: Tier }[] = []

  constructor(private readonly script: (turns: Turn[], tier: Tier) => CodeResult | Promise<CodeResult>) {}

  async code(turns: Turn[], tier: Tier): Promise<CodeResult> {
    this.calls.push({ turns: structuredClone(turns), tier })
    return this.script(turns, tier)
  }
}
