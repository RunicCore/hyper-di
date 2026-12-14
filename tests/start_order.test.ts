// Constructors: a provider is made after every provider it asks for, and no dependant sees a promise. The order of independent constructors is the schedule of
// create.ts, not a NestJS promise (NestJS's own order falls out of its await counts), so it is not asserted here.
// Hooks: the expected orders are what NestJS 11 prints for the same module trees (read from a probe app with createApplicationContext and app.init()):
// per module, deepest module first, a global module before all, all onModuleInit before any onApplicationBootstrap.
// Decorators are plain calls (Node's type stripping has no decorator syntax), and describeClass is written by hand the way the build writes it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Global, Inject, Injectable, Module, ModuleGraphError, OnApplicationBootstrap, OnModuleInit, Scope, StartError, describeClass, start } from '../src/index.ts'
import type { ScopeValue, Token, TypeId } from '../src/index.ts'

interface PartOptions {
  readonly params?: readonly Token[]
  readonly init?: boolean
  readonly boot?: boolean
  readonly scope?: ScopeValue
}

function pick<T>(box: Record<string, T>, name: string): T {
  const cls = box[name]
  if (cls === undefined) throw new Error(`missing class ${name}`)
  return cls
}

/** A class that logs its name when constructed and `init NAME` / `boot NAME` from its hooks, and keeps the arguments it was given. */
function part(log: string[], name: string, options: PartOptions = {}) {
  // A hook method exists only on the class that the options ask for, so the class is picked here: the compiled class has no prototype to add a method to afterwards.
  class Part {
    readonly args: unknown[]
    constructor(...args: unknown[]) {
      log.push(name)
      this.args = args
    }
  }
  const cls =
    options.init === true
      ? options.boot === true
        ? pick({ [name]: class extends Part { onModuleInit() { log.push(`init ${name}`) } onApplicationBootstrap() { log.push(`boot ${name}`) } } }, name)
        : pick({ [name]: class extends Part { onModuleInit() { log.push(`init ${name}`) } } }, name)
      : options.boot === true
        ? pick({ [name]: class extends Part { onApplicationBootstrap() { log.push(`boot ${name}`) } } }, name)
        : pick({ [name]: class extends Part {} }, name)
  const provides: Token[] = []
  if (options.init === true) provides.push(OnModuleInit)
  if (options.boot === true) provides.push(OnApplicationBootstrap)
  describeClass(cls, { params: options.params ?? [], provides })
  if (options.scope !== undefined) Injectable({ scope: options.scope })(cls)
  return cls
}

const later = <T>(value: T): Promise<T> => new Promise((resolve) => setImmediate(() => resolve(value)))

const hooksOf = (log: string[]) => log.filter((line) => line.startsWith('init ') || line.startsWith('boot '))

test('hooks run per module, deepest module first, and all onModuleInit before any onApplicationBootstrap', async () => {
  // protects: T-2008 hook order of NestJS: deepest module first, the root last; init before bootstrap
  const log: string[] = []
  const C1 = part(log, 'C1', { init: true, boot: true })
  const C2 = part(log, 'C2', { init: true, boot: true })
  const A1 = part(log, 'A1', { init: true, boot: true })
  const A2 = part(log, 'A2', { init: true, boot: true })
  const B1 = part(log, 'B1', { init: true, boot: true })
  const B2 = part(log, 'B2', { init: true, boot: true })
  const R1 = part(log, 'R1', { init: true, boot: true })
  const R2 = part(log, 'R2', { init: true, boot: true })
  const C = part(log, 'C', { init: true })
  const A = part(log, 'A', { init: true })
  const B = part(log, 'B', { init: true })
  const Root = part(log, 'Root', { init: true })
  Module({ providers: [C1, C2] })(C)
  Module({ imports: [C], providers: [A1, A2] })(A)
  Module({ providers: [B1, B2] })(B)
  Module({ imports: [A, B], providers: [R1, R2] })(Root)

  await start(Root)

  assert.deepEqual(hooksOf(log), [
    ...['init C1', 'init C2', 'init C', 'init A1', 'init A2', 'init A', 'init B1', 'init B2', 'init B', 'init R1', 'init R2', 'init Root'],
    ...['boot C1', 'boot C2', 'boot A1', 'boot A2', 'boot B1', 'boot B2', 'boot R1', 'boot R2'],
  ])
})

test('a module imported twice takes the depth of its deeper import', async () => {
  // protects: T-2008 NestJS relinks a module that is met again under the deeper parent: X is at depth 3 through A, not 2 through the root
  const log: string[] = []
  const px = part(log, 'px', { init: true })
  const pa = part(log, 'pa', { init: true })
  const pr = part(log, 'pr', { init: true })
  const X = part(log, 'X')
  Module({ providers: [px] })(X)
  const A = part(log, 'A')
  Module({ imports: [X], providers: [pa] })(A)
  const Root = part(log, 'Root')
  Module({ imports: [A, X], providers: [pr] })(Root)

  await start(Root)

  assert.deepEqual(hooksOf(log), ['init px', 'init pa', 'init pr'])
})

test('the hooks of a global module run before all others', async () => {
  // protects: T-2008 NestJS gives a global module the greatest distance
  const log: string[] = []
  const pg = part(log, 'pg', { init: true })
  const pa = part(log, 'pa', { init: true })
  const pb = part(log, 'pb', { init: true })
  const pc = part(log, 'pc', { init: true })
  const G = part(log, 'G')
  Module({ providers: [pg] })(G)
  Global()(G)
  const C = part(log, 'C')
  Module({ providers: [pc] })(C)
  const A = part(log, 'A')
  Module({ imports: [C], providers: [pa] })(A)
  const B = part(log, 'B')
  Module({ providers: [pb] })(B)
  const Root = part(log, 'Root')
  Module({ imports: [A, B, G] })(Root)

  await start(Root)

  assert.deepEqual(hooksOf(log), ['init pg', 'init pc', 'init pa', 'init pb'])
})

test('a provider is made after every provider it asks for, in a deeper module, a later place of the list or through a chain', async () => {
  // protects: T-2008 a constructor never runs before the providers it asks for exist, and gets them, not undefined
  const log: string[] = []
  const C1 = part(log, 'C1')
  const C = part(log, 'C')
  Module({ providers: [C1], exports: [C1] })(C)
  const A = part(log, 'A')
  Module({ imports: [C], exports: [C] })(A)
  const P3 = part(log, 'P3')
  const P2 = part(log, 'P2', { params: [P3] })
  const P1 = part(log, 'P1', { params: [P2, C1] })
  const Root = part(log, 'Root')
  Module({ imports: [A], providers: [P1, P2, P3] })(Root)

  const container = await start(Root)

  const before = (first: string, second: string) => assert.ok(log.indexOf(first) >= 0 && log.indexOf(first) < log.indexOf(second), `${first} before ${second} in ${log.join(', ')}`)
  before('C1', 'P1')
  before('P3', 'P2')
  before('P2', 'P1')
  const p1 = container.get(P1) as InstanceType<typeof P1>
  assert.equal(p1.args[0], container.get(P2))
  assert.equal(p1.args[1], container.get(C1))
})

test('forRootAsync: a constructor and a hook see the settled value of a chain of async factories, never a promise', async () => {
  // protects: T-2008 the trap: no constructor and no hook runs on a pending async factory
  const log: string[] = []
  const SEED = Symbol('seed')
  const OPTIONS = Symbol('options')
  class SeedModule {}
  Module({ providers: [{ provide: SEED, useFactory: () => later('seed-1') }], exports: [SEED] })(SeedModule)
  class DbModule {
    static forRootAsync(options: { imports: unknown[]; useFactory: (...args: never[]) => unknown; inject: Token[] }) {
      return { module: DbModule, imports: options.imports, providers: [{ provide: OPTIONS, useFactory: options.useFactory, inject: options.inject }], exports: [OPTIONS] }
    }
  }
  Module({})(DbModule)
  class Repo {
    readonly options: { url: string }
    constructor(options: { url: string }) {
      this.options = options
      log.push(`new Repo ${options.url}`)
    }
    onModuleInit() {
      log.push(`init Repo ${this.options.url}`)
    }
  }
  Inject(OPTIONS)(Repo, undefined, 0)
  describeClass(Repo, { params: [OPTIONS], provides: [OnModuleInit] })
  class AppModule {}
  const seen: unknown[] = []
  Module({
    imports: [
      DbModule.forRootAsync({
        imports: [SeedModule],
        useFactory: async (seed: string) => {
          seen.push(seed)
          return later({ url: `db://${seed}` })
        },
        inject: [SEED],
      }),
    ],
    providers: [Repo],
  })(AppModule)

  await start(AppModule)

  assert.deepEqual(seen, ['seed-1'])
  assert.deepEqual(log, ['new Repo db://seed-1', 'init Repo db://seed-1'])
})

test('an async factory runs beside the other providers: one that does not ask for it is made before it settles', async () => {
  // protects: T-2008 creation does not wait for each async factory in turn: two slow factories must cost the longer one, not the sum
  const log: string[] = []
  const SLOW = Symbol('slow')
  const Independent = part(log, 'Independent')
  const Dependent = part(log, 'Dependent', { params: [SLOW] })
  class AppModule {}
  Module({
    providers: [
      Dependent,
      Independent,
      {
        provide: SLOW,
        useFactory: async () => {
          await later(null)
          log.push('slow settled')
          return 1
        },
      },
    ],
  })(AppModule)

  await start(AppModule)

  assert.deepEqual(log, ['Independent', 'slow settled', 'Dependent'])
})

test('Scope.TRANSIENT gives a new instance for each injection, and a default provider stays one', async () => {
  // protects: T-2008 transient is one instance per ask; its hooks run after the others of the module, as in NestJS
  const log: string[] = []
  const Shared = part(log, 'Shared')
  const Fresh = part(log, 'Fresh', { init: true, scope: Scope.TRANSIENT })
  const U1 = part(log, 'U1', { params: [Fresh, Shared], init: true })
  const U2 = part(log, 'U2', { params: [Fresh, Shared] })
  const Root = part(log, 'Root')
  Module({ providers: [U1, U2, Fresh, Shared] })(Root)

  const container = await start(Root)

  const u1 = container.get(U1) as InstanceType<typeof U1>
  const u2 = container.get(U2) as InstanceType<typeof U2>
  assert.notEqual(u1.args[0], u2.args[0])
  assert.equal(u1.args[1], u2.args[1])
  assert.equal(log.filter((line) => line === 'Fresh').length, 2)
  assert.equal(log.filter((line) => line === 'Shared').length, 1)
  assert.deepEqual(hooksOf(log), ['init U1', 'init Fresh', 'init Fresh'])
})

test('useValue, useClass, useFactory and useExisting all inject, and an alias neither makes a second instance nor a second hook call', async () => {
  // protects: T-2008 the four provider forms; an alias is the same instance and gets its hook once
  const log: string[] = []
  const VALUE = Symbol('value')
  const FACTORY = Symbol('factory')
  const ALIAS = Symbol('alias')
  const IMPL = Symbol('impl')
  const Target = part(log, 'Target', { init: true })
  const Impl = part(log, 'Impl')
  const Consumer = part(log, 'Consumer', { params: [VALUE, IMPL, FACTORY, ALIAS] })
  const Root = part(log, 'Root')
  const value = { fixed: true }
  Module({
    providers: [
      { provide: ALIAS, useExisting: Target },
      { provide: VALUE, useValue: value },
      { provide: IMPL, useClass: Impl },
      { provide: FACTORY, useFactory: (v: { fixed: boolean }) => ({ from: v.fixed }), inject: [VALUE] },
      Target,
      Consumer,
    ],
  })(Root)

  const container = await start(Root)

  const consumer = container.get(Consumer) as InstanceType<typeof Consumer>
  assert.equal(consumer.args[0], value)
  assert.ok(consumer.args[1] instanceof Impl)
  assert.deepEqual(consumer.args[2], { from: true })
  assert.equal(consumer.args[3], container.get(Target))
  assert.equal(log.filter((line) => line === 'Target').length, 1)
  assert.equal(log.filter((line) => line === 'init Target').length, 1)
})

test('an instance that has a then method is injected as the instance, not unwrapped', async () => {
  // protects: T-2008 awaiting a created instance would call its then method and hand the asker whatever then resolves
  class Thenable {
    then(resolve: (value: string) => void) {
      resolve('unwrapped')
    }
  }
  describeClass(Thenable, {})
  const log: string[] = []
  const Use = part(log, 'Use', { params: [Thenable] })
  class AppModule {}
  Module({ providers: [Thenable, Use] })(AppModule)

  const container = await start(AppModule)

  assert.ok((container.get(Use) as InstanceType<typeof Use>).args[0] instanceof Thenable)
  assert.ok(container.get(Thenable) instanceof Thenable)
})

test('an instance with a then method is not unwrapped when a sibling dependency is async', async () => {
  // protects: T-2008 awaiting async sibling dependencies must not pass a boxed thenable instance through Promise assimilation
  class Thenable {
    then(resolve: (value: string) => void) {
      resolve('unwrapped')
    }
  }
  describeClass(Thenable, {})
  const ASYNC_DEP = Symbol('async-dep')
  const log: string[] = []
  const Use = part(log, 'Use', { params: [Thenable, ASYNC_DEP] })
  class AppModule {}
  Module({
    providers: [Thenable, { provide: ASYNC_DEP, useFactory: () => later('ready') }, Use]
  })(AppModule)

  const container = await start(AppModule)

  const used = container.get(Use) as InstanceType<typeof Use>
  assert.ok(used.args[0] instanceof Thenable)
  assert.equal(used.args[1], 'ready')
})

test('a graph problem stops the start before any constructor runs', async () => {
  // protects: T-2008 the start runs the graph check first, and nothing is created when it fails
  const log: string[] = []
  class Missing {}
  const Fine = part(log, 'Fine')
  const Needs = part(log, 'Needs', { params: [Missing] })
  const Root = part(log, 'Root')
  Module({ providers: [Fine, Needs] })(Root)

  await assert.rejects(start(Root), ModuleGraphError)

  assert.deepEqual(log, [])
})

/** Runs a start that must fail with a StartError, and returns it. */
async function startFailure(root: Function): Promise<StartError> {
  const error = await start(root).then(
    () => assert.fail('the start must fail'),
    (caught: unknown) => caught,
  )
  assert.ok(error instanceof StartError)
  return error
}

test('a failing constructor is a start error with its path and cause, and no later provider is made', async () => {
  // protects: T-2008 a start failure names where it happened and stops the start
  const boom = new Error('boom')
  const log: string[] = []
  class Mailer {
    constructor() {
      throw boom
    }
  }
  describeClass(Mailer, {})
  const After = part(log, 'After')
  class Feature {}
  Module({ providers: [Mailer, After] })(Feature)
  const Root = part(log, 'Root')
  Module({ imports: [Feature] })(Root)

  const error = await startFailure(Root)

  assert.deepEqual(error.path, ['Root', 'Feature', 'Mailer', 'constructor'])
  assert.equal(error.cause, boom)
  assert.deepEqual(log, ['Root'])
})

test('a failing async factory is a start error with its path and cause, and a provider that asks for it is not made', async () => {
  // protects: T-2008 a rejected factory is one start error, not an unhandled rejection or a constructor that gets undefined
  const boom = new Error('boom')
  const FACTORY = Symbol('factory')
  const log: string[] = []
  const After = part(log, 'After', { params: [FACTORY] })
  class Feature {}
  Module({
    providers: [
      {
        provide: FACTORY,
        useFactory: async () => {
          await later(null)
          throw boom
        },
      },
      After,
    ],
  })(Feature)
  const Root = part(log, 'Root')
  Module({ imports: [Feature] })(Root)

  const error = await startFailure(Root)

  assert.deepEqual(error.path, ['Root', 'Feature', 'Symbol(factory)', 'factory'])
  assert.equal(error.cause, boom)
  assert.deepEqual(log, ['Root'])
})

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

/** Runs `run`, then lets the event loop turn twice, and returns each rejection that nobody handled meanwhile. */
async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = []
  const listener = (reason: unknown): void => void seen.push(reason)
  process.on('unhandledRejection', listener)
  try {
    await run()
    await later(null)
    await later(null)
  } finally {
    process.off('unhandledRejection', listener)
  }
  return seen
}

test('after a start failed, a slow factory that settles later makes no provider that asked for it', async () => {
  // protects: T-2109 a factory that is still running when another provider fails must not start the providers that wait for it
  const boom = new Error('boom')
  const SLOW = Symbol('slow')
  const log: string[] = []
  const slow = deferred<string>()
  const AsksClass = part(log, 'AsksClass', { params: [SLOW] })
  class AppModule {}
  Module({
    providers: [
      { provide: SLOW, useFactory: () => slow.promise },
      AsksClass,
      { provide: 'ASKS_FACTORY', useFactory: (value: string) => void log.push(`factory got ${value}`), inject: [SLOW] },
      {
        provide: 'FAST_FAIL',
        useFactory: () => {
          throw boom
        },
      },
    ],
  })(AppModule)

  const error = await startFailure(AppModule)
  slow.resolve('late')
  await later(null)
  await later(null)

  assert.equal(error.cause, boom)
  assert.deepEqual(error.path, ['AppModule', '"FAST_FAIL"', 'factory'])
  assert.deepEqual(log, [])
})

test('after a start failed, a slow factory that fails later is no unhandled rejection and the start error stays the first one', async () => {
  // protects: T-2109 the failure of a factory that was still running is a second failure of a start that already failed, not a new error
  const first = new Error('first')
  const late = new Error('late')
  const slow = deferred<string>()
  class AppModule {}
  Module({
    providers: [
      { provide: 'SLOW', useFactory: () => slow.promise },
      {
        provide: 'FAST_FAIL',
        useFactory: () => {
          throw first
        },
      },
    ],
  })(AppModule)
  let error: StartError | undefined

  const unhandled = await unhandledDuring(async () => {
    error = await startFailure(AppModule)
    slow.reject(late)
  })

  assert.equal(error?.cause, first)
  assert.deepEqual(unhandled, [])
})

test('a factory that a provider asks for before a failing provider is no unhandled rejection when it fails later', async () => {
  // protects: T-2109 a factory that starts for an asker whose next ask throws is still waited for by the start
  const first = new Error('first')
  const slow = deferred<string>()
  class Broken {
    constructor() {
      throw first
    }
  }
  describeClass(Broken, {})
  const Asker = part([], 'Asker', { params: ['SLOW', Broken] })
  class AppModule {}
  Module({ providers: [Asker, { provide: 'SLOW', useFactory: () => slow.promise }, Broken] })(AppModule)
  let error: StartError | undefined

  const unhandled = await unhandledDuring(async () => {
    error = await startFailure(AppModule)
    slow.reject(new Error('late'))
  })

  assert.equal(error?.cause, first)
  assert.deepEqual(unhandled, [])
})

test('a failing hook is a start error with its path and cause, and no later hook runs', async () => {
  // protects: T-2008 a failed onModuleInit must not be followed by the bootstrap hooks of a half-started program
  const boom = new Error('boom')
  const log: string[] = []
  class Cache {
    onModuleInit() {
      throw boom
    }
  }
  describeClass(Cache, { provides: [OnModuleInit] })
  const After = part(log, 'After', { boot: true })
  class Feature {}
  Module({ providers: [Cache, After] })(Feature)
  const Root = part(log, 'Root')
  Module({ imports: [Feature] })(Root)

  const error = await startFailure(Root)

  assert.deepEqual(error.path, ['Root', 'Feature', 'Cache', 'onModuleInit'])
  assert.equal(error.cause, boom)
  assert.deepEqual(hooksOf(log), [])
})

test('the result of a factory that has a hook method but no hook interface is a start error that names the provider', async () => {
  // protects: T-2008 R-55: a factory result is read at run time; its hook is refused, not skipped (a class is refused by the graph check)
  const POOL = Symbol('pool')
  let called = false
  class AppModule {}
  Module({
    providers: [
      {
        provide: POOL,
        useFactory: () => ({
          onModuleInit() {
            called = true
          },
        }),
      },
    ],
  })(AppModule)

  const error = await startFailure(AppModule)

  assert.deepEqual(error.path, ['AppModule', 'Symbol(pool)', 'onModuleInit'])
  assert.match(error.message, /The factory result of Symbol\(pool\) has an onModuleInit method, but its class does not implement OnModuleInit/)
  assert.equal(called, false)
})

test('a hook method on a class, a module class or a useClass provider that does not implement the hook interface is refused before any constructor runs', async () => {
  // protects: T-2008 R-55: NestJS calls any onModuleInit method; here a hook is called through its interface, so a class without it is refused, not skipped
  const log: string[] = []
  const DB = Symbol('db')
  class Forgetful {
    constructor() {
      log.push('Forgetful')
    }
    onModuleInit() {}
  }
  describeClass(Forgetful, {})
  class Pool {
    constructor() {
      log.push('Pool')
    }
    onApplicationBootstrap() {}
  }
  describeClass(Pool, {})
  class FeatureModule {
    constructor() {
      log.push('FeatureModule')
    }
    onModuleInit() {}
  }
  Module({})(FeatureModule)
  const Other = part(log, 'Other', { init: true })
  class AppModule {}
  Module({ imports: [FeatureModule], providers: [Forgetful, { provide: DB, useClass: Pool }, Other] })(AppModule)

  let caught: unknown
  await start(AppModule).catch((error: unknown) => (caught = error))

  assert.ok(caught instanceof ModuleGraphError)
  assert.deepEqual(
    caught.problems.map((problem) => `${problem.kind}: ${problem.path.join(' > ')}`),
    ['refused: AppModule > Forgetful > onModuleInit', 'refused: AppModule > Symbol(db) > onApplicationBootstrap', 'refused: AppModule > FeatureModule > onModuleInit'],
  )
  assert.match(caught.problems[0]?.message ?? '', /Forgetful has an onModuleInit method but does not implement OnModuleInit.*Fix: add OnModuleInit to its implements clause/)
  assert.deepEqual(log, [])
})

test('a useClass provider bound to a type its class does not offer is refused with the token and the class, with the other graph errors, before any constructor runs', async () => {
  // protects: T-2108 a provider bound to a type it cannot offer fails at start, not at the first use; one report for the whole graph
  const log: string[] = []
  const IClock: TypeId = { name: 'IClock' }
  const Shared = part(log, 'Shared')
  const Stranger = part(log, 'Stranger')
  const Lonely = part(log, 'Lonely', { params: [Symbol('nobody')] })
  class AppModule {}
  Module({ providers: [{ provide: IClock, useClass: Stranger }, { provide: Shared, useClass: Stranger }, Lonely] })(AppModule)

  let caught: unknown
  await start(AppModule).catch((error: unknown) => (caught = error))

  assert.ok(caught instanceof ModuleGraphError)
  assert.deepEqual(
    caught.problems.map((problem) => `${problem.kind}: ${problem.path.join(' > ')}`),
    ['invalid: AppModule > IClock', 'invalid: AppModule > Shared', 'missing: AppModule > Lonely > parameter 0 (Symbol(nobody))'],
  )
  assert.match(caught.problems[0]?.message ?? '', /IClock is bound to the class Stranger, which does not offer it/)
  assert.match(caught.problems[1]?.message ?? '', /Shared is bound to the class Stranger, which does not offer it/)
  assert.deepEqual(log, [])
})

test('get gives the one instance of a controller, by its class, as app.get of NestJS does', async () => {
  const log: string[] = []
  const Ctrl = part(log, 'Ctrl')
  class AppModule {}
  Module({ controllers: [Ctrl] })(AppModule)

  const container = await start(AppModule)

  assert.ok(container.get(Ctrl) instanceof Ctrl)
  assert.equal(container.get(Ctrl), container.get(Ctrl))
  assert.deepEqual(log, ['Ctrl'])
  await container.close()
})
