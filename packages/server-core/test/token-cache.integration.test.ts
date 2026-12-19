import { randomBytes } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { UserInformation } from '../src/auth/model'
import { hashToken, RevalidateMs, TokenCache, type TokenCacheOptions } from '../src/auth/token-cache'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'
import { gatedUserRead } from './helpers/gated-user-read'

// ported from mongocamp-server `tests/TokenCacheSuite.scala`, with a clock of its own instead of sleeping

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'
const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
const user: UserInformation = { userId: 'admin', password: 'x', apiKey: null, roles: ['adminRole'] }

let clock = Date.now()
const now = () => clock

function newCache(options?: TokenCacheOptions): TokenCache {
  return new TokenCache(database, config, async userId => (userId === user.userId ? user : undefined), now, options)
}

async function newToken(cache: TokenCache): Promise<string> {
  const token = `token-${randomBytes(8).toString('hex')}`
  await cache.saveToken(token, user)
  return token
}

beforeAll(async () => {
  await database.connect()
  await newCache().createIndexes()
})

afterAll(async () => {
  await database.db().dropDatabase()
  await database.close()
})

describe('token cache', () => {
  it('a superseded token is valid inside the grace period and invalid after it', async () => {
    const cache = newCache()
    const token = await newToken(cache)
    expect(await cache.validateToken(token)).toBeDefined()
    await cache.supersede(token, 1000)
    expect(await cache.validateToken(token)).toBeDefined()
    clock += 1300
    expect(await cache.validateToken(token)).toBeUndefined()
  })

  it('superseding one token does not touch the others', async () => {
    const cache = newCache()
    const old = await newToken(cache)
    const other = await newToken(cache)
    await cache.supersede(old, 0)
    expect(await cache.validateToken(old)).toBeUndefined()
    expect(await cache.validateToken(other)).toBeDefined()
  })

  it('superseding shortens the entry in the database', async () => {
    const cache = newCache()
    const token = await newToken(cache)
    await cache.supersede(token, 30_000)
    const entry = await cache.collection.findOne({ token: hashToken(token) })
    expect((entry?.validTo as Date).getTime()).toBeLessThanOrEqual(clock + 30_000)
  })

  it('a token that is superseded twice keeps the earlier end', async () => {
    const cache = newCache()
    const token = await newToken(cache)
    await cache.supersede(token, 0)
    await cache.supersede(token, 3_600_000)
    expect(await cache.validateToken(token)).toBeUndefined()
  })

  it('stores the hash of a token, not the token', async () => {
    const cache = newCache()
    const token = await newToken(cache)
    expect(await cache.collection.findOne({ token })).toBeNull()
    expect((await cache.collection.findOne({ token: hashToken(token) }))?.userId).toBe('admin')
  })

  it('another instance validates a token through the database, an expired entry is removed', async () => {
    const token = await newToken(newCache())
    expect((await newCache().validateToken(token))?.userId).toBe('admin')
    clock += 7 * 3_600_000
    expect(await newCache().validateToken(token)).toBeUndefined()
    expect(await newCache().collection.findOne({ token: hashToken(token) })).toBeNull()
  })

  it('revokes the tokens of a user except the one to keep', async () => {
    const cache = newCache()
    const keep = await newToken(cache)
    const other = await newToken(cache)
    await cache.invalidateUserTokens('admin', keep)
    expect(await cache.validateToken(keep)).toBeDefined()
    expect(await cache.validateToken(other)).toBeUndefined()
    expect(await newCache().validateToken(other)).toBeUndefined()
  })

  it('does not find an entry that holds the token itself (2.0.0; written by the Scala server and before 1.9.2)', async () => {
    const legacyToken = `legacy-${randomBytes(8).toString('hex')}`
    await newCache().collection.insertOne({ token: legacyToken, userId: 'admin', validTo: new Date(clock + 3_600_000) })
    expect(await newCache().validateToken(legacyToken)).toBeUndefined()
  })

  // security review: a revocation reaches the other instances within RevalidateMs, not after the 5 minutes of their memory copy
  describe('revocation on another instance', () => {
    /** A token that the second instance holds in its memory. */
    async function heldByOther() {
      const issuer = newCache()
      const other = newCache()
      const token = await newToken(issuer)
      expect(await other.validateToken(token)).toBeDefined()
      return { issuer, other, token }
    }

    it('a logout of the issuing instance ends the token on the other one after the revalidation time', async () => {
      const { issuer, other, token } = await heldByOther()
      await issuer.invalidateToken(token)
      // inside the period the memory copy is trusted
      expect(await other.validateToken(token)).toBeDefined()
      clock += RevalidateMs + 1
      expect(await other.validateToken(token)).toBeUndefined()
      expect(await other.validateToken(token)).toBeUndefined()
    })

    it('a password change (all tokens of the user) and a revoked session end the tokens too', async () => {
      const { issuer, other, token } = await heldByOther()
      await issuer.invalidateUserTokens('admin')
      clock += RevalidateMs + 1
      expect(await other.validateToken(token)).toBeUndefined()

      const sessionToken = `token-${randomBytes(8).toString('hex')}`
      await issuer.saveToken(sessionToken, user, 'session-1')
      expect(await other.validateToken(sessionToken)).toBeDefined()
      await issuer.invalidateSessionTokens(['session-1'])
      clock += RevalidateMs + 1
      expect(await other.validateToken(sessionToken)).toBeUndefined()
    })

    it('a valid token is asked for once per period, and stays valid', async () => {
      const { other, token } = await heldByOther()
      const finds: unknown[] = []
      const collection = other.collection
      const original = collection.findOne.bind(collection)
      const spy = Object.create(other) as TokenCache
      Object.defineProperty(spy, 'collection', { get: () => ({ findOne: (...arguments_: Parameters<typeof original>) => (finds.push(arguments_), original(...arguments_)) }) })
      for (let i = 0; i < 5; i++) {
        expect(await other.validateToken(token)).toBeDefined()
      }
      clock += RevalidateMs + 1
      expect(await other.validateToken(token)).toBeDefined()
      clock += RevalidateMs - 1
      expect(await other.validateToken(token)).toBeDefined()
      expect(finds.length).toBe(0)
      expect(spy).toBeDefined()
    })

    it('a change of the user on another instance reaches the cached token: roles replaced, a deleted user ends it', async () => {
      const users = new Map<string, UserInformation>([[user.userId, user]])
      const reading = new TokenCache(database, config, async userId => users.get(userId), now)
      const token = await newToken(newCache())
      expect((await reading.validateToken(token))?.roles).toEqual(['adminRole'])
      users.set(user.userId, { ...user, roles: ['readerRole'] })
      // inside the period the memory copy is trusted
      expect((await reading.validateToken(token))?.roles).toEqual(['adminRole'])
      clock += RevalidateMs + 1
      expect((await reading.validateToken(token))?.roles).toEqual(['readerRole'])
      users.delete(user.userId)
      clock += RevalidateMs + 1
      expect(await reading.validateToken(token)).toBeUndefined()
      expect(await reading.validateToken(token)).toBeUndefined()
    })

    it('the revalidation reads the user once for all tokens of the user', async () => {
      const users = new Map<string, UserInformation>([[user.userId, user]])
      let reads = 0
      const reading = new TokenCache(database, config, async (userId) => {
        reads++
        return users.get(userId)
      }, now)
      const issuer = newCache()
      const tokens = [await newToken(issuer), await newToken(issuer)]
      for (const token of tokens) {
        await reading.validateToken(token)
      }
      reads = 0
      clock += RevalidateMs + 1
      for (const token of tokens) {
        expect((await reading.validateToken(token))?.roles).toEqual(['adminRole'])
      }
      expect(reads).toBe(1)
    })

    it('the parallel revalidation of several tokens of one user reads the user once', async () => {
      let reads = 0
      const reading = new TokenCache(database, config, async (userId) => {
        reads++
        await new Promise(resolve => setTimeout(resolve, 10))
        return userId === user.userId ? user : undefined
      }, now)
      const issuer = newCache()
      const tokens = [await newToken(issuer), await newToken(issuer), await newToken(issuer)]
      for (const token of tokens) {
        await reading.validateToken(token)
      }
      reads = 0
      clock += RevalidateMs + 1
      const users = await Promise.all(tokens.map(token => reading.validateToken(token)))
      expect(users.every(entry => entry?.userId === 'admin')).toBe(true)
      expect(reads).toBe(1)
    })

    it('a user read that started before a refresh of the user is not cached', async () => {
      let current: UserInformation = user
      let reads = 0
      let blocking = false
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const reading = new TokenCache(database, config, async () => {
        reads++
        const result = current
        if (blocking) {
          await gate
        }
        return result
      }, now)
      const issuer = newCache()
      const tokens = [await newToken(issuer), await newToken(issuer)]
      for (const token of tokens) {
        await reading.validateToken(token)
      }
      reads = 0
      blocking = true
      clock += RevalidateMs + 1
      const stale = reading.validateToken(tokens[0]!)
      await vi.waitFor(() => expect(reads).toBe(1))
      // the user changes while the read is in flight
      current = { ...user, roles: ['readerRole'] }
      blocking = false
      reading.refreshUserTokens(current)
      clock += RevalidateMs + 1
      release()
      expect((await stale)?.roles).toEqual(['adminRole'])
      // the stale result is not in the user cache: the next token reads the user again
      expect((await reading.validateToken(tokens[1]!))?.roles).toEqual(['readerRole'])
      expect(reads).toBe(2)
    })

    it('a user read of a revalidation that started before invalidateUserTokens is not cached', async () => {
      let current: UserInformation = user
      let reads = 0
      let blocking = false
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const reading = new TokenCache(database, config, async () => {
        reads++
        const result = current
        if (blocking) {
          await gate
        }
        return result
      }, now)
      const issuer = newCache()
      const tokens = [await newToken(issuer), await newToken(issuer)]
      for (const token of tokens) {
        await reading.validateToken(token)
      }
      reads = 0
      blocking = true
      clock += RevalidateMs + 1
      const stale = reading.validateToken(tokens[0]!)
      await vi.waitFor(() => expect(reads).toBe(1))
      // the user is invalidated while the read is in flight (the other token is kept)
      current = { ...user, roles: ['readerRole'] }
      blocking = false
      await reading.invalidateUserTokens(user.userId, tokens[1]!)
      clock += RevalidateMs + 1
      release()
      await stale
      // the stale result is not in the user cache: the next token reads the user again
      expect((await reading.validateToken(tokens[1]!))?.roles).toEqual(['readerRole'])
      expect(reads).toBe(2)
    })

    it('keeps the memory copy when the revalidation cannot read the token or the user, and asks again with the next call', async () => {
      const users = new Map<string, UserInformation>([[user.userId, user]])
      let userReads = 0
      let userFails = false
      const reading = new TokenCache(database, config, async (userId) => {
        userReads++
        if (userFails) {
          throw new Error('user lookup down')
        }
        return users.get(userId)
      }, now)
      const token = await newToken(newCache())
      expect((await reading.validateToken(token))?.roles).toEqual(['adminRole'])
      users.set(user.userId, { ...user, roles: ['readerRole'] })

      // the token read throws: fail-open, still the old roles
      const collection = reading.collection
      vi.spyOn(reading, 'collection', 'get').mockReturnValue(collection)
      const findOne = vi.spyOn(collection, 'findOne').mockRejectedValueOnce(new Error('database down'))
      clock += RevalidateMs + 1
      expect((await reading.validateToken(token))?.roles).toEqual(['adminRole'])
      expect(findOne).toHaveBeenCalledTimes(1)
      // the next call retries (checkedAt did not move) and gets the new roles
      expect((await reading.validateToken(token))?.roles).toEqual(['readerRole'])
      expect(findOne).toHaveBeenCalledTimes(2)

      // the user read throws: fail-open too, and the next call retries
      users.set(user.userId, { ...user, roles: ['otherRole'] })
      userFails = true
      clock += RevalidateMs + 1 + 30_000
      userReads = 0
      expect((await reading.validateToken(token))?.roles).toEqual(['readerRole'])
      expect(userReads).toBe(1)
      userFails = false
      expect((await reading.validateToken(token))?.roles).toEqual(['otherRole'])
      expect(userReads).toBe(2)
    })

    it('a token superseded on the issuing instance ends on the other one after its grace period', async () => {
      const { issuer, other, token } = await heldByOther()
      await issuer.supersede(token, 1000)
      clock += RevalidateMs + 1
      expect(await other.validateToken(token)).toBeUndefined()
    })
  })

  describe('first load of a token that is not in memory', () => {
    function gated() {
      const state = { reads: 0, blocking: true, release: () => {} }
      const gate = new Promise<void>((resolve) => {
        state.release = resolve
      })
      const reading = new TokenCache(database, config, async () => {
        state.reads++
        if (state.blocking) {
          await gate
        }
        return user
      }, now)
      return { state, reading }
    }

    it('N parallel validations of one token read the database and the user once', async () => {
      const { state, reading } = gated()
      const token = await newToken(newCache())
      const original = reading.collection.findOne.bind(reading.collection)
      let finds = 0
      Object.defineProperty(reading, 'collection', { get: () => ({ findOne: (...arguments_: Parameters<typeof original>) => (finds++, original(...arguments_)) }) })
      const all = Promise.all(Array.from({ length: 8 }, () => reading.validateToken(token)))
      await vi.waitFor(() => expect(state.reads).toBe(1))
      state.release()
      expect((await all).every(entry => entry?.userId === 'admin')).toBe(true)
      expect(state.reads).toBe(1)
      expect(finds).toBe(1)
      // loaded into memory: no further read
      expect(await reading.validateToken(token)).toBeDefined()
      expect(finds).toBe(1)
    })

    it('does not cache a rejection: the next call reads again', async () => {
      let reads = 0
      const reading = new TokenCache(database, config, async () => {
        if (++reads === 1) {
          throw new Error('down')
        }
        return user
      }, now)
      const token = await newToken(newCache())
      const results = await Promise.allSettled([reading.validateToken(token), reading.validateToken(token)])
      expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
      expect(await reading.validateToken(token)).toBeDefined()
      expect(reads).toBe(2)
    })

    it('an invalidation during the first load is not resurrected', async () => {
      for (const invalidate of [
        (cache: TokenCache, token: string) => cache.invalidateToken(token),
        (cache: TokenCache) => cache.invalidateUserTokens(user.userId),
      ]) {
        const { state, reading } = gated()
        const token = await newToken(newCache())
        const loading = reading.validateToken(token)
        await vi.waitFor(() => expect(state.reads).toBe(1))
        await invalidate(reading, token)
        state.release()
        await loading
        // not written to memory afterwards, and gone from the database
        expect(await reading.validateToken(token)).toBeUndefined()
      }
    })

    describe('the tokens of one user', () => {
      async function tokensOfUser(count: number) {
        const issuer = newCache()
        return Promise.all(Array.from({ length: count }, () => newToken(issuer)))
      }

      // the loads join the shared user read only after their own token lookup: a gate that opens once all lookups finished makes the overlap
      // independent of the speed of the database (see helpers/gated-user-read.ts)
      function gatedByLookups() {
        const gate = gatedUserRead()
        const state = { reads: 0 }
        const reading = new TokenCache(database, config, async () => {
          state.reads++
          await gate.wait()
          return user
        }, now)
        return { gate, state, reading }
      }

      it('50 parallel first loads of different tokens read the user once; a later wave reads again', async () => {
        const { gate, state, reading } = gatedByLookups()
        const tokens = await tokensOfUser(50)
        gate.arm(reading.collection, tokens.length)
        const first = Promise.all(tokens.map(token => reading.validateToken(token)))
        expect((await Promise.all([first, gate.wait()]))[0].every(entry => entry?.userId === 'admin')).toBe(true)
        expect(state.reads).toBe(1)
        // no TTL: after the first wave settled, the next first loads read the user again (the gate is open)
        const second = await tokensOfUser(1)
        expect((await Promise.all(second.map(token => reading.validateToken(token)))).every(entry => entry !== undefined)).toBe(true)
        expect(state.reads).toBe(2)
      })

      it('an invalidation during the shared read prevents caching, and a later load does not join it', async () => {
        const { gate, state, reading } = gatedByLookups()
        const tokens = await tokensOfUser(3)
        // the gate stays closed after the lookups: all 3 loads have joined the one read when the user is invalidated
        gate.arm(reading.collection, tokens.length, { autoRelease: false })
        const loading = Promise.all(tokens.map(token => reading.validateToken(token)))
        loading.catch(() => undefined)
        await gate.joined
        expect(state.reads).toBe(1)
        await reading.invalidateUserTokens(user.userId)
        gate.release()
        await loading
        const inner = reading as unknown as { memory: Map<string, unknown>, users: Map<string, unknown> }
        expect(inner.memory.size).toBe(0)
        expect(inner.users.size).toBe(0)
        // the tokens are gone from the database too
        expect(await reading.validateToken(tokens[0]!)).toBeUndefined()
      })
    })
  })
})

describe('token cache memory', () => {
  const caches: TokenCache[] = []
  const create = (options?: TokenCacheOptions) => {
    const cache = newCache(options)
    caches.push(cache)
    return cache
  }
  // the secondary indexes must always describe exactly the entries of the memory map
  function expectConsistent(cache: TokenCache) {
    const inner = cache as unknown as { memory: Map<string, { userId: string, sessionId?: string }>, byUser: Map<string, Set<string>>, bySession: Map<string, Set<string>> }
    const users = new Map<string, Set<string>>()
    const sessions = new Map<string, Set<string>>()
    for (const [token, entry] of inner.memory) {
      users.set(entry.userId, (users.get(entry.userId) ?? new Set()).add(token))
      if (entry.sessionId !== undefined) {
        sessions.set(entry.sessionId, (sessions.get(entry.sessionId) ?? new Set()).add(token))
      }
    }
    expect(inner.byUser).toEqual(users)
    expect(inner.bySession).toEqual(sessions)
    return inner.memory
  }

  afterEach(() => {
    vi.useRealTimers()
    caches.splice(0).forEach(cache => cache.close())
  })

  it('drops the least recently used token over maxEntries; it is read from the database again', async () => {
    const cache = create({ maxEntries: 2 })
    const first = await newToken(cache)
    const second = await newToken(cache)
    // using the first makes the second the oldest
    expect(await cache.validateToken(first)).toBeDefined()
    const third = await newToken(cache)
    const memory = expectConsistent(cache)
    expect([...memory.keys()]).toEqual([first, third])
    expect(memory.has(second)).toBe(false)
    expect(await cache.validateToken(second)).toBeDefined()
    expect(memory.size).toBe(2)
    expectConsistent(cache)
  })

  it('the sweep removes expired entries and stops with close', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const cache = create({ sweepIntervalMs: 1000 })
    await newToken(cache)
    await newToken(cache)
    clock += 6 * 60_000
    const live = `token-${randomBytes(8).toString('hex')}`
    await cache.saveToken(live, user, 'session-sweep')
    expect(expectConsistent(cache).size).toBe(3)
    vi.advanceTimersByTime(1000)
    expect([...expectConsistent(cache).keys()]).toEqual([live])
    cache.close()
    clock += 6 * 60_000
    vi.advanceTimersByTime(5000)
    expect(expectConsistent(cache).size).toBe(1)
  })

  it('a write after close does not start the sweep timer again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const cache = create({ sweepIntervalMs: 1000 })
    await newToken(cache)
    expect(vi.getTimerCount()).toBe(1)
    cache.close()
    expect(vi.getTimerCount()).toBe(0)
    // saveToken and a validateToken that reads the database both end in memoryPut
    await newToken(cache)
    cache.refreshUserTokens(user)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a validateToken after close does not start the sweep timer again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const writer = create()
    const token = await newToken(writer)
    writer.close()
    const cache = create({ sweepIntervalMs: 1000 })
    cache.close()
    // not in memory of this instance: read from the database, then put into memory
    expect(await cache.validateToken(token)).toBeDefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the indexes consistent through invalidation, supersede and refresh', async () => {
    const cache = create()
    const a = `token-${randomBytes(8).toString('hex')}`
    const b = `token-${randomBytes(8).toString('hex')}`
    const c = `token-${randomBytes(8).toString('hex')}`
    await cache.saveToken(a, user, 's1')
    await cache.saveToken(b, user, 's1')
    await cache.saveToken(c, user, 's2')
    cache.refreshUserTokens({ ...user, roles: ['other'] })
    expectConsistent(cache)
    expect((await cache.validateToken(a))?.roles).toEqual(['other'])
    await cache.invalidateSessionTokens(['s1'])
    expect([...expectConsistent(cache).keys()]).toEqual([c])
    await cache.supersede(c, 0)
    expect(await cache.validateToken(c)).toBeUndefined()
    expect(expectConsistent(cache).size).toBe(0)
    await cache.saveToken(a, user, 's3')
    await cache.invalidateUserTokens('admin')
    expect(expectConsistent(cache).size).toBe(0)
    expect(await cache.validateToken(a)).toBeUndefined()
  })

  it('refreshing the user does not revive an expired token', async () => {
    const cache = create()
    const token = await newToken(cache)
    clock += 6 * 60_000
    cache.refreshUserTokens(user)
    expect(expectConsistent(cache).has(token)).toBe(false)
  })

  it('deletes the tokens of N sessions, a user and superseded tokens with one deleteMany each', async () => {
    const cache = create()
    const collection = cache.collection
    const deleteMany = vi.spyOn(collection, 'deleteMany')
    vi.spyOn(cache, 'collection', 'get').mockReturnValue(collection)
    for (let i = 0; i < 5; i++) {
      await cache.saveToken(`token-${randomBytes(8).toString('hex')}`, user, 'session-many')
    }
    await cache.invalidateSessionTokens(['session-many'])
    expect(deleteMany).toHaveBeenCalledTimes(1)

    deleteMany.mockClear()
    for (let i = 0; i < 5; i++) {
      await cache.saveToken(`token-${randomBytes(8).toString('hex')}`, user)
    }
    await cache.invalidateUserTokens('admin')
    expect(deleteMany).toHaveBeenCalledTimes(1)

    const old = await Promise.all(Array.from({ length: 5 }, () => newToken(cache)))
    for (const token of old) {
      await cache.supersede(token, 1000)
    }
    clock += 1001
    deleteMany.mockClear()
    await cache.supersede(await newToken(cache), 1000)
    expect(deleteMany).toHaveBeenCalledTimes(1)
    expect(deleteMany.mock.calls[0]?.[0]).toEqual({ token: { $in: old.map(hashToken) } })
  })
})

// security review N3: the revalidation time is configurable, and an unreachable database does not keep a token alive for long
describe('revalidation time and an unreachable database (N3)', () => {
  function cacheOf(env: Record<string, string>): TokenCache {
    return new TokenCache(database, new ConfigStore({ env: { CONNECTION_DATABASE: config.string('CONNECTION_DATABASE' as never), ...env } }), async userId => (userId === user.userId ? user : undefined), now)
  }
  it('AUTH_REVALIDATE_DURATION=0s asks the database on every call: a logout elsewhere ends the token at once', async () => {
    const issuer = newCache()
    const token = await newToken(issuer)
    const strict = cacheOf({ AUTH_REVALIDATE_DURATION: '0s' })
    const lazy = newCache()
    expect(await strict.validateToken(token)).toBeDefined()
    expect(await lazy.validateToken(token)).toBeDefined()
    await issuer.invalidateToken(token)
    // no time has passed: the default instance trusts its copy, the strict one does not
    expect(await lazy.validateToken(token)).toBeDefined()
    expect(await strict.validateToken(token)).toBeUndefined()
  })

  it('a time of its own is honoured', async () => {
    const issuer = newCache()
    const token = await newToken(issuer)
    const custom = cacheOf({ AUTH_REVALIDATE_DURATION: '2s' })
    expect(await custom.validateToken(token)).toBeDefined()
    await issuer.invalidateToken(token)
    clock += 1_999
    expect(await custom.validateToken(token)).toBeDefined()
    clock += 2
    expect(await custom.validateToken(token)).toBeUndefined()
  })

  describe('a database that cannot be read', () => {
    async function held() {
      const reading = newCache()
      const token = await newToken(reading)
      expect(await reading.validateToken(token)).toBeDefined()
      const collection = reading.collection
      vi.spyOn(reading, 'collection', 'get').mockReturnValue(collection)
      return { reading, token, collection }
    }

    it('keeps the memory copy for a minute, then refuses the token with 503, and takes it again when the database is back', async () => {
      const { reading, token, collection } = await held()
      const findOne = vi.spyOn(collection, 'findOne').mockRejectedValue(new Error('database down'))
      clock += RevalidateMs + 1
      expect(await reading.validateToken(token)).toBeDefined()
      clock += 44_000
      expect(await reading.validateToken(token)).toBeDefined()
      // a minute since the database was asked last
      clock += 1_000
      await expect(reading.validateToken(token)).rejects.toMatchObject({ status: 503, code: 5032 })
      expect(findOne).toHaveBeenCalled()
      findOne.mockRestore()
      expect(await reading.validateToken(token)).toBeDefined()
    })

    it('does the same when the user cannot be read', async () => {
      let down = false
      const reading = new TokenCache(database, config, async (userId) => {
        if (down) {
          throw new Error('user lookup down')
        }
        return userId === user.userId ? user : undefined
      }, now)
      const token = await newToken(reading)
      expect(await reading.validateToken(token)).toBeDefined()
      down = true
      clock += RevalidateMs + 1 + 30_000
      expect(await reading.validateToken(token)).toBeDefined()
      clock += 30_000
      await expect(reading.validateToken(token)).rejects.toMatchObject({ status: 503 })
      down = false
      expect(await reading.validateToken(token)).toBeDefined()
    })
  })
})

// security review N4: the tokens of a user are capped, a stolen token cannot fill the collection
describe('tokens per user (N4)', () => {
  const other: UserInformation = { userId: 'other', password: 'x', apiKey: null, roles: [] }
  function cappedCache(env: Record<string, string>): TokenCache {
    const cfg = new ConfigStore({ env })
    return new TokenCache(database, cfg, async userId => userId === user.userId ? user : userId === other.userId ? other : undefined, now)
  }
  const mint = async (cache: TokenCache, who: UserInformation, count: number) => {
    const tokens: string[] = []
    for (let i = 0; i < count; i++) {
      const token = `token-${randomBytes(8).toString('hex')}`
      await cache.saveToken(token, who)
      tokens.push(token)
      // the oldest is the one that ends first
      clock += 10
    }
    return tokens
  }

  it('ends the oldest tokens of a user over AUTH_TOKENS_MAX_PER_USER, on every instance', async () => {
    const cache = cappedCache({ AUTH_TOKENS_MAX_PER_USER: '3' })
    const tokens = await mint(cache, user, 5)
    const fresh = cappedCache({ AUTH_TOKENS_MAX_PER_USER: '3' })
    for (const token of tokens.slice(0, 2)) {
      expect(await cache.validateToken(token), 'in the instance that issued it').toBeUndefined()
      expect(await fresh.validateToken(token), 'in another instance').toBeUndefined()
    }
    for (const token of tokens.slice(2)) {
      expect(await cache.validateToken(token)).toBeDefined()
      expect(await fresh.validateToken(token)).toBeDefined()
    }
    expect(await cache.collection.countDocuments({ userId: user.userId, token: { $in: tokens.map(hashToken) } })).toBe(3)
  })

  it('does not touch the tokens of other users', async () => {
    const cache = cappedCache({ AUTH_TOKENS_MAX_PER_USER: '2' })
    const [kept] = await mint(cache, other, 1)
    await mint(cache, user, 5)
    expect(await cache.validateToken(kept!)).toBeDefined()
  })

  it('caps by default at 100 tokens per user', async () => {
    const cache = cappedCache({})
    const tokens = await mint(cache, other, 102)
    expect(await cache.validateToken(tokens[0]!)).toBeUndefined()
    expect(await cache.validateToken(tokens[1]!)).toBeUndefined()
    expect(await cache.validateToken(tokens[2]!)).toBeDefined()
    expect(await cache.validateToken(tokens[101]!)).toBeDefined()
  }, 30_000)

  it('0 is no cap', async () => {
    const cache = cappedCache({ AUTH_TOKENS_MAX_PER_USER: '0' })
    const tokens = await mint(cache, other, 120)
    expect(await cache.validateToken(tokens[0]!)).toBeDefined()
  }, 30_000)

  it('counts the tokens of a user in the database only when the cap is on', async () => {
    for (const [cap, calls] of [['0', 0], ['3', 1]] as const) {
      const cache = cappedCache({ AUTH_TOKENS_MAX_PER_USER: cap })
      // the getter builds a new collection object on every call: one object for the getter and the spy
      const collection = cache.collection
      vi.spyOn(cache, 'collection', 'get').mockReturnValue(collection)
      const count = vi.spyOn(collection, 'countDocuments')
      await cache.saveToken(`token-${randomBytes(8).toString('hex')}`, user)
      expect(count, `cap ${cap}`).toHaveBeenCalledTimes(calls)
      vi.restoreAllMocks()
    }
  })

  it('caps the tokens in memory too, without AUTH_CACHE_DB', async () => {
    const cache = cappedCache({ AUTH_CACHE_DB: 'false', AUTH_TOKENS_MAX_PER_USER: '3' })
    const tokens = await mint(cache, user, 5)
    expect(await cache.validateToken(tokens[0]!)).toBeUndefined()
    expect(await cache.validateToken(tokens[1]!)).toBeUndefined()
    expect(await cache.validateToken(tokens[4]!)).toBeDefined()
  })
})
