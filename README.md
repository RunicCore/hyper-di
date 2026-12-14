# `@hyperts/di` (`RunicCore/hyper-di`)

Zero-dependency, NestJS-shaped dependency injection container for **Web browsers**, **Node.js**, **Edge/Workers**, and **HyperTS native**. The entire module graph is checked before any constructor runs, lookups use prebuilt O(1) dense tables, and there is zero runtime `reflect-metadata`.

## Quick Start

```ts
import { Injectable, Module, OnModuleDestroy, describeClass, start } from '@hyperts/di'

@Injectable()
class Greeter {
  hello(name: string): string {
    return `Hello, ${name}!`
  }
}

class AppService implements OnModuleDestroy {
  readonly #greeter: Greeter

  constructor(greeter: Greeter) {
    this.#greeter = greeter
  }

  run(): string {
    return this.#greeter.hello('hyper-di')
  }

  onModuleDestroy(): void {
    console.log('shutting down')
  }
}
describeClass(AppService, {
  params: [Greeter],
  provides: [OnModuleDestroy],
  hooks: ['onModuleDestroy'],
})

@Module({ providers: [Greeter, AppService] })
class AppModule {}

// Works identically in Web browsers, Node.js, Deno, Bun, Workers, and HyperTS native.
const ac = new AbortController()
await using container = await start(AppModule, { signal: ac.signal })
console.log(container.getClass(AppService).run())
```

## Runtime Compatibility

| Target | Entry Condition | Dependencies |
| :--- | :--- | :--- |
| **Web (Vite / Rollup / esbuild / Browser ESM)** | `"default": "./dist/index.js"` (`"sideEffects": false`) | `0` (no `node:*`, no `DOM` globals required) |
| **Node.js / Deno / Bun / Workers** | `"default": "./dist/index.js"` + `"types": "./dist/index.d.ts"` | `0` |
| **HyperTS Native Compiler** | `"native": "./src/index.ts"` | `0` |

## Key Features

- **Fail before construction:** `checkModuleGraph` and `checkStart` validate missing providers, ambiguous tokens, module/provider cycles, and invalid scopes before running a single constructor or opening a single socket.
- **O(1) lookups:** `Container` and `ModuleRef` resolve singletons via a prebuilt dense `SlotTable` and transient providers via a prebuilt `ProviderLookup` (including generic `TypeId` base-class fallback).
- **Zero `reflect-metadata`:** Uses explicit `describeClass(...)` or build-time rewrites (`@exprtlabs/golem-di`, `@hyperts/compiler`, `@hyperts/ui`).
- **Stage 3 & legacy decorators:** `Module`, `Global`, and `Injectable` support both legacy `experimentalDecorators` and TC39 Stage 3 class decorators.
- **Explicit disposal & cancellation:** `Container` implements `[Symbol.asyncDispose]()`, and `start()` / `checkStart()` accept `{ signal?: AbortSignalLike }`.
- **Strict scope rules:** `Scope.DEFAULT` (singleton) and `Scope.TRANSIENT` are supported; `Scope.REQUEST` and transient controllers are consistently refused.

See [API.md](./API.md) for the complete reference.
