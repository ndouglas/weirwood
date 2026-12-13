import { describe, it, expect } from 'vitest'
import { loadConfig } from '../src/config.js'

const base = {
  ANTHROPIC_API_KEY: 'sk-test',
  MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
  BOT_HANDLE: 'bot.example.com',
  BOT_APP_PASSWORD: 'pw',
  PUBLIC_URL: 'https://weirwood.example.com/',
  WINDOW_OPENS: '2027-01-01T00:00:00Z',
  WINDOW_CLOSES: '2027-01-08T00:00:00Z',
  DELETE_BY: '2027-06-30T00:00:00Z',
}

describe('loadConfig', () => {
  it('loads a valid environment with defaults', () => {
    const c = loadConfig(base)
    expect(c.publicUrl).toBe('https://weirwood.example.com')
    expect(c.timezone).toBe('America/New_York')
    expect(c.port).toBe(3000)
    expect(c.metricsPort).toBe(9464)
    expect(loadConfig({ ...base, METRICS_PORT: '9999' }).metricsPort).toBe(9999)
    expect(c.dbPath).toBe('./weirwood.sqlite')
    expect(c.publishedAt).toBeNull()
    expect(c.windowOpens.toISOString()).toBe('2027-01-01T00:00:00.000Z')
  })
  it('requires MASTER_KEY of 32 bytes', () => {
    expect(() => loadConfig({ ...base, MASTER_KEY: Buffer.alloc(16).toString('base64') })).toThrow(/MASTER_KEY/)
  })
  it('requires a MASTER_KEY at all', () => {
    expect(() => loadConfig({ ...base, MASTER_KEY: undefined })).toThrow(/MASTER_KEY/)
  })
  it('defaults GRACE_ENDS to WINDOW_CLOSES + 4 days', () => {
    const c = loadConfig({ ...base, WINDOW_CLOSES: '2027-01-08T00:00:00Z' })
    expect(c.graceEnds.toISOString()).toBe('2027-01-12T00:00:00.000Z')
  })
  it('honours explicit GRACE_ENDS and PUBLISHED_AT', () => {
    const c = loadConfig({ ...base, GRACE_ENDS: '2027-01-20T00:00:00Z', PUBLISHED_AT: '2027-02-01T00:00:00Z' })
    expect(c.graceEnds.toISOString()).toBe('2027-01-20T00:00:00.000Z')
    expect(c.publishedAt?.toISOString()).toBe('2027-02-01T00:00:00.000Z')
  })
  it('requires DELETE_BY as an ISO date', () => {
    expect(loadConfig(base).deleteBy.toISOString()).toBe('2027-06-30T00:00:00.000Z')
    expect(() => loadConfig({ ...base, DELETE_BY: undefined })).toThrow(/DELETE_BY/)
    expect(() => loadConfig({ ...base, DELETE_BY: 'someday' })).toThrow(/DELETE_BY/)
  })
  it('rejects a non-integer port without echoing the value', () => {
    expect(() => loadConfig({ ...base, PORT: 'secret-ish' })).toThrow(/^PORT must be an integer$/)
  })
  it('validates TIMEZONE, the two ports and PUBLIC_URL, naming only the variable', () => {
    expect(() => loadConfig({ ...base, TIMEZONE: 'Mars/Olympus_Mons' })).toThrow(/^TIMEZONE must be an IANA time zone$/)
    expect(loadConfig({ ...base, TIMEZONE: 'Europe/London' }).timezone).toBe('Europe/London')
    expect(() => loadConfig({ ...base, PORT: '8080', METRICS_PORT: '8080' })).toThrow(/^METRICS_PORT must differ from PORT$/)
    expect(() => loadConfig({ ...base, PUBLIC_URL: 'http://weirwood.example.com' })).toThrow(/^PUBLIC_URL must be https/)
    expect(() => loadConfig({ ...base, PUBLIC_URL: 'not a url secret' })).toThrow(/^PUBLIC_URL must be a URL$/)
    expect(loadConfig({ ...base, PUBLIC_URL: 'http://localhost:3000/' }).publicUrl).toBe('http://localhost:3000')
  })
  it('rejects unparseable dates without echoing the value', () => {
    expect(() => loadConfig({ ...base, WINDOW_OPENS: 'next tuesday' })).toThrow(/WINDOW_OPENS/)
  })
})
