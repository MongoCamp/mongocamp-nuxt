import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

// 4.0.5: the 401 middleware of useMongocampApi() clears only the token the failed request was sent with, and ends the server session

let nuxtApp: Record<string, unknown> = {}
const session = ref<{ token: string, profile: { user: string, isAdmin: boolean }, session?: string | undefined }>({ token: '', profile: { user: '', isAdmin: false } })
vi.mock('#app', () => ({ useNuxtApp: () => nuxtApp, useRequestFetch: () => ({}) }))
vi.mock('../src/runtime/composables/mongocampUrl', () => ({ useMongocampUrl: () => 'http://api.local' }))
vi.mock('../src/runtime/composables/mongocampStorage', () => ({ useMongocampStorage: () => session }))

const { useMongocampApi } = await import('../src/runtime/composables/mongocampApi')

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const authorization = (init: RequestInit | undefined) => (init?.headers as Record<string, string> | undefined)?.Authorization

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  nuxtApp = {}
  session.value = { token: 'tok-old', profile: { user: 'alice', isAdmin: false } }
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the 401 middleware of useMongocampApi', () => {
  it('clears the session on a 401 of a request with the current token', async () => {
    fetchMock.mockResolvedValue(json(401, { msg: 'expired' }))
    await expect(useMongocampApi().documentApi.listDocuments({ collectionName: 'orders' })).rejects.toMatchObject({ status: 401 })
    expect(session.value.token).toBe('')
    expect(session.value.profile.user).toBe('')
  })

  it('a late 401 of the token before a new login leaves the new session', async () => {
    let answer!: (response: Response) => void
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => {
      answer = resolve
    }))
    const request = useMongocampApi().documentApi.listDocuments({ collectionName: 'orders' })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(authorization(fetchMock.mock.calls[0]![1])).toBe('Bearer tok-old')
    session.value = { token: 'tok-new', profile: { user: 'bob', isAdmin: false } }
    answer(json(401, { msg: 'expired' }))
    await expect(request).rejects.toMatchObject({ status: 401 })
    expect(session.value.token).toBe('tok-new')
    expect(session.value.profile.user).toBe('bob')
  })

  it('ends the server session: the refresh cookie gives an access token of the session, logout revokes it', async () => {
    session.value.session = 's1'
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/auth/refresh-token')) {
        return json(200, { authToken: 'tok-cookie', userProfile: { user: 'alice', isAdmin: false }, sessionId: 's1' })
      }
      if (url.endsWith('/auth/logout')) {
        return json(200, { value: true })
      }
      return json(401, { msg: 'expired' })
    })
    await expect(useMongocampApi().documentApi.listDocuments({ collectionName: 'orders' })).rejects.toMatchObject({ status: 401 })
    expect(session.value.token).toBe('')
    expect(session.value.session).toBeUndefined()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    const [refreshCall, logoutCall] = fetchMock.mock.calls.slice(1)
    expect(refreshCall![0]).toBe('http://api.local/auth/refresh-token')
    expect(authorization(refreshCall![1])).toBeUndefined()
    expect(logoutCall![0]).toBe('http://api.local/auth/logout')
    expect(authorization(logoutCall![1])).toBe('Bearer tok-cookie')
  })

  it('leaves the cookie of another session (a new login in the meantime) alone', async () => {
    session.value.session = 's1'
    fetchMock.mockImplementation(async (url: string) => url.endsWith('/auth/refresh-token')
      ? json(200, { authToken: 'tok-other', userProfile: { user: 'bob', isAdmin: false }, sessionId: 's2' })
      : json(401, { msg: 'expired' }))
    await expect(useMongocampApi().documentApi.listDocuments({ collectionName: 'orders' })).rejects.toMatchObject({ status: 401 })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('http://api.local/auth/logout')
  })
})
