/** Account gate (§9): at least 30 days old and at least 10 posts, so the study isn't free Claude for throwaways. */
export const GATE_MIN_AGE_DAYS = 30
export const GATE_MIN_POSTS = 10
const DAY_MS = 24 * 60 * 60 * 1000

export type GateResult = 'ok' | 'too_new' | 'too_quiet'

export function gate(profile: { createdAt: Date; postsCount: number }, now: number): GateResult {
  const created = profile.createdAt.getTime()
  if (!Number.isFinite(created) || now - created < GATE_MIN_AGE_DAYS * DAY_MS) return 'too_new'
  if (!(profile.postsCount >= GATE_MIN_POSTS)) return 'too_quiet'
  return 'ok'
}
