import { describe, it, expect } from 'vitest'
import { log } from '../src/log.js'
import { captureStdout } from './helpers.js'

describe('log', () => {
  it('writes one JSON line with ts, event and fields', () => {
    const out = captureStdout(() => log.event('turn_sent', { n: 3, ok: true }))
    expect(out.endsWith('\n')).toBe(true)
    expect(out.trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(out)).toMatchObject({ event: 'turn_sent', n: 3, ok: true })
    expect(typeof JSON.parse(out).ts).toBe('string')
  })
  it('logs errors as class and code only', () => {
    const out = captureStdout(() => log.error('turn_failed', Object.assign(new Error('CANARY-7f3 secret text'), { status: 400 })))
    expect(out).not.toContain('CANARY-7f3')
    expect(JSON.parse(out)).toMatchObject({ event: 'turn_failed', errClass: 'Error', code: 400 })
  })
  it('keeps short upper-case string codes and drops anything else', () => {
    const keep = captureStdout(() => log.error('turn_failed', Object.assign(new Error('x'), { code: 'ECONNRESET' })))
    expect(JSON.parse(keep).code).toBe('ECONNRESET')
    const drop = captureStdout(() => log.error('turn_failed', Object.assign(new Error('x'), { code: 'CANARY-7f3 leaked text' })))
    expect(drop).not.toContain('CANARY')
    expect(JSON.parse(drop).code).toBeUndefined()
  })
  it('handles non-Error throwables without leaking them', () => {
    const out = captureStdout(() => log.error('turn_failed', 'CANARY-7f3 thrown string'))
    expect(out).not.toContain('CANARY')
    expect(JSON.parse(out).errClass).toBe('String')
  })
  it('rejects string fields at compile time', () => {
    // @ts-expect-error plain strings are not LogFields
    captureStdout(() => log.event('turn_sent', { text: 'hello' }))
  })
})
