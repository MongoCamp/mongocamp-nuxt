import { randomBytes } from 'node:crypto'
import { MongoClient } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineMongocampCollection } from '../src'
import type { TestClient, TestServer } from '../src/testing'
import { createMongocampTestServer } from '../src/testing'

// security review 4.0, as attacks through the HTTP routes that must fail:
// - the short form of `$getField` (an expression for the name) does not read a hidden field or a secret of the users collection
// - a `*` grant does not reach another database (`local`, `config`, `admin` or any other)

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'

const staff = defineMongocampCollection({
  name: 'sr4_staff',
  schema: z.object({ name: z.string(), salary: z.number().optional() }),
  fields: { salary: { read: ['hr'] } },
})

const grant = (name: string, grantType = 'COLLECTION') => ({ name, read: true, write: true, administrate: false, grantType })
const otherDatabase = `sr4_other_${randomBytes(4).toString('hex')}`
const roles = [
  { name: 'star', isAdmin: false, collectionGrants: [grant('*'), grant('*', 'BUCKET')] },
  { name: 'hr', isAdmin: false, collectionGrants: [grant('sr4_staff')] },
  { name: 'named', isAdmin: false, collectionGrants: [grant('sr4_staff'), grant(`${otherDatabase}:people`), grant('mc_users')] },
]

describe('the findings of the 4.0 security review', () => {
  let server: TestServer
  let client: MongoClient
  let ann: TestClient
  let hr: TestClient
  let named: TestClient
  const documents = (collection: string) => `/mongodb/collections/${encodeURIComponent(collection)}/documents`
  const find = (as: TestClient, collection: string, body: Record<string, unknown>) =>
    as.fetch(documents(collection), { method: 'POST', body: JSON.stringify({ filter: {}, sort: {}, projection: {}, ...body }) })
  const aggregate = (as: TestClient, collection: string, pipeline: unknown[]) =>
    as.fetch(`/mongodb/collections/${encodeURIComponent(collection)}/aggregate`, { method: 'POST', body: JSON.stringify({ pipeline }) })

  beforeAll(async () => {
    server = await createMongocampTestServer({
      collections: [staff],
      roles,
      users: [{ id: 'ann', roles: ['star'] }, { id: 'hr', roles: ['hr'] }, { id: 'named', roles: ['named'] }],
      seed: { sr4_staff: [{ name: 'Ada', salary: 200_000 }], sr4_people: [{ name: 'Bea' }] },
    })
    ann = await server.as('ann')
    hr = await server.as('hr')
    named = await server.as('named')
    client = await MongoClient.connect(mongoUrl)
    await client.db(otherDatabase).collection('people').insertOne({ name: 'Cy' })
    await client.db(otherDatabase).collection('other').insertOne({ name: 'Di' })
  })
  afterAll(async () => {
    await client?.db(otherDatabase).dropDatabase()
    await client?.close()
    await server?.close()
  })

  describe('the short form of $getField', () => {
    const bypasses = [
      { $getField: { $literal: 'salary' } },
      { $getField: { $toString: 'salary' } },
      { $getField: { $concat: ['sal', 'ary'] } },
      { $getField: { $cond: [true, 'salary', 'name'] } },
      { $getField: '$name' },
    ]

    it('refuses projections and filters that compute the name of a hidden field', async () => {
      expect((await find(ann, 'sr4_staff', {})).status).toBe(200)
      for (const expression of bypasses) {
        const projected = await find(ann, 'sr4_staff', { projection: { x: expression } })
        expect(projected.status, JSON.stringify(expression)).toBe(403)
        const filtered = await find(ann, 'sr4_staff', { filter: { $expr: { $gt: [expression, 150_000] } } })
        expect(filtered.status, JSON.stringify(expression)).toBe(403)
        // an aggregation unsets the hidden paths before the stages of the client: the expression finds no value (200), or the server (403)
        // or MongoDB itself (400, older versions refuse some of the shapes) refuses it
        const projectedStage = await aggregate(ann, 'sr4_staff', [{ stage: 'project', value: { x: expression } }])
        if (projectedStage.status === 200) {
          expect(JSON.stringify(await projectedStage.json()), JSON.stringify(expression)).not.toContain('200000')
        }
        else {
          expect([400, 403], JSON.stringify(expression)).toContain(projectedStage.status)
        }
      }
    })

    it('lets the owner of the rule and a constant name that is not hidden pass', async () => {
      const own = await find(hr, 'sr4_staff', { projection: { x: { $getField: { $literal: 'salary' } } } })
      expect(own.status).toBe(200)
      expect(JSON.stringify(await own.json())).toContain('200000')
      const name = await find(ann, 'sr4_staff', { projection: { x: { $getField: { $literal: 'name' } } } })
      expect(name.status).toBe(200)
      expect(JSON.stringify(await name.json())).toContain('Ada')
    })

    it('refuses projections that compute the name of a secret field of the users collection for a reader with an explicit grant', async () => {
      // the static auth of the test server keeps no users collection: one like the MongoDB auth writes it
      await server.core.context.database.db().collection('mc_users').insertOne({ userId: 'zoe', password: 'scrypt$secret-hash', apiKeyHash: 'secret-key-hash', roles: [] })
      const plain = await find(named, 'mc_users', {})
      expect(plain.status).toBe(200)
      expect(JSON.stringify(await plain.json())).not.toContain('secret-')
      for (const expression of [{ $getField: { $literal: 'password' } }, { $getField: { $concat: ['pass', 'word'] } }, { $getField: { $toString: 'apiKeyHash' } }, { $getField: '$userId' }]) {
        const response = await find(named, 'mc_users', { projection: { x: expression } })
        expect(response.status, JSON.stringify(expression)).toBe(400)
      }
      const projectedStage = await aggregate(named, 'mc_users', [{ stage: 'project', value: { x: { $getField: { $literal: 'password' } } } }])
      expect(JSON.stringify(await projectedStage.json())).not.toContain('secret-')
    })
  })

  describe('a * grant and other databases', () => {
    it('reads no collection of local, config, admin or another database', async () => {
      for (const name of ['local:oplog.rs', 'local:startup_log', 'config:system.sessions', 'admin:system.version', `${otherDatabase}:people`]) {
        expect((await ann.fetch(documents(name))).status, name).toBe(403)
        expect((await find(ann, name, {})).status, name).toBe(403)
        expect((await ann.fetch(documents(name), { method: 'PUT', body: JSON.stringify({ name: 'x' }) })).status, name).toBe(403)
      }
      expect(await client.db(otherDatabase).collection('people').countDocuments()).toBe(1)
    })

    it('lists no collection of another database', async () => {
      for (const database of ['local', 'config', 'admin', otherDatabase]) {
        const listed = await ann.fetch(`/mongodb/databases/${database}/collections`)
        expect(listed.status, database).toBe(200)
        expect(await listed.json(), database).toEqual([])
        const info = await ann.fetch(`/mongodb/collections/info?database=${database}`)
        expect(info.status, database).toBe(200)
        expect(await info.json(), database).toEqual([])
      }
    })

    it('still reads the default database', async () => {
      expect((await ann.fetch(documents('sr4_people'))).status).toBe(200)
      expect(await (await ann.fetch('/mongodb/collections')).json()).toEqual(expect.arrayContaining(['sr4_people', 'sr4_staff']))
    })

    it('keeps an explicit grant for a named collection and the full access of an administrator', async () => {
      expect((await named.fetch(documents('sr4_staff'))).status).toBe(200)
      expect((await named.fetch(documents(`${otherDatabase}:people`))).status).toBe(200)
      expect((await named.fetch(documents(`${otherDatabase}:other`))).status).toBe(403)
      expect(await (await named.fetch(`/mongodb/databases/${otherDatabase}/collections`)).json()).toEqual(['people'])
      expect((await server.admin.fetch(documents('local:startup_log'))).status).toBe(200)
      expect((await server.admin.fetch(documents(`${otherDatabase}:other`))).status).toBe(200)
    })
  })
})
