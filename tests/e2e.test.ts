// End to end: the real modules, wired by main.ts, with fake chat and models on a file database.
// A canary is planted in every participant message, every model reply, the intake free text, the DID
// and the convo id. It must never reach stdout or stderr, and never rest unencrypted in the database
// file or its -wal/-shm, even when the model throws a 400 quoting it and a chat send fails quoting it.

import { BadRequestError } from '@anthropic-ai/sdk'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeAnalysisModel } from '../src/analysis/model.js'
import { FakeChat } from '../src/chat.js'
import { PURGE_FLAG, run } from '../src/cli.js'
import { loadConfig } from '../src/config.js'
import { INTAKE_HUMAN, HUMAN_ANSWER } from '../src/guide/guide.js'
import { LEASE_MS } from '../src/loop/inbound.js'
import { analyze, approveRound, exportTo, installCrashHandlers, lifecycle, serve, wire, type Service } from '../src/main.js'
import { FakeModel, type TurnRequest, type TurnResult } from '../src/model.js'
import { clearHeartbeat, heartbeat, purge, ServeRunning } from '../src/purge.js'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const T0 = Date.UTC(2027, 0, 4, 15) // 10:00 in New York, inside the window
const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0 }

const C = `CANARY-${randomBytes(6).toString('hex')}`
const STRUCK = `${C}-struck my employer is Initech`
const KEEP = `honestly the ${C}-keep part is that wonder and dread arrive together`

/** A chat whose one scripted send failure quotes the text it was sending (as a careless SDK might). */
class LeakyChat extends FakeChat {
  failQuoting = false
  override async send(convoId: string, text: string): Promise<void> {
    if (this.failQuoting) {
      this.failQuoting = false
      throw new Error(`send failed for ${convoId}: ${text}`)
    }
    return super.send(convoId, text)
  }
}

let out = ''
let restore: (() => void) | undefined
beforeEach(() => {
  out = ''
  const o = process.stdout.write
  const e = process.stderr.write
  const grab = ((chunk: string | Uint8Array) => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()
    return true
  }) as typeof process.stdout.write
  process.stdout.write = grab
  process.stderr.write = grab
  restore = () => {
    process.stdout.write = o
    process.stderr.write = e
  }
})
afterEach(() => restore?.())

function env(dir: string, over: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    DB_PATH: join(dir, 'weirwood.sqlite'),
    PORT: '0',
    METRICS_PORT: '0',
    PUBLIC_URL: 'https://w.test',
    BOT_HANDLE: 'bot.test',
    BOT_APP_PASSWORD: 'pw',
    ANTHROPIC_API_KEY: 'sk-test',
    MASTER_KEY: randomBytes(32).toString('base64'),
    WINDOW_OPENS: new Date(T0 - DAY).toISOString(),
    WINDOW_CLOSES: new Date(T0 + 7 * DAY).toISOString(),
    GRACE_ENDS: new Date(T0 + 11 * DAY).toISOString(),
    DELETE_BY: '2027-06-30T00:00:00Z',
    ...over,
  }
}

/** Raw bytes of the database and its WAL/SHM, as latin1 so any ASCII canary would show. */
function dbBytes(path: string): string {
  return ['', '-wal', '-shm']
    .filter((s) => existsSync(path + s))
    .map((s) => readFileSync(path + s).toString('latin1'))
    .join('')
}

function form(fields: Record<string, string | string[]>): URLSearchParams {
  const body = new URLSearchParams()
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x)
  return body
}

function humanIntake(): Record<string, string | string[]> {
  const f: Record<string, string | string[]> = {}
  for (const q of INTAKE_HUMAN) {
    if (q.kind === 'text') f[q.id] = `my job is ${C}-intake`
    else if (q.kind === 'scale') f[q.id] = String(q.min ?? 1)
    else if (q.kind === 'multi') f[q.id] = [q.options![0]!]
    else f[q.id] = q.options![0]!
  }
  f.is_agent = HUMAN_ANSWER
  return f
}

const lastParticipant = (req: TurnRequest) => [...req.history].reverse().find((t) => t.role === 'participant')?.text ?? ''

describe('end to end', () => {
  it('runs a participant through everything with no canary in logs or at rest, then purges', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weirwood-e2e-'))
    const outDir = mkdtempSync(join(tmpdir(), 'weirwood-export-'))
    try {
      const e = env(dir)
      const config = loadConfig(e)
      let now = T0
      const clock = () => now
      const chat = new LeakyChat()
      let calls = 0
      let fail400 = true
      const model = new FakeModel((req): TurnResult => {
        calls++
        if (req.section === 'outlook' && fail400) {
          fail400 = false
          // What the SDK throws for a 400 whose body quotes the input.
          const msg = `prompt is invalid near: ${lastParticipant(req)}`
          throw new BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: msg } }, `400 ${msg}`, new Headers())
        }
        if (req.section === 'strike') {
          const t = req.history.find((x) => x.role === 'participant' && x.text.includes(STRUCK))!
          return { reply: `I'd cut this, ${C}-m${calls}. OK?`, sidecar: { sectionDone: false, captured: {}, strikeSpans: [{ turnId: t.id, quote: STRUCK }] }, usage }
        }
        const echo = lastParticipant(req).includes(STRUCK) ? ` You said "${STRUCK}".` : ''
        return {
          reply: `Model reply ${C}-m${calls} in ${req.section}.${echo}`,
          sidecar: { sectionDone: true, captured: req.section === 'outlook' ? { pDoom: 0.2, pFoom: 0.1, pZoo: 0.05 } : {} },
          usage,
        }
      })
      const analysisModel = new FakeAnalysisModel((turns) => {
        const keep = turns.find((t) => t.role === 'participant' && t.text.includes(KEEP))!
        const struck = turns.find((t) => t.role === 'participant' && t.text.includes('[struck]'))!
        return {
          status: 'ok',
          usage,
          derived: {
            themes: ['ambivalence'],
            wonderYikes: 'mixed',
            consciousness: 'unsure',
            paraphrases: ['wonder and dread together'],
            // The second candidate quotes struck words: it must not survive.
            quoteCandidates: [
              { turnId: keep.id, quote: KEEP },
              { turnId: struck.id, quote: STRUCK },
            ],
          },
        }
      })
      const svc: Service = wire(config, { chat, model, analysisModel, clock, fetchJson: async () => ({}) as never })

      const did = `did:plc:${C}-did`
      const convo = `${C}-convo`
      chat.setProfile(did, { createdAt: new Date(T0 - 400 * DAY), postsCount: 100 })
      let msgN = 0
      const sentTo = () => chat.sent.filter((s) => s.convoId === convo).map((s) => s.text)
      const linkFor = (kind: string): string => {
        const re = new RegExp(`^https://w\\.test/${kind}/([A-Za-z0-9_-]{43})$`)
        const hit = [...sentTo()].reverse().find((t) => re.test(t))
        expect(hit, kind).toBeDefined()
        return re.exec(hit!)![1]!
      }
      const say = async (text: string) => {
        now += MIN
        chat.queueEvents([{ kind: 'message', convoId: convo, senderDid: did, messageId: `msg-${++msgN}`, text, sentAt: new Date(now) }])
        await svc.loop.tick(now)
      }
      const section = () => svc.participants.byDid(did)!.section
      const noCanaryAtRest = () => expect(dbBytes(config.dbPath).includes('CANARY-'), 'canary at rest').toBe(false)

      await svc.loop.tick(now) // seeds the cursor
      await say(`hi, I'd like to take part ${C}-p0`)
      expect(section()).toBe('awaiting_intake')

      // Intake on the web; the fired kick runs begin before the next tick drains it.
      const intake = await svc.app.request(`/intake/${linkFor('intake')}`, { method: 'POST', body: form(humanIntake()) })
      expect(intake.status).toBe(200)
      chat.failQuoting = true // the first model reply's send fails, quoting it
      await svc.loop.tick(now)
      expect(section()).toBe('warmup')
      expect(sentTo().some((t) => t.includes(`${C}-m1`))).toBe(false)
      await svc.loop.tick(now)
      expect(sentTo().some((t) => t.includes(`${C}-m1`))).toBe(true) // resent on the next pass

      await say(`warmup answer ${C}-p1`)
      expect(section()).toBe('outlook')
      await say(`outlook answer ${C}-p2`) // the model throws a 400 quoting this
      expect(section()).toBe('outlook')
      now += LEASE_MS + MIN
      await svc.loop.tick(now) // the lease expired: recomputed
      expect(section()).toBe('stimulus')
      await say(STRUCK)
      expect(section()).toBe('ethics')
      await say(KEEP)
      expect(section()).toBe('edgy')
      await say(`edgy take ${C}-p5`)
      expect(section()).toBe('open')
      await say(`open thoughts ${C}-p6`)
      expect(section()).toBe('strike')
      await say(`please cut the bit about my employer ${C}-p7`)
      await say('yes')
      await say('nothing')
      expect(section()).toBe('awaiting_consent')
      noCanaryAtRest()

      const consent = await svc.app.request(`/consent/${linkFor('consent')}`, { method: 'POST', body: form({ tier: 'quotes' }) })
      expect(consent.status).toBe(200)
      await svc.loop.tick(now)
      expect(section()).toBe('done')
      noCanaryAtRest()

      // Past GRACE_ENDS (R20): the lifecycle leaves a done participant alone, and analysis runs.
      now = config.graceEnds.getTime() + HOUR
      await lifecycle(svc)
      expect(await analyze(svc)).toEqual({ processed: 1 })
      const seen = analysisModel.calls[0]!.turns.map((t) => t.text).join('\n')
      expect(seen).toContain(KEEP)
      expect(seen).not.toContain(STRUCK) // redacted in participant and interviewer turns (R16)
      noCanaryAtRest()

      // approve-round queues; the loop's tick sends; the participant approves the quote.
      expect(approveRound(svc)).toEqual({ sent: 1 })
      await svc.loop.tick(now)
      const approve = linkFor('approve')
      const page = await svc.app.request(`/approve/${approve}`)
      expect(await page.text()).toContain(`${C}-keep`)
      const approved = await svc.app.request(`/approve/${approve}`, { method: 'POST', body: form({ q: '0' }) })
      expect(approved.status).toBe(200)
      noCanaryAtRest()

      const bundlePath = join(outDir, 'bundle.json')
      await exportTo(svc, bundlePath)
      const bundle = readFileSync(bundlePath, 'utf8')
      expect(JSON.parse(bundle).quotes).toEqual([KEEP]) // the pipeline delivered the approved quote
      expect(bundle).not.toContain(STRUCK)
      expect(bundle).not.toContain(`${C}-struck`)
      noCanaryAtRest()

      // Purge without the flag: usage error, nothing touched.
      const before = dbBytes(config.dbPath).length
      expect(await run(['purge'], e)).toBe(2)
      expect(existsSync(config.dbPath)).toBe(true)
      expect(svc.participants.listByState()).toHaveLength(1)
      expect(dbBytes(config.dbPath).length).toBe(before)

      // With a fresh serve heartbeat: refused, nothing touched.
      heartbeat(svc.db, now)
      expect(await run(['purge', PURGE_FLAG], e, { chat, clock })).toBe(1)
      expect(svc.participants.listByState()).toHaveLength(1)
      clearHeartbeat(svc.db)
      svc.db.close()

      expect(await run(['purge', PURGE_FLAG], e, { chat, clock })).toBe(0)
      for (const s of ['', '-wal', '-shm']) expect(existsSync(config.dbPath + s), s).toBe(false)
      expect(chat.left).toContain(convo)

      // The forced failures really happened, and were logged content-free.
      expect(out).toContain('"event":"turn_failed"')
      expect(out).toContain('"errClass":"BadRequestError","code":400')
      expect(out).toContain('"event":"chat_error"')
      expect(out).toContain('"event":"purged"')
      expect(out.includes('CANARY-'), 'canary in stdout/stderr').toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outDir, { recursive: true, force: true })
    }
  })
})

describe('purge', () => {
  it('refuses while serve heartbeats, changing nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weirwood-purge-'))
    try {
      const svc = wire(loadConfig(env(dir)), { chat: new FakeChat(), clock: () => T0 })
      svc.participants.create('did:plc:x', 'convo-x', T0)
      heartbeat(svc.db, T0 - 30_000)
      await expect(purge({ db: svc.db, dbPath: svc.config.dbPath, participants: svc.participants, chat: svc.chat, now: () => T0 })).rejects.toBeInstanceOf(ServeRunning)
      expect(svc.participants.listByState()).toHaveLength(1)
      // A stale heartbeat (serve died without a graceful stop) doesn't block it.
      heartbeat(svc.db, T0 - 10 * MIN)
      const chat = svc.chat as FakeChat
      expect(await purge({ db: svc.db, dbPath: svc.config.dbPath, participants: svc.participants, chat, now: () => T0 })).toEqual({ participants: 1, left: 1, leaveFailed: 0 })
      expect(chat.left).toEqual(['convo-x'])
      expect(existsSync(svc.config.dbPath)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('cli', () => {
  it('rejects unknown commands and bad arguments with usage', async () => {
    for (const argv of [['nope'], ['export'], ['purge', '--yes'], ['analyze', 'x']]) expect(await run(argv, {}), argv.join(' ')).toBe(2)
    expect(out).toContain('usage: weirwood')
  })

  it('fails fast on bad config, naming the variable but not its value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weirwood-cfg-'))
    try {
      expect(await run(['analyze'], env(dir, { PORT: `${C}-port` }))).toBe(78)
      expect(out).toContain('PORT')
      expect(out).not.toContain('CANARY-')
      expect(existsSync(join(dir, 'weirwood.sqlite'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('serve', () => {
  it('serves the public app and a separate metrics port, and stops gracefully', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weirwood-serve-'))
    try {
      const svc = wire(loadConfig(env(dir)), { chat: new FakeChat(), model: new FakeModel([]), clock: () => T0 })
      const r = await serve(svc)
      const get = (port: number, path: string) => fetch(`http://127.0.0.1:${port}${path}`)
      expect((await get(r.port, '/about')).status).toBe(200)
      expect((await get(r.port, '/metrics')).status).toBe(404)
      const m = await get(r.metricsPort, '/metrics')
      expect(m.status).toBe(200)
      expect(await m.text()).toContain('active_interviews 0')
      await r.stop()
      expect(svc.db.open).toBe(false)
      expect(out).toContain('"event":"server_stopped","drained":true')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('crash handlers', () => {
  it('log unhandled errors by class and code only', () => {
    let exited: number | undefined
    const uninstall = installCrashHandlers((c) => (exited = c))
    try {
      process.emit('unhandledRejection', new BadRequestError(400, {}, `400 ${C}`, new Headers()), Promise.resolve())
      process.emit('uncaughtException', new Error(`boom ${C}`))
    } finally {
      uninstall()
    }
    expect(exited).toBe(1)
    expect(out).toContain('"event":"unhandled_rejection"')
    expect(out).toContain('"event":"uncaught_exception"')
    expect(out).not.toContain('CANARY-')
  })
})
