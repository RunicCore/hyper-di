//! level: checked
// Lazy modules (T-2009): the start check walks every module that a `lazyModules` list names, `load` builds the module in a child scope of the root, and the
// root providers that a lazy provider asks for are the root's own objects. Decorators are plain calls and describeClass is written by hand, as the build writes it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Global, Injectable, LazyModuleLoader, Module, ModuleGraphError, OnApplicationBootstrap, OnModuleInit, Scope, StartError, describeClass, start } from '../src/index.ts'
import { LazyCallerGone, portAttach, serveLoads, startWithHostPort } from '../src/internal.ts'
import { checkStart } from '../src/start.ts'
import type { DynamicModule, GraphProblem, LazyModuleSource, Token } from '../src/index.ts'
import type { LazyLoadReceiver, LazyLoadRequest, LazyLoadSender, LazyPort } from '../src/internal.ts'

interface PartOptions {
  readonly params?: readonly Token[]
  readonly init?: boolean
  readonly boot?: boolean
  /** Throws from the constructor while this returns true. */
  readonly failWhile?: () => boolean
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
      if (options.failWhile?.() === true) throw new Error(`${name} cannot start`)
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
  return cls
}

/** A module class with metadata (and a constructor that logs, so that `init` and `boot` hooks can be put on it). */
function moduleOf(log: string[], name: string, metadata: Parameters<typeof Module>[0], options: PartOptions = {}) {
  const cls = part(log, name, options)
  Module(metadata)(cls)
  return cls
}

const problemsOf = async (run: Promise<unknown>): Promise<readonly GraphProblem[]> => {
  const error = await run.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  assert.ok(error instanceof ModuleGraphError, `expected ModuleGraphError, got ${String(error)}`)
  return error.problems
}

/** A root that imports the module with one shared provider, and lists the lazy module whose provider asks for it. */
function rootWithSharedAndLazy(log: string[]) {
  const Shared = part(log, 'Shared')
  const LazyService = part(log, 'LazyService', { params: [Shared] })
  const SharedModule = moduleOf(log, 'SharedModule', { providers: [Shared], exports: [Shared] })
  const LazyModule = moduleOf(log, 'LazyModule', { imports: [SharedModule], providers: [LazyService] })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { imports: [SharedModule], lazyModules: [loadLazy] })
  return { Shared, LazyService, loadLazy, Root }
}

test('a lazy provider that asks for a root singleton gets the root object itself and constructs it once', async () => {
  const log: string[] = []
  const { Shared, LazyService, loadLazy, Root } = rootWithSharedAndLazy(log)
  const container = await start(Root)
  assert.equal(log.filter((line) => line === 'Shared').length, 1)
  const fromRoot = container.get<InstanceType<typeof Shared>>(Shared)

  const lazy = await container.get<LazyModuleLoader>(LazyModuleLoader).load(loadLazy)

  assert.equal(lazy.get<InstanceType<typeof LazyService>>(LazyService).args[0], fromRoot)
  assert.equal(log.filter((line) => line === 'Shared').length, 1)
  assert.equal(log.filter((line) => line === 'LazyService').length, 1)
})

test('a lazy module with a missing provider stops the start before any constructor runs, with the root problems beside it', async () => {
  // protects: T-2009 the start check must walk lazy graphs (a lazy module that the check skips fails at the first request), and report with the root problems at once
  const log: string[] = []
  const RootOnly = part(log, 'RootOnly')
  const Broken = part(log, 'Broken', { params: [RootOnly] })
  const NeedsNothingHere = part(log, 'NeedsNothingHere', { params: ['never-provided'] })
  const LazyModule = moduleOf(log, 'LazyModule', { providers: [Broken] })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { providers: [RootOnly, NeedsNothingHere], lazyModules: [loadLazy] })

  const problems = await problemsOf(start(Root))

  assert.equal(log.length, 0)
  assert.deepEqual(
    problems.map((problem) => [problem.kind, problem.path]),
    [
      ['missing', ['Root', 'NeedsNothingHere', 'parameter 0 ("never-provided")']],
      // RootOnly is a provider of Root, but Root does not export it: a lazy module sees a root provider only through an import
      ['missing', ['Root', 'LazyModule (lazy)', 'Broken', 'parameter 0 (RootOnly)']],
    ],
  )
})

test('two loads that start together share one load, and a later load reuses the child scope; the listed function is called once', async () => {
  // protects: T-2009 a second concurrent load would build the lazy providers twice
  const log: string[] = []
  const LazyService = part(log, 'LazyService')
  const LazyModule = moduleOf(log, 'LazyModule', { providers: [LazyService] })
  let calls = 0
  const loadLazy = async () => {
    calls++
    return LazyModule
  }
  const Root = moduleOf(log, 'Root', { lazyModules: [loadLazy] })
  const loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)

  const [first, second] = await Promise.all([loader.load(loadLazy), loader.load(loadLazy)])
  const later = await loader.load(loadLazy)

  assert.equal(first, second)
  assert.equal(first, later)
  assert.equal(log.filter((line) => line === 'LazyService').length, 1)
  assert.equal(calls, 1)
})

test('a provider of another module asks for LazyModuleLoader and loads in its hook', async () => {
  // protects: T-2009 the loader must be visible in every module, as NestJS makes it, not in the root only
  const log: string[] = []
  const LazyService = part(log, 'LazyService')
  const LazyModule = moduleOf(log, 'LazyModule', { providers: [LazyService] })
  const loadLazy = async () => LazyModule
  class Router {
    readonly loader: LazyModuleLoader
    constructor(loader: LazyModuleLoader) {
      this.loader = loader
    }
    async onModuleInit() {
      log.push('Router loads')
      await this.loader.load(loadLazy)
    }
  }
  describeClass(Router, { params: [LazyModuleLoader], provides: [OnModuleInit] })
  const FeatureModule = moduleOf(log, 'FeatureModule', { providers: [Router], lazyModules: [loadLazy] })
  const Root = moduleOf(log, 'Root', { imports: [FeatureModule] })

  await start(Root)

  assert.deepEqual(log.filter((line) => line === 'Router loads' || line === 'LazyService'), ['Router loads', 'LazyService'])
})

test('a load runs the hooks of the lazy module only: init of every new module, deepest first, then bootstrap', async () => {
  // protects: T-2009 the hooks of the root must not run again, and the lazy hooks follow the NestJS order
  const log: string[] = []
  const InnerService = part(log, 'InnerService', { init: true, boot: true })
  const LazyService = part(log, 'LazyService', { init: true, boot: true })
  const RootService = part(log, 'RootService', { init: true, boot: true })
  const InnerModule = moduleOf(log, 'InnerModule', { providers: [InnerService] }, { init: true })
  const LazyModule = moduleOf(log, 'LazyModule', { imports: [InnerModule], providers: [LazyService] }, { init: true })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { providers: [RootService], lazyModules: [loadLazy] })
  const container = await start(Root)
  const afterStart = log.length

  await container.get<LazyModuleLoader>(LazyModuleLoader).load(loadLazy)

  assert.deepEqual(
    log.slice(afterStart).filter((line) => line.startsWith('init ') || line.startsWith('boot ')),
    ['init InnerService', 'init InnerModule', 'init LazyService', 'init LazyModule', 'boot InnerService', 'boot LazyService'],
  )
})

test('a failing lazy load is an error with its path from the root, the root keeps working, and the next load tries again', async () => {
  // protects: T-2009 a rejected load must not be kept (the route would stay broken for good), and must not poison the root
  const log: string[] = []
  const Shared = part(log, 'Shared')
  let failing = true
  const Flaky = part(log, 'Flaky', { failWhile: () => failing })
  const LazyModule = moduleOf(log, 'LazyModule', { providers: [Flaky] })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { providers: [Shared], lazyModules: [loadLazy] })
  const container = await start(Root)
  const loader = container.get<LazyModuleLoader>(LazyModuleLoader)

  await assert.rejects(loader.load(loadLazy), (error: unknown) => {
    assert.ok(error instanceof StartError)
    assert.deepEqual(error.path, ['Root', 'LazyModule (lazy)', 'Flaky', 'constructor'])
    assert.ok(error.cause instanceof Error)
    assert.match(error.cause.message, /Flaky cannot start/)
    return true
  })
  failing = false
  const lazy = await loader.load(loadLazy)

  assert.ok(lazy.get(Flaky))
  assert.ok(container.get(Shared))
})

test('after the start no provider of the graph keeps its raw entry, except a transient one that a lazy load asks for', async () => {
  // protects: T-2396 the graph that the container shows holds no useValue object and no factory; a transient factory is made again for each ask, also by a lazy load
  const log: string[] = []
  const [VALUE, PLAIN, FRESH] = [Symbol('value'), Symbol('plain'), Symbol('fresh')]
  let made = 0
  const SharedModule = moduleOf(log, 'SharedModule', {
    providers: [
      { provide: VALUE, useValue: { fixed: true } },
      { provide: PLAIN, useFactory: () => ({ plain: true }) },
      { provide: FRESH, useFactory: () => ({ n: ++made }), scope: Scope.TRANSIENT },
    ],
    exports: [VALUE, PLAIN, FRESH],
  })
  const Asker = part(log, 'Asker', { params: [FRESH] })
  const LazyModule = moduleOf(log, 'LazyModule', { imports: [SharedModule], providers: [Asker] })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { imports: [SharedModule], lazyModules: [loadLazy] })
  const container = await start(Root)

  const kept = container.graph.modules.flatMap((node) => node.providers).filter((provider) => provider.entry !== undefined)
  assert.deepEqual(kept.map((provider) => provider.explicit), [FRESH])
  assert.deepEqual(container.get(VALUE), { fixed: true })
  const lazy = await container.get<LazyModuleLoader>(LazyModuleLoader).load(loadLazy)
  assert.deepEqual((lazy.get(Asker) as InstanceType<typeof Asker>).args, [{ n: 1 }])
})

test('a dynamic module root holds no provider record after the start, and the record of the caller is unchanged', async () => {
  // protects: T-2396 a dynamic module record lists its providers and exports as raw entries: the node of the graph must not keep them
  const log: string[] = []
  const VALUE = Symbol('value')
  const Module0 = moduleOf(log, 'Module0', {})
  const record = { module: Module0, providers: [{ provide: VALUE, useValue: { fixed: true } }], exports: [{ provide: VALUE, useValue: { fixed: true } }] }

  const container = await start(record)

  const [root] = container.graph.modules
  assert.equal(root?.ref, Module0)
  assert.deepEqual(root?.exportEntries, [])
  assert.deepEqual(container.get(VALUE), { fixed: true })
  assert.equal(record.providers.length, 1)
  assert.equal(record.exports.length, 1)
})

test('a lazy load whose hook failed keeps the entries of its providers for the next load', async () => {
  // protects: T-2396 the entries go when a load has finished, not when its instances exist: a failed hook cleans up and the next load makes them again
  const log: string[] = []
  const CONFIG = Symbol('config')
  let failing = true
  class Hooked {
    onModuleInit(): void {
      if (failing) throw new Error('not yet')
    }
  }
  describeClass(Hooked, { params: [], provides: [OnModuleInit] })
  const LazyModule = moduleOf(log, 'LazyModule', { providers: [Hooked, { provide: CONFIG, useFactory: () => ({ ok: true }) }] })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { lazyModules: [loadLazy] })
  const loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)

  await assert.rejects(loader.load(loadLazy), StartError)
  failing = false
  const lazy = await loader.load(loadLazy)

  assert.deepEqual(lazy.get(CONFIG), { ok: true })
})

test('a failing lazy load does not leave a still running factory unhandled, and the load error is the first failure', async () => {
  // protects: T-2109 a lazy load shares createProviders: a factory that started for an asker whose next ask throws must not reject unhandled when it fails later
  const first = new Error('first')
  class Broken {
    constructor() {
      throw first
    }
  }
  describeClass(Broken, {})
  let rejectSlow!: (cause: unknown) => void
  const slow = new Promise<string>((_resolve, reject) => {
    rejectSlow = reject
  })
  const log: string[] = []
  const Asker = part(log, 'Asker', { params: ['SLOW', Broken] })
  const LazyModule = moduleOf(log, 'LazyModule', { providers: [Asker, { provide: 'SLOW', useFactory: () => slow }, Broken] })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { lazyModules: [loadLazy] })
  const loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)
  const seen: unknown[] = []
  const listener = (reason: unknown): void => void seen.push(reason)
  process.on('unhandledRejection', listener)
  let error: unknown

  try {
    error = await loader.load(loadLazy).then(
      () => assert.fail('the load must fail'),
      (caught: unknown) => caught,
    )
    rejectSlow(new Error('late'))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  } finally {
    process.off('unhandledRejection', listener)
  }

  assert.ok(error instanceof StartError)
  assert.equal(error.cause, first)
  assert.deepEqual(error.path, ['Root', 'LazyModule (lazy)', 'Broken', 'constructor'])
  assert.deepEqual(seen, [])
  assert.deepEqual(log, ['Root', 'LazyModule'])
})

test('load refuses a function that no module lists, by name', async () => {
  // protects: T-2009 R-55 an unlisted function was never checked at the start, so it must not load silently
  const log: string[] = []
  const Root = moduleOf(log, 'Root', {})
  const loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)

  await assert.rejects(
    loader.load(async () => Root),
    (error: unknown) => error instanceof TypeError && /not listed.*lazyModules/s.test(error.message),
  )
})

test('a module that is new in two lazy graphs is refused at the start, because NestJS would keep one instance of it', async () => {
  // protects: T-2009 R-55 two child scopes would each build their own Shared module, a silent difference from NestJS
  const log: string[] = []
  const Common = part(log, 'Common')
  const CommonModule = moduleOf(log, 'CommonModule', { providers: [Common], exports: [Common] })
  const A = moduleOf(log, 'A', { imports: [CommonModule] })
  const B = moduleOf(log, 'B', { imports: [CommonModule] })
  const loadA = async () => A
  const loadB = async () => B
  const Root = moduleOf(log, 'Root', { lazyModules: [loadA, loadB] })

  const problems = await problemsOf(start(Root))

  assert.equal(log.length, 0)
  assert.equal(problems.length, 1)
  assert.equal(problems[0]?.kind, 'refused')
  assert.deepEqual(problems[0]?.path, ['Root', 'B (lazy)', 'CommonModule'])
  assert.match(problems[0]?.message ?? '', /new in the lazy graphs of A \(lazy\) and of B \(lazy\).*Fix: import it in a module of the root graph/)
})

test('a global module that is new in a lazy graph, and a module class listed in lazyModules, are refused at the start', async () => {
  // protects: T-2009 R-55 a lazy global would be seen inside its graph only (NestJS shows it to all); a class listed for a function would be called without new
  const log: string[] = []
  const GlobalModule = moduleOf(log, 'GlobalModule', {})
  Global()(GlobalModule)
  const LazyModule = moduleOf(log, 'LazyModule', { imports: [GlobalModule] })
  const Other = moduleOf(log, 'Other', {})
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { lazyModules: [loadLazy, Other as never] })

  const problems = await problemsOf(start(Root))

  assert.equal(log.length, 0)
  assert.deepEqual(
    problems.map((problem) => [problem.kind, problem.path]),
    [
      ['invalid', ['Root', 'lazyModules[1]']],
      ['refused', ['Root', 'LazyModule (lazy)', 'GlobalModule']],
    ],
  )
})

test('a lazy module that lists a lazy module is checked at the start, and loads only after its lister', async () => {
  // protects: T-2009 "every lazy module reachable from the root": a nested lazy module must be walked too, and gets the lister's instances
  const log: string[] = []
  const Shared = part(log, 'Shared')
  const AService = part(log, 'AService', { params: [Shared] })
  const BService = part(log, 'BService', { params: [AService] })
  const SharedModule = moduleOf(log, 'SharedModule', { providers: [Shared], exports: [Shared] })
  const loadB = async () => B
  const A = moduleOf(log, 'A', { imports: [SharedModule], providers: [AService], exports: [AService], lazyModules: [loadB] })
  const B = moduleOf(log, 'B', { imports: [A], providers: [BService] })
  const loadA = async () => A
  const Root = moduleOf(log, 'Root', { imports: [SharedModule], lazyModules: [loadA] })
  const loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)

  await assert.rejects(loader.load(loadB), (error: unknown) => error instanceof TypeError && /load A \(lazy\) first/.test(error.message))
  const refA = await loader.load(loadA)
  const refB = await loader.load(loadB)

  assert.equal(refB.get<InstanceType<typeof BService>>(BService).args[0], refA.get(AService))
  assert.equal(log.filter((line) => line === 'AService').length, 1)
})

test('a missing provider in a nested lazy module stops the start', async () => {
  // protects: T-2009 the walk must go on into lazy modules that lazy modules list
  const log: string[] = []
  const Missing = part(log, 'Missing')
  const BService = part(log, 'BService', { params: [Missing] })
  const B = moduleOf(log, 'B', { providers: [BService] })
  const loadB = async () => B
  const A = moduleOf(log, 'A', { lazyModules: [loadB] })
  const loadA = async () => A
  const Root = moduleOf(log, 'Root', { lazyModules: [loadA] })

  const problems = await problemsOf(start(Root))

  assert.equal(log.length, 0)
  assert.deepEqual(problems.map((problem) => problem.path), [['Root', 'A (lazy)', 'B (lazy)', 'BService', 'parameter 0 (Missing)']])
})

test('a lazy dynamic module (forRoot) is walked and loaded as the record that the start checked', async () => {
  // protects: T-2009 a function that returns a new record at each call must not be called again at load: the loaded graph would differ from the checked one
  const log: string[] = []
  const Config = part(log, 'Config')
  class ConfigModule {}
  const forRoot = (): DynamicModule => ({ module: ConfigModule, providers: [Config], exports: [Config] })
  const loadLazy = async () => forRoot()
  const Root = moduleOf(log, 'Root', { lazyModules: [loadLazy] })
  const loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)

  const lazy = await loader.load(loadLazy)

  assert.ok(lazy.get(Config))
  assert.equal(log.filter((line) => line === 'Config').length, 1)
})

test('a root transient provider that a lazy provider asks for gets its hook for that instance', async () => {
  // protects: T-2009 the instance that a lazy load makes of a root transient belongs to no lazy module, so no module group held its onModuleInit
  const log: string[] = []
  const Transient = part(log, 'Transient', { init: true })
  Injectable({ scope: Scope.TRANSIENT })(Transient)
  const LazyService = part(log, 'LazyService', { params: [Transient] })
  const TransientModule = moduleOf(log, 'TransientModule', { providers: [Transient], exports: [Transient] })
  const LazyModule = moduleOf(log, 'LazyModule', { imports: [TransientModule], providers: [LazyService] })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { imports: [TransientModule], lazyModules: [loadLazy] })
  const container = await start(Root)
  const afterStart = log.length

  const lazy = await container.get<LazyModuleLoader>(LazyModuleLoader).load(loadLazy)

  assert.deepEqual(log.slice(afterStart), ['LazyModule', 'Transient', 'LazyService', 'init Transient'])
  assert.ok(lazy.get(LazyService))
})

test('a problem of a module of the root graph is reported once, however many lazy graphs read it', async () => {
  // protects: T-2009 each lazy walk re-read the exports of the root's modules and repeated their problems
  const log: string[] = []
  const GlobalModule = moduleOf(log, 'G', { exports: ['nothing-here'] })
  Global()(GlobalModule)
  const A = moduleOf(log, 'A', {})
  const B = moduleOf(log, 'B', {})
  const C = moduleOf(log, 'C', {})
  const [loadA, loadB, loadC] = [async () => A, async () => B, async () => C]
  const Root = moduleOf(log, 'Root', { imports: [GlobalModule], lazyModules: [loadA, loadB, loadC] })

  const problems = await problemsOf(start(Root))

  assert.deepEqual(problems.map((problem) => problem.path), [['Root', 'G']])
})

/** A provider whose `onModuleInit` runs `run` with the `LazyModuleLoader` that it was given. */
function hooked(name: string, run: (loader: LazyModuleLoader) => unknown) {
  const cls = pick({
    [name]: class {
      readonly loader: LazyModuleLoader
      constructor(loader: LazyModuleLoader) {
        this.loader = loader
      }
      onModuleInit() {
        return run(this.loader)
      }
    },
  }, name)
  describeClass(cls, { params: [LazyModuleLoader], provides: [OnModuleInit] })
  return cls
}

/** Fails the test, and does not hang it, when `run` has not settled after `ms`: a regression of a self-load is a wait that never ends. */
function within<T>(run: Promise<T>, ms = 2000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the load did not end in ${ms} ms`)), ms)
    run.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (thrown: unknown) => {
        clearTimeout(timer)
        reject(thrown)
      },
    )
  })
}

/** The `TypeError` that made a load fail with a `StartError`. */
const causeOf = async (load: Promise<unknown>): Promise<string> => {
  const error = await within(load).then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  assert.ok(error instanceof StartError, `expected StartError, got ${String(error)}`)
  assert.ok(error.cause instanceof TypeError)
  return error.cause.message
}

test('a hook of a lazy module that loads a lazy module that it lists is refused by name, and so is a hook that loads its own module', async () => {
  // protects: T-2009 these loads wait for the load that waits for the hook: a hang, and the first text said the lister was "not loaded yet"
  const log: string[] = []
  const loadB = async () => B
  const loadA = async () => A
  const B = moduleOf(log, 'B', {})
  const Lister = hooked('Lister', (loader) => loader.load(loadB))
  const A = moduleOf(log, 'A', { providers: [Lister], lazyModules: [loadB] })
  const Itself = hooked('Itself', (loader) => loader.load(loadItself))
  const Own = moduleOf(log, 'Own', { providers: [Itself] })
  const loadItself = async () => Own
  const Root = moduleOf(log, 'Root', { lazyModules: [loadA, loadItself] })
  const loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)

  assert.match(await causeOf(loader.load(loadA)), /B \(lazy\) is listed by A \(lazy\), and A \(lazy\) has not finished its load.*load B \(lazy\) after the load of A \(lazy\) finishes/)
  assert.match(await causeOf(loader.load(loadItself)), /A hook or constructor of Own \(lazy\) loads Own \(lazy\) itself/)
})

test('a hook that loads its own lazy module, or a lazy module that it lists, after an await is refused by name and does not hang', async () => {
  // protects: T-2112 after an await the load joined the load in flight, which waits for that hook: no error, no end
  const log: string[] = []
  const loadB = async () => B
  const loadA = async () => A
  const B = moduleOf(log, 'B', {})
  const Lister = hooked('Lister', async (loader) => {
    await Promise.resolve()
    await loader.load(loadB)
  })
  const A = moduleOf(log, 'A', { providers: [Lister], lazyModules: [loadB] })
  const Itself = hooked('Itself', async (loader) => {
    await Promise.resolve()
    await Promise.resolve()
    await loader.load(loadItself)
  })
  const Own = moduleOf(log, 'Own', { providers: [Itself] })
  const loadItself = async () => Own
  const Root = moduleOf(log, 'Root', { lazyModules: [loadA, loadItself] })
  const loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)

  assert.match(await causeOf(loader.load(loadItself)), /A hook or constructor of Own \(lazy\) loads Own \(lazy\) itself/)
  assert.match(await causeOf(loader.load(loadA)), /B \(lazy\) is listed by A \(lazy\), and A \(lazy\) has not finished its load/)
})

test('two lazy modules whose hooks wait for each other are refused by name and do not hang, and a root caller that loads the listed module meanwhile gets a plain text', async () => {
  // protects: T-2112 A waits for C and C waits for A: each load joined the other, and neither ended
  const log: string[] = []
  const loadA = async () => A
  const loadC = async () => C
  const loadB = async () => B
  const B = moduleOf(log, 'B', {})
  const InA = hooked('InA', async (loader) => {
    await Promise.resolve()
    await loader.load(loadC)
  })
  const InC = hooked('InC', async (loader) => {
    await Promise.resolve()
    await loader.load(loadA)
  })
  const A = moduleOf(log, 'A', { providers: [InA], lazyModules: [loadB] })
  const C = moduleOf(log, 'C', { providers: [InC] })
  const Root = moduleOf(log, 'Root', { lazyModules: [loadA, loadC] })
  const loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)

  const loadingA = loader.load(loadA)
  const meanwhile = await within(loader.load(loadB).then(() => 'loaded', (thrown: unknown) => thrown))
  const outer = await within(loadingA.then(() => undefined, (thrown: unknown) => thrown))

  // The cycle error reaches the outer load as the cause of the cause: A's hook failed because C's load failed because C's hook was refused.
  const texts: string[] = []
  for (let error = outer; error instanceof Error; error = error.cause) texts.push(error.message)
  assert.ok(
    texts.some((text) => /^A hook or constructor of C \(lazy\) loads A \(lazy\), and a hook or constructor of A \(lazy\) loads C \(lazy\): each load waits for the other\. Fix: load one of them after the other's load finishes\./.test(text)),
    texts.join('\n'),
  )
  assert.ok(meanwhile instanceof TypeError)
  assert.match(meanwhile.message, /B \(lazy\) is listed by A \(lazy\), and A \(lazy\) has not finished its load, so B \(lazy\) cannot load now.*load B \(lazy\) after the load of A \(lazy\) finishes/)
})

/** A provider whose constructor runs `run` with the `LazyModuleLoader` that it was given. A constructor cannot await, so `run` starts the load and does not wait for it. */
function loadsInConstructor(name: string, run: (loader: LazyModuleLoader) => void) {
  const cls = pick({
    [name]: class {
      constructor(loader: LazyModuleLoader) {
        run(loader)
      }
    },
  }, name)
  describeClass(cls, { params: [LazyModuleLoader], provides: [] })
  return cls
}

test('two lazy modules whose constructors load each other are refused by name, each is built once, and the first load ends', async () => {
  // protects: T-2115 the second constructor ran before the first load was recorded, so each load built its module again until the stack overflowed, and the overflow reached no one
  const built: string[] = []
  const refused: unknown[] = []
  const loadX = async () => X
  const loadY = async () => Y
  const InX = loadsInConstructor('InX', (loader) => {
    built.push('X')
    loader.load(loadY).catch((thrown: unknown) => void refused.push(thrown))
  })
  const InY = loadsInConstructor('InY', (loader) => {
    built.push('Y')
    loader.load(loadX).catch((thrown: unknown) => void refused.push(thrown))
  })
  const X = moduleOf([], 'X', { providers: [InX] })
  const Y = moduleOf([], 'Y', { providers: [InY] })
  const Root = moduleOf([], 'Root', { lazyModules: [loadX, loadY] })
  const loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)

  await within(loader.load(loadX))
  await within(loader.load(loadY))

  assert.deepEqual(built, ['X', 'Y'])
  assert.equal(refused.length, 1)
  assert.ok(refused[0] instanceof TypeError, String(refused[0]))
  assert.match(
    refused[0].message,
    /^A hook or constructor of Y \(lazy\) loads X \(lazy\), and a hook or constructor of X \(lazy\) loads Y \(lazy\): each load waits for the other\. Fix: load one of them after the other's load finishes\./,
  )
})

test('a constructor that loads its own lazy module through the root loader is refused by name and the module is built once', async () => {
  // protects: T-2115 the root loader has no waits to follow (T-2112a), and the load in flight was not yet recorded: the module was built again from its own constructor
  const built: string[] = []
  const refused: unknown[] = []
  const root: { loader?: LazyModuleLoader } = {}
  const loadX = async () => X
  const InX = loadsInConstructor('InX', () => {
    built.push('X')
    root.loader!.load(loadX).catch((thrown: unknown) => void refused.push(thrown))
  })
  const X = moduleOf([], 'X', { providers: [InX] })
  const Root = moduleOf([], 'Root', { lazyModules: [loadX] })
  root.loader = (await start(Root)).get<LazyModuleLoader>(LazyModuleLoader)

  await within(root.loader.load(loadX))

  assert.deepEqual(built, ['X'])
  assert.equal(refused.length, 1)
  assert.ok(refused[0] instanceof TypeError, String(refused[0]))
  assert.match(refused[0].message, /^X \(lazy\) is loaded while its own constructors run.*Fix: do not load a lazy module from a constructor that its own load runs\./)
})

test('a load from the root graph during the hooks of a lazy module shares that load, and the lazy providers hold a loader that is bound to their module', async () => {
  // protects: T-2112 the refusal is for the module's own providers: a caller of the root, or an unrelated lazy module, still shares the load in flight
  const log: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let started!: () => void
  const hookRunning = new Promise<void>((resolve) => (started = resolve))
  const seen: LazyModuleLoader[] = []
  const Slow = hooked('Slow', async (loader) => {
    seen.push(loader)
    started()
    await gate
  })
  const loadSlow = async () => SlowModule
  const SlowModule = moduleOf(log, 'SlowModule', { providers: [Slow] })
  const Root = moduleOf(log, 'Root', { lazyModules: [loadSlow] })
  const container = await start(Root)
  const rootLoader = container.get<LazyModuleLoader>(LazyModuleLoader)

  const first = rootLoader.load(loadSlow)
  await within(hookRunning)
  const second = rootLoader.load(loadSlow)
  release()
  const [one, two] = await within(Promise.all([first, second]))
  const after = await within(seen[0]!.load(loadSlow))

  assert.equal(one, two)
  assert.equal(after, one)
  assert.equal(seen.length, 1)
  assert.notEqual(seen[0], rootLoader)
  assert.equal(container.get<LazyModuleLoader>(LazyModuleLoader), rootLoader)
})

test('ModuleRef.get looks in the lazy module only, as NestJS does by default, and strict: false looks in the whole graph', async () => {
  // protects: T-2009 R-55 NestJS ModuleRef.get is strict by default: it must not find a provider of an imported or root module
  const log: string[] = []
  const Shared = part(log, 'Shared')
  const Own = part(log, 'Own')
  const SharedModule = moduleOf(log, 'SharedModule', { providers: [Shared], exports: [Shared] })
  const LazyModule = moduleOf(log, 'LazyModule', { imports: [SharedModule], providers: [Own] })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { imports: [SharedModule], lazyModules: [loadLazy] })
  const container = await start(Root)
  const lazy = await container.get<LazyModuleLoader>(LazyModuleLoader).load(loadLazy)

  assert.ok(lazy.get(Own))
  assert.throws(() => lazy.get(Shared), /No provider offers Shared in LazyModule \(lazy\)\. Fix: ask with \{ strict: false \}/)
  assert.equal(lazy.get(Shared, { strict: false }), container.get(Shared))
})

test('the container shows the modules of the program, not the loader module', async () => {
  // protects: T-2009 the internal module that holds LazyModuleLoader must not appear in Container.graph
  const log: string[] = []
  const Feature = moduleOf(log, 'Feature', {})
  const Root = moduleOf(log, 'Root', { imports: [Feature] })

  const container = await start(Root)

  assert.deepEqual(container.graph.modules.map((node) => node.name), ['Root', 'Feature'])
  assert.deepEqual(container.graph.root.imports.map((node) => node.name), ['Feature'])
})

/**
 * A loads channel of one realm, with the two ends as the threads library hands them out: a request goes in with its own reply, the receive end yields it, and `closed`
 * ends the iteration. `requests` counts what crossed.
 */
function loadsChannel() {
  const queue: LazyLoadRequest[] = []
  let wake: (() => void) | undefined
  let closed = false
  const seen = { requests: 0 }
  const sender: LazyLoadSender = {
    request: (source, from) =>
      new Promise((resolve) => {
        seen.requests++
        queue.push({ source, from, reply: async (answer) => resolve(answer) })
        wake?.()
      }),
  }
  const receiver: LazyLoadReceiver = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = queue.shift()
        if (next !== undefined) yield next
        else if (closed) return
        else await new Promise<void>((resolve) => void (wake = resolve))
      }
    },
  }
  const port: LazyPort = { sender, receiver }
  portAttach.set(port, (scope) => void serveLoads(receiver, scope))
  return {
    port,
    seen,
    close(): void {
      closed = true
      wake?.()
    },
  }
}

test('a load that a caller with only the send end asks for runs once on the main container, and a second request reuses it', async () => {
  // protects: T-2397 a shared loader holds no lazy state: every load, from the loader or from another realm's raw request, is built by the main container once
  const log: string[] = []
  const { Shared, LazyService, loadLazy, Root } = rootWithSharedAndLazy(log)
  const channel = loadsChannel()
  const container = await startWithHostPort(Root, { loads: channel.port })
  const loader = container.get<LazyModuleLoader>(LazyModuleLoader)

  const [first, second] = await Promise.all([loader.load(loadLazy), channel.port.sender.request(loadLazy, undefined)])
  const later = await loader.load(loadLazy)

  assert.equal(channel.seen.requests, 3)
  assert.ok(second.ok)
  assert.equal(first, second.module)
  assert.equal(first, later)
  assert.equal(log.filter((line) => line === 'LazyService').length, 1)
  assert.equal(first.get<InstanceType<typeof LazyService>>(LazyService).args[0], container.get(Shared))
  channel.close()
})

test('a failed load comes back on the channel as the error itself, and the next request tries again', async () => {
  // protects: T-2397 the answer carries the load error to the caller, and a failed load is not kept, as without the channel
  const log: string[] = []
  let failing = true
  const LazyService = part(log, 'LazyService', { failWhile: () => failing })
  const LazyModule = moduleOf(log, 'LazyModule', { providers: [LazyService] })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { lazyModules: [loadLazy] })
  const channel = loadsChannel()
  const loader = (await startWithHostPort(Root, { loads: channel.port })).get<LazyModuleLoader>(LazyModuleLoader)

  await assert.rejects(loader.load(loadLazy), (error: unknown) => error instanceof StartError && error.path.join(' > ') === 'Root > LazyModule (lazy) > LazyService > constructor')
  failing = false

  assert.ok(await loader.load(loadLazy))
  channel.close()
})

test('a request on behalf of a lazy module that waits for its own load is refused by name over the channel, and does not hang', async () => {
  // protects: T-2397 the request names its caller module, so the refusal of a load that waits for itself holds when the loader is a send end
  const log: string[] = []
  const Itself = hooked('Itself', (loader) => loader.load(loadItself))
  const Own = moduleOf(log, 'Own', { providers: [Itself] })
  const loadItself = async () => Own
  const Root = moduleOf(log, 'Root', { lazyModules: [loadItself] })
  const channel = loadsChannel()
  const loader = (await startWithHostPort(Root, { loads: channel.port })).get<LazyModuleLoader>(LazyModuleLoader)

  assert.match(await causeOf(loader.load(loadItself)), /A hook or constructor of Own \(lazy\) loads Own \(lazy\) itself/)
  channel.close()
})

test('a request that comes after a failed start is refused on the main realm, by name', async () => {
  // protects: T-2397 the requests meet the same refusal as a load at level 1: a module loaded now would never be closed
  const log: string[] = []
  const Broken = part(log, 'Broken', { failWhile: () => true })
  const loadLazy = async () => moduleOf(log, 'LazyModule', {})
  const Root = moduleOf(log, 'Root', { providers: [Broken], lazyModules: [loadLazy] })
  const channel = loadsChannel()

  await assert.rejects(startWithHostPort(Root, { loads: channel.port }), StartError)
  const answer = await channel.port.sender.request(loadLazy, undefined)

  assert.ok(!answer.ok)
  assert.match(String(answer.error), /was called after the start of Root failed/)
  channel.close()
})

/** A provider whose constructor loads `source` at once with the loader that it was given, and keeps what the load ended with. */
function eager(source: LazyModuleSource) {
  class Eager {
    readonly outcome: Promise<unknown>
    constructor(loader: LazyModuleLoader) {
      this.outcome = loader.load(source).then(
        () => 'loaded',
        (error: unknown) => error,
      )
    }
  }
  describeClass(Eager, { params: [LazyModuleLoader] })
  return Eager
}

test('a root constructor that loads through the channel is refused at once by the text of level 1, and no request crosses', async () => {
  // protects: T-2397 the refusal of a call before the providers exist is the loader's own: a request would wait for a start that waits for it
  const log: string[] = []
  const loadLazy = async () => moduleOf(log, 'LazyModule', {})
  const Eager = eager(loadLazy)
  const Root = moduleOf(log, 'Root', { providers: [Eager], lazyModules: [loadLazy] })
  const channel = loadsChannel()

  const container = await startWithHostPort(Root, { loads: channel.port })
  const outcome = await container.get<InstanceType<typeof Eager>>(Eager).outcome

  assert.ok(outcome instanceof TypeError)
  assert.match(outcome.message, /called before the start had made the providers of the root graph/)
  assert.equal(channel.seen.requests, 0)
  channel.close()
})

test('a constructor of a lazy module that loads its own module through the channel is refused at once by the text of level 1, and no request crosses', async () => {
  // protects: T-2397 the loader of a lazy module refuses its own module before that module has its providers, as the scope form does
  const log: string[] = []
  const loadOwn = async () => Own
  const Eager = eager(loadOwn)
  const Own = moduleOf(log, 'Own', { providers: [Eager] })
  const Root = moduleOf(log, 'Root', { lazyModules: [loadOwn] })
  const channel = loadsChannel()
  const container = await startWithHostPort(Root, { loads: channel.port })

  const lazy = await container.get<LazyModuleLoader>(LazyModuleLoader).load(loadOwn)
  const outcome = await lazy.get<InstanceType<typeof Eager>>(Eager).outcome

  assert.ok(outcome instanceof TypeError)
  assert.match(outcome.message, /A hook or constructor of Own \(lazy\) loads Own \(lazy\) itself/)
  assert.equal(channel.seen.requests, 1)
  channel.close()
})

/** A request on `source` whose reply is `onReply`. */
const requestWith = (onReply: (answer: Parameters<LazyLoadRequest['reply']>[0]) => Promise<void>): LazyLoadRequest => ({ source: async () => class Nothing {}, from: undefined, reply: onReply })

test('serveLoads drops the answer for a caller that is gone, and goes on with the next request', async () => {
  // protects: T-2397 a caller that left must not stop the loop, and the next caller still gets its answer
  const answers: boolean[] = []
  const gone = requestWith(async () => {
    throw new LazyCallerGone()
  })
  const next = requestWith(async (answer) => void answers.push(answer.ok))

  await serveLoads(
    (async function* () {
      yield gone
      yield next
    })(),
    {},
  )

  assert.deepEqual(answers, [false])
})

test('serveLoads does not end while an answer is in flight after the receive end ended', async () => {
  // protects: T-2397 the end of the channel is not the end of the answers: a reply that fails after it must still reach the fault path
  let release!: () => void
  const gate = new Promise<void>((resolve) => void (release = resolve))
  const answers: boolean[] = []
  const slow = requestWith(async (answer) => {
    await gate
    answers.push(answer.ok)
  })
  let ended = false
  const serving = serveLoads(
    (async function* () {
      yield slow
    })(),
    {},
  ).then(() => void (ended = true))

  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(ended, false)
  release()
  await serving

  assert.deepEqual(answers, [false])
})

test('serveLoads rejects with a reply failure that is not a gone caller, and with the fault of the receive end', async () => {
  // protects: T-2397 a fault of the channel must reach the fault path, not vanish with the request that met it
  const broken = new Error('reply broke')
  const refused = requestWith(async () => {
    throw broken
  })
  const replyFault = serveLoads((async function* () { yield refused })(), {})
  const receiveFault = serveLoads(
    (async function* () {
      throw new Error('receive broke')
    })(),
    {},
  )

  await assert.rejects(replyFault, broken)
  await assert.rejects(receiveFault, /receive broke/)
})

test('a second start on a port that another start serves is refused by name', async () => {
  // protects: T-2397 one port serves one start: two starts would split the requests of the callers between two containers
  const log: string[] = []
  const Root = moduleOf(log, 'Root', {})
  const channel = loadsChannel()
  await startWithHostPort(Root, { loads: channel.port })

  await assert.rejects(startWithHostPort(Root, { loads: channel.port }), /loads port that another start already serves/)
  channel.close()
})

test('a start with a loads port that has no portAttach handler is refused by name', async () => {
  // protects: T-3365 a port with no portAttach entry would never be served, so its callers would wait for ever
  const { sender, receiver } = loadsChannel().port
  const Root = moduleOf([], 'Root', {})

  await assert.rejects(startWithHostPort(Root, { loads: { sender, receiver } }), /loads port that nothing serves/)
})

test('a load after close is refused by its own text, and not as a failed start', async () => {
  // protects: T-2397 a module loaded after close would never be closed, and the text must not claim that the start failed
  const log: string[] = []
  const LazyService = part(log, 'LazyService')
  const LazyModule = moduleOf(log, 'LazyModule', { providers: [LazyService] })
  const loadLazy = async () => LazyModule
  const Root = moduleOf(log, 'Root', { lazyModules: [loadLazy] })
  const container = await start(Root)
  await container.close()

  await assert.rejects(container.get<LazyModuleLoader>(LazyModuleLoader).load(loadLazy), /called after the container of Root was closed/)
  assert.equal(log.filter((line) => line === 'LazyService').length, 0)
})

test('checkStart gives the text and the path that start gives for a lazy module with a missing provider, and creates nothing', async () => {
  // protects: T-1768 done-when: the build check of a lazy graph is the check of the start, with the same ModuleGraphError
  const log: string[] = []
  const Missing = part(log, 'Missing')
  const NeedsMissing = part(log, 'NeedsMissing', { params: [Missing] })
  const BrokenModule = moduleOf(log, 'BrokenModule', { providers: [NeedsMissing] })
  const loadBroken = async () => BrokenModule
  const Root = moduleOf(log, 'Root', { lazyModules: [loadBroken] })

  const [fromCheck, fromStart] = await Promise.all([problemsOf(checkStart(Root)), problemsOf(start(Root))])

  assert.deepEqual(fromCheck, fromStart)
  assert.equal(fromCheck.length, 1)
  assert.equal(fromCheck[0]!.kind, 'missing')
  assert.deepEqual(fromCheck[0]!.path, ['Root', 'BrokenModule (lazy)', 'NeedsMissing', 'parameter 0 (Missing)'])
  assert.deepEqual(log, [])
})

test('a start with lazyChecked calls no listed function, and the first load calls it once and builds the module as a checked start does', async () => {
  // protects: T-1768 done-when: a built browser app downloads no lazy chunk at start, and loads the module at its first load
  const log: string[] = []
  const { Shared, LazyService, Root, loadLazy } = rootWithSharedAndLazy(log)
  let calls = 0
  const counted = async () => (calls++, loadLazy())
  const Counting = moduleOf(log, 'Counting', { imports: [Root], lazyModules: [counted] })

  const container = await start(Counting, { lazyChecked: true })
  assert.equal(calls, 0)

  const loader = container.get<LazyModuleLoader>(LazyModuleLoader)
  const [first, second] = await Promise.all([loader.load(counted), loader.load(counted)])
  assert.equal(calls, 1)
  assert.equal(first, second)
  assert.equal(first.get<InstanceType<typeof LazyService>>(LazyService).args[0], container.get(Shared))
  await container.close()
})

/** The refusal of `load(loadInner)` of a start whose Outer module lists Inner: alone, or while the load of Outer is in flight. */
async function nestedRefusal(lazyChecked: boolean, together: boolean): Promise<string> {
  const log: string[] = []
  const Inner = part(log, 'Inner')
  const InnerModule = moduleOf(log, 'InnerModule', { providers: [Inner] })
  const loadInner = async () => InnerModule
  const OuterModule = moduleOf(log, 'OuterModule', {
    providers: together ? [{ provide: 'OUTER_WORK', useFactory: () => new Promise<string>((resolve) => setImmediate(() => resolve('ready'))) }] : [],
    lazyModules: [loadInner],
  })
  const loadOuter = async () => OuterModule
  const Root = moduleOf(log, 'Root', { lazyModules: [loadOuter] })
  const loader = (await start(Root, { lazyChecked })).get<LazyModuleLoader>(LazyModuleLoader)
  const [, inner] = together ? await Promise.allSettled([loader.load(loadOuter), loader.load(loadInner)]) : [undefined, (await Promise.allSettled([loader.load(loadInner)]))[0]!]
  assert.equal(inner.status, 'rejected')
  assert.ok(inner.reason instanceof TypeError)
  return inner.reason.message
}

test('a nested lazy module that loads before its lister, alone or while the lister loads, is refused with the text of a start that called every function', async () => {
  // protects: T-1768 the checked start enters a function at its load, and its refusal must still name the lister (it said "not listed", and its fix was wrong)
  const alone = await nestedRefusal(false, false)
  const together = await nestedRefusal(false, true)

  assert.match(alone, /InnerModule \(lazy\) is listed by OuterModule \(lazy\), a lazy module that is not loaded yet\. Fix: load OuterModule \(lazy\) first\./)
  assert.match(together, /InnerModule \(lazy\) is listed by OuterModule \(lazy\), and OuterModule \(lazy\) has not finished its load/)
  assert.equal(await nestedRefusal(true, false), alone)
  assert.equal(await nestedRefusal(true, true), together)
})

test('a start with lazyChecked loads a lazy module that a loaded lazy module lists, and refuses a function that no graph lists', async () => {
  // protects: T-1768 the entry of a nested lazy module is made from the graph of the lazy module that lists it, which exists once that module is loaded
  const log: string[] = []
  const Inner = part(log, 'Inner')
  const InnerModule = moduleOf(log, 'InnerModule', { providers: [Inner] })
  const loadInner = async () => InnerModule
  const OuterModule = moduleOf(log, 'OuterModule', { lazyModules: [loadInner] })
  const loadOuter = async () => OuterModule
  const Root = moduleOf(log, 'Root', { lazyModules: [loadOuter] })
  const container = await start(Root, { lazyChecked: true })
  const loader = container.get<LazyModuleLoader>(LazyModuleLoader)

  await loader.load(loadOuter)
  const inner = await loader.load(loadInner)
  await assert.rejects(loader.load(async () => InnerModule), { name: 'TypeError', message: /takes a function that a module of the graph lists in lazyModules/ })

  assert.ok(inner.get(Inner) instanceof Inner)
  await container.close()
})

test('a checked start whose lazy module has a missing provider fails its first load with the problems of start, and constructs nothing', async () => {
  // protects: T-1768 design bound: a build guarantees what Node evaluated; code that evaluates differently in the browser is caught here, at the first load, by the walk of the start
  const log: string[] = []
  const Missing = part(log, 'Missing')
  const NeedsMissing = part(log, 'NeedsMissing', { params: [Missing] })
  const BrokenModule = moduleOf(log, 'BrokenModule', { providers: [NeedsMissing] })
  const loadBroken = async () => BrokenModule
  const Root = moduleOf(log, 'Root', { lazyModules: [loadBroken] })
  const loader = (await start(Root, { lazyChecked: true })).get<LazyModuleLoader>(LazyModuleLoader)

  const [onLoad, fromStart] = await Promise.all([problemsOf(loader.load(loadBroken)), problemsOf(start(Root))])

  assert.deepEqual(onLoad, fromStart)
  assert.equal(onLoad.length, 1)
  assert.deepEqual(onLoad[0]!.path, ['Root', 'BrokenModule (lazy)', 'NeedsMissing', 'parameter 0 (Missing)'])
  assert.deepEqual(log, ['Root'])
})

test('a start with lazyChecked rejects a load with what the lazy function threw', async () => {
  // protects: T-1768 a function that fails at its load must fail that load by its own cause, as it failed the start
  const log: string[] = []
  const loadThrows = async (): Promise<never> => {
    throw new Error('the chunk is gone')
  }
  const Root = moduleOf(log, 'Root', { lazyModules: [loadThrows] })
  const loader = (await start(Root, { lazyChecked: true })).get<LazyModuleLoader>(LazyModuleLoader)

  await assert.rejects(loader.load(loadThrows), { message: 'the chunk is gone' })
})

test('a load of a function that no graph lists rejects with what a listed function threw in the search for its lister, and is "not listed" only when none did', async () => {
  // protects: T-1768 the search for a lister enters the listed functions; one that fails must be the reason of the load, not hidden behind "not listed"
  const log: string[] = []
  const loadThrows = async (): Promise<never> => {
    throw new Error('the chunk is gone')
  }
  const loadFine = async () => moduleOf(log, 'Fine', {})
  const unlisted = async () => moduleOf(log, 'Unlisted', {})
  const failing = (await start(moduleOf(log, 'RootA', { lazyModules: [loadThrows] }), { lazyChecked: true })).get<LazyModuleLoader>(LazyModuleLoader)
  const sound = (await start(moduleOf(log, 'RootB', { lazyModules: [loadFine] }), { lazyChecked: true })).get<LazyModuleLoader>(LazyModuleLoader)

  await assert.rejects(failing.load(unlisted), { message: 'the chunk is gone' })
  await assert.rejects(sound.load(unlisted), { name: 'TypeError', message: /takes a function that a module of the graph lists in lazyModules/ })
})

test('a start with lazyChecked drops the export entries of the modules once the last listed function is entered, and not before', async () => {
  // protects: T-1768 (F-940) the checked start must not keep the raw entries of every module for the life of the app
  const log: string[] = []
  const Shared = part(log, 'Shared')
  const loadFirst = async () => First
  const loadSecond = async () => Second
  const First = moduleOf(log, 'First', {})
  const Second = moduleOf(log, 'Second', {})
  const Root = moduleOf(log, 'Root', { providers: [Shared], exports: [Shared], lazyModules: [loadFirst, loadSecond] })
  const container = await start(Root, { lazyChecked: true })
  const loader = container.get<LazyModuleLoader>(LazyModuleLoader)
  const entries = () => container.graph.modules.find((node) => node.name === 'Root')?.exportEntries.length

  assert.equal(entries(), 1)
  await loader.load(loadFirst)
  assert.equal(entries(), 1)
  await loader.load(loadSecond)
  assert.equal(entries(), 0)
  await container.close()
})
