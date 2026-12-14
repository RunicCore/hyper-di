// Shutdown hooks (T-2107). The expected orders are what NestJS 11.2.3 prints for the same module trees: a probe app made with createApplicationContext and closed with
// app.close() (the probe is scratchpad/nest-probe/shutdown.cjs of the task). `close()` runs all onModuleDestroy, then all beforeApplicationShutdown, then all
// onApplicationShutdown; within a kind the modules go in the reverse of the start hook order (the shallowest first, a global module last); in a module the controllers
// and providers together, then transient instances, then the module class; the hooks of one group start together; the first throw ends `close`.
// After a failed start NestJS runs no shutdown hook: this container does, for the instances that had been made (a recorded difference, task T-2107).
// NestJS runs no hook of a module that LazyModuleLoader loaded, at start or at close (probe scratchpad/nest-probe/shutdown_lazy.cjs); this container runs their init hooks
// (T-2009), so close() closes them too: the lazy loads first, the newest first, then the root; a kind at a time across all of them. The order of loads is this
// container's own decision, not a NestJS order (task T-2107).
// Decorators are plain calls (Node's type stripping has no decorator syntax), and describeClass is written by hand the way the build writes it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BeforeApplicationShutdown,
  Global,
  Injectable,
  LazyModuleLoader,
  Module,
  ModuleGraphError,
  OnApplicationShutdown,
  OnModuleDestroy,
  OnModuleInit,
  Scope,
  StartError,
  describeClass,
  start,
} from '../src/index.ts'
import type { Token } from '../src/index.ts'

type Kind = 'init' | 'destroy' | 'before' | 'after'
const TOKEN: Record<Kind, Token> = { init: OnModuleInit, destroy: OnModuleDestroy, before: BeforeApplicationShutdown, after: OnApplicationShutdown }
const ALL: readonly Kind[] = ['destroy', 'before', 'after']

interface PartOptions {
  readonly params?: readonly Token[]
  readonly hooks?: readonly Kind[]
  /** These hooks throw this error. */
  readonly throws?: Partial<Record<Kind, Error>>
  /** These hooks finish a turn of the event loop later, and log `done KIND NAME` when they do. */
  readonly slow?: readonly Kind[]
  readonly scope?: typeof Scope.TRANSIENT
  /** The constructor throws this, after it logged `new NAME`. */
  readonly failConstructor?: Error
}

const later = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** A class that logs its name when constructed, and `KIND NAME` from each hook it has (`before` and `after` add the signal as `KIND NAME SIGNAL` when one came). */
function part(log: string[], name: string, options: PartOptions = {}) {
  const hooks = (['init', 'destroy', 'before', 'after'] as const).filter((kind) => options.hooks?.includes(kind) === true)
  const hook = async (kind: Kind, signal?: string): Promise<void> => {
    log.push(signal === undefined ? `${kind} ${name}` : `${kind} ${name} ${signal}`)
    if (options.slow?.includes(kind) === true) {
      await later()
      log.push(`done ${kind} ${name}`)
    }
    const error = options.throws?.[kind]
    if (error !== undefined) throw error
  }
  // A hook method exists only on the class that the options ask for, so the class is picked here (one for each hook set that a test uses): the compiled class has no
  // prototype to add a method to afterwards.
  class Part {
    constructor() {
      log.push(`new ${name}`)
      if (options.failConstructor !== undefined) throw options.failConstructor
    }
  }
  const pick = <T>(box: Record<string, T>): T => {
    const picked = box[name]
    if (picked === undefined) throw new Error(`missing class ${name}`)
    return picked
  }
  const classOf = (): typeof Part => {
    switch (hooks.join()) {
      case '':
        return pick({ [name]: class extends Part {} })
      case 'init':
        return pick({ [name]: class extends Part { onModuleInit(signal?: string) { return hook('init', signal) } } })
      case 'destroy':
        return pick({ [name]: class extends Part { onModuleDestroy(signal?: string) { return hook('destroy', signal) } } })
      case 'init,destroy':
        return pick({ [name]: class extends Part { onModuleInit(signal?: string) { return hook('init', signal) } onModuleDestroy(signal?: string) { return hook('destroy', signal) } } })
      case 'destroy,after':
        return pick({ [name]: class extends Part { onModuleDestroy(signal?: string) { return hook('destroy', signal) } onApplicationShutdown(signal?: string) { return hook('after', signal) } } })
      case 'destroy,before,after':
        return pick({
          [name]: class extends Part {
            onModuleDestroy(signal?: string) { return hook('destroy', signal) }
            beforeApplicationShutdown(signal?: string) { return hook('before', signal) }
            onApplicationShutdown(signal?: string) { return hook('after', signal) }
          },
        })
      default:
        throw new Error(`no test class has the hooks ${hooks.join()}: add its class here`)
    }
  }
  const cls = classOf()
  describeClass(cls, { params: options.params ?? [], provides: hooks.map((kind) => TOKEN[kind]) })
  if (options.scope !== undefined) Injectable({ scope: options.scope })(cls)
  return cls
}

function moduleOf(log: string[], name: string, metadata: Parameters<typeof Module>[0], options: PartOptions = {}) {
  const cls = part(log, name, options)
  Module(metadata)(cls)
  return cls
}

const hooksOf = (log: string[]): string[] => log.filter((line) => !line.startsWith('new '))

async function startFailure(root: Function): Promise<StartError> {
  const error = await start(root).then(
    () => assert.fail('the start must fail'),
    (caught: unknown) => caught,
  )
  assert.ok(error instanceof StartError)
  return error
}

test('close runs onModuleDestroy, then beforeApplicationShutdown, then onApplicationShutdown, modules shallowest first and a global module last', async () => {
  // protects: T-2107 NestJS 11 close order: the start hook order reversed, a kind at a time (probe A)
  const log: string[] = []
  const options = { hooks: ALL }
  const C = moduleOf(log, 'C', { providers: [part(log, 'C1', options), part(log, 'C2', options)] }, options)
  const A = moduleOf(log, 'A', { imports: [C], providers: [part(log, 'A1', options), part(log, 'A2', options)] }, options)
  const B = moduleOf(log, 'B', { providers: [part(log, 'B1', options), part(log, 'B2', options)] }, options)
  const G1 = part(log, 'G1', options)
  const Gl = moduleOf(log, 'Gl', { providers: [G1], exports: [G1] }, options)
  Global()(Gl)
  const Root = moduleOf(log, 'Root', { imports: [A, B, Gl], providers: [part(log, 'R1', options), part(log, 'R2', options)] }, options)
  const container = await start(Root)
  log.length = 0

  await container.close()

  assert.deepEqual(log, [
    'destroy R1', 'destroy R2', 'destroy Root', 'destroy B1', 'destroy B2', 'destroy B', 'destroy A1', 'destroy A2', 'destroy A', 'destroy C1', 'destroy C2', 'destroy C', 'destroy G1', 'destroy Gl',
    'before R1', 'before R2', 'before Root', 'before B1', 'before B2', 'before B', 'before A1', 'before A2', 'before A', 'before C1', 'before C2', 'before C', 'before G1', 'before Gl',
    'after R1', 'after R2', 'after Root', 'after B1', 'after B2', 'after B', 'after A1', 'after A2', 'after A', 'after C1', 'after C2', 'after C', 'after G1', 'after Gl',
  ])
})

test('a module imported by the root and by a deeper module closes at its deeper place', async () => {
  // protects: T-2107 the distance of a diamond follows the deeper parent, so the shared module closes after both of its importers (probe B)
  const log: string[] = []
  const options = { hooks: ['destroy'] as const }
  const D = moduleOf(log, 'D', { providers: [part(log, 'D1', options)] }, options)
  const A = moduleOf(log, 'A', { imports: [D], providers: [part(log, 'A1', options)] }, options)
  const Root = moduleOf(log, 'Root', { imports: [D, A], providers: [part(log, 'R1', options)] }, options)
  const container = await start(Root)
  log.length = 0

  await container.close()

  assert.deepEqual(log, ['destroy R1', 'destroy Root', 'destroy A1', 'destroy A', 'destroy D1', 'destroy D'])
})

test('transient instances close after the shared providers of their module and before the module class, one call for each instance', async () => {
  // protects: T-2107 NestJS groups: controllers and providers, then transient instances, then the module class (probe C)
  const log: string[] = []
  const options = { hooks: ['destroy'] as const }
  const T = part(log, 'T', { ...options, scope: Scope.TRANSIENT })
  const U = part(log, 'U', { ...options, params: [T] })
  const V = part(log, 'V', { ...options, params: [T] })
  const Root = moduleOf(log, 'Root', { providers: [U, V, T] }, options)
  const container = await start(Root)
  log.length = 0

  await container.close()

  assert.deepEqual(log, ['destroy U', 'destroy V', 'destroy T', 'destroy T', 'destroy Root'])
})

test('close gives its signal to beforeApplicationShutdown and onApplicationShutdown, and none to onModuleDestroy', async () => {
  // protects: T-2107 NestJS passes the signal of close(signal) to the two shutdown hooks (undefined when close has none: `hook(signal)`) and nothing to onModuleDestroy (probe D)
  const seen: unknown[][] = []
  class Pool {
    onModuleDestroy(...args: unknown[]) {
      seen.push(['destroy', ...args])
    }
    beforeApplicationShutdown(...args: unknown[]) {
      seen.push(['before', ...args])
    }
    onApplicationShutdown(...args: unknown[]) {
      seen.push(['after', ...args])
    }
  }
  describeClass(Pool, { provides: [OnModuleDestroy, BeforeApplicationShutdown, OnApplicationShutdown] })
  class AppModule {}
  Module({ providers: [Pool] })(AppModule)
  const container = await start(AppModule)

  await container.close('SIGTERM')
  await container.close()

  assert.deepEqual(seen, [['destroy'], ['before', 'SIGTERM'], ['after', 'SIGTERM'], ['destroy'], ['before', undefined], ['after', undefined]])
})

test('the hooks of one group run together and the next group waits for all of them', async () => {
  // protects: T-2107 NestJS awaits a group with Promise.all: a slow hook does not hold back its neighbour, and the next module starts after the slow one ended (probe E)
  const log: string[] = []
  const slow = { hooks: ['destroy'] as const, slow: ['destroy'] as const }
  const options = { hooks: ['destroy'] as const }
  const K = moduleOf(log, 'K', { providers: [part(log, 'K1', options)] }, options)
  const Root = moduleOf(log, 'Root', { imports: [K], providers: [part(log, 'P1', slow), part(log, 'P2', options)] }, options)
  const container = await start(Root)
  log.length = 0

  await container.close()

  assert.deepEqual(log, ['destroy P1', 'destroy P2', 'done destroy P1', 'destroy Root', 'destroy K1', 'destroy K'])
})

test('the first hook that throws is what close rejects with, the rest of its group still starts, and no later group or kind runs', async () => {
  // protects: T-2107 NestJS close() rejects with the first error unchanged; the Promise.all group has started all its hooks; nothing after it runs (probes I, J, K)
  const boom = new Error('boom')
  const log: string[] = []
  const options = { hooks: ALL }
  // A hook that is no async function throws at the call itself: its neighbour must still start (NestJS wraps each call in an async function).
  class P1 {
    onModuleDestroy(): void {
      log.push('destroy P1')
      throw boom
    }
  }
  describeClass(P1, { provides: [OnModuleDestroy] })
  const K = moduleOf(log, 'K', { providers: [part(log, 'K1', options)] }, options)
  const Root = moduleOf(log, 'Root', { imports: [K], providers: [P1, part(log, 'P2', options)] }, options)
  const container = await start(Root)
  log.length = 0

  const error = await container.close().then(
    () => assert.fail('close must reject'),
    (caught: unknown) => caught,
  )

  assert.equal(error, boom)
  assert.deepEqual(log, ['destroy P1', 'destroy P2'])
})

test('a throw in beforeApplicationShutdown comes after all onModuleDestroy and stops onApplicationShutdown', async () => {
  // protects: T-2107 the kinds are one after another: a failure of the second kind leaves the first done and the third not run (probe J)
  const boom = new Error('boom')
  const log: string[] = []
  const Root = moduleOf(log, 'Root', { providers: [part(log, 'P1', { hooks: ALL, throws: { before: boom } }), part(log, 'P2', { hooks: ALL })] }, { hooks: ALL })
  const container = await start(Root)
  log.length = 0

  await assert.rejects(container.close(), boom)

  assert.deepEqual(log, ['destroy P1', 'destroy P2', 'destroy Root', 'before P1', 'before P2'])
})

test('stop runs between beforeApplicationShutdown and onApplicationShutdown', async () => {
  // protects: T-2398 NestJS 11 close() closes its server between the last two kinds, so stop runs there, after all of the first two and before the third
  const log: string[] = []
  const Root = moduleOf(log, 'Root', { providers: [part(log, 'P1', { hooks: ALL }), part(log, 'P2', { hooks: ALL })] }, { hooks: ALL })
  const container = await start(Root)
  log.length = 0

  await container.close('SIGTERM', async () => {
    await later()
    log.push('stop')
  })

  assert.deepEqual(log, [
    'destroy P1',
    'destroy P2',
    'destroy Root',
    'before P1 SIGTERM',
    'before P2 SIGTERM',
    'before Root SIGTERM',
    'stop',
    'after P1 SIGTERM',
    'after P2 SIGTERM',
    'after Root SIGTERM',
  ])
})

test('stop runs after a hook of the first two kinds threw, no onApplicationShutdown runs, and close rejects with the hook error', async () => {
  // protects: T-2398 realms that do not end keep the process alive, so stop runs after a failed hook; NestJS runs no later step, so step 4 stays out
  const boom = new Error('boom')
  const log: string[] = []
  const Root = moduleOf(log, 'Root', { providers: [part(log, 'P1', { hooks: ALL, throws: { before: boom } }), part(log, 'P2', { hooks: ALL })] }, { hooks: ALL })
  const container = await start(Root)
  log.length = 0

  await assert.rejects(container.close(undefined, () => void log.push('stop')), boom)

  assert.deepEqual(log, ['destroy P1', 'destroy P2', 'destroy Root', 'before P1', 'before P2', 'stop'])
})

test('close rejects with an AggregateError of every error, in the order that they happened, and stop starts after the slow hook of its group ended', async () => {
  // protects: T-2398 no error of close is lost (as server.close() rejects with all); stop never starts while a hook of the group before it still runs
  const [hookError, lateError, stopError] = [new Error('hook'), new Error('late'), new Error('stop')]
  const log: string[] = []
  const Root = moduleOf(
    log,
    'Root',
    { providers: [part(log, 'P1', { hooks: ALL, throws: { before: hookError } }), part(log, 'P2', { hooks: ALL, slow: ['before'], throws: { before: lateError } })] },
    { hooks: ALL },
  )
  const container = await start(Root)
  log.length = 0

  const error = await container
    .close(undefined, () => {
      log.push('stop')
      throw stopError
    })
    .then(
      () => assert.fail('close must reject'),
      (caught: unknown) => caught,
    )

  assert.ok(error instanceof AggregateError)
  assert.equal(error.message, 'close failed')
  assert.deepEqual(error.errors, [hookError, lateError, stopError])
  assert.deepEqual(log, ['destroy P1', 'destroy P2', 'destroy Root', 'before P1', 'before P2', 'done before P2', 'stop'])
})

test('onApplicationShutdown runs after stop rejected, and close rejects with the stop error', async () => {
  // protects: T-2398 a failed stop leaves the hooks of the last kind to run, so that their owners still close; the error of stop is what close reports
  const stopFailed = new Error('stop failed')
  const log: string[] = []
  const Root = moduleOf(log, 'Root', { providers: [part(log, 'P1', { hooks: ALL })] }, { hooks: ALL })
  const container = await start(Root)
  log.length = 0

  await assert.rejects(container.close(undefined, () => Promise.reject(stopFailed)), stopFailed)

  assert.deepEqual(log, ['destroy P1', 'destroy Root', 'before P1', 'before Root', 'after P1', 'after Root'])
})

test('close called twice runs the hooks twice', async () => {
  // protects: T-2107 R-55: NestJS has no once-guard on close() (probe L); a second call runs every hook again
  const log: string[] = []
  const Root = moduleOf(log, 'Root', { providers: [part(log, 'P', { hooks: ['destroy'] })] })
  const container = await start(Root)
  log.length = 0

  await container.close()
  await container.close()

  assert.deepEqual(log, ['destroy P', 'destroy P'])
})

test('a failed constructor runs the shutdown hooks of the instances made before it, and of no other, before the start rejects', async () => {
  // protects: T-2107 spec step B: a constructor throws: start error naming the provider, then shutdown hooks for what started (a difference from NestJS, probe F)
  const boom = new Error('ctor boom')
  const log: string[] = []
  const options = { hooks: ALL }
  const Root = moduleOf(log, 'Root', { providers: [part(log, 'A', options), part(log, 'B', { ...options, failConstructor: boom }), part(log, 'C', options)] }, options)

  const error = await startFailure(Root)

  assert.deepEqual(error.path, ['Root', 'B', 'constructor'])
  assert.equal(error.cause, boom)
  assert.deepEqual(error.shutdownFailures, [])
  assert.deepEqual(log, [
    'new Root', 'new A', 'new B',
    'destroy A', 'destroy Root',
    'before A', 'before Root',
    'after A', 'after Root',
  ])
})

test('a failed start hook runs the shutdown hooks of every instance that was made, also those whose init never ran', async () => {
  // protects: T-2107 "started" means the constructor returned: a destroy hook cleans up what the constructor took (probe G)
  const boom = new Error('init boom')
  const log: string[] = []
  const options = { hooks: ['init', 'destroy'] as const }
  // K is deeper than the root, so its init hooks run first; the init hooks of the root's providers never run.
  const K = moduleOf(log, 'K', { providers: [part(log, 'B', { ...options, throws: { init: boom } })] })
  const Root = moduleOf(log, 'Root', { imports: [K], providers: [part(log, 'A', options), part(log, 'C', options)] })

  const error = await startFailure(Root)

  assert.deepEqual(error.path, ['Root', 'K', 'B', 'onModuleInit'])
  assert.equal(error.cause, boom)
  assert.deepEqual(log, ['new Root', 'new A', 'new C', 'new K', 'new B', 'init B', 'destroy A', 'destroy C', 'destroy B'])
})

test('a shutdown hook that throws during the cleanup of a failed start does not replace the start error and does not stop the later hooks', async () => {
  // protects: T-2107 the cleanup is best effort: every group and kind runs, and each failure stays on the start error
  const startBoom = new Error('ctor boom')
  const destroyBoom = new Error('destroy boom')
  const afterBoom = new Error('after boom')
  const log: string[] = []
  const options = { hooks: ALL }
  const Root = moduleOf(log, 'Root', {
    providers: [part(log, 'A', { hooks: ALL, throws: { destroy: destroyBoom } }), part(log, 'B', { hooks: ALL, throws: { after: afterBoom } }), part(log, 'C', { ...options, failConstructor: startBoom })],
  })

  const error = await startFailure(Root)

  assert.equal(error.cause, startBoom)
  assert.deepEqual(error.path, ['Root', 'C', 'constructor'])
  assert.deepEqual(hooksOf(log), ['destroy A', 'destroy B', 'before A', 'before B', 'after A', 'after B'])
  assert.deepEqual(error.shutdownFailures, [
    { path: ['Root', 'A', 'onModuleDestroy'], cause: destroyBoom },
    { path: ['Root', 'B', 'onApplicationShutdown'], cause: afterBoom },
  ])
})

test('after a failed start, a factory that settles later gets no shutdown hook and the start does not wait for it', async () => {
  // protects: T-2107 a result that arrives after the failure is no instance of this start
  const log: string[] = []
  let release!: (value: object) => void
  const slow = new Promise<object>((resolve) => (release = resolve))
  class Late {
    onModuleDestroy() {
      log.push('destroy Late')
    }
  }
  describeClass(Late, { provides: [OnModuleDestroy] })
  const Root = moduleOf(log, 'Root', {
    providers: [
      { provide: 'SLOW', useFactory: () => slow },
      part(log, 'Early', { hooks: ['destroy'] }),
      {
        provide: 'BROKEN',
        useFactory: () => {
          throw new Error('broken')
        },
      },
    ],
  })

  const error = await startFailure(Root)
  assert.deepEqual(hooksOf(log), ['destroy Early'])
  release(new Late())
  await later()
  await later()

  assert.deepEqual(error.path, ['Root', '"BROKEN"', 'factory'])
  assert.deepEqual(hooksOf(log), ['destroy Early'])
})

test('after a failed start, a factory that settles in the same turn as the failing one is no instance of that start', async () => {
  // protects: T-2107 "started" ends at the first failure: a result that lands between the failure and the cleanup gets no hook
  const log: string[] = []
  let release!: (value: object) => void
  let fail!: (cause: unknown) => void
  const slow = new Promise<object>((resolve) => (release = resolve))
  const broken = new Promise<object>((_resolve, reject) => (fail = reject))
  class Late {
    onModuleDestroy() {
      log.push('destroy Late')
    }
  }
  describeClass(Late, { provides: [OnModuleDestroy] })
  const Root = moduleOf(log, 'Root', {
    providers: [
      { provide: 'SLOW', useFactory: () => slow },
      { provide: 'BROKEN', useFactory: () => broken },
    ],
  })

  const started = startFailure(Root)
  await later()
  fail(new Error('broken'))
  release(new Late())
  const error = await started

  assert.deepEqual(error.path, ['Root', '"BROKEN"', 'factory'])
  assert.deepEqual(log, ['new Root'])
})

test('a hook method with no implements clause is refused by name for each shutdown hook, before any constructor runs', async () => {
  // protects: T-2107 R-55: NestJS calls any method of that name; here a hook is called only through its interface, so a class without it is a start error, not a skipped cleanup
  const log: string[] = []
  class Leaky {
    constructor() {
      log.push('new Leaky')
    }
    onModuleDestroy() {}
  }
  describeClass(Leaky, {})
  class Slow {
    constructor() {
      log.push('new Slow')
    }
    beforeApplicationShutdown() {}
  }
  describeClass(Slow, {})
  class Gone {
    constructor() {
      log.push('new Gone')
    }
    onApplicationShutdown() {}
  }
  describeClass(Gone, {})
  class AppModule {}
  Module({ providers: [Leaky, Slow, Gone] })(AppModule)

  const error = await start(AppModule).then(
    () => assert.fail('the start must fail'),
    (caught: unknown) => caught,
  )

  assert.ok(error instanceof ModuleGraphError)
  assert.deepEqual(
    error.problems.map((problem) => `${problem.kind}: ${problem.path.join(' > ')}`),
    ['refused: AppModule > Leaky > onModuleDestroy', 'refused: AppModule > Slow > beforeApplicationShutdown', 'refused: AppModule > Gone > onApplicationShutdown'],
  )
  assert.match(error.problems[0]?.message ?? '', /Leaky has an onModuleDestroy method but does not implement OnModuleDestroy.*Fix: add OnModuleDestroy to its implements clause/)
  assert.deepEqual(log, [])
})

test('the result of a factory with a shutdown hook method and no interface is a start error that names the provider, before any hook runs', async () => {
  // protects: T-2107 a factory result has no class that the graph check reads, so its shutdown hook is refused at the start, not at the close
  const POOL = Symbol('pool')
  const log: string[] = []
  class AppModule {}
  Module({
    providers: [
      part(log, 'Early', { hooks: ['init'] }),
      { provide: POOL, useFactory: () => ({ onModuleDestroy: () => void log.push('destroy pool') }) },
    ],
  })(AppModule)

  const error = await startFailure(AppModule)

  assert.deepEqual(error.path, ['AppModule', 'Symbol(pool)', 'onModuleDestroy'])
  assert.match(error.message, /The factory result of Symbol\(pool\) has an onModuleDestroy method, but its class does not implement OnModuleDestroy/)
  assert.deepEqual(hooksOf(log), [])
})

test('close runs the hooks of the lazy loads first, the newest load first, a kind at a time across all of them', async () => {
  // protects: T-2107 a lazy provider can ask for a root provider, so it closes before the root; NestJS has no lazy hooks to copy (probe shutdown_lazy.cjs)
  const log: string[] = []
  const options = { hooks: ['destroy', 'after'] as const }
  const L = moduleOf(log, 'L', { providers: [part(log, 'L1', options)] }, options)
  const M = moduleOf(log, 'M', { providers: [part(log, 'M1', options)] }, options)
  const loadL = async () => L
  const loadM = async () => M
  const Root = moduleOf(log, 'Root', { providers: [part(log, 'R1', options)], lazyModules: [loadL, loadM] }, options)
  const container = await start(Root)
  const loader = container.get<LazyModuleLoader>(LazyModuleLoader)
  await loader.load(loadL)
  await loader.load(loadM)
  log.length = 0

  await container.close()

  assert.deepEqual(log, ['destroy M1', 'destroy M', 'destroy L1', 'destroy L', 'destroy R1', 'destroy Root', 'after M1', 'after M', 'after L1', 'after L', 'after R1', 'after Root'])
})

test('close waits for a lazy load in flight, then closes it first, before the older load and the root', async () => {
  // protects: T-2397 close refuses new loads and waits for those in flight: a load that ends after close took its snapshot would never be closed
  const log: string[] = []
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => void (enter = resolve))
  const gate = new Promise<void>((resolve) => void (release = resolve))
  class Held {
    async onModuleInit() {
      log.push('init Held')
      enter()
      await gate
    }
    onModuleDestroy() {
      log.push('destroy Held')
    }
  }
  describeClass(Held, { params: [], provides: [OnModuleInit, OnModuleDestroy] })
  const options = { hooks: ['destroy'] as const }
  const L = moduleOf(log, 'L', { providers: [part(log, 'L1', options)] })
  const M = moduleOf(log, 'M', { providers: [Held] })
  const loadL = async () => L
  const loadM = async () => M
  const Root = moduleOf(log, 'Root', { providers: [part(log, 'R1', options)], lazyModules: [loadL, loadM] }, options)
  const container = await start(Root)
  const loader = container.get<LazyModuleLoader>(LazyModuleLoader)
  await loader.load(loadL)
  log.length = 0
  const loading = loader.load(loadM)
  await entered

  const closing = container.close()
  await later()
  assert.deepEqual(hooksOf(log), ['init Held'])
  release()
  await loading
  await closing

  assert.deepEqual(hooksOf(log), ['init Held', 'destroy Held', 'destroy L1', 'destroy R1', 'destroy Root'])
})

test('a lazy load that fails runs the shutdown hooks of its own instances only, and close leaves them out', async () => {
  // protects: T-2107 a failed lazy load follows the rule of a failed start for its own instances; the root instances are untouched and stay for close
  const boom = new Error('ctor boom')
  const log: string[] = []
  const options = { hooks: ['destroy'] as const }
  const L = moduleOf(log, 'L', { providers: [part(log, 'L1', options), part(log, 'L2', { ...options, failConstructor: boom })] }, options)
  const loadL = async () => L
  const Root = moduleOf(log, 'Root', { providers: [part(log, 'R1', options)], lazyModules: [loadL] }, options)
  const container = await start(Root)
  log.length = 0

  const error = await container.get<LazyModuleLoader>(LazyModuleLoader).load(loadL).then(
    () => assert.fail('the load must fail'),
    (caught: unknown) => caught,
  )

  assert.ok(error instanceof StartError)
  assert.deepEqual(error.path, ['Root', 'L (lazy)', 'L2', 'constructor'])
  assert.deepEqual(log, ['new L', 'new L1', 'new L2', 'destroy L1', 'destroy L'])
  log.length = 0
  await container.close()
  assert.deepEqual(log, ['destroy R1', 'destroy Root'])
})

test('a lazy load whose start hook throws runs the shutdown hooks of everything that load made', async () => {
  // protects: T-2107 the instances of a lazy load whose onModuleInit threw were made, so they are cleaned up
  const boom = new Error('init boom')
  const log: string[] = []
  const L = moduleOf(log, 'L', { providers: [part(log, 'L1', { hooks: ['init', 'destroy'], throws: { init: boom } })] })
  const loadL = async () => L
  const Root = moduleOf(log, 'Root', { lazyModules: [loadL] })
  const container = await start(Root)
  log.length = 0

  const error = await container.get<LazyModuleLoader>(LazyModuleLoader).load(loadL).then(
    () => assert.fail('the load must fail'),
    (caught: unknown) => caught,
  )

  assert.ok(error instanceof StartError)
  assert.equal(error.cause, boom)
  assert.deepEqual(log, ['new L', 'new L1', 'init L1', 'destroy L1'])
})

test('a failed start closes the lazy loads that had finished, then the root instances', async () => {
  // protects: T-2107 a lazy module loaded by a start hook is started too: the cleanup of a failed root start closes it first
  const boom = new Error('init boom')
  const log: string[] = []
  const options = { hooks: ['destroy'] as const }
  const L = moduleOf(log, 'L', { providers: [part(log, 'L1', options)] }, options)
  const loadL = async () => L
  class Router {
    readonly loader: LazyModuleLoader
    constructor(loader: LazyModuleLoader) {
      this.loader = loader
    }
    async onModuleInit() {
      await this.loader.load(loadL)
    }
  }
  describeClass(Router, { params: [LazyModuleLoader], provides: [OnModuleInit] })
  // K is deeper than the root, so its hooks finish first; then the init of Bad throws.
  const K = moduleOf(log, 'K', { providers: [Router] })
  const Root = moduleOf(log, 'Root', { imports: [K], providers: [part(log, 'Bad', { hooks: ['init', 'destroy'], throws: { init: boom } })], lazyModules: [loadL] }, options)

  const error = await startFailure(Root)

  assert.equal(error.cause, boom)
  assert.deepEqual(hooksOf(log), ['init Bad', 'destroy L1', 'destroy L', 'destroy Bad', 'destroy Root'])
})

test('close calls the hook that the instance has then, not the one it had at the start', async () => {
  // protects: T-2107 NestJS 11.2.3 reads instance.onModuleDestroy when it calls it (probe nestcall.cjs): a replaced hook is the one that runs, a removed hook is skipped
  const log: string[] = []
  class Replaced {
    onModuleDestroy() {
      log.push('original Replaced')
    }
  }
  describeClass(Replaced, { provides: [OnModuleDestroy] })
  class Removed {
    onModuleDestroy() {
      log.push('original Removed')
    }
  }
  describeClass(Removed, { provides: [OnModuleDestroy] })
  class AppModule {}
  Module({ providers: [Replaced, Removed] })(AppModule)
  const container = await start(AppModule)
  const methods = container.get<Record<string, unknown>>(Replaced)
  methods.onModuleDestroy = () => log.push('patched Replaced')
  container.get<Record<string, unknown>>(Removed).onModuleDestroy = undefined

  await container.close()

  assert.deepEqual(log, ['patched Replaced'])
})

test('a failed start also closes a lazy load that was still running, once it has finished', async () => {
  // protects: T-2107 a lazy load that a start hook began and the failed start did not wait for would leave its instances open (the load goes on after the failure)
  const boom = new Error('init boom')
  const log: string[] = []
  const options = { hooks: ['destroy'] as const }
  const L = moduleOf(log, 'L', { providers: [part(log, 'L1', options)] }, options)
  const loadL = async () => L
  class Router {
    readonly loader: LazyModuleLoader
    constructor(loader: LazyModuleLoader) {
      this.loader = loader
    }
    async onModuleInit() {
      await this.loader.load(loadL)
    }
  }
  describeClass(Router, { params: [LazyModuleLoader], provides: [OnModuleInit] })
  // The init hooks of Router and Bad run together: Bad throws while the load of L is still running.
  const Root = moduleOf(log, 'Root', { providers: [Router, part(log, 'Bad', { hooks: ['init', 'destroy'], throws: { init: boom } })], lazyModules: [loadL] }, options)

  const error = await startFailure(Root)

  assert.equal(error.cause, boom)
  assert.deepEqual(hooksOf(log), ['init Bad', 'destroy L1', 'destroy L', 'destroy Bad', 'destroy Root'])
})

test('a refused factory result in the cleanup of a failed start is kept as a failure and its hook is not called', async () => {
  // protects: T-2107 the cleanup refuses a hook method with no interface as the start does; it is kept on the start error, which is another failure
  const boom = new Error('ctor boom')
  const log: string[] = []
  const POOL = Symbol('pool')
  class AppModule {}
  Module({
    providers: [
      part(log, 'A', { hooks: ['destroy'] }),
      { provide: POOL, useFactory: () => ({ onModuleDestroy: () => void log.push('destroy pool') }) },
      part(log, 'C', { failConstructor: boom }),
    ],
  })(AppModule)

  const error = await startFailure(AppModule)

  assert.equal(error.cause, boom)
  assert.deepEqual(error.path, ['AppModule', 'C', 'constructor'])
  assert.deepEqual(hooksOf(log), ['destroy A'])
  assert.equal(error.shutdownFailures.length, 1)
  const firstFailure = error.shutdownFailures[0]
  assert.ok(firstFailure !== undefined)
  assert.deepEqual(firstFailure.path, ['AppModule', 'Symbol(pool)', 'onModuleDestroy'])
  assert.ok(firstFailure.cause instanceof StartError)
  assert.match(firstFailure.cause.message, /The factory result of Symbol\(pool\) has an onModuleDestroy method, but its class does not implement OnModuleDestroy/)
})

test('a refused factory result that is the start error itself is not listed again in shutdownFailures', async () => {
  // protects: T-2107 a bad factory result fails the start by its own refusal; the cleanup does not repeat it
  const log: string[] = []
  const POOL = Symbol('pool')
  class AppModule {}
  Module({ providers: [part(log, 'A', { hooks: ['destroy'] }), { provide: POOL, useFactory: () => ({ onModuleDestroy: () => void log.push('destroy pool') }) }] })(AppModule)

  const error = await startFailure(AppModule)

  assert.deepEqual(error.path, ['AppModule', 'Symbol(pool)', 'onModuleDestroy'])
  assert.deepEqual(error.shutdownFailures, [])
  assert.deepEqual(hooksOf(log), ['destroy A'])
})

test('the hook that throws while a failed lazy load cleans up is kept on the start error of that load', async () => {
  // protects: T-2107 shutdownFailures is set by the cleanup of a lazy load too, and the load rejects with its own error
  const ctorBoom = new Error('ctor boom')
  const destroyBoom = new Error('destroy boom')
  const log: string[] = []
  const L = moduleOf(log, 'L', { providers: [part(log, 'L1', { hooks: ['destroy'], throws: { destroy: destroyBoom } }), part(log, 'L2', { failConstructor: ctorBoom })] })
  const loadL = async () => L
  const Root = moduleOf(log, 'Root', { lazyModules: [loadL] })
  const container = await start(Root)

  const error = await container.get<LazyModuleLoader>(LazyModuleLoader).load(loadL).then(
    () => assert.fail('the load must fail'),
    (caught: unknown) => caught,
  )

  assert.ok(error instanceof StartError)
  assert.equal(error.cause, ctorBoom)
  assert.deepEqual(error.shutdownFailures, [{ path: ['Root', 'L (lazy)', 'L1', 'onModuleDestroy'], cause: destroyBoom }])
})

test('a root transient provider that a lazy provider asked for is closed before the lazy providers, as a group of its own', async () => {
  // protects: T-2107 the instance that the lazy load made for the lazy asker belongs to no module of that load: its group is the last of the start hooks, so the first of the close
  const log: string[] = []
  const options = { hooks: ['destroy'] as const }
  const T = part(log, 'T', { ...options, scope: Scope.TRANSIENT })
  const L1 = part(log, 'L1', { ...options, params: [T] })
  const TModule = moduleOf(log, 'TModule', { providers: [T], exports: [T] })
  const L = moduleOf(log, 'L', { imports: [TModule], providers: [L1] }, options)
  const loadL = async () => L
  const Root = moduleOf(log, 'Root', { imports: [TModule], providers: [part(log, 'R1', options)], lazyModules: [loadL] }, options)
  const container = await start(Root)
  await container.get<LazyModuleLoader>(LazyModuleLoader).load(loadL)
  log.length = 0

  await container.close()

  assert.deepEqual(log, ['destroy T', 'destroy L1', 'destroy L', 'destroy R1', 'destroy Root'])
})

test('a lazy load that a hook begins after a failed start has decided to clean up is refused by name, and makes no instance', async () => {
  // protects: T-2129 R-55: the load began after the cleanup began, so nothing would close its instances; NestJS has no such load to copy (probe t2107/p4)
  const boom = new Error('init boom')
  const log: string[] = []
  const L = moduleOf(log, 'L', { providers: [part(log, 'L1', { hooks: ['destroy'] })] })
  const loadL = async () => L
  let report!: (outcome: unknown) => void
  const late = new Promise<unknown>((resolve) => (report = resolve))
  class Router {
    readonly loader: LazyModuleLoader
    constructor(loader: LazyModuleLoader) {
      this.loader = loader
    }
    async onModuleInit() {
      await later()
      report(await this.loader.load(loadL).then(() => 'loaded', (caught: unknown) => caught))
    }
  }
  describeClass(Router, { params: [LazyModuleLoader], provides: [OnModuleInit] })
  const Root = moduleOf(log, 'Root', { providers: [Router, part(log, 'Bad', { hooks: ['init'], throws: { init: boom } })], lazyModules: [loadL] })

  const error = await startFailure(Root)
  const outcome = await late

  assert.equal(error.cause, boom)
  assert.ok(outcome instanceof TypeError)
  assert.match(outcome.message, /^LazyModuleLoader\.load\(\) was called after the start of Root failed/)
  assert.deepEqual(hooksOf(log), ['init Bad'])
  assert.deepEqual(log, ['new Root', 'new Bad', 'init Bad'])
})

test('a lazy load that an async factory begins after a constructor failed the start is refused by name', async () => {
  // protects: T-2129 the failure came while the providers were made, so the loader had no ready state: its refusal named an early call, not the failed start
  const log: string[] = []
  const L = moduleOf(log, 'L', { providers: [part(log, 'L1', { hooks: ['destroy'] })] })
  const loadL = async () => L
  let report!: (outcome: unknown) => void
  const late = new Promise<unknown>((resolve) => (report = resolve))
  const Root = moduleOf(log, 'Root', {
    providers: [
      {
        provide: 'LATE',
        inject: [LazyModuleLoader],
        useFactory: async (loader: LazyModuleLoader) => {
          await later()
          report(await loader.load(loadL).then(() => 'loaded', (caught: unknown) => caught))
          return {}
        },
      },
      part(log, 'Bad', { failConstructor: new Error('ctor boom') }),
    ],
    lazyModules: [loadL],
  })

  await startFailure(Root)
  const outcome = await late

  assert.ok(outcome instanceof TypeError)
  assert.match(outcome.message, /^LazyModuleLoader\.load\(\) was called after the start of Root failed/)
  assert.deepEqual(log, ['new Root', 'new Bad'])
})

test('a lazy load in flight when a start fails is still awaited and closed, also when its own hook then loads another module', async () => {
  // protects: T-2129 the refusal is for loads begun after the cleanup began: the load that was in flight is not cut off, it fails by its own error and cleans up its own instances
  const boom = new Error('init boom')
  const log: string[] = []
  const M = moduleOf(log, 'M', { providers: [part(log, 'M1', { hooks: ['destroy'] })] })
  const loadM = async () => M
  class Asker {
    readonly loader: LazyModuleLoader
    constructor(loader: LazyModuleLoader) {
      log.push('new Asker')
      this.loader = loader
    }
    async onModuleInit() {
      await later()
      await later()
      await this.loader.load(loadM)
    }
    onModuleDestroy() {
      log.push('destroy Asker')
    }
  }
  describeClass(Asker, { params: [LazyModuleLoader], provides: [OnModuleInit, OnModuleDestroy] })
  const L = moduleOf(log, 'L', { providers: [Asker] })
  const loadL = async () => L
  class Router {
    readonly loader: LazyModuleLoader
    constructor(loader: LazyModuleLoader) {
      this.loader = loader
    }
    async onModuleInit() {
      await this.loader.load(loadL).catch(() => undefined)
    }
  }
  describeClass(Router, { params: [LazyModuleLoader], provides: [OnModuleInit] })
  const Root = moduleOf(log, 'Root', { providers: [Router, part(log, 'Bad', { hooks: ['init'], throws: { init: boom } })], lazyModules: [loadL, loadM] })

  const error = await startFailure(Root)

  assert.equal(error.cause, boom)
  assert.deepEqual(log, ['new Root', 'new Bad', 'new L', 'new Asker', 'init Bad', 'destroy Asker'])
})
