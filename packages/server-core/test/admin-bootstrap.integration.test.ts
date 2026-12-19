import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MongoAuthHolder } from '../src/auth/holder'
import { refreshCookie } from '../src/auth/sessions'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'
import { SecretKeys } from '../src/config/persistence'
import { AuthService } from '../src/auth/service'
import type { TestServer } from '../src/testing'
import { createMongocampTestServer, TestAdmin } from '../src/testing'

// security review C9: the first administrator can get its password from the environment (nothing is printed then), and the refresh cookie
// can be made Secure whatever the proxy in front of the server sends

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'

describe('the first administrator', () => {
  const name = `mongocamp_unit_${randomBytes(4).toString('hex')}`
  const open = (env: Record<string, string> = {}) => {
    const config = new ConfigStore({ env: { CONNECTION_DATABASE: name, ...env } })
    const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
    return { config, database, holder: new MongoAuthHolder(database, config) }
  }
  let base: ReturnType<typeof open>

  beforeAll(async () => {
    base = open()
    await base.database.connect()
  })
  beforeEach(async () => {
    await base.holder.users.drop().catch(() => undefined)
    await base.holder.rolesCollection.drop().catch(() => undefined)
  })
  afterAll(async () => {
    await base.database.db().dropDatabase()
    await base.database.close()
  })

  it('gets a random password that is printed once, as before', async () => {
    const lines: string[] = []
    await base.holder.createIndicesAndInitData(message => lines.push(message), () => undefined)
    const printed = /Password: (\w+)/.exec(lines.join('\n'))?.[1]
    expect(printed).toMatch(/^[a-z0-9]{10}$/i)
    const auth = new AuthService(base.database, base.config, { name: 'test', version: '0', builtAt: new Date() })
    expect((await auth.verifyCredentials('admin', printed!, false)).userId).toBe('admin')
  })

  it('gets AUTH_ADMIN_PASSWORD when it is set, and nothing is printed', async () => {
    const env = { AUTH_ADMIN_PASSWORD: 'from-the-environment-1' }
    const set = open(env)
    await set.database.connect()
    const lines: string[] = []
    await set.holder.createIndicesAndInitData(message => lines.push(message), () => undefined)
    expect(lines.join('\n')).not.toContain('from-the-environment-1')
    expect(lines.join('\n')).not.toMatch(/Password:/)
    expect(lines.join('\n')).toMatch(/AUTH_ADMIN_PASSWORD/)
    const auth = new AuthService(set.database, set.config, { name: 'test', version: '0', builtAt: new Date() })
    expect((await auth.verifyCredentials('admin', 'from-the-environment-1', false)).userId).toBe('admin')
    // stored as a salted hash, never as the text
    expect(JSON.stringify(await set.holder.users.findOne({ userId: 'admin' }))).not.toContain('from-the-environment-1')
    await set.database.close()
  })

  it('does not change the password of an administrator that exists (the variable is for the first start)', async () => {
    await base.holder.createIndicesAndInitData(() => undefined, () => undefined)
    const set = open({ AUTH_ADMIN_PASSWORD: 'a-later-password-2' })
    await set.database.connect()
    await set.holder.createIndicesAndInitData(() => undefined, () => undefined)
    const auth = new AuthService(set.database, set.config, { name: 'test', version: '0', builtAt: new Date() })
    await expect(auth.verifyCredentials('admin', 'a-later-password-2', false)).rejects.toMatchObject({ status: 401 })
    await set.database.close()
  })

  it('refuses a password that is too short, and takes an empty value for not set', async () => {
    const short = open({ AUTH_ADMIN_PASSWORD: 'short' })
    await short.database.connect()
    await expect(short.holder.createIndicesAndInitData(() => undefined, () => undefined)).rejects.toThrow(/AUTH_ADMIN_PASSWORD/)
    expect(await short.holder.users.countDocuments({})).toBe(0)
    await short.database.close()
    const empty = open({ AUTH_ADMIN_PASSWORD: '' })
    await empty.database.connect()
    const lines: string[] = []
    await empty.holder.createIndicesAndInitData(message => lines.push(message), () => undefined)
    expect(lines.join('\n')).toMatch(/Password: \w{10}/)
    await empty.database.close()
  })

  it('is a secret of the configuration: masked in the settings, and not to be changed or stored through the API', async () => {
    expect(SecretKeys.has('AUTH_ADMIN_PASSWORD')).toBe(true)
    const server = await createMongocampTestServer({ config: { AUTH_ADMIN_PASSWORD: 'shown-nowhere-123' } })
    try {
      const settings = await server.admin.fetch('/system/settings')
      expect(settings.status).toBe(200)
      const text = await settings.text()
      expect(text).not.toContain('shown-nowhere-123')
      expect((JSON.parse(text) as { configurations: Record<string, unknown> }).configurations.AUTH_ADMIN_PASSWORD).toBe('********')
      const changed = await server.admin.fetch('/system/configurations/AUTH_ADMIN_PASSWORD', { method: 'PATCH', body: JSON.stringify({ value: 'set-by-the-api-1' }) })
      expect(changed.status).toBe(400)
      expect(await changed.text()).toMatch(/cannot be changed at runtime/)
      expect(JSON.stringify(await server.core.context.database.db().collection(server.core.context.database.internalCollectionName('configuration')).find().toArray())).not.toContain('shown-nowhere-123')
    }
    finally {
      await server.close()
    }
  })
})

describe('the refresh cookie', () => {
  const http = new Request('http://example.test/auth/login')
  const https = new Request('https://example.test/auth/login')
  const proxied = new Request('http://example.test/auth/login', { headers: { 'x-forwarded-proto': 'https' } })

  it('is Secure on https and behind a proxy that says so, as before', () => {
    expect(refreshCookie(https, 'v', 60)).toContain('; Secure')
    expect(refreshCookie(proxied, 'v', 60)).toContain('; Secure')
    expect(refreshCookie(http, 'v', 60)).not.toContain('Secure')
  })

  it('is Secure on http too with the setting, for a proxy that sends no header', () => {
    expect(refreshCookie(http, 'v', 60, true)).toContain('; Secure')
    expect(refreshCookie(http, 'v', 60, false)).not.toContain('Secure')
    expect(refreshCookie(http, '', 0, true)).toContain('; Secure')
  })

  describe('of a server with AUTH_COOKIE_SECURE', () => {
    let server: TestServer
    beforeAll(async () => {
      server = await createMongocampTestServer({ config: { AUTH_SESSIONS: true, AUTH_COOKIE_SECURE: true } })
    })
    afterAll(async () => {
      await server?.close()
    })

    it('is Secure in the answer of a login over http', async () => {
      const response = await server.core.fetch(new Request('http://test/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'admin', password: TestAdmin.password }) }))
      expect(response.status).toBe(200)
      const cookie = response.headers.get('set-cookie') ?? ''
      expect(cookie).toContain('HttpOnly')
      expect(cookie).toContain('; Secure')
    })
  })
})
