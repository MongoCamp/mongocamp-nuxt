import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TokenRefreshState } from '../src/runtime/utils/tokenRefresh'
import { scheduleRefresh } from '../src/runtime/utils/tokenRefresh'

// 3.0.0 (plan 12 phase 3): the refresh timer of useMongocampAuth, testable without import.meta.client

describe('scheduleRefresh', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function setup(overrides: { isClient?: boolean, enabled?: boolean, refresh?: () => Promise<void> } = {}) {
    const state: TokenRefreshState = {}
    const refresh = vi.fn(overrides.refresh ?? (async () => undefined))
    const onError = vi.fn()
    const timer = scheduleRefresh({ isClient: overrides.isClient ?? true, enabled: overrides.enabled ?? true, intervalMs: 5000, state, refresh, onError })
    return { state, refresh, onError, timer }
  }

  it('refreshes every interval, before the token expires', async () => {
    const { refresh, timer } = setup()
    timer.start()
    await vi.advanceTimersByTimeAsync(4999)
    expect(refresh).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10000)
    expect(refresh).toHaveBeenCalledTimes(3)
    timer.stop()
  })

  it('skips the tick of a hidden tab and refreshes when it is visible again', async () => {
    const listeners = new Map<string, () => void>()
    const doc = {
      hidden: true,
      addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
    }
    vi.stubGlobal('document', doc)
    try {
      const { refresh, timer } = setup()
      timer.start()
      await vi.advanceTimersByTimeAsync(15000)
      expect(refresh).not.toHaveBeenCalled()
      doc.hidden = false
      listeners.get('visibilitychange')?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(refresh).toHaveBeenCalledTimes(1)
      timer.stop()
      expect(listeners.size).toBe(0)
    }
    finally {
      vi.unstubAllGlobals()
    }
  })

  it('starts no timer on the server or when disabled', async () => {
    for (const options of [{ isClient: false }, { enabled: false }]) {
      const { state, refresh, timer } = setup(options)
      timer.start()
      expect(state.timer).toBeUndefined()
      await vi.advanceTimersByTimeAsync(5000)
      expect(refresh).not.toHaveBeenCalled()
    }
  })

  it('passes a failed refresh to onError (the composable logs out)', async () => {
    const failure = new Error('401')
    const { onError, timer } = setup({ refresh: async () => {
      throw failure
    } })
    timer.start()
    await vi.advanceTimersByTimeAsync(5000)
    expect(onError).toHaveBeenCalledWith(failure)
    timer.stop()
  })

  describe('a refresh that is still running', () => {
    /** A refresh that answers when the test says so. */
    function slowRefresh() {
      const pending: Array<() => void> = []
      const refresh = async () => new Promise<void>(resolve => pending.push(resolve))
      return { refresh, pending, finish: () => pending.splice(0).forEach(resolve => resolve()) }
    }

    it('does not start a second refresh on a visibilitychange while one is in flight', async () => {
      const listeners = new Map<string, () => void>()
      vi.stubGlobal('document', { hidden: false, addEventListener: (name: string, fn: () => void) => listeners.set(name, fn), removeEventListener: (name: string) => listeners.delete(name) })
      try {
        const slow = slowRefresh()
        const { refresh, timer } = setup({ refresh: slow.refresh })
        timer.start()
        await vi.advanceTimersByTimeAsync(5000)
        expect(refresh).toHaveBeenCalledTimes(1)
        listeners.get('visibilitychange')?.()
        await vi.advanceTimersByTimeAsync(0)
        expect(refresh).toHaveBeenCalledTimes(1)
        slow.finish()
        timer.stop()
      }
      finally {
        vi.unstubAllGlobals()
      }
    })

    it('does not start a second refresh on the next interval while one is in flight', async () => {
      const slow = slowRefresh()
      const { refresh, timer } = setup({ refresh: slow.refresh })
      timer.start()
      await vi.advanceTimersByTimeAsync(17500)
      expect(refresh).toHaveBeenCalledTimes(1)
      slow.finish()
      timer.stop()
    })

    it('refreshes again once the slow refresh is done', async () => {
      const slow = slowRefresh()
      const { refresh, timer } = setup({ refresh: slow.refresh })
      timer.start()
      await vi.advanceTimersByTimeAsync(5000)
      slow.finish()
      await vi.advanceTimersByTimeAsync(5000)
      expect(refresh).toHaveBeenCalledTimes(2)
      slow.finish()
      timer.stop()
    })
  })

  it('keeps one timer; a new login after logout starts a fresh one', async () => {
    const { state, refresh, timer } = setup()
    timer.start()
    const first = state.timer
    timer.start()
    expect(state.timer).toBe(first)
    await vi.advanceTimersByTimeAsync(3000)
    timer.stop()
    expect(state.timer).toBeUndefined()
    timer.start()
    expect(state.timer).not.toBe(first)
    await vi.advanceTimersByTimeAsync(3000)
    expect(refresh).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(refresh).toHaveBeenCalledTimes(1)
    timer.stop()
  })
})

// the interval is clamped by the module (module.ts: missing, NaN, 0 and below 5000 fall back to 30000), `scheduleRefresh` only rejects unusable values (below 1000, NaN) and allows a lower runtime override
describe('tokenRefreshInterval', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.doUnmock('@nuxt/kit')
    vi.doUnmock('@nuxt/devtools-kit')
  })

  /** Runs `setup` of the module with a stubbed Nuxt and answers the public runtime config it wrote. */
  async function configuredInterval(tokenRefreshInterval: number | undefined) {
    const warn = vi.fn()
    vi.doMock('@nuxt/devtools-kit', () => ({ addCustomTab: vi.fn() }))
    vi.doMock('@nuxt/kit', () => ({
      defineNuxtModule: (definition: unknown) => definition,
      useLogger: () => ({ warn, info: vi.fn(), debug: vi.fn() }),
      createResolver: () => ({ resolve: (...parts: string[]) => parts.join('/') }),
      addImports: vi.fn(),
      addImportsDir: vi.fn(),
      addPlugin: vi.fn(),
      addServerHandler: vi.fn(),
      addServerImports: vi.fn(),
      addServerPlugin: vi.fn(),
      addServerTemplate: vi.fn(),
      addTypeTemplate: vi.fn(),
      resolveFiles: vi.fn(async () => []),
      updateTemplates: vi.fn(),
    }))
    const nuxt = { options: { _nitroMajor: 3, _prepare: true, dev: false, rootDir: '/tmp/app', srcDir: '/tmp/app', runtimeConfig: { public: {} as Record<string, unknown> } }, hook: vi.fn(), hooks: { hook: vi.fn() } }
    const loaded = (await import('../src/module')) as unknown as { default: { setup: (options: Record<string, unknown>, nuxt: unknown) => unknown } }
    await loaded.default.setup({ url: 'http://api.local', paginationSize: 500, refreshToken: true, tokenRefreshInterval }, nuxt)
    const written = (nuxt.options.runtimeConfig.public.mongocamp as { tokenRefreshInterval: number }).tokenRefreshInterval
    return { written, warn }
  }

  it.each([0, -1, -5000, Number.NaN, undefined, 4999])('the module falls back to 30000 for %s', async (value) => {
    const { written, warn } = await configuredInterval(value)
    expect(written).toBe(30000)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it.each([5000, 30000, 120000])('the module keeps %s', async (value) => {
    const { written, warn } = await configuredInterval(value)
    expect(written).toBe(value)
    expect(warn).not.toHaveBeenCalled()
  })

  const startedDelay = (intervalMs: number) => {
    const spy = vi.spyOn(globalThis, 'setInterval')
    const timer = scheduleRefresh({ isClient: true, enabled: true, intervalMs, state: {}, refresh: vi.fn(async () => undefined), onError: vi.fn() })
    timer.start()
    const delay = spy.mock.calls[0]?.[1]
    timer.stop()
    spy.mockRestore()
    return delay
  }

  it.each([0, -1, Number.NaN, 999])('scheduleRefresh falls back to 30000 for %s', (intervalMs) => {
    expect(startedDelay(intervalMs)).toBe(30000)
  })

  it.each([1000, 2500])('scheduleRefresh keeps the runtime override of %s', (intervalMs) => {
    expect(startedDelay(intervalMs)).toBe(intervalMs)
  })

  it('with the clamped value a minute of fake time is two refreshes, not a hot loop', async () => {
    const { written } = await configuredInterval(0)
    const refresh = vi.fn(async () => undefined)
    const timer = scheduleRefresh({ isClient: true, enabled: true, intervalMs: written, state: {}, refresh, onError: vi.fn() })
    timer.start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refresh.mock.calls.length).toBe(2)
    timer.stop()
  })
})
