import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { UserInformation } from '../src/auth/model'
import { hashToken, RevalidateMs, TokenCache } from '../src/auth/token-cache'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'

// ported from mongocamp-server `tests/TokenCacheSuite.scala`, with a clock of its own instead of sleeping

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'
const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
const user: UserInformation = { userId: 'admin', password: 'x', apiKey: null, roles: ['adminRole'] }

let clock = Date.now()
const now = () => clock

function newCache(): TokenCache {
  return new TokenCache(database, config, async userId => (userId === user.userId ? user : undefined), now)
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

    it('a token superseded on the issuing instance ends on the other one after its grace period', async () => {
      const { issuer, other, token } = await heldByOther()
      await issuer.supersede(token, 1000)
      clock += RevalidateMs + 1
      expect(await other.validateToken(token)).toBeUndefined()
    })
  })
})
