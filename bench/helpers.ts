import { test } from 'vitest'

export interface BenchmarkOptions {
  time?: number
  warmupTime?: number
  iterations?: number
  warmupIterations?: number
}

/** One benchmark (vitest bench API: `bench` is a test fixture); the name is the key of `bench/baseline.json`. */
export function benchmark(name: string, fn: () => unknown, options: BenchmarkOptions = {}): void {
  test(name, async ({ bench }) => {
    await bench(name, fn).run({ time: 400, warmupTime: 100, ...options })
  })
}
