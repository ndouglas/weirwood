// Wiring: one function builds every module from the config (`wire`), and the CLI's subcommands run
// on what it returns. `serve` is the long-running process: the DM loop, the public web app, a
// separate metrics listener (never routed by the ingress) and the hourly lifecycle, all on one
// database connection and one Metrics instance.
//
// The other subcommands (analyze, approve-round, export) run in their own short-lived process beside
// `serve`, on their own connection to the same file (WAL plus busy_timeout). approve-round builds a
// Loop but never starts it: it only writes outbox rows, and the serving process's next tick drains
// them (the drainer re-reads unsent rows from the database on every pass).
//
// Never logs content; process-level crash handlers reduce errors to class and code.

import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { serve as listen, type ServerType } from '@hono/node-server'
import type Database from 'better-sqlite3'
import { AnthropicAnalysisModel, type AnalysisModel } from './analysis/model.js'
import { startApprovalRound } from './analysis/approval.js'
import { runExport, type ExportStats } from './analysis/export.js'
import { runSealedAnalysis } from './analysis/sealed.js'
import { Budget } from './budget.js'
import { BskyChat, type Chat } from './chat.js'
import type { Config } from './config.js'
import { Keyring } from './crypto.js'
import { openDb } from './db/index.js'
import { Engine } from './engine.js'
import type { FetchJson } from './http.js'
import { runLifecycle } from './lifecycle.js'
import { log } from './log.js'
import { Loop } from './loop.js'
import { Metrics } from './metrics.js'
import { parseMaxActive } from './loop/slots.js'
import { AnthropicModel, type InterviewModel } from './model.js'
import { claimHeartbeat, clearHeartbeat, heartbeat, HEARTBEAT_MS, ServeRunning, serveIsLive } from './purge.js'
import { DerivedStore } from './store/derived.js'
import { Participants } from './store/participants.js'
import { Transcript } from './store/transcript.js'
import { makeLinkFor, Tokens } from './tokens.js'
import { formatDate } from './web/pages.js'
import { buildApp, buildMetricsApp } from './web/server.js'
import type { Hono } from 'hono'

/** Test seams: everything that talks to the outside world, plus time. */
export type Overrides = {
  chat?: Chat
  model?: InterviewModel
  analysisModel?: AnalysisModel
  clock?: () => number
  fetchJson?: FetchJson
}

export type Service = {
  config: Config
  db: Database.Database
  keys: Keyring
  chat: Chat
  participants: Participants
  transcript: Transcript
  derived: DerivedStore
  budget: Budget
  tokens: Tokens
  metrics: Metrics
  engine: Engine
  loop: Loop
  analysisModel: AnalysisModel
  app: Hono
  metricsApp: Hono
  clock: () => number
  fetchJson?: FetchJson
}

export const LIFECYCLE_MS = 60 * 60 * 1000
/** A hung Bluesky request must not stall the loop's serial chain forever. */
const CHAT_TIMEOUT_MS = 15_000
/** On SIGTERM, how long the in-flight tick may take before the process exits anyway. */
export const SHUTDOWN_GRACE_MS = 20_000

const timedFetch: typeof fetch = (input, init) => {
  const timeout = AbortSignal.timeout(CHAT_TIMEOUT_MS)
  return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout })
}

export function makeChat(config: Config, o: Overrides = {}): Chat {
  return o.chat ?? new BskyChat({ identifier: config.botHandle, password: config.botAppPassword, fetch: timedFetch })
}

/** `mustExist`: open an existing database only (every command but serve), never create an empty one. */
export function wire(config: Config, o: Overrides = {}, opts: { mustExist?: boolean } = {}): Service {
  const clock = o.clock ?? Date.now
  const db = openDb(config.dbPath, { mustExist: opts.mustExist })
  const keys = new Keyring(Buffer.from(config.masterKeyB64, 'base64'))
  const chat = makeChat(config, o)
  const participants = new Participants(db, keys)
  const transcript = new Transcript(db, participants, keys)
  const derived = new DerivedStore(db, participants, keys)
  const budget = new Budget(db, { timezone: config.timezone })
  const tokens = new Tokens(db)
  // Hand-operated brake: while this file exists next to the database, new senders are refused politely
  // (people already in an interview carry on). Checked on every arrival, so it needs no restart.
  const pauseFile = join(dirname(config.dbPath), 'PAUSE_NEW')
  const paused = () => existsSync(pauseFile)
  // Hand-set slot count: a whole number in MAX_ACTIVE next to the database (else 20). Read on every check.
  const maxActiveFile = join(dirname(config.dbPath), 'MAX_ACTIVE')
  const maxActive = () => {
    try {
      return parseMaxActive(readFileSync(maxActiveFile, 'utf8'))
    } catch {
      return parseMaxActive(null)
    }
  }
  // Hand-kept allowlist: DIDs, one per line, in ALLOW next to the database, skip the account gate (only
  // the gate). Read on every arrival, so no restart; delete the file once they're in.
  const allowFile = join(dirname(config.dbPath), 'ALLOW')
  const allowed = (did: string) => {
    try {
      return readFileSync(allowFile, 'utf8').split('\n').some((l) => l.trim() === did)
    } catch {
      return false
    }
  }
  const metrics = new Metrics(db, budget, paused, maxActive)
  const model = o.model ?? new AnthropicModel({ apiKey: config.anthropicApiKey })
  const engine = new Engine({ db, participants, transcript, budget, model, keys, publishedAt: config.publishedAt })
  const window = { opens: config.windowOpens, closes: config.windowCloses, graceEnds: config.graceEnds }
  const loop = new Loop({
    db,
    chat,
    engine,
    participants,
    budget,
    keys,
    window,
    copy: { aboutUrl: `${config.publicUrl}/about`, deleteBy: formatDate(config.deleteBy) },
    linkFor: makeLinkFor(tokens, config.publicUrl, clock),
    clock,
    metrics,
    paused,
    maxActive,
    allowed,
  })
  const app = buildApp({
    db,
    participants,
    derived,
    tokens,
    metrics,
    // R6: callbacks, fired and not awaited by the web layer.
    kick: (pid) => loop.kick(pid),
    notify: (pid, text) => loop.notify(pid, text),
    discard: (pid) => loop.discard(pid),
    deleteBy: config.deleteBy,
    publishedAt: config.publishedAt,
    clock,
  })
  const metricsApp = buildMetricsApp(metrics, clock)
  const analysisModel = o.analysisModel ?? new AnthropicAnalysisModel({ apiKey: config.anthropicApiKey })
  return { config, db, keys, chat, participants, transcript, derived, budget, tokens, metrics, engine, loop, analysisModel, app, metricsApp, clock, fetchJson: o.fetchJson }
}

/** The hourly close/nudge/discard pass; it runs inside the Loop's serial chain (see lifecycle.ts). */
export function lifecycle(svc: Service): Promise<void> {
  const { windowCloses, graceEnds, timezone } = svc.config
  const closesLabel = windowCloses.toLocaleDateString('en-US', { timeZone: timezone, weekday: 'long', month: 'long', day: 'numeric' })
  return runLifecycle(svc.clock(), { loop: svc.loop, participants: svc.participants, window: { graceEnds, closes: windowCloses }, closesLabel })
}

export function analyze(svc: Service): Promise<{ processed: number; capped: boolean }> {
  return runSealedAnalysis({
    db: svc.db,
    participants: svc.participants,
    transcript: svc.transcript,
    derived: svc.derived,
    model: svc.analysisModel,
    budget: svc.budget,
    now: svc.clock,
    graceEnds: svc.config.graceEnds.getTime(),
  })
}

/** Queues approval requests; the serving process's loop sends them. */
export function approveRound(svc: Service): { sent: number } {
  return startApprovalRound({ db: svc.db, participants: svc.participants, derived: svc.derived, loop: svc.loop, now: svc.clock, publishedAt: svc.config.publishedAt })
}

export function exportTo(svc: Service, path: string): Promise<ExportStats> {
  return runExport({ db: svc.db, participants: svc.participants, derived: svc.derived, now: svc.clock, fetchJson: svc.fetchJson }, path)
}

export type Running = { port: number; metricsPort: number; stop(): Promise<void> }

function listenOn(app: Hono, port: number): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const server: ServerType = listen({ fetch: app.fetch, port }, () => resolve(server))
    server.once('error', reject)
  })
}

function close(server: ServerType): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve())
    ;(server as { closeAllConnections?: () => void }).closeAllConnections?.()
  })
}

/**
 * Starts serving. In order: refuse if another instance's heartbeat is fresh (ServeRunning), log in,
 * open both listeners, then claim the heartbeat (check and write in one transaction), then start the
 * loop, the hourly lifecycle (once now, then every hour) and the heartbeat refresh. If any step
 * fails, whatever was opened is closed and our heartbeat cleared before the error propagates.
 *
 * `stop()` is the graceful shutdown: timers cleared, listeners closed (so no new kick or discard
 * joins the chain), the current tick allowed to finish (bounded by `shutdownGraceMs`), our heartbeat
 * cleared and the database closed.
 */
export async function serve(svc: Service, opts: { shutdownGraceMs?: number } = {}): Promise<Running> {
  const graceMs = opts.shutdownGraceMs ?? SHUTDOWN_GRACE_MS
  const instance = randomBytes(8).toString('hex')
  if (serveIsLive(svc.db, svc.clock(), instance)) throw new ServeRunning()
  const servers: ServerType[] = []
  let claimed = false
  try {
    await svc.chat.login()
    servers.push(await listenOn(svc.app, svc.config.port))
    servers.push(await listenOn(svc.metricsApp, svc.config.metricsPort))
    if (!claimHeartbeat(svc.db, svc.clock(), instance)) throw new ServeRunning()
    claimed = true
  } catch (e) {
    await Promise.all(servers.map(close))
    if (claimed) clearHeartbeat(svc.db, instance)
    throw e
  }
  const [web, metricsServer] = servers as [ServerType, ServerType]
  svc.loop.start()
  const runLifecycleSafely = () => lifecycle(svc).catch((e: unknown) => log.error('lifecycle_failed', e))
  void runLifecycleSafely()
  const timers = [
    setInterval(() => void runLifecycleSafely(), LIFECYCLE_MS),
    setInterval(() => {
      try {
        heartbeat(svc.db, svc.clock(), instance)
      } catch (e) {
        log.error('persist_failed', e)
      }
    }, HEARTBEAT_MS),
  ]
  const port = (web.address() as AddressInfo).port
  const metricsPort = (metricsServer.address() as AddressInfo).port
  log.event('server_started', { port, metricsPort })

  let stopping: Promise<void> | undefined
  const stop = () =>
    (stopping ??= (async () => {
      log.event('server_stopping')
      for (const t of timers) clearInterval(t)
      await Promise.all([close(web), close(metricsServer)])
      let timer: NodeJS.Timeout | undefined
      const drained = await Promise.race([
        svc.loop.stop().then(() => true),
        new Promise<false>((r) => (timer = setTimeout(() => r(false), graceMs))),
      ])
      clearTimeout(timer)
      // A tick still running after the grace period is abandoned: its lease expires and the next
      // start recomputes it (Review Focus 2). Closing the database under it fails it harmlessly.
      try {
        clearHeartbeat(svc.db, instance)
      } catch {
        // best effort: a stale heartbeat only delays purge or the next start by HEARTBEAT_STALE_MS
      }
      svc.db.close()
      log.event('server_stopped', { drained })
    })())
  return { port, metricsPort, stop }
}

/**
 * Process-level safety nets. SDK errors (an API 400, say) can quote participant text in their
 * message, so nothing here prints a message or stack: class and code only, via log.error.
 */
export function installCrashHandlers(exit: (code: number) => void = (c) => process.exit(c)): () => void {
  const onRejection = (e: unknown) => log.error('unhandled_rejection', e)
  const onException = (e: unknown) => {
    log.error('uncaught_exception', e)
    exit(1)
  }
  process.on('unhandledRejection', onRejection)
  process.on('uncaughtException', onException)
  return () => {
    process.off('unhandledRejection', onRejection)
    process.off('uncaughtException', onException)
  }
}
