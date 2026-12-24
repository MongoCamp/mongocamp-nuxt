import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { gzipSync } from 'node:zlib'
import { Collection, Decimal128, Double, GridFSBucket, Int32, Long, MongoClient, ObjectId } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MongocampServer } from '../src'
import { createMongocampServer, listBackups, MemoryRateLimitStore, migrations, parseRateLimit, restoreBackup, runBackup } from '../src'
import { clientAddress } from '../src/http/rate-limit'
import type { TestServer } from '../src/testing'
import { createMongocampTestServer, TestAdmin } from '../src/testing'

// 2.11.0 (plan 11 phases 11, 13, 14): health endpoints, rate limiting, backup and restore

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'

async function reachable(): Promise<boolean> {
  const client = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 1000 })
  try {
    await client.connect()
    return true
  }
  catch {
    return false
  }
  finally {
    await client.close()
  }
}

const get = (server: MongocampServer, path: string, init: RequestInit = {}) => server.fetch(new Request(`http://test${path}`, init))
const login = (server: MongocampServer, userId: string, password: string, ip?: string, forwarded?: string) => {
  const request = new Request('http://test/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...(forwarded !== undefined ? { 'x-forwarded-for': forwarded } : {}) }, body: JSON.stringify({ userId, password }) })
  if (ip !== undefined) {
    Object.defineProperty(request, 'ip', { value: ip })
  }
  return server.fetch(request)
}

describe('rate limit building blocks', () => {
  it('parses limits and counts a sliding window', async () => {
    expect(parseRateLimit('10/15m', 'X')).toEqual({ count: 10, windowMs: 900_000 })
    expect(parseRateLimit('5/s', 'X')).toEqual({ count: 5, windowMs: 1000 })
    expect(parseRateLimit('', 'X')).toBeUndefined()
    expect(() => parseRateLimit('often', 'X')).toThrow(/10\/15m/)
    let now = 1_000_000
    const store = new MemoryRateLimitStore(() => now)
    for (let i = 0; i < 4; i++) {
      await store.hit('a', 1000)
    }
    expect((await store.peek('a', 1000)).count).toBe(4)
    // half of the next window: half of the previous one still counts
    now += 1500
    expect((await store.peek('a', 1000)).count).toBe(2)
    await store.reset('a')
    expect((await store.peek('a', 1000)).count).toBe(0)
  })

  it('reads X-Forwarded-For only from a trusted proxy', () => {
    const request = (ip: string, forwarded: string) => {
      const value = new Request('http://test/', { headers: { 'x-forwarded-for': forwarded } })
      Object.defineProperty(value, 'ip', { value: ip })
      return value
    }
    expect(clientAddress(request('203.0.113.9', '1.2.3.4'), [])).toBe('203.0.113.9')
    expect(clientAddress(request('10.0.0.1', '1.2.3.4, 198.51.100.7'), ['10.0.0.1'])).toBe('198.51.100.7')
    expect(clientAddress(request('10.0.0.1', '1.2.3.4, 10.0.0.2'), ['10.0.0.1', '10.0.0.2'])).toBe('1.2.3.4')
    expect(clientAddress(new Request('http://test/'), [])).toBe('unknown')
  })
})

describe.runIf(await reachable())('health endpoints', () => {
  let server: TestServer

  beforeAll(async () => {
    server = await createMongocampTestServer()
  })
  afterAll(async () => {
    await server?.close()
  })

  it('answers live and ready without authentication, with messages for administrators only', async () => {
    expect(await (await get(server.core, '/health/live')).json()).toEqual({ status: 'ok', checks: [] })
    const ready = await get(server.core, '/health/ready')
    expect(ready.status).toBe(200)
    expect(await ready.json()).toEqual({ status: 'ok', checks: [{ name: 'mongodb', ok: true }, { name: 'migrations', ok: true }, { name: 'shutdown', ok: true }] })
  })

  it('is not ready while migrations are pending (MIGRATIONS_ON_START=off)', async () => {
    const other = await createMongocampTestServer({ config: { MIGRATIONS_ON_START: 'off' } })
    try {
      await other.core.use(migrations([{ id: '2026-12-01-later', up: () => {} }]))
      // off does not wait for them
      expect((await get(other.core, '/health/ready')).status).toBe(200)
      other.core.context.migrations!.done = false
      const answer = await get(other.core, '/health/ready')
      expect(answer.status).toBe(503)
      expect((await answer.json() as { checks: unknown[] }).checks).toContainEqual({ name: 'migrations', ok: false })
      await other.core.context.migrations!.up()
      expect((await get(other.core, '/health/ready')).status).toBe(200)
    }
    finally {
      await other.close()
    }
  })

  it('answers 503 when MongoDB is gone, live stays 200', async () => {
    const database = `mongocamp_health_${randomBytes(4).toString('hex')}`
    const core = await createMongocampServer({ env: {}, connectionUri: mongoUrl, configRefresh: false, jobs: { enabled: false, refresh: false }, config: { CONNECTION_DATABASE: database, AUTH_HANDLER: 'static', AUTH_USERS: JSON.stringify([{ userId: TestAdmin.id, password: TestAdmin.password, roles: ['admin'] }]), AUTH_ROLES: JSON.stringify([{ name: 'admin', isAdmin: true, collectionGrants: [] }]) } })
    const { authToken } = await (await login(core, TestAdmin.id, TestAdmin.password)).json() as { authToken: string }
    await core.context.database.client.close()
    const answer = await get(core, '/health/ready', { headers: { authorization: `Bearer ${authToken}` } })
    expect(answer.status).toBe(503)
    const body = await answer.json() as { checks: Array<{ name: string, ok: boolean, message?: string }> }
    expect(body.checks[0]).toMatchObject({ name: 'mongodb', ok: false })
    expect((await get(core, '/health/live')).status).toBe(200)
    await core.close().catch(() => undefined)
    expect((await get(core, '/health/live')).status).toBe(503)
  })
})

describe.runIf(await reachable())('rate limiting', () => {
  const database = `mongocamp_ratelimit_${randomBytes(4).toString('hex')}`
  const users = JSON.stringify([{ userId: 'ann', password: 'ann-password', roles: [] }])
  const servers: MongocampServer[] = []
  const start = async (config: Record<string, unknown>) => {
    const core = await createMongocampServer({ env: {}, connectionUri: mongoUrl, configRefresh: false, jobs: { enabled: false, refresh: false }, config: { CONNECTION_DATABASE: database, AUTH_HANDLER: 'static', AUTH_USERS: users, AUTH_ROLES: '[]', ...config } })
    servers.push(core)
    return core
  }

  afterAll(async () => {
    await Promise.allSettled(servers.map(server => server.close()))
    const client = new MongoClient(mongoUrl)
    await client.db(database).dropDatabase().catch(() => undefined)
    await client.close()
  })

  it('limits failed logins by default (3.0.0: 10/15m), an empty RATE_LIMIT_LOGIN switches it off', async () => {
    const limited = await start({})
    for (let i = 0; i < 10; i++) {
      expect((await login(limited, 'ann', 'wrong', '203.0.113.9')).status).toBe(401)
    }
    expect((await login(limited, 'ann', 'wrong', '203.0.113.9')).status).toBe(429)
    const core = await start({ RATE_LIMIT_LOGIN: '' })
    for (let i = 0; i < 12; i++) {
      expect((await login(core, 'ann', 'wrong', '203.0.113.1')).status).toBe(401)
    }
    expect((await get(core, '/system/capabilities', { headers: { authorization: `Basic ${btoa('ann:ann-password')}` } })).status).toBe(200)
  })

  it('answers the 11th failed login with 429 and Retry-After; a success resets; another address is not affected', async () => {
    const core = await start({ RATE_LIMIT_LOGIN: '10/15m' })
    for (let i = 0; i < 10; i++) {
      expect((await login(core, 'ann', 'wrong', '203.0.113.2')).status).toBe(401)
    }
    const limited = await login(core, 'ann', 'ann-password', '203.0.113.2')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('x-error-code')).toBe('4291')
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await login(core, 'ann', 'ann-password', '203.0.113.3')).status).toBe(200)
    // a spoofed X-Forwarded-For without a trusted proxy changes nothing
    expect((await login(core, 'ann', 'wrong', '203.0.113.2', '198.51.100.1')).status).toBe(429)
    // Basic auth counts too
    for (let i = 0; i < 10; i++) {
      const request = new Request('http://test/system/capabilities', { headers: { authorization: `Basic ${btoa('ann:nope')}` } })
      Object.defineProperty(request, 'ip', { value: '203.0.113.4' })
      expect((await core.fetch(request)).status).toBe(401)
    }
    const basic = new Request('http://test/system/capabilities', { headers: { authorization: `Basic ${btoa('ann:ann-password')}` } })
    Object.defineProperty(basic, 'ip', { value: '203.0.113.4' })
    expect((await core.fetch(basic)).status).toBe(429)
    // a successful login resets the count
    for (let i = 0; i < 9; i++) {
      await login(core, 'ann', 'wrong', '203.0.113.5')
    }
    expect((await login(core, 'ann', 'ann-password', '203.0.113.5')).status).toBe(200)
    for (let i = 0; i < 9; i++) {
      expect((await login(core, 'ann', 'wrong', '203.0.113.5')).status).toBe(401)
    }
    const capabilities = await (await get(core, '/system/capabilities', { headers: { authorization: `Basic ${btoa('ann:ann-password')}` } })).json() as { limits: Record<string, unknown> }
    expect(capabilities.limits).toMatchObject({ rateLimitLogin: '10/15m', rateLimitRequests: '' })
  })

  it('shares the counts of the mongo store between instances, and limits requests', async () => {
    const config = { RATE_LIMIT_LOGIN: '3/15m', RATE_LIMIT_STORE: 'mongo', RATE_LIMIT_REQUESTS: '5/1m' }
    const [first, second] = [await start(config), await start(config)]
    await login(first, 'ann', 'wrong', '203.0.113.9')
    await login(second, 'ann', 'wrong', '203.0.113.9')
    await login(first, 'ann', 'wrong', '203.0.113.9')
    expect((await login(second, 'ann', 'ann-password', '203.0.113.9')).status).toBe(429)
    const key = { headers: { 'x-auth-apikey': 'some-key' } }
    const statuses: number[] = []
    for (let i = 0; i < 7; i++) {
      statuses.push((await get(i % 2 === 0 ? first : second, '/version', key)).status)
    }
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200])
    expect(statuses.slice(5)).toEqual([429, 429])
  })
})

describe.runIf(await reachable())('backup and restore', () => {
  let server: TestServer
  let directory: string
  const client = new MongoClient(mongoUrl)
  const restored: string[] = []

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'mongocamp-backup-'))
    server = await createMongocampTestServer({ config: { BACKUP_RETENTION: 2 } })
    const db = server.core.context.database.db()
    await db.createCollection('orders', { validator: { $jsonSchema: { bsonType: 'object', required: ['item'] } } })
    await db.collection('orders').insertMany([
      { _id: new ObjectId(), item: 'book', qty: Long.fromString('9007199254740993'), price: Decimal128.fromString('12.30'), at: new Date('2026-12-01T10:00:00Z'), small: new Int32(3), ratio: new Double(1) },
      { _id: new ObjectId(), item: 'pen', qty: Long.fromNumber(2), price: Decimal128.fromString('1.05'), at: new Date('2026-12-02T10:00:00Z'), small: new Int32(1), ratio: new Double(0.5) },
    ])
    await db.collection('orders').createIndex({ item: 1 }, { unique: true, name: 'item_unique' })
    await db.collection('mc_settings').insertOne({ key: 'x' })
  })
  afterAll(async () => {
    await server?.close()
    for (const name of restored) {
      await client.db(name).dropDatabase().catch(() => undefined)
    }
    await client.close()
    await rm(directory, { recursive: true, force: true })
  })

  it('writes a backup and restores it into another database with counts, indexes, validators and types', async () => {
    const manifest = (await runBackup(server.core.context, { collections: ['orders', 'mc_settings'] }))!
    expect(manifest.collections.map(entry => [entry.name, entry.count])).toEqual([['orders', 2], ['mc_settings', 1]])
    const into = `${server.database}_copy`
    restored.push(into)
    const result = await restoreBackup(server.core.context, manifest.id, { into })
    expect(result).toEqual({ database: into, collections: [{ name: 'orders', count: 2 }, { name: 'mc_settings', count: 1 }] })
    const source = server.core.context.database.db()
    const target = client.db(into)
    const raw = { promoteValues: false, promoteLongs: false } as const
    expect(await target.collection('orders').find({}, raw).sort({ item: 1 }).toArray()).toEqual(await source.collection('orders').find({}, raw).sort({ item: 1 }).toArray())
    const book = await target.collection('orders').findOne({ item: 'book' }, raw)
    expect(book!.qty).toBeInstanceOf(Long)
    expect(String(book!.qty)).toBe('9007199254740993')
    expect(book!.price).toBeInstanceOf(Decimal128)
    expect(book!.small).toBeInstanceOf(Int32)
    expect((await target.collection('orders').indexes()).find(index => index.name === 'item_unique')).toMatchObject({ unique: true, key: { item: 1 } })
    const options = ((await target.listCollections({ name: 'orders' }).toArray())[0] as { options?: { validator?: unknown } }).options!
    expect(options.validator).toEqual({ $jsonSchema: { bsonType: 'object', required: ['item'] } })
    // no overwrite without replace
    await expect(restoreBackup(server.core.context, manifest.id, { into })).rejects.toThrow(/has documents/)
    await expect(restoreBackup(server.core.context, manifest.id, { into, replace: true, collections: ['orders'] })).resolves.toMatchObject({ collections: [{ name: 'orders', count: 2 }] })
  })

  it('keeps BACKUP_RETENTION backups, by default the declared and internal collections', async () => {
    for (let i = 0; i < 3; i++) {
      await runBackup(server.core.context)
    }
    const backups = await listBackups(server.core.context)
    expect(backups).toHaveLength(2)
    expect(backups[0]!.collections.map(entry => entry.name)).toContain('mc_settings')
    expect(backups[0]!.collections.map(entry => entry.name)).not.toContain('orders')
    const response = await server.admin.fetch('/system/backups')
    expect((await response.json() as unknown[]).length).toBe(2)
  })

  it('the directory storage lists only directories (backups), keeps the newest BACKUP_RETENTION and survives a missing directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mongocamp-backup-ids-'))
    const base = join(root, 'not-yet')
    const other = await createMongocampTestServer({ config: { BACKUP_DIRECTORY: base, BACKUP_RETENTION: 2 } })
    try {
      // the directory does not exist yet: nothing listed, no error
      expect(await listBackups(other.core.context)).toEqual([])
      await other.core.context.database.db().collection('mc_things').insertOne({ n: 1 })
      // a backup that never finished (a backup id, no manifest) is removed; a directory that is no backup id is not ours (C6)
      await mkdir(join(base, '1999-01-01T00-00-00-000Z-abcdef'), { recursive: true })
      await mkdir(join(base, '1999-old-without-manifest'), { recursive: true })
      await mkdir(join(base, 'documents'), { recursive: true })
      await writeFile(join(base, 'documents', 'important.txt'), 'not a backup')
      await writeFile(join(base, 'stray-file.txt'), 'not a backup')
      for (let i = 0; i < 3; i++) {
        await runBackup(other.core.context, { collections: ['mc_things'] })
      }
      // the two newest remain, the older ones (also the unfinished one) are removed; what is no backup id stays, with its content
      const names = (await readdir(base)).sort()
      const unrelated = ['1999-old-without-manifest', 'documents', 'stray-file.txt']
      expect(names).toEqual(expect.arrayContaining(unrelated))
      expect(names).not.toContain('1999-01-01T00-00-00-000Z-abcdef')
      expect(names.filter(name => !unrelated.includes(name))).toHaveLength(2)
      expect(await readdir(join(base, 'documents'))).toEqual(['important.txt'])
      expect(await listBackups(other.core.context)).toHaveLength(2)
    }
    finally {
      await other.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('the GridFS storage counts a backup once however many files it has, and ignores files without a backup id', async () => {
    const other = await createMongocampTestServer({ config: { BACKUP_RETENTION: 2 } })
    try {
      const db = other.core.context.database.db()
      await db.collection('mc_things').insertMany([{ n: 1 }, { n: 2 }])
      const files = db.collection(`${other.core.context.database.internalCollectionName('backups')}.files`)
      await files.insertMany([
        { filename: 'x/empty', length: 0, chunkSize: 1, uploadDate: new Date(), metadata: { backupId: '' } },
        { filename: 'x/null', length: 0, chunkSize: 1, uploadDate: new Date(), metadata: { backupId: null } },
        { filename: 'x/none', length: 0, chunkSize: 1, uploadDate: new Date() },
      ])
      // each backup has a file per collection and the manifest, all with the same backupId
      for (let i = 0; i < 3; i++) {
        await runBackup(other.core.context, { collections: ['mc_things', 'mc_settings'] })
      }
      expect(await listBackups(other.core.context)).toHaveLength(2)
      // retention removed one backup (all its files), never the files without id
      expect(await files.countDocuments({ 'metadata.backupId': { $nin: ['', null] }, 'filename': /^[^x]/ })).toBeGreaterThan(0)
      expect(await files.countDocuments({ filename: /^x\// })).toBe(3)
      expect((await files.distinct('metadata.backupId')).filter(id => typeof id === 'string' && id !== '')).toHaveLength(2)
    }
    finally {
      await other.close()
    }
  })

  it('writes into a directory with BACKUP_DIRECTORY', async () => {
    const other = await createMongocampTestServer({ config: { BACKUP_DIRECTORY: directory } })
    try {
      await other.core.context.database.db().collection('mc_things').insertOne({ n: 1 })
      const response = await other.admin.fetch('/system/backups', { method: 'POST' })
      const manifest = await response.json() as { id: string }
      expect(response.status).toBe(200)
      const into = `${other.database}_dir`
      restored.push(into)
      expect((await restoreBackup(other.core.context, manifest.id, { into, collections: ['mc_things'] })).collections).toEqual([{ name: 'mc_things', count: 1 }])
    }
    finally {
      await other.close()
    }
  })

  // 4.0.5: failed and incomplete backups, restore with replace through a temporary collection
  const backupId = (at: Date) => `${at.toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`
  const storages = [
    {
      kind: 'directory',
      start: async () => {
        const base = await mkdtemp(join(tmpdir(), 'mongocamp-backup-partial-'))
        const server = await createMongocampTestServer({ config: { BACKUP_DIRECTORY: base, BACKUP_RETENTION: 2 } })
        return {
          server,
          // a backup that never finished: files, no manifest
          partial: async (id: string) => {
            await mkdir(join(base, id), { recursive: true })
            await writeFile(join(base, id, 'mc_things.ndjson.gz'), gzipSync('{"n":1}\n'))
          },
          ids: async () => (await readdir(base)).sort(),
          close: async () => {
            await server.close()
            await rm(base, { recursive: true, force: true })
          },
        }
      },
    },
    {
      kind: 'GridFS',
      start: async () => {
        const server = await createMongocampTestServer({ config: { BACKUP_RETENTION: 2 } })
        const db = server.core.context.database.db()
        const bucketName = server.core.context.database.internalCollectionName('backups')
        return {
          server,
          partial: async (id: string) => {
            await pipeline(Readable.from([gzipSync('{"n":1}\n')]), new GridFSBucket(db, { bucketName }).openUploadStream(`${id}/mc_things.ndjson.gz`, { metadata: { backupId: id } }))
          },
          ids: async () => (await db.collection(`${bucketName}.files`).distinct('metadata.backupId')).map(String).sort(),
          close: () => server.close(),
        }
      },
    },
  ]

  it.each(storages)('the retention counts only complete backups and never removes them for partial ones ($kind)', async ({ start }) => {
    const storage = await start()
    try {
      await storage.server.core.context.database.db().collection('mc_things').insertOne({ n: 1 })
      const good = [(await runBackup(storage.server.core.context, { collections: ['mc_things'] }))!.id, (await runBackup(storage.server.core.context, { collections: ['mc_things'] }))!.id]
      // younger partial backups (newer than the good ones, maybe still running elsewhere)
      const partial = [backupId(new Date()), backupId(new Date(Date.now() + 1))]
      for (const id of partial) {
        await storage.partial(id)
      }
      const newest = (await runBackup(storage.server.core.context, { collections: ['mc_things'] }))!.id
      expect((await listBackups(storage.server.core.context)).map(manifest => manifest.id)).toEqual([newest, good[1]])
      expect(await storage.ids()).toEqual([good[1], ...partial, newest].sort())
    }
    finally {
      await storage.close()
    }
  })

  it.each(storages)('the retention removes a partial backup older than a day and leaves a young one ($kind)', async ({ start }) => {
    const storage = await start()
    try {
      await storage.server.core.context.database.db().collection('mc_things').insertOne({ n: 1 })
      const good = (await runBackup(storage.server.core.context, { collections: ['mc_things'] }))!.id
      const old = backupId(new Date(Date.now() - 25 * 60 * 60 * 1000))
      const young = backupId(new Date(Date.now() - 60 * 60 * 1000))
      await storage.partial(old)
      await storage.partial(young)
      const id = (await runBackup(storage.server.core.context, { collections: ['mc_things'] }))!.id
      expect(await storage.ids()).toEqual([young, good, id].sort())
    }
    finally {
      await storage.close()
    }
  })

  it.each(storages)('a failed backup leaves no files and runs no retention ($kind)', async ({ start }) => {
    const storage = await start()
    const db = storage.server.core.context.database.db()
    const find = Collection.prototype.find
    // the second collection fails while it is read
    const spy = vi.spyOn(Collection.prototype, 'find').mockImplementation(function (this: Collection, ...args: Parameters<Collection['find']>) {
      if (this.collectionName !== 'mc_failing') {
        return find.apply(this, args)
      }
      return (async function* () {
        yield { n: 1 }
        throw new Error('lost connection')
      })() as never
    })
    try {
      await db.collection('mc_things').insertOne({ n: 1 })
      await db.collection('mc_failing').insertOne({ n: 1 })
      const good = [(await runBackup(storage.server.core.context, { collections: ['mc_things'] }))!.id, (await runBackup(storage.server.core.context, { collections: ['mc_things'] }))!.id]
      for (let i = 0; i < 3; i++) {
        await expect(runBackup(storage.server.core.context, { collections: ['mc_things', 'mc_failing'] })).rejects.toThrow(/lost connection/)
      }
      expect(await storage.ids()).toEqual(good.sort())
      expect((await listBackups(storage.server.core.context)).map(manifest => manifest.id)).toEqual([...good].reverse())
    }
    finally {
      spy.mockRestore()
      await storage.close()
    }
  })

  it('a restore with replace from a corrupt backup leaves the collection untouched and no temporary collection', async () => {
    const base = await mkdtemp(join(tmpdir(), 'mongocamp-backup-corrupt-'))
    const other = await createMongocampTestServer({ config: { BACKUP_DIRECTORY: base } })
    try {
      const db = other.core.context.database.db()
      await db.createCollection('orders', { validator: { $jsonSchema: { bsonType: 'object', required: ['item'] } } })
      await db.collection('orders').createIndex({ item: 1 }, { unique: true, name: 'item_unique' })
      // more than one batch, so documents are inserted before the error
      await db.collection('orders').insertMany(Array.from({ length: 2500 }, (_, i) => ({ item: `item-${i}`, text: randomBytes(16).toString('hex') })))
      const manifest = (await runBackup(other.core.context, { collections: ['orders'] }))!
      await db.collection('orders').deleteMany({ item: { $nin: ['item-1', 'item-2'] } })
      const before = (await db.listCollections({}, { nameOnly: true }).toArray()).map(entry => entry.name).sort()
      const file = join(base, manifest.id, 'orders.ndjson.gz')
      const data = await readFile(file)
      // a truncated gzip file
      await writeFile(file, data.subarray(0, Math.floor(data.length * 0.8)))
      await expect(restoreBackup(other.core.context, manifest.id, { into: other.database, replace: true })).rejects.toThrow()
      // a line that is no Extended JSON
      await writeFile(file, gzipSync(`${'{"item":"x"}\n'.repeat(1500)}{not json\n`))
      await expect(restoreBackup(other.core.context, manifest.id, { into: other.database, replace: true })).rejects.toThrow()
      expect((await db.listCollections({}, { nameOnly: true }).toArray()).map(entry => entry.name).sort()).toEqual(before)
      expect((await db.collection('orders').find({}, { projection: { _id: 0, item: 1 } }).sort({ item: 1 }).toArray()).map(entry => entry.item)).toEqual(['item-1', 'item-2'])
      expect((await db.collection('orders').indexes()).map(index => index.name)).toContain('item_unique')
    }
    finally {
      await other.close()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('a restore with replace swaps the documents and keeps the indexes and the validator', async () => {
    const into = `${server.database}_replace`
    restored.push(into)
    const target = client.db(into)
    await target.createCollection('orders')
    await target.collection('orders').insertMany([{ item: 'old-1' }, { item: 'old-2' }, { item: 'old-3' }])
    const manifest = (await runBackup(server.core.context, { collections: ['orders'] }))!
    const result = await restoreBackup(server.core.context, manifest.id, { into, replace: true })
    expect(result).toEqual({ database: into, collections: [{ name: 'orders', count: 2 }] })
    expect((await target.collection('orders').find({}).sort({ item: 1 }).toArray()).map(entry => entry.item)).toEqual(['book', 'pen'])
    expect((await target.collection('orders').indexes()).find(index => index.name === 'item_unique')).toMatchObject({ unique: true, key: { item: 1 } })
    const options = ((await target.listCollections({ name: 'orders' }).toArray())[0] as { options?: { validator?: unknown } }).options!
    expect(options.validator).toEqual({ $jsonSchema: { bsonType: 'object', required: ['item'] } })
    expect((await target.listCollections({}, { nameOnly: true }).toArray()).map(entry => entry.name)).toEqual(['orders'])
    // a view with the name is replaced as before (a rename cannot replace a view)
    await target.collection('orders').drop()
    await target.createCollection('source')
    await target.createCollection('orders', { viewOn: 'source', pipeline: [] })
    await expect(restoreBackup(server.core.context, manifest.id, { into, replace: true })).resolves.toEqual(result)
    expect((await target.listCollections({ name: 'orders' }).toArray())[0]!.type).toBe('collection')
    expect(await target.collection('orders').countDocuments()).toBe(2)
  })
})
