import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { Participants } from '../src/store/participants.js'
import { Transcript } from '../src/store/transcript.js'
import { tempDb, tempDbFile, testKeyring } from './helpers.js'
import type Database from 'better-sqlite3'

function setup(db: Database.Database = tempDb()) {
  const keys = testKeyring()
  const participants = new Participants(db, keys)
  const pid = participants.create('did:plc:transcriptcanary', 'convo-t', 1000).id
  return { db, pid, t: new Transcript(db, participants, keys) }
}

describe('Transcript', () => {
  it('appends and reads back in order, including system turns', () => {
    const { t, pid } = setup()
    const a = t.append(pid, 'interviewer', 'hello', 'warmup', 10)
    const b = t.append(pid, 'participant', 'hi there', 'warmup', 11)
    const c = t.append(pid, 'system', 'note', 'warmup', 12)
    expect(b).toBeGreaterThan(a)
    expect(t.all(pid)).toEqual([
      { id: a, role: 'interviewer', text: 'hello', section: 'warmup', at: 10 },
      { id: b, role: 'participant', text: 'hi there', section: 'warmup', at: 11 },
      { id: c, role: 'system', text: 'note', section: 'warmup', at: 12 },
    ])
  })

  it('stores text sealed, not plaintext', () => {
    const { t, pid, db } = setup()
    t.append(pid, 'participant', 'plain-canary-text', 'warmup', 10)
    const row = db.prepare('SELECT sealed FROM turns').get() as { sealed: Buffer }
    expect(row.sealed.includes(Buffer.from('plain-canary-text'))).toBe(false)
  })

  it('redact replaces every verbatim occurrence with [struck]', () => {
    const { t, pid } = setup()
    const id = t.append(pid, 'participant', 'my boss Alice said Alice is wrong', 'warmup', 10)
    expect(t.redact(pid, [{ turnId: id, quote: 'Alice' }])).toEqual({ applied: 1, rejected: 0 })
    expect(t.all(pid)[0]!.text).toBe('my boss [struck] said [struck] is wrong')
  })

  it('applies several spans on one turn', () => {
    const { t, pid } = setup()
    const id = t.append(pid, 'participant', 'alpha beta gamma', 'warmup', 10)
    expect(t.redact(pid, [{ turnId: id, quote: 'alpha' }, { turnId: id, quote: 'gamma' }])).toEqual({ applied: 2, rejected: 0 })
    expect(t.all(pid)[0]!.text).toBe('[struck] beta [struck]')
  })

  it('counts a quote not present verbatim as rejected and changes nothing', () => {
    const { t, pid } = setup()
    const id = t.append(pid, 'participant', 'hello world', 'warmup', 10)
    expect(t.redact(pid, [{ turnId: id, quote: 'Hello' }, { turnId: id, quote: '' }])).toEqual({ applied: 0, rejected: 2 })
    expect(t.all(pid)[0]!.text).toBe('hello world')
  })

  it('rejects spans targeting interviewer or system turns, unknown turns, or another participant', () => {
    const { t, pid, db } = setup()
    const other = new Participants(db, testKeyring()).create('did:plc:other', 'convo-o', 1).id
    const i = t.append(pid, 'interviewer', 'secret question', 'warmup', 10)
    const s = t.append(pid, 'system', 'secret note', 'warmup', 11)
    const o = t.append(other, 'participant', 'secret mine', 'warmup', 12)
    expect(
      t.redact(pid, [
        { turnId: i, quote: 'secret' },
        { turnId: s, quote: 'secret' },
        { turnId: o, quote: 'secret' },
        { turnId: 99999, quote: 'secret' },
      ]),
    ).toEqual({ applied: 0, rejected: 4 })
    expect(t.all(pid).map((x) => x.text)).toEqual(['secret question', 'secret note'])
    expect(t.all(other)[0]!.text).toBe('secret mine')
  })

  it('leaves no copy of the old sealed row in the db or -wal file after redaction', () => {
    const { db, path, dir } = tempDbFile()
    try {
      const { t, pid } = setup(db)
      const id = t.append(pid, 'participant', 'struck-canary-text and more', 'warmup', 10)
      const before = (db.prepare('SELECT sealed FROM turns WHERE id = ?').get(id) as { sealed: Buffer }).sealed
      db.pragma('wal_checkpoint(TRUNCATE)')
      // Prove the blob was really on disk before redaction.
      expect(readFileSync(path).includes(before)).toBe(true)

      expect(t.redact(pid, [{ turnId: id, quote: 'struck-canary-text' }])).toEqual({ applied: 1, rejected: 0 })

      const after = (db.prepare('SELECT sealed FROM turns WHERE id = ?').get(id) as { sealed: Buffer }).sealed
      expect(after.equals(before)).toBe(false)
      expect(readFileSync(path).includes(before)).toBe(false)
      if (existsSync(path + '-wal')) expect(readFileSync(path + '-wal').includes(before)).toBe(false)
      expect(t.all(pid)[0]!.text).toBe('[struck] and more')
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
