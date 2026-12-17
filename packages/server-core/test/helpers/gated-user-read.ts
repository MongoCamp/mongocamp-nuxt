import { Collection } from 'mongodb'
import { vi } from 'vitest'

/**
 * A gate for the mocked `findUser` of a `TokenCache` test, so that the first loads of many tokens of one user overlap deterministically.
 *
 * `TokenCache.load` awaits its own `findOne` on the token collection and only then joins (or starts) the shared user read. On a slow
 * machine the shared read of an instant mock settles before the other loads get there, so they would read the user again. The mocked
 * `findUser` therefore awaits `wait()`, and the gate opens only after `lookups` token lookups have FINISHED (counted on completion, not on
 * start) and one more macrotask turn has run, in which the continuations of the loads (they join the read) have run.
 *
 * A gate that does not open within `timeoutMs` makes `wait()` and `joined` reject with a clear message instead of hanging. Spies are
 * restored when the gate opens or fails.
 */
export function gatedUserRead(timeoutMs = 10_000) {
  let open!: () => void
  let fail!: (error: Error) => void
  const opened = new Promise<void>((resolve, reject) => {
    open = resolve
    fail = reject
  })
  let join!: () => void
  let failJoin!: (error: Error) => void
  /** Settles when all token lookups have finished and the loads have joined the shared read (the read is still blocked). */
  const joined = new Promise<void>((resolve, reject) => {
    join = resolve
    failJoin = reject
  })
  // a rejection is reported to whoever awaits it, never as an unhandled rejection
  opened.catch(() => undefined)
  joined.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  let spy: { mockRestore: () => void } | undefined
  const stop = () => {
    clearTimeout(timer)
    spy?.mockRestore()
    spy = undefined
  }
  return {
    /** Awaited by the mocked `findUser`. */
    wait: (): Promise<void> => opened,
    joined,
    /** Opens the gate by hand (for a test that acts between `joined` and the end of the read). */
    release(): void {
      stop()
      open()
    },
    /**
     * Counts the finished `findOne` calls on `collection` (calling through) from now on; call it BEFORE the loads start. When `lookups` have
     * finished and one more macrotask turn passed, `joined` resolves and, unless `autoRelease` is false, the gate opens.
     */
    arm(collection: Pick<Collection, 'dbName' | 'collectionName'>, lookups: number, options: { autoRelease?: boolean } = {}): void {
      let finished = 0
      const { dbName, collectionName } = collection
      const originalFindOne = Collection.prototype.findOne
      spy = vi.spyOn(Collection.prototype, 'findOne').mockImplementation(function (this: Collection, ...args: unknown[]) {
        const result = (originalFindOne as (...a: unknown[]) => Promise<unknown>).apply(this, args)
        if (this.dbName === dbName && this.collectionName === collectionName) {
          void result.finally(() => {
            finished += 1
            if (finished === lookups) {
              setImmediate(() => {
                join()
                if (options.autoRelease !== false) {
                  stop()
                  open()
                }
              })
            }
          }).catch(() => undefined)
        }
        return result
      } as never)
      timer = setTimeout(() => {
        const error = new Error(`only ${finished} of ${lookups} token lookups finished within ${timeoutMs} ms`)
        stop()
        fail(error)
        failJoin(error)
      }, timeoutMs)
      timer.unref()
    },
  }
}

export type UserReadGate = ReturnType<typeof gatedUserRead>
