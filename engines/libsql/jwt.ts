import { sign, type KeyObject } from 'crypto'

/** Default JWT TTL: 10 years (effectively non-expiring for local dev) */
const DEFAULT_JWT_TTL_SECONDS = 10 * 365 * 24 * 60 * 60

/**
 * Create a JWT token signed with an Ed25519 private key.
 * Header: {"alg":"EdDSA","typ":"JWT"}
 * Payload: {"a":"rw","exp":...} (read-write access with expiration)
 */
export function createJwt(
  privateKey: KeyObject,
  ttlSeconds = DEFAULT_JWT_TTL_SECONDS,
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }),
  ).toString('base64url')
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds
  const payload = Buffer.from(JSON.stringify({ a: 'rw', exp })).toString(
    'base64url',
  )
  const signingInput = `${header}.${payload}`
  const signature = sign(null, Buffer.from(signingInput), privateKey).toString(
    'base64url',
  )
  return `${signingInput}.${signature}`
}
