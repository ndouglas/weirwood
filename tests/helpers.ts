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
