import { describe, expect, it } from 'vitest'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'
import { MongocampError } from '../src/http/errors'
import { RateLimiter } from '../src/http/rate-limit'

// security review 4.0 (#5): the static users are found in any case, so case variants of a user id must not get counters of their own

const config = new ConfigStore({ env: { RATE_LIMIT_LOGIN: '3/15m', RATE_LIMIT_STORE: 'memory' } })
// never connected: the memory store does not use the database
const database = new MongocampDatabase(config, { connectionUri: 'mongodb://localhost:27017' })

describe('failed login limit', () => {
  it('counts case variants and surrounding blanks of a user id as the same user', async () => {
    const limiter = new RateLimiter(config, database)
    const failing = async (): Promise<never> => {
      throw new MongocampError('user or password does not exists', 401)
    }
    for (const userId of ['admin', 'Admin', ' ADMIN ']) {
      await expect(limiter.guardLogin(userId, '10.0.0.1', failing)).rejects.toMatchObject({ status: 401 })
    }
    await expect(limiter.guardLogin('aDmIn', '10.0.0.1', async () => 'ok')).rejects.toMatchObject({ status: 429 })
    // another user and another address are not affected
    expect(await limiter.guardLogin('ann', '10.0.0.1', async () => 'ok')).toBe('ok')
    expect(await limiter.guardLogin('admin', '10.0.0.2', async () => 'ok')).toBe('ok')
  })
})
