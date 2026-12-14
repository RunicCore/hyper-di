// The start (steps 3 to 5 of the start order): check the graph, create every provider, run the start hooks.
//
// The check covers the root graph and every lazy module that it lists (lazy.ts), and reports all problems together. A start that the build checked (`lazyChecked`) reads the lazy modules at their first load. Creation is `createProviders` (see create.ts):
// modules by distance, in each the module class, the providers in list order and the controllers, each provider after what it asks for. Hooks are `runStartHooks`
// (see lifecycle.ts). When creation or a start hook fails, the shutdown hooks of what had been made run before the start rejects (`cleanUpFailedStart`).
// `close` runs the shutdown hooks of the container.
import type { ClassToken, LazyModuleSource, Token } from './declarations.ts'
import { buildProviderLookup, buildSlotTable, createProviders, getFromSlotTable, getFromSlotTableClass, lookupNodesOf, providerFor, releaseProviderEntries, resolveByClass, resolveByToken, sharedTokens } from './create.ts'
import type { Created, Instance, ProviderLookup, SlotTable } from './create.ts'
import { ModuleGraphError, inspectModuleGraph } from './graph.ts'
import type { ModuleGraph } from './graph.ts'
import { LazyModuleLoader, inspectLazyModules, lazyCoreModule, lazyEntriesOnDemand, portAttach } from './lazy.ts'
import type { LazyPort, LazyScope, LoadRefusal, ModuleRef, Readiness } from './lazy.ts'
import { cleanUpFailedStart, rebindPlan, restorePlan, runShutdown, runStartHooks } from './lifecycle.ts'
import type { HookKind } from './hooks.ts'
import type { ModuleNode, ProviderNode } from './graph.ts'
import type { ShutdownPlan } from './lifecycle.ts'
import { nestModuleOrder } from './order.ts'

const noStop = (): void => undefined

/** The ports that a start serves: a second start on one of them would take requests from the first. */
const servedPorts = new WeakSet<LazyPort>()

/** Hook invoker passed by a host multi-realm bridge (`@hyperts/di/internal`) to run shutdown hooks on frozen copies: this file imports nothing from any threads library. */
export type HookInvoke = (index: number, kind: HookKind, signal: string | undefined) => unknown

/**
 * The container's tables, a closed state. `local`: the instances that `start` made. `shared`: the copies that `shareContainer` froze, read by provider (a table of unknown here, because
 * the type that says they are shared lives in the realms entry) and the shutdown plan that calls them. A share changes the state only when its freeze has succeeded (`Taken.adopt`), so a share that fails leaves `local`.
 */
type Tables =
  | { readonly kind: 'local'; readonly created: Created; readonly slotTable: SlotTable; readonly shutdown: ShutdownPlan }
  | { readonly kind: 'shared'; readonly instances: Map<ProviderNode, unknown>; readonly slotTable: SlotTable; readonly shutdown: ShutdownPlan }

const resolveAfterShare = 'Container.resolve was called after shareContainer: a transient provider is made from the live instances, and the container holds only their shared copies. Fix: call resolve before shareContainer.'
/** A value of the container as the type that the caller names: a function that returns `T`, the one form of `as T` that the native core accepts. */
function instanceValue<T>(value: unknown): T {
  return value as T
}

/** What `takeTables` gives the realms entry: the tokens that name the instances, transactional detach/restore around the freeze, and the way to put the copies in. */
export interface Taken {
  /** Each token that a provider offers, with the number of its instance. */
  readonly tokens: readonly { readonly token: Token; readonly index: number }[]
  /** Detaches all live instances from the container and this handle before freezing, returning them by number so no external alias remains during `freezeGraph`. */
  detach(): Map<number, Instance>
  /** Restores the container back to its live instances if `freezeGraph` throws. */
  restore(live: ReadonlyMap<number, Instance>): void
  /** The freeze succeeded. The copies, by number: the container reads and closes them from now on, and keeps no original. `invoke` calls a shutdown hook on the copy of a number. */
  adopt(frozen: ReadonlyMap<number, Instance>, invoke: HookInvoke): void
}

const takeHandlers = new WeakMap<Container, () => Taken>()

/**
 * The first step of `shareContainer`: checks that the container can be shared, numbers its instances and rebuilds its shutdown plan to call them by number. Throws by name before
 * anything changes: the container was shared, a lazy module is loaded, or a provider asks for `LazyModuleLoader`.
 */
export function takeTables(container: Container): Taken {
  const fn = takeHandlers.get(container)
  if (fn === undefined) throw new TypeError('shareContainer was given a container that start() did not make.')
  return fn()
}

export interface StartOptions {
  /**
   * Sends every lazy load to the main realm on this channel: the loader that the providers ask for holds only its send end, and the lazy state stays here, served
   * from the receive end, so the loader can be shared with other realms. Without it the loader holds the lazy state, with no channel. A host port (`@hyperts/di/internal`)
   * is closed by `Container.close` after the shutdown hooks, and by a start whose hooks fail; the owner closes it after any other failed start.
   * A port serves one start: a second start on it is refused by name.
   */
  readonly loads?: LazyPort | undefined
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

/** Structural subset of the standard `AbortSignal` (Web, Node.js, Workers, Deno, Bun, and HyperTS) so `@hyperts/di` needs neither `@types/node` nor `lib.dom`. */
export interface AbortSignalLike {
  readonly aborted: boolean
  readonly reason?: unknown
  throwIfAborted(): void
}

/** The graph check of a start, which also reads the lazy modules: the same text as the one that `start` throws. Nothing is created and no hook runs. */
export async function checkStart(root: Parameters<typeof inspectModuleGraph>[0], options: Pick<StartOptions, 'supplied' | 'signal'> = {}): Promise<void> {
  options.signal?.throwIfAborted()
  await inspectStart(root, new LazyModuleLoader({ kind: 'scope', scope: {}, bound: undefined }), options.supplied ?? [], { lazyChecked: false })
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
export async function start(root: Parameters<typeof inspectModuleGraph>[0], options: StartOptions = {}): Promise<Container> {
  options.signal?.throwIfAborted()
  let loadsAttach: ((scope: LazyScope) => void) | undefined
  if (options.loads !== undefined) {
    loadsAttach = portAttach.get(options.loads)
    if (loadsAttach === undefined) {
      throw new TypeError('start() was given a loads port that nothing serves: its requests would never be answered. Fix: make the port with a supported host lazyPort.')
    }
    if (servedPorts.has(options.loads)) {
      throw new TypeError('start() was given a loads port that another start already serves, and its requests would go to the wrong container. Fix: make one port for each start.')
    }
  }
  const scope: LazyScope = {}
  const readiness: Readiness = { ready: false }
  const loader = new LazyModuleLoader(options.loads === undefined ? { kind: 'scope', scope, bound: undefined } : { kind: 'channel', loads: options.loads.sender, bound: undefined }, readiness)
  const suppliedTokens = [...new Set(options.supplied ?? [])]
  const { core, inspected, lazy } = await inspectStart(root, loader, suppliedTokens, { lazyChecked: options.lazyChecked === true })
  options.signal?.throwIfAborted()
  // The requests are served from here on, so a hook that loads through the channel is answered; a start that fails refuses them (`scope.refused`).
  if (options.loads !== undefined && loadsAttach !== undefined) {
    if (servedPorts.has(options.loads)) {
      throw new TypeError('start() was given a loads port that another start already serves, and its requests would go to the wrong container. Fix: make one port for each start.')
    }
    servedPorts.add(options.loads)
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
  const rootProviders = order.creation.flatMap((node) => node.providers)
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
  const rootProviderLookup = buildProviderLookup(rootProviders)

  return new Container(
    {
      graph,
      rootProviders,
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

/** What a started container needs besides its tables: the graph, the root providers and what a load or a close touches. */
interface Parts {
  readonly graph: ModuleGraph
  readonly rootProviders: readonly ProviderNode[]
  readonly rootProviderLookup: ProviderLookup
  /** What `get` looks in: the root providers and the controllers, as `app.get` of NestJS finds a controller. The share reads it too, so the view gives a controller as `get` does. `rootProviders` stays for `resolve`, the supplied tokens and the loader. */
  readonly lookupNodes: readonly ProviderNode[]
  readonly suppliedNodes: ReadonlyMap<Token, ProviderNode>
  readonly loaderNode: ProviderNode | undefined
  readonly loader: LazyModuleLoader
  readonly loaded: readonly ShutdownPlan[]
  readonly refuseLoads: (kind: LoadRefusal['kind']) => Promise<void>
  readonly root: string
  readonly lazy: { readonly entries: ReadonlyMap<unknown, { readonly loading: unknown }> }
  readonly scope: LazyScope
  readonly ready: NonNullable<LazyScope['ready']>
}

/** The container that `start` gives. A class, so that its generic methods (`get<T>`, `resolve<T>`) dispatch directly without interface boxing and `[Symbol.asyncDispose]` works natively. */
export class Container {
  readonly graph: ModuleGraph
  readonly #parts: Parts
  /** What the container reads and closes with: its own made instances until a share (`takeTables`) succeeds, then the copies. */
  #tables: Tables
  /** In-flight close promise so concurrent `close()` calls coalesce instead of racing hooks. */
  #closing: Promise<void> | undefined

  /** @internal Constructed by `start()`. */
  constructor(parts: Parts, tables: Tables) {
    this.graph = parts.graph
    this.#parts = parts
    this.#tables = tables
    takeHandlers.set(this, () => this.#take())
  }

  get<T = unknown>(token: Token): T {
    return getFromSlotTable<T>(this.#tables.slotTable, token)
  }

  getClass<T>(token: ClassToken<T>): T {
    return getFromSlotTableClass(this.#tables.slotTable, token)
  }

  async resolve<T = unknown>(token: Token, supplied: ReadonlyMap<Token, unknown> = new Map()): Promise<T> {
    const tables = this.#tables
    if (tables.kind === 'shared') throw new TypeError(resolveAfterShare)
    return resolveByToken<T>(this.#parts.rootProviders, this.#parts.suppliedNodes, tables.created.instances, token, supplied, '', this.#parts.rootProviderLookup)
  }

  async resolveClass<T>(token: ClassToken<T>, supplied: ReadonlyMap<Token, unknown> = new Map()): Promise<T> {
    const tables = this.#tables
    if (tables.kind === 'shared') throw new TypeError(resolveAfterShare)
    return resolveByClass(this.#parts.rootProviders, this.#parts.suppliedNodes, tables.created.instances, token, supplied, '', this.#parts.rootProviderLookup)
  }

  load(source: LazyModuleSource): Promise<ModuleRef> {
    return this.#parts.loader.load(source)
  }

  // The lazy loads close first, the newest first: a lazy provider can ask for a root provider, never the other way round.
  close(signal?: string, stop: () => unknown = noStop): Promise<void> {
    if (this.#closing !== undefined) return this.#closing
    const run = (async (): Promise<void> => {
      try {
        await this.#parts.refuseLoads('closed')
        const tables = this.#tables
        await runShutdown([...this.#parts.loaded].reverse().concat([tables.shutdown]), signal, stop)
      } finally {
        this.#parts.scope.endPort?.()
        this.#closing = undefined
      }
    })()
    this.#closing = run
    return run
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  /** The first step of `shareContainer`: see `takeTables`. */
  #take(): Taken {
    const parts = this.#parts
    const local = this.#tables
    if (local.kind !== 'local') throw new TypeError('shareContainer was given a container that is shared already.')
    if ([...parts.lazy.entries.values()].some((entry) => entry.loading !== undefined)) {
      throw new TypeError(`shareContainer: a lazy module of ${parts.root} is loaded already, and its instances were made before the share. Fix: share before the first lazy load, or load none.`)
    }
    const { lookupNodes, loaderNode } = parts
    for (const provider of lookupNodes) {
      if (loaderNode !== undefined && provider !== loaderNode && provider.resolved.includes(loaderNode)) {
        throw new TypeError(`shareContainer: ${provider.label} asks for LazyModuleLoader, which holds the lazy state of the main realm and cannot be shared. Fix: do not share this container, or load the lazy modules from the main realm.`)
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
    let state: 'ready' | 'detached' | 'restored' | 'adopted' = 'ready'
    let liveRef: Map<number, Instance> | undefined = live
    return {
      tokens,
      detach: () => {
        if (state !== 'ready' || liveRef === undefined) {
          throw new Error('shareContainer: container instances cannot be detached in state ' + state)
        }
        const detached = liveRef
        state = 'detached'
        liveRef = undefined
        created.instances.clear()
        if (loaderNode !== undefined) created.instances.set(loaderNode, parts.loader)
        created.transientInstances.clear()
        created.moduleInstances.clear()
        this.#tables = { kind: 'local', created, slotTable: buildSlotTable(lookupNodes, created.instances), shutdown }
        return detached
      },
      restore: (restored) => {
        if (state !== 'detached') {
          throw new Error('shareContainer: container instances cannot be restored in state ' + state)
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
      },
      adopt: (frozen, run) => {
        if (state !== 'detached') {
          throw new Error('shareContainer: container instances cannot be adopted in state ' + state)
        }
        state = 'adopted'
        const instances = new Map<ProviderNode, unknown>()
        for (const [node, index] of nodeIndex) instances.set(node, frozen.get(index))
        if (loaderNode !== undefined) instances.set(loaderNode, parts.loader)
        invoke = run
        const sharedSlotTable = buildSlotTable(lookupNodes, instances)
        this.#tables = { kind: 'shared', instances, slotTable: sharedSlotTable, shutdown }
        // The scope held the originals (`ready`): a port that `lazyPort` made keeps loading on the copies, and any other refuses the later loads by name.
        const sharePort = parts.scope.sharePort
        if (sharePort !== undefined) sharePort(instances, parts.ready)
        else {
          parts.scope.refused ??= { kind: 'shared', root: parts.root }
          parts.scope.ready = undefined
        }
      }
    }
  }
}
