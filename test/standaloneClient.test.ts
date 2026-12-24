import { describe, expect, it, vi } from 'vitest'
import { createMongocampClient } from '../packages/client/src/index'

// 4.0.5: @mongocamp/client without a server: login with a token function, the end and the errors of watch()

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
const authorizationOf = (init: RequestInit | undefined) => {
  const headers = init?.headers as Record<string, string> | undefined
  return headers?.Authorization ?? headers?.authorization
}
const loginAnswer = { authToken: 'tok-login', userProfile: { user: 'ann', isAdmin: false } }

/** A fetch answering login and lists, and an SSE body for watch that the test writes to. */
function fakeServer() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start: (c) => {
      controller = c
    },
    cancel: () => {
      cancelled = true
    },
  })
  const encoder = new TextEncoder()
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/auth/login')) {
      return json(loginAnswer)
    }
    if (url.includes('/documents/watch')) {
      init?.signal?.addEventListener('abort', () => {
        cancelled = true
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    return json([])
  })
  return {
    fetch,
    send: (text: string) => controller.enqueue(encoder.encode(text)),
    end: () => controller.close(),
    isClosed: () => cancelled,
  }
}

describe('createMongocampClient', () => {
  it('uses the token of login even when the token option is a function', async () => {
    const server = fakeServer()
    const client = createMongocampClient({ url: 'http://api.local', token: () => 'tok-option', fetch: server.fetch as typeof fetch })
    await client.collection('orders').find()
    expect(authorizationOf(server.fetch.mock.calls.at(-1)![1])).toBe('Bearer tok-option')
    await client.login('ann', 'secret')
    await client.collection('orders').find()
    expect(authorizationOf(server.fetch.mock.calls.at(-1)![1])).toBe('Bearer tok-login')
  })

  it('keeps a string token until login', async () => {
    const server = fakeServer()
    const client = createMongocampClient({ url: 'http://api.local', token: 'tok-string', fetch: server.fetch as typeof fetch })
    await client.collection('orders').find()
    expect(authorizationOf(server.fetch.mock.calls.at(-1)![1])).toBe('Bearer tok-string')
    await client.login('ann', 'secret')
    await client.collection('orders').find()
    expect(authorizationOf(server.fetch.mock.calls.at(-1)![1])).toBe('Bearer tok-login')
  })

  describe('watch', () => {
    it('calls onClose when the server ends the stream', async () => {
      const server = fakeServer()
      const client = createMongocampClient({ url: 'http://api.local', fetch: server.fetch as typeof fetch })
      const onEvent = vi.fn()
      const onClose = vi.fn()
      const onError = vi.fn()
      client.collection('orders').watch({ onEvent, onClose, onError })
      await vi.waitFor(() => expect(server.fetch).toHaveBeenCalledTimes(1))
      server.send('event: reset\ndata: {}\n\n')
      server.end()
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
      expect(onEvent).toHaveBeenCalledWith({ event: 'reset' })
      expect(onError).not.toHaveBeenCalled()
    })

    it('without onClose, onError gets the end of the stream; nothing after a stop', async () => {
      const ended = fakeServer()
      const client = createMongocampClient({ url: 'http://api.local', fetch: ended.fetch as typeof fetch })
      const onError = vi.fn()
      client.collection('orders').watch({ onEvent: vi.fn(), onError })
      await vi.waitFor(() => expect(ended.fetch).toHaveBeenCalledTimes(1))
      ended.end()
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
      expect((onError.mock.calls[0]![0] as Error).message).toBe('live updates: the server ended the stream')

      const stopped = fakeServer()
      const onClose = vi.fn()
      const stop = createMongocampClient({ url: 'http://api.local', fetch: stopped.fetch as typeof fetch }).collection('orders').watch({ onEvent: vi.fn(), onClose, onError })
      await vi.waitFor(() => expect(stopped.fetch).toHaveBeenCalledTimes(1))
      stop()
      stopped.end()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(onClose).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledTimes(1)
    })

    it('reports an event that is no JSON and stays connected', async () => {
      const server = fakeServer()
      const client = createMongocampClient({ url: 'http://api.local', fetch: server.fetch as typeof fetch })
      const onEvent = vi.fn()
      const onError = vi.fn()
      client.collection('orders').watch({ onEvent, onError })
      await vi.waitFor(() => expect(server.fetch).toHaveBeenCalledTimes(1))
      server.send('event: upsert\ndata: {not json\n\n')
      server.send('event: reset\ndata: {}\n\n')
      await vi.waitFor(() => expect(onEvent).toHaveBeenCalledWith({ event: 'reset' }))
      expect(onError).toHaveBeenCalledTimes(1)
      expect((onError.mock.calls[0]![0] as Error).message).toContain('no JSON')
      expect(server.isClosed()).toBe(false)
    })

    it('closes the connection when an event cannot be handled', async () => {
      const server = fakeServer()
      const client = createMongocampClient({ url: 'http://api.local', fetch: server.fetch as typeof fetch })
      const failure = new Error('handler failed')
      const onError = vi.fn()
      client.collection('orders').watch({ onEvent: () => {
        throw failure
      }, onError })
      await vi.waitFor(() => expect(server.fetch).toHaveBeenCalledTimes(1))
      server.send('event: reset\ndata: {}\n\n')
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(failure))
      expect(server.isClosed()).toBe(true)
    })
  })
})
