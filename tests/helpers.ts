/** Run fn and return everything it wrote to stdout. */
export function captureStdout(fn: () => void): string {
  const orig = process.stdout.write
  let out = ''
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()
    return true
  }) as typeof process.stdout.write
  try {
    fn()
  } finally {
    process.stdout.write = orig
  }
  return out
}

import { Keyring } from '../src/crypto.js'

/** A Keyring over a deterministic master key (fill byte selects the key). */
export function testKeyring(fill = 7): Keyring {
  return new Keyring(Buffer.alloc(32, fill))
}

import type Database from 'better-sqlite3'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../src/db/index.js'

/** A fresh in-memory database with the full schema. */
export function tempDb(): Database.Database {
  return openDb(':memory:')
}

/** A file-backed database in a fresh temp dir (WAL, real files). Caller may rm `dir`. */
export function tempDbFile(): { db: Database.Database; path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'weirwood-'))
  const path = join(dir, 't.db')
  return { db: openDb(path), path, dir }
}

const pReading = (tag: string) => ({ meaning: `${tag} meaning`, reasoning: `${tag} reasoning`, wouldMoveIt: `${tag} moves`, feeling: `${tag} feeling` })

/** A well-formed coder reading (coding.md "reading"), for model fakes and derived fixtures. */
export function testReading(over: Record<string, unknown> = {}) {
  return {
    doom: pReading('doom'),
    foom: pReading('foom'),
    zoo: pReading('zoo'),
    wrongAboutWhy: 'would most like to be wrong about doom',
    goodOutcome: 'a good outcome is shared abundance',
    stimulus: { firstFeeling: 'awe first', sinceThen: 'more unease since', stillMath: 'still mathematics' },
    ownEdgyTake: 'thinks most evals are theatre',
    cardReasons: [{ cardId: 'c02', reason: 'welfare talk is partly real' }],
    shouldHaveAsked: 'about their kids',
    beingInterviewed: 'enjoyed it, felt heard',
    forParticipant: 'You hold a low p(doom) lightly.',
    ...over,
  }
}
