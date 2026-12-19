import { ObjectId } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineMongocampCollection } from '../src'
import type { TestClient, TestServer } from '../src/testing'
import { createMongocampTestServer } from '../src/testing'

// security review (behaviours): the fields that behaviours manage (owner, tenant, timestamps and their users, the version, the soft delete
// mark) and the protected fields cannot be forged by a client through any write route, and a user of another tenant or owner reaches nothing

const docs = defineMongocampCollection({
  name: 'bf_docs',
  schema: z.object({ text: z.string() }),
  timestamps: { createdBy: true, updatedBy: true },
  owner: { field: 'ownerId' },
  softDelete: true,
  versioned: true,
  tenant: { of: ({ user }) => (user.userId === 'ann' ? 'A' : 'B') },
  protectedFields: ['internal'],
})
const roles = [{ name: 'writer', isAdmin: false, collectionGrants: [{ name: 'bf_docs', read: true, write: true, administrate: false, grantType: 'COLLECTION' as const }] }]
const year2000 = { $date: '2000-01-01T00:00:00Z' }
/** What a client sends to make its document look like another one: someone else's, older, finished, deleted, with a version of its own. */
const forged = { ownerId: 'bob', tenant: 'B', createdAt: year2000, updatedAt: year2000, createdBy: 'bob', updatedBy: 'bob', _v: 99, deletedAt: year2000, internal: 'secret' }

describe('forging the fields of the behaviours', () => {
  let server: TestServer
  let ann: TestClient
  let bob: TestClient
  const stored = (id: string) => server.core.context.database.db().collection('bf_docs').findOne({ _id: new ObjectId(id) })
  const send = (client: TestClient, method: string, path: string, body?: unknown) => client.fetch(`/mongodb/collections/bf_docs/documents${path}`, { method, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) })
  const insertAs = async (client: TestClient, body: Record<string, unknown>) => {
    const response = await send(client, 'PUT', '', body)
    expect(response.status).toBe(200)
    return (await response.json() as { insertedIds: string[] }).insertedIds[0]!
  }
  /** The system fields of a stored document as they must be for `userId`. */
  const expectClean = (document: Record<string, unknown> | null, userId: string, tenant: string) => {
    expect(document, 'stored').not.toBeNull()
    expect(document).toMatchObject({ ownerId: userId, tenant, createdBy: userId, updatedBy: userId })
    expect(document).not.toHaveProperty('deletedAt')
    expect(document).not.toHaveProperty('internal')
    expect((document!.createdAt as Date).getFullYear(), 'createdAt').toBeGreaterThan(2020)
    expect((document!.updatedAt as Date).getFullYear(), 'updatedAt').toBeGreaterThan(2020)
  }

  beforeAll(async () => {
    server = await createMongocampTestServer({ collections: [docs], roles, users: [{ id: 'ann', roles: ['writer'] }, { id: 'bob', roles: ['writer'] }] })
    ann = await server.as('ann')
    bob = await server.as('bob')
  })
  afterAll(async () => {
    await server?.close()
  })

  it('an insert gets the values of the server', async () => {
    const id = await insertAs(ann, { text: 'one', ...forged })
    expectClean(await stored(id), 'ann', 'A')
  })

  it('an insert of many, and an import, get them too', async () => {
    const many = await send(ann, 'PUT', '/many/insert', [{ text: 'm1', ...forged }, { text: 'm2', ...forged }])
    expect(many.status).toBe(200)
    for (const id of (await many.json() as { insertedIds: string[] }).insertedIds) {
      expectClean(await stored(id), 'ann', 'A')
    }
    const lines = [{ text: 'i1', ...forged }, { text: 'i2', ...forged }].map(line => JSON.stringify(line)).join('\n')
    const imported = await send(ann, 'POST', '/import', lines)
    expect(imported.status).toBe(200)
    const found = await server.core.context.database.db().collection('bf_docs').find({ text: { $in: ['i1', 'i2'] } }).toArray()
    expect(found).toHaveLength(2)
    for (const document of found) {
      expectClean(document, 'ann', 'A')
    }
  })

  it('a replace keeps what the server wrote', async () => {
    const id = await insertAs(ann, { text: 'replace me' })
    const before = await stored(id)
    const { _v: ignored, ...withoutVersion } = forged
    void ignored
    const response = await send(ann, 'PATCH', `/${id}`, { text: 'replaced', ...withoutVersion })
    expect(response.status).toBe(200)
    const after = await stored(id)
    expectClean(after, 'ann', 'A')
    expect(after).toMatchObject({ text: 'replaced' })
    expect(after!.createdAt).toEqual(before!.createdAt)
    // the version is the server's: counted up by one, never the number of the client
    expect(after!._v).toBe((before!._v as number) + 1)
  })

  it('a replace with a version that is not the stored one is a conflict (409) and changes nothing', async () => {
    const id = await insertAs(ann, { text: 'versioned' })
    const before = await stored(id)
    const response = await send(ann, 'PATCH', `/${id}`, { text: 'forged version', _v: 99 })
    expect(response.status).toBe(409)
    expect(await stored(id)).toEqual(before)
  })

  it('an update, as fields or as operators, cannot set, move, unset or count them', async () => {
    const id = await insertAs(ann, { text: 'update me' })
    const attempts: unknown[] = [
      forged,
      { $set: forged },
      { $set: { ownerId: 'bob', tenant: 'B', _v: 1, deletedAt: year2000 } },
      { $unset: { ownerId: '', tenant: '', createdAt: '', createdBy: '', _v: '' } },
      { $inc: { _v: 50 } },
      { $min: { _v: -5 } },
      { $max: { _v: 90 } },
      { $rename: { text: 'ownerId' } },
      { $rename: { text: 'tenant' } },
      { $rename: { ownerId: 'x' } },
      { $push: { ownerId: 'x' } },
      { $addToSet: { tenant: 'B' } },
      { $currentDate: { deletedAt: true } },
      { $setOnInsert: { ownerId: 'bob' } },
      { $set: { internal: 'secret' } },
    ]
    for (const attempt of attempts) {
      const before = (await stored(id))!._v as number
      // refused or ignored: either way the document stays as the server wrote it
      const response = await send(ann, 'PATCH', `/${id}/partial`, attempt)
      expect([200, 400, 403, 404, 409], JSON.stringify(attempt)).toContain(response.status)
      const after = await stored(id)
      expectClean(after, 'ann', 'A')
      // the version is counted up by the server, at most once per call
      expect(after!._v as number, JSON.stringify(attempt)).toBeLessThanOrEqual(before + 1)
    }
  })

  it('an update of many cannot either', async () => {
    const id = await insertAs(ann, { text: 'bulk me' })
    for (const document of [forged, { $set: forged }, { $inc: { _v: 50 } }, { $rename: { text: 'ownerId' } }]) {
      const response = await send(ann, 'PATCH', '/many/update', { filter: { text: 'bulk me' }, document })
      expect([200, 400, 403, 404, 409], JSON.stringify(document)).toContain(response.status)
      expectClean(await stored(id), 'ann', 'A')
    }
  })

  describe('a document of another tenant and owner', () => {
    let foreign: string
    beforeAll(async () => {
      foreign = await insertAs(bob, { text: 'bob only' })
    })

    it('cannot be read, changed, deleted or restored, and is not found in a list or a count', async () => {
      expect((await send(ann, 'GET', `/${foreign}`)).status).toBe(404)
      expect((await send(ann, 'PATCH', `/${foreign}`, { text: 'taken' })).status).toBe(404)
      expect((await send(ann, 'PATCH', `/${foreign}/partial`, { text: 'taken' })).status).toBe(404)
      expect((await send(ann, 'DELETE', `/${foreign}`)).status).toBe(404)
      expect((await send(ann, 'POST', `/${foreign}/restore`)).status).toBe(404)
      const list = await (await send(ann, 'POST', '', { filter: { text: 'bob only' } })).json() as unknown[]
      expect(JSON.stringify(list)).not.toContain('bob only')
      expect(await (await send(ann, 'POST', '/count', { filter: 'text:"bob only"' })).json()).toEqual({ count: 0 })
      expect(await stored(foreign)).toMatchObject({ text: 'bob only', ownerId: 'bob', tenant: 'B' })
    })

    it('is not reached by an update of many, a delete of many or an export of the other user', async () => {
      await send(ann, 'PATCH', '/many/update', { filter: { text: 'bob only' }, document: { text: 'taken' } })
      await send(ann, 'DELETE', '/many/delete', { text: 'bob only' })
      const exported = await (await send(ann, 'POST', '/export', { filter: 'text:"bob only"' })).text()
      expect(exported).not.toContain('bob only')
      expect(await stored(foreign)).toMatchObject({ text: 'bob only', ownerId: 'bob', tenant: 'B' })
      expect(await stored(foreign)).not.toHaveProperty('deletedAt')
    })
  })
})
