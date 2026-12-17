import { defineConfig } from 'vitest/config'

// `pnpm bench`: CPU microbenchmarks (*.bench.ts), kept out of `pnpm test` (the test projects only include *.test.ts)
export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 60_000,
    benchmark: {
      include: ['bench/**/*.bench.ts', 'packages/server-core/bench/**/*.bench.ts'],
    },
  },
})
