import { ObjectId } from 'bson'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { Ref } from 'vue'
import { computed, isReactive, watch } from 'vue'
import { ResponseError } from '../src/runtime/api'
import { createSseParser } from '../src/runtime/utils/sse'

// 2.3.0 (plan 04 phase 12): the live list, Server-Sent Events read with fetch, polling without a replica set

interface LiveOrder { _id?: ObjectId, customer: string, qty: number }
declare global {
  interface MongocampCollections { live_orders: LiveOrder, live_customers: { _id: ObjectId, name: string } }
  interface MongocampCollectionRefs { live_orders: { customer: 'live_customers' } }
}

const documentApi = { listDocuments: vi.fn() }
const nuxtApp = {}
vi.mock('#app', () => ({ useRuntimeConfig: () => ({ public: { mongocamp: { paginationSize: 25 } } }), useNuxtApp: () => nuxtApp }))
vi.mock('../src/runtime/composables/mongocampApi', () => ({ useMongocampApi: () => ({ documentApi }) }))
vi.mock('../src/runtime/composables/mongocampUrl', () => ({ useMongocampUrl: () => 'http://api.local' }))
vi.mock('../src/runtime/composables/mongocampStorage', async () => {
  const { ref } = await import('vue')
  const session = ref({ token: 'tok', profile: { user: 'u', isAdmin: false } })
  return { useMongocampStorage: () => session }
})

const { useMongocampLive } = await import('../src/runtime/composables/mongocampLive')

const a = new ObjectId()
const b = new ObjectId()
const wire = (id: ObjectId, customer: string, qty = 1) => ({ _id: { $oid: id.toHexString() }, customer, qty })

/** A fetch response with an SSE body that the test writes to. */
function sseResponse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start: (c) => {
      controller = c
    },
  })
  const encoder = new TextEncoder()
  return {
    response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    send: (event: string, data: unknown, id = 'token-1') => controller.enqueue(encoder.encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)),
    raw: (text: string) => controller.enqueue(encoder.encode(text)),
    end: () => controller.close(),
    fail: (reason: unknown) => controller.error(reason),
  }
}
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  documentApi.listDocuments.mockReset()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('sse parser', () => {
  it('parses events across chunks, skips comments, joins data lines', () => {
    const events: unknown[] = []
    const parse = createSseParser(event => events.push(event))
    parse(': open\n\nid: 1\nevent: up')
    parse('sert\ndata: {"a":\ndata: 1}\n\n')
    parse('event: reset\r\n\r\n')
    expect(events).toEqual([{ id: '1', event: 'upsert', data: '{"a":\n1}' }, { event: 'reset', data: '' }])
  })

  it('gives the same events however a CRLF stream is cut into chunks (2.5.0)', () => {
    const stream = 'id: 1\r\nevent: upsert\r\ndata: {"a":1}\r\n\r\n: ping\r\n\r\nid: 2\r\nevent: remove\r\ndata: {"b":2}\r\n\r\n'
    const all: unknown[] = []
    createSseParser(event => all.push(event))(stream)
    expect(all).toHaveLength(2)
    for (let cut = 1; cut < stream.length; cut++) {
      for (let second = cut + 1; second < stream.length; second += 7) {
        const events: unknown[] = []
        const parse = createSseParser(event => events.push(event))
        parse(stream.slice(0, cut))
        parse(stream.slice(cut, second))
        parse(stream.slice(second))
        expect(events, `cut at ${cut} and ${second}`).toEqual(all)
      }
    }
  })
})

describe('useMongocampLive', () => {
  it('loads the list and patches it with upsert and remove, sending the token and the filter', async () => {
    documentApi.listDocuments.mockResolvedValue([wire(a, 'Ada')])
    const stream = sseResponse()
    fetchMock.mockResolvedValue(stream.response)
    const live = useMongocampLive('live_orders', { filter: 'qty:[1 TO *]', immediate: false })
    await live.start()
    await tick()
    expect(fetchMock).toHaveBeenCalledWith('http://api.local/mongodb/collections/live_orders/documents/watch?filter=qty%3A%5B1+TO+*%5D', expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer tok' }) }))
    expect(live.status.value).toBe('live')
    expect(live.documents.value.map(document => document.customer)).toEqual(['Ada'])
    stream.send('upsert', { id: { $oid: b.toHexString() }, document: wire(b, 'Bob') })
    stream.send('upsert', { id: { $oid: a.toHexString() }, document: wire(a, 'Ada', 5) })
    await tick(5)
    expect(live.documents.value.map(document => [document.customer, document.qty])).toEqual([['Ada', 5], ['Bob', 1]])
    expect(live.documents.value[1]!._id).toBeInstanceOf(ObjectId)
    stream.send('remove', { id: { $oid: a.toHexString() } })
    await tick(5)
    expect(live.documents.value.map(document => document.customer)).toEqual(['Bob'])
    live.stop()
    expect(live.status.value).toBe('stopped')
  })

  it('loads the page again on a change in refetch mode (sort), and on reset', async () => {
    documentApi.listDocuments.mockResolvedValue([])
    const stream = sseResponse()
    fetchMock.mockResolvedValue(stream.response)
    const live = useMongocampLive('live_orders', { sort: ['-qty'], immediate: false })
    await live.start()
    await tick()
    expect(documentApi.listDocuments).toHaveBeenCalledTimes(1)
    stream.send('upsert', { id: 1, document: { _id: 1 } })
    stream.send('upsert', { id: 2, document: { _id: 2 } })
    await tick(300)
    // two changes, one load (debounced)
    expect(documentApi.listDocuments).toHaveBeenCalledTimes(2)
    stream.send('reset', {})
    await tick(5)
    expect(documentApi.listDocuments).toHaveBeenCalledTimes(3)
    live.stop()
  })

  it('reconnects after a lost connection and resumes after the last event', async () => {
    documentApi.listDocuments.mockResolvedValue([])
    const first = sseResponse()
    const second = sseResponse()
    fetchMock.mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response)
    const live = useMongocampLive('live_orders', { immediate: false })
    await live.start()
    await tick()
    first.send('upsert', { id: 7, document: { _id: 7 } }, 'resume-here')
    await tick(5)
    first.end()
    await tick(1100)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]![1].headers['last-event-id']).toBe('resume-here')
    live.stop()
  })

  it('doubles the reconnect delay up to 30 s and starts again at 1 s after a connection that worked', async () => {
    vi.useFakeTimers()
    documentApi.listDocuments.mockResolvedValue([])
    const worked = sseResponse()
    fetchMock.mockRejectedValue(new Error('down'))
    const live = useMongocampLive('live_orders', { immediate: false })
    await live.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    let calls = 1
    // each failure waits twice as long as the one before, the cap is 30 s and stays
    for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(fetchMock).toHaveBeenCalledTimes(calls)
      await vi.advanceTimersByTimeAsync(1)
      calls++
      expect(fetchMock).toHaveBeenCalledTimes(calls)
    }
    // the next connection works, then it is lost: the delay is back at 1 s
    fetchMock.mockResolvedValueOnce(worked.response)
    await vi.advanceTimersByTimeAsync(30_000)
    calls++
    expect(fetchMock).toHaveBeenCalledTimes(calls)
    expect(live.status.value).toBe('live')
    fetchMock.mockRejectedValue(new Error('down'))
    worked.end()
    await vi.advanceTimersByTimeAsync(999)
    expect(fetchMock).toHaveBeenCalledTimes(calls)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(calls + 1)
    // and doubles again from there
    await vi.advanceTimersByTimeAsync(1999)
    expect(fetchMock).toHaveBeenCalledTimes(calls + 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(calls + 2)
    live.stop()
  })

  it('does not grow a patched list beyond its rows: a new document on a full list loads the page (2.5.0)', async () => {
    documentApi.listDocuments.mockResolvedValue([wire(a, 'Ada')])
    const stream = sseResponse()
    fetchMock.mockResolvedValue(stream.response)
    const live = useMongocampLive('live_orders', { rowsPerPage: 1, immediate: false })
    await live.start()
    await tick()
    stream.send('upsert', { id: { $oid: b.toHexString() }, document: wire(b, 'Bob') })
    await tick(300)
    expect(live.documents.value).toHaveLength(1)
    expect(documentApi.listDocuments).toHaveBeenCalledTimes(2)
    // a change of a document in the list is still patched
    stream.send('upsert', { id: { $oid: a.toHexString() }, document: wire(a, 'Ada', 9) })
    await tick(5)
    expect(live.documents.value[0]!.qty).toBe(9)
    live.stop()
  })

  it('reports an event that is no JSON and stays connected (2.5.0)', async () => {
    documentApi.listDocuments.mockResolvedValue([])
    const stream = sseResponse()
    fetchMock.mockResolvedValue(stream.response)
    const live = useMongocampLive('live_orders', { immediate: false })
    await live.start()
    await tick()
    stream.raw('id: t2\nevent: upsert\ndata: {not json\n\n')
    await tick(5)
    expect(live.error.value?.message).toContain('no JSON')
    expect(live.status.value).toBe('live')
    // the next event is applied on the same stream
    stream.send('upsert', { id: { $oid: b.toHexString() }, document: wire(b, 'Bob') })
    await tick(5)
    expect(live.documents.value.map(document => document.customer)).toEqual(['Bob'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    live.stop()
  })

  it('opens no stream when the first load is not allowed (401 / 403, 2.5.0)', async () => {
    documentApi.listDocuments.mockRejectedValue(new ResponseError(new Response('{"msg":"user not authorized","code":4011}', { status: 401 }), 'failed'))
    const live = useMongocampLive('live_orders', { immediate: false })
    await live.start()
    await tick()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(live.status.value).toBe('error')
    expect(live.error.value).toMatchObject({ status: 401 })
  })

  it('polls without a replica set (501), and stops on 401', async () => {
    let loads = 0
    documentApi.listDocuments.mockImplementation(async () => [wire(a, 'Ada', ++loads)])
    fetchMock.mockResolvedValue(new Response('', { status: 501 }))
    const polled = useMongocampLive('live_orders', { pollInterval: 50, immediate: false })
    await polled.start()
    await tick(130)
    expect(polled.status.value).toBe('polling')
    expect(documentApi.listDocuments.mock.calls.length).toBeGreaterThanOrEqual(3)
    polled.stop()

    fetchMock.mockResolvedValue(new Response('', { status: 401, headers: { 'x-error-message': 'user not authorized' } }))
    const refused = useMongocampLive('live_orders', { immediate: false })
    await refused.start()
    await tick(5)
    expect(refused.status.value).toBe('error')
    expect(refused.error.value?.message).toBe('user not authorized')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    refused.stop()
  })

  it('can be started again after a 401 / 403 of the stream (a new login, 4.0.5)', async () => {
    documentApi.listDocuments.mockResolvedValue([])
    fetchMock.mockResolvedValueOnce(new Response('', { status: 401, headers: { 'x-error-message': 'user not authorized' } }))
    const live = useMongocampLive('live_orders', { immediate: false })
    await live.start()
    await tick(5)
    expect(live.status.value).toBe('error')
    const stream = sseResponse()
    fetchMock.mockResolvedValueOnce(stream.response)
    await live.start()
    await tick(5)
    expect(documentApi.listDocuments).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(live.status.value).toBe('live')
    live.stop()
  })

  it('stop() and at once start() leave one stream: no second one, no event applied twice, stop closes it (4.0.5)', async () => {
    documentApi.listDocuments.mockResolvedValue([])
    // a fetch like the real one: an abort rejects the read of its body
    const open = new Set<ReturnType<typeof sseResponse>>()
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const stream = sseResponse()
      open.add(stream)
      init.signal!.addEventListener('abort', () => {
        open.delete(stream)
        stream.fail(new DOMException('aborted', 'AbortError'))
      })
      return stream.response
    })
    const live = useMongocampLive('live_orders', { immediate: false })
    await live.start()
    await tick()
    expect(open.size).toBe(1)
    live.stop()
    void live.start()
    // past the first reconnect delay (1 s): the aborted connection must not come back
    await tick(1100)
    expect(open.size).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const loads = documentApi.listDocuments.mock.calls.length
    for (const stream of open) {
      stream.send('reset', {})
    }
    await tick(5)
    expect(documentApi.listDocuments).toHaveBeenCalledTimes(loads + 1)
    // the end of the component (onScopeDispose) is stop(): the one stream is closed
    live.stop()
    expect(open.size).toBe(0)
    await tick(1100)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('expands the references of the load and of each upsert (2.4.0)', async () => {
    documentApi.listDocuments.mockResolvedValue([])
    const stream = sseResponse()
    fetchMock.mockResolvedValue(stream.response)
    const live = useMongocampLive('live_orders', { expand: ['customer'], immediate: false })
    await live.start()
    await tick()
    expect(documentApi.listDocuments).toHaveBeenCalledWith(expect.objectContaining({ expand: ['customer'] }))
    expect(fetchMock.mock.calls[0]![0]).toBe('http://api.local/mongodb/collections/live_orders/documents/watch?expand=customer')
    stream.send('upsert', { id: { $oid: a.toHexString() }, document: { _id: { $oid: a.toHexString() }, qty: 1, customer: { _id: { $oid: b.toHexString() }, name: 'Ada' } } })
    await tick(5)
    expect(live.documents.value[0]!.customer).toMatchObject({ name: 'Ada' })
    expect(live.documents.value[0]!.customer!._id).toBeInstanceOf(ObjectId)
    live.stop()
    expectTypeOf(live.documents).toEqualTypeOf<Ref<Array<{ _id?: ObjectId, qty: number, customer: { _id: ObjectId, name: string } | null }>>>()
  })

  it('types the documents of a declared collection', () => {
    const live = useMongocampLive('live_orders', { immediate: false })
    expectTypeOf(live.documents).toEqualTypeOf<Ref<LiveOrder[]>>()
    expectTypeOf(useMongocampLive<{ text: string }>('notes', { immediate: false }).documents).toEqualTypeOf<Ref<Array<{ text: string }>>>()
  })

  describe('polling (no replica set)', () => {
    let hiddenState = false
    const setHidden = (value: boolean) => {
      hiddenState = value
      document.dispatchEvent(new Event('visibilitychange'))
    }
    beforeEach(() => {
      hiddenState = false
      vi.stubGlobal('document', Object.defineProperty(new EventTarget(), 'hidden', { get: () => hiddenState }))
      fetchMock.mockResolvedValue(new Response('', { status: 501 }))
    })

    it('pauses while the tab is hidden, loads once when it is visible again and removes the listener on stop', async () => {
      documentApi.listDocuments.mockResolvedValue([wire(a, 'Ada')])
      const live = useMongocampLive('live_orders', { pollInterval: 20, immediate: false })
      await live.start()
      await tick(10)
      const removed = vi.spyOn(document, 'removeEventListener')
      setHidden(true)
      const calls = documentApi.listDocuments.mock.calls.length
      await tick(150)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(calls)
      setHidden(false)
      await tick(5)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(calls + 1)
      live.stop()
      expect(removed).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
      const stopped = documentApi.listDocuments.mock.calls.length
      setHidden(true)
      setHidden(false)
      await tick(60)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(stopped)
    })

    it('does not reassign an unchanged result, but does when a document changes without its id', async () => {
      documentApi.listDocuments.mockResolvedValue([wire(a, 'Ada')])
      const live = useMongocampLive('live_orders', { pollInterval: 10, immediate: false })
      await live.start()
      const first = live.documents.value
      await tick(60)
      expect(documentApi.listDocuments.mock.calls.length).toBeGreaterThan(2)
      expect(live.documents.value).toBe(first)
      documentApi.listDocuments.mockResolvedValue([wire(a, 'Ada', 7)])
      await live.reload()
      expect(live.documents.value).not.toBe(first)
      expect(live.documents.value[0]!.qty).toBe(7)
      // a version marker that is the same keeps the list, a new one replaces it
      documentApi.listDocuments.mockResolvedValue([{ ...wire(a, 'Ada', 7), updatedAt: { $date: '2026-01-01T00:00:00Z' } }])
      await live.reload()
      const marked = live.documents.value
      documentApi.listDocuments.mockResolvedValue([{ ...wire(a, 'Ada', 7), updatedAt: { $date: '2026-01-01T00:00:00Z' } }])
      await live.reload()
      expect(live.documents.value).toBe(marked)
      documentApi.listDocuments.mockResolvedValue([{ ...wire(a, 'Ada', 7), updatedAt: { $date: '2026-02-01T00:00:00Z' } }])
      await live.reload()
      expect(live.documents.value).not.toBe(marked)
      live.stop()
    })

    it('backs off after unchanged or failed polls and starts again after a change', async () => {
      documentApi.listDocuments.mockResolvedValue([])
      const live = useMongocampLive('live_orders', { pollInterval: 20, immediate: false })
      await live.start()
      await tick(300)
      // without backoff 300 ms / 20 ms would be about 15 loads; with it 20, 40, 80, 160 gives 1 + 3
      expect(documentApi.listDocuments.mock.calls.length).toBeLessThanOrEqual(5)
      live.stop()

      documentApi.listDocuments.mockReset()
      documentApi.listDocuments.mockRejectedValue(new Error('down'))
      const failing = useMongocampLive('live_orders', { pollInterval: 20, immediate: false })
      await failing.start()
      await tick(300)
      expect(documentApi.listDocuments.mock.calls.length).toBeLessThanOrEqual(5)
      failing.stop()
    })

    it('a change resets the backed-off delay to the pollInterval, an unchanged poll doubles it again', async () => {
      vi.useFakeTimers()
      documentApi.listDocuments.mockResolvedValue([])
      const live = useMongocampLive('live_orders', { pollInterval: 1000, immediate: false })
      await live.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(live.status.value).toBe('polling')
      // t=1000 and t=3000 are unchanged: the delay grows 1000 -> 2000 -> 4000, the next poll is at t=7000
      await vi.advanceTimersByTimeAsync(3000)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(3999)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(3)
      documentApi.listDocuments.mockResolvedValue([wire(a, 'Ada')])
      await vi.advanceTimersByTimeAsync(1)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(4)
      expect(live.documents.value).toHaveLength(1)
      // the change: the next poll is one interval later, not four
      await vi.advanceTimersByTimeAsync(999)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(1)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(5)
      // unchanged again: back to doubling from the interval (2000), not from the earlier 4000
      await vi.advanceTimersByTimeAsync(1999)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(5)
      await vi.advanceTimersByTimeAsync(1)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(6)
      live.stop()
    })

    it('a tab that is visible again resets the backed-off delay to the pollInterval', async () => {
      vi.useFakeTimers()
      documentApi.listDocuments.mockResolvedValue([])
      const live = useMongocampLive('live_orders', { pollInterval: 1000, immediate: false })
      await live.start()
      await vi.advanceTimersByTimeAsync(3000)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(3)
      setHidden(true)
      setHidden(false)
      // the load of the visible tab at once, then the interval (1000), not the backed-off 4000
      await vi.advanceTimersByTimeAsync(0)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(999)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(1)
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(5)
      live.stop()
    })

    it('a stale response of a slow visibility load does not overwrite a newer poll result', async () => {
      vi.useFakeTimers()
      let release!: (documents: unknown[]) => void
      documentApi.listDocuments
        .mockResolvedValueOnce([])
        .mockImplementationOnce(async () => new Promise((resolve) => {
          release = resolve
        }))
        .mockResolvedValue([wire(a, 'Ada', 2)])
      const live = useMongocampLive('live_orders', { pollInterval: 1000, immediate: false })
      await live.start()
      await vi.advanceTimersByTimeAsync(500)
      // a visibilitychange of an already visible tab: a slow load starts while the poll timer is still waiting
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(500)
      // the timer poll started later and has the newer data
      expect(documentApi.listDocuments).toHaveBeenCalledTimes(3)
      expect(live.documents.value[0]!.qty).toBe(2)
      release([wire(a, 'Ada', 1)])
      await vi.advanceTimersByTimeAsync(0)
      expect(live.documents.value[0]!.qty).toBe(2)
      live.stop()
    })
  })

  it('keeps the documents shallow and replaces the list on a patch, so consumers react', async () => {
    documentApi.listDocuments.mockResolvedValue([wire(a, 'Ada'), wire(b, 'Bob')])
    const stream = sseResponse()
    fetchMock.mockResolvedValue(stream.response)
    const live = useMongocampLive('live_orders', { immediate: false })
    await live.start()
    await tick()
    const names = computed(() => live.documents.value.map(document => document.customer))
    const seen: unknown[] = []
    watch(live.documents, list => seen.push(list.length))
    expect(isReactive(live.documents.value)).toBe(false)
    expect(isReactive(live.documents.value[0])).toBe(false)
    const before = live.documents.value
    stream.send('upsert', { id: { $oid: b.toHexString() }, document: wire(b, 'Bobby') })
    await tick(5)
    expect(live.documents.value).not.toBe(before)
    expect(live.documents.value[0]).toBe(before[0])
    expect(names.value).toEqual(['Ada', 'Bobby'])
    stream.send('remove', { id: { $oid: a.toHexString() } })
    stream.send('upsert', { id: { $oid: b.toHexString() }, document: wire(b, 'Bo', 3) })
    await tick(10)
    expect(names.value).toEqual(['Bo'])
    expect(seen).toEqual([2, 1, 1])
    live.stop()
  })
})
