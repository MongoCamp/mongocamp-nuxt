import { randomBytes } from 'node:crypto'
import type { ClientSession, Collection } from 'mongodb'
import { ObjectId } from 'mongodb'
import { ConfigKeys } from '../config/definitions'
import type { MongocampContext } from '../context'
import type { MongocampDatabase } from '../database'
import { secretFieldsOf, withoutSecrets } from '../documents/secrets'
import type { EventName, MongocampEvents } from './bus'

/**
 * The transactional outbox (3.0.0, plan 12 phase 31). The events of the writes of a transaction (`server.transaction`, `POST /batch`
 * atomic) were published after the commit from memory: an aborted transaction published nothing, but a crash between the commit and the
 * publishing lost them. Now they are also written to `<AUTH_PREFIX>outbox` in the session of the transaction — committed with the writes
 * or not at all — and after the commit claimed, published and deleted. Entries that a crashed instance left are published by the next
 * dispatch (at the start and every `OUTBOX_INTERVAL`), in the order of their writes.
 *
 * Only events with a listener are written (nobody listens: no extra write). The listeners get the event at least once; webhooks put it
 * on the queue. The user in a stored event has no password hash, api key or MFA state.
 */

export const OutboxCollection = 'outbox'

export interface OutboxEntry {
  _id: ObjectId
  event: EventName
  payload: unknown
  createdAt: Date
  /** The instance that publishes the entry, and since when (a claim older than `OUTBOX_INTERVAL` is taken over). */
  claimedBy?: string
  claimedAt?: Date
}

const UserSecrets = ['password', 'apiKey', 'apiKeyHash', 'mfa'] as const

function withoutUserSecrets(user: unknown): unknown {
  if (user === null || typeof user !== 'object') {
    return user
  }
  const copy: Record<string, unknown> = { ...(user as Record<string, unknown>) }
  for (const field of UserSecrets) {
    Reflect.deleteProperty(copy, field)
  }
  return copy
}

/** The payload of an event as stored: without the secrets of its users; functions (if any) cannot be stored and are dropped. */
function storable(payload: unknown, database: MongocampDatabase): unknown {
  const value = payload as Record<string, unknown>
  const collection = value['collectionName']
  const secrets = typeof collection === 'string' ? secretFieldsOf(database, collection) : []
  // the secret fields of the collection (the password hash of the users): in `documents` and `oldValues` of the document events
  const redacted = (key: string): Record<string, unknown> => {
    const entries = value[key]
    return secrets.length > 0 && Array.isArray(entries)
      ? { [key]: entries.map(entry => entry !== null && typeof entry === 'object' ? withoutSecrets(entry as Record<string, unknown>, secrets) : entry) }
      : {}
  }
  return {
    ...value,
    ...redacted('documents'),
    ...redacted('oldValues'),
    ...('user' in value ? { user: withoutUserSecrets(value['user']) } : {}),
    ...('actedBy' in value ? { actedBy: withoutUserSecrets(value['actedBy']) } : {}),
  }
}

export class Outbox {
  private readonly instance = randomBytes(6).toString('hex')
  private timer: ReturnType<typeof setInterval> | undefined
  private running: Promise<void> | undefined

  constructor(private readonly context: Pick<MongocampContext, 'database' | 'config' | 'events' | 'logger'>, private readonly now: () => number = Date.now) {}

  get collection(): Collection<OutboxEntry> {
    return this.context.database.db().collection<OutboxEntry>(this.context.database.internalCollectionName(OutboxCollection))
  }

  private created: Promise<void> | undefined

  /**
   * The collection exists before the first transaction writes to it: creating a collection inside a transaction fails on some servers
   * and under concurrent transactions. Called outside of a transaction, once.
   */
  ensureCollection(): Promise<void> {
    this.created ??= this.context.database.db().createCollection(this.collection.collectionName).then(() => undefined, () => undefined)
    return this.created
  }

  private get intervalMs(): number {
    return this.context.config.number(ConfigKeys.OutboxInterval)
  }

  /**
   * Publishes what crashed instances left, every `OUTBOX_INTERVAL` (left entries are older than that, so nothing waits longer than two
   * intervals). The first dispatch is not at once: a read right at the start, in parallel with the first transaction of the server, made
   * that transaction fail on a replica set ("start a new transaction at the active transaction number", seen with driver 7.9).
   */
  start(): void {
    this.timer = setInterval(() => void this.dispatchLeft(), this.intervalMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    clearInterval(this.timer)
    await this.running
  }

  /** Whether an event of a collection has a listener: only those are written. */
  wanted(name: EventName, payload: unknown): boolean {
    const collection = (payload as { collectionName?: unknown }).collectionName
    return this.context.events.has(name, typeof collection === 'string' ? collection : undefined)
  }

  /** Writes the events of a transaction in its session (before the commit); answers the ids. */
  async write(events: Array<{ name: EventName, payload: unknown }>, session: ClientSession): Promise<ObjectId[]> {
    const entries = events.filter(event => this.wanted(event.name, event.payload)).map((event): OutboxEntry => ({
      _id: new ObjectId(),
      event: event.name,
      payload: storable(event.payload, this.context.database),
      createdAt: new Date(this.now()),
    }))
    if (entries.length > 0) {
      await this.collection.insertMany(entries, { session })
    }
    return entries.map(entry => entry._id)
  }

  private claims = 0

  /**
   * Claims entries for this instance with one write; answers the owner of this claim and whether all of the ids were claimed. The owner is
   * unique per claim (the instance and a counter), so the entries this claim won are found again even when the same instance claims in
   * parallel (`dispatch` and `dispatchLeft`).
   */
  private async claimMany(ids: ObjectId[]): Promise<{ owner: string, all: boolean }> {
    const now = new Date(this.now())
    const stale = new Date(now.getTime() - this.intervalMs)
    const owner = `${this.instance}:${++this.claims}`
    const claimed = await this.collection.updateMany(
      { _id: { $in: ids }, $or: [{ claimedAt: { $exists: false } }, { claimedAt: { $lt: stale } }] },
      { $set: { claimedBy: owner, claimedAt: now } },
    )
    return { owner, all: claimed.modifiedCount === ids.length }
  }

  /** Publishes the stored entries a claim won (in the order of their writes) and deletes the published ones, also when a listener throws. */
  private async publishClaimed(owner: string, ids: ObjectId[]): Promise<void> {
    const entries = await this.collection.find({ _id: { $in: ids }, claimedBy: owner }).sort({ _id: 1 }).toArray()
    const published: ObjectId[] = []
    try {
      for (const entry of entries) {
        this.context.events.publish(entry.event, entry.payload as MongocampEvents[typeof entry.event])
        published.push(entry._id)
      }
    }
    finally {
      if (published.length > 0) {
        await this.collection.deleteMany({ _id: { $in: published }, claimedBy: owner })
      }
    }
  }

  /**
   * After the commit: publishes the events of the transaction from memory (the stored payload lost nothing a listener needs) and deletes
   * their entries; an entry another instance claimed in between is left to it.
   */
  async dispatch(ids: ObjectId[], publish: Array<() => void>): Promise<void> {
    if (ids.length === 0) {
      publish.forEach(run => run())
      return
    }
    const { owner, all } = await this.claimMany(ids)
    // the events without an entry (no listener at the time) and the claimed ones
    if (all) {
      publish.forEach(run => run())
      await this.collection.deleteMany({ _id: { $in: ids }, claimedBy: owner })
      return
    }
    // a rare race with a recovery of another instance: publish only the stored entries this instance claimed, from the database
    await this.publishClaimed(owner, ids)
  }

  /** Publishes the entries older than the interval that nobody published (a crash after the commit), in the order of their writes. */
  dispatchLeft(): Promise<void> {
    this.running ??= (async () => {
      try {
        const before = new Date(this.now() - this.intervalMs)
        const left = await this.collection.find({ createdAt: { $lt: before } }, { projection: { _id: 1 } }).sort({ _id: 1 }).limit(1000).toArray()
        if (left.length > 0) {
          const ids = left.map(entry => entry._id)
          await this.publishClaimed((await this.claimMany(ids)).owner, ids)
        }
        if (left.length > 0) {
          this.context.logger.info(`[mongocamp] published ${left.length} events of the outbox that were left after a commit`)
        }
      }
      catch (error) {
        this.context.logger.error('[mongocamp] the outbox could not be published', error)
      }
      finally {
        this.running = undefined
      }
    })()
    return this.running
  }
}
