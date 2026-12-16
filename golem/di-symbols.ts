// Closed symbol tables, decorator recognition, and modifier/member helpers for the @hyperts/di Golem plugin.
import fs from 'node:fs';
import path from 'node:path';
import type * as ts from '@exprtlabs/golem/internal/ts';
import type { RewriteCore } from '@exprtlabs/golem/generator-api';
import { REWRITE_IMPORT_PREFIX } from '@exprtlabs/golem/rewrite';
import { decoratorIdentity, decoratorPackageOf, resolveSymbol, resolvedSymbolAt } from '@exprtlabs/golem/internal/type-analysis';

type TypeScript = typeof ts;

/** Shared per-file analysis context passed through all helpers. */
export interface DiScope {
  readonly ts: TypeScript;
  readonly checker: ts.TypeChecker;
  readonly core: RewriteCore;
  readonly root: string;
  readonly file: ts.SourceFile;
}

const DI_PACKAGES: readonly string[] = ['@hyperts/di', '@runic/core'];
export const DI_RUNTIME_MODULE = '@hyperts/di';
export const DI_INTERNAL_MODULE = '@hyperts/di/internal';

type TargetClassDecoratorName = 'Injectable' | 'Controller' | 'Module';

const TARGET_CLASS_DECORATORS: ReadonlySet<string> = new Set<TargetClassDecoratorName>([
  'Injectable',
  'Controller',
  'Module',
]);

export type LifecycleInterfaceName =
  | 'OnModuleInit'
  | 'OnApplicationBootstrap'
  | 'OnModuleDestroy'
  | 'BeforeApplicationShutdown'
  | 'OnApplicationShutdown';

export type LifecycleMethodName =
  | 'onModuleInit'
  | 'onApplicationBootstrap'
  | 'onModuleDestroy'
  | 'beforeApplicationShutdown'
  | 'onApplicationShutdown';

interface LifecycleHookEntry {
  readonly interfaceName: LifecycleInterfaceName;
  readonly methodName: LifecycleMethodName;
}

const LIFECYCLE_HOOKS: readonly LifecycleHookEntry[] = [
  { interfaceName: 'OnModuleInit', methodName: 'onModuleInit' },
  { interfaceName: 'OnApplicationBootstrap', methodName: 'onApplicationBootstrap' },
  { interfaceName: 'OnModuleDestroy', methodName: 'onModuleDestroy' },
  { interfaceName: 'BeforeApplicationShutdown', methodName: 'beforeApplicationShutdown' },
  { interfaceName: 'OnApplicationShutdown', methodName: 'onApplicationShutdown' },
];

const LIFECYCLE_BY_INTERFACE: ReadonlyMap<string, LifecycleHookEntry> = new Map(
  LIFECYCLE_HOOKS.map((entry) => [entry.interfaceName, entry]),
);

const LIFECYCLE_BY_METHOD: ReadonlyMap<string, LifecycleHookEntry> = new Map(
  LIFECYCLE_HOOKS.map((entry) => [entry.methodName, entry]),
);

/** Diagnostic codes emitted by the @hyperts/di Golem plugin. */
export const CODE_LIFECYCLE_WITHOUT_IMPLEMENTS = 'RUNDI1001';
export const CODE_PROPERTY_INJECT = 'RUNDI1002';
export const CODE_MODULE_CTOR_PARAMS = 'RUNDI1003';
export const CODE_INVALID_BIND_TYPE = 'RUNDI1004';
export const CODE_ANONYMOUS_CLASS = 'RUNDI1005';

export interface OwningPackageInfo {
  readonly name: string;
  readonly root: string;
  readonly exports?: unknown;
  readonly main?: string;
  readonly module?: string;
  readonly types?: string;
}

const owningPackageCaches = new WeakMap<ts.TypeChecker, Map<string, OwningPackageInfo | undefined>>();

function packageCacheFor(checker: ts.TypeChecker): Map<string, OwningPackageInfo | undefined> {
  let cache = owningPackageCaches.get(checker);
  if (cache === undefined) {
    cache = new Map();
    owningPackageCaches.set(checker, cache);
  }
  return cache;
}

function matchesDiPackage(source: string | undefined): boolean {
  if (source === undefined) return false;
  return DI_PACKAGES.some((pkg) => source === pkg || source.startsWith(`${pkg}/`));
}

function importedModuleSpecifierOf(ts: TypeScript, declaration: ts.Declaration): string | undefined {
  let current: ts.Node | undefined = declaration;
  while (current !== undefined) {
    if (ts.isImportDeclaration(current) && ts.isStringLiteral(current.moduleSpecifier)) {
      return current.moduleSpecifier.text;
    }
    current = current.parent;
  }
  return undefined;
}

/** Walks upward from `fileName`'s directory to the nearest `package.json` with a string `name`, scoped per `TypeChecker`. */
export function owningPackageInfo(checker: ts.TypeChecker, fileName: string): OwningPackageInfo | undefined {
  const cache = packageCacheFor(checker);
  const startDir = path.dirname(fileName);
  if (cache.has(startDir)) return cache.get(startDir);
  const visited: string[] = [];
  let dir = startDir;
  let found: OwningPackageInfo | undefined;
  for (;;) {
    if (cache.has(dir)) {
      found = cache.get(dir);
      break;
    }
    visited.push(dir);
    const manifestPath = path.join(dir, 'package.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (parsed !== null && typeof parsed === 'object' && 'name' in parsed && typeof parsed.name === 'string') {
          const record = parsed as Record<string, unknown>;
          found = {
            name: parsed.name,
            root: dir,
            ...('exports' in record ? { exports: record.exports } : {}),
            ...(typeof record.main === 'string' ? { main: record.main } : {}),
            ...(typeof record.module === 'string' ? { module: record.module } : {}),
            ...(typeof record.types === 'string'
              ? { types: record.types }
              : typeof record.typings === 'string'
                ? { types: record.typings }
                : {}),
          };
          break;
        }
      } catch {
        // Ignore unreadable package.json and continue walking up.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const d of visited) cache.set(d, found);
  return found;
}

/** Whether `symbol` (or its resolved alias target) belongs to a package in `DI_PACKAGES`. */
function isSymbolFromDiPackage(scope: DiScope, symbol: ts.Symbol): boolean {
  const resolved = resolveSymbol(scope.checker, symbol);
  const declarations = [
    ...(symbol.declarations ?? []),
    ...(resolved !== undefined && resolved !== symbol ? (resolved.declarations ?? []) : []),
  ];
  for (const declaration of declarations) {
    if (matchesDiPackage(importedModuleSpecifierOf(scope.ts, declaration))) return true;
    if (matchesDiPackage(owningPackageInfo(scope.checker, declaration.getSourceFile().fileName)?.name)) return true;
  }
  return false;
}

/** Matches a recognized DI decorator on `node` by exact resolved name and package. */
export function findDiDecorator(scope: DiScope, node: ts.Node, targetName: string): ts.Decorator | undefined {
  for (const decorator of scope.ts.getDecorators(node) ?? []) {
    const { name, packageName } = decoratorIdentity(scope.checker, decorator, DI_PACKAGES);
    if (packageName !== undefined && name === targetName) return decorator;
  }
  return undefined;
}

/** Whether `node` carries `@Injectable`, `@Controller`, or `@Module` from a recognized DI package. */
export function hasTargetClassDecorator(scope: DiScope, node: ts.Node): boolean {
  for (const decorator of scope.ts.getDecorators(node) ?? []) {
    const { name, packageName } = decoratorIdentity(scope.checker, decorator, DI_PACKAGES);
    if (packageName !== undefined && name !== undefined && TARGET_CLASS_DECORATORS.has(name)) {
      return true;
    }
  }
  return false;
}

/** Whether `expression` is a direct `bind` identifier or `ns.bind` namespace import access from a recognized DI package. */
export function isDiBindCallee(scope: DiScope, expression: ts.Expression): boolean {
  const { ts, checker } = scope;
  let callee: ts.Expression = expression;
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression;

  if (ts.isPropertyAccessExpression(callee)) {
    if (!ts.isIdentifier(callee.expression)) return false;
    const receiverSym = checker.getSymbolAtLocation(callee.expression);
    const isNamespaceImport = (receiverSym?.declarations ?? []).some((decl) => ts.isNamespaceImport(decl));
    if (!isNamespaceImport) return false;
  } else if (!ts.isIdentifier(callee)) {
    return false;
  }

  const symbol = resolvedSymbolAt(checker, callee);
  if (symbol?.getName() !== 'bind') return false;
  return decoratorPackageOf(checker, callee, DI_PACKAGES) !== undefined;
}

/** Whether `call` invokes `bind` exported by a recognized DI package. */
export function isDiBindCall(scope: DiScope, call: ts.CallExpression): boolean {
  return isDiBindCallee(scope, call.expression);
}

/** Whether `expression` invokes `describeClass` exported by a recognized DI package (or its rewritten helper). */
export function isDiDescribeClassCall(scope: DiScope, expression: ts.Expression): boolean {
  let callee: ts.Expression = expression;
  while (scope.ts.isParenthesizedExpression(callee)) callee = callee.expression;
  if (scope.ts.isIdentifier(callee) && callee.text === `${REWRITE_IMPORT_PREFIX}describeClass`) {
    return true;
  }
  const symbol = resolvedSymbolAt(scope.checker, callee);
  if (symbol?.getName() !== 'describeClass') return false;
  return decoratorPackageOf(scope.checker, callee, DI_PACKAGES) !== undefined;
}

/** Matches a lifecycle interface symbol (`OnModuleInit`, etc.) owned by a recognized DI package. */
export function matchLifecycleInterface(scope: DiScope, symbol: ts.Symbol): LifecycleHookEntry | undefined {
  const resolved = resolveSymbol(scope.checker, symbol) ?? symbol;
  const entry = LIFECYCLE_BY_INTERFACE.get(resolved.getName());
  if (entry === undefined) return undefined;
  const isInterfaceOrAlias = (resolved.declarations ?? []).some(
    (declaration) => scope.ts.isInterfaceDeclaration(declaration) || scope.ts.isTypeAliasDeclaration(declaration),
  );
  if (!isInterfaceOrAlias) return undefined;
  return isSymbolFromDiPackage(scope, symbol) ? entry : undefined;
}

/** Matches a lifecycle method name (`onModuleInit`, etc.). */
export function matchLifecycleMethod(name: string): LifecycleHookEntry | undefined {
  return LIFECYCLE_BY_METHOD.get(name);
}

/** Whether a declaration carries the `declare` modifier. */
export function hasDeclareModifier(ts: TypeScript, node: ts.Node): boolean {
  return (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword);
}

/** Whether a class declaration carries the `abstract` modifier. */
export function hasAbstractModifier(ts: TypeScript, cls: ts.ClassDeclaration): boolean {
  const sourceFile = cls.getSourceFile();
  return (ts.getModifiers(cls) ?? []).some((modifier) => modifier.getText(sourceFile) === 'abstract');
}

/** Whether a class member carries the `static` modifier. */
export function hasStaticModifier(ts: TypeScript, member: ts.Node): boolean {
  return (ts.getModifiers(member) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
}

/** Whether a constructor or method node has a block body (distinguishing implementations from overload signatures). */
export function hasBlockBody(ts: TypeScript, node: ts.Node): boolean {
  return ts.forEachChild(node, (child) => (ts.isBlock(child) ? true : undefined)) === true;
}

/** Returns the explicit constructor implementation directly declared on `cls`, if any. */
export function findExplicitConstructor(ts: TypeScript, cls: ts.ClassLikeDeclaration): ts.ConstructorDeclaration | undefined {
  for (const member of cls.members) {
    if (ts.isConstructorDeclaration(member) && hasBlockBody(ts, member)) {
      return member;
    }
  }
  return undefined;
}

/** Returns the constructor parameter count declared directly on `cls` (including ambient/declaration constructors), or undefined if none. */
export function findConstructorParamCount(ts: TypeScript, cls: ts.ClassLikeDeclaration): number | undefined {
  const explicit = findExplicitConstructor(ts, cls);
  if (explicit !== undefined) return explicit.parameters.length;
  if (cls.getSourceFile().isDeclarationFile || hasDeclareModifier(ts, cls)) {
    const ctors = cls.members.filter((member) => ts.isConstructorDeclaration(member));
    if (ctors.length > 0) {
      return Math.max(...ctors.map((ctor) => ctor.parameters.length));
    }
  }
  return undefined;
}

/** Static string name of a class member property name, unwrapping computed string literal keys (`['onModuleInit']`). */
export function staticMemberName(ts: TypeScript, name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return undefined;
}

/** Whether a non-static class member defines a callable lifecycle hook (method, callable property, or callable getter). */
export function isCallableMember(scope: DiScope, member: ts.Node): member is ts.MethodDeclaration | ts.PropertyDeclaration | ts.GetAccessorDeclaration {
  const { ts, checker } = scope;
  if (hasStaticModifier(ts, member)) return false;
  if (ts.isMethodDeclaration(member)) {
    return hasBlockBody(ts, member);
  }
  if (ts.isPropertyDeclaration(member)) {
    const hasFunctionInit = ts.forEachChild(
      member,
      (child) => (ts.isArrowFunction(child) || ts.isFunctionExpression(child) ? true : undefined),
    ) === true;
    return hasFunctionInit || checker.getTypeAtLocation(member).getCallSignatures().length > 0;
  }
  if (ts.isGetAccessorDeclaration(member)) {
    return hasBlockBody(ts, member) && checker.getTypeAtLocation(member).getCallSignatures().length > 0;
  }
  return false;
}
