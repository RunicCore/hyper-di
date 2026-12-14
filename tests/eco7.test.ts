import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Global, Injectable, Module, OnModuleDestroy, OnModuleInit, Scope, describeClass, start } from '../src/index.ts'
import type { AbortSignalLike } from '../src/index.ts'

/** Minimal structural AbortSignalLike controller (zero DOM/Node globals so it compiles under tsconfig.native.json too). */
function makeSignal(): { readonly signal: AbortSignalLike; abort(reason: Error): void } {
  let aborted = false
  let reason: unknown
  return {
    signal: {
      get aborted(): boolean {
        return aborted
      },
      get reason(): unknown {
        return reason
      },
      throwIfAborted(): void {
        if (aborted) throw reason
      },
    },
    abort(err: Error): void {
      aborted = true
      reason = err
    },
  }
}

test('Stage 3 class decorators work alongside legacy decorators and reject non-class contexts', async () => {
  class Stage3Service {
    readonly value = 42
  }
  class Stage3Module {}
  Injectable()(Stage3Service, { kind: 'class', name: 'Stage3Service' })
  Global()(Stage3Module, { kind: 'class', name: 'Stage3Module' })
  Module({ providers: [Stage3Service], exports: [Stage3Service] })(Stage3Module, { kind: 'class', name: 'Stage3Module' })

  assert.throws(() => Injectable()(Stage3Service, { kind: 'method', name: 'foo' }), TypeError)
  assert.throws(() => Module({})(Stage3Module, { kind: 'field', name: 'bar' }), TypeError)
  assert.throws(() => Injectable()(Stage3Service, 'staticMethodName'), TypeError)

  const c = await start(Stage3Module)
  assert.equal(c.getClass(Stage3Service).value, 42)
  await c[Symbol.asyncDispose]()
})

test('Container supports Symbol.asyncDispose and triggers shutdown hooks', async () => {
  let destroyed = false
  class Resource implements OnModuleDestroy {
    onModuleDestroy(): void {
      destroyed = true
    }
  }
  describeClass(Resource, { provides: [OnModuleDestroy] })
  class AppModule {}
  Module({ providers: [Resource] })(AppModule)

  const c = await start(AppModule)
  assert.equal(destroyed, false)
  await c[Symbol.asyncDispose]()
  assert.equal(destroyed, true)
})

test('start() honors AbortSignalLike before creation and between init hooks', async () => {
  const pre = makeSignal()
  pre.abort(new Error('cancelled before start'))

  let constructed = false
  class NeverMade {
    constructor() {
      constructed = true
    }
  }
  class PreAbortMod {}
  Module({ providers: [NeverMade] })(PreAbortMod)

  await assert.rejects(() => start(PreAbortMod, { signal: pre.signal }), /cancelled before start/)
  assert.equal(constructed, false)

  // Abort during onModuleInit cleans up already-created providers
  const mid = makeSignal()
  let cleanedUp = false
  class MidService implements OnModuleInit, OnModuleDestroy {
    onModuleInit(): void {
      mid.abort(new Error('aborted during init'))
    }
    onModuleDestroy(): void {
      cleanedUp = true
    }
  }
  describeClass(MidService, { provides: [OnModuleInit, OnModuleDestroy] })
  class MidMod {}
  Module({ providers: [MidService] })(MidMod)

  await assert.rejects(() => start(MidMod, { signal: mid.signal }), /aborted during init/)
  assert.equal(cleanedUp, true)
})

test('O(1) slot table resolves transient vs singleton and explicit vs offered precedence', async () => {
  class Base {}
  class Impl extends Base {
    readonly tag = 'impl'
  }
  class ExplicitImpl extends Base {
    readonly tag = 'explicit'
  }
  class Trans {
    readonly id = Math.random()
  }
  Injectable({ scope: Scope.TRANSIENT })(Trans)

  class RootMod {}
  Module({
    providers: [Impl, { provide: Base, useClass: ExplicitImpl }, Trans],
  })(RootMod)

  const c = await start(RootMod)
  const resolvedBase = c.getClass(Base)
  assert.ok(resolvedBase instanceof ExplicitImpl)
  assert.equal(resolvedBase.tag, 'explicit')
  assert.equal(c.getClass(Impl).tag, 'impl')
  assert.throws(() => c.get(Trans), /transient/)
  const a = await c.resolveClass(Trans)
  const b = await c.resolveClass(Trans)
  assert.notEqual(a, b)
  await c.close()
})
