// The stand-in's deepEqual and throws against `node:assert/strict`, case by case: a fake of Node's assert must pass and fail where Node does (T-3: a deepEqual that passed unequal Errors, Maps, Sets and Dates hid failures).
// Node only: `node --test native/standin.test.ts` in packages/di. The native build maps `node:assert/strict` to the stand-in, so this file is not in tsconfig.native.json.
// A symbol key cannot be a row: the core refuses `type:symbol:property-key` where a native program makes one.
import nodeAssert from 'node:assert/strict'
import { test } from 'node:test'
import standin from './standin.ts'

/** Whether `check` ends without throwing. */
function settles(check: () => void): boolean {
  try {
    check()
    return true
  } catch {
    return false
  }
}

class Coded extends Error {
  readonly code: string
  constructor(message: string, code: string) {
    super(message)
    this.code = code
  }
}

function withCode(error: Error, code: string): Error {
  return Object.assign(error, { code })
}

class Plain {}

const arrayWith = (extra: number): unknown[] => Object.assign([1], { extra })

const deepRows: [string, unknown, unknown, boolean][] = [
  ['two Errors with one message are equal', new Error('a'), new Error('a'), true],
  ['Errors with different messages differ', new Error('a'), new Error('b'), false],
  ['an Error and a TypeError with one message differ', new Error('a'), new TypeError('a'), false],
  ['Errors with different causes differ', new Error('a', { cause: 1 }), new Error('a', { cause: 2 }), false],
  ['an Error with a cause and one with none differ', new Error('a', { cause: 1 }), new Error('a'), false],
  ['an Error with an undefined cause and one with none differ', new Error('a', { cause: undefined }), new Error('a'), false],
  ['Errors with one cause are equal', new Error('a', { cause: 1 }), new Error('a', { cause: 1 }), true],
  ['Errors with different own props differ', withCode(new Error('a'), '1'), withCode(new Error('a'), '2'), false],
  ['an Error in an object is compared by its message', { e: new Error('a') }, { e: new Error('b') }, false],
  ['Maps with one content are equal', new Map([[1, 2]]), new Map([[1, 2]]), true],
  ['Maps with different values differ', new Map([[1, 2]]), new Map([[1, 3]]), false],
  ['Maps with equal object keys are equal', new Map([[{ a: 1 }, 2]]), new Map([[{ a: 1 }, 2]]), true],
  ['Maps with different object keys differ', new Map([[{ a: 1 }, 2]]), new Map([[{ a: 2 }, 2]]), false],
  ['Sets with one content in another order are equal', new Set([1, { a: 1 }]), new Set([{ a: 1 }, 1]), true],
  ['Sets with different content differ', new Set([1]), new Set([2]), false],
  ['Dates of one time are equal', new Date(0), new Date(0), true],
  ['Dates of different times differ', new Date(0), new Date(1), false],
  ['two invalid Dates are equal', new Date(NaN), new Date(NaN), true],
  ['RegExps of one source and flags are equal', /a/g, /a/g, true],
  ['RegExps of different sources differ', /a/g, /b/g, false],
  ['RegExps of different flags differ', /a/g, /a/i, false],
  ['RegExps of different lastIndex differ', Object.assign(/a/g, { lastIndex: 1 }), /a/g, false],
  ['an array with an extra property and one without differ', arrayWith(1), [1], false],
  ['arrays with one extra property are equal', arrayWith(1), arrayWith(1), true],
  ['arrays with different extra properties differ', arrayWith(1), arrayWith(2), false],
  ['an array with a hole and one with undefined differ', [, 1], [undefined, 1], false],
  ['NaN equals NaN', NaN, NaN, true],
  ['0 and -0 differ', 0, -0, false],
  ['a record in another key order is equal', { a: 1, b: 2 }, { b: 2, a: 1 }, true],
  ['nested records with one difference differ', { a: [1, { b: 2 }] }, { a: [1, { b: 3 }] }, false],
  ['a record with no prototype and a plain one differ', Object.create(null), {}, false],
  ['an instance of a class and a plain record differ', new Plain(), {}, false],
  ['two Promises differ', Promise.resolve(1), Promise.resolve(1), false],
  ['AggregateErrors with different errors differ', new AggregateError([1], 'a'), new AggregateError([2], 'a'), false],
  ['AggregateErrors with one errors list are equal', new AggregateError([1], 'a'), new AggregateError([1], 'a'), true],
]

for (const [name, actual, expected, equal] of deepRows) {
  test(`deepEqual: ${name}`, () => {
    nodeAssert.equal(settles(() => nodeAssert.deepEqual(actual, expected)), equal, 'Node')
    nodeAssert.equal(settles(() => standin.deepEqual(actual, expected)), equal, 'the stand-in')
  })
}

test('deepEqual: a typed array is a failure that names it, never a pass', () => {
  nodeAssert.throws(() => standin.deepEqual(new Uint8Array([1]), new Uint8Array([1])), /typed array/)
  nodeAssert.throws(() => standin.deepEqual(new Uint8Array([1]), new Uint8Array([2])), /typed array/)
})

const boom = (): never => {
  throw new Coded('x', 'E1')
}
const boomPlain = (): never => {
  throw new TypeError('x')
}
const boomFive = (): never => {
  throw 5
}
const nothing = (): void => {}

type Thrown = RegExp | Error | ((error: unknown) => boolean) | (new (...args: never[]) => Error) | { name: string; message?: RegExp }

const throwsRows: [string, () => unknown, Thrown, boolean][] = [
  ['an Error with the same message and own props', boom, new Coded('x', 'E1'), true],
  ['an Error with another message', boom, new Coded('y', 'E1'), false],
  ['an Error with another own prop', boom, new Coded('x', 'E2'), false],
  ['an Error with another name', boomPlain, new Error('x'), false],
  ['an Error with no own prop where the thrown value has one', boom, new Error('x'), true],
  ['an Error with an own prop where the thrown value has none', boomPlain, new Coded('x', 'E1'), false],
  ['an Error where a non-object is thrown', boomFive, new Error('x'), false],
  ['a validator that returns true', boom, () => true, true],
  ['a validator that returns false', boom, () => false, false],
  ['an Error class that the thrown value is an instance of', boomPlain, TypeError, true],
  ['an Error class that it is not', boomPlain, RangeError, false],
  ['Error for a thrown subclass', boomPlain, Error, true],
  ['a pattern that matches the thrown value as text', boomPlain, /TypeError: x/, true],
  ['a pattern that does not', boomPlain, /RangeError/, false],
  ['a name and a pattern for the message', boomPlain, { name: 'TypeError', message: /x/ }, true],
  ['another name', boomPlain, { name: 'RangeError' }, false],
  ['a function that does not throw', nothing, /x/, false],
]

for (const [name, body, expected, accepted] of throwsRows) {
  test(`throws: ${name}`, () => {
    nodeAssert.equal(settles(() => nodeAssert.throws(body, expected)), accepted, 'Node')
    nodeAssert.equal(settles(() => standin.throws(body, expected)), accepted, 'the stand-in')
  })
}
