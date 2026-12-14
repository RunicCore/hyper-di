// The start (steps 3 to 5 of the start order): check the graph, create every provider, run the start hooks.
//
// The check covers the root graph and every lazy module that it lists (lazy.ts), and reports all problems together. A start that the build checked (`lazyChecked`) reads the lazy modules at their first load. Creation is `createProviders` (see create.ts):
// modules by distance, in each the module class, the providers in list order and the controllers, each provider after what it asks for. Hooks are `runStartHooks`
// (see lifecycle.ts). When creation or a start hook fails, the shutdown hooks of what had been made run before the start rejects (`cleanUpFailedStart`).
// `close` runs the shutdown hooks of the container.
import { assertNever } from './declarations.ts'
import type { AbortSignalLike, ClassToken, LazyModuleSource, Token } from './declarations.ts'
import { buildProviderLookup, buildSlotTable, createProviders, getFromSlotTable, getFromSlotTableClass, lookupNodesOf, providerFor, releaseProviderEntries, resolveByClass, resolveByToken, sharedTokens } from './create.ts'
import type { Created, Instance, ProviderLookup, SlotTable } from './create.ts'
import { ModuleGraphError, inspectModuleGraph } from './graph.ts'
import type { ModuleGraph } from './graph.ts'
import { LazyModuleLoader, createRootLoader, inspectLazyModules, lazyCoreModule, lazyEntriesOnDemand, portAttach } from './lazy.ts'
import type { LazyEntries, LazyPort, LazyScope, LoadRefusal, ModuleRef, Readiness } from './lazy.ts'
import { cleanUpFailedStart, rebindPlan, restorePlan, runShutdown, runStartHooks } from './lifecycle.ts'
import type { HookKind } from './hooks.ts'
import type { ModuleNode, ProviderNode } from './graph.ts'
import type { ShutdownPlan } from './lifecycle.ts'
import { nestModuleOrder } from './order.ts'

export type { AbortSignalLike }

const noStop = (): void => undefined

/** The ports that a start serves: a second start on one of them would take requests from the first. */
const servedPorts = new WeakSet<LazyPort>()

/** Hook invoker passed by a host bridge (`@hyperts/di/internal`) to run shutdown hooks on frozen/shared copies: this file imports nothing from any host runtime. */
export type HookInvoke = (index: number, kind: HookKind, signal: string | undefined) => unknown

/**
 * The container's tables, a closed state. `local`: the instances that `start` made. `shared`: frozen/shared copies adopted via `takeTables` (`@hyperts/di/internal`)
 * and the rebound shutdown plan that calls them. `detached`: live instances were detached during `takeTables().detach()` until `restore()` or `adopt()` runs.
 */
type Tables =
  | { readonly kind: 'local'; readonly created: Created; readonly slotTable: SlotTable; readonly shutdown: ShutdownPlan }
  | { readonly kind: 'shared'; readonly instances: Map<ProviderNode, unknown>; readonly slotTable: SlotTable; readonly shutdown: ShutdownPlan }
  | { readonly kind: 'detached' }

const resolveAfterShare = 'Container.resolve was called after the container was frozen/shared: a transient provider requires live container instances. Fix: call resolve before sharing the container.'
const detachedError = 'Container instances are detached while takeTables() is in progress.'
/** Returns a container value typed as `T` in a sync helper. */
function instanceValue<T>(value: unknown): T {
  return value as T
}

/** What `takeTables` gives a host bridge (`@hyperts/di/internal`): the tokens that name the instances, transactional detach/restore around freezing, and adopting the frozen copies. */
export interface Taken {
  /** Each token that a provider offers, with the number of its instance. */
  readonly tokens: readonly { readonly token: Token; readonly index: number }[]
  /** Detaches all live instances from the container and this handle before freezing, returning them by number so no external alias remains. */
  detach(): Map<number, Instance>
  /** Restores the container back to its live instances if freezing throws. */
  restore(live: ReadonlyMap<number, Instance>): void
  /** Freezing succeeded. The copies, by number: the container reads and closes them from now on, and keeps no original. `invoke` calls a shutdown hook on the copy of a number. */
  adopt(frozen: ReadonlyMap<number, Instance>, invoke: HookInvoke): void
}

const takeHandlers = new WeakMap<Container, () => Taken>()

/**
 * Host bridge (`@hyperts/di/internal`): checks that the container can be frozen/shared, numbers its instances, and rebuilds its shutdown plan to call them by number.
 * Throws before anything changes if the container was already shared, a lazy module is loaded, or a provider injects `LazyModuleLoader`.
 */
export function takeTables(container: Container): Taken {
  const fn = takeHandlers.get(container)
  if (fn === undefined) throw new TypeError('takeTables was given a container that start() did not make.')
  return fn()
}

export interface StartOptions {
  /**
   * Tokens whose value the caller gives at each `Container.resolve` call (a transient class that asks for one passes the graph check). No other provider can ask for them: the
   * start fails by name when one does.
   */
  readonly supplied?: readonly Token[] | undefined
  /**
   * The build ran `checkStart` over this graph and its lazy modules, and found no problem: the start calls no function that `lazyModules` lists, so a browser downloads no lazy
   * code now. A listed function is called at its first `load`, which walks the module that it gives (`lazyEntriesOnDemand`). Without it (the default) the start calls every
   * listed function and checks the lazy modules itself. Set only by a build that did the check: it is not a way to skip it.
   */
  readonly lazyChecked?: boolean | undefined
  /** Optional AbortSignal to cancel startup before provider creation or between lifecycle init hooks. */
  readonly signal?: AbortSignalLike | undefined
}

/** Extended start options for host runtimes (`@hyperts/di/internal`) that route lazy loads over a host port. Typical Node.js and Web callers use `start()` and `StartOptions` directly. */
export interface HostStartOptions extends StartOptions {
  /**
   * Routes lazy loads through this host channel (`@hyperts/di/internal`): each injected `LazyModuleLoader` holds only its send end, while lazy state stays owned by the
   * container serving the receive end. Closed by `Container.close` after shutdown hooks and by a start whose constructors/hooks fail. A port serves one start.
   */
  readonly loads?: LazyPort | undefined
}

/** The graph check of a start, which also reads the lazy modules: the same text as the one that `start` throws. Nothing is created and no hook runs. */
export async function checkStart(root: Parameters<typeof inspectModuleGraph>[0], options: Pick<StartOptions, 'supplied' | 'signal'> = {}): Promise<void> {
  options.signal?.throwIfAborted()
  await inspectStart(root, createRootLoader({ kind: 'scope', scope: {} }), options.supplied ?? [], { lazyChecked: false })
  options.signal?.throwIfAborted()
}

async function inspectStart(
  root: Parameters<typeof inspectModuleGraph>[0],
  loader: LazyModuleLoader,
  supplied: readonly Token[],
  { lazyChecked }: { readonly lazyChecked: boolean },
) {
  const core = lazyCoreModule(loader, supplied)
  const { graph: inspected, problems } = inspectModuleGraph(root, { implicit: [core] })
  const lazy = lazyChecked ? lazyEntriesOnDemand(inspected) : await inspectLazyModules(inspected, problems)
  if (problems.length > 0) throw new ModuleGraphError(problems)
  return { core, inspected, lazy }
}

/**
 * Checks the graph and the lazy modules, creates the providers, runs onModuleInit and then onApplicationBootstrap. Rejects with `ModuleGraphError` (nothing was created) or
 * `StartError`. A `StartError` comes after the shutdown hooks ran for the providers that had been made (a difference from NestJS, which runs none after a failed start);
 * what those hooks threw is in its `shutdownFailures`.
 */
export function start(root: Parameters<typeof inspectModuleGraph>[0], options: StartOptions = {}): Promise<Container> {
  return startInternal(root, options, undefined)
}

/**
 * Host bridge (`@hyperts/di/internal`): starts a container with an optional host lazy-load port (`HostStartOptions.loads`).
 * Typical Node.js and Web applications should call `start()` from `@hyperts/di` directly.
 */
export function startWithHostPort(root: Parameters<typeof inspectModuleGraph>[0], options: HostStartOptions = {}): Promise<Container> {
  return startInternal(root, options, options.loads)
}

async function startInternal(root: Parameters<typeof inspectModuleGraph>[0], options: StartOptions, loads: LazyPort | undefined): Promise<Container> {
  options.signal?.throwIfAborted()
  let loadsAttach: ((scope: LazyScope) => void) | undefined
  if (loads !== undefined) {
    loadsAttach = portAttach.get(loads)
    if (loadsAttach === undefined) {
      throw new TypeError('startWithHostPort() was given a loads port that nothing serves: its requests would never be answered. Fix: register the port via portAttach before starting.')
    }
    if (servedPorts.has(loads)) {
      throw new TypeError('startWithHostPort() was given a loads port that another start already serves, and its requests would go to the wrong container. Fix: make one port for each start.')
    }
  }
  const scope: LazyScope = {}
  const readiness: Readiness = { ready: false }
  const loader = createRootLoader(loads === undefined ? { kind: 'scope', scope } : { kind: 'channel', loads: loads.sender }, readiness)
  const suppliedTokens = [...new Set(options.supplied ?? [])]
  const { core, inspected, lazy } = await inspectStart(root, loader, suppliedTokens, { lazyChecked: options.lazyChecked === true })
  options.signal?.throwIfAborted()
  // The requests are served from here on, so a hook that loads through the channel is answered; a start that fails refuses them (`scope.refused`).
  if (loads !== undefined && loadsAttach !== undefined) {
    if (servedPorts.has(loads)) {
      throw new TypeError('startWithHostPort() was given a loads port that another start already serves, and its requests would go to the wrong container. Fix: make one port for each start.')
    }
    servedPorts.add(loads)
    loadsAttach(scope)
  }
  const order = nestModuleOrder(inspected.root)
  const coreNode = order.creation.find((node) => node.ref === core)
  // A load after the failure would make instances that no cleanup closes: the loader refuses from the moment that the cleanup begins (also while the providers are made).
  const created = await createProviders(
    order.creation,
    new Map(),
    (made, error) => {
      scope.refused = { kind: 'failed-start', root: inspected.root.name }
      scope.endPort?.()
      return cleanUpFailedStart(order.hooks, made, error)
    },
    options.signal,
  )
  // The loader's module is internal: the graph that the container shows holds the modules of the program only.
  const imports = inspected.root.imports
  const coreImportIndex = imports.findIndex((node) => node.ref === core)
  if (coreImportIndex >= 0) imports.splice(coreImportIndex, 1)
  const graph: ModuleGraph = { root: inspected.root, modules: inspected.modules.filter((node) => node.ref !== core) }
  releaseProviderEntries(order.creation)
  lazy.releaseModules(order.creation)
  const loaded: ShutdownPlan[] = []
  const lookupNodes = lookupNodesOf(order.creation)
  const coreProviders = coreNode?.providers ?? []
  const loaderNode = coreProviders.find((provider) => provider.explicit === LazyModuleLoader)
  const suppliedNodes = new Map(suppliedTokens.map((token) => [token, providerFor(coreProviders, token)]))
  const ready = { lazy, instances: created.instances, supplied: suppliedNodes, shutdown: loaded }
  scope.ready = ready
  readiness.ready = true
  // Refuses every load from now on, and ends when no load that was in flight is left: the first reason stays.
  const refuseLoads = async (kind: LoadRefusal['kind']): Promise<void> => {
    scope.refused ??= { kind, root: inspected.root.name }
    await Promise.allSettled([...lazy.entries.values()].map((entry) => entry.loading))
  }
  // A failed start ends the port the moment that it refuses loads; `close` ends it after the shutdown hooks.
  const stopStart = async (): Promise<void> => {
    await refuseLoads('failed-start')
    scope.endPort?.()
  }
  const shutdown = await runStartHooks(order.hooks, created, { loaded, stop: stopStart }, options.signal)
  const slotTable = buildSlotTable(lookupNodes, created.instances)
  const rootProviderLookup = buildProviderLookup(lookupNodes)

  return new StartedContainer(
    {
      graph,
      rootProviderLookup,
      lookupNodes,
      suppliedNodes,
      loaderNode,
      loader,
      loaded,
      refuseLoads,
      root: inspected.root.name,
      lazy,
      scope,
      ready,
    },
    { kind: 'local', created, slotTable, shutdown },
  )
}

/** What a started container needs besides its tables: the graph, the lookup nodes and what a load or a close touches. */
interface Parts {
  readonly graph: ModuleGraph
  readonly rootProviderLookup: ProviderLookup
  /** What `get` and `resolve` look in: the root providers and the controllers, as `app.get` of NestJS finds a controller. The share reads it too, so the view gives a controller as `get` does. */
  readonly lookupNodes: readonly ProviderNode[]
  readonly suppliedNodes: ReadonlyMap<Token, ProviderNode>
  readonly loaderNode: ProviderNode | undefined
  readonly loader: LazyModuleLoader
  readonly loaded: readonly ShutdownPlan[]
  readonly refuseLoads: (kind: LoadRefusal['kind']) => Promise<void>
  readonly root: string
  readonly lazy: LazyEntries
  readonly scope: LazyScope
  readonly ready: NonNullable<LazyScope['ready']>
}

/** The container that `start` gives. An abstract class so its generic methods (`get<T>`, `resolve<T>`) dispatch directly without interface boxing, `[Symbol.asyncDispose]` works natively, and callers cannot construct it directly. */
export abstract class Container {
  abstract readonly graph: ModuleGraph

  protected constructor() {}

  abstract get<T = unknown>(token: Token): T
  abstract getClass<T>(token: ClassToken<T>): T
  abstract resolve<T = unknown>(token: Token, supplied?: ReadonlyMap<Token, unknown>): Promise<T>
  abstract resolveClass<T>(token: ClassToken<T>, supplied?: ReadonlyMap<Token, unknown>): Promise<T>
  abstract load(source: LazyModuleSource): Promise<ModuleRef>
  abstract close(signal?: string, stop?: () => unknown): Promise<void>
  abstract [Symbol.asyncDispose](): Promise<void>
}

class StartedContainer extends Container {
  override readonly graph: ModuleGraph
  readonly #parts: Parts
  /** What the container reads and closes with: its own made instances until a share (`takeTables`) succeeds, then the copies. */
  #tables: Tables
  /** In-flight close promise so concurrent `close()` calls coalesce instead of racing hooks. */
  #closing: Promise<void> | undefined
  /** True once `close()` has begun so `takeTables()` / `Taken.detach()` never snapshot closing or destroyed instances. */
  #closed = false
  /** Monotonic generation invalidating earlier un-detached `Taken` handles when `takeTables()` is called again. */
  #takeGeneration = 0

  constructor(parts: Parts, tables: Tables) {
    super()
    this.graph = parts.graph
    this.#parts = parts
    this.#tables = tables
    takeHandlers.set(this, () => this.#take())
  }

  override get<T = unknown>(token: Token): T {
    const tables = this.#tables
    switch (tables.kind) {
      case 'local':
      case 'shared':
        return getFromSlotTable<T>(tables.slotTable, token)
      case 'detached':
        throw new TypeError(detachedError)
      default:
        return assertNever(tables)
    }
  }

  override getClass<T>(token: ClassToken<T>): T {
    const tables = this.#tables
    switch (tables.kind) {
      case 'local':
      case 'shared':
        return getFromSlotTableClass(tables.slotTable, token)
      case 'detached':
        throw new TypeError(detachedError)
      default:
        return assertNever(tables)
    }
  }

  override async resolve<T = unknown>(token: Token, supplied: ReadonlyMap<Token, unknown> = new Map()): Promise<T> {
    const tables = this.#tables
    switch (tables.kind) {
      case 'local':
        return resolveByToken<T>(this.#parts.lookupNodes, this.#parts.suppliedNodes, tables.created.instances, token, supplied, '', this.#parts.rootProviderLookup)
      case 'shared':
        throw new TypeError(resolveAfterShare)
      case 'detached':
        throw new TypeError(detachedError)
      default:
        return assertNever(tables)
    }
  }

  override async resolveClass<T>(token: ClassToken<T>, supplied: ReadonlyMap<Token, unknown> = new Map()): Promise<T> {
    const tables = this.#tables
    switch (tables.kind) {
      case 'local':
        return resolveByClass(this.#parts.lookupNodes, this.#parts.suppliedNodes, tables.created.instances, token, supplied, '', this.#parts.rootProviderLookup)
      case 'shared':
        throw new TypeError(resolveAfterShare)
      case 'detached':
        throw new TypeError(detachedError)
      default:
        return assertNever(tables)
    }
  }

  override load(source: LazyModuleSource): Promise<ModuleRef> {
    return this.#parts.loader.load(source)
  }

  // The lazy loads close first, the newest first: a lazy provider can ask for a root provider, never the other way round.
  override close(signal?: string, stop: () => unknown = noStop): Promise<void> {
    if (this.#closing !== undefined) return this.#closing
    if (this.#tables.kind === 'detached') return Promise.reject(new TypeError(detachedError))
    this.#closed = true
    let settled = false
    const run = (async (): Promise<void> => {
      try {
        await this.#parts.refuseLoads('closed')
        const tables = this.#tables
        switch (tables.kind) {
          case 'local':
          case 'shared':
            await runShutdown([...this.#parts.loaded].reverse().concat([tables.shutdown]), signal, stop)
            break
          case 'detached':
            throw new TypeError(detachedError)
          default:
            assertNever(tables)
        }
      } finally {
        settled = true
        if (this.#tables.kind !== 'detached') this.#parts.scope.endPort?.()
        this.#closing = undefined
      }
    })()
    if (!settled) this.#closing = run
    return run
  }

  override [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  /** Host bridge (`takeTables`): detaches live instances for freezing/sharing and adopts the frozen copies. */
  #take(): Taken {
    const parts = this.#parts
    if (this.#closing !== undefined || this.#closed) {
      throw new TypeError('takeTables was given a container that is closing or closed.')
    }
    const local = this.#tables
    switch (local.kind) {
      case 'shared':
        throw new TypeError('takeTables was given a container that is shared already.')
      case 'detached':
        throw new TypeError(detachedError)
      case 'local':
        break
      default:
        return assertNever(local)
    }
    if (parts.lazy.hasInFlightEnter() || [...parts.lazy.entries.values()].some((entry) => entry.loading !== undefined)) {
      throw new TypeError(`takeTables: a lazy module of ${parts.root} is loaded already, and its instances were made before sharing. Fix: share before the first lazy load, or load none.`)
    }
    const { lookupNodes, loaderNode } = parts
    for (const provider of lookupNodes) {
      if (loaderNode !== undefined && provider !== loaderNode && provider.resolved.includes(loaderNode)) {
        throw new TypeError(`takeTables: ${provider.label} asks for LazyModuleLoader, which holds local lazy state and cannot be shared. Fix: do not share this container, or start with a host port via startWithHostPort().`)
      }
    }
    // The number of each instance, once: an object that two instances hold stays one object in the copy.
    const created = local.created
    const numbers = new Map<unknown, number>()
    const live = new Map<number, Instance>()
    const numberOf = (value: unknown): number => {
      const known = numbers.get(value)
      if (known !== undefined) return known
      const next = live.size
      numbers.set(value, next)
      live.set(next, instanceValue<Instance>(value))
      return next
    }
    const nodeIndex = new Map<ProviderNode, number>()
    for (const [node, value] of created.instances) if (node !== loaderNode) nodeIndex.set(node, numberOf(value))
    const transientIndices: [ProviderNode, number[]][] = []
    for (const [node, made] of created.transientInstances) {
      const indices: number[] = []
      for (const value of made) indices.push(numberOf(value))
      transientIndices.push([node, indices])
    }
    const moduleIndices: [ModuleNode, number][] = []
    for (const [node, value] of created.moduleInstances) moduleIndices.push([node, numberOf(value)])
    const tokens = sharedTokens(lookupNodes, nodeIndex)
    let invoke: HookInvoke | undefined
    const hookIndices: number[] = []
    const shutdown = rebindPlan(local.shutdown, (instance, kind) => {
      const index = numberOf(instance)
      hookIndices.push(index)
      return (signal) => {
        if (invoke === undefined) throw new Error('A shutdown hook ran before its shared copy was taken.')
        return invoke(index, kind, signal)
      }
    })
    numbers.clear()
    const generation = ++this.#takeGeneration
    let state: 'ready' | 'detached' | 'restored' | 'adopted' = 'ready'
    let liveRef: Map<number, Instance> | undefined = live
    return {
      tokens,
      detach: () => {
        if (this.#closing !== undefined || this.#closed) {
          throw new TypeError('takeTables was given a container that is closing or closed.')
        }
        if (this.#tables.kind !== 'local' || generation !== this.#takeGeneration) {
          throw new TypeError('takeTables: stale or already-detached Taken handle.')
        }
        if (parts.lazy.hasInFlightEnter() || [...parts.lazy.entries.values()].some((entry) => entry.loading !== undefined)) {
          throw new TypeError(`takeTables: a lazy module of ${parts.root} is loaded already, and its instances were made before sharing. Fix: share before the first lazy load, or load none.`)
        }
        if (state !== 'ready' || liveRef === undefined) {
          throw new Error('takeTables: container instances cannot be detached in state ' + state)
        }
        const detached = liveRef
        state = 'detached'
        liveRef = undefined
        created.instances.clear()
        if (loaderNode !== undefined) created.instances.set(loaderNode, parts.loader)
        created.transientInstances.clear()
        created.moduleInstances.clear()
        this.#tables = { kind: 'detached' }
        if (parts.scope.refused === undefined) parts.scope.refused = { kind: 'detached', root: parts.root }
        return detached
      },
      restore: (restored) => {
        if (state !== 'detached') {
          throw new Error('takeTables: container instances cannot be restored in state ' + state)
        }
        state = 'restored'
        created.instances.clear()
        for (const [node, index] of nodeIndex) created.instances.set(node, restored.get(index))
        if (loaderNode !== undefined) created.instances.set(loaderNode, parts.loader)
        created.transientInstances.clear()
        for (const [node, indices] of transientIndices) {
          created.transientInstances.set(node, indices.map((index) => restored.get(index)))
        }
        created.moduleInstances.clear()
        for (const [node, index] of moduleIndices) created.moduleInstances.set(node, restored.get(index))
        let pos = 0
        const liveShutdown = restorePlan(shutdown, () => {
          const idx = hookIndices[pos++]
          return idx === undefined ? undefined : restored.get(idx)
        })
        this.#tables = { kind: 'local', created, slotTable: buildSlotTable(lookupNodes, created.instances), shutdown: liveShutdown }
        if (parts.scope.refused?.kind === 'detached') parts.scope.refused = undefined
      },
      adopt: (frozen, run) => {
        if (state !== 'detached') {
          throw new Error('takeTables: container instances cannot be adopted in state ' + state)
        }
        state = 'adopted'
        const instances = new Map<ProviderNode, unknown>()
        for (const [node, index] of nodeIndex) instances.set(node, frozen.get(index))
        if (loaderNode !== undefined) instances.set(loaderNode, parts.loader)
        invoke = run
        const sharedSlotTable = buildSlotTable(lookupNodes, instances)
        this.#tables = { kind: 'shared', instances, slotTable: sharedSlotTable, shutdown }
        // The scope held the originals (`ready`): an attached host port keeps loading on the copies, and any other container refuses later loads by name.
        const sharePort = parts.scope.sharePort
        if (sharePort !== undefined) {
          if (parts.scope.refused?.kind === 'detached') parts.scope.refused = undefined
          sharePort(instances, parts.ready)
        } else {
          if (parts.scope.refused === undefined || parts.scope.refused.kind === 'detached') {
            parts.scope.refused = { kind: 'shared', root: parts.root }
          }
          parts.scope.ready = undefined
        }
      },
    }
  }
}
