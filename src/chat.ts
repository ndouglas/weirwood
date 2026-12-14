import { AtpAgent, RichText } from '@atproto/api'

export type ChatEvent =
  | { kind: 'message'; convoId: string; senderDid: string; messageId: string; text: string; sentAt: Date }
  | { kind: 'begin'; convoId: string }

/**
 * `begin` events are LEVEL-triggered: a pending request re-surfaces on every
 * poll until it is accepted or left, so the loop must handle them idempotently.
 *
 * `seedCursor` fast-forwards past retained history (events discarded) and
 * returns the cursor to start polling from; call it on a fresh database so old
 * messages are never replayed. `pollLog` reports `more: true` when logs were
 * returned and the cursor advanced, so the caller can drain a backlog.
 */
export interface Chat {
  login(): Promise<void>
  seedCursor(): Promise<string>
  pollLog(cursor?: string): Promise<{ events: ChatEvent[]; cursor: string; more: boolean }>
  accept(convoId: string): Promise<void>
  send(convoId: string, text: string): Promise<void>
  leave(convoId: string): Promise<void>
  profile(did: string): Promise<{ createdAt: Date; postsCount: number }>
  /** DIDs of the convo's members other than the bot (more than one: a group convo). */
  members(convoId: string): Promise<string[]>
  /** Every convo the bot is in, accepted or requested (for purge and leave-all; never logged). */
  listConvoIds(): Promise<string[]>
}

/** Content-free error: the message is only the operation code. Never carries ids, text or the underlying cause. */
export class ChatError extends Error {
  constructor(public code: string, public status?: number) {
    super(status === undefined ? code : `${code} (${status})`)
    this.name = 'ChatError'
  }
}

/** Lexicon maxLength for a message, in UTF-8 bytes. */
const MAX_PART_BYTES = 10_000
/** Cap on listConvoRequests pages per poll. */
export const MAX_REQUEST_PAGES = 5
/** Cap on listConvos pages (100 convos a page). */
export const MAX_CONVO_PAGES = 1000
/** Cap on getLog pages while seeding. */
const MAX_SEED_PAGES = 1000

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })
const graphemes = (s: string): string[] => Array.from(segmenter.segment(s), (x) => x.segment)

/**
 * Split text into parts of at most `max` graphemes, preferring paragraph, then
 * sentence, then hard grapheme boundaries. Parts rejoin to the original exactly.
 */
export function splitGraphemes(text: string, max = 1000): string[] {
  const bytes = (s: string) => Buffer.byteLength(s, 'utf8')
  const fits = (s: string) => graphemes(s).length <= max && bytes(s) <= MAX_PART_BYTES
  const paragraphs = (s: string) => s.match(/[\s\S]*?(?:\r?\n[ \t]*\r?\n\s*|$)/g)!.filter((x) => x !== '')
  const sentences = (s: string) => s.match(/[^.!?]*[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [s]
  /** Chunk by grapheme, capping both grapheme count and UTF-8 bytes. A lone grapheme over the byte cap stays whole. */
  const hard = (s: string) => {
    const out: string[] = []
    let cur = ''
    let n = 0
    let b = 0
    for (const g of graphemes(s)) {
      const gb = bytes(g)
      if (n > 0 && (n + 1 > max || b + gb > MAX_PART_BYTES)) {
        out.push(cur)
        cur = ''
        n = 0
        b = 0
      }
      cur += g
      n++
      b += gb
    }
    if (cur !== '') out.push(cur)
    return out
  }
  const splitters = [paragraphs, sentences, hard]

  function split(s: string, level: number): string[] {
    if (fits(s)) return [s]
    const units = splitters[level](s).flatMap((u) => (level + 1 < splitters.length ? split(u, level + 1) : [u]))
    // greedily pack consecutive units
    const out: string[] = []
    let cur = ''
    let curLen = 0
    let curBytes = 0
    for (const u of units) {
      const n = graphemes(u).length
      const ub = bytes(u)
      if (curLen > 0 && (curLen + n > max || curBytes + ub > MAX_PART_BYTES)) {
        out.push(cur)
        cur = ''
        curLen = 0
        curBytes = 0
      }
      cur += u
      curLen += n
      curBytes += ub
    }
    if (cur !== '') out.push(cur)
    return out
  }
  return text === '' ? [''] : split(text, 0)
}

const CHAT_PROXY_DID = 'did:web:api.bsky.chat'

/**
 * The message with link facets (UTF-8 byte offsets) for any URL in it, so links are tappable. No
 * network: mentions are not resolved (the bot never mentions anyone).
 */
export function withFacets(text: string): { text: string; facets?: RichText['facets'] } {
  const rt = new RichText({ text })
  rt.detectFacetsWithoutResolution()
  const facets = rt.facets?.filter((f) => f.features.every((x) => x.$type === 'app.bsky.richtext.facet#link'))
  return facets && facets.length ? { text: rt.text, facets } : { text: rt.text }
}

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

  async seedCursor(): Promise<string> {
    const { api } = this.chat()
    return this.wrap('poll_failed', async () => {
      let cursor = ''
      for (let i = 0; i < MAX_SEED_PAGES; i++) {
        const { data } = await api.getLog({ cursor: cursor || undefined })
        const next = data.cursor ?? cursor
        if (data.logs.length === 0 || next === cursor) return next
        cursor = next
      }
      return cursor
    })
  }

  async pollLog(cursor?: string): Promise<{ events: ChatEvent[]; cursor: string; more: boolean }> {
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
      // Requests stay listed until accepted: level-triggered (see Chat doc).
      let reqCursor: string | undefined
      for (let page = 0; page < MAX_REQUEST_PAGES; page++) {
        const reqs = await api.listConvoRequests({ cursor: reqCursor })
        for (const r of reqs.data.requests) {
          if (r.$type === 'chat.bsky.convo.defs#convoView') begin((r as { id: string }).id)
        }
        if (!reqs.data.cursor || reqs.data.requests.length === 0 || reqs.data.cursor === reqCursor) break
        reqCursor = reqs.data.cursor
      }
      const next = log.data.cursor ?? cursor ?? ''
      return { events, cursor: next, more: log.data.logs.length > 0 && next !== (cursor ?? '') }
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
      await this.wrap('send_failed', () => api.sendMessage({ convoId, message: withFacets(part) }))
    }
  }

  async leave(convoId: string): Promise<void> {
    const { api } = this.chat()
    await this.wrap('leave_failed', () => api.leaveConvo({ convoId }))
  }

  async listConvoIds(): Promise<string[]> {
    const { api } = this.chat()
    return this.wrap('list_failed', async () => {
      const ids = new Set<string>()
      let cursor: string | undefined
      for (let page = 0; page < MAX_CONVO_PAGES; page++) {
        const { data } = await api.listConvos({ cursor, limit: 100 })
        for (const c of data.convos) ids.add(c.id)
        if (!data.cursor || data.convos.length === 0 || data.cursor === cursor) break
        cursor = data.cursor
      }
      return [...ids]
    })
  }

  async members(convoId: string): Promise<string[]> {
    const { api, did } = this.chat()
    return this.wrap('members_failed', async () => {
      const { data } = await api.getConvo({ convoId })
      return data.convo.members.map((m) => m.did).filter((d) => d !== did)
    })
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
  private convoMembers = new Map<string, string[]>()
  private failSend = false
  private polls = 0
  /** Convos the bot is in: every convo seen in an event, until left. */
  private readonly convos = new Set<string>()
  /** Script: login throws. */
  failLogin = false
  /** Script: leaving these convos throws. */
  readonly failLeave = new Set<string>()

  async login(): Promise<void> {
    if (this.failLogin) throw new ChatError('login_failed')
  }
  queueEvents(events: ChatEvent[]): void {
    for (const e of events) {
      if (e.kind === 'message' && !this.convoMembers.has(e.convoId)) this.convoMembers.set(e.convoId, [e.senderDid])
      this.convos.add(e.convoId)
    }
    this.queue.push(...events)
  }
  async listConvoIds(): Promise<string[]> { return [...this.convos] }
  /** Script a convo's other members (by default, the first sender seen in it). */
  setMembers(convoId: string, dids: string[]): void { this.convoMembers.set(convoId, dids) }
  async members(convoId: string): Promise<string[]> { return [...(this.convoMembers.get(convoId) ?? [])] }
  setProfile(did: string, p: { createdAt: Date; postsCount: number }): void { this.profiles.set(did, p) }
  failNextSend(): void { this.failSend = true }

  /** Scripted cursor returned by seedCursor. */
  seedValue = 'seed'
  seeded = 0
  async seedCursor(): Promise<string> {
    this.seeded++
    this.queue = []
    return this.seedValue
  }
  /** Script `more` for the next pollLog (default false). */
  nextMore = false
  async pollLog(): Promise<{ events: ChatEvent[]; cursor: string; more: boolean }> {
    const events = this.queue
    this.queue = []
    if (events.length > 0) this.polls++
    const more = this.nextMore
    this.nextMore = false
    return { events, cursor: String(this.polls), more }
  }
  async accept(convoId: string): Promise<void> { this.accepted.push(convoId) }
  async send(convoId: string, text: string): Promise<void> {
    if (this.failSend) {
      this.failSend = false
      throw new ChatError('send_failed')
    }
    this.sent.push({ convoId, text })
  }
  async leave(convoId: string): Promise<void> {
    if (this.failLeave.has(convoId)) throw new ChatError('leave_failed')
    this.left.push(convoId)
    this.convos.delete(convoId)
  }
  async profile(did: string): Promise<{ createdAt: Date; postsCount: number }> {
    const p = this.profiles.get(did)
    if (!p) throw new ChatError('profile_unavailable')
    return p
  }
}
