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
- **Zero `reflect-metadata`:** Uses explicit `describeClass(...)` or `@hyperts/di`'s built-in optional Golem compile-time DI plugin.
- **Stage 3 & legacy decorators:** `Module`, `Global`, and `Injectable` support both legacy `experimentalDecorators` and TC39 Stage 3 class decorators.
- **Explicit disposal & cancellation:** `Container` implements `[Symbol.asyncDispose]()`, and `start()` / `checkStart()` accept `{ signal?: AbortSignalLike }`.
- **Strict scope rules:** `Scope.DEFAULT` (singleton) and `Scope.TRANSIENT` are supported; `Scope.REQUEST` and transient controllers are consistently refused.

## Compile-Time DI with Golem (Optional)

`@hyperts/di` ships a built-in, optional Golem plugin (`@exprtlabs/golem` is an optional peer dependency; the runtime stays 100% zero-dependency and universal).

**Requirements for Golem auto-discovery:**
1. List `@hyperts/di` directly in your application's `package.json` (`dependencies`, `devDependencies`, or `optionalDependencies`) — Golem only scans direct package dependencies (even if `@hyperts/di` is also installed transitively via another framework package).
2. Pair the `di` block with at least one Golem generator block (such as `model:` or `ts-openapi:`) in `golem.yaml`, as `@exprtlabs/golem` 1.2 requires at least one generator job:

```yaml
# golem.yaml
version: 1
model:
  sources: ["src/**/*.model.ts"]
di:
  extensions:
    hyperts: {}
```

At build time, the plugin automatically emits `describeClass(...)` metadata for `@Injectable()`, `@Controller()`, `@Module()`, and lifecycle-implementing classes, promotes `import type` class bindings used as constructor tokens, rewrites `bind<T>(Impl)` into `bindId(typeIdFor(...), Impl)` (or `{ provide: Class, useClass: Impl }`), and reports compile-time diagnostics (`RUNDI1001`–`RUNDI1005`).

## Why `Scope.REQUEST` Is Refused (and What to Use Instead)

`@hyperts/di` refuses `Scope.REQUEST` at `checkModuleGraph()` / `start()` time before any constructor runs. In request-scoped DI containers (such as NestJS), `Scope.REQUEST` is a frequent source of severe latency, memory, and architecture bugs:

1. **Contagious scope bubbling:** Marking one leaf provider `Scope.REQUEST` silently forces every service, guard, interceptor, and controller that depends on it to become request-scoped too. One leaf annotation can convert half the application graph from singletons into per-request allocations.
2. **Per-request DI subgraph rebuilds & GC stalls:** Instead of an O(1) singleton lookup, every incoming request creates a new DI context, walks the dependency chain, and instantiates fresh copies of controllers and services. Under load, this adds significant CPU overhead and V8 GC pause spikes to `p99` tail latency.
3. **Breaks immutable boot-time containers:** A container built and frozen once at startup cannot allocate new request-scoped provider graphs on the fly.
4. **Ambiguous cleanup on aborts and timers:** Request-scoped instances have fragile teardown semantics when clients disconnect mid-stream or background timers outlive a request.

### Scope Comparison

| Scope | Supported | Construction & Lifetime | Graph Contagion |
| :--- | :--- | :--- | :--- |
| `Scope.DEFAULT` | Yes | Constructed once at `start()`; O(1) lookup, zero per-request DI allocation. | None |
| `Scope.TRANSIENT` | Yes | One instance per injection site at `start()`, or a fresh caller-owned instance per explicit `container.resolve(Cls, supplied)` call. | **Stops at singletons** (a singleton injecting a transient provider stays a singleton) |
| `Scope.REQUEST` | **Refused** | Rebuilds controllers and service chains on every request. | **Bubbles up** every ancestor in the dependency graph |

### Recommended Patterns Instead of `Scope.REQUEST`

- **HTTP servers & microservices (default):** Keep all controllers, guards, interceptors, and services as `Scope.DEFAULT` singletons. Pass request data explicitly via method parameters or a request context object (`ctx`). For ambient framework-only metadata (such as trace IDs or locale), let the framework own a tiny, bounded leaf `AsyncLocalStorage` store (zero references to `req`/`res`/sockets).
- **Per-call or per-screen fresh state with caller inputs:** Mark only the entry class `Scope.TRANSIENT`, declare caller inputs in `StartOptions.supplied`, and resolve it explicitly where needed:

```ts
import { Injectable, Module, Scope, describeClass, start } from '@hyperts/di'

const RouteProps = Symbol('RouteProps')

@Injectable({ scope: Scope.TRANSIENT })
class ScreenModel {
  readonly props: { readonly id: string }

  constructor(props: { readonly id: string }) {
    this.props = props
  }
}
describeClass(ScreenModel, { params: [RouteProps] })

@Module({ providers: [ScreenModel] })
class AppModule {}

const container = await start(AppModule, { supplied: [RouteProps] })
const model = await container.resolveClass(ScreenModel, new Map([[RouteProps, { id: '42' }]]))
```

The allocation cost stays strictly at that `resolveClass()` call site—never bubbling into singletons.

See [API.md](./API.md) for the complete reference.
