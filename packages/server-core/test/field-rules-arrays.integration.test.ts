import { ObjectId } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineMongocampCollection } from '../src'
import type { TestClient, TestServer } from '../src/testing'
import { createMongocampTestServer } from '../src/testing'

// security review (access, refs): a field rule on a path inside an array of objects (`lines.cost`) holds for the paths that name one element
// (`lines.0.cost`, `lines.$[].cost`) as well, for reads, filters, sorts, projections and writes, and a hidden reference does not expand

const docs = defineMongocampCollection({
  name: 'ax_docs',
  versioned: true,
  schema: z.object({ text: z.string(), lines: z.array(z.object({ name: z.string(), cost: z.number().optional() })).default([]), secretRef: z.instanceof(ObjectId).optional() }),
  fields: { 'lines.cost': { read: ['hr'], write: ['hr'] }, 'secretRef': { read: ['hr'] } },
  refs: { secretRef: 'ax_secrets' },
})
const grant = (name: string) => ({ name, read: true, write: true, administrate: false, grantType: 'COLLECTION' as const })
const roles = [{ name: 'writer', isAdmin: false, collectionGrants: [grant('ax_docs'), grant('ax_secrets')] }, { name: 'hr', isAdmin: false, collectionGrants: [grant('ax_docs'), grant('ax_secrets')] }]

describe('field rules on paths inside arrays', () => {
  let server: TestServer
  let ann: TestClient
  let hr: TestClient
  let id: string
  const base = '/mongodb/collections/ax_docs/documents'
  const stored = () => server.core.context.database.db().collection('ax_docs').findOne({ _id: new ObjectId(id) })

  beforeAll(async () => {
    server = await createMongocampTestServer({ collections: [docs], roles, users: [{ id: 'ann', roles: ['writer'] }, { id: 'hr', roles: ['hr'] }] })
    ann = await server.as('ann')
    hr = await server.as('hr')
    const db = server.core.context.database.db()
    const secret = await db.collection('ax_secrets').insertOne({ note: 'the-secret-note' })
    id = String((await db.collection('ax_docs').insertOne({ text: 'doc', lines: [{ name: 'a', cost: 5 }, { name: 'b', cost: 7 }], secretRef: secret.insertedId })).insertedId)
  })
  afterAll(async () => {
    await server?.close()
  })

  const search = (client: TestClient, body: Record<string, unknown>, query = '') => client.fetch(`${base}${query}`, { method: 'POST', body: JSON.stringify({ filter: {}, sort: {}, projection: {}, ...body }) })

  it('the owner of the rule reads the field, the others do not', async () => {
    expect(JSON.stringify(await (await hr.fetch(`${base}/${id}`)).json())).toContain('"cost":5')
    const text = JSON.stringify(await (await ann.fetch(`${base}/${id}`)).json())
    expect(text).not.toContain('cost')
    expect(text).not.toContain('secretRef')
  })

  it('refuses a filter on a hidden field, however the path names the element', async () => {
    for (const path of ['lines.cost', 'lines.0.cost', 'lines.1.cost']) {
      const response = await search(ann, { filter: { [path]: 5 } })
      expect([400, 403], path).toContain(response.status)
      const sorted = await search(ann, { sort: { [path]: 1 } })
      expect([400, 403], `sort ${path}`).toContain(sorted.status)
    }
    // the same for the count and the text filter
    expect([400, 403]).toContain((await ann.fetch(`${base}/count`, { method: 'POST', body: JSON.stringify({ filter: 'lines.0.cost:5' }) })).status)
  })

  it('does not return a hidden field through a projection of an element', async () => {
    for (const path of ['lines.cost', 'lines.0.cost', 'lines.0']) {
      const response = await search(ann, { projection: { [path]: 1 } })
      if (response.status === 200) {
        expect(JSON.stringify(await response.json()), path).not.toContain('"cost"')
      }
      else {
        expect([400, 403], path).toContain(response.status)
      }
    }
  })

  it('refuses a write to a protected field that names an element, and changes nothing', async () => {
    const before = await stored()
    for (const update of [
      { $set: { 'lines.0.cost': 1 } },
      { $set: { 'lines.$[].cost': 1 } },
      { $inc: { 'lines.1.cost': -7 } },
      { $unset: { 'lines.0.cost': '' } },
      { $set: { 'lines.0': { name: 'a', cost: 1 } } },
      { $rename: { 'lines.0.cost': 'lines.0.price' } },
      { $push: { lines: { name: 'c', cost: 0 } } },
    ]) {
      const response = await ann.fetch(`${base}/${id}/partial`, { method: 'PATCH', body: JSON.stringify(update) })
      expect([400, 403], JSON.stringify(update)).toContain(response.status)
      expect(await stored(), JSON.stringify(update)).toEqual(before)
    }
  })

  it('lets the owner of the rule write it', async () => {
    const response = await hr.fetch(`${base}/${id}/partial`, { method: 'PATCH', body: JSON.stringify({ $set: { 'lines.0.cost': 6 } }) })
    expect(response.status).toBe(200)
    expect(((await stored())!.lines as Array<{ cost: number }>)[0]!.cost).toBe(6)
  })

  it('does not expand a reference that the user may not read, nor tell what it points to', async () => {
    for (const expand of ['secretRef']) {
      const response = await ann.fetch(`${base}/${id}?expand=${expand}`)
      const text = await response.text()
      expect(text, expand).not.toContain('the-secret-note')
      expect(text, expand).not.toContain('secretRef')
    }
    const listed = await search(ann, {}, '?expand=secretRef')
    expect(await listed.text()).not.toContain('the-secret-note')
    expect(JSON.stringify(await (await hr.fetch(`${base}/${id}?expand=secretRef`)).json())).toContain('the-secret-note')
  })

  describe('inserts and replaces', () => {
    let fresh: string
    beforeAll(async () => {
      fresh = String((await server.core.context.database.db().collection('ax_docs').insertOne({ text: 'fresh', lines: [{ name: 'a', cost: 5 }, { name: 'b', cost: 7 }], _v: 0 })).insertedId)
    })
    const storedFresh = async () => ((await server.core.context.database.db().collection('ax_docs').findOne({ _id: new ObjectId(fresh) }))!)
    const replaceFresh = async (client: TestClient, body: Record<string, unknown>) => {
      const version = (await storedFresh())._v as number
      return client.fetch(`${base}/${fresh}`, { method: 'PATCH', body: JSON.stringify({ ...body, _v: version }) })
    }

    it('an insert that sets the protected field of an element is refused, one without it is not', async () => {
      const refused = await ann.fetch(base, { method: 'PUT', body: JSON.stringify({ text: 'new', lines: [{ name: 'x', cost: 1 }] }) })
      expect(refused.status).toBe(403)
      expect(await server.core.context.database.db().collection('ax_docs').countDocuments({ text: 'new' })).toBe(0)
      const accepted = await ann.fetch(base, { method: 'PUT', body: JSON.stringify({ text: 'new', lines: [{ name: 'x' }] }) })
      expect(accepted.status).toBe(200)
      const owner = await hr.fetch(base, { method: 'PUT', body: JSON.stringify({ text: 'new hr', lines: [{ name: 'x', cost: 1 }] }) })
      expect(owner.status).toBe(200)
    })

    it('a replace that does not send the costs keeps them, by position, and applies the rest', async () => {
      const response = await replaceFresh(ann, { text: 'edited', lines: [{ name: 'a2' }, { name: 'b2' }] })
      expect(response.status).toBe(200)
      expect(await storedFresh()).toMatchObject({ text: 'edited', lines: [{ name: 'a2', cost: 5 }, { name: 'b2', cost: 7 }] })
    })

    it('a replace that changes, adds or removes a cost is refused and changes nothing', async () => {
      const before = await storedFresh()
      for (const body of [
        { text: 'x', lines: [{ name: 'a2', cost: 99 }, { name: 'b2', cost: 7 }] },
        { text: 'x', lines: [{ name: 'a2', cost: 5 }, { name: 'b2', cost: 7 }, { name: 'c', cost: 1 }] },
        { text: 'x', lines: [{ name: 'a2' }] },
        { text: 'x' },
      ]) {
        const response = await replaceFresh(ann, body)
        expect([400, 403], JSON.stringify(body)).toContain(response.status)
        expect(await storedFresh(), JSON.stringify(body)).toEqual(before)
      }
    })

    it('a replace may send the costs it was not allowed to read: the same ones are no change', async () => {
      const response = await replaceFresh(ann, { text: 'same costs', lines: [{ name: 'a3', cost: 5 }, { name: 'b3', cost: 7 }, { name: 'c3' }] })
      expect(response.status, await response.clone().text()).toBe(200)
      expect(await storedFresh()).toMatchObject({ lines: [{ cost: 5 }, { cost: 7 }, { name: 'c3' }] })
    })

    it('the owner of the rule replaces them', async () => {
      const response = await replaceFresh(hr, { text: 'hr', lines: [{ name: 'a', cost: 50 }] })
      expect(response.status).toBe(200)
      expect(await storedFresh()).toMatchObject({ lines: [{ name: 'a', cost: 50 }] })
    })

    it('the conflict of an old version does not tell the hidden costs either', async () => {
      const response = await ann.fetch(`${base}/${fresh}`, { method: 'PATCH', body: JSON.stringify({ text: 'late', lines: [{ name: 'a' }], _v: 0 }) })
      expect(response.status).toBe(409)
      expect(await response.text()).not.toContain('cost')
    })
  })

  describe('the other ways out', () => {
    it('an export and a list do not carry the hidden costs', async () => {
      for (const format of ['ndjson', 'json']) {
        const exported = await ann.fetch(`${base}/export?format=${format}`)
        expect(exported.status).toBe(200)
        expect(await exported.text(), format).not.toContain('cost')
      }
      expect(await (await search(ann, {})).text()).not.toContain('cost')
    })
  })
})
