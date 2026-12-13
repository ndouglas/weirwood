import { AtpAgent } from '@atproto/api'

export type ChatEvent =
  | { kind: 'message'; convoId: string; senderDid: string; messageId: string; text: string; sentAt: Date }
  | { kind: 'begin'; convoId: string }

export interface Chat {
  login(): Promise<void>
  pollLog(cursor?: string): Promise<{ events: ChatEvent[]; cursor: string }>
  accept(convoId: string): Promise<void>
  send(convoId: string, text: string): Promise<void>
  leave(convoId: string): Promise<void>
  profile(did: string): Promise<{ createdAt: Date; postsCount: number }>
}

/** Content-free error: the message is only the operation code. Never carries ids, text or the underlying cause. */
export class ChatError extends Error {
  constructor(public code: string, public status?: number) {
    super(status === undefined ? code : `${code} (${status})`)
    this.name = 'ChatError'
  }
}

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })
const graphemes = (s: string): string[] => Array.from(segmenter.segment(s), (x) => x.segment)

/**
 * Split text into parts of at most `max` graphemes, preferring paragraph, then
 * sentence, then hard grapheme boundaries. Parts rejoin to the original exactly.
 */
export function splitGraphemes(text: string, max = 1000): string[] {
  const len = (s: string) => graphemes(s).length
  const paragraphs = (s: string) => s.match(/[\s\S]*?(?:\n[ \t]*\n\s*|$)/g)!.filter((x) => x !== '')
  const sentences = (s: string) => s.match(/[^.!?]*[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [s]
  const hard = (s: string) => {
    const g = graphemes(s)
    const out: string[] = []
    for (let i = 0; i < g.length; i += max) out.push(g.slice(i, i + max).join(''))
    return out
  }
  const splitters = [paragraphs, sentences, hard]

  function split(s: string, level: number): string[] {
    if (len(s) <= max) return [s]
    const units = splitters[level](s).flatMap((u) => (level + 1 < splitters.length ? split(u, level + 1) : [u]))
    // greedily pack consecutive units
    const out: string[] = []
    let cur = ''
    let curLen = 0
    for (const u of units) {
      const n = len(u)
      if (curLen > 0 && curLen + n > max) {
        out.push(cur)
        cur = ''
        curLen = 0
      }
      cur += u
      curLen += n
    }
    if (cur !== '') out.push(cur)
    return out
  }
  return text === '' ? [''] : split(text, 0)
}

const CHAT_PROXY_DID = 'did:web:api.bsky.chat'

export interface BskyChatOpts {
  service?: string
  identifier: string
  password: string
  fetch?: typeof globalThis.fetch
}

function statusOf(e: unknown): number | undefined {
  const s = (e as { status?: unknown } | null)?.status
  return typeof s === 'number' ? s : undefined
}

export class BskyChat implements Chat {
  private agent: AtpAgent
  private chatApi?: AtpAgent
  private botDid?: string

  constructor(private opts: BskyChatOpts) {
    this.agent = new AtpAgent({ service: opts.service ?? 'https://bsky.social', fetch: opts.fetch })
  }

  private async wrap<T>(code: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (e) {
      if (e instanceof ChatError) throw e
      throw new ChatError(code, statusOf(e))
    }
  }

  private chat(): { api: AtpAgent['chat']['bsky']['convo']; did: string } {
    if (!this.chatApi || !this.botDid) throw new ChatError('not_logged_in')
    return { api: this.chatApi.chat.bsky.convo, did: this.botDid }
  }

  async login(): Promise<void> {
    await this.wrap('login_failed', async () => {
      await this.agent.login({ identifier: this.opts.identifier, password: this.opts.password })
      this.botDid = this.agent.did
      this.chatApi = this.agent.withProxy('bsky_chat', CHAT_PROXY_DID)
    })
  }

  async pollLog(cursor?: string): Promise<{ events: ChatEvent[]; cursor: string }> {
    const { api, did } = this.chat()
    return this.wrap('poll_failed', async () => {
      const log = await api.getLog({ cursor: cursor || undefined })
      const events: ChatEvent[] = []
      const begun = new Set<string>()
      const begin = (convoId: string) => {
        if (!begun.has(convoId)) {
          begun.add(convoId)
          events.push({ kind: 'begin', convoId })
        }
      }
      for (const l of log.data.logs) {
        if (l.$type === 'chat.bsky.convo.defs#logBeginConvo') {
          begin((l as { convoId: string }).convoId)
        } else if (l.$type === 'chat.bsky.convo.defs#logCreateMessage') {
          const { convoId, message } = l as { convoId: string; message: Record<string, any> }
          if (message.$type !== 'chat.bsky.convo.defs#messageView') continue
          const senderDid = message.sender?.did
          if (typeof senderDid !== 'string' || typeof message.text !== 'string' || senderDid === did) continue
          events.push({ kind: 'message', convoId, senderDid, messageId: message.id, text: message.text, sentAt: new Date(message.sentAt) })
        }
      }
      // Requests stay listed until accepted, so a pending request re-surfaces as `begin` on every poll.
      const reqs = await api.listConvoRequests({})
      for (const r of reqs.data.requests) {
        if (r.$type === 'chat.bsky.convo.defs#convoView') begin((r as { id: string }).id)
      }
      return { events, cursor: log.data.cursor ?? cursor ?? '' }
    })
  }

  async accept(convoId: string): Promise<void> {
    const { api } = this.chat()
    await this.wrap('accept_failed', () => api.acceptConvo({ convoId }))
  }

  async send(convoId: string, text: string): Promise<void> {
    const { api } = this.chat()
    for (const part of splitGraphemes(text, 1000)) {
      if (part.trim() === '') continue
      await this.wrap('send_failed', () => api.sendMessage({ convoId, message: { text: part } }))
    }
  }

  async leave(convoId: string): Promise<void> {
    const { api } = this.chat()
    await this.wrap('leave_failed', () => api.leaveConvo({ convoId }))
  }

  /** `createdAt` falls back to `indexedAt` when the profile record lacks it. */
  async profile(did: string): Promise<{ createdAt: Date; postsCount: number }> {
    if (!this.botDid) throw new ChatError('not_logged_in')
    return this.wrap('profile_failed', async () => {
      const { data } = await this.agent.app.bsky.actor.getProfile({ actor: did })
      const when = data.createdAt ?? data.indexedAt
      if (!when || Number.isNaN(Date.parse(when))) throw new ChatError('profile_unavailable')
      return { createdAt: new Date(when), postsCount: data.postsCount ?? 0 }
    })
  }
}

export class FakeChat implements Chat {
  sent: { convoId: string; text: string }[] = []
  accepted: string[] = []
  left: string[] = []
  private queue: ChatEvent[] = []
  private profiles = new Map<string, { createdAt: Date; postsCount: number }>()
  private failSend = false
  private polls = 0

  async login(): Promise<void> {}
  queueEvents(events: ChatEvent[]): void { this.queue.push(...events) }
  setProfile(did: string, p: { createdAt: Date; postsCount: number }): void { this.profiles.set(did, p) }
  failNextSend(): void { this.failSend = true }

  async pollLog(): Promise<{ events: ChatEvent[]; cursor: string }> {
    const events = this.queue
    this.queue = []
    if (events.length > 0) this.polls++
    return { events, cursor: String(this.polls) }
  }
  async accept(convoId: string): Promise<void> { this.accepted.push(convoId) }
  async send(convoId: string, text: string): Promise<void> {
    if (this.failSend) {
      this.failSend = false
      throw new ChatError('send_failed')
    }
    this.sent.push({ convoId, text })
  }
  async leave(convoId: string): Promise<void> { this.left.push(convoId) }
  async profile(did: string): Promise<{ createdAt: Date; postsCount: number }> {
    const p = this.profiles.get(did)
    if (!p) throw new ChatError('profile_unavailable')
    return p
  }
}
