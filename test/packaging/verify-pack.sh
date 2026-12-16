#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cd "$ROOT_DIR"

npm run build
TARBALL="$(npm pack --pack-destination "$TMP_DIR" | tail -n 1)"

CONSUMER_DIR="$TMP_DIR/consumer"
PKG_DIR="$CONSUMER_DIR/node_modules/@hyperts/di"
mkdir -p "$PKG_DIR"
tar -xzf "$TMP_DIR/$TARBALL" -C "$PKG_DIR" --strip-components=1

# (a) Verify zero relative .ts specifiers in dist/**/*.d.ts AND zero node: / @hyperts/threads imports anywhere in dist/ or src/
node -e '
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

function walk(dir, acc) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, acc)
    else if (e.isFile()) acc.push(p)
  }
}

function scanStringLiterals(src) {
  const out = []
  let i = 0
  const len = src.length
  function skipTemplate() {
    i += 1
    while (i < len) {
      const ch = src.charCodeAt(i)
      if (ch === 92) { i += 2; continue }
      if (ch === 96) { i += 1; return }
      if (ch === 36 && src.charCodeAt(i + 1) === 123) {
        // ${ ... } expression inside template literal
        i += 2
        let depth = 1
        while (i < len && depth > 0) {
          const ec = src.charCodeAt(i)
          if (ec === 123) { depth += 1; i += 1; continue }
          if (ec === 125) { depth -= 1; i += 1; continue }
          if (ec === 39 || ec === 34) { scanQuoted(ec); continue }
          if (ec === 96) { skipTemplate(); continue }
          if (ec === 47 && src.charCodeAt(i + 1) === 47) {
            i += 2
            while (i < len && src.charCodeAt(i) !== 10) i += 1
            continue
          }
          if (ec === 47 && src.charCodeAt(i + 1) === 42) {
            i += 2
            while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i += 1
            i += 2
            continue
          }
          i += 1
        }
        continue
      }
      i += 1
    }
  }
  function scanQuoted(q) {
    const start = i + 1
    i += 1
    while (i < len) {
      if (src.charCodeAt(i) === 92) { i += 2; continue }
      if (src.charCodeAt(i) === q) {
        out.push(src.slice(start, i))
        i += 1
        return
      }
      i += 1
    }
  }
  while (i < len) {
    const ch = src.charCodeAt(i)
    if (ch === 47 && src.charCodeAt(i + 1) === 47) {
      i += 2
      while (i < len && src.charCodeAt(i) !== 10) i += 1
      continue
    }
    if (ch === 47 && src.charCodeAt(i + 1) === 42) {
      i += 2
      while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i += 1
      i += 2
      continue
    }
    if (ch === 96) { skipTemplate(); continue }
    if (ch === 39 || ch === 34) { scanQuoted(ch); continue }
    i += 1
  }
  return out
}

const distFiles = []
walk(process.argv[1], distFiles)
const srcFiles = []
walk(process.argv[2], srcFiles)

const golemPrefix = `${process.argv[1].replace(/\\/g, "/")}/golem/`
const isGolemFile = (f) => f.replace(/\\/g, "/").startsWith(golemPrefix)

const dtsFiles = distFiles.filter((f) => f.endsWith(".d.ts"))
const runtimeDtsFiles = dtsFiles.filter((f) => !isGolemFile(f))
const jsFiles = distFiles.filter((f) => f.endsWith(".js"))
const runtimeJsFiles = jsFiles.filter((f) => !isGolemFile(f))
const tsFiles = srcFiles.filter((f) => f.endsWith(".ts"))
if (dtsFiles.length === 0 || jsFiles.length === 0 || tsFiles.length === 0) {
  throw new Error("Missing .js, .d.ts, or src/*.ts files in unpacked tarball")
}

const hostJargon = /\brealms?\b/i
const hostTerms = /\b(RequestLocal|shareContainer|lazyPort)\b|HyperTS UI/

for (const f of dtsFiles) {
  const text = readFileSync(f, "utf8")
  for (const lit of scanStringLiterals(text)) {
    if ((lit.startsWith("./") || lit.startsWith("../")) && lit.endsWith(".ts") && !lit.endsWith(".d.ts")) {
      throw new Error(`Relative .ts specifier found in ${f}: ${lit}`)
    }
  }
  if (hostJargon.test(text) || hostTerms.test(text)) {
    throw new Error(`Host-specific coupling leaked into public declaration ${f}`)
  }
}

for (const f of runtimeDtsFiles) {
  const text = readFileSync(f, "utf8")
  for (const lit of scanStringLiterals(text)) {
    if (
      lit.startsWith("node:") ||
      lit.startsWith("@hyperts/threads") ||
      lit.startsWith("#") ||
      lit.startsWith("@exprtlabs/golem")
    ) {
      throw new Error(`Forbidden host/plugin dependency specifier in ${f}: ${lit}`)
    }
  }
}

const publicIndexDts = readFileSync(join(process.argv[1], "index.d.ts"), "utf8")
if (/\b(LazyPort|LazyCallerGone|LazyLoadSender|LazyLoadReceiver|startWithHostPort|HostStartOptions|takeTables)\b/.test(publicIndexDts)) {
  throw new Error("Host-bridge symbols leaked into public dist/index.d.ts")
}

const startDts = readFileSync(join(process.argv[1], "start.d.ts"), "utf8")
if (/\bconstructor\(parts:/.test(startDts)) {
  throw new Error("Internal Container constructor leaked into dist/start.d.ts")
}
const lazyDts = readFileSync(join(process.argv[1], "lazy.d.ts"), "utf8")
if (/\bconstructor\(route:/.test(lazyDts)) {
  throw new Error("Internal LazyModuleLoader constructor leaked into dist/lazy.d.ts")
}

for (const f of [...runtimeJsFiles, ...tsFiles]) {
  const text = readFileSync(f, "utf8")
  for (const lit of scanStringLiterals(text)) {
    if (
      lit.startsWith("node:") ||
      lit.startsWith("@hyperts/threads") ||
      lit.startsWith("#") ||
      lit.startsWith("@exprtlabs/golem")
    ) {
      throw new Error(`Forbidden host/plugin dependency specifier in ${f}: ${lit}`)
    }
  }
}

for (const f of [...jsFiles, join(process.argv[3], "README.md"), join(process.argv[3], "API.md")]) {
  const text = readFileSync(f, "utf8")
  if (hostJargon.test(text) || hostTerms.test(text)) {
    throw new Error(`Host-specific coupling leaked into ${f}`)
  }
}

for (const f of [...jsFiles.filter((p) => p.includes("/golem/")), join(process.argv[3], "README.md"), join(process.argv[3], "API.md")]) {
  const text = readFileSync(f, "utf8")
  if (text.includes("@exprtlabs/golem-di")) {
    throw new Error(`Stale @exprtlabs/golem-di reference leaked into ${f}`)
  }
}

console.log(`Checked ${dtsFiles.length} .d.ts (${runtimeDtsFiles.length} runtime), ${jsFiles.length} .js (${runtimeJsFiles.length} runtime), and ${tsFiles.length} src/*.ts files: 0 relative .ts, 0 runtime node:/@hyperts/threads/#/@exprtlabs/golem imports`)
' "$PKG_DIR/dist" "$PKG_DIR/src" "$PKG_DIR"

# (b) Verify required package docs, license, and built-in Golem plugin files are packed and private files are absent
test -f "$PKG_DIR/LICENSE"
test -f "$PKG_DIR/README.md"
test -f "$PKG_DIR/API.md"
test -f "$PKG_DIR/src/index.ts"
test -f "$PKG_DIR/golem-schema.json"
test -f "$PKG_DIR/dist/golem/plan.js"
test -f "$PKG_DIR/dist/golem/plan.d.ts"
test -f "$PKG_DIR/dist/golem/rewrite-participant.js"
test -f "$PKG_DIR/dist/golem/rewrite-participant.d.ts"
test ! -e "$PKG_DIR/src/realms.ts"
test ! -e "$PKG_DIR/src/lazy-port.ts"

# (c) Verify pure Node ESM runtime import & end-to-end container lifecycle with zero extra dependencies installed
cat > "$CONSUMER_DIR/package.json" <<'EOF'
{
  "name": "hyper-di-pack-consumer",
  "private": true,
  "type": "module"
}
EOF

# Verify Golem plugin manifest and subpath resolution from consumer package.json (without @exprtlabs/golem installed)
node -e '
import assert from "node:assert/strict"
import { readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"

const consumerPkgJson = join(process.argv[1], "package.json")
const pkgDir = realpathSync(process.argv[2])
const req = createRequire(consumerPkgJson)

const resolvedPlan = req.resolve("@hyperts/di/golem/plan")
const resolvedExt = req.resolve("@hyperts/di/golem/extension")
assert.equal(resolvedPlan, join(pkgDir, "dist/golem/plan.js"))
assert.equal(resolvedExt, join(pkgDir, "dist/golem/rewrite-participant.js"))

const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"))
assert.deepEqual(manifest.golem, {
  apiVersion: 2,
  block: "di",
  plan: "./golem/plan",
  extensions: {
    hyperts: "./golem/extension",
  },
  schema: "./golem-schema.json",
})
console.log("Golem plugin manifest and subpath export resolution check passed")
' "$CONSUMER_DIR" "$PKG_DIR"

# Verify packed Golem plugin ESM import() and .d.ts type-check in a separate plugin-consumer dir with @exprtlabs/golem linked
if [ -d "$ROOT_DIR/node_modules/@exprtlabs/golem" ] && [ -x "$ROOT_DIR/node_modules/.bin/tsc" ]; then
  PLUGIN_CONSUMER_DIR="$TMP_DIR/plugin-consumer"
  mkdir -p "$PLUGIN_CONSUMER_DIR/node_modules/@hyperts" "$PLUGIN_CONSUMER_DIR/node_modules/@exprtlabs"
  cp -R "$PKG_DIR" "$PLUGIN_CONSUMER_DIR/node_modules/@hyperts/di"
  ln -s "$ROOT_DIR/node_modules/@exprtlabs/golem" "$PLUGIN_CONSUMER_DIR/node_modules/@exprtlabs/golem"
  if [ -d "$ROOT_DIR/node_modules/@types" ]; then
    ln -s "$ROOT_DIR/node_modules/@types" "$PLUGIN_CONSUMER_DIR/node_modules/@types"
  fi
  cat > "$PLUGIN_CONSUMER_DIR/package.json" <<'EOF'
{
  "name": "hyper-di-plugin-consumer",
  "private": true,
  "type": "module"
}
EOF
  cat > "$PLUGIN_CONSUMER_DIR/check-plugin.ts" <<'EOF'
import { plan } from "@hyperts/di/golem/plan"
import { extension } from "@hyperts/di/golem/extension"
import type { GolemExtension, GolemPlanEntry } from "@exprtlabs/golem/generator-api"

export const checkedPlan: GolemPlanEntry = plan
export const checkedExtension: GolemExtension = extension
EOF
  cat > "$PLUGIN_CONSUMER_DIR/tsconfig.json" <<'EOF'
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["check-plugin.ts"]
}
EOF
  "$ROOT_DIR/node_modules/.bin/tsc" -p "$PLUGIN_CONSUMER_DIR/tsconfig.json"
  (
    cd "$PLUGIN_CONSUMER_DIR"
    node -e '
import assert from "node:assert/strict"
import { plan } from "@hyperts/di/golem/plan"
import { extension } from "@hyperts/di/golem/extension"

assert.equal(typeof plan.declare, "function")
assert.equal(typeof extension.rewrite, "function")
console.log("Packed Golem plugin ESM import() and .d.ts type-check passed")
'
  )
fi

(
  cd "$CONSUMER_DIR"
  node -e '
import {
  Injectable,
  Module,
  OnModuleDestroy,
  OnModuleInit,
  Scope,
  checkModuleGraph,
  checkStart,
  describeClass,
  start,
} from "@hyperts/di"
import { bindId, diArg, isGlobalModule, moduleMetadataOf, takeTables, typeIdFor } from "@hyperts/di/internal"

if (
  typeof bindId !== "function" ||
  typeof diArg !== "function" ||
  typeof typeIdFor !== "function" ||
  typeof takeTables !== "function" ||
  typeof moduleMetadataOf !== "function" ||
  typeof isGlobalModule !== "function"
) {
  throw new Error("Missing @hyperts/di/internal helpers")
}

let inited = false
let destroyed = false

class Greeter {
  hello(name) { return `Hello, ${name}!` }
}
Injectable()(Greeter)

class AppService {
  constructor(greeter) { this.greeter = greeter }
  onModuleInit() { inited = true }
  onModuleDestroy() { destroyed = true }
  run() { return this.greeter.hello("hyper-di") }
}
describeClass(AppService, {
  params: [Greeter],
  provides: [OnModuleInit, OnModuleDestroy],
  hooks: ["onModuleInit", "onModuleDestroy"],
})

class TransientItem {
  constructor() { this.id = Math.random() }
}
Injectable({ scope: Scope.TRANSIENT })(TransientItem)

class AppModule {}
Module({ providers: [Greeter, AppService, TransientItem] })(AppModule)

checkModuleGraph(AppModule)
await checkStart(AppModule)

const ac = new AbortController()
const container = await start(AppModule, { signal: ac.signal })
if (!inited) throw new Error("onModuleInit did not run")
if (container.getClass(AppService).run() !== "Hello, hyper-di!") throw new Error("Wrong service output")
const t1 = await container.resolveClass(TransientItem)
const t2 = await container.resolveClass(TransientItem)
if (t1 === t2) throw new Error("Transient resolved same instance")
await container[Symbol.asyncDispose]()
if (!destroyed) throw new Error("onModuleDestroy did not run")

console.log("ESM runtime lifecycle check passed (0 external deps installed)")
'
)

# (d) Zero-dep browser/worker restricted-global runtime check (no process, Buffer, require, or global)
(
  cd "$CONSUMER_DIR"
  node --experimental-vm-modules -e '
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import vm from "node:vm"

const distDir = resolve("node_modules/@hyperts/di/dist")
const context = vm.createContext({
  // Browser/Worker subset only: intentionally NO process, Buffer, require, __dirname, or global
  AbortController,
})
const cache = new Map()
function loadModule(specifier) {
  const filename = specifier.startsWith("./") ? specifier.slice(2) : specifier
  let mod = cache.get(filename)
  if (mod === undefined) {
    const code = readFileSync(resolve(distDir, filename), "utf8")
    mod = new vm.SourceTextModule(code, { context, identifier: filename })
    cache.set(filename, mod)
  }
  return mod
}
const entry = loadModule("index.js")
await entry.link((specifier) => loadModule(specifier))
await entry.evaluate()

const { Injectable, Module, describeClass, start } = entry.namespace
class Greeter { hello() { return "browser-ok" } }
Injectable()(Greeter)
class App { constructor(g) { this.g = g } }
describeClass(App, { params: [Greeter] })
class Root {}
Module({ providers: [Greeter, App] })(Root)
const c = await start(Root)
if (c.getClass(App).g.hello() !== "browser-ok") throw new Error("Restricted-global check failed")
await c.close()
console.log("Restricted-global (browser/worker) VM runtime check passed")
'
)

# (e) Strict TypeScript consumer check with ZERO @types/node AND ZERO DOM lib (pure ES2023 + ESNext.Disposable, NodeNext + exactOptionalPropertyTypes + noUncheckedIndexedAccess)
cat > "$CONSUMER_DIR/check-universal.ts" <<'EOF'
import {
  Injectable,
  LazyModuleLoader,
  Module,
  OnModuleDestroy,
  checkModuleGraph,
  checkStart,
  describeClass,
  start,
  type AbortSignalLike,
  type Container,
} from '@hyperts/di'
import { bindId, diArg, isGlobalModule, moduleMetadataOf, takeTables, typeIdFor } from '@hyperts/di/internal'

class Greeter {
  hello(name: string): string {
    return `Hello, ${name}!`
  }
}
Injectable()(Greeter)

class AppService implements OnModuleDestroy {
  readonly #greeter: Greeter
  constructor(greeter: Greeter) {
    this.#greeter = greeter
  }
  run(): string {
    return this.#greeter.hello('hyper-di')
  }
  onModuleDestroy(): void {}
}
describeClass(AppService, {
  params: [Greeter],
  provides: [OnModuleDestroy],
  hooks: ['onModuleDestroy'],
})

class AppModule {}
Module({ providers: [Greeter, AppService] })(AppModule)

export async function boot(signal?: AbortSignalLike): Promise<Container> {
  checkModuleGraph(AppModule)
  await checkStart(AppModule, { signal })
  const c = await start(AppModule, { signal })
  void c.getClass(AppService).run()
  void c.getClass(LazyModuleLoader)
  void bindId
  void diArg
  void typeIdFor
  void takeTables
  void moduleMetadataOf
  void isGlobalModule
  return c
}
EOF

cat > "$CONSUMER_DIR/tsconfig.universal.json" <<'EOF'
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023", "ESNext.Disposable"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "erasableSyntaxOnly": true,
    "skipLibCheck": false,
    "noEmit": true,
    "types": []
  },
  "files": ["check-universal.ts"]
}
EOF

(cd "$CONSUMER_DIR" && "$ROOT_DIR/node_modules/.bin/tsc" -p tsconfig.universal.json)

# (f) Strict Web/Browser (Bundler + DOM AbortController) TypeScript consumer check with ZERO @types/node
cat > "$CONSUMER_DIR/check-web.ts" <<'EOF'
import { Injectable, Module, describeClass, start } from '@hyperts/di'

@Injectable()
class Store {
  readonly count = 1
}

class ViewModel {
  readonly store: Store
  constructor(store: Store) {
    this.store = store
  }
}
describeClass(ViewModel, { params: [Store] })

@Module({ providers: [Store, ViewModel] })
class WebAppModule {}

export async function mountWeb(): Promise<number> {
  const ac = new AbortController()
  const c = await start(WebAppModule, { signal: ac.signal })
  const n = c.getClass(ViewModel).store.count
  await c.close()
  return n
}
EOF

cat > "$CONSUMER_DIR/tsconfig.web.json" <<'EOF'
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023", "ESNext.Disposable", "DOM"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "experimentalDecorators": true,
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "erasableSyntaxOnly": true,
    "skipLibCheck": false,
    "noEmit": true,
    "types": []
  },
  "files": ["check-web.ts"]
}
EOF

(cd "$CONSUMER_DIR" && "$ROOT_DIR/node_modules/.bin/tsc" -p tsconfig.web.json)

echo "VERIFY_PACK_OK"
