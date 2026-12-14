// Internal build-codegen and host-bridge surface (`@hyperts/di/internal`):
// - Build plugins (`@exprtlabs/golem-di`, `@hyperts/compiler`, `@hyperts/ui`) emit `bindId`, `diArg`, and `typeIdFor`.
// - Host multi-realm bridges (e.g. private `@hyperts/di-realms`) use the zero-dep table/plan helpers below so universal DI stays dependency-free.
export { bindId, diArg, keyOfTypeId, tokenName, typeIdFor } from './declarations.ts'
export { lookupNodesOf, sharedTokens } from './create.ts'
export type { Created, Instance } from './create.ts'
export type { HookKind } from './hooks.ts'
export { portAttach, serveLoads } from './lazy.ts'
export type { KeepLoad } from './lazy.ts'
export { cleanUpFailedStart, rebindPlan } from './lifecycle.ts'
export type { ShutdownPlan } from './lifecycle.ts'
export type { ModuleOrder } from './order.ts'
export { takeTables } from './start.ts'
export type { HookInvoke, Taken } from './start.ts'
