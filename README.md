# `@hyperts/di` (`RunicCore/hyper-di`)

Zero-dependency, NestJS-shaped dependency injection container for **Web browsers**, **Node.js**, **Edge/Workers**, and **HyperTS native**. The entire module graph is checked before any constructor runs, lookups use a prebuilt O(1) dense slot table, and there is zero runtime `reflect-metadata`.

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
  constructor(private readonly greeter: Greeter) {}

  run(): string {
    return this.greeter.hello('hyper-di')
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

- **Fail before construction:** `checkModuleGraph` validates missing providers, ambiguous tokens, module/provider cycles, and invalid scopes before running a single constructor or opening a single socket.
- **O(1) dense slot table:** `container.get`, `container.getClass`, `container.resolve`, and `container.resolveClass` resolve tokens via a prebuilt dense table instead of linear scans.
- **Zero `reflect-metadata`:** Uses explicit `describeClass(...)` or build-time rewrites (`@exprtlabs/golem-di`, `@hyperts/compiler`, `@hyperts/ui`).
- **Stage 3 & legacy decorators:** `Module`, `Global`, and `Injectable` support both legacy `experimentalDecorators` and TC39 Stage 3 class decorators.
- **Explicit disposal & cancellation:** `Container` implements `[Symbol.asyncDispose]()`, and `start()` accepts `{ signal?: AbortSignalLike }`.
- **Strict scope rules:** `Scope.DEFAULT` (singleton) and `Scope.TRANSIENT` are supported; `Scope.REQUEST` is consistently refused.

See [API.md](./API.md) for the complete reference.
