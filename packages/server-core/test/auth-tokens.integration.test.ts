import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AuthTokenStore } from '../src/auth/flows/tokens'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'

// the attempts of a magic-link code are reserved atomically (security review): parallel wrong codes cannot pass the limit together

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'
const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
const secret = 'unit-test-secret-of-the-server'
const store = new AuthTokenStore(database, () => secret)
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

// security review SC1: the stored hash of a 6-digit code must not be recomputable from the stored document (a plain SHA-256 of
// `<email>:<code>` falls to 10^6 guesses)
describe('the stored code', () => {
  const plain = (address: string, code: string) => createHash('sha256').update(`${address}:${code}`, 'utf8').digest('hex')

  it('is not the plain SHA-256 of the e-mail address and the code', async () => {
    const issued = await store.issue('magic', { email, userId: 'ada' }, hour, { code: true })
    const stored = await store.collection.findOne({ email, kind: 'magic', usedAt: { $exists: false } })
    expect(stored?.codeHash).toBeDefined()
    expect(stored?.codeHash).not.toBe(plain(email, issued.code!))
    await store.consumeCode(email, issued.code!, 5)
  })

  it('does not fit a server with another secret, and still fits the one that issued it', async () => {
    const issued = await store.issue('magic', { email, userId: 'ada' }, hour, { code: true })
    const other = new AuthTokenStore(database, () => `${secret}-other`)
    expect(await other.consumeCode(email, issued.code!, 5)).toBeUndefined()
    expect(await store.consumeCode(email, issued.code!, 5)).toMatchObject({ kind: 'magic', email })
  })

  it('cannot be recomputed without the secret: the hash differs per token and per secret', async () => {
    const first = await store.issue('magic', { email, userId: 'ada' }, hour, { code: true })
    const firstHash = (await store.collection.findOne({ email, kind: 'magic', usedAt: { $exists: false } }))?.codeHash
    await store.consumeCode(email, first.code!, 5)
    // the same code for the same address under another token and another secret is not the same value
    const again = new AuthTokenStore(database, () => `${secret}-other`)
    const second = await again.issue('magic', { email, userId: 'ada' }, hour, { code: true })
    const secondHash = (await again.collection.findOne({ email, kind: 'magic', usedAt: { $exists: false } }))?.codeHash
    expect(firstHash).toMatch(/^[0-9a-f]{64}$/)
    expect(secondHash).not.toBe(firstHash)
    await again.consumeCode(email, second.code!, 5)
  })
})
