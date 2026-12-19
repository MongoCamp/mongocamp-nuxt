import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashApiKey } from '../src/auth/api-keys'
import { ApiKeyHashIndex, MongoAuthHolder } from '../src/auth/holder'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'
import { SecretUserFields, SecretUserFieldsWithApiKey } from '../src/documents/secrets'

// security review C1: an api key is a long-lived credential, stored like the tokens (a hash), shown once when it is made, and an
// older plaintext key is hashed at the start (or at its first use when it arrives later, from a restored backup)

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'
const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
const holder = new MongoAuthHolder(database, config)
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

const stored = (userId: string) => holder.users.findOne({ userId })

beforeAll(async () => {
  await database.connect()
})

beforeEach(async () => {
  await holder.users.drop().catch(() => undefined)
})

afterAll(async () => {
  await database.db().dropDatabase()
  await database.close()
})

describe('a new api key', () => {
  it('is returned once and stored as its hash only', async () => {
    await holder.addUser({ userId: 'ann', password: 'pw', apiKey: null, roles: [] })
    const { apiKey, user } = await holder.updateApiKey('ann')
    expect(apiKey).toMatch(/^[a-z0-9]{32}$/i)
    expect(user.apiKey).toBeNull()
    const document = await stored('ann')
    expect(document).toMatchObject({ apiKey: null, apiKeyHash: sha256(apiKey) })
    expect(JSON.stringify(document)).not.toContain(apiKey)
    expect((await holder.findUserOption('ann'))?.apiKey).toBeNull()
  })

  it('finds its user, and nobody for another or an empty key', async () => {
    await holder.addUser({ userId: 'ann', password: 'pw', apiKey: null, roles: [] })
    const { apiKey } = await holder.updateApiKey('ann')
    expect((await holder.findUserByApiKeyOption(apiKey))?.userId).toBe('ann')
    expect(await holder.findUserByApiKeyOption(`${apiKey}x`)).toBeUndefined()
    expect(await holder.findUserByApiKeyOption(sha256(apiKey))).toBeUndefined()
    expect(await holder.findUserByApiKeyOption('')).toBeUndefined()
  })

  it('replaces the earlier key of the user', async () => {
    await holder.addUser({ userId: 'ann', password: 'pw', apiKey: null, roles: [] })
    const first = (await holder.updateApiKey('ann')).apiKey
    const second = (await holder.updateApiKey('ann')).apiKey
    expect(await holder.findUserByApiKeyOption(first)).toBeUndefined()
    expect((await holder.findUserByApiKeyOption(second))?.userId).toBe('ann')
  })
})

describe('an api key that an administrator sets', () => {
  it('is stored as its hash only and works', async () => {
    await holder.addUser({ userId: 'tech', password: 'pw', apiKey: 'chosen-key-1', roles: [] })
    const document = await stored('tech')
    expect(document).toMatchObject({ apiKey: null, apiKeyHash: sha256('chosen-key-1') })
    expect(JSON.stringify(document)).not.toContain('chosen-key-1')
    expect((await holder.findUserByApiKeyOption('chosen-key-1'))?.userId).toBe('tech')
  })

  it('stays no key for a user without one', async () => {
    await holder.addUser({ userId: 'plain', password: 'pw', apiKey: null, roles: [] })
    const document = await stored('plain')
    expect(document?.apiKeyHash ?? null).toBeNull()
    expect(document?.apiKey ?? null).toBeNull()
  })
})

describe('plaintext keys of an older version', () => {
  it('are hashed at the start, once, and work afterwards', async () => {
    await holder.users.insertMany([
      { userId: 'a', password: 'x', apiKey: 'legacy-a', roles: [] },
      { userId: 'b', password: 'x', apiKey: 'legacy-b', roles: [] },
      { userId: 'c', password: 'x', apiKey: null, roles: [] },
    ])
    await holder.createApiKeyHashIndex()
    const logs: string[] = []
    expect(await holder.hashApiKeys(() => undefined, message => logs.push(message))).toBe(2)
    expect(logs).toEqual(['2 api keys were stored as plaintext, now stored as their hash'])
    expect(await stored('a')).toMatchObject({ apiKey: null, apiKeyHash: sha256('legacy-a') })
    expect(await stored('b')).toMatchObject({ apiKey: null, apiKeyHash: sha256('legacy-b') })
    expect((await stored('c'))?.apiKeyHash ?? null).toBeNull()
    expect(await holder.users.countDocuments({ apiKey: { $type: 'string' } })).toBe(0)
    expect((await holder.findUserByApiKeyOption('legacy-a'))?.userId).toBe('a')
    expect(await holder.hashApiKeys(() => undefined, () => undefined)).toBe(0)
  })

  it('are hashed by the start of the holder (createIndicesAndInitData)', async () => {
    await holder.users.insertOne({ userId: 'a', password: 'x', apiKey: 'legacy-start', roles: [] })
    await holder.createIndicesAndInitData(() => undefined, () => undefined)
    expect(await stored('a')).toMatchObject({ apiKey: null, apiKeyHash: sha256('legacy-start') })
    expect((await holder.findUserByApiKeyOption('legacy-start'))?.userId).toBe('a')
  })

  it('that arrive later (a restored backup) are accepted once and hashed at their first use', async () => {
    await holder.createApiKeyHashIndex()
    await holder.users.insertOne({ userId: 'late', password: 'x', apiKey: 'legacy-late', roles: [] })
    expect((await holder.findUserByApiKeyOption('legacy-late'))?.userId).toBe('late')
    expect(await stored('late')).toMatchObject({ apiKey: null, apiKeyHash: sha256('legacy-late') })
    expect((await holder.findUserByApiKeyOption('legacy-late'))?.userId).toBe('late')
  })

  it('of two users with the same key: the first is hashed, the second stays plain and is reported', async () => {
    await holder.users.insertMany([
      { userId: 'a', password: 'x', apiKey: 'shared', roles: [] },
      { userId: 'b', password: 'x', apiKey: 'shared', roles: [] },
    ])
    await holder.createApiKeyHashIndex()
    const warnings: string[] = []
    expect(await holder.hashApiKeys(message => warnings.push(message), () => undefined)).toBe(1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/the user [ab] has the same apiKey as another user/)
    expect(warnings[0]).not.toContain('shared')
    expect(await holder.users.countDocuments({ apiKey: 'shared' })).toBe(1)
    expect(await holder.findUserByApiKeyOption('shared')).toBeDefined()
  })
})

describe('the hash', () => {
  it('is the SHA-256 in hex, and is unique and partial on string values', async () => {
    expect(hashApiKey('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    await holder.createApiKeyHashIndex()
    const index = (await holder.users.indexes()).find(entry => entry.name === ApiKeyHashIndex.uniqueName)
    expect(index?.key).toEqual({ apiKeyHash: 1 })
    expect(index?.unique).toBe(true)
    expect(index?.partialFilterExpression).toEqual({ apiKeyHash: { $type: 'string' } })
  })

  it('is never answered by the document routes', () => {
    expect(SecretUserFields).toContain('apiKeyHash')
    expect(SecretUserFieldsWithApiKey).toContain('apiKeyHash')
  })
})
