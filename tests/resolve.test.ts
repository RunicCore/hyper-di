//! level: checked
// Container.resolve (T-1764): a new instance of a transient provider for the caller, with a value that the caller supplies.
// Decorators are plain calls (Node's type stripping has no decorator syntax), and describeClass is written by hand the way the build writes it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Injectable, Module, Scope, StartError, describeClass, isClassToken, start } from '../src/index.ts'

const ID = Symbol('id')

class Shared {}
describeClass(Shared, { params: [] })

class Leaf {
  readonly id: string
  constructor(id: string) {
    this.id = id
  }
}
describeClass(Leaf, { params: [ID] })
Injectable({ scope: Scope.TRANSIENT })(Leaf)

class Branch {
  readonly leaf: Leaf
  readonly shared: Shared
  readonly id: string
  constructor(leaf: Leaf, shared: Shared, id: string) {
    this.leaf = leaf
    this.shared = shared
    this.id = id
  }
}
describeClass(Branch, { params: [Leaf, Shared, ID] })
Injectable({ scope: Scope.TRANSIENT })(Branch)

class Pair {
  readonly first: Leaf
  readonly second: Leaf
  constructor(first: Leaf, second: Leaf) {
    this.first = first
    this.second = second
  }
}
describeClass(Pair, { params: [Leaf, Leaf] })
Injectable({ scope: Scope.TRANSIENT })(Pair)

class Boom {
  constructor() {
    throw new Error('boom')
  }
}
describeClass(Boom, { params: [] })
Injectable({ scope: Scope.TRANSIENT })(Boom)

class Root {}
Module({ providers: [Shared, Leaf, Branch, Pair, Boom] })(Root)

test('resolve makes a new instance for each call, with the supplied value, and a transient parameter gets its own instance', async () => {
  // protects: T-1764 the trap: a transient that asks for a transient; each one is its own object and sees the supplied value
  const container = await start(Root, { supplied: [ID] })
  const first = await container.resolve<Branch>(Branch, new Map([[ID, 'a']]))
  const second = await container.resolve<Branch>(Branch, new Map([[ID, 'b']]))

  assert.notEqual(first, second)
  assert.notEqual(first.leaf, second.leaf)
  assert.deepEqual([first.id, first.leaf.id, second.id, second.leaf.id], ['a', 'a', 'b', 'b'])
  assert.equal(first.shared, container.get(Shared))
  assert.equal(second.shared, first.shared)
  await container.close()
})

test('two parameters of one transient class get two instances', async () => {
  // protects: T-1764 the trap: a transient is made again for each ask, also inside one resolve
  const container = await start(Root, { supplied: [ID] })
  const pair = await container.resolve<Pair>(Pair, new Map([[ID, 'a']]))

  assert.notEqual(pair.first, pair.second)
  assert.deepEqual([pair.first.id, pair.second.id], ['a', 'a'])
  await container.close()
})

test('resolve refuses a singleton, a supplied token that start did not name, and a constructor that throws, each by name', async () => {
  // protects: T-1764 a caller that asks for the wrong thing is told which, and a failing constructor rejects with its path
  const container = await start(Root, { supplied: [ID] })

  await assert.rejects(container.resolve(Shared), /Shared is not transient/)
  await assert.rejects(container.resolve(Leaf, new Map([[Symbol('other'), 'x']])), /Symbol\(other\) is not in the supplied tokens/)
  await assert.rejects(container.resolve(Boom), (error) => error instanceof StartError && /constructor of Boom threw: Error: boom/.test(error.message))
  assert.throws(() => container.get(Leaf), /Leaf is transient/)
  await container.close()
})

test('a singleton that asks for a supplied token fails the start by name', async () => {
  // protects: T-1764 a value that only a resolve call gives never reaches a singleton as undefined
  class Greedy {
    readonly id: string
    constructor(id: string) {
      this.id = id
    }
  }
  describeClass(Greedy, { params: [ID] })
  class Bad {}
  Module({ providers: [Greedy] })(Bad)

  await assert.rejects(start(Bad, { supplied: [ID] }), (error) => error instanceof StartError && /Symbol\(id\) is supplied by the caller of Container\.resolve/.test(error.message))
})

class LazyLeaf {
  readonly id: string
  readonly shared: Shared
  constructor(id: string, shared: Shared) {
    this.id = id
    this.shared = shared
  }
}
describeClass(LazyLeaf, { params: [ID, Shared] })
Injectable({ scope: Scope.TRANSIENT })(LazyLeaf)
class LazySingle {}
describeClass(LazySingle, { params: [] })
class SharedModule {}
Module({ providers: [Shared], exports: [Shared] })(SharedModule)
class LazyModule {}
Module({ imports: [SharedModule], providers: [LazyLeaf, LazySingle] })(LazyModule)
class LazyRoot {}
const lazySource = () => LazyModule
Module({ imports: [SharedModule], lazyModules: [lazySource] })(LazyRoot)

test('a lazy module resolves its own transient provider with a supplied value, from the root instances, and refuses what resolve cannot give', async () => {
  // protects: T-1767 ModuleRef.resolve has the contract of Container.resolve, in the scope of the lazy module
  const container = await start(LazyRoot, { supplied: [ID] })
  const ref = await container.load(lazySource)
  const first = await ref.resolve<LazyLeaf>(LazyLeaf, new Map([[ID, 'a']]))
  const second = await ref.resolve<LazyLeaf>(LazyLeaf, new Map([[ID, 'b']]))
  assert.deepEqual([first.id, second.id], ['a', 'b'])
  assert.notEqual(first, second)
  assert.equal(first.shared, container.get(Shared))
  await assert.rejects(ref.resolve(LazySingle), /LazySingle is not transient/)
  await assert.rejects(ref.resolve(LazyLeaf, new Map([[Symbol('other'), 1]])), /is not in the supplied tokens of start\(\)/)
})

test('class-token lookup narrows via instanceof, accepts subclasses, throws TypeError on mismatch, and keeps non-class tokens working', async () => {
  // protects: T-3997 class-token lookup uses instanceof narrowing (v.classProved in HyperTS strict mode) and rejects mismatched values cleanly
  class BaseService {
    readonly label = 'base'
  }
  class SubService extends BaseService {
    readonly sub = true
  }
  class BadSingleton {
    readonly tag = 'singleton'
  }
  class BadTransient {
    readonly tag = 'transient'
  }
  describeClass(BaseService, { params: [] })
  describeClass(SubService, { params: [] })
  describeClass(BadSingleton, { params: [] })
  describeClass(BadTransient, { params: [] })
  const STR_TOKEN = 'PLAIN_VALUE'
  const SYM_TOKEN = Symbol('plain')
  assert.equal(isClassToken(BaseService), true)
  assert.equal(isClassToken(STR_TOKEN), false)
  assert.equal(isClassToken(SYM_TOKEN), false)

  class CheckModule {}
  Module({
    providers: [
      { provide: BaseService, useClass: SubService },
      { provide: BadSingleton, useValue: { notAnInstance: true } },
      { provide: BadTransient, scope: Scope.TRANSIENT, useFactory: () => ({ notAnInstance: true }) },
      { provide: STR_TOKEN, useValue: 42 },
      { provide: SYM_TOKEN, useValue: 'ok' },
    ],
  })(CheckModule)

  const container = await start(CheckModule)
  const svc = container.get<BaseService>(BaseService)
  assert.ok(svc instanceof BaseService)
  assert.ok(svc instanceof SubService)
  assert.equal(svc.label, 'base')
  assert.equal(container.get<number>(STR_TOKEN), 42)
  assert.equal(container.get<string>(SYM_TOKEN), 'ok')
  assert.throws(() => container.get<BadSingleton>(BadSingleton), (error) => error instanceof TypeError && /did not produce an instance of BadSingleton/.test(error.message))
  await assert.rejects(container.resolve<BadTransient>(BadTransient), (error) => error instanceof TypeError && /did not produce an instance of BadTransient/.test(error.message))
  await container.close()
})

test('getClass and resolveClass on Container and ModuleRef narrow class tokens via instanceof and reject non-instances', async () => {
  // protects: wave6-di-sealing cast-free ClassToken lookup on Container and ModuleRef preserves sealed classes and throws TypeError on non-instances
  class BaseSvc {
    readonly kind = 'base'
  }
  class SubSvc extends BaseSvc {
    readonly extra = 1
  }
  class BadVal {}
  class LazyBadVal {}
  describeClass(BaseSvc, { params: [] })
  describeClass(SubSvc, { params: [] })
  describeClass(BadVal, { params: [] })
  describeClass(LazyBadVal, { params: [] })

  class LazyClassModule {}
  Module({
    imports: [SharedModule],
    providers: [LazyLeaf, LazySingle, { provide: LazyBadVal, useValue: { fake: true } }],
  })(LazyClassModule)
  const loadLazyClass = () => LazyClassModule

  class ClassRootModule {}
  Module({
    imports: [SharedModule],
    providers: [
      { provide: BaseSvc, useClass: SubSvc },
      { provide: BadVal, useValue: { fake: true } },
      Leaf,
    ],
    lazyModules: [loadLazyClass],
  })(ClassRootModule)

  const container = await start(ClassRootModule, { supplied: [ID] })
  const svc = container.getClass(BaseSvc)
  assert.ok(svc instanceof SubSvc)
  assert.equal(svc.kind, 'base')

  const leaf = await container.resolveClass(Leaf, new Map([[ID, 'cls']]))
  assert.ok(leaf instanceof Leaf)
  assert.equal(leaf.id, 'cls')

  assert.throws(() => container.getClass(BadVal), (error) => error instanceof TypeError && /did not produce an instance of BadVal/.test(error.message))

  const ref = await container.load(loadLazyClass)
  assert.ok(ref.getClass(LazySingle) instanceof LazySingle)
  assert.equal(ref.getClass(Shared, { strict: false }), container.getClass(Shared))
  assert.throws(() => ref.getClass(LazyBadVal), (error) => error instanceof TypeError && /did not produce an instance of LazyBadVal/.test(error.message))

  const lazyLeaf = await ref.resolveClass(LazyLeaf, new Map([[ID, 'lazy-cls']]))
  assert.ok(lazyLeaf instanceof LazyLeaf)
  assert.equal(lazyLeaf.id, 'lazy-cls')
  assert.equal(lazyLeaf.shared, container.getClass(Shared))
  await container.close()
})
