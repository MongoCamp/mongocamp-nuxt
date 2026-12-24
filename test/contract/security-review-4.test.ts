import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AuthMail } from '@mongocamp/server-core'
import { adminCredentials } from './setup/seed'
import type { StaticServer } from './setup/static-server'
import { startStaticServer } from './setup/static-server'
import type { ExtraServer } from './setup/target'
import { bearer, isInProcess, loginToken, request, startExtraServer } from './setup/target'

// security review 4.0: refresh keeps the session (#1), AUTH_USERS is a secret of the settings (#4), a password reset ends the api key
// (#6), AUTH_PASSWORD_MIN_LENGTH for every password a request sets (#7)

const suffix = randomBytes(3).toString('hex')
const basic = (userId: string, password: string) => ({ authorization: `Basic ${Buffer.from(`${userId}:${password}`).toString('base64')}` })

function caller(server: () => ExtraServer) {
  return (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => request(path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, server().baseUrl)
}

describe.runIf(isInProcess())('GET /auth/token/refresh with sessions (#1)', () => {
  const userId = `refresh_session_${suffix}`
  const password = 'refresh-session-password'
  let server: ExtraServer
  let admin: string
  const call = caller(() => server)
  const login = async (): Promise<{ authToken: string, sessionId: string }> => {
    const response = await call('POST', '/auth/login', {}, { userId, password })
    expect(response.status).toBe(200)
    return await response.json() as { authToken: string, sessionId: string }
  }
  const refresh = (token: string) => call('GET', '/auth/token/refresh', bearer(token))
  const profile = (token: string) => call('GET', '/auth/profile', bearer(token))

  beforeAll(async () => {
    server = await startExtraServer({ AUTH_SESSIONS: true })
    admin = await loginToken(adminCredentials, server.baseUrl)
    expect((await call('PUT', '/admin/users', bearer(admin), { userId, password, roles: [] })).status).toBe(200)
  })
  afterAll(async () => {
    await call('DELETE', `/admin/users/${userId}`, bearer(admin)).catch(() => undefined)
    await server?.close()
  })

  it('the refreshed token belongs to the session: logout everywhere ends it, and it cannot be refreshed again', async () => {
    const { authToken } = await login()
    const refreshed = await refresh(authToken)
    expect(refreshed.status).toBe(200)
    const next = (await refreshed.json() as { authToken: string }).authToken
    expect((await profile(next)).status).toBe(200)
    expect((await call('DELETE', '/auth/sessions', bearer(next))).status).toBe(200)
    expect((await profile(next)).status).toBe(401)
    expect((await refresh(next)).status).toBe(401)
  })

  it('a revoked session ends the refreshed token too', async () => {
    const { authToken, sessionId } = await login()
    const next = (await (await refresh(authToken)).json() as { authToken: string }).authToken
    expect((await call('DELETE', `/auth/sessions/${sessionId}`, bearer(authToken))).status).toBe(200)
    expect((await profile(next)).status).toBe(401)
  })

  it('refuses to refresh a token whose session is no longer active', async () => {
    const { authToken, sessionId } = await login()
    // revoked elsewhere (another instance), its tokens are still known here
    await server.core.context.auth.sessions.collection.updateOne({ _id: sessionId }, { $set: { revokedAt: new Date() } })
    const refused = await refresh(authToken)
    expect(refused.status).toBe(401)
    expect((await profile(authToken)).status).toBe(401)
  })

  it('still refreshes with Basic auth (no bearer token, no session)', async () => {
    const response = await call('GET', '/auth/token/refresh', basic(userId, password))
    expect(response.status).toBe(200)
    expect((await profile((await response.json() as { authToken: string }).authToken)).status).toBe(200)
  })
})

describe.runIf(isInProcess())('AUTH_USERS is a secret of the settings (#4)', () => {
  let server: StaticServer

  beforeAll(async () => {
    server = await startStaticServer('secret_users')
  })
  afterAll(async () => {
    await server?.close()
  })

  it('masks AUTH_USERS in GET /system/settings and /system/configurations', async () => {
    const admin = await server.token('admin')
    const settings = await (await server.call(admin, 'GET', '/system/settings')).json() as { configurations: Record<string, unknown> }
    expect(settings.configurations.AUTH_USERS).toBe('********')
    const list = await (await server.call(admin, 'GET', '/system/configurations')).json() as Array<{ key: string, value: unknown, defaultValue?: unknown }>
    expect(list.find(entry => entry.key === 'AUTH_USERS')).toMatchObject({ value: '********', defaultValue: '********' })
    const one = await (await server.call(admin, 'GET', '/system/configurations/AUTH_USERS')).json() as { value: unknown }
    expect(one.value).toBe('********')
    const text = JSON.stringify([settings, list, one])
    expect(text).not.toContain('static-ann')
  })

  it('a secret sent back as its mask does not overwrite the stored value', async () => {
    const admin = await server.token('admin')
    const stored = async () => (await server.core.context.database.db().collection('mc_configuration').findOne({ key: 'AUTH_SECRET' }))?.value
    const before = await stored()
    expect(before).toEqual(expect.any(String))
    const response = await server.call(admin, 'PATCH', '/system/configurations/AUTH_SECRET', { value: '********' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ value: false })
    expect(await stored()).toBe(before)
    // the tokens signed with the secret still work
    expect((await server.call(admin, 'GET', '/auth/profile')).status).toBe(200)
  })
})

describe.runIf(isInProcess())('a password reset ends the api key (#6)', () => {
  let server: ExtraServer
  let admin: string
  const mails: AuthMail[] = []
  const call = caller(() => server)
  const withKey = (apiKey: string) => call('GET', '/auth/profile', { 'X-AUTH-APIKEY': apiKey })

  beforeAll(async () => {
    server = await startExtraServer({ AUTH_APP_URL: 'https://app.example.org', AUTH_REGISTRATION: 'open', AUTH_PASSWORD_RESET: true })
    server.core.events.on('auth:mail', (mail) => {
      mails.push(mail)
    })
    admin = await loginToken(adminCredentials, server.baseUrl)
  })
  afterAll(async () => {
    const users = await server.core.context.database.db().collection('mc_users').find({ userId: { $regex: suffix } }).toArray()
    for (const user of users) {
      await call('DELETE', `/admin/users/${String(user.userId)}`, bearer(admin))
    }
    await server?.close()
  })

  it('the key of someone who registered the address first ends with the reset of its owner', async () => {
    const email = `victim_${suffix}@example.org`
    expect((await call('POST', '/auth/register', {}, { email, password: 'attacker-password' })).status).toBe(202)
    const token = await loginToken({ user: email, password: 'attacker-password' }, server.baseUrl)
    const created = await call('PATCH', '/auth/profile/apikey', bearer(token), { currentPassword: 'attacker-password' })
    expect(created.status).toBe(200)
    const apiKey = (await created.json() as { value: string }).value
    expect((await withKey(apiKey)).status).toBe(200)
    // the owner of the address takes the account back
    expect((await call('POST', '/auth/request-password-reset', {}, { email })).status).toBe(202)
    let mail: AuthMail | undefined
    for (let attempt = 0; attempt < 50 && mail === undefined; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      mail = mails.find(item => item.kind === 'reset' && item.to === email)
    }
    expect((await call('POST', '/auth/reset-password', {}, { token: mail!.token, password: 'owner-password-1' })).status).toBe(200)
    expect((await withKey(apiKey)).status).toBe(401)
    expect((await call('GET', '/auth/profile', bearer(token))).status).toBe(401)
  })

  it('an administrator\'s new password ends the api key of the user too', async () => {
    const userId = `admin_reset_${suffix}`
    const apiKey = randomBytes(24).toString('hex')
    expect((await call('PUT', '/admin/users', bearer(admin), { userId, password: 'first-password', apiKey, roles: [] })).status).toBe(200)
    expect((await withKey(apiKey)).status).toBe(200)
    expect((await call('PATCH', `/admin/users/${userId}/password`, bearer(admin), { password: 'second-password' })).status).toBe(200)
    expect((await withKey(apiKey)).status).toBe(401)
    expect((await call('POST', '/auth/login', {}, { userId, password: 'second-password' })).status).toBe(200)
  })

  it('a change of the own password keeps the api key', async () => {
    const userId = `own_change_${suffix}`
    const apiKey = randomBytes(24).toString('hex')
    expect((await call('PUT', '/admin/users', bearer(admin), { userId, password: 'first-password', apiKey, roles: [] })).status).toBe(200)
    const token = await loginToken({ user: userId, password: 'first-password' }, server.baseUrl)
    expect((await call('PATCH', '/auth/profile/password', bearer(token), { password: 'second-password', currentPassword: 'first-password' })).status).toBe(200)
    expect((await withKey(apiKey)).status).toBe(200)
  })
})

describe.runIf(isInProcess())('AUTH_PASSWORD_MIN_LENGTH outside the auth flows (#7)', () => {
  const userId = `min_length_${suffix}`
  let server: ExtraServer
  let admin: string
  const call = caller(() => server)
  const canLogin = async (password: string) => (await call('POST', '/auth/login', {}, { userId, password })).status === 200

  beforeAll(async () => {
    server = await startExtraServer({ AUTH_PASSWORD_MIN_LENGTH: 10 })
    admin = await loginToken(adminCredentials, server.baseUrl)
  })
  afterAll(async () => {
    await call('DELETE', `/admin/users/${userId}`, bearer(admin)).catch(() => undefined)
    await server?.close()
  })

  it('PUT /admin/users refuses an empty and a too short password', async () => {
    for (const password of ['', 'nine-char']) {
      const response = await call('PUT', '/admin/users', bearer(admin), { userId, password, roles: [] })
      expect(response.status, password).toBe(400)
      expect(await response.text()).toContain('at least 10 characters')
    }
    expect((await call('GET', `/admin/users/${userId}`, bearer(admin))).status).toBe(404)
    expect((await call('PUT', '/admin/users', bearer(admin), { userId, password: 'long-enough', roles: [] })).status).toBe(200)
  })

  it('PATCH /admin/users/{userId}/password refuses an empty and a too short password', async () => {
    for (const password of ['', 'nine-char']) {
      expect((await call('PATCH', `/admin/users/${userId}/password`, bearer(admin), { password })).status, password).toBe(400)
    }
    expect(await canLogin('long-enough')).toBe(true)
  })

  it('PATCH /auth/profile/password refuses an empty and a too short password', async () => {
    const token = await loginToken({ user: userId, password: 'long-enough' }, server.baseUrl)
    for (const password of ['', 'nine-char']) {
      expect((await call('PATCH', '/auth/profile/password', bearer(token), { password, currentPassword: 'long-enough' })).status, password).toBe(400)
    }
    expect(await canLogin('long-enough')).toBe(true)
    expect((await call('PATCH', '/auth/profile/password', bearer(token), { password: 'longer-still', currentPassword: 'long-enough' })).status).toBe(200)
    expect(await canLogin('longer-still')).toBe(true)
  })
})
