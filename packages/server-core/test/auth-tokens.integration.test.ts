import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AuthTokenStore } from '../src/auth/flows/tokens'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'

// the attempts of a magic-link code are reserved atomically (security review): parallel wrong codes cannot pass the limit together

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'
const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
const store = new AuthTokenStore(database)
const email = 'ada@example.org'
const hour = 60 * 60 * 1000

beforeAll(async () => {
  await database.connect()
  await store.createIndexes()
})

afterAll(async () => {
  await database.db().dropDatabase()
  await database.close()
})

describe('consumeCode', () => {
  it('counts at most maxAttempts of parallel wrong codes, then the right code is too late', async () => {
    const issued = await store.issue('magic', { email, userId: 'ada' }, hour, { code: true })
    const wrong = issued.code === '000000' ? '111111' : '000000'
    const answers = await Promise.all(Array.from({ length: 40 }, () => store.consumeCode(email, wrong, 5)))
    expect(answers.every(answer => answer === undefined)).toBe(true)
    const stored = await store.collection.findOne({ email, kind: 'magic' })
    expect(stored?.attempts).toBe(5)
    expect(stored?.usedAt).toBeDefined()
    expect(await store.consumeCode(email, issued.code!, 5)).toBeUndefined()
  })

  it('the right code works once, also while wrong ones arrive together', async () => {
    const issued = await store.issue('magic', { email, userId: 'ada' }, hour, { code: true })
    const wrong = issued.code === '000000' ? '111111' : '000000'
    const answers = await Promise.all([
      store.consumeCode(email, wrong, 5),
      store.consumeCode(email, issued.code!, 5),
      store.consumeCode(email, issued.code!, 5),
      store.consumeCode(email, wrong, 5),
    ])
    expect(answers.filter(answer => answer !== undefined)).toHaveLength(1)
  })
})
