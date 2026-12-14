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
  while (i < src.length) {
    const ch = src.charCodeAt(i)
    // Skip // comments
    if (ch === 47 && src.charCodeAt(i + 1) === 47) {
      i += 2
      while (i < src.length && src.charCodeAt(i) !== 10) i += 1
      continue
    }
    // Skip /* */ comments
    if (ch === 47 && src.charCodeAt(i + 1) === 42) {
      i += 2
      while (i + 1 < src.length && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i += 1
      i += 2
      continue
    }
    if (ch === 39 || ch === 34) {
      const q = ch
      const start = i + 1
      i += 1
      while (i < src.length) {
        if (src.charCodeAt(i) === 92) { i += 2; continue }
        if (src.charCodeAt(i) === q) break
        i += 1
      }
      out.push(src.slice(start, i))
    }
    i += 1
  }
  return out
}

const distFiles = []
walk(process.argv[1], distFiles)
const dtsFiles = distFiles.filter((f) => f.endsWith(".d.ts"))
const jsFiles = distFiles.filter((f) => f.endsWith(".js"))
if (dtsFiles.length === 0 || jsFiles.length === 0) {
  throw new Error("Missing .js or .d.ts files in unpacked dist/")
}

for (const f of dtsFiles) {
  for (const lit of scanStringLiterals(readFileSync(f, "utf8"))) {
    if ((lit.startsWith("./") || lit.startsWith("../")) && lit.endsWith(".ts") && !lit.endsWith(".d.ts")) {
      throw new Error(`Relative .ts specifier found in ${f}: ${lit}`)
    }
    if (lit.startsWith("node:") || lit.startsWith("@hyperts/threads")) {
      throw new Error(`Forbidden host dependency specifier in ${f}: ${lit}`)
    }
  }
}

for (const f of jsFiles) {
  for (const lit of scanStringLiterals(readFileSync(f, "utf8"))) {
    if (lit.startsWith("node:") || lit.startsWith("@hyperts/threads")) {
      throw new Error(`Forbidden host dependency specifier in ${f}: ${lit}`)
    }
  }
}

console.log(`Checked ${dtsFiles.length} .d.ts and ${jsFiles.length} .js files: 0 relative .ts, 0 node:, 0 @hyperts/threads`)
' "$PKG_DIR/dist"

# (b) Verify required package docs & license are packed
test -f "$PKG_DIR/LICENSE"
test -f "$PKG_DIR/README.md"
test -f "$PKG_DIR/API.md"
test -f "$PKG_DIR/src/index.ts"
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
import { bindId, diArg, takeTables, typeIdFor } from "@hyperts/di/internal"

if (typeof bindId !== "function" || typeof diArg !== "function" || typeof typeIdFor !== "function" || typeof takeTables !== "function") {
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

# (d) Strict TypeScript consumer check with ZERO @types/node AND ZERO DOM lib (pure ES2023 + ESNext.Disposable, NodeNext)
cat > "$CONSUMER_DIR/check-universal.ts" <<'EOF'
import {
  Injectable,
  Module,
  OnModuleDestroy,
  checkModuleGraph,
  checkStart,
  describeClass,
  start,
  type AbortSignalLike,
  type Container,
} from '@hyperts/di'
import { bindId, diArg, takeTables, typeIdFor } from '@hyperts/di/internal'

class Greeter {
  hello(name: string): string {
    return `Hello, ${name}!`
  }
}
Injectable()(Greeter)

class AppService implements OnModuleDestroy {
  constructor(private readonly greeter: Greeter) {}
  run(): string {
    return this.greeter.hello('hyper-di')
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
  await checkStart(AppModule)
  const c = await start(AppModule, { signal })
  void c.getClass(AppService).run()
  void bindId
  void diArg
  void typeIdFor
  void takeTables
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
    "skipLibCheck": false,
    "noEmit": true,
    "types": []
  },
  "files": ["check-universal.ts"]
}
EOF

(cd "$CONSUMER_DIR" && "$ROOT_DIR/node_modules/.bin/tsc" -p tsconfig.universal.json)

# (e) Strict Web/Browser (Bundler + DOM AbortController) TypeScript consumer check with ZERO @types/node
cat > "$CONSUMER_DIR/check-web.ts" <<'EOF'
import { Injectable, Module, describeClass, start } from '@hyperts/di'

@Injectable()
class Store {
  readonly count = 1
}

class ViewModel {
  constructor(readonly store: Store) {}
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
    "skipLibCheck": false,
    "noEmit": true,
    "types": []
  },
  "files": ["check-web.ts"]
}
EOF

(cd "$CONSUMER_DIR" && "$ROOT_DIR/node_modules/.bin/tsc" -p tsconfig.web.json)

echo "VERIFY_PACK_OK"
