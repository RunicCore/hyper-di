// The start check (step 3 of the start order): walk the modules from the root, read each class's parameter list, and report every problem
// of the whole graph at once, before any constructor runs. Nothing here creates a class or calls a user function.
//
// Scope of a module: its own providers, the exports of each module it imports, and the exports of each global module.
// A module's own providers are looked at first: when one of them settles an ask, the imported exports do not count (as in NestJS).
// A parameter asks for a token. A provider written `{ provide: TOKEN, ... }` settles an ask for TOKEN (an explicit binding). With no
// explicit binding, every provider that offers the token (a class offers itself, its base classes and its interfaces) counts, and more than one is ambiguous.
// A `{ provide: TOKEN, useClass: Foo }` with a class or interface TOKEN must name a Foo that offers it (the same offers as above): a mismatch is a problem of the walk, with the other problems.
import {
  constructorDependencies,
  genericBaseOf,
  hooksOf,
  isForwardRef,
  isGlobalModule,
  isToken,
  moduleMetadataOf,
  offersOf,
  Scope,
  scopeOf,
  tokenName,
} from './declarations.ts'
import type { Dependency, DynamicModule, ForwardRef, LazyModuleSource, ModuleMetadata, ScopeValue, Token } from './declarations.ts'
import { HOOKS } from './hooks.ts'

export type ProblemKind = 'missing' | 'ambiguous' | 'cycle' | 'refused' | 'invalid'

export interface GraphProblem {
  readonly kind: ProblemKind
  readonly message: string
  /** From the root module to the problem: module names, then the provider, then the place in it. */
  readonly path: readonly string[]
}

export class ModuleGraphError extends Error {
  readonly problems: readonly GraphProblem[]

  constructor(problems: readonly GraphProblem[]) {
    const lines = problems.map((problem, index) => `  ${index + 1}. [${problem.kind}] ${problem.message}\n     path: ${problem.path.join(' > ')}`)
    super(`The module graph has ${problems.length} problem${problems.length === 1 ? '' : 's'}; no constructor ran:\n${lines.join('\n')}`)
    this.name = 'ModuleGraphError'
    this.problems = problems
  }
}

export interface ProviderNode {
  readonly module: ModuleNode
  readonly label: string
  /**
   * The raw entry of the providers or controllers list: a class, or the record `{ provide, use... }` (for the creation of a value or a factory). `releaseProviderEntries` sets it to
   * `undefined` once the instance exists, so that the graph that the container shows holds no `useValue` object and no factory; a transient provider keeps it.
   */
  entry: unknown
  readonly kind: 'class' | 'value' | 'factory' | 'existing' | 'controller'
  /** The class of a class provider, a `useClass` provider or a controller. */
  readonly cls: Function | undefined
  /** The `provide` token of a custom provider; `undefined` for a plain class. */
  readonly explicit: Token | undefined
  /** What a plain class offers: itself, its base classes, its interfaces. A custom provider offers only its `provide` token. */
  readonly offers: readonly Token[]
  readonly scope: ScopeValue
  readonly dependencies: readonly Dependency[]
  /** For each dependency, the provider it resolves to; `null` where nothing resolved (optional and missing, or a reported problem). */
  readonly resolved: (ProviderNode | null)[]
}

export interface ModuleNode {
  /** The module class, or the dynamic module record. `releaseModuleEntries` swaps a record for its class once the module is made, so that the node holds no `providers` entry; the record is the user's and is not changed. */
  ref: Function | DynamicModule
  readonly name: string
  /** Imports between the root and this module (the root is 0): providers are created by this distance, then in list order. */
  readonly distance: number
  readonly parent: ModuleNode | null
  readonly global: boolean
  readonly imports: ModuleNode[]
  /** In list order. */
  readonly providers: ProviderNode[]
  readonly controllers: ProviderNode[]
  /** Read by the walk of the graph only: `releaseModuleEntries` empties it (an export can be a whole provider record). */
  exportEntries: readonly unknown[]
  /** The `lazyModules` of the module: the start check calls each and walks the module that it gives. */
  readonly lazy: readonly LazyModuleSource[]
}

export interface ModuleGraph {
  readonly root: ModuleNode
  /** In order of distance from the root. For a lazy graph: the modules that are new in it, not those of the graph that it resolves against. */
  readonly modules: readonly ModuleNode[]
}

export interface InspectOptions {
  /**
   * Set for a lazy module: the modules that exist already (the root graph, and the lazy modules that declare this one). An import of one of them is that
   * module itself, so its providers are the existing ones. A module that is new here must not be global (see the problem text).
   */
  readonly known?: readonly ModuleNode[]
  /** The module that lists the lazy module in its `lazyModules`: the lazy module hangs under it, so a problem path runs from the root through it. */
  readonly declarer?: ModuleNode
  /** Modules that every module sees, as NestJS's internal core module: entered as imports of the root. */
  readonly implicit?: readonly DynamicModule[]
}

export function isDynamicModule(value: unknown): value is DynamicModule {
  return typeof value === 'object' && value !== null && 'module' in value && typeof value.module === 'function'
}

/** A provider record `{ provide, ... }` (also what `bind<T>(Class)` gives): it names the token that it provides. */
function isProviderRecord(value: unknown): value is { readonly provide: Token } {
  return typeof value === 'object' && value !== null && 'provide' in value && isToken(value.provide)
}

/** From the root module down to this one. */
export function modulePath(node: ModuleNode): string[] {
  const path: string[] = []
  for (let at: ModuleNode | null = node; at !== null; at = at.parent) path.push(at.name)
  return path.reverse()
}

const REQUEST_FIX = 'Fix: keep the per-request state in a RequestLocal<T> and give the provider the default scope.'
const FORWARD_REF_FIX = 'Fix: move the part that both sides share into a third provider that both of them inject, so that no cycle is needed.'

/** Walks the graph and reports. Returns the graph when it has no problem; throws `ModuleGraphError` with all problems otherwise. */
export function checkModuleGraph(root: Function | DynamicModule): ModuleGraph {
  const { graph, problems } = inspectModuleGraph(root)
  if (problems.length > 0) throw new ModuleGraphError(problems)
  return graph
}

/** The walk of `checkModuleGraph`, which returns the problems instead of throwing them, so that the problems of lazy graphs can join them. */
export function inspectModuleGraph(root: Function | DynamicModule, options: InspectOptions = {}): { readonly graph: ModuleGraph; readonly problems: GraphProblem[] } {
  const known = options.known ?? []
  const knownModules = new Set(known)
  const isLazy = options.known !== undefined
  const problems: GraphProblem[] = []
  const report = (kind: ProblemKind, message: string, path: readonly string[]): void => {
    problems.push({ kind, message, path })
  }
  /** A hook method on a class that does not offer the hook interface: the hook would never be called through it. */
  const checkHooks = (cls: Function, label: string, path: readonly string[]): void => {
    const reportMissing = (hook: (typeof HOOKS)[number]): void => {
      report(
        'refused',
        `${label} has an ${hook.name} method but does not implement ${hook.token.name}: a hook is called only through its interface. Fix: add ${hook.token.name} to its implements clause (the build writes it into describeClass), or rename the method.`,
        [...path, hook.name],
      )
    }
    const described = hooksOf(cls)
    if (described !== undefined) {
      for (const hook of HOOKS) {
        if (described.includes(hook.name) && !offersOf(cls).includes(hook.token)) reportMissing(hook)
      }
      return
    }
    const proto: unknown = cls.prototype
    if (typeof proto !== 'object' || proto === null) return
    for (const hook of HOOKS) {
      if (typeof Reflect.get(proto, hook.name) === 'function' && !offersOf(cls).includes(hook.token)) reportMissing(hook)
    }
  }
  const byRef = new Map<object, ModuleNode>(known.map((node) => [node.ref, node]))
  const modules: ModuleNode[] = []
  const allProviders: ProviderNode[] = []
  const metadataOf = new Map<ModuleNode, ModuleMetadata>()

  function enter(ref: Function | DynamicModule, parent: ModuleNode | null, lazyRoot: boolean): ModuleNode {
    const cls = typeof ref === 'function' ? ref : ref.module
    const own = moduleMetadataOf(cls)
    const base = tokenName(cls)
    const tags = [...(lazyRoot ? ['lazy'] : []), ...(typeof ref === 'function' ? [] : ['dynamic'])]
    const node: ModuleNode = {
      ref,
      name: tags.length === 0 ? base : `${base} (${tags.join(', ')})`,
      distance: parent === null ? 0 : parent.distance + 1,
      parent,
      global: isGlobalModule(cls) || (typeof ref !== 'function' && ref.global === true),
      imports: [],
      providers: [],
      controllers: [],
      exportEntries: [...(own?.exports ?? []), ...(typeof ref === 'function' ? [] : (ref.exports ?? []))],
      lazy: [...(own?.lazyModules ?? []), ...(typeof ref === 'function' ? [] : (ref.lazyModules ?? []))],
    }
    const metadata: ModuleMetadata =
      typeof ref === 'function'
        ? (own ?? {})
        : {
            imports: [...(own?.imports ?? []), ...(ref.imports ?? [])],
            providers: [...(own?.providers ?? []), ...(ref.providers ?? [])],
            controllers: [...(own?.controllers ?? []), ...(ref.controllers ?? [])],
          }
    if (own === undefined && typeof ref === 'function') {
      report('invalid', `${base} is used as a module but has no Module() call.`, modulePath(node))
    }
    if (isLazy && node.global) {
      report(
        'refused',
        `${base} is global and is new in a lazy graph: NestJS would show its exports to the modules that exist already, and this container shows them only inside the lazy graph. Fix: make it global in the root graph, or import it where it is used.`,
        modulePath(node),
      )
    }
    const asks = constructorDependencies(cls)
    if (asks.dependencies.length > 0 || asks.untyped.length > 0) {
      report('refused', `${base} takes constructor parameters, and a module class is created with none. Fix: move what it needs into a provider.`, modulePath(node))
    }
    checkHooks(cls, base, modulePath(node))
    byRef.set(ref, node)
    metadataOf.set(node, metadata)
    modules.push(node)
    for (const entry of metadata.providers ?? []) addProvider(node, entry, false)
    for (const entry of metadata.controllers ?? []) addProvider(node, entry, true)
    return node
  }

  function addProvider(module: ModuleNode, entry: unknown, controller: boolean): void {
    const at = modulePath(module)
    const list = controller ? module.controllers : module.providers
    // The same class or record listed twice in one module is one provider (as NestJS keeps it).
    if (list.some((listed) => listed.entry === entry)) return
    // A class is one provider or one controller: both would make two instances, and `get` would give the provider's.
    if (typeof entry === 'function' && modules.some((known) => (controller ? known.providers : known.controllers).some((listed) => listed.entry === entry))) {
      report('refused', `${tokenName(entry)} is listed as a provider and as a controller (in ${module.name}). Fix: list it in controllers only, so that one instance serves both.`, [...at, tokenName(entry)])
      return
    }
    const make = (
      label: string,
      kind: ProviderNode['kind'],
      cls: Function | undefined,
      explicit: Token | undefined,
      scope: ScopeValue,
      dependencies: readonly Dependency[],
    ): void => {
      const offers = explicit === undefined && cls !== undefined ? offersOf(cls) : []
      const node: ProviderNode = { module, label, entry, kind, cls, explicit, offers, scope, dependencies, resolved: dependencies.map((): ProviderNode | null => null) }
      if (scope === Scope.REQUEST) {
        report('refused', `${label} has Scope.REQUEST, which is not supported. ${REQUEST_FIX}`, [...at, label])
      }
      list.push(node)
      allProviders.push(node)
    }
    /** A class bound to a class or an interface token must offer it: a string or a symbol names no type, so it is no claim. */
    const checkOffers = (token: Token, cls: Function, label: string, path: readonly string[]): void => {
      if (typeof token === 'string' || typeof token === 'symbol' || offersOf(cls).includes(token) || genericBaseOf(token) === cls) return
      report(
        'invalid',
        `${label} is bound to the class ${tokenName(cls)}, which does not offer it. Fix: add ${label} to the extends or implements clause of ${tokenName(cls)} (a class with a decorator of @hyperts/di, so that the build writes it into describeClass), or bind it to a class that offers it.`,
        path,
      )
    }
    const classDependencies = (cls: Function, label: string): Dependency[] => {
      checkHooks(cls, tokenName(cls), [...at, label])
      const read = constructorDependencies(cls)
      for (const index of read.untyped) {
        report(
          'invalid',
          `${label} has no token for constructor parameter ${index}: write @Inject(TOKEN) for it, or build with the step that writes describeClass(${tokenName(cls)}, { params }).`,
          [...at, label, `parameter ${index}`],
        )
      }
      if (read.inheritsFrom !== undefined) {
        report(
          'invalid',
          `${label} has no description and no constructor parameter of its own, but its base class ${tokenName(read.inheritsFrom)} takes parameters: the container cannot see whether its constructor passes them on. Fix: the build must describe it, describeClass(${tokenName(cls)}, { params }) (an empty list when it takes none).`,
          [...at, label],
        )
      }
      return read.dependencies
    }

    if (isForwardRef(entry)) {
      report('refused', `forwardRef is not supported (in the ${controller ? 'controllers' : 'providers'} of ${module.name}). ${FORWARD_REF_FIX}`, at)
    } else if (typeof entry === 'function') {
      const label = tokenName(entry)
      make(label, controller ? 'controller' : 'class', entry, undefined, scopeOf(entry), classDependencies(entry, label))
    } else if (isProviderRecord(entry) && !controller) {
      const custom = entry as { readonly provide: Token; readonly scope?: ScopeValue; readonly useClass?: unknown; readonly useExisting?: unknown; readonly useFactory?: unknown; readonly inject?: readonly unknown[] }
      const label = tokenName(custom.provide)
      if (typeof custom.useClass === 'function') {
        checkOffers(custom.provide, custom.useClass, label, [...at, label])
        make(label, 'class', custom.useClass, custom.provide, custom.scope ?? scopeOf(custom.useClass), classDependencies(custom.useClass, label))
      } else if ('useValue' in entry) {
        make(label, 'value', undefined, custom.provide, custom.scope ?? Scope.DEFAULT, [])
      } else if (typeof custom.useFactory === 'function') {
        const dependencies: Dependency[] = []
        for (const [index, item] of (custom.inject ?? []).entries()) {
          const where = `inject[${index}]`
          if (typeof item === 'object' && item !== null && 'token' in item && 'optional' in item && item.optional === true && (isToken(item.token) || isForwardRef(item.token))) {
            dependencies.push({ token: item.token as Token | ForwardRef, optional: true, where })
          } else if (isToken(item) || isForwardRef(item)) {
            dependencies.push({ token: item, optional: false, where })
          } else {
            report('invalid', `${label} lists an inject entry that is no token (a class, a TypeId, a string or a symbol).`, [...at, label, where])
          }
        }
        make(label, 'factory', undefined, custom.provide, custom.scope ?? Scope.DEFAULT, dependencies)
      } else if (isToken(custom.useExisting) || isForwardRef(custom.useExisting)) {
        make(label, 'existing', undefined, custom.provide, custom.scope ?? Scope.DEFAULT, [{ token: custom.useExisting, optional: false, where: 'useExisting' }])
      } else {
        report('invalid', `The provider of ${label} in ${module.name} has none of useClass, useValue, useFactory or useExisting.`, [...at, label])
      }
    } else {
      report('invalid', `${module.name} lists a ${controller ? 'controller' : 'provider'} that is no class${controller ? '' : ' and no { provide, use... } record'}.`, at)
    }
  }

  // 1. The modules, in order of distance from the root.
  const rootNode = byRef.get(root) ?? enter(root, options.declarer ?? null, isLazy)
  for (let next = 0; next < modules.length; next++) {
    const node = modules[next]
    if (node === undefined) continue
    for (const entry of [...(metadataOf.get(node)?.imports ?? []), ...(node === rootNode ? (options.implicit ?? []) : [])]) {
      if (isForwardRef(entry)) {
        report('refused', `forwardRef is not supported (in the imports of ${node.name}). ${FORWARD_REF_FIX}`, modulePath(node))
      } else if (typeof entry === 'function' || isDynamicModule(entry)) {
        node.imports.push(byRef.get(entry) ?? enter(entry, node, false))
      } else {
        report('invalid', `${node.name} imports something that is no module (a module class or a record with a module field).`, modulePath(node))
      }
    }
  }

  // 2. What each module lets other modules see.
  const exported = new Map<ModuleNode, ProviderNode[]>()
  const exporting = new Set<ModuleNode>()
  function exportsOf(node: ModuleNode): ProviderNode[] {
    const known = exported.get(node)
    if (known !== undefined) return known
    if (exporting.has(node)) return []
    exporting.add(node)
    // A known module was checked with its own graph: its problems are not reported again for each lazy graph that reads its exports.
    const say = knownModules.has(node) ? (): void => {} : report
    const out = new Set<ProviderNode>()
    for (const entry of node.exportEntries) {
      if (isForwardRef(entry)) {
        say('refused', `forwardRef is not supported (in the exports of ${node.name}). ${FORWARD_REF_FIX}`, modulePath(node))
      } else if (isDynamicModule(entry) || (typeof entry === 'function' && moduleMetadataOf(entry) !== undefined)) {
        const module = byRef.get(entry as object)
        if (module === undefined || !node.imports.includes(module)) {
          say('invalid', `${node.name} exports the module ${tokenName(isDynamicModule(entry) ? entry.module : (entry as Function))}, which it does not import.`, modulePath(node))
        } else {
          for (const provider of exportsOf(module)) out.add(provider)
        }
      } else if (isToken(entry) || isProviderRecord(entry)) {
        // A provider record exports the token that it provides, as NestJS does for a custom provider: `exports: [bind<Clock>(FixedClock)]`.
        const token = isProviderRecord(entry) ? entry.provide : entry
        const own = node.providers.filter((provider) => (provider.explicit ?? provider.cls) === token)
        const found = own.length > 0 ? own : node.imports.flatMap(exportsOf).filter((provider) => (provider.explicit ?? provider.cls) === token)
        if (found.length === 0) {
          say('invalid', `${node.name} exports ${tokenName(token)}, but no provider with that token is in ${node.name} or in a module that it imports.`, modulePath(node))
        }
        for (const provider of found) out.add(provider)
      } else {
        say('invalid', `${node.name} exports something that is no token and no module.`, modulePath(node))
      }
    }
    exporting.delete(node)
    const list = [...out]
    exported.set(node, list)
    return list
  }
  for (const node of modules) exportsOf(node)
  const globalExports = [...known, ...modules].filter((node) => node.global).flatMap(exportsOf)

  // 3. Each ask of each provider, against the scope of its module.
  /** The providers of one level of a scope, by the token they settle (`explicit`) or offer (`offered`). */
  interface Level {
    readonly explicit: Map<Token, ProviderNode[]>
    readonly offered: Map<Token, ProviderNode[]>
  }
  interface Index {
    /** The module's own providers. An ask that finds a candidate here never looks at `reached`: as in NestJS, the module's own provider wins over an imported one. */
    readonly own: Level
    /** The exports of the imported modules and of the global modules. */
    readonly reached: Level
    /** How each visible provider reaches the module, for the text of an ambiguous ask. */
    readonly origin: Map<ProviderNode, string>
  }
  const indexes = new Map<ModuleNode, Index>()
  function indexOf(node: ModuleNode): Index {
    let index = indexes.get(node)
    if (index === undefined) {
      const origin = new Map<ProviderNode, string>()
      for (const provider of node.providers) origin.set(provider, `provided in ${node.name}`)
      for (const controller of node.controllers) origin.set(controller, `controller in ${node.name}`)
      const ownProviders = new Set(origin.keys())
      for (const imported of node.imports) {
        for (const provider of exportsOf(imported)) {
          if (!origin.has(provider)) {
            origin.set(provider, provider.module === imported ? `from ${imported.name}, imported by ${node.name}` : `from ${provider.module.name}, exported through ${imported.name}, imported by ${node.name}`)
          }
        }
      }
      for (const provider of globalExports) if (!origin.has(provider)) origin.set(provider, `from the global module ${provider.module.name}`)
      index = { own: { explicit: new Map(), offered: new Map() }, reached: { explicit: new Map(), offered: new Map() }, origin }
      const add = (map: Map<Token, ProviderNode[]>, token: Token, provider: ProviderNode): void => {
        const list = map.get(token)
        if (list === undefined) map.set(token, [provider])
        else list.push(provider)
      }
      for (const provider of origin.keys()) {
        const level = ownProviders.has(provider) ? index.own : index.reached
        if (provider.explicit !== undefined) add(level.explicit, provider.explicit, provider)
        for (const token of provider.offers) add(level.offered, token, provider)
      }
      indexes.set(node, index)
    }
    return index
  }
  /** An ask for `Cache<X>` that nothing offers exactly: the providers of the class `Cache` itself (a subclass is no candidate: it can have another argument). */
  function genericProviders(level: Level, token: Token): ProviderNode[] {
    const base = genericBaseOf(token)
    if (base === undefined) return []
    return level.explicit.get(base) ?? (level.offered.get(base) ?? []).filter((provider) => provider.cls === base && provider.explicit === undefined)
  }
  /** The providers that settle an ask, from the first level of the scope that has one: the module's own, then the imported. In a level, an explicit binding wins over every offer. */
  function candidatesOf(index: Index, token: Token): { readonly candidates: ProviderNode[]; readonly explicit: boolean } {
    for (const level of [index.own, index.reached]) {
      const explicit = level.explicit.get(token)
      const candidates = explicit ?? level.offered.get(token) ?? genericProviders(level, token)
      if (candidates.length > 0) return { candidates, explicit: explicit !== undefined }
    }
    return { candidates: [], explicit: false }
  }
  const consumers = [...allProviders]
  for (const consumer of consumers) {
    const at = [...modulePath(consumer.module), consumer.label]
    consumer.dependencies.forEach((dependency, position) => {
      const { token } = dependency
      if (isForwardRef(token)) {
        report('refused', `forwardRef is not supported (${consumer.label}, ${dependency.where}). ${FORWARD_REF_FIX}`, [...at, dependency.where])
        return
      }
      const index = indexOf(consumer.module)
      const { candidates, explicit } = candidatesOf(index, token)
      const place = [...at, `${dependency.where} (${tokenName(token)})`]
      const only = candidates[0]
      if (candidates.length === 1 && only !== undefined) {
        consumer.resolved[position] = only
      } else if (candidates.length > 1) {
        const name = tokenName(token)
        const where = candidates.map((candidate) => `${candidate.label} (${index.origin.get(candidate)})`).join('; ')
        const choices = candidates.map((candidate) => candidate.label).join(' or ')
        const fix =
          explicit
            ? `keep only one of these ${typeof token === 'object' ? `bind<${name}>(...)` : '{ provide }'} bindings for ${name}.`
            : `list only one of them in the providers, or add one explicit binding ${typeof token === 'object' ? `bind<${name}>(<${choices}>)` : `{ provide: ${name}, useClass: <${choices}> }`}.`
        report('ambiguous', `${candidates.length} providers offer ${name}: ${where}. Fix: ${fix}`, place)
      } else if (!dependency.optional) {
        report('missing', `No provider offers ${tokenName(token)} in the scope of ${consumer.module.name}. Fix: add one to its providers, or import the module that exports one.`, place)
      }
    })
  }

  // 4. Cycles of the resolved asks. Each is reported once, from its provider that comes first in the walk.
  const order = new Map(allProviders.map((provider, position) => [provider, position]))
  // The providers of the known modules ask for nothing that is new, so no loop runs through them.
  const done = new Set<ProviderNode>(known.flatMap((node) => [...node.providers, ...node.controllers]))
  const stack: ProviderNode[] = []
  const reported = new Set<string>()
  function visit(provider: ProviderNode): void {
    const onStack = stack.indexOf(provider)
    if (onStack >= 0) {
      const loop = stack.slice(onStack)
      const first = loop.reduce((best, item, at) => {
        const bestItem = loop[best]
        return bestItem !== undefined && (order.get(item) ?? 0) < (order.get(bestItem) ?? 0) ? at : best
      }, 0)
      const rotated = [...loop.slice(first), ...loop.slice(0, first)]
      const head = rotated[0]
      const key = rotated.map((item) => order.get(item)).join(',')
      if (head !== undefined && !reported.has(key)) {
        reported.add(key)
        const names = [...rotated, head].map((item) => item.label)
        report('cycle', `Providers ask for each other in a loop: ${names.join(' > ')}. ${FORWARD_REF_FIX}`, [...modulePath(head.module), ...names])
      }
      return
    }
    if (done.has(provider)) return
    stack.push(provider)
    for (const next of provider.resolved) if (next !== null) visit(next)
    stack.pop()
    done.add(provider)
  }
  for (const provider of allProviders) visit(provider)

  // 5. A module that imports itself in a loop.
  const moduleDone = new Set<ModuleNode>(knownModules)
  const moduleStack: ModuleNode[] = []
  function visitModule(node: ModuleNode): void {
    const onStack = moduleStack.indexOf(node)
    if (onStack >= 0) {
      const names = [...moduleStack.slice(onStack), node].map((item) => item.name)
      report('cycle', `Modules import each other in a loop: ${names.join(' > ')}. ${FORWARD_REF_FIX}`, [...modulePath(node), ...names.slice(1)])
      return
    }
    if (moduleDone.has(node)) return
    moduleStack.push(node)
    for (const next of node.imports) visitModule(next)
    moduleStack.pop()
    moduleDone.add(node)
  }
  visitModule(rootNode)

  return { graph: { root: rootNode, modules }, problems }
}
