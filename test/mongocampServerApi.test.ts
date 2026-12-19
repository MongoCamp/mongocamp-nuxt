import { describe, expect, it, vi } from 'vitest'
import type { Configuration } from '../src/runtime/api'
import { useMongocampServerApi } from '../src/runtime/server/composables/mongocampServerApi'

function configOf(apis: ReturnType<typeof useMongocampServerApi>): Configuration {
  return (apis.adminApi as unknown as { configuration: Configuration }).configuration
}

describe('useMongocampServerApi', () => {
  it('always sets basePath, even with no credentials', () => {
    const config = configOf(useMongocampServerApi('https://example.com'))
    expect(config.basePath).toBe('https://example.com')
    expect(config.apiKey).toBeUndefined()
    expect(config.accessToken).toBeUndefined()
  })

  // security review S1: a token that the caller passes is the identity it wants; the key of the module must not take it over silently
  it('prefers the bearer token that is passed over the apiKey of the module', async () => {
    const config = configOf(useMongocampServerApi('https://example.com', 'my-key', 'my-token'))
    expect(config.basePath).toBe('https://example.com')
    expect(await config.accessToken?.()).toBe('my-token')
    expect(config.apiKey).toBeUndefined()
  })

  it('uses the apiKey when no token is passed, or an empty one', async () => {
    for (const token of [undefined, '']) {
      const config = configOf(useMongocampServerApi('https://example.com', 'my-key', token))
      expect(await config.apiKey?.('')).toBe('my-key')
      expect(config.accessToken).toBeUndefined()
    }
  })

  it('does not warn about the two credentials any more', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    useMongocampServerApi('https://example.com', 'my-key', 'my-token')
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('falls back to a bearer token when no apiKey is given', async () => {
    const config = configOf(useMongocampServerApi('https://example.com', undefined, 'my-token'))
    expect(config.apiKey).toBeUndefined()
    expect(await config.accessToken?.()).toBe('my-token')
  })

  it('ignores an empty-string apiKey/token', () => {
    const config = configOf(useMongocampServerApi('https://example.com', '', ''))
    expect(config.basePath).toBe('https://example.com')
    expect(config.apiKey).toBeUndefined()
    expect(config.accessToken).toBeUndefined()
  })
})
