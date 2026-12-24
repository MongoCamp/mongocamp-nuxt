import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import type { Collection } from 'mongodb'
import { MongoServerError } from 'mongodb'
import type { Credentials } from '../auth/service'
import { ConfigKeys } from '../config/definitions'
import { parseDuration } from '../config/duration'
import type { ConfigStore } from '../config/store'
import type { MongocampDatabase } from '../database'
import { ErrorCodes } from './error-codes'
import { MongocampError } from './errors'

/**
 * Rate limiting (2.11.0; 3.0.0: `RATE_LIMIT_LOGIN` defaults to `10/15m`, the rest is off by default): `RATE_LIMIT_LOGIN` limits the failed logins (`/auth/login` and Basic auth) per
 * user and client address — at the limit the next attempt answers 429 with `Retry-After`, a successful login resets the count;
 * `RATE_LIMIT_REQUESTS` (e.g. `600/1m`) limits all requests per API key, session token, Basic user or (without credentials) client
 * address. A sliding window (the current and the previous window, weighted) in memory per instance (`RATE_LIMIT_STORE=memory`, default)
 * or in `<AUTH_PREFIX>rate_limits` shared by the instances (`mongo`, TTL index). The client address is the address of the connection; the
 * `X-Forwarded-For` of a request is read only when the connection comes from one of `RATE_LIMIT_TRUSTED_PROXIES`.
 */

export interface RateLimit {
  count: number
  windowMs: number
}

export interface RateLimitState {
  /** The weighted count of the sliding window. */
  count: number
  /** When the current window ends. */
  resetAt: Date
}

export interface RateLimitStore {
  /** Counts a hit and answers the state with it. */
  hit: (key: string, windowMs: number) => Promise<RateLimitState>
  /** The state without counting. */
  peek: (key: string, windowMs: number) => Promise<RateLimitState>
  /** Forgets the hits of a key. */
  reset: (key: string) => Promise<void>
}

/** `10/15m` → 10 per 15 minutes; empty is off. */
export function parseRateLimit(value: string, what: string): RateLimit | undefined {
  if (value.trim() === '') {
    return undefined
  }
  const match = /^(\d+)\/(\S.*)$/.exec(value.replace(/\s+/g, ''))
  const windowMs = match !== null ? parseDuration(/^\d/.test(match[2]!.trim()) ? match[2]! : `1${match[2]!}`) : undefined
  if (match === null || windowMs === undefined || windowMs <= 0 || Number(match[1]) <= 0) {
    throw new MongocampError(`${what} must look like 10/15m (count per duration): ${value}`, 500)
  }
  return { count: Number(match[1]), windowMs }
}

function weighted(current: number, previous: number, windowMs: number, now: number): RateLimitState {
  const start = Math.floor(now / windowMs) * windowMs
  const elapsed = (now - start) / windowMs
  return { count: current + previous * (1 - elapsed), resetAt: new Date(start + windowMs) }
}

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly windows = new Map<string, { index: number, windowMs: number, current: number, previous: number }>()

  /** `maxKeys`: above it the expired windows go first, then the keys with the fewest hits (a flood of new keys cannot push out a counter near its limit). */
  constructor(private readonly clock: () => number = Date.now, private readonly maxKeys: number = 100_000) {}

  private entry(key: string, windowMs: number) {
    const now = this.clock()
    const index = Math.floor(now / windowMs)
    let entry = this.windows.get(key)
    if (entry === undefined || entry.index < index - 1) {
      entry = { index, windowMs, current: 0, previous: 0 }
    }
    else if (entry.index === index - 1) {
      entry = { index, windowMs, current: 0, previous: entry.current }
    }
    this.windows.set(key, entry)
    if (this.windows.size > this.maxKeys) {
      this.evict(key, now)
    }
    return { entry, now }
  }

  /**
   * Security review: the oldest key went first, so one client with many keys (failed logins of many user ids) pushed a victim's counter out
   * and got fresh attempts. Expired windows go first; then the keys with the fewest hits, down to 90% of the limit (so the sweep is rare).
   */
  private evict(keep: string, now: number): void {
    for (const [key, entry] of this.windows) {
      if (key !== keep && Math.floor(now / entry.windowMs) - entry.index > 1) {
        this.windows.delete(key)
      }
    }
    const target = Math.floor(this.maxKeys * 0.9)
    if (this.windows.size <= target) {
      return
    }
    const byHits = [...this.windows].filter(([key]) => key !== keep).sort((a, b) => (a[1].current + a[1].previous) - (b[1].current + b[1].previous))
    for (const [key] of byHits.slice(0, this.windows.size - target)) {
      this.windows.delete(key)
    }
  }

  async hit(key: string, windowMs: number): Promise<RateLimitState> {
    const { entry, now } = this.entry(key, windowMs)
    entry.current += 1
    return weighted(entry.current, entry.previous, windowMs, now)
  }

  async peek(key: string, windowMs: number): Promise<RateLimitState> {
    const { entry, now } = this.entry(key, windowMs)
    return weighted(entry.current, entry.previous, windowMs, now)
  }

  async reset(key: string): Promise<void> {
    this.windows.delete(key)
  }
}

/**
 * One document per key (`_id` `<key>#s`) with the counters of the current window (`index`) and the previous one. Documents of the former
 * layout (`<key>#<window index>`) are not read anymore and expire by their TTL (the previous window of a key counts once as empty).
 */
interface WindowDocument {
  _id: string
  key: string
  index: number
  current: number
  previous: number
  expiresAt: Date
}

export const RateLimitsCollection = 'rate_limits'

export class MongoRateLimitStore implements RateLimitStore {
  private indexes: Promise<unknown> | undefined

  constructor(private readonly database: MongocampDatabase, private readonly clock: () => number = Date.now) {}

  private get collection(): Collection<WindowDocument> {
    return this.database.db().collection<WindowDocument>(this.database.internalCollectionName(RateLimitsCollection))
  }

  private ensureIndexes(): Promise<unknown> {
    this.indexes ??= this.collection.createIndexes([{ key: { expiresAt: 1 }, name: 'mongocamp_rate_limit_ttl', expireAfterSeconds: 0 }, { key: { key: 1 }, name: 'mongocamp_rate_limit_key' }]).catch(() => undefined)
    return this.indexes
  }

  /** One round trip: the window is rotated and counted in a single pipeline update (atomic across instances). */
  private async state(key: string, windowMs: number, increment: number): Promise<RateLimitState> {
    await this.ensureIndexes()
    const now = this.clock()
    const index = Math.floor(now / windowMs)
    const _id = `${key}#s`
    let found: WindowDocument | null
    if (increment > 0) {
      // a document of a later window (clock skew between instances) is not rotated back
      const stale = { $lt: [{ $ifNull: ['$index', -1] }, index] }
      const same = { $gte: [{ $ifNull: ['$index', -1] }, index] }
      const update = [{
        $set: {
          key,
          previous: { $switch: { branches: [{ case: same, then: { $ifNull: ['$previous', 0] } }, { case: { $eq: [{ $ifNull: ['$index', -1] }, index - 1] }, then: { $ifNull: ['$current', 0] } }], default: 0 } },
          current: { $add: [{ $cond: [stale, 0, { $ifNull: ['$current', 0] }] }, increment] },
          index: { $max: [{ $ifNull: ['$index', -1] }, index] },
          expiresAt: { $max: [{ $ifNull: ['$expiresAt', new Date(0)] }, new Date((index + 2) * windowMs)] },
        },
      }]
      try {
        found = await this.collection.findOneAndUpdate({ _id }, update, { upsert: true, returnDocument: 'after' })
      }
      catch (error) {
        // two instances inserted the document at the same time: count again
        if (!(error instanceof MongoServerError && Number(error.code) === 11000)) {
          throw error
        }
        found = await this.collection.findOneAndUpdate({ _id }, update, { returnDocument: 'after' })
      }
    }
    else {
      found = await this.collection.findOne({ _id })
    }
    let current = 0
    let previous = 0
    if (found !== null && found.index >= index) {
      current = found.current
      previous = found.previous
    }
    else if (found !== null && found.index === index - 1) {
      previous = found.current
    }
    return weighted(current, previous, windowMs, now)
  }

  hit(key: string, windowMs: number): Promise<RateLimitState> {
    return this.state(key, windowMs, 1)
  }

  peek(key: string, windowMs: number): Promise<RateLimitState> {
    return this.state(key, windowMs, 0)
  }

  async reset(key: string): Promise<void> {
    await this.collection.deleteMany({ key })
  }
}

/** The address of the client: the connection, or with a trusted proxy the last address of `X-Forwarded-For` that is no trusted proxy. */
export function clientAddress(request: Request, trustedProxies: readonly string[]): string {
  const connection = (request as Request & { ip?: string }).ip
  if (connection === undefined || connection === '') {
    return 'unknown'
  }
  const trusted = (address: string) => trustedProxies.includes(address) || trustedProxies.includes(address.replace(/^::ffff:/, ''))
  if (!trusted(connection)) {
    return connection
  }
  const forwarded = (request.headers.get('x-forwarded-for') ?? '').split(',').map(entry => entry.trim()).filter(entry => isIP(entry) !== 0)
  for (const address of forwarded.reverse()) {
    if (!trusted(address)) {
      return address
    }
  }
  return connection
}

function hasCredentials(credentials: Credentials): boolean {
  return credentials.apiKey !== undefined || credentials.bearer !== undefined || credentials.basic !== undefined
}

function hashed(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

export function rateLimited(state: RateLimitState, what: string): MongocampError {
  const error = new MongocampError(`too many ${what}, try again later`, 429, ErrorCodes.rateLimited)
  error.headers = { 'retry-after': String(Math.max(1, Math.ceil((state.resetAt.getTime() - Date.now()) / 1000))) }
  return error
}

/** The limits of a server; reads the configuration on every call (a stored change applies at once). */
export class RateLimiter {
  private memory: RateLimitStore | undefined
  private loginMemory: RateLimitStore | undefined
  private mongo: RateLimitStore | undefined
  private warnedUnknown = false
  /** Where the limiter warns (the logger of the server). */
  warn: (message: string) => void = () => undefined

  constructor(private readonly config: ConfigStore, private readonly database: MongocampDatabase, private readonly clock: () => number = Date.now) {}

  get store(): RateLimitStore {
    if (this.config.string(ConfigKeys.RateLimitStore) === 'mongo') {
      return this.mongo ??= new MongoRateLimitStore(this.database, this.clock)
    }
    return this.memory ??= new MemoryRateLimitStore(this.clock)
  }

  /**
   * The store of the failed logins (3.0.0, security review M3): in memory its own store, so the request counters of many addresses cannot
   * push the login counters out.
   */
  get loginStore(): RateLimitStore {
    if (this.config.string(ConfigKeys.RateLimitStore) === 'mongo') {
      return this.store
    }
    return this.loginMemory ??= new MemoryRateLimitStore(this.clock)
  }

  get login(): RateLimit | undefined {
    return parseRateLimit(this.config.string(ConfigKeys.RateLimitLogin), ConfigKeys.RateLimitLogin)
  }

  get requests(): RateLimit | undefined {
    return parseRateLimit(this.config.string(ConfigKeys.RateLimitRequests), ConfigKeys.RateLimitRequests)
  }

  address(request: Request): string {
    const address = clientAddress(request, this.config.list(ConfigKeys.RateLimitTrustedProxies))
    if (address === 'unknown' && !this.warnedUnknown) {
      this.warnedUnknown = true
      this.warn('rate limits: the runtime gives no client address, all clients share one counter (the failed logins of a user lock it for everyone); set RATE_LIMIT_TRUSTED_PROXIES behind a proxy')
    }
    return address
  }

  /**
   * Runs a password check of a login (or Basic auth) under the limit of failed logins. 3.0.0 (security review M4): the attempt is counted
   * before the (slow) check and forgotten on success, so parallel guesses cannot pass the limit together.
   */
  async guardLogin<T>(userId: string, address: string | undefined, check: () => Promise<T>): Promise<T> {
    const limit = this.login
    if (limit === undefined) {
      return check()
    }
    // the user id is normalized: the static users are found in any case, so 'admin' and 'Admin ' must share one counter
    const key = `login:${hashed(userId.trim().toLowerCase())}:${address ?? 'unknown'}`
    const state = await this.loginStore.hit(key, limit.windowMs)
    if (state.count > limit.count) {
      throw rateLimited(state, 'failed logins')
    }
    const result = await check()
    await this.loginStore.reset(key)
    return result
  }

  /**
   * Counts a request before authentication; 429 above `RATE_LIMIT_REQUESTS`. 3.0.0 (security review M3): credentials are not trusted
   * before they are checked — a request without them counts for its address, one with them is refused when its address is over the limit
   * (failed credentials count there, `afterRequest`) and counts for its user once authenticated (`checkUser`).
   */
  async checkRequest(request: Request, credentials: Credentials): Promise<void> {
    const limit = this.requests
    if (limit === undefined) {
      return
    }
    const key = `requests:ip:${this.address(request)}`
    const state = hasCredentials(credentials) ? await this.store.peek(key, limit.windowMs) : await this.store.hit(key, limit.windowMs)
    if (state.count > limit.count || (hasCredentials(credentials) && state.count >= limit.count)) {
      throw rateLimited(state, 'requests')
    }
  }

  /** Counts a request of an authenticated user; 429 above `RATE_LIMIT_REQUESTS`. */
  async checkUser(userId: string): Promise<void> {
    const limit = this.requests
    if (limit === undefined) {
      return
    }
    const state = await this.store.hit(`requests:user:${hashed(userId)}`, limit.windowMs)
    if (state.count > limit.count) {
      throw rateLimited(state, 'requests')
    }
  }

  /** After the answer: a request with credentials that did not authenticate a user counts for its address. */
  async afterRequest(request: Request, credentials: Credentials, authenticated: boolean): Promise<void> {
    const limit = this.requests
    if (limit === undefined || authenticated || !hasCredentials(credentials)) {
      return
    }
    await this.store.hit(`requests:ip:${this.address(request)}`, limit.windowMs)
  }
}
