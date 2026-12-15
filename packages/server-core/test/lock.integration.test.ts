import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ConfigStore } from '../src/config/store'
import { MongocampDatabase } from '../src/database'
import { locksCollectionOf, tryLock, withLock } from '../src/system/lock'

// security review: a heartbeat that cannot renew the lease ends the lock visibly (lost, signal, warn) instead of silently

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'
const config = new ConfigStore({ env: { CONNECTION_DATABASE: `mongocamp_unit_${randomBytes(4).toString('hex')}` } })
const database = new MongocampDatabase(config, { connectionUri: mongoUrl })
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** A database whose lock collection fails its updates from the second one on, while `failing` is true (the first is the takeover). */
function flaky() {
  const state = { failing: false, calls: 0 }
  const collection = {
    updateOne: async () => {
      state.calls += 1
      if (state.failing && state.calls > 1) {
        throw new Error('connection lost')
      }
      return { matchedCount: 1 }
    },
    deleteOne: async () => ({ deletedCount: 1 }),
  }
  const stub = { db: () => ({ collection: () => collection }), internalCollectionName: (name: string) => name } as unknown as MongocampDatabase
  return { state, stub }
}

beforeAll(async () => {
  await database.connect()
})

afterAll(async () => {
  await database.db().dropDatabase()
  await database.close()
})

describe('lock heartbeat', () => {
  it('keeps a lock that renews: not lost, released', async () => {
    const warnings: string[] = []
    const lock = (await tryLock(database, 'steady', { leaseMs: 1000, heartbeatMs: 50, warn: message => warnings.push(message) }))!
    await wait(300)
    expect(lock.lost).toBe(false)
    expect(lock.signal.aborted).toBe(false)
    await lock.release()
    expect(warnings).toEqual([])
    expect(await locksCollectionOf(database).countDocuments({ _id: 'steady' })).toBe(0)
  })

  it('is lost, aborted and reported when another instance holds the lock', async () => {
    const warnings: string[] = []
    const reasons: string[] = []
    const lock = (await tryLock(database, 'taken', { leaseMs: 5000, heartbeatMs: 50, warn: message => warnings.push(message), onLost: reason => reasons.push(reason) }))!
    await locksCollectionOf(database).updateOne({ _id: 'taken' }, { $set: { owner: 'other' } })
    await wait(300)
    expect(lock.lost).toBe(true)
    expect(lock.signal.aborted).toBe(true)
    expect(reasons).toHaveLength(1)
    expect(warnings.filter(message => message.includes('is lost'))).toHaveLength(1)
    // releasing does not remove the lock of the other instance
    await lock.release()
    expect(await locksCollectionOf(database).countDocuments({ _id: 'taken', owner: 'other' })).toBe(1)
  })

  it('withLock hands the signal to the body, which sees it abort', async () => {
    let aborted = false
    const done = await withLock(database, 'signalled', async (signal) => {
      await locksCollectionOf(database).updateOne({ _id: 'signalled' }, { $set: { owner: 'other' } })
      await wait(300)
      aborted = signal.aborted
      return 'ok'
    }, { leaseMs: 5000, heartbeatMs: 50 })
    expect(done).toEqual({ result: 'ok' })
    expect(aborted).toBe(true)
  })

  it('a failing heartbeat warns and retries inside the lease, and loses the lock when the lease ran out', async () => {
    const { state, stub } = flaky()
    const warnings: string[] = []
    const lock = (await tryLock(stub, 'flaky', { leaseMs: 600, heartbeatMs: 50, warn: message => warnings.push(message) }))!
    state.failing = true
    await wait(200)
    expect(lock.lost).toBe(false)
    expect(warnings.some(message => message.includes('failed, trying again'))).toBe(true)
    await wait(700)
    expect(lock.lost).toBe(true)
    expect(lock.signal.aborted).toBe(true)
    expect(warnings.some(message => message.includes('the lease ran out'))).toBe(true)
    await lock.release()
  })

  it('a heartbeat that fails for a moment and recovers keeps the lock', async () => {
    const { state, stub } = flaky()
    const lock = (await tryLock(stub, 'blip', { leaseMs: 600, heartbeatMs: 50 }))!
    state.failing = true
    await wait(200)
    state.failing = false
    await wait(700)
    expect(lock.lost).toBe(false)
    await lock.release()
  })
})
