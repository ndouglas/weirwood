import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyApproval, approvalSentKey, cutPhrases, startApprovalRound, unmatchedCuts } from '../src/analysis/approval.js'
import { Budget } from '../src/budget.js'
import { FakeChat } from '../src/chat.js'
import { Engine } from '../src/engine.js'
import { COPY } from '../src/guide/copy.js'
import { Loop } from '../src/loop.js'
import { Metrics } from '../src/metrics.js'
import { FakeModel } from '../src/model.js'
import { DerivedStore, type Derived } from '../src/store/derived.js'
import { Outbox } from '../src/store/outbox.js'
import { Participants } from '../src/store/participants.js'
import { Transcript } from '../src/store/transcript.js'
import { makeLinkFor, Tokens } from '../src/tokens.js'
import type { Tier } from '../src/types.js'
import { buildApp } from '../src/web/server.js'
import { tempDb, testKeyring, testReading } from './helpers.js'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2027, 1, 1, 15)
const DELETE_BY = new Date(Date.UTC(2027, 5, 30))

const coded = (over: Partial<Derived> = {}): Derived => ({
  coded: true,
  themes: ['work and <b>meaning</b>', 'about Acme Corp layoffs'],
  wonderYikes: 'mixed',
  consciousness: 'unsure',
  paraphrases: ['they think it matters'],
  quoteCandidates: [
    { turnId: 3, quote: 'I think <script>alert(1)</script> is wonderful' },
    { turnId: 5, quote: 'My boss at ACME corp would hate this take' },
    { turnId: 7, quote: 'honestly the vibes are the whole argument' },
  ],
  anonymizedTranscript: 'P: I work at Acme Corp and I love it\nI: tell me more\nP: the vibes',
  ...over,
})

function setup(opts: { publishedAt?: Date | null } = {}) {
  const db = tempDb()
  const keys = testKeyring()
  const participants = new Participants(db, keys)
  const derived = new DerivedStore(db, participants, keys)
  const transcript = new Transcript(db, participants, keys)
  const tokens = new Tokens(db)
  const budget = new Budget(db, { timezone: 'America/New_York' })
  const metrics = new Metrics(db, budget)
  const publishedAt = opts.publishedAt ?? null
  const chat = new FakeChat()
  const model = new FakeModel(() => ({ reply: 'r', sidecar: { sectionDone: false, captured: {} }, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } }))
  const engine = new Engine({ db, participants, transcript, budget, model, keys, publishedAt })
  const links: { pid: string; kind: string }[] = []
  const loop = new Loop({
    db, chat, engine, participants, budget, keys,
    window: { opens: new Date(NOW - 20 * DAY), closes: new Date(NOW - 10 * DAY), graceEnds: new Date(NOW - 5 * DAY) },
    copy: { aboutUrl: 'https://w.test/about', deleteBy: 'June 30, 2027' },
    linkFor: (pid, kind) => {
      links.push({ pid, kind })
      return `https://w.test/${kind}/tok${links.length}`
    },
  })
  const notified: { pid: string; text: string }[] = []
  const app = buildApp({
    db, participants, tokens, metrics, derived,
    kick: async () => {},
    notify: (pid, text) => void notified.push({ pid, text }),
    discard: async (pid) => void participants.discard(pid),
    deleteBy: DELETE_BY,
    publishedAt,
    clock: () => NOW,
  })
  let n = 0
  const add = (tier: Tier, d: Derived | null = coded()) => {
    const p = participants.create(`did:plc:ap${n}`, `convo-${n++}`, 1)
    participants.setSection(p.id, 'done')
    participants.setTier(p.id, tier, false)
    if (d) derived.put(p.id, d)
    return p.id
  }
  const post = (path: string, form: Record<string, string | string[]>) => {
    const body = new URLSearchParams()
    for (const [k, v] of Object.entries(form)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x)
    return app.request(path, { method: 'POST', body })
  }
  const meta = (k: string) => (db.prepare('SELECT value FROM meta WHERE key = ?').get(k) as { value: string } | undefined)?.value ?? null
  const setMeta = (k: string, v: string) => db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(k, v)
  const outbox = new Outbox(db, participants, keys)
  const round = () => startApprovalRound({ db, participants, derived, loop, now: () => NOW, publishedAt })
  return { db, participants, derived, tokens, engine, loop, links, notified, app, add, post, meta, setMeta, outbox, round }
}

let stdout: ReturnType<typeof vi.spyOn>
const logged = () => stdout.mock.calls.map((c: unknown[]) => String(c[0])).join('')
beforeEach(() => {
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})
afterEach(() => stdout.mockRestore())

describe('cutPhrases and applyApproval', () => {
  it('takes non-empty lines of at least 3 graphemes', () => {
    expect(cutPhrases('  Acme Corp \n\nab\n👍🏽👍🏽\n👍🏽👍🏽👍🏽\nAcme Corp')).toEqual(['Acme Corp', '👍🏽👍🏽👍🏽'])
  })

  it('strikes a cut phrase from the transcript (any case) and drops any quote containing it', () => {
    const d = applyApproval(coded(), 'transcript', { quotes: [0, 1, 2], transcript: true, cut: ['acme corp'] })
    expect(d.anonymizedTranscript).toBe('P: I work at [struck] and I love it\nI: tell me more\nP: the vibes')
    expect(d.approved).toEqual({ quotes: [0, 2], transcript: true })
    expect(d.themes).toEqual(['work and <b>meaning</b>'])
  })

  it('matches across curly/straight apostrophes, dashes, case and whitespace runs', () => {
    const d = applyApproval(coded({ anonymizedTranscript: 'P: I don\u2019t  trust the \u201Cbig\u201D lab \u2014 really' }), 'transcript', {
      quotes: [], transcript: true, cut: ["DON'T trust", '"big" lab - really'],
    })
    expect(d.anonymizedTranscript).toBe('P: I [struck] the [struck]')
  })

  it('matches whole words only: Ann does not hit Anna', () => {
    const d = applyApproval(coded({ anonymizedTranscript: 'P: Anna met Ann and Ann\u2019s dog' }), 'transcript', { quotes: [], transcript: true, cut: ['Ann'] })
    expect(d.anonymizedTranscript).toBe('P: Anna met [struck] and [struck]\u2019s dog')
    expect(unmatchedCuts({ quotes: [], transcript: 'P: Anna only', summary: null, about: [] }, ['Ann'])).toEqual(['Ann'])
  })

  it('never approves a transcript below the transcript tier, or quote indexes out of range', () => {
    const d = applyApproval(coded(), 'quotes', { quotes: [2, 9], transcript: true, cut: [] })
    expect(d.approved).toEqual({ quotes: [2], transcript: false })
  })
})

describe('/approve/:t', () => {
  it('GET shows their own quotes and transcript, escaped, every box unchecked, and does not consume the token', async () => {
    const s = setup()
    const pid = s.add('transcript')
    const t = s.tokens.issue(pid, 'approve', NOW)
    const r = await s.app.request(`/approve/${t}`)
    expect(r.status).toBe(200)
    const html = await r.text()
    expect(html).toContain('I think &lt;script&gt;alert(1)&lt;/script&gt; is wonderful')
    expect(html).not.toContain('<script')
    expect(html).toContain('I work at Acme Corp and I love it')
    expect(html).not.toMatch(/<input[^>]*\bchecked\b/)
    expect(html.match(/type="checkbox"/g)).toHaveLength(4)
    expect(html).toContain('name="cut"')
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(s.tokens.peek(t, 'approve', NOW)).toBe(pid)
  })

  it('a quotes-tier page offers no transcript', async () => {
    const s = setup()
    const pid = s.add('quotes')
    const html = await (await s.app.request(`/approve/${s.tokens.issue(pid, 'approve', NOW)}`)).text()
    expect(html).not.toContain('Acme Corp and I love it')
    expect(html.match(/type="checkbox"/g)).toHaveLength(3)
  })

  it('POST stores the approvals inside the sealed row, applies cuts, and works once', async () => {
    const s = setup()
    const pid = s.add('idgaf')
    s.setMeta(approvalSentKey(pid), '1')
    const t = s.tokens.issue(pid, 'approve', NOW)
    const r = await s.post(`/approve/${t}`, { q: ['1', '2'], transcript: '1', cut: 'Acme Corp\nx' })
    expect(r.status).toBe(200)
    const d = s.derived.get(pid)!
    expect(d.approved).toEqual({ quotes: [2], transcript: true })
    expect(d.anonymizedTranscript).toContain('I work at [struck] and I love it')
    expect(s.meta(approvalSentKey(pid))).toBeNull()
    const again = await s.post(`/approve/${t}`, { q: ['0'] })
    expect(again.status).toBe(410)
    expect(s.derived.get(pid)!.approved).toEqual({ quotes: [2], transcript: true })
    expect(logged()).not.toMatch(/Acme|vibes|did:/)
  })

  it('a cut that matches nothing shown re-renders the page (422), keeps the token and stores nothing', async () => {
    const s = setup()
    const pid = s.add('transcript')
    s.setMeta(approvalSentKey(pid), '1')
    const t = s.tokens.issue(pid, 'approve', NOW)
    const r = await s.post(`/approve/${t}`, { q: '2', transcript: '1', cut: 'Acme Corp\n<Zanzibar>' })
    expect(r.status).toBe(422)
    const html = await r.text()
    expect(html).toContain('<li>&lt;Zanzibar&gt;</li>')
    expect(html).not.toContain('<li>Acme Corp</li>')
    expect(html).toContain('>Acme Corp\n&lt;Zanzibar&gt;</textarea>') // refilled with what they sent
    expect(html).toMatch(/value="2" checked/)
    expect(html).toMatch(/name="transcript" value="1" checked/)
    expect(s.derived.get(pid)).toEqual(coded())
    expect(s.tokens.peek(t, 'approve', NOW)).toBe(pid)
    expect(s.meta(approvalSentKey(pid))).toBe('1')
    // Fixing the cut goes through.
    expect((await s.post(`/approve/${t}`, { q: '2', cut: 'Acme Corp' })).status).toBe(200)
  })

  it('a quotes-tier cut is checked against the quotes only (the transcript was not shown)', async () => {
    const s = setup()
    const pid = s.add('quotes')
    const t = s.tokens.issue(pid, 'approve', NOW)
    expect((await s.post(`/approve/${t}`, { cut: 'I love it' })).status).toBe(422) // only in the transcript
    expect((await s.post(`/approve/${t}`, { cut: 'the vibes' })).status).toBe(200)
  })

  it('shows the note to them and everything else the report may say, escaped; no check without a note', async () => {
    const s = setup()
    const pid = s.add('quotes', coded({ reading: testReading({ forParticipant: 'You <i>love</i> proofs.', ownEdgyTake: 'evals are theatre' }) }))
    const html = await (await s.app.request(`/approve/${s.tokens.issue(pid, 'approve', NOW)}`)).text()
    expect(html).toContain('You &lt;i&gt;love&lt;/i&gt; proofs.')
    expect(html.match(/type="radio" name="check"/g)).toHaveLength(3)
    expect(html).toContain('they think it matters') // a paraphrase
    expect(html).toContain('evals are theatre') // a reading line
    expect(html).toContain('doom meaning')
    expect(html).toContain('\u201cModel welfare is mostly marketing.\u201d') // card c02 by its text
    expect(html).not.toMatch(/<input[^>]*\bchecked\b/)
    const old = s.add('quotes') // coded before the reading existed: no note, so no question
    const plain = await (await s.app.request(`/approve/${s.tokens.issue(old, 'approve', NOW)}`)).text()
    expect(plain).not.toContain('name="check"')
    expect((await s.post(`/approve/${s.tokens.issue(old, 'approve', NOW)}`, { check: 'yes' })).status).toBe(400)
  })

  it('a cut in the reading empties that field; a cut matching only the reading is accepted', async () => {
    const s = setup()
    const pid = s.add('quotes', coded({ reading: testReading({ ownEdgyTake: 'thinks the Zanzibar lab cheats', cardReasons: [{ cardId: 'c02', reason: 'Zanzibar again' }, { cardId: 'c03', reason: 'unsure' }] }) }))
    const r = await s.post(`/approve/${s.tokens.issue(pid, 'approve', NOW)}`, { cut: 'Zanzibar', check: 'mostly' })
    expect(r.status).toBe(200)
    const d = s.derived.get(pid)!
    expect(d.reading!.ownEdgyTake).toBe('')
    expect(d.reading!.cardReasons).toEqual([{ cardId: 'c03', reason: 'unsure' }])
    expect(d.reading!.doom).toEqual(testReading().doom)
    expect(d.approved).toEqual({ quotes: [], transcript: false, check: 'mostly' })
  })

  it('"not really" withholds paraphrases, consciousness and reading, and keeps quotes and transcript', async () => {
    const s = setup()
    const pid = s.add('idgaf', coded({ reading: testReading() }))
    expect((await s.post(`/approve/${s.tokens.issue(pid, 'approve', NOW)}`, { q: '2', transcript: '1', check: 'no' })).status).toBe(200)
    const d = s.derived.get(pid)!
    expect(d.paraphrases).toEqual([])
    expect(d.consciousness).toBe('')
    expect(d.reading).toBeUndefined()
    expect(d.approved).toEqual({ quotes: [2], transcript: true, check: 'no' })
    expect(d.anonymizedTranscript).toBe(coded().anonymizedTranscript)
  })

  it('rejects an unknown check value and stores nothing', async () => {
    const s = setup()
    const pid = s.add('quotes', coded({ reading: testReading() }))
    const t = s.tokens.issue(pid, 'approve', NOW)
    expect((await s.post(`/approve/${t}`, { check: 'definitely' })).status).toBe(400)
    expect(s.derived.get(pid)!.approved).toBeUndefined()
    expect(s.tokens.peek(t, 'approve', NOW)).toBe(pid)
  })

  it('a fresh approve link revokes the older one', () => {
    const s = setup()
    const pid = s.add('quotes')
    const linkFor = makeLinkFor(s.tokens, 'https://w.test', () => NOW)
    const first = linkFor(pid, 'approve').split('/').pop()!
    const second = linkFor(pid, 'approve').split('/').pop()!
    expect(s.tokens.peek(first, 'approve', NOW)).toBeNull()
    expect(s.tokens.peek(second, 'approve', NOW)).toBe(pid)
  })

  it('nothing ticked records an empty approval', async () => {
    const s = setup()
    const pid = s.add('transcript')
    await s.post(`/approve/${s.tokens.issue(pid, 'approve', NOW)}`, {})
    expect(s.derived.get(pid)!.approved).toEqual({ quotes: [], transcript: false })
  })

  it('an invalid form stores nothing and keeps the token', async () => {
    const s = setup()
    const pid = s.add('quotes')
    const t = s.tokens.issue(pid, 'approve', NOW)
    for (const form of [{ q: '7' }, { q: ['1', '1'] }, { transcript: '1' }, { evil: 'x' }, { q: '-1' }] as Record<string, string | string[]>[]) {
      expect((await s.post(`/approve/${t}`, form)).status).toBe(400)
    }
    expect(s.derived.get(pid)!.approved).toBeUndefined()
    expect(s.tokens.peek(t, 'approve', NOW)).toBe(pid)
  })

  it('(Review Focus 4) approving after publication is refused and records nothing', async () => {
    const s = setup({ publishedAt: new Date(NOW - DAY) })
    const pid = s.add('quotes')
    const t = s.tokens.issue(pid, 'approve', NOW)
    expect((await s.app.request(`/approve/${t}`)).status).toBe(410)
    expect((await s.post(`/approve/${t}`, { q: '0' })).status).toBe(410)
    expect(s.derived.get(pid)!.approved).toBeUndefined()
  })

  it('expired for a paraphrase participant, an uncoded or missing row, or one already approved', async () => {
    const s = setup()
    const ids = [s.add('paraphrase'), s.add('quotes', null), s.add('quotes', { ...coded(), coded: false }), s.add('quotes', coded({ approved: { quotes: [], transcript: false } }))]
    for (const pid of ids) expect((await s.app.request(`/approve/${s.tokens.issue(pid, 'approve', NOW)}`)).status).toBe(410)
    expect((await s.app.request('/approve/garbage')).status).toBe(410)
  })
})

describe('startApprovalRound', () => {
  it('DMs the request and a resolved approve link to eligible participants only, once', async () => {
    const s = setup()
    const quotes = s.add('quotes')
    const transcriptOnly = s.add('transcript', coded({ quoteCandidates: [] }))
    s.add('quotes', coded({ quoteCandidates: [] })) // nothing to approve
    s.add('paraphrase')
    s.add('numbers', { ...coded(), coded: false })
    s.add('idgaf', coded({ approved: { quotes: [0], transcript: true } })) // already approved
    s.add('quotes', null) // not analysed yet
    expect(s.round()).toEqual({ sent: 2 })
    expect(s.round()).toEqual({ sent: 0 })
    expect(s.links.map((l) => l.kind)).toEqual(['approve', 'approve'])
    for (const pid of [quotes, transcriptOnly]) {
      const items = s.outbox.unsent(pid).map((r) => r.item)
      expect(items).toEqual([{ text: COPY.approvalRequest }, { text: expect.stringMatching(/^https:\/\/w\.test\/approve\/tok\d$/) }])
      expect(s.meta(approvalSentKey(pid))).toBe('1')
    }
    expect(logged()).toContain('"sent":2')
  })

  it('sends nothing after publication', () => {
    const s = setup({ publishedAt: new Date(NOW - DAY) })
    s.add('quotes')
    expect(s.round()).toEqual({ sent: 0 })
  })

  it('discard cleans up the sent marker', () => {
    const s = setup()
    const pid = s.add('quotes')
    s.round()
    s.participants.discard(pid)
    expect(s.meta(approvalSentKey(pid))).toBeNull()
  })

  it('"link" in done re-sends an approve link while approval is pending, and the help otherwise', async () => {
    const s = setup()
    const pid = s.add('quotes')
    expect((await s.engine.handle(pid, 'link', NOW)).outbound).toEqual([{ text: COPY.doneHelp }])
    s.round()
    expect((await s.engine.handle(pid, 'link', NOW)).outbound).toEqual([{ link: 'approve' }])
  })
})

describe('(Review Focus 4) change after export and after publication', () => {
  it('a tier change after export sets reexport_needed, clears the derived row and the approval state, and revokes approve links', async () => {
    const s = setup()
    const pid = s.add('quotes', coded({ approved: { quotes: [0], transcript: false } }))
    s.setMeta('exported_at', String(NOW - DAY))
    s.setMeta(approvalSentKey(pid), '1')
    s.setMeta(`loop:analysis_attempts:${pid}`, '3')
    const approveTok = s.tokens.issue(pid, 'approve', NOW)
    expect((await s.engine.handle(pid, 'change', NOW)).outbound).toEqual([{ link: 'consent' }])
    const r = await s.post(`/consent/${s.tokens.issue(pid, 'consent', NOW)}`, { tier: 'transcript' })
    expect(r.status).toBe(200)
    expect(s.meta('reexport_needed')).toBe('1')
    expect(s.derived.has(pid)).toBe(false)
    expect(s.meta(approvalSentKey(pid))).toBeNull()
    expect(s.meta(`loop:analysis_attempts:${pid}`)).toBeNull()
    expect(s.tokens.peek(approveTok, 'approve', NOW)).toBeNull()
  })

  it('only the first 3 tier changes reset the analysis attempt counter', async () => {
    const s = setup()
    const pid = s.add('quotes')
    const tiers: Tier[] = ['paraphrase', 'quotes', 'paraphrase', 'quotes']
    const reset: boolean[] = []
    for (const tier of tiers) {
      s.setMeta(`loop:analysis_attempts:${pid}`, '3')
      await s.post(`/consent/${s.tokens.issue(pid, 'consent', NOW)}`, { tier })
      reset.push(s.meta(`loop:analysis_attempts:${pid}`) === null)
    }
    expect(reset).toEqual([true, true, true, false])
    expect(s.meta(`loop:tier_changes:${pid}`)).toBe('4')
    expect(s.derived.has(pid)).toBe(false) // the row is still cleared every time
    s.participants.discard(pid)
    expect(s.meta(`loop:tier_changes:${pid}`)).toBeNull()
  })

  it('re-confirming the same tier keeps the derived row, but still flags a re-export', async () => {
    const s = setup()
    const pid = s.add('quotes')
    s.setMeta('exported_at', String(NOW - DAY))
    await s.post(`/consent/${s.tokens.issue(pid, 'consent', NOW)}`, { tier: 'quotes' })
    expect(s.derived.has(pid)).toBe(true)
    expect(s.meta('reexport_needed')).toBe('1')
  })

  it('a change before any export sets no flag (but still clears the derived row)', async () => {
    const s = setup()
    const pid = s.add('quotes')
    await s.post(`/consent/${s.tokens.issue(pid, 'consent', NOW)}`, { tier: 'paraphrase' })
    expect(s.meta('reexport_needed')).toBeNull()
    expect(s.derived.has(pid)).toBe(false)
  })

  it('an approval after export flags a re-export', async () => {
    const s = setup()
    const pid = s.add('quotes')
    s.setMeta('exported_at', String(NOW - DAY))
    await s.post(`/approve/${s.tokens.issue(pid, 'approve', NOW)}`, { q: '0' })
    expect(s.meta('reexport_needed')).toBe('1')
  })

  it('discarding an exported participant after export flags a re-export', () => {
    const s = setup()
    const pid = s.add('numbers')
    s.setMeta('exported_at', String(NOW - DAY))
    s.participants.discard(pid)
    expect(s.meta('reexport_needed')).toBe('1')
  })

  it('after publication, change gets the after-publish copy and a consent POST changes nothing', async () => {
    const s = setup({ publishedAt: new Date(NOW - DAY) })
    const pid = s.add('quotes')
    s.setMeta('exported_at', String(NOW - 2 * DAY))
    expect((await s.engine.handle(pid, 'change', NOW)).outbound).toEqual([{ text: COPY.changeAfterPublish }])
    const r = await s.post(`/consent/${s.tokens.issue(pid, 'consent', NOW)}`, { tier: 'numbers' })
    expect(r.status).toBe(410)
    expect(s.participants.get(pid).tier).toBe('quotes')
    expect(s.meta('reexport_needed')).toBeNull()
    expect(s.derived.has(pid)).toBe(true)
  })
})
