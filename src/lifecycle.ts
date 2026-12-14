// The hooks of the modules that were just created (all modules at the start, the new modules of one lazy graph at a lazy load).
//
// Hooks follow NestJS 11 (see order.ts): for each module, deepest first, the hooks of its controllers and providers run together and are awaited, then those
// of its transient instances, then the hook of the module class. All onModuleInit run before any onApplicationBootstrap. The transient instances made for a provider outside
// the modules (a lazy asker of a root transient) run last, as one group.
//
// The shutdown hooks (planned by `runStartHooks`, run by `runShutdown`) use the same groups in the reverse order of the modules: the shallowest module first, a global module last,
// the transient group of the outside askers first. All onModuleDestroy run, then all beforeApplicationShutdown, then all onApplicationShutdown, as `close()` of NestJS does.
import { offersOf, Scope } from './declarations.ts'
import type { TypeId } from './declarations.ts'
import { StartError } from './create.ts'
import type { Created, ShutdownFailure } from './create.ts'
import { modulePath } from './graph.ts'
import type { ModuleNode, ProviderNode } from './graph.ts'
import { SHUTDOWN_BEFORE_STOP, SHUTDOWN_HOOKS, START_HOOKS } from './hooks.ts'
import type { HookKind } from './hooks.ts'

interface HookCall {
  readonly path: readonly string[]
  /** The kind and the instance that `run` calls: a share of the container (`rebindPlan`) gives the call another `run` for the instance it holds as a copy. */
  readonly kind: HookKind
  readonly instance: unknown
  readonly run: (signal: string | undefined) => unknown
}
interface HookGroups {
  /** Controllers, then providers: started together and awaited together. */
  readonly shared: HookCall[]
  readonly transient: HookCall[]
  readonly module: HookCall[]
}
/** For each hook kind of a list, the groups of every module in the order of the start hooks, and last the group of the outside askers. */
type HookPlan = readonly (readonly HookGroups[])[]

/**
 * What one creation made, ready for the shutdown hooks: built when the start has made its providers (the check of a factory result is made then, before any hook
 * runs), and run by `runShutdown`.
 */
export type ShutdownPlan = HookPlan

/**
 * The plan with each call made again by `bind`, which gets the instance and the kind of the call: a shared container bridge (`@hyperts/di/internal`) calls the
 * copies, and keeps no original. The new calls hold no instance themselves.
 */
export function rebindPlan(plan: ShutdownPlan, bind: (instance: unknown, kind: HookKind) => HookCall['run']): ShutdownPlan {
  const calls = (group: readonly HookCall[]): HookCall[] => group.map((call) => ({ path: call.path, kind: call.kind, instance: undefined, run: bind(call.instance, call.kind) }))
  return plan.map((modules) => modules.map((groups) => ({ shared: calls(groups.shared), transient: calls(groups.transient), module: calls(groups.module) })))
}

/** Restores a rebound `ShutdownPlan` back to live instance references (when a transactional share fails and rolls back). */
export function restorePlan(plan: ShutdownPlan, instanceOf: () => unknown): ShutdownPlan {
  const calls = (group: readonly HookCall[]): HookCall[] =>
    group.map((call) => {
      const instance = instanceOf()
      const kind = call.kind
      return {
        path: call.path,
        kind,
        instance,
        run: (signal) => {
          if ((typeof instance !== 'object' && typeof instance !== 'function') || instance === null) return undefined
          const current: unknown = Reflect.get(instance, kind.name)
          if (typeof current !== 'function') return undefined
          return kind.takesSignal ? current.call(instance, signal) : current.call(instance)
        }
      }
    })
  return plan.map((modules) => modules.map((groups) => ({ shared: calls(groups.shared), transient: calls(groups.transient), module: calls(groups.module) })))
}

/** Reports a refused hook: the start throws it, a cleanup keeps it as a failure and goes on. */
type Refuse = (error: StartError) => void
const throwRefusal: Refuse = (error) => {
  throw error
}

function hookOf(instance: unknown, kind: HookKind, path: readonly string[], source: ProviderNode['kind'] | 'class', refuse: Refuse): HookCall | undefined {
  if ((typeof instance !== 'object' && typeof instance !== 'function') || instance === null) return undefined
  if (typeof Reflect.get(instance, kind.name) !== 'function') return undefined
  // The graph check refused a hook method with no interface on every class. The result of a factory or a value has no class that the check can read, so it is tested here.
  if (source === 'factory' || source === 'value') {
    const owner: unknown = Reflect.get(instance, 'constructor')
    if (typeof owner !== 'function' || !offersOf(owner).includes(kind.token)) {
      refuse(
        new StartError(
          [...path, kind.name],
          `The ${source} result of ${path[path.length - 1]} has an ${kind.name} method, but its class does not implement ${kind.token.name}: a hook is called only through its interface. Fix: return an instance of a class that implements ${kind.token.name}, or rename the method.`,
        ),
      )
      return undefined
    }
  }
  // The plan keeps the instance, not the method: NestJS reads the method when it calls it, so a hook that the app replaced (or removed) after the start is the one that runs.
  return {
    path: [...path, kind.name],
    kind,
    instance,
    run: (signal) => {
      const current: unknown = Reflect.get(instance, kind.name)
      if (typeof current !== 'function') return undefined
      return kind.takesSignal ? current.call(instance, signal) : current.call(instance)
    },
  }
}

/**
 * The transient instances that this creation made for a provider outside `hookModules`: a lazy provider asked for a transient provider of the root, and got an
 * instance of its own. No module group holds it, so it forms one more group after them.
 */
function outsiders(hookModules: readonly ModuleNode[], created: Created, kind: HookKind, refuse: Refuse): HookGroups {
  const inside = new Set(hookModules)
  const groups: HookGroups = { shared: [], transient: [], module: [] }
  for (const [provider, made] of created.transientInstances) {
    if (inside.has(provider.module)) continue
    for (const instance of made) {
      const call = hookOf(instance, kind, [...modulePath(provider.module), provider.label], provider.kind, refuse)
      if (call !== undefined) groups.transient.push(call)
    }
  }
  return groups
}

function collect(hookModules: readonly ModuleNode[], created: Created, kind: HookKind, refuse: Refuse): HookGroups[] {
  const { instances, transientInstances, moduleInstances } = created
  const modules = hookModules.map((node) => {
    const groups: HookGroups = { shared: [], transient: [], module: [] }
    for (const provider of [...node.controllers, ...node.providers]) {
      if (provider.kind === 'existing') continue
      const path = [...modulePath(provider.module), provider.label]
      if (provider.scope === Scope.TRANSIENT) {
        for (const instance of transientInstances.get(provider) ?? []) {
          const call = hookOf(instance, kind, path, provider.kind, refuse)
          if (call !== undefined) groups.transient.push(call)
        }
      } else {
        const call = hookOf(instances.get(provider), kind, path, provider.kind, refuse)
        if (call !== undefined) groups.shared.push(call)
      }
    }
    const call = hookOf(moduleInstances.get(node), kind, modulePath(node), 'class', refuse)
    if (call !== undefined) groups.module.push(call)
    return groups
  })
  return [...modules, outsiders(hookModules, created, kind, refuse)]
}

/** The shutdown hooks of what `created` made, in the order that `close` runs them: the modules reversed, so the shallowest comes first and a global module last. The refusal of a factory result with a hook method and no interface is thrown, unless `refuse` takes it. */
function planShutdown(hookModules: readonly ModuleNode[], created: Created, refuse: Refuse = throwRefusal): ShutdownPlan {
  return SHUTDOWN_HOOKS.map((kind) => collect(hookModules, created, kind, refuse).reverse())
}

/**
 * The lazy loads of a start, for its cleanup: `loaded` holds the plans of the loads that finished (it grows). `stop` refuses every load from then on, and ends when no
 * load that was in flight is left: it is called when the cleanup begins, so that no load starts that the cleanup would not close.
 */
export interface LazyLoads {
  readonly loaded: readonly ShutdownPlan[]
  stop(): Promise<void>
}

/**
 * Runs onModuleInit and then onApplicationBootstrap of `hookModules` (in hook order, see `nestModuleOrder`) on what `created` made, and returns what `close` needs
 * to run the shutdown hooks of the same instances. Rejects with `StartError`, after the shutdown hooks of what `created` made have run (`cleanUpFailedStart`); `lazy`
 * gives the lazy loads of the start: the cleanup refuses new loads, waits for those in flight and closes them too.
 */
export async function runStartHooks(
  hookModules: readonly ModuleNode[],
  created: Created,
  lazy?: LazyLoads,
  signal?: { readonly aborted: boolean; readonly reason?: unknown; throwIfAborted(): void },
): Promise<ShutdownPlan> {
  try {
    signal?.throwIfAborted()
    // Every kind of both lists is collected, and checked, before the first hook runs.
    const shutdown = planShutdown(hookModules, created)
    const planned = START_HOOKS.map((kind) => collect(hookModules, created, kind, throwRefusal))
    for (const modules of planned) {
      signal?.throwIfAborted()
      for (const groups of modules) {
        for (const group of [groups.shared, groups.transient, groups.module]) {
          if (group.length === 0) continue
          signal?.throwIfAborted()
          await Promise.all(group.map((call) => created.attempt(call.path, () => call.run(undefined))))
        }
      }
    }
    signal?.throwIfAborted()
    return shutdown
  } catch (error) {
    await lazy?.stop()
    await cleanUpFailedStart(hookModules, created, error, lazy?.loaded)
    throw error
  }
}

/** The groups of the plans for the kinds `from` up to `to` of `SHUTDOWN_HOOKS`, in the order that they run: all of one kind (the plans in the order given), then the next kind. */
function* groupsOf(plans: readonly ShutdownPlan[], from: number, to: number): Generator<readonly HookCall[]> {
  for (let kind = from; kind < to; kind++) {
    for (const plan of plans) {
      const kindGroups = plan[kind]
      if (kindGroups === undefined) continue
      for (const groups of kindGroups) {
        yield groups.shared
        yield groups.transient
        yield groups.module
      }
    }
  }
}

/**
 * `close()` of NestJS, with the stop of its server between the last two kinds: the hooks of a group start together (one that throws does not stop the others of its
 * group from starting) and are awaited together, all of them, so `stop` never starts while a hook of the group before it still runs. onModuleDestroy and
 * beforeApplicationShutdown run first; a group with a rejection is the last group that runs. Then `stop` runs, also after that rejection (a server or background worker that does not stop keeps
 * the process alive). onApplicationShutdown runs after `stop`, unless a hook before it threw, and also after `stop` rejected. Every error is kept, in the order that they
 * happened: `close` rejects with the one error, or with an `AggregateError` of all (as `server.close()` does). `plans` are in the order that they close: the lazy loads,
 * newest first, then the root.
 */
export async function runShutdown(plans: readonly ShutdownPlan[], signal: string | undefined, stop: () => unknown): Promise<void> {
  const errors: unknown[] = []
  /** True when the step ended with no error. */
  const settle = async (step: () => unknown): Promise<boolean> => {
    try {
      await step()
      return true
    } catch (error) {
      errors.push(error)
      return false
    }
  }
  const runKinds = async (from: number, to: number): Promise<boolean> => {
    for (const group of groupsOf(plans, from, to)) {
      const ended = await Promise.all(group.map(async (call) => settle(() => call.run(signal))))
      if (ended.includes(false)) return false
    }
    return true
  }
  const stopAt = SHUTDOWN_BEFORE_STOP.length
  const hooksEnded = await runKinds(0, stopAt)
  await settle(stop)
  if (hooksEnded) await runKinds(stopAt, SHUTDOWN_HOOKS.length)
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'close failed')
}

/**
 * The cleanup of a failed start or lazy load: the shutdown hooks of what `created` made, with no signal, in the order of `runShutdown` (the `loaded` lazy loads, newest
 * first, then `created`). It is best effort: a hook that throws does not stop the later groups and kinds. The failures stay on `error` (`shutdownFailures`); the start
 * error itself is what the caller rejects with. A factory result with a hook method and no interface is not called and is kept as a failure too.
 */
export async function cleanUpFailedStart(hookModules: readonly ModuleNode[], created: Created, error: unknown, loaded: readonly ShutdownPlan[] = []): Promise<void> {
  const failures: ShutdownFailure[] = []
  // The start error can be this very refusal (a bad factory result fails the start): it is not listed twice.
  const own = error instanceof StartError ? error.path.join('\0') : undefined
  const refused: Refuse = (refusal) => {
    if (refusal.path.join('\0') !== own) failures.push({ path: refusal.path, cause: refusal })
  }
  const plans = [...loaded].reverse()
  plans.push(planShutdown(hookModules, created, refused))
  for (const group of groupsOf(plans, 0, SHUTDOWN_HOOKS.length)) {
    await Promise.all(
      group.map(async (call) => {
        try {
          await call.run(undefined)
        } catch (cause) {
          failures.push({ path: call.path, cause })
        }
      }),
    )
  }
  if (error instanceof StartError) error.shutdownFailures = failures
}
