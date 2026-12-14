import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  Inject,
  Injectable,
  LazyModuleLoader,
  Module,
  ModuleGraphError,
  OnApplicationBootstrap,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  Scope,
  StartError,
  checkModuleGraph,
  checkStart,
  describeClass,
  start,
} from '../src/index.ts'
import type { AbortSignalLike, DynamicModule, Token, TypeId } from '../src/index.ts'
import * as publicApi from '../src/index.ts'
import {
  diArg,
  isGlobalModule,
  keyOfTypeId,
  moduleMetadataOf,
  portAttach,
  serveLoads,
  sharedTokens,
  startWithHostPort,
  takeTables,
  typeIdFor,
} from '../src/internal.ts'
import type { LazyLoadReceiver, LazyLoadReply, LazyLoadRequest, LazyPort, LazyScope } from '../src/internal.ts'

function makeSignal(): { readonly signal: AbortSignalLike; abort(err: Error): void } {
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

test('StartOptions.supplied is isolated from unrelated module-private providers and deduplicates repeated tokens', async () => {
  const REQ_ID = Symbol('req-id')
  class OtherModule {}
  Module({ providers: [{ provide: REQ_ID, useValue: 'private-other' }] })(OtherModule)

  class Leaf {
    readonly reqId: string
    constructor(reqId: string) {
      this.reqId = reqId
    }
  }
  Injectable({ scope: Scope.TRANSIENT })(Leaf)
  describeClass(Leaf, { params: [REQ_ID] })

  class FeatureModule {}
  Module({ providers: [Leaf], exports: [Leaf] })(FeatureModule)

  class RootModule {}
  Module({ imports: [OtherModule, FeatureModule] })(RootModule)

  // Duplicate supplied tokens must deduplicate without leaking InternalCoreModule
  const container = await start(RootModule, { supplied: [REQ_ID, REQ_ID] })
  const leaf = await container.resolveClass(Leaf, new Map([[REQ_ID, 'req-42']]))
  assert.equal(leaf.reqId, 'req-42')
  await container.close()

  // Invalid supplied token fails loudly
  await assert.rejects(() => start(RootModule, { supplied: ['' as unknown as Token] }), TypeError)
})

test('generic TypeId tokens resolve via Container.get, Container.resolve, ModuleRef.get/resolve, and exclude subclasses', async () => {
  class Cache<T> {
    readonly items: T[] = []
  }
  describeClass(Cache, {})
  class NumberCache extends Cache<number> {}
  describeClass(NumberCache, {})
  const CacheOfString = typeIdFor('cache.ts:Cache<i:string>', Cache)

  class TransientBox<T> {
    readonly items: T[] = []
  }
  Injectable({ scope: Scope.TRANSIENT })(TransientBox)
  describeClass(TransientBox, {})
  const BoxOfNumber = typeIdFor('box.ts:TransientBox<i:number>', TransientBox)

  class LazyMod {}
  Module({ providers: [Cache, TransientBox] })(LazyMod)
  const loadLazy = async () => LazyMod

  class RootMod {}
  Module({ providers: [Cache, TransientBox], lazyModules: [loadLazy] })(RootMod)

  const container = await start(RootMod)
  assert.equal(container.get(CacheOfString), container.getClass(Cache))
  const resolvedBox = await container.resolve(BoxOfNumber)
  assert.ok(resolvedBox instanceof TransientBox)

  const lazyRef = await container.load(loadLazy)
  assert.equal(lazyRef.get(CacheOfString), lazyRef.getClass(Cache))
  const lazyBox = await lazyRef.resolve(BoxOfNumber)
  assert.ok(lazyBox instanceof TransientBox)
  await container.close()

  // Subclass NumberCache does NOT answer Cache<string>
  class SubOnlyMod {}
  Module({ providers: [NumberCache] })(SubOnlyMod)
  const subContainer = await start(SubOnlyMod)
  assert.throws(() => subContainer.get(CacheOfString), /No provider offers Cache<string>/)
  await subContainer.close()
})

test('AbortSignalLike stops mid-async-factory creation, final onApplicationBootstrap hook, and checkStart', async () => {
  // 1. Abort while async factory is pending stops downstream provider construction
  const sig1 = makeSignal()
  let downstreamConstructed = false
  let releaseFactory: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    releaseFactory = resolve
  })

  class Downstream {
    readonly v: string
    constructor(v: string) {
      downstreamConstructed = true
      this.v = v
    }
  }
  describeClass(Downstream, { params: ['ASYNC_VAL'] })

  class FactoryMod {}
  Module({
    providers: [
      {
        provide: 'ASYNC_VAL',
        useFactory: async () => {
          await gate
          return 'ok'
        },
      },
      Downstream,
    ],
  })(FactoryMod)

  const booting = start(FactoryMod, { signal: sig1.signal })
  sig1.abort(new Error('abort mid-factory'))
  releaseFactory?.()
  await assert.rejects(() => booting, /abort mid-factory/)
  assert.equal(downstreamConstructed, false)

  // 2. Abort during the final onApplicationBootstrap hook rejects start and runs cleanup
  const sig2 = makeSignal()
  let cleaned = false
  class FinalRootMod implements OnApplicationBootstrap, OnModuleDestroy {
    onApplicationBootstrap(): void {
      sig2.abort(new Error('abort in final bootstrap'))
    }
    onModuleDestroy(): void {
      cleaned = true
    }
  }
  describeClass(FinalRootMod, { provides: [OnApplicationBootstrap, OnModuleDestroy], hooks: ['onApplicationBootstrap', 'onModuleDestroy'] })
  Module({})(FinalRootMod)

  await assert.rejects(() => start(FinalRootMod, { signal: sig2.signal }), /abort in final bootstrap/)
  assert.equal(cleaned, true)

  // 3. checkStart honors AbortSignalLike
  const sig3 = makeSignal()
  sig3.abort(new Error('abort checkStart'))
  await assert.rejects(() => checkStart(FactoryMod, { signal: sig3.signal }), /abort checkStart/)
})

test('ModuleRef.get and getClass find controllers on lazy modules and Container.graph exposes controllers', async () => {
  class RootCtrl {}
  describeClass(RootCtrl, {})
  class LazyCtrl {}
  describeClass(LazyCtrl, {})

  class LazyMod {}
  Module({ controllers: [LazyCtrl] })(LazyMod)
  const loadLazy = async () => LazyMod

  class RootMod {}
  Module({ controllers: [RootCtrl], lazyModules: [loadLazy] })(RootMod)

  const container = await start(RootMod)
  assert.equal(container.graph.root.controllers.length, 1)
  assert.equal(container.graph.root.controllers[0]?.cls, RootCtrl)
  assert.equal(container.graph.root.controllers[0]?.kind, 'controller')

  const lazyRef = await container.load(loadLazy)
  assert.ok(lazyRef.getClass(LazyCtrl) instanceof LazyCtrl)
  assert.ok(lazyRef.getClass(RootCtrl, { strict: false }) instanceof RootCtrl)
  await container.close()
})

test('useExisting inherits Scope.TRANSIENT, transient controllers and invalid scope/inject are rejected', async () => {
  // 1. useExisting inherits Scope.TRANSIENT from target
  let count = 0
  class Worker {
    readonly id = ++count
  }
  Injectable({ scope: Scope.TRANSIENT })(Worker)
  describeClass(Worker, {})

  class AliasMod {}
  Module({
    providers: [Worker, { provide: 'WORKER_ALIAS', useExisting: Worker }],
  })(AliasMod)

  const container = await start(AliasMod)
  assert.equal(count, 0)
  assert.throws(() => container.get('WORKER_ALIAS'), /transient/)
  const w1 = await container.resolve<Worker>('WORKER_ALIAS')
  const w2 = await container.resolve<Worker>('WORKER_ALIAS')
  assert.notEqual(w1, w2)
  assert.equal(count, 2)
  await container.close()

  // 2. Scope.TRANSIENT controller is refused
  class TransientCtrl {}
  Injectable({ scope: Scope.TRANSIENT })(TransientCtrl)
  class BadCtrlMod {}
  Module({ controllers: [TransientCtrl] })(BadCtrlMod)
  assert.throws(
    () => checkModuleGraph(BadCtrlMod),
    (err: unknown) => err instanceof ModuleGraphError && err.problems.some((p) => p.kind === 'refused' && /controller with Scope\.TRANSIENT/.test(p.message)),
  )

  // 3. Non-array inject and invalid custom scope report GraphProblem instead of crashing
  class BadCustomMod {}
  Module({
    providers: [
      { provide: 'BAD_INJECT', useFactory: () => 1, inject: 123 as unknown as readonly Token[] },
      { provide: 'BAD_SCOPE', useValue: 1, scope: 'TRANSIENT' as unknown as (typeof Scope)['DEFAULT'] },
    ],
  })(BadCustomMod)
  assert.throws(
    () => checkModuleGraph(BadCustomMod),
    (err: unknown) =>
      err instanceof ModuleGraphError &&
      err.problems.some((p) => p.kind === 'invalid' && /non-array inject/.test(p.message)) &&
      err.problems.some((p) => p.kind === 'invalid' && /invalid scope/.test(p.message)),
  )
})

test('re-exporting a DynamicModule by its module class works cleanly', async () => {
  class Client {
    readonly name = 'nats'
  }
  class NatsModule {
    static forRoot(): DynamicModule {
      return { module: NatsModule, providers: [Client], exports: [Client] }
    }
  }
  class WrapperModule {}
  Module({ imports: [NatsModule.forRoot()], exports: [NatsModule] })(WrapperModule)

  class Consumer {
    readonly client: Client
    constructor(client: Client) {
      this.client = client
    }
  }
  describeClass(Consumer, { params: [Client] })

  class AppModule {}
  Module({ imports: [WrapperModule], providers: [Consumer] })(AppModule)

  const container = await start(AppModule)
  assert.equal(container.getClass(Consumer).client.name, 'nats')
  await container.close()
})

test('describeClass factory + diArg + hooks mismatch over undescribed base class + useFactory optional deps + runtime @Optional()', async () => {
  // 1. describeClass with factory + diArg + 3-hop inheritance
  class Dep {
    readonly tag = 'dep'
  }
  class Base {
    readonly dep: Dep
    constructor(dep: Dep) {
      this.dep = dep
    }
  }
  describeClass(Base, { params: [Dep], factory: (args) => new Base(diArg<Dep>(args, 0)) })
  class Mid extends Base {}
  describeClass(Mid, { factory: (args) => new Mid(diArg<Dep>(args, 0)) })
  class Sub extends Mid implements OnModuleInit {
    inited = false
    onModuleInit(): void {
      this.inited = true
    }
  }
  describeClass(Sub, { provides: [OnModuleInit], hooks: ['onModuleInit'], factory: (args) => new Sub(diArg<Dep>(args, 0)) })

  // 2. Runtime @Optional() + useFactory { token, optional: true | false }
  const MissingTypeId: TypeId = typeIdFor('opt.ts:IMissing')
  const MissingSym = Symbol('missing')
  class OptionalConsumer {
    readonly a: Dep | undefined
    readonly b: unknown
    readonly c: unknown
    readonly d: unknown
    constructor(a: Dep | undefined, b: unknown, c: unknown, d: unknown) {
      this.a = a
      this.b = b
      this.c = c
      this.d = d
    }
  }
  describeClass(OptionalConsumer, { params: [Dep, 'MISSING_STR', MissingSym, MissingTypeId] })
  Optional()(OptionalConsumer, undefined, 0)
  Optional()(OptionalConsumer, undefined, 1)
  Optional()(OptionalConsumer, undefined, 2)
  Optional()(OptionalConsumer, undefined, 3)

  class AppMod {}
  Module({
    providers: [
      Dep,
      Sub,
      OptionalConsumer,
      {
        provide: 'FACTORY_OPT',
        useFactory: (dep: Dep, missing: unknown) => ({ depTag: dep.tag, missing }),
        inject: [
          { token: Dep, optional: false },
          { token: 'MISSING_OPT', optional: true },
        ],
      },
    ],
  })(AppMod)

  const container = await start(AppMod)
  const sub = container.getClass(Sub)
  assert.equal(sub.dep.tag, 'dep')
  assert.equal(sub.inited, true)
  const opt = container.getClass(OptionalConsumer)
  assert.equal(opt.a?.tag, 'dep')
  assert.equal(opt.b, undefined)
  assert.equal(opt.c, undefined)
  assert.equal(opt.d, undefined)
  assert.deepEqual(container.get('FACTORY_OPT'), { depTag: 'dep', missing: undefined })
  await container.close()

  // 3. Described subclass hooks over an undescribed base class still catch missing implements
  class UndescribedBase {}
  class LeakySub extends UndescribedBase {}
  describeClass(LeakySub, { params: [], hooks: ['onModuleDestroy'] })
  class LeakyMod {}
  Module({ providers: [LeakySub] })(LeakyMod)
  assert.throws(
    () => checkModuleGraph(LeakyMod),
    (err: unknown) => err instanceof ModuleGraphError && err.problems.some((p) => p.kind === 'refused' && /onModuleDestroy/.test(p.message)),
  )
})

test('lazyEntriesOnDemand (lazyChecked: true) refuses shared non-root modules and module classes in lazyModules', async () => {
  class SharedNonRoot {}
  Module({ providers: [{ provide: 'S', useValue: 1 }], exports: ['S'] })(SharedNonRoot)

  class LazyA {}
  Module({ imports: [SharedNonRoot] })(LazyA)
  class LazyB {}
  Module({ imports: [SharedNonRoot] })(LazyB)
  const loadA = async () => LazyA
  const loadB = async () => LazyB

  class RootMod {}
  Module({ lazyModules: [loadA, loadB] })(RootMod)

  const container = await start(RootMod, { lazyChecked: true })
  await container.load(loadA)
  await assert.rejects(
    () => container.load(loadB),
    (err: unknown) => err instanceof ModuleGraphError && err.problems.some((p) => p.kind === 'refused' && /SharedNonRoot/.test(p.message)),
  )
  await container.close()

  // Module class listed directly in lazyModules under lazyChecked: true
  class DirectLazy {}
  Module({})(DirectLazy)
  class BadLazyRoot {}
  Module({ lazyModules: [DirectLazy as unknown as () => typeof DirectLazy] })(BadLazyRoot)
  const c2 = await start(BadLazyRoot, { lazyChecked: true })
  await assert.rejects(
    () => c2.load(DirectLazy as unknown as () => typeof DirectLazy),
    (err: unknown) => err instanceof ModuleGraphError && err.problems.some((p) => p.kind === 'invalid' && /lists the module class/.test(p.message)),
  )
  await c2.close()
})

test('takeTables detach/restore and detach/adopt/close, sharedTokens, keyOfTypeId, and metadata helpers work cleanly', async () => {
  const IClock = typeIdFor('clock.ts:IClock')
  assert.equal(keyOfTypeId(IClock), 'clock.ts:IClock')
  // Structural colons after first path colon are preserved
  const StructId = typeIdFor('types.ts:Box<{a:number}>')
  assert.equal(StructId.name, 'Box<{a:number}>')

  let closedOnCopy = false
  class Clock implements OnModuleDestroy {
    readonly tick = 7
    onModuleDestroy(): void {
      closedOnCopy = true
    }
  }
  describeClass(Clock, { provides: [IClock, OnModuleDestroy], hooks: ['onModuleDestroy'] })

  class RootMod {}
  Module({ providers: [Clock], exports: [Clock] })(RootMod)
  assert.ok(moduleMetadataOf(RootMod) !== undefined)
  assert.equal(isGlobalModule(RootMod), false)

  const container = await start(RootMod)
  // 1. Transactional detach -> restore leaves container usable
  const t1 = takeTables(container)
  const detached1 = t1.detach()
  assert.ok(t1.tokens.some((entry) => entry.token === IClock))
  t1.restore(detached1)
  assert.equal(container.getClass(Clock).tick, 7)

  // 2. Detach -> adopt routes lookups and shutdown hooks to frozen copies
  const t2 = takeTables(container)
  const detached2 = t2.detach()
  let invokedIndex = -1
  t2.adopt(detached2, (index) => {
    invokedIndex = index
    closedOnCopy = true
  })
  assert.equal(container.getClass(Clock).tick, 7)
  await container.close()
  assert.ok(invokedIndex >= 0)
  assert.equal(closedOnCopy, true)
  void sharedTokens
})

test('concurrent container.close() calls coalesce without racing shutdown hooks', async () => {
  let runs = 0
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  class SlowDestroy implements OnModuleDestroy {
    async onModuleDestroy(): Promise<void> {
      runs += 1
      await gate
    }
  }
  describeClass(SlowDestroy, { provides: [OnModuleDestroy], hooks: ['onModuleDestroy'] })
  class RootMod {}
  Module({ providers: [SlowDestroy] })(RootMod)

  const container = await start(RootMod)
  const p1 = container.close()
  const p2 = container.close()
  release?.()
  await Promise.all([p1, p2])
  assert.equal(runs, 1)
})

test('start() validates options.loads before running lazyModules and answerLoad prioritizes scope refusal', async () => {
  let lazyCalled = false
  const loadLazy = async () => {
    lazyCalled = true
    class M {}
    Module({})(M)
    return M
  }
  class RootMod {}
  Module({ lazyModules: [loadLazy] })(RootMod)

  const fakePort: LazyPort = {
    sender: {
      request: async (): Promise<LazyLoadReply> => ({ ok: false, error: new Error('unused') }),
    },
    receiver: {
      async *[Symbol.asyncIterator]() {},
    },
  }
  await assert.rejects(() => startWithHostPort(RootMod, { loads: fakePort }), /loads port that nothing serves/)
  assert.equal(lazyCalled, false)

  // answerLoad over serveLoads reports scope.refused before unknown-caller TypeError
  const replies: LazyLoadReply[] = []
  const fakeReq: LazyLoadRequest = {
    source: loadLazy,
    from: async () => RootMod,
    reply: async (ans) => {
      replies.push(ans)
    },
  }
  const receiver: LazyLoadReceiver = {
    async *[Symbol.asyncIterator]() {
      yield fakeReq
    },
  }
  const refusedScope: LazyScope = { refused: { kind: 'shared', root: 'RootMod' } }
  await serveLoads(receiver, refusedScope)
  assert.equal(replies.length, 1)
  assert.equal(replies[0]?.ok, false)
  assert.match(String(replies[0] && !replies[0].ok ? replies[0].error : ''), /frozen\/shared/)
  void portAttach
})

test('public @hyperts/di entry does not export host-runtime bridge symbols', () => {
  const keys = new Set(Object.keys(publicApi))
  for (const internalOnly of ['LazyCallerGone', 'portAttach', 'serveLoads', 'startWithHostPort', 'takeTables']) {
    assert.equal(keys.has(internalOnly), false, `unexpected host-bridge export on public entry: ${internalOnly}`)
  }
})

test('isToken rejects empty-named TypeId objects', () => {
  class BadMod {}
  Module({ providers: [{ provide: { name: '' }, useValue: 1 }] })(BadMod)
  assert.throws(
    () => checkModuleGraph(BadMod),
    (err: unknown) => err instanceof ModuleGraphError && err.problems.some((p) => p.kind === 'invalid'),
  )
})

test('checkModuleGraph and start reject non-module roots with a clear TypeError', async () => {
  const invalidRoots: unknown[] = [null, undefined, 42, 'not-a-module', {}, Object.create(null)]
  for (const bad of invalidRoots) {
    assert.throws(
      () => checkModuleGraph(bad as unknown as DynamicModule),
      (err: unknown) => err instanceof TypeError && /Expected a module class or dynamic module record/.test(err.message),
    )
    await assert.rejects(
      () => start(bad as unknown as DynamicModule),
      (err: unknown) => err instanceof TypeError && /Expected a module class or dynamic module record/.test(err.message),
    )
  }
})

test('Container.get reports a clean error when given a non-token value from untyped JS', async () => {
  class EmptyMod {}
  Module({})(EmptyMod)
  const container = await start(EmptyMod)
  try {
    assert.throws(() => container.get(null as unknown as Token), /No provider offers null/)
    assert.throws(() => container.get(Object.create(null) as unknown as Token), /No provider offers <invalid token>/)
  } finally {
    await container.close()
  }
})

test('DynamicModule with non-array providers or string exports reports invalid GraphProblem without crashing', () => {
  class BadDyn {}
  const dyn: DynamicModule = {
    module: BadDyn,
    providers: 123 as unknown as readonly Token[],
    exports: 'API_KEY' as unknown as readonly Token[],
  }
  assert.throws(
    () => checkModuleGraph(dyn),
    (err: unknown) =>
      err instanceof ModuleGraphError &&
      err.problems.some((p) => p.kind === 'invalid' && /non-array providers/.test(p.message)) &&
      err.problems.some((p) => p.kind === 'invalid' && /non-array exports/.test(p.message)),
  )
})

test('describeClass, Module, and Injectable reject malformed runtime arguments with TypeError', () => {
  class Dep {}
  class Target {}
  assert.throws(() => describeClass(Target, { params: Dep as unknown as readonly Token[] }), TypeError)
  assert.throws(() => describeClass(Target, { hooks: 'onModuleDestroy' as unknown as readonly ('onModuleDestroy')[] }), TypeError)
  assert.throws(() => Module(null as unknown as Record<string, never>), TypeError)
  assert.throws(() => Injectable(null as unknown as Record<string, never>), TypeError)
})

test('Object.create(null) in scope, factory throw, StartOptions.supplied, and Inject formats safely without TypeError', async () => {
  const nullProto = Object.create(null) as unknown
  // 1. scope
  class BadScopeMod {}
  Module({ providers: [{ provide: 'X', useValue: 1, scope: nullProto as (typeof Scope)['DEFAULT'] }] })(BadScopeMod)
  assert.throws(
    () => checkModuleGraph(BadScopeMod),
    (err: unknown) => err instanceof ModuleGraphError && err.problems.some((p) => p.kind === 'invalid' && /invalid scope/.test(p.message)),
  )

  // 2. thrown from factory
  class ThrowNullProtoMod {}
  Module({
    providers: [
      {
        provide: 'BOOM',
        useFactory: () => {
          throw nullProto
        },
      },
    ],
  })(ThrowNullProtoMod)
  await assert.rejects(
    () => start(ThrowNullProtoMod),
    (err: unknown) => err instanceof StartError && /<object>/.test(err.message),
  )

  // 3. StartOptions.supplied
  class EmptyMod {}
  Module({})(EmptyMod)
  await assert.rejects(() => start(EmptyMod, { supplied: [nullProto as Token] }), TypeError)

  // 4. Inject
  assert.throws(() => Inject(nullProto as Token), TypeError)
})

test('takeTables detach window refuses container operations until restore, and in-flight lazyChecked enter blocks takeTables', async () => {
  class Svc {
    readonly v = 1
  }
  describeClass(Svc, {})
  class Trans {}
  Injectable({ scope: Scope.TRANSIENT })(Trans)
  describeClass(Trans, {})
  class LazyM {}
  Module({})(LazyM)
  let releaseLazy: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    releaseLazy = resolve
  })
  const loadLazy = async () => {
    await gate
    return LazyM
  }
  class RootMod {}
  Module({ providers: [Svc, Trans], lazyModules: [loadLazy] })(RootMod)

  const container = await start(RootMod, { lazyChecked: true })
  const taken = takeTables(container)
  const live = taken.detach()

  assert.throws(() => container.get(Svc), TypeError)
  assert.throws(() => container.getClass(Svc), TypeError)
  await assert.rejects(() => container.resolve(Trans), TypeError)
  await assert.rejects(() => container.resolveClass(Trans), TypeError)
  await assert.rejects(() => container.load(loadLazy), TypeError)
  await assert.rejects(() => container.close(), TypeError)
  assert.throws(() => takeTables(container), TypeError)

  taken.restore(live)
  assert.equal(container.getClass(Svc).v, 1)
  assert.ok((await container.resolveClass(Trans)) instanceof Trans)

  // In-flight on-demand enter() blocks takeTables()
  const loading = container.load(loadLazy)
  assert.throws(() => takeTables(container), TypeError)
  releaseLazy?.()
  await loading
  await container.close()
})

test('root module cannot export implicit InternalCoreModule tokens (LazyModuleLoader or StartOptions.supplied)', async () => {
  const REQ_CTX = Symbol('req-ctx')
  class ExportLoaderMod {}
  Module({ exports: [LazyModuleLoader] })(ExportLoaderMod)
  await assert.rejects(() => checkStart(ExportLoaderMod), ModuleGraphError)
  await assert.rejects(() => start(ExportLoaderMod), ModuleGraphError)

  class ExportSuppliedMod {}
  Module({ exports: [REQ_CTX] })(ExportSuppliedMod)
  await assert.rejects(() => checkStart(ExportSuppliedMod, { supplied: [REQ_CTX] }), ModuleGraphError)
  await assert.rejects(() => start(ExportSuppliedMod, { supplied: [REQ_CTX] }), ModuleGraphError)
})

test('omitting a StartOptions.supplied token in resolveClass throws a clear TypeError without leaking InternalCoreModule, and @Optional() resolves to undefined', async () => {
  const REQ_CTX = Symbol('req-ctx')
  class NeedsReq {
    readonly ctx: string
    constructor(ctx: string) {
      this.ctx = ctx
    }
  }
  Injectable({ scope: Scope.TRANSIENT })(NeedsReq)
  describeClass(NeedsReq, { params: [REQ_CTX] })

  class OptionalReq {
    readonly ctx: string | undefined
    constructor(ctx: string | undefined) {
      this.ctx = ctx
    }
  }
  Injectable({ scope: Scope.TRANSIENT })(OptionalReq)
  describeClass(OptionalReq, { params: [REQ_CTX] })
  Optional()(OptionalReq, undefined, 0)

  class RootMod {}
  Module({ providers: [NeedsReq, OptionalReq] })(RootMod)

  const container = await start(RootMod, { supplied: [REQ_CTX] })
  try {
    await assert.rejects(
      () => container.resolveClass(NeedsReq),
      (err: unknown) =>
        err instanceof TypeError &&
        /StartOptions\.supplied/.test(err.message) &&
        !/InternalCoreModule/.test(err.message),
    )
    const opt = await container.resolveClass(OptionalReq)
    assert.equal(opt.ctx, undefined)
  } finally {
    await container.close()
  }
})

test('container.resolve and lazyRef.resolve on controllers report is not transient', async () => {
  class AppController {}
  describeClass(AppController, {})
  class LazyController {}
  describeClass(LazyController, {})
  class LazyMod {}
  Module({ controllers: [LazyController] })(LazyMod)
  const loadLazy = async () => LazyMod
  class RootMod {}
  Module({ controllers: [AppController], lazyModules: [loadLazy] })(RootMod)

  const container = await start(RootMod)
  try {
    await assert.rejects(() => container.resolve(AppController), /is not transient/)
    const lazyRef = await container.load(loadLazy)
    await assert.rejects(() => lazyRef.resolve(LazyController), /is not transient/)
  } finally {
    await container.close()
  }
})

test('typeIdFor strips Windows drive and virtual: prefixes while preserving structural type colons', () => {
  assert.equal(typeIdFor('C:/src/clock.ts:IClock').name, 'IClock')
  assert.equal(typeIdFor('virtual:di/clock.ts:IClock').name, 'IClock')
  assert.equal(typeIdFor('src/fn.ts:Fn<(x:string)=>void>').name, 'Fn<(x:string)=>void>')
})

test('LazyModuleLoader satisfies ClassToken for Container.getClass and ModuleRef.getClass', async () => {
  class LazyM {}
  Module({})(LazyM)
  const loadLazy = async () => LazyM
  class RootMod {}
  Module({ lazyModules: [loadLazy] })(RootMod)

  const container = await start(RootMod)
  try {
    const loader = container.getClass(LazyModuleLoader)
    assert.ok(loader instanceof LazyModuleLoader)
    const ref = await loader.load(loadLazy)
    assert.ok(ref.getClass(LazyModuleLoader, { strict: false }) instanceof LazyModuleLoader)
  } finally {
    await container.close()
  }
})

test('takeTables rejects closing/closed containers and stale Taken handles', async () => {
  class Svc {
    readonly v = 1
  }
  describeClass(Svc, {})
  class RootMod {}
  Module({ providers: [Svc] })(RootMod)

  const c1 = await start(RootMod)
  const t1 = takeTables(c1)
  const t2 = takeTables(c1)
  // t1 is invalidated by newer t2
  assert.throws(() => t1.detach(), /stale or already-detached/)
  // t2 detaches and adopts; neither t1 nor t2 can clobber shared state
  const live = t2.detach()
  t2.adopt(live, () => undefined)
  assert.throws(() => t1.detach(), /stale or already-detached/)
  assert.throws(() => t2.detach(), /stale or already-detached/)
  await c1.close()

  // Closing / closed container refuses takeTables() and pre-close Taken.detach()
  const c2 = await start(RootMod)
  const preClose = takeTables(c2)
  await c2.close()
  assert.throws(() => preClose.detach(), /closing or closed/)
  assert.throws(() => takeTables(c2), /closing or closed/)
})
