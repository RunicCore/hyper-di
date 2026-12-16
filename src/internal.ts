// Internal build-codegen and host-bridge surface (`@hyperts/di/internal`):
// - Build plugins (for example `@hyperts/di/golem/*` or compiler transforms) emit `bindId`, `diArg`, and `typeIdFor`.
// - Optional host-runtime bridges (frozen/shared containers, channel-routed lazy loading) and test harnesses use the zero-dep helpers below; typical Node.js and Web apps never need this entry point.
export { bindId, diArg, isGlobalModule, keyOfTypeId, moduleMetadataOf, tokenName, typeIdFor } from './declarations.ts'
export { buildProviderLookup, lookupNodesOf, sharedTokens } from './create.ts'
export type { Created, Instance, ProviderLookup } from './create.ts'
export type { HookKind } from './hooks.ts'
export { LazyCallerGone, portAttach, serveLoads } from './lazy.ts'
export type { FinishedLoad, KeepLoad, LazyEntries, LazyLoadReceiver, LazyLoadReply, LazyLoadRequest, LazyLoadSender, LazyPort, LazyScope, LoadRefusal } from './lazy.ts'
export { cleanUpFailedStart, rebindPlan } from './lifecycle.ts'
export type { ShutdownPlan } from './lifecycle.ts'
export type { ModuleOrder } from './order.ts'
export { startWithHostPort, takeTables } from './start.ts'
export type { HookInvoke, HostStartOptions, Taken } from './start.ts'
