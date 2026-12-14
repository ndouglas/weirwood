import { describe, expect, it } from 'vitest'
import { CARDS, deal } from '../src/guide/deck.js'
import {
  AGENT_ANSWER, INTAKE_AGENT, INTAKE_HUMAN, INTERVIEWER_PROMPT, INTERVIEWER_PROMPT_RAW, SECTION_ORDER, STIMULUS, STIMULUS_RAW,
  STIMULUS_PARAGRAPH, PREFER_NOT, choicesFor, sectionBrief, stripComments,
} from '../src/guide/guide.js'
import { COPY, TIER_SUMMARY } from '../src/guide/copy.js'
import type { Tier } from '../src/types.js'

const seg = new Intl.Segmenter('en', { granularity: 'grapheme' })
const graphemes = (s: string) => [...seg.segment(s)].length

describe('deck', () => {
  it('has the 12 claims from the spec, in order, with ids c01-c12', () => {
    expect(CARDS.length).toBe(12)
    expect(CARDS[0].text).toBe('Using AI is a form of slavery.')
    expect(CARDS[11].text).toBe('Anyone not planning for transformative AI within five years is in denial.')
    expect(CARDS.map((c) => c.id)).toEqual(Array.from({ length: 12 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`))
  })

  it('deals the 4 least-dealt cards, minimum-count set first', () => {
    const counts: Record<string, number> = { c01: 3 }
    for (const id of ['c02', 'c03', 'c04']) counts[id] = 0
    for (const id of ['c05', 'c06', 'c07', 'c08', 'c09', 'c10', 'c11', 'c12']) counts[id] = 1
    const dealt = deal(counts, () => 0.5).map((c) => c.id)
    expect(dealt).toHaveLength(4)
    expect(dealt.slice(0, 3).sort()).toEqual(['c02', 'c03', 'c04'])
    expect(counts[dealt[3]]).toBe(1)
  })

  it('breaks ties with rng and treats missing counts as zero', () => {
    const seen = new Set<string>()
    let x = 0.1
    for (let i = 0; i < 40; i++) {
      const rng = () => (x = (x * 9301 + 0.49297) % 1)
      const dealt = deal({}, rng)
      expect(new Set(dealt.map((c) => c.id)).size).toBe(4)
      dealt.forEach((c) => seen.add(c.id))
    }
    expect(seen.size).toBeGreaterThan(4)
  })

  it('never deals a card from a higher count while a lower one is left', () => {
    const counts = Object.fromEntries(CARDS.map((c, i) => [c.id, i % 3]))
    const dealt = deal(counts, Math.random)
    expect(dealt.map((c) => counts[c.id]).every((n) => n === 0)).toBe(true)
  })
})

describe('intake', () => {
  const ids = (qs: { id: string }[]) => qs.map((q) => q.id)

  it('asks humans the §7 questions with the exact age bands', () => {
    expect(ids(INTAKE_HUMAN)).toEqual([
      'is_agent', 'age', 'region', 'kids', 'work_area', 'work_exposure', 'lab', 'years_following', 'ai_hours',
      'builds', 'first_met_risk', 'identity', 'risk_tolerance', 'career_bet', 'wonder_yikes_baseline',
      'practice', 'simcluster_centrality',
    ])
    expect(INTAKE_HUMAN.find((q) => q.id === 'age')?.options).toEqual(['18–29', '30–39', '40–49', '50+'])
    expect(INTAKE_HUMAN.find((q) => q.id === 'identity')?.kind).toBe('multi')
    expect(INTAKE_HUMAN.find((q) => q.id === 'wonder_yikes_baseline')).toMatchObject({ kind: 'scale', min: 1, max: 7 })
  })

  it('gives agents a model-family choice and a required operator consent, and no harness or handle', () => {
    const agent = ids(INTAKE_AGENT)
    for (const id of ['is_agent', 'model', 'operator_consent']) expect(agent).toContain(id)
    for (const id of ['harness', 'operator_handle', 'explains']) expect(agent).not.toContain(id)
    expect(INTAKE_AGENT.find((q) => q.id === 'model')).toMatchObject({
      kind: 'choice',
      label: 'What model family do you mostly run on?',
      options: ['Claude', 'GPT', 'Gemini', 'Open-weights (Llama, Qwen, DeepSeek, …)', 'Other'],
    })
    for (const id of ['age', 'kids', 'risk_tolerance']) expect(agent).not.toContain(id)
    expect(INTAKE_AGENT.find((q) => q.id === 'operator_consent')?.required).toBe(true)
  })

  it('has no free-text questions on either form', () => {
    for (const q of [...INTAKE_HUMAN, ...INTAKE_AGENT]) expect(q.kind, q.id).not.toBe('text')
  })

  it('makes kids and identity multi-select with exclusive options that are real options', () => {
    const kids = INTAKE_HUMAN.find((q) => q.id === 'kids')!
    expect(kids).toMatchObject({
      kind: 'multi',
      label: expect.stringContaining('Kids? (pick all that apply'),
      options: ['None, and not planning any', 'None yet, but planning to', 'Under 5', '5–17', 'Adult'],
      exclusive: ['None, and not planning any', 'None yet, but planning to'],
    })
    const identity = INTAKE_HUMAN.find((q) => q.id === 'identity')!
    const o = identity.options!
    expect(o.indexOf('Other')).toBe(o.indexOf('None of these') - 1)
    expect(identity.exclusive).toEqual(['None of these'])
  })

  it('offers prefer_not on every question except the required ones', () => {
    for (const q of [...INTAKE_HUMAN, ...INTAKE_AGENT]) {
      expect(choicesFor(q).includes(PREFER_NOT), q.id).toBe(!q.required)
      for (const o of q.options ?? []) expect(choicesFor(q)).toContain(o)
    }
    expect(INTAKE_HUMAN.filter((q) => q.required).map((q) => q.id)).toEqual(['is_agent'])
    expect(INTAKE_AGENT.filter((q) => q.required).map((q) => q.id)).toEqual(['is_agent', 'operator_consent'])
  })

  it('routes on the first question, which is the same in both forms', () => {
    expect(INTAKE_HUMAN[0]).toEqual(INTAKE_AGENT[0])
    expect(INTAKE_HUMAN[0].options).toContain(AGENT_ANSWER)
  })

  it('has well-formed definitions: unique ids, options for choices, ranges for scales', () => {
    for (const qs of [INTAKE_HUMAN, INTAKE_AGENT]) {
      expect(new Set(ids(qs)).size).toBe(qs.length)
      for (const q of qs) {
        if (q.kind === 'choice' || q.kind === 'multi') expect(q.options?.length).toBeGreaterThan(0)
        if (q.kind === 'scale') expect(q.min! < q.max!).toBe(true)
      }
    }
  })
})

describe('guide', () => {
  it('orders the interview sections', () => {
    expect(SECTION_ORDER).toEqual(['warmup', 'outlook', 'stimulus', 'ethics', 'edgy', 'open', 'strike'])
  })

  it('loads the interviewer prompt and the stimulus, flagged for review in source and stripped of comments for the model', () => {
    expect(INTERVIEWER_PROMPT_RAW.startsWith('<!-- NATHAN REVIEW -->')).toBe(true)
    expect(STIMULUS_RAW.startsWith('<!-- NATHAN REVIEW -->')).toBe(true)
    for (const s of [INTERVIEWER_PROMPT, STIMULUS]) expect(s).not.toContain('<!--')
    for (const k of ['sectionDone', 'captured', 'strikeSpans', 'pZoo', 'cardRatings', '900']) expect(INTERVIEWER_PROMPT).toContain(k)
    expect(STIMULUS).toContain('175,187 files')
  })

  it('exports the bare stimulus paragraph, sendable by code as one DM, and keeps it in the model context', () => {
    expect(STIMULUS_PARAGRAPH).toBe(stripComments(STIMULUS_RAW))
    expect(STIMULUS_PARAGRAPH).not.toContain('<!--')
    expect(STIMULUS_PARAGRAPH.split('\n')).toHaveLength(1)
    expect(graphemes(STIMULUS_PARAGRAPH)).toBeLessThanOrEqual(1000)
    expect(STIMULUS_PARAGRAPH).toContain('Luke Sernau and colleagues')
    expect(STIMULUS).toContain(STIMULUS_PARAGRAPH)
  })

  it('has the model react to the stimulus code already sent, under an unconditional length rule (R14)', () => {
    const brief = sectionBrief('stimulus', { isAgent: false, dealt: [] })
    expect(brief).toContain('has just been sent to them as its own message')
    expect(brief).not.toMatch(/send the stimulus/i)
    expect(INTERVIEWER_PROMPT).not.toContain('can be the long one')
  })

  it('puts the dealt cards, with ids, into the edgy brief', () => {
    const dealt = CARDS.slice(4, 8)
    const brief = sectionBrief('edgy', { isAgent: false, dealt })
    for (const c of dealt) {
      expect(brief).toContain(c.id)
      expect(brief).toContain(c.text)
    }
    expect(brief).not.toContain(CARDS[0].text)
  })

  it('writes a brief for every section, adapted for agents', () => {
    for (const s of SECTION_ORDER) {
      const human = sectionBrief(s, { isAgent: false, dealt: CARDS.slice(0, 4) })
      const agent = sectionBrief(s, { isAgent: true, dealt: CARDS.slice(0, 4) })
      expect(human.length).toBeGreaterThan(50)
      expect(agent.length).toBeGreaterThan(50)
    }
    expect(sectionBrief('ethics', { isAgent: true, dealt: [] })).not.toBe(sectionBrief('ethics', { isAgent: false, dealt: [] }))
    expect(sectionBrief('outlook', { isAgent: true, dealt: [] })).toContain('p(zoo)')
  })

  it('refuses a section outside the interview', () => {
    expect(() => sectionBrief('done', { isAgent: false, dealt: [] })).toThrow()
  })
})

describe('copy', () => {
  const tiers: Tier[] = ['discard', 'numbers', 'paraphrase', 'quotes', 'transcript', 'idgaf']
  // Longer than any URL we expect to deploy at, so welcome keeps headroom.
  const long = 'https://weirwood-interviews.example.goldentooth.net/about'
  const ctx = { aboutUrl: long, deleteBy: 'Wednesday, 31 December 2026', changeUntil: 'Wednesday, 31 December 2026' }

  function allStrings(): [string, string][] {
    const out: [string, string][] = []
    for (const [k, v] of Object.entries(COPY)) {
      if (typeof v === 'string') out.push([k, v])
    }
    out.push(['welcome', COPY.welcome(ctx)])
    for (const t of tiers) {
      out.push([`goodbye(${t})`, COPY.goodbye(t, ctx)])
      out.push([`goodbye(${t}, credit)`, COPY.goodbye(t, { ...ctx, credit: true })])
      out.push([`goodbye(${t}, no date)`, COPY.goodbye(t, { deleteBy: ctx.deleteBy })])
    }
    out.push(['queued(1)', COPY.queued(1)], ['queued(137)', COPY.queued(137)])
    return out
  }

  it('has every message the other tasks send', () => {
    for (const k of [
      'edgyReminder', 'strikePrompt', 'backTomorrow', 'closed', 'gateRefused', 'agentNeedsOperator', 'wrapUp',
      'linkExpired', 'changeAfterPublish', 'approvalRequest', 'stopConfirm', 'stopDone', 'pauseAck', 'skipAck', 'skipNote',
      'strikeShow', 'strikeConfirm', 'strikeDone', 'strikeAgain', 'noLinkNow', 'doneHelp', 'strikeLimit',
      'loopPaused', 'paused', 'notOpenYet', 'closedBeforeStart', 'wrappingUp', 'unconsentedDiscarded',
    ]) expect(typeof (COPY as Record<string, unknown>)[k]).toBe('string')
  })

  it('keeps every string within one DM (1000 graphemes)', () => {
    for (const [k, s] of allStrings()) {
      expect(graphemes(s), k).toBeLessThanOrEqual(1000)
      expect(s.trim().length, k).toBeGreaterThan(0)
    }
  })

  it('says the welcome essentials', () => {
    const w = COPY.welcome(ctx)
    for (const must of ['18+', long, '@tenesm.us', 'Anthropic', 'not end-to-end encrypted', '30 days', 'stop', ctx.deleteBy]) {
      expect(w).toContain(must)
    }
  })

  it('tells the participant what their tier means and how to change it', () => {
    expect(COPY.goodbye('quotes', ctx)).toContain(ctx.changeUntil)
    expect(COPY.goodbye('discard', ctx)).not.toContain('change')
    expect(COPY.queued(3)).toContain('3')
    expect(COPY.goodbye('transcript', ctx)).toContain(TIER_SUMMARY.transcript)
    expect(TIER_SUMMARY.transcript).toMatch(/quotes are still sent to you to approve/)
  })

  it('has a summary line for every tier, for the goodbye and the consent page', () => {
    expect(Object.keys(TIER_SUMMARY).sort()).toEqual([...tiers].sort())
    for (const t of tiers) expect(graphemes(TIER_SUMMARY[t])).toBeLessThanOrEqual(1000)
  })

  it('scopes "stop" to what Nathan can delete', () => {
    expect(COPY.welcome(ctx)).toContain(`delete it all from Nathan's server`)
  })
})
