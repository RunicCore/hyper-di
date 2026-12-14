// The expected value that `assert.throws` takes, in Node and in the native build (where `node:assert/strict` is `native/standin.ts`): a function expression is a validator and an Error class is a class, as Node tells them.
import assert from 'node:assert/strict'
import { test } from 'node:test'

class Coded extends Error {}

const failsWithCoded = (): never => {
  throw new Coded('x')
}

test('throws takes a function expression as a validator, which accepts or refuses the thrown value', () => {
  // protects: T-2819 a function expression has a prototype like a class, and the native build once read it as an Error class that nothing is an instance of
  assert.throws(failsWithCoded, function (error: unknown) {
    return error instanceof Coded
  })
  assert.throws(
    () =>
      assert.throws(failsWithCoded, function () {
        return false
      }),
    Error
  )
})

test('throws takes an Error class of the program, which the thrown value is an instance of or not', () => {
  assert.throws(failsWithCoded, Coded)
  assert.throws(() => assert.throws(failsWithCoded, RangeError), Error)
})
