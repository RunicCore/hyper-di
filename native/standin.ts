// The stand-in for `node:test` and `node:assert/strict` of the native build (T-1923a): the test files of this package keep the real modules under Node,
// and `tsconfig.native.json` maps both names to this file. It must fail on every failed test and failed assertion, and run each test once, as Node does.
// What an assertion cannot compare is a failure, never a pass.

let registered = 0
let passed = 0
let failed = 0
let unhandled = 0
let running = ''
let tail: Promise<void> = Promise.resolve()

// Node's runner fails the test that is running when a promise rejects with no handler, and goes on with the next test; the native process would stop at the first one, with the later tests unrun.
process.on('unhandledRejection', (reason) => {
  unhandled += 1
  console.log(`not ok - unhandled rejection ${running === '' ? 'outside a test' : `during ${running}`}`)
  console.log(describe(reason))
})

/** Each registration chains behind the one before, so the tests of a file run one at a time in the order written, after the file's top level ended. */
export function test(name: string, body: () => void | Promise<void>): void {
  registered += 1
  tail = tail.then(() => run(name, body))
}

async function run(name: string, body: () => void | Promise<void>): Promise<void> {
  running = name
  // The count of the tests of the file, written before the first one runs: the file's top level has ended, so every registration is in. The native process runs no code when its event loop empties
  // (`process.on('exit')` is not built), so a test that never settles ends the program with exit 0 and no summary; the reader of the output (scripts/di-native-run.ts) compares this line with the
  // number of the last settled test.
  if (passed + failed === 0) console.log(`# registered ${registered}`)
  try {
    await body()
    passed += 1
    console.log(`ok ${passed + failed} - ${name}`)
  } catch (error) {
    failed += 1
    console.log(`not ok ${passed + failed} - ${name}`)
    console.log(describe(error))
  }
  running = ''
  if (passed + failed !== registered) return
  console.log(`# tests ${registered}`)
  console.log(`# pass ${passed}`)
  console.log(`# fail ${failed}`)
  console.log(`# unhandled ${unhandled}`)
  if (failed + unhandled > 0) process.exit(1)
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'a value that is no Error was thrown'
}

function show(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'object' && value !== null) return Array.isArray(value) ? `[array of ${value.length}]` : '[object]'
  return String(value)
}

function fail(message: string | undefined, fallback: string): never {
  throw new Error(message ?? fallback)
}

/** Each member of `a` has an equal member of `b`, each used once (the members of a Map are its [key, value] pairs, so a key that is an object is matched by value, as Node matches it). */
function sameMembers(a: unknown[], b: unknown[]): boolean {
  if (a.length !== b.length) return false
  const unmatched = [...b]
  for (const member of a) {
    const at = unmatched.findIndex((other) => sameValue(member, other))
    if (at < 0) return false
    unmatched.splice(at, 1)
  }
  return true
}

/**
 * What `assert.deepStrictEqual` of Node decides, for the kinds below: `Object.is` for primitives; for two objects the same prototype, then by kind a Date by time, a RegExp by source, flags and `lastIndex`, an Error by name,
 * message and cause, an array by length, a Map or Set by members; then the own enumerable string keys, each with an equal value. A Promise equals only itself. An AggregateError also by its errors. A kind that this cannot compare (a typed array, an ArrayBuffer)
 * throws a failure that names it, never a pass. A symbol key cannot occur: the core refuses `type:symbol:property-key` where a program makes one. A cycle is not handled.
 */
function sameValue(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true
  if (typeof actual !== 'object' || typeof expected !== 'object' || actual === null || expected === null) return false
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false
  if (actual instanceof Promise) return false
  if (ArrayBuffer.isView(actual) || actual instanceof ArrayBuffer) throw new Error('deepEqual of a typed array or an ArrayBuffer is not supported by the native stand-in')
  if (actual instanceof Date) {
    if (!(expected instanceof Date) || !Object.is(actual.getTime(), expected.getTime())) return false
  } else if (actual instanceof RegExp) {
    if (!(expected instanceof RegExp) || actual.source !== expected.source || actual.flags !== expected.flags || actual.lastIndex !== expected.lastIndex) return false
  } else if (actual instanceof Error) {
    if (!(expected instanceof Error) || actual.name !== expected.name || actual.message !== expected.message) return false
    if (Object.hasOwn(actual, 'cause') !== Object.hasOwn(expected, 'cause') || !sameValue(actual.cause, expected.cause)) return false
    if (actual instanceof AggregateError && !sameValue(actual.errors, Reflect.get(expected, 'errors'))) return false
  } else if (Array.isArray(actual)) {
    if (!Array.isArray(expected) || actual.length !== expected.length) return false
  } else if (actual instanceof Map) {
    if (!(expected instanceof Map) || !sameMembers([...actual.entries()], [...expected.entries()])) return false
  } else if (actual instanceof Set) {
    if (!(expected instanceof Set) || !sameMembers([...actual], [...expected])) return false
  }
  const keys = Object.keys(actual)
  const others = Object.keys(expected)
  return keys.length === others.length && keys.every((key) => others.includes(key) && sameValue(Reflect.get(actual, key), Reflect.get(expected, key)))
}

type ErrorClass = new (...args: never[]) => Error
type Validator = (error: unknown) => boolean
/** What Node checks of a thrown Error given as an object: its `name` and `message`, each by text or by pattern. No other key compiles, so a check this stand-in cannot make is never a silent pass. */
interface ErrorShape {
  readonly name?: string | RegExp
  readonly message?: string | RegExp
}
type Expected = RegExp | ErrorClass | Error | Validator | ErrorShape

/** An Error class, as Node tells it from a validator: `Error` is `expected` or is in its prototype chain (Node's `Error.isPrototypeOf`, which the core refuses by name, so the chain is walked with `Object.getPrototypeOf`). A function expression has a `prototype` as a class has, but `Error` is in no chain of it. */
function isErrorClass(expected: unknown): expected is ErrorClass {
  for (let at: unknown = expected; typeof at === 'function'; at = Object.getPrototypeOf(at)) if (at === Error) return true
  return false
}

function sameText(actual: string, expected: string | RegExp | undefined): boolean {
  return expected === undefined || (expected instanceof RegExp ? expected.test(actual) : actual === expected)
}

/** An Error given as the expected value: Node compares `name`, `message` and each own enumerable key of it with `deepStrictEqual`, and the thrown value must be an object that has each key. `in` does not see an inherited `name` in a native program, and `name` is never undefined, so `name` and `message` are read and compared. */
function hasKeysOf(error: unknown, expected: Error): boolean {
  if (typeof error !== 'object' || error === null) return false
  return Object.keys(expected).every((key) => key in error && sameValue(Reflect.get(error, key), Reflect.get(expected, key))) && sameValue(Reflect.get(error, 'name'), expected.name) && sameValue(Reflect.get(error, 'message'), expected.message)
}

function accepts(error: unknown, expected: Expected | undefined): boolean {
  if (expected === undefined) return true
  if (expected instanceof RegExp) return expected.test(String(error))
  if (expected instanceof Error) return hasKeysOf(error, expected)
  if (typeof expected !== 'function') return error instanceof Error && sameText(error.name, expected.name) && sameText(error.message, expected.message)
  if (isErrorClass(expected)) return error instanceof expected
  return expected(error) === true
}

/** A class, not an object literal: the core lays out a generic method of a class per call (`equal<T>` and `deepEqual<T>` narrow `actual` as Node's types do) and refuses one in an object literal (`layout:tp`). */
class Assert {
  deepEqual<T>(actual: unknown, expected: T, message?: string): asserts actual is T {
    if (!sameValue(actual, expected)) fail(message, `${show(actual)} is not deeply equal to ${show(expected)}`)
  }
  equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T {
    if (!Object.is(actual, expected)) fail(message, `${show(actual)} is not ${show(expected)}`)
  }
  notEqual(actual: unknown, expected: unknown, message?: string): void {
    if (Object.is(actual, expected)) fail(message, `${show(actual)} is ${show(expected)}`)
  }
  ok(value: unknown, message?: string): asserts value {
    if (!value) fail(message, `${show(value)} is not truthy`)
  }
  match(value: string, pattern: RegExp, message?: string): void {
    if (!pattern.test(value)) fail(message, `${show(value)} does not match ${pattern.source}`)
  }
  doesNotMatch(value: string, pattern: RegExp, message?: string): void {
    if (pattern.test(value)) fail(message, `${show(value)} matches ${pattern.source}`)
  }
  throws(body: () => unknown, expected?: Expected, message?: string): void {
    try {
      body()
    } catch (error) {
      if (!accepts(error, expected)) fail(message, `the function threw ${String(error)}, which the expected value does not accept`)
      return
    }
    fail(message, 'the function did not throw')
  }
  fail(message?: string): never {
    throw new Error(message ?? 'failed')
  }
  async rejects(body: Promise<unknown> | (() => Promise<unknown>), expected?: Expected, message?: string): Promise<void> {
    try {
      await (typeof body === 'function' ? body() : body)
    } catch (error) {
      if (!accepts(error, expected)) fail(message, `the promise rejected with ${String(error)}, which the expected value does not accept`)
      return
    }
    fail(message, 'the promise did not reject')
  }
}

const assert: Assert = new Assert()

export default assert
