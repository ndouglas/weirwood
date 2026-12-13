import type { EventName, PidTag, Section, Tier } from './types.js'

/** No free strings: only numbers, booleans and branded or enumerated tags. */
export type LogFields = Record<string, number | boolean | PidTag | Section | Tier>

function write(record: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(record) + '\n')
}

function errClass(err: unknown): string {
  const name = err !== null && err !== undefined ? (Object(err) as { constructor?: { name?: unknown } }).constructor?.name : undefined
  return typeof name === 'string' && /^\w{1,40}$/.test(name) ? name : 'Unknown'
}

function errCode(err: unknown): number | string | undefined {
  if (typeof err !== 'object' || err === null) return undefined
  const e = err as { status?: unknown; code?: unknown }
  const c = e.status ?? e.code
  if (typeof c === 'number' && Number.isFinite(c)) return c
  if (typeof c === 'string' && /^[A-Z_]{1,32}$/.test(c)) return c
  return undefined
}

export const log = {
  event(name: EventName, fields: LogFields = {}): void {
    write({ ts: new Date().toISOString(), event: name, ...fields })
  },
  /** Errors are reduced to class and code. Messages and stacks can quote participant content, so they are never logged. */
  error(name: EventName, err: unknown, fields: LogFields = {}): void {
    write({ ts: new Date().toISOString(), event: name, ...fields, errClass: errClass(err), code: errCode(err) })
  },
}
