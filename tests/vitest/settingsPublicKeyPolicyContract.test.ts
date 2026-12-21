/**
 * Permanent Static AST Gate: Public Setting Key Policy Contract
 *
 * Scans all non-test `.ts` / `.tsx` files under `src/` using the TypeScript compiler AST
 * and asserts that every generic setting IPC call (`get_setting`, `save_setting`,
 * `delete_setting`, `get_settings_by_prefix`, `delete_settings_by_prefix`) and every
 * settings API wrapper call (`getSetting`, `saveSetting`, `deleteSetting`, `getSettings`,
 * `saveSettings`) strictly satisfies `ensurePublicSettingKey` or `ensurePublicSettingPrefix`
 * from `host/platform/settings/public-key-policy.ts`.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  ensurePublicSettingKey,
  ensurePublicSettingPrefix,
} from '../../host/platform/settings/public-key-policy.ts';

const REPO_ROOT = path.resolve(__dirname, '../..');
const SRC_ROOT = path.join(REPO_ROOT, 'src');

const KEY_IPC_COMMANDS = new Set(['get_setting', 'save_setting', 'delete_setting']);
const PREFIX_IPC_COMMANDS = new Set(['get_settings_by_prefix', 'delete_settings_by_prefix']);
const SETTINGS_WRAPPER_SINGLE_KEY = new Set(['getSetting', 'saveSetting', 'deleteSetting']);
const SETTINGS_WRAPPER_MULTI_KEYS = new Set(['getSettings']);
const SETTINGS_WRAPPER_OBJECT_KEYS = new Set(['saveSettings']);

const SETTINGS_API_MODULE_RE = /(?:^|\/)(?:settingsApi|tauriApi)(?:\.ts)?$/;

/** Files that implement the generic wrapper functions themselves. */
const GENERIC_WRAPPER_FILES = new Set([
  'src/utils/settingsApi.ts',
]);

interface Violation {
  file: string;
  line: number;
  callKind: string;
  expressionText: string;
  candidate?: string;
  reason: string;
}

function toPosixRel(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

function isTestFile(relPosix: string): boolean {
  const parts = relPosix.split('/');
  if (parts.includes('__tests__')) return true;
  const name = parts[parts.length - 1];
  return /\.(?:test|spec)\.[^/]+$/.test(name) || name.endsWith('.d.ts');
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      collectSourceFiles(full, out);
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      const rel = toPosixRel(full);
      if (!isTestFile(rel)) out.push(full);
    }
  }
  return out;
}

function resolveImportPath(fromFile: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith('@/')) {
    base = path.join(SRC_ROOT, specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return null;
  }

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (true) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    if (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression) &&
      ts.isIdentifier(current.expression.expression) &&
      current.expression.expression.text === 'Object' &&
      current.expression.name.text === 'freeze' &&
      current.arguments.length === 1
    ) {
      current = current.arguments[0];
      continue;
    }
    break;
  }
  return current;
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return null;
}

interface CallSiteRecord {
  filePath: string;
  call: ts.CallExpression;
}

interface ParsedProject {
  files: Map<string, ts.SourceFile>;
  topLevelDecls: Map<string, Map<string, ts.Expression>>;
  topLevelFunctions: Map<string, Map<string, ts.FunctionLikeDeclaration>>;
  interfaces: Map<string, Map<string, string[]>>;
  enums: Map<string, Map<string, Map<string, string>>>;
  imports: Map<string, Map<string, { targetFile: string; importedName: string; isNamespace?: boolean }>>;
  reExports: Map<string, Array<{ targetFile: string; names?: Map<string, string> }>>;
  settingsApiImports: Map<string, Map<string, string>>;
  localHelperCallSites: Map<string, Map<string, ts.CallExpression[]>>;
  exportedFunctionCallSites: Map<string, CallSiteRecord[]>;
}

function extractInterfaceKeys(members: ts.NodeArray<ts.TypeElement>): string[] {
  const keys: string[] = [];
  for (const member of members) {
    if (ts.isPropertySignature(member) && member.name) {
      const name = getPropertyNameText(member.name);
      if (name) keys.push(name);
    }
  }
  return keys;
}

const QUICK_PREFILTER_RE =
  /\b(?:get_setting|save_setting|delete_setting|get_settings_by_prefix|delete_settings_by_prefix|getSetting|saveSetting|deleteSetting|getSettings|saveSettings|readWorkbenchSetting|writeWorkbenchSetting|saveQuickAssistantSetting)\b/;

function buildProject(filePaths: string[]): ParsedProject {
  const files = new Map<string, ts.SourceFile>();
  const topLevelDecls = new Map<string, Map<string, ts.Expression>>();
  const topLevelFunctions = new Map<string, Map<string, ts.FunctionLikeDeclaration>>();
  const interfaces = new Map<string, Map<string, string[]>>();
  const enums = new Map<string, Map<string, Map<string, string>>>();
  const imports = new Map<string, Map<string, { targetFile: string; importedName: string; isNamespace?: boolean }>>();
  const reExports = new Map<string, Array<{ targetFile: string; names?: Map<string, string> }>>();
  const settingsApiImports = new Map<string, Map<string, string>>();
  const localHelperCallSites = new Map<string, Map<string, ts.CallExpression[]>>();
  const exportedFunctionCallSites = new Map<string, CallSiteRecord[]>();

  const parseFile = (absPath: string) => {
    if (files.has(absPath)) return;
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return;
    const code = fs.readFileSync(absPath, 'utf-8');
    const kind = absPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(absPath, code, ts.ScriptTarget.Latest, true, kind);
    files.set(absPath, sf);

    const declMap = new Map<string, ts.Expression>();
    const fnMap = new Map<string, ts.FunctionLikeDeclaration>();
    const ifaceMap = new Map<string, string[]>();
    const enumMap = new Map<string, Map<string, string>>();
    const importMap = new Map<string, { targetFile: string; importedName: string; isNamespace?: boolean }>();
    const reExportList: Array<{ targetFile: string; names?: Map<string, string> }> = [];
    const apiImportMap = new Map<string, string>();
    const callSiteMap = new Map<string, ts.CallExpression[]>();

    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            declMap.set(decl.name.text, decl.initializer);
            const unwrapped = unwrapExpression(decl.initializer);
            if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
              fnMap.set(decl.name.text, unwrapped);
            }
          }
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        fnMap.set(stmt.name.text, stmt);
      } else if (ts.isInterfaceDeclaration(stmt)) {
        ifaceMap.set(stmt.name.text, extractInterfaceKeys(stmt.members));
      } else if (ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
        ifaceMap.set(stmt.name.text, extractInterfaceKeys(stmt.type.members));
      } else if (ts.isEnumDeclaration(stmt)) {
        const members = new Map<string, string>();
        for (const member of stmt.members) {
          const memberName = getPropertyNameText(member.name);
          if (memberName && member.initializer && ts.isStringLiteralLike(member.initializer)) {
            members.set(memberName, member.initializer.text);
          }
        }
        enumMap.set(stmt.name.text, members);
      } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        const resolved = resolveImportPath(absPath, spec);
        const isSettingsApi = SETTINGS_API_MODULE_RE.test(spec);
        const clause = stmt.importClause;
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const importedName = el.propertyName ? el.propertyName.text : el.name.text;
            const localName = el.name.text;
            if (resolved) {
              importMap.set(localName, { targetFile: resolved, importedName });
            }
            if (isSettingsApi) {
              apiImportMap.set(localName, importedName);
            }
          }
        } else if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          const localName = clause.namedBindings.name.text;
          if (resolved) {
            importMap.set(localName, { targetFile: resolved, importedName: '*', isNamespace: true });
          }
          if (isSettingsApi) {
            apiImportMap.set(localName, '*');
          }
        }
      } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const resolved = resolveImportPath(absPath, stmt.moduleSpecifier.text);
        if (resolved) {
          if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
            const names = new Map<string, string>();
            for (const el of stmt.exportClause.elements) {
              const exported = el.name.text;
              const orig = el.propertyName ? el.propertyName.text : el.name.text;
              names.set(exported, orig);
            }
            reExportList.push({ targetFile: resolved, names });
          } else {
            reExportList.push({ targetFile: resolved });
          }
        }
      }
    }

    const indexCalls = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        if (ts.isIdentifier(node.expression)) {
          const name = node.expression.text;
          const list = callSiteMap.get(name) ?? [];
          list.push(node);
          callSiteMap.set(name, list);
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          const name = node.expression.name.text;
          const list = callSiteMap.get(name) ?? [];
          list.push(node);
          callSiteMap.set(name, list);
        }
      }
      ts.forEachChild(node, indexCalls);
    };
    indexCalls(sf);

    topLevelDecls.set(absPath, declMap);
    topLevelFunctions.set(absPath, fnMap);
    interfaces.set(absPath, ifaceMap);
    enums.set(absPath, enumMap);
    imports.set(absPath, importMap);
    reExports.set(absPath, reExportList);
    settingsApiImports.set(absPath, apiImportMap);
    localHelperCallSites.set(absPath, callSiteMap);
  };

  // Parse files containing setting calls, then transitively parse their local imports so constants/helpers resolve.
  const queue: string[] = [];
  for (const absPath of filePaths) {
    const code = fs.readFileSync(absPath, 'utf-8');
    if (QUICK_PREFILTER_RE.test(code)) {
      queue.push(absPath);
    }
  }
  const seenQueued = new Set<string>(queue);
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    parseFile(current);
    for (const imp of imports.get(current)?.values() ?? []) {
      if (!seenQueued.has(imp.targetFile)) {
        seenQueued.add(imp.targetFile);
        queue.push(imp.targetFile);
      }
    }
    for (const reExp of reExports.get(current) ?? []) {
      if (!seenQueued.has(reExp.targetFile)) {
        seenQueued.add(reExp.targetFile);
        queue.push(reExp.targetFile);
      }
    }
  }

  // Second pass: index cross-file calls to exported functions (including re-exports & local aliases)
  const resolveCanonicalTarget = (
    filePath: string,
    exportName: string,
    visited = new Set<string>(),
  ): string | null => {
    const key = `${filePath}::${exportName}`;
    if (visited.has(key)) return null;
    visited.add(key);
    if (topLevelFunctions.get(filePath)?.has(exportName)) {
      return key;
    }
    for (const reExp of reExports.get(filePath) ?? []) {
      if (reExp.names) {
        const orig = reExp.names.get(exportName);
        if (orig) {
          const found = resolveCanonicalTarget(reExp.targetFile, orig, visited);
          if (found) return found;
        }
      } else {
        const found = resolveCanonicalTarget(reExp.targetFile, exportName, visited);
        if (found) return found;
      }
    }
    return null;
  };

  for (const [absPath, callMap] of localHelperCallSites.entries()) {
    const fileImports = imports.get(absPath);
    const declMap = topLevelDecls.get(absPath);

    // Local aliases like `const readSetting = readWorkbenchSetting;`
    if (declMap) {
      for (const [aliasName, init] of declMap.entries()) {
        const unwrapped = unwrapExpression(init);
        if (ts.isIdentifier(unwrapped) && topLevelFunctions.get(absPath)?.has(unwrapped.text)) {
          const aliasCalls = callMap.get(aliasName);
          if (aliasCalls) {
            const targetKey = `${absPath}::${unwrapped.text}`;
            const bucket = exportedFunctionCallSites.get(targetKey) ?? [];
            for (const call of aliasCalls) bucket.push({ filePath: absPath, call });
            exportedFunctionCallSites.set(targetKey, bucket);
          }
        }
      }
    }

    if (!fileImports) continue;
    for (const [localName, imp] of fileImports.entries()) {
      if (imp.isNamespace) continue;
      const calls = callMap.get(localName);
      if (!calls || calls.length === 0) continue;
      const targetKey = resolveCanonicalTarget(imp.targetFile, imp.importedName);
      if (!targetKey) continue;
      const bucket = exportedFunctionCallSites.get(targetKey) ?? [];
      for (const call of calls) bucket.push({ filePath: absPath, call });
      exportedFunctionCallSites.set(targetKey, bucket);
    }
  }

  return {
    files,
    topLevelDecls,
    topLevelFunctions,
    interfaces,
    enums,
    imports,
    reExports,
    settingsApiImports,
    localHelperCallSites,
    exportedFunctionCallSites,
  };
}

interface LocalBinding {
  expr: ts.Expression;
  arrayIndex?: number;
}

function collectLocalBindings(node: ts.Node): Map<string, LocalBinding> {
  const bindings = new Map<string, LocalBinding>();
  let current: ts.Node | undefined = node;
  while (current) {
    if (ts.isBlock(current) || ts.isSourceFile(current)) {
      for (const stmt of current.statements) {
        if (stmt.pos >= node.pos) break;
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (!decl.initializer) continue;
            if (ts.isIdentifier(decl.name) && !bindings.has(decl.name.text)) {
              bindings.set(decl.name.text, { expr: decl.initializer });
            } else if (ts.isArrayBindingPattern(decl.name)) {
              decl.name.elements.forEach((el, idx) => {
                if (ts.isBindingElement(el) && ts.isIdentifier(el.name) && !bindings.has(el.name.text)) {
                  bindings.set(el.name.text, { expr: decl.initializer!, arrayIndex: idx });
                }
              });
            }
          }
        }
      }
    }
    current = current.parent;
  }
  return bindings;
}

function findEnclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | null {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isArrowFunction(current) ||
      ts.isFunctionExpression(current) ||
      ts.isMethodDeclaration(current)
    ) {
      return current;
    }
    current = current.parent;
  }
  return null;
}

function getEnclosingFunctionName(fn: ts.FunctionLikeDeclaration): string | null {
  if (ts.isFunctionDeclaration(fn) && fn.name) {
    return fn.name.text;
  }
  if (ts.isMethodDeclaration(fn) && ts.isIdentifier(fn.name)) {
    return fn.name.text;
  }
  if (fn.parent && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    return fn.parent.name.text;
  }
  if (fn.parent && ts.isPropertyAssignment(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    return fn.parent.name.text;
  }
  // Support `const persist = useCallback(async (key, value) => { ... }, [])`
  if (
    fn.parent &&
    ts.isCallExpression(fn.parent) &&
    fn.parent.parent &&
    ts.isVariableDeclaration(fn.parent.parent) &&
    ts.isIdentifier(fn.parent.parent.name)
  ) {
    return fn.parent.parent.name.text;
  }
  return null;
}

function hasExplicitPublicKeyPolicyGuard(fn: ts.FunctionLikeDeclaration, identifierName: string): boolean {
  let guarded = false;
  const walk = (n: ts.Node) => {
    if (guarded) return;
    if (ts.isCallExpression(n)) {
      const callee = ts.isIdentifier(n.expression)
        ? n.expression.text
        : ts.isPropertyAccessExpression(n.expression)
          ? n.expression.name.text
          : null;
      if (
        (callee === 'isAllowedPublicSettingKey' ||
          callee === 'ensurePublicSettingKey' ||
          callee === 'ensurePublicSettingPrefix') &&
        n.arguments.length >= 1 &&
        ts.isIdentifier(n.arguments[0]) &&
        n.arguments[0].text === identifierName
      ) {
        guarded = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(fn);
  return guarded;
}

interface ResolveResult {
  values: string[];
  runtimeGuarded?: boolean;
}

function resolveIdentifierDecl(
  project: ParsedProject,
  filePath: string,
  name: string,
  visited = new Set<string>(),
): {
  filePath: string;
  expr?: ts.Expression;
  fn?: ts.FunctionLikeDeclaration;
  enumMembers?: Map<string, string>;
  interfaceKeys?: string[];
} | null {
  const visitKey = `${filePath}::${name}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  const localTop = project.topLevelDecls.get(filePath)?.get(name);
  const localFn = project.topLevelFunctions.get(filePath)?.get(name);
  if (localTop || localFn) return { filePath, expr: localTop, fn: localFn };

  const localEnum = project.enums.get(filePath)?.get(name);
  if (localEnum) return { filePath, enumMembers: localEnum };

  const localIface = project.interfaces.get(filePath)?.get(name);
  if (localIface) return { filePath, interfaceKeys: localIface };

  const imp = project.imports.get(filePath)?.get(name);
  if (imp && !imp.isNamespace) {
    return resolveIdentifierDecl(project, imp.targetFile, imp.importedName, visited);
  }

  for (const reExp of project.reExports.get(filePath) ?? []) {
    if (reExp.names) {
      const orig = reExp.names.get(name);
      if (orig) {
        const found = resolveIdentifierDecl(project, reExp.targetFile, orig, visited);
        if (found) return found;
      }
    } else {
      const found = resolveIdentifierDecl(project, reExp.targetFile, name, visited);
      if (found) return found;
    }
  }

  return null;
}

function combineCartesian(parts: string[][], max = 64): string[] {
  let acc = [''];
  for (const choices of parts) {
    const next: string[] = [];
    for (const prefix of acc) {
      for (const choice of choices) {
        next.push(prefix + choice);
        if (next.length >= max) return next;
      }
    }
    acc = next;
  }
  return acc;
}

function collectReturnExpressions(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) {
    return [fn.body];
  }
  const returns: ts.Expression[] = [];
  const walk = (n: ts.Node) => {
    if (n !== fn && (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n))) {
      return;
    }
    if (ts.isReturnStatement(n) && n.expression) {
      returns.push(n.expression);
    }
    ts.forEachChild(n, walk);
  };
  walk(fn.body);
  return returns;
}

function resolveFunctionReturnValues(
  project: ParsedProject,
  fnFilePath: string,
  fn: ts.FunctionLikeDeclaration,
  depth: number,
): string[] {
  if (depth > 8) return [];
  const returnExprs = collectReturnExpressions(fn);
  const values: string[] = [];
  for (const retExpr of returnExprs) {
    const localBindings = collectLocalBindings(retExpr);
    const res = resolveExpressionValues(project, fnFilePath, retExpr, localBindings, retExpr, depth + 1);
    values.push(...res.values);
  }
  return [...new Set(values)];
}

function resolveTypeKeys(
  project: ParsedProject,
  filePath: string,
  typeNode: ts.TypeNode,
): string[] {
  if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
    return [typeNode.literal.text];
  }
  if (ts.isUnionTypeNode(typeNode)) {
    return [...new Set(typeNode.types.flatMap((t) => resolveTypeKeys(project, filePath, t)))];
  }
  if (ts.isTypeOperatorNode(typeNode) && typeNode.operator === ts.SyntaxKind.KeyOfKeyword) {
    if (ts.isTypeReferenceNode(typeNode.type) && ts.isIdentifier(typeNode.type.typeName)) {
      const decl = resolveIdentifierDecl(project, filePath, typeNode.type.typeName.text);
      if (decl?.interfaceKeys) return decl.interfaceKeys;
    }
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const decl = resolveIdentifierDecl(project, filePath, typeNode.typeName.text);
    if (decl?.interfaceKeys) return decl.interfaceKeys;
  }
  return [];
}

function resolveIndexedArrayValues(
  project: ParsedProject,
  filePath: string,
  rawExpr: ts.Expression,
  arrayIndex: number,
  localBindings: Map<string, LocalBinding>,
  contextNode: ts.Node,
  depth: number,
): string[] {
  if (depth > 8) return [];
  const expr = unwrapExpression(rawExpr);

  if (ts.isArrayLiteralExpression(expr)) {
    const target = expr.elements[arrayIndex];
    if (!target || ts.isSpreadElement(target)) return [];
    return resolveExpressionValues(project, filePath, target, localBindings, contextNode, depth + 1).values;
  }

  if (ts.isConditionalExpression(expr)) {
    return [
      ...new Set([
        ...resolveIndexedArrayValues(project, filePath, expr.whenTrue, arrayIndex, localBindings, contextNode, depth + 1),
        ...resolveIndexedArrayValues(project, filePath, expr.whenFalse, arrayIndex, localBindings, contextNode, depth + 1),
      ]),
    ];
  }

  if (ts.isIdentifier(expr)) {
    const local = localBindings.get(expr.text);
    if (local && local.expr !== expr && local.arrayIndex === undefined) {
      return resolveIndexedArrayValues(project, filePath, local.expr, arrayIndex, localBindings, contextNode, depth + 1);
    }
    const decl = resolveIdentifierDecl(project, filePath, expr.text);
    if (decl?.expr) {
      return resolveIndexedArrayValues(project, decl.filePath, decl.expr, arrayIndex, new Map(), decl.expr, depth + 1);
    }
  }

  if (ts.isElementAccessExpression(expr)) {
    const objResolved = resolveObjectExpression(project, filePath, expr.expression, localBindings, contextNode, depth + 1);
    if (objResolved?.objectLiteral) {
      const values: string[] = [];
      for (const prop of objResolved.objectLiteral.properties) {
        if (ts.isPropertyAssignment(prop)) {
          values.push(
            ...resolveIndexedArrayValues(
              project,
              objResolved.filePath,
              prop.initializer,
              arrayIndex,
              new Map(),
              prop.initializer,
              depth + 1,
            ),
          );
        }
      }
      return [...new Set(values)];
    }
  }

  return [];
}

function resolveExpressionValues(
  project: ParsedProject,
  filePath: string,
  rawExpr: ts.Expression,
  localBindings: Map<string, LocalBinding>,
  contextNode: ts.Node,
  depth = 0,
): ResolveResult {
  if (depth > 8) return { values: [] };
  const expr = unwrapExpression(rawExpr);

  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return { values: [expr.text] };
  }

  if (ts.isTemplateExpression(expr)) {
    const parts: string[][] = [[expr.head.text]];
    for (const span of expr.templateSpans) {
      const resolved = resolveExpressionValues(
        project,
        filePath,
        span.expression,
        localBindings,
        contextNode,
        depth + 1,
      );
      parts.push(resolved.values.length > 0 ? resolved.values : ['sample']);
      parts.push([span.literal.text]);
    }
    return { values: combineCartesian(parts) };
  }

  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveExpressionValues(project, filePath, expr.left, localBindings, contextNode, depth + 1);
    const right = resolveExpressionValues(project, filePath, expr.right, localBindings, contextNode, depth + 1);
    return {
      values: combineCartesian([
        left.values.length > 0 ? left.values : ['sample'],
        right.values.length > 0 ? right.values : ['sample'],
      ]),
    };
  }

  if (ts.isConditionalExpression(expr)) {
    const whenTrue = resolveExpressionValues(project, filePath, expr.whenTrue, localBindings, contextNode, depth + 1);
    const whenFalse = resolveExpressionValues(project, filePath, expr.whenFalse, localBindings, contextNode, depth + 1);
    return { values: [...new Set([...whenTrue.values, ...whenFalse.values])] };
  }

  if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    const left = resolveExpressionValues(project, filePath, expr.left, localBindings, contextNode, depth + 1);
    const right = resolveExpressionValues(project, filePath, expr.right, localBindings, contextNode, depth + 1);
    return { values: [...new Set([...left.values, ...right.values])] };
  }

  if (ts.isArrayLiteralExpression(expr)) {
    const values: string[] = [];
    for (const el of expr.elements) {
      if (ts.isSpreadElement(el)) {
        const spread = resolveExpressionValues(project, filePath, el.expression, localBindings, contextNode, depth + 1);
        values.push(...spread.values);
      } else {
        const item = resolveExpressionValues(project, filePath, el, localBindings, contextNode, depth + 1);
        values.push(...item.values);
      }
    }
    return { values: [...new Set(values)] };
  }

  if (ts.isIdentifier(expr)) {
    const name = expr.text;

    // 1. Check enclosing function explicit policy guard
    const fn = findEnclosingFunction(contextNode);
    if (fn && hasExplicitPublicKeyPolicyGuard(fn, name)) {
      return { values: [], runtimeGuarded: true };
    }

    // 2. Check local bindings in scope (including destructured array tuples like `const [field, key] = toggle`)
    const localBinding = localBindings.get(name);
    if (localBinding && localBinding.expr !== expr) {
      if (localBinding.arrayIndex !== undefined) {
        const indexed = resolveIndexedArrayValues(
          project,
          filePath,
          localBinding.expr,
          localBinding.arrayIndex,
          localBindings,
          contextNode,
          depth + 1,
        );
        if (indexed.length > 0) return { values: indexed };
      } else {
        const resolved = resolveExpressionValues(project, filePath, localBinding.expr, localBindings, contextNode, depth + 1);
        if (resolved.values.length > 0 || resolved.runtimeGuarded) return resolved;
      }
    }

    // 3. Check if `name` is a loop variable in `for (const name of iterable)` or `.map(([name, ...]) => ...)`
    let parent: ts.Node | undefined = contextNode.parent;
    while (parent) {
      if (ts.isForOfStatement(parent) && ts.isVariableDeclarationList(parent.initializer)) {
        const decl = parent.initializer.declarations[0];
        if (decl && ts.isIdentifier(decl.name) && decl.name.text === name) {
          return resolveExpressionValues(project, filePath, parent.expression, localBindings, parent, depth + 1);
        }
        if (decl && ts.isArrayBindingPattern(decl.name)) {
          const idx = decl.name.elements.findIndex(
            (el) => ts.isBindingElement(el) && ts.isIdentifier(el.name) && el.name.text === name,
          );
          if (idx === 0) {
            const tupleKeys = resolveTupleFirstElements(project, filePath, parent.expression, localBindings, parent, depth + 1);
            if (tupleKeys.length > 0) return { values: tupleKeys };
          }
        }
      }
      if (
        (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) &&
        parent.parent &&
        ts.isCallExpression(parent.parent) &&
        ts.isPropertyAccessExpression(parent.parent.expression)
      ) {
        const methodName = parent.parent.expression.name.text;
        if (['map', 'forEach', 'flatMap', 'filter'].includes(methodName)) {
          const firstParam = parent.parameters[0];
          if (firstParam && ts.isIdentifier(firstParam.name) && firstParam.name.text === name) {
            const target = parent.parent.expression.expression;
            const targetRes = resolveExpressionValues(project, filePath, target, localBindings, parent.parent, depth + 1);
            if (targetRes.values.length > 0) return targetRes;
          }
          if (firstParam && ts.isArrayBindingPattern(firstParam.name)) {
            const idx = firstParam.name.elements.findIndex(
              (el) => ts.isBindingElement(el) && ts.isIdentifier(el.name) && el.name.text === name,
            );
            if (idx === 0) {
              const target = parent.parent.expression.expression;
              const tupleKeys = resolveTupleFirstElements(project, filePath, target, localBindings, parent.parent, depth + 1);
              if (tupleKeys.length > 0) return { values: tupleKeys };
            }
          }
        }
      }
      parent = parent.parent;
    }

    // 4. Check if `name` is a parameter of an enclosing function (trace local + cross-file call sites & keyof types)
    let fnCursor: ts.FunctionLikeDeclaration | null = fn;
    while (fnCursor) {
      const paramIdx = fnCursor.parameters.findIndex(
        (p) => ts.isIdentifier(p.name) && p.name.text === name,
      );
      if (paramIdx >= 0) {
        const param = fnCursor.parameters[paramIdx];
        const values: string[] = [];
        if (param.initializer) {
          values.push(
            ...resolveExpressionValues(project, filePath, param.initializer, localBindings, fnCursor, depth + 1).values,
          );
        }
        if (param.type) {
          values.push(...resolveTypeKeys(project, filePath, param.type));
        }
        const fnName = getEnclosingFunctionName(fnCursor);
        if (fnName) {
          const localCalls = project.localHelperCallSites.get(filePath)?.get(fnName) ?? [];
          for (const call of localCalls) {
            const arg = call.arguments[paramIdx];
            if (arg) {
              const callLocal = collectLocalBindings(call);
              values.push(
                ...resolveExpressionValues(project, filePath, arg, callLocal, call, depth + 1).values,
              );
            }
          }
          const crossFileCalls = project.exportedFunctionCallSites.get(`${filePath}::${fnName}`) ?? [];
          for (const { filePath: callerFile, call } of crossFileCalls) {
            const arg = call.arguments[paramIdx];
            if (arg) {
              const callLocal = collectLocalBindings(call);
              values.push(
                ...resolveExpressionValues(project, callerFile, arg, callLocal, call, depth + 1).values,
              );
            }
          }
        }
        if (values.length > 0) {
          return { values: [...new Set(values)] };
        }
        break;
      }
      fnCursor = findEnclosingFunction(fnCursor);
    }

    // 5. Top-level or imported declaration
    const decl = resolveIdentifierDecl(project, filePath, name);
    if (decl?.expr) {
      return resolveExpressionValues(project, decl.filePath, decl.expr, new Map(), decl.expr, depth + 1);
    }
    return { values: [] };
  }

  if (ts.isPropertyAccessExpression(expr)) {
    const objExpr = unwrapExpression(expr.expression);
    const propName = expr.name.text;
    const objResolved = resolveObjectExpression(project, filePath, objExpr, localBindings, contextNode, depth + 1);
    if (objResolved) {
      if (objResolved.enumMembers?.has(propName)) {
        return { values: [objResolved.enumMembers.get(propName)!] };
      }
      if (objResolved.objectLiteral) {
        const propVal = findObjectPropertyValue(objResolved.objectLiteral, propName);
        if (propVal) {
          return resolveExpressionValues(project, objResolved.filePath, propVal, new Map(), propVal, depth + 1);
        }
      }
    }
    if (ts.isIdentifier(objExpr)) {
      const imp = project.imports.get(filePath)?.get(objExpr.text);
      if (imp?.isNamespace) {
        const decl = resolveIdentifierDecl(project, imp.targetFile, propName);
        if (decl?.expr) {
          return resolveExpressionValues(project, decl.filePath, decl.expr, new Map(), decl.expr, depth + 1);
        }
      }
    }
    return { values: [] };
  }

  if (ts.isElementAccessExpression(expr)) {
    const objExpr = unwrapExpression(expr.expression);
    const objResolved = resolveObjectExpression(project, filePath, objExpr, localBindings, contextNode, depth + 1);
    if (objResolved?.objectLiteral) {
      const idxRes = resolveExpressionValues(
        project,
        filePath,
        expr.argumentExpression,
        localBindings,
        contextNode,
        depth + 1,
      );
      const values: string[] = [];
      if (idxRes.values.length > 0) {
        for (const key of idxRes.values) {
          const propVal = findObjectPropertyValue(objResolved.objectLiteral, key);
          if (propVal) {
            values.push(
              ...resolveExpressionValues(project, objResolved.filePath, propVal, new Map(), propVal, depth + 1).values,
            );
          }
        }
      } else {
        for (const prop of objResolved.objectLiteral.properties) {
          if (ts.isPropertyAssignment(prop)) {
            values.push(
              ...resolveExpressionValues(
                project,
                objResolved.filePath,
                prop.initializer,
                new Map(),
                prop.initializer,
                depth + 1,
              ).values,
            );
          }
        }
      }
      return { values: [...new Set(values)] };
    }
    return { values: [] };
  }

  if (ts.isCallExpression(expr)) {
    // Handle `Object.values(MAP)` / `Object.keys(MAP)` / `.map(...)` / `.filter(...)` / `.trim()`
    if (ts.isPropertyAccessExpression(expr.expression)) {
      const method = expr.expression.name.text;
      if (ts.isIdentifier(expr.expression.expression) && expr.expression.expression.text === 'Object') {
        if (method === 'values' && expr.arguments.length === 1) {
          const objResolved = resolveObjectExpression(project, filePath, expr.arguments[0], localBindings, contextNode, depth + 1);
          if (objResolved?.objectLiteral) {
            const values: string[] = [];
            for (const prop of objResolved.objectLiteral.properties) {
              if (ts.isPropertyAssignment(prop)) {
                values.push(
                  ...resolveExpressionValues(
                    project,
                    objResolved.filePath,
                    prop.initializer,
                    new Map(),
                    prop.initializer,
                    depth + 1,
                  ).values,
                );
              }
            }
            return { values: [...new Set(values)] };
          }
        }
        if (method === 'keys' && expr.arguments.length === 1) {
          const objResolved = resolveObjectExpression(project, filePath, expr.arguments[0], localBindings, contextNode, depth + 1);
          if (objResolved?.objectLiteral) {
            return {
              values: extractObjectLiteralKeys(project, objResolved.filePath, objResolved.objectLiteral, new Map(), contextNode, depth + 1),
            };
          }
        }
      }
      if (method === 'trim' && expr.arguments.length === 0) {
        return resolveExpressionValues(project, filePath, expr.expression.expression, localBindings, contextNode, depth + 1);
      }
      if (method === 'map' && expr.arguments.length >= 1) {
        const cb = unwrapExpression(expr.arguments[0]);
        if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
          const values = resolveFunctionReturnValues(project, filePath, cb, depth + 1);
          if (values.length > 0) return { values };
        }
      }
      if (method === 'filter' || method === 'slice') {
        return resolveExpressionValues(project, filePath, expr.expression.expression, localBindings, contextNode, depth + 1);
      }
    }

    // Handle local or imported key-builder functions (e.g. `getStorageKey(id)`, `essaySessionModeKey(id)`)
    if (ts.isIdentifier(expr.expression)) {
      const fnName = expr.expression.text;
      const localBinding = localBindings.get(fnName);
      if (localBinding && localBinding.arrayIndex === undefined) {
        const unwrapped = unwrapExpression(localBinding.expr);
        if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
          const values = resolveFunctionReturnValues(project, filePath, unwrapped, depth + 1);
          if (values.length > 0) return { values };
        }
      }
      const decl = resolveIdentifierDecl(project, filePath, fnName);
      if (decl?.fn) {
        const values = resolveFunctionReturnValues(project, decl.filePath, decl.fn, depth + 1);
        if (values.length > 0) return { values };
      }
    }
  }

  return { values: [] };
}

function resolveObjectExpression(
  project: ParsedProject,
  filePath: string,
  rawExpr: ts.Expression,
  localBindings: Map<string, LocalBinding>,
  contextNode: ts.Node,
  depth: number,
): { filePath: string; objectLiteral?: ts.ObjectLiteralExpression; enumMembers?: Map<string, string> } | null {
  if (depth > 8) return null;
  const expr = unwrapExpression(rawExpr);
  if (ts.isObjectLiteralExpression(expr)) {
    return { filePath, objectLiteral: expr };
  }
  if (ts.isIdentifier(expr)) {
    const localBinding = localBindings.get(expr.text);
    if (localBinding && localBinding.expr !== expr && localBinding.arrayIndex === undefined) {
      return resolveObjectExpression(project, filePath, localBinding.expr, localBindings, contextNode, depth + 1);
    }
    const decl = resolveIdentifierDecl(project, filePath, expr.text);
    if (decl?.enumMembers) {
      return { filePath: decl.filePath, enumMembers: decl.enumMembers };
    }
    if (decl?.expr) {
      return resolveObjectExpression(project, decl.filePath, decl.expr, new Map(), decl.expr, depth + 1);
    }
  }
  return null;
}

function findObjectPropertyValue(obj: ts.ObjectLiteralExpression, propName: string): ts.Expression | null {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = getPropertyNameText(prop.name);
      if (name === propName) return prop.initializer;
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      if (prop.name.text === propName) return prop.name;
    }
  }
  return null;
}

function extractObjectLiteralKeys(
  project: ParsedProject,
  filePath: string,
  obj: ts.ObjectLiteralExpression,
  localBindings: Map<string, LocalBinding>,
  contextNode: ts.Node,
  depth: number,
): string[] {
  const keys: string[] = [];
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      if (ts.isComputedPropertyName(prop.name)) {
        const res = resolveExpressionValues(project, filePath, prop.name.expression, localBindings, contextNode, depth + 1);
        keys.push(...res.values);
      } else {
        const name = getPropertyNameText(prop.name);
        if (name) keys.push(name);
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      keys.push(prop.name.text);
    }
  }
  return [...new Set(keys)];
}

function resolveSaveSettingsObjectKeys(
  project: ParsedProject,
  filePath: string,
  rawExpr: ts.Expression,
  localBindings: Map<string, LocalBinding>,
  contextNode: ts.Node,
): string[] {
  const objResolved = resolveObjectExpression(project, filePath, rawExpr, localBindings, contextNode, 0);
  if (objResolved?.objectLiteral) {
    const literal = objResolved.objectLiteral;
    // A preference batch starts empty and is populated from a fixed list of
    // [publicKey, field, fallback] tuples. Inspect all writes, including keys
    // filtered out of a particular save. Unknown writes must fail closed.
    if (!literal.properties.length && ts.isIdentifier(rawExpr) && ts.isVariableDeclaration(literal.parent)) {
      const owner = findEnclosingFunction(literal);
      if (!owner?.body) return [];
      const keys = new Set<string>();
      let unresolved = false;
      const visit = (node: ts.Node) => {
        if (!ts.isIdentifier(node) || node.text !== rawExpr.text) return ts.forEachChild(node, visit);
        const access = node.parent;
        if (node === rawExpr || access === literal.parent || ts.isShorthandPropertyAssignment(access)) return;
        if (!ts.isElementAccessExpression(access) || access.expression !== node ||
            !ts.isBinaryExpression(access.parent) || access.parent.left !== access ||
            access.parent.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
          unresolved = true;
          return;
        }
        const index = access.argumentExpression;
        const loop = ts.findAncestor(access, ts.isForOfStatement);
        if (!ts.isIdentifier(index) || !loop || !ts.isVariableDeclarationList(loop.initializer)
            || !(loop.initializer.flags & ts.NodeFlags.Const)) {
          unresolved = true;
          return;
        }
        const pattern = loop.initializer.declarations[0]?.name;
        const first = pattern && ts.isArrayBindingPattern(pattern) && pattern.elements[0];
        const fields = ts.isIdentifier(loop.expression) && collectLocalBindings(loop).get(loop.expression.text)?.expr;
        const tuples = fields && ts.isVariableDeclaration(fields.parent) &&
          ts.isVariableDeclarationList(fields.parent.parent) && (fields.parent.parent.flags & ts.NodeFlags.Const) &&
          unwrapExpression(fields);
        if (!first || !ts.isBindingElement(first) || !ts.isIdentifier(first.name) || first.name.text !== index.text ||
            !tuples || !ts.isArrayLiteralExpression(tuples)) {
          unresolved = true;
          return;
        }
        for (const tuple of tuples.elements) {
          if (ts.isArrayLiteralExpression(tuple) && tuple.elements.length && ts.isStringLiteral(tuple.elements[0])) {
            keys.add(tuple.elements[0].text);
          } else unresolved = true;
        }
      };
      visit(owner.body);
      return unresolved ? [] : [...keys];
    }
    return extractObjectLiteralKeys(project, objResolved.filePath, objResolved.objectLiteral, localBindings, contextNode, 0);
  }
  // Support `Object.fromEntries(Object.entries(typedObj).map(...))`
  const expr = unwrapExpression(rawExpr);
  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    ts.isIdentifier(expr.expression.expression) &&
    expr.expression.expression.text === 'Object' &&
    expr.expression.name.text === 'fromEntries' &&
    expr.arguments.length === 1
  ) {
    const inner = unwrapExpression(expr.arguments[0]);
    if (
      ts.isCallExpression(inner) &&
      ts.isPropertyAccessExpression(inner.expression) &&
      inner.expression.name.text === 'map'
    ) {
      const entriesCall = unwrapExpression(inner.expression.expression);
      if (
        ts.isCallExpression(entriesCall) &&
        ts.isPropertyAccessExpression(entriesCall.expression) &&
        ts.isIdentifier(entriesCall.expression.expression) &&
        entriesCall.expression.expression.text === 'Object' &&
        entriesCall.expression.name.text === 'entries' &&
        entriesCall.arguments.length === 1
      ) {
        const target = unwrapExpression(entriesCall.arguments[0]);
        if (ts.isIdentifier(target)) {
          let fnCursor = findEnclosingFunction(contextNode);
          while (fnCursor) {
            const param = fnCursor.parameters.find(
              (p) => ts.isIdentifier(p.name) && p.name.text === target.text,
            );
            if (param?.type) {
              return resolveTypeKeys(project, filePath, param.type);
            }
            fnCursor = findEnclosingFunction(fnCursor);
          }
        }
      }
    }
  }
  return [];
}

function resolveTupleFirstElements(
  project: ParsedProject,
  filePath: string,
  rawExpr: ts.Expression,
  localBindings: Map<string, LocalBinding>,
  contextNode: ts.Node,
  depth: number,
): string[] {
  const expr = unwrapExpression(rawExpr);
  if (ts.isIdentifier(expr)) {
    const fn = findEnclosingFunction(contextNode);
    const collected: string[] = [];
    if (fn) {
      const walk = (n: ts.Node) => {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ts.isIdentifier(n.expression.expression) &&
          n.expression.expression.text === expr.text &&
          n.expression.name.text === 'push'
        ) {
          for (const arg of n.arguments) {
            const unwrapped = unwrapExpression(arg);
            if (ts.isArrayLiteralExpression(unwrapped) && unwrapped.elements.length >= 1) {
              const first = resolveExpressionValues(project, filePath, unwrapped.elements[0], localBindings, n, depth + 1);
              collected.push(...first.values);
            }
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(fn);
    }
    const localBinding = localBindings.get(expr.text);
    if (localBinding && localBinding.expr !== expr && localBinding.arrayIndex === undefined) {
      collected.push(...resolveTupleFirstElements(project, filePath, localBinding.expr, localBindings, contextNode, depth + 1));
    }
    return [...new Set(collected)];
  }
  if (ts.isArrayLiteralExpression(expr)) {
    const collected: string[] = [];
    for (const el of expr.elements) {
      const unwrapped = unwrapExpression(el);
      if (ts.isArrayLiteralExpression(unwrapped) && unwrapped.elements.length >= 1) {
        const first = resolveExpressionValues(project, filePath, unwrapped.elements[0], localBindings, contextNode, depth + 1);
        collected.push(...first.values);
      }
    }
    return [...new Set(collected)];
  }
  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    ts.isIdentifier(expr.expression.expression) &&
    expr.expression.expression.text === 'Object' &&
    expr.expression.name.text === 'entries' &&
    expr.arguments.length === 1
  ) {
    const objResolved = resolveObjectExpression(project, filePath, expr.arguments[0], localBindings, contextNode, depth + 1);
    if (objResolved?.objectLiteral) {
      return extractObjectLiteralKeys(project, objResolved.filePath, objResolved.objectLiteral, localBindings, contextNode, depth + 1);
    }
  }
  return [];
}

function validateCandidate(
  mode: 'key' | 'prefix',
  candidate: string,
): string | null {
  try {
    if (mode === 'key') {
      ensurePublicSettingKey(candidate);
    } else {
      ensurePublicSettingPrefix(candidate);
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function scanSingleSourceText(virtualRelPath: string, code: string): Violation[] {
  const absPath = path.join(REPO_ROOT, virtualRelPath);
  const kind = absPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(absPath, code, ts.ScriptTarget.Latest, true, kind);

  const declMap = new Map<string, ts.Expression>();
  const fnMap = new Map<string, ts.FunctionLikeDeclaration>();
  const ifaceMap = new Map<string, string[]>();
  const enumMap = new Map<string, Map<string, string>>();
  const importMap = new Map<string, { targetFile: string; importedName: string; isNamespace?: boolean }>();
  const apiImportMap = new Map<string, string>();
  const callSiteMap = new Map<string, ts.CallExpression[]>();

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          declMap.set(decl.name.text, decl.initializer);
          const unwrapped = unwrapExpression(decl.initializer);
          if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
            fnMap.set(decl.name.text, unwrapped);
          }
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      fnMap.set(stmt.name.text, stmt);
    } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const isSettingsApi = SETTINGS_API_MODULE_RE.test(spec);
      const clause = stmt.importClause;
      if (isSettingsApi && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          apiImportMap.set(el.name.text, importedName);
        }
      }
    }
  }

  const indexCalls = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        const list = callSiteMap.get(node.expression.text) ?? [];
        list.push(node);
        callSiteMap.set(node.expression.text, list);
      }
    }
    ts.forEachChild(node, indexCalls);
  };
  indexCalls(sf);

  const project: ParsedProject = {
    files: new Map([[absPath, sf]]),
    topLevelDecls: new Map([[absPath, declMap]]),
    topLevelFunctions: new Map([[absPath, fnMap]]),
    interfaces: new Map([[absPath, ifaceMap]]),
    enums: new Map([[absPath, enumMap]]),
    imports: new Map([[absPath, importMap]]),
    reExports: new Map([[absPath, []]]),
    settingsApiImports: new Map([[absPath, apiImportMap]]),
    localHelperCallSites: new Map([[absPath, callSiteMap]]),
    exportedFunctionCallSites: new Map(),
  };

  return scanProjectFiles(project).violations;
}

function scanProjectFiles(project: ParsedProject): { checkedCount: number; violations: Violation[] } {
  const violations: Violation[] = [];
  let checkedCount = 0;

  for (const [absPath, sf] of project.files.entries()) {
    const rel = toPosixRel(absPath);
    if (GENERIC_WRAPPER_FILES.has(rel)) continue;

    const apiImports = project.settingsApiImports.get(absPath) ?? new Map<string, string>();

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const localBindings = collectLocalBindings(node);

        // Case 1: invoke / tauriInvoke / invokeFn / TauriAPI.invoke
        let isInvokeCall = false;
        if (ts.isIdentifier(node.expression)) {
          const name = node.expression.text;
          if (name === 'invoke' || name === 'tauriInvoke' || name === 'invokeFn') {
            isInvokeCall = true;
          }
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          const prop = node.expression.name.text;
          if (prop === 'invoke' || prop === 'tauriInvoke') {
            isInvokeCall = true;
          }
        }

        if (isInvokeCall && node.arguments.length >= 2) {
          const cmdArg = unwrapExpression(node.arguments[0]);
          if (ts.isStringLiteralLike(cmdArg)) {
            const cmd = cmdArg.text;
            const isKeyCmd = KEY_IPC_COMMANDS.has(cmd);
            const isPrefixCmd = PREFIX_IPC_COMMANDS.has(cmd);
            if (isKeyCmd || isPrefixCmd) {
              const payload = unwrapExpression(node.arguments[1]);
              const fieldName = isKeyCmd ? 'key' : 'prefix';
              const mode = isKeyCmd ? 'key' : 'prefix';
              if (ts.isObjectLiteralExpression(payload)) {
                const valueExpr = findObjectPropertyValue(payload, fieldName);
                if (valueExpr) {
                  checkedCount++;
                  const res = resolveExpressionValues(project, absPath, valueExpr, localBindings, node);
                  if (!res.runtimeGuarded) {
                    if (res.values.length === 0) {
                      violations.push({
                        file: rel,
                        line,
                        callKind: `invoke('${cmd}')`,
                        expressionText: valueExpr.getText(sf),
                        reason: `Unresolvable dynamic ${fieldName} without isAllowedPublicSettingKey guard`,
                      });
                    } else {
                      for (const candidate of res.values) {
                        const err = validateCandidate(mode, candidate);
                        if (err) {
                          violations.push({
                            file: rel,
                            line,
                            callKind: `invoke('${cmd}')`,
                            expressionText: valueExpr.getText(sf),
                            candidate,
                            reason: err,
                          });
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }

        // Case 2: Wrapper calls (TauriAPI.getSetting / imported getSetting / saveSetting / deleteSetting / getSettings / saveSettings)
        let wrapperName: string | null = null;
        if (ts.isIdentifier(node.expression)) {
          const mapped = apiImports.get(node.expression.text);
          if (
            mapped &&
            (SETTINGS_WRAPPER_SINGLE_KEY.has(mapped) ||
              SETTINGS_WRAPPER_MULTI_KEYS.has(mapped) ||
              SETTINGS_WRAPPER_OBJECT_KEYS.has(mapped))
          ) {
            wrapperName = mapped;
          }
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          const prop = node.expression.name.text;
          const obj = node.expression.expression;
          const isTauriApi =
            (ts.isIdentifier(obj) && (obj.text === 'TauriAPI' || apiImports.get(obj.text) === '*')) ||
            (ts.isPropertyAccessExpression(obj) && obj.name.text === 'TauriAPI');
          if (
            isTauriApi &&
            (SETTINGS_WRAPPER_SINGLE_KEY.has(prop) ||
              SETTINGS_WRAPPER_MULTI_KEYS.has(prop) ||
              SETTINGS_WRAPPER_OBJECT_KEYS.has(prop))
          ) {
            wrapperName = prop;
          }
        }

        if (wrapperName && node.arguments.length >= 1) {
          const firstArg = node.arguments[0];
          if (SETTINGS_WRAPPER_SINGLE_KEY.has(wrapperName) || SETTINGS_WRAPPER_MULTI_KEYS.has(wrapperName)) {
            checkedCount++;
            const res = resolveExpressionValues(project, absPath, firstArg, localBindings, node);
            if (!res.runtimeGuarded) {
              if (res.values.length === 0) {
                violations.push({
                  file: rel,
                  line,
                  callKind: wrapperName,
                  expressionText: firstArg.getText(sf),
                  reason: 'Unresolvable dynamic setting key without isAllowedPublicSettingKey guard',
                });
              } else {
                for (const candidate of res.values) {
                  const err = validateCandidate('key', candidate);
                  if (err) {
                    violations.push({
                      file: rel,
                      line,
                      callKind: wrapperName,
                      expressionText: firstArg.getText(sf),
                      candidate,
                      reason: err,
                    });
                  }
                }
              }
            }
          } else if (SETTINGS_WRAPPER_OBJECT_KEYS.has(wrapperName)) {
            checkedCount++;
            const keys = resolveSaveSettingsObjectKeys(project, absPath, firstArg, localBindings, node);
            if (keys.length === 0) {
              violations.push({
                file: rel,
                line,
                callKind: wrapperName,
                expressionText: firstArg.getText(sf),
                reason: 'Unresolvable object argument to saveSettings',
              });
            } else {
              for (const candidate of keys) {
                const err = validateCandidate('key', candidate);
                if (err) {
                  violations.push({
                    file: rel,
                    line,
                    callKind: wrapperName,
                    expressionText: firstArg.getText(sf),
                    candidate,
                    reason: err,
                  });
                }
              }
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  return { checkedCount, violations };
}

function scanAllSettingCalls(): { checkedCount: number; violations: Violation[] } {
  const filePaths = collectSourceFiles(SRC_ROOT);
  const project = buildProject(filePaths);
  return scanProjectFiles(project);
}

describe('settings public key policy AST contract', () => {
  it('ensures every non-test renderer setting IPC & wrapper call complies with host public-key-policy', () => {
    const { checkedCount, violations } = scanAllSettingCalls();
    expect(checkedCount).toBeGreaterThan(50);

    if (violations.length > 0) {
      const formatted = violations
        .map(
          (v) =>
            `  - ${v.file}:${v.line} [${v.callKind}] expr=${v.expressionText}` +
            `${v.candidate !== undefined ? ` candidate=${JSON.stringify(v.candidate)}` : ''} -> ${v.reason}`,
        )
        .join('\n');
      expect.fail(
        `Found ${violations.length} public setting key policy violation(s) across src/:\n${formatted}`,
      );
    }
  }, 30_000);

  it('audits every tuple in a filtered settings batch and rejects unresolved writes', () => {
    const batch = (key: string, extra = '') => scanSingleSourceText('src/synthetic/preferences.ts', `
      import { saveSettings } from '@/utils/settingsApi';
      const fields = [['theme', 'theme'], [${key}, 'token']] as const;
      function save(config, changed) {
        const values = {};
        for (const [key, field] of fields) {
          if (!changed.has(key)) continue;
          values[key] = config[field];
        }
        ${extra}
        return { values, save: () => saveSettings(values) };
      }
    `);
    expect(batch("'auto_save'")).toEqual([]);
    expect(batch("'deepseek.api_key'").map(v => v.candidate)).toEqual(['deepseek.api_key']);
    expect(batch('unknown')).toHaveLength(1);
    expect(batch("'auto_save'", 'values[unknown] = 1;')).toHaveLength(1);
  });

  it('catches forbidden literal, template, prefix, wrapper, and unguarded dynamic setting keys', () => {
    const violations = scanSingleSourceText(
      'src/synthetic/badSettingsUsage.ts',
      `
        import { invoke } from '@tauri-apps/api/core';
        import { getSetting, saveSetting, getSettings, saveSettings } from '@/utils/settingsApi';
        import { TauriAPI } from '@/utils/tauriApi';
        import { isAllowedPublicSettingKey } from '../../host/platform/settings/public-key-policy.ts';

        const SECRET_KEY = 'builtin-siliconflow.api_key';
        export async function badCalls(vendorId: string, unknownKey: string) {
          await invoke('get_setting', { key: SECRET_KEY });
          await invoke('save_setting', { key: \`\${vendorId}.api_key\`, value: 'sk-123' });
          await invoke('delete_setting', { key: 'cloud_storage.config.safe_v1' });
          await invoke('get_settings_by_prefix', { prefix: 'internal.' });
          await TauriAPI.getSetting('siliconflow.api_key');
          await saveSetting('api_configs', '[]');
          await getSettings(['theme', 'vendor_configs']);
          await saveSettings({ theme: 'dark', 'deepseek.api_key': 'sk-bad' });
          await getSetting(unknownKey);
        }

        export async function guardedCall(dynamicKey: string) {
          if (!isAllowedPublicSettingKey(dynamicKey)) return null;
          return invoke('get_setting', { key: dynamicKey });
        }
      `,
    );

    expect(violations.map((v) => v.candidate ?? v.expressionText)).toEqual([
      'builtin-siliconflow.api_key',
      'sample.api_key',
      'cloud_storage.config.safe_v1',
      'internal.',
      'siliconflow.api_key',
      'api_configs',
      'vendor_configs',
      'deepseek.api_key',
      'unknownKey',
    ]);
  });
});
