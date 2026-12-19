import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineMongocampCollection } from '../src'
import type { TestClient, TestServer } from '../src/testing'
import { createMongocampTestServer } from '../src/testing'

// security review (copy): a copy reaches a collection without the hooks of the document service, so what a declaration guarantees
// (validation, the owner, protected fields) must hold for a copy into it as well

const target = defineMongocampCollection({
  name: 'cp_target',
  schema: z.object({ text: z.string() }),
  validation: 'error',
  owner: { field: 'ownerId' },
  protectedFields: ['internal'],
})
const grant = (name: string, administrate = false) => ({ name, read: true, write: true, administrate, grantType: 'COLLECTION' as const })
const roles = [
  { name: 'copier', isAdmin: false, collectionGrants: [grant('cp_source'), grant('cp_target')] },
  { name: 'owner', isAdmin: false, collectionGrants: [grant('cp_source'), grant('cp_target', true)] },
]

describe('a copy into a declared collection', () => {
  let server: TestServer
  let ann: TestClient
  const targetDocuments = () => server.core.context.database.db().collection('cp_target').find({}).toArray()

  beforeAll(async () => {
    server = await createMongocampTestServer({ collections: [target], roles, users: [{ id: 'ann', roles: ['copier'] }, { id: 'olga', roles: ['owner'] }] })
    ann = await server.as('ann')
    await server.core.context.database.db().collection('cp_source').insertMany([
      { text: 'fine', ownerId: 'bob', internal: 'secret' },
      { text: 42, ownerId: 'bob' },
    ])
  })
  afterAll(async () => {
    await server?.close()
  })

  it('is refused without dropTarget and the administrate grant: a declared collection always exists', async () => {
    const plain = await ann.fetch('/mongodb/collections/cp_source/copy', { method: 'POST', body: JSON.stringify({ target: 'cp_target' }) })
    expect(plain.status).toBe(409)
    const dropped = await ann.fetch('/mongodb/collections/cp_source/copy', { method: 'POST', body: JSON.stringify({ target: 'cp_target', dropTarget: true }) })
    expect([401, 403]).toContain(dropped.status)
    expect(await targetDocuments()).toHaveLength(0)
  })

  const optionsOf = async (name: string) => ((await server.core.context.database.db().listCollections({ name }).toArray())[0] as { options?: Record<string, unknown> } | undefined)?.options ?? {}

  // security review (copy): the replaced collection keeps the validator of the database (the declaration's), or writes with the driver and of
  // other clients are no longer checked
  it('keeps the validator, its level and its action of the collection it replaces, and the data of the source arrives', async () => {
    const before = await optionsOf('cp_target')
    expect(before.validator, 'the declaration has a validator').toBeDefined()
    const olga = await server.as('olga')
    const response = await olga.fetch('/mongodb/collections/cp_source/copy', { method: 'POST', body: JSON.stringify({ target: 'cp_target', dropTarget: true }) })
    expect(response.status).toBe(200)
    const after = await optionsOf('cp_target')
    expect(after.validator).toEqual(before.validator)
    expect(after.validationLevel).toEqual(before.validationLevel)
    expect(after.validationAction).toEqual(before.validationAction)
    // what was copied stays (a validator checks writes, not the documents that are there), and a new write is checked again
    expect(await targetDocuments()).toHaveLength(2)
    await expect(server.core.context.database.db().collection('cp_target').insertOne({ text: 7 })).rejects.toMatchObject({ code: 121 })
  })

  it('keeps the validator of a collection that is not declared too, and leaves a new target without one as before', async () => {
    const db = server.core.context.database.db()
    await db.createCollection('cp_plain', { validator: { $jsonSchema: { bsonType: 'object', required: ['text'] } }, validationLevel: 'moderate', validationAction: 'warn' })
    const admin = server.admin
    const replaced = await admin.fetch('/mongodb/collections/cp_source/copy', { method: 'POST', body: JSON.stringify({ target: 'cp_plain', dropTarget: true }) })
    expect(replaced.status).toBe(200)
    expect(await optionsOf('cp_plain')).toMatchObject({ validationLevel: 'moderate', validationAction: 'warn', validator: { $jsonSchema: { required: ['text'] } } })
    const created = await admin.fetch('/mongodb/collections/cp_source/copy', { method: 'POST', body: JSON.stringify({ target: 'cp_fresh' }) })
    expect(created.status).toBe(200)
    expect(await optionsOf('cp_fresh')).not.toHaveProperty('validator')
  })
})
