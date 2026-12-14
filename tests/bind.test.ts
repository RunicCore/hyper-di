// `bind<Clock>(FixedClock)` is what a user writes; the UI build rewrites it to `bindId(typeIdFor(key), FixedClock)` (T-2229). Here the build's output is written by hand:
// the same `typeIdFor(key)` call in `describeClass` (the token of the constructor parameter) and in `bindId`, the way the build writes both.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Module, ModuleGraphError, bind, describeClass, start } from '../src/index.ts'
import { bindId, typeIdFor } from '../src/internal.ts'

const CLOCK_KEY = 'src/clock.ts:Clock'

class SystemClock {}
describeClass(SystemClock, { provides: [typeIdFor(CLOCK_KEY)] })
class FixedClock {}
describeClass(FixedClock, { provides: [typeIdFor(CLOCK_KEY)] })
class Report {
  readonly clock: unknown
  constructor(clock: unknown) {
    this.clock = clock
  }
}
describeClass(Report, { params: [typeIdFor(CLOCK_KEY)] })

test('two providers of one type stop the start with an error that names bind, and bindId of that type settles it', async () => {
  // protects: T-2225 the user's way to name the provider of an ambiguous type: bind<Clock>(FixedClock)
  class Ambiguous {}
  Module({ providers: [SystemClock, FixedClock, Report] })(Ambiguous)
  class Chosen {}
  Module({ providers: [SystemClock, bindId(typeIdFor(CLOCK_KEY), FixedClock), Report] })(Chosen)

  await assert.rejects(
    () => start(Ambiguous),
    (error) => {
      assert.ok(error instanceof ModuleGraphError)
      assert.match(error.problems[0]?.message ?? '', /Fix: .*bind<Clock>\(<SystemClock or FixedClock>\)/)
      return true
    },
  )
  const container = await start(Chosen)

  assert.ok(container.get<Report>(Report).clock instanceof FixedClock)
})

test('bind that the build did not rewrite throws a TypeError that names bind and the build transform', () => {
  // protects: T-2225 R-55: refuse by name in place, never run with a wrong provider
  assert.throws(
    () => bind<object>(FixedClock),
    (error) => error instanceof TypeError && /bind<T>\(FixedClock\) ran without a compile-time DI build transform/.test(error.message),
  )
})

test('a module exports a bind record, and a record whose token no provider of the module offers is refused with the exports text', async () => {
  // protects: T-2229 the user's form for exporting an interface type: exports: [bind<Clock>(FixedClock)] (the token of the record, as NestJS reads a custom provider)
  const fixed = bindId(typeIdFor(CLOCK_KEY), FixedClock)
  class TimeModule {}
  Module({ providers: [SystemClock, fixed], exports: [fixed] })(TimeModule)
  class AppModule {}
  Module({ imports: [TimeModule], providers: [Report] })(AppModule)
  class EmptyModule {}
  Module({ providers: [SystemClock], exports: [fixed] })(EmptyModule)

  const container = await start(AppModule)

  assert.ok(container.get<Report>(Report).clock instanceof FixedClock)
  await assert.rejects(
    () => start(EmptyModule),
    (error) => {
      assert.ok(error instanceof ModuleGraphError)
      assert.equal(error.problems[0]?.message, 'EmptyModule exports Clock, but no provider with that token is in EmptyModule or in a module that it imports.')
      return true
    },
  )
})
