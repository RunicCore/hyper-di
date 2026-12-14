// The seam is written by hand here, the way the build writes it: one describeClass(...) call after the class, with literal tokens.
// Decorators are plain calls (Node's type stripping has no decorator syntax): `Module({...})(AppModule)` is `@Module({...}) class AppModule`.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Global, Inject, Injectable, Module, Optional, Scope, checkModuleGraph, describeClass, forwardRef, ModuleGraphError } from '../src/index.ts'
import type { GraphProblem, TypeId } from '../src/index.ts'
import { typeIdFor } from '../src/internal.ts'

/** Runs the check, expects the start error, and returns its problems. */
function startProblems(root: Function): readonly GraphProblem[] {
  let caught: ModuleGraphError | undefined
  assert.throws(
    () => checkModuleGraph(root),
    (error) => {
      assert.ok(error instanceof ModuleGraphError)
      caught = error
      return true
    },
  )
  return caught!.problems
}

const summary = (problems: readonly GraphProblem[]) => problems.map((problem) => `${problem.kind}: ${problem.path.join(' > ')}`)

test('missing provider, cycle and ambiguous type are reported together, each with its path, and no constructor ran', () => {
  // protects: T-2007 one start error for the whole graph, before any constructor
  const ran: string[] = []
  const IClock: TypeId = { name: 'IClock' }
  class SystemClock {
    constructor() {
      ran.push('SystemClock')
    }
  }
  class FixedClock {
    constructor() {
      ran.push('FixedClock')
    }
  }
  describeClass(SystemClock, { provides: [IClock] })
  describeClass(FixedClock, { provides: [IClock] })
  class Smtp {}
  class Mailer {
    smtp: Smtp
    constructor(smtp: Smtp) {
      ran.push('Mailer')
      this.smtp = smtp
    }
  }
  describeClass(Mailer, { params: [Smtp] })
  class Report {
    clock: SystemClock
    constructor(clock: SystemClock) {
      ran.push('Report')
      this.clock = clock
    }
  }
  describeClass(Report, { params: [IClock] })
  class A {
    b: unknown
    constructor(b: unknown) {
      ran.push('A')
      this.b = b
    }
  }
  class B {
    a: unknown
    constructor(a: unknown) {
      ran.push('B')
      this.a = a
    }
  }
  describeClass(A, { params: [B] })
  describeClass(B, { params: [A] })
  class FeatureModule {}
  Module({ providers: [Mailer, SystemClock, FixedClock, Report, A, B] })(FeatureModule)
  class AppModule {}
  Module({ imports: [FeatureModule] })(AppModule)

  const problems = startProblems(AppModule)

  assert.deepEqual(summary(problems), [
    'missing: AppModule > FeatureModule > Mailer > parameter 0 (Smtp)',
    'ambiguous: AppModule > FeatureModule > Report > parameter 0 (IClock)',
    'cycle: AppModule > FeatureModule > A > B > A',
  ])
  assert.deepEqual(ran, [])
})

test('an explicit { provide } binding settles an ambiguous type, and a passing check creates nothing', () => {
  // protects: T-2007 the spec's way out of an ambiguous type
  const ran: string[] = []
  const IClock: TypeId = { name: 'IClock' }
  class SystemClock {
    constructor() {
      ran.push('SystemClock')
    }
  }
  class FixedClock {
    constructor() {
      ran.push('FixedClock')
    }
  }
  describeClass(SystemClock, { provides: [IClock] })
  describeClass(FixedClock, { provides: [IClock] })
  class Report {
    clock: unknown
    constructor(clock: unknown) {
      ran.push('Report')
      this.clock = clock
    }
  }
  describeClass(Report, { params: [IClock] })
  class AppModule {}
  Module({ providers: [SystemClock, FixedClock, { provide: IClock, useClass: FixedClock }, Report] })(AppModule)

  const graph = checkModuleGraph(AppModule)

  const report = graph.root.providers.find((provider) => provider.label === 'Report')
  assert.equal(report?.resolved[0]?.cls, FixedClock)
  assert.deepEqual(ran, [])
})

test('two classes that implement the same interface are no conflict when no parameter asks for it', () => {
  // protects: T-2007 OnModuleInit-style types offered twice and never asked
  const OnModuleInit: TypeId = { name: 'OnModuleInit' }
  class Cache {}
  class Queue {}
  describeClass(Cache, { provides: [OnModuleInit] })
  describeClass(Queue, { provides: [OnModuleInit] })
  class AppModule {}
  Module({ providers: [Cache, Queue] })(AppModule)

  assert.equal(checkModuleGraph(AppModule).root.providers.length, 2)
})

test('a class and its subclass both in scope make an ask for the base class ambiguous', () => {
  // protects: T-2007 a class offers its base classes
  class Base {}
  class Derived extends Base {}
  describeClass(Derived, { provides: [Base] })
  class User {
    base: Base
    constructor(base: Base) {
      this.base = base
    }
  }
  describeClass(User, { params: [Base] })
  class AppModule {}
  Module({ providers: [Base, Derived, User] })(AppModule)

  assert.deepEqual(summary(startProblems(AppModule)), ['ambiguous: AppModule > User > parameter 0 (Base)'])
})

test('@Inject(TOKEN) replaces the token that the build wrote for a parameter', () => {
  // protects: T-2007 the override of a parameter
  const ran: string[] = []
  class Repo {}
  class Service {
    dep: unknown
    constructor(dep: unknown) {
      ran.push('Service')
      this.dep = dep
    }
  }
  describeClass(Service, { params: [Repo] })
  Inject('DB_URL')(Service, undefined, 0)
  class AppModule {}
  Module({ providers: [Service, { provide: 'DB_URL', useValue: 'db://' }] })(AppModule)

  const graph = checkModuleGraph(AppModule)

  const service = graph.root.providers[0]
  assert.ok(service !== undefined)
  assert.equal(service.resolved[0]?.explicit, 'DB_URL')
  assert.deepEqual(ran, [])
})

test('with no description, a parameter without @Inject has no token and the start names the class and the parameter', () => {
  // protects: T-2007 no silent skip of a parameter the container cannot read
  class Repo {}
  class Service {
    a: unknown
    b: unknown
    constructor(a: unknown, b: unknown) {
      this.a = a
      this.b = b
    }
  }
  Inject(Repo)(Service, undefined, 0)
  class AppModule {}
  Module({ providers: [Repo, Service] })(AppModule)

  const problems = startProblems(AppModule)

  assert.deepEqual(summary(problems), ['invalid: AppModule > Service > parameter 1'])
  assert.match(problems[0]?.message ?? '', /Service has no token for constructor parameter 1/)
})

test('an optional parameter with no provider is no error', () => {
  // protects: T-2007 @Optional
  class Metrics {}
  class Service {
    metrics: Metrics | undefined
    constructor(metrics?: Metrics) {
      this.metrics = metrics
    }
  }
  describeClass(Service, { params: [Metrics] })
  Optional()(Service, undefined, 0)
  class AppModule {}
  Module({ providers: [Service] })(AppModule)

  const graph = checkModuleGraph(AppModule)

  assert.equal(graph.root.providers[0]?.resolved[0], null)
})

test('a provider that its module does not export is missing for another module; an export makes it visible, also through a re-export', () => {
  // protects: T-2007 scope of a module
  class Hidden {}
  class Shown {}
  class Wrapper {}
  class Consumer {
    shown: Shown
    hidden: Hidden
    constructor(shown: Shown, hidden: Hidden) {
      this.shown = shown
      this.hidden = hidden
    }
  }
  describeClass(Consumer, { params: [Shown, Hidden] })
  class InnerModule {}
  Module({ providers: [Hidden, Shown], exports: [Shown] })(InnerModule)
  class OuterModule {}
  Module({ imports: [InnerModule], exports: [InnerModule] })(OuterModule)
  class AppModule {}
  Module({ imports: [OuterModule], providers: [Consumer, Wrapper] })(AppModule)

  assert.deepEqual(summary(startProblems(AppModule)), ['missing: AppModule > Consumer > parameter 1 (Hidden)'])
})

test('the exports of a global module are visible to every module, and a dynamic module record is a module', () => {
  // protects: T-2007 @Global and forRoot-style records
  class Config {}
  class ConfigModule {}
  Module({})(ConfigModule)
  Global()(ConfigModule)
  const configRecord = { module: ConfigModule, providers: [Config], exports: [Config] }
  class Consumer {
    config: Config
    constructor(config: Config) {
      this.config = config
    }
  }
  describeClass(Consumer, { params: [Config] })
  class FeatureModule {}
  Module({ providers: [Consumer] })(FeatureModule)
  class AppModule {}
  Module({ imports: [configRecord, FeatureModule] })(AppModule)

  const graph = checkModuleGraph(AppModule)

  const consumer = graph.modules[2]?.providers[0]
  assert.ok(consumer !== undefined)
  assert.equal(consumer.resolved[0]?.cls, Config)
})

test('modules that import each other in a loop are a cycle with its path', () => {
  // protects: T-2007 module import cycle
  class ModuleB {}
  class ModuleA {}
  Module({ imports: [ModuleA] })(ModuleB)
  Module({ imports: [ModuleB] })(ModuleA)
  class AppModule {}
  Module({ imports: [ModuleA] })(AppModule)

  assert.deepEqual(summary(startProblems(AppModule)), ['cycle: AppModule > ModuleA > ModuleB > ModuleA'])
})

test('Scope.REQUEST and forwardRef are start errors whose text names the fix, reported with the other problems', () => {
  // protects: T-2007 refused forms
  class PerRequest {}
  Injectable({ scope: Scope.REQUEST })(PerRequest)
  class Lazy {}
  class Needs {
    lazy: unknown
    constructor(lazy: unknown) {
      this.lazy = lazy
    }
  }
  describeClass(Needs, { params: [Lazy] })
  Inject(forwardRef(() => Lazy))(Needs, undefined, 0)
  class Missing {}
  class NeedsMissing {
    missing: Missing
    constructor(missing: Missing) {
      this.missing = missing
    }
  }
  describeClass(NeedsMissing, { params: [Missing] })
  class LaterModule {}
  class AppModule {}
  Module({ imports: [forwardRef(() => LaterModule)], providers: [PerRequest, Needs, NeedsMissing] })(AppModule)

  const problems = startProblems(AppModule)

  assert.deepEqual(summary(problems), [
    'refused: AppModule > PerRequest',
    'refused: AppModule',
    'refused: AppModule > Needs > parameter 0',
    'missing: AppModule > NeedsMissing > parameter 0 (Missing)',
  ])
  assert.match(problems[1]?.message ?? '', /forwardRef is not supported .*move the part that both sides share into a third provider/)
  assert.match(problems[0]?.message ?? '', /Scope\.REQUEST.*Scope\.DEFAULT.*Scope\.TRANSIENT/)
})

test('Scope.TRANSIENT is recorded and passes the start check', () => {
  // protects: T-2007 transient scope stays a recorded value for the later creation task
  class Tool {}
  Injectable({ scope: Scope.TRANSIENT })(Tool)
  class AppModule {}
  Module({ providers: [Tool] })(AppModule)

  assert.equal(checkModuleGraph(AppModule).root.providers[0]?.scope, Scope.TRANSIENT)
})

// At module level: the compiled class has one prototype, which a field decorator receives (a class made in a callback has one per call and is refused by name there).
class Undecorated {}

test('decorators that cannot be recorded throw where they are called', () => {
  // protects: T-2007 no silent skip of a decoration that the container cannot honor
  class Again {}
  describeClass(Again, {})

  assert.throws(() => Inject('X')(Undecorated.prototype, 'field', 0), /marks a constructor parameter only/)
  assert.throws(() => Optional()(Undecorated, 'method', 1), TypeError)
  assert.throws(() => describeClass(Again, {}), /called twice for Again/)
})

test('a subclass with no description of its own, under a base class that takes parameters, is a start error naming the class', () => {
  // protects: T-2007 a subclass must not read zero parameters when its base class takes some
  class Repo {}
  class Base {
    repo: Repo
    constructor(repo: Repo) {
      this.repo = repo
    }
  }
  describeClass(Base, { params: [Repo] })
  class Sub extends Base {}
  class AppModule {}
  Module({ providers: [Repo, Sub] })(AppModule)

  const problems = startProblems(AppModule)

  assert.deepEqual(summary(problems), ['invalid: AppModule > Sub'])
  assert.match(problems[0]?.message ?? '', /Sub has no description .* its base class Base takes parameters.*describeClass\(Sub, \{ params \}\)/)
})

test('a subclass takes the scope of its base class, so a subclass of a REQUEST class is refused', () => {
  // protects: T-2007 scope is inherited as in NestJS
  class PerRequest {}
  Injectable({ scope: Scope.REQUEST })(PerRequest)
  class PerRequestSub extends PerRequest {}
  class AppModule {}
  Module({ providers: [PerRequestSub] })(AppModule)

  const problems = startProblems(AppModule)

  assert.deepEqual(summary(problems), ['refused: AppModule > PerRequestSub'])
  assert.match(problems[0]?.message ?? '', /Scope\.REQUEST.*Scope\.DEFAULT.*Scope\.TRANSIENT/)
})

test('an ambiguous ask names each candidate with where it comes from, and the fix: list one, or bind one', () => {
  // protects: T-2007 the user's rule: more than one in scope fails, and the error says how to fix it
  const IClock: TypeId = { name: 'IClock' }
  class SystemClock {}
  class FixedClock {}
  describeClass(SystemClock, { provides: [IClock] })
  describeClass(FixedClock, { provides: [IClock] })
  class Report {
    clock: unknown
    constructor(clock: unknown) {
      this.clock = clock
    }
  }
  describeClass(Report, { params: [IClock] })
  class SystemTimeModule {}
  Module({ providers: [SystemClock], exports: [SystemClock] })(SystemTimeModule)
  class FixedTimeModule {}
  Module({ providers: [FixedClock], exports: [FixedClock] })(FixedTimeModule)
  class AppModule {}
  Module({ imports: [SystemTimeModule, FixedTimeModule], providers: [Report] })(AppModule)

  const problems = startProblems(AppModule)

  assert.equal(
    problems[0]?.message,
    '2 providers offer IClock: SystemClock (from SystemTimeModule, imported by AppModule); FixedClock (from FixedTimeModule, imported by AppModule). ' +
      'Fix: list only one of them in the providers, or add one explicit binding bind<IClock>(<SystemClock or FixedClock>).',
  )
})

test('a provider of the module itself wins over an export of an imported module for the same type', () => {
  // protects: T-2243 NestJS shape (D-38): the module's own provider, not an ambiguity error
  const IClock: TypeId = { name: 'IClock' }
  class SystemClock {}
  class FixedClock {}
  describeClass(SystemClock, { provides: [IClock] })
  describeClass(FixedClock, { provides: [IClock] })
  class Report {
    clock: unknown
    constructor(clock: unknown) {
      this.clock = clock
    }
  }
  describeClass(Report, { params: [IClock] })
  class TimeModule {}
  Module({ providers: [FixedClock], exports: [FixedClock] })(TimeModule)
  class AppModule {}
  Module({ imports: [TimeModule], providers: [SystemClock, Report] })(AppModule)

  const report = checkModuleGraph(AppModule).root.providers.find((provider) => provider.label === 'Report')

  assert.equal(report?.resolved[0]?.label, 'SystemClock')
})

test('the same class listed twice in one module is one provider, not an ambiguous pair', () => {
  // protects: T-2007 NestJS keeps a provider once
  class Repo {}
  class Service {
    repo: Repo
    constructor(repo: Repo) {
      this.repo = repo
    }
  }
  describeClass(Service, { params: [Repo] })
  class AppModule {}
  Module({ providers: [Repo, Repo, Service] })(AppModule)

  const graph = checkModuleGraph(AppModule)

  assert.equal(graph.root.providers.length, 2)
})

test('a module class that takes constructor parameters is refused with its fix', () => {
  // protects: T-2008 a module class is created with no arguments, so its parameters must not silently read undefined
  class Config {}
  class FeatureModule {
    config: Config
    constructor(config: Config) {
      this.config = config
    }
  }
  describeClass(FeatureModule, { params: [Config] })
  Module({ providers: [Config] })(FeatureModule)
  class AppModule {}
  Module({ imports: [FeatureModule] })(AppModule)

  const problems = startProblems(AppModule)

  assert.deepEqual(summary(problems), ['refused: AppModule > FeatureModule'])
  assert.match(problems[0]?.message ?? '', /FeatureModule takes constructor parameters.*Fix: move what it needs into a provider/)
})

test('a useClass provider starts when its class offers the token: by describeClass, by a base class, by its base-class chain, or as the generic class itself', () => {
  // protects: T-2108 the check reads what implicit resolution reads (offersOf), so no binding that resolves by type is refused
  const IClock: TypeId = { name: 'IClock' }
  class Cache {}
  describeClass(Cache, {})
  const CacheOfString = typeIdFor('cache.ts:Cache<i:string>', Cache)
  class Described {}
  describeClass(Described, { provides: [IClock] })
  class ClockBase {}
  describeClass(ClockBase, { provides: [IClock] })
  class ClockChild extends ClockBase {}
  describeClass(ClockChild, {})
  class Mailer {}
  class SmtpMailer extends Mailer {}
  class Plain {}
  class AppModule {}
  Module({
    providers: [
      { provide: IClock, useClass: Described },
      { provide: IClock, useClass: ClockChild },
      { provide: Mailer, useClass: SmtpMailer },
      { provide: Plain, useClass: Plain },
      { provide: CacheOfString, useClass: Cache },
      { provide: 'NAME', useClass: Plain },
      { provide: Symbol('any'), useClass: Plain },
    ],
  })(AppModule)

  assert.equal(checkModuleGraph(AppModule).root.providers.length, 7)
})

test('a useClass provider whose class does not offer the token is refused by name, also a class with no description, and the hint names no TypeId call', () => {
  // protects: T-2108 R-55: a binding that NestJS would accept at start and break at first use is refused at start
  const IClock: TypeId = { name: 'IClock' }
  class Plain {}
  class Described {}
  describeClass(Described, { provides: [] })
  class Base {}
  class Unrelated {}
  class AppModule {}
  Module({ providers: [{ provide: IClock, useClass: Plain }, { provide: IClock, useClass: Described }, { provide: Base, useClass: Unrelated }] })(AppModule)

  const problems = startProblems(AppModule)

  assert.deepEqual(summary(problems), ['invalid: AppModule > IClock', 'invalid: AppModule > IClock', 'invalid: AppModule > Base'])
  assert.match(problems[0]?.message ?? '', /IClock is bound to the class Plain, which does not offer it\. Fix: add IClock to the extends or implements clause of Plain/)
  assert.doesNotMatch(problems[0]?.message ?? '', /typeIdOf|bind\(/)
  assert.match(problems[2]?.message ?? '', /Base is bound to the class Unrelated, which does not offer it/)
})

test('a subclass of a generic class bound to the generic token is refused by name: it can have another argument', () => {
  // protects: T-2108 only the generic class itself answers Cache<string> (as an ask for it does), never a subclass the build did not list for it
  class Cache {}
  describeClass(Cache, {})
  const CacheOfString = typeIdFor('cache.ts:Cache<i:string>', Cache)
  class NumberCache extends Cache {}
  describeClass(NumberCache, {})
  class AppModule {}
  Module({ providers: [{ provide: CacheOfString, useClass: NumberCache }] })(AppModule)

  const problems = startProblems(AppModule)

  assert.deepEqual(summary(problems), ['invalid: AppModule > Cache<string>'])
  assert.match(problems[0]?.message ?? '', /Cache<string> is bound to the class NumberCache, which does not offer it/)
})

test('a class listed as a provider and as a controller is refused, in one module or in two', () => {
  class Both {}
  describeClass(Both, { params: [] })
  class SameModule {}
  Module({ providers: [Both], controllers: [Both] })(SameModule)
  class Other {}
  Module({ controllers: [Both] })(Other)
  class TwoModules {}
  Module({ imports: [Other], providers: [Both] })(TwoModules)

  assert.deepEqual(startProblems(SameModule).map((problem) => problem.message), ['Both is listed as a provider and as a controller (in SameModule). Fix: list it in controllers only, so that one instance serves both.'])
  assert.deepEqual(startProblems(TwoModules).map((problem) => problem.kind), ['refused'])
})
