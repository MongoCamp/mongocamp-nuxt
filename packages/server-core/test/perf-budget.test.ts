import { describe, expect, it, vi } from 'vitest'
import type { MongocampContext } from '../src/context'
import type { WebhookJobPayload } from '../src/events/webhooks'
import { Webhooks } from '../src/events/webhooks'

// Call-count budgets without a database (see perf-budget.integration.test.ts for the ones on MongoDB). A budget is changed on purpose,
// see brain/codebase/performance.md, "Call-count budgets".

describe('call-count budgets', () => {
  it('the jobs of 5 webhooks for one event read the documents once', async () => {
    const webhooks = new Webhooks({} as MongocampContext)
    const reads = vi.fn(async () => [{ n: 1 }])
    const inner = webhooks as unknown as { sharedDocumentsOf: (job: WebhookJobPayload) => Promise<unknown[]>, documentsOf: unknown }
    inner.documentsOf = reads
    const job = (webhookId: string): WebhookJobPayload => ({ webhookId, event: 'document:create', collection: 'notes', documentIds: ['id-1'], at: '2026-12-01T00:00:00.000Z' })
    await Promise.all(['a', 'b', 'c', 'd', 'e'].map(id => inner.sharedDocumentsOf(job(id))))
    // the cache key is the event, not the webhook: 1 read however many webhooks
    expect(reads).toHaveBeenCalledTimes(1)
    webhooks.stop()
  })
})
