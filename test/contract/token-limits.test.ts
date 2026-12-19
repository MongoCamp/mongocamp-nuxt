import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { bearer, isInProcess, loginToken, request, startExtraServer } from './setup/target'

// security review N4: a user holds at most AUTH_TOKENS_MAX_PER_USER tokens; the oldest end first, so a stolen token cannot fill the token collection

describe.runIf(isInProcess())('tokens per user', () => {
  it('ends the oldest tokens when the user makes more, however they are made', async () => {
    const server = await startExtraServer({ AUTH_TOKENS_MAX_PER_USER: 3 })
    const user = { user: `tokenLimitUser_${randomBytes(3).toString('hex')}`, password: 'token-limit-password' }
    try {
      const admin = await loginToken(undefined, server.baseUrl)
      const created = await request('/admin/users', { method: 'PUT', headers: { ...bearer(admin), 'content-type': 'application/json' }, body: JSON.stringify({ userId: user.user, password: user.password, roles: ['test'] }) }, server.baseUrl)
      expect(created.status).toBe(200)
      const basic = `Basic ${Buffer.from(`${user.user}:${user.password}`).toString('base64')}`
      const tokens = [await loginToken(user, server.baseUrl)]
      // a refresh by Basic auth supersedes no bearer token, it only makes one: the way to make many
      for (let i = 0; i < 5; i++) {
        const response = await request('/auth/token/refresh', { headers: { Authorization: basic } }, server.baseUrl)
        expect(response.status).toBe(200)
        tokens.push((await response.json() as { authToken: string }).authToken)
      }
      const statuses = await Promise.all(tokens.map(async token => (await request('/auth/authenticated', { headers: bearer(token) }, server.baseUrl)).status))
      expect(statuses).toEqual([401, 401, 401, 200, 200, 200])
      // the user can still log in, and the newest token is the one of this login
      expect(await loginToken(user, server.baseUrl)).toBeTruthy()
    }
    finally {
      await request(`/admin/users/${user.user}`, { method: 'DELETE', headers: bearer(await loginToken(undefined, server.baseUrl)) }, server.baseUrl)
      await server.close()
    }
  })
})
