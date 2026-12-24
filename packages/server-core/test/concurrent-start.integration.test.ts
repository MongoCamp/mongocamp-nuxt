import { randomBytes } from 'node:crypto'
import { MongoClient } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DuplicateBootstrapDataError } from '../src/auth/holder'
import type { MongocampServer } from '../src/server'
import { createMongocampServer } from '../src/server'

// 4.0.6: several instances that start at the same time on one empty database (Kubernetes `replicas: 2`) all come up, share one user
// admin (only one of them prints its password) and one generated AUTH_SECRET; data of an earlier failed start gives a clear error

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'

interface Instance {
  core: MongocampServer
  lines: string[]
}

async function start(database: string): Promise<Instance> {
  const lines: string[] = []
  const core = await createMongocampServer({
    env: {},
    connectionUri: mongoUrl,
    configRefresh: false,
    jobs: { enabled: false, refresh: false },
    config: { CONNECTION_DATABASE: database, AUTH_HANDLER: 'mongo' },
    logger: { info: message => lines.push(message), warn: message => lines.push(message), error: message => lines.push(message) },
  })
  return { core, lines }
}

function printedPassword(instance: Instance): string | undefined {
  return /Password: (\w+)/.exec(instance.lines.join('\n'))?.[1]
}

async function login(core: MongocampServer, password: string): Promise<string> {
  const response = await core.fetch(new Request('http://test/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'admin', password }) }))
  expect(response.status).toBe(200)
  return (await response.json() as { authToken: string }).authToken
}

async function profileStatus(core: MongocampServer, token: string): Promise<number> {
  const response = await core.fetch(new Request('http://test/auth/profile', { headers: { authorization: `Bearer ${token}` } }))
  await response.body?.cancel()
  return response.status
}

describe('instances that start at the same time on one empty database', () => {
  const client = new MongoClient(mongoUrl)
  const databases: string[] = []
  const fresh = () => {
    const name = `mongocamp_unit_${randomBytes(4).toString('hex')}`
    databases.push(name)
    return name
  }

  beforeAll(async () => {
    await client.connect()
  })
  afterAll(async () => {
    for (const name of databases) {
      await client.db(name).dropDatabase().catch(() => undefined)
    }
    await client.close()
  })

  it('all come up with one admin whose password only one of them prints, and the same AUTH_SECRET; a restart works', async () => {
    // a few rounds: the race does not show up at every try
    for (let round = 0; round < 3; round++) {
      const database = fresh()
      const instances = await Promise.all([start(database), start(database), start(database)])
      try {
        const admins = await client.db(database).collection('mc_users').find({ userId: 'admin' }).toArray()
        expect(admins).toHaveLength(1)
        expect(await client.db(database).collection('mc_roles').countDocuments({ name: 'adminRole' })).toBe(1)

        const printing = instances.filter(instance => printedPassword(instance) !== undefined)
        expect(printing).toHaveLength(1)
        const password = printedPassword(printing[0]!)!
        for (const instance of instances.filter(instance => instance !== printing[0])) {
          expect(instance.lines.join('\n')).not.toContain(password)
        }

        // one generated secret: the one stored first, used by every instance
        const secrets = new Set(instances.map(instance => instance.core.context.config.string('AUTH_SECRET')))
        expect(secrets.size).toBe(1)
        const stored = await client.db(database).collection('mc_configuration').find({ key: 'AUTH_SECRET' }).toArray()
        expect(stored).toHaveLength(1)
        expect(stored[0]!.value).toBe([...secrets][0])
        expect(await client.db(database).collection('mc_jobs').countDocuments({ className: { $type: 'string' } })).toBe(1)

        // the password works on every instance, and a token of one instance is valid on the others
        for (const instance of instances) {
          const token = await login(instance.core, password)
          for (const other of instances) {
            expect(await profileStatus(other.core, token)).toBe(200)
          }
        }
      }
      finally {
        await Promise.all(instances.map(instance => instance.core.close()))
      }

      if (round === 0) {
        // a restart against the same database: nothing new, nothing printed, the same secret
        const secret = (await client.db(database).collection('mc_configuration').findOne({ key: 'AUTH_SECRET' }))!.value as string
        const again = await Promise.all([start(database), start(database)])
        try {
          for (const instance of again) {
            expect(printedPassword(instance)).toBeUndefined()
            expect(instance.core.context.config.string('AUTH_SECRET')).toBe(secret)
          }
          expect(await client.db(database).collection('mc_users').countDocuments({ userId: 'admin' })).toBe(1)
        }
        finally {
          await Promise.all(again.map(instance => instance.core.close()))
        }
      }
    }
  }, 60_000)

  it('gives a clear error for a database with two admins of an earlier failed start, and deletes nothing', async () => {
    const database = fresh()
    await client.db(database).collection('mc_users').insertMany([
      { userId: 'admin', password: 'x', apiKey: null, roles: ['adminRole'] },
      { userId: 'admin', password: 'y', apiKey: null, roles: ['adminRole'] },
      { userId: 'other', password: 'z', apiKey: null, roles: [] },
    ])
    const failure = await start(database).then(
      async (instance) => {
        await instance.core.close()
        return undefined
      },
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(DuplicateBootstrapDataError)
    const error = failure as DuplicateBootstrapDataError
    expect(error.collection).toBe('mc_users')
    expect(error.field).toBe('userId')
    expect(error.values).toEqual(['admin'])
    expect(error.message).toContain('mc_users')
    expect(error.message).toContain('"admin"')
    expect(error.message).toContain('remove the extra documents by hand')
    expect(error.message).not.toContain('"other"')
    expect(await client.db(database).collection('mc_users').countDocuments({ userId: 'admin' })).toBe(2)

    // the fix of the message: remove one, and the server starts
    await client.db(database).collection('mc_users').deleteOne({ userId: 'admin', password: 'y' })
    const instance = await start(database)
    await instance.core.close()
  })

  it('gives the same clear error for duplicate roles', async () => {
    const database = fresh()
    await client.db(database).collection('mc_roles').insertMany([
      { name: 'adminRole', isAdmin: true, collectionGrants: [] },
      { name: 'adminRole', isAdmin: true, collectionGrants: [] },
    ])
    await expect(start(database)).rejects.toMatchObject({ name: 'DuplicateBootstrapDataError', collection: 'mc_roles', field: 'name', values: ['adminRole'] })
  })
})
