import { randomBytes } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { apis, bearer, isInProcess, loginToken, request, startExtraServer } from './setup/target'

// security review C2: a stolen token (or api key) must not be enough to take an account over. Changing the own password and making a
// new api key need the current password, because both keep the account for whoever does them.

let adminToken: string

beforeAll(async () => {
  adminToken = await loginToken()
})

async function withUser(body: (user: { user: string, password: string }) => Promise<void>): Promise<void> {
  const user = { user: `currentPasswordUser_${randomBytes(3).toString('hex')}`, password: 'password-1' }
  await apis({ accessToken: adminToken }).adminApi.addUser({ userInformation: { userId: user.user, password: user.password, roles: ['test'] } })
  try {
    await body(user)
  }
  finally {
    await request(`/admin/users/${user.user}`, { method: 'DELETE', headers: bearer(adminToken) })
  }
}

const patch = (path: string, token: string, body?: unknown, baseUrl?: string) => request(path, {
  method: 'PATCH',
  headers: { ...bearer(token), 'content-type': 'application/json' },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
}, baseUrl)
const canLogin = async (user: string, password: string) => (await request('/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: user, password }) })).status === 200
const authenticated = async (token: string) => (await request('/auth/authenticated', { headers: bearer(token) })).status

describe('changing the own password', () => {
  it('needs the current password: a token alone is refused and nothing changes', async () => {
    await withUser(async (user) => {
      const token = await loginToken(user)
      const other = await loginToken(user)
      const response = await patch('/auth/profile/password', token, { password: 'taken-over' })
      expect(response.status).toBe(400)
      expect(await canLogin(user.user, 'taken-over')).toBe(false)
      expect(await canLogin(user.user, user.password)).toBe(true)
      expect(await authenticated(other)).toBe(200)
    })
  })

  it('refuses a wrong current password with 401 and changes nothing', async () => {
    await withUser(async (user) => {
      const token = await loginToken(user)
      const other = await loginToken(user)
      const response = await patch('/auth/profile/password', token, { password: 'taken-over', currentPassword: 'not-the-password' })
      expect(response.status).toBe(401)
      expect(await canLogin(user.user, 'taken-over')).toBe(false)
      expect(await canLogin(user.user, user.password)).toBe(true)
      expect(await authenticated(other)).toBe(200)
    })
  })

  it('changes it with the right current password, keeps the token of the call and ends the others', async () => {
    await withUser(async (user) => {
      const token = await loginToken(user)
      const other = await loginToken(user)
      const response = await patch('/auth/profile/password', token, { password: 'password-2', currentPassword: user.password })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ value: true })
      expect(await canLogin(user.user, 'password-2')).toBe(true)
      expect(await canLogin(user.user, user.password)).toBe(false)
      expect(await authenticated(token)).toBe(200)
      expect(await authenticated(other)).toBe(401)
    })
  })

  it('is refused for a caller of the api key, who has no password', async () => {
    await withUser(async (user) => {
      const key = (await (await patch('/auth/profile/apikey', await loginToken(user), { currentPassword: user.password })).json() as { value: string }).value
      const response = await request('/auth/profile/password', { method: 'PATCH', headers: { 'X-AUTH-APIKEY': key, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'taken-over' }) })
      expect(response.status).toBe(400)
      expect(await canLogin(user.user, 'taken-over')).toBe(false)
    })
  })

  it('leaves the administrators changing the password of another user as it is', async () => {
    await withUser(async (user) => {
      const response = await patch(`/admin/users/${user.user}/password`, adminToken, { password: 'set-by-admin' })
      expect(response.status).toBe(200)
      expect(await canLogin(user.user, 'set-by-admin')).toBe(true)
    })
  })
})

describe('making a new api key', () => {
  it('needs the current password: a token alone is refused and the key stays', async () => {
    await withUser(async (user) => {
      const token = await loginToken(user)
      const first = (await (await patch('/auth/profile/apikey', token, { currentPassword: user.password })).json() as { value: string }).value
      expect((await patch('/auth/profile/apikey', token)).status).toBe(400)
      expect((await patch('/auth/profile/apikey', token, {})).status).toBe(400)
      expect((await request('/auth/profile', { headers: { 'X-AUTH-APIKEY': first } })).status).toBe(200)
    })
  })

  it('refuses a wrong current password with 401 and the key stays', async () => {
    await withUser(async (user) => {
      const token = await loginToken(user)
      const first = (await (await patch('/auth/profile/apikey', token, { currentPassword: user.password })).json() as { value: string }).value
      expect((await patch('/auth/profile/apikey', token, { currentPassword: 'not-the-password' })).status).toBe(401)
      expect((await request('/auth/profile', { headers: { 'X-AUTH-APIKEY': first } })).status).toBe(200)
    })
  })

  it('makes one with the right current password, once, and replaces the earlier key', async () => {
    await withUser(async (user) => {
      const token = await loginToken(user)
      const first = (await (await patch('/auth/profile/apikey', token, { currentPassword: user.password })).json() as { value: string }).value
      const second = (await (await patch('/auth/profile/apikey', token, { currentPassword: user.password })).json() as { value: string }).value
      expect(second).not.toBe(first)
      expect((await request('/auth/profile', { headers: { 'X-AUTH-APIKEY': first } })).status).toBe(401)
      expect((await request('/auth/profile', { headers: { 'X-AUTH-APIKEY': second } })).status).toBe(200)
    })
  })
})

describe.runIf(isInProcess())('guessing the current password', () => {
  it('counts against the login limit, so a stolen token cannot try passwords without end', async () => {
    const server = await startExtraServer({ RATE_LIMIT_LOGIN: '3/15m' })
    try {
      await withUser(async (user) => {
        const token = await loginToken(user, server.baseUrl)
        for (let attempt = 0; attempt < 3; attempt++) {
          expect((await patch('/auth/profile/password', token, { password: 'taken-over', currentPassword: `wrong-${attempt}` }, server.baseUrl)).status).toBe(401)
        }
        // locked: the right password is refused too
        expect((await patch('/auth/profile/password', token, { password: 'taken-over', currentPassword: user.password }, server.baseUrl)).status).toBe(429)
        expect((await patch('/auth/profile/apikey', token, { currentPassword: user.password }, server.baseUrl)).status).toBe(429)
        expect(await canLogin(user.user, 'taken-over')).toBe(false)
      })
    }
    finally {
      await server.close()
    }
  })
})
