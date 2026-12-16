import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  GolemDiagnosticSeverity,
  compareText,
  resolveProfile,
  type GolemDiagnostic,
  type PlanContext,
  type RewriteCore,
} from '@exprtlabs/golem/generator-api';
import { canonicalPath } from '@exprtlabs/golem/internal/plan-support';
import * as ts from '@exprtlabs/golem/internal/ts';
import { createProjectProgram } from '@exprtlabs/golem/internal/type-analysis';
import {
  applyRewrites,
  type FileRewrite,
  type RewriteEdit,
  type RewriteImport,
} from '@exprtlabs/golem/rewrite';
import { plan } from '../golem/plan.ts';
import { extension } from '../golem/rewrite-participant.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const HYPERTS_DI_INDEX_DTS = `export function Injectable(): ClassDecorator;
export function Controller(prefix?: string): ClassDecorator;
export function Module(metadata?: Record<string, unknown>): ClassDecorator;
export function Inject(token: unknown): ParameterDecorator & PropertyDecorator;
export function Optional(): ParameterDecorator;
export function bind<T>(impl: new (...args: never[]) => T): unknown;
export function describeClass(target: Function, meta: Record<string, unknown>): void;
export interface OnModuleInit { onModuleInit(): void | Promise<void>; }
export interface OnApplicationBootstrap { onApplicationBootstrap(): void | Promise<void>; }
export interface OnModuleDestroy { onModuleDestroy(): void | Promise<void>; }
export interface BeforeApplicationShutdown { beforeApplicationShutdown(signal?: string): void | Promise<void>; }
export interface OnApplicationShutdown { onApplicationShutdown(signal?: string): void | Promise<void>; }
`;

const HYPERTS_DI_INTERNAL_DTS = `export function typeIdFor(key: string, baseClass?: Function): symbol;
export function bindId(id: symbol, impl: Function): unknown;
export function diArg(args: readonly unknown[], index: number): unknown;
`;

function writeFile(root: string, relativePath: string, content: string): void {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function symlinkDir(linkPath: string, targetPath: string): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(targetPath, linkPath, 'dir');
}

function portable(root: string, filename: string): string {
  return path.relative(canonicalPath(root), canonicalPath(filename)).split(path.sep).join('/');
}

/** Creates a temporary TS project with `@hyperts/di` and `@runic/core` ambient stubs installed. */
function diProject(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hyper-di-golem-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  symlinkDir(path.join(root, 'node_modules/typescript'), path.join(REPO_ROOT, 'node_modules/typescript'));

  writeFile(root, 'package.json', JSON.stringify({
    name: 'hyper-di-golem-fixture',
    private: true,
    type: 'module',
  }));
  writeFile(root, 'tsconfig.json', JSON.stringify({
    compilerOptions: {
      target: 'ES2023',
      lib: ['ES2023', 'ESNext.Disposable'],
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      experimentalDecorators: true,
      verbatimModuleSyntax: true,
      noEmit: true,
    },
    include: ['src/**/*'],
  }));

  writeFile(root, 'node_modules/@hyperts/di/package.json', JSON.stringify({
    name: '@hyperts/di',
    version: '1.0.0',
    type: 'module',
    exports: {
      '.': { types: './index.d.ts' },
      './internal': { types: './internal.d.ts' },
    },
  }));
  writeFile(root, 'node_modules/@hyperts/di/index.d.ts', HYPERTS_DI_INDEX_DTS);
  writeFile(root, 'node_modules/@hyperts/di/internal.d.ts', HYPERTS_DI_INTERNAL_DTS);

  writeFile(root, 'node_modules/@runic/core/package.json', JSON.stringify({
    name: '@runic/core',
    version: '1.0.0',
    type: 'module',
    exports: {
      '.': { types: './index.d.ts' },
      './di': { types: './di.d.ts' },
    },
  }));
  writeFile(root, 'node_modules/@runic/core/index.d.ts', "export * from '@hyperts/di';\n");
  writeFile(root, 'node_modules/@runic/core/di.d.ts', "export * from '@hyperts/di';\n");

  for (const [relativePath, content] of Object.entries(files)) {
    writeFile(root, `src/${relativePath}`, content);
  }
  return root;
}

interface FileScanResult extends FileRewrite {
  readonly diagnostics: readonly GolemDiagnostic[];
  readonly dependencies: readonly string[];
}

interface ProgramScan {
  readonly files: ReadonlyMap<string, FileScanResult>;
  readonly diagnostics: readonly GolemDiagnostic[];
}

function scanDi(root: string): ProgramScan {
  const participant = extension.rewrite;
  assert.ok(participant !== undefined, 'extension.rewrite must be defined');

  const info = createProjectProgram(root, undefined, undefined, path.join(root, 'tsconfig.json'));
  using program = info.program;
  const checker = program.getTypeChecker();

  const sources = program
    .getSourceFiles()
    .filter(
      (file) =>
        !file.isDeclarationFile
        && !program.isSourceFileDefaultLibrary(file)
        && !program.isSourceFileFromExternalLibrary(file)
        && !file.fileName.replace(/\\/g, '/').includes('/node_modules/'),
    )
    .map((file) => ({ file, relative: portable(root, file.fileName) }))
    .sort((left, right) => compareText(left.relative, right.relative));

  const files = new Map<string, FileScanResult>();
  const allDiagnostics: GolemDiagnostic[] = [];

  for (const { file, relative } of sources) {
    const importedByName = new Map<string, string>();
    const dependencies = new Set<string>();
    const fileDiagnostics: GolemDiagnostic[] = [];

    const locate: RewriteCore['locate'] = (node, code, message, severity) => {
      const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
      return {
        code,
        severity: severity ?? GolemDiagnosticSeverity.Error,
        message,
        file: relative,
        line: line + 1,
        column: character + 1,
      };
    };

    const core: RewriteCore = {
      root,
      importName(node, name, from) {
        const existing = importedByName.get(name);
        if (existing !== undefined && existing !== from) {
          fileDiagnostics.push(
            locate(node, 'RUNM1069', `"${name}" is imported from both ${existing} and ${from}.`),
          );
          return;
        }
        importedByName.set(name, from);
      },
      loadCodecModule() {},
      codecIdOf() {
        return '';
      },
      isGolemModel() {
        return false;
      },
      readAliasChain(name) {
        const sym = checker.getSymbolAtLocation(name);
        for (const decl of sym?.declarations ?? []) {
          const written = decl.getSourceFile();
          if (written !== file && !written.fileName.replace(/\\/g, '/').includes('/node_modules/')) {
            dependencies.add(portable(root, written.fileName));
          }
        }
      },
      readWrittenIn(node) {
        const written = node.getSourceFile();
        if (written !== file && !written.fileName.replace(/\\/g, '/').includes('/node_modules/')) {
          dependencies.add(portable(root, written.fileName));
        }
      },
      locate,
    };

    const result = participant({
      ts,
      checker,
      file,
      root,
      codecKeys: {
        idFor: () => '',
        moduleOf: () => undefined,
      },
      boundary: undefined,
      modelClasses: () => new Map(),
      options: {},
      core,
    });

    const edits: readonly RewriteEdit[] = [...(result.edits ?? [])].sort(
      (left, right) => left.start - right.start || left.end - right.end,
    );
    for (const read of result.reads ?? []) {
      dependencies.add(portable(root, read));
    }
    fileDiagnostics.push(...(result.diagnostics ?? []));
    allDiagnostics.push(...fileDiagnostics);

    const byModule = new Map<string, string[]>();
    for (const [name, from] of importedByName) {
      byModule.set(from, [...(byModule.get(from) ?? []), name]);
    }
    const imports: readonly RewriteImport[] = [...byModule]
      .sort(([left], [right]) => compareText(left, right))
      .map(([from, names]) => ({ from, names: names.sort(compareText) }));

    if (edits.length > 0) {
      files.set(relative, {
        edits,
        imports,
        importsAt: 0,
        diagnostics: fileDiagnostics,
        dependencies: [...dependencies].sort(compareText),
      });
    }
  }

  return { files, diagnostics: allDiagnostics };
}

function scanned(result: ProgramScan, relativeInSrc: string): FileScanResult {
  const entry = result.files.get(`src/${relativeInSrc}`);
  assert.ok(entry !== undefined, `expected src/${relativeInSrc} to be rewritten`);
  return entry;
}

function rewritten(root: string, result: ProgramScan, relativeInSrc: string): string {
  const source = fs.readFileSync(path.join(root, 'src', relativeInSrc), 'utf8');
  return applyRewrites(source, scanned(result, relativeInSrc)).code;
}

test('2-hop and 3-hop superclass inheritance propagates DI target, lifecycle provides, omitted params, and ancestor factory arity', (t) => {
  const root = diProject(t, {
    'repo.ts': 'export class Repo {}\n',
    'base.ts': `import { Injectable, type OnModuleInit, type OnModuleDestroy } from '@hyperts/di';
import { Repo } from './repo.js';

@Injectable()
export abstract class BaseService implements OnModuleInit, OnModuleDestroy {
  constructor(protected readonly repo: Repo) {}
  onModuleInit(): void {}
  onModuleDestroy(): void {}
}
`,
    'child.ts': `import { BaseService } from './base.js';

export class ChildService extends BaseService {}
`,
    'grandchild.ts': `import { ChildService } from './child.js';

export class GrandChildService extends ChildService {
  onModuleInit(): void {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);

  // Abstract base omits factory, keeps params, provides both lifecycle hooks, declares both hooks.
  const baseCode = rewritten(root, result, 'base.ts');
  assert.ok(baseCode.includes('__golem_describeClass(BaseService, { params: [Repo], provides: [__golem_OnModuleInit, __golem_OnModuleDestroy], hooks: ["onModuleInit", "onModuleDestroy"] });'), baseCode);
  assert.ok(!baseCode.includes('factory:'), `abstract BaseService must not emit factory:\n${baseCode}`);

  // 2-hop ChildService omits params (inherits from BaseService), gets provides and factory with arity 1.
  const childCode = rewritten(root, result, 'child.ts');
  assert.ok(childCode.includes('__golem_describeClass(ChildService, { provides: [__golem_OnModuleInit, __golem_OnModuleDestroy], hooks: [], factory: (a) => new ChildService(__golem_diArg(a, 0)) });'), childCode);
  assert.ok(!childCode.includes('params:'), `ChildService without own ctor must omit params:\n${childCode}`);

  // 3-hop GrandChildService omits params, inherits OnModuleInit (so no RUNDI1001), declares hook, gets factory with arity 1.
  const grandCode = rewritten(root, result, 'grandchild.ts');
  assert.ok(grandCode.includes('__golem_describeClass(GrandChildService, { provides: [__golem_OnModuleInit, __golem_OnModuleDestroy], hooks: ["onModuleInit"], factory: (a) => new GrandChildService(__golem_diArg(a, 0)) });'), grandCode);
  assert.ok(!grandCode.includes('params:'), `GrandChildService without own ctor must omit params:\n${grandCode}`);

  // Cross-file base classes are recorded as rewrite dependencies.
  const grandDeps = scanned(result, 'grandchild.ts').dependencies;
  assert.ok(grandDeps.includes('src/child.ts'), `expected src/child.ts in deps: ${grandDeps.join(', ')}`);
  assert.ok(grandDeps.includes('src/base.ts'), `expected src/base.ts in deps: ${grandDeps.join(', ')}`);
});

test('constructor params resolve class tokens, promote import type, handle @Inject, @Optional, interfaces, generics, and primitives', (t) => {
  const root = diProject(t, {
    'repo.ts': 'export class UserRepo {}\nexport interface IUnused {}\n',
    'helper.ts': 'export class Helper {}\n',
    'clock.ts': 'export interface IClock { now(): number; }\n',
    'user.ts': 'export class User {}\n',
    'cache.ts': 'export class Cache<T> { get(): T | undefined { return undefined; } }\n',
    'service.ts': `import { Injectable, Inject, Optional } from '@hyperts/di';
import type { UserRepo, IUnused } from './repo.js';
import { type Helper } from './helper.js';
import type { IClock } from './clock.js';
import type { User } from './user.js';
import type { Cache } from './cache.js';

export const PORT = Symbol('PORT');

@Injectable()
export class OrderService {
  constructor(
    private readonly repo: UserRepo,
    private readonly helper: Helper,
    @Inject(PORT) private readonly port: number,
    @Optional() private readonly clock?: IClock,
    private readonly cache: Cache<User>,
    private readonly tag: string,
    private readonly extra: Map<string, number>,
  ) {}
  touch(_unused?: IUnused): void {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);

  const code = rewritten(root, result, 'service.ts');

  // `import type { UserRepo, IUnused }` promotes UserRepo while keeping `type IUnused`.
  assert.ok(code.includes("import { UserRepo, type IUnused } from './repo.js';"), code);
  // `import { type Helper }` removes `type`.
  assert.ok(code.includes("import { Helper } from './helper.js';"), code);
  // `import type { Cache }` is promoted because Cache is passed as BaseClassExpr to typeIdFor.
  assert.ok(code.includes("import { Cache } from './cache.js';"), code);

  assert.ok(
    code.includes(
      '__golem_describeClass(OrderService, { params: [UserRepo, Helper, undefined, __golem_typeIdFor("src/clock.ts:IClock"), __golem_typeIdFor("src/cache.ts:Cache<src/user.ts:User>", Cache), undefined, undefined], hooks: [], factory: (a) => new OrderService(__golem_diArg(a, 0), __golem_diArg(a, 1), __golem_diArg(a, 2), __golem_diArg(a, 3), __golem_diArg(a, 4), __golem_diArg(a, 5), __golem_diArg(a, 6)) });',
    ),
    code,
  );
});

test('function-local mixin class inserts describeClass inside the function block right after the class', (t) => {
  const root = diProject(t, {
    'verifier.ts': 'export class JwtVerifier {}\n',
    'guard.ts': `import { Injectable } from '@runic/core/di';
import { JwtVerifier } from './verifier.js';

export function createJWTGuard(audience: string) {
  @Injectable()
  class DynGuard {
    readonly audience = audience;
    constructor(private readonly verifier: JwtVerifier) {}
  }
  return DynGuard;
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);

  const code = rewritten(root, result, 'guard.ts');
  const describeStmt = '__golem_describeClass(DynGuard, { params: [JwtVerifier], hooks: [], factory: (a) => new DynGuard(__golem_diArg(a, 0)) });';
  const describeIdx = code.indexOf(describeStmt);
  const returnIdx = code.indexOf('return DynGuard;');
  assert.ok(describeIdx !== -1, `missing describeClass for DynGuard:\n${code}`);
  assert.ok(returnIdx !== -1, `missing return statement:\n${code}`);
  assert.ok(describeIdx < returnIdx, `describeClass must appear before return DynGuard:\n${code}`);
});

test('bind<IClock>(FixedClock) rewrites to __golem_bindId(__golem_typeIdFor(...), FixedClock)', (t) => {
  const root = diProject(t, {
    'clock.ts': 'export interface IClock { now(): number; }\nexport class FixedClock implements IClock { now(): number { return 0; } }\n',
    'providers.ts': `import { bind } from '@hyperts/di';
import { FixedClock, type IClock } from './clock.js';

export const clockProvider = bind<IClock>(FixedClock);
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);

  const code = rewritten(root, result, 'providers.ts');
  assert.ok(code.includes("import { bindId as __golem_bindId, typeIdFor as __golem_typeIdFor } from '@hyperts/di/internal';"), code);
  assert.ok(code.includes('export const clockProvider = __golem_bindId(__golem_typeIdFor("src/clock.ts:IClock"), FixedClock);'), code);
});

test('diagnostics RUNDI1001 through RUNDI1004 report compile-time errors', (t) => {
  const root = diProject(t, {
    'diags.ts': `import { Injectable, Inject, Module, bind } from '@hyperts/di';

const TOKEN = Symbol('TOKEN');

@Injectable()
export class MissingImplements {
  onModuleInit(): void {}
}

@Injectable()
export class PropertyInject {
  @Inject(TOKEN)
  dep!: unknown;
}

@Module({})
export class BadModule {
  constructor(readonly x: string) {}
}

class Impl { a = 1; }
export const badBindLiteral = bind<{ a: number }>(Impl);
export const badBindPrimitive = bind<string>(Impl as unknown as new () => string);
`,
  });

  const result = scanDi(root);
  const codes = result.diagnostics.map((diag) => diag.code);
  assert.deepEqual(codes, ['RUNDI1001', 'RUNDI1002', 'RUNDI1003', 'RUNDI1004', 'RUNDI1004']);
  for (const diag of result.diagnostics) {
    assert.equal(diag.severity, 'error');
    assert.equal(diag.file, 'src/diags.ts');
  }
});

test('plan.declare accepts valid di block configs and rejects unknown keys', () => {
  const baseContext = (block: unknown): PlanContext => ({
    configFile: '/tmp/golem.yaml',
    directory: '/tmp',
    tsconfig: '/tmp/tsconfig.json',
    profile: resolveProfile({ validation: false }),
    block,
  });

  assert.deepEqual(plan.declare(baseContext({})), []);
  assert.deepEqual(plan.declare(baseContext({ extensions: {} })), []);
  assert.deepEqual(plan.declare(baseContext({ extensions: { hyperts: {} } })), []);
  assert.deepEqual(plan.declare(baseContext({ extensions: { hyperts: null } })), []);

  assert.throws(() => plan.declare(baseContext('invalid')), /di must be an object/);
  assert.throws(() => plan.declare(baseContext({ unknownKey: true })), /Unknown di key: unknownKey/);
  assert.throws(() => plan.declare(baseContext({ extensions: { other: {} } })), /Unknown di\.extensions key: other/);
  assert.throws(() => plan.declare(baseContext({ extensions: { hyperts: { strict: true } } })), /Unknown di\.extensions\.hyperts key: strict/);
});

test('constructor overload signatures use the implementation constructor for params and factory arity', (t) => {
  const root = diProject(t, {
    'repo.ts': 'export class Repo {}\nexport class Logger {}\n',
    'overloaded.ts': `import { Injectable } from '@hyperts/di';
import { Repo, Logger } from './repo.js';

@Injectable()
export class OverloadedService {
  constructor(repo: Repo);
  constructor(repo: Repo, logger: Logger);
  constructor(private readonly repo: Repo, private readonly logger?: Logger) {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'overloaded.ts');
  assert.ok(
    code.includes('__golem_describeClass(OverloadedService, { params: [Repo, Logger], hooks: [], factory: (a) => new OverloadedService(__golem_diArg(a, 0), __golem_diArg(a, 1)) });'),
    code,
  );
});

test('implements on a type alias (export type IClock = { now(): number }) emits provides typeIdFor', (t) => {
  const root = diProject(t, {
    'clock.ts': `import { Injectable } from '@hyperts/di';

export type IClock = { now(): number };

@Injectable()
export class FixedClock implements IClock {
  now(): number { return 0; }
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'clock.ts');
  assert.ok(
    code.includes('__golem_describeClass(FixedClock, { provides: [__golem_typeIdFor("src/clock.ts:IClock")], hooks: [], factory: () => new FixedClock() });'),
    code,
  );
});

test('type alias ClockAlias = IClock resolves to the exact same typeIdFor key in bind<ClockAlias> and constructor(c: ClockAlias)', (t) => {
  const root = diProject(t, {
    'clock.ts': `export interface IClock { now(): number; }
export type ClockAlias = IClock;
export class FixedClock implements IClock { now(): number { return 0; } }
`,
    'usage.ts': `import { Injectable, bind } from '@hyperts/di';
import { FixedClock, type ClockAlias } from './clock.js';

export const provider = bind<ClockAlias>(FixedClock);

@Injectable()
export class Consumer {
  constructor(private readonly clock: ClockAlias) {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'usage.ts');
  assert.ok(code.includes('export const provider = __golem_bindId(__golem_typeIdFor("src/clock.ts:IClock"), FixedClock);'), code);
  assert.ok(code.includes('__golem_describeClass(Consumer, { params: [__golem_typeIdFor("src/clock.ts:IClock")], hooks: [], factory: (a) => new Consumer(__golem_diArg(a, 0)) });'), code);
});

test('local OnModuleInit and @nestjs/common OnModuleInit do not trigger describeClass injection', (t) => {
  const root = diProject(t, {
    'local.ts': `interface OnModuleInit { onModuleInit(): void; }

export class LocalOnly implements OnModuleInit {
  onModuleInit(): void {}
}
`,
    'nest.ts': `import type { OnModuleInit } from '@nestjs/common';

export class NestOnly implements OnModuleInit {
  onModuleInit(): void {}
}
`,
  });

  writeFile(root, 'node_modules/@nestjs/common/package.json', JSON.stringify({
    name: '@nestjs/common',
    version: '1.0.0',
    type: 'module',
    exports: { '.': { types: './index.d.ts' } },
  }));
  writeFile(root, 'node_modules/@nestjs/common/index.d.ts', 'export interface OnModuleInit { onModuleInit(): void; }\n');

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.files.get('src/local.ts'), undefined, 'local OnModuleInit must not trigger describeClass');
  assert.equal(result.files.get('src/nest.ts'), undefined, '@nestjs/common OnModuleInit must not trigger describeClass');
});

test('shadowed local function bind<T>(x) is not rewritten to bindId', (t) => {
  const root = diProject(t, {
    'shadow.ts': `interface IClock { now(): number; }
function bind<T>(x: unknown): T | unknown { return x; }
class FixedClock implements IClock { now(): number { return 0; } }

export const local = bind<IClock>(FixedClock);
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.files.get('src/shadow.ts'), undefined, 'local bind must not be rewritten');
});

test('circular interface hierarchy terminates cleanly without infinite recursion', (t) => {
  const root = diProject(t, {
    'cycle.ts': `import { Injectable } from '@hyperts/di';

export interface IA extends IB { a(): void; }
export interface IB extends IA { b(): void; }

@Injectable()
export class CycleImpl implements IA {
  a(): void {}
  b(): void {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'cycle.ts');
  assert.ok(code.includes('__golem_describeClass(CycleImpl,'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/cycle.ts:IA")'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/cycle.ts:IB")'), code);
});

test('anonymous @Injectable() export default class reports RUNDI1001 and RUNDI1005 without crashing', (t) => {
  const root = diProject(t, {
    'anon.ts': `import { Injectable } from '@hyperts/di';

@Injectable()
export default class {
  onModuleInit(): void {}
}
`,
  });

  const result = scanDi(root);
  const codes = result.diagnostics.map((diag) => diag.code);
  assert.deepEqual(codes, ['RUNDI1001', 'RUNDI1005']);
  assert.equal(result.files.get('src/anon.ts'), undefined, 'anonymous class must not emit broken describeClass');
});

test('inherited constructor arity from .d.ts base class emits matching factory arity', (t) => {
  const root = diProject(t, {
    'ambient-base.d.ts': `export declare class AmbientBase {
  constructor(a: string, b: number);
}
`,
    'sub.ts': `import { Injectable } from '@hyperts/di';
import { AmbientBase } from './ambient-base.js';

@Injectable()
export class SubFromAmbient extends AmbientBase {}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'sub.ts');
  assert.ok(
    code.includes('__golem_describeClass(SubFromAmbient, { hooks: [], factory: (a) => new SubFromAmbient(__golem_diArg(a, 0), __golem_diArg(a, 1)) });'),
    code,
  );
});

test('top-level describeClass emits before bootstrap statements while preserving mutual class ordering', (t) => {
  const root = diProject(t, {
    'bootstrap.ts': `import { Injectable, Module } from '@hyperts/di';

function createContainer(mod: unknown): unknown { return mod; }

@Injectable()
export class ServiceA {
  constructor(readonly b: ServiceB) {}
}

@Injectable()
export class ServiceB {}

@Module({})
export class AppModule {}

export const container = createContainer(AppModule);

export class HelperError extends Error {}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'bootstrap.ts');

  const classBIdx = code.indexOf('export class ServiceB {}');
  const descAIdx = code.indexOf('__golem_describeClass(ServiceA,');
  const descModIdx = code.indexOf('__golem_describeClass(AppModule,');
  const containerIdx = code.indexOf('export const container = createContainer(AppModule);');
  const helperIdx = code.indexOf('export class HelperError extends Error {}');

  assert.ok(classBIdx !== -1 && descAIdx !== -1 && descModIdx !== -1 && containerIdx !== -1 && helperIdx !== -1, code);
  assert.ok(classBIdx < descAIdx, `ServiceA describeClass must follow ServiceB:\n${code}`);
  assert.ok(descModIdx < containerIdx, `AppModule describeClass must precede createContainer(AppModule):\n${code}`);
  assert.ok(containerIdx < helperIdx, `HelperError remains after bootstrap:\n${code}`);
});

test('import type without space, export type barrel, and concrete class alias resolve to runtime class values', (t) => {
  const root = diProject(t, {
    'repo.ts': 'export class UserRepo {}\nexport interface IUnused {}\nexport class BarrelRepo {}\nexport type RepoAlias = UserRepo;\n',
    'barrel.ts': "export type { BarrelRepo } from './repo.js';\n",
    'consumer.ts': `import { Injectable } from '@hyperts/di';
import type{ UserRepo, IUnused } from './repo.js';
import type { BarrelRepo } from './barrel.js';
import type { RepoAlias } from './repo.js';

@Injectable()
export class Consumer {
  constructor(
    readonly direct: UserRepo,
    readonly viaBarrel: BarrelRepo,
    readonly viaAlias: RepoAlias,
  ) {}
  touch(_u?: IUnused): void {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'consumer.ts');

  assert.ok(code.includes("import { UserRepo, type IUnused } from './repo.js';"), code);
  assert.ok(code.includes("import type { BarrelRepo } from './barrel.js';"), `export type barrel must not be promoted:\n${code}`);
  assert.ok(code.includes('params: [UserRepo, __golem_di_1_BarrelRepo, __golem_di_2_UserRepo]'), code);
});

test('generic interface alias type UserRepo = IRepo<User> matches across bind, implements, and constructor', (t) => {
  const root = diProject(t, {
    'repo.ts': `export class User {}
export interface IRepo<T> { find(): T; }
export type UserRepo = IRepo<User>;
`,
    'impl.ts': `import { Injectable, bind } from '@hyperts/di';
import { User, type IRepo, type UserRepo } from './repo.js';

@Injectable()
export class PgUserRepo implements UserRepo {
  find(): User { return new User(); }
}

export const p1 = bind<UserRepo>(PgUserRepo);
export const p2 = bind<IRepo<User>>(PgUserRepo);

@Injectable()
export class UserService {
  constructor(readonly repo: UserRepo) {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'impl.ts');
  const key = 'src/repo.ts:IRepo<src/repo.ts:User>';
  assert.ok(code.includes(`provides: [__golem_typeIdFor("${key}")]`), code);
  assert.ok(code.includes(`export const p1 = __golem_bindId(__golem_typeIdFor("${key}"), PgUserRepo);`), code);
  assert.ok(code.includes(`export const p2 = __golem_bindId(__golem_typeIdFor("${key}"), PgUserRepo);`), code);
  assert.ok(code.includes(`params: [__golem_typeIdFor("${key}")]`), code);
});

test('bind<AbstractLogger>(ConsoleLogger) emits { provide: AbstractLogger, useClass: ConsoleLogger }', (t) => {
  const root = diProject(t, {
    'logger.ts': `export abstract class AbstractLogger { abstract log(msg: string): void; }
export class ConsoleLogger extends AbstractLogger { log(_msg: string): void {} }
`,
    'providers.ts': `import { bind } from '@hyperts/di';
import type { AbstractLogger } from './logger.js';
import { ConsoleLogger } from './logger.js';

export const loggerProvider = bind<AbstractLogger>(ConsoleLogger);
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'providers.ts');
  assert.ok(code.includes("import { AbstractLogger } from './logger.js';"), code);
  assert.ok(code.includes('export const loggerProvider = ({ provide: AbstractLogger, useClass: ConsoleLogger });'), code);
});

test('cross-package TypeId uses package-qualified normalized key and does not leak uninstantiated generic base interfaces', (t) => {
  const root = diProject(t, {
    'user.ts': 'export class User {}\n',
    'hierarchy.ts': `import { Injectable } from '@hyperts/di';
import type { IExternalClock } from '@acme/contracts';
import { User } from './user.js';

export interface IBase<T> { get(): T; }
export interface IDerived extends IBase<User> { tag(): string; }
export class BaseRepo<T> { get(): T | undefined { return undefined; } }

@Injectable()
export class ServiceImpl extends BaseRepo<User> implements IDerived, IExternalClock {
  tag(): string { return 'ok'; }
  now(): number { return 0; }
}
`,
  });

  writeFile(root, 'node_modules/@acme/contracts/package.json', JSON.stringify({
    name: '@acme/contracts',
    version: '1.0.0',
    type: 'module',
    exports: { '.': { types: './dist/clock.d.ts' } },
  }));
  writeFile(root, 'node_modules/@acme/contracts/dist/clock.d.ts', 'export interface IExternalClock { now(): number; }\n');

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'hierarchy.ts');
  assert.ok(code.includes('__golem_typeIdFor("@acme/contracts/clock:IExternalClock")'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/hierarchy.ts:BaseRepo<src/user.ts:User>")'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/hierarchy.ts:IDerived")'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/hierarchy.ts:IBase<src/user.ts:User>")'), code);
  assert.ok(!code.includes('__golem_typeIdFor("src/hierarchy.ts:IBase")'), `uninstantiated IBase must not leak:\n${code}`);
});

test('malformed bind calls/instantiations (RUNDI1004), inherited @Module ctor (RUNDI1003), and accessor/method @Inject (RUNDI1002) report errors', (t) => {
  const root = diProject(t, {
    'edge-diags.ts': `import { Injectable, Inject, Module, bind } from '@hyperts/di';

const TOKEN = Symbol('TOKEN');
interface IClock { now(): number; }
class FixedClock implements IClock { now(): number { return 0; } }

class BaseWithCtor {
  constructor(readonly dep: string) {}
}

@Module({})
export class InheritedBadModule extends BaseWithCtor {}

@Injectable()
export class BadMembers {
  @Inject(TOKEN)
  get value(): unknown { return undefined; }

  @Inject(TOKEN)
  set value(_v: unknown) {}

  @Inject(TOKEN)
  init(): void {}
}

const args: [typeof FixedClock] = [FixedClock];
export const spreadBind = bind<IClock>(...args);
export const optBind = bind?.<IClock>(FixedClock);
export const refBind = bind<IClock>;
`,
  });

  const result = scanDi(root);
  const codes = result.diagnostics.map((diag) => diag.code);
  assert.deepEqual(codes, ['RUNDI1003', 'RUNDI1002', 'RUNDI1002', 'RUNDI1002', 'RUNDI1004', 'RUNDI1004', 'RUNDI1004']);
});

test('parameterized and partially-specialized generic interface aliases produce canonical non-colliding TypeId keys across implements, bind, and constructor', (t) => {
  const root = diProject(t, {
    'repos.ts': `export class Tenant { readonly id = 't'; }
export class Admin { readonly id = 'a'; }
export class User { readonly id = 'u'; }
export interface IRepo<T> { get(): T; }
export type RepoAlias<T> = IRepo<T>;
export interface IScopedRepo<Scope, Entity> { scope(): Scope; entity(): Entity; }
export type TenantRepo<T> = IScopedRepo<Tenant, T>;
export type AdminRepo<T> = IScopedRepo<Admin, T>;
`,
    'use-repos.ts': `import { Injectable, bind } from '@hyperts/di';
import { Admin, Tenant, User, type AdminRepo, type RepoAlias, type TenantRepo } from './repos.js';

@Injectable()
export class PgUserRepo implements RepoAlias<User> {
  get(): User { return new User(); }
}

@Injectable()
export class PgTenantUserRepo implements TenantRepo<User> {
  scope(): Tenant { return new Tenant(); }
  entity(): User { return new User(); }
}

@Injectable()
export class PgAdminUserRepo implements AdminRepo<User> {
  scope(): Admin { return new Admin(); }
  entity(): User { return new User(); }
}

export const bAlias = bind<RepoAlias<User>>(PgUserRepo);
export const bTenant = bind<TenantRepo<User>>(PgTenantUserRepo);
export const bAdmin = bind<AdminRepo<User>>(PgAdminUserRepo);

@Injectable()
export class Consumer {
  constructor(
    readonly r: RepoAlias<User>,
    readonly t: TenantRepo<User>,
    readonly a: AdminRepo<User>,
  ) {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'use-repos.ts');
  assert.ok(code.includes('__golem_describeClass(PgUserRepo, { provides: [__golem_typeIdFor("src/repos.ts:IRepo<src/repos.ts:User>")'), code);
  assert.ok(code.includes('export const bAlias = __golem_bindId(__golem_typeIdFor("src/repos.ts:IRepo<src/repos.ts:User>"), PgUserRepo);'), code);
  assert.ok(code.includes('export const bTenant = __golem_bindId(__golem_typeIdFor("src/repos.ts:IScopedRepo<src/repos.ts:Tenant,src/repos.ts:User>"), PgTenantUserRepo);'), code);
  assert.ok(code.includes('export const bAdmin = __golem_bindId(__golem_typeIdFor("src/repos.ts:IScopedRepo<src/repos.ts:Admin,src/repos.ts:User>"), PgAdminUserRepo);'), code);
  assert.ok(
    code.includes('__golem_describeClass(Consumer, { params: [__golem_typeIdFor("src/repos.ts:IRepo<src/repos.ts:User>"), __golem_typeIdFor("src/repos.ts:IScopedRepo<src/repos.ts:Tenant,src/repos.ts:User>"), __golem_typeIdFor("src/repos.ts:IScopedRepo<src/repos.ts:Admin,src/repos.ts:User>")]'),
    code,
  );
});

test('top-level forward class reference across const and function statements emits describeClass after the referenced class (no TDZ)', (t) => {
  const root = diProject(t, {
    'forward-tdz.ts': `import { Injectable } from '@hyperts/di';

@Injectable()
export class ServiceA {
  constructor(readonly b: ServiceB) {}
}

export const TOKEN = Symbol('TOKEN');
export function helper(): number { return 1; }

@Injectable()
export class ServiceB {}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'forward-tdz.ts');
  const classBPos = code.indexOf('export class ServiceB {}');
  const descAPos = code.indexOf('__golem_describeClass(ServiceA,');
  assert.ok(classBPos >= 0 && descAPos > classBPos, `describeClass(ServiceA) must be emitted after class ServiceB:\n${code}`);
});

test('same-named interfaces in distinct namespaces emit distinct qualified TypeId keys', (t) => {
  const root = diProject(t, {
    'namespaces.ts': `import { Injectable, bind } from '@hyperts/di';

export namespace First {
  export interface IService { run(): string; }
}

export namespace Second {
  export namespace Inner {
    export interface IService { run(): number; }
  }
}

@Injectable()
export class FirstImpl implements First.IService {
  run(): string { return 'first'; }
}

@Injectable()
export class SecondImpl implements Second.Inner.IService {
  run(): number { return 2; }
}

export const bindFirst = bind<First.IService>(FirstImpl);
export const bindSecond = bind<Second.Inner.IService>(SecondImpl);

@Injectable()
export class Consumer {
  constructor(readonly a: First.IService, readonly b: Second.Inner.IService) {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'namespaces.ts');
  assert.ok(code.includes('__golem_typeIdFor("src/namespaces.ts:First.IService")'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/namespaces.ts:Second.Inner.IService")'), code);
  assert.ok(!code.includes('__golem_typeIdFor("src/namespaces.ts:IService")'), code);
});

test('forward-referenced sibling classes inside function blocks and namespaces emit describeClass after the referenced class and before return', (t) => {
  const root = diProject(t, {
    'scoped-forward.ts': `import { Injectable } from '@hyperts/di';

export function buildScoped() {
  @Injectable()
  class ScopedA {
    constructor(readonly b: ScopedB) {}
  }

  @Injectable()
  class ScopedB {}

  return ScopedA;
}

export namespace Ns {
  @Injectable()
  export class NsA {
    constructor(readonly b: NsB) {}
  }

  @Injectable()
  export class NsB {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'scoped-forward.ts');
  const scopedBPos = code.indexOf('class ScopedB {}');
  const descScopedAPos = code.indexOf('__golem_describeClass(ScopedA,');
  const returnPos = code.indexOf('return ScopedA;');
  assert.ok(scopedBPos >= 0 && descScopedAPos > scopedBPos && descScopedAPos < returnPos, code);

  const nsBPos = code.indexOf('export class NsB {}');
  const descNsAPos = code.indexOf('__golem_describeClass(NsA,');
  assert.ok(nsBPos >= 0 && descNsAPos > nsBPos, code);
});

test('end-to-end Golem CLI auto-discovers @hyperts/di plugin manifest and rewrites DI classes', async (t) => {
  const distPlan = path.join(REPO_ROOT, 'dist/golem/plan.js');
  const distExt = path.join(REPO_ROOT, 'dist/golem/rewrite-participant.js');
  assert.ok(
    fs.existsSync(distPlan) && fs.existsSync(distExt),
    'dist/golem/ artifacts must be built (run `npm run build`) before running the Golem CLI discovery test',
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hyper-di-golem-e2e-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  symlinkDir(path.join(root, 'node_modules/@hyperts/di'), REPO_ROOT);
  symlinkDir(
    path.join(root, 'node_modules/@exprtlabs/golem'),
    path.join(REPO_ROOT, 'node_modules/@exprtlabs/golem'),
  );
  symlinkDir(
    path.join(root, 'node_modules/typescript'),
    path.join(REPO_ROOT, 'node_modules/typescript'),
  );

  writeFile(root, 'node_modules/test-noop-golem-job/package.json', JSON.stringify({
    name: 'test-noop-golem-job',
    version: '1.0.0',
    type: 'module',
    golem: {
      apiVersion: 2,
      block: 'noop',
      plan: './plan',
      generator: './generator',
    },
    exports: {
      './plan': './plan.js',
      './generator': './generator.js',
    },
  }));
  writeFile(root, 'node_modules/test-noop-golem-job/plan.js', `export const plan = {
  declare() {
    return [{
      facts: {
        id: 'noop',
        outputs: [],
        ownedRoots: [],
        inputFiles: [],
        inputFolders: [],
        readsProgram: false,
        provides: [],
        needs: [],
        hooks: [],
        watch: [],
      },
      options: {},
    }];
  },
};
`);
  writeFile(root, 'node_modules/test-noop-golem-job/generator.js', `export const apiVersion = 1;
export function generate() {
  return { artifacts: [], manifestPaths: [], watchInputs: [] };
}
`);

  writeFile(root, 'package.json', JSON.stringify({
    name: 'hyper-di-golem-e2e',
    private: true,
    type: 'module',
    dependencies: {
      '@hyperts/di': '*',
    },
    devDependencies: {
      '@exprtlabs/golem': '*',
      'test-noop-golem-job': '*',
      typescript: '*',
    },
  }));

  writeFile(root, 'golem.yaml', `version: 1
noop: {}
di:
  extensions:
    hyperts: {}
`);

  writeFile(root, 'tsconfig.json', JSON.stringify({
    compilerOptions: {
      target: 'ES2023',
      lib: ['ES2023', 'ESNext.Disposable'],
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      experimentalDecorators: true,
      outDir: 'dist',
      rootDir: 'src',
    },
    include: ['src/**/*'],
  }));

  writeFile(root, 'src/app.ts', `import { Injectable, Module, start } from '@hyperts/di';

@Injectable()
export class Greeter {
  hello(name: string): string {
    return \`Hello, \${name}!\`;
  }
}

@Injectable()
export class AppService {
  readonly #greeter: Greeter;

  constructor(greeter: Greeter) {
    this.#greeter = greeter;
  }

  run(): string {
    return this.#greeter.hello('golem');
  }
}

@Module({ providers: [Greeter, AppService] })
export class AppModule {}

export async function boot(): Promise<string> {
  const container = await start(AppModule);
  try {
    return container.getClass(AppService).run();
  } finally {
    await container.close();
  }
}
`);

  const golemBin = path.join(root, 'node_modules/@exprtlabs/golem/dist/bin/golem.js');
  execFileSync(process.execPath, [golemBin, 'build'], {
    cwd: root,
    encoding: 'utf8',
    stdio: 'pipe',
  });

  const builtAppPath = path.join(root, 'dist/app.js');
  assert.ok(fs.existsSync(builtAppPath), 'golem build must emit dist/app.js');
  const builtCode = fs.readFileSync(builtAppPath, 'utf8');
  assert.ok(builtCode.includes('__golem_describeClass(Greeter,'), builtCode);
  assert.ok(builtCode.includes('__golem_describeClass(AppService, { params: [Greeter],'), builtCode);
  assert.ok(builtCode.includes('__golem_describeClass(AppModule,'), builtCode);

  const mod: unknown = await import(pathToFileURL(builtAppPath).href);
  assert.ok(mod !== null && typeof mod === 'object' && 'boot' in mod && typeof mod.boot === 'function');
  const output: unknown = await mod.boot();
  assert.equal(output, 'Hello, golem!');
});

test('generic base classes and multi-hop inherited implements substitute concrete TypeId keys and skip unbound TypeParameters', (t) => {
  const root = diProject(t, {
    'models.ts': `export interface User { readonly id: string; }
export interface Order { readonly id: string; }
`,
    'repos.ts': `import { Injectable, bind } from '@hyperts/di';
import type { Order, User } from './models.js';

export interface IReadRepo<U> { findOne(): U; }
export interface IRepo<T> extends IReadRepo<T> { find(): T; }

@Injectable()
export abstract class BaseRepo<T> implements IRepo<T> {
  abstract findOne(): T;
  abstract find(): T;
}

export abstract class AuditedRepo<T> extends BaseRepo<T> {}

@Injectable()
export class PgUserRepo extends AuditedRepo<User> {
  findOne(): User { return { id: 'u1' }; }
  find(): User { return { id: 'u1' }; }
}

@Injectable()
export class PgOrderRepo extends BaseRepo<Order> {
  findOne(): Order { return { id: 'o1' }; }
  find(): Order { return { id: 'o1' }; }
}

export const userBinding = bind<IRepo<User>>(PgUserRepo);
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'repos.ts');

  // Abstract generic base must NOT emit unbound IRepo<T> / IReadRepo<T>
  const baseLine = code.split('\n').find((line) => line.startsWith('__golem_describeClass(BaseRepo,')) ?? '';
  assert.ok(baseLine.length > 0 && !baseLine.includes('<T>'), baseLine);

  // Multi-hop concrete PgUserRepo must emit substituted concrete keys for BaseRepo<User>, AuditedRepo<User>, IRepo<User>, IReadRepo<User>
  const userLine = code.split('\n').find((line) => line.startsWith('__golem_describeClass(PgUserRepo,')) ?? '';
  assert.ok(userLine.includes('src/repos.ts:AuditedRepo<src/models.ts:User>'), userLine);
  assert.ok(userLine.includes('src/repos.ts:BaseRepo<src/models.ts:User>'), userLine);
  assert.ok(userLine.includes('src/repos.ts:IRepo<src/models.ts:User>'), userLine);
  assert.ok(userLine.includes('src/repos.ts:IReadRepo<src/models.ts:User>'), userLine);
  assert.ok(!userLine.includes('<T>'), userLine);

  // Sibling PgOrderRepo must emit Order keys, never colliding with User or <T>
  const orderLine = code.split('\n').find((line) => line.startsWith('__golem_describeClass(PgOrderRepo,')) ?? '';
  assert.ok(orderLine.includes('src/repos.ts:BaseRepo<src/models.ts:Order>'), orderLine);
  assert.ok(orderLine.includes('src/repos.ts:IRepo<src/models.ts:Order>'), orderLine);
  assert.ok(!orderLine.includes('<T>'), orderLine);
});

test('external package subpath exports, unexported export-type .d.ts classes, and workspace source packages resolve cleanly', (t) => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'hyper-di-ext-pkg-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));

  // External workspace package outside root with source .ts file (not a .d.ts and not under node_modules)
  writeFile(outer, 'packages/shared/package.json', JSON.stringify({
    name: '@acme/shared',
    version: '1.0.0',
    type: 'module',
    exports: {
      './logger': {
        source: './src/logger.ts',
        types: './src/logger.ts',
        default: './dist/logger.js',
      },
    },
  }));
  writeFile(outer, 'packages/shared/src/logger.ts', 'export class SharedLogger {}\n');

  const root = diProject(t, {
    'aliases.ts': `import type { JwtVerifier } from '@acme/sdk/auth';
import type { SharedLogger } from '@acme/shared/logger';
export type VerifierAlias = JwtVerifier;
export type LoggerAlias = SharedLogger;
`,
    'consumer.ts': `import { Injectable } from '@hyperts/di';
import type { SecretConn } from '@acme/sealed';
import type { LoggerAlias, VerifierAlias } from './aliases.js';

@Injectable()
export class Consumer {
  constructor(
    readonly verifier: VerifierAlias,
    readonly secret: SecretConn,
    readonly logger: LoggerAlias,
  ) {}
}
`,
  });

  // Package exporting JwtVerifier strictly under ./auth subpath
  writeFile(root, 'node_modules/@acme/sdk/package.json', JSON.stringify({
    name: '@acme/sdk',
    version: '1.0.0',
    type: 'module',
    exports: {
      './auth': { types: './dist/auth.d.ts', default: './dist/auth.js' },
    },
  }));
  writeFile(root, 'node_modules/@acme/sdk/dist/auth.d.ts', 'export declare class JwtVerifier {}\n');

  // Package with unexported internal dist/secret.d.ts exposed only via `export type`
  writeFile(root, 'node_modules/@acme/sealed/package.json', JSON.stringify({
    name: '@acme/sealed',
    version: '1.0.0',
    type: 'module',
    exports: {
      '.': { types: './dist/index.d.ts', default: './dist/index.js' },
    },
  }));
  writeFile(root, 'node_modules/@acme/sealed/dist/secret.d.ts', 'export declare class SecretConn {}\n');
  writeFile(root, 'node_modules/@acme/sealed/dist/index.d.ts', "export type { SecretConn } from './secret.js';\n");

  symlinkDir(path.join(root, 'node_modules/@acme/shared'), path.join(outer, 'packages/shared'));

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'consumer.ts');

  // 1) Subpath export resolves to '@acme/sdk/auth', NEVER bare '@acme/sdk'
  assert.ok(code.includes('from "@acme/sdk/auth"'), code);
  assert.ok(!code.includes('from "@acme/sdk"') && !code.includes("from '@acme/sdk'"), code);

  // 2) Unexported dist/secret.d.ts behind `export type` falls back to typeIdFor, NEVER emits broken import from '@acme/sealed'
  assert.ok(code.includes('__golem_typeIdFor("@acme/sealed/secret:SecretConn")'), code);
  assert.ok(!code.includes('__golem_SecretConn'), code);

  // 3) Symlinked workspace source package outside root resolves to '@acme/shared/logger', NEVER escaping '../../../'
  assert.ok(code.includes('from "@acme/shared/logger"'), code);
  assert.ok(!code.includes('../../../'), code);
});

test('RUNDI1001 catches computed string lifecycle methods, callable hook properties, and undecorated base hooks', (t) => {
  const root = diProject(t, {
    'src/hooks.ts': `import { Injectable, type OnModuleInit } from '@hyperts/di';

@Injectable()
export class ComputedBad {
  ['onModuleInit'](): void {}
}

@Injectable()
export class ArrowPropBad {
  onModuleInit = (): void => {};
}

export class PlainBase {
  onModuleInit(): void {}
}

@Injectable()
export class SubOfPlainBad extends PlainBase {}

@Injectable()
export class ComputedGood implements OnModuleInit {
  ['onModuleInit'](): void {}
}
`,
  });

  const result = scanDi(root);
  const codes = result.diagnostics.map((d) => `${d.code}:${d.message}`);
  assert.equal(result.diagnostics.length, 3, codes.join('\n'));
  assert.ok(codes.some((c) => c.includes('RUNDI1001') && c.includes('"ComputedBad"')), codes.join('\n'));
  assert.ok(codes.some((c) => c.includes('RUNDI1001') && c.includes('"ArrowPropBad"')), codes.join('\n'));
  assert.ok(codes.some((c) => c.includes('RUNDI1001') && c.includes('"SubOfPlainBad"')), codes.join('\n'));

  const code = rewritten(root, result, 'src/hooks.ts');
  const goodLine = code.split('\n').find((line) => line.startsWith('__golem_describeClass(ComputedGood,')) ?? '';
  assert.ok(goodLine.includes('hooks: ["onModuleInit"]'), goodLine);
});

test('forward-referenced class inside sibling namespace initializes namespace before describeClass', (t) => {
  const root = diProject(t, {
    'src/ns-forward.ts': `import { Injectable } from '@hyperts/di';

@Injectable()
export class Consumer {
  constructor(readonly svc: LaterNs.InnerService) {}
}

export namespace LaterNs {
  @Injectable()
  export class InnerService {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'src/ns-forward.ts');
  const nsEnd = code.indexOf('export namespace LaterNs');
  const descConsumer = code.indexOf('__golem_describeClass(Consumer, { params: [LaterNs.InnerService]');
  assert.ok(nsEnd >= 0 && descConsumer > nsEnd, code);
});

test('export { type as MyRepo } runtime class re-export is not misclassified as type-only, and bind rejects lib.*.d.ts and unbound TypeParameters', (t) => {
  const root = diProject(t, {
    'src/type-named.ts': `export class type {}
`,
    'src/barrel.ts': `export { type as MyRepo } from './type-named.js';
`,
    'src/use.ts': `import { Injectable, bind } from '@hyperts/di';
import { MyRepo } from './barrel.js';

export interface IRepo<T> { get(): T; }

@Injectable()
export class Consumer {
  constructor(readonly repo: MyRepo) {}
}

@Injectable()
export class MyDisposable implements Disposable {
  [Symbol.dispose](): void {}
}

export const badLibBind = bind<Disposable>(MyDisposable);
export function badGenericBind<T>(C: new () => IRepo<T>): unknown {
  return bind<IRepo<T>>(C);
}
`,
  });

  const result = scanDi(root);
  const rundi1004 = result.diagnostics.filter((d) => d.code === 'RUNDI1004');
  assert.equal(rundi1004.length, 2, result.diagnostics.map((d) => `${d.code}:${d.message}`).join('\n'));

  const code = rewritten(root, result, 'src/use.ts');
  // `MyRepo` must stay direct class-value reference without bypassing barrel
  assert.ok(code.includes('__golem_describeClass(Consumer, { params: [MyRepo],'), code);
});

test('manual describeClass calls are skipped and re-scanning rewritten output is idempotent', (t) => {
  const root = diProject(t, {
    'src/manual.ts': `import { Injectable, describeClass } from '@hyperts/di';

@Injectable()
export class ManualSvc {}
describeClass(ManualSvc, { params: [] });

@Injectable()
export class AutoSvc {}
`,
  });

  const first = scanDi(root);
  assert.deepEqual(first.diagnostics, []);
  const firstCode = rewritten(root, first, 'src/manual.ts');
  assert.ok(!firstCode.includes('__golem_describeClass(ManualSvc,'), firstCode);
  assert.ok(firstCode.includes('__golem_describeClass(AutoSvc,'), firstCode);

  // Re-scanning the already-rewritten file must emit zero duplicate describeClass calls
  writeFile(root, 'src/manual.ts', firstCode);
  const second = scanDi(root);
  assert.deepEqual(second.diagnostics, []);
  const secondCode = rewritten(root, second, 'src/manual.ts');
  assert.equal((secondCode.match(/__golem_describeClass\(AutoSvc,/g) ?? []).length, 1, secondCode);
});

test('implements RealService emits class-value token in provides and defers forward-referenced class declarations', (t) => {
  const root = diProject(t, {
    'impl-class.ts': `import { Injectable, bind } from '@hyperts/di';

@Injectable()
export class FakeService implements RealService {
  ping(): string { return 'fake'; }
}

@Injectable()
export class RealService {
  ping(): string { return 'real'; }
}

export const fakeBind = bind<RealService>(FakeService);
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'impl-class.ts');
  const realDeclPos = code.indexOf('export class RealService');
  const fakeDescPos = code.indexOf('__golem_describeClass(FakeService, { provides: [RealService],');
  assert.ok(realDeclPos >= 0 && fakeDescPos > realDeclPos, code);
  assert.ok(code.includes('({ provide: RealService, useClass: FakeService })'), code);
});

test('importClassValueFromDecl handles export type declarations, namespaced classes, external re-exported entrypoints, and same-name collisions', (t) => {
  const root = diProject(t, {
    'internal.ts': `class SecretService {}
export type { SecretService };
`,
    'auth.ts': `export namespace AuthNs {
  export class Verifier {}
}
export type SameFileVerifier = AuthNs.Verifier;
`,
    'pg.ts': `export class Client {}
`,
    'redis.ts': `export class Client {}
`,
    'aliases.ts': `import type { Client as PgC } from './pg.js';
import type { Client as RedisC } from './redis.js';
import type { AuthNs } from './auth.js';
import type { ReexportedLoader } from '@acme/pkg';
export type PgClient = PgC;
export type RedisClient = RedisC;
export type AuthVerifier = AuthNs.Verifier;
export type LoaderAlias = ReexportedLoader;
`,
    'consumer.ts': `import { Injectable } from '@hyperts/di';
import type { SecretService } from './internal.js';
import type { AuthVerifier, LoaderAlias, PgClient, RedisClient } from './aliases.js';

export namespace LocalNs {
  export class LocalInner {}
}
type LocalAlias = LocalNs.LocalInner;

@Injectable()
export class Consumer {
  constructor(
    readonly secret: SecretService,
    readonly auth: AuthVerifier,
    readonly local: LocalAlias,
    readonly loader: LoaderAlias,
    readonly pg: PgClient,
    readonly redis: RedisClient,
  ) {}
}
`,
  });

  // External package whose public '.' entry (`dist/index.d.ts`) value-re-exports a class declared in internal `dist/lazy.d.ts`
  writeFile(root, 'node_modules/@acme/pkg/package.json', JSON.stringify({
    name: '@acme/pkg',
    version: '1.0.0',
    type: 'module',
    exports: {
      '.': { types: './dist/index.d.ts', default: './dist/index.js' },
    },
  }));
  writeFile(root, 'node_modules/@acme/pkg/dist/lazy.d.ts', 'export declare class ReexportedLoader {}\n');
  writeFile(root, 'node_modules/@acme/pkg/dist/index.d.ts', "export { ReexportedLoader } from './lazy.js';\n");

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'consumer.ts');

  // 1) `export type { SecretService }` falls back to typeIdFor (never emits broken runtime import)
  assert.ok(code.includes('__golem_typeIdFor("src/internal.ts:SecretService")'), code);
  assert.ok(!code.includes('__golem_SecretService'), code);
  // 2) Cross-file namespaced class imports AuthNs via ValueImportTracker and accesses __golem_di_1_AuthNs.Verifier; same-file uses LocalNs.LocalInner
  assert.ok(code.includes('__golem_di_1_AuthNs.Verifier'), code);
  assert.ok(!code.includes('__golem_Verifier'), code);
  assert.ok(code.includes('LocalNs.LocalInner'), code);
  // 3) External package value-re-exported from internal dist/lazy.d.ts resolves to '@acme/pkg'
  assert.ok(code.includes('from "@acme/pkg"'), code);
  assert.ok(code.includes('__golem_di_2_ReexportedLoader'), code);
  // 4) Two modules exporting `Client` both resolve via distinct __golem_di_* bindings without RUNM1069 collision
  assert.ok(code.includes('__golem_di_3_Client'), code);
  assert.ok(code.includes('__golem_di_4_Client'), code);
});

test('2-hop compound generic extends/implements preserve outer substitutions and containsUnboundTypeParameter catches capturing aliases & structural object/fn args', (t) => {
  const root = diProject(t, {
    'compound.ts': `import { Injectable, bind } from '@hyperts/di';

export class User {}
export class Box<X> { constructor(readonly value: X) {} }
export interface IBase<B> { get(): B; }
export interface IDerived<U> extends IBase<Box<U>> {}
export interface IHandler<P> { handle(p: P): void; }

export abstract class BaseRepo<T> implements IDerived<T> {
  abstract get(): Box<T>;
}

@Injectable()
export class PgUserRepo extends BaseRepo<User> {
  get(): Box<User> { return new Box(new User()); }
}

export abstract class RootRepo<R> implements IBase<R> {
  abstract get(): R;
}
export abstract class WrappedRepo<T> extends RootRepo<Box<T>> {}

@Injectable()
export class WrappedUserRepo extends WrappedRepo<User> {
  get(): Box<User> { return new Box(new User()); }
}

@Injectable()
export abstract class BaseHandler<T> implements IHandler<{ payload: T }> {
  abstract handle(p: { payload: T }): void;
}

export function badBindings<T>(
  C1: new () => IBase<T>,
  C2: new () => IHandler<{ payload: T }>,
  C3: new () => IHandler<(x: T) => void>,
): unknown[] {
  type Tagged<X> = IBase<T>;
  return [
    bind<Tagged<User>>(C1),
    bind<IHandler<{ payload: T }>>(C2),
    bind<IHandler<(x: T) => void>>(C3),
  ];
}
`,
  });

  const result = scanDi(root);
  const rundi1004 = result.diagnostics.filter((d) => d.code === 'RUNDI1004');
  assert.equal(rundi1004.length, 3, result.diagnostics.map((d) => `${d.code}:${d.message}`).join('\n'));

  const code = rewritten(root, result, 'compound.ts');
  const pgLine = code.split('\n').find((line) => line.startsWith('__golem_describeClass(PgUserRepo,')) ?? '';
  assert.ok(pgLine.includes('src/compound.ts:IBase<src/compound.ts:Box<src/compound.ts:User>>'), pgLine);

  const wrappedLine = code.split('\n').find((line) => line.startsWith('__golem_describeClass(WrappedUserRepo,')) ?? '';
  assert.ok(wrappedLine.includes('src/compound.ts:IBase<src/compound.ts:Box<src/compound.ts:User>>'), wrappedLine);

  const handlerLine = code.split('\n').find((line) => line.startsWith('__golem_describeClass(BaseHandler,')) ?? '';
  assert.ok(handlerLine.length > 0 && !handlerLine.includes('IHandler'), handlerLine);
});

test('non-DI classes implementing a class leave import type untouched and re-scanning implemented-class rewrites is idempotent', (t) => {
  const root = diProject(t, {
    'real.ts': `export class RealService { ping(): string { return 'ok'; } }
export type RealAlias = RealService;
`,
    'plain-mock.ts': `import type { RealService } from './real.js';

export class PlainMock implements RealService {
  ping(): string { return 'mock'; }
}
`,
    'di-fake.ts': `import { Injectable, describeClass } from '@hyperts/di';
import type { RealAlias } from './real.js';

@Injectable()
export class AutoFake implements RealAlias {
  ping(): string { return 'auto'; }
}

@Injectable()
export class ManualFake implements RealAlias {
  ping(): string { return 'manual'; }
}
describeClass(ManualFake, { hooks: [], factory: () => new ManualFake() });
`,
  });

  const first = scanDi(root);
  assert.deepEqual(first.diagnostics, []);

  // Plain non-DI class must emit zero edits (no import type promotion, no generated imports).
  assert.equal(first.files.get('src/plain-mock.ts'), undefined);

  // AutoFake emits exactly one ValueImportTracker import; ManualFake is skipped.
  const firstFakeCode = rewritten(root, first, 'di-fake.ts');
  assert.equal((firstFakeCode.match(/__golem_di_1_RealService/g) ?? []).length, 2, firstFakeCode);
  assert.ok(!firstFakeCode.includes('__golem_describeClass(ManualFake,'), firstFakeCode);

  // Re-scanning the already-rewritten file must emit zero edits and zero diagnostics (no duplicate imports or reserved-prefix error).
  writeFile(root, 'src/di-fake.ts', firstFakeCode);
  const second = scanDi(root);
  assert.deepEqual(second.diagnostics, []);
  assert.equal(second.files.get('src/di-fake.ts'), undefined);
});

test('ValueImportTracker inserts after shebang, directive prologue, and file pragmas without colliding with core imports', (t) => {
  const cliSource = `#!/usr/bin/env node
'use strict';
/// <reference types="node" />
// @ts-check
import { Injectable } from '@hyperts/di';
import type { PgClient } from './pg.js';

@Injectable()
export class CliRunner {
  constructor(readonly pg: PgClient) {}
}
`;
  const root = diProject(t, {
    'pg.ts': `export class Client {}
export type PgClient = Client;
`,
    'cli.ts': cliSource,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const fileScan = scanned(result, 'cli.ts');

  // User class import is emitted strictly via ValueImportTracker (never registered on core.importName).
  assert.ok(
    fileScan.imports.every((imp) => imp.from === '@hyperts/di' || imp.from === '@hyperts/di/internal'),
    JSON.stringify(fileScan.imports),
  );

  // ValueImportTracker inserts immediately after shebang + directive prologue + leading file pragmas.
  const expectedOffset = cliSource.indexOf("import { Injectable }");
  const diImportEdit = fileScan.edits.find((edit) => edit.text.includes('__golem_di_1_Client'));
  assert.ok(diImportEdit !== undefined, JSON.stringify(fileScan.edits));
  assert.equal(diImportEdit.start, expectedOffset);
  assert.equal(diImportEdit.end, expectedOffset);
});

test('importClassValueFromDecl handles .d.ts ambient namespaces, rejects ambient/block-local same-file decls, and resolves workspace source re-exports', (t) => {
  const root = diProject(t, {
    'consumer.ts': `import { Injectable } from '@hyperts/di';
import type { DtsAuth } from '@acme/dts-ns';
import type { WsService } from '@acme/ws-src';

declare class AmbientLocal {}
declare namespace AmbientNs {
  export class AmbientMember {}
}
type LocalAmbientAlias = AmbientLocal;
type NsAmbientAlias = AmbientNs.AmbientMember;

function makeBlockLocal() {
  class BlockOnly {}
  return new BlockOnly();
}
type BlockLocalAlias = ReturnType<typeof makeBlockLocal>;

type DtsVerifierAlias = DtsAuth.Verifier;
type WsAlias = WsService;

@Injectable()
export class Consumer {
  constructor(
    readonly dts: DtsVerifierAlias,
    readonly ws: WsAlias,
    readonly ambLocal: LocalAmbientAlias,
    readonly ambNs: NsAmbientAlias,
    readonly blockLocal: BlockLocalAlias,
  ) {}
}
`,
  });

  // 1) tsc-emitted .d.ts ambient namespace (inner class has no `export` keyword)
  writeFile(root, 'node_modules/@acme/dts-ns/package.json', JSON.stringify({
    name: '@acme/dts-ns',
    version: '1.0.0',
    type: 'module',
    exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
  }));
  writeFile(root, 'node_modules/@acme/dts-ns/dist/index.d.ts', 'export declare namespace DtsAuth {\n  class Verifier {}\n}\n');

  // 2) Workspace package exposing `source` condition re-exporting from internal src/internal.ts
  writeFile(root, 'node_modules/@acme/ws-src/package.json', JSON.stringify({
    name: '@acme/ws-src',
    version: '1.0.0',
    type: 'module',
    exports: { '.': { source: './src/index.ts', default: './dist/index.js' } },
  }));
  writeFile(root, 'node_modules/@acme/ws-src/src/internal.ts', 'export class WsService {}\n');
  writeFile(root, 'node_modules/@acme/ws-src/src/index.ts', "export { WsService } from './internal.js';\n");

  // Configure customConditions: ['source'] so TS resolves @acme/ws-src via src/index.ts
  const tsconfigPath = path.join(root, 'tsconfig.json');
  const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8'));
  tsconfig.compilerOptions.customConditions = ['source'];
  fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2));

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'consumer.ts');

  // .d.ts ambient namespace resolves to runtime __golem_di_*_DtsAuth.Verifier
  assert.ok(code.includes('import { DtsAuth as __golem_di_1_DtsAuth } from "@acme/dts-ns";'), code);
  assert.ok(code.includes('__golem_di_1_DtsAuth.Verifier'), code);

  // Workspace `source` re-export resolves to runtime __golem_di_*_WsService from "@acme/ws-src"
  assert.ok(code.includes('import { WsService as __golem_di_2_WsService } from "@acme/ws-src";'), code);

  // Same-file `declare class`, `declare namespace`, and out-of-scope block-local class fall back to typeIdFor
  const descLine = code.split('\n').find((line) => line.startsWith('__golem_describeClass(Consumer,')) ?? '';
  assert.ok(descLine.includes('__golem_typeIdFor("src/consumer.ts:AmbientLocal")'), descLine);
  assert.ok(descLine.includes('__golem_typeIdFor("src/consumer.ts:AmbientNs.AmbientMember")'), descLine);
  assert.ok(descLine.includes('__golem_typeIdFor("src/consumer.ts:BlockOnly")'), descLine);
  assert.ok(!descLine.includes('AmbientNs.AmbientMember,'), descLine);
  assert.ok(!descLine.includes(', BlockOnly'), descLine);
});
