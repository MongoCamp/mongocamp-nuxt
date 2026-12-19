import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TestServer } from '../src/testing'
import { createMongocampTestServer } from '../src/testing'

// security review N5: the documents read for the listeners of a write (oldValues) are bounded by a count and by bytes, and a listener can tell

interface Seen { count: number, truncated: unknown, matched: number }

async function serverWith(config: Record<string, unknown>): Promise<{ server: TestServer, seen: Seen[], warnings: string[] }> {
  const server = await createMongocampTestServer({ config })
  const seen: Seen[] = []
  const warnings: string[] = []
  vi.spyOn(server.core.context.logger, 'warn').mockImplementation(message => void warnings.push(message))
  for (const name of ['document:update', 'document:delete'] as const) {
    server.core.context.events.on(name, (event) => {
      const response = name === 'document:update' ? (event as { updateResponse: { matchedCount: number } }).updateResponse.matchedCount : (event as { deleteResponse: { count?: number, deletedCount?: number } }).deleteResponse.count ?? 0
      seen.push({ count: event.oldValues.length, truncated: (event as { oldValuesTruncated?: unknown }).oldValuesTruncated, matched: response })
    })
  }
  return { server, seen, warnings }
}
const rows = (count: number, pad = 0) => Array.from({ length: count }, (_, index) => ({ group: 'a', index, pad: 'x'.repeat(pad) }))

describe('oldValues of a write of many documents', () => {
  describe('the count (EVENTS_OLD_VALUES_MAX)', () => {
    let server: TestServer
    let seen: Seen[]
    let warnings: string[]
    beforeAll(async () => {
      ({ server, seen, warnings } = await serverWith({ EVENTS_OLD_VALUES_MAX: 5 }))
    })
    afterAll(async () => {
      await server?.close()
    })

    it('reads up to the cap, says so, and warns once per write; the write itself is complete', async () => {
      const notes = server.admin.collection('n5_count')
      await notes.insertMany(rows(12))
      const response = await notes.updateMany({ group: 'a' }, { touched: true })
      expect(response.modifiedCount).toBe(12)
      expect(seen.at(-1)).toEqual({ count: 5, truncated: true, matched: 12 })
      expect(warnings.filter(message => message.includes('n5_count'))).toHaveLength(1)
      expect(warnings.find(message => message.includes('n5_count'))).toMatch(/EVENTS_OLD_VALUES_MAX/)
    })

    it('does not say it for a write that fits, and does not warn', async () => {
      const notes = server.admin.collection('n5_fits')
      await notes.insertMany(rows(4))
      seen.length = 0
      warnings.length = 0
      await notes.updateMany({ group: 'a' }, { touched: true })
      expect(seen.at(-1)).toEqual({ count: 4, truncated: undefined, matched: 4 })
      expect(warnings).toEqual([])
    })

    it('does the same for a delete of many', async () => {
      const notes = server.admin.collection('n5_delete')
      await notes.insertMany(rows(9))
      await notes.removeMany({ group: 'a' })
      expect(seen.at(-1)).toMatchObject({ count: 5, truncated: true })
    })
  })

  describe('the bytes (EVENTS_OLD_VALUES_MAX_BYTES)', () => {
    let server: TestServer
    let seen: Seen[]
    beforeAll(async () => {
      ({ server, seen } = await serverWith({ EVENTS_OLD_VALUES_MAX_BYTES: 5_000 }))
    })
    afterAll(async () => {
      await server?.close()
    })

    it('stops before the documents are more than the budget, and says so', async () => {
      const notes = server.admin.collection('n5_bytes')
      await notes.insertMany(rows(10, 1_500))
      await notes.updateMany({ group: 'a' }, { touched: true })
      const last = seen.at(-1)!
      expect(last.truncated).toBe(true)
      expect(last.matched).toBe(10)
      // about 1.5 KB each: three fit into 5 KB
      expect(last.count).toBeGreaterThanOrEqual(1)
      expect(last.count).toBeLessThanOrEqual(3)
    })

    it('always reads one document, however big', async () => {
      const notes = server.admin.collection('n5_big')
      await notes.insertMany(rows(2, 20_000))
      seen.length = 0
      await notes.updateMany({ group: 'a' }, { touched: true })
      expect(seen.at(-1)).toMatchObject({ count: 1, truncated: true })
    })
  })

  describe('the defaults', () => {
    let server: TestServer
    let seen: Seen[]
    beforeAll(async () => {
      ({ server, seen } = await serverWith({}))
    })
    afterAll(async () => {
      await server?.close()
    })

    it('read what a normal write needs', async () => {
      const notes = server.admin.collection('n5_default')
      await notes.insertMany(rows(300, 200))
      await notes.updateMany({ group: 'a' }, { touched: true })
      expect(seen.at(-1)).toEqual({ count: 300, truncated: undefined, matched: 300 })
    })
  })
})
