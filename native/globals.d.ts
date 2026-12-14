// The Node globals that the test files use, for the native build, which loads no @types/node: that package declares the modules `node:test` and `node:assert/strict`, and a declared module wins over a `paths` entry.
// The interface names are the ones the compiler keeps rows for (`Console.log`, `Process.on`).
interface Console {
  log(text: string): void
}
interface Process {
  on(event: 'unhandledRejection', listener: (reason: unknown, promise: Promise<unknown>) => void): void
  off(event: 'unhandledRejection', listener: (reason: unknown, promise: Promise<unknown>) => void): void
  exit(code: number): never
}
declare const console: Console
declare const process: Process
declare function setImmediate(callback: (value: undefined) => void): void
declare function setTimeout(callback: () => void, ms: number): number
declare function clearTimeout(timer: number): void
interface AbortSignal {
  readonly aborted: boolean
  readonly reason: unknown
  throwIfAborted(): void
  addEventListener(type: 'abort', listener: () => void, options?: { readonly once?: boolean }): void
  removeEventListener(type: 'abort', listener: () => void): void
}
