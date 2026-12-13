import { describe, expect, it } from 'vitest'
import { Budget, costUsd } from '../src/budget.js'
import { Participants } from '../src/store/participants.js'
import { tempDb, testKeyring } from './helpers.js'

const U = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 }

function setup() {
  const db = tempDb()
  const p = new Participants(db, testKeyring())
  const a = p.create('did:plc:a', 'c1', 1000)
  return { db, p, a, b: new Budget(db, { timezone: 'America/New_York' }) }
}

describe('costUsd', () => {
  it('prices input, output, cache reads', () => {
    expect(costUsd({ ...U, input_tokens: 1e6 })).toBe(4)
    expect(costUsd({ ...U, output_tokens: 1e6 })).toBe(20)
    expect(costUsd({ ...U, cache_read_input_tokens: 1e6 })).toBeCloseTo(0.2, 10)
  })
  it('prices cache writes by TTL', () => {
    expect(costUsd({ ...U, cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 0 } })).toBe(5)
    expect(costUsd({ ...U, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1e6 } })).toBe(8)
  })
  it('prices a bare cache_creation_input_tokens at the 1h rate and ignores unknown fields', () => {
    const u = { ...U, cache_creation_input_tokens: 1e6, service_tier: 'standard' } as Parameters<typeof costUsd>[0]
    expect(costUsd(u)).toBe(8)
  })
  it('does not double count when the breakdown is present', () => {
    const u = {
      ...U,
      cache_creation_input_tokens: 1e6,
      cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 0 },
    } as Parameters<typeof costUsd>[0]
    expect(costUsd(u)).toBe(5)
  })
})

describe('Budget', () => {
  const noon = Date.parse('2026-12-14T17:00:00Z') // 12:00 EST

  it('closes to new interviews at 85% of total', () => {
    const { b, a } = setup()
    b.record(a.id, 254.99, noon)
    expect(b.status(noon).acceptingNew).toBe(true)
    b.record(a.id, 0.01, noon)
    expect(b.status(noon).acceptingNew).toBe(false)
    expect(b.status(noon).totalUsd).toBeCloseTo(255, 6)
  })

  it('daily cap closes at $100 and reopens after local midnight', () => {
    const { b, a } = setup()
    const late = Date.parse('2026-12-15T04:59:00Z') // 23:59 EST on the 14th
    b.record(a.id, 100, late)
    expect(b.status(late).dailyOpen).toBe(false)
    expect(b.status(late).todayUsd).toBe(100)
    const after = Date.parse('2026-12-15T05:00:00Z') // 00:00 EST on the 15th
    expect(b.status(after).dailyOpen).toBe(true)
    expect(b.status(after).todayUsd).toBe(0)
    expect(b.status(after).totalUsd).toBe(100)
  })

  it('tracks per-participant ceilings', () => {
    const { b, a, p } = setup()
    b.record(a.id, 5.99, noon)
    expect(b.participant(a.id, false)).toMatchObject({ shouldWrapUp: false, atCeiling: false, ceiling: 10 })
    b.record(a.id, 0.01, noon)
    expect(b.participant(a.id, false).shouldWrapUp).toBe(true)
    expect(p.get(a.id)!.spentUsd).toBeCloseTo(6, 6)
    b.record(a.id, 4, noon)
    expect(b.participant(a.id, false).atCeiling).toBe(true)

    const g = p.create('did:plc:g', 'c2', 1000)
    b.record(g.id, 4, noon)
    expect(b.participant(g.id, true)).toMatchObject({ atCeiling: true, ceiling: 4, shouldWrapUp: true })
  })

  it('keeps ledger after the participant is discarded', () => {
    const { b, a, db } = setup()
    b.record(a.id, 3, noon)
    db.prepare('DELETE FROM participants WHERE id = ?').run(a.id)
    expect(b.status(noon).totalUsd).toBe(3)
  })

  it('record is atomic and nests inside an outer transaction', () => {
    const { b, a, db } = setup()
    expect(() =>
      db.transaction(() => {
        b.record(a.id, 2, noon)
        throw new Error('boom')
      })(),
    ).toThrow()
    expect(b.status(noon).totalUsd).toBe(0)
    expect(b.participant(a.id, false).spent).toBe(0)
    db.transaction(() => b.record(a.id, 2, noon))()
    expect(b.status(noon).totalUsd).toBe(2)
    expect(b.participant(a.id, false).spent).toBe(2)
  })

  it('reports alert thresholds crossed', () => {
    const { b } = setup()
    expect(b.crossedAlertThresholds(100, 140)).toEqual([])
    expect(b.crossedAlertThresholds(100, 160)).toEqual([0.5])
    expect(b.crossedAlertThresholds(150, 160)).toEqual([])
    expect(b.crossedAlertThresholds(140, 160)).toEqual([0.5])
    expect(b.crossedAlertThresholds(0, 280)).toEqual([0.5, 0.75, 0.9])
    expect(b.crossedAlertThresholds(150, 150)).toEqual([])
  })
})
