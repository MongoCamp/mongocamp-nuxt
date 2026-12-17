import { benchmark } from './helpers'
import { ObjectId } from 'bson'
import { describe, vi } from 'vitest'

vi.mock('#app', () => ({ useRuntimeConfig: () => ({ public: { mongocamp: {} } }) }))

const { sameDocuments } = await import('../src/runtime/composables/mongocampLive')
const options = { time: 400, warmupTime: 100 }

function documents(count: number, withUpdatedAt: boolean, tag = 'a'): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({
    _id: new ObjectId(index.toString(16).padStart(24, '0')),
    customer: `customer ${index % 100}`,
    qty: index % 17,
    tags: ['x', 'y', tag],
    nested: { a: index, b: { c: tag } },
    created: new Date(1_700_000_000_000 + index),
    ...(withUpdatedAt ? { updatedAt: new Date(1_700_000_000_000 + index) } : {}),
  }))
}

describe('live', () => {
  const withMarkerA = documents(1000, true)
  const withMarkerB = documents(1000, true)
  const plainA = documents(1000, false)
  const plainB = documents(1000, false)
  const plainChanged = documents(1000, false, 'b')
  benchmark('live: sameDocuments, 1000 documents with updatedAt (equal)', () => {
    sameDocuments(withMarkerA, withMarkerB)
  }, options)
  benchmark('live: sameDocuments, 1000 documents without updatedAt (equal, structural)', () => {
    sameDocuments(plainA, plainB)
  }, options)
  benchmark('live: sameDocuments, 1000 documents without updatedAt (last one differs)', () => {
    sameDocuments(plainA, [...plainB.slice(0, 999), plainChanged[999]!])
  }, options)
})
