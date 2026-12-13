import { describe, expect, it } from 'vitest'
import { BskyChat, ChatError, FakeChat, splitGraphemes } from '../src/chat.js'

const count = (s: string) => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].length
const BOT = 'did:plc:bot'

describe('splitGraphemes', () => {
  it('splits 2500 graphemes with emoji into <=1000 parts that rejoin exactly', () => {
    const family = '👨‍👩‍👧‍👦'
    const text = ('word '.repeat(10) + family + ' ').repeat(2500 / 52 + 1).slice(0, 4000)
    const full = [...text].length > 0 ? text : ''
    expect(count(full)).toBeGreaterThan(2400)
    const parts = splitGraphemes(full, 1000)
    expect(parts.length).toBeGreaterThan(2)
    for (const p of parts) expect(count(p)).toBeLessThanOrEqual(1000)
    expect(parts.join('')).toBe(full)
  })
  it('hard-splits an unbroken run without cutting emoji clusters', () => {
    const text = '👨‍👩‍👧‍👦'.repeat(2500)
    const parts = splitGraphemes(text, 1000)
    expect(parts.map(count)).toEqual([1000, 1000, 500])
    expect(parts.join('')).toBe(text)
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
    const { events, cursor } = await chat.pollLog('c1')
    expect(cursor).toBe('c2')
    expect(events).toEqual([
      { kind: 'message', convoId: 'c1', senderDid: 'did:plc:alice', messageId: 'm1', text: 'hello', sentAt: new Date('2026-12-01T00:00:00.000Z') },
      { kind: 'begin', convoId: 'c9' },
      { kind: 'begin', convoId: 'c7' },
    ])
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

describe('FakeChat', () => {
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
    expect(await f.pollLog()).toEqual({ events: [{ kind: 'begin', convoId: 'c' }], cursor: '1' })
    expect((await f.pollLog()).events).toEqual([])
    f.setProfile('did:x', { createdAt: new Date(0), postsCount: 3 })
    expect(await f.profile('did:x')).toEqual({ createdAt: new Date(0), postsCount: 3 })
    f.failNextSend()
    await expect(f.send('c', 'x')).rejects.toBeInstanceOf(ChatError)
    await f.send('c', 'y')
    expect(f.sent.map((s) => s.text)).toEqual(['hi', 'y'])
  })
})
