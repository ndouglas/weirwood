import { describe, expect, it } from 'vitest'
import { Participants } from '../src/store/participants.js'
import { makeLinkFor, Tokens, TOKEN_TTL_MS } from '../src/tokens.js'
import { tempDb, testKeyring } from './helpers.js'

function setup() {
  const db = tempDb()
  const participants = new Participants(db, testKeyring())
  const tokens = new Tokens(db)
  const pid = participants.create('did:plc:a', 'convo-a', 1000).id
  return { db, participants, tokens, pid }
}

describe('Tokens', () => {
  it('issues 32 random bytes as base64url and stores only the sha256', () => {
    const { db, tokens, pid } = setup()
    const t = tokens.issue(pid, 'intake', 1000)
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const rows = db.prepare('SELECT hash FROM tokens').all() as { hash: string }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(rows[0]!.hash).not.toContain(t)
  })

  it('redeem consumes: the second redeem is null', () => {
    const { tokens, pid } = setup()
    const t = tokens.issue(pid, 'consent', 1000)
    expect(tokens.redeem(t, 'consent', 2000)).toBe(pid)
    expect(tokens.redeem(t, 'consent', 2000)).toBeNull()
  })

  it('peek does not consume', () => {
    const { tokens, pid } = setup()
    const t = tokens.issue(pid, 'intake', 1000)
    expect(tokens.peek(t, 'intake', 2000)).toBe(pid)
    expect(tokens.peek(t, 'intake', 2000)).toBe(pid)
    expect(tokens.redeem(t, 'intake', 2000)).toBe(pid)
  })

  it('is bound to its kind', () => {
    const { tokens, pid } = setup()
    const t = tokens.issue(pid, 'intake', 1000)
    expect(tokens.peek(t, 'consent', 1000)).toBeNull()
    expect(tokens.redeem(t, 'consent', 1000)).toBeNull()
    expect(tokens.peek(t, 'intake', 1000)).toBe(pid)
  })

  it('expires after 24 h', () => {
    const { tokens, pid } = setup()
    const t = tokens.issue(pid, 'intake', 1000)
    expect(tokens.peek(t, 'intake', 1000 + TOKEN_TTL_MS - 1)).toBe(pid)
    expect(tokens.peek(t, 'intake', 1000 + TOKEN_TTL_MS)).toBeNull()
    expect(tokens.redeem(t, 'intake', 1000 + TOKEN_TTL_MS)).toBeNull()
  })

  it('issuing revokes earlier tokens of the same kind only', () => {
    const { tokens, pid } = setup()
    const a = tokens.issue(pid, 'consent', 1000)
    const other = tokens.issue(pid, 'intake', 1000)
    const b = tokens.issue(pid, 'consent', 1001)
    expect(tokens.peek(a, 'consent', 1002)).toBeNull()
    expect(tokens.peek(b, 'consent', 1002)).toBe(pid)
    expect(tokens.peek(other, 'intake', 1002)).toBe(pid)
  })

  it('rejects garbage without a lookup', () => {
    const { tokens } = setup()
    expect(tokens.peek('nope', 'intake', 1)).toBeNull()
    expect(tokens.redeem("' OR 1=1 --", 'intake', 1)).toBeNull()
  })

  it('cascades when the participant is discarded', () => {
    const { db, participants, tokens, pid } = setup()
    tokens.issue(pid, 'intake', 1000)
    tokens.issue(pid, 'consent', 1000)
    participants.discard(pid)
    expect(db.prepare('SELECT COUNT(*) AS n FROM tokens').get()).toEqual({ n: 0 })
  })

  it('makeLinkFor builds ${baseUrl}/${kind}/${token} with a live token', () => {
    const { tokens, pid } = setup()
    const link = makeLinkFor(tokens, 'https://w.example/', () => 5000)(pid, 'consent')
    const m = /^https:\/\/w\.example\/consent\/([A-Za-z0-9_-]{43})$/.exec(link)
    expect(m).not.toBeNull()
    expect(tokens.peek(m![1]!, 'consent', 5000)).toBe(pid)
  })
})
