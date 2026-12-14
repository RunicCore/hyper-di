// The lifecycle hooks. A hook is called through its interface: a class offers OnModuleInit in its `describeClass` data (the build writes it from the
// `implements` clause). NestJS calls any method of that name; here a method with no interface is refused by the start check, never skipped. This holds for the
// shutdown hooks too: a class with an onModuleDestroy method and no OnModuleDestroy interface is a start error, not a cleanup that never runs.
import { typeIdFor } from './declarations.ts'
import type { TypeId } from './declarations.ts'

export interface OnModuleInit {
  onModuleInit(): unknown
}
export interface OnApplicationBootstrap {
  onApplicationBootstrap(): unknown
}
export interface OnModuleDestroy {
  onModuleDestroy(): unknown
}
/** `signal` is what `close(signal)` was given (NestJS: the signal that caused the shutdown, such as 'SIGTERM'); `undefined` when close had none. */
export interface BeforeApplicationShutdown {
  beforeApplicationShutdown(signal?: string): unknown
}
export interface OnApplicationShutdown {
  onApplicationShutdown(signal?: string): unknown
}
/** The identities that `implements OnModuleInit` and the other hook interfaces write into `describeClass(..., { provides })`: the build keys an interface of a package by its specifier and name, and `typeIdFor` gives the same object for the same key. */
export const OnModuleInit: TypeId = typeIdFor('@hyperts/di:OnModuleInit')
export const OnApplicationBootstrap: TypeId = typeIdFor('@hyperts/di:OnApplicationBootstrap')
export const OnModuleDestroy: TypeId = typeIdFor('@hyperts/di:OnModuleDestroy')
export const BeforeApplicationShutdown: TypeId = typeIdFor('@hyperts/di:BeforeApplicationShutdown')
export const OnApplicationShutdown: TypeId = typeIdFor('@hyperts/di:OnApplicationShutdown')

export type HookName = 'onModuleInit' | 'onApplicationBootstrap' | 'onModuleDestroy' | 'beforeApplicationShutdown' | 'onApplicationShutdown'
export interface HookKind {
  readonly name: HookName
  readonly token: TypeId
  /** True for the hooks that NestJS gives the signal of the close. */
  readonly takesSignal: boolean
}
/** In the order that the start runs them. */
export const START_HOOKS: readonly HookKind[] = [
  { name: 'onModuleInit', token: OnModuleInit, takesSignal: false },
  { name: 'onApplicationBootstrap', token: OnApplicationBootstrap, takesSignal: false },
]
/** The kinds that `close` runs before `stop` (NestJS 11 `close()`: all of one kind, then the next). */
export const SHUTDOWN_BEFORE_STOP: readonly HookKind[] = [
  { name: 'onModuleDestroy', token: OnModuleDestroy, takesSignal: false },
  { name: 'beforeApplicationShutdown', token: BeforeApplicationShutdown, takesSignal: true },
]
/** The kinds that `close` runs after `stop`: NestJS closes its HTTP server between `beforeApplicationShutdown` and `onApplicationShutdown`. */
export const SHUTDOWN_AFTER_STOP: readonly HookKind[] = [{ name: 'onApplicationShutdown', token: OnApplicationShutdown, takesSignal: true }]
/** In the order that `close` runs them. */
export const SHUTDOWN_HOOKS: readonly HookKind[] = [...SHUTDOWN_BEFORE_STOP, ...SHUTDOWN_AFTER_STOP]
/** Every hook: the graph check reads this list for a hook method that no interface announces. */
export const HOOKS: readonly HookKind[] = [...START_HOOKS, ...SHUTDOWN_HOOKS]
