import type { CapturedFields } from '../types.js'

type Prob = number | 'declined'

/** A probability in [0, 1], a percentage (number in (1, 100] or a string like "45%") converted, or 'declined'. */
function prob(v: unknown): Prob | undefined {
  if (v === 'declined') return v
  let n: number | undefined
  if (typeof v === 'number') n = v > 1 && v <= 100 ? v / 100 : v
  else if (typeof v === 'string') {
    const m = /^\s*(\d{1,3}(?:\.\d+)?)\s*%\s*$/.exec(v)
    if (m) n = Number(m[1]) / 100
  }
  return n !== undefined && Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined
}

const scale = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined

/**
 * Keep only well-formed captured fields from a model sidecar: known keys, valid values, and card
 * ratings only for cards dealt to this participant. Everything else is dropped silently.
 */
export function validateCaptured(raw: unknown, dealt: readonly string[]): Partial<CapturedFields> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const c = raw as Record<string, unknown>
  const out: Partial<CapturedFields> = {}
  for (const k of ['pDoom', 'pFoom', 'pZoo'] as const) {
    const p = prob(c[k])
    if (p !== undefined) out[k] = p
  }
  if (c.wrongAbout === 'doom' || c.wrongAbout === 'foom' || c.wrongAbout === 'zoo' || c.wrongAbout === 'declined') out.wrongAbout = c.wrongAbout
  const wy = scale(c.stimulusWonderYikes, 1, 7)
  if (wy !== undefined) out.stimulusWonderYikes = wy
  if (typeof c.cardRatings === 'object' && c.cardRatings !== null && !Array.isArray(c.cardRatings)) {
    const ratings: Record<string, number> = {}
    for (const [id, r] of Object.entries(c.cardRatings as Record<string, unknown>)) {
      const v = scale(r, 1, 7)
      if (dealt.includes(id) && v !== undefined) ratings[id] = v
    }
    if (Object.keys(ratings).length) out.cardRatings = ratings
  }
  return out
}
