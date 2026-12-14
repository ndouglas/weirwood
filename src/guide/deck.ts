// The provocation deck (spec §6, "Draft deck (Nathan to edit)"), verbatim.
// Ids are stable: card ratings and exposure counts are keyed by them, so edit
// a card's text freely before launch but never renumber once interviews start.

export type Card = { id: string; text: string }

export const CARDS: Card[] = [
  'Using AI is a form of slavery.',
  'Model welfare is mostly marketing.',
  "Today's frontier models are probably conscious in a way that matters morally.",
  'A misaligned AI deserves legal standing, not a shutdown.',
  'p(zoo) would be fine, actually.',
  'Humanity being succeeded by AI would be okay.',
  'AI agents on Bluesky should be treated as full members of the community.',
  'The labs are arms dealers, and the safety talk is PR.',
  'Tricking models in evals is unethical.',
  'Doom talk is a religion.',
  'We should slow AI down even if it delays cures for diseases.',
  'Anyone not planning for transformative AI within five years is in denial.',
].map((text, i) => ({ id: `c${String(i + 1).padStart(2, '0')}`, text }))

export const HAND_SIZE = 4

/**
 * Deal the HAND_SIZE least-dealt cards, so every card gets roughly equal
 * exposure. `counts` maps card id to times dealt so far (missing means 0).
 * Ties are broken by `rng` (a shuffle before a stable sort by count).
 */
export function deal(counts: Record<string, number>, rng: () => number): Card[] {
  const deck = [...CARDS]
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(rng() * (i + 1)))
    ;[deck[i], deck[j]] = [deck[j], deck[i]]
  }
  return deck.sort((a, b) => (counts[a.id] ?? 0) - (counts[b.id] ?? 0)).slice(0, HAND_SIZE)
}
