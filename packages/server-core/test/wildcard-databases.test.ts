import { describe, expect, it } from 'vitest'
import type { Grant, Role, UserInformation } from '../src/auth/model'
import { AuthorizedUser, isInternalName } from '../src/auth/model'

// security review 4.0: a `*` grant covers the default database only; `local`, `config` and `admin` are internal like `mc_*`

const grant = (name: string, grantType = 'COLLECTION'): Grant => ({ name, read: true, write: true, administrate: true, grantType })
const information: UserInformation = { userId: 'ann', password: '', apiKey: null, roles: ['all'] }
const userWith = (grants: Grant[], defaultDatabase?: string, isAdmin = false) => {
  const roles: Role[] = [{ name: 'all', isAdmin, collectionGrants: grants }]
  return new AuthorizedUser(information, roles, undefined, false, 'mc_', defaultDatabase)
}

const otherDatabaseNames = ['local:oplog.rs', 'local:startup_log', 'config:system.sessions', 'config:chunks', 'admin:system.users', 'admin:people', 'otherdb:people', 'Local:oplog.rs', 'ADMIN:people']

describe('isInternalName and the databases of MongoDB', () => {
  it('treats every name in local, config and admin as internal', () => {
    for (const name of ['local:oplog.rs', 'config:x', 'admin:people', 'LOCAL:oplog.rs']) {
      expect(isInternalName(name, 'mc_', 'collection'), name).toBe(true)
      expect(isInternalName(name, 'mc_', 'bucket'), name).toBe(true)
    }
    expect(isInternalName('otherdb:people', 'mc_', 'collection')).toBe(false)
    expect(isInternalName('people', 'mc_', 'collection')).toBe(false)
    expect(isInternalName('localities', 'mc_', 'collection')).toBe(false)
  })
})

describe('a * grant and other databases', () => {
  const star = userWith([grant('*'), grant('*', 'BUCKET'), grant('*', 'BUCKET_META')])

  it('covers the collections and buckets of the default database', () => {
    expect(star.canRead('people')).toBe(true)
    expect(star.canWrite('people')).toBe(true)
    expect(star.canAdministrate('people')).toBe(true)
    expect(star.hasBucketRight('images', 'read')).toBe(true)
    expect(star.canRead('images.files')).toBe(true)
  })

  it('covers no collection of another database', () => {
    for (const name of otherDatabaseNames) {
      expect(star.canRead(name), name).toBe(false)
      expect(star.canWrite(name), name).toBe(false)
      expect(star.canAdministrate(name), name).toBe(false)
      expect(star.hasBucketRight(name, 'read'), name).toBe(false)
      expect(star.hasBucketRight(name, 'write'), name).toBe(false)
    }
    expect(star.canRead('otherdb:images.files')).toBe(false)
    expect(star.permissionsForAll(['people', ...otherDatabaseNames]).map(permission => permission.name)).toEqual(['people'])
  })

  it('covers the default database written with its name only when the default database is known', () => {
    expect(star.canRead('main:people')).toBe(false)
    const known = userWith([grant('*'), grant('*', 'BUCKET')], 'main')
    expect(known.canRead('main:people')).toBe(true)
    expect(known.hasBucketRight('main:images', 'read')).toBe(true)
    expect(known.canRead('main:mc_users')).toBe(false)
    expect(known.canRead('otherdb:people')).toBe(false)
    expect(known.canRead('local:oplog.rs')).toBe(false)
    // the database is kept when acting for another user or keeping timestamps
    expect(known.actingAs(star).canRead('main:people')).toBe(true)
    expect(known.keepingTimestamps().canRead('main:people')).toBe(true)
  })

  it('keeps an explicit grant for a named collection in another database', () => {
    const named = userWith([grant('*'), grant('otherdb:people'), grant('otherdb:images', 'BUCKET'), grant('people')])
    expect(named.canRead('otherdb:people')).toBe(true)
    expect(named.canWrite('otherdb:people')).toBe(true)
    expect(named.hasBucketRight('otherdb:images', 'read')).toBe(true)
    expect(named.canRead('otherdb:other')).toBe(false)
    expect(named.canRead('people')).toBe(true)
    // an explicit grant names an internal collection on purpose
    expect(userWith([grant('local:oplog.rs')]).canRead('local:oplog.rs')).toBe(true)
  })

  it('leaves an administrator full access', () => {
    const admin = userWith([], undefined, true)
    for (const name of ['people', ...otherDatabaseNames, 'mc_users']) {
      expect(admin.canRead(name), name).toBe(true)
      expect(admin.canAdministrate(name), name).toBe(true)
      expect(admin.hasBucketRight(name, 'write'), name).toBe(true)
    }
  })
})
