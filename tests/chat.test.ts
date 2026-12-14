import { describe, expect, it } from 'vitest'
import { BskyChat, ChatError, FakeChat, MAX_REQUEST_PAGES, splitGraphemes } from '../src/chat.js'

const count = (s: string) => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].length
const BOT = 'did:plc:bot'

describe('splitGraphemes', () => {
  it('splits 2500 graphemes with emoji into <=1000 parts that rejoin exactly', () => {
    const family = '👨‍👩‍👧‍👦'
    const full = ('word '.repeat(10) + family + ' ').repeat(49) // 52 graphemes x 49 = 2548
    expect(count(full)).toBe(2548)
    const parts = splitGraphemes(full, 1000)
    expect(parts.length).toBeGreaterThan(2)
    for (const p of parts) expect(count(p)).toBeLessThanOrEqual(1000)
    expect(parts.join('')).toBe(full)
  })
  it('hard-splits an unbroken run without cutting emoji clusters', () => {
    const text = '👨‍👩‍👧‍👦'.repeat(2500)
    const parts = splitGraphemes(text, 1000)
    // 25 UTF-8 bytes per cluster: the 10000-byte cap bites before 1000 graphemes
    expect(parts.map(count)).toEqual([400, 400, 400, 400, 400, 400, 100])
    for (const p of parts) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(10_000)
    expect(parts.join('')).toBe(text)
  })
  it('caps parts at 10000 UTF-8 bytes even when under the grapheme limit', () => {
    const text = '😀'.repeat(900) // 3600 bytes; fine
    expect(splitGraphemes(text)).toEqual([text])
    const big = '👨‍👩‍👧‍👦 '.repeat(500)
    const parts = splitGraphemes(big)
    for (const p of parts) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(10_000)
    expect(parts.join('')).toBe(big)
  })
  it('treats CRLF blank lines as paragraph boundaries', () => {
    const a = 'a'.repeat(600) + 'x'
    const b = 'b'.repeat(600) + 'y'
    expect(splitGraphemes(`${a}\r\n\r\n${b}`, 1000)).toEqual([`${a}\r\n\r\n`, b])
  })
  it('prefers paragraph then sentence boundaries', () => {
    const a = 'a'.repeat(600) + '.'
    const b = 'b'.repeat(600) + '.'
    expect(splitGraphemes(`${a}\n\n${b}`, 1000)).toEqual([`${a}\n\n`, b])
    expect(splitGraphemes(`${a} ${b}`, 1000)).toEqual([`${a} `, b])
  })
  it('returns short text unchanged', () => {
    expect(splitGraphemes('hi')).toEqual(['hi'])
  })
})

const jwt = (o: object) => `x.${Buffer.from(JSON.stringify(o)).toString('base64url')}.y`

function setup(handlers: Record<string, (req: { url: URL; body: any }) => unknown>) {
  const calls: { path: string; headers: Headers; body: any }[] = []
  const fakeFetch = (async (i: string | URL | Request, init?: RequestInit) => {
    const input = new Request(i, init)
    const url = new URL(input.url)
    const headers = new Headers(input.headers)
    const path = url.pathname.replace('/xrpc/', '')
    const raw = await input.text()
    let body: any
    try { body = raw ? JSON.parse(raw) : undefined } catch { body = undefined }
    calls.push({ path, headers, body })
    const h = path === 'com.atproto.server.createSession'
      ? () => ({
          accessJwt: jwt({ exp: 9999999999 }), refreshJwt: jwt({ exp: 9999999999 }),
          handle: 'bot.test', did: BOT, active: true,
        })
      : handlers[path]
    if (!h) return new Response(JSON.stringify({ error: 'Nope' }), { status: 500, headers: { 'content-type': 'application/json' } })
    const out = h({ url, body })
    if (out instanceof Response) return out
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const chat = new BskyChat({ service: 'https://pds.test', identifier: 'bot.test', password: 'pw', fetch: fakeFetch })
  return { chat, calls }
}

const msg = (id: string, did: string, text: string) => ({
  $type: 'chat.bsky.convo.defs#logCreateMessage', rev: 'r', convoId: 'c1',
  message: { $type: 'chat.bsky.convo.defs#messageView', id, rev: 'r', text, sender: { did }, sentAt: '2026-12-01T00:00:00.000Z' },
})

describe('BskyChat', () => {
  it('sends a link with a link facet at the right UTF-8 byte offsets, per split part (I8)', async () => {
    const { chat, calls } = setup({ 'chat.bsky.convo.sendMessage': () => ({ id: 'm', rev: 'r', text: '', sender: { did: BOT }, sentAt: '2026-12-01T00:00:00.000Z' }) })
    await chat.login()
    const url = 'https://w.test/consent/tok123'
    const first = 'é'.repeat(990) + '\n\n'
    const second = `Here — your link: ${url} ✨`
    await chat.send('c1', first + second)
    const sent = calls.filter((c) => c.path === 'chat.bsky.convo.sendMessage').map((c) => c.body.message)
    expect(sent).toHaveLength(2)
    expect(sent[0].facets).toBeUndefined()
    expect(sent[1].text).toBe(second)
    const start = Buffer.byteLength(second.slice(0, second.indexOf(url)), 'utf8')
    expect(sent[1].facets).toEqual([
      { index: { byteStart: start, byteEnd: start + Buffer.byteLength(url, 'utf8') }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: url }] },
    ])
  })


  it('sends chat calls through the chat proxy header', async () => {
    const { chat, calls } = setup({ 'chat.bsky.convo.getLog': () => ({ logs: [], cursor: 'k' }), 'chat.bsky.convo.listConvoRequests': () => ({ requests: [] }) })
    await chat.login()
    await chat.pollLog()
    const c = calls.find((x) => x.path === 'chat.bsky.convo.getLog')!
    expect(c.headers.get('atproto-proxy')).toBe('did:web:api.bsky.chat#bsky_chat')
    const s = calls.find((x) => x.path === 'com.atproto.server.createSession')!
    expect(s.headers.get('atproto-proxy')).toBeNull()
  })

  it('maps other members\' messages, ignores own, and surfaces requests as begin', async () => {
    const { chat, calls } = setup({
      'chat.bsky.convo.getLog': () => ({
        cursor: 'c2',
        logs: [
          msg('m1', 'did:plc:alice', 'hello'),
          msg('m2', BOT, 'my own reply'),
          { $type: 'chat.bsky.convo.defs#logBeginConvo', rev: 'r', convoId: 'c9' },
          { $type: 'chat.bsky.convo.defs#logReadMessage', rev: 'r', convoId: 'c1', message: { $type: 'chat.bsky.convo.defs#deletedMessageView', id: 'm3', rev: 'r', sender: { did: 'did:plc:alice' }, sentAt: '2026-12-01T00:00:00.000Z' } },
        ],
      }),
      'chat.bsky.convo.listConvoRequests': () => ({ requests: [{ $type: 'chat.bsky.convo.defs#convoView', id: 'c7', rev: 'r', members: [], muted: false, unreadCount: 1 }] }),
    })
    await chat.login()
    const { events, cursor, more } = await chat.pollLog('c1')
    expect(cursor).toBe('c2')
    expect(events).toEqual([
      { kind: 'message', convoId: 'c1', senderDid: 'did:plc:alice', messageId: 'm1', text: 'hello', sentAt: new Date('2026-12-01T00:00:00.000Z') },
      { kind: 'begin', convoId: 'c9' },
      { kind: 'begin', convoId: 'c7' },
    ])
    expect(more).toBe(true)
  })

  it('seedCursor pages getLog to the end, discarding events; pollLog reports more', async () => {
    const asked: (string | null)[] = []
    const pages: Record<string, { cursor: string; logs: unknown[] }> = {
      '': { cursor: 'p1', logs: [msg('m1', 'did:plc:alice', 'old')] },
      p1: { cursor: 'p2', logs: [msg('m2', 'did:plc:alice', 'older')] },
      p2: { cursor: 'p2', logs: [] },
    }
    const { chat } = setup({
      'chat.bsky.convo.getLog': ({ url }) => {
        const c = url.searchParams.get('cursor')
        asked.push(c)
        return pages[c ?? '']
      },
      'chat.bsky.convo.listConvoRequests': () => ({ requests: [] }),
    })
    await chat.login()
    expect(await chat.seedCursor()).toBe('p2')
    expect(asked).toEqual([null, 'p1', 'p2'])
    const r = await chat.pollLog('p2')
    expect(r).toEqual({ events: [], cursor: 'p2', more: false })
    expect((await chat.pollLog('')).more).toBe(true)
  })

  it('paginates listConvoRequests (two pages), deduping and capping pages', async () => {
    const view = (id: string) => ({ $type: 'chat.bsky.convo.defs#convoView', id, rev: 'r', members: [], muted: false, unreadCount: 1 })
    const asked: (string | null)[] = []
    const { chat } = setup({
      'chat.bsky.convo.getLog': () => ({ logs: [], cursor: 'k' }),
      'chat.bsky.convo.listConvoRequests': ({ url }) => {
        const c = url.searchParams.get('cursor')
        asked.push(c)
        return c === null ? { cursor: 'n1', requests: [view('a'), view('b')] } : { cursor: 'n1', requests: [view('b'), view('c')] }
      },
    })
    await chat.login()
    const { events } = await chat.pollLog('k')
    expect(events).toEqual([{ kind: 'begin', convoId: 'a' }, { kind: 'begin', convoId: 'b' }, { kind: 'begin', convoId: 'c' }])
    expect(asked).toEqual([null, 'n1'])

    // endless pagination stops at MAX_REQUEST_PAGES
    asked.length = 0
    let n = 0
    const { chat: c2 } = setup({
      'chat.bsky.convo.getLog': () => ({ logs: [], cursor: 'k' }),
      'chat.bsky.convo.listConvoRequests': ({ url }) => { asked.push(url.searchParams.get('cursor')); return { cursor: `n${++n}`, requests: [view(`r${n}`)] } },
    })
    await c2.login()
    await c2.pollLog('k')
    expect(asked.length).toBe(MAX_REQUEST_PAGES)
  })

  it('listConvoIds pages listConvos, dedupes, and fails content-free', async () => {
    const view = (id: string) => ({ $type: 'chat.bsky.convo.defs#convoView', id, rev: 'r', members: [], muted: false, unreadCount: 0 })
    const asked: (string | null)[] = []
    const { chat } = setup({
      'chat.bsky.convo.listConvos': ({ url }) => {
        const c = url.searchParams.get('cursor')
        asked.push(c)
        if (c === null) return { cursor: 'p1', convos: [view('a'), view('b')] }
        if (c === 'p1') return { cursor: 'p2', convos: [view('b'), view('c')] }
        return { convos: [] }
      },
    })
    await chat.login()
    expect(await chat.listConvoIds()).toEqual(['a', 'b', 'c'])
    expect(asked).toEqual([null, 'p1', 'p2'])
    const { chat: broken } = setup({})
    await broken.login()
    const err = await broken.listConvoIds().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ChatError)
    expect((err as ChatError).code).toBe('list_failed')
  })

  it('splits long sends in order and calls accept/leave', async () => {
    const sent: { convoId: string; text: string }[] = []
    const { chat, calls } = setup({
      'chat.bsky.convo.sendMessage': ({ body: b }) => {
        sent.push({ convoId: b.convoId, text: b.message.text })
        return { id: 'x', rev: 'r', text: b.message.text, sender: { did: BOT }, sentAt: '2026-12-01T00:00:00.000Z' }
      },
      'chat.bsky.convo.acceptConvo': () => ({}),
      'chat.bsky.convo.leaveConvo': () => ({ convoId: 'c1', rev: 'r' }),
    })
    await chat.login()
    await chat.send('c1', 'a'.repeat(900) + '\n\n' + 'b'.repeat(900))
    expect(sent.map((s) => s.text[0])).toEqual(['a', 'b'])
    expect(sent.every((s) => s.convoId === 'c1')).toBe(true)
    await chat.accept('c1')
    await chat.leave('c1')
    expect(calls.map((c) => c.path)).toEqual(expect.arrayContaining(['chat.bsky.convo.acceptConvo', 'chat.bsky.convo.leaveConvo']))
  })

  it('profile returns createdAt and postsCount, falling back to indexedAt', async () => {
    let p: object = { did: 'did:plc:alice', handle: 'alice.test', createdAt: '2026-01-02T00:00:00.000Z', postsCount: 12 }
    const { chat, calls } = setup({ 'app.bsky.actor.getProfile': () => p })
    await chat.login()
    expect(await chat.profile('did:plc:alice')).toEqual({ createdAt: new Date('2026-01-02T00:00:00.000Z'), postsCount: 12 })
    expect(calls.find((c) => c.path === 'app.bsky.actor.getProfile')!.headers.get('atproto-proxy')).toBeNull()
    p = { did: 'did:plc:alice', handle: 'alice.test', indexedAt: '2026-02-03T00:00:00.000Z' }
    expect(await chat.profile('did:plc:alice')).toEqual({ createdAt: new Date('2026-02-03T00:00:00.000Z'), postsCount: 0 })
  })

  it('wraps failures in content-free errors', async () => {
    const { chat } = setup({
      'chat.bsky.convo.sendMessage': () => new Response(JSON.stringify({ error: 'X', message: 'SECRET did:plc:alice @alice.test' }), { status: 400, headers: { 'content-type': 'application/json' } }),
    })
    await chat.login()
    const err = await chat.send('convo-SECRET', 'text-SECRET').catch((e) => e)
    expect(err).toBeInstanceOf(ChatError)
    expect(err.status).toBe(400)
    const dump = err.message + JSON.stringify(err) + String(err.stack ?? '').split('\n')[0]
    expect(dump).not.toMatch(/SECRET|alice/)
    expect(err.cause).toBeUndefined()
  })
})

describe('BskyChat.members', () => {
  it('returns the other members of a convo, excluding the bot', async () => {
    const { chat, calls } = setup({
      'chat.bsky.convo.getConvo': () => ({
        convo: { id: 'c1', rev: 'r', muted: false, unreadCount: 0, members: [{ did: BOT, handle: 'bot.test' }, { did: 'did:plc:alice', handle: 'a.test' }, { did: 'did:plc:bob', handle: 'b.test' }] },
      }),
    })
    await chat.login()
    expect(await chat.members('c1')).toEqual(['did:plc:alice', 'did:plc:bob'])
    expect(calls.find((x) => x.path === 'chat.bsky.convo.getConvo')!.headers.get('atproto-proxy')).toBe('did:web:api.bsky.chat#bsky_chat')
  })
})

describe('FakeChat', () => {
  it('derives members from queued messages unless set', async () => {
    const f = new FakeChat()
    f.queueEvents([{ kind: 'message', convoId: 'c', senderDid: 'did:a', messageId: 'm', text: 't', sentAt: new Date(0) }])
    expect(await f.members('c')).toEqual(['did:a'])
    f.setMembers('c', ['did:a', 'did:b'])
    expect(await f.members('c')).toEqual(['did:a', 'did:b'])
    expect(await f.members('none')).toEqual([])
  })

  it('records sends, accepts, leaves; scripts events, profiles and send failure', async () => {
    const f = new FakeChat()
    await f.login()
    await f.send('c', 'hi')
    await f.accept('c')
    await f.leave('c')
    expect(f.sent).toEqual([{ convoId: 'c', text: 'hi' }])
    expect(f.accepted).toEqual(['c'])
    expect(f.left).toEqual(['c'])
    f.queueEvents([{ kind: 'begin', convoId: 'c' }])
    expect(await f.pollLog()).toEqual({ events: [{ kind: 'begin', convoId: 'c' }], cursor: '1', more: false })
    f.queueEvents([{ kind: 'begin', convoId: 'old' }])
    f.seedValue = 'S'
    expect(await f.seedCursor()).toBe('S')
    expect((await f.pollLog()).events).toEqual([])
    expect((await f.pollLog()).events).toEqual([])
    f.setProfile('did:x', { createdAt: new Date(0), postsCount: 3 })
    expect(await f.profile('did:x')).toEqual({ createdAt: new Date(0), postsCount: 3 })
    f.failNextSend()
    await expect(f.send('c', 'x')).rejects.toBeInstanceOf(ChatError)
    await f.send('c', 'y')
    expect(f.sent.map((s) => s.text)).toEqual(['hi', 'y'])
  })

  it('lists convos seen until left, and scripts login and leave failures', async () => {
    const f = new FakeChat()
    f.queueEvents([{ kind: 'begin', convoId: 'a' }, { kind: 'message', convoId: 'b', senderDid: 'did:b', messageId: 'm', text: 't', sentAt: new Date(0) }])
    expect(await f.listConvoIds()).toEqual(['a', 'b'])
    await f.leave('a')
    expect(await f.listConvoIds()).toEqual(['b'])
    f.failLeave.add('b')
    await expect(f.leave('b')).rejects.toBeInstanceOf(ChatError)
    f.failLogin = true
    await expect(f.login()).rejects.toBeInstanceOf(ChatError)
  })
})
