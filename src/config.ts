export interface Config {
  dbPath: string
  port: number
  /** Prometheus scrape port (/metrics, /healthz). Never routed by the ingress. */
  metricsPort: number
  publicUrl: string
  botHandle: string
  botAppPassword: string
  anthropicApiKey: string
  masterKeyB64: string
  windowOpens: Date
  windowCloses: Date
  graceEnds: Date
  publishedAt: Date | null
  /** When everything is deleted (R12): shown in the welcome, the goodbye and /about. */
  deleteBy: Date
  timezone: string
}

const DAY_MS = 24 * 60 * 60 * 1000

/** A bad or missing setting. The message names the variable, never its value (values can be secrets). */
export class ConfigError extends Error {
  constructor(public readonly key: string, problem: string) {
    super(`${key} ${problem}`)
    this.name = 'ConfigError'
  }
}

function need(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key]
  if (v === undefined || v === '') throw new ConfigError(key, 'is required')
  return v
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const v = env[key]
  if (v === undefined || v === '') return fallback
  const n = Number(v)
  if (!Number.isInteger(n)) throw new ConfigError(key, 'must be an integer')
  return n
}

function date(env: NodeJS.ProcessEnv, key: string): Date {
  const d = new Date(need(env, key))
  if (Number.isNaN(d.getTime())) throw new ConfigError(key, 'must be an ISO 8601 date')
  return d
}

function optDate(env: NodeJS.ProcessEnv, key: string): Date | null {
  const v = env[key]
  return v === undefined || v === '' ? null : date(env, key)
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** An https origin (http only for a local host), without a trailing slash. Links with tokens go out in DMs. */
function publicUrl(env: NodeJS.ProcessEnv): string {
  let u: URL
  try {
    u = new URL(need(env, 'PUBLIC_URL'))
  } catch (e) {
    if (e instanceof ConfigError) throw e
    throw new ConfigError('PUBLIC_URL', 'must be a URL')
  }
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname)))) {
    throw new ConfigError('PUBLIC_URL', 'must be https (http only for localhost)')
  }
  return u.href.replace(/\/$/, '')
}

function timezone(env: NodeJS.ProcessEnv): string {
  const tz = env.TIMEZONE === undefined || env.TIMEZONE === '' ? 'America/New_York' : env.TIMEZONE
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
  } catch {
    throw new ConfigError('TIMEZONE', 'must be an IANA time zone')
  }
  return tz
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const masterKeyB64 = need(env, 'MASTER_KEY')
  if (Buffer.from(masterKeyB64, 'base64').length !== 32) throw new ConfigError('MASTER_KEY', 'must be base64 for exactly 32 bytes')
  const windowOpens = date(env, 'WINDOW_OPENS')
  const windowCloses = date(env, 'WINDOW_CLOSES')
  const port = int(env, 'PORT', 3000)
  const metricsPort = int(env, 'METRICS_PORT', 9464)
  // 0 means "any free port" (tests): two zeros don't collide.
  if (port === metricsPort && port !== 0) throw new ConfigError('METRICS_PORT', 'must differ from PORT')
  return {
    dbPath: env.DB_PATH ?? './weirwood.sqlite',
    port,
    metricsPort,
    publicUrl: publicUrl(env),
    botHandle: need(env, 'BOT_HANDLE'),
    botAppPassword: need(env, 'BOT_APP_PASSWORD'),
    anthropicApiKey: need(env, 'ANTHROPIC_API_KEY'),
    masterKeyB64,
    windowOpens,
    windowCloses,
    graceEnds: optDate(env, 'GRACE_ENDS') ?? new Date(windowCloses.getTime() + 4 * DAY_MS),
    publishedAt: optDate(env, 'PUBLISHED_AT'),
    deleteBy: date(env, 'DELETE_BY'),
    timezone: timezone(env),
  }
}
