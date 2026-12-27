#!/usr/bin/env node
// Type-only edges also merge ambient declarations into the renderer's Context.
// Walk the whole project on every run: a change in a Host leaf can break an unchanged client.
import path from 'node:path';
import { ROOT, cli, files, production, read, report, source, ts, walk } from './common.mjs';
import { lineOf } from './ast.mjs';
import { applyCountBaseline } from './baseline.mjs';

export const BASELINE_FILE = 'scripts/arch/gate-checks/cordis-isolation-baseline.json';

const script = /\.[cm]?[jt]sx?$/;

// The UI owns only Context.ui. A second declaration in the same file must still fail.
function isUiContext(file, node) {
  if (file !== 'src/ui-kernel/ui-service.ts' || !node.body || !ts.isModuleBlock(node.body)) return false;
  const { statements } = node.body;
  const [context] = statements;
  return statements.length === 1 && ts.isInterfaceDeclaration(context) && context.name.text === 'Context'
    && !context.heritageClauses && context.members.length === 1 && context.members[0].name?.getText() === 'ui';
}

function clientProject(root) {
  const config = ts.getParsedCommandLineOfConfigFile(path.join(root, 'tsconfig.json'), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(d) { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
  });
  if (config.errors.length) throw new Error(config.errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
  return config;
}

// Keep only edges and locations, not an AST for every source file in memory.
function moduleReader(root, options) {
  const relative = file => path.relative(root, file).split(path.sep).join('/');
  const cache = ts.createModuleResolutionCache(root, ts.createGetCanonicalFileName(ts.sys.useCaseSensitiveFileNames), options);
  const modules = new Map();
  return file => {
    if (modules.has(file)) return modules.get(file);
    const sf = source(file, read(root, file));
    const from = path.join(root, file);
    const edges = [];
    const declarations = [];
    function add(resolved, line) {
      if (!resolved || !script.test(resolved)) return;
      const to = relative(resolved);
      if (to.startsWith('../') || path.isAbsolute(to) || to.split('/').includes('node_modules')) return;
      edges.push({ to, line });
    }
    const resolve = spec => ts.resolveModuleName(spec, from, options, ts.sys, cache).resolvedModule?.resolvedFileName;
    function isCordis(spec) {
      if (spec === '@deepseek-ai/cordis') return true;
      const target = resolve(spec);
      return !!target && target === resolve('@deepseek-ai/cordis');
    }
    function reference(specifier) {
      if (!specifier || !ts.isStringLiteralLike(specifier)) return;
      const spec = specifier.text.split('?')[0];
      add(resolve(spec), lineOf(sf, specifier));
    }
    walk(sf, node => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) reference(node.moduleSpecifier);
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) reference(node.argument.literal);
      else if (ts.isExternalModuleReference(node)) reference(node.expression);
      else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) reference(node.arguments[0]);
      else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
        if (isCordis(node.name.text) && !isUiContext(file, node)) declarations.push(lineOf(sf, node));
        else if (node.name.text.startsWith('.')) reference(node.name);
      }
    });
    for (const ref of sf.referencedFiles) {
      // Unlike imports, a path reference probes only the first group of
      // compiler extensions. It never falls back to a directory index.
      const target = ts.resolveTripleslashReference(ref.fileName, from);
      const resolved = ts.hasExtension(target) ? target
        : ts.getSupportedExtensions(options)[0].map(ext => target + ext).find(ts.sys.fileExists);
      add(resolved, sf.getLineAndCharacterOfPosition(ref.pos).line + 1);
    }
    for (const ref of sf.typeReferenceDirectives) {
      const resolved = ts.resolveTypeReferenceDirective(ref.fileName, from, options, ts.sys).resolvedTypeReferenceDirective;
      add(resolved?.resolvedFileName, sf.getLineAndCharacterOfPosition(ref.pos).line + 1);
    }
    const info = { edges, declarations };
    modules.set(file, info);
    return info;
  };
}

function scan(entries, getModule, stopAt = entries) {
  const findings = [];
  function record(file, line, chain, declarationLine) {
    findings.push({
      rule: 'host-cordis-augmentation', file, line, chain, declarationLine, to: chain[1], target: chain.at(-1),
      message: `Host Cordis declaration reachable via ${chain.join(' → ')}:${declarationLine}. Import a shared contract without module augmentation.`,
    });
  }
  // Each client module is itself an entry. Report the edge leaving that set, not
  // every page importing the same shared declaration. Keep a shortest witness per target.
  for (const file of entries) {
    const { edges, declarations } = getModule(file);
    for (const line of declarations) record(file, line, [file], line);
    for (const { to, line } of edges) {
      if (stopAt.has(to)) continue;
      const previous = new Map([[to, null]]);
      for (const current of previous.keys()) {
        const info = getModule(current);
        for (const declarationLine of info.declarations) {
          const chain = [];
          for (let item = current; item; item = previous.get(item)) chain.push(item);
          record(file, line, [file, ...chain.reverse()], declarationLine);
        }
        for (const next of info.edges) {
          if (!stopAt.has(next.to) && !previous.has(next.to)) previous.set(next.to, current);
        }
      }
    }
  }
  return findings;
}

function extraRoots(root, dirs) {
  return dirs.flatMap(dir => files(root, dir)).filter(file => production(file) || /\.d\.[cm]?ts$/.test(file));
}

export function run({ root = ROOT } = {}) {
  const project = clientProject(root);
  const clients = new Set([
    ...project.fileNames.map(file => path.relative(root, file).split(path.sep).join('/')).filter(file => script.test(file)),
    ...extraRoots(root, ['contracts', 'web/client', 'web/shared', 'electron/preload']),
  ]);
  const getModule = moduleReader(root, project.options);
  const findings = scan(clients, getModule);

  // Only the separate mobile shell has legacy Host dependencies. The renderer
  // must not inherit those exceptions by importing a shell module.
  const shell = new Set(extraRoots(root, ['mobile/src/shell']).filter(file => !clients.has(file)));
  if (ts.sys.fileExists(path.join(root, 'mobile/src/main.ts'))) shell.add('mobile/src/main.ts');
  const legacy = scan(shell, getModule, new Set([...clients, ...shell]));
  const baseline = ts.sys.fileExists(path.join(root, BASELINE_FILE)) ? JSON.parse(read(root, BASELINE_FILE)) : { entries: [] };
  const { fresh, stale } = applyCountBaseline(legacy, baseline, item => [item.file, item.to, item.target].join('\0'));
  findings.push(...fresh);
  for (const item of stale) {
    findings.push({
      rule: 'stale-cordis-baseline', file: item.file, line: 1,
      message: `Remove obsolete baseline entry: ${item.file} → ${item.to} → ${item.target}`,
    });
  }
  return report('cordis-isolation', findings, { entries: clients.size + shell.size, baselined: legacy.length - fresh.length });
}

await cli(import.meta.url, run);
