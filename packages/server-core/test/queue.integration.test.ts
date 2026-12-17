import { MongoClient, ObjectId } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { backoffDelay } from '../src/jobs/queue'
import type { TestServer } from '../src/testing'
import { createMongocampTestServer } from '../src/testing'

// 3.0.0 (plan 12 phase 29): the job queue — exactly-once claim with two instances, retries and dead letter, delay, dedupe, a crashed
// instance whose lease runs out

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'

async function reachable(): Promise<boolean> {
  const client = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 1000 })
  try {
    await client.connect()
    return true
  }
  catch {
    return false
  }
  finally {
    await client.close()
  }
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > end) {
      throw new Error('timed out')
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const fast = { QUEUE_POLL_INTERVAL: 50, QUEUE_LEASE: 2000 }

describe('backoff', () => {
  it('doubles from the first delay, fixed stays, capped at an hour', () => {
    expect([1, 2, 3, 4].map(attempt => backoffDelay({ type: 'exponential', delayMs: 100 }, attempt))).toEqual([100, 200, 400, 800])
    expect(backoffDelay({ type: 'fixed', delayMs: 100 }, 5)).toBe(100)
    expect(backoffDelay({ type: 'exponential', delayMs: 1000 }, 40)).toBe(3_600_000)
  })
})

describe.runIf(await reachable())('job queue', () => {
  let one: TestServer
  let two: TestServer

  beforeAll(async () => {
    one = await createMongocampTestServer({ config: fast })
    two = await createMongocampTestServer({ database: one.database, keepDatabase: true, config: fast })
  })
  afterAll(async () => {
    await two?.close()
    await one?.close()
  })

  it('runs every job once with two instances', async () => {
    const runs: Array<[string, number]> = []
    const stops = [one, two].map(server => server.core.queue.handle<{ n: number }>('count', async ({ payload }) => {
      runs.push([server === one ? 'one' : 'two', payload.n])
      await new Promise(resolve => setTimeout(resolve, 5))
    }))
    for (let n = 0; n < 40; n++) {
      await one.core.enqueue('count', { n })
    }
    await until(() => runs.length >= 40)
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(runs.map(([, n]) => n).sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, n) => n))
    expect(new Set(runs.map(([instance]) => instance)).size).toBe(2)
    expect((await one.core.queue.counts()).done).toBe(40)
    stops.forEach(stop => stop())
  })

  it('retries with backoff and keeps a job that failed every time as failed; an administrator retries it', async () => {
    let calls = 0
    const failures: string[] = []
    one.core.events.on('queue:failed', ({ job }) => {
      failures.push(job.name)
    })
    const stop = one.core.queue.handle('flaky', () => {
      calls += 1
      throw new Error(`boom ${calls}`)
    })
    const job = await one.core.enqueue('flaky', null, { retries: 2, backoff: { delayMs: 10 } })
    await until(async () => (await one.core.queue.list({ state: 'failed', name: 'flaky' }, 0, 10)).total === 1)
    expect(calls).toBe(3)
    expect(failures).toEqual(['flaky'])
    const [failed] = (await one.core.queue.list({ state: 'failed', name: 'flaky' }, 0, 10)).jobs
    expect(failed).toMatchObject({ id: job.id, attempts: 3, maxAttempts: 3, lastError: 'boom 3' })
    // over the API: retry runs it again
    stop()
    const fixed = one.core.queue.handle('flaky', () => undefined)
    expect((await one.admin.fetch(`/system/queue/${job.id}/retry`, { method: 'POST' })).status).toBe(200)
    await until(async () => (await one.core.queue.list({ state: 'done', name: 'flaky' }, 0, 10)).total === 1)
    expect((await one.admin.fetch(`/system/queue/${job.id}/retry`, { method: 'POST' })).status).toBe(404)
    const listed = await (await one.admin.fetch('/system/queue?name=flaky')).json() as Array<{ id: string, state: string }>
    expect(listed).toMatchObject([{ id: job.id, state: 'done' }])
    expect((await one.admin.fetch(`/system/queue/${job.id}`, { method: 'DELETE' })).status).toBe(200)
    expect((await one.admin.fetch('/system/queue?state=nonsense')).status).toBe(400)
    fixed()
  })

  it('waits for the delay and dedupes by key while a job is active', async () => {
    const runs: number[] = []
    const stop = one.core.queue.handle('later', () => {
      runs.push(Date.now())
    })
    const start = Date.now()
    const first = await one.core.enqueue('later', { a: 1 }, { delay: 400, key: 'once' })
    const second = await one.core.enqueue('later', { a: 2 }, { delay: 400, key: 'once' })
    expect(second.id).toBe(first.id)
    await until(() => runs.length === 1)
    expect(runs[0]! - start).toBeGreaterThanOrEqual(380)
    // done: the key is free again (the state is written after the handler returned)
    await until(async () => (await one.core.queue.collection.findOne({ _id: new ObjectId(first.id) }))?.state === 'done')
    const third = await one.core.enqueue('later', { a: 3 }, { key: 'once' })
    expect(third.id).not.toBe(first.id)
    await until(() => runs.length === 2)
    stop()
    await expect(one.core.enqueue('later', null, { delay: 'soon' })).rejects.toThrow(/duration/)
  })

  it('runs a job again whose instance crashed (the lease ran out)', async () => {
    const { id } = await one.core.enqueue('crash', { step: 1 })
    // an instance claimed it and died: running with a lease in the past
    await one.core.queue.collection.updateOne({ _id: new ObjectId(id) }, { $set: { state: 'running', attempts: 1, lockedBy: 'dead', lockedUntil: new Date(Date.now() - 1000) } })
    const attempts: number[] = []
    const stop = two.core.queue.handle('crash', ({ attempt }) => {
      attempts.push(attempt)
    })
    await until(() => attempts.length === 1)
    expect(attempts).toEqual([2])
    stop()
  })

  it('does not mark a job done or publish queue:done after its lease was taken over', async () => {
    const done: string[] = []
    one.core.events.on('queue:done', ({ job }) => {
      done.push(job.name)
    })
    const { id } = await one.core.enqueue('stolen', null)
    let ran = false
    // the poller of the instance claims the job; the handler lets another instance take the lease over while it runs
    const stop = one.core.queue.handle('stolen', async () => {
      await one.core.queue.collection.updateOne({ _id: new ObjectId(id) }, { $set: { lockedBy: 'other' } })
      ran = true
    })
    await until(() => ran)
    // the update after the handler matches nothing: give it the time to run (and to wrongly publish)
    await new Promise(resolve => setTimeout(resolve, 300))
    stop()
    expect(done).not.toContain('stolen')
    expect(await one.core.queue.collection.findOne({ _id: new ObjectId(id) })).toMatchObject({ state: 'running', lockedBy: 'other' })
  })

  it('releases a job without using an attempt when its handler is gone before it runs', async () => {
    // no handler is registered, so no poller claims it; the job is put in the state of a claimed one by hand
    const { id } = await one.core.enqueue('vanishing', null)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const queue = one.core.queue as any
    await queue.collection.updateOne({ _id: new ObjectId(id) }, { $set: { state: 'running', attempts: 1, lockedBy: queue.instance, lockedUntil: new Date(Date.now() + 60_000) } })
    const job = await queue.collection.findOne({ _id: new ObjectId(id) })
    await queue.run(job)
    const stored = await queue.collection.findOne({ _id: new ObjectId(id) })
    expect(stored).toMatchObject({ state: 'pending', attempts: 0 })
    expect(stored?.lockedBy).toBeUndefined()
  })

  it('claims as many jobs in one pass as there are free slots, never one twice across instances', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [a, b] = [one.core.queue, two.core.queue] as any[]
    // stopped keeps the pollers away from the jobs while the handlers are known
    a.stopped = b.stopped = true
    a.handlers.set('batch', () => undefined)
    b.handlers.set('batch', () => undefined)
    const ids = new Set<string>()
    for (let n = 0; n < 7; n++) {
      ids.add((await one.core.enqueue('batch', { n })).id)
    }
    const [first, second, third] = await Promise.all([a.claimMany(3), b.claimMany(3), a.claimMany(3)])
    const claimed = [...first, ...second, ...third].map((job: { _id: ObjectId }) => job._id.toHexString())
    // the calls race: how the 7 jobs split is open, that each job is claimed once and none is left is not
    expect(first.length + second.length + third.length).toBe(7)
    expect(Math.max(first.length, second.length, third.length)).toBeLessThanOrEqual(3)
    expect(new Set(claimed)).toEqual(ids)
    expect(claimed).toHaveLength(7)
    expect([...first, ...third].every((job: { attempts: number, lockedBy: string }) => job.attempts === 1 && job.lockedBy === a.instance)).toBe(true)
    expect(second.every((job: { lockedBy: string }) => job.lockedBy === b.instance)).toBe(true)
    a.handlers.delete('batch')
    b.handlers.delete('batch')
    a.stopped = b.stopped = false
  })

  it('two queues polling an idle queue claim nothing with a constant number of calls, and claim every job once when busy', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [a, b] = [one.core.queue, two.core.queue] as any[]
    a.stopped = b.stopped = true
    a.handlers.set('idle', () => undefined)
    b.handlers.set('idle', () => undefined)
    try {
      for (const queue of [a, b]) {
        const collection = queue.collection
        vi.spyOn(queue, 'collection', 'get').mockReturnValue(collection)
        const spy = vi.spyOn(collection, 'findOneAndUpdate')
        expect(await queue.claimMany(8)).toEqual([])
        // 1 probe per phase (pending, expired lease), not 8
        expect(spy).toHaveBeenCalledTimes(2)
        vi.restoreAllMocks()
      }
      const ids = new Set<string>()
      for (let n = 0; n < 9; n++) {
        ids.add((await one.core.enqueue('idle', { n })).id)
      }
      const results = await Promise.all([a.claimMany(4), b.claimMany(4), a.claimMany(4), b.claimMany(4)])
      const claimed = results.flat().map((job: { _id: ObjectId }) => job._id.toHexString())
      expect(claimed).toHaveLength(9)
      expect(new Set(claimed)).toEqual(ids)
    }
    finally {
      a.handlers.delete('idle')
      b.handlers.delete('idle')
      a.stopped = b.stopped = false
    }
  })

  it('claimMany keeps the jobs it claimed when one of the parallel claims rejects, and throws when none succeeded', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const queue = one.core.queue as any
    queue.stopped = true
    queue.handlers.set('partial', () => undefined)
    const ids = new Set<string>()
    for (let n = 0; n < 3; n++) {
      ids.add((await one.core.enqueue('partial', { n })).id)
    }
    const collection = queue.collection
    vi.spyOn(queue, 'collection', 'get').mockReturnValue(collection)
    const original = collection.findOneAndUpdate.bind(collection)
    let calls = 0
    const spy = vi.spyOn(collection, 'findOneAndUpdate').mockImplementation((...args: unknown[]) => ++calls === 2 ? Promise.reject(new Error('claim failed')) : original(...args))
    try {
      const jobs = await queue.claimMany(3)
      // no throw; the two that were claimed are returned, and the pass stops (no second phase)
      expect(jobs).toHaveLength(2)
      expect(calls).toBe(3)
      expect(jobs.every((job: { _id: ObjectId, state: string }) => ids.has(job._id.toHexString()) && job.state === 'running')).toBe(true)
      // the unclaimed job is claimed by the next call; all claims failing is an error
      spy.mockRejectedValue(new Error('claim failed'))
      await expect(queue.claimMany(2)).rejects.toThrow('claim failed')
    }
    finally {
      vi.restoreAllMocks()
      queue.handlers.delete('partial')
      queue.stopped = false
    }
    expect(await queue.claimMany(1)).toHaveLength(0)
    expect(await queue.collection.countDocuments({ name: 'partial', state: 'pending' })).toBe(1)
  })

  it('the poll runs the jobs that were claimed next to a rejected claim, and logs the error of a pass that claimed nothing', async () => {
    const three = await createMongocampTestServer({ config: { ...fast, QUEUE_CONCURRENCY: 3 } })
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const queue = three.core.queue as any
      const logged = vi.spyOn(queue.logger, 'error').mockImplementation(() => undefined)
      queue.stopped = true
      const ran: number[] = []
      queue.handlers.set('partial', ({ payload }: { payload: { n: number } }) => void ran.push(payload.n))
      for (let n = 0; n < 3; n++) {
        await three.core.enqueue('partial', { n })
      }
      const collection = queue.collection
      vi.spyOn(queue, 'collection', 'get').mockReturnValue(collection)
      const original = collection.findOneAndUpdate.bind(collection)
      let calls = 0
      let afterFirstPass = true
      const spy = vi.spyOn(collection, 'findOneAndUpdate').mockImplementation((...args: unknown[]) => (++calls === 2 || (afterFirstPass && calls > 3)) ? Promise.reject(new Error('claim failed')) : original(...args))
      queue.stopped = false
      queue.schedule(0)
      await until(() => ran.length === 2)
      // every claim after the first pass fails: the next poll reports it
      await until(() => logged.mock.calls.length > 0)
      expect(String(logged.mock.calls[0]![0])).toContain('could not claim')
      // recovered: the job that was not claimed runs too
      afterFirstPass = false
      spy.mockImplementation(original)
      await until(() => ran.length === 3)
      expect(ran.sort()).toEqual([0, 1, 2])
    }
    finally {
      vi.restoreAllMocks()
      await three.close()
    }
  })

  it('claims pending jobs by runAt before jobs whose lease ran out, and uses indexes without an in-memory sort', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const queue = one.core.queue as any
    queue.stopped = true
    queue.handlers.set('ordered', () => undefined)
    const late = await one.core.enqueue('ordered', 'late', { runAt: new Date(Date.now() - 1000) })
    const early = await one.core.enqueue('ordered', 'early', { runAt: new Date(Date.now() - 5000) })
    const crashed = await one.core.enqueue('ordered', 'crashed', { runAt: new Date(Date.now() - 9000) })
    await queue.collection.updateOne({ _id: new ObjectId(crashed.id) }, { $set: { state: 'running', attempts: 1, lockedBy: 'dead', lockedUntil: new Date(Date.now() - 1000) } })
    const jobs = await queue.claimMany(5)
    queue.handlers.delete('ordered')
    queue.stopped = false
    expect(jobs.map((job: { _id: ObjectId }) => job._id.toHexString())).toEqual([early.id, late.id, crashed.id])
    expect(jobs[2].attempts).toBe(2)
    const explained = await queue.collection.find({ state: 'pending', runAt: { $lte: new Date() }, name: { $in: ['ordered'] } }).sort({ runAt: 1 }).explain()
    expect(JSON.stringify(explained.queryPlanner.winningPlan)).not.toContain('"stage":"SORT"')
  })
})
