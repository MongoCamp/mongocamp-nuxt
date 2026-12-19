import { benchmark } from '../../../bench/helpers'
import { describe } from 'vitest'
import type { UserInformation } from '../src/auth/model'
import { TokenCache } from '../src/auth/token-cache'
import type { ConfigStore } from '../src/config/store'
import type { MongocampDatabase } from '../src/database'

// CPU microbenchmarks of the token cache memory paths with a fake database (no MongoDB)
const options = { time: 400, warmupTime: 100 }

const collection = { insertOne: async () => ({}), deleteMany: async () => ({}), deleteOne: async () => ({}), findOne: async () => null, updateOne: async () => ({}) }
const database = { db: () => ({ collection: () => collection }), internalCollectionName: (name: string) => name } as unknown as MongocampDatabase
// the cap of tokens per user (AUTH_TOKENS_MAX_PER_USER) is off here: it counts the tokens of a user in the database, which this fake has none of
const configOf = (useDatabase: boolean) => ({ boolean: () => useDatabase, number: (key: string) => key === 'AUTH_TOKENS_MAX_PER_USER' ? 0 : 3_600_000 }) as unknown as ConfigStore

const user = (userId: string): UserInformation => ({ userId, password: 'x', apiKey: null, roles: ['user'] })

/** `count` tokens spread over `count / perUser` users; the clock is fixed (nothing expires or needs a revalidation). */
async function filled(count: number, perUser: number, maxEntries = 1_000_000, useDatabase = true, clock = { now: 1_000_000 }) {
  const cache = new TokenCache(database, configOf(useDatabase), async () => undefined, () => clock.now, { maxEntries })
  const users = Array.from({ length: Math.ceil(count / perUser) }, (_, index) => user(`user-${index}`))
  for (let index = 0; index < count; index++) {
    await cache.saveToken(`token-${index}`, users[Math.floor(index / perUser)]!)
  }
  return cache
}

const small = await filled(10_000, 10)
const large = await filled(100_000, 10)
const churn = await filled(10_000, 10, 10_000)
let cursor = 0
describe('token-cache', () => {
  benchmark('token-cache: validateToken memory hit, 10k entries', async () => {
    await small.validateToken(`token-${cursor++ % 10_000}`)
  }, options)

  benchmark('token-cache: validateToken memory hit, 100k entries', async () => {
    await large.validateToken(`token-${cursor++ % 100_000}`)
  }, options)

  const tokensOfUser = (large as unknown as { tokensOfUser: (userId: string) => string[] }).tokensOfUser.bind(large)
  benchmark('token-cache: tokensOfUser, 100k entries', () => {
    tokensOfUser(`user-${cursor++ % 10_000}`)
  }, options)

  // the 10 tokens of the user are saved again, so every iteration finds them
  benchmark('token-cache: invalidateUserTokens + 10 saveToken, 100k entries', async () => {
    const id = `user-${cursor++ % 10_000}`
    await large.invalidateUserTokens(id)
    const owner = user(id)
    const base = Number(id.slice(5)) * 10
    for (let index = 0; index < 10; index++) {
      await large.saveToken(`token-${base + index}`, owner)
    }
  }, options)

  let fresh = 0
  benchmark('token-cache: LRU eviction churn, saveToken over maxEntries 10k', async () => {
    await churn.saveToken(`fresh-${fresh++}`, user(`fresh-user-${fresh % 1000}`))
  }, options)

  benchmark('token-cache: fill 100k then sweep of 100k expired entries', async () => {
    const clock = { now: 0 }
    const cache = await filled(100_000, 10, 1_000_000, false, clock)
    clock.now = 4_000_000
    await cache.cleanUp()
    cache.close()
  }, { time: 1000, warmupTime: 0, warmupIterations: 1, iterations: 6 })
})
