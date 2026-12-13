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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const masterKeyB64 = need(env, 'MASTER_KEY')
  if (Buffer.from(masterKeyB64, 'base64').length !== 32) throw new ConfigError('MASTER_KEY', 'must be base64 for exactly 32 bytes')
  const windowOpens = date(env, 'WINDOW_OPENS')
  const windowCloses = date(env, 'WINDOW_CLOSES')
  return {
    dbPath: env.DB_PATH ?? './weirwood.sqlite',
    port: int(env, 'PORT', 3000),
    metricsPort: int(env, 'METRICS_PORT', 9464),
    publicUrl: need(env, 'PUBLIC_URL').replace(/\/$/, ''),
    botHandle: need(env, 'BOT_HANDLE'),
    botAppPassword: need(env, 'BOT_APP_PASSWORD'),
    anthropicApiKey: need(env, 'ANTHROPIC_API_KEY'),
    masterKeyB64,
    windowOpens,
    windowCloses,
    graceEnds: optDate(env, 'GRACE_ENDS') ?? new Date(windowCloses.getTime() + 4 * DAY_MS),
    publishedAt: optDate(env, 'PUBLISHED_AT'),
    deleteBy: date(env, 'DELETE_BY'),
    timezone: env.TIMEZONE ?? 'America/New_York',
  }
}
