# `@hyperts/di` API Reference

## Decorators & Metadata (`@hyperts/di`)

- `Module(metadata: ModuleMetadata)` — Declares a module class (`imports`, `providers`, `controllers`, `exports`, `lazyModules`). Supports legacy and TC39 Stage 3 class decorators.
- `Global()` — Makes a module's exports visible to every module in the root graph. Supports legacy and Stage 3 class decorators.
- `Injectable(options?: InjectableOptions)` — Marks a class injectable (`{ scope?: ScopeValue }`). Supports legacy and Stage 3 class decorators.
- `Inject(token)` / `Optional()` — Parameter decorators for constructor injection (property `@Inject()` is refused by design).
- `describeClass(cls, description: ClassDescription)` — Static metadata seam (`params`, `provides`, `factory`, `hooks`) used by build-time rewrites and explicit wiring without `reflect-metadata`.
- `Scope`: `{ DEFAULT: 0, TRANSIENT: 1, REQUEST: 2 }` (`Scope.REQUEST` is refused consistently across graph check and container creation).
- `bind<T>(cls)` / `forwardRef(fn)` / `isClassToken(token)`.

## Container & Lifecycle (`@hyperts/di`)

- `start(root, options?: StartOptions): Promise<Container>`
  - `StartOptions`: `{ loads?: LazyPort, supplied?: readonly Token[], lazyChecked?: boolean, signal?: AbortSignalLike }`
  - `AbortSignalLike`: `{ readonly aborted: boolean, readonly reason?: unknown, throwIfAborted(): void }` (satisfied structurally by Web, Node.js, Workers, Deno, Bun, and HyperTS `AbortSignal` with zero ambient type dependencies).
- `checkStart(root, options?): Promise<void>` — Validates the root graph and all declared lazy modules without constructing providers or running hooks.
- `checkModuleGraph(root, options?): ModuleGraph` — Validates the entire module graph before any constructor runs, throwing `ModuleGraphError` listing every problem.
- `Container`:
  - `graph: ModuleGraph`
  - `get<T>(token: Token): T` — O(1) singleton lookup via prebuilt dense `SlotTable`.
  - `getClass<T>(token: ClassToken<T>): T` — O(1) class-token lookup narrowed via `instanceof` without casts.
  - `resolve<T>(token: Token, supplied?: ReadonlyMap<Token, unknown>): Promise<T>` — Instantiates a transient provider.
  - `resolveClass<T>(token: ClassToken<T>, supplied?: ReadonlyMap<Token, unknown>): Promise<T>` — Instantiates a transient class provider narrowed via `instanceof` without casts.
  - `load(source: LazyModuleSource): Promise<ModuleRef>` — Loads a declared lazy module on demand.
  - `close(signal?: string, stop?: () => unknown): Promise<void>` — Runs reverse-order shutdown hooks.
  - `[Symbol.asyncDispose](): Promise<void>` — Delegates to `close()`.
- `ModuleRef` (returned by `Container.load` / `LazyModuleLoader.load`):
  - `get<T>(token: Token, options?: { readonly strict?: boolean }): T`
  - `getClass<T>(token: ClassToken<T>, options?: { readonly strict?: boolean }): T`
  - `resolve<T>(token: Token, supplied?: ReadonlyMap<Token, unknown>): Promise<T>`
  - `resolveClass<T>(token: ClassToken<T>, supplied?: ReadonlyMap<Token, unknown>): Promise<T>`

```ts
const guard = container.getClass(AuthGuard)
const model = await container.resolveClass(TaskViewModel, new Map([[RouteProps, props]]))
const lazyRef = await container.load(loadTasksModule)
const lazyModel = await lazyRef.resolveClass(LazyTaskModel, new Map([[RouteProps, props]]))
```

- Lifecycle interfaces & tokens (both value `TypeId` and TypeScript `interface` share the same name):
  - `OnModuleInit` (`onModuleInit()`)
  - `OnApplicationBootstrap` (`onApplicationBootstrap()`)
  - `OnModuleDestroy` (`onModuleDestroy()`)
  - `BeforeApplicationShutdown` (`beforeApplicationShutdown(signal?: string)`)
  - `OnApplicationShutdown` (`onApplicationShutdown(signal?: string)`)
- Errors: `ModuleGraphError`, `StartError`, `LazyCallerGone`.

## Build & Host Bridge Internals (`@hyperts/di/internal`)

- Build-time rewrite helpers emitted by `@exprtlabs/golem-di`, `@hyperts/compiler`, and `@hyperts/ui`: `bindId`, `diArg`, `typeIdFor`.
- Host multi-realm bridge helpers (`takeTables`, `portAttach`, `serveLoads`, `lookupNodesOf`, `sharedTokens`, `rebindPlan`, `cleanUpFailedStart`, `keyOfTypeId`, `tokenName`): used by private host bridges (such as `@hyperts/di-realms`) without pulling thread primitives into universal `@hyperts/di`.
