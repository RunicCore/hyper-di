// The rewrite participant of the @hyperts/di Golem plugin (the extension entry `./golem/extension`).
// Core runs it for each source file when `di: { extensions: { hyperts: {} } }` is enabled in golem.yaml.
// It emits `describeClass(...)` metadata for DI target classes, promotes `import type` class bindings
// used as constructor tokens, rewrites `bind<T>(Impl)` to `bindId(typeIdFor(...), Impl)` (or
// `{ provide: Class, useClass: Impl }` for non-generic classes), and reports compile-time diagnostics RUNDI1001–RUNDI1005.
import type * as ts from '@exprtlabs/golem/internal/ts';
import { GolemDiagnosticSeverity } from '@exprtlabs/golem/generator-api';
import type {
  GolemDiagnostic,
  GolemExtension,
  RewriteParticipantInput,
  RewriteParticipantResult,
} from '@exprtlabs/golem/generator-api';
import { assertNever } from '@exprtlabs/golem/internal/generator-support';
import { REWRITE_IMPORT_PREFIX, type RewriteEdit } from '@exprtlabs/golem/rewrite';
import {
  CODE_ANONYMOUS_CLASS,
  CODE_INVALID_BIND_TYPE,
  CODE_LIFECYCLE_WITHOUT_IMPLEMENTS,
  CODE_MODULE_CTOR_PARAMS,
  CODE_PROPERTY_INJECT,
  DI_INTERNAL_MODULE,
  DI_RUNTIME_MODULE,
  findDiDecorator,
  findExplicitConstructor,
  hasAbstractModifier,
  hasDeclareModifier,
  isCallableMember,
  isDiBindCall,
  isDiBindCallee,
  isDiDescribeClassCall,
  matchLifecycleMethod,
  staticMemberName,
  type DiScope,
  type LifecycleMethodName,
} from './di-symbols.ts';
import {
  collectClassHierarchy,
  ImportTypePromoter,
  resolveBindTypeArgument,
  resolveImplementedClassToken,
  resolveParameterToken,
  ValueImportTracker,
  type ParamToken,
  type ResolvedProvidedToken,
} from './di-types.ts';

function insertion(at: number, text: string): RewriteEdit {
  return { start: at, end: at, expect: '', text };
}

function isInHeritageClause(ts: DiScope['ts'], node: ts.ExpressionWithTypeArguments): boolean {
  const parent: ts.Node | undefined = node.parent;
  const owner: ts.Node | undefined = parent?.parent;
  if (owner === undefined || (!ts.isClassLike(owner) && !ts.isInterfaceDeclaration(owner))) return false;
  return (owner.heritageClauses ?? []).some((clause) => clause === parent);
}

/** Whether `container` (a SourceFile or Block) already has a manual `describeClass(className, ...)` call from a DI package. */
function hasManualDescribeClassCall(scope: DiScope, container: ts.Node, className: string): boolean {
  const { ts } = scope;
  const statements = ts.isSourceFile(container)
    ? container.statements
    : ts.isBlock(container) || ts.isModuleBlock(container)
      ? container.statements
      : undefined;
  if (statements === undefined) return false;

  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const call = statement.expression;
    const firstArg = call.arguments[0];
    if (firstArg === undefined) continue;
    if (!isDiDescribeClassCall(scope, call.expression)) continue;
    if (ts.isIdentifier(firstArg) && firstArg.text === className) {
      return true;
    }
  }
  return false;
}

/** Formats one resolved `ParamToken` into emitted TypeScript source and registers required helper imports. */
function emitParamToken(scope: DiScope, param: ts.ParameterDeclaration, token: ParamToken): string {
  switch (token.kind) {
    case 'undefined':
      return 'undefined';
    case 'class-value':
      return token.expression;
    case 'type-id':
      scope.core.importName(param, 'typeIdFor', DI_INTERNAL_MODULE);
      return token.baseClassExpression !== undefined
        ? `${REWRITE_IMPORT_PREFIX}typeIdFor(${JSON.stringify(token.key)}, ${token.baseClassExpression})`
        : `${REWRITE_IMPORT_PREFIX}typeIdFor(${JSON.stringify(token.key)})`;
    default:
      return assertNever(token);
  }
}

/** Formats one resolved `ResolvedProvidedToken` into emitted TypeScript source and registers required helper imports. */
function emitProvidedToken(scope: DiScope, cls: ts.ClassDeclaration, token: ResolvedProvidedToken): string {
  switch (token.kind) {
    case 'lifecycle':
      scope.core.importName(cls, token.hookName, DI_RUNTIME_MODULE);
      return `${REWRITE_IMPORT_PREFIX}${token.hookName}`;
    case 'class-value':
      return token.expression;
    case 'type-id':
      scope.core.importName(cls, 'typeIdFor', DI_INTERNAL_MODULE);
      return `${REWRITE_IMPORT_PREFIX}typeIdFor(${JSON.stringify(token.key)})`;
    default:
      return assertNever(token);
  }
}

/** Emits a compiled `factory` expression for a non-abstract class with `paramCount` effective constructor parameters. */
function emitFactory(scope: DiScope, cls: ts.ClassDeclaration, className: string, paramCount: number): string {
  if (paramCount === 0) {
    return `() => new ${className}()`;
  }
  scope.core.importName(cls, 'diArg', DI_INTERNAL_MODULE);
  const args: string[] = [];
  for (let index = 0; index < paramCount; index += 1) {
    args.push(`${REWRITE_IMPORT_PREFIX}diArg(a, ${index})`);
  }
  return `(a) => new ${className}(${args.join(', ')})`;
}

/** Extracts the leading root identifier from an emitted class expression (e.g. `ns.Foo` -> `ns`, `Foo` -> `Foo`). */
function rootIdentifierOf(expression: string): string {
  const dot = expression.indexOf('.');
  return dot >= 0 ? expression.slice(0, dot) : expression;
}

function rewriteFile(input: RewriteParticipantInput): RewriteParticipantResult {
  const { ts, checker, file, root, core } = input;
  const scope: DiScope = { ts, checker, core, root, file };
  const edits: RewriteEdit[] = [];
  const diagnostics: GolemDiagnostic[] = [];
  const promoter = new ImportTypePromoter(scope);
  const valueImports = new ValueImportTracker(scope);

  // Map non-declare class declarations per enclosing statement container (SourceFile, Block, or ModuleBlock)
  // so forward-referenced sibling classes initialize before describeClass without crossing later executable statements.
  type StatementContainer = ts.SourceFile | ts.Block | ts.ModuleBlock;
  const containerClassIndices = new Map<StatementContainer, Map<string, number>>();
  const containerInsertions = new Map<StatementContainer, Map<number, string[]>>();

  const classIndicesFor = (container: StatementContainer): Map<string, number> => {
    const existing = containerClassIndices.get(container);
    if (existing !== undefined) return existing;
    const map = new Map<string, number>();
    container.statements.forEach((statement, index) => {
      if (hasDeclareModifier(ts, statement)) return;
      if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
        map.set(statement.name.text, index);
      } else if (ts.isModuleDeclaration(statement) && ts.isIdentifier(statement.name)) {
        map.set(statement.name.text, index);
      }
    });
    containerClassIndices.set(container, map);
    return map;
  };

  const visitClass = (cls: ts.ClassDeclaration): void => {
    if (hasDeclareModifier(ts, cls)) return;

    // RUNDI1002: member `@Inject(...)` (property, getter, setter, method) is refused by `@hyperts/di`.
    for (const member of cls.members) {
      if (
        !ts.isPropertyDeclaration(member)
        && !ts.isGetAccessorDeclaration(member)
        && !ts.isSetAccessorDeclaration(member)
        && !ts.isMethodDeclaration(member)
      ) {
        continue;
      }
      const injectDecorator = findDiDecorator(scope, member, 'Inject');
      if (injectDecorator !== undefined) {
        diagnostics.push(
          core.locate(
            injectDecorator,
            CODE_PROPERTY_INJECT,
            `Member injection via @Inject() on "${member.name.getText(file)}" is not supported by @hyperts/di. Inject dependencies through the constructor instead.`,
            GolemDiagnosticSeverity.Error,
          ),
        );
      }
    }

    const className = cls.name?.text;
    const displayName = className ?? '<anonymous>';
    const ownCtor = findExplicitConstructor(ts, cls);
    const hierarchy = collectClassHierarchy(scope, cls);

    // RUNDI1003: `@Module` class cannot have own or inherited constructor parameters.
    if (findDiDecorator(scope, cls, 'Module') !== undefined && hierarchy.effectiveConstructorParamCount > 0) {
      diagnostics.push(
        core.locate(
          ownCtor ?? cls,
          CODE_MODULE_CTOR_PARAMS,
          `@Module() class "${displayName}" cannot declare constructor parameters.`,
          GolemDiagnosticSeverity.Error,
        ),
      );
    }

    if (className !== undefined && hasManualDescribeClassCall(scope, cls.parent, className)) return;
    if (!hierarchy.isDiTarget) return;

    // Collect callable lifecycle hook members declared directly on `cls` (methods, computed string keys, callable
    // properties/getters) and validate RUNDI1001, plus check inherited hooks from undecorated superclasses.
    const declaredHooks: LifecycleMethodName[] = [];
    const seenHooks = new Set<LifecycleMethodName>();
    const reportedMissingHooks = new Set<LifecycleMethodName>();
    for (const member of cls.members) {
      if (!isCallableMember(scope, member)) continue;
      const memberName = staticMemberName(ts, member.name);
      if (memberName === undefined) continue;
      const lifecycle = matchLifecycleMethod(memberName);
      if (lifecycle === undefined) continue;

      if (!hierarchy.lifecycleInterfaces.has(lifecycle.interfaceName)) {
        reportedMissingHooks.add(lifecycle.methodName);
        diagnostics.push(
          core.locate(
            member,
            CODE_LIFECYCLE_WITHOUT_IMPLEMENTS,
            `Class "${displayName}" declares lifecycle hook "${lifecycle.methodName}()" without implementing "${lifecycle.interfaceName}". Add "implements ${lifecycle.interfaceName}" to "${displayName}" or a base class.`,
            GolemDiagnosticSeverity.Error,
          ),
        );
      }

      if (!seenHooks.has(lifecycle.methodName)) {
        seenHooks.add(lifecycle.methodName);
        declaredHooks.push(lifecycle.methodName);
      }
    }

    for (const ancestor of hierarchy.undecoratedAncestors) {
      for (const member of ancestor.members) {
        if (!isCallableMember(scope, member)) continue;
        const memberName = staticMemberName(ts, member.name);
        if (memberName === undefined) continue;
        const lifecycle = matchLifecycleMethod(memberName);
        if (lifecycle === undefined) continue;
        if (!hierarchy.lifecycleInterfaces.has(lifecycle.interfaceName) && !reportedMissingHooks.has(lifecycle.methodName)) {
          reportedMissingHooks.add(lifecycle.methodName);
          diagnostics.push(
            core.locate(
              cls,
              CODE_LIFECYCLE_WITHOUT_IMPLEMENTS,
              `Class "${displayName}" inherits lifecycle hook "${lifecycle.methodName}()" from undecorated base class without implementing "${lifecycle.interfaceName}". Add "implements ${lifecycle.interfaceName}" to "${displayName}" or the base class.`,
              GolemDiagnosticSeverity.Error,
            ),
          );
        }
        if (!seenHooks.has(lifecycle.methodName)) {
          seenHooks.add(lifecycle.methodName);
          declaredHooks.push(lifecycle.methodName);
        }
      }
    }

    if (className === undefined) {
      diagnostics.push(
        core.locate(
          cls,
          CODE_ANONYMOUS_CLASS,
          'Anonymous export default class cannot be registered with describeClass. Give the class a name (e.g. export default class MyService).',
          GolemDiagnosticSeverity.Error,
        ),
      );
      return;
    }

    const fields: string[] = [];
    const referencedLocalIds = new Set<string>();

    // Omit `params` when `cls` declares no constructor of its own so `@hyperts/di` inherits base class params.
    if (ownCtor !== undefined) {
      const renderedParams = ownCtor.parameters.map((param) => {
        const token = resolveParameterToken(scope, param, promoter, valueImports);
        if (token.kind === 'class-value') {
          referencedLocalIds.add(rootIdentifierOf(token.expression));
        } else if (token.kind === 'type-id' && token.baseClassExpression !== undefined) {
          referencedLocalIds.add(rootIdentifierOf(token.baseClassExpression));
        }
        return emitParamToken(scope, param, token);
      });
      fields.push(`params: [${renderedParams.join(', ')}]`);
    }

    if (hierarchy.provides.length > 0) {
      const renderedProvides: string[] = [];
      const seenProvidedClassExprs = new Set<string>();
      const seenProvidedTypeKeys = new Set<string>();
      for (const token of hierarchy.provides) {
        const resolvedToken: ResolvedProvidedToken =
          token.kind === 'implemented-class'
            ? resolveImplementedClassToken(scope, cls, token, promoter, valueImports)
            : token;
        if (resolvedToken.kind === 'class-value') {
          if (seenProvidedClassExprs.has(resolvedToken.expression)) continue;
          seenProvidedClassExprs.add(resolvedToken.expression);
          referencedLocalIds.add(rootIdentifierOf(resolvedToken.expression));
        } else if (resolvedToken.kind === 'type-id') {
          if (seenProvidedTypeKeys.has(resolvedToken.key)) continue;
          seenProvidedTypeKeys.add(resolvedToken.key);
        }
        renderedProvides.push(emitProvidedToken(scope, cls, resolvedToken));
      }
      fields.push(`provides: [${renderedProvides.join(', ')}]`);
    }

    fields.push(`hooks: [${declaredHooks.map((hook) => JSON.stringify(hook)).join(', ')}]`);

    if (!hasAbstractModifier(ts, cls)) {
      fields.push(`factory: ${emitFactory(scope, cls, className, hierarchy.effectiveConstructorParamCount)}`);
    }

    core.importName(cls, 'describeClass', DI_RUNTIME_MODULE);
    const statement = `${REWRITE_IMPORT_PREFIX}describeClass(${className}, { ${fields.join(', ')} });`;

    const parent = cls.parent;
    const container: StatementContainer | undefined =
      ts.isSourceFile(parent) || ts.isBlock(parent) || ts.isModuleBlock(parent) ? parent : undefined;
    const indices = container !== undefined ? classIndicesFor(container) : undefined;
    const ownIdx = indices?.get(className);
    if (container !== undefined && indices !== undefined && ownIdx !== undefined) {
      let targetIdx = ownIdx;
      for (const refName of referencedLocalIds) {
        const refIdx = indices.get(refName);
        if (refIdx !== undefined && refIdx > targetIdx) {
          targetIdx = refIdx;
        }
      }
      let byIndex = containerInsertions.get(container);
      if (byIndex === undefined) {
        byIndex = new Map<number, string[]>();
        containerInsertions.set(container, byIndex);
      }
      let bucket = byIndex.get(targetIdx);
      if (bucket === undefined) {
        bucket = [];
        byIndex.set(targetIdx, bucket);
      }
      bucket.push(statement);
    } else {
      edits.push(insertion(cls.end, `\n${statement}`));
    }
  };

  const visitBindCall = (call: ts.CallExpression): void => {
    if (!isDiBindCall(scope, call)) return;

    const implArg = call.arguments[0];
    if (call.questionDotToken !== undefined || call.arguments.length !== 1 || implArg === undefined || ts.isSpreadElement(implArg)) {
      diagnostics.push(
        core.locate(
          call,
          CODE_INVALID_BIND_TYPE,
          'bind<T>(Impl) must be called directly with a single non-spread implementation class argument.',
          GolemDiagnosticSeverity.Error,
        ),
      );
      return;
    }

    const resolved = resolveBindTypeArgument(scope, call, promoter, valueImports);
    switch (resolved.kind) {
      case 'invalid':
        diagnostics.push(core.locate(call, CODE_INVALID_BIND_TYPE, resolved.reason, GolemDiagnosticSeverity.Error));
        return;
      case 'class-value': {
        const start = call.getStart(file);
        const argStart = implArg.getStart(file);
        edits.push({
          start,
          end: argStart,
          expect: file.text.slice(start, argStart),
          text: `({ provide: ${resolved.expression}, useClass: `,
        });
        edits.push({
          start: implArg.end,
          end: call.end,
          expect: file.text.slice(implArg.end, call.end),
          text: ' })',
        });
        return;
      }
      case 'valid': {
        core.importName(call, 'bindId', DI_INTERNAL_MODULE);
        core.importName(call, 'typeIdFor', DI_INTERNAL_MODULE);
        const start = call.getStart(file);
        const argStart = implArg.getStart(file);
        const baseArg = resolved.baseClassExpression !== undefined ? `, ${resolved.baseClassExpression}` : '';
        edits.push({
          start,
          end: argStart,
          expect: file.text.slice(start, argStart),
          text: `${REWRITE_IMPORT_PREFIX}bindId(${REWRITE_IMPORT_PREFIX}typeIdFor(${JSON.stringify(resolved.key)}${baseArg}), `,
        });
        return;
      }
      default:
        assertNever(resolved);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node)) {
      visitClass(node);
    } else if (ts.isCallExpression(node)) {
      visitBindCall(node);
    } else if (
      ts.isExpressionWithTypeArguments(node)
      && !isInHeritageClause(ts, node)
      && !(ts.isCallExpression(node.parent) && node.parent.expression === node)
      && isDiBindCallee(scope, node.expression)
    ) {
      diagnostics.push(
        core.locate(
          node,
          CODE_INVALID_BIND_TYPE,
          'bind<T>(Impl) must be called directly and cannot be used as a standalone instantiation expression.',
          GolemDiagnosticSeverity.Error,
        ),
      );
    }
    ts.forEachChild(node, (child) => {
      visit(child);
      return undefined;
    });
  };

  visit(file);

  for (const [container, byIndex] of containerInsertions) {
    for (const [targetIdx, statements] of [...byIndex.entries()].sort((a, b) => a[0] - b[0])) {
      const targetStmt = container.statements[targetIdx];
      if (targetStmt !== undefined) {
        edits.push(insertion(targetStmt.end, `\n${statements.join('\n')}`));
      }
    }
  }

  edits.push(...valueImports.toEdits(), ...promoter.toEdits());

  return { edits, diagnostics };
}

export const extension: GolemExtension = { rewrite: rewriteFile };
