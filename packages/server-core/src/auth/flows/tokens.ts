import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type { Collection } from 'mongodb'
import type { MongocampDatabase } from '../../database'

/**
 * Single-use tokens of the auth flows (3.0.0, plan 12 phases 24–25): e-mail verification, password reset, invitations, magic links. The
 * collection `<AUTH_PREFIX>auth_tokens` holds the SHA-256 of a token (never the token), its kind, the e-mail address and user it is
 * for, and its expiry (TTL index). A token is consumed atomically: two requests with the same token cannot both succeed.
 */

export type AuthTokenKind = 'verify' | 'reset' | 'invite' | 'magic'

export interface AuthTokenDocument {
  /** SHA-256 of the token. */
  _id: string
  kind: AuthTokenKind
  email: string
  userId?: string
  /** Roles of an invitation. */
  roles?: string[]
  createdAt: Date
  expiresAt: Date
  usedAt?: Date
  /** Phase 25: the SHA-256 of the 6-digit code of a magic link and the failed attempts. */
  codeHash?: string
  attempts?: number
}

export const AuthTokensCollection = 'auth_tokens'

export function hashAuthToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * The stored form of a 6-digit code: an HMAC with the secret of the server (`AUTH_SECRET`), over the token it belongs to and the address.
 * A plain SHA-256 of `<email>:<code>` would fall to 10^6 guesses for anyone who can read the document (security review SC1). The secret
 * is persisted with the configuration of the same database, so this protects against a reader of this collection alone (an explicit
 * grant, a copy of it), not against one of the whole database. A code issued before this change does not fit any more (it lives 15 minutes at most).
 */
export function hashAuthCode(secret: string, tokenId: string, email: string, code: string): string {
  return createHmac('sha256', secret).update(`magic-code\u0000${tokenId}\u0000${email}\u0000${code}`, 'utf8').digest('hex')
}

export class AuthTokenStore {
  constructor(private readonly database: MongocampDatabase, private readonly secret: () => string, private readonly now: () => number = Date.now) {}

  get collection(): Collection<AuthTokenDocument> {
    return this.database.db().collection<AuthTokenDocument>(this.database.internalCollectionName(AuthTokensCollection))
  }

  async createIndexes(): Promise<void> {
    await this.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    await this.collection.createIndex({ email: 1, kind: 1 })
  }

  /** A new token (and with `code` a 6-digit code for the same entry). Earlier unused tokens of the kind for the address end. */
  async issue(kind: AuthTokenKind, target: { email: string, userId?: string | undefined, roles?: string[] | undefined }, durationMillis: number, options: { code?: boolean } = {}): Promise<{ token: string, code?: string, expiresAt: Date }> {
    const now = new Date(this.now())
    await this.collection.updateMany({ email: target.email, kind, usedAt: { $exists: false } }, { $set: { usedAt: now } })
    const token = randomBytes(32).toString('base64url')
    const code = options.code === true ? String(randomInt(0, 1_000_000)).padStart(6, '0') : undefined
    const expiresAt = new Date(now.getTime() + durationMillis)
    const id = hashAuthToken(token)
    await this.collection.insertOne({
      _id: id,
      kind,
      email: target.email,
      ...(target.userId !== undefined ? { userId: target.userId } : {}),
      ...(target.roles !== undefined ? { roles: target.roles } : {}),
      createdAt: now,
      expiresAt,
      ...(code !== undefined ? { codeHash: hashAuthCode(this.secret(), id, target.email, code), attempts: 0 } : {}),
    })
    return { token, ...(code !== undefined ? { code } : {}), expiresAt }
  }

  /** Whether a token of the kind for the address was issued within `millis` (one mail per address and minute, against mail bombing). */
  async recentlyIssued(kind: AuthTokenKind, email: string, millis: number): Promise<boolean> {
    return (await this.collection.countDocuments({ email, kind, createdAt: { $gt: new Date(this.now() - millis) } }, { limit: 1 })) > 0
  }

  /** Uses a token once; undefined for an unknown, used, expired token or one of another kind. */
  async consume(kind: AuthTokenKind, token: string): Promise<AuthTokenDocument | undefined> {
    const now = new Date(this.now())
    const used = await this.collection.findOneAndUpdate(
      { _id: hashAuthToken(token), kind, usedAt: { $exists: false }, expiresAt: { $gt: now } },
      { $set: { usedAt: now } },
      { returnDocument: 'after' },
    )
    return used ?? undefined
  }

  /**
   * 3.0.0 (phase 25): the 6-digit code of a magic link for an address. A right code uses the token; a wrong one counts, after
   * `maxAttempts` wrong codes the token ends. The code hash includes the address, so a code of another user never matches.
   */
  async consumeCode(email: string, code: string, maxAttempts: number): Promise<AuthTokenDocument | undefined> {
    const now = new Date(this.now())
    const open = { email, kind: 'magic' as const, usedAt: { $exists: false }, expiresAt: { $gt: now } }
    // the attempt is reserved atomically first (security review): parallel wrong codes cannot pass the limit together
    const reserved = await this.collection.findOneAndUpdate(
      { ...open, codeHash: { $exists: true }, attempts: { $lt: maxAttempts } },
      { $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    )
    if (reserved === null) {
      return undefined
    }
    const expected = Buffer.from(reserved.codeHash ?? '', 'hex')
    const given = Buffer.from(hashAuthCode(this.secret(), reserved._id, email, code), 'hex')
    if (expected.length === 0 || expected.length !== given.length || !timingSafeEqual(expected, given)) {
      if ((reserved.attempts ?? 0) >= maxAttempts) {
        await this.collection.updateOne({ _id: reserved._id, usedAt: { $exists: false } }, { $set: { usedAt: now } })
      }
      return undefined
    }
    const used = await this.collection.findOneAndUpdate(
      { _id: reserved._id, usedAt: { $exists: false } },
      { $set: { usedAt: now } },
      { returnDocument: 'after' },
    )
    return used ?? undefined
  }

  /** Looks at a token without using it (the form of an invitation shows its address). */
  async peek(kind: AuthTokenKind, token: string): Promise<AuthTokenDocument | undefined> {
    const found = await this.collection.findOne({ _id: hashAuthToken(token), kind, usedAt: { $exists: false }, expiresAt: { $gt: new Date(this.now()) } })
    return found ?? undefined
  }
}
