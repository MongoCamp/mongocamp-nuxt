import { describe, expect, it } from 'vitest'
import { readCurrentPassword, readOwnPasswordUpdate, readPasswordUpdate } from '../src/auth/requests'

// security review C2: the bodies of the calls that need the current password

describe('readOwnPasswordUpdate', () => {
  it('reads the new and the current password', () => {
    expect(readOwnPasswordUpdate({ password: 'new', currentPassword: 'old' })).toEqual({ password: 'new', currentPassword: 'old' })
  })

  it('refuses a body without the current password, or with one that is no text', () => {
    expect(() => readOwnPasswordUpdate({ password: 'new' })).toThrowError(expect.objectContaining({ status: 400 }))
    expect(() => readOwnPasswordUpdate({ password: 'new', currentPassword: 1 })).toThrowError(expect.objectContaining({ status: 400 }))
    expect(() => readOwnPasswordUpdate({ password: 'new', currentPassword: { $ne: '' } })).toThrowError(expect.objectContaining({ status: 400 }))
    expect(() => readOwnPasswordUpdate({ currentPassword: 'old' })).toThrowError(expect.objectContaining({ status: 400 }))
    expect(() => readOwnPasswordUpdate(undefined)).toThrowError(expect.objectContaining({ status: 400 }))
  })
})

describe('readCurrentPassword', () => {
  it('reads the current password', () => {
    expect(readCurrentPassword({ currentPassword: 'old' })).toBe('old')
  })

  it('refuses no body, an empty one and one that is no text', () => {
    for (const body of [undefined, null, {}, [], { currentPassword: null }, { currentPassword: ['old'] }]) {
      expect(() => readCurrentPassword(body)).toThrowError(expect.objectContaining({ status: 400 }))
    }
  })
})

describe('readPasswordUpdate (the admin route for another user)', () => {
  it('does not need the current password', () => {
    expect(readPasswordUpdate({ password: 'set-by-admin' })).toBe('set-by-admin')
  })
})
