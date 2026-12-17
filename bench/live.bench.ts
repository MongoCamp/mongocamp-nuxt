import { benchmark } from './helpers'
import { ObjectId } from 'bson'
import { describe, vi } from 'vitest'

vi.mock('#app', () => ({ useRuntimeConfig: () => ({ public: { mongocamp: {} } }) }))

const { sameDocuments, applyPatchEvent } = await import('../src/runtime/composables/mongocampLive')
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

  const big = documents(10_000, true)
  const bigPositions = new Map(big.map((document, index) => [(document._id as ObjectId).toHexString(), index]))
  const inserted = { _id: new ObjectId('ffffffffffffffffffffffff'), customer: 'new', qty: 1 }
  const middleId = (big[5000]!._id as ObjectId).toHexString()
  const firstId = (big[0]!._id as ObjectId).toHexString()
  benchmark('live: applyPatchEvent insert, 10000 documents', () => {
    const positions = new Map(bigPositions)
    applyPatchEvent(big, positions, 'ffffffffffffffffffffffff', inserted)
  }, options)
  benchmark('live: applyPatchEvent update, 10000 documents', () => {
    const positions = new Map(bigPositions)
    applyPatchEvent(big, positions, middleId, { ...big[5000]!, qty: 99 })
  }, options)
  benchmark('live: applyPatchEvent remove (first document), 10000 documents', () => {
    const positions = new Map(bigPositions)
    applyPatchEvent(big, positions, firstId, undefined)
  }, options)
})
