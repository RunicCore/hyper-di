# `@hyperts/di` API Reference

## Decorators & Metadata (`@hyperts/di`)

- `Module(metadata: ModuleMetadata)` — Declares a module class (`imports`, `providers`, `controllers`, `exports`, `lazyModules`). Supports legacy and TC39 Stage 3 class decorators.
- `Global()` — Makes a module's exports visible to every module in the root graph. Supports legacy and Stage 3 class decorators.
- `Injectable(options?: InjectableOptions)` — Marks a class injectable (`{ scope?: ScopeValue }`). Supports legacy and Stage 3 class decorators.
- `Inject(token)` / `Optional()` — Parameter decorators for constructor injection (property `@Inject()` is refused by design).
- `describeClass(cls, description: ClassDescription)` — Static metadata seam (`params`, `provides`, `factory`, `hooks`) used by build-time rewrites and explicit wiring without `reflect-metadata`.
- `Scope`: `{ DEFAULT: 0, TRANSIENT: 1, REQUEST: 2 }` (`Scope.REQUEST` and `Scope.TRANSIENT` controllers are refused consistently across graph check and container creation).
- `bind<T>(cls)` / `forwardRef(fn)` / `isClassToken(token)`.

### Supported Provider Forms
- Plain class: `MyService`
- Explicit class binding: `{ provide: TOKEN, useClass: MyImpl, scope?: ScopeValue }` (or `bind<MyInterface>(MyImpl)` rewritten at build time to `bindId`)
- Value provider: `{ provide: TOKEN, useValue: value, scope?: ScopeValue }`
- Factory provider: `{ provide: TOKEN, useFactory: (...args) => valueOrPromise, inject?: readonly (Token | { token: Token, optional: boolean })[], scope?: ScopeValue }`
- Alias provider: `{ provide: TOKEN, useExisting: TargetToken, scope?: ScopeValue }` (inherits target scope when `scope` is omitted)
- Dynamic modules: `{ module: MyModule, global?: boolean, imports?, providers?, controllers?, exports?, lazyModules? }` (re-exportable by dynamic module record or by module class `MyModule`)

## Container, Lazy Loading & Lifecycle (`@hyperts/di`)

- `start(root, options?: StartOptions): Promise<Container>`
  - `StartOptions`: `{ supplied?: readonly Token[], lazyChecked?: boolean, signal?: AbortSignalLike }`
  - `AbortSignalLike`: `{ readonly aborted: boolean, readonly reason?: unknown, throwIfAborted(): void }` (satisfied structurally by Web, Node.js, Workers, Deno, Bun, and native `AbortSignal` with zero ambient type dependencies).
- `checkStart(root, options?: Pick<StartOptions, 'supplied' | 'signal'>): Promise<void>` — Validates the root graph and all declared lazy modules without constructing providers or running hooks.
- `checkModuleGraph(root): ModuleGraph` — Validates the module graph synchronously before any constructor runs, throwing `ModuleGraphError` listing every problem.
- `Container`:
  - `graph: ModuleGraph`
  - `get<T>(token: Token): T` — O(1) singleton lookup via prebuilt dense `SlotTable`.
  - `getClass<T>(token: ClassToken<T>): T` — O(1) class-token lookup narrowed via `instanceof` without casts.
  - `resolve<T>(token: Token, supplied?: ReadonlyMap<Token, unknown>): Promise<T>` — Instantiates a transient provider via O(1) `ProviderLookup` (caller-owned: neither `onModuleInit` nor container shutdown hooks run on transiently resolved instances).
  - `resolveClass<T>(token: ClassToken<T>, supplied?: ReadonlyMap<Token, unknown>): Promise<T>` — Instantiates a transient class provider narrowed via `instanceof` without casts.
  - `load(source: LazyModuleSource): Promise<ModuleRef>` — Loads a declared lazy module on demand.
  - `close(signal?: string, stop?: () => unknown): Promise<void>` — Runs reverse-order shutdown hooks; concurrent in-flight calls coalesce.
  - `[Symbol.asyncDispose](): Promise<void>` — Delegates to `close()`.
- `LazyModuleLoader` (injectable global provider):
  - `load(source: LazyModuleSource): Promise<ModuleRef>` — Loads a lazy module listed in `lazyModules`.
- `ModuleRef` (returned by `Container.load` / `LazyModuleLoader.load`):
  - `get<T>(token: Token, options?: { readonly strict?: boolean }): T` — O(1) lookup via prebuilt `SlotTable` (includes lazy module controllers).
  - `getClass<T>(token: ClassToken<T>, options?: { readonly strict?: boolean }): T`
  - `resolve<T>(token: Token, supplied?: ReadonlyMap<Token, unknown>): Promise<T>` — O(1) lookup via prebuilt `ProviderLookup`.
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
- Errors: `ModuleGraphError`, `StartError`.

## Build & Host Bridge Internals (`@hyperts/di/internal`)

Optional low-level entry point for compile-time DI build plugins and custom host runtimes (such as frozen/shared container hosts). Typical Node.js, Deno, Bun, and Web browser applications do not need this entry point.

- Build-time rewrite helpers (used by `@hyperts/di`'s built-in Golem plugin or custom compiler transforms): `bindId`, `diArg`, `typeIdFor`.
- Host-runtime bridge & read-only metadata helpers: `startWithHostPort`, `takeTables`, `portAttach`, `serveLoads`, `LazyCallerGone`, `moduleMetadataOf`, `isGlobalModule`, `keyOfTypeId`, `tokenName`, `buildProviderLookup`, `lookupNodesOf`, `sharedTokens`, `rebindPlan`, `cleanUpFailedStart`.
- Exported bridge types: `HostStartOptions`, `LazyPort`, `LazyLoadRequest`, `LazyLoadReply`, `LazyLoadSender`, `LazyLoadReceiver`, `Created`, `Instance`, `ProviderLookup`, `HookKind`, `FinishedLoad`, `KeepLoad`, `LazyEntries`, `LazyScope`, `LoadRefusal`, `ShutdownPlan`, `ModuleOrder`, `HookInvoke`, `Taken`.

## Built-In Golem Plugin (`@hyperts/di/golem/*`)

Optional Node.js build-time plugin loaded by `@exprtlabs/golem` (`>=1.2.0 <2`, optional peer dependency) via the `"golem"` manifest in `package.json`. Runtime consumers never import these subpaths.

- **Package discovery requirement:** List `@hyperts/di` as a direct dependency (`dependencies`, `devDependencies`, or `optionalDependencies`) in your project's `package.json` so Golem's package registry discovers its manifest automatically.
- **Subpath exports:**
  - `@hyperts/di/golem/plan` — Exports `plan` (`GolemPlanEntry`) validating the `di` block in `golem.yaml`.
  - `@hyperts/di/golem/extension` — Exports `extension` (`GolemExtension`) providing the compile-time DI rewrite participant.
- **`golem.yaml` configuration** (pair `di:` with at least one generator job block such as `model:` or `ts-openapi:`, as Golem 1.2 requires at least one configured generator job):
  ```yaml
  version: 1
  model:
    sources: ["src/**/*.model.ts"]
  di:
    extensions:
      hyperts: {}
  ```
- **Compile-time diagnostics:**
  - `RUNDI1001` — Class declares a lifecycle hook method (`onModuleInit`, `onApplicationBootstrap`, `onModuleDestroy`, `beforeApplicationShutdown`, or `onApplicationShutdown`) without implementing its corresponding interface.
  - `RUNDI1002` — Member injection via `@Inject()` on a property, getter, setter, or method is unsupported (use constructor injection).
  - `RUNDI1003` — `@Module()` class declares own or inherited constructor parameters.
  - `RUNDI1004` — Invalid `bind<T>(Impl)` call or type argument (must be a direct call with one non-spread argument and a single named interface, class, or type alias).
  - `RUNDI1005` — Anonymous `export default class` decorated for DI cannot be registered with `describeClass`.
