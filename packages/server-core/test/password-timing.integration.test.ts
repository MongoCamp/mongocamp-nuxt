import { randomBytes, scryptSync } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword, isCheapHash, legacyPasswordHash } from '../src/auth/password'
import { AuthService } from '../src/auth/service'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'

// security review C4: a failed login costs the same for an unknown user, a user with a scrypt hash and a user whose hash is cheap (the
// SHA-256 of the Scala server, a scrypt hash with a lower cost), so the time of the answer does not tell which users exist

function weakScrypt(password: string): string {
  const salt = Buffer.from('salt-of-a-weak-hash')
  return `scrypt$1024$8$1$${salt.toString('base64')}$${scryptSync(password, salt, 32, { N: 1024, r: 8, p: 1 }).toString('base64')}`
}

describe('isCheapHash', () => {
  it('is true for a SHA-256 hash and for a scrypt hash of a lower cost, and for what cannot be read', async () => {
    expect(isCheapHash(legacyPasswordHash('secret'))).toBe(true)
    expect(isCheapHash(weakScrypt('secret'))).toBe(true)
    expect(isCheapHash('scrypt$')).toBe(true)
    expect(isCheapHash('')).toBe(true)
  })

  it('is false for a hash of the current cost', async () => {
    expect(isCheapHash(await hashPassword('secret'))).toBe(false)
  })
})

describe('the time of a failed login', () => {
  const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'
  const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
  const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
  const auth = new AuthService(database, config, { name: 'test', version: '0', builtAt: new Date() })
  const users = () => database.db().collection(database.internalCollectionName('users'))

  beforeAll(async () => {
    await database.connect()
    await users().insertMany([
      { userId: 'legacy', password: legacyPasswordHash('secret'), apiKey: null, roles: [] },
      { userId: 'weak', password: weakScrypt('secret'), apiKey: null, roles: [] },
      { userId: 'modern', password: await hashPassword('secret'), apiKey: null, roles: [] },
    ])
  })

  afterAll(async () => {
    await database.db().dropDatabase()
    await database.close()
  })

  /** The median of a few failed logins (a failure is the time of the work, not of the answer). */
  async function failedLoginMillis(userId: string): Promise<number> {
    const times: number[] = []
    for (let i = 0; i < 7; i++) {
      const started = performance.now()
      await expect(auth.verifyCredentials(userId, 'wrong', false)).rejects.toMatchObject({ status: 401 })
      times.push(performance.now() - started)
    }
    return times.sort((a, b) => a - b)[3]!
  }

  it('is as long for a user with a cheap hash as for an unknown user', async () => {
    const unknown = await failedLoginMillis('nobody')
    const modern = await failedLoginMillis('modern')
    // a scrypt run is a few ms to some 100 ms; the checks below only need that none of the cheap ones is done without it
    expect(modern).toBeGreaterThan(unknown * 0.5)
    expect(await failedLoginMillis('legacy'), 'a SHA-256 hash').toBeGreaterThan(unknown * 0.5)
    expect(await failedLoginMillis('weak'), 'a scrypt hash of a lower cost').toBeGreaterThan(unknown * 0.5)
  })

  it('still lets the right password in with either hash, and renews the cheap ones', async () => {
    expect((await auth.verifyCredentials('legacy', 'secret', false)).userId).toBe('legacy')
    expect((await auth.verifyCredentials('weak', 'secret', false)).userId).toBe('weak')
    expect((await auth.verifyCredentials('modern', 'secret', false)).userId).toBe('modern')
    for (const userId of ['legacy', 'weak']) {
      expect(String((await users().findOne({ userId }))?.password)).toMatch(/^scrypt\$16384\$/)
    }
  })
})
