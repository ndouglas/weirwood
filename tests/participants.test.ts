import { describe, expect, it } from 'vitest'
import { AlreadyParticipating, Participants, pidTag } from '../src/store/participants.js'
import { testKeyring, tempDb } from './helpers.js'

const DID = 'did:plc:canarydid123'
const CONVO = 'convo-canary-456'

function setup() {
  const db = tempDb()
  return { db, p: new Participants(db, testKeyring()) }
}

describe('Participants', () => {
  it('create then byDid round-trips', () => {
    const { p } = setup()
    const a = p.create(DID, CONVO, 1000)
    expect(a.id).toMatch(/^[0-9a-f]{32}$/)
    expect(a.section).toBe('awaiting_intake')
    expect(p.byDid(DID)?.id).toBe(a.id)
    expect(p.byDid('did:plc:other')).toBeNull()
    expect(p.did(a.id)).toBe(DID)
    expect(p.convoId(a.id)).toBe(CONVO)
  })

  it('stores neither the DID nor the convo id in the raw row', () => {
    const { db, p } = setup()
    p.create(DID, CONVO, 1000)
    const id = p.byDid(DID)!.id
    p.setIntake(id, { note: 'intake-canary' }, false)
    p.setFields(id, { pDoom: 0.3 })
    const row = db.prepare('SELECT * FROM participants').get() as Record<string, unknown>
    for (const v of Object.values(row)) {
      const bytes = Buffer.isBuffer(v) ? v : Buffer.from(String(v))
      for (const canary of [DID, CONVO, 'intake-canary']) expect(bytes.includes(Buffer.from(canary))).toBe(false)
    }
  })

  it('rejects a second create for the same DID', () => {
    const { p } = setup()
    p.create(DID, CONVO, 1000)
    expect(() => p.create(DID, 'other', 2000)).toThrow(AlreadyParticipating)
  })

  it('discard removes the row and dependent rows, and allows starting again', () => {
    const { db, p } = setup()
    const a = p.create(DID, CONVO, 1000)
    db.prepare("INSERT INTO turns (participant_id, role, section, sealed, at) VALUES (?, 'user', 'warmup', x'00', 1)").run(a.id)
    db.prepare("INSERT INTO tokens (hash, participant_id, kind, expires_at) VALUES ('h', ?, 'consent', 9)").run(a.id)
    p.discard(a.id)
    expect(p.byDid(DID)).toBeNull()
    expect((db.prepare('SELECT COUNT(*) AS n FROM turns WHERE participant_id = ?').get(a.id) as { n: number }).n).toBe(0)
    expect((db.prepare('SELECT COUNT(*) AS n FROM tokens').get() as { n: number }).n).toBe(0)
    expect(() => p.create(DID, CONVO, 3000)).not.toThrow()
  })

  it('stores intake, merges fields, sets section/tier/touch', () => {
    const { p } = setup()
    const a = p.create(DID, CONVO, 1000)
    p.setIntake(a.id, { q: ['a', 'b'] }, true)
    expect(p.intake(a.id)).toEqual({ q: ['a', 'b'] })
    p.setFields(a.id, { pDoom: 0.2, cardRatings: { c1: 3 } })
    p.setFields(a.id, { pFoom: 'declined', cardRatings: { c2: 5 } })
    expect(p.fields(a.id)).toEqual({ pDoom: 0.2, pFoom: 'declined', cardRatings: { c1: 3, c2: 5 } })
    p.setSection(a.id, 'outlook')
    p.touch(a.id, 5000)
    p.setTier(a.id, 'idgaf', true)
    const g = p.get(a.id)
    expect(g).toMatchObject({ section: 'outlook', isAgent: true, tier: 'idgaf', credit: true, lastActiveAt: 5000, queued: false, dealt: [] })
    expect(() => p.setTier(a.id, 'quotes', true)).toThrow()
  })

  it('listByState filters', () => {
    const { p } = setup()
    const a = p.create('did:plc:a', 'c', 1)
    p.create('did:plc:b', 'c', 2)
    p.setSection(a.id, 'warmup')
    expect(p.listByState({ sections: ['warmup'] }).map((x) => x.id)).toEqual([a.id])
    expect(p.listByState()).toHaveLength(2)
    expect(p.listByState({ sections: [] })).toEqual([])
  })

  it('wrapped key is bound to the participant id', () => {
    const { db, p } = setup()
    const a = p.create('did:plc:a', 'c', 1)
    const b = p.create('did:plc:b', 'c', 2)
    const wa = (db.prepare('SELECT wrapped_key FROM participants WHERE id = ?').get(a.id) as { wrapped_key: Buffer }).wrapped_key
    db.prepare('UPDATE participants SET wrapped_key = ? WHERE id = ?').run(wa, b.id)
    expect(() => p.dataKey(b.id)).toThrow()
  })

  it('pidTag is a short prefix of the id', () => {
    expect(pidTag('0123456789abcdef0123456789abcdef')).toBe('01234567')
  })
})
