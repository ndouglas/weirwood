export class HttpError extends Error {
  constructor(public status: number, public url: string, body: string) {
    super(`HTTP ${status} from ${url}: ${body.slice(0, 200)}`)
  }
}

export interface FetchOpts {
  timeoutMs?: number
  retries?: number
  headers?: Record<string, string>
}

export type FetchJson = <T = unknown>(url: string, opts?: FetchOpts) => Promise<T>

const BACKOFF_MS = [500, 2000]

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function fetchJson<T = unknown>(url: string, opts: FetchOpts = {}): Promise<T> {
  return (async () => {
    const { timeoutMs = 10_000, retries = 2, headers = {} } = opts
    let lastErr: unknown
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)])
      try {
        const r = await fetch(url, {
          headers: { accept: 'application/json', 'user-agent': 'weirwood/0.1', ...headers },
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (r.ok) return (await r.json()) as T
        const body = await r.text()
        const err = new HttpError(r.status, url, body)
        if (r.status === 429 || r.status >= 500) { lastErr = err; continue }
        throw err
      } catch (e) {
        if (e instanceof HttpError) throw e
        lastErr = e
      }
    }
    throw lastErr
  })()
}
