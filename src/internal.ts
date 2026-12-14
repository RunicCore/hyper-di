// Internal build-codegen and host-bridge surface (`@hyperts/di/internal`):
// - Build plugins (`@exprtlabs/golem-di`, `@hyperts/compiler`, `@hyperts/ui`) emit `bindId`, `diArg`, and `typeIdFor`.
// - Host multi-realm bridges and test harnesses use the zero-dep read-only/table helpers below so universal DI stays dependency-free.
export { bindId, diArg, isGlobalModule, keyOfTypeId, moduleMetadataOf, tokenName, typeIdFor } from './declarations.ts'
export { buildProviderLookup, lookupNodesOf, sharedTokens } from './create.ts'
export type { Created, Instance, ProviderLookup } from './create.ts'
export type { HookKind } from './hooks.ts'
export { portAttach, serveLoads } from './lazy.ts'
export type { FinishedLoad, KeepLoad, LazyEntries, LazyScope, LoadRefusal } from './lazy.ts'
export { cleanUpFailedStart, rebindPlan } from './lifecycle.ts'
export type { ShutdownPlan } from './lifecycle.ts'
export type { ModuleOrder } from './order.ts'
export { takeTables } from './start.ts'
export type { HookInvoke, Taken } from './start.ts'
