import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MongocampContext } from '../src/context'
import type { WebhookJobPayload } from '../src/events/webhooks'
import { Webhooks } from '../src/events/webhooks'

// the documents that the deliveries of one event share (includeDocuments): expiry, cap, failed reads, stop

// DocumentCacheMs and DocumentCacheMax of events/webhooks.ts
const CacheMs = 10_000
const CacheMax = 100

interface Inner {
  sharedDocumentsOf: (job: WebhookJobPayload) => Promise<unknown[]>
  documentsOf: (collection: string, ids: unknown[]) => Promise<unknown[]>
  documentCache: Map<string, unknown>
}

const job = (n: number, at = '2026-12-01T00:00:00.000Z'): WebhookJobPayload => ({ webhookId: 'w', event: 'document:create', collection: 'notes', documentIds: [`id-${n}`], at })

describe('webhooks document cache', () => {
  let inner: Inner
  let webhooks: Webhooks
  let reads: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    webhooks = new Webhooks({} as MongocampContext)
    inner = webhooks as unknown as Inner
    reads = vi.fn(async () => [{ n: 1 }])
    inner.documentsOf = reads as unknown as Inner['documentsOf']
  })
  afterEach(() => {
    webhooks.stop()
    vi.useRealTimers()
  })

  it('reads once for the deliveries of an event and again after DocumentCacheMs', async () => {
    await Promise.all([inner.sharedDocumentsOf(job(1)), inner.sharedDocumentsOf(job(1))])
    await inner.sharedDocumentsOf(job(1))
    expect(reads).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(CacheMs - 1)
    await inner.sharedDocumentsOf(job(1))
    expect(reads).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(inner.documentCache.size).toBe(0)
    await inner.sharedDocumentsOf(job(1))
    expect(reads).toHaveBeenCalledTimes(2)
  })

  it('keeps at most DocumentCacheMax entries and drops the oldest', async () => {
    for (let n = 0; n < CacheMax + 1; n++) {
      await inner.sharedDocumentsOf(job(n))
    }
    expect(inner.documentCache.size).toBe(CacheMax)
    expect(reads).toHaveBeenCalledTimes(CacheMax + 1)
    // the newest is still cached, the oldest is read again
    await inner.sharedDocumentsOf(job(CacheMax))
    expect(reads).toHaveBeenCalledTimes(CacheMax + 1)
    await inner.sharedDocumentsOf(job(0))
    expect(reads).toHaveBeenCalledTimes(CacheMax + 2)
    // the dropped entry's timer is gone: only the live entries have one
    expect(vi.getTimerCount()).toBe(inner.documentCache.size)
  })

  it('evicts an entry whose read rejected: a later delivery reads again', async () => {
    reads.mockRejectedValueOnce(new Error('read failed'))
    await expect(inner.sharedDocumentsOf(job(1))).rejects.toThrow('read failed')
    expect(inner.documentCache.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    await expect(inner.sharedDocumentsOf(job(1))).resolves.toEqual([{ n: 1 }])
    expect(reads).toHaveBeenCalledTimes(2)
  })

  it('stop clears the timers and the cache', async () => {
    await inner.sharedDocumentsOf(job(1))
    await inner.sharedDocumentsOf(job(2))
    expect(vi.getTimerCount()).toBe(2)
    webhooks.stop()
    expect(vi.getTimerCount()).toBe(0)
    expect(inner.documentCache.size).toBe(0)
  })
})
