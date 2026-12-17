import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Collection, FindCursor, MongoClient } from 'mongodb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineMongocampCollection, MongoRateLimitStore } from '../src'
import { hashPassword } from '../src/auth/password'
import { RevalidateMs, TokenCache } from '../src/auth/token-cache'
import type { UserInformation } from '../src/auth/model'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'
import { Outbox } from '../src/events/outbox'
import { RateLimitsCollection } from '../src/http/rate-limit'
import { listBackups, runBackup } from '../src/jobs/backup'
import { createMongocampTestServer, TestAdmin } from '../src/testing'

// Call-count budgets: how many database round trips the hot paths make. No timing, only counts of driver calls; a change that adds a round
// trip fails here. A budget is changed on purpose (see brain/codebase/performance.md, "Call-count budgets"), not to make a test green.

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

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > end) {
      throw new Error('timed out')
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const Methods = ['find', 'findOne', 'findOneAndUpdate', 'updateMany', 'updateOne', 'deleteMany', 'bulkWrite', 'insertMany', 'aggregate', 'distinct'] as const
type Method = typeof Methods[number]

/**
 * Spies on the driver (calling through) and counts only the calls on ONE collection of ONE database (`scope`), so background work of other
 * servers, pollers or collections in the same process is not counted.
 */
function spyOnDriver(scope: { db: string, collection: string | RegExp }) {
  const spies = Methods.map(method => [method, vi.spyOn(Collection.prototype, method as 'find')] as const)
  const inScope = (context: unknown): boolean => {
    const { dbName, collectionName } = context as Collection
    return dbName === scope.db && (typeof scope.collection === 'string' ? collectionName === scope.collection : scope.collection.test(collectionName))
  }
  const spyOf = (method: Method) => spies.find(([name]) => name === method)![1]
  return {
    count: (method: Method): number => spyOf(method).mock.contexts.filter(inScope).length,
    /** The filters of the `find` calls in scope. */
    findFilters: (): unknown[] => spyOf('find').mock.calls.filter((_, i) => inScope(spyOf('find').mock.contexts[i])).map(args => args[0]),
    total: (): number => Methods.reduce((sum, method) => sum + spyOf(method).mock.contexts.filter(inScope).length, 0),
  }
}

// the server tests start a real server: more than the 5 s default under the load of a parallel run
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

afterEach(() => {
  vi.restoreAllMocks()
})

const notes = defineMongocampCollection({ name: 'perf_notes', schema: z.object({ text: z.string() }) })

describe.runIf(await reachable())('call-count budgets', () => {
  // 1. GET /admin/users: the roles of all users of a page come from ONE query, whatever the number of users
  it('GET /admin/users reads the roles with a fixed 2 queries for 10 and for 100 users', async () => {
    // the users of the database: the test administrator is stored first (else the first start makes one with a random password)
    const name = `mongocamp_test_${randomBytes(6).toString('hex')}`
    const client = await new MongoClient(mongoUrl).connect()
    await client.db(name).collection('mc_users').insertOne({ userId: TestAdmin.id, password: await hashPassword(TestAdmin.password), apiKey: null, roles: ['admin'] })
    await client.db(name).collection('mc_roles').insertOne({ name: 'admin', isAdmin: true, collectionGrants: [] })
    await client.close()
    const server = await createMongocampTestServer({ database: name, config: { AUTH_HANDLER: 'mongo' } })
    try {
      const holder = server.core.context.auth.mongoHolder!
      let small = 0
      const rolesOf = async (rows: number) => {
        const driver = spyOnDriver({ db: name, collection: /roles$/ })
        const response = await server.admin.fetch(`/admin/users?rowsPerPage=${rows}`)
        expect(((await response.json()) as unknown[]).length).toBeGreaterThanOrEqual(rows)
        const count = driver.count('find')
        vi.restoreAllMocks()
        return count
      }
      for (let n = 0; n < 100; n++) {
        await holder.addUser({ userId: `perf-user-${n}`, password: 'x', apiKey: null, roles: n % 2 === 0 ? ['adminRole'] : ['perfRole'] })
        if (n === 9) {
          small = await rolesOf(10)
        }
      }
      // 2 finds on the roles collection: 1 for the roles of the calling administrator (authenticate) and 1 for the profiles of the whole
      // page (profilesOf matches the roles in memory); a per-user lookup would make it 1 + number of users
      expect(small).toBe(2)
      expect(await rolesOf(100)).toBe(small)
    }
    finally {
      await server.close()
    }
  })

  // 2. rate limit: ONE findOneAndUpdate per hit, never a findOne, also when the window rotates
  it('MongoRateLimitStore makes 1 findOneAndUpdate and 0 findOne per hit across a window boundary', async () => {
    const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
    const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
    await database.connect()
    try {
      const windowMs = 60_000
      let now = 10 * windowMs + 50_000
      const store = new MongoRateLimitStore(database, () => now)
      await store.hit('warm', windowMs)
      const driver = spyOnDriver({ db: database.db().databaseName, collection: database.internalCollectionName(RateLimitsCollection) })
      for (let n = 0; n < 20; n++) {
        await store.hit('key', windowMs)
        // 20 steps of 7 s: the window of 60 s rotates after the 2nd hit
        now += 7_000
      }
      expect(Math.floor((now - 7_000) / windowMs)).toBeGreaterThan(10)
      expect(driver.count('findOneAndUpdate')).toBe(20)
      expect(driver.count('findOne')).toBe(0)
      // nothing else on the rate-limit collection
      expect(driver.total()).toBe(20)
    }
    finally {
      await database.db().dropDatabase()
      await database.close()
    }
  })

  // 3. outbox: the dispatch of the backlog is find ids, claim (updateMany), find claimed, deleteMany = 4 calls, however many entries
  it('Outbox.dispatchLeft makes the same few calls for 10 and 1000 entries', async () => {
    const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
    const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
    await database.connect()
    try {
      const published: unknown[] = []
      const events = { has: () => true, publish: (_name: string, payload: unknown) => void published.push(payload) }
      const logger = { info: () => undefined, error: (...args: unknown[]) => {
        throw new Error(String(args[0]))
      } }
      const outbox = new Outbox({ database, config, events, logger } as never)
      const callsFor = async (size: number) => {
        await outbox.collection.insertMany(Array.from({ length: size }, (_, n) => ({ event: 'document:create' as const, payload: { n }, createdAt: new Date(0) })) as never)
        published.length = 0
        const driver = spyOnDriver({ db: outbox.collection.dbName, collection: outbox.collection.collectionName })
        await outbox.dispatchLeft()
        const calls = driver.total()
        vi.restoreAllMocks()
        expect(published).toHaveLength(size)
        expect(await outbox.collection.countDocuments()).toBe(0)
        return calls
      }
      const small = await callsFor(10)
      const large = await callsFor(1000)
      // find ids + updateMany claim + find claimed + deleteMany = 4; 6 leaves room for one more read or retry, not for a call per entry
      expect(small).toBeLessThanOrEqual(6)
      expect(large).toBeLessThanOrEqual(6)
      expect(large).toBe(small)
    }
    finally {
      await database.db().dropDatabase()
      await database.close()
    }
  })

  // 4. token cache
  it('the token cache reads the user once per user for parallel revalidations, once per token for a first load', async () => {
    const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
    const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
    await database.connect()
    try {
      const user: UserInformation = { userId: 'perf', password: 'x', apiKey: null, roles: ['adminRole'] }
      let clock = Date.now()
      let findUser = 0
      // while set, a user read waits for it: the first loads of the 50 tokens all join the one shared read before it finishes
      let gate: Promise<void> | undefined
      const newCache = () => new TokenCache(database, config, async () => {
        findUser += 1
        await gate
        return user
      }, () => clock)
      const cache = newCache()
      await cache.createIndexes()
      const tokens = Array.from({ length: 50 }, () => `token-${randomBytes(8).toString('hex')}`)
      for (const token of tokens) {
        await cache.saveToken(token, user)
      }
      // in memory and older than RevalidateMs: the 50 revalidations share ONE findUser (one per user and UserCacheMs)
      clock += RevalidateMs + 1
      findUser = 0
      const results = await Promise.all(tokens.map(token => cache.validateToken(token)))
      expect(results.every(result => result !== undefined)).toBe(true)
      expect(findUser).toBe(1)
      // not in memory (another instance): the concurrent first loads of the tokens of one user share ONE findUser
      const other = newCache()
      findUser = 0
      let release!: () => void
      gate = new Promise<void>((resolve) => {
        release = resolve
      })
      // count the token lookups that have FINISHED: a load joins the shared user read right after its own findOne (TokenCache.load -> firstUser)
      const tokenCollection = other.collection
      const originalFindOne = Collection.prototype.findOne
      let lookups = 0
      vi.spyOn(Collection.prototype, 'findOne').mockImplementation(function (this: Collection, ...args: unknown[]) {
        const result = (originalFindOne as (...a: unknown[]) => Promise<unknown>).apply(this, args)
        if (this.dbName === tokenCollection.dbName && this.collectionName === tokenCollection.collectionName) {
          void result.finally(() => {
            lookups += 1
          }).catch(() => undefined)
        }
        return result
      } as never)
      const loading = Promise.all(tokens.map(token => other.validateToken(token)))
      const deadline = Date.now() + 10_000
      while (lookups < tokens.length) {
        if (Date.now() > deadline) {
          release()
          await loading.catch(() => undefined)
          throw new Error(`only ${lookups} of ${tokens.length} token lookups finished within 10 s`)
        }
        await new Promise(resolve => setImmediate(resolve))
      }
      // one more macrotask turn: the continuations of the loads (firstUser) have run
      await new Promise(resolve => setImmediate(resolve))
      release()
      const loaded = await loading
      expect(loaded.every(result => result !== undefined)).toBe(true)
      expect(findUser).toBe(1)
      gate = undefined
      // validating the same tokens again (all in memory, fresh) reads nothing
      findUser = 0
      await Promise.all(tokens.map(token => other.validateToken(token)))
      expect(findUser).toBe(0)
      cache.close()
      other.close()
    }
    finally {
      await database.db().dropDatabase()
      await database.close()
    }
  })

  // 5. queue: an idle poll costs one findOneAndUpdate per phase whatever the concurrency, a busy poll one per claimed job
  it('a queue poll makes no find; an empty queue costs <= 2 findOneAndUpdate for any concurrency; a busy poll claims with N', async () => {
    const server = await createMongocampTestServer({ config: { QUEUE_WORKER: false } })
    try {
      const queue = server.core.queue
      const scope = { db: queue.collection.dbName, collection: queue.collection.collectionName }
      queue.handle('perf', () => undefined)
      // empty: 2 phases (pending, expired lease), each probes with ONE claim and finds nothing
      for (const slots of [1, 8]) {
        const driver = spyOnDriver(scope)
        expect(await queue.claimMany(slots)).toEqual([])
        expect(driver.count('findOneAndUpdate')).toBeLessThanOrEqual(2)
        expect(driver.count('find')).toBe(0)
        vi.restoreAllMocks()
      }
      for (let n = 0; n < 20; n++) {
        await server.core.enqueue('perf', { n })
      }
      const driver = spyOnDriver(scope)
      expect(await queue.claimMany(4)).toHaveLength(4)
      // plenty of due jobs: the pending phase probes with 1 and claims the other 3 in parallel = 4 calls and fills the slots, so the lease
      // phase is not asked. Tightest bound = N + 0 (without contention each call claims a job; the phases that succeed add no call).
      expect(driver.count('findOneAndUpdate')).toBeLessThanOrEqual(4)
      expect(driver.count('find')).toBe(0)
      expect(driver.total()).toBeLessThanOrEqual(4)
    }
    finally {
      await server.close()
    }
  })

  // 6. webhooks: the documents of one event are read once for all webhooks
  it('5 webhooks with includeDocuments read the documents of a write with 1 find $in', async () => {
    const received: string[] = []
    const receiver = createServer((request, response) => {
      request.on('data', () => undefined)
      request.on('end', () => {
        received.push(request.url ?? '')
        response.end('ok')
      })
    })
    await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`
    const server = await createMongocampTestServer({ collections: [notes], config: { WEBHOOKS_ALLOW_PRIVATE: true, QUEUE_POLL_INTERVAL: 50 } })
    try {
      for (let n = 0; n < 5; n++) {
        await server.admin.fetch('/system/webhooks', { method: 'POST', body: JSON.stringify({ url, events: ['document:create'], collections: ['perf_notes'], includeDocuments: true }) })
      }
      const driver = spyOnDriver({ db: server.core.queue.collection.dbName, collection: 'perf_notes' })
      await server.admin.fetch('/mongodb/collections/perf_notes/documents', { method: 'PUT', body: JSON.stringify({ text: 'one' }) })
      await until(() => received.length === 5)
      // one find with $in for all 5 deliveries (shared by the jobs of the event)
      expect(driver.findFilters().filter(filter => JSON.stringify(filter ?? {}).includes('$in'))).toHaveLength(1)
    }
    finally {
      await server.close()
      await new Promise<void>(resolve => receiver.close(() => resolve()))
    }
  })

  // 7. backup ids: a distinct over the files collection, not a read of all file documents
  it('listing backups asks the ids with 1 distinct and reads no file list', async () => {
    const server = await createMongocampTestServer({ config: { QUEUE_WORKER: false } })
    try {
      await runBackup(server.core.context)
      await runBackup(server.core.context)
      const driver = spyOnDriver({ db: server.core.queue.collection.dbName, collection: /backups\.files$/ })
      const toArray = vi.spyOn(FindCursor.prototype, 'toArray')
      expect(await listBackups(server.core.context)).toHaveLength(2)
      // the ids: one distinct (the manifests are read by filename, with find().limit(1).next())
      expect(driver.count('distinct')).toBe(1)
      const filesLists = toArray.mock.contexts.filter((context) => {
        const { db, collection } = (context as unknown as { namespace: { db: string, collection: string } }).namespace
        return db === server.core.queue.collection.dbName && /backups\.files$/.test(collection)
      })
      expect(filesLists).toHaveLength(0)
    }
    finally {
      await server.close()
    }
  })
})
