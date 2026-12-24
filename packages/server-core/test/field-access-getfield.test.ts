import { describe, expect, it } from 'vitest'
import { operatorField, referencedPath } from '../src/documents/field-access'
import { referencesSecret } from '../src/documents/secrets'

// security review 4.0: the short form of `$getField` takes an expression for the field name (`{ $getField: { $literal: 'salary' } }`,
// `{ $getField: { $concat: ['sal', 'ary'] } }`, `{ $getField: '$name' }`); a name that is not a constant counts as every field

const hidden = ['salary']

describe('operatorField', () => {
  it('answers a constant field name', () => {
    expect(operatorField('salary')).toBe('salary')
    expect(operatorField({ $literal: 'salary' })).toBe('salary')
    expect(operatorField({ field: 'salary', input: '$$ROOT' })).toBe('salary')
    expect(operatorField({ field: { $literal: 'salary' }, input: '$$ROOT' })).toBe('salary')
  })

  it('answers all fields for a computed name', () => {
    for (const argument of [
      '$name',
      '$$ROOT',
      { $toString: 'salary' },
      { $concat: ['sal', 'ary'] },
      { $cond: [true, 'salary', 'name'] },
      { $literal: 5 },
      { $literal: 'salary', other: 1 },
      ['salary'],
      [],
      {},
      5,
      null,
      true,
      { field: '$name', input: '$$ROOT' },
      { field: { $concat: ['sal', 'ary'] }, input: '$$ROOT' },
      { field: { $toString: 'salary' } },
      { field: 5 },
      { field: null },
      { field: ['salary'] },
    ]) {
      expect(operatorField(argument), JSON.stringify(argument)).toBe('')
    }
  })
})

describe('referencedPath with the $getField family', () => {
  const bypasses: unknown[] = [
    { x: { $getField: { $literal: 'salary' } } },
    { x: { $getField: { $toString: 'salary' } } },
    { x: { $getField: { $concat: ['sal', 'ary'] } } },
    { x: { $getField: { $cond: [true, 'salary', 'name'] } } },
    { x: { $getField: { $cond: { if: true, then: 'salary', else: 'name' } } } },
    { x: { $getField: '$name' } },
    { x: { $getField: ['salary'] } },
    { x: { $getField: { field: { $concat: ['sal', 'ary'] }, input: '$$CURRENT' } } },
    { x: { $setField: { field: { $toString: 'salary' }, input: '$$ROOT', value: 1 } } },
    { x: { $unsetField: { field: { $concat: ['sal', 'ary'] }, input: '$$ROOT' } } },
    // nested inside other expressions and arrays
    { x: { $toUpper: { $getField: { $literal: 'salary' } } } },
    { x: { $cond: [{ $gt: [{ $getField: { $toString: 'salary' } }, 1] }, 'rich', 'poor'] } },
    { $expr: { $gt: [{ $getField: { $literal: 'salary' } }, 150_000] } },
    { $and: [{ name: 'Ada' }, { $expr: { $eq: [{ $getField: { $concat: ['s', 'alary'] } }, 1] } }] },
    [{ $match: {} }, { $project: { x: { $getField: { $toString: 'salary' } } } }],
  ]

  it('refuses every computed field name', () => {
    for (const value of bypasses) {
      expect(referencedPath(value, hidden), JSON.stringify(value)).toBe('salary')
      expect(referencedPath(value, hidden, { keys: false }), JSON.stringify(value)).toBe('salary')
    }
  })

  it('checks a constant name against the hidden paths', () => {
    expect(referencedPath({ x: { $getField: 'salary' } }, hidden)).toBe('salary')
    expect(referencedPath({ x: { $getField: { $literal: 'salary' } } }, hidden)).toBe('salary')
    expect(referencedPath({ x: { $getField: { field: { $literal: 'salary' }, input: '$$ROOT' } } }, hidden)).toBe('salary')
    expect(referencedPath({ x: { $getField: 'name' } }, hidden)).toBeUndefined()
    expect(referencedPath({ x: { $getField: { $literal: 'name' } } }, hidden)).toBeUndefined()
    expect(referencedPath({ x: { $getField: { field: 'name', input: '$address' } } }, hidden)).toBeUndefined()
  })

  it('still finds a hidden reference in the input of a constant name', () => {
    expect(referencedPath({ x: { $getField: { field: 'name', input: '$$ROOT' } } }, hidden)).toBe('salary')
    expect(referencedPath({ x: { $getField: { field: 'name', input: '$salary' } } }, hidden)).toBe('salary')
  })

  it('does nothing without hidden paths', () => {
    for (const value of bypasses) {
      expect(referencedPath(value, [])).toBeUndefined()
    }
  })
})

describe('referencesSecret with the $getField family', () => {
  it('refuses the short form with a computed name for the users collection', () => {
    for (const value of [
      { x: { $getField: { $literal: 'password' } } },
      { x: { $getField: { $concat: ['pass', 'word'] } } },
      { x: { $getField: { $toString: 'apiKeyHash' } } },
      { $expr: { $eq: [{ $getField: { $literal: 'password' } }, 'x'] } },
    ]) {
      expect(referencesSecret(value, ['password', 'apiKeyHash']), JSON.stringify(value)).toBe(true)
    }
    expect(referencesSecret({ x: { $getField: { $literal: 'userId' } } }, ['password', 'apiKeyHash'])).toBe(false)
  })
})
