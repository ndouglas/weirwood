// One-time links. Only the sha256 of a token is stored, so a copy of the database cannot be turned
// into working links. A token is bound to a participant and a kind, expires after 24 h, and is
// consumed by a single DELETE ... RETURNING, so two simultaneous POSTs cannot both succeed.
// Tokens live in a table with ON DELETE CASCADE, so discarding a participant removes them.

import type Database from 'better-sqlite3'
import { createHash, randomBytes } from 'node:crypto'

export type TokenKind = 'intake' | 'consent' | 'approve'
export const TOKEN_TTL_MS = 24 * 60 * 60 * 1000
/** 32 random bytes in base64url. Anything else cannot be one of ours, so it is rejected before any lookup. */
export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/

const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex')

export class Tokens {
  constructor(private readonly db: Database.Database) {}

  /** A fresh token. Earlier tokens of the same kind for this participant stop working. */
  issue(pid: string, kind: TokenKind, now: number): string {
    const token = randomBytes(32).toString('base64url')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM tokens WHERE participant_id = ? AND kind = ?').run(pid, kind)
      this.db.prepare('DELETE FROM tokens WHERE expires_at <= ?').run(now)
      this.db.prepare('INSERT INTO tokens (hash, participant_id, kind, expires_at) VALUES (?, ?, ?, ?)').run(hashOf(token), pid, kind, now + TOKEN_TTL_MS)
    })()
    return token
  }

  /** The participant a live token belongs to, consuming the token. */
  redeem(token: string, kind: TokenKind, now: number): string | null {
    if (!TOKEN_SHAPE.test(token)) return null
    const r = this.db
      .prepare('DELETE FROM tokens WHERE hash = ? AND kind = ? AND expires_at > ? RETURNING participant_id')
      .get(hashOf(token), kind, now) as { participant_id: string } | undefined
    return r?.participant_id ?? null
  }

  /** As redeem, but leaves the token usable (for rendering the page). */
  peek(token: string, kind: TokenKind, now: number): string | null {
    if (!TOKEN_SHAPE.test(token)) return null
    const r = this.db
      .prepare('SELECT participant_id FROM tokens WHERE hash = ? AND kind = ? AND expires_at > ?')
      .get(hashOf(token), kind, now) as { participant_id: string } | undefined
    return r?.participant_id ?? null
  }

  /** Kill every live token of this kind for the participant (e.g. approve links after a tier change). */
  revoke(pid: string, kind: TokenKind): void {
    this.db.prepare('DELETE FROM tokens WHERE participant_id = ? AND kind = ?').run(pid, kind)
  }
}

/** The Loop's `linkFor` (Task 10): `${baseUrl}/${kind}/${token}`, a fresh token each call. */
export function makeLinkFor(tokens: Tokens, baseUrl: string, clock: () => number = Date.now) {
  const base = baseUrl.replace(/\/$/, '')
  return (pid: string, kind: TokenKind): string => `${base}/${kind}/${tokens.issue(pid, kind, clock())}`
}
