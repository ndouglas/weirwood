import { describe, expect, it } from 'vitest'
import { Keyring } from '../src/crypto.js'
import { testKeyring } from './helpers.js'

describe('Keyring', () => {
  it('round-trips seal/open', () => {
    const k = testKeyring()
    const { dek, wrapped } = k.newDataKey('p1')
    const sealed = k.seal(dek, 'hello wörld', 'turn:1')
    expect(k.open(k.unwrap(wrapped, 'p1'), sealed, 'turn:1')).toBe('hello wörld')
  })

  it('open with wrong aad throws, without leaking plaintext', () => {
    const k = testKeyring()
    const { dek } = k.newDataKey('p1')
    const sealed = k.seal(dek, 'secret-canary', 'a')
    let msg = ''
    try {
      k.open(dek, sealed, 'b')
    } catch (e) {
      msg = String(e)
    }
    expect(msg).not.toBe('')
    expect(msg).not.toContain('secret-canary')
  })

  it('unwrap under a different master throws', () => {
    const { wrapped } = testKeyring(1).newDataKey('p1')
    expect(() => testKeyring(2).unwrap(wrapped, 'p1')).toThrow()
  })

  it('unwrap with a different aad throws', () => {
    const k = testKeyring()
    const { wrapped } = k.newDataKey('p1')
    expect(() => k.unwrap(wrapped, 'p2')).toThrow()
  })

  it('open rejects truncated input', () => {
    const k = testKeyring()
    const { dek } = k.newDataKey('p1')
    expect(() => k.open(dek, Buffer.alloc(10), 'a')).toThrow()
  })

  it('lookupHash is stable across instances and differs per master', () => {
    expect(testKeyring(1).lookupHash('did:plc:x')).toBe(testKeyring(1).lookupHash('did:plc:x'))
    expect(testKeyring(1).lookupHash('did:plc:x')).not.toBe(testKeyring(2).lookupHash('did:plc:x'))
    expect(testKeyring(1).lookupHash('did:plc:x')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('sealed output omits the plaintext and is non-deterministic', () => {
    const k = testKeyring()
    const { dek } = k.newDataKey('p1')
    const sealed = k.seal(dek, 'plaintext-canary', 'a')
    expect(sealed.includes(Buffer.from('plaintext-canary'))).toBe(false)
    expect(k.seal(dek, 'plaintext-canary', 'a').equals(sealed)).toBe(false)
  })

  it('rejects a master key that is not 32 bytes', () => {
    expect(() => new Keyring(Buffer.alloc(16))).toThrow()
  })
})
