// Transitive class/interface walking, deterministic TypeId key formatting, constructor parameter
// token resolution, and deduplicated `import type` promotion for the @hyperts/di Golem plugin.
import fs from 'node:fs';
import path from 'node:path';
import type * as ts from '@exprtlabs/golem/internal/ts';
import { canonicalPath } from '@exprtlabs/golem/internal/plan-support';
import { REWRITE_IMPORT_PREFIX, type RewriteEdit } from '@exprtlabs/golem/rewrite';
import { resolveSymbol, resolvedSymbolAt } from '@exprtlabs/golem/internal/type-analysis';
import {
  findConstructorParamCount,
  findDiDecorator,
  findExplicitConstructor,
  hasDeclareModifier,
  hasTargetClassDecorator,
  matchLifecycleInterface,
  owningPackageInfo,
  type DiScope,
  type LifecycleInterfaceName,
  type OwningPackageInfo,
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

/** Whether `symbol` is a user-declared named token (interface, type alias, or optionally class), excluding built-ins and default lib declarations. */
function isUserNamedTokenSymbol(ts: DiScope['ts'], symbol: ts.Symbol, allowClass: boolean): boolean {
  if (isBuiltinValueSymbol(symbol)) return false;
  const declarations = symbol.declarations ?? [];
  if (declarations.length === 0 || declarations.every(isDefaultLibDeclaration)) return false;
  if (allowClass && isClassSymbol(ts, symbol)) return true;
  return declarations.some(
    (decl) =>
      !isDefaultLibDeclaration(decl)
      && (ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl) || (allowClass && ts.isClassLike(decl))),
  );
}

/** Formal-to-actual type parameter substitution map propagated down class/interface heritage chains. */
type TypeSubst = ReadonlyMap<ts.Type, ts.Type>;
const EMPTY_TYPE_SUBST: TypeSubst = new Map();

function applyTypeSubst(type: ts.Type, subst: TypeSubst): ts.Type {
  let current = type;
  for (let hops = 0; hops < 8; hops += 1) {
    const mapped = subst.get(current);
    if (mapped === undefined || mapped === current) break;
    current = mapped;
  }
  return current;
}

function declarationTypeParameters(
  ts: DiScope['ts'],
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
): readonly { readonly paramType: ts.Type; readonly defaultNode?: ts.TypeNode }[] {
  for (const decl of symbol.declarations ?? []) {
    if (
      (ts.isClassLike(decl) || ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl))
      && decl.typeParameters !== undefined
      && decl.typeParameters.length > 0
    ) {
      return decl.typeParameters.map((tp) => {
        const defaultNode = ts.typeParameterDefault(tp);
        return {
          paramType: checker.getTypeAtLocation(tp),
          ...(defaultNode !== undefined ? { defaultNode } : {}),
        };
      });
    }
  }
  return [];
}

function composeTypeSubst(
  ts: DiScope['ts'],
  checker: ts.TypeChecker,
  targetSym: ts.Symbol | undefined,
  instantiatedType: ts.Type,
  parentSubst: TypeSubst,
): TypeSubst {
  if (targetSym === undefined) return parentSubst;
  const formals = declarationTypeParameters(ts, checker, targetSym);
  if (formals.length === 0) return parentSubst;
  const actuals = explicitTypeArguments(ts, checker, instantiatedType, targetSym);
  const next = new Map<ts.Type, ts.Type>(parentSubst);
  for (let i = 0; i < formals.length; i += 1) {
    const formal = formals[i];
    if (formal === undefined) continue;
    const actual = actuals[i];
    if (actual !== undefined) {
      next.set(formal.paramType, applyTypeSubst(actual, parentSubst));
    } else if (formal.defaultNode !== undefined) {
      next.set(formal.paramType, applyTypeSubst(checker.getTypeFromTypeNode(formal.defaultNode), next));
    }
  }
  return next;
}

/** Whether `type` (after `subst`) transitively contains any unbound non-`this` `TypeParameter`. */
function containsUnboundTypeParameter(
  scope: DiScope,
  type: ts.Type,
  subst: TypeSubst = EMPTY_TYPE_SUBST,
  seen: Set<ts.Type> = new Set(),
): boolean {
  const { ts, checker, file } = scope;
  const effective = applyTypeSubst(type, subst);
  if ((effective.flags & ts.TypeFlags.TypeParameter) !== 0 && checker.typeToString(effective) !== 'this') {
    return true;
  }
  if (seen.has(effective)) return false;
  seen.add(effective);
  if (effective.isUnion() || effective.isIntersection()) {
    for (const member of effective.types) {
      if (containsUnboundTypeParameter(scope, member, subst, seen)) return true;
    }
    return false;
  }
  for (const arg of effective.aliasTypeArguments ?? []) {
    if ((arg.flags & ts.TypeFlags.TypeParameter) !== 0 && checker.typeToString(arg) === 'this') continue;
    if (containsUnboundTypeParameter(scope, arg, subst, seen)) return true;
  }
  for (const arg of checker.getTypeArguments(effective)) {
    if ((arg.flags & ts.TypeFlags.TypeParameter) !== 0 && checker.typeToString(arg) === 'this') continue;
    if (containsUnboundTypeParameter(scope, arg, subst, seen)) return true;
  }
  if ((effective.flags & ts.TypeFlags.Object) !== 0) {
    const sym = effective.getSymbol();
    const symName = sym?.getName();
    const isAnonymousOrCallable = sym === undefined || symName === '__type' || symName === '__function';
    if (isAnonymousOrCallable) {
      for (const prop of checker.getPropertiesOfType(effective)) {
        const propLoc = prop.valueDeclaration ?? prop.declarations?.[0] ?? file;
        const propType = checker.getTypeOfSymbolAtLocation(prop, propLoc);
        if (containsUnboundTypeParameter(scope, propType, subst, seen)) return true;
      }
      for (const sig of [...effective.getCallSignatures(), ...effective.getConstructSignatures()]) {
        for (const p of sig.parameters) {
          const pLoc = p.valueDeclaration ?? p.declarations?.[0] ?? file;
          if (containsUnboundTypeParameter(scope, checker.getTypeOfSymbolAtLocation(p, pLoc), subst, seen)) {
            return true;
          }
        }
        if (containsUnboundTypeParameter(scope, checker.getReturnTypeOfSignature(sig), subst, seen)) {
          return true;
        }
      }
      for (const info of checker.getIndexInfosOfType(effective)) {
        if (containsUnboundTypeParameter(scope, info.keyType, subst, seen) || containsUnboundTypeParameter(scope, info.valueType, subst, seen)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Whether `declFile` belongs to an external package (`node_modules`, outside `root`, or a different owning `package.json`). */
function isExternalDeclarationFile(
  checker: ts.TypeChecker,
  declFile: ts.SourceFile,
  scopeFile: ts.SourceFile,
  root: string,
): boolean {
  const canonDecl = canonicalPath(declFile.fileName);
  const canonRoot = canonicalPath(root);
  const relFromRoot = path.relative(canonRoot, canonDecl).replace(/\\/g, '/');
  const normalizedDecl = canonDecl.replace(/\\/g, '/');
  if (
    normalizedDecl.includes('/node_modules/')
    || relFromRoot === '..'
    || relFromRoot.startsWith('../')
    || path.isAbsolute(relFromRoot)
  ) {
    return true;
  }
  const declPkg = owningPackageInfo(checker, canonDecl);
  const filePkg = owningPackageInfo(checker, canonicalPath(scopeFile.fileName));
  return declPkg !== undefined && filePkg !== undefined && canonicalPath(declPkg.root) !== canonicalPath(filePkg.root);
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
  subst: TypeSubst = EMPTY_TYPE_SUBST,
  seen: Set<ts.Type> = new Set(),
): string {
  const { checker, root } = scope;
  const effectiveType = applyTypeSubst(type, subst);
  const decl = symbol.declarations?.[0];
  let baseKey = symbol.getName();
  if (decl !== undefined) {
    const qualifiedName = qualifiedDeclarationName(scope.ts, decl, symbol.getName());
    const declFile = canonicalPath(decl.getSourceFile().fileName);
    const isExternal = isExternalDeclarationFile(checker, decl.getSourceFile(), scope.file, root);
    const pkgInfo = isExternal ? owningPackageInfo(checker, declFile) : undefined;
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

  if (seen.has(effectiveType)) return baseKey;
  const typeArgs = explicitTypeArguments(scope.ts, checker, effectiveType, symbol);
  if (typeArgs.length === 0) return baseKey;

  const nextSeen = new Set(seen);
  nextSeen.add(effectiveType);
  const formattedArgs = typeArgs.map((arg) => formatTypeArgument(scope, arg, subst, nextSeen));
  return `${baseKey}<${formattedArgs.join(',')}>`;
}

function formatTypeArgument(
  scope: DiScope,
  type: ts.Type,
  subst: TypeSubst,
  seen: Set<ts.Type>,
): string {
  const { ts, checker } = scope;
  const effective = applyTypeSubst(type, subst);
  if (isPrimitiveType(ts, checker, effective)) return checker.typeToString(effective);
  const sym = resolveCanonicalTokenSymbol(scope, effective, undefined);
  if (sym === undefined || isBuiltinValueSymbol(sym)) return checker.typeToString(effective);
  const decl = sym.declarations?.[0];
  if (decl === undefined || isDefaultLibDeclaration(decl)) return checker.typeToString(effective);
  return formatTypeIdKey(scope, effective, sym, subst, seen);
}

/** A token discovered by pure hierarchy walking before any file-level import mutations occur. */
export type ProvidedToken =
  | { readonly kind: 'lifecycle'; readonly hookName: LifecycleInterfaceName }
  | {
      readonly kind: 'implemented-class';
      readonly symbol: ts.Symbol;
      readonly directHeritageExpr?: ts.Expression;
      readonly fallbackKey: string;
    }
  | { readonly kind: 'type-id'; readonly key: string };

/** A resolved token ready to emit in `provides: [...]`. */
export type ResolvedProvidedToken =
  | { readonly kind: 'lifecycle'; readonly hookName: LifecycleInterfaceName }
  | { readonly kind: 'class-value'; readonly expression: string }
  | { readonly kind: 'type-id'; readonly key: string };

/** Result of walking a class's full transitive superclass chain and implemented interfaces. */
interface ClassHierarchyInfo {
  readonly isDiTarget: boolean;
  readonly lifecycleInterfaces: ReadonlySet<LifecycleInterfaceName>;
  readonly provides: readonly ProvidedToken[];
  readonly effectiveConstructorParamCount: number;
  readonly undecoratedAncestors: readonly ts.ClassLikeDeclaration[];
}

/** Extracts the leftmost/qualified text of a heritage expression (`RealService`, `Ns.RealService`) as an `EntityName`-compatible target or `undefined`. */
function heritageEntityReference(
  ts: DiScope['ts'],
  expr: ts.Expression | undefined,
): { readonly leftmost: ts.Identifier; readonly segments: readonly string[]; readonly node: ts.Node } | undefined {
  if (expr === undefined) return undefined;
  const parts: string[] = [];
  let current: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(current)) {
    parts.push(current.name.text);
    current = current.expression;
  }
  if (!ts.isIdentifier(current)) return undefined;
  parts.push(current.text);
  parts.reverse();
  return { leftmost: current, segments: parts, node: expr };
}

/**
 * Resolves a lazy `'implemented-class'` provided token to a runtime class constructor expression
 * (promoting `import type` or scheduling a deduplicated value import) or falls back to its `TypeId` key.
 * Must only be called after `hasManualDescribeClassCall`, `isDiTarget`, and anonymous-class guards pass.
 */
export function resolveImplementedClassToken(
  scope: DiScope,
  anchorNode: ts.Node,
  token: Extract<ProvidedToken, { readonly kind: 'implemented-class' }>,
  promoter: ImportTypePromoter,
  valueImports: ValueImportTracker,
): Exclude<ResolvedProvidedToken, { readonly kind: 'lifecycle' }> {
  const { ts, checker } = scope;
  const directRef = heritageEntityReference(ts, token.directHeritageExpr);
  let classExpression: string | undefined;
  if (
    directRef !== undefined
    && resolvedSymbolAt(checker, directRef.node) === token.symbol
    && !hasTypeOnlyExportHopBySegments(ts, checker, directRef.leftmost, directRef.segments)
  ) {
    promoter.promoteIdentifier(directRef.leftmost);
    classExpression = directRef.segments.join('.');
  } else {
    classExpression = importClassValueFromDecl(scope, anchorNode, token.symbol, valueImports);
  }
  return classExpression !== undefined
    ? { kind: 'class-value', expression: classExpression }
    : { kind: 'type-id', key: token.fallbackKey };
}

/**
 * Walks `cls`, every transitive `extends` superclass, and every `implements` interface
 * (plus its transitive `extends` interfaces), propagating generic type-parameter substitutions
 * and recording cross-file dependencies via `core.readWrittenIn`.
 * Pure with respect to `ImportTypePromoter` and `ValueImportTracker`.
 */
export function collectClassHierarchy(
  scope: DiScope,
  cls: ts.ClassDeclaration,
): ClassHierarchyInfo {
  const { ts, checker, core } = scope;
  const visitedClasses = new Set<ts.ClassLikeDeclaration>();
  const classChain: Array<{ readonly decl: ts.ClassLikeDeclaration; readonly subst: TypeSubst }> = [];

  const heritageTargetNode = (entry: ts.ExpressionWithTypeArguments): ts.Expression | undefined => entry.expression;

  const walkClass = (current: ts.ClassLikeDeclaration, currentSubst: TypeSubst): void => {
    if (visitedClasses.has(current)) return;
    visitedClasses.add(current);
    classChain.push({ decl: current, subst: currentSubst });
    core.readWrittenIn(current);

    // 1. Walk via checker.getBaseTypes on the class's declared type (preserving instantiated type arguments).
    const sym = current.name ? checker.getSymbolAtLocation(current.name) : undefined;
    if (sym !== undefined) {
      const declaredType = checker.getDeclaredTypeOfSymbol(sym);
      for (const baseType of checker.getBaseTypes(declaredType)) {
        const baseSym = resolveSymbol(checker, baseType.getSymbol());
        const nextSubst = composeTypeSubst(ts, checker, baseSym, baseType, currentSubst);
        for (const decl of baseSym?.declarations ?? []) {
          if (ts.isClassLike(decl)) walkClass(decl, nextSubst);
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
        const nextSubst = composeTypeSubst(ts, checker, baseSym, baseType, currentSubst);
        for (const decl of baseSym?.declarations ?? []) {
          if (ts.isClassLike(decl)) walkClass(decl, nextSubst);
        }
      }
    }
  };

  walkClass(cls, EMPTY_TYPE_SUBST);

  const lifecycleInterfaces = new Set<LifecycleInterfaceName>();
  const provides: ProvidedToken[] = [];
  const seenLifecycle = new Set<LifecycleInterfaceName>();
  const seenTypeKeys = new Set<string>();
  const visitedInterfaceKeys = new Set<string>();

  const walkInterface = (
    ifaceType: ts.Type,
    sym: ts.Symbol | undefined,
    subst: TypeSubst,
    directHeritageExpr?: ts.Expression,
  ): void => {
    const effectiveType = applyTypeSubst(ifaceType, subst);
    const resolved = nonSyntheticSymbol(resolveSymbol(checker, sym ?? effectiveType.aliasSymbol ?? effectiveType.getSymbol()));
    if (resolved === undefined) return;

    const visitKey = formatTypeIdKey(scope, effectiveType, resolved, subst);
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
    } else if (
      isUserNamedTokenSymbol(ts, resolved, true)
      && !containsUnboundTypeParameter(scope, effectiveType, subst)
    ) {
      // Defer runtime class-token import resolution for `class Fake implements RealService` until
      // `visitClass` confirms this class will actually emit a `describeClass(...)` call.
      const isNonGenericClass =
        isClassSymbol(ts, resolved)
        && explicitTypeArguments(ts, checker, effectiveType, resolved).length === 0;
      if (isNonGenericClass) {
        const localHeritageExpr =
          directHeritageExpr !== undefined && directHeritageExpr.getSourceFile() === scope.file
            ? directHeritageExpr
            : undefined;
        provides.push({
          kind: 'implemented-class',
          symbol: resolved,
          ...(localHeritageExpr !== undefined ? { directHeritageExpr: localHeritageExpr } : {}),
          fallbackKey: visitKey,
        });
      } else if (!seenTypeKeys.has(visitKey)) {
        seenTypeKeys.add(visitKey);
        provides.push({ kind: 'type-id', key: visitKey });
      }
    }

    const nextIfaceSubst = composeTypeSubst(ts, checker, resolved, effectiveType, subst);

    // Walk transitive base interfaces via checker.getBaseTypes (preserves instantiated generic type arguments).
    const baseTypes = checker.getBaseTypes(effectiveType);
    for (const baseType of baseTypes) {
      walkInterface(baseType, resolveHeritageInterfaceSymbol(ts, checker, baseType, undefined), nextIfaceSubst);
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
            walkInterface(baseType, baseSym, nextIfaceSubst);
          }
        }
      }
    }
  };

  for (const { decl: current, subst: currentSubst } of classChain) {
    for (const clause of current.heritageClauses ?? []) {
      if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
        // Generic base class instantiations (e.g. `extends BaseRepo<User>`) also provide their concrete TypeId token.
        for (const base of clause.types) {
          const baseType = checker.getTypeAtLocation(base);
          if (explicitTypeArguments(ts, checker, baseType).length === 0) continue;
          if (containsUnboundTypeParameter(scope, baseType, currentSubst)) continue;
          const target = heritageTargetNode(base);
          const baseSym = nonSyntheticSymbol(resolveSymbol(checker, baseType.getSymbol() ?? (target !== undefined ? resolvedSymbolAt(checker, target) : undefined)));
          if (baseSym !== undefined && isClassSymbol(ts, baseSym) && isUserNamedTokenSymbol(ts, baseSym, true)) {
            const key = formatTypeIdKey(scope, baseType, baseSym, currentSubst);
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
        walkInterface(ifaceType, ifaceSym, currentSubst, current === cls ? target : undefined);
      }
    }
  }

  const anyClassDecorated = classChain.some(({ decl: current }) => hasTargetClassDecorator(scope, current));
  const isDiTarget = anyClassDecorated || lifecycleInterfaces.size > 0;
  const undecoratedAncestors = classChain
    .slice(1)
    .map((entry) => entry.decl)
    .filter((ancestor) => !hasTargetClassDecorator(scope, ancestor));

  let effectiveConstructorParamCount: number | undefined;
  for (const { decl: current } of classChain) {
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
    undecoratedAncestors,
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
    this.promoteIdentifier(leftmostIdentifier(this.#scope.ts, entityName));
  }

  /** Promotes the local import binding for `ident` to a runtime value import if it is type-only. */
  promoteIdentifier(ident: ts.Identifier): void {
    const { ts, checker, file } = this.#scope;
    const localSymbol = checker.getSymbolAtLocation(ident);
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
      const clauseEdit = removeLeadingTypeKeyword(ts, file, clause.getStart(file), clause.end);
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
      const specEdit = removeLeadingTypeKeyword(ts, file, specifier.getStart(file), specifier.end);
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

/** Removes a leading `type` modifier keyword via TypeScript's own token scanner (zero regexes over TS syntax). */
function removeLeadingTypeKeyword(
  ts: DiScope['ts'],
  file: ts.SourceFile,
  start: number,
  end: number,
): RewriteEdit | undefined {
  const scanner = ts.createScanner(true, file.text, start, end - start);
  if (scanner.scan() !== ts.SyntaxKind.TypeKeyword) return undefined;
  const tokenStart = scanner.getTokenStart();
  let cutEnd = scanner.getTokenEnd();
  while (cutEnd < end && (file.text[cutEnd] === ' ' || file.text[cutEnd] === '\t')) {
    cutEnd += 1;
  }
  return {
    start: tokenStart,
    end: cutEnd,
    expect: file.text.slice(tokenStart, cutEnd),
    text: '',
  };
}

function isExportSpecifierTypeOnly(ts: DiScope['ts'], spec: ts.ExportSpecifier): boolean {
  if ('isTypeOnly' in spec && typeof spec.isTypeOnly === 'boolean') {
    return spec.isTypeOnly;
  }
  const text = spec.getText(spec.getSourceFile());
  const scanner = ts.createScanner(true, text);
  if (scanner.scan() !== ts.SyntaxKind.TypeKeyword) return false;
  scanner.scan();
  const secondStart = scanner.getTokenStart();
  if (secondStart >= text.length) return false;
  return text.slice(secondStart, scanner.getTokenEnd()) !== 'as';
}

function isExportDeclarationTypeOnly(ts: DiScope['ts'], decl: ts.ExportDeclaration): boolean {
  if ('isTypeOnly' in decl && typeof decl.isTypeOnly === 'boolean') {
    return decl.isTypeOnly;
  }
  const scanner = ts.createScanner(true, decl.getText(decl.getSourceFile()));
  return scanner.scan() === ts.SyntaxKind.ExportKeyword && scanner.scan() === ts.SyntaxKind.TypeKeyword;
}

const LINE_BREAKS = '\r\n\u2028\u2029';
const JSX_PRAGMA_TAGS = ['@jsxImportSource', '@jsxRuntime', '@jsxFrag', '@jsx'] as const;

function afterLineBreak(text: string, at: number): number | undefined {
  if (at >= text.length || !LINE_BREAKS.includes(text.charAt(at))) return undefined;
  return text.startsWith('\r\n', at) ? at + 2 : at + 1;
}

function directiveEnd(ts: DiScope['ts'], text: string, end: number): number {
  const trailing = ts.getTrailingCommentRanges(text, end);
  let at = trailing?.at(-1)?.end ?? end;
  while (text.charAt(at) === ' ' || text.charAt(at) === '\t') at += 1;
  return at >= text.length ? at : (afterLineBreak(text, at) ?? end);
}

function isWordChar(ch: string): boolean {
  if (ch.length === 0) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function hasJsxPragma(comment: string): boolean {
  for (const tag of JSX_PRAGMA_TAGS) {
    let from = 0;
    for (;;) {
      const idx = comment.indexOf(tag, from);
      if (idx === -1) break;
      if (!isWordChar(comment.charAt(idx + tag.length))) return true;
      from = idx + tag.length;
    }
  }
  return false;
}

function isFilePragma(comment: string): boolean {
  if (comment.startsWith('///') && comment.slice(3).trimStart().startsWith('<')) return true;
  if (comment.startsWith('//') && comment.slice(2).trimStart().startsWith('@ts-')) return true;
  return hasJsxPragma(comment);
}

/**
 * Computes the insertion offset for generated imports: after any leading `#!` shebang,
 * leading string-literal directive prologue (`'use strict'`, `'use client'`, ...), and
 * leading file pragmas (`/// <reference ... />`, `// @ts-...`, `@jsx...`).
 */
function importInsertOffset(ts: DiScope['ts'], file: ts.SourceFile): number {
  const { text } = file;
  let offset = 0;
  if (text.startsWith('#!')) {
    let end = 2;
    while (end < text.length && afterLineBreak(text, end) === undefined) end += 1;
    offset = afterLineBreak(text, end) ?? text.length;
  }
  for (const statement of file.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    offset = directiveEnd(ts, text, statement.end);
  }
  if (offset === 0 || LINE_BREAKS.includes(text.charAt(offset - 1))) {
    const leading = ts.getLeadingCommentRanges(text, offset === 0 ? 0 : offset - 1) ?? [];
    const last = leading.filter((range) => isFilePragma(text.slice(range.pos, range.end))).at(-1);
    if (last !== undefined) {
      let at = last.end;
      while (text.charAt(at) === ' ' || text.charAt(at) === '\t') at += 1;
      offset = afterLineBreak(text, at) ?? last.end;
    }
  }
  return offset;
}

/**
 * Tracks cross-module class/namespace value imports emitted for one file using dedicated
 * `__golem_di_<n>_<name>` aliases inserted at `importInsertOffset`, so user class imports never
 * collide with Golem Core's `scan.imports` (`RUNM1069`) or disrupt shebangs/directives/pragmas.
 */
export class ValueImportTracker {
  readonly #scope: DiScope;
  readonly #aliasedByKey = new Map<string, string>();
  readonly #extraImportLines: string[] = [];
  #counter = 0;

  constructor(scope: DiScope) {
    this.#scope = scope;
  }

  importValue(exportedName: string, specifier: string): string {
    const pairKey = `${specifier}\0${exportedName}`;
    const existingAlias = this.#aliasedByKey.get(pairKey);
    if (existingAlias !== undefined) return existingAlias;
    this.#counter += 1;
    const alias = `${REWRITE_IMPORT_PREFIX}di_${this.#counter}_${exportedName}`;
    this.#aliasedByKey.set(pairKey, alias);
    this.#extraImportLines.push(`import { ${exportedName} as ${alias} } from ${JSON.stringify(specifier)};`);
    return alias;
  }

  toEdits(): RewriteEdit[] {
    if (this.#extraImportLines.length === 0) return [];
    const at = importInsertOffset(this.#scope.ts, this.#scope.file);
    const prefix = at > 0 && !LINE_BREAKS.includes(this.#scope.file.text.charAt(at - 1)) ? '\n' : '';
    return [{ start: at, end: at, expect: '', text: `${prefix}${this.#extraImportLines.join('\n')}\n` }];
  }
}

function entityNameSegments(ts: DiScope['ts'], name: ts.EntityName): string[] {
  const parts: string[] = [];
  let current: ts.EntityName = name;
  while (ts.isQualifiedName(current)) {
    parts.push(current.right.text);
    current = current.left;
  }
  parts.push(current.text);
  parts.reverse();
  return parts;
}

/**
 * Checks whether `entityName` crosses any `export type { ... }` / `export { type ... }` / `export type *`
 * barrel re-export hop between the current file and the class's declaring module.
 */
function hasTypeOnlyExportHop(ts: DiScope['ts'], checker: ts.TypeChecker, entityName: ts.EntityName): boolean {
  return hasTypeOnlyExportHopBySegments(ts, checker, leftmostIdentifier(ts, entityName), entityNameSegments(ts, entityName));
}

function hasTypeOnlyExportHopBySegments(
  ts: DiScope['ts'],
  checker: ts.TypeChecker,
  leftmost: ts.Identifier,
  segments: readonly string[],
): boolean {
  const localSym = checker.getSymbolAtLocation(leftmost);
  if (localSym === undefined) return false;

  const checkModuleExport = (
    moduleSpecifier: ts.Expression,
    exportName: string,
    tailSegments: readonly string[],
    visited: Set<string>,
  ): boolean => {
    const modSym = checker.getSymbolAtLocation(moduleSpecifier);
    if (modSym === undefined) return false;
    const modFile = modSym.declarations?.[0]?.getSourceFile();
    const visitKey = `${modFile?.fileName ?? moduleSpecifier.getText()}:${exportName}:${tailSegments.join('.')}`;
    if (visited.has(visitKey)) return false;
    visited.add(visitKey);

    const exported = checker.tryGetMemberInModuleExports(exportName, modSym);
    if (exported !== undefined) {
      for (const decl of exported.declarations ?? []) {
        if (ts.isExportSpecifier(decl)) {
          if (isExportSpecifierTypeOnly(ts, decl)) return true;
          const namedExports = decl.parent;
          const exportDecl = ts.isNamedExports(namedExports) ? namedExports.parent : undefined;
          if (exportDecl !== undefined && ts.isExportDeclaration(exportDecl)) {
            if (isExportDeclarationTypeOnly(ts, exportDecl)) return true;
            if (exportDecl.moduleSpecifier !== undefined) {
              const targetName = decl.propertyName?.text ?? decl.name.text;
              if (checkModuleExport(exportDecl.moduleSpecifier, targetName, tailSegments, visited)) return true;
            }
          }
        } else if (ts.isNamespaceExport(decl)) {
          const exportDecl = decl.parent;
          if (exportDecl !== undefined && ts.isExportDeclaration(exportDecl)) {
            if (isExportDeclarationTypeOnly(ts, exportDecl)) return true;
            if (exportDecl.moduleSpecifier !== undefined && tailSegments.length > 0) {
              const [nextSeg, ...rest] = tailSegments;
              if (nextSeg !== undefined && checkModuleExport(exportDecl.moduleSpecifier, nextSeg, rest, visited)) {
                return true;
              }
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
          if (isExportDeclarationTypeOnly(ts, stmt)) return true;
          if (checkModuleExport(stmt.moduleSpecifier, exportName, tailSegments, visited)) return true;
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
        if (checkModuleExport(importDecl.moduleSpecifier, importedName, segments.slice(1), new Set())) return true;
      }
    } else if (ts.isImportClause(decl) && ts.isImportDeclaration(decl.parent)) {
      if (checkModuleExport(decl.parent.moduleSpecifier, 'default', segments.slice(1), new Set())) return true;
    } else if (ts.isNamespaceImport(decl) && segments.length > 1) {
      const clause = decl.parent;
      const importDecl = ts.isImportClause(clause) ? clause.parent : undefined;
      const nextSeg = segments[1];
      if (importDecl !== undefined && ts.isImportDeclaration(importDecl) && nextSeg !== undefined) {
        if (checkModuleExport(importDecl.moduleSpecifier, nextSeg, segments.slice(2), new Set())) return true;
      }
    }
  }
  return false;
}

const EXPORT_IMPORT_CONDITIONS: ReadonlySet<string> = new Set(['types', 'import', 'node', 'default']);
const EXPORT_RUNTIME_CONDITIONS: ReadonlySet<string> = new Set(['import', 'node', 'default']);
const EXPORT_SOURCE_CONDITIONS: ReadonlySet<string> = new Set(['source', 'types', 'import', 'node', 'default']);

function matchSingleStarPattern(pattern: string, value: string): string | undefined {
  const star = pattern.indexOf('*');
  if (star === -1 || star !== pattern.lastIndexOf('*')) return undefined;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (value.length < prefix.length + suffix.length) return undefined;
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return undefined;
  return value.slice(prefix.length, value.length - suffix.length);
}

function matchRepeatedStar(pattern: string, value: string): string | undefined {
  const parts = pattern.split('*');
  const stars = parts.length - 1;
  if (stars === 0) return value === pattern ? '' : undefined;
  const remaining = value.length - (pattern.length - stars);
  if (remaining < 0 || remaining % stars !== 0) return undefined;
  const captureLen = remaining / stars;
  const capture = value.slice(parts[0]?.length ?? 0, (parts[0]?.length ?? 0) + captureLen);
  return parts.join(capture) === value ? capture : undefined;
}

function resolveExportTarget(target: unknown, capture: string | undefined, conditions: ReadonlySet<string>): string | null | undefined {
  if (target === null) return null;
  if (typeof target === 'string') {
    if (!target.startsWith('./')) return undefined;
    return capture === undefined ? target : target.replaceAll('*', capture);
  }
  if (Array.isArray(target)) {
    let excluded: null | undefined;
    for (const item of target) {
      const resolved = resolveExportTarget(item, capture, conditions);
      if (resolved === null) excluded = null;
      else if (resolved !== undefined) return resolved;
    }
    return excluded;
  }
  if (target !== null && typeof target === 'object') {
    for (const [cond, val] of Object.entries(target)) {
      if (!conditions.has(cond)) continue;
      const resolved = resolveExportTarget(val, capture, conditions);
      if (resolved !== undefined) return resolved;
    }
  }
  return undefined;
}

function resolveExportSubpath(
  map: Readonly<Record<string, unknown>>,
  subpath: string,
  conditions: ReadonlySet<string>,
): string | null | undefined {
  if (Object.hasOwn(map, subpath) && !subpath.includes('*')) {
    return resolveExportTarget(map[subpath], undefined, conditions);
  }
  let best: { readonly key: string; readonly base: string; readonly capture: string } | undefined;
  for (const key of Object.keys(map)) {
    const capture = matchSingleStarPattern(key, subpath);
    if (capture === undefined) continue;
    const base = key.slice(0, key.indexOf('*'));
    if (best !== undefined && (best.base.length > base.length || (best.base.length === base.length && best.key.length >= key.length))) {
      continue;
    }
    best = { key, base, capture };
  }
  return best !== undefined ? resolveExportTarget(map[best.key], best.capture, conditions) : undefined;
}

function collectExportTargetStrings(entry: unknown): string[] {
  if (typeof entry === 'string') return [entry];
  if (Array.isArray(entry)) return entry.flatMap(collectExportTargetStrings);
  if (entry !== null && typeof entry === 'object') return Object.values(entry).flatMap(collectExportTargetStrings);
  return [];
}

function toRuntimeRelPath(relPath: string): string {
  return relPath
    .replace(/\.d\.mts$|\.mts$/, '.mjs')
    .replace(/\.d\.cts$|\.cts$/, '.cjs')
    .replace(/\.d\.ts$|\.tsx?$/, '.js');
}

function exportRelCandidates(relPath: string): readonly string[] {
  const runtime = toRuntimeRelPath(relPath);
  return runtime === relPath ? [relPath] : [relPath, runtime];
}

/**
 * Resolves the public package import specifier reaching `declFileName` inside `pkgInfo`,
 * respecting Node `exports` subpath maps, `null` exclusions, and workspace `source` conditions.
 * Returns `undefined` if `pkgInfo.exports` seals `declFileName` off from public consumers.
 */
function resolveExternalPackageSpecifier(pkgInfo: OwningPackageInfo, declFileName: string): string | undefined {
  const relFile = path.relative(canonicalPath(pkgInfo.root), canonicalPath(declFileName)).replace(/\\/g, '/');
  if (relFile === '' || relFile === '..' || relFile.startsWith('../') || path.isAbsolute(relFile)) {
    return undefined;
  }
  const candidates = exportRelCandidates(relFile);

  if (pkgInfo.exports === undefined) {
    for (const entryField of [pkgInfo.types, pkgInfo.module, pkgInfo.main]) {
      if (entryField === undefined) continue;
      const norm = entryField.replace(/^\.\//, '');
      if (candidates.includes(norm) || candidates.includes(toRuntimeRelPath(norm))) {
        return pkgInfo.name;
      }
    }
    return `${pkgInfo.name}/${toRuntimeRelPath(relFile)}`;
  }
  if (pkgInfo.exports === null) return undefined;

  const map: Record<string, unknown> =
    typeof pkgInfo.exports === 'string'
    || Array.isArray(pkgInfo.exports)
    || (typeof pkgInfo.exports === 'object' && !Object.keys(pkgInfo.exports).some((k) => k.startsWith('.')))
      ? { '.': pkgInfo.exports }
      : (pkgInfo.exports as Record<string, unknown>);

  const isSourceTs = isNonDeclarationTsPath(relFile);
  for (const [key, entry] of Object.entries(map)) {
    for (const target of collectExportTargetStrings(entry)) {
      if (!target.startsWith('./')) continue;
      const normalized = target.slice(2);
      for (const candidate of candidates) {
        let subpath: string | undefined;
        if (!normalized.includes('*')) {
          if (normalized === candidate && !key.includes('*')) subpath = key;
        } else if (key.indexOf('*') !== -1 && key.indexOf('*') === key.lastIndexOf('*')) {
          const capture = matchRepeatedStar(normalized, candidate);
          if (capture !== undefined) subpath = key.replace('*', capture);
        }
        if (subpath === undefined) continue;
        const resolved = resolveExportSubpath(map, subpath, EXPORT_IMPORT_CONDITIONS);
        if (resolved !== null && resolved !== undefined && candidates.includes(resolved.slice(2))) {
          return subpath === '.' ? pkgInfo.name : `${pkgInfo.name}/${subpath.slice(2)}`;
        }
        if (resolved !== null && isSourceTs) {
          const srcResolved = resolveExportSubpath(map, subpath, EXPORT_SOURCE_CONDITIONS);
          if (srcResolved !== null && srcResolved !== undefined && candidates.includes(srcResolved.slice(2))) {
            return subpath === '.' ? pkgInfo.name : `${pkgInfo.name}/${subpath.slice(2)}`;
          }
        }
      }
    }
  }
  return undefined;
}

function resolveExistingEntryFile(baseDir: string, relSpecifier: string): string | undefined {
  const raw = path.resolve(baseDir, relSpecifier);
  const candidates: string[] = [raw];
  if (raw.endsWith('.js')) {
    const stem = raw.slice(0, -3);
    candidates.push(`${stem}.d.ts`, `${stem}.ts`, `${stem}.tsx`);
  } else if (raw.endsWith('.mjs')) {
    const stem = raw.slice(0, -4);
    candidates.push(`${stem}.d.mts`, `${stem}.mts`);
  } else if (raw.endsWith('.cjs')) {
    const stem = raw.slice(0, -4);
    candidates.push(`${stem}.d.cts`, `${stem}.cts`);
  } else if (!path.extname(raw)) {
    candidates.push(`${raw}.d.ts`, `${raw}.ts`, `${raw}.js`, path.join(raw, 'index.d.ts'), path.join(raw, 'index.ts'));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return canonicalPath(candidate);
  }
  return undefined;
}

interface ScannedToken {
  readonly kind: ts.SyntaxKind;
  readonly text: string;
}

function scanAllTokens(ts: DiScope['ts'], text: string): ScannedToken[] {
  const scanner = ts.createScanner(true, text);
  const tokens: ScannedToken[] = [];
  for (;;) {
    const kind = scanner.scan();
    const start = scanner.getTokenStart();
    if (start >= text.length) break;
    tokens.push({ kind, text: text.slice(start, scanner.getTokenEnd()) });
  }
  return tokens;
}

function unquoteStringToken(raw: string): string | undefined {
  if (raw.length < 2) return undefined;
  const quote = raw[0];
  if ((quote !== '"' && quote !== "'") || raw[raw.length - 1] !== quote) return undefined;
  return raw.slice(1, -1);
}

/**
 * Walks an external package's public entry declaration/source file via TypeScript's token scanner (zero regexes)
 * to check whether it non-type-only re-exports `targetExportName` from `canonDeclFile`.
 */
function findValueReexportInEntryFile(
  ts: DiScope['ts'],
  entryFile: string,
  canonDeclFile: string,
  targetExportName: string,
  visited: Set<string> = new Set(),
  depth = 0,
): string | undefined {
  const canonEntry = canonicalPath(entryFile);
  if (canonEntry === canonDeclFile) return targetExportName;
  if (depth > 4) return undefined;
  const visitKey = `${canonEntry}\0${targetExportName}`;
  if (visited.has(visitKey)) return undefined;
  visited.add(visitKey);

  let content: string;
  try {
    content = fs.readFileSync(canonEntry, 'utf8');
  } catch {
    return undefined;
  }

  const tokens = scanAllTokens(ts, content);
  const entryDir = path.dirname(canonEntry);
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.kind !== ts.SyntaxKind.ExportKeyword) continue;
    const next = tokens[i + 1];
    if (next === undefined || next.kind === ts.SyntaxKind.TypeKeyword) continue;

    // `export * from './mod.js'`
    if (next.text === '*') {
      const maybeFrom = tokens[i + 2];
      const modLit = tokens[i + 3];
      if (maybeFrom?.text === 'from' && modLit !== undefined) {
        const modSpec = unquoteStringToken(modLit.text);
        if (modSpec !== undefined && modSpec.startsWith('.')) {
          const targetPath = resolveExistingEntryFile(entryDir, modSpec);
          if (targetPath !== undefined) {
            const found = findValueReexportInEntryFile(ts, targetPath, canonDeclFile, targetExportName, visited, depth + 1);
            if (found !== undefined) return found;
          }
        }
      }
      continue;
    }

    // `export { A, B as C, type D } from './mod.js'`
    if (next.text === '{') {
      const specs: Array<{ readonly local: string; readonly exported: string; readonly typeOnly: boolean }> = [];
      let j = i + 2;
      while (j < tokens.length && tokens[j]?.text !== '}') {
        let typeOnly = false;
        if (tokens[j]?.kind === ts.SyntaxKind.TypeKeyword && tokens[j + 1]?.text !== 'as' && tokens[j + 1]?.text !== ',' && tokens[j + 1]?.text !== '}') {
          typeOnly = true;
          j += 1;
        }
        const localTok = tokens[j];
        if (localTok === undefined || localTok.text === '}') break;
        let exported = localTok.text;
        j += 1;
        if (tokens[j]?.text === 'as' && tokens[j + 1] !== undefined) {
          exported = tokens[j + 1]?.text ?? exported;
          j += 2;
        }
        specs.push({ local: localTok.text, exported, typeOnly });
        if (tokens[j]?.text === ',') j += 1;
      }
      if (tokens[j]?.text === '}' && tokens[j + 1]?.text === 'from' && tokens[j + 2] !== undefined) {
        const modSpec = unquoteStringToken(tokens[j + 2]?.text ?? '');
        if (modSpec !== undefined && modSpec.startsWith('.')) {
          const targetPath = resolveExistingEntryFile(entryDir, modSpec);
          if (targetPath !== undefined) {
            for (const spec of specs) {
              if (spec.typeOnly || spec.exported === 'default') continue;
              const found = findValueReexportInEntryFile(ts, targetPath, canonDeclFile, targetExportName, visited, depth + 1);
              if (found !== undefined && found === spec.local) {
                return spec.exported;
              }
            }
          }
        }
      }
    }
  }
  return undefined;
}

function isNonDeclarationTsPath(filePath: string): boolean {
  return /\.(?:[cm]?ts|tsx)$/.test(filePath) && !/\.d\.[cm]?ts$/.test(filePath);
}

/**
 * Resolves a public package specifier & exported name for an external package that re-exports `targetExportName`
 * from an internal declaration or workspace source file.
 */
function resolveExternalPackageReexport(
  ts: DiScope['ts'],
  pkgInfo: OwningPackageInfo,
  declFileName: string,
  targetExportName: string,
): { readonly specifier: string; readonly exportedName: string } | undefined {
  const canonDecl = canonicalPath(declFileName);
  if (pkgInfo.exports === undefined || pkgInfo.exports === null) return undefined;
  const map: Record<string, unknown> =
    typeof pkgInfo.exports === 'string'
    || Array.isArray(pkgInfo.exports)
    || (typeof pkgInfo.exports === 'object' && !Object.keys(pkgInfo.exports).some((k) => k.startsWith('.')))
      ? { '.': pkgInfo.exports }
      : (pkgInfo.exports as Record<string, unknown>);

  const isSourceTs = isNonDeclarationTsPath(canonDecl);
  const canonPkgRoot = canonicalPath(pkgInfo.root);
  for (const subpath of Object.keys(map)) {
    if (subpath.includes('*')) continue;
    const runtimeTarget = resolveExportSubpath(map, subpath, EXPORT_RUNTIME_CONDITIONS);
    if (runtimeTarget === null || runtimeTarget === undefined) continue;
    const entryTargets: string[] = [];
    const importTarget = resolveExportSubpath(map, subpath, EXPORT_IMPORT_CONDITIONS);
    if (importTarget !== null && importTarget !== undefined) entryTargets.push(importTarget);
    if (isSourceTs) {
      const sourceTarget = resolveExportSubpath(map, subpath, EXPORT_SOURCE_CONDITIONS);
      if (sourceTarget !== null && sourceTarget !== undefined && !entryTargets.includes(sourceTarget)) {
        entryTargets.push(sourceTarget);
      }
    }
    for (const entryTarget of entryTargets) {
      const entryPath = resolveExistingEntryFile(canonPkgRoot, entryTarget);
      if (entryPath === undefined) continue;
      const reexportedAs = findValueReexportInEntryFile(ts, entryPath, canonDecl, targetExportName);
      if (reexportedAs !== undefined) {
        return {
          specifier: subpath === '.' ? pkgInfo.name : `${pkgInfo.name}/${subpath.slice(2)}`,
          exportedName: reexportedAs,
        };
      }
    }
  }
  return undefined;
}

function isExportSymbolTypeOnly(ts: DiScope['ts'], exp: ts.Symbol): boolean {
  const decls = exp.declarations ?? [];
  if (decls.length === 0) return false;
  return decls.every((d) => {
    if (!ts.isExportSpecifier(d)) return false;
    if (isExportSpecifierTypeOnly(ts, d)) return true;
    const namedExports = d.parent;
    const exportDecl = ts.isNamedExports(namedExports) ? namedExports.parent : undefined;
    return exportDecl !== undefined && ts.isExportDeclaration(exportDecl) && isExportDeclarationTypeOnly(ts, exportDecl);
  });
}

function isAncestorNode(ancestor: ts.Node, node: ts.Node): boolean {
  let current: ts.Node | undefined = node;
  while (current !== undefined) {
    if (current === ancestor) return true;
    current = current.parent;
  }
  return false;
}

/**
 * Returns the chain of enclosing identifier-named namespaces for `decl`, or `undefined` if `decl` is
 * inside an ambient module (`declare module 'pkg'`), `declare global`, or non-`.d.ts` `declare namespace`.
 */
function enclosingNamespacesOf(
  ts: DiScope['ts'],
  decl: ts.Declaration,
  isDeclarationFile: boolean,
): ts.ModuleDeclaration[] | undefined {
  const namespaces: ts.ModuleDeclaration[] = [];
  let current: ts.Node | undefined = decl.parent;
  while (current !== undefined) {
    if (ts.isModuleDeclaration(current)) {
      if (!ts.isIdentifier(current.name)) return undefined;
      if (!isDeclarationFile && hasDeclareModifier(ts, current)) return undefined;
      namespaces.push(current);
    }
    current = current.parent;
  }
  namespaces.reverse();
  return namespaces;
}

/**
 * Checks whether `memberName` is value-exported from `parentNs`, supporting `.ts` namespaces,
 * shorthand `namespace A.B`, and `tsc`-emitted `.d.ts` ambient namespaces (`export declare namespace Ns { class Cls {} }`).
 */
function isNamespaceMemberValueExported(
  ts: DiScope['ts'],
  checker: ts.TypeChecker,
  parentNs: ts.ModuleDeclaration,
  memberName: string,
  memberDecl: ts.Declaration,
): boolean {
  const parentSym = checker.getSymbolAtLocation(parentNs.name);
  if (parentSym !== undefined) {
    const exported = checker.tryGetMemberInModuleExports(memberName, parentSym);
    return exported !== undefined && !isExportSymbolTypeOnly(ts, exported);
  }
  return (ts.getModifiers(memberDecl) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

/**
 * Resolves a runtime value expression for `classSym` directly from its declaring module (or public package entrypoint),
 * handling namespaced classes, `.d.ts` ambient namespaces, `export type` declarations, external subpath re-exports,
 * and `ValueImportTracker` deduplication.
 */
function importClassValueFromDecl(
  scope: DiScope,
  anchorNode: ts.Node,
  classSym: ts.Symbol,
  valueImports: ValueImportTracker,
): string | undefined {
  const { ts, checker, file, root } = scope;
  const decl = classSym.declarations?.find((item) => ts.isClassLike(item)) ?? classSym.declarations?.[0];
  if (decl === undefined) return undefined;
  const declFile = decl.getSourceFile();

  // Ambient `declare class` inside a non-`.d.ts` source file has no emitted runtime binding.
  if (!declFile.isDeclarationFile && hasDeclareModifier(ts, decl)) return undefined;

  const namespaces = enclosingNamespacesOf(ts, decl, declFile.isDeclarationFile);
  if (namespaces === undefined) return undefined;

  // Every nested namespace and the class inside a namespace must be value-exported from its parent namespace.
  for (let idx = 0; idx < namespaces.length; idx += 1) {
    const parentNs = namespaces[idx];
    if (parentNs === undefined) return undefined;
    const nextNs = namespaces[idx + 1];
    const memberName = nextNs !== undefined ? nextNs.name.text : classSym.getName();
    const memberDecl: ts.Declaration = nextNs ?? decl;
    if (!isNamespaceMemberValueExported(ts, checker, parentNs, memberName, memberDecl)) {
      return undefined;
    }
  }

  const memberSuffix = namespaces.length > 0
    ? `.${[...namespaces.slice(1).map((ns) => ns.name.text), classSym.getName()].join('.')}`
    : '';
  const topDecl: ts.Declaration = namespaces[0] ?? decl;

  if (declFile === file) {
    // Same-file declaration must be a class/namespace statement lexically enclosing `anchorNode`.
    if (namespaces.length === 0 && !ts.isClassDeclaration(decl)) return undefined;
    const parent = topDecl.parent;
    if (
      (!ts.isSourceFile(parent) && !ts.isBlock(parent) && !ts.isModuleBlock(parent))
      || !isAncestorNode(parent, anchorNode)
    ) {
      return undefined;
    }
    return namespaces.length > 0 ? `${namespaces[0]?.name.text ?? ''}${memberSuffix}` : classSym.getName();
  }

  const topSym = namespaces[0] !== undefined
    ? (checker.getSymbolAtLocation(namespaces[0].name) ?? classSym)
    : classSym;
  const topName = namespaces[0] !== undefined ? namespaces[0].name.text : classSym.getName();

  // Only treat `export` modifier on `topDecl` as a module export when `topDecl` is a direct top-level statement.
  const topModifiers = ts.getModifiers(topDecl) ?? [];
  const hasTopExport = ts.isSourceFile(topDecl.parent) && topModifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const hasTopDefault = topModifiers.some((m) => m.getText(declFile) === 'default');
  let exportedName: string | undefined = hasTopExport && !hasTopDefault ? topName : undefined;

  if (exportedName === undefined) {
    const modSym = checker.getSymbolAtLocation(declFile);
    if (modSym !== undefined) {
      for (const exp of checker.getExportsOfModule(modSym)) {
        if (exp.getName() === 'default') continue;
        if (isExportSymbolTypeOnly(ts, exp)) continue;
        if (resolveSymbol(checker, exp) === topSym) {
          exportedName = exp.getName();
          break;
        }
      }
    }
  }
  if (exportedName === undefined) return undefined;

  const isExternal = isExternalDeclarationFile(checker, declFile, file, root);
  let specifier: string | undefined;
  if (!isExternal && !declFile.isDeclarationFile) {
    let rel = toRuntimeRelPath(path.relative(path.dirname(file.fileName), declFile.fileName).replace(/\\/g, '/'));
    if (!rel.startsWith('.')) rel = `./${rel}`;
    specifier = rel;
  } else {
    const pkgInfo = owningPackageInfo(checker, canonicalPath(declFile.fileName));
    if (pkgInfo !== undefined) {
      specifier = resolveExternalPackageSpecifier(pkgInfo, declFile.fileName);
      if (specifier === undefined) {
        const reexport = resolveExternalPackageReexport(ts, pkgInfo, declFile.fileName, exportedName);
        if (reexport !== undefined) {
          specifier = reexport.specifier;
          exportedName = reexport.exportedName;
        }
      }
    }
  }
  if (specifier === undefined) return undefined;

  const binding = valueImports.importValue(exportedName, specifier);
  return `${binding}${memberSuffix}`;
}

/** Shared runtime class-value expression resolver used by both `resolveParameterToken` and `resolveBindTypeArgument`. */
function resolveClassValueExpression(
  scope: DiScope,
  anchorNode: ts.Node,
  refTypeName: ts.EntityName | undefined,
  classSym: ts.Symbol,
  promoter: ImportTypePromoter,
  valueImports: ValueImportTracker,
): string | undefined {
  const { ts, checker, file } = scope;
  const refResolved = refTypeName !== undefined ? resolvedSymbolAt(checker, refTypeName) : undefined;
  const directClassRef = refTypeName !== undefined && refResolved === classSym ? refTypeName : undefined;
  if (directClassRef !== undefined && !hasTypeOnlyExportHop(ts, checker, directClassRef)) {
    promoter.promoteEntityName(directClassRef);
    return directClassRef.getText(file);
  }
  return importClassValueFromDecl(scope, anchorNode, classSym, valueImports);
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
  valueImports: ValueImportTracker,
): ParamToken {
  const { ts, checker, core } = scope;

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
  if (classSym !== undefined && isClassSymbol(ts, classSym) && isUserNamedTokenSymbol(ts, classSym, true)) {
    for (const decl of classSym.declarations ?? []) {
      core.readWrittenIn(decl);
    }

    const typeArgs = explicitTypeArguments(ts, checker, effectiveType, classSym);
    const isGenericInstantiation =
      typeArgs.length > 0 || (refNode?.typeArguments !== undefined && refNode.typeArguments.length > 0);
    const classExpression = resolveClassValueExpression(scope, param, refNode?.typeName, classSym, promoter, valueImports);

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
  if (namedSym !== undefined && isUserNamedTokenSymbol(ts, namedSym, false)) {
    for (const decl of namedSym.declarations ?? []) {
      core.readWrittenIn(decl);
    }
    return { kind: 'type-id', key: formatTypeIdKey(scope, effectiveType, namedSym) };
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
  valueImports: ValueImportTracker,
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

  if (
    resolvedSym === undefined
    || isPrimitiveType(ts, checker, type)
    || !isUserNamedTokenSymbol(ts, resolvedSym, true)
    || containsUnboundTypeParameter(scope, type)
  ) {
    return {
      kind: 'invalid',
      reason: `bind<${typeNode.getText(file)}>(...) requires a concrete user-declared interface, class, or type alias (no built-ins or unbound type parameters).`,
    };
  }

  core.readAliasChain(typeNode.typeName);
  for (const decl of resolvedSym.declarations ?? []) {
    core.readWrittenIn(decl);
  }

  if (isClassSymbol(ts, resolvedSym)) {
    const isGeneric = explicitTypeArguments(ts, checker, type, resolvedSym).length > 0 || (typeNode.typeArguments?.length ?? 0) > 0;
    const classExpression = resolveClassValueExpression(scope, call, typeNode.typeName, resolvedSym, promoter, valueImports);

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
