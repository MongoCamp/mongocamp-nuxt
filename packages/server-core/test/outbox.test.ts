import type { ClientSession } from 'mongodb'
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
