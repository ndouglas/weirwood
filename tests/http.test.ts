import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchJson, HttpError } from '../src/http.js'

afterEach(() => vi.unstubAllGlobals())

describe('HttpError', () => {
  it('message carries only the status, never the URL or body', async () => {
    vi.stubGlobal('fetch', async () => new Response('SECRET-BODY', { status: 404 }))
    const err = (await fetchJson('https://example.test/SECRET-PATH', { retries: 0 }).catch((e: unknown) => e)) as HttpError
    expect(err).toBeInstanceOf(HttpError)
    expect(err.status).toBe(404)
    expect(err.message).toBe('HTTP 404')
    expect(JSON.stringify(err)).not.toContain('SECRET')
    expect(err).not.toHaveProperty('url')
  })
})
