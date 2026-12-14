// Transitive class/interface walking, deterministic TypeId key formatting, constructor parameter
// token resolution, and deduplicated `import type` promotion for the @hyperts/di Golem plugin.
import path from 'node:path';
import type * as ts from '@exprtlabs/golem/internal/ts';
import { canonicalPath } from '@exprtlabs/golem/internal/plan-support';
import { REWRITE_IMPORT_PREFIX, type RewriteEdit } from '@exprtlabs/golem/rewrite';
import { resolveSymbol, resolvedSymbolAt } from '@exprtlabs/golem/internal/type-analysis';
import {
  findConstructorParamCount,
  findDiDecorator,
  findExplicitConstructor,
  hasTargetClassDecorator,
  matchLifecycleInterface,
  owningPackageInfo,
  type DiScope,
  type LifecycleInterfaceName,
} from './di-symbols.ts';

/** Built-in value/library type names that never resolve to DI tokens without `@Inject(...)`. */
const BUILTIN_VALUE_TYPES: ReadonlySet<string> = new Set([
  'Object',
  'Array',
  'ReadonlyArray',
  'Promise',
  'Record',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Date',
  'RegExp',
  'Function',
  'Buffer',
  'Uint8Array',
  'Int8Array',
  'Uint16Array',
  'Int16Array',
  'Uint32Array',
  'Int32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'Error',
]);

const DEFAULT_LIB_PATTERN = /(?:^|[\\/])lib(?:\.[^\\/]+)?\.d\.ts$/;

/** Whether `declaration` lives in a TypeScript default library file (`lib.*.d.ts`). */
function isDefaultLibDeclaration(declaration: ts.Declaration): boolean {
  const fileName = declaration.getSourceFile().fileName;
  return DEFAULT_LIB_PATTERN.test(fileName);
}

/** Portable forward-slash path of `fileName` relative to `root`. */
function portableRelativePath(fileName: string, root: string): string {
  return path.relative(canonicalPath(root), canonicalPath(fileName)).replace(/\\/g, '/');
}

/** Primitive TypeScript flags that never produce a DI token without `@Inject(...)`. */
function isPrimitiveType(ts: DiScope['ts'], checker: ts.TypeChecker, type: ts.Type): boolean {
  const primitiveFlags =
    ts.TypeFlags.Any
    | ts.TypeFlags.Unknown
    | ts.TypeFlags.Void
    | ts.TypeFlags.Undefined
    | ts.TypeFlags.Null
    | ts.TypeFlags.Never
    | ts.TypeFlags.String
    | ts.TypeFlags.StringLike
    | ts.TypeFlags.StringLiteral
    | ts.TypeFlags.Number
    | ts.TypeFlags.NumberLike
    | ts.TypeFlags.NumberLiteral
    | ts.TypeFlags.Boolean
    | ts.TypeFlags.BooleanLike
    | ts.TypeFlags.BooleanLiteral
    | ts.TypeFlags.BigInt
    | ts.TypeFlags.BigIntLike
    | ts.TypeFlags.UniqueESSymbol
    | ts.TypeFlags.TemplateLiteral
    | ts.TypeFlags.TypeParameter;
  if ((type.flags & primitiveFlags) !== 0) return true;
  return checker.typeToString(type) === 'symbol';
}

/** Whether `symbol` is a built-in value type (either by name in default lib / `@types/node` or built-in table). */
function isBuiltinValueSymbol(symbol: ts.Symbol): boolean {
  const name = symbol.getName();
  if (!BUILTIN_VALUE_TYPES.has(name)) return false;
  const declarations = symbol.declarations ?? [];
  if (declarations.length === 0) return true;
  return declarations.every((decl) => {
    const fileName = decl.getSourceFile().fileName.replace(/\\/g, '/');
    return isDefaultLibDeclaration(decl) || fileName.includes('/node_modules/@types/node/');
  });
}

/** Whether `symbol` represents a concrete class declaration. */
function isClassSymbol(ts: DiScope['ts'], symbol: ts.Symbol): boolean {
  if ((symbol.flags & ts.SymbolFlags.Class) !== 0) return true;
  return (symbol.declarations ?? []).some((decl) => ts.isClassLike(decl));
}

/** Filters out synthetic anonymous object literal symbols (`__type`). */
function nonSyntheticSymbol(symbol: ts.Symbol | undefined): ts.Symbol | undefined {
  return symbol !== undefined && symbol.getName() !== '__type' ? symbol : undefined;
}

/**
 * Shared canonical token symbol resolver used by both `resolveBindTypeArgument` and `resolveParameterToken`
 * so `export type ClockAlias = IClock` and `export type UserRepo = IRepo<User>` yield the exact same
 * canonical symbol/key in `bind<...>`, `implements ...`, and `constructor(...)`.
 */
function resolveCanonicalTokenSymbol(
  scope: DiScope,
  type: ts.Type,
  typeNode: ts.TypeNode | undefined,
): ts.Symbol | undefined {
  const { ts, checker } = scope;
  const directSym = nonSyntheticSymbol(resolveSymbol(checker, type.getSymbol()));
  if (
    directSym !== undefined
    && (
      (directSym.flags & ts.SymbolFlags.Class) !== 0
      || (directSym.declarations ?? []).some((decl) => ts.isInterfaceDeclaration(decl) || ts.isClassLike(decl))
    )
  ) {
    return directSym;
  }
  const fromType = nonSyntheticSymbol(resolveSymbol(checker, type.aliasSymbol ?? type.getSymbol()));
  if (fromType !== undefined) return fromType;
  if (typeNode !== undefined && ts.isTypeReferenceNode(typeNode)) {
    return nonSyntheticSymbol(resolvedSymbolAt(checker, typeNode.typeName));
  }
  return undefined;
}

/** Resolves a heritage interface or type alias entry using the same canonical preference as `resolveCanonicalTokenSymbol`. */
function resolveHeritageInterfaceSymbol(
  ts: DiScope['ts'],
  checker: ts.TypeChecker,
  ifaceType: ts.Type,
  target: ts.Node | undefined,
): ts.Symbol | undefined {
  const directSym = nonSyntheticSymbol(resolveSymbol(checker, ifaceType.getSymbol()));
  if (
    directSym !== undefined
    && (
      (directSym.flags & ts.SymbolFlags.Class) !== 0
      || (directSym.declarations ?? []).some((decl) => ts.isInterfaceDeclaration(decl) || ts.isClassLike(decl))
    )
  ) {
    return directSym;
  }
  return (
    nonSyntheticSymbol(resolveSymbol(checker, ifaceType.aliasSymbol))
    ?? nonSyntheticSymbol(target !== undefined ? resolvedSymbolAt(checker, target) : undefined)
    ?? directSym
  );
}

function explicitTypeArguments(
  ts: DiScope['ts'],
  checker: ts.TypeChecker,
  type: ts.Type,
  symbol?: ts.Symbol,
): readonly ts.Type[] {
  const useAliasArgs =
    type.aliasTypeArguments !== undefined
    && type.aliasTypeArguments.length > 0
    && (symbol === undefined || resolveSymbol(checker, type.aliasSymbol) === symbol);
  const raw = useAliasArgs ? type.aliasTypeArguments : checker.getTypeArguments(type);
  return raw.filter((arg) => (arg.flags & ts.TypeFlags.TypeParameter) === 0 || checker.typeToString(arg) !== 'this');
}

function qualifiedDeclarationName(ts: DiScope['ts'], decl: ts.Declaration, symbolName: string): string {
  const parts: string[] = [symbolName];
  let current: ts.Node | undefined = decl.parent;
  while (current !== undefined) {
    if (ts.isModuleDeclaration(current)) {
      parts.push(current.name.text);
    }
    current = current.parent;
  }
  return parts.reverse().join('.');
}

/**
 * Formats a deterministic portable TypeId key:
 * - Intra-project files: `<portableRelPathFromRoot>:<TypeName>`
 * - Cross-package (`node_modules` or outside project root): `<pkgName>/<normalizedPkgRel>:<TypeName>`
 * (with `<arg1,arg2>` for generic type arguments).
 */
function formatTypeIdKey(
  scope: DiScope,
  type: ts.Type,
  symbol: ts.Symbol,
  seen: Set<ts.Type> = new Set(),
): string {
  const { checker, root } = scope;
  const decl = symbol.declarations?.[0];
  let baseKey = symbol.getName();
  if (decl !== undefined) {
    const qualifiedName = qualifiedDeclarationName(scope.ts, decl, symbol.getName());
    const declFile = canonicalPath(decl.getSourceFile().fileName);
    const canonRoot = canonicalPath(root);
    const relFromRoot = path.relative(canonRoot, declFile).replace(/\\/g, '/');
    const normalizedDecl = declFile.replace(/\\/g, '/');
    const isExternal = normalizedDecl.includes('/node_modules/')
      || relFromRoot === '..'
      || relFromRoot.startsWith('../')
      || path.isAbsolute(relFromRoot);
    const pkgInfo = isExternal ? owningPackageInfo(declFile) : undefined;
    if (pkgInfo !== undefined) {
      const pkgRel = path.relative(canonicalPath(pkgInfo.root), declFile).replace(/\\/g, '/');
      const normalizedPkgRel = pkgRel
        .replace(/^(?:dist|src)\//, '')
        .replace(/(?:\.d\.[cm]?ts|\.[cm]?[jt]s)$/, '');
      baseKey = `${pkgInfo.name}/${normalizedPkgRel}:${qualifiedName}`;
    } else {
      baseKey = `${portableRelativePath(declFile, root)}:${qualifiedName}`;
    }
  }

  if (seen.has(type)) return baseKey;
  const typeArgs = explicitTypeArguments(scope.ts, checker, type, symbol);
  if (typeArgs.length === 0) return baseKey;

  const nextSeen = new Set(seen);
  nextSeen.add(type);
  const formattedArgs = typeArgs.map((arg) => formatTypeArgument(scope, arg, nextSeen));
  return `${baseKey}<${formattedArgs.join(',')}>`;
}

function formatTypeArgument(scope: DiScope, type: ts.Type, seen: Set<ts.Type>): string {
  const { ts, checker } = scope;
  if (isPrimitiveType(ts, checker, type)) return checker.typeToString(type);
  const sym = resolveCanonicalTokenSymbol(scope, type, undefined);
  if (sym === undefined || isBuiltinValueSymbol(sym)) return checker.typeToString(type);
  const decl = sym.declarations?.[0];
  if (decl === undefined || isDefaultLibDeclaration(decl)) return checker.typeToString(type);
  return formatTypeIdKey(scope, type, sym, seen);
}

/** A token provided by a DI class (`provides: [...]`). */
export type ProvidedToken =
  | { readonly kind: 'lifecycle'; readonly hookName: LifecycleInterfaceName }
  | { readonly kind: 'type-id'; readonly key: string };

/** Result of walking a class's full transitive superclass chain and implemented interfaces. */
interface ClassHierarchyInfo {
  readonly isDiTarget: boolean;
  readonly lifecycleInterfaces: ReadonlySet<LifecycleInterfaceName>;
  readonly provides: readonly ProvidedToken[];
  readonly effectiveConstructorParamCount: number;
}

/**
 * Walks `cls`, every transitive `extends` superclass, and every `implements` interface
 * (plus its transitive `extends` interfaces), recording cross-file dependencies via `core.readWrittenIn`.
 */
export function collectClassHierarchy(scope: DiScope, cls: ts.ClassDeclaration): ClassHierarchyInfo {
  const { ts, checker, core } = scope;
  const visitedClasses = new Set<ts.ClassLikeDeclaration>();
  const classChain: ts.ClassLikeDeclaration[] = [];

  const heritageTargetNode = (entry: ts.ExpressionWithTypeArguments): ts.Node | undefined => entry.expression;

  const walkClass = (current: ts.ClassLikeDeclaration): void => {
    if (visitedClasses.has(current)) return;
    visitedClasses.add(current);
    classChain.push(current);
    core.readWrittenIn(current);

    // 1. Walk via checker.getBaseTypes on the class's declared type.
    const sym = current.name ? checker.getSymbolAtLocation(current.name) : undefined;
    if (sym !== undefined) {
      const declaredType = checker.getDeclaredTypeOfSymbol(sym);
      for (const baseType of checker.getBaseTypes(declaredType)) {
        const baseSym = resolveSymbol(checker, baseType.getSymbol());
        for (const decl of baseSym?.declarations ?? []) {
          if (ts.isClassLike(decl)) walkClass(decl);
        }
      }
    }

    // 2. Walk explicit `extends` heritage clauses for alias-chain tracking and fallback resolution.
    for (const clause of current.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
      for (const base of clause.types) {
        const target = heritageTargetNode(base);
        if (target !== undefined) core.readAliasChain(target);
        const baseType = checker.getTypeAtLocation(base);
        const baseSym = resolveSymbol(checker, baseType.getSymbol() ?? (target !== undefined ? resolvedSymbolAt(checker, target) : undefined));
        for (const decl of baseSym?.declarations ?? []) {
          if (ts.isClassLike(decl)) walkClass(decl);
        }
      }
    }
  };

  walkClass(cls);

  const lifecycleInterfaces = new Set<LifecycleInterfaceName>();
  const provides: ProvidedToken[] = [];
  const seenLifecycle = new Set<LifecycleInterfaceName>();
  const seenTypeKeys = new Set<string>();
  const visitedInterfaceKeys = new Set<string>();

  const walkInterface = (ifaceType: ts.Type, sym: ts.Symbol | undefined): void => {
    const resolved = nonSyntheticSymbol(resolveSymbol(checker, sym ?? ifaceType.aliasSymbol ?? ifaceType.getSymbol()));
    if (resolved === undefined) return;

    const visitKey = formatTypeIdKey(scope, ifaceType, resolved);
    if (visitedInterfaceKeys.has(visitKey)) return;
    visitedInterfaceKeys.add(visitKey);

    for (const decl of resolved.declarations ?? []) {
      core.readWrittenIn(decl);
    }

    const lifecycle = matchLifecycleInterface(scope, resolved);
    if (lifecycle !== undefined) {
      lifecycleInterfaces.add(lifecycle.interfaceName);
      if (!seenLifecycle.has(lifecycle.interfaceName)) {
        seenLifecycle.add(lifecycle.interfaceName);
        provides.push({ kind: 'lifecycle', hookName: lifecycle.interfaceName });
      }
    } else if (!isBuiltinValueSymbol(resolved) && !(resolved.declarations ?? []).every(isDefaultLibDeclaration)) {
      if (!seenTypeKeys.has(visitKey)) {
        seenTypeKeys.add(visitKey);
        provides.push({ kind: 'type-id', key: visitKey });
      }
    }

    // Walk transitive base interfaces via checker.getBaseTypes (preserves instantiated generic type arguments).
    const baseTypes = checker.getBaseTypes(ifaceType);
    for (const baseType of baseTypes) {
      walkInterface(baseType, resolveHeritageInterfaceSymbol(ts, checker, baseType, undefined));
    }

    // Track alias chains on explicit `extends` clauses; only fall back to AST walking when getBaseTypes returned none.
    for (const decl of resolved.declarations ?? []) {
      if (!ts.isInterfaceDeclaration(decl)) continue;
      for (const clause of decl.heritageClauses ?? []) {
        for (const base of clause.types) {
          const target = heritageTargetNode(base);
          if (target !== undefined) core.readAliasChain(target);
          if (baseTypes.length === 0) {
            const baseType = checker.getTypeAtLocation(base);
            const baseSym = resolveHeritageInterfaceSymbol(ts, checker, baseType, target);
            walkInterface(baseType, baseSym);
          }
        }
      }
    }
  };

  for (const current of classChain) {
    for (const clause of current.heritageClauses ?? []) {
      if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
        // Generic base class instantiations (e.g. `extends BaseRepo<User>`) also provide their TypeId token.
        for (const base of clause.types) {
          const baseType = checker.getTypeAtLocation(base);
          if (explicitTypeArguments(ts, checker, baseType).length === 0) continue;
          const target = heritageTargetNode(base);
          const baseSym = nonSyntheticSymbol(resolveSymbol(checker, baseType.getSymbol() ?? (target !== undefined ? resolvedSymbolAt(checker, target) : undefined)));
          if (
            baseSym !== undefined
            && isClassSymbol(ts, baseSym)
            && !isBuiltinValueSymbol(baseSym)
            && !(baseSym.declarations ?? []).every(isDefaultLibDeclaration)
          ) {
            const key = formatTypeIdKey(scope, baseType, baseSym);
            if (!seenTypeKeys.has(key)) {
              seenTypeKeys.add(key);
              provides.push({ kind: 'type-id', key });
            }
          }
        }
        continue;
      }
      for (const impl of clause.types) {
        const target = heritageTargetNode(impl);
        if (target !== undefined) core.readAliasChain(target);
        const ifaceType = checker.getTypeAtLocation(impl);
        const ifaceSym = resolveHeritageInterfaceSymbol(ts, checker, ifaceType, target);
        walkInterface(ifaceType, ifaceSym);
      }
    }
  }

  const anyClassDecorated = classChain.some((current) => hasTargetClassDecorator(scope, current));
  const isDiTarget = anyClassDecorated || lifecycleInterfaces.size > 0;

  let effectiveConstructorParamCount: number | undefined;
  for (const current of classChain) {
    const count = findConstructorParamCount(ts, current);
    if (count !== undefined) {
      effectiveConstructorParamCount = count;
      break;
    }
  }
  if (effectiveConstructorParamCount === undefined && findExplicitConstructor(ts, cls) === undefined) {
    const clsSym = cls.name ? checker.getSymbolAtLocation(cls.name) : undefined;
    const ctorType = clsSym !== undefined ? checker.getTypeOfSymbolAtLocation(clsSym, cls) : checker.getTypeAtLocation(cls);
    const sigs = ctorType.getConstructSignatures();
    effectiveConstructorParamCount = Math.max(0, ...sigs.map((sig) => sig.parameters.length));
  }

  return {
    isDiTarget,
    lifecycleInterfaces,
    provides,
    effectiveConstructorParamCount: effectiveConstructorParamCount ?? 0,
  };
}

/**
 * Tracks `import type` clauses and specifiers that must be promoted to runtime value imports,
 * emitting deduplicated `RewriteEdit`s that preserve `verbatimModuleSyntax` for sibling type-only bindings.
 */
export class ImportTypePromoter {
  readonly #scope: DiScope;
  readonly #promotedClauses = new Map<ts.ImportClause, Set<ts.ImportSpecifier>>();
  readonly #promotedSpecifiers = new Set<ts.ImportSpecifier>();

  constructor(scope: DiScope) {
    this.#scope = scope;
  }

  /** Promotes the local import binding for `entityName` to a runtime value import if it is type-only. */
  promoteEntityName(entityName: ts.EntityName): void {
    const { ts, checker, file } = this.#scope;
    const leftmost = leftmostIdentifier(ts, entityName);
    const localSymbol = checker.getSymbolAtLocation(leftmost);
    for (const declaration of localSymbol?.declarations ?? []) {
      if (declaration.getSourceFile() !== file) continue;

      if (ts.isImportSpecifier(declaration)) {
        const namedImports = declaration.parent;
        if (!ts.isNamedImports(namedImports)) continue;
        const clause = namedImports.parent;
        if (!ts.isImportClause(clause)) continue;

        if (isClauseTypeOnly(ts, clause)) {
          let specs = this.#promotedClauses.get(clause);
          if (specs === undefined) {
            specs = new Set();
            this.#promotedClauses.set(clause, specs);
          }
          specs.add(declaration);
        } else if (declaration.isTypeOnly) {
          this.#promotedSpecifiers.add(declaration);
        }
        return;
      }

      if (ts.isImportClause(declaration) && isClauseTypeOnly(ts, declaration)) {
        if (!this.#promotedClauses.has(declaration)) {
          this.#promotedClauses.set(declaration, new Set());
        }
        return;
      }

      if (ts.isNamespaceImport(declaration)) {
        const clause = declaration.parent;
        if (ts.isImportClause(clause) && isClauseTypeOnly(ts, clause)) {
          if (!this.#promotedClauses.has(clause)) {
            this.#promotedClauses.set(clause, new Set());
          }
          return;
        }
      }
    }
  }

  /** Converts all recorded promotions into non-overlapping `RewriteEdit`s. */
  toEdits(): RewriteEdit[] {
    const { ts, file } = this.#scope;
    const edits: RewriteEdit[] = [];

    for (const [clause, promotedInClause] of this.#promotedClauses) {
      const clauseEdit = removeLeadingTypeKeyword(file, clause.getStart(file), clause.end);
      if (clauseEdit !== undefined) {
        edits.push(clauseEdit);
      }
      // Preserve `type` on sibling specifiers that were NOT promoted so `verbatimModuleSyntax` stays valid.
      if (clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
        for (const sibling of clause.namedBindings.elements) {
          if (!promotedInClause.has(sibling) && !sibling.isTypeOnly) {
            const start = sibling.getStart(file);
            edits.push({ start, end: start, expect: '', text: 'type ' });
          }
        }
      }
    }

    for (const specifier of this.#promotedSpecifiers) {
      const parentClause = specifier.parent.parent;
      if (ts.isImportClause(parentClause) && this.#promotedClauses.has(parentClause)) continue;
      const specEdit = removeLeadingTypeKeyword(file, specifier.getStart(file), specifier.end);
      if (specEdit !== undefined) {
        edits.push(specEdit);
      }
    }

    return edits;
  }
}

function leftmostIdentifier(ts: DiScope['ts'], name: ts.EntityName): ts.Identifier {
  return ts.isIdentifier(name) ? name : leftmostIdentifier(ts, name.left);
}

function isClauseTypeOnly(ts: DiScope['ts'], clause: ts.ImportClause): boolean {
  return clause.isTypeOnly === true || clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
}

function removeLeadingTypeKeyword(file: ts.SourceFile, start: number, end: number): RewriteEdit | undefined {
  const slice = file.text.slice(start, end);
  const match = /^type(?=[{\s/*])[ \t]*/.exec(slice);
  if (match === null) return undefined;
  return {
    start,
    end: start + match[0].length,
    expect: match[0],
    text: '',
  };
}

/**
 * Checks whether `entityName` crosses any `export type { ... }` / `export { type ... }` / `export type *`
 * barrel re-export hop between the current file and the class's declaring module.
 */
function hasTypeOnlyExportHop(ts: DiScope['ts'], checker: ts.TypeChecker, entityName: ts.EntityName): boolean {
  const leftmost = leftmostIdentifier(ts, entityName);
  const localSym = checker.getSymbolAtLocation(leftmost);
  if (localSym === undefined) return false;

  const isTypeOnlyFlag = (node: object): boolean => 'isTypeOnly' in node && node.isTypeOnly === true;

  const checkModuleExport = (
    moduleSpecifier: ts.Expression,
    exportName: string,
    visited: Set<string>,
  ): boolean => {
    const modSym = checker.getSymbolAtLocation(moduleSpecifier);
    if (modSym === undefined) return false;
    const modFile = modSym.declarations?.[0]?.getSourceFile();
    const visitKey = `${modFile?.fileName ?? moduleSpecifier.getText()}:${exportName}`;
    if (visited.has(visitKey)) return false;
    visited.add(visitKey);

    const isTypeOnlyExportSpec = (spec: ts.ExportSpecifier): boolean =>
      isTypeOnlyFlag(spec) || /^type(?=[\s/*])/.test(spec.getText(spec.getSourceFile()));
    const isTypeOnlyExportDecl = (decl: ts.ExportDeclaration): boolean =>
      isTypeOnlyFlag(decl) || /^export\s+type(?=[{*\s/*])/.test(decl.getText(decl.getSourceFile()));

    const exported = checker.tryGetMemberInModuleExports(exportName, modSym);
    if (exported !== undefined) {
      for (const decl of exported.declarations ?? []) {
        if (ts.isExportSpecifier(decl)) {
          if (isTypeOnlyExportSpec(decl)) return true;
          const namedExports = decl.parent;
          const exportDecl = ts.isNamedExports(namedExports) ? namedExports.parent : undefined;
          if (exportDecl !== undefined && ts.isExportDeclaration(exportDecl)) {
            if (isTypeOnlyExportDecl(exportDecl)) return true;
            if (exportDecl.moduleSpecifier !== undefined) {
              const targetName = decl.propertyName?.text ?? decl.name.text;
              if (checkModuleExport(exportDecl.moduleSpecifier, targetName, visited)) return true;
            }
          }
        }
      }
    }

    if (modFile !== undefined) {
      for (const stmt of modFile.statements) {
        if (!ts.isExportDeclaration(stmt) || stmt.exportClause !== undefined || stmt.moduleSpecifier === undefined) continue;
        const nextModSym = checker.getSymbolAtLocation(stmt.moduleSpecifier);
        if (nextModSym === undefined) continue;
        if (checker.tryGetMemberInModuleExports(exportName, nextModSym) !== undefined) {
          if (isTypeOnlyExportDecl(stmt)) return true;
          if (checkModuleExport(stmt.moduleSpecifier, exportName, visited)) return true;
        }
      }
    }
    return false;
  };

  for (const decl of localSym.declarations ?? []) {
    if (ts.isImportSpecifier(decl)) {
      const namedImports = decl.parent;
      const clause = ts.isNamedImports(namedImports) ? namedImports.parent : undefined;
      const importDecl = clause !== undefined && ts.isImportClause(clause) ? clause.parent : undefined;
      if (importDecl !== undefined && ts.isImportDeclaration(importDecl)) {
        const importedName = decl.propertyName?.text ?? decl.name.text;
        if (checkModuleExport(importDecl.moduleSpecifier, importedName, new Set())) return true;
      }
    } else if (ts.isImportClause(decl) && ts.isImportDeclaration(decl.parent)) {
      if (checkModuleExport(decl.parent.moduleSpecifier, 'default', new Set())) return true;
    } else if (ts.isNamespaceImport(decl) && ts.isQualifiedName(entityName)) {
      const clause = decl.parent;
      const importDecl = ts.isImportClause(clause) ? clause.parent : undefined;
      if (importDecl !== undefined && ts.isImportDeclaration(importDecl)) {
        if (checkModuleExport(importDecl.moduleSpecifier, entityName.right.text, new Set())) return true;
      }
    }
  }
  return false;
}

/**
 * Resolves a runtime value expression for `classSym` directly from its declaring module (importing it via `core.importName`
 * if declared in another file), bypassing `export type` barrels and type aliases.
 */
function importClassValueFromDecl(
  scope: DiScope,
  anchorNode: ts.Node,
  classSym: ts.Symbol,
): string | undefined {
  const { ts, checker, core, file } = scope;
  const decl = classSym.declarations?.find((item) => ts.isClassLike(item)) ?? classSym.declarations?.[0];
  if (decl === undefined) return undefined;
  const declFile = decl.getSourceFile();
  if (declFile === file) return classSym.getName();

  // Determine the exported name in `declFile`.
  const modifiers = ts.getModifiers(decl) ?? [];
  const hasExport = modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const hasDefault = modifiers.some((m) => m.getText(declFile) === 'default');
  let exportedName: string | undefined = hasExport && !hasDefault ? classSym.getName() : undefined;

  if (exportedName === undefined) {
    const modSym = checker.getSymbolAtLocation(declFile);
    if (modSym !== undefined) {
      for (const exp of checker.getExportsOfModule(modSym)) {
        if (exp.getName() === 'default') continue;
        if (resolveSymbol(checker, exp) === classSym) {
          exportedName = exp.getName();
          break;
        }
      }
    }
  }
  if (exportedName === undefined) return undefined;

  const declFileName = declFile.fileName;
  const normalizedDecl = declFileName.replace(/\\/g, '/');
  let specifier: string | undefined;
  if (!normalizedDecl.includes('/node_modules/') && !declFile.isDeclarationFile) {
    let rel = path.relative(path.dirname(file.fileName), declFileName).replace(/\\/g, '/');
    rel = rel
      .replace(/\.mts$/, '.mjs')
      .replace(/\.cts$/, '.cjs')
      .replace(/\.tsx?$/, '.js');
    if (!rel.startsWith('.')) rel = `./${rel}`;
    specifier = rel;
  } else {
    const pkgInfo = owningPackageInfo(declFileName);
    if (pkgInfo !== undefined) specifier = pkgInfo.name;
  }
  if (specifier === undefined) return undefined;

  core.importName(anchorNode, exportedName, specifier);
  return `${REWRITE_IMPORT_PREFIX}${exportedName}`;
}

/** Resolved constructor parameter token for `describeClass(..., { params: [...] })`. */
export type ParamToken =
  | { readonly kind: 'undefined' }
  | { readonly kind: 'class-value'; readonly expression: string }
  | { readonly kind: 'type-id'; readonly key: string; readonly baseClassExpression?: string };

/** Unwraps `T | undefined` / `T | null` when the parameter is optional (`@Optional()`, `?`, or default initializer). */
function unwrapNullishType(ts: DiScope['ts'], type: ts.Type): ts.Type {
  if (!type.isUnion()) return type;
  const nonNullish = type.types.filter(
    (member) => (member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) === 0,
  );
  const only = nonNullish[0];
  if (nonNullish.length === 1 && only !== undefined) return only;
  return type;
}

/** Unwraps parentheses and optional `| undefined` / `| null` branches on a parameter's AST type node. */
function unwrapNullishTypeNode(scope: DiScope, typeNode: ts.TypeNode, unwrapNullish: boolean): ts.TypeNode {
  const { ts, checker } = scope;
  let current = typeNode;
  for (;;) {
    if (ts.isParenthesizedTypeNode(current)) {
      current = current.type;
      continue;
    }
    if (unwrapNullish && ts.isUnionTypeNode(current)) {
      const nonNullish = current.types.filter((branch) => {
        const branchType = checker.getTypeFromTypeNode(branch);
        return (branchType.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) === 0;
      });
      const only = nonNullish[0];
      if (nonNullish.length === 1 && only !== undefined) {
        current = only;
        continue;
      }
    }
    return current;
  }
}

/**
 * Classifies one constructor parameter into its runtime DI token (`ParamToken`),
 * recording any needed `import type` promotion and cross-file read dependencies.
 */
export function resolveParameterToken(
  scope: DiScope,
  param: ts.ParameterDeclaration,
  promoter: ImportTypePromoter,
): ParamToken {
  const { ts, checker, core, file } = scope;

  // `@Inject(...)` owns the token at runtime.
  if (findDiDecorator(scope, param, 'Inject') !== undefined) {
    return { kind: 'undefined' };
  }

  if (param.type === undefined) {
    return { kind: 'undefined' };
  }

  const isOptional =
    findDiDecorator(scope, param, 'Optional') !== undefined
    || param.questionToken !== undefined
    || param.initializer !== undefined;

  const effectiveNode = unwrapNullishTypeNode(scope, param.type, isOptional);
  const rawType = checker.getTypeFromTypeNode(effectiveNode);
  const effectiveType = isOptional ? unwrapNullishType(ts, rawType) : rawType;

  if (isPrimitiveType(ts, checker, effectiveType)) {
    return { kind: 'undefined' };
  }

  // Track alias chain when written as a type reference.
  const refNode = ts.isTypeReferenceNode(effectiveNode) ? effectiveNode : undefined;
  if (refNode !== undefined) {
    core.readAliasChain(refNode.typeName);
  }

  // 1. Concrete class type?
  const classSym = nonSyntheticSymbol(resolveSymbol(checker, effectiveType.getSymbol()));
  if (classSym !== undefined && isClassSymbol(ts, classSym) && !isBuiltinValueSymbol(classSym)) {
    for (const decl of classSym.declarations ?? []) {
      core.readWrittenIn(decl);
    }

    const typeArgs = explicitTypeArguments(ts, checker, effectiveType, classSym);
    const isGenericInstantiation =
      typeArgs.length > 0 || (refNode?.typeArguments !== undefined && refNode.typeArguments.length > 0);

    // Only promote in-scope class reference when it resolves directly to `classSym` without crossing an `export type` barrel.
    const refResolved = refNode !== undefined ? resolvedSymbolAt(checker, refNode.typeName) : undefined;
    const directClassRef = refNode !== undefined && refResolved === classSym ? refNode.typeName : undefined;

    let classExpression: string | undefined;
    if (directClassRef !== undefined && !hasTypeOnlyExportHop(ts, checker, directClassRef)) {
      promoter.promoteEntityName(directClassRef);
      classExpression = directClassRef.getText(file);
    } else {
      classExpression = importClassValueFromDecl(scope, param, classSym);
    }

    if (isGenericInstantiation) {
      const key = formatTypeIdKey(scope, effectiveType, classSym);
      return classExpression !== undefined
        ? { kind: 'type-id', key, baseClassExpression: classExpression }
        : { kind: 'type-id', key };
    }

    if (classExpression !== undefined) {
      return { kind: 'class-value', expression: classExpression };
    }

    // Class is unexported/inaccessible: fall back to TypeId.
    return { kind: 'type-id', key: formatTypeIdKey(scope, effectiveType, classSym) };
  }

  // 2. Named interface or type alias token (non-primitive, non-built-in)?
  const namedSym = resolveCanonicalTokenSymbol(scope, effectiveType, effectiveNode);
  if (namedSym !== undefined && !isBuiltinValueSymbol(namedSym)) {
    const declarations = namedSym.declarations ?? [];
    const isNamedUserType = declarations.some(
      (decl) =>
        !isDefaultLibDeclaration(decl)
        && (ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl)),
    );
    if (isNamedUserType) {
      for (const decl of declarations) {
        core.readWrittenIn(decl);
      }
      return { kind: 'type-id', key: formatTypeIdKey(scope, effectiveType, namedSym) };
    }
  }

  return { kind: 'undefined' };
}

/** Result of resolving the type argument `T` in `bind<T>(Impl)`. */
type BindTypeResolution =
  | { readonly kind: 'class-value'; readonly expression: string }
  | { readonly kind: 'valid'; readonly key: string; readonly baseClassExpression?: string }
  | { readonly kind: 'invalid'; readonly reason: string };

/** Validates and resolves the single type argument of `bind<T>(Impl)`. */
export function resolveBindTypeArgument(
  scope: DiScope,
  call: ts.CallExpression,
  promoter: ImportTypePromoter,
): BindTypeResolution {
  const { ts, checker, core, file } = scope;
  const firstTypeArg = call.typeArguments?.[0];
  if (call.typeArguments === undefined || call.typeArguments.length !== 1 || firstTypeArg === undefined) {
    return { kind: 'invalid', reason: 'bind<T>(Impl) requires a single named type argument T.' };
  }

  let typeNode = firstTypeArg;
  while (ts.isParenthesizedTypeNode(typeNode)) typeNode = typeNode.type;

  if (!ts.isTypeReferenceNode(typeNode)) {
    return {
      kind: 'invalid',
      reason: `bind<${typeNode.getText(file)}>(...) requires a named interface, class, or type alias as its type argument.`,
    };
  }

  const type = checker.getTypeFromTypeNode(typeNode);
  const resolvedSym = resolveCanonicalTokenSymbol(scope, type, typeNode);

  if (resolvedSym === undefined || isPrimitiveType(ts, checker, type) || isBuiltinValueSymbol(resolvedSym)) {
    return {
      kind: 'invalid',
      reason: `bind<${typeNode.getText(file)}>(...) requires a named interface, class, or type alias as its type argument.`,
    };
  }

  const declarations = resolvedSym.declarations ?? [];
  const hasNamedDecl = declarations.some(
    (decl) =>
      ts.isInterfaceDeclaration(decl)
      || ts.isClassDeclaration(decl)
      || ts.isTypeAliasDeclaration(decl),
  );
  if (!hasNamedDecl) {
    return {
      kind: 'invalid',
      reason: `bind<${typeNode.getText(file)}>(...) requires a named interface, class, or type alias as its type argument.`,
    };
  }

  core.readAliasChain(typeNode.typeName);
  for (const decl of declarations) {
    core.readWrittenIn(decl);
  }

  if (isClassSymbol(ts, resolvedSym)) {
    const isGeneric = explicitTypeArguments(ts, checker, type, resolvedSym).length > 0 || (typeNode.typeArguments?.length ?? 0) > 0;
    const refResolved = resolvedSymbolAt(checker, typeNode.typeName);
    const directClassRef = refResolved === resolvedSym ? typeNode.typeName : undefined;

    let classExpression: string | undefined;
    if (directClassRef !== undefined && !hasTypeOnlyExportHop(ts, checker, directClassRef)) {
      promoter.promoteEntityName(directClassRef);
      classExpression = directClassRef.getText(file);
    } else {
      classExpression = importClassValueFromDecl(scope, call, resolvedSym);
    }

    if (!isGeneric && classExpression !== undefined) {
      return { kind: 'class-value', expression: classExpression };
    }

    const key = formatTypeIdKey(scope, type, resolvedSym);
    return classExpression !== undefined
      ? { kind: 'valid', key, baseClassExpression: classExpression }
      : { kind: 'valid', key };
  }

  return { kind: 'valid', key: formatTypeIdKey(scope, type, resolvedSym) };
}
