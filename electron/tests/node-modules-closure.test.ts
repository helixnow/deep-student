/**
 * 打包时的生产依赖闭包（`electron/scripts/node-modules-closure.cjs`）：按 Node 解析规则从 package.json
 * 走出全部运行时依赖，补齐 electron-builder 收集漏掉的包（软链的 node_modules 让 `npm ls` 把依赖标为
 * missing；平台可选包如 `@koromix/koffi-darwin-arm64` 也会被漏掉）。
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, onTestFinished } from 'vitest';
import { builderFilter } from './builder-filter.ts';

interface Target { platform: string; arch: string }
const require = createRequire(import.meta.url);
const { collectProductionClosure, productionFileSets, packageFilter, officeEngineForTarget } = require('../scripts/node-modules-closure.cjs') as {
  collectProductionClosure(projectDir: string, target: Target, extraRoots?: readonly string[]): Map<string, string>;
  officeEngineForTarget(closure: Map<string, string>, target: Target): { name: string };
  productionFileSets(projectDir: string, target: Target, extraRoots?: readonly string[]): Array<{ from: string; to: string; filter: string[] }>;
  packageFilter(name: string, target: Target): string[];
};
const builderConfig = require('../electron-builder.config.cjs') as { files: string[]; asarUnpack: string[] };

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ds-closure-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function pkg(dir: string, manifest: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'index.js'), `module.exports = ${JSON.stringify(manifest.name)};\n`);
}

/** 项目目录的 node_modules 是指向共享安装的软链（与工作树相同的布局）。 */
function fixture() {
  const root = tempRoot();
  const shared = join(root, 'shared', 'node_modules');
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'package.json'), JSON.stringify({
    name: 'app', dependencies: { cordis: '^4', native: '^1', tar: '^7' }, devDependencies: { vite: '^6' },
  }));
  pkg(join(shared, 'cordis'), { name: 'cordis', dependencies: { cosmokit: '~1' }, peerDependencies: { schema: '*', absent: '*' }, peerDependenciesMeta: { absent: { optional: true } } });
  pkg(join(shared, 'cosmokit'), { name: 'cosmokit' });
  pkg(join(shared, 'schema'), { name: 'schema' });
  pkg(join(shared, 'native'), { name: 'native', optionalDependencies: { 'native-darwin-arm64': '1', 'native-linux-x64': '1', 'native-win32-x64': '1' } });
  pkg(join(shared, 'native-darwin-arm64'), { name: 'native-darwin-arm64', os: ['darwin'], cpu: ['arm64'] });
  pkg(join(shared, 'native-linux-x64'), { name: 'native-linux-x64', os: ['linux'], cpu: ['x64'] });
  // tar 嵌套了与根目录不同版本的 yallist。
  pkg(join(shared, 'tar'), { name: 'tar', dependencies: { yallist: '^5' } });
  pkg(join(shared, 'tar', 'node_modules', 'yallist'), { name: 'yallist', version: '5.0.0' });
  pkg(join(shared, 'yallist'), { name: 'yallist', version: '3.1.1' });
  pkg(join(shared, 'vite'), { name: 'vite' });
  symlinkSync(shared, join(project, 'node_modules'));
  return { root, project, shared };
}

describe('production node_modules closure', () => {
  it.each(['x64', 'arm64'])('checks LibreOfficeKit Windows pipe bindings independently of the Linux engine (%s)', (arch) => {
    const { project, shared } = fixture();
    const kit = '@deepseek-ai/libreoffice-kit';
    const nested = join(shared, kit, 'node_modules');
    const native = `@koromix/koffi-win32-${arch}`;
    const platforms = [`win32-${arch}`, `linux-${arch}-glibc`];
    const engines = Object.fromEntries(platforms.map(platform => [`${kit}-${platform}`, '0.2.4']));
    pkg(join(shared, kit), { name: kit, optionalDependencies: { ...engines, koffi: '3.1.1' } });
    for (const platform of platforms) {
      const name = `${kit}-${platform}`;
      pkg(join(shared, name), { name, version: '0.2.4', os: [platform.split('-')[0]], cpu: [arch] });
      writeFileSync(join(shared, name, 'prebuilds.json'), JSON.stringify({
        platform, status: 'built', version: '0.2.4', engine: { kind: 'native' },
      }));
    }
    const select = (platform: string) => {
      const target = { platform, arch };
      return officeEngineForTarget(collectProductionClosure(project, target, [kit]), target).name;
    };
    expect(select('linux')).toBe(`${kit}-linux-${arch}-glibc`);
    expect(() => select('win32')).toThrow(native);
    pkg(join(nested, 'koffi'), { name: 'koffi', version: '3.1.1', optionalDependencies: { [native]: '3.1.1' } });
    pkg(join(shared, native), { name: native, version: '3.3.3' });
    expect(() => select('win32')).toThrow(native);
    pkg(join(nested, native), { name: native, version: '3.1.1' });
    expect(select('win32')).toBe(`${kit}-win32-${arch}`);
  });

  it('follows dependencies, installed peers and platform-matching optional packages with Node resolution', () => {
    const { project, shared } = fixture();
    const closure = collectProductionClosure(project, { platform: 'darwin', arch: 'arm64' });
    expect([...closure.keys()].sort()).toEqual([
      'cordis', 'cosmokit', 'native', 'native-darwin-arm64', 'schema', 'tar', 'tar/node_modules/yallist',
    ]);
    expect(closure.get('tar/node_modules/yallist')).toBe(realpathSync(join(shared, 'tar', 'node_modules', 'yallist')));
    expect([...collectProductionClosure(project, { platform: 'linux', arch: 'x64' }).keys()]).toContain('native-linux-x64');
  });

  it('a missing required dependency is an error, not a silently broken package', () => {
    const { project, shared } = fixture();
    pkg(join(shared, 'cordis'), { name: 'cordis', dependencies: { cosmokit: '~1', gone: '1' } });
    expect(() => collectProductionClosure(project, { platform: 'darwin', arch: 'arm64' })).toThrow(/gone.*cordis/);
  });

  it('electron-builder file sets: one per package, nested versions get their own set at the same relative location', () => {
    const { project, shared } = fixture();
    const sets = productionFileSets(project, { platform: 'darwin', arch: 'arm64' });
    expect(sets.map((set) => set.to)).toEqual([
      'node_modules/cordis', 'node_modules/cosmokit', 'node_modules/native', 'node_modules/native-darwin-arm64',
      'node_modules/schema', 'node_modules/tar', 'node_modules/tar/node_modules/yallist',
    ]);
    const tar = sets.find((set) => set.to === 'node_modules/tar')!;
    expect(tar).toEqual({ from: realpathSync(join(shared, 'tar')), to: 'node_modules/tar', filter: packageFilter('tar', { platform: 'darwin', arch: 'arm64' }) });
    expect(tar.filter[0]).toBe('**/*');
    // electron-builder 丢弃相对 from 恰为 node_modules 的目录：tar 的 FileSet 带不走 yallist@5，必须单独一个。
    const yallist = sets.find((set) => set.to === 'node_modules/tar/node_modules/yallist')!;
    expect(yallist).toEqual({ from: realpathSync(join(shared, 'tar', 'node_modules', 'yallist')), to: 'node_modules/tar/node_modules/yallist', filter: packageFilter('yallist', { platform: 'darwin', arch: 'arm64' }) });
    expect(JSON.parse(readFileSync(join(yallist.from, 'package.json'), 'utf8')).version).toBe('5.0.0');
    expect(productionFileSets(project, { platform: 'linux', arch: 'x64' }).map((set) => set.to)).toContain('node_modules/native-linux-x64');
  });

  it.each([
    ['darwin', 'arm64', 'bin/esbuild'],
    ['win32', 'x64', 'esbuild.exe'],
    ['linux', 'x64', 'bin/esbuild'],
  ])('drops only the esbuild wrapper CLI and ships the %s-%s executable', (platform, arch, binary) => {
    const { project, shared } = fixture();
    const native = `@esbuild/${platform}-${arch}`;
    pkg(join(shared, 'esbuild'), { name: 'esbuild', optionalDependencies: { [native]: '1' } });
    pkg(join(shared, native), { name: native, os: [platform], cpu: [arch] });
    const sets = productionFileSets(project, { platform, arch }, ['esbuild']);
    const includes = (name: string) => builderFilter(sets.find(set => set.to === `node_modules/${name}`)!.filter);
    const wrapper = includes('esbuild');
    expect(wrapper('bin/esbuild')).toBe(false);
    expect(wrapper('lib/main.js')).toBe(true);
    const executable = includes(native);
    expect(executable('package.json')).toBe(true);
    expect(executable(binary)).toBe(true);
    expect(builderFilter(builderConfig.asarUnpack)(`app/node_modules/${native}/${binary}`)).toBe(true);
  });

  it('extra roots join the closure as required packages with their own dependencies', () => {
    const { project, shared } = fixture();
    pkg(join(shared, 'cookie'), { name: 'cookie', dependencies: { tldts: '^6' } });
    pkg(join(shared, 'tldts'), { name: 'tldts' });
    expect([...collectProductionClosure(project, { platform: 'darwin', arch: 'arm64' }, ['cookie']).keys()]).toEqual(
      expect.arrayContaining(['cookie', 'tldts']));
    expect(() => collectProductionClosure(project, { platform: 'darwin', arch: 'arm64' }, ['missing-root'])).toThrow(/missing-root/);
  });
});

const repoRoot = join(import.meta.dirname, '..', '..');
const SKIP_BARE_DIRS = new Set(['tests', '__tests__', '__fixtures__', 'fixtures', 'equivalence', 'e2e', 'testing', '.build', 'scripts']);

// 遍历数千份语法树时，避免为每个节点反复读取 Vitest 包装的模块导出。
const {
  SyntaxKind, forEachChild, isCallExpression, isExportDeclaration, isIdentifier,
  isImportDeclaration, isImportEqualsDeclaration, isPropertyAccessExpression, isStringLiteralLike,
} = ts;

const FUNCTION_SCOPES = new Set([
  SyntaxKind.FunctionDeclaration, SyntaxKind.FunctionExpression, SyntaxKind.ArrowFunction, SyntaxKind.MethodDeclaration,
  SyntaxKind.Constructor, SyntaxKind.GetAccessor, SyntaxKind.SetAccessor,
]);

function isCreateRequireCall(node: ts.Expression): boolean {
  if (!isCallExpression(node)) return false;
  const callee = node.expression;
  return (isIdentifier(callee) && callee.text === 'createRequire') || (isPropertyAccessExpression(callee) && callee.name.text === 'createRequire');
}

/**
 * 离调用处最近的 `require` 声明：`createRequire(…)` 的结果为 `'loader'`，其他声明（局部函数、参数、别的值）为
 * `'other'`；作用域链上都没有时为 `null`（CommonJS 的全局 require）。
 */
function requireBinding(parents: readonly ts.Node[]): 'loader' | 'other' | null {
  const named = (name: ts.Node | undefined) => name !== undefined && isIdentifier(name) && name.text === 'require';
  for (let index = parents.length - 1; index >= 0; index--) {
    const scope = parents[index]!;
    if (FUNCTION_SCOPES.has(scope.kind)) {
      const fn = scope as ts.SignatureDeclaration;
      if (fn.parameters.some((parameter) => named(parameter.name))) return 'other';
      if (ts.isFunctionExpression(scope) && named(scope.name)) return 'other';
    }
    if (ts.isCatchClause(scope) && named(scope.variableDeclaration?.name)) return 'other';
    if ((ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope))
      && scope.initializer !== undefined && ts.isVariableDeclarationList(scope.initializer)
      && scope.initializer.declarations.some((declaration) => named(declaration.name))) return 'other';
    if (!ts.isSourceFile(scope) && !ts.isBlock(scope) && !ts.isModuleBlock(scope) && !ts.isCaseClause(scope) && !ts.isDefaultClause(scope)) continue;
    for (const statement of scope.statements) {
      if (ts.isFunctionDeclaration(statement) && named(statement.name)) return 'other';
      if (isImportDeclaration(statement) && statement.importClause !== undefined) {
        const { name, namedBindings } = statement.importClause;
        if (named(name) || (namedBindings !== undefined && (ts.isNamespaceImport(namedBindings)
          ? named(namedBindings.name)
          : namedBindings.elements.some((element) => named(element.name))))) return 'other';
      }
      if (!ts.isVariableStatement(statement)) continue;
      const declaration = statement.declarationList.declarations.find((candidate) => named(candidate.name));
      if (declaration !== undefined) return declaration.initializer !== undefined && isCreateRequireCall(declaration.initializer) ? 'loader' : 'other';
    }
  }
  return null;
}

/** `require` 未声明（CommonJS 全局）或绑定到 `createRequire(…)`，以及直接调用 `createRequire(…)` 的结果。 */
function isModuleLoader(node: ts.Expression, parents: readonly ts.Node[]): boolean {
  if (isCreateRequireCall(node)) return true;
  return isIdentifier(node) && node.text === 'require' && requireBinding(parents) !== 'other';
}

/**
 * 一个源文件在运行时加载的模块说明符：静态 import / export … from（跳过整条被擦除的类型声明）、副作用 import、`import()`、
 * `import x = require()`、模块加载器调用与其 `.resolve()`（见 {@link isModuleLoader}）。只认字符串字面量。
 */
function moduleSpecifiers(fileName: string, source: string): string[] {
  // 运行时依赖不在 JSDoc 中。遍历时保留祖先栈，省去给整棵树填 parent 的额外遍历。
  const file = ts.createSourceFile(fileName, source, {
    languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
  }, false);
  const specs: string[] = [];
  const parents: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    let spec: ts.Node | undefined;
    if (isImportDeclaration(node) && !node.importClause?.isTypeOnly) spec = node.moduleSpecifier;
    else if (isExportDeclaration(node) && !node.isTypeOnly) spec = node.moduleSpecifier;
    else if (isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      spec = node.moduleReference.expression;
    } else if (isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === SyntaxKind.ImportKeyword || isModuleLoader(callee, parents)
        || (isPropertyAccessExpression(callee) && callee.name.text === 'resolve' && isModuleLoader(callee.expression, parents))) {
        spec = node.arguments[0];
      }
    }
    if (spec && isStringLiteralLike(spec)) specs.push(spec.text);
    parents.push(node);
    forEachChild(node, visit);
    parents.pop();
  };
  visit(file);
  return specs;
}

/** 两种检查共用一次遍历。裸包按源码目录筛选，相对导入单独按实际打包规则筛选。 */
function scanImports(root: string, patterns: readonly string[]) {
  const builtins = new Set([...builtinModules, 'electron', 'original-fs']);
  const bare = new Map<string, string>();
  const relativeImports = new Map<string, string[]>();
  const ships = builderFilter(patterns);
  const posix = (file: string) => relative(root, file).split(sep).join('/');
  const walk = (dir: string, scanBare: boolean): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(file, scanBare && !SKIP_BARE_DIRS.has(entry.name));
        continue;
      }
      if (!/\.(ts|mts|cts|mjs|cjs|js)$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
      const checkBare = scanBare && !/\.test\.|\.config\.cjs$/.test(entry.name);
      const shipped = ships(posix(file));
      if (!checkBare && !shipped) continue;
      const specs = moduleSpecifiers(file, readFileSync(file, 'utf8'));
      if (shipped) relativeImports.set(file, specs.filter(spec => spec.startsWith('.')));
      if (!checkBare) continue;
      for (const spec of specs) {
        if (spec === '' || /^(\.|\/|node:|#)/.test(spec)) continue;
        const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!;
        if (!builtins.has(name) && !bare.has(name)) bare.set(name, relative(root, file));
      }
    }
  };
  walk(join(root, 'electron'), true);
  walk(join(root, 'host'), true);
  return { bare, relativeImports, ships, posix };
}

describe('module specifier scan', () => {
  it('sees every import form and both module loaders: the CommonJS global and createRequire()', () => {
    expect(moduleSpecifiers('a.ts', [
      "import a from 'pkg-a';",
      "import type { B } from 'pkg-b/types';",
      "export type { C } from 'pkg-c/types';",
      "import type T = require('pkg-t/types');",
      "import { type D } from 'pkg-inline';",
      "import 'pkg-side-effect';",
      "export { c } from '@scope/pkg-c/sub';",
      "const d = await import('pkg-d');",
      "import e = require('pkg-e');",
      "const require = createRequire(import.meta.url);",
      "require('pkg-f');",
      "require.resolve('pkg-g/file.wasm');",
      "createRequire(import.meta.url)('pkg-h');",
      "module.createRequire(import.meta.url).resolve('pkg-i/x.wasm');",
      "require(dynamicName);",
    ].join('\n'))).toEqual(['pkg-a', 'pkg-inline', 'pkg-side-effect', '@scope/pkg-c/sub', 'pkg-d', 'pkg-e', 'pkg-f', 'pkg-g/file.wasm', 'pkg-h', 'pkg-i/x.wasm']);
    expect(moduleSpecifiers('b.cjs', "const x = require('pkg-cjs');\nmodule.exports = require.resolve('pkg-cjs-resolve');")).toEqual(['pkg-cjs', 'pkg-cjs-resolve']);
  });

  it('a local function, parameter or other value named require is not a module loader, only within its own scope', () => {
    expect(moduleSpecifiers('local.ts', [
      'export function bus(window: () => string | null) {',
      '  const require = (action: string) => { const target = window(); if (target === null) throw new Error(action); return target; };',
      "  return { emit() { return require('emitting'); }, listen() { return require('subscribing'); } };",
      '}',
      "function param(require: (s: string) => void) { require('param-arg'); }",
      "function declared() { function require(s: string) { return s; } return require('declared-arg'); }",
      "try { /* */ } catch (require) { require('caught-arg'); }",
      "require('outer-pkg');",
    ].join('\n'))).toEqual(['outer-pkg']);
    expect(moduleSpecifiers('nested.ts', [
      'const require = createRequire(import.meta.url);',
      "function inner() { const require = (s: string) => s; return require('shadowed-arg'); }",
      "function loads() { return require('outer-loader-pkg'); }",
    ].join('\n'))).toEqual(['outer-loader-pkg']);
    const executor = join(repoRoot, 'host', 'plugins', 'agent-skills', 'src', 'tools', 'workbench-chat-executor.ts');
    const specs = moduleSpecifiers(executor, readFileSync(executor, 'utf8'));
    expect(readFileSync(executor, 'utf8')).toContain("require('emitting')");
    expect(specs).not.toContain('emitting');
    expect(specs).not.toContain('subscribing');
  });

  it('tracks require.resolve inside nested arguments without leaking a sibling scope', () => {
    expect(moduleSpecifiers('scopes.cjs', [
      "function child(require) { return run(() => require.resolve('shadowed')); }",
      "for (const require of loaders) require.resolve('local');",
      "run(value, () => require.resolve('global'));",
    ].join('\n'))).toEqual(['global']);
  });

  it('checks bare and relative imports independently even when their file selections differ', () => {
    const root = tempRoot();
    const bareFile = join('host', 'entry.ts');
    const relativeFile = join(root, 'electron', 'scripts', 'nested', 'shipped.js');
    mkdirSync(dirname(relativeFile), { recursive: true });
    mkdirSync(join(root, 'host'));
    writeFileSync(join(root, bareFile), "import 'pkg'; import './excluded';");
    writeFileSync(relativeFile, "require('build-only'); require('./included');");
    const { bare, relativeImports } = scanImports(root, ['electron/**/*']);
    expect([...bare]).toEqual([['pkg', bareFile]]);
    expect([...relativeImports]).toEqual([[relativeFile, ['./included']]]);
  });
});

describe('packaged runtime imports', () => {
  let snapshot: ReturnType<typeof scanImports>;
  const shippedImports = () => snapshot ??= scanImports(repoRoot, builderConfig.files);

  it('every bare package imported by shipped code is declared in package.json dependencies and lands in the packaged closure', () => {
    const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    const target = { platform: process.platform, arch: process.arch };
    const closure = collectProductionClosure(repoRoot, target);
    const imports = [...shippedImports().bare];
    // 只靠别的依赖传递、碰巧被提升才能解析的包，换掉上游依赖后会在打包产物里静默消失。
    expect(imports.filter(([name]) => !(name in manifest.dependencies)).map(([name, file]) => `${name} (${file})`)).toEqual([]);
    expect(imports.filter(([name]) => !closure.has(name)).map(([name, file]) => `${name} (${file})`)).toEqual([]);
  });

  it('the scan sees createRequire and require.resolve loads (argon2, pptxgenjs, tiktoken, pdfium wasm, backend Sentry)', () => {
    const imports = shippedImports().bare;
    for (const name of ['@node-rs/argon2', 'pptxgenjs', 'tiktoken', '@embedpdf/pdfium', '@sentry/node']) expect(imports.has(name), name).toBe(true);
  });

  it('every relative import in a shipped source file resolves to a file the electron-builder files patterns also ship', () => {
    const { relativeImports, ships, posix } = shippedImports();
    const shipped = [...relativeImports.keys()];
    expect(shipped).toContain(join(repoRoot, 'host', 'kernel', 'manifest.ts'));
    const missing: string[] = [];
    const verified = new Set<string>();
    for (const [file, specs] of relativeImports) {
      for (const spec of specs) {
        const base = resolve(dirname(file), spec);
        // 同一目标只验证一次，失败时仍逐一报告所有导入方。
        if (verified.has(base)) continue;
        // ESM（含类型剥离的 .ts）只认写全的路径；CommonJS 的 require 另试扩展名与 index。
        const target = [base, `${base}.js`, `${base}.json`, `${base}.cjs`, join(base, 'index.js')]
          .find(candidate => statSync(candidate, { throwIfNoEntry: false })?.isFile());
        if (target === undefined) missing.push(`${posix(file)} -> ${spec} (no such file)`);
        else if (!ships(posix(target))) missing.push(`${posix(file)} -> ${posix(target)} (not in files)`);
        else verified.add(base);
      }
    }
    expect(missing).toEqual([]);
  });
});
