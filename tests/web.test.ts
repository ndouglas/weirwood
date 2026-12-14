import { describe, expect, it, vi } from 'vitest'
import { Budget } from '../src/budget.js'
import { COPY, TIER_SUMMARY } from '../src/guide/copy.js'
import { AGENT_ANSWER, HUMAN_ANSWER, INTAKE_AGENT, INTAKE_HUMAN, PREFER_NOT } from '../src/guide/guide.js'
import { Metrics } from '../src/metrics.js'
import { DerivedStore } from '../src/store/derived.js'
import { Participants } from '../src/store/participants.js'
import { Tokens } from '../src/tokens.js'
import { buildApp, buildMetricsApp } from '../src/web/server.js'
import { formatDate } from '../src/web/pages.js'
import { tempDb, testKeyring } from './helpers.js'

const NOW = Date.UTC(2027, 0, 4, 15)
const DELETE_BY = new Date(Date.UTC(2027, 5, 30))

function setup(opts: { publishedAt?: Date | null } = {}) {
  const db = tempDb()
  const participants = new Participants(db, testKeyring())
  const derived = new DerivedStore(db, participants, testKeyring())
  const tokens = new Tokens(db)
  const budget = new Budget(db, { timezone: 'America/New_York' })
  const metrics = new Metrics(db, budget)
  const calls = { kick: [] as string[], notify: [] as { pid: string; text: string }[], discard: [] as string[] }
  const app = buildApp({
    db, participants, derived, tokens, metrics,
    kick: async (pid) => void calls.kick.push(pid),
    notify: (pid, text) => void calls.notify.push({ pid, text }),
    discard: async (pid) => {
      calls.discard.push(pid)
      participants.discard(pid)
    },
    deleteBy: DELETE_BY,
    publishedAt: opts.publishedAt ?? null,
    clock: () => NOW,
  })
  const make = (did = 'did:plc:a', section?: 'awaiting_consent' | 'warmup' | 'done') => {
    const pid = participants.create(did, 'convo-' + did, NOW).id
    if (section) participants.setSection(pid, section)
    return pid
  }
  const post = (path: string, form: Record<string, string | string[]>) => {
    const body = new URLSearchParams()
    for (const [k, v] of Object.entries(form)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x)
    return app.request(path, { method: 'POST', body })
  }
  return { db, participants, derived, tokens, budget, metrics, calls, app, make, post }
}

const humanForm = (over: Record<string, string | string[]> = {}): Record<string, string | string[]> => {
  const f: Record<string, string | string[]> = {}
  for (const q of INTAKE_HUMAN) {
    if (q.kind === 'scale') f[q.id] = String(q.min ?? 1)
    else if (q.kind === 'multi') f[q.id] = [q.options![0]!]
    else f[q.id] = q.options![0]!
  }
  f.is_agent = HUMAN_ANSWER
  return { ...f, ...over }
}
const agentForm = (over: Record<string, string | string[]> = {}): Record<string, string | string[]> => ({
  is_agent: AGENT_ANSWER, model: 'Claude', operator_consent: INTAKE_AGENT.find((q) => q.id === 'operator_consent')!.options![0]!,
  wonder_yikes_baseline: '4', simcluster_centrality: '3', ...over,
})

describe('headers', () => {
  it('token pages are no-store, no-referrer, noindex, with a script-free CSP', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    for (const path of [`/intake/${t}`, '/intake/garbage', '/about', '/healthz', '/nope']) {
      const r = await s.app.request(path)
      expect(r.headers.get('cache-control'), path).toBe('no-store')
      expect(r.headers.get('referrer-policy'), path).toBe('no-referrer')
      expect(r.headers.get('x-robots-tag'), path).toContain('noindex')
      const csp = r.headers.get('content-security-policy')!
      expect(csp).toContain("default-src 'none'")
      expect(csp).not.toContain('script-src')
    }
    expect(await (await s.app.request(`/intake/${t}`)).text()).not.toContain('<script')
  })
})

describe('routes', () => {
  it('has no /admin or /transcript, and 404s the unknown', async () => {
    const s = setup()
    for (const p of ['/admin', '/admin/x', '/transcript', '/transcript/1', '/', '/export']) {
      for (const method of ['GET', 'POST']) expect((await s.app.request(p, { method })).status, `${method} ${p}`).toBe(404)
    }
  })

  it('about shows the deletion date and every tier summary', async () => {
    const s = setup()
    const text = await (await s.app.request('/about')).text()
    expect(text).toContain(formatDate(DELETE_BY))
    for (const v of Object.values(TIER_SUMMARY)) expect(text).toContain(v)
    expect(text).toContain('18+')
  })

  it('the participant-facing app does not serve /metrics', async () => {
    const s = setup()
    expect((await s.app.request('/metrics')).status).toBe(404)
  })

  it('healthz is ok', async () => {
    expect(await (await setup().app.request('/healthz')).text()).toBe('ok')
  })
})

describe('intake', () => {
  it('GET renders the human form, or the agent form with ?as=agent', async () => {
    const s = setup()
    const t = s.tokens.issue(s.make(), 'intake', NOW)
    expect(await (await s.app.request(`/intake/${t}`)).text()).toContain('Age')
    const agent = await (await s.app.request(`/intake/${t}?as=agent`)).text()
    expect(agent).toContain('What model family do you mostly run on?')
    expect(agent).not.toContain('>Age<')
  })

  it('a valid human POST stores answers, sets warmup, consumes the token and kicks', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    const r = await s.post(`/intake/${t}`, humanForm())
    expect(r.status).toBe(200)
    expect(s.participants.get(pid).section).toBe('warmup')
    expect(s.participants.get(pid).isAgent).toBe(false)
    expect(s.participants.intake(pid)!.age).toBe('18–29')
    expect(s.calls.kick).toEqual([pid])
    const again = await s.post(`/intake/${t}`, humanForm())
    expect(again.status).toBe(410)
    expect(s.calls.kick).toEqual([pid])
  })

  it('a valid agent POST sets isAgent', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    expect((await s.post(`/intake/${t}`, agentForm())).status).toBe(200)
    expect(s.participants.get(pid).isAgent).toBe(true)
  })

  it('an out-of-range scale value is 400 and stores nothing', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    const r = await s.post(`/intake/${t}`, humanForm({ work_exposure: '9' }))
    expect(r.status).toBe(400)
    expect(s.participants.intake(pid)).toBeNull()
    expect(s.participants.get(pid).section).toBe('awaiting_intake')
    expect(s.calls.kick).toEqual([])
    // the token survives a bad submission
    expect((await s.post(`/intake/${t}`, humanForm())).status).toBe(200)
  })

  it('a switched is_agent answer shows the matching form (200, token kept, nothing stored)', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    const r1 = await s.post(`/intake/${t}`, humanForm({ is_agent: AGENT_ANSWER }))
    expect(r1.status).toBe(200)
    expect(await r1.text()).toContain('What model family do you mostly run on?')
    const r2 = await s.post(`/intake/${t}`, agentForm({ is_agent: HUMAN_ANSWER }))
    expect(r2.status).toBe(200)
    expect(await r2.text()).toContain('>Age<')
    expect(s.participants.intake(pid)).toBeNull()
    expect(s.tokens.peek(t, 'intake', NOW)).toBe(pid)
    expect((await s.post(`/intake/${t}`, humanForm())).status).toBe(200)
  })

  it('rejects unknown ids and unknown option values', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    expect((await s.post(`/intake/${t}`, humanForm({ extra: 'x' }))).status).toBe(400)
    expect((await s.post(`/intake/${t}`, humanForm({ age: '12' }))).status).toBe(400)
    expect((await s.post(`/intake/${t}`, humanForm({ identity: ['Rationalist', PREFER_NOT] }))).status).toBe(400)
    expect((await s.post(`/intake/${t}`, humanForm({ is_agent: 'robot' }))).status).toBe(400)
    expect((await s.post(`/intake/${t}`, humanForm({ explains: 'x' }))).status).toBe(400)
    expect((await s.post(`/intake/${t}`, agentForm({ harness: 'y' }))).status).toBe(400)
    expect(s.participants.intake(pid)).toBeNull()
  })

  it('kids accepts several non-exclusive options and rejects an exclusive one combined with anything', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    for (const bad of [['None, and not planning any', 'Under 5'], ['None yet, but planning to', 'Adult'], ['None, and not planning any', 'None yet, but planning to'], ['Under 5', PREFER_NOT]]) {
      expect((await s.post(`/intake/${t}`, humanForm({ kids: bad }))).status, bad.join('+')).toBe(400)
      expect(s.participants.intake(pid)).toBeNull()
    }
    expect((await s.post(`/intake/${t}`, humanForm({ kids: ['Under 5', '5–17'] }))).status).toBe(200)
    expect(s.participants.intake(pid)!.kids).toEqual(['Under 5', '5–17'])
  })

  it('an exclusive option alone is accepted for kids and identity', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    const r = await s.post(`/intake/${t}`, humanForm({ kids: ['None yet, but planning to'], identity: ['None of these'] }))
    expect(r.status).toBe(200)
    expect(s.participants.intake(pid)!.identity).toEqual(['None of these'])
  })

  it('identity rejects None of these combined with another option, and accepts Other with others', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    expect((await s.post(`/intake/${t}`, humanForm({ identity: ['None of these', 'EA'] }))).status).toBe(400)
    expect(s.participants.intake(pid)).toBeNull()
    expect((await s.post(`/intake/${t}`, humanForm({ identity: ['EA', 'Other'] }))).status).toBe(200)
  })

  it('agent model is a choice: a listed family is accepted, free text is not', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    expect((await s.post(`/intake/${t}`, agentForm({ model: 'claude-opus-9 with extras' }))).status).toBe(400)
    expect(s.participants.intake(pid)).toBeNull()
    expect((await s.post(`/intake/${t}`, agentForm({ model: 'Open-weights (Llama, Qwen, DeepSeek, …)' }))).status).toBe(200)
    expect(s.participants.intake(pid)!.model).toBe('Open-weights (Llama, Qwen, DeepSeek, …)')
  })

  it('an agent without operator_consent is refused with COPY.agentNeedsOperator and stores nothing', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    const f = agentForm()
    delete f.operator_consent
    const r = await s.post(`/intake/${t}`, f)
    expect(r.status).toBe(400)
    expect(await r.text()).toContain(COPY.agentNeedsOperator)
    expect(s.participants.intake(pid)).toBeNull()
    expect(s.participants.get(pid).section).toBe('awaiting_intake')
  })

  it('refuses when the section is not awaiting_intake', async () => {
    const s = setup()
    const pid = s.make('did:plc:a', 'warmup')
    const t = s.tokens.issue(pid, 'intake', NOW)
    expect((await s.post(`/intake/${t}`, humanForm())).status).toBe(410)
    expect(s.participants.intake(pid)).toBeNull()
  })

  it('a failing kick is logged content-free, not an error response', async () => {
    const s = setup()
    const pid = s.make()
    const t = s.tokens.issue(pid, 'intake', NOW)
    const out: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => (out.push(String(c)), true)) as never)
    try {
      const app = buildApp({ db: s.db, participants: s.participants, derived: s.derived, tokens: s.tokens, metrics: s.metrics,
        kick: () => Promise.reject(new Error('SECRET')), notify: () => {}, discard: async () => {}, deleteBy: DELETE_BY, publishedAt: null, clock: () => NOW })
      const r = await app.request(`/intake/${t}`, { method: 'POST', body: new URLSearchParams(humanForm() as Record<string, string>) })
      expect(r.status).toBe(200)
      await new Promise((res) => setTimeout(res, 0))
    } finally {
      spy.mockRestore()
    }
    expect(out.join('')).toContain('web_error')
    expect(out.join('')).not.toContain('SECRET')
    expect(out.join('')).not.toContain(t)
  })
})

describe('consent', () => {
  it('works once; the second POST is the expired page and changes nothing', async () => {
    const s = setup()
    const pid = s.make('did:plc:a', 'awaiting_consent')
    const t = s.tokens.issue(pid, 'consent', NOW)
    const r1 = await s.post(`/consent/${t}`, { tier: 'quotes' })
    expect(r1.status).toBe(200)
    expect(s.participants.get(pid)).toMatchObject({ tier: 'quotes', section: 'done' })
    expect(s.calls.notify).toHaveLength(1)
    const r2 = await s.post(`/consent/${t}`, { tier: 'idgaf', credit: '1' })
    expect(r2.status).toBe(410)
    expect(await r2.text()).toContain('expired')
    expect(s.participants.get(pid)).toMatchObject({ tier: 'quotes', credit: false })
    expect(s.calls.notify).toHaveLength(1)
  })

  it('notifies with COPY.goodbye, including credit for idgaf', async () => {
    const s = setup()
    const pid = s.make('did:plc:a', 'awaiting_consent')
    const t = s.tokens.issue(pid, 'consent', NOW)
    await s.post(`/consent/${t}`, { tier: 'idgaf', credit: '1' })
    expect(s.participants.get(pid)).toMatchObject({ tier: 'idgaf', credit: true })
    expect(s.calls.notify[0]).toEqual({ pid, text: COPY.goodbye('idgaf', { deleteBy: formatDate(DELETE_BY), credit: true }) })
  })

  it('GET shows the six tiers with TIER_SUMMARY and a credit checkbox', async () => {
    const s = setup()
    const t = s.tokens.issue(s.make('did:plc:a', 'awaiting_consent'), 'consent', NOW)
    const text = await (await s.app.request(`/consent/${t}`)).text()
    for (const v of Object.values(TIER_SUMMARY)) expect(text).toContain(v)
    expect(text.match(/type="radio" id="tier-/g)).toHaveLength(6)
    expect(text).toContain('name="credit"')
  })

  it('credit with a tier other than idgaf is 400 and stores nothing', async () => {
    const s = setup()
    const pid = s.make('did:plc:a', 'awaiting_consent')
    const t = s.tokens.issue(pid, 'consent', NOW)
    expect((await s.post(`/consent/${t}`, { tier: 'numbers', credit: '1' })).status).toBe(400)
    expect((await s.post(`/consent/${t}`, { tier: 'bogus' })).status).toBe(400)
    expect(s.participants.get(pid)).toMatchObject({ tier: null, section: 'awaiting_consent' })
    expect((await s.post(`/consent/${t}`, { tier: 'numbers' })).status).toBe(200)
  })

  it('is not possible before awaiting_consent: "not yet", nothing changes, token kept', async () => {
    const s = setup()
    const pid = s.make('did:plc:a', 'warmup')
    const t = s.tokens.issue(pid, 'consent', NOW)
    const g = await s.app.request(`/consent/${t}`)
    expect(g.status).toBe(409)
    expect((await s.post(`/consent/${t}`, { tier: 'numbers' })).status).toBe(409)
    expect(s.participants.get(pid)).toMatchObject({ tier: null, section: 'warmup' })
    expect(s.calls.notify).toEqual([])
  })

  it('"change": in done a new consent link works until publication, not after', async () => {
    const before = setup({ publishedAt: new Date(NOW + 1000) })
    const pid = before.make('did:plc:a', 'done')
    before.participants.setTier(pid, 'numbers', false)
    const t = before.tokens.issue(pid, 'consent', NOW)
    expect((await before.post(`/consent/${t}`, { tier: 'quotes' })).status).toBe(200)
    expect(before.participants.get(pid).tier).toBe('quotes')
    const after = setup({ publishedAt: new Date(NOW - 1000) })
    const p2 = after.make('did:plc:a', 'done')
    const t2 = after.tokens.issue(p2, 'consent', NOW)
    expect((await after.post(`/consent/${t2}`, { tier: 'quotes' })).status).toBe(410)
  })

  it('a consent-page discard leaves a durable marker, cleared when the discard completes', async () => {
    const s = setup()
    const pid = s.make('did:plc:a', 'awaiting_consent')
    const t = s.tokens.issue(pid, 'consent', NOW)
    const app = buildApp({ db: s.db, participants: s.participants, derived: s.derived, tokens: s.tokens, metrics: s.metrics,
      kick: async () => {}, notify: () => {}, discard: async () => {}, deleteBy: DELETE_BY, publishedAt: null, clock: () => NOW })
    await app.request(`/consent/${t}`, { method: 'POST', body: new URLSearchParams({ tier: 'discard' }) })
    expect(s.participants.pendingDiscards()).toEqual([pid]) // the fired discard never ran
    s.participants.discard(pid)
    expect(s.participants.pendingDiscards()).toEqual([])
  })

  it('discard goes through deps.discard, not participants.discard, and sends no goodbye', async () => {
    const s = setup()
    const pid = s.make('did:plc:a', 'awaiting_consent')
    const t = s.tokens.issue(pid, 'consent', NOW)
    const r = await s.post(`/consent/${t}`, { tier: 'discard' })
    expect(r.status).toBe(200)
    expect(s.calls.discard).toEqual([pid])
    expect(s.calls.notify).toEqual([])
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM participants').get()).toEqual({ n: 0 })
    expect((await s.post(`/consent/${t}`, { tier: 'discard' })).status).toBe(410)
    expect(s.calls.discard).toEqual([pid])
  })

  it('after stop/discard the participant\'s tokens are gone (cascade)', async () => {
    const s = setup()
    const pid = s.make('did:plc:a', 'awaiting_consent')
    const t = s.tokens.issue(pid, 'consent', NOW)
    const i = s.tokens.issue(pid, 'intake', NOW)
    s.participants.discard(pid)
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM tokens').get()).toEqual({ n: 0 })
    expect((await s.app.request(`/consent/${t}`)).status).toBe(410)
    expect((await s.post(`/consent/${t}`, { tier: 'numbers' })).status).toBe(410)
    expect((await s.app.request(`/intake/${i}`)).status).toBe(410)
  })

  it('the intake token does not open the consent page', async () => {
    const s = setup()
    const t = s.tokens.issue(s.make('did:plc:a', 'awaiting_consent'), 'intake', NOW)
    expect((await s.app.request(`/consent/${t}`)).status).toBe(410)
  })
})

describe('metrics', () => {
  it('buildMetricsApp serves only the known names and numbers, plus healthz', async () => {
    const s = setup()
    const pid = s.make('did:plc:a', 'awaiting_consent')
    s.make('did:plc:b', 'warmup')
    s.budget.record(pid, 1.5, NOW)
    s.metrics.turn()
    s.metrics.started()
    s.metrics.discarded()
    const t = s.tokens.issue(pid, 'consent', NOW)
    await s.post(`/consent/${t}`, { tier: 'quotes' })
    const m = buildMetricsApp(s.metrics, () => NOW)
    const text = await (await m.request('/metrics')).text()
    const lines = text.trim().split('\n')
    for (const l of lines) expect(l, l).toMatch(/^[a-z_]+(\{tier="[a-z]+"\})? [0-9.]+$/)
    const names = new Set(lines.map((l) => l.replace(/\{.*\}/, '').split(' ')[0]))
    expect(names).toEqual(new Set(['turns_total', 'participants_started_total', 'participants_consented_total', 'discards_total',
      'active_interviews', 'queued_interviews', 'intake_paused', 'max_active', 'spend_usd_total', 'spend_usd_today', 'last_tick_success_timestamp_seconds', 'reexport_needed']))
    expect(lines).toContain('participants_consented_total{tier="quotes"} 1')
    expect(lines).toContain('turns_total 1')
    expect(lines).toContain('active_interviews 1')
    expect(lines).toContain('spend_usd_total 1.5000')
    expect(lines).toContain('last_tick_success_timestamp_seconds 0')
    expect(lines).toContain('reexport_needed 0')
    expect(lines).toContain('intake_paused 0')
    expect(lines).toContain('max_active 20')
    s.metrics.tickSucceeded(NOW)
    s.db.prepare("INSERT INTO meta (key, value) VALUES ('reexport_needed', '1')").run()
    const again = (await (await m.request('/metrics')).text()).trim().split('\n')
    expect(again).toContain(`last_tick_success_timestamp_seconds ${Math.floor(NOW / 1000)}`)
    expect(again).toContain('reexport_needed 1')
    expect(text).not.toContain(pid)
    expect(await (await m.request('/healthz')).text()).toBe('ok')
    for (const p of ['/', '/about', '/intake/x', '/admin']) expect((await m.request(p)).status).toBe(404)
  })

  it('a metrics render error is a 500 logged content-free', async () => {
    const s = setup()
    const out: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => (out.push(c), true)) as typeof process.stdout.write)
    try {
      const m = buildMetricsApp({ render: () => { throw new Error('CANARY-metrics') } } as unknown as typeof s.metrics, () => NOW)
      const r = await m.request('/metrics')
      expect(r.status).toBe(500)
      expect(await r.text()).not.toContain('CANARY')
    } finally {
      spy.mockRestore()
    }
    expect(out.join('')).toContain('"event":"web_error"')
    expect(out.join('')).not.toContain('CANARY')
  })

  it('consent counts are monotonic: a later stop or change does not lower them; discard counts as tier discard', async () => {
    const s = setup()
    const m = buildMetricsApp(s.metrics, () => NOW)
    const scrape = async () => (await (await m.request('/metrics')).text()).trim().split('\n')
    const a = s.make('did:plc:a', 'awaiting_consent')
    await s.post(`/consent/${s.tokens.issue(a, 'consent', NOW)}`, { tier: 'numbers' })
    const b = s.make('did:plc:b', 'awaiting_consent')
    await s.post(`/consent/${s.tokens.issue(b, 'consent', NOW)}`, { tier: 'discard' })
    s.participants.discard(a) // a later "stop"
    const lines = await scrape()
    expect(lines).toContain('participants_consented_total{tier="numbers"} 1')
    expect(lines).toContain('participants_consented_total{tier="discard"} 1')
    // a failed (second) POST doesn't count
    const c = s.make('did:plc:c', 'awaiting_consent')
    const t = s.tokens.issue(c, 'consent', NOW)
    await s.post(`/consent/${t}`, { tier: 'numbers' })
    await s.post(`/consent/${t}`, { tier: 'numbers' })
    expect(await scrape()).toContain('participants_consented_total{tier="numbers"} 2')
  })
})
