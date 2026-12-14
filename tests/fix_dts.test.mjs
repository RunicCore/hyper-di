import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rewriteDtsSpecifiers } from '../scripts/fix-dts-extensions.mjs'

test('rewriteDtsSpecifiers rewrites relative .ts specifiers in imports, exports, and dynamic import() without touching comments, strings, or .d.ts', () => {
  const input = [
    "// import { x } from './commented.ts'",
    "/* export * from '../block.ts' */",
    "import type { Token } from './declarations.ts'",
    "export { start } from './start.ts'",
    "export type Foo = import('./graph.ts').ModuleGraph",
    "import './side-effect.ts'",
    "export type Already = import('./types.d.ts').X",
    "export type External = import('pkg/sub.ts').Y",
    "export const literal = \"./not-a-specifier.ts\"",
    "export type Template = `./template-${string}.ts`",
  ].join('\n')

  const output = rewriteDtsSpecifiers(input)

  assert.equal(
    output,
    [
      "// import { x } from './commented.ts'",
      "/* export * from '../block.ts' */",
      "import type { Token } from './declarations.js'",
      "export { start } from './start.js'",
      "export type Foo = import('./graph.js').ModuleGraph",
      "import './side-effect.js'",
      "export type Already = import('./types.d.ts').X",
      "export type External = import('pkg/sub.ts').Y",
      "export const literal = \"./not-a-specifier.ts\"",
      "export type Template = `./template-${string}.ts`",
    ].join('\n'),
  )
})
