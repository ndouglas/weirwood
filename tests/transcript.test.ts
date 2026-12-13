import { describe, expect, it, vi } from 'vitest'
import { captureStdout } from './helpers.js'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { Participants } from '../src/store/participants.js'
import { Transcript } from '../src/store/transcript.js'
import { tempDb, tempDbFile, testKeyring } from './helpers.js'
import type Database from 'better-sqlite3'

function setup(db: Database.Database = tempDb()) {
  const keys = testKeyring()
  const participants = new Participants(db, keys)
  const pid = participants.create('did:plc:transcriptcanary', 'convo-t', 1000).id
  return { db, pid, participants, t: new Transcript(db, participants, keys) }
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
    expect(t.redact(pid, [{ turnId: id, quote: 'Alice' }])).toEqual({ applied: 1, rejected: 0, scrubbed: true })
    expect(t.all(pid)[0]!.text).toBe('my boss [struck] said [struck] is wrong')
  })

  it('applies several spans on one turn', () => {
    const { t, pid } = setup()
    const id = t.append(pid, 'participant', 'alpha beta gamma', 'warmup', 10)
    expect(t.redact(pid, [{ turnId: id, quote: 'alpha' }, { turnId: id, quote: 'gamma' }])).toEqual({ applied: 2, rejected: 0, scrubbed: true })
    expect(t.all(pid)[0]!.text).toBe('[struck] beta [struck]')
  })

  it('counts a quote not present verbatim as rejected and changes nothing', () => {
    const { t, pid } = setup()
    const id = t.append(pid, 'participant', 'hello world', 'warmup', 10)
    expect(t.redact(pid, [{ turnId: id, quote: 'Hello' }, { turnId: id, quote: '' }])).toEqual({ applied: 0, rejected: 2, scrubbed: true })
    expect(t.all(pid)[0]!.text).toBe('hello world')
  })

  it('rejects spans targeting interviewer or system turns, unknown turns, or another participant', () => {
    const { t, pid, participants } = setup()
    const other = participants.create('did:plc:other', 'convo-o', 1).id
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
    ).toEqual({ applied: 0, rejected: 4, scrubbed: true })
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

      expect(t.redact(pid, [{ turnId: id, quote: 'struck-canary-text' }])).toEqual({ applied: 1, rejected: 0, scrubbed: true })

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

  it('gives the same result for overlapping spans in either order', () => {
    for (const order of [0, 1]) {
      const { t, pid } = setup()
      const id = t.append(pid, 'participant', 'alpha beta', 'warmup', 10)
      const spans = [{ turnId: id, quote: 'beta' }, { turnId: id, quote: 'alpha beta' }]
      expect(t.redact(pid, order ? spans.reverse() : spans)).toEqual({ applied: 2, rejected: 0, scrubbed: true })
      expect(t.all(pid)[0]!.text).toBe('[struck]')
    }
  })

  it('merges partially overlapping and adjacent ranges into one marker', () => {
    const { t, pid } = setup()
    const id = t.append(pid, 'participant', 'abcdef ghi', 'warmup', 10)
    t.redact(pid, [{ turnId: id, quote: 'abcd' }, { turnId: id, quote: 'cdef' }, { turnId: id, quote: ' ' }, { turnId: id, quote: 'ghi' }])
    expect(t.all(pid)[0]!.text).toBe('[struck]')
  })

  it('rejects the marker itself as a quote', () => {
    const { t, pid } = setup()
    const id = t.append(pid, 'participant', 'a [struck] b struck', 'warmup', 10)
    expect(t.redact(pid, [{ turnId: id, quote: '[struck]' }])).toEqual({ applied: 0, rejected: 1, scrubbed: true })
    expect(t.all(pid)[0]!.text).toBe('a [struck] b struck')
  })

  it('does not corrupt an earlier marker when a later quote is a substring of it', () => {
    const { t, pid } = setup()
    const id = t.append(pid, 'participant', 'x [struck] and secret', 'warmup', 10)
    t.redact(pid, [{ turnId: id, quote: 'secret' }, { turnId: id, quote: 'struck' }])
    expect(t.all(pid)[0]!.text).toBe('x [[struck]] and [struck]')
  })

  it('strikes the same quote in several turns', () => {
    const { t, pid } = setup()
    const a = t.append(pid, 'participant', 'Bob here', 'warmup', 10)
    const b = t.append(pid, 'participant', 'and Bob there', 'warmup', 11)
    expect(t.redact(pid, [{ turnId: a, quote: 'Bob' }, { turnId: b, quote: 'Bob' }])).toEqual({ applied: 2, rejected: 0, scrubbed: true })
    expect(t.all(pid).map((x) => x.text)).toEqual(['[struck] here', 'and [struck] there'])
  })

  it('(R16) strikes an accepted quote in interviewer echoes and other participant turns, never system turns', () => {
    const { t, pid, participants } = setup()
    const other = participants.create('did:plc:other2', 'convo-o2', 1).id
    const a = t.append(pid, 'participant', 'my boss Alice is a fraud', 'warmup', 10)
    t.append(pid, 'interviewer', 'Why do you think Alice is a fraud?', 'warmup', 11)
    t.append(pid, 'system', 'note mentioning Alice', 'warmup', 12)
    t.append(pid, 'participant', 'Alice again', 'warmup', 13)
    const o = t.append(other, 'interviewer', 'Alice elsewhere', 'warmup', 14)
    expect(t.redact(pid, [{ turnId: a, quote: 'Alice' }])).toEqual({ applied: 1, rejected: 0, scrubbed: true })
    expect(t.all(pid).map((x) => x.text)).toEqual([
      'my boss [struck] is a fraud',
      'Why do you think [struck] is a fraud?',
      'note mentioning Alice',
      '[struck] again',
    ])
    expect(t.all(other).find((x) => x.id === o)!.text).toBe('Alice elsewhere')
  })

  it('(R16) rejects a quote found only in an interviewer turn', () => {
    const { t, pid } = setup()
    const p = t.append(pid, 'participant', 'hello there', 'warmup', 10)
    const i = t.append(pid, 'interviewer', 'secret echo', 'warmup', 11)
    expect(t.redact(pid, [{ turnId: p, quote: 'secret' }, { turnId: i, quote: 'secret' }])).toEqual({ applied: 0, rejected: 2, scrubbed: true })
    expect(t.all(pid).map((x) => x.text)).toEqual(['hello there', 'secret echo'])
  })

  it('counts duplicate spans once', () => {
    const { t, pid } = setup()
    const id = t.append(pid, 'participant', 'one two', 'warmup', 10)
    const dup = { turnId: id, quote: 'one' }
    const bad = { turnId: id, quote: 'zzz' }
    expect(t.redact(pid, [dup, { ...dup }, bad, { ...bad }])).toEqual({ applied: 1, rejected: 1, scrubbed: true })
  })

  it('runs VACUUM then a TRUNCATE checkpoint, in that order, after rewriting', () => {
    const { t, pid, db } = setup()
    const id = t.append(pid, 'participant', 'abc', 'warmup', 10)
    const calls: string[] = []
    const exec = db.exec.bind(db)
    const pragma = db.pragma.bind(db)
    vi.spyOn(db, 'exec').mockImplementation((sql: string) => (calls.push(sql), exec(sql)))
    vi.spyOn(db, 'pragma').mockImplementation(((sql: string) => (calls.push(sql), pragma(sql))) as typeof db.pragma)
    t.redact(pid, [{ turnId: id, quote: 'abc' }])
    expect(calls).toEqual(['VACUUM', 'wal_checkpoint(TRUNCATE)'])
  })

  it('does not VACUUM when nothing was applied', () => {
    const { t, pid, db } = setup()
    const id = t.append(pid, 'participant', 'abc', 'warmup', 10)
    const spy = vi.spyOn(db, 'exec')
    t.redact(pid, [{ turnId: id, quote: 'zzz' }])
    expect(spy).not.toHaveBeenCalled()
  })

  it('retries a busy checkpoint, then reports scrubbed false with a content-free event instead of throwing', () => {
    const { t, pid, db } = setup()
    const id = t.append(pid, 'participant', 'abc-canary', 'warmup', 10)
    const pragma = vi.spyOn(db, 'pragma').mockImplementation((() => [{ busy: 1, log: 0, checkpointed: 0 }]) as unknown as typeof db.pragma)
    let result: ReturnType<Transcript['redact']> | undefined
    const out = captureStdout(() => {
      result = t.redact(pid, [{ turnId: id, quote: 'abc-canary' }])
    })
    expect(result).toEqual({ applied: 1, rejected: 0, scrubbed: false })
    expect(pragma).toHaveBeenCalledTimes(3)
    expect(out).toContain('scrub_incomplete')
    expect(out).not.toContain('canary')
    pragma.mockRestore()
    expect(t.all(pid)[0]!.text).toBe('[struck]')
  })

  it('succeeds when a busy checkpoint clears on retry', () => {
    const { t, pid, db } = setup()
    const id = t.append(pid, 'participant', 'abc', 'warmup', 10)
    let n = 0
    vi.spyOn(db, 'pragma').mockImplementation((() => [{ busy: n++ < 1 ? 1 : 0 }]) as unknown as typeof db.pragma)
    expect(t.redact(pid, [{ turnId: id, quote: 'abc' }]).scrubbed).toBe(true)
  })

  it('refuses to run inside a transaction and rewrites nothing', () => {
    const { t, pid, db } = setup()
    const id = t.append(pid, 'participant', 'abc', 'warmup', 10)
    expect(() => db.transaction(() => t.redact(pid, [{ turnId: id, quote: 'abc' }]))()).toThrow('redact must not run inside a transaction')
    expect(t.all(pid)[0]!.text).toBe('abc')
  })
})
