import { describe, expect, it } from 'vitest'
import { gate } from '../src/gate.js'

const NOW = Date.UTC(2027, 0, 3, 12)
const DAY = 24 * 60 * 60 * 1000

describe('gate', () => {
  it('accepts an account exactly 30 days old with exactly 10 posts', () => {
    expect(gate({ createdAt: new Date(NOW - 30 * DAY), postsCount: 10 }, NOW)).toBe('ok')
  })
  it('rejects an account created 29 days ago', () => {
    expect(gate({ createdAt: new Date(NOW - 29 * DAY), postsCount: 500 }, NOW)).toBe('too_new')
  })
  it('rejects an account with 9 posts', () => {
    expect(gate({ createdAt: new Date(NOW - 400 * DAY), postsCount: 9 }, NOW)).toBe('too_quiet')
  })
  it('rejects a future or invalid creation date as too new', () => {
    expect(gate({ createdAt: new Date(NOW + DAY), postsCount: 50 }, NOW)).toBe('too_new')
    expect(gate({ createdAt: new Date(Number.NaN), postsCount: 50 }, NOW)).toBe('too_new')
  })
})
