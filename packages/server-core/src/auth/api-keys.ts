import { createHash } from 'node:crypto'

/**
 * The stored form of an api key (security review C1): the SHA-256 in hex. A key is a long-lived credential that is looked up by its value,
 * so the hash is not salted (a lookup needs the same value every time); a generated key has 190 bits and no one can guess it from its hash.
 * A key that an administrator chooses should be as random: a short one can be guessed from the hash by anyone who can read it.
 */
export function hashApiKey(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex')
}
