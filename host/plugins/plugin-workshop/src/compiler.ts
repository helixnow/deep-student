// RUST-FIX(RF-P3-workshop-compiler): built-in compilation and isolated lifecycle self-check.
import { mkdir, readFile, writeFile, readdir, lstat, realpath, stat, copyFile } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { checkManifest, checkPluginModule, type PluginManifest } from '../../../kernel/manifest.ts';
import { declaredCapabilities, detectPlaces } from './declared.ts';
import { detectUse, SHARED_UI_MODULES } from './detect.ts';
import { DeclarativeAssetRegistry, mountDeclarativeAssets } from '../../../kernel/declarative-loader.ts';
import type { AppInfo, HostPlugin } from '../../../kernel/api.ts';
import type { WorkshopCheck, WorkshopPlace } from '../api.ts';
import type { Plugin } from 'esbuild';
import type { WorkshopSelfCheckContext } from '../../../kernel/plugin-admin.ts';
import { pluginServiceName } from '../../../kernel/plugin-id.ts';
import type {} from '../../../kernel/plugin-agent-tools.ts';

/** The app's shared UI modules (import map); kept as imports in dist/ui.js. */
export const uiExternals = SHARED_UI_MODULES;
/** Resolve only source files. No npm resolution, tsconfig discovery or filesystem-backed externals. */
async function sourceBoundary(source: string, ui: boolean, sealed = false): Promise<Plugin> {
  const root = await realpath(source);
  const contained = (file: string) => {
    const rel = relative(root, file);
    if (rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) {
      throw new Error(`WORKSHOP_INVALID: compiler input outside source: ${file}`);
    }
  };
  return { name: 'managed-source-inputs', setup(api) {
    api.onResolve({ filter: /.*/ }, async args => {
      const bare = !args.path.startsWith('.') && !isAbsolute(args.path);
      if (args.kind !== 'entry-point' && bare) {
        if (sealed) throw new Error(`WORKSHOP_INVALID: workshop Host plugins cannot import modules ("${args.path}"); network access is tool.fetch (net:<host> permission), the model is ctx.pluginModel (service:pluginModel)`);
        if (!ui || (uiExternals as readonly string[]).includes(args.path)) return { path: args.path, external: true };
        throw new Error(`Unsupported shared UI module: ${args.path}`);
      }
      let requested = resolve(args.resolveDir || root, args.path);
      const logical = relative(resolve(source), requested);
      if (logical !== '..' && !logical.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(logical)) requested = resolve(root, logical);
      contained(requested);
      for (const file of [requested, ...['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.mts', '.cts', '.json', '.css'].map(ext => requested + ext),
        ...['index.tsx', 'index.ts', 'index.jsx', 'index.js', 'index.json'].map(name => join(requested, name))]) {
        let actual: string;
        try { actual = await realpath(file); }
        catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue; throw error; }
        contained(actual);
        if ((await stat(actual)).isFile()) return { path: actual };
      }
      throw new Error(`WORKSHOP_INVALID: unresolved source input ${args.path}`);
    });
    api.onLoad({ filter: /.*/, namespace: 'file' }, async args => { contained(await realpath(args.path)); return undefined; });
  } };
}
async function compilerEngine(): Promise<typeof import('esbuild')> {
  const require = createRequire(import.meta.url);
  const platformPackage = require.resolve(`@esbuild/${process.platform}-${process.arch}/package.json`);
  if (/app\.asar[/\\]/.test(platformPackage)) {
    // child_process cannot execute inside asar, even when Electron fs can read that path.
    const unpacked = dirname(platformPackage.replace(/app\.asar([/\\])/, 'app.asar.unpacked$1'));
    process.env.ESBUILD_BINARY_PATH = process.platform === 'win32' ? join(unpacked, 'esbuild.exe') : join(unpacked, 'bin/esbuild');
  }
  return import('esbuild');
}
export function managedRelative(root: string, name: string): string {
  const file = resolve(root, name);
  const rel = relative(root, file);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`WORKSHOP_INVALID: path outside source: ${name}`);
  return file;
}
/** Reject links in supported generated trees; no reads escape the Host-assigned root. */
export async function sourceFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      const stat = await lstat(file);
      if (stat.isSymbolicLink()) throw new Error('WORKSHOP_INVALID: source links are not supported');
      if (stat.isDirectory()) await walk(file);
      else if (stat.isFile()) files.push(relative(root, file));
    }
  }
  await walk(root);
  return files;
}
export interface WorkshopBuild {
  check: WorkshopCheck; directory: string; sourceDirectory: string; manifest: PluginManifest | null;
  /** Host-derived, plain-language capability lines of this candidate (set by the lifecycle check). */
  declared?: string[];
  /** Where the user finds it once installed (set by the lifecycle check). */
  places?: WorkshopPlace[];
}

/**
 * Free globals a Host half that declares agentTools may not reference. Such a plugin runs when the model decides,
 * so everything it reaches must be something the user saw at confirmation: its declared services, and
 * `tool.fetch` for its declared hosts. esbuild `define` rewrites only unbound references (not properties, strings
 * or shadowing locals), which is exactly the set to refuse. This is a misuse guard for generated code, not a
 * sandbox: installed plugins still run in the application process (docs/plugins/SECURITY.md).
 */
export const sealedHostGlobals = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'process', 'require', 'module',
  'globalThis', 'global', 'eval', 'Function', 'WebAssembly', 'Worker', 'Deno', 'Bun'] as const;
const SEALED_MARK = '__dstu_sealed_global_';
function stripComments(code: string): string {
  let out = '';
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') {
        out += ' ';
        i++;
      }
      if (i < code.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
        out += code[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < code.length) {
        out += '  ';
        i++;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += quote;
      i++;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === '\\') {
          out += '  ';
          i += 2;
          continue;
        }
        out += code[i] === '\n' ? '\n' : code[i]!;
        i++;
      }
      if (i < code.length) out += quote;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripCommentsAndStrings(code: string): string {
  let out = '';
  const walkTemplateExpr = (start: number): number => {
    let depth = 1;
    let i = start;
    while (i < code.length && depth > 0) {
      const ch = code[i]!;
      const next = code[i + 1];
      if (ch === '/' && next === '/') {
        while (i < code.length && code[i] !== '\n') { out += ' '; i++; }
        if (i < code.length) { out += '\n'; i++; }
        continue;
      }
      if (ch === '/' && next === '*') {
        out += '  '; i += 2;
        while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
          out += code[i] === '\n' ? '\n' : ' ';
          i++;
        }
        if (i < code.length) { out += '  '; i += 2; }
        continue;
      }
      if (ch === "'" || ch === '"') {
        const quote = ch; out += '""'; i++;
        while (i < code.length && code[i] !== quote) {
          if (code[i] === '\\') { i += 2; continue; }
          if (code[i] === '\n') out += '\n';
          i++;
        }
        if (i < code.length) i++;
        continue;
      }
      if (ch === '`') {
        i = walkTemplate(i + 1);
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { out += ' '; return i + 1; }
      }
      out += ch;
      i++;
    }
    return i;
  };
  const walkTemplate = (start: number): number => {
    out += '""';
    let i = start;
    while (i < code.length) {
      if (code[i] === '\\') { i += 2; continue; }
      if (code[i] === '`') return i + 1;
      if (code[i] === '$' && code[i + 1] === '{') {
        out += ';';
        i = walkTemplateExpr(i + 2);
        continue;
      }
      if (code[i] === '\n') out += '\n';
      i++;
    }
    return i;
  };

  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') { out += ' '; i++; }
      if (i < code.length) { out += '\n'; i++; }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  '; i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
        out += code[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < code.length) { out += '  '; i += 2; }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch; out += '""'; i++;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === '\n') out += '\n';
        i++;
      }
      if (i < code.length) i++;
      continue;
    }
    if (ch === '`') {
      i = walkTemplate(i + 1);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const DOT_CHAIN = '(?:\\?\\s*\\.|\\.)';
const CTX_FILES_SCOPE_RE = new RegExp(`\\bctx\\s*${DOT_CHAIN}\\s*files\\s*${DOT_CHAIN}\\s*scope\\b`);
const CTX_GET_FILES_SCOPE_RE = new RegExp(
  `\\bctx(?:\\s*${DOT_CHAIN}\\s*reflect)?\\s*${DOT_CHAIN}\\s*get\\s*\\(\\s*['"\`]files['"\`]\\s*(?:,[^)]*)?\\)\\s*${DOT_CHAIN}\\s*scope\\b`,
);
const CTX_SCOPE_RE = new RegExp(`\\bctx\\s*${DOT_CHAIN}\\s*scope\\b`);

/**
 * Static check for community plugin API v1 forbidden context/service properties (such as `ctx.files.scope`)
 * that would otherwise hide inside lazy tool/remote handlers and only throw `KERNEL_API_FORBIDDEN` after installation.
 */
export function forbiddenCommunityApiProblems(code: string): string[] {
  const withoutComments = stripComments(code);
  const stripped = stripCommentsAndStrings(code);
  const problems = new Set<string>();

  let usesFilesScope =
    CTX_FILES_SCOPE_RE.test(stripped) || CTX_GET_FILES_SCOPE_RE.test(withoutComments);

  if (!usesFilesScope) {
    const filesAliases = new Set<string>();
    for (const match of stripped.matchAll(
      new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*ctx\\s*${DOT_CHAIN}\\s*files\\b`, 'g'),
    )) {
      if (match[1]) filesAliases.add(match[1]);
    }
    for (const match of withoutComments.matchAll(
      new RegExp(
        `\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*ctx(?:\\s*${DOT_CHAIN}\\s*reflect)?\\s*${DOT_CHAIN}\\s*get\\s*\\(\\s*['"\`]files['"\`]`,
        'g',
      ),
    )) {
      if (match[1]) filesAliases.add(match[1]);
    }
    for (const match of stripped.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*ctx\b/g)) {
      const bindings = match[1] ?? '';
      const aliased = /\bfiles\s*:\s*([A-Za-z_$][\w$]*)/.exec(bindings);
      if (aliased?.[1]) filesAliases.add(aliased[1]);
      else if (/\bfiles\b/.test(bindings)) filesAliases.add('files');
    }
    for (const alias of filesAliases) {
      const escaped = alias.replace(/[$]/g, '\\$');
      if (new RegExp(`\\b${escaped}\\s*${DOT_CHAIN}\\s*scope\\b`).test(stripped)) {
        usesFilesScope = true;
        break;
      }
    }
  }

  if (usesFilesScope) {
    problems.add(
      'KERNEL_API_FORBIDDEN: ctx.files.scope is not available to community plugins in plugin API v1; ' +
      'use allowed plugin storage APIs instead (ctx.storage / ctx.settings on Host, or usePluginStorage / usePluginStore / window.localStorage on UI)',
    );
  }
  if (CTX_SCOPE_RE.test(stripped)) {
    problems.add('KERNEL_API_FORBIDDEN: ctx.scope is not available to community plugins in plugin API v1');
  }
  return [...problems];
}

function sealedGlobalProblems(code: string): string[] {
  const used = new Set<string>();
  for (const match of code.matchAll(new RegExp(`${SEALED_MARK}([A-Za-z]+)`, 'g'))) used.add(match[1]!);
  const problems = [...used].map(name => `WORKSHOP_INVALID: workshop Host plugins cannot use the global "${name}"; use tool.fetch for declared hosts and injected services for everything else`);
  if (/\bimport\s*\(/.test(code) || code.includes('import.meta')) {
    problems.push('WORKSHOP_INVALID: workshop Host plugins cannot use dynamic import() or import.meta');
  }
  return problems;
}

export { declaredCapabilities } from './declared.ts';
export interface WorkshopManifestDefaults {
  displayName?: string;
  description?: string;
}

export async function compileWorkshop(
  source: string,
  builds: string,
  expectedId: string,
  app: AppInfo,
  defaults?: WorkshopManifestDefaults,
): Promise<WorkshopBuild> {
  const check: WorkshopCheck = { ok: false, manifest: 'failed', compile: 'failed', lifecycle: 'not-run', visual: 'not-verified', errors: [] };
  // Unique immutable candidate: a failed edit never overwrites the last validated build.
  const directory = join(builds, randomUUID());
  let manifest: PluginManifest | null = null;
  try {
    if ((await lstat(source)).isSymbolicLink()) throw new Error('WORKSHOP_INVALID: source root must not be a symbolic link');
    const { build } = await compilerEngine();
    const files = await sourceFiles(source);
    // The built-in compiler owns its configuration; never discover/extend model-supplied tsconfig files.
    if (files.some(file => /^tsconfig(?:\..*)?\.json$/.test(file))) throw new Error('WORKSHOP_INVALID: custom tsconfig files are not supported by the built-in compiler');
    for (const rel of files) {
      if (!/\.(?:[cm]?[jt]sx?)$/i.test(rel)) continue;
      const sourceProblems = forbiddenCommunityApiProblems(await readFile(managedRelative(source, rel), 'utf8'));
      if (sourceProblems.length) throw new Error(sourceProblems.join('\n'));
    }
    const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
    if (pkg && typeof pkg === 'object' && !Array.isArray(pkg) && pkg.deepStudent && typeof pkg.deepStudent === 'object' && !Array.isArray(pkg.deepStudent)) {
      if ((typeof pkg.deepStudent.displayName !== 'string' || !pkg.deepStudent.displayName.trim()) && defaults?.displayName?.trim()) {
        pkg.deepStudent.displayName = defaults.displayName.trim();
      }
      if (pkg.deepStudent.description === undefined && defaults?.description?.trim()) {
        pkg.deepStudent.description = defaults.description.trim();
      }
    }
    const screened = checkManifest(pkg, { appVersion: app.version, context: 'community-install', platform: 'desktop', expectedId });
    if (!screened.ok) throw screened.error;
    manifest = screened.manifest;
    if (!manifest.host && !manifest.ui && !manifest.declarative) {
      throw new Error('WORKSHOP_INVALID: plugin must declare a host, ui, or declarative entry');
    }
    check.manifest = 'passed';
    if (manifest.host || manifest.ui) {
      await mkdir(join(directory, 'dist'), { recursive: true });
    } else {
      await mkdir(directory, { recursive: true });
    }
    // PR-25-3: ALL workshop Host plugins are compiled sealed (no Node built-ins or ambient globals).
    const sealed = true;
    if (manifest.host) {
      await build({ entryPoints: [managedRelative(source, manifest.host)], outfile: join(directory, 'dist/host.js'),
        bundle: true, format: 'esm', platform: 'node', target: 'node24', packages: 'external', logLevel: 'silent',
        ...(sealed ? { define: Object.fromEntries(sealedHostGlobals.map(name => [name, `${SEALED_MARK}${name}`])) } : {}),
        tsconfigRaw: {}, plugins: [await sourceBoundary(source, false, sealed)] });
      const builtHostCode = await readFile(join(directory, 'dist/host.js'), 'utf8');
      const hostApiProblems = forbiddenCommunityApiProblems(builtHostCode);
      if (hostApiProblems.length) throw new Error(hostApiProblems.join('\n'));
      if (sealed) {
        const problems = sealedGlobalProblems(builtHostCode);
        if (problems.length) throw new Error(problems.join('\n'));
      }
      pkg.deepStudent.host = './dist/host.js';
    }
    if (manifest.ui) {
      await build({ entryPoints: [managedRelative(source, manifest.ui)], outfile: join(directory, 'dist/ui.js'),
        bundle: true, format: 'esm', platform: 'browser', target: 'es2022', external: [...uiExternals],
        jsx: 'transform', jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment', logLevel: 'silent',
        tsconfigRaw: {}, plugins: [await sourceBoundary(source, true)] });
      const builtUiCode = await readFile(join(directory, 'dist/ui.js'), 'utf8');
      const uiApiProblems = forbiddenCommunityApiProblems(builtUiCode);
      if (uiApiProblems.length) throw new Error(uiApiProblems.join('\n'));
      pkg.deepStudent.ui = './dist/ui.js';
    }
    if (manifest.declarative) {
      const declPaths = [
        ...(manifest.declarative.rubrics ?? []),
        ...(manifest.declarative.skills ?? []),
        ...(manifest.declarative.cardTemplates ?? []),
        ...(manifest.declarative.workflows ?? []),
      ];
      for (const relPath of declPaths) {
        const srcFile = managedRelative(source, relPath);
        const destFile = managedRelative(directory, relPath);
        await mkdir(dirname(destFile), { recursive: true });
        await copyFile(srcFile, destFile);
      }
    }
    // Only generated ESM, declared assets, and the screened manifest are installable/exportable.
    delete pkg.scripts;
    await writeFile(join(directory, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
    const built = checkManifest(pkg, { appVersion: app.version, context: 'community-install', platform: 'desktop', expectedId });
    if (!built.ok) throw built.error;
    manifest = built.manifest;
    const requiredOutputs = [
      manifest.host,
      manifest.ui,
      ...(manifest.declarative?.rubrics ?? []),
      ...(manifest.declarative?.skills ?? []),
      ...(manifest.declarative?.cardTemplates ?? []),
      ...(manifest.declarative?.workflows ?? []),
    ].filter((rel): rel is string => typeof rel === 'string' && rel.length > 0);
    for (const rel of requiredOutputs) {
      const fileInfo = await stat(managedRelative(directory, rel)).catch(() => null);
      if (!fileInfo?.isFile() || fileInfo.size <= 0) {
        throw new Error(`WORKSHOP_COMPILE_EMPTY: built artifact "${rel}" is missing or empty`);
      }
    }
    check.compile = 'passed';
  } catch (error) { check.errors.push(error instanceof Error ? error.message : String(error)); }
  return { check, directory, sourceDirectory: source, manifest };
}
/**
 * Registration calls a plugin makes in apply that only record intent (a scheduled job): during validation they get a
 * no-op disposer, so a plugin that schedules itself passes the self-check without anything being scheduled.
 */
const SELF_CHECK_REGISTRATIONS: Readonly<Record<string, readonly string[]>> = {
  pluginSchedule: ['register', 'daily', 'weekly', 'every', 'onStartup'],
  chatPipelineHooks: ['register'],
  gradingRubrics: ['register'],
  reviewSchedulers: ['register'],
};

const SELF_CHECK_TIMEOUT_MS = 5_000;
const SKIP_SNAPSHOT_KEYS = new Set([
  'constructor', '__proto__', 'prototype', 'ctx', 'fiber', 'kernel', 'root', 'parent', 'registry', 'runtime', 'scope',
]);

type ServiceSnapshot =
  | { kind: 'primitive'; value: string | number | boolean | null | undefined }
  | { kind: 'function' }
  | { kind: 'denied' }
  | { kind: 'array'; items: ServiceSnapshot[] }
  | { kind: 'object'; entries: Array<[string, ServiceSnapshot]> };

/**
 * Snapshot live Host services into pure data descriptors without ever invoking live getters or methods,
 * so the isolated self-check worker never receives live Host object references.
 */
function snapshotSelfCheckValue(value: unknown, seen = new WeakSet<object>(), depth = 0): ServiceSnapshot {
  if (typeof value === 'function') return { kind: 'function' };
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return { kind: 'primitive', value };
  }
  if (typeof value !== 'object') return { kind: 'denied' };
  if (depth > 4 || seen.has(value)) return { kind: 'object', entries: [] };
  seen.add(value);
  if (Array.isArray(value)) {
    return { kind: 'array', items: value.slice(0, 64).map(item => snapshotSelfCheckValue(item, seen, depth + 1)) };
  }
  const entries: Array<[string, ServiceSnapshot]> = [];
  const recorded = new Set<string>();
  for (let owner: object | null = value; owner !== null && owner !== Object.prototype; owner = Object.getPrototypeOf(owner)) {
    for (const key of Object.getOwnPropertyNames(owner)) {
      if (recorded.has(key) || SKIP_SNAPSHOT_KEYS.has(key) || key.startsWith('_')) continue;
      recorded.add(key);
      const descriptor = Object.getOwnPropertyDescriptor(owner, key);
      if (!descriptor) continue;
      if ('value' in descriptor) {
        entries.push([key, snapshotSelfCheckValue(descriptor.value, seen, depth + 1)]);
      } else {
        entries.push([key, { kind: 'denied' }]);
      }
    }
  }
  return { kind: 'object', entries };
}

function snapshotSelfCheckServices(services: Record<string, unknown>): Record<string, ServiceSnapshot> {
  return Object.fromEntries(
    Object.entries(services).map(([name, service]) => [name, snapshotSelfCheckValue(service)]),
  );
}

interface WorkerInspectedMessage {
  phase: 'inspected';
  name?: string;
  meta: HostPlugin['meta'];
  inject: string[];
}
interface WorkerDoneMessage {
  phase: 'done';
  providedNames: string[];
  primaryServiceMethods: string[];
}
interface WorkerErrorMessage {
  phase: 'error';
  message: string;
}
type WorkerMessage = WorkerInspectedMessage | WorkerDoneMessage | WorkerErrorMessage;

/**
 * Isolated worker script (PR-25-3): evaluates compiled candidate Host code inside a throwaway V8 isolate
 * (`worker_threads` with empty `env` + `resourceLimits`) and a `vm` context with string/wasm codegen disabled.
 * Never loads candidate modules via `require()` in the main Host process.
 */
const SELF_CHECK_WORKER_SCRIPT = `'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

const errorMessage = (error) => {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return String(error);
};

const toPlainJson = (value) => {
  try { return JSON.parse(JSON.stringify(value)); } catch { return undefined; }
};

const sandbox = vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});

const HARNESS_SRC = \`(function() {
  const require = (specifier) => {
    throw new Error('WORKSHOP_INVALID: workshop Host plugins cannot import modules ("' + String(specifier) + '")');
  };
  const console = Object.freeze({ log() {}, info() {}, warn() {}, error() {}, debug() {} });
  const setTimeout = () => 0;
  const clearTimeout = () => {};
  const setInterval = () => 0;
  const clearInterval = () => {};
  const exports = {};
  const module = { exports };
  const denied = () => {
    throw new Error('WORKSHOP_SELF_CHECK_READ_ONLY: live service operations are disabled during validation');
  };
  const registered = () => () => {};
  const hydrate = (node, regList) => {
    if (!node || typeof node !== 'object') return undefined;
    if (node.kind === 'primitive') return node.value;
    if (node.kind === 'function') return denied;
    if (node.kind === 'denied') return denied;
    if (node.kind === 'array') return Object.freeze(node.items.map((item) => hydrate(item, null)));
    if (node.kind === 'object') {
      const map = new Map();
      for (const pair of node.entries) map.set(pair[0], pair[1]);
      return new Proxy(Object.create(null), {
        get(_target, key) {
          if (typeof key !== 'string') return undefined;
          const entry = map.get(key);
          if (!entry) return undefined;
          if (entry.kind === 'denied') return denied();
          if (entry.kind === 'function') {
            return Array.isArray(regList) && regList.includes(key) ? registered : denied;
          }
          return hydrate(entry, null);
        },
        set: denied,
        defineProperty: denied,
        deleteProperty: denied,
        setPrototypeOf: denied,
      });
    }
    return undefined;
  };
  let loadedPlugin = null;
  return {
    exports,
    module,
    require,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setPlugin(p) { loadedPlugin = p; },
    async runApply(payloadJson) {
      const msg = JSON.parse(payloadJson);
      const provided = new Map();
      const facades = Object.create(null);
      for (const [serviceName, snapshot] of Object.entries(msg.serviceSnapshots || {})) {
        const regs = (msg.registrations && msg.registrations[serviceName]) || null;
        facades[serviceName] = hydrate(snapshot, regs);
      }
      const noopLogger = Object.freeze({ info() {}, warn() {}, error() {}, debug() {} });
      const getService = (name) => {
        if (provided.has(name)) return provided.get(name);
        if (Object.prototype.hasOwnProperty.call(facades, name)) return facades[name];
        return undefined;
      };
      const ctxTarget = Object.create(null);
      ctxTarget.app = Object.freeze({ ...(msg.app || {}) });
      ctxTarget.provide = (name, value) => {
        if (typeof name !== 'string' || !name) throw new Error('ctx.provide requires a non-empty service name');
        provided.set(name, value);
      };
      ctxTarget.get = getService;
      ctxTarget.reflect = Object.freeze({ get: getService });
      ctxTarget.logger = () => noopLogger;
      ctxTarget.log = noopLogger;
      ctxTarget.on = () => () => {};
      ctxTarget.once = () => () => {};
      ctxTarget.effect = () => () => {};
      ctxTarget.uiEvents = Object.freeze({ emit() {} });
      const ctxProxy = new Proxy(ctxTarget, {
        get(target, key) {
          if (typeof key === 'string' && Object.prototype.hasOwnProperty.call(target, key)) return target[key];
          if (typeof key === 'string') return getService(key);
          return undefined;
        },
        set() { return false; },
      });
      await loadedPlugin.apply(ctxProxy, msg.config || {});
      const providedNames = [...provided.keys()];
      const primary = provided.get(msg.primaryServiceName);
      const primaryServiceMethods = [];
      if (primary && (typeof primary === 'object' || typeof primary === 'function')) {
        const seenKeys = new Set();
        for (let owner = primary; owner && owner !== Object.prototype; owner = Object.getPrototypeOf(owner)) {
          for (const key of Object.getOwnPropertyNames(owner)) {
            if (seenKeys.has(key) || key === 'constructor') continue;
            seenKeys.add(key);
            const desc = Object.getOwnPropertyDescriptor(owner, key);
            if (desc && 'value' in desc && typeof desc.value === 'function') primaryServiceMethods.push(key);
          }
        }
      }
      return JSON.stringify({ providedNames, primaryServiceMethods });
    },
  };
})()\`;

let harness;
try {
  harness = new vm.Script(HARNESS_SRC, { filename: 'workshop-harness.cjs' }).runInContext(sandbox, { timeout: workerData.timeoutMs });
  const wrapped = '(function(exports, require, module, console, setTimeout, clearTimeout, setInterval, clearInterval) {\\n' + workerData.code + '\\n})';
  const factory = new vm.Script(wrapped, { filename: 'workshop-candidate.cjs' }).runInContext(sandbox, { timeout: workerData.timeoutMs });
  factory(harness.exports, harness.require, harness.module, harness.console, harness.setTimeout, harness.clearTimeout, harness.setInterval, harness.clearInterval);
  const exported = harness.module.exports;
  const plugin = exported && typeof exported === 'object' && 'default' in exported ? exported.default : exported;
  if (typeof plugin !== 'object' || plugin === null) {
    throw new Error('plugin must be an object created by definePlugin()');
  }
  if (typeof plugin.apply !== 'function') {
    throw new Error('plugin.apply must be a function');
  }
  if (typeof plugin.meta !== 'object' || plugin.meta === null || typeof plugin.meta.id !== 'string' || !plugin.meta.id) {
    throw new Error('plugin.meta.id must be a non-empty string');
  }
  harness.setPlugin(plugin);
  const rawInject = plugin.inject;
  const inject = Array.isArray(rawInject)
    ? rawInject.map(String)
    : rawInject && typeof rawInject === 'object'
      ? Object.keys(rawInject)
      : [];
  const meta = toPlainJson({
    id: plugin.meta.id,
    version: plugin.meta.version,
    ui: plugin.meta.ui,
    platforms: plugin.meta.platforms,
    provides: plugin.meta.provides,
    commands: plugin.meta.commands,
    remote: plugin.meta.remote,
  });
  parentPort.postMessage({
    phase: 'inspected',
    name: typeof plugin.name === 'string' ? plugin.name : undefined,
    meta,
    inject,
  });
} catch (error) {
  parentPort.postMessage({ phase: 'error', message: errorMessage(error) });
  process.exit(0);
}

parentPort.on('message', async (msg) => {
  if (!msg || msg.phase !== 'run-apply') return;
  try {
    const rawResult = await Promise.race([
      harness.runApply(JSON.stringify(msg)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('WORKSHOP_SELF_CHECK_TIMEOUT: plugin apply timed out during validation')), workerData.timeoutMs)),
    ]);
    const parsed = JSON.parse(rawResult);
    parentPort.postMessage({ phase: 'done', providedNames: parsed.providedNames, primaryServiceMethods: parsed.primaryServiceMethods });
  } catch (error) {
    parentPort.postMessage({ phase: 'error', message: errorMessage(error) });
  } finally {
    process.exit(0);
  }
});
`;

interface IsolatedHostSelfCheckResult {
  names: string[];
  unavailableMissing?: string[];
}

async function verifyHostBundleInIsolatedWorker(
  hostBundle: string,
  manifest: PluginManifest,
  app: AppInfo,
  context?: (names: readonly string[]) => Promise<WorkshopSelfCheckContext>,
): Promise<IsolatedHostSelfCheckResult> {
  const { transform } = await compilerEngine();
  const transformed = await transform(hostBundle, {
    format: 'cjs',
    loader: 'js',
    target: 'node24',
  });
  const worker = new Worker(SELF_CHECK_WORKER_SCRIPT, {
    eval: true,
    env: {},
    workerData: { code: transformed.code, timeoutMs: SELF_CHECK_TIMEOUT_MS },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, codeRangeSizeMb: 16 },
  });

  const nextMessage = (): Promise<WorkerMessage> => new Promise<WorkerMessage>((resolveMsg, rejectMsg) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    const onMessage = (msg: WorkerMessage) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveMsg(msg);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectMsg(err);
    };
    const onExit = (code: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectMsg(new Error(`WORKSHOP_SELF_CHECK_FAILED: isolated validation worker exited unexpectedly (code ${code})`));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate();
      rejectMsg(new Error('WORKSHOP_SELF_CHECK_TIMEOUT: plugin validation timed out'));
    }, SELF_CHECK_TIMEOUT_MS + 1_000);
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
  });

  try {
    const inspected = await nextMessage();
    if (inspected.phase === 'error') throw new Error(inspected.message);
    if (inspected.phase !== 'inspected') throw new Error('WORKSHOP_SELF_CHECK_FAILED: unexpected validation worker phase');

    const names = [...inspected.inject];
    const environment = context ? await context(names) : { trust: 'restricted' as const, safeMode: false, services: {} };
    if (environment.safeMode) throw new Error('SAFE_MODE_ACTIVE: workshop lifecycle is disabled');

    const effectiveManifest = { ...manifest, trust: environment.trust };
    const metadataPlugin: HostPlugin = {
      name: inspected.name ?? manifest.id,
      meta: inspected.meta,
      inject: names,
      apply() {},
    };
    const problem = checkPluginModule(effectiveManifest, metadataPlugin);
    if (problem) throw problem;

    const missing = names.filter(name => environment.services[name] === undefined);
    if (missing.length) {
      return { names, unavailableMissing: missing };
    }

    const defaultConfig: Record<string, unknown> = {};
    for (const setting of manifest.settings ?? []) {
      if ('default' in setting && setting.default !== undefined) defaultConfig[setting.key] = setting.default;
    }

    const donePromise = nextMessage();
    worker.postMessage({
      phase: 'run-apply',
      serviceSnapshots: snapshotSelfCheckServices(environment.services),
      registrations: SELF_CHECK_REGISTRATIONS,
      app: { version: app.version, platform: app.platform, debug: app.debug },
      config: defaultConfig,
      primaryServiceName: pluginServiceName(manifest.id),
    });
    const done = await donePromise;
    if (done.phase === 'error') throw new Error(done.message);
    if (done.phase !== 'done') throw new Error('WORKSHOP_SELF_CHECK_FAILED: unexpected validation completion phase');

    const declaredProvides = [...(inspected.meta.provides ?? [])];
    const missingProvides = declaredProvides.filter(name => !done.providedNames.includes(name));
    if (missingProvides.length) {
      throw new Error(`plugin "${manifest.id}" declares meta.provides ${missingProvides.map(n => `"${n}"`).join(', ')} but did not provide ${missingProvides.length > 1 ? 'them' : 'it'}`);
    }
    const undeclaredProvides = done.providedNames.filter(name => !declaredProvides.includes(name));
    if (undeclaredProvides.length) {
      throw new Error(`plugin "${manifest.id}" provides ${undeclaredProvides.map(n => `"${n}"`).join(', ')} without declaring ${undeclaredProvides.length > 1 ? 'them' : 'it'} in meta.provides`);
    }

    const declaredTools = manifest.agentTools ?? [];
    if (declaredTools.length) {
      const offered = new Set(done.primaryServiceMethods);
      const missingTools = declaredTools.filter(tool => !offered.has(tool.name)).map(tool => tool.name);
      if (missingTools.length) {
        throw new Error(`WORKSHOP_INVALID: agentTools ${missingTools.map(name => `"${name}"`).join(', ')} need a method of the same name on the primary service "${pluginServiceName(manifest.id)}" (listed in meta.provides)`);
      }
    }

    return { names };
  } finally {
    await worker.terminate().catch(() => undefined);
  }
}

/** Pre-confirmation lifecycle validation: never runs untrusted candidate code in the main Host Node process. */
export async function checkWorkshopLifecycle(result: WorkshopBuild, app: AppInfo,
  context?: (names: readonly string[]) => Promise<WorkshopSelfCheckContext>): Promise<WorkshopCheck> {
  const { check, manifest, directory } = result;
  check.ok = false;
  if (check.compile !== 'passed' || !manifest || (!manifest.host && !manifest.ui && !manifest.declarative)) return check;
  // Check authoritative safe mode before starting any validation worker.
  const initial = await context?.([]);
  if (initial?.safeMode) throw new Error('SAFE_MODE_ACTIVE: workshop lifecycle is disabled');
  try {
    const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    const screened = checkManifest(pkg, { appVersion: app.version, context: 'community-install', platform: 'desktop', expectedId: manifest.id });
    if (!screened.ok) throw screened.error;
    if (screened.manifest.version !== manifest.version || JSON.stringify(screened.manifest.permissions) !== JSON.stringify(manifest.permissions)
      || JSON.stringify(screened.manifest.agentTools ?? []) !== JSON.stringify(manifest.agentTools ?? [])) {
      throw new Error('WORKSHOP_INVALID: candidate subject changed after confirmation');
    }

    let uiBundle: string | undefined;
    if (manifest.ui) { try { uiBundle = await readFile(managedRelative(directory, manifest.ui), 'utf8'); } catch { uiBundle = undefined; } }
    const hostBundle = manifest.host ? await readFile(managedRelative(directory, manifest.host), 'utf8') : undefined;
    for (const bundle of [hostBundle, uiBundle]) {
      if (!bundle) continue;
      const apiProblems = forbiddenCommunityApiProblems(bundle);
      if (apiProblems.length) throw new Error(apiProblems.join('\n'));
    }

    let names: string[] = [];
    if (hostBundle !== undefined) {
      const sealedProblems = sealedGlobalProblems(hostBundle);
      if (sealedProblems.length) throw new Error(sealedProblems.join('\n'));
      const isolated = await verifyHostBundleInIsolatedWorker(hostBundle, manifest, app, context);
      if (isolated.unavailableMissing?.length) {
        check.lifecycle = 'not-run';
        check.errors.push(`WORKSHOP_SELF_CHECK_UNAVAILABLE: application services unavailable: ${isolated.unavailableMissing.join(', ')}`);
        return check;
      }
      names = isolated.names;
    } else {
      const environment = context ? await context([]) : { trust: 'restricted' as const, safeMode: false, services: {} };
      if (environment.safeMode) throw new Error('SAFE_MODE_ACTIVE: workshop lifecycle is disabled');
    }

    if (manifest.declarative) {
      const disposeDeclarative = await mountDeclarativeAssets(manifest, directory, {
        registry: new DeclarativeAssetRegistry(),
      });
      disposeDeclarative();
    }

    // The card's lines: the manifest and inject list, plus what the built code itself uses (information only).
    result.declared = declaredCapabilities(manifest, names, detectUse({ host: hostBundle, ui: uiBundle }, names));
    result.places = detectPlaces(manifest, uiBundle);
    check.lifecycle = 'passed';
    check.ok = true;
  } catch (error) {
    check.lifecycle = 'failed';
    check.errors.push(error instanceof Error ? error.message : String(error));
  }
  return check;
}
