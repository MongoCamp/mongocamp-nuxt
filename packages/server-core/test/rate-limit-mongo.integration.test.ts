import { randomBytes } from 'node:crypto'
import { Collection } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MemoryRateLimitStore, MongoRateLimitStore } from '../src'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'

// the Mongo store answers with ONE round trip per request and keeps the sliding window of the memory store

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'
const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
const windowMs = 60_000
let now = 10 * windowMs + 5_000
const store = new MongoRateLimitStore(database, () => now)

beforeAll(async () => {
  await database.connect()
})

afterAll(async () => {
  await database.db().dropDatabase()
  await database.close()
})

describe('MongoRateLimitStore', () => {
  it('uses one round trip per hit and per peek', async () => {
    await store.hit('warm', windowMs)
    const update = vi.spyOn(Collection.prototype, 'findOneAndUpdate')
    const find = vi.spyOn(Collection.prototype, 'findOne')
    await store.hit('trips', windowMs)
    await store.peek('trips', windowMs)
    now += windowMs
    await store.hit('trips', windowMs)
    expect(update).toHaveBeenCalledTimes(2)
    expect(find).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })

  it('decides like the memory store across window boundaries', async () => {
    const memory = new MemoryRateLimitStore(() => now)
    const steps = [0, 0, 10_000, 20_000, 0, 30_000, 45_000, 0, 70_000, 5_000, 130_000, 10_000]
    for (const [i, step] of steps.entries()) {
      now += step
      const hits = (i % 3) + 1
      for (let n = 0; n < hits; n++) {
        const expected = await memory.hit('same', windowMs)
        const actual = await store.hit('same', windowMs)
        expect(actual.count).toBeCloseTo(expected.count, 9)
        expect(actual.resetAt).toEqual(expected.resetAt)
      }
      expect((await store.peek('same', windowMs)).count).toBeCloseTo((await memory.peek('same', windowMs)).count, 9)
    }
  })

  it('counts concurrent requests', async () => {
    const states = await Promise.all(Array.from({ length: 30 }, () => store.hit('parallel', windowMs)))
    expect(Math.max(...states.map(state => state.count))).toBe(30)
    expect(new Set(states.map(state => state.count)).size).toBe(30)
    expect((await store.peek('parallel', windowMs)).count).toBe(30)
  })

  it('ignores documents of the former layout and forgets a key on reset', async () => {
    const legacy = database.db().collection(database.internalCollectionName('rate_limits'))
    const index = Math.floor(now / windowMs)
    await legacy.insertOne({ _id: `old#${index}` as never, key: 'old', count: 99, expiresAt: new Date(now + 2 * windowMs) })
    expect((await store.hit('old', windowMs)).count).toBe(1)
    await store.reset('old')
    expect(await legacy.countDocuments({ key: 'old' })).toBe(0)
  })
})
