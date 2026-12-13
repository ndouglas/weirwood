import { COPY } from '../guide/copy.js'

/** One Bluesky DM (lexicon chat.bsky.convo.defs#messageInput). */
export const DM_MAX = 1000
/** Strike excerpts shown back to the participant, quotation marks included. */
export const EXCERPT_MAX = 200

const seg = new Intl.Segmenter('en', { granularity: 'grapheme' })
const split = (s: string): string[] => Array.from(seg.segment(s), (x) => x.segment)

export function graphemes(s: string): number {
  return split(s).length
}

/**
 * Split `s` into pieces of at most `max` graphemes, preferring paragraph, line, sentence and word
 * boundaries. Joining the pieces with their boundary whitespace restores `s` (whitespace at a cut is dropped).
 */
export function splitForDm(s: string, max = DM_MAX): string[] {
  const out: string[] = []
  let rest = split(s)
  while (rest.length > max) {
    const head = rest.slice(0, max).join('')
    let cut = -1
    for (const sep of ['\n\n', '\n', '. ', ' ']) {
      const at = head.lastIndexOf(sep)
      if (at > 0) {
        cut = graphemes(head.slice(0, at + (sep === '. ' ? 1 : 0)))
        break
      }
    }
    if (cut <= 0) cut = max
    out.push(rest.slice(0, cut).join('').trimEnd())
    rest = split(rest.slice(cut).join('').trimStart())
  }
  if (rest.length) out.push(rest.join(''))
  return out
}

/** A quote of at most EXCERPT_MAX graphemes; long ones keep both ends around an ellipsis. */
export function excerpt(s: string, max = EXCERPT_MAX): string {
  const g = split(s)
  if (g.length <= max) return s
  const head = Math.ceil((max - 1) / 2)
  const tail = max - 1 - head
  return g.slice(0, head).join('') + '…' + g.slice(g.length - tail).join('')
}

/** The excerpts to confirm, framed by COPY.strikeShow and COPY.strikeConfirm, packed into DMs. */
export function excerptMessages(quotes: string[]): string[] {
  const blocks = [COPY.strikeShow, ...quotes.map((q) => `“${excerpt(q, EXCERPT_MAX - 2)}”`), COPY.strikeConfirm]
  const out: string[] = []
  let cur = ''
  for (const b of blocks) {
    const next = cur ? `${cur}\n\n${b}` : b
    if (graphemes(next) <= DM_MAX) cur = next
    else {
      out.push(cur)
      cur = b
    }
  }
  if (cur) out.push(cur)
  return out
}
