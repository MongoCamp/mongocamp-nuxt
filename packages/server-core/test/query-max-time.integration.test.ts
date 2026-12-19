import { Collection, MongoServerError } from 'mongodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { toErrorResponse } from '../src/http/errors'
import type { TestServer } from '../src/testing'
import { createMongocampTestServer } from '../src/testing'

// security review C7: the reads of the document service carry maxTimeMS (QUERY_MAX_TIME, 60 s), so one request cannot keep the database busy for long

type Read = 'find' | 'findOne' | 'aggregate' | 'countDocuments' | 'distinct'
const reads: Read[] = ['find', 'findOne', 'aggregate', 'countDocuments', 'distinct']

/** The options of the driver calls on the collection `namespace` while `work` runs, per method (the calls still run). */
async function optionsOf(namespace: string, work: () => Promise<unknown>): Promise<Record<string, unknown[]>> {
  const seen: Record<string, unknown[]> = {}
  for (const method of reads) {
    const original = (Collection.prototype as unknown as Record<string, (...args: unknown[]) => unknown>)[method]!
    vi.spyOn(Collection.prototype, method as 'find').mockImplementation(function (this: Collection, ...args: unknown[]) {
      if (this.collectionName === namespace) {
        (seen[method] ??= []).push(args[method === 'distinct' ? 2 : 1])
      }
      return original.apply(this, args) as never
    })
  }
  try {
    await work()
  }
  finally {
    vi.restoreAllMocks()
  }
  return seen
}

async function serverWith(config: Record<string, unknown>): Promise<TestServer> {
  const server = await createMongocampTestServer({ config })
  await server.admin.collection('qt').insertMany([{ n: 1, group: 'a' }, { n: 2, group: 'a' }, { n: 3, group: 'b' }])
  return server
}

describe('maxTimeMS of the reads', () => {
  describe('by default (60 s)', () => {
    let server: TestServer
    beforeAll(async () => {
      server = await serverWith({})
    })
    afterAll(async () => {
      await server?.close()
    })
    afterEach(() => vi.restoreAllMocks())

    it('is in the list, count, search, get and aggregation of the routes', async () => {
      const seen = await optionsOf('qt', async () => {
        expect((await server.admin.fetch('/mongodb/collections/qt/documents')).status).toBe(200)
        expect((await server.admin.fetch('/mongodb/collections/qt/documents/count')).status).toBe(200)
        expect((await server.admin.fetch('/mongodb/collections/qt/documents/search', { method: 'POST', body: JSON.stringify({}) })).status).toBe(200)
        expect((await server.admin.fetch('/mongodb/collections/qt/aggregate', { method: 'POST', body: JSON.stringify({ pipeline: [{ stage: '$match', value: { n: { $gte: 1 } } }], allowDiskUse: false }) })).status).toBe(200)
      })
      expect(Object.keys(seen).length).toBeGreaterThan(0)
      for (const [method, calls] of Object.entries(seen)) {
        for (const options of calls) {
          expect(options, method).toMatchObject({ maxTimeMS: 60_000 })
        }
      }
    })

    it('is in the reads of server code too', async () => {
      const seen = await optionsOf('qt', async () => {
        const notes = server.admin.collection('qt')
        await notes.count()
        await notes.find({ filter: { n: { $gte: 1 } } })
        await notes.findPage({ rowsPerPage: 5 })
      })
      expect(Object.keys(seen).length).toBeGreaterThan(0)
      for (const calls of Object.values(seen)) {
        for (const options of calls) {
          expect(options).toMatchObject({ maxTimeMS: 60_000 })
        }
      }
    })
  })

  it('is QUERY_MAX_TIME, and left out with 0s', async () => {
    const short = await serverWith({ QUERY_MAX_TIME: '5s' })
    const off = await serverWith({ QUERY_MAX_TIME: '0s' })
    try {
      const shortSeen = await optionsOf('qt', () => short.admin.fetch('/mongodb/collections/qt/documents'))
      expect(Object.values(shortSeen).flat().length).toBeGreaterThan(0)
      for (const options of Object.values(shortSeen).flat()) {
        expect(options).toMatchObject({ maxTimeMS: 5_000 })
      }
      const offSeen = await optionsOf('qt', () => off.admin.fetch('/mongodb/collections/qt/documents'))
      expect(Object.values(offSeen).flat().length).toBeGreaterThan(0)
      for (const options of Object.values(offSeen).flat()) {
        expect(options ?? {}).not.toHaveProperty('maxTimeMS')
      }
    }
    finally {
      await short.close()
      await off.close()
    }
  }, 30_000)
})

describe('a query that ran out of time', () => {
  const expired = () => new MongoServerError({ ok: 0, errmsg: 'operation exceeded time limit', code: 50, codeName: 'MaxTimeMSExpired' })

  it('answers 503 with a message that says what to change, and no driver text', async () => {
    const response = toErrorResponse(expired(), () => undefined)
    expect(response.status).toBe(503)
    const body = await response.json() as { msg: string }
    expect(body.msg).toMatch(/QUERY_MAX_TIME/)
    expect(body.msg).not.toMatch(/MongoServerError|codeName/)
  })
})
