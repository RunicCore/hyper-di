// Lazy modules. `LazyModuleLoader.load(() => import(...))` is NestJS's way to add a module after the start; the graph cannot see into that
// arrow function, so a module lists the same function in `lazyModules`, and `load` takes that function.
//
// The start check (`inspectLazyModules`) calls each listed function once, awaits the module that it gives and walks it against the root graph, so a
// missing provider in a lazy module stops the start before any constructor runs. The lazy module is a child scope of the root: an import of a module
// that is in the root graph is that module itself, and the providers of the root that a lazy provider asks for are the root's existing instances.
// A start that the build checked (`StartOptions.lazyChecked`: the build ran `checkStart` over the same classes) calls no listed function: `lazyEntriesOnDemand`
// makes the entry of a function at its first `load`, which walks the module that the function gives against the graphs that exist then.
//
// `load` makes the providers of the modules that are new in the lazy graph (`createProviders` with the instances made before), runs their start hooks, and keeps
// the result: two loads that start together, and later loads, share one. A failed load is not kept, so the next call tries again.
//
// The hooks of a lazy load: NestJS runs none for a module that `LazyModuleLoader` loads. Here its start hooks run (above), so its shutdown hooks run too, when the
// container closes (the lazy loads first, the newest first, see start.ts). A load that fails runs the shutdown hooks of its own instances before it rejects.
//
// What NestJS does that this does not (each is a start problem or a load error, never a silent difference):
// - A module that is new in two lazy graphs: NestJS keeps one instance. Refused at the start; import it in the root graph.
// - A global module that is new in a lazy graph: refused (see graph.ts).
//
// A load that waits for itself is refused by name, never left to hang. The providers of each lazy graph get their own `LazyModuleLoader`, bound to that lazy
// module (the root providers and `container.get` get the unbound one, and all share the state of the start). A bound loader that is asked, while its module is
// being built, for that module is refused: the load waits for the constructor or hook that asks. This needs no async context, so it holds after an `await` in a
// hook and in a browser. A load of a lazy module that the bound module lists is refused by the check in `#build`. A load through the root loader, or from another
// lazy graph, still joins the load in flight, except that a bound loader that joins the load of another module records that its module waits for it, and a
// circle of such waits is refused by name. The wait is recorded before the build starts, so two modules whose constructors load each other are refused too; a
// constructor that loads its own module under its own build is refused in `load`: through its bound loader as a self-load, through the root loader by the build check.
//
// Known limits of the wait record:
// - A load through the root loader is not tracked: it records no wait, so a circle of waits that goes through it is not seen and its loads hang.
//   Only the load of a module from a constructor under its own build is refused there.
// - An unawaited load in a hook or constructor counts as a wait: the module is recorded as waiting until that load ends, so a load that the hook
//   starts and forgets can be refused as part of a circle that the hook never waited on.
//
// Loads on a host channel (`@hyperts/di/internal`): `startWithHostPort(root, { loads })` makes the loader of every provider a send end only (`LazyLoadSender`); the lazy state stays on the host container,
// where `serveLoads` takes each request from the receive end and runs it on a loader of the local form. Every caller goes the same way.
// The channel types belong to this file so `@hyperts/di` stays zero-dependency.
// A channel loader refuses a call before its providers exist on its own, with the text of the scope form, because it can read no state: its maker sets `Readiness.ready`.
// Readiness is an object that the loader holds (and its maker keeps) because a shared host copy must be ready too without relying on static blocks.
//
// A failed start: once its cleanup begins, `load` is refused by name (`LazyScope.refused`), through any loader and also for a module that was loaded before:
// a load made now would never be closed. A load that was in flight when the cleanup began is not refused: the cleanup waits for it and closes it. A lazy hook of such a
// load that loads another module is refused too, and its own load then fails and cleans up, unless the hook catches the refusal.
//
// Known limit of a failed start:
// - The cleanup waits for every lazy load in flight before it closes them, with no time limit: a lazy hook that waits on something only a healthy root
//   gives keeps the start pending.
//
// Known limits of `close`: it refuses new loads and waits for the loads in flight, with no time limit, before it runs the shutdown hooks.
// - A lazy hook that awaits `container.close()` makes `close` wait for ever: the load that the hook belongs to is in flight, and `close` waits for it.
// - A constructor that calls `close()` synchronously inside its own lazy build is not waited for: the load is recorded after its constructors have returned, so that
//   `close` runs while the build is under way and misses the instances that the build makes.
import { assertNever, formatUnknown, isToken, moduleMetadataOf, Scope, tokenName } from './declarations.ts'
import type { ClassToken, DynamicModule, LazyModuleSource, Token } from './declarations.ts'
import {
  buildProviderLookup,
  buildSlotTable,
  createProviders,
  getFromSlotTable,
  getFromSlotTableClass,
  lookupNodesOf,
  releaseModuleEntries,
  releaseProviderEntries,
  resolveByClass,
  resolveByToken,
} from './create.ts'
import type { Created, ProviderLookup, SlotTable } from './create.ts'
import { ModuleGraphError, inspectModuleGraph, isDynamicModule, modulePath } from './graph.ts'
import type { GraphProblem, ModuleGraph, ModuleNode, ProviderNode } from './graph.ts'
import { cleanUpFailedStart, runStartHooks } from './lifecycle.ts'
import type { ShutdownPlan } from './lifecycle.ts'
import { nestModuleOrder } from './order.ts'
import type { ModuleOrder } from './order.ts'

/** What `load` gives, as the `ModuleRef` of NestJS. */
export abstract class ModuleRef {
  protected constructor() {}
  /**
   * The instance of the provider that `token` names, as `ModuleRef.get` of NestJS: by default (`strict: true`) only in the providers of the lazy module itself, and
   * a token that it does not offer throws. `{ strict: false }` looks in the whole graph that the lazy module resolves against: the root graph and its own modules.
   */
  abstract get<T = unknown>(token: Token, options?: { readonly strict?: boolean | undefined }): T
  /** Like `get`, for a class constructor token narrowed via `instanceof` without unsafe casts. */
  abstract getClass<T>(token: ClassToken<T>, options?: { readonly strict?: boolean | undefined }): T
  /**
   * A new instance of the transient provider of the lazy module itself that `token` names, as `Container.resolve` makes one for the root: its parameters come from the lazy module, its imports
   * and the root, and `supplied` gives the value of a token that `StartOptions.supplied` named. The caller owns the instance: `close` runs no hook of it.
   */
  abstract resolve<T = unknown>(token: Token, supplied?: ReadonlyMap<Token, unknown>): Promise<T>
  /** Like `resolve`, for a class constructor token narrowed via `instanceof` without unsafe casts. */
  abstract resolveClass<T>(token: ClassToken<T>, supplied?: ReadonlyMap<Token, unknown>): Promise<T>
}

/** One listed lazy module, checked at the start. */
interface LazyEntry {
  readonly declarer: ModuleNode
  /** The lazy module that lists this one, `null` for a module of the root graph. */
  readonly parent: LazyEntry | null
  /** The lazy graph: `modules` are the ones that are new in it. */
  readonly graph: ModuleGraph
  /** The modules that it resolves against: the root graph and the lazy modules that list this one. */
  readonly known: ReadonlySet<ModuleNode>
  /** The function that the declaring module lists: what a request on the loads channel names the entry by. */
  readonly source: LazyModuleSource
  loading: Promise<ModuleRef> | undefined
  loaded: boolean
  /** Its providers are being made and its hooks run. Not the same as `loading`: that one is set after the first constructor has run. */
  running: boolean
  /** The lazy modules whose load a hook or constructor of this module awaits now, with the number of loads, while `running`. */
  readonly waits: Map<LazyEntry, number>
}

/** Why `load` is refused from now on: the cleanup of a failed start began, the container closed, or a host bridge froze/shared the container. `root` names the root module. */
export interface LoadRefusal {
  readonly kind: 'failed-start' | 'closed' | 'shared' | 'detached'
  readonly root: string
}

function refusalText(refusal: LoadRefusal): string {
  switch (refusal.kind) {
    case 'failed-start':
      return `LazyModuleLoader.load() was called after the start of ${refusal.root} failed, and its cleanup has begun: a module loaded now would never be closed. Fix: do not load a lazy module from a hook or constructor that outlives a failed start.`
    case 'closed':
      return `LazyModuleLoader.load() was called after the container of ${refusal.root} was closed: a module loaded now would never be closed. Fix: stop the callers of load before close.`
    case 'shared':
      return `LazyModuleLoader.load() was called after the container of ${refusal.root} was frozen/shared: this start has no host lazy-load port to freeze new lazy modules. Fix: load lazy modules before sharing the container, or start with a host port via startWithHostPort().`
    case 'detached':
      return `LazyModuleLoader.load() was called while the container of ${refusal.root} is detached for host sharing. Fix: finish or restore the takeTables() transaction before loading lazy modules.`
    default:
      return assertNever(refusal.kind)
  }
}

/** What the start gives the loader when the root providers are made. */
export interface LazyScope {
  /** The name of the root module of a start that failed, set when its cleanup begins: `load` is refused from then on. */
  refused?: LoadRefusal | undefined
  ready?:
    | {
        /** The lazy entries of the start: those that it made, and the way to make the rest at a load (`enter` gives `undefined` for every function when the start called them all). */
        readonly lazy: LazyEntries
        /** The instances of the root, then those of each lazy load that finished. */
        readonly instances: Map<ProviderNode, unknown>
        /** The providers of the tokens that `StartOptions.supplied` named: what a `resolve` gives a value to. */
        readonly supplied: ReadonlyMap<Token, ProviderNode>
        /** What `close` runs for each lazy load that finished, in the order that they finished (the plan of the root is the start's own). */
        readonly shutdown: ShutdownPlan[]
        /** Set by a host port bridge (`@hyperts/di/internal`): keeps what a lazy load made, frozen, in place of the instances themselves. */
        keep?: KeepLoad | undefined
      }
    | undefined
  /** Set by a host port bridge (`portAttach`): `close` and a failed start end the port, and sharing calls `sharePort` with the copies and the `ready` of the start. */
  endPort?: (() => void) | undefined
  sharePort?: ((copies: ReadonlyMap<ProviderNode, unknown>, ready: NonNullable<LazyScope['ready']>) => void) | undefined
}

/**
 * What a lazy load after a share keeps in `ready` (`LazyScope['ready'].keep`, set by a host port bridge): the copies of what the load of `source` made, and the plan that closes them. It throws by name,
 * after the load was cleaned up, when any part of the keep step fails (a token with no view key, the freeze).
 */
export type KeepLoad = (load: FinishedLoad) => Promise<void>

/** One lazy load whose hooks ran: the function that named it, what it made, its order and its shutdown plan. One parameter, not four: a function type of more parameters gives each closure of the program an adapter. */
export interface FinishedLoad {
  readonly source: LazyModuleSource
  readonly created: Created
  readonly order: ModuleOrder
  readonly plan: ShutdownPlan
}

/** How a host port bridge attaches its steps to the scope of the start that serves it (`@hyperts/di/internal`); a start with a port that has none refuses it by name, and a standard `start()` calls none of that code. */
export const portAttach = new WeakMap<LazyPort, (scope: LazyScope) => void>()

/** The answer to a load request: the module, or the error that the load threw. */
export type LazyLoadReply = { readonly ok: true; readonly module: ModuleRef } | { readonly ok: false; readonly error: unknown }

/** The send end of the host lazy-loads channel (`@hyperts/di/internal`). A loader that holds only this has no local lazy state and delegates loads to the host owner. */
export interface LazyLoadSender {
  /**
   * Asks the host owner to load `source`, for the providers of the lazy module that `from` names (`undefined` for the root providers), and waits for its answer.
   * Rejects only when the channel cannot carry the request or the answer.
   */
  request(source: LazyModuleSource, from: LazyModuleSource | undefined): Promise<LazyLoadReply>
}

/** One request, as the receive end gives it. `reply` sends the answer back to the caller. */
export interface LazyLoadRequest {
  readonly source: LazyModuleSource
  readonly from: LazyModuleSource | undefined
  /** Rejects with `LazyCallerGone` when the caller cannot take the answer any more; any other rejection is a fault of the channel. */
  reply(answer: LazyLoadReply): Promise<void>
}

/** What `LazyLoadRequest.reply` rejects with when the caller disconnected (its worker/isolate ended or its reply end closed). The load stays done and kept; the loop drops the answer and goes on. */
export class LazyCallerGone extends Error {
  constructor(message = 'the caller of the lazy load is gone') {
    super(message)
    this.name = 'LazyCallerGone'
  }
}

/** The receive end of the host lazy-loads channel (`@hyperts/di/internal`). The iteration ends when the owner closes the channel; any other failure of it is a fault and ends the loop with its error. */
export type LazyLoadReceiver = AsyncIterable<LazyLoadRequest>

/** The host lazy-loads channel of one `startWithHostPort` (`@hyperts/di/internal`): the start keeps the receive end and gives the send end to every loader. A port serves one start, through its `portAttach` entry. */
export interface LazyPort {
  readonly sender: LazyLoadSender
  readonly receiver: LazyLoadReceiver
}

/** The lazy module whose providers hold a loader, as the channel form knows it: the function that its declarer lists, and its name for the refusal texts. */
interface BoundModule {
  readonly source: LazyModuleSource
  readonly name: string
}

/** The lazy state is held locally in this container. `bound` is the lazy module of the providers that got the loader. */
interface ScopeRoute {
  readonly kind: 'scope'
  readonly scope: LazyScope
  readonly bound: LazyEntry | undefined
}

/** The loader holds the send end only: the lazy state stays on the host owner. */
interface ChannelRoute {
  readonly kind: 'channel'
  readonly loads: LazyLoadSender
  readonly bound: BoundModule | undefined
}

type LoaderRoute = ScopeRoute | ChannelRoute

const beforeStart = (): TypeError =>
  new TypeError('LazyModuleLoader.load() was called before the start had made the providers of the root graph. Fix: call it from a hook or later, not from a constructor.')

const selfLoad = (name: string): TypeError =>
  new TypeError(`A hook or constructor of ${name} loads ${name} itself, and the load waits for that build, so it would never end. Fix: do not load a lazy module from its own hook or constructor.`)

/**
 * Set once by the maker of a loader (`ready = true`), when the providers that it serves exist: the start for the root loader, a lazy build for the loader of its module. The channel form
 * refuses the calls before it at once, on its own: it holds no state that could tell. The scope form reads `LazyScope.ready` instead. The loader keeps the object, not a copy of the flag.
 */
export interface Readiness {
  ready: boolean
}

/** Injectable in any provider, as in NestJS. Made by the start, never by a caller. */
export abstract class LazyModuleLoader {
  protected constructor() {}

  /**
   * Loads the module that `source` gives. `source` is the function that a module lists in `lazyModules`. Rejects with `StartError` (path from the root module) when a
   * constructor or a hook of the lazy module throws, and with `TypeError` when `source` is not listed, the call comes too early, or a hook of a lazy module loads that
   * module, whether before or after an `await`, or a lazy module that it lists (the load would wait for the hook that waits for it), or a lazy module that waits, through its hooks or constructors, for the module of the caller. A constructor that loads its module under that module's own build gets the same refusal.
   * A call made after the cleanup of a failed start began is refused with `TypeError` too, since nothing would close what it makes.
   * A loader of the channel form sends the request and rethrows the error of the answer.
   */
  abstract load(source: LazyModuleSource): Promise<ModuleRef>
}

/** Concrete loader constructed by `start` and `serveLoads`; unexported so `dist/lazy.d.ts` exposes only `abstract class LazyModuleLoader`. */
class RoutedLazyModuleLoader extends LazyModuleLoader {
  readonly #route: LoaderRoute
  readonly #readiness: Readiness

  /** For the start only: a loader of the providers of one lazy module has it in `route.bound` (see the head of this file). */
  constructor(route: LoaderRoute, readiness: Readiness = { ready: false }) {
    super()
    this.#route = route
    this.#readiness = readiness
  }

  /** The loader for the providers of `entry`: the same route, bound to the lazy module. */
  #boundTo(entry: LazyEntry, readiness: Readiness): RoutedLazyModuleLoader {
    const route = this.#route
    switch (route.kind) {
      case 'scope':
        return new RoutedLazyModuleLoader({ ...route, bound: entry }, readiness)
      case 'channel':
        return new RoutedLazyModuleLoader({ ...route, bound: { source: entry.source, name: entry.graph.root.name } }, readiness)
      default:
        return assertNever(route)
    }
  }

  override async load(source: LazyModuleSource): Promise<ModuleRef> {
    const route = this.#route
    switch (route.kind) {
      case 'channel': {
        // A call before the providers of its module exist is refused here, at once and by the text of the scope form: the one that cannot wait for its own build.
        const ready = this.#readiness.ready
        if (!ready && route.bound === undefined) throw beforeStart()
        if (!ready && route.bound?.source === source) throw selfLoad(route.bound.name)
        const answer = await route.loads.request(source, route.bound?.source)
        if (!answer.ok) throw answer.error
        return answer.module
      }
      case 'scope':
        return this.#loadHere(route, source)
      default:
        return assertNever(route)
    }
  }

  async #loadHere({ scope, bound: caller }: ScopeRoute, source: LazyModuleSource): Promise<ModuleRef> {
    if (scope.refused !== undefined) throw new TypeError(refusalText(scope.refused))
    const ready = scope.ready
    if (ready === undefined) throw beforeStart()
    let entry = ready.lazy.entries.get(source)
    if (entry === undefined) {
      entry = await ready.lazy.enter(source)
      // The import that `enter` waited for took time: a close or a failed start can have begun.
      if (scope.refused !== undefined) throw new TypeError(refusalText(scope.refused))
    }
    if (entry === undefined) {
      throw new TypeError('LazyModuleLoader.load() takes a function that a module of the graph lists in lazyModules, and this one is not listed. Fix: add the same function to the lazyModules of the module that uses it.')
    }
    if (caller === entry && entry.running) throw selfLoad(entry.graph.root.name)
    // A hook or constructor of `caller` waits for this load: if a hook or constructor of `entry` (or of a module that it waits for) already waits for `caller`, each waits for the other.
    // The wait is recorded before the build starts: the build runs the constructors of `entry` at once, and one of them can load `caller` back.
    const waiting = caller !== undefined && caller.running && !entry.loaded
    if (waiting) {
      const chain = waitChain(entry, caller)
      if (chain !== undefined) {
        const hops = [caller, entry, ...chain.slice(1)]
        const steps: string[] = []
        for (let index = 0; index < hops.length - 1; index++) {
          const from = hops[index]
          const next = hops[index + 1]
          if (from !== undefined && next !== undefined) {
            steps.push(`a hook or constructor of ${from.graph.root.name} loads ${next.graph.root.name}`)
          }
        }
        throw new TypeError(
          `A${steps.join(', and ').slice(1)}: ${hops.length === 3 ? 'each load waits for the other' : 'each load waits for the next one, in a circle'}. Fix: load one of them after the other's load finishes.`,
        )
      }
    }
    // The constructors of `entry` run now and the load in flight is recorded when they have returned, so this call is made under one of them (a bound loader of a module
    // in the circle is refused above; this is the root loader). There is nothing to join yet, and a second build would run the same constructors again.
    if (entry.running && entry.loading === undefined) {
      throw new TypeError(
        `${entry.graph.root.name} is loaded while its own constructors run: a constructor of ${entry.graph.root.name}, or of a module that it loads, loads it again. Fix: do not load a lazy module from a constructor that its own load runs.`,
      )
    }
    if (waiting) caller.waits.set(entry, (caller.waits.get(entry) ?? 0) + 1)
    try {
      if (entry.loading === undefined) {
        const loading = this.#build(entry, ready)
        entry.loading = loading
        // A failed load is forgotten, so that the next call tries again. This reaction comes before the caller's own.
        loading.catch(() => {
          if (entry.loading === loading) entry.loading = undefined
        })
      }
      return await entry.loading
    } finally {
      if (waiting) {
        const left = (caller.waits.get(entry) ?? 1) - 1
        if (left <= 0) caller.waits.delete(entry)
        else caller.waits.set(entry, left)
      }
    }
  }

  async #build(entry: LazyEntry, ready: NonNullable<LazyScope['ready']>): Promise<ModuleRef> {
    const lister = entry.parent
    if (lister !== null && !lister.loaded) {
      const [lazy, by] = [entry.graph.root.name, entry.declarer.name]
      throw new TypeError(
        lister.loading === undefined
          ? `${lazy} is listed by ${by}, a lazy module that is not loaded yet. Fix: load ${by} first.`
          : `${lazy} is listed by ${by}, and ${by} has not finished its load, so ${lazy} cannot load now: a load of ${lazy} would be part of the load of ${by}. Fix: load ${lazy} after the load of ${by} finishes.`,
      )
    }
    const order = nestModuleOrder(entry.graph.root, entry.known)
    // The providers of this graph ask for the loader that is bound to it: the instance of the root loader is replaced in their view of the root.
    const existing = new Map(ready.instances)
    const bounds: Readiness[] = []
    for (const [provider, instance] of existing) {
      if (instance instanceof RoutedLazyModuleLoader && instance.#route.bound === undefined) {
        const readiness: Readiness = { ready: false }
        bounds.push(readiness)
        existing.set(provider, instance.#boundTo(entry, readiness))
      }
    }
    let created: Created
    let shutdown: ShutdownPlan
    entry.running = true
    try {
      created = await createProviders(order.creation, existing, (made, error) => cleanUpFailedStart(order.hooks, made, error))
      for (const readiness of bounds) readiness.ready = true
      shutdown = await runStartHooks(order.hooks, created)
    } finally {
      entry.running = false
    }
    const keep = ready.keep
    if (keep === undefined) {
      for (const [provider, instance] of created.instances) ready.instances.set(provider, instance)
      ready.shutdown.push(shutdown)
    } else await keep({ source: entry.source, created, order, plan: shutdown })
    releaseProviderEntries(order.creation)
    ready.lazy.releaseModules(order.creation)
    entry.loaded = true
    const ownLookupNodes = lookupNodesOf([entry.graph.root])
    const ownSlots = buildSlotTable(ownLookupNodes, ready.instances)
    const wideSlots = buildSlotTable(lookupNodesOf([...entry.graph.modules, ...entry.known]), ready.instances)
    const ownProviderLookup = buildProviderLookup(ownLookupNodes)
    return new LoadedModule(entry.graph.root.name, ownLookupNodes, ownSlots, wideSlots, ownProviderLookup, ready)
  }
}

/** Internal factory for `start.ts`; constructs a root-level `LazyModuleLoader` without exposing an internal constructor on `LazyModuleLoader`. */
export function createRootLoader(
  target: { readonly kind: 'scope'; readonly scope: LazyScope } | { readonly kind: 'channel'; readonly loads: LazyLoadSender },
  readiness: Readiness = { ready: false },
): LazyModuleLoader {
  return target.kind === 'scope'
    ? new RoutedLazyModuleLoader({ kind: 'scope', scope: target.scope, bound: undefined }, readiness)
    : new RoutedLazyModuleLoader({ kind: 'channel', loads: target.loads, bound: undefined }, readiness)
}

/** The `ModuleRef` of one lazy module. A class, so that its generic methods are declarations. */
class LoadedModule extends ModuleRef {
  readonly #name: string
  readonly #ownProviders: readonly ProviderNode[]
  readonly #ownSlots: SlotTable
  readonly #wideSlots: SlotTable
  readonly #ownProviderLookup: ProviderLookup
  readonly #ready: NonNullable<LazyScope['ready']>

  constructor(
    name: string,
    ownProviders: readonly ProviderNode[],
    ownSlots: SlotTable,
    wideSlots: SlotTable,
    ownProviderLookup: ProviderLookup,
    ready: NonNullable<LazyScope['ready']>,
  ) {
    super()
    this.#name = name
    this.#ownProviders = ownProviders
    this.#ownSlots = ownSlots
    this.#wideSlots = wideSlots
    this.#ownProviderLookup = ownProviderLookup
    this.#ready = ready
  }

  override get<T = unknown>(token: Token, options: { readonly strict?: boolean | undefined } = {}): T {
    return options.strict === false
      ? getFromSlotTable<T>(this.#wideSlots, token, ' in the graph of the lazy module')
      : getFromSlotTable<T>(this.#ownSlots, token, ` in ${this.#name}. Fix: ask with { strict: false } to look in the whole graph that it resolves against`)
  }

  override getClass<T>(token: ClassToken<T>, options: { readonly strict?: boolean | undefined } = {}): T {
    return options.strict === false
      ? getFromSlotTableClass(this.#wideSlots, token, ' in the graph of the lazy module')
      : getFromSlotTableClass(this.#ownSlots, token, ` in ${this.#name}. Fix: ask with { strict: false } to look in the whole graph that it resolves against`)
  }

  override resolve<T = unknown>(token: Token, supplied: ReadonlyMap<Token, unknown> = new Map()): Promise<T> {
    return resolveByToken<T>(this.#ownProviders, this.#ready.supplied, this.#ready.instances, token, supplied, ` in ${this.#name}`, this.#ownProviderLookup)
  }

  override resolveClass<T>(token: ClassToken<T>, supplied: ReadonlyMap<Token, unknown> = new Map()): Promise<T> {
    return resolveByClass(this.#ownProviders, this.#ready.supplied, this.#ready.instances, token, supplied, ` in ${this.#name}`, this.#ownProviderLookup)
  }
}

/** The modules from `from` to `to` along the waits (`from` first), or `undefined` when `from` does not wait for `to`, directly or through others. */
function waitChain(from: LazyEntry, to: LazyEntry, seen = new Set<LazyEntry>()): LazyEntry[] | undefined {
  if (from === to) return [from]
  if (seen.has(from)) return undefined
  seen.add(from)
  for (const next of from.waits.keys()) {
    const rest = waitChain(next, to, seen)
    if (rest !== undefined) return [from, ...rest]
  }
  return undefined
}

/**
 * Serves the requests of `receiver` on the host owner (`@hyperts/di/internal`): each one runs on a local loader and sends its answer back with `reply`. A request
 * is answered while the next is taken, so a load that waits for another does not hold the channel. The promise ends when the owner closes the channel. It rejects with the
 * fault of the receive end, or of a `reply` that rejects with anything but `LazyCallerGone`. An answer to a caller that is gone is dropped.
 */
export async function serveLoads(receiver: LazyLoadReceiver, scope: LazyScope): Promise<void> {
  let fault: (error: unknown) => void = () => undefined
  const faulted = new Promise<never>((_resolve, reject) => {
    fault = reject
  })
  const answering = new Set<Promise<void>>()
  const loop = (async (): Promise<void> => {
    for await (const request of receiver) {
      const answer = answerLoad(request, scope)
      answering.add(answer)
      answer.then(() => answering.delete(answer), fault)
    }
    await Promise.all(answering)
  })()
  await Promise.race([loop, faulted])
}

async function answerLoad(request: LazyLoadRequest, scope: LazyScope): Promise<void> {
  const caller = request.from === undefined ? undefined : scope.ready?.lazy.entries.get(request.from)
  const load =
    scope.refused === undefined && scope.ready !== undefined && request.from !== undefined && caller === undefined
      ? Promise.reject(new TypeError('LazyModuleLoader.load() was asked on behalf of a lazy module that the graph does not list. Fix: a request names the module of its caller by the function that the module lists in lazyModules.'))
      : new RoutedLazyModuleLoader({ kind: 'scope', scope, bound: caller }).load(request.source)
  const answer = await load.then(
    (module): LazyLoadReply => ({ ok: true, module }),
    (error: unknown): LazyLoadReply => ({ ok: false, error }),
  )
  try {
    await request.reply(answer)
  } catch (error) {
    if (!(error instanceof LazyCallerGone)) throw error
  }
}

class InternalCoreModule {}

/**
 * The module that holds the loader. Global, so that every module can ask for `LazyModuleLoader`; the graph enters it as an import of the root. It also holds one transient provider
 * for each token in `supplied` (`StartOptions.supplied`): the graph check finds the provider that a transient class asks for, and `Container.resolve` gives the value of the call in
 * its place. Any other asker makes the factory run, and the start fails by name.
 */
export function lazyCoreModule(loader: LazyModuleLoader, supplied: readonly Token[]): DynamicModule {
  const uniqueSupplied: Token[] = []
  const seen = new Set<Token>()
  for (const token of supplied) {
    if (!isToken(token)) throw new TypeError(`StartOptions.supplied takes tokens (class, TypeId, string, or symbol), got ${formatUnknown(token)}`)
    if (!seen.has(token)) {
      seen.add(token)
      uniqueSupplied.push(token)
    }
  }
  const suppliedProviders = uniqueSupplied.map((token) => ({
    provide: token,
    scope: Scope.TRANSIENT,
    useFactory: (): never => {
      throw new TypeError(`${tokenName(token)} is supplied by the caller of Container.resolve, so only a transient provider can ask for it, and only through resolve.`)
    },
  }))
  return { module: InternalCoreModule, global: true, providers: [{ provide: LazyModuleLoader, useValue: loader }, ...suppliedProviders], exports: [LazyModuleLoader, ...uniqueSupplied] }
}

type Settled = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly cause: unknown }
const settle = (source: LazyModuleSource): Promise<Settled> =>
  new Promise<unknown>((resolve) => resolve(source())).then(
    (value): Settled => ({ ok: true, value }),
    (cause: unknown): Settled => ({ ok: false, cause }),
  )

const threwText = (node: ModuleNode, cause: unknown): string =>
  `The function listed in lazyModules of ${node.name} threw: ${formatUnknown(cause)}`
const noModuleText = (node: ModuleNode): string => `The function listed in lazyModules of ${node.name} gave something that is no module (a module class or a record with a module field).`
const isModule = (value: unknown): value is Function | DynamicModule => typeof value === 'function' || isDynamicModule(value)

/** The entry of one listed function whose module is `module`, and the problems of the walk of that module against `known`. */
function newEntry(module: Function | DynamicModule, declarer: ModuleNode, known: readonly ModuleNode[], parent: LazyEntry | null, source: LazyModuleSource): { readonly entry: LazyEntry; readonly problems: GraphProblem[] } {
  const inspected = inspectModuleGraph(module, { known, declarer })
  const entry: LazyEntry = { declarer, parent, graph: inspected.graph, known: new Set(known), source, loading: undefined, loaded: false, running: false, waits: new Map() }
  return { entry, problems: inspected.problems }
}

/** The entries of the lazy modules of one start, by the function that lists each. */
export interface LazyEntries {
  readonly entries: Map<LazyModuleSource, LazyEntry>
  /** Makes the entry of a function that is not in `entries` yet, or gives `undefined` when no module of a graph that exists lists it. Rejects with what the function threw. */
  readonly enter: (source: LazyModuleSource) => Promise<LazyEntry | undefined>
  /**
   * Drops the export entries and the dynamic records of `modules`, the ones that a start or a load just made (the walks are done, so nothing reads them). A start that enters its
   * lazy modules at their loads (`lazyEntriesOnDemand`) takes no list: a later walk reads the modules of every graph, so it drops those of all graphs, once the last listed function
   * is entered. The parameter stays for the first form, which releases the modules of each build as it ends.
   */
  readonly releaseModules: (modules: readonly ModuleNode[]) => void
  /** True while an on-demand `enter()` walk is in flight (blocks `takeTables()`). */
  readonly hasInFlightEnter: () => boolean
}

/**
 * Walks every lazy module that the root graph lists, and those that they list, and appends what it finds to `problems`. Each listed function is called once.
 * Returns the checked entries, for the loader.
 */
export async function inspectLazyModules(root: ModuleGraph, problems: GraphProblem[]): Promise<LazyEntries> {
  const entries = new Map<LazyModuleSource, LazyEntry>()
  const owners = new Map<object, LazyEntry>()
  const called = new Map<LazyModuleSource, Promise<Settled>>()
  const report = (kind: GraphProblem['kind'], message: string, path: readonly string[]): void => {
    problems.push({ kind, message, path })
  }

  async function walk(graph: ModuleGraph, known: readonly ModuleNode[], parent: LazyEntry | null): Promise<void> {
    const jobs: { node: ModuleNode; where: string[]; source: LazyModuleSource }[] = []
    for (const node of graph.modules) {
      node.lazy.forEach((source, index) => {
        const where = [...modulePath(node), `lazyModules[${index}]`]
        if (typeof source !== 'function') {
          report('invalid', `${node.name} lists something that is no function in lazyModules. Fix: list a function that gives the module, () => import('./reports.ts').`, where)
        } else if (moduleMetadataOf(source) !== undefined) {
          report('invalid', `${node.name} lists the module class ${tokenName(source)} in lazyModules. Fix: list a function that gives it, () => import(...) mapped to the class, and import nothing statically.`, where)
        } else if (!entries.has(source) && !jobs.some((job) => job.source === source)) {
          jobs.push({ node, where, source })
        }
      })
    }
    // Calls in list order; the answers are awaited together, and read in list order, so the problems come in a fixed order.
    for (const job of jobs) if (!called.has(job.source)) called.set(job.source, settle(job.source))
    await Promise.all(jobs.map((job) => called.get(job.source)))
    for (const job of jobs) {
      if (entries.has(job.source)) continue
      const call = called.get(job.source)
      if (call === undefined) continue
      const made = await call
      if (!made.ok) {
        report('invalid', threwText(job.node, made.cause), job.where)
      } else if (!isModule(made.value)) {
        report('invalid', noModuleText(job.node), job.where)
      } else {
        const created = newEntry(made.value, job.node, known, parent, job.source)
        const entry = created.entry
        problems.push(...created.problems)
        entries.set(job.source, entry)
        for (const module of entry.graph.modules) {
          const other = owners.get(module.ref)
          if (other === undefined) owners.set(module.ref, entry)
          else {
            report(
              'refused',
              `${module.name} is new in the lazy graphs of ${other.graph.root.name} and of ${entry.graph.root.name}: NestJS keeps one instance of it for both, and here each would get its own. Fix: import it in a module of the root graph.`,
              modulePath(module),
            )
          }
        }
        await walk(entry.graph, [...known, ...entry.graph.modules], entry)
      }
    }
  }
  await walk(root, root.modules, null)
  return { entries, enter: async () => undefined, releaseModules: releaseModuleEntries, hasInFlightEnter: () => false }
}

/**
 * The entries of a start that the build checked: no listed function is called now. `enter` calls the function of a `load`, once for loads that start together, and walks the
 * module that it gives against the graph that lists it (the root graph, or a lazy graph that an earlier load made) and the modules that exist then. The module is the one that the
 * build checked, so the walk finds no problem; one that it finds (a build that checked other code) rejects the load with the `ModuleGraphError`, as a start would have.
 * A function that no graph that exists lists may be listed by a lazy module that is not entered yet: then the listed functions that no entry holds are entered, level by level, until
 * a graph lists it, so that a load before its lister's gets the refusal of a start (`#build`). A function that no graph lists, even then, is not listed.
 * No walk comes after the last listed function is entered, and then the modules give up their export entries (`releaseModuleEntries`), as a start that walked them all does.
 */
export function lazyEntriesOnDemand(root: ModuleGraph): LazyEntries {
  const entries = new Map<LazyModuleSource, LazyEntry>()
  const owners = new Map<object, LazyEntry>()
  const entering = new Map<LazyModuleSource, Promise<LazyEntry | undefined>>()
  // The graphs that exist, each with the entry that made it (null for the root graph).
  const graphs = (): (readonly [readonly ModuleNode[], LazyEntry | null])[] => [[root.modules, null], ...[...entries.values()].map((entry) => [entry.graph.modules, entry] as const)]
  const listerOf = (source: LazyModuleSource): readonly [ModuleNode, LazyEntry | null] | undefined => {
    for (const [modules, entry] of graphs()) {
      const node = modules.find((module) => module.lazy.includes(source))
      if (node !== undefined) return [node, entry]
    }
    return undefined
  }
  const releaseWhenEntered = (): void => {
    const listed = graphs().flatMap(([modules]) => modules.flatMap((node) => node.lazy))
    if (listed.every((source) => typeof source !== 'function' || entries.has(source))) for (const [modules] of graphs()) releaseModuleEntries(modules)
  }
  async function make(source: LazyModuleSource): Promise<LazyEntry | undefined> {
    const tried = new Set<LazyModuleSource>()
    let failure: PromiseRejectedResult | undefined
    let found = listerOf(source)
    while (found === undefined) {
      const pending = graphs().flatMap(([modules]) => modules.flatMap((node) => node.lazy)).filter((listed) => typeof listed === 'function' && !entries.has(listed) && !tried.has(listed))
      // No lister exists and none can be entered: what a function threw in this search is the reason, so this load rejects with it and not with "not listed".
      if (pending.length === 0) {
        if (failure !== undefined) throw failure.reason
        return undefined
      }
      for (const listed of pending) tried.add(listed)
      // The cost of this path: it is the path of a load that a start would have refused (a function that no graph lists, or one that waits for its lister), and it calls every listed
      // function that no entry holds, so it downloads their chunks, as a start with no build check does for all of them.
      const settled = await Promise.allSettled(pending.map(enter))
      failure ??= settled.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      found = listerOf(source)
    }
    const [declarer, parent] = found
    if (moduleMetadataOf(source) !== undefined) {
      const index = declarer.lazy.indexOf(source)
      throw new ModuleGraphError([
        {
          kind: 'invalid',
          message: `${declarer.name} lists the module class ${tokenName(source)} in lazyModules. Fix: list a function that gives it, () => import(...) mapped to the class, and import nothing statically.`,
          path: [...modulePath(declarer), `lazyModules[${index >= 0 ? index : 0}]`],
        },
      ])
    }
    const made = await settle(source)
    if (!made.ok) throw made.cause
    if (!isModule(made.value)) throw new TypeError(noModuleText(declarer))
    const created = newEntry(made.value, declarer, parent === null ? root.modules : [...parent.known, ...parent.graph.modules], parent, source)
    const problems = [...created.problems]
    for (const module of created.entry.graph.modules) {
      const other = owners.get(module.ref)
      if (other !== undefined && other !== created.entry) {
        problems.push({
          kind: 'refused',
          message: `${module.name} is new in the lazy graphs of ${other.graph.root.name} and of ${created.entry.graph.root.name}: NestJS keeps one instance of it for both, and here each would get its own. Fix: import it in a module of the root graph.`,
          path: modulePath(module),
        })
      }
    }
    if (problems.length > 0) throw new ModuleGraphError(problems)
    for (const module of created.entry.graph.modules) owners.set(module.ref, created.entry)
    entries.set(source, created.entry)
    releaseWhenEntered()
    return created.entry
  }
  function enter(source: LazyModuleSource): Promise<LazyEntry | undefined> {
    let running = entering.get(source)
    if (running === undefined) {
      running = make(source)
      entering.set(source, running)
      const done = (): void => void entering.delete(source)
      running.then(done, done)
    }
    return running
  }
  return { entries, enter, releaseModules: releaseWhenEntered, hasInFlightEnter: () => entering.size > 0 }
}
