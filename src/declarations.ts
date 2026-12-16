// What the decorator calls and the build record, and nothing else: no call here creates a class or runs a constructor.
//
// The seam. The container cannot read types at run time (no reflect-metadata, and a browser has no type data), so what a class takes
// and what it offers reaches the container as one literal call per class:
//
//   describeClass(UserService, { params: [UserRepo, IClock], provides: [BaseService, IUserService] })
//
// `params` holds one token for each constructor parameter, in order. `provides` holds every token the class offers besides itself: each base
// class and each interface of its `implements` clause, those of its base classes and those that such an interface extends. A token is a
// class, a `TypeId` (an interface or a generic) or a string or symbol.
// A parameter that carries `@Inject(TOKEN)` holds `undefined` in `params`: the decorator gives its token. A class that declares no constructor
// of its own leaves `params` out: it takes the parameters of its base class (what the language does for it), which can be in another file than the
// one that describes the subclass. The container also adds the base classes of a class, and what their descriptions list, to what the class offers,
// so a writer that sees only one file needs to list no more than the base class that the file names.
//
// The contract of the writer (the build step of Node, the browser and native; a test writes it by hand):
// - It writes `describeClass` for every class that has a constructor, also a subclass with no constructor of its own (it leaves `params` out) and a
//   class whose parameters all have default values or a rest parameter: `Function.length` counts neither, so the container
//   cannot read the parameter list from the class. `params` is complete: one token for each parameter that the constructor declares.
// - It writes the calls right after the last class declaration of the file (a class token in `params` must be initialized when the call runs, and a statement that follows, such as
//   a start, must find the descriptions).
// - A class with no description is read by `Function.length`; each such parameter needs `@Inject(TOKEN)`. A class with no description and no
//   own parameters whose ancestor takes parameters is a start error: the container cannot see whether its constructor passes them on.
// `@Inject(TOKEN)` replaces the token of one parameter, `@Optional()` marks one parameter as optional.

/** Structural subset of the standard `AbortSignal` (Web, Node.js, Workers, Deno, Bun, and native runtimes) so `@hyperts/di` needs neither `@types/node` nor `lib.dom`. */
export interface AbortSignalLike {
  readonly aborted: boolean
  readonly reason?: unknown
  throwIfAborted(): void
}

/** Fail-safe formatter for arbitrary `unknown` values (never throws on null-prototype objects or throwing `toString`). */
export function formatUnknown(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'undefined') return String(value)
  if (typeof value === 'function') return value.name === '' ? '<anonymous function>' : `[Function: ${value.name}]`
  try {
    return String(value)
  } catch {
    return '<object>'
  }
}

/** Exhaustiveness guard for tagged unions. */
export function assertNever(value: never): never {
  throw new Error(`unhandled case: ${formatUnknown(value)}`)
}

/** The identity of one type: two reads of one type give one object, and `===` tells. */
export interface TypeId {
  readonly name: string
}

const typeIds = new Map<string, TypeId>()
const typeIdKeys = new WeakMap<TypeId, string>()
const genericBases = new WeakMap<object, Function>()

/** Strips `<path>:` prefixes from each `<`, `>`, `,`-delimited segment of a build-emitted TypeId key without ad-hoc regexes. */
function formatTypeIdName(key: string): string {
  const parts: string[] = []
  let segmentStart = 0
  let colonInSegment = -1
  let braceDepth = 0
  let parenDepth = 0
  for (let i = 0; i <= key.length; i++) {
    const ch = i < key.length ? key.charCodeAt(i) : -1
    if (ch === 123) {
      // '{'
      braceDepth += 1
      continue
    }
    if (ch === 125 && braceDepth > 0) {
      // '}'
      braceDepth -= 1
      continue
    }
    if (ch === 40) {
      // '('
      parenDepth += 1
      continue
    }
    if (ch === 41 && parenDepth > 0) {
      // ')'
      parenDepth -= 1
      continue
    }
    if (ch === 58 && braceDepth === 0 && parenDepth === 0) {
      // ':' at brace/paren depth 0 — strip up to the last top-level ':' (handles Windows C:/... and virtual:...) while preserving structural `{a:number}` and function `(x:string)=>void` colons
      colonInSegment = i
      continue
    }
    if (braceDepth === 0 && parenDepth === 0 && (ch === 60 || ch === 62 || ch === 44 || ch === -1)) {
      // '<', '>', ',', or EOF
      const from = colonInSegment >= 0 ? colonInSegment + 1 : segmentStart
      parts.push(key.slice(from, i))
      if (ch !== -1) parts.push(key.charAt(i))
      segmentStart = i + 1
      colonInSegment = -1
    }
  }
  return parts.join('')
}

/**
 * The `TypeId` of one key, the same object for the same key. The build writes the call and never a user: the key is the identity of the type
 * that the build read, `<path of the declaring file from the project root>:<name>`, and `<name><` the keys of the type arguments `>` for a generic.
 * Two files that import one interface read one declaration and write one key; an interface of the same name in another file has another key.
 * The map is the one place where the keys meet at run time, so a bundle with two copies of this package would hold two maps.
 * `base` is the class of a generic that the build read as a class (`Cache<string>` of `class Cache<T>`): an ask for the generic that no provider offers
 * exactly is answered by the provider of that class itself (`genericBaseOf`). Any call that knows the class sets it.
 * This is internal to the build (`@hyperts/di/internal`): no user writes the call.
 */
export function typeIdFor(key: string, base?: Function): TypeId {
  let id = typeIds.get(key)
  if (id === undefined) {
    // The name of a message: the declared names, with no paths: `a/clock.ts:Clock<b/user.ts:User>` reads `Clock<User>`.
    id = Object.freeze({ name: formatTypeIdName(key) })
    typeIds.set(key, id)
    typeIdKeys.set(id, key)
  }
  if (base !== undefined && !genericBases.has(id)) genericBases.set(id, base)
  return id
}

/** The key that `typeIdFor` made `id` from, or `undefined` for a `TypeId` that it did not make: a serializable type identity usable across isolated host environments. */
export function keyOfTypeId(id: TypeId): string | undefined {
  return typeIdKeys.get(id)
}

/** The provider record of one explicit choice: the class that answers an ask for the `id` type. The same shape as `{ provide: id, useClass: cls }`. */
export interface ClassBinding {
  readonly provide: TypeId
  readonly useClass: Function
}

/**
 * The provider of `id` is `cls`: `bind<Type>(Class)` after the build rewrote it (`bindId(typeIdFor(key), Class)`, the key of the tokens that `describeClass` holds
 * for `Type`). This is internal to the build (`@hyperts/di/internal`): no user writes the call.
 */
export function bindId(id: TypeId, cls: Function): ClassBinding {
  return { provide: id, useClass: cls }
}

/** Extracts one typed constructor argument from a `describeClass` factory's `args` array. Internal to the build (`@hyperts/di/internal`). */
export function diArg<T>(args: readonly unknown[], index: number): T {
  return args[index] as T
}

/**
 * Names the provider of a type in a module's `providers`: `bind<Clock>(FixedClock)`. A compile-time DI build transform reads the type argument and rewrites the call into `bindId`,
 * so a call that runs is one that was not rewritten. It refuses by name and never guesses a type that it cannot read at run time.
 */
export function bind<T = never>(cls: new (...args: never[]) => NoInfer<T>): ClassBinding
export function bind(cls: Function): ClassBinding {
  throw new TypeError(
    `bind<T>(${tokenName(cls)}) ran without a compile-time DI build transform: the build plugin rewrites each direct call of bind with a named type, and this call was not rewritten. Fix: enable your DI build plugin (for example @hyperts/di's built-in Golem plugin), or for a class, symbol, or string token (an interface has no run-time value), write { provide: TOKEN, useClass: ${tokenName(cls)} }.`,
  )
}

/** The class that a generic token was read from, when the build knew it. */
export function genericBaseOf(token: unknown): Function | undefined {
  return typeof token === 'object' && token !== null ? genericBases.get(token) : undefined
}

/** What a parameter or a provider is asked for by. A class token is that class; an interface or a generic is a `TypeId`. */
export type Token = Function | TypeId | string | symbol

/** A class constructor token whose runtime value can narrow an instance with `instanceof`. */
export type ClassToken<T = unknown> = abstract new (...args: never[]) => T

/** Runtime type guard distinguishing a class constructor token from `TypeId`, string, or symbol tokens. */
export function isClassToken<T = unknown>(token: Token): token is ClassToken<T> {
  return typeof token === 'function'
}

/** The form `forwardRef(() => X)` makes. It is only a marker: the start check refuses it with its fix. */
export interface ForwardRef {
  readonly forwardRef: () => unknown
}

export const Scope = { DEFAULT: 0, TRANSIENT: 1, REQUEST: 2 } as const
export type ScopeValue = (typeof Scope)[keyof typeof Scope]
export const REQUEST_SCOPE_FIX =
  'Fix: keep the provider in Scope.DEFAULT and pass per-request state explicitly (or via your framework request context), or use Scope.TRANSIENT with Container.resolve.'

export function forwardRef(resolve: () => unknown): ForwardRef {
  return { forwardRef: resolve }
}

export function isForwardRef(value: unknown): value is ForwardRef {
  return typeof value === 'object' && value !== null && 'forwardRef' in value && typeof value.forwardRef === 'function'
}

export function isToken(value: unknown): value is Token {
  if (typeof value === 'function' || typeof value === 'symbol') return true
  if (typeof value === 'string') return value !== ''
  return typeof value === 'object' && value !== null && 'name' in value && typeof value.name === 'string' && value.name !== '' && !isForwardRef(value)
}

export function tokenName(token: Token | ForwardRef): string {
  if (isForwardRef(token)) return 'forwardRef(...)'
  if (typeof token === 'function') return token.name === '' ? '<anonymous class>' : token.name
  if (typeof token === 'string') return JSON.stringify(token)
  if (typeof token === 'symbol') return String(token)
  if (typeof token === 'object' && token !== null && 'name' in token && typeof token.name === 'string') return token.name
  return token === null ? 'null' : typeof token === 'object' ? '<invalid token>' : String(token)
}

/**
 * What `LazyModuleLoader.load` takes, as in NestJS: a function that gives a module class or a dynamic module, usually `() => import('./reports.ts')`
 * mapped to its module. The graph cannot see into an arrow function, so the module that uses a lazy module lists the same function in `lazyModules`,
 * and `load` takes that function: the start check calls it once, and walks the module that it gives.
 */
export type LazyModuleSource = () => Promise<Function | DynamicModule> | Function | DynamicModule

export interface ModuleMetadata {
  readonly imports?: readonly unknown[] | undefined
  readonly providers?: readonly unknown[] | undefined
  readonly controllers?: readonly unknown[] | undefined
  readonly exports?: readonly unknown[] | undefined
  /** The functions that this module (or a module that it provides to) later gives to `LazyModuleLoader.load`: the start check walks each. Not in NestJS, which cannot check a lazy module before it loads. */
  readonly lazyModules?: readonly LazyModuleSource[] | undefined
}

/** What a `forRoot` or `register` function returns: an ordinary record. */
export interface DynamicModule extends ModuleMetadata {
  readonly module: Function
  readonly global?: boolean | undefined
}

export interface InjectableOptions {
  readonly scope?: ScopeValue | undefined
}

export interface ClassDescription {
  /** Left out: the class has no constructor of its own and takes the parameters of its base class. `undefined` in a place: the parameter has `@Inject(TOKEN)`. */
  readonly params?: readonly (Token | ForwardRef | undefined)[] | undefined
  readonly provides?: readonly Token[] | undefined
  readonly factory?: ((args: readonly unknown[]) => unknown) | undefined
  readonly hooks?: readonly string[] | undefined
}

interface ClassData {
  scope: ScopeValue | undefined
  readonly injects: Map<number, Token | ForwardRef>
  readonly optional: Set<number>
  description:
    | {
        readonly params: readonly (Token | ForwardRef | undefined)[] | undefined
        readonly provides: readonly Token[]
        readonly factory: ((args: readonly unknown[]) => unknown) | undefined
        readonly hooks: readonly string[] | undefined
      }
    | undefined
}

const classes = new WeakMap<Function, ClassData>()
const moduleMetadata = new WeakMap<Function, ModuleMetadata>()
const globalModules = new WeakSet<Function>()

function dataOf(cls: Function): ClassData {
  let data = classes.get(cls)
  if (data === undefined) {
    data = { scope: undefined, injects: new Map(), optional: new Set(), description: undefined }
    classes.set(cls, data)
  }
  return data
}

/** Detects a TC39 Stage 3 decorator context object `(value, context)` alongside legacy decorators. */
function isStage3Context(context: unknown): context is { readonly kind: string; readonly name?: string | symbol } {
  return typeof context === 'object' && context !== null && 'kind' in context && typeof context.kind === 'string'
}

function needClass(call: string, target: unknown, context?: unknown): Function {
  if (context !== undefined) {
    if (isStage3Context(context)) {
      if (context.kind !== 'class') throw new TypeError(`${call} decorates a class, got Stage 3 ${context.kind}`)
    } else {
      throw new TypeError(`${call} decorates a class, got non-class decorator context`)
    }
  }
  if (typeof target !== 'function') throw new TypeError(`${call} decorates a class, got ${typeof target}`)
  return target
}

function needConstructorParameter(call: string, target: unknown, key: unknown, index: unknown): { cls: Function; index: number } {
  if (key !== undefined || typeof index !== 'number') {
    throw new TypeError(`${call} marks a constructor parameter only: property and method injection are not supported`)
  }
  return { cls: needClass(call, target), index }
}

/** Records the metadata of a module class. Supports both legacy and TC39 Stage 3 class decorators. */
export function Module(metadata: ModuleMetadata): (target: Function, context?: unknown) => void {
  if (typeof metadata !== 'object' || metadata === null) throw new TypeError('Module() takes a metadata object')
  for (const field of ['imports', 'providers', 'controllers', 'exports', 'lazyModules'] as const) {
    if (metadata[field] !== undefined && !Array.isArray(metadata[field])) throw new TypeError(`Module({ ${field} }) takes an array`)
  }
  return (target, context) => {
    needClass('Module()', target, context)
    if (moduleMetadata.has(target)) throw new TypeError(`Module() was applied twice to ${tokenName(target)}`)
    moduleMetadata.set(target, metadata)
  }
}

/** Makes the exports of a module visible to every module. Supports both legacy and TC39 Stage 3 class decorators. */
export function Global(): (target: Function, context?: unknown) => void {
  return (target, context) => {
    globalModules.add(needClass('Global()', target, context))
  }
}

/** Marks a class as injectable with an optional scope. Supports both legacy and TC39 Stage 3 class decorators. */
export function Injectable(options: InjectableOptions = {}): (target: Function, context?: unknown) => void {
  if (typeof options !== 'object' || options === null) throw new TypeError('Injectable() takes an options object')
  const scope = options.scope
  if (scope !== undefined && scope !== Scope.DEFAULT && scope !== Scope.TRANSIENT && scope !== Scope.REQUEST) {
    throw new TypeError(`Injectable({ scope }) takes a Scope value, got ${formatUnknown(scope)}`)
  }
  return (target, context) => {
    const cls = needClass('Injectable()', target, context)
    if (scope !== undefined) dataOf(cls).scope = scope
  }
}

/** Replaces the token of one constructor parameter. */
export function Inject(token: Token | ForwardRef): (target: object, key: string | symbol | undefined, index: number) => void {
  if (!isToken(token) && !isForwardRef(token)) throw new TypeError(`Inject() takes a class, a TypeId, a string or a symbol, got ${formatUnknown(token)}`)
  return (target, key, index) => {
    const place = needConstructorParameter('Inject()', target, key, index)
    dataOf(place.cls).injects.set(place.index, token)
  }
}

/** Marks one constructor parameter as optional: no provider for it is no error, and the parameter gets `undefined`. */
export function Optional(): (target: object, key: string | symbol | undefined, index: number) => void {
  return (target, key, index) => {
    const place = needConstructorParameter('Optional()', target, key, index)
    dataOf(place.cls).optional.add(place.index)
  }
}

/** The seam: writes the parameter tokens and the provided types of one class (see the head of this file). */
export function describeClass(cls: Function, description: ClassDescription): void {
  needClass('describeClass()', cls)
  if (typeof description !== 'object' || description === null) throw new TypeError('describeClass() takes a description object')
  if (description.params !== undefined && (!Array.isArray(description.params) || !description.params.every((p) => p === undefined || isToken(p) || isForwardRef(p)))) {
    throw new TypeError('describeClass({ params }) takes an array of tokens, forwardRefs, or undefined')
  }
  if (description.provides !== undefined && (!Array.isArray(description.provides) || !description.provides.every(isToken))) {
    throw new TypeError('describeClass({ provides }) takes an array of tokens')
  }
  if (description.hooks !== undefined && (!Array.isArray(description.hooks) || !description.hooks.every((h) => typeof h === 'string'))) {
    throw new TypeError('describeClass({ hooks }) takes an array of hook method names')
  }
  if (description.factory !== undefined && typeof description.factory !== 'function') {
    throw new TypeError('describeClass({ factory }) takes a function')
  }
  const data = dataOf(cls)
  if (data.description !== undefined) throw new TypeError(`describeClass() was called twice for ${tokenName(cls)}`)
  data.description = { params: description.params, provides: description.provides ?? [], factory: description.factory, hooks: description.hooks }
}

/** Direct construction factory recorded by `describeClass` for `cls`, when present. */
export function factoryOf(cls: Function): ((args: readonly unknown[]) => unknown) | undefined {
  return classes.get(cls)?.description?.factory
}

/** Lifecycle hook method names declared across `cls` and its base classes, plus whether every class on the chain recorded `hooks`. */
export function hooksOf(cls: Function): { readonly hooks: ReadonlySet<string>; readonly complete: boolean } {
  const hooks = new Set<string>()
  let complete = true
  for (const at of chainOf(cls)) {
    const described = classes.get(at)?.description?.hooks
    if (described === undefined) {
      complete = false
    } else {
      for (const name of described) hooks.add(name)
    }
  }
  return { hooks, complete }
}

export function moduleMetadataOf(cls: Function): ModuleMetadata | undefined {
  return moduleMetadata.get(cls)
}

export function isGlobalModule(cls: Function): boolean {
  return globalModules.has(cls)
}

/** The scope that `Injectable` gave the class, else that of its nearest base class that has one (as NestJS reads it), else the default. */
export function scopeOf(cls: Function): ScopeValue {
  for (const at of chainOf(cls)) {
    const scope = classes.get(at)?.scope
    if (scope !== undefined) return scope
  }
  return Scope.DEFAULT
}

/** The class, then each base class up to the one before `Function.prototype`. */
function chainOf(cls: Function): Function[] {
  const chain: Function[] = []
  for (let at: unknown = cls; typeof at === 'function' && at !== Function.prototype; at = Object.getPrototypeOf(at)) chain.push(at)
  return chain
}

function takesParameters(cls: Function): boolean {
  const data = classes.get(cls)
  return (data?.description?.params?.length ?? 0) > 0 || (data?.injects.size ?? 0) > 0 || cls.length > 0
}

/** Every token the class offers: itself, each base class, and what `describeClass` listed for the class and for each base class. */
export function offersOf(cls: Function): readonly Token[] {
  const offers = new Set<Token>()
  for (const at of chainOf(cls)) {
    offers.add(at)
    for (const token of classes.get(at)?.description?.provides ?? []) offers.add(token)
  }
  return [...offers]
}

export interface Dependency {
  readonly token: Token | ForwardRef
  readonly optional: boolean
  /** Where the dependency is written, for a problem path: `parameter 1`. */
  readonly where: string
}

/**
 * The constructor parameters of a class. The count is what `describeClass` listed, and with no description it is the declared parameter count of the
 * constructor (`Function.length`). A parameter with no token (no description and no `@Inject`) is returned by its position in `untyped`.
 */
export function constructorDependencies(cls: Function): {
  readonly dependencies: Dependency[]
  readonly untyped: number[]
  /** Set when the class has no description and no parameter of its own, but a base class takes parameters: the class read nothing, and its constructor may pass them on. */
  readonly inheritsFrom: Function | undefined
} {
  const data = classes.get(cls)
  if (data?.description !== undefined && data.description.params === undefined) {
    // No constructor of its own: the parameters are those of the nearest base class that has a description or parameters.
    const base = chainOf(cls).slice(1).find((at) => classes.get(at)?.description !== undefined || takesParameters(at))
    if (base !== undefined) return constructorDependencies(base)
  }
  const inheritsFrom = data?.description === undefined && !takesParameters(cls) ? chainOf(cls).slice(1).find(takesParameters) : undefined
  let count = data?.description?.params === undefined ? cls.length : data.description.params.length
  if (data !== undefined) for (const index of data.injects.keys()) count = Math.max(count, index + 1)
  const dependencies: Dependency[] = []
  const untyped: number[] = []
  for (let index = 0; index < count; index++) {
    const token = data?.injects.get(index) ?? data?.description?.params?.[index]
    if (token === undefined) untyped.push(index)
    else dependencies.push({ token, optional: data?.optional.has(index) ?? false, where: `parameter ${index}` })
  }
  return { dependencies, untyped, inheritsFrom }
}
