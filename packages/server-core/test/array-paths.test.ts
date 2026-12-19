import { Double, Int32, Long, ObjectId } from 'mongodb'
import { describe, expect, it } from 'vitest'
import { canonicalPath, crossesArray, existsThrough, reconcileThroughArrays, sameValue, stripThroughArrays, stripUpdate } from '../src/collections/protect'
import { overlaps } from '../src/documents/field-access'

// security review (field rules): a rule on `lines.cost` holds for every element of the array `lines`, and the paths that name one element
// (`lines.0.cost`, `lines.$[].cost`, `lines.$[x].cost`, `lines.$.cost`) are the same field

describe('canonicalPath', () => {
  it('leaves out the segments that name a position in an array', () => {
    expect(canonicalPath('lines.0.cost')).toBe('lines.cost')
    expect(canonicalPath('lines.12.cost')).toBe('lines.cost')
    expect(canonicalPath('lines.$[].cost')).toBe('lines.cost')
    expect(canonicalPath('lines.$[elem].cost')).toBe('lines.cost')
    expect(canonicalPath('lines.$.cost')).toBe('lines.cost')
    expect(canonicalPath('a.0.b.1.c')).toBe('a.b.c')
    expect(canonicalPath('lines.0')).toBe('lines')
  })

  it('leaves every other path, and always the first segment (a field can be called 0)', () => {
    expect(canonicalPath('lines.cost')).toBe('lines.cost')
    expect(canonicalPath('lines')).toBe('lines')
    expect(canonicalPath('0')).toBe('0')
    expect(canonicalPath('a.b0.c')).toBe('a.b0.c')
    expect(canonicalPath('a.0x.c')).toBe('a.0x.c')
  })
})

describe('overlaps of an element path', () => {
  it('is true for the rule, below it and above it, however the element is named', () => {
    for (const path of ['lines.cost', 'lines.0.cost', 'lines.$[].cost', 'lines.$[x].cost', 'lines.3.cost.net', 'lines', 'lines.0']) {
      expect(overlaps(path, 'lines.cost'), path).toBe(true)
    }
  })

  it('is false for another field', () => {
    for (const path of ['lines.name', 'lines.0.name', 'other.0.cost', 'text']) {
      expect(overlaps(path, 'lines.cost'), path).toBe(false)
    }
  })
})

describe('stripThroughArrays', () => {
  const document = { _id: 1, text: 't', lines: [{ name: 'a', cost: 5 }, { name: 'b', cost: 7 }, 'loose'], deep: { rows: [{ cells: [{ v: 1, w: 2 }, { v: 3 }] }] } }

  it('removes the field of every element, at any depth, and keeps the rest', () => {
    expect(stripThroughArrays(document, ['lines.cost', 'deep.rows.cells.v'])).toEqual({
      _id: 1,
      text: 't',
      lines: [{ name: 'a' }, { name: 'b' }, 'loose'],
      deep: { rows: [{ cells: [{ w: 2 }, {}] }] },
    })
  })

  it('works like the plain strip for a path without an array, and for a missing one', () => {
    expect(stripThroughArrays({ a: { b: 1, c: 2 } }, ['a.b', 'x.y', 'a.c.d'])).toEqual({ a: { c: 2 } })
  })

  it('does not change the document it was given, nor the objects in its arrays', () => {
    const original = structuredClone(document)
    const stripped = stripThroughArrays(document, ['lines.cost'])
    expect(document).toEqual(original)
    expect((stripped.lines as unknown[])[0]).not.toBe(document.lines[0])
  })
})

describe('existsThrough and crossesArray', () => {
  it('tell whether any element holds a value at the path', () => {
    expect(existsThrough({ lines: [{ name: 'a' }, { cost: 1 }] }, 'lines.cost')).toBe(true)
    expect(existsThrough({ lines: [{ name: 'a' }] }, 'lines.cost')).toBe(false)
    expect(existsThrough({ lines: [] }, 'lines.cost')).toBe(false)
    expect(existsThrough({ a: { b: null } }, 'a.b')).toBe(true)
    expect(existsThrough({}, 'a.b')).toBe(false)
  })

  it('tell whether the path goes through an array', () => {
    expect(crossesArray({ lines: [{ cost: 1 }] }, 'lines.cost')).toBe(true)
    expect(crossesArray({ lines: [{ cost: 1 }] }, 'lines')).toBe(false)
    expect(crossesArray({ a: { b: 1 } }, 'a.b')).toBe(false)
    expect(crossesArray({ a: [] }, 'a.b')).toBe(true)
  })
})

describe('reconcileThroughArrays', () => {
  const stored = { lines: [{ cost: 5 }, { cost: 7 }] }

  it('puts the stored value back into the elements that lack it, by position, and reports no change', () => {
    const next = { lines: [{ name: 'a' }, { name: 'b' }] }
    expect(reconcileThroughArrays(next, stored, 'lines.cost')).toEqual({ changed: false })
    expect(next).toEqual({ lines: [{ name: 'a', cost: 5 }, { name: 'b', cost: 7 }] })
  })

  it('reports a different value, a value in a new element, and a removed element that held one', () => {
    expect(reconcileThroughArrays({ lines: [{ cost: 6 }, { cost: 7 }] }, stored, 'lines.cost').changed).toBe(true)
    expect(reconcileThroughArrays({ lines: [{ cost: 5 }, { cost: 7 }, { cost: 1 }] }, stored, 'lines.cost').changed).toBe(true)
    expect(reconcileThroughArrays({ lines: [{ cost: 5 }] }, stored, 'lines.cost').changed).toBe(true)
    expect(reconcileThroughArrays({}, stored, 'lines.cost').changed).toBe(true)
  })

  it('reports nothing for the same values, and for a new element without one', () => {
    expect(reconcileThroughArrays({ lines: [{ cost: 5 }, { cost: 7 }] }, stored, 'lines.cost').changed).toBe(false)
    const next = { lines: [{ cost: 5 }, { cost: 7 }, { name: 'new' }] }
    expect(reconcileThroughArrays(next, stored, 'lines.cost').changed).toBe(false)
    expect(next.lines[2]).toEqual({ name: 'new' })
  })

  it('treats a document that was not stored as nothing to compare with', () => {
    expect(reconcileThroughArrays({ lines: [{ name: 'a' }] }, null, 'lines.cost').changed).toBe(false)
    expect(reconcileThroughArrays({ lines: [{ cost: 1 }] }, null, 'lines.cost').changed).toBe(true)
  })
})

describe('stripUpdate of a guarded field inside an array', () => {
  it('removes the paths that name an element, and sets an element field by field', () => {
    expect(stripUpdate({ $set: { 'lines.0.cost': 1, 'lines.1.name': 'x' } }, ['lines.cost'], [])).toEqual({ $set: { 'lines.1.name': 'x' } })
    expect(stripUpdate({ $set: { 'lines.$[].cost': 1 } }, ['lines.cost'], [])).toEqual({ $set: {} })
    expect(stripUpdate({ $inc: { 'lines.0.cost': 1 } }, ['lines.cost'], [])).toEqual({ $set: {} })
    expect(stripUpdate({ $set: { 'lines.0': { name: 'a', cost: 1 } } }, ['lines.cost'], [])).toEqual({ $set: { 'lines.0.name': 'a' } })
  })
})

// a number of a request is a Long (the decoder of the server), the stored one is read back as a number: the same value is no change
describe('sameValue', () => {
  it('takes a number of any BSON type for the same number', () => {
    expect(sameValue(Long.fromNumber(5), 5)).toBe(true)
    expect(sameValue(new Int32(5), Long.fromNumber(5))).toBe(true)
    expect(sameValue(new Double(5), 5)).toBe(true)
    expect(sameValue(5.5, new Double(5.5))).toBe(true)
    expect(sameValue(Long.fromNumber(5), 6)).toBe(false)
    expect(sameValue(5, 5.5)).toBe(false)
  })

  it('does not lose the last digits of a large integer', () => {
    expect(sameValue(Long.fromString('9007199254740993'), Long.fromString('9007199254740992'))).toBe(false)
    expect(sameValue(Long.fromString('9007199254740993'), Long.fromString('9007199254740993'))).toBe(true)
    expect(sameValue(Long.fromString('9007199254740993'), 9007199254740992)).toBe(false)
  })

  it('compares objects and arrays by their content, with numbers the same way', () => {
    expect(sameValue({ a: [Long.fromNumber(1), { b: 2 }] }, { a: [1, { b: new Int32(2) }] })).toBe(true)
    expect(sameValue({ a: 1 }, { a: 1, b: 2 })).toBe(false)
    expect(sameValue([1, 2], [2, 1])).toBe(false)
    expect(sameValue([1], [1, 2])).toBe(false)
  })

  it('tells other values apart', () => {
    const id = new ObjectId()
    expect(sameValue(id, new ObjectId(id.toHexString()))).toBe(true)
    expect(sameValue(id, new ObjectId())).toBe(false)
    expect(sameValue(new Date(1), new Date(1))).toBe(true)
    expect(sameValue(new Date(1), new Date(2))).toBe(false)
    expect(sameValue('5', 5)).toBe(false)
    expect(sameValue(null, undefined)).toBe(false)
    expect(sameValue(true, 1)).toBe(false)
    expect(sameValue('a', 'a')).toBe(true)
  })
})
