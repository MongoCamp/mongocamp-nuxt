import type { ClientSession } from 'mongodb'
import { ObjectId } from 'mongodb'
import { describe, expect, it } from 'vitest'
import type { MongocampContext } from '../src/context'
import { Outbox } from '../src/events/outbox'
import type { OutboxEntry } from '../src/events/outbox'

// the stored events of the transactional outbox carry no secret fields of the collection (the password hash of the users)

function outboxWith(stored: OutboxEntry[]): Outbox {
  const database = {
    db: () => ({ databaseName: 'main', collection: () => ({ collectionName: 'mc_outbox', insertMany: async (entries: OutboxEntry[]) => void stored.push(...entries) }) }),
    internalCollectionName: (name: string) => `mc_${name}`,
  }
  return new Outbox({ database, events: { has: () => true } } as unknown as Pick<MongocampContext, 'database' | 'config' | 'events' | 'logger'>)
}

describe('outbox', () => {
  const session = {} as ClientSession

  it('stores no password hash of a users update or create', async () => {
    const stored: OutboxEntry[] = []
    const old = [{ _id: 1, name: 'ann', password: 'hash' }]
    const created = [{ _id: 2, name: 'bob', password: 'hash2' }]
    const update = { collectionName: 'mc_users', oldValues: old, source: 'update' }
    await outboxWith(stored).write([
      { name: 'document:update', payload: update },
      { name: 'document:create', payload: { collectionName: 'mc_users', documents: created } },
    ], session)
    expect(JSON.stringify(stored)).not.toContain('hash')
    expect(stored[0]?.payload).toMatchObject({ oldValues: [{ _id: 1, name: 'ann' }], source: 'update' })
    expect(stored[1]?.payload).toMatchObject({ documents: [{ _id: 2, name: 'bob' }] })
    // the payload of the live listeners is not changed
    expect(old[0]).toHaveProperty('password', 'hash')
  })

  it('keeps every field of other collections', async () => {
    const stored: OutboxEntry[] = []
    await outboxWith(stored).write([{ name: 'document:update', payload: { collectionName: 'accounts', oldValues: [{ _id: 1, password: 'kept' }] } }], session)
    expect(stored[0]?.payload).toMatchObject({ oldValues: [{ _id: 1, password: 'kept' }] })
  })
})

// an in-memory collection with the claim semantics of the outbox (`$in` ids, unclaimed or stale `claimedAt`)
function claimingOutbox(entries: OutboxEntry[], published: string[], now = () => 1_000_000) {
  const calls = { updateMany: 0, updateOne: 0 }
  const inIds = (filter: { _id: { $in: ObjectId[] }, claimedBy?: string }) =>
    entries.filter(entry => filter._id.$in.some(id => id.equals(entry._id)) && (filter.claimedBy === undefined || entry.claimedBy === filter.claimedBy))
  const collection = {
    collectionName: 'mc_outbox',
    updateOne: async () => void calls.updateOne++,
    updateMany: async (filter: { _id: { $in: ObjectId[] } }, update: { $set: { claimedBy: string, claimedAt: Date } }) => {
      calls.updateMany++
      const stale = (filter as unknown as { $or: [unknown, { claimedAt: { $lt: Date } }] }).$or[1].claimedAt.$lt
      const hit = inIds(filter).filter(entry => entry.claimedAt === undefined || entry.claimedAt < stale)
      hit.forEach(entry => Object.assign(entry, update.$set))
      return { modifiedCount: hit.length }
    },
    find: (filter: { _id: { $in: ObjectId[] }, claimedBy?: string } & { createdAt?: unknown }) => ({
      sort: () => ({ limit: () => ({ toArray: async () => [...entries] }), toArray: async () => inIds(filter) }),
    }),
    deleteMany: async (filter: { _id: { $in: ObjectId[] }, claimedBy: string }) => {
      for (const entry of inIds(filter)) {
        entries.splice(entries.indexOf(entry), 1)
      }
    },
  }
  const database = { db: () => ({ collection: () => collection }), internalCollectionName: (name: string) => `mc_${name}` }
  const events = { has: () => true, publish: (_name: string, payload: { n: string }) => void published.push(payload.n) }
  const config = { number: () => 1000 }
  const logger = { info: () => undefined, error: () => undefined }
  return { outbox: new Outbox({ database, events, config, logger } as unknown as Pick<MongocampContext, 'database' | 'config' | 'events' | 'logger'>, now), calls }
}

function storedEntries(count: number): OutboxEntry[] {
  return Array.from({ length: count }, (_, index) => ({ _id: new ObjectId(), event: 'document:create', payload: { n: `e${index}` }, createdAt: new Date(0) }) as OutboxEntry)
}

describe('outbox dispatch', () => {
  it('claims N entries with one write and deletes them', async () => {
    const entries = storedEntries(50)
    const published: string[] = []
    const { outbox, calls } = claimingOutbox(entries, published)
    let live = 0
    await outbox.dispatch(entries.map(entry => entry._id), [() => void live++])
    expect(calls).toEqual({ updateMany: 1, updateOne: 0 })
    expect(live).toBe(1)
    expect(entries).toHaveLength(0)
  })

  it('publishes only what it claimed when another instance holds an entry', async () => {
    const entries = storedEntries(3)
    entries[1]!.claimedBy = 'other'
    entries[1]!.claimedAt = new Date(999_999)
    const published: string[] = []
    const { outbox } = claimingOutbox(entries, published)
    await outbox.dispatch(entries.map(entry => entry._id), [])
    expect(published).toEqual(['e0', 'e2'])
    expect(entries.map(entry => entry.claimedBy)).toEqual(['other'])
  })

  it('dispatchLeft claims the backlog with one write, in order, and two dispatchers never publish an entry twice', async () => {
    const entries = storedEntries(20)
    const published: string[] = []
    const first = claimingOutbox(entries, published)
    const second = claimingOutbox(entries, published)
    await Promise.all([first.outbox.dispatchLeft(), second.outbox.dispatchLeft()])
    expect(published).toEqual(Array.from({ length: 20 }, (_, index) => `e${index}`))
    expect(first.calls.updateMany + second.calls.updateMany).toBe(2)
    expect(entries).toHaveLength(0)
  })

  it('a post-commit dispatch with a throwing listener leaves the unpublished claimed entries and deletes only the published ones', async () => {
    const entries = storedEntries(4)
    entries[0]!.claimedBy = 'other'
    entries[0]!.claimedAt = new Date(999_999)
    const ids = entries.map(entry => entry._id)
    const { outbox } = claimingOutbox(entries, [])
    let count = 0
    ;(outbox as unknown as { context: { events: { publish: () => void } } }).context.events.publish = () => {
      if (++count === 2) {
        throw new Error('listener')
      }
    }
    await expect(outbox.dispatch(ids, [])).rejects.toThrow('listener')
    // e1 was published and deleted; e2 (threw) and e3 stay claimed by this claim, e0 still belongs to the other instance
    expect(entries.map(entry => entry._id)).toEqual([ids[0], ids[2], ids[3]])
    expect(entries[0]!.claimedBy).toBe('other')
    expect(entries[1]!.claimedBy).toBeDefined()
    expect(entries[1]!.claimedBy).not.toBe('other')
    expect(entries[2]!.claimedBy).toBe(entries[1]!.claimedBy)
  })

  it('a throwing in-memory publish after a full claim deletes nothing: the entries stay claimed and are published again later (at least once)', async () => {
    const entries = storedEntries(3)
    const { outbox } = claimingOutbox(entries, [])
    let ran = 0
    await expect(outbox.dispatch(entries.map(entry => entry._id), [() => void ran++, () => {
      throw new Error('listener')
    }, () => void ran++])).rejects.toThrow('listener')
    expect(ran).toBe(1)
    expect(entries).toHaveLength(3)
    expect(entries.every(entry => entry.claimedBy !== undefined)).toBe(true)
  })

  it('keeps the entries that were not published when a listener throws', async () => {
    const entries = storedEntries(3)
    const published: string[] = []
    const { outbox } = claimingOutbox(entries, published)
    let count = 0
    ;(outbox as unknown as { context: { events: { publish: () => void } } }).context.events.publish = () => {
      if (++count === 2) {
        throw new Error('listener')
      }
    }
    await outbox.dispatchLeft()
    expect(entries).toHaveLength(2)
  })
})
