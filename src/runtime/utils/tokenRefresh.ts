/**
 * The token refresh timer of `useMongocampAuth()` as a pure function (3.0.0): the composable passes `import.meta.client`, which is a
 * compile-time constant and cannot be set in unit tests; the tests pass `isClient` and fake timers.
 */

export interface TokenRefreshState {
  timer?: ReturnType<typeof setInterval> | undefined
  /** Removes the `visibilitychange` listener of the timer. */
  stopVisibility?: (() => void) | undefined
}

export interface TokenRefreshOptions {
  /** Only a browser refreshes (no timer during SSR). */
  isClient: boolean
  /** `refreshToken` of the module options. */
  enabled: boolean
  /** `tokenRefreshInterval` of the module options in milliseconds. */
  intervalMs: number
  /** Answers the new token; a failure is passed to `onError`. */
  refresh: () => Promise<void>
  /** Called with the error of a failed refresh (the composable logs out on 401/403). */
  onError: (error: unknown) => Promise<void> | void
  /** Where the one timer of the app is kept. */
  state: TokenRefreshState
}

export interface TokenRefresh {
  /** Starts the timer when it runs in a browser, is enabled and does not run already. */
  start: () => void
  stop: () => void
  /** One refresh now (what the timer calls, it skips a hidden tab). */
  tick: () => Promise<void>
}

// same values as the clamp of the module (src/module.ts), which cannot be imported here
const MinIntervalMs = 5000
const DefaultIntervalMs = 30000

const isHidden = () => typeof document !== 'undefined' && document.hidden

export function scheduleRefresh(options: TokenRefreshOptions): TokenRefresh {
  // the refresh that runs now: a tick or a visibilitychange during it reuses it (refresh tokens rotate, a second call would reuse the old one)
  let inFlight: Promise<void> | undefined
  const refreshNow = async () => {
    if (inFlight) {
      return inFlight
    }
    inFlight = (async () => {
      try {
        await options.refresh()
      }
      catch (error) {
        await options.onError(error)
      }
    })().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }
  // a hidden tab does not refresh, it does when it becomes visible again
  const tick = async () => {
    if (!isHidden()) {
      await refreshNow()
    }
  }
  const stop = () => {
    options.state.stopVisibility?.()
    options.state.stopVisibility = undefined
    if (options.state.timer !== undefined) {
      clearInterval(options.state.timer)
      options.state.timer = undefined
    }
  }
  const start = () => {
    if (options.isClient && options.enabled && options.state.timer === undefined) {
      options.state.timer = setInterval(() => void tick(), Number.isFinite(options.intervalMs) && options.intervalMs >= MinIntervalMs ? options.intervalMs : DefaultIntervalMs)
      if (typeof document !== 'undefined') {
        const onVisible = () => void tick()
        document.addEventListener('visibilitychange', onVisible)
        options.state.stopVisibility = () => document.removeEventListener('visibilitychange', onVisible)
      }
    }
  }
  return { start, stop, tick }
}
