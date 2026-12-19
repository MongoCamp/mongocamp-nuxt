import { MongoClient } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SystemUser } from '../src'
import type { TestServer } from '../src/testing'
import { createMongocampTestServer } from '../src/testing'

// security review S2: `'system'` was a user id AND the administrator of server code. Code that passes request data as `user`
// (`{ user: query.userId }`) gave every caller an administrator by sending the text `system`. The administrator is a value now:
// `SystemUser`, which no text, JSON or query parameter can be.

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

const roles = [{ name: 'reader', isAdmin: false, collectionGrants: [{ name: 'sys_notes', read: true, write: false, administrate: false, grantType: 'COLLECTION' as const }] }]

describe.runIf(await reachable())('the administrator of server code', () => {
  let server: TestServer

  beforeAll(async () => {
    // a user whose id is `system` — an ordinary reader — and one that is not there under that name
    server = await createMongocampTestServer({ roles, users: [{ id: 'system', roles: ['reader'] }, { id: 'ann', roles: ['reader'] }] })
    await server.core.collection('sys_notes', { user: SystemUser }).insert({ text: 'first' })
  })
  afterAll(async () => {
    await server?.close()
  })

  it('is SystemUser: every grant, no owner rule', async () => {
    const notes = server.core.collection('sys_notes', { user: SystemUser })
    await notes.insert({ text: 'from the system' })
    expect((await notes.find({ filter: { text: 'from the system' } })).length).toBe(1)
    await server.core.collection('sys_other', { user: SystemUser }).insert({ text: 'any collection' })
  })

  it('is not the text `system`: it is the id of a user, with the rights of that user', async () => {
    const asText = server.core.collection('sys_notes', { user: 'system' })
    // the reader named `system` may read sys_notes ...
    expect((await asText.find({})).length).toBeGreaterThan(0)
    // ... and nothing else: no write grant, and no grant on another collection
    await expect(asText.insert({ text: 'by a text' })).rejects.toMatchObject({ status: 403 })
    await expect(server.core.collection('sys_other', { user: 'system' }).find({})).rejects.toMatchObject({ status: 403 })
  })

  it('is not a text that no user has either', async () => {
    const stranger = server.core.collection('sys_notes', { user: 'nobody-has-this-id' })
    await expect(stranger.find({})).rejects.toMatchObject({ status: 401 })
  })

  it('is not an object that looks like it', async () => {
    const forged = { userId: 'system', password: '', apiKey: null, roles: ['system'] }
    await expect(server.core.collection('sys_notes', { user: forged as never }).find({})).rejects.toMatchObject({ status: 401 })
    await expect(server.core.collection('sys_notes', { user: { system: true } as never }).find({})).rejects.toMatchObject({ status: 401 })
  })
})
