import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_DERIVED } from '../src/analysis/sealed.js'
import { runExport, type Bundle } from '../src/analysis/export.js'
import { AGENT_ANSWER, HUMAN_ANSWER, INTAKE_HUMAN, PREFER_NOT } from '../src/guide/guide.js'
import { HttpError, type FetchJson } from '../src/http.js'
import { DerivedStore, type Derived } from '../src/store/derived.js'
import { Participants } from '../src/store/participants.js'
import type { CapturedFields, IntakeAnswers, Tier } from '../src/types.js'
import { tempDb, testKeyring } from './helpers.js'

const NOW = Date.UTC(2027, 1, 20, 13, 45, 12)
const CANARY = 'CANARY-otter-9902'

const coded = (over: Partial<Derived> = {}): Derived => ({
  coded: true,
  themes: ['theme one'],
  wonderYikes: 'wonder',
  consciousness: 'maybe',
  paraphrases: ['a paraphrase'],
  quoteCandidates: [
    { turnId: 1, quote: 'the first candidate quote, long enough' },
    { turnId: 2, quote: 'the second candidate quote, long enough' },
  ],
  anonymizedTranscript: 'P: hello\nI: hi',
  ...over,
})

const humanIntake = (over: IntakeAnswers = {}): IntakeAnswers => {
  const a: IntakeAnswers = { is_agent: HUMAN_ANSWER }
  for (const q of INTAKE_HUMAN) {
    if (q.id === 'is_agent') continue
    if (q.kind === 'text') a[q.id] = `free text ${CANARY}`
    else if (q.kind === 'scale') a[q.id] = q.min ?? 1
    else if (q.kind === 'multi') a[q.id] = [q.options![0]!]
    else a[q.id] = q.options![0]!
  }
  return { ...a, ...over }
}

function setup() {
  const db = tempDb()
  const keys = testKeyring()
  const participants = new Participants(db, keys)
  const derived = new DerivedStore(db, participants, keys)
  const dids: string[] = []
  const convos: string[] = []
  const pids: string[] = []
  let n = 0
  const add = (o: { tier: Tier; d?: Derived | null; agent?: boolean; intake?: IntakeAnswers; fields?: CapturedFields; credit?: boolean; did?: string }) => {
    const did = o.did ?? `did:plc:zz${n}abc`
    const convo = `convo-secret-${n++}`
    const p = participants.create(did, convo, 1)
    participants.setIntake(
      p.id,
      o.intake ?? (o.agent ? { is_agent: AGENT_ANSWER, model: `m ${CANARY}`, operator_handle: 'op.example.com', wonder_yikes_baseline: 3, simcluster_centrality: PREFER_NOT } : humanIntake()),
      !!o.agent,
    )
    participants.setFields(p.id, o.fields ?? { pDoom: 0.2, wrongAbout: 'doom', cardRatings: { c01: 3 } })
    participants.setSection(p.id, 'done')
    participants.setTier(p.id, o.tier, !!o.credit)
    if (o.d !== null) derived.put(p.id, o.d ?? (o.tier === 'numbers' ? EMPTY_DERIVED : coded()))
    dids.push(did)
    convos.push(convo)
    pids.push(p.id)
    return p.id
  }
  const fetched: string[] = []
  const fetchJson: FetchJson = async <T>(url: string) => {
    fetched.push(url)
    if (url.includes(encodeURIComponent('did:plc:credok'))) return { did: 'did:plc:credok', handle: 'friend.example.com' } as T
    throw new HttpError(400)
  }
  const dir = mkdtempSync(join(tmpdir(), 'weirwood-export-'))
  const out = join(dir, 'bundle.json')
  const exp = async (now = NOW) => {
    const stats = await runExport({ db, participants, derived, now: () => now, fetchJson }, out)
    const raw = readFileSync(out, 'utf8')
    return { stats, raw, bundle: JSON.parse(raw) as Bundle }
  }
  const meta = (k: string) => (db.prepare('SELECT value FROM meta WHERE key = ?').get(k) as { value: string } | undefined)?.value ?? null
  return { db, participants, derived, add, exp, out, dir, dids, convos, pids, fetched, meta }
}

let stdout: ReturnType<typeof vi.spyOn>
const logged = () => stdout.mock.calls.map((c: unknown[]) => String(c[0])).join('')
beforeEach(() => {
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})
afterEach(() => stdout.mockRestore())

describe('runExport: consent filtering', () => {
  it("a paraphrase participant's entry has no quotes or transcript keys, even with approvals in the row", async () => {
    const s = setup()
    s.add({ tier: 'paraphrase', d: coded({ approved: { quotes: [0, 1], transcript: true } }) })
    const [e] = (await s.exp()).bundle.participants
    expect(e).not.toHaveProperty('quotes')
    expect(e).not.toHaveProperty('transcript')
    expect(e).not.toHaveProperty('credit')
    expect(e!.paraphrases).toEqual(['a paraphrase'])
    expect(e!.themes).toEqual(['theme one'])
    expect(e!.wonderYikes).toBe('wonder')
    expect(e!.consciousness).toBe('maybe')
  })

  it('an unapproved quote is absent; only approved ones run', async () => {
    const s = setup()
    s.add({ tier: 'quotes', d: coded({ approved: { quotes: [1], transcript: false } }) })
    s.add({ tier: 'quotes', d: coded() }) // never approved
    const { bundle, raw } = await s.exp()
    const withQuotes = bundle.participants.filter((p) => 'quotes' in p)
    expect(withQuotes).toHaveLength(1)
    expect(withQuotes[0]!.quotes).toEqual(['the second candidate quote, long enough'])
    expect(raw).not.toContain('the first candidate quote')
    // A quotes-tier participant never ships a transcript, approved or not.
    expect(bundle.participants.some((p) => 'transcript' in p)).toBe(false)
  })

  it('transcripts (transcript and idgaf) ship only when approved; an empty approval leaves no quotes key', async () => {
    const s = setup()
    s.add({ tier: 'transcript', d: coded({ anonymizedTranscript: 'P: approved words', approved: { quotes: [], transcript: true } }) })
    s.add({ tier: 'idgaf', d: coded({ anonymizedTranscript: 'P: unapproved idgaf words' }) })
    s.add({ tier: 'idgaf', d: coded({ anonymizedTranscript: 'P: declined words', approved: { quotes: [0], transcript: false } }) })
    const { bundle, raw } = await s.exp()
    expect(bundle.participants.filter((p) => 'transcript' in p).map((p) => p.transcript)).toEqual(['P: approved words'])
    expect(raw).not.toContain('unapproved idgaf words')
    expect(raw).not.toContain('declined words')
    expect(bundle.participants.filter((p) => 'quotes' in p)).toHaveLength(1)
  })

  it('numbers participants carry intake bands and captured fields but nothing derived', async () => {
    const s = setup()
    s.add({ tier: 'numbers', fields: { pDoom: 0.5, stimulusWonderYikes: 6 } })
    const [e] = (await s.exp()).bundle.participants
    expect(e!.fields).toEqual({ pDoom: 0.5, stimulusWonderYikes: 6 })
    expect(e!.intake.age).toBe('18–29')
    expect(e!.isAgent).toBe(false)
    for (const k of ['themes', 'paraphrases', 'consciousness', 'wonderYikes', 'quotes', 'transcript']) expect(e).not.toHaveProperty(k)
  })

  it('a paraphrase+ participant without a coded row is exported with numbers only and counted', async () => {
    const s = setup()
    s.add({ tier: 'quotes', d: null })
    const { bundle, stats } = await s.exp()
    expect(bundle.participants[0]).not.toHaveProperty('paraphrases')
    expect(stats.uncoded).toBe(1)
  })

  it('leaves out free-text intake answers (they are raw words) and operator handles', async () => {
    const s = setup()
    s.add({ tier: 'numbers' })
    s.add({ tier: 'numbers', agent: true })
    const { bundle, raw } = await s.exp()
    expect(raw).not.toContain(CANARY)
    expect(raw).not.toContain('op.example.com')
    const agent = bundle.participants.find((p) => p.isAgent)!
    expect(agent.intake).toEqual({ wonder_yikes_baseline: 3, simcluster_centrality: PREFER_NOT })
    for (const p of bundle.participants) for (const k of ['explains', 'is_agent', 'operator_consent', 'model', 'harness']) expect(p.intake).not.toHaveProperty(k)
  })

  it('skips discarded, undecided and pending-discard participants', async () => {
    const s = setup()
    s.add({ tier: 'numbers' })
    const pending = s.add({ tier: 'quotes' })
    s.participants.markDiscardPending(pending)
    const p = s.participants.create('did:plc:undecided', 'c', 1)
    s.participants.setSection(p.id, 'awaiting_consent')
    const { bundle } = await s.exp()
    expect(bundle.participants).toHaveLength(1)
    expect(bundle.meta.n).toBe(1)
  })
})

describe('runExport: identity and re-identification', () => {
  it('contains no DID, pid or convo id; rids differ between exports', async () => {
    const s = setup()
    s.add({ tier: 'idgaf', credit: true, did: 'did:plc:credok', d: coded({ approved: { quotes: [0], transcript: true } }) })
    s.add({ tier: 'quotes' })
    s.add({ tier: 'numbers', agent: true })
    const a = await s.exp()
    const b = await s.exp()
    for (const raw of [a.raw, b.raw]) {
      expect(raw).not.toMatch(/did:/)
      for (const id of [...s.pids, ...s.pids.map((x) => x.slice(0, 8)), ...s.convos]) expect(raw).not.toContain(id)
    }
    const ra = a.bundle.participants.map((p) => p.rid)
    const rb = b.bundle.participants.map((p) => p.rid)
    expect(new Set(ra).size).toBe(3)
    for (const r of ra) expect(rb).not.toContain(r)
  })

  it('credits idgaf+credit by handle via the public API, and omits and counts a failed lookup', async () => {
    const s = setup()
    s.add({ tier: 'idgaf', credit: true, did: 'did:plc:credok' })
    s.add({ tier: 'idgaf', credit: true, did: 'did:plc:credfail' })
    s.add({ tier: 'idgaf', credit: false, did: 'did:plc:nocredit' })
    const { bundle, stats } = await s.exp()
    expect(bundle.participants.filter((p) => 'credit' in p).map((p) => p.credit)).toEqual(['friend.example.com'])
    expect(stats.creditFailed).toBe(1)
    expect(s.fetched).toHaveLength(2)
    expect(s.fetched[0]).toMatch(/^https:\/\/public\.api\.bsky\.app\/xrpc\/app\.bsky\.actor\.getProfile\?actor=did%3Aplc%3Acred/)
    expect(logged()).not.toMatch(/did:|friend\.example|credok|credfail/)
  })

  it('a crosstab cell with 3 people renders "<5"; 5 people render the count; empty cells too are "<5"', async () => {
    const s = setup()
    for (let i = 0; i < 3; i++) s.add({ tier: 'numbers', fields: { wrongAbout: 'doom', pDoom: 0.95 } })
    for (let i = 0; i < 5; i++) s.add({ tier: 'numbers', intake: humanIntake({ age: '30–39' }), fields: { wrongAbout: 'zoo', pDoom: 0.95 } })
    const { bundle } = await s.exp()
    const age = bundle.crosstabs.human.age!
    expect(age.wrongAbout!['18–29']!.doom).toBe('<5')
    expect(age.wrongAbout!['30–39']!.zoo).toBe(5)
    expect(age.wrongAbout!['40–49']!.foom).toBe('<5')
    expect(age.pDoom!['30–39']!['90–100%']).toBe(5)
    expect(bundle.crosstabs.human.region!.pDoom![INTAKE_HUMAN.find((q) => q.id === 'region')!.options![0]!]!['90–100%']).toBe(8)
    // Every cell is a count of at least 5, or "<5".
    const cells = JSON.stringify(bundle.crosstabs).match(/:(\d+|"<5")[,}]/g)!
    for (const c of cells) expect(c).toMatch(/"<5"|:([5-9]|\d{2,})[,}]/)
  })

  it('agents are tabulated apart from humans', async () => {
    const s = setup()
    for (let i = 0; i < 5; i++) s.add({ tier: 'numbers', agent: true, fields: { wrongAbout: 'foom' } })
    const { bundle } = await s.exp()
    expect(bundle.crosstabs.agent.wonder_yikes_baseline!.wrongAbout!['3']!.foom).toBe(5)
    expect(bundle.crosstabs.human.wonder_yikes_baseline!.wrongAbout!['3']!.foom).toBe('<5')
    expect(bundle.crosstabs.agent).not.toHaveProperty('age')
    expect(bundle.meta).toEqual({ exportedAt: '2027-02-20', n: 5, nAgents: 5 })
  })
})

describe('runExport: the file and the flags', () => {
  it('writes bundle.json with mode 0600, atomically, and records exported_at and clears reexport_needed', async () => {
    const s = setup()
    s.add({ tier: 'numbers' })
    s.db.prepare("INSERT INTO meta (key, value) VALUES ('reexport_needed', '1')").run()
    await s.exp()
    expect(statSync(s.out).mode & 0o777).toBe(0o600)
    expect(readdirSync(s.dir)).toEqual(['bundle.json'])
    expect(s.meta('exported_at')).toBe(String(NOW))
    expect(s.meta('reexport_needed')).toBeNull()
    expect(existsSync(s.out)).toBe(true)
  })

  it('timestamps are dates only, and the log carries counts only', async () => {
    const s = setup()
    s.add({ tier: 'transcript', d: coded({ approved: { quotes: [0], transcript: true } }) })
    const { raw } = await s.exp()
    expect(raw).not.toMatch(/\d{2}:\d{2}/)
    expect(raw).not.toContain(String(NOW))
    expect(logged()).not.toMatch(/candidate quote|hello|did:/)
    expect(logged()).toContain('"event":"export_written"')
  })
})
