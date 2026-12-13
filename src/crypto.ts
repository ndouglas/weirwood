import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto'

const IV_LEN = 12
const TAG_LEN = 16
const KEY_LEN = 32

function subkey(master: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, KEY_LEN))
}

/** AES-256-GCM; layout is iv(12) || tag(16) || ciphertext. */
function sealRaw(key: Buffer, plaintext: Buffer, aad: Buffer): Buffer {
  const iv = randomBytes(IV_LEN)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(aad)
  const ct = Buffer.concat([c.update(plaintext), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), ct])
}

function openRaw(key: Buffer, sealed: Buffer, aad: Buffer): Buffer {
  if (sealed.length < IV_LEN + TAG_LEN) throw new Error('decryption failed')
  try {
    const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_LEN))
    d.setAAD(aad)
    d.setAuthTag(sealed.subarray(IV_LEN, IV_LEN + TAG_LEN))
    return Buffer.concat([d.update(sealed.subarray(IV_LEN + TAG_LEN)), d.final()])
  } catch {
    // Deliberately drop the underlying error: no detail, no content.
    throw new Error('decryption failed')
  }
}

export class Keyring {
  private readonly wrapKey: Buffer
  private readonly lookupKey: Buffer

  constructor(masterKey: Buffer) {
    if (masterKey.length !== KEY_LEN) throw new Error('master key must be 32 bytes')
    this.wrapKey = subkey(masterKey, 'weirwood-wrap')
    this.lookupKey = subkey(masterKey, 'weirwood-lookup')
  }

  /** The wrapped DEK is bound to `aad` (the participant id), so it cannot be swapped between rows. */
  newDataKey(aad: string): { dek: Buffer; wrapped: Buffer } {
    const dek = randomBytes(KEY_LEN)
    return { dek, wrapped: sealRaw(this.wrapKey, dek, Buffer.from(aad, 'utf8')) }
  }

  unwrap(wrapped: Buffer, aad: string): Buffer {
    return openRaw(this.wrapKey, wrapped, Buffer.from(aad, 'utf8'))
  }

  seal(dek: Buffer, plaintext: string, aad: string): Buffer {
    return sealRaw(dek, Buffer.from(plaintext, 'utf8'), Buffer.from(aad, 'utf8'))
  }

  open(dek: Buffer, sealed: Buffer, aad: string): string {
    return openRaw(dek, sealed, Buffer.from(aad, 'utf8')).toString('utf8')
  }

  lookupHash(did: string): string {
    return createHmac('sha256', this.lookupKey).update(did).digest('hex')
  }
}
