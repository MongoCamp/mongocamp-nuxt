import { randomBytes } from 'node:crypto'
import { MongoClient } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ExtraServer } from './setup/target'
import { bearer, isInProcess, loginToken, request, startExtraServer } from './setup/target'

// security review 4.0 (#2): a live update checks its request again with every heartbeat (WATCH_HEARTBEAT_INTERVAL): a logout, a disabled
// user or a lost grant end the stream. WATCH_MAX_STREAMS_PER_USER keeps one user from taking all of WATCH_MAX_STREAMS. Needs a replica
// set (MONGO_RS_URL), like watch.test.ts.

const replicaSetUrl = process.env.MONGO_RS_URL

/** Whether the body of an SSE answer ends within `millis`. */
async function ends(response: Response, millis: number): Promise<boolean> {
  const body = response.body!.getReader()
  const timer = new Promise<'open'>(resolve => setTimeout(() => resolve('open'), millis))
  const end = (async () => {
    while (!(await body.read()).done) {
      // comments and events: the stream is still open
    }
    return 'ended' as const
  })().catch(() => 'ended' as const)
  const result = await Promise.race([end, timer])
  if (result === 'open') {
    await body.cancel().catch(() => undefined)
  }
  return result === 'ended'
}

describe.runIf(isInProcess() && replicaSetUrl !== undefined)('live updates check their request again (replica set)', () => {
  const suffix = randomBytes(3).toString('hex')
  const database = `mongocamp_watch_recheck_${suffix}`
  const collection = `recheck_${suffix}`
  const role = `recheckReader_${suffix}`
  const userId = `recheck_user_${suffix}`
  const password = 'recheck-user-password'
  let server: ExtraServer
  let admin: string

  const json = (token: string, method: string, path: string, body?: unknown) => request(path, {
    method,
    headers: { ...bearer(token), 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, server.baseUrl)
  const watch = (token: string) => request(`/mongodb/collections/${collection}/documents/watch`, { headers: bearer(token) }, server.baseUrl)
  const userToken = () => loginToken({ user: userId, password }, server.baseUrl)
  const readGrant = [{ name: collection, read: true, write: false, administrate: false, grantType: 'COLLECTION' }]

  beforeAll(async () => {
    server = await startExtraServer({
      CONNECTION_DATABASE: database,
      AUTH_ADMIN_PASSWORD: 'recheck-admin-password',
      WATCH_HEARTBEAT_INTERVAL: '200ms',
      WATCH_MAX_STREAMS_PER_USER: 2,
    }, { connectionUri: replicaSetUrl })
    admin = await loginToken({ user: 'admin', password: 'recheck-admin-password' }, server.baseUrl)
    expect((await json(admin, 'PUT', '/admin/roles', { name: role, isAdmin: false, collectionGrants: readGrant })).status).toBe(200)
    expect((await json(admin, 'PUT', '/admin/users', { userId, password, roles: [role] })).status).toBe(200)
    await server.core.context.database.db().collection(collection).insertOne({ n: 1 })
  })

  afterAll(async () => {
    const client = new MongoClient(replicaSetUrl!)
    await client.db(database).dropDatabase().catch(() => undefined)
    await client.close()
    await server?.close()
  })

  it('stays open over many heartbeats while nothing changed', async () => {
    const response = await watch(await userToken())
    expect(response.status).toBe(200)
    expect(await ends(response, 1000)).toBe(false)
  })

  it('ends after a logout of its token', async () => {
    const token = await userToken()
    const response = await watch(token)
    expect(response.status).toBe(200)
    expect((await json(token, 'POST', '/auth/logout')).status).toBe(200)
    expect(await ends(response, 3000)).toBe(true)
  })

  it('ends when the user is disabled', async () => {
    const response = await watch(await userToken())
    expect(response.status).toBe(200)
    expect((await json(admin, 'PATCH', `/admin/users/${userId}`, { disabled: true })).status).toBe(200)
    try {
      expect(await ends(response, 3000)).toBe(true)
    }
    finally {
      expect((await json(admin, 'PATCH', `/admin/users/${userId}`, { disabled: false })).status).toBe(200)
    }
  })

  it('ends when the role of the user loses the read grant', async () => {
    const response = await watch(await userToken())
    expect(response.status).toBe(200)
    expect((await json(admin, 'PATCH', `/admin/roles/${role}`, { isAdmin: false, collectionGrants: [] })).status).toBe(200)
    try {
      expect(await ends(response, 3000)).toBe(true)
    }
    finally {
      expect((await json(admin, 'PATCH', `/admin/roles/${role}`, { isAdmin: false, collectionGrants: readGrant })).status).toBe(200)
    }
  })

  it('limits the open streams of one user (WATCH_MAX_STREAMS_PER_USER, 503 like WATCH_MAX_STREAMS); other users are not affected', async () => {
    const token = await userToken()
    const first = await watch(token)
    const second = await watch(token)
    expect([first.status, second.status]).toEqual([200, 200])
    const third = await watch(token)
    expect(third.status).toBe(503)
    expect(third.headers.get('x-error-message') ?? await third.text()).toContain('WATCH_MAX_STREAMS_PER_USER')
    const other = await watch(admin)
    expect(other.status).toBe(200)
    await other.body!.cancel()
    // a closed stream frees its place
    await first.body!.cancel()
    let again: Response | undefined
    for (let attempt = 0; attempt < 50; attempt++) {
      again = await watch(token)
      if (again.status === 200) {
        break
      }
      await again.body?.cancel()
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    expect(again!.status).toBe(200)
    await again!.body!.cancel()
    await second.body!.cancel()
  })
})
