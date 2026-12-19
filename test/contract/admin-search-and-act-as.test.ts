import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ActAsHeader } from '@sfxcode/mongocamp-server-core'
import { apis, bearer, isInProcess, loginToken, request, startExtraServer } from './setup/target'

// security review C3 (act-as refuses a disabled user) and C5 (the filter of the admin user and role lists is text, not a regular expression)

const suffix = randomBytes(3).toString('hex')
const dotted = `c5.dot.${suffix}`
const plain = `c5Xdot${suffix}`
const target = { user: `c3_target_${suffix}`, password: 'c3-target-password' }
let adminToken: string

const admin = () => apis({ accessToken: adminToken }).adminApi
const patchUser = (userId: string, body: unknown) => request(`/admin/users/${userId}`, { method: 'PATCH', headers: { ...bearer(adminToken), 'content-type': 'application/json' }, body: JSON.stringify(body) })
const actAs = (userId: string) => request('/auth/authenticated', { headers: { ...bearer(adminToken), [ActAsHeader]: userId } })
const userIds = async (filter: string) => (await admin().listUsers({ filter })).map(user => user.user)
const roleNames = async (filter: string) => (await admin().listRoles({ filter })).map(role => role.name)

beforeAll(async () => {
  adminToken = await loginToken()
  for (const userId of [dotted, plain, target.user]) {
    await admin().addUser({ userInformation: { userId, password: target.password, roles: ['test'] } })
  }
  for (const name of [dotted, plain]) {
    await admin().addRole({ role: { name, isAdmin: false, collectionGrants: [] } })
  }
})

afterAll(async () => {
  for (const userId of [dotted, plain, target.user]) {
    await request(`/admin/users/${userId}`, { method: 'DELETE', headers: bearer(adminToken) })
  }
  for (const name of [dotted, plain]) {
    await request(`/admin/roles/${name}`, { method: 'DELETE', headers: bearer(adminToken) })
  }
})

describe('act as a disabled user (C3)', () => {
  it('acts for an enabled user', async () => {
    expect((await actAs(target.user)).status).toBe(200)
  })

  it('refuses a disabled user with 401, as every other call of that user, and works again once enabled', async () => {
    expect((await patchUser(target.user, { disabled: true })).status).toBe(200)
    try {
      const response = await actAs(target.user)
      expect(response.status).toBe(401)
      expect(response.headers.get('x-error-message')).toBe('the user is disabled')
    }
    finally {
      await patchUser(target.user, { disabled: false })
    }
    expect((await actAs(target.user)).status).toBe(200)
  })
})

describe.runIf(isInProcess())('server code acting for a disabled user (C3)', () => {
  it('refuses the user id of a disabled user, with 401, and takes it again once enabled', async () => {
    const server = await startExtraServer({})
    try {
      const token = await loginToken(undefined, server.baseUrl)
      const userId = `c3_server_${suffix}`
      const call = (method: string, path: string, body?: unknown) => request(path, { method, headers: { ...bearer(token), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, server.baseUrl)
      expect((await call('PUT', '/admin/users', { userId, password: 'c3-server-password', roles: ['test'] })).status).toBe(200)
      await expect(server.core.context.auth.authorizedUser(userId)).resolves.toMatchObject({ userId })
      expect((await call('PATCH', `/admin/users/${userId}`, { disabled: true })).status).toBe(200)
      await expect(server.core.context.auth.authorizedUser(userId)).rejects.toMatchObject({ status: 401 })
      expect((await call('PATCH', `/admin/users/${userId}`, { disabled: false })).status).toBe(200)
      await expect(server.core.context.auth.authorizedUser(userId)).resolves.toMatchObject({ userId })
    }
    finally {
      await server.close()
    }
  })
})

describe('the filter of the admin lists (C5)', () => {
  it('finds a part of the id as text: a dot is a dot, not any character', async () => {
    expect(await userIds(dotted)).toEqual([dotted])
    expect(await userIds('c5.dot')).toEqual([dotted])
    expect(await userIds(`c5Xdot${suffix}`)).toEqual([plain])
  })

  it('does not take the filter for a regular expression', async () => {
    expect(await userIds(`c5.*${suffix}`)).toEqual([])
    expect(await userIds(`^c5`)).toEqual([])
    expect(await userIds(`(c5|c3)`)).toEqual([])
  })

  it('answers a filter that is no valid regular expression with an empty page, not a server error', async () => {
    for (const filter of ['(', '[', '*', '\\', '(?<', 'a{2,1}']) {
      const response = await request(`/admin/users?filter=${encodeURIComponent(filter)}`, { headers: bearer(adminToken) })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual([])
    }
  })

  it('does the same for the roles', async () => {
    expect(await roleNames(dotted)).toEqual([dotted])
    expect(await roleNames(`c5.*${suffix}`)).toEqual([])
    const response = await request(`/admin/roles?filter=${encodeURIComponent('(')}`, { headers: bearer(adminToken) })
    expect(response.status).toBe(200)
  })

  it('still ignores the case', async () => {
    expect(await userIds(dotted.toUpperCase())).toEqual([dotted])
  })
})
