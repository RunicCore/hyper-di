// Step 4 of the start order: create the providers of the modules, in a fixed schedule.
//
// The schedule is the rule of the spec: the modules in the order that the caller gives (by distance), in each module the module class, then
// the providers in list order, then the controllers; and a provider is made after every provider that it asks for. `ensure(provider)` does the
// second part: it makes the providers that it asks for first (once each), then the provider itself. When nothing that a provider needs is
// pending, it is constructed at once, in this call, so the order of constructors is fixed by the schedule and not by timing.
//
// An async factory starts when its turn comes and runs beside the rest. A provider that asks for it, directly or through others, waits for
// the settled value, and is constructed after that. A provider that does not ask for it is not held back.
//
// A transient provider is made again for each ask, just before its asker, and has no instance of its own.
//
// After the first failure nothing more is recorded: a factory result that arrives later is no instance of this creation (a failed start cleans up what had been made
// by then, and waits for nothing).
//
// `existing` holds the instances that were made before (the root graph, for a lazy module): an ask for one of them gets that object and makes no
// second one, and `instances` of the result holds only the providers that this call made.
import { assertNever, factoryOf, formatUnknown, genericBaseOf, REQUEST_SCOPE_FIX, Scope, tokenName } from './declarations.ts'
import type { AbortSignalLike, ClassToken, Token } from './declarations.ts'
import { modulePath } from './graph.ts'
import type { ModuleNode, ProviderNode } from './graph.ts'

/** A hook that failed while a failed start cleaned up: `path` goes from the root module to the hook, `cause` is what it threw. */
export interface ShutdownFailure {
  readonly path: readonly string[]
  readonly cause: unknown
}

/**
 * A constructor, a factory or a hook threw, or a hook is declared the wrong way. `path` goes from the root module to the place; `cause` is what was thrown.
 * `shutdownFailures` holds what the shutdown hooks threw while the failed start cleaned up what had started (see `cleanUpFailedStart`): it never replaces the start error.
 */
export class StartError extends Error {
  readonly path: readonly string[]
  shutdownFailures: readonly ShutdownFailure[] = []

  constructor(path: readonly string[], message: string, options?: { readonly cause: unknown }) {
    super(`${message}\n  path: ${path.join(' > ')}`, options)
    this.name = 'StartError'
    this.path = path
  }
}

/** What a container holds for a provider: any object, as the class of the provider made it. A named type for host runtime bridges (`@hyperts/di/internal`). */
export interface Instance {}

/**
 * What `get` and a share look in, for the modules of `creation`: the providers and the controllers, as `app.get` of NestJS finds a controller. The one decision of both, so that a controller that `get` gives is in the shared view too.
 * A controller is in the instance tables like a provider, so a shared container holds its copy.
 */
export function lookupNodesOf(creation: readonly ModuleNode[]): readonly ProviderNode[] {
  return creation.flatMap((node) => [...node.providers, ...node.controllers])
}

/** Prebuilt O(1) provider lookup table: exact token map + generic base class fallback matching `graph.ts` (`genericProviders`). */
export interface ProviderLookup {
  readonly byToken: ReadonlyMap<Token, ProviderNode>
  readonly genericBases: ReadonlyMap<Function, ProviderNode>
}

/** Builds a dense O(1) `ProviderLookup` once for `providers`: explicit bindings take precedence over offered tokens, and generic `TypeId` tokens fall back to the provider of their base class (excluding subclasses). */
export function buildProviderLookup(providers: readonly ProviderNode[]): ProviderLookup {
  const byToken = new Map<Token, ProviderNode>()
  const genericBases = new Map<Function, ProviderNode>()
  for (const provider of providers) {
    for (const token of provider.offers) {
      if (!byToken.has(token)) byToken.set(token, provider)
    }
    if (provider.explicit === undefined && provider.cls !== undefined && !genericBases.has(provider.cls)) {
      genericBases.set(provider.cls, provider)
    }
  }
  for (const provider of providers) {
    if (provider.explicit === undefined) continue
    const current = byToken.get(provider.explicit)
    if (current === undefined || current.explicit !== provider.explicit) byToken.set(provider.explicit, provider)
    if (typeof provider.explicit === 'function') {
      const curGeneric = genericBases.get(provider.explicit)
      if (curGeneric === undefined || curGeneric.explicit !== provider.explicit) genericBases.set(provider.explicit, provider)
    }
  }
  return { byToken, genericBases }
}

/** O(1) lookup of a provider by exact token or generic base class fallback. */
export function lookupProvider(lookup: ProviderLookup, token: Token): ProviderNode | undefined {
  const exact = lookup.byToken.get(token)
  if (exact !== undefined) return exact
  const base = genericBaseOf(token)
  return base === undefined ? undefined : lookup.genericBases.get(base)
}

/**
 * Each token that a provider of `nodes` offers, once, with the number of the one instance that `lookupProvider` names for it: the one decision of what a view holds. A provider with no number (a transient one, or the loader,
 * which a share leaves out of `numbered`) has no instance to share, so its tokens are left out.
 */
export function sharedTokens(nodes: readonly ProviderNode[], numbered: ReadonlyMap<ProviderNode, number>): { readonly token: Token; readonly index: number }[] {
  const lookup = buildProviderLookup(nodes)
  const tokens: { readonly token: Token; readonly index: number }[] = []
  const seen = new Set<Token>()
  for (const provider of nodes) {
    for (const token of provider.explicit === undefined ? provider.offers : [provider.explicit, ...provider.offers]) {
      if (seen.has(token)) continue
      seen.add(token)
      const named = lookupProvider(lookup, token)
      if (named === undefined) continue
      const index = numbered.get(named)
      if (named.scope !== Scope.TRANSIENT && index !== undefined) tokens.push({ token, index })
    }
  }
  return tokens
}

const REQUEST_SCOPE_ERROR = `Scope.REQUEST, which is not supported. ${REQUEST_SCOPE_FIX}`

/** Prebuilt O(1) token-to-slot table: maps each token (and generic base class fallback) to a dense slot index into `providers` and `instances`. */
export interface SlotTable {
  readonly slots: ReadonlyMap<Token, number>
  readonly genericSlots: ReadonlyMap<Function, number>
  readonly providers: readonly ProviderNode[]
  readonly instances: unknown[]
}

/** Builds a dense O(1) `SlotTable` once for a container's lookup providers and instance map. */
export function buildSlotTable(providers: readonly ProviderNode[], instances: ReadonlyMap<ProviderNode, unknown>): SlotTable {
  const slots = new Map<Token, number>()
  const genericSlots = new Map<Function, number>()
  const inst: unknown[] = new Array(providers.length)
  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i]
    if (provider === undefined) continue
    inst[i] = instances.get(provider)
    for (const token of provider.offers) {
      if (!slots.has(token)) slots.set(token, i)
    }
    if (provider.explicit === undefined && provider.cls !== undefined && !genericSlots.has(provider.cls)) {
      genericSlots.set(provider.cls, i)
    }
  }
  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i]
    if (provider === undefined || provider.explicit === undefined) continue
    const cur = slots.get(provider.explicit)
    const curProvider = cur === undefined ? undefined : providers[cur]
    if (curProvider === undefined || curProvider.explicit !== provider.explicit) slots.set(provider.explicit, i)
    if (typeof provider.explicit === 'function') {
      const curGeneric = genericSlots.get(provider.explicit)
      const curGenericProvider = curGeneric === undefined ? undefined : providers[curGeneric]
      if (curGenericProvider === undefined || curGenericProvider.explicit !== provider.explicit) genericSlots.set(provider.explicit, i)
    }
  }
  return { slots, genericSlots, providers, instances: inst }
}

function slotLookup(table: SlotTable, token: Token, where = ''): { readonly value: unknown; readonly label: string } {
  let slot = table.slots.get(token)
  if (slot === undefined) {
    const base = genericBaseOf(token)
    if (base !== undefined) slot = table.genericSlots.get(base)
  }
  if (slot === undefined) throw new Error(`No provider offers ${tokenName(token)}${where}.`)
  const found = table.providers[slot]
  if (found === undefined) throw new Error(`No provider offers ${tokenName(token)}${where}.`)
  if (found.scope === Scope.REQUEST) throw new Error(`${found.label} has ${REQUEST_SCOPE_ERROR}`)
  if (found.scope === Scope.TRANSIENT) throw new Error(`${found.label} is transient: it has no shared instance, each injection gets its own. Fix: Container.resolve makes one.`)
  return { value: table.instances[slot], label: found.label }
}

/** O(1) instance lookup from a prebuilt `SlotTable`. */
export function getFromSlotTable<T>(table: SlotTable, token: Token, where = ''): T {
  const found = slotLookup(table, token, where)
  return tokenValue<T>(found.value, token, found.label, where)
}

/** O(1) class-token lookup from a prebuilt `SlotTable`, narrowed via `instanceof` without unsafe casts. */
export function getFromSlotTableClass<T>(table: SlotTable, token: ClassToken<T>, where = ''): T {
  const found = slotLookup(table, token, where)
  return classTokenValue(found.value, token, found.label, where)
}

/** The provider of `providers` that `token` names: by its explicit token, else the one that offers it, else generic base class fallback. */
export function providerFor(providers: readonly ProviderNode[], token: Token, where = ''): ProviderNode {
  const found = lookupProvider(buildProviderLookup(providers), token)
  if (found === undefined) throw new Error(`No provider offers ${tokenName(token)}${where}.`)
  return found
}

export interface Created {
  readonly instances: Map<ProviderNode, unknown>
  /** Each instance that a transient provider made, in the order of making. */
  readonly transientInstances: Map<ProviderNode, unknown[]>
  readonly moduleInstances: Map<ModuleNode, unknown>
  /** Runs one user function: a throw becomes the start error with its path, and nothing starts after the first failure. */
  attempt<T>(path: readonly string[], call: () => T | Promise<T>): Promise<T>
}

type Factory = (...args: unknown[]) => unknown
const isFactory = (value: unknown): value is Factory => typeof value === 'function'

/** The `useValue` of a value provider. The graph makes a `value` node only for a record that has it. */
function useValueOf(entry: unknown): unknown {
  if (typeof entry === 'object' && entry !== null && 'useValue' in entry) return entry.useValue
  throw new TypeError('A value provider has no useValue')
}

/** The `useFactory` of a factory provider. The graph makes a `factory` node only for a record whose `useFactory` is a function. */
function useFactoryOf(entry: unknown): Factory {
  if (typeof entry === 'object' && entry !== null && 'useFactory' in entry && isFactory(entry.useFactory)) return entry.useFactory
  throw new TypeError('A factory provider has no useFactory function')
}

/** A settled value, boxed: a value that has a `then` method (a class instance) is data here and must never be unwrapped by a promise. */
interface Box {
  readonly value: unknown
}
type Slot = Box | Promise<Box>
const isBox = (slot: Slot): slot is Box => !(slot instanceof Promise)

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') && value !== null && 'then' in value && typeof value.then === 'function'

/**
 * Drops what a graph holds of the raw entries of `modules`, once their instances exist (the start, a finished lazy load): nothing makes them again, so the graph then holds
 * no `useValue` object and no factory. The raw entry of each provider goes. A transient provider keeps its entry, because each ask makes another instance.
 */
export function releaseProviderEntries(modules: readonly ModuleNode[]): void {
  for (const node of modules) {
    for (const provider of [...node.providers, ...node.controllers]) if (provider.scope !== Scope.TRANSIENT) provider.entry = undefined
  }
}

/**
 * Drops the rest of what `releaseProviderEntries` leaves: the export entries of each module (which can be whole provider records), and a dynamic module record gives way to its
 * class. The walk of a lazy module against these modules reads both, so a start that walks lazy modules at its first load (`lazyEntriesOnDemand`) keeps them.
 */
export function releaseModuleEntries(modules: readonly ModuleNode[]): void {
  for (const node of modules) {
    node.exportEntries = []
    if (typeof node.ref !== 'function') node.ref = node.ref.module
  }
}

/**
 * One run of making providers: the schedule state (slots, the first failure, the slots still pending). `existing` holds made instances. `supplied` holds the value that the
 * caller gives for a provider: an ask for it gets that value, also when it is transient, and nothing makes it.
 */
function newCreation(
  existing: ReadonlyMap<ProviderNode, unknown>,
  supplied: ReadonlyMap<ProviderNode, unknown>,
  signal?: AbortSignalLike,
  suppliableNodes: ReadonlySet<ProviderNode> = new Set(),
) {
  let failure: StartError | undefined
  let stopped = false
  const checkSignal = (): void => {
    if (signal === undefined) return
    try {
      signal.throwIfAborted()
    } catch (err) {
      stopped = true
      throw err
    }
  }
  const fail = (path: readonly string[], cause: unknown): never => {
    stopped = true
    const step = path[path.length - 1] ?? 'step'
    const owner = path[path.length - 2] ?? 'provider'
    failure ??= new StartError(path, `${step} of ${owner} threw: ${formatUnknown(cause)}`, { cause })
    throw failure
  }
  const attemptNow = (path: readonly string[], call: () => unknown): unknown => {
    if (failure !== undefined) throw failure
    checkSignal()
    if (stopped) throw new Error('Container creation stopped')
    try {
      return call()
    } catch (cause) {
      return fail(path, cause)
    }
  }
  const instances = new Map<ProviderNode, unknown>()
  const transientInstances = new Map<ProviderNode, unknown[]>()
  const moduleInstances = new Map<ModuleNode, unknown>()
  const slots = new Map<ProviderNode, Slot>()

  const place = (provider: ProviderNode, step: string): string[] => [...modulePath(provider.module), provider.label, step]

  function construct(provider: ProviderNode, args: unknown[]): Slot {
    checkSignal()
    switch (provider.kind) {
      case 'value':
        return { value: useValueOf(provider.entry) }
      case 'existing':
        return { value: args[0] }
      case 'factory': {
        const path = place(provider, 'factory')
        const made = attemptNow(path, () => useFactoryOf(provider.entry)(...args))
        // A factory result that has a `then` is awaited, as NestJS does.
        return isThenable(made) ? Promise.resolve(made).then((value) => ({ value }), (cause: unknown) => fail(path, cause)) : { value: made }
      }
      case 'class':
      case 'controller': {
        const { cls } = provider
        if (cls === undefined) throw new TypeError(`${provider.label} is a ${provider.kind} provider with no class`)
        const factory = factoryOf(cls)
        return { value: attemptNow(place(provider, 'constructor'), () => (factory !== undefined ? factory(args) : Reflect.construct(cls, args))) }
      }
      default:
        return assertNever(provider.kind)
    }
  }
  /** Makes the provider once every ask has settled: at once when none is pending. */
  function make(provider: ProviderNode, asks: Slot[]): Slot {
    if (asks.every(isBox)) return construct(provider, asks.map((ask) => ask.value))
    const values: unknown[] = asks.map((ask) => (isBox(ask) ? ask.value : undefined))
    const waiting: Promise<void>[] = []
    for (let i = 0; i < asks.length; i++) {
      const ask = asks[i]
      if (ask !== undefined && !isBox(ask)) {
        waiting.push(
          ask.then((box) => {
            values[i] = box.value
          })
        )
      }
    }
    return Promise.all(waiting).then(() => {
      checkSignal()
      return construct(provider, values)
    })
  }
  const askOf = (asked: ProviderNode | null, optional: boolean): Slot => {
    if (asked === null) return { value: undefined }
    if (supplied.has(asked)) return { value: supplied.get(asked) }
    if (suppliableNodes.has(asked)) {
      if (optional) return { value: undefined }
      throw new TypeError(`${asked.label} is in StartOptions.supplied, but no value was passed for it to resolve(). Fix: pass new Map([[${asked.label}, value]]) to resolve().`)
    }
    return isTransient(asked) ? createTransient(asked) : ensure(asked)
  }
  const asksOf = (provider: ProviderNode): Slot[] =>
    provider.resolved.map((asked, idx) => askOf(asked, provider.dependencies[idx]?.optional === true))
  const isTransient = (provider: ProviderNode): boolean => provider.scope === Scope.TRANSIENT

  /** Every slot that is still pending when it is made, also one whose asker then threw: a failed start handles each one's late rejection (see the end of the start). */
  const pending: Promise<Box>[] = []
  /** Records the value when the slot settles, and returns the slot. A value that settles after the first failure or abort is not recorded. */
  function keep(slot: Slot, record: (value: unknown) => void): Slot {
    if (isBox(slot)) {
      if (!stopped) record(slot.value)
      return slot
    }
    const kept = slot.then((box) => {
      if (!stopped && failure === undefined) record(box.value)
      return box
    })
    pending.push(kept)
    return kept
  }
  function ensure(provider: ProviderNode): Slot {
    let slot = slots.get(provider)
    if (slot === undefined) {
      slot = existing.has(provider) ? { value: existing.get(provider) } : keep(make(provider, asksOf(provider)), (value) => instances.set(provider, value))
      slots.set(provider, slot)
    }
    return slot
  }
  function createTransient(provider: ProviderNode): Slot {
    return keep(make(provider, asksOf(provider)), (value) => {
      const made = transientInstances.get(provider)
      if (made === undefined) transientInstances.set(provider, [value])
      else made.push(value)
    })
  }

  const created: Created = {
    instances,
    transientInstances,
    moduleInstances,
    async attempt<T>(path: readonly string[], call: () => T | Promise<T>): Promise<T> {
      if (failure !== undefined) throw failure
      checkSignal()
      if (stopped) throw new Error('Container creation stopped')
      try {
        return await call()
      } catch (cause) {
        return fail(path, cause)
      }
    },
  }

  /** Marks every slot still pending as handled: after a failure or abort their late rejections are nobody's. */
  const quiet = (): void => {
    stopped = true
    for (const slot of pending) slot.catch(() => undefined)
  }
  const release = (): void => {
    slots.clear()
    pending.length = 0
  }
  return { created, attemptNow, ensure, createTransient, quiet, release, checkSignal, settle: () => Promise.all(pending) }
}

/**
 * Creates the providers of `modules`, in the order given. Resolves when all are made; rejects with the first `StartError` or abort reason.
 * On a failure `onFailure` gets what had been made until then, with the error, and is awaited before the rejection.
 */
export async function createProviders(
  modules: readonly ModuleNode[],
  existing: ReadonlyMap<ProviderNode, unknown> = new Map(),
  onFailure?: (made: Created, error: unknown) => Promise<void>,
  signal?: AbortSignalLike,
): Promise<Created> {
  const { created, attemptNow, ensure, quiet, release, checkSignal, settle } = newCreation(existing, new Map(), signal)
  try {
    for (const node of modules) {
      checkSignal()
      const cls = typeof node.ref === 'function' ? node.ref : node.ref.module
      const factory = factoryOf(cls)
      created.moduleInstances.set(node, attemptNow([...modulePath(node), 'constructor'], () => (factory !== undefined ? factory([]) : Reflect.construct(cls, []))))
      for (const provider of node.providers) {
        checkSignal()
        if (provider.scope === Scope.REQUEST) throw new Error(`${provider.label} has ${REQUEST_SCOPE_ERROR}`)
        if (provider.scope !== Scope.TRANSIENT) ensure(provider)
      }
      for (const controller of node.controllers) {
        checkSignal()
        if (controller.scope === Scope.REQUEST) throw new Error(`${controller.label} has ${REQUEST_SCOPE_ERROR}`)
        if (controller.scope === Scope.TRANSIENT) throw new Error(`${controller.label} is a controller with Scope.TRANSIENT, which is not supported. Fix: give the controller the default scope.`)
        ensure(controller)
      }
    }
    await settle()
    checkSignal()
    release()
  } catch (error) {
    // The first failure is the one reported. The providers that were still waiting are not made (the failure stops them); do not leave their rejections unhandled.
    quiet()
    await onFailure?.(created, error)
    throw error
  }

  return created
}

/** Narrows a provider value to `T` via `instanceof token` without an unsafe cast. */
function classTokenValue<T>(value: unknown, token: ClassToken<T>, label: string, where = ''): T {
  if (!(value instanceof token)) {
    throw new TypeError(`${label} for ${tokenName(token)}${where} did not produce an instance of ${tokenName(token)}.`)
  }
  return value
}

/** The value a provider made, as the type its token names. Class constructor tokens check `instanceof`; non-class tokens (`TypeId`, string, symbol) return `value as T` in a sync helper. */
function tokenValue<T>(value: unknown, token: Token, label: string, where = ''): T {
  if (typeof token === 'function') {
    if (!(value instanceof token)) {
      throw new TypeError(`${label} for ${tokenName(token)}${where} did not produce an instance of ${tokenName(token)}.`)
    }
    return value as T
  }
  return value as T
}

async function resolveRaw(
  providers: readonly ProviderNode[],
  suppliable: ReadonlyMap<Token, ProviderNode>,
  existing: ReadonlyMap<ProviderNode, unknown>,
  token: Token,
  supplied: ReadonlyMap<Token, unknown>,
  where = '',
  providerLookup?: ProviderLookup,
): Promise<{ readonly value: unknown; readonly label: string }> {
  const provider = providerLookup !== undefined ? lookupProvider(providerLookup, token) : providerFor(providers, token, where)
  if (provider === undefined) throw new Error(`No provider offers ${tokenName(token)}${where}.`)
  if (provider.scope === Scope.REQUEST) throw new Error(`${provider.label} has ${REQUEST_SCOPE_ERROR}`)
  if (provider.scope !== Scope.TRANSIENT) throw new Error(`${provider.label} is not transient: Container.get gives its one instance.`)
  const values = new Map<ProviderNode, unknown>()
  for (const [suppliedToken, value] of supplied) {
    const node = suppliable.get(suppliedToken)
    if (node === undefined) throw new Error(`${tokenName(suppliedToken)} is not in the supplied tokens of start(), so resolve cannot give it a value.`)
    values.set(node, value)
  }
  const creation = newCreation(existing, values, undefined, new Set(suppliable.values()))
  try {
    const made = await creation.createTransient(provider)
    await creation.settle()
    return { value: made.value, label: provider.label }
  } catch (error) {
    creation.quiet()
    throw error
  }
}

/**
 * A new instance of the transient provider that `token` names among `providers`, made now for the caller (`Container.resolve` and `ModuleRef.resolve` of a lazy module): its own asks are
 * made with it (a transient ask gets its own instance too), `existing` holds the instances that were made before, and `supplied` gives the value of a token that `suppliable` maps to its
 * provider (the tokens that `StartOptions.supplied` named). Nothing keeps the instance: the caller owns it, and no shutdown hook of the container runs for it.
 */
export async function resolveByToken<T>(
  providers: readonly ProviderNode[],
  suppliable: ReadonlyMap<Token, ProviderNode>,
  existing: ReadonlyMap<ProviderNode, unknown>,
  token: Token,
  supplied: ReadonlyMap<Token, unknown>,
  where = '',
  providerLookup?: ProviderLookup,
): Promise<T> {
  const made = await resolveRaw(providers, suppliable, existing, token, supplied, where, providerLookup)
  return tokenValue<T>(made.value, token, made.label, where)
}

/** Like `resolveByToken`, for a class constructor token narrowed via `instanceof` without unsafe casts. */
export async function resolveByClass<T>(
  providers: readonly ProviderNode[],
  suppliable: ReadonlyMap<Token, ProviderNode>,
  existing: ReadonlyMap<ProviderNode, unknown>,
  token: ClassToken<T>,
  supplied: ReadonlyMap<Token, unknown>,
  where = '',
  providerLookup?: ProviderLookup,
): Promise<T> {
  const made = await resolveRaw(providers, suppliable, existing, token, supplied, where, providerLookup)
  return classTokenValue(made.value, token, made.label, where)
}
