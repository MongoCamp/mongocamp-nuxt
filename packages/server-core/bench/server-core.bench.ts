import { benchmark } from '../../../bench/helpers'
import { Binary, Long, ObjectId } from 'mongodb'
import { describe } from 'vitest'
import { convertedJsonResponse, jsonResponse } from '../src/bson/json'
import { documentToJson } from '../src/bson/response'
import { Webhooks } from '../src/events/webhooks'
import { MemoryRateLimitStore } from '../src/http/rate-limit'

const options = { time: 400, warmupTime: 100 }

// seeded pseudo random numbers, so the documents are the same on every run
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
}

describe('rate-limit', () => {
  let now = 1_700_000_000_000
  const store = new MemoryRateLimitStore(() => now, 100_000)
  const next = random(1)
  const keys = Array.from({ length: 1000 }, (_, index) => `requests:ip:10.0.${index >> 8}.${index & 255}`)
  benchmark('rate-limit: MemoryRateLimitStore.hit, 1000 keys, 15m window', async () => {
    now += 7
    await store.hit(keys[Math.floor(next() * keys.length)]!, 900_000)
  }, options)
})

function orders(count: number): Record<string, unknown>[] {
  const next = random(42)
  return Array.from({ length: count }, (_, index) => ({
    _id: new ObjectId(index.toString(16).padStart(24, '0')),
    number: Long.fromNumber(index),
    customer: { _id: new ObjectId(Math.floor(next() * 1e6).toString(16).padStart(24, '0')), name: `customer ${index % 100}` },
    status: next() > 0.5 ? 'open' : 'closed',
    total: Math.round(next() * 1e5) / 100,
    createdAt: new Date(1_700_000_000_000 + index * 1000),
    tags: ['a', 'b', `t${index % 7}`],
    items: Array.from({ length: 3 }, (_, item) => ({ sku: `sku-${item}`, qty: Long.fromNumber(item + 1), price: next() * 100 })),
    blob: new Binary(Buffer.from('hello world')),
  }))
}

describe('page json', () => {
  for (const count of [100, 1000]) {
    const page = orders(count)
    benchmark(`json: documentToJson + convertedJsonResponse body, page of ${count}`, () => {
      JSON.stringify(page.map(document => documentToJson(document, 'relaxed')))
    }, options)
    benchmark(`json: documentToJson + convertedJsonResponse (Response), page of ${count}`, () => {
      convertedJsonResponse({ rows: page.map(document => documentToJson(document, 'relaxed')) })
    }, options)
  }
  const converted = orders(100).map(document => documentToJson(document, 'relaxed'))
  benchmark('json: jsonResponse (stringifyJson with replacer), converted page of 100', () => {
    jsonResponse({ rows: converted })
  }, options)
})

describe('webhooks', () => {
  const context = { queue: { handle: () => () => {} } }
  const webhooks = new Webhooks(context as never)
  webhooks.declare(Array.from({ length: 1000 }, (_, index) => ({ id: `hook-${index}`, url: `https://example.org/hook/${index}`, events: ['*' as const], secret: 's', active: true })))
  const find = (webhooks as unknown as { find: (id: string) => unknown }).find.bind(webhooks)
  let cursor = 0
  benchmark('webhooks: find(id), 1000 webhooks', () => {
    find(`hook-${cursor++ % 1000}`)
  }, options)
})
