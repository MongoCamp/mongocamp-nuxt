import { describe, expect, it, vi } from 'vitest'
import type { MongocampDatabase } from '../src/database'
import type { Role, UserInformation } from '../src/auth/model'
import { AuthService } from '../src/auth/service'
import { ConfigStore } from '../src/config/store'

const grant = (name: string, read: boolean, write: boolean, administrate: boolean) => ({ name, read, write, administrate, grantType: 'COLLECTION' })
const roles: Role[] = [
  { name: 'Reader', isAdmin: false, collectionGrants: [grant('books', true, false, false)] },
  { name: 'writer', isAdmin: false, collectionGrants: [grant('books', false, true, false), grant('notes', true, true, false)] },
  { name: 'boss', isAdmin: true, collectionGrants: [grant('*', true, true, true)] },
]
const user = (userId: string, userRoles: string[]): UserInformation => ({ userId, password: 'x', apiKey: null, roles: userRoles })

const config = new ConfigStore({
  env: { AUTH_HANDLER: 'static', AUTH_USERS: '[]', AUTH_ROLES: JSON.stringify(roles.map(role => JSON.stringify(role))) },
})
// the static holder does not touch the database
const auth = new AuthService({} as MongocampDatabase, config, { name: 'test', version: '0', builtAt: new Date() })

describe('AuthService.profilesOf', () => {
  const users = [
    user('a', ['reader', 'writer']),
    user('b', ['writer']),
    user('c', []),
    user('d', ['boss', 'Reader']),
    user('e', ['ghost']),
    user('f', ['reader', 'ghost']),
  ]

  it('returns the profiles of profileOf per user', async () => {
    const expected = await Promise.all(users.map(item => auth.profileOf(item)))
    expect(await auth.profilesOf(users)).toEqual(expected)
  })

  it('queries the roles once for the page with the deduplicated names', async () => {
    const spy = vi.spyOn(auth.holder, 'findRoles')
    await auth.profilesOf(users)
    expect(spy).toHaveBeenCalledTimes(1)
    expect([...(spy.mock.calls[0]?.[0] ?? [])].sort()).toEqual(['Reader', 'boss', 'ghost', 'reader', 'writer'])
    spy.mockRestore()
  })

  it('makes no query and returns [] for no users', async () => {
    const spy = vi.spyOn(auth.holder, 'findRoles')
    expect(await auth.profilesOf([])).toEqual([])
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('makes no query for users without roles', async () => {
    const spy = vi.spyOn(auth.holder, 'findRoles')
    const profiles = await auth.profilesOf([user('x', []), user('y', [])])
    expect(spy).not.toHaveBeenCalled()
    expect(profiles.map(profile => [profile.user, profile.isAdmin, profile.grants])).toEqual([['x', false, []], ['y', false, []]])
    spy.mockRestore()
  })

  it('handles a user without roles and an unknown role like profileOf', async () => {
    const [none, unknown] = await auth.profilesOf([user('c', []), user('e', ['ghost'])])
    expect(none).toEqual(await auth.profileOf(user('c', [])))
    expect(unknown).toEqual(await auth.profileOf(user('e', ['ghost'])))
    expect(unknown?.grants).toEqual([])
    expect(unknown?.isAdmin).toBe(false)
  })

  it('keeps the order of the input users', async () => {
    const reversed = [...users].reverse()
    expect((await auth.profilesOf(reversed)).map(profile => profile.user)).toEqual(['f', 'e', 'd', 'c', 'b', 'a'])
    expect((await auth.profilesOf(users)).map(profile => profile.user)).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
  })
})
