import { describe, expect, it } from 'vitest'
import type { UserInformation } from '../src/auth/model'
import { TokenCache } from '../src/auth/token-cache'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'

// security review 4.0 (#3): without AUTH_CACHE_DB a change of the user (PATCH /auth/profile, a new api key, new roles) replaced the
// memory entries of its tokens and restarted their lifetime of AUTH_EXPIRING_DURATION

const config = new ConfigStore({ env: { AUTH_CACHE_DB: 'false', AUTH_EXPIRING_DURATION: '10s' } })
// never connected: without AUTH_CACHE_DB the cache does not use the database
const database = new MongocampDatabase(config, { connectionUri: 'mongodb://localhost:27017' })
const user: UserInformation = { userId: 'lifetime', password: 'x', apiKey: null, roles: ['reader'] }

describe('token lifetime without AUTH_CACHE_DB', () => {
  it('a change of the user replaces the copy of the user but does not extend the token', async () => {
    let clock = 1_000_000
    const cache = new TokenCache(database, config, async () => user, () => clock)
    await cache.saveToken('token-lifetime', user, 'session-1')
    clock += 6000
    cache.refreshUserTokens({ ...user, roles: ['writer'] })
    expect((await cache.validateToken('token-lifetime'))?.roles).toEqual(['writer'])
    expect(await cache.sessionOf('token-lifetime')).toBe('session-1')
    clock += 4500
    expect(await cache.validateToken('token-lifetime')).toBeUndefined()
    cache.close()
  })
})
