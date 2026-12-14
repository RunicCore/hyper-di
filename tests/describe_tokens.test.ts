// What the build writes for the container, written by hand: the parts of the seam that a writer that sees one file needs (T-2010).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Inject, Injectable, Module, ModuleGraphError, OnModuleInit, checkModuleGraph, describeClass } from '../src/index.ts'
import { typeIdFor } from '../src/internal.ts'
import type { GraphProblem } from '../src/index.ts'

test('typeIdFor gives one object for one key and another for another key, and names the type without its path', () => {
  // protects: T-2010 two files that write one key must meet at one TypeId; two declarations of one name must not
  assert.equal(typeIdFor('app/clock.ts:Clock'), typeIdFor('app/clock.ts:Clock'))
  assert.notEqual(typeIdFor('app/clock.ts:Clock'), typeIdFor('app/shadow/clock.ts:Clock'))
  assert.equal(typeIdFor('app/repo.ts:Repository<app/user.ts:User,i:string>').name, 'Repository<User,string>')
})

test('a subclass with no parameter list in its description takes the parameters of its base class, also a base that sits in another description chain', () => {
  // protects: T-2010 a subclass of a class with parameters must not be built with none; the writer of one file cannot copy the list of a base class from another file
  const Clock = typeIdFor('clock.ts:Clock')
  class SystemClock {}
  describeClass(SystemClock, { provides: [Clock] })
  class Base {
    clock: unknown
    constructor(clock: unknown) {
      this.clock = clock
    }
  }
  describeClass(Base, { params: [Clock] })
  class Middle extends Base {}
  describeClass(Middle, { provides: [Base] })
  class Leaf extends Middle {}
  describeClass(Leaf, {})
  class AppModule {}
  Module({ providers: [SystemClock, Leaf] })(AppModule)

  const leaf = checkModuleGraph(AppModule).root.providers[1]!

  assert.deepEqual(leaf.resolved.map((to) => to?.label), ['SystemClock'])
})

test('a class offers its base classes and what the descriptions of its base classes list', () => {
  // protects: T-2010 the interface of a base class in another file is not lost when only the base class is listed
  const Closer = typeIdFor('closer.ts:Closer')
  class Base {}
  describeClass(Base, { provides: [Closer] })
  class Derived extends Base {}
  describeClass(Derived, { provides: [Base] })
  class User {
    closer: unknown
    constructor(closer: unknown) {
      this.closer = closer
    }
  }
  describeClass(User, { params: [Closer] })
  class Other {}
  describeClass(Other, { provides: [Closer] })
  class AppModule {}
  Module({ providers: [Derived, Other, User] })(AppModule)

  let problems: readonly GraphProblem[] = []
  assert.throws(
    () => checkModuleGraph(AppModule),
    (error) => {
      if (!(error instanceof ModuleGraphError)) return false
      problems = error.problems
      return true
    },
  )

  assert.deepEqual(problems.map((problem) => problem.kind), ['ambiguous'])
})

test('an undefined place in the parameter list is the parameter that carries @Inject, and without it the parameter has no token', () => {
  // protects: T-2010 the writer cannot give a token to a parameter with @Inject; the decorator does, and a missing one stays a named start error
  class Settings {}
  class Service {
    a: unknown
    b: unknown
    constructor(a: unknown, b: unknown) {
      this.a = a
      this.b = b
    }
  }
  describeClass(Service, { params: [undefined, Settings] })
  Inject('DB')(Service, undefined, 0)
  Injectable()(Service)
  class Loose {
    a: unknown
    constructor(a: unknown) {
      this.a = a
    }
  }
  describeClass(Loose, { params: [undefined] })
  class Fine {}
  Module({ providers: [Service, Settings, { provide: 'DB', useValue: 1 }] })(Fine)
  class Broken {}
  Module({ providers: [Loose] })(Broken)

  assert.equal(checkModuleGraph(Fine).root.providers[0]!.resolved[0]?.label, '"DB"')
  assert.throws(() => checkModuleGraph(Broken), /Loose has no token for constructor parameter 0/)
})

test('the hook interface is the key that the build writes for an import from the package, and a subclass of a hook class passes the hook check', () => {
  // protects: T-2010 a subclass inherits the hook method of its base class: with only the base class listed it must still offer the hook interface
  assert.equal(OnModuleInit, typeIdFor('@hyperts/di:OnModuleInit'))
  class Warm {
    onModuleInit(): void {}
  }
  describeClass(Warm, { provides: [OnModuleInit] })
  class Hot extends Warm {}
  describeClass(Hot, { provides: [Warm] })
  class AppModule {}
  Module({ providers: [Hot] })(AppModule)

  assert.equal(checkModuleGraph(AppModule).root.providers.length, 1)
})

test('an ask for a generic that nothing offers exactly is answered by the provider of the class itself, and a subclass of another argument is no candidate', () => {
  // protects: T-2010 `Cache` listed as itself must answer `Cache<string>`; a `Cache<number>` subclass must not
  class Cache {}
  const ofString = typeIdFor('cache.ts:Cache<i:string>', Cache)
  class NumberCache extends Cache {}
  describeClass(NumberCache, { provides: [Cache, typeIdFor('cache.ts:Cache<i:number>', Cache)] })
  class Reader {
    cache: unknown
    constructor(cache: unknown) {
      this.cache = cache
    }
  }
  describeClass(Reader, { params: [ofString] })
  class Single {}
  Module({ providers: [Cache, NumberCache, Reader] })(Single)
  class One {}
  Module({ providers: [Cache], exports: [Cache] })(One)
  class Two {}
  Module({ providers: [Cache], exports: [Cache] })(Two)
  class Both {}
  Module({ imports: [One, Two], providers: [Reader] })(Both)

  assert.equal(checkModuleGraph(Single).root.providers[2]!.resolved[0]?.label, 'Cache')
  assert.equal(typeIdFor('cache.ts:Cache<i:string>'), ofString)
  // Two providers of the class itself follow the normal rule for an ask.
  assert.throws(() => checkModuleGraph(Both), /2 providers offer Cache<string>/)
})
