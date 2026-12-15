import { describe, expect, it } from 'vitest'
import { MemoryRateLimitStore } from '../src'

// security review: a flood of new keys must not push out the counter of a victim near its limit

describe('MemoryRateLimitStore eviction', () => {
  it('keeps a counter with hits when a flood of new keys passes the key limit', async () => {
    const store = new MemoryRateLimitStore(() => 1_000_000, 100)
    for (let i = 0; i < 4; i++) {
      await store.hit('victim', 60_000)
    }
    for (let i = 0; i < 1000; i++) {
      await store.hit(`flood-${i}`, 60_000)
    }
    expect((await store.peek('victim', 60_000)).count).toBe(4)
  })

  it('drops expired windows first, whatever their hits', async () => {
    let now = 1_000_000
    const store = new MemoryRateLimitStore(() => now, 10)
    for (let i = 0; i < 8; i++) {
      for (let hit = 0; hit < 5; hit++) {
        await store.hit(`old-${i}`, 1000)
      }
    }
    now += 10_000
    await store.hit('fresh-1', 1000)
    await store.hit('fresh-2', 1000)
    await store.hit('fresh-3', 1000)
    expect((await store.peek('fresh-1', 1000)).count).toBe(1)
    expect((await store.peek('fresh-3', 1000)).count).toBe(1)
  })

  it('stays within the limit of keys', async () => {
    const store = new MemoryRateLimitStore(() => 1_000_000, 50)
    for (let i = 0; i < 500; i++) {
      await store.hit(`key-${i}`, 60_000)
    }
    let kept = 0
    for (let i = 0; i < 500; i++) {
      if ((await store.peek(`key-${i}`, 60_000)).count > 0) {
        kept++
      }
    }
    expect(kept).toBeLessThanOrEqual(50)
  })
})
