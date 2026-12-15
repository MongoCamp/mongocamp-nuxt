import { randomBytes } from 'node:crypto'
import type { Collection } from 'mongodb'
import { MongoServerError } from 'mongodb'
import type { MongocampDatabase } from '../database'

/**
 * A lock with a lease in MongoDB (2.11.0), for work that must run once across the instances of an application (migrations, backups): a
 * document `{ _id: name, owner, expiresAt }` in `<AUTH_PREFIX>locks`. The holder renews the lease by a heartbeat; a lease that ran out
 * (an instance that died) is taken over by the next one that asks.
 *
 * Security review: a heartbeat that cannot renew the lease for a whole lease (the database is not reachable), or finds the lock owned by
 * another instance, ends the lock: `lost` is true, `signal` is aborted, `warn` and `onLost` are called. The body keeps running unless it
 * looks at the signal, so work that must not run twice should stop at `signal.aborted`.
 */

export const LocksCollection = 'locks'

export interface LockDocument {
  _id: string
  owner: string
  acquiredAt: Date
  expiresAt: Date
}

export interface HeldLock {
  readonly name: string
  readonly owner: string
  /** True once the lease could not be renewed (the lock may be held by another instance now). */
  readonly lost: boolean
  /** Aborted when the lock is lost. */
  readonly signal: AbortSignal
  /** Ends the heartbeat and removes the lock (only when it is still ours). */
  release: () => Promise<void>
}

export interface LockOptions {
  /** How long the lease lasts without a heartbeat, default 60 seconds. */
  leaseMs?: number
  /** How often the lease is renewed, default a third of the lease. */
  heartbeatMs?: number
  /** Where a failed heartbeat and a lost lock are reported (the log of the server). */
  warn?: (message: string) => void
  /** Called once when the lock is lost. */
  onLost?: (reason: string) => void
}

export const DefaultLeaseMs = 60_000

export function locksCollectionOf(database: MongocampDatabase): Collection<LockDocument> {
  return database.db().collection<LockDocument>(database.internalCollectionName(LocksCollection))
}

function isDuplicateKey(error: unknown): boolean {
  return error instanceof MongoServerError && Number(error.code) === 11000
}

/** Takes the lock when it is free or its lease ran out; undefined when another instance holds it. */
export async function tryLock(database: MongocampDatabase, name: string, options: LockOptions = {}): Promise<HeldLock | undefined> {
  const leaseMs = options.leaseMs ?? DefaultLeaseMs
  const owner = randomBytes(8).toString('hex')
  const locks = locksCollectionOf(database)
  const now = new Date()
  try {
    await locks.updateOne(
      { _id: name, expiresAt: { $lt: now } },
      { $set: { owner, acquiredAt: now, expiresAt: new Date(now.getTime() + leaseMs) } },
      { upsert: true },
    )
  }
  catch (error) {
    // the document exists with a lease that has not run out: the upsert collides with it
    if (isDuplicateKey(error)) {
      return undefined
    }
    throw error
  }
  const controller = new AbortController()
  let lost = false
  let lastRenewed = now.getTime()
  let renewing = false
  const markLost = (reason: string): void => {
    if (lost) {
      return
    }
    lost = true
    clearInterval(heartbeat)
    options.warn?.(`[mongocamp] the lock ${name} is lost: ${reason}`)
    controller.abort(new Error(`the lock ${name} is lost: ${reason}`))
    options.onLost?.(reason)
  }
  const heartbeat = setInterval(() => {
    if (renewing) {
      return
    }
    renewing = true
    const started = Date.now()
    locks.updateOne({ _id: name, owner }, { $set: { expiresAt: new Date(started + leaseMs) } })
      .then((result) => {
        if (result.matchedCount === 0) {
          markLost('another instance holds it now')
        }
        else {
          lastRenewed = started
        }
      })
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error)
        if (Date.now() - lastRenewed >= leaseMs) {
          markLost(`the lease ran out, the heartbeat failed for ${Date.now() - lastRenewed} ms (${reason})`)
        }
        else {
          options.warn?.(`[mongocamp] the heartbeat of the lock ${name} failed, trying again: ${reason}`)
        }
      })
      .finally(() => {
        renewing = false
      })
  }, options.heartbeatMs ?? Math.max(1000, Math.floor(leaseMs / 3)))
  heartbeat.unref?.()
  return {
    name,
    owner,
    get lost() {
      return lost
    },
    signal: controller.signal,
    release: async () => {
      clearInterval(heartbeat)
      await locks.deleteOne({ _id: name, owner })
    },
  }
}

/** Runs `body` while holding the lock (its `signal` is aborted when the lock is lost); undefined (and `body` not run) when another instance holds it. */
export async function withLock<T>(database: MongocampDatabase, name: string, body: (signal: AbortSignal) => Promise<T>, options: LockOptions = {}): Promise<{ result: T } | undefined> {
  const lock = await tryLock(database, name, options)
  if (lock === undefined) {
    return undefined
  }
  try {
    return { result: await body(lock.signal) }
  }
  finally {
    await lock.release()
  }
}
