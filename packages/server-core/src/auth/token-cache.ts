import { createHash } from 'node:crypto'
import type { Collection } from 'mongodb'
import { ConfigKeys } from '../config/definitions'
import type { ConfigStore } from '../config/store'
import type { MongocampDatabase } from '../database'
import { ErrorCodes } from '../http/error-codes'
import { MongocampError } from '../http/errors'
import type { UserInformation } from './model'

/**
 * Valid tokens and their users (`TokenCache.scala`).
 *
 * Every instance holds the tokens it issued in memory. With `AUTH_CACHE_DB` (default) the tokens are also stored in the collection
 * `<AUTH_PREFIX>token_cache` as `{ token: sha256(token), userId, validTo }`, so other instances (and restarts) know them; the memory copy
 * then lives 5 minutes. Without `AUTH_CACHE_DB` the memory copy lives `AUTH_EXPIRING_DURATION`.
 *
 * Security review: a logout, a password change or a disabled user deletes the entries of the database, but another instance would go on
 * accepting the token from its memory copy for those 5 minutes. A memory copy is checked against the database again when it is older than
 * `RevalidateMs`, so a revocation reaches every instance within that time (one query per token and period). The user of the token (roles,
 * api key, disabled) is read again at the same time, so a change made on another instance reaches the tokens here as well.
 */

/** How long a memory copy is trusted before the database is asked again (with `AUTH_CACHE_DB`). */
export const RevalidateMs = 15_000
/**
 * How long a memory copy may be trusted when the database cannot be read (security review N3): a revoked token does not live on for as
 * long as the errors last. After it the token is refused with 503, and taken again when the database answers.
 */
export const StaleLimitMs = 60_000

/** How long the user of a revalidation is shared by the tokens of the same user (a local change clears it at once). */
export const UserCacheMs = 5_000

export const TokenCacheKeys = { token: 'token', validTo: 'validTo', userId: 'userId', sessionId: 'sessionId' } as const

/** The database holds the SHA-256 of a token, not the token: whoever can read the collection cannot use the tokens. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

// 2.0.0: only the hash; entries that hold the token itself (Scala server, before 1.9.2) are not found anymore
function tokenFilter(token: string) {
  return { [TokenCacheKeys.token]: hashToken(token) }
}

interface MemoryEntry {
  user: UserInformation
  expiresAt: number
  /** When the entry was read from or written to the database last (the revalidation of `RevalidateMs`). */
  checkedAt: number
  /** The session of the token (3.0.0, `AUTH_SESSIONS`). */
  sessionId?: string
  /** The user the entry is indexed under (`TokenCache.byUser`). */
  userId: string
}

export interface TokenCacheOptions {
  /** Most tokens in memory; the least recently used is dropped first (it costs one database lookup on its next use, and ends the token without `AUTH_CACHE_DB`). */
  maxEntries?: number
  /** How often expired entries are removed from memory. */
  sweepIntervalMs?: number
}

const memoryDurationWithDatabase = 5 * 60_000
export const DefaultMaxEntries = 100_000
export const DefaultSweepIntervalMs = 60_000

function addTo(index: Map<string, Set<string>>, key: string, token: string): void {
  const tokens = index.get(key)
  if (tokens) {
    tokens.add(token)
  }
  else {
    index.set(key, new Set([token]))
  }
}

function removeFrom(index: Map<string, Set<string>>, key: string | undefined, token: string): void {
  const tokens = key === undefined ? undefined : index.get(key)
  if (key !== undefined && tokens) {
    tokens.delete(token)
    if (tokens.size === 0) {
      index.delete(key)
    }
  }
}

export class TokenCache {
  // insertion order is the order of use (a hit moves the entry to the end), the first entry is the least recently used
  private readonly memory = new Map<string, MemoryEntry>()
  // secondary indexes of `memory`, changed only by memorySet / memoryRemove
  private readonly byUser = new Map<string, Set<string>>()
  private readonly bySession = new Map<string, Set<string>>()
  private sweepTimer: ReturnType<typeof setInterval> | undefined
  private closed = false
  // tokens that were replaced by a refresh: token -> epoch millis from which they are no longer valid
  private readonly superseded = new Map<string, number>()
  // users read for a revalidation, shared by all tokens of a user: userId -> user and the end of its lifetime
  private readonly users = new Map<string, { user: UserInformation | undefined, until: number }>()

  // reads of a user in progress, shared by the concurrent revalidations of its tokens
  private readonly inflight = new Map<string, Promise<UserInformation | undefined>>()
  // first loads of a token in progress (token -> user), and a counter of the invalidations of users and sessions that a load compares
  private readonly loading = new Map<string, Promise<UserInformation | undefined>>()
  private invalidations = 0
  // reads of a user for first loads in progress, shared by the concurrent first loads of its tokens; never kept after the read (no TTL)
  private readonly firstReads = new Map<string, Promise<UserInformation | undefined>>()

  constructor(
    private readonly database: MongocampDatabase,
    private readonly config: ConfigStore,
    /** Reads the current user of a token that is only known to the database. */
    private readonly findUser: (userId: string) => Promise<UserInformation | undefined>,
    private readonly now: () => number = Date.now,
    private readonly options: TokenCacheOptions = {},
  ) {}

  /** Stops the sweep of expired entries. */
  close(): void {
    this.closed = true
    clearInterval(this.sweepTimer)
    this.sweepTimer = undefined
  }

  private get useDatabase(): boolean {
    return this.config.boolean(ConfigKeys.AuthCacheDb)
  }

  get collection(): Collection {
    return this.database.db().collection(this.database.internalCollectionName('token_cache'))
  }

  private get memoryDuration(): number {
    return this.useDatabase ? memoryDurationWithDatabase : this.config.number(ConfigKeys.AuthExpiringDuration)
  }

  /** Unique index on the token and the TTL index that lets the database remove expired entries. */
  async createIndexes(): Promise<void> {
    if (this.useDatabase) {
      await this.collection.createIndex({ [TokenCacheKeys.token]: 1 }, { unique: true })
      await this.collection.createIndex({ [TokenCacheKeys.validTo]: 1 }, { expireAfterSeconds: 1 })
      // the count of the tokens of a user (`AUTH_TOKENS_MAX_PER_USER`) and the revocation of all of them
      await this.collection.createIndex({ [TokenCacheKeys.userId]: 1, [TokenCacheKeys.validTo]: 1 })
    }
  }

  private memoryEntry(token: string): MemoryEntry | undefined {
    const entry = this.memory.get(token)
    if (!entry) {
      return undefined
    }
    if (entry.expiresAt <= this.now()) {
      this.memoryRemove(token)
      return undefined
    }
    // most recently used
    this.memory.delete(token)
    this.memory.set(token, entry)
    return entry
  }

  private memoryRemove(token: string): void {
    const entry = this.memory.get(token)
    if (entry) {
      this.memory.delete(token)
      removeFrom(this.byUser, entry.userId, token)
      removeFrom(this.bySession, entry.sessionId, token)
    }
  }

  private memoryPut(token: string, user: UserInformation, sessionId: string | undefined): void {
    this.memoryRemove(token)
    const now = this.now()
    this.memory.set(token, { user, userId: user.userId, expiresAt: now + this.memoryDuration, checkedAt: now, ...(sessionId !== undefined ? { sessionId } : {}) })
    addTo(this.byUser, user.userId, token)
    if (sessionId !== undefined) {
      addTo(this.bySession, sessionId, token)
    }
    const max = this.options.maxEntries ?? DefaultMaxEntries
    while (this.memory.size > max) {
      this.memoryRemove(this.memory.keys().next().value as string)
    }
    if (!this.closed && this.sweepTimer === undefined) {
      this.sweepTimer = setInterval(() => this.sweep(), this.options.sweepIntervalMs ?? DefaultSweepIntervalMs)
      this.sweepTimer.unref()
    }
  }

  private evictExpired(): void {
    const now = this.now()
    for (const [token, entry] of this.memory) {
      if (entry.expiresAt <= now) {
        this.memoryRemove(token)
      }
    }
  }

  /** The periodic sweep: expired entries, users and superseded tokens whose grace period ended are removed (the database is cleaned in one call). */
  private sweep(): void {
    this.evictExpired()
    const now = this.now()
    for (const [userId, hit] of this.users) {
      if (hit.until <= now) {
        this.users.delete(userId)
      }
    }
    this.invalidateTokens(this.expiredSuperseded()).catch(() => {})
  }

  private expiredSuperseded(): string[] {
    const now = this.now()
    return [...this.superseded].filter(([, end]) => end <= now).map(([token]) => token)
  }

  /** The user of a valid token, `undefined` for an unknown, expired, revoked or superseded token. */
  async validateToken(token: string): Promise<UserInformation | undefined> {
    if (await this.isSuperseded(token)) {
      return undefined
    }
    const cached = this.memoryEntry(token)
    if (!this.useDatabase) {
      return cached?.user
    }
    if (cached !== undefined) {
      return this.now() - cached.checkedAt < this.revalidateMs ? cached.user : this.revalidate(token, cached)
    }
    // concurrent first loads of one token share one read; a load that was invalidated meanwhile (token forgotten, user or session
    // changed) is not written to memory, a rejection is never shared afterwards
    const pending = this.loading.get(token)
    if (pending !== undefined) {
      return pending
    }
    const epoch = this.invalidations
    const load: Promise<UserInformation | undefined> = this.load(token, () => this.loading.get(token) === load && this.invalidations === epoch).finally(() => {
      if (this.loading.get(token) === load) {
        this.loading.delete(token)
      }
    })
    this.loading.set(token, load)
    return load
  }

  private async load(token: string, current: () => boolean): Promise<UserInformation | undefined> {
    const entry = await this.collection.findOne(tokenFilter(token))
    if (!entry) {
      return undefined
    }
    const validTo = entry[TokenCacheKeys.validTo] instanceof Date ? (entry[TokenCacheKeys.validTo] as Date).getTime() : 0
    if (validTo <= this.now()) {
      await this.collection.deleteOne({ [TokenCacheKeys.token]: entry[TokenCacheKeys.token] })
      return undefined
    }
    const user = await this.firstUser(String(entry[TokenCacheKeys.userId]))
    if (user && current()) {
      this.memoryPut(token, user, typeof entry[TokenCacheKeys.sessionId] === 'string' ? entry[TokenCacheKeys.sessionId] as string : undefined)
    }
    return user
  }

  /** Concurrent first loads of tokens of one user share one `findUser`; the read is dropped when it settles, so a later load reads again. */
  private firstUser(userId: string): Promise<UserInformation | undefined> {
    const pending = this.firstReads.get(userId)
    if (pending !== undefined) {
      return pending
    }
    const read: Promise<UserInformation | undefined> = this.findUser(userId).finally(() => {
      if (this.firstReads.get(userId) === read) {
        this.firstReads.delete(userId)
      }
    })
    this.firstReads.set(userId, read)
    return read
  }

  /**
   * A memory copy older than `RevalidateMs`: still in the database and not expired, else it was revoked (by another instance) or ended. The
   * user is read again: a deleted user ends the token, a changed one (roles, disabled) replaces the copy.
   */
  private async revalidate(token: string, cached: MemoryEntry): Promise<UserInformation | undefined> {
    let entry
    try {
      entry = await this.collection.findOne(tokenFilter(token))
    }
    catch {
      // the database is not reachable: the memory copy goes on for a while (it is asked again with the next request)
      return this.stale(cached)
    }
    const validTo = entry !== null && entry[TokenCacheKeys.validTo] instanceof Date ? (entry[TokenCacheKeys.validTo] as Date).getTime() : 0
    if (entry === null || validTo <= this.now()) {
      this.memoryRemove(token)
      this.superseded.delete(token)
      return undefined
    }
    let user: UserInformation | undefined
    try {
      user = await this.cachedUser(String(entry[TokenCacheKeys.userId]))
    }
    catch {
      return this.stale(cached)
    }
    if (user === undefined) {
      this.memoryRemove(token)
      return undefined
    }
    cached.user = user
    cached.checkedAt = this.now()
    return user
  }

  /** `AUTH_REVALIDATE_DURATION`: how long a memory copy is trusted before the database is asked (0: on every call). */
  private get revalidateMs(): number {
    return Math.max(0, this.config.number(ConfigKeys.AuthRevalidateDuration))
  }

  /** The user of a memory copy that could not be revalidated: trusted for `StaleLimitMs` since the database answered last, then refused. */
  private stale(cached: MemoryEntry): UserInformation {
    if (this.now() - cached.checkedAt >= StaleLimitMs) {
      throw new MongocampError('the token could not be checked, the database is not reachable', 503, ErrorCodes.authUnavailable)
    }
    return cached.user
  }

  /** One `findUser` per user and `UserCacheMs`, however many tokens the user holds. */
  private cachedUser(userId: string): Promise<UserInformation | undefined> {
    const hit = this.users.get(userId)
    if (hit !== undefined && hit.until > this.now()) {
      return Promise.resolve(hit.user)
    }
    const pending = this.inflight.get(userId)
    if (pending !== undefined) {
      return pending
    }
    // a read of a user that was invalidated meanwhile (the inflight entry is gone or replaced) is not cached; a rejection never is
    const read: Promise<UserInformation | undefined> = this.findUser(userId).then((user) => {
      if (this.inflight.get(userId) === read) {
        this.users.set(userId, { user, until: this.now() + Math.min(UserCacheMs, this.revalidateMs) })
      }
      return user
    }).finally(() => {
      if (this.inflight.get(userId) === read) {
        this.inflight.delete(userId)
      }
    })
    this.inflight.set(userId, read)
    return read
  }

  private async isSuperseded(token: string): Promise<boolean> {
    const revokeAt = this.superseded.get(token)
    if (revokeAt === undefined) {
      return false
    }
    if (this.now() >= revokeAt) {
      await this.invalidateToken(token)
      return true
    }
    return false
  }

  /** The token stays valid for the grace period (requests on the way, concurrent clients) and is invalid afterwards. */
  async supersede(token: string, graceMillis: number): Promise<void> {
    const revokeAt = this.now() + graceMillis
    // tokens that are never presented again would stay in the map; they are invalidated, otherwise they would be valid again
    await this.invalidateTokens(this.expiredSuperseded())
    this.superseded.set(token, Math.min(this.superseded.get(token) ?? revokeAt, revokeAt))
    if (this.useDatabase) {
      // the other instances read the token from the database when their memory copy is gone
      const end = new Date(revokeAt)
      await this.collection.updateOne(
        { ...tokenFilter(token), [TokenCacheKeys.validTo]: { $gt: end } },
        { $set: { [TokenCacheKeys.validTo]: end } },
      )
    }
  }

  async invalidateToken(token: string): Promise<void> {
    this.forget(token)
    await this.collection.deleteMany(tokenFilter(token))
  }

  /** Like `invalidateToken` for many tokens, with one `deleteMany`. */
  private async invalidateTokens(tokens: string[]): Promise<void> {
    if (tokens.length === 0) {
      return
    }
    tokens.forEach(token => this.forget(token))
    await this.collection.deleteMany({ [TokenCacheKeys.token]: { $in: tokens.map(hashToken) } })
  }

  /** Removes the token from memory, the database is the caller's concern. */
  private forget(token: string): void {
    this.superseded.delete(token)
    this.loading.delete(token)
    this.memoryRemove(token)
  }

  /** Revokes the tokens of a user (password changed, user deleted). `keep` stays valid, so a user who changes the own password stays logged in. */
  async invalidateUserTokens(userId: string, keep?: string): Promise<void> {
    this.users.delete(userId)
    this.inflight.delete(userId)
    this.firstReads.delete(userId)
    this.invalidations++
    for (const token of this.tokensOfUser(userId)) {
      if (token !== keep) {
        this.forget(token)
      }
    }
    if (this.useDatabase) {
      const filter = keep
        ? { [TokenCacheKeys.userId]: userId, [TokenCacheKeys.token]: { $ne: hashToken(keep) } }
        : { [TokenCacheKeys.userId]: userId }
      await this.collection.deleteMany(filter)
    }
  }

  /** A token holds a copy of its user (roles, api key) from the login; it is replaced when the user is changed. */
  refreshUserTokens(user: UserInformation): void {
    this.users.delete(user.userId)
    this.inflight.delete(user.userId)
    this.firstReads.delete(user.userId)
    this.invalidations++
    // only the copy of the user is replaced: the token keeps its lifetime (expiresAt) and session, a change of the user never extends it
    for (const token of this.tokensOfUser(user.userId)) {
      const entry = this.memory.get(token)
      if (entry !== undefined) {
        entry.user = user
      }
    }
  }

  /** The unexpired tokens of a user in memory, from the index. */
  private tokensOfUser(userId: string): string[] {
    const now = this.now()
    const tokens: string[] = []
    for (const token of [...this.byUser.get(userId) ?? []]) {
      if ((this.memory.get(token)?.expiresAt ?? 0) <= now) {
        this.memoryRemove(token)
      }
      else {
        tokens.push(token)
      }
    }
    return tokens
  }

  async saveToken(token: string, user: UserInformation, sessionId?: string): Promise<void> {
    this.memoryPut(token, user, sessionId)
    if (this.useDatabase) {
      await this.collection.insertOne({
        [TokenCacheKeys.token]: hashToken(token),
        [TokenCacheKeys.userId]: user.userId,
        ...(sessionId !== undefined ? { [TokenCacheKeys.sessionId]: sessionId } : {}),
        [TokenCacheKeys.validTo]: new Date(this.now() + this.config.number(ConfigKeys.AuthExpiringDuration)),
      })
    }
    const max = this.config.number(ConfigKeys.AuthTokensMaxPerUser)
    if (max > 0) {
      await this.endOldest(user.userId, max)
    }
  }

  /**
   * `AUTH_TOKENS_MAX_PER_USER` (security review N4): a user holds at most that many tokens, the oldest end first. Every login and refresh
   * makes a token, so a stolen token could otherwise fill the collection. 0: no limit.
   */
  private async endOldest(userId: string, max: number): Promise<void> {
    if (!this.useDatabase) {
      const tokens = [...this.byUser.get(userId) ?? []]
      for (const token of tokens.slice(0, Math.max(0, tokens.length - max))) {
        this.forget(token)
      }
      return
    }
    const count = await this.collection.countDocuments({ [TokenCacheKeys.userId]: userId })
    if (count <= max) {
      return
    }
    const oldest = await this.collection.find({ [TokenCacheKeys.userId]: userId }, { projection: { [TokenCacheKeys.token]: 1 } })
      .sort({ [TokenCacheKeys.validTo]: 1 }).limit(count - max).toArray()
    const hashes = new Set(oldest.map(entry => String(entry[TokenCacheKeys.token])))
    for (const token of [...this.byUser.get(userId) ?? []]) {
      if (hashes.has(hashToken(token))) {
        this.forget(token)
      }
    }
    await this.collection.deleteMany({ [TokenCacheKeys.token]: { $in: [...hashes] } })
  }

  /** 3.0.0: the session of a valid token (`AUTH_SESSIONS`), undefined for a token without one. */
  async sessionOf(token: string): Promise<string | undefined> {
    const cached = this.memoryEntry(token)
    if (cached !== undefined) {
      return cached.sessionId
    }
    if (!this.useDatabase) {
      return undefined
    }
    const entry = await this.collection.findOne(tokenFilter(token))
    return typeof entry?.[TokenCacheKeys.sessionId] === 'string' ? entry[TokenCacheKeys.sessionId] as string : undefined
  }

  /** 3.0.0: revokes the access tokens of sessions (a revoked session or a reused refresh token). */
  async invalidateSessionTokens(sessionIds: string[]): Promise<void> {
    if (sessionIds.length === 0) {
      return
    }
    this.invalidations++
    for (const sessionId of sessionIds) {
      for (const token of [...this.bySession.get(sessionId) ?? []]) {
        this.forget(token)
      }
    }
    if (this.useDatabase) {
      await this.collection.deleteMany({ [TokenCacheKeys.sessionId]: { $in: sessionIds } })
    }
  }

  /** Removes the expired entries of the database (the job `CleanUpTokenJob`; the TTL index does the same). */
  async cleanUp(): Promise<number> {
    this.evictExpired()
    if (!this.useDatabase) {
      return 0
    }
    const result = await this.collection.deleteMany({ [TokenCacheKeys.validTo]: { $lt: new Date(this.now()) } })
    return result.deletedCount
  }
}
