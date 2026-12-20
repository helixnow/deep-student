/**
 * V06 §5.2 + V06-03：用 `mobile/vite.config.ts` 的插件与 Node shim 按生产模式打包 Host Worker，
 * - 闭包里没有诊断插件、files 一致性测试代码、7.9 MB 原生 wasm，有全部契约 JSON（V06-04）；
 * - 对照：`--mode diagnostics`（e2e 用的构建）的闭包含诊断插件；
 * - 在去掉 Node 全局的独立进程里启动产物（worker-boot-runner.ts），经 MobileShell 握手、迁移、调用、有序退出（V06-05）。
 * 与真实构建的差别只有 `@sqlite.org/sqlite-wasm` 换成运行器注入的 Node 版模块。
 *
 * 要构建，用 bin/heavy 运行。
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import profileEntries from 'virtual:dstu-profile/mobile';
import { build, type Plugin } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MOBILE_APP_COMMANDS } from '../../src/worker/command-acl.ts';
import { NODE_SHIM_ALIASES, compactContracts, mobileProfile, rejectNodeBuiltins } from '../../vite.config.ts';

const MOBILE = join(import.meta.dirname, '../..');
const REPO = join(MOBILE, '..');
const RESULT_PREFIX = 'W31-BOOT-RESULT ';
const BUILD_TIMEOUT_MS = 180_000;

function probeSqlite(): Plugin {
  const id = '\0w31-probe-sqlite';
  return {
    name: 'w31-probe-sqlite',
    enforce: 'pre',
    resolveId: source => (source === '@sqlite.org/sqlite-wasm' ? id : null),
    load: source => (source === id ? 'export default async () => globalThis.__probe.sqlite3;' : null),
  };
}

/** 运行时生成代码的写法（CSP 不含 `'unsafe-eval'` 时会被拒绝）。 */
const DYNAMIC_CODE = /(?<![\w$])(?:new\s+)?Function\s*\(|(?<![\w$])eval\s*\(/g;

interface Bundle {
  /** 产物的模块闭包（仓库相对路径）与输出文件名，相当于 esbuild metafile 的 inputs/outputs。 */
  readonly files: Set<string>;
  /** 渲染后的代码里含 {@link DYNAMIC_CODE} 的模块 → 命中的写法。 */
  readonly dynamicCode: Map<string, string[]>;
  /** 导入 `mobile/src/shims/`（Node 内建模块的替身）的模块 → 它导入的 shim 文件名。 */
  readonly nodeShimImporters: Map<string, string[]>;
}

const SHIMS_DIR = 'mobile/src/shims/';

function closure(into: Bundle): Plugin {
  return {
    name: 'w31-closure',
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        into.files.add(output.fileName);
        if (output.type !== 'chunk') continue;
        for (const [id, module] of Object.entries(output.modules)) {
          const name = id.startsWith('\0') ? id : relative(REPO, id);
          into.files.add(name);
          const hits = [...(module.code ?? '').matchAll(DYNAMIC_CODE)].map(match => match[0].replace(/\s+/g, ' '));
          if (hits.length > 0) {
            // PDF.js legacy has core-js global/require fallbacks and an empty eval capability probe.
            // Check their expressions, not just how many Function calls the library makes.
            const calls = name.endsWith('/pdfjs-dist/legacy/build/pdf.mjs')
              ? [...(module.code ?? '').matchAll(DYNAMIC_CODE)].map(match =>
                  module.code!.slice(match.index, module.code!.indexOf('\n', match.index)).trim())
              : hits;
            into.dynamicCode.set(name, calls);
          }
          const shims = (this.getModuleInfo(id)?.importedIds ?? []).map(imported => relative(REPO, imported)).filter(path => path.startsWith(SHIMS_DIR));
          if (shims.length > 0 && !name.startsWith(SHIMS_DIR)) into.nodeShimImporters.set(name, shims.map(path => path.slice(SHIMS_DIR.length)).sort());
        }
      }
    },
  };
}

async function bundleWorker(mode: 'production' | 'diagnostics', outDir: string, write: boolean): Promise<Bundle> {
  const result: Bundle = { files: new Set(), dynamicCode: new Map(), nodeShimImporters: new Map() };
  const nodeEnv = process.env.NODE_ENV;
  // `vite build` 在 NODE_ENV 未设置时按 production；vitest 把它设成 test，会让 import.meta.env.DEV 为 true。
  process.env.NODE_ENV = 'production';
  try {
    await build({
      configFile: false,
      root: MOBILE,
      mode,
      appType: 'custom',
      publicDir: false,
      logLevel: 'warn',
      plugins: [rejectNodeBuiltins(), mobileProfile(), compactContracts(), probeSqlite(), closure(result)],
      resolve: { alias: NODE_SHIM_ALIASES },
      build: {
        target: 'es2022',
        outDir,
        emptyOutDir: true,
        write,
        minify: false,
        modulePreload: false,
        reportCompressedSize: false,
        rollupOptions: {
          input: {
            'host-worker': join(MOBILE, 'src/worker/host-worker.ts'),
            'boot-driver': join(MOBILE, 'tests/boot/boot-driver.ts'),
          },
          preserveEntrySignatures: 'exports-only',
          output: { format: 'es', entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js' },
        },
      },
    });
  } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
  }
  return result;
}

function runBundle(bundleDir: string, extraInvokes: readonly [string, unknown][] = [], fixture = ''): Record<string, unknown> {
  const stdout = execFileSync(process.execPath, [join(MOBILE, 'tests/boot/worker-boot-runner.ts'), bundleDir, JSON.stringify(extraInvokes), fixture], {
    cwd: MOBILE,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const line = stdout.split('\n').find(text => text.startsWith(RESULT_PREFIX));
  expect(line, stdout).toBeDefined();
  return JSON.parse(line!.slice(RESULT_PREFIX.length)) as Record<string, unknown>;
}

/** Worker 内 Host logger 写到 console 的 warn / error 行（info 行是迁移与启动进度）。 */
const warningsAndErrors = (result: Record<string, unknown>) => (result.console as string[]).filter(line => !line.startsWith('info: '));

// 已接入 nativeCompression 等外壳服务，正常启动不允许再有 SERVICE_MISSING。
const unexpectedWarnings = (result: Record<string, unknown>) =>
  warningsAndErrors(result).filter(
    line =>
      !line.includes('[VfsIndexWorker] Text embedding model not configured; skipping text indexing batch.') &&
      !line.includes('[RAG] 找不到多模态嵌入模型配置') &&
      !line.includes('[AppSetup] 跳过启动删除恢复：'),
  );

const FORBIDDEN = /diagnostics-plugin|host\/platform\/files\/tests\/|f7-native-wasm/;

describe('production Host Worker bundle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w31-worker-boot-'));
  let production: Bundle = { files: new Set(), dynamicCode: new Map(), nodeShimImporters: new Map() };

  beforeAll(async () => {
    production = await bundleWorker('production', join(dir, 'production'), true);
  }, BUILD_TIMEOUT_MS);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('leaves out the diagnostics plugin, files test code and the native wasm; bundles every IPC contract', () => {
    expect(production.files.has('mobile/src/worker/host-worker.ts')).toBe(true);
    expect([...production.files].filter(entry => FORBIDDEN.test(entry))).toEqual([]);
    const contracts = readdirSync(join(REPO, 'contracts/ipc')).filter(name => name.endsWith('.json')).sort();
    const bundled = [...new Set([...production.files].filter(entry => entry.startsWith('contracts/ipc/')).map(entry => entry.slice('contracts/ipc/'.length).replace(/\?raw$/, '')))].sort();
    expect(bundled).toEqual(contracts);
  });

  it('limits runtime code generation to the reviewed dependency call sites (V06-L9)', () => {
    // Ajv 编译每个契约 schema（contract-set.ts 模块求值时就编译一次），CSP 不含 'unsafe-eval' 时契约校验不可用；
    // Schemastery 只在反序列化带字符串 callback 的 schema 时用，且包在 try 里。
    const packagePath = (id: string) => (id.includes('node_modules/') ? id.slice(id.lastIndexOf('node_modules/') + 'node_modules/'.length) : id);
    expect(Object.fromEntries([...production.dynamicCode].map(([id, hits]) => [packagePath(id), hits]))).toEqual({
      'ajv/dist/compile/index.js': ['new Function('],
      '@deepseek-ai/schemastery/lib/index.mjs': ['new Function('],
      'jszip/dist/jszip.min.js': ['new Function('],
      'pdfjs-dist/legacy/build/pdf.mjs': [
        `Function('return this')();`,
        `Function('return require("' + name + '")')();`,
        'new Function("");',
      ],
    });
  });

  it('only the reviewed modules import Node shims (mobile/vite.config.ts)', () => {
    // acl.ts 的文件读取只给桌面 `CapabilityAcl.fromDirectory` 用，拆分交 W01（mobile/W31-PROGRESS.md 第二轮交接）。
    // M1：`connection.ts` 静态导入桌面插件管理器（`PluginAdmin`）后，它的闭包（profile 存储、同意账本、插件包、
    // Node files、zip 的 Node 编解码、AsyncLocalStorage）跟着进了 Worker；移动端走 `installs`，这些模块只求值不调用。
    // 改成按需 import 属 kernel（交接见 W31-PROGRESS.md「M1」节），落地后这张表应缩回上面四个 kernel 引导模块。
    expect(Object.fromEntries([...production.nodeShimImporters].sort(([a], [b]) => (a < b ? -1 : 1)))).toEqual({
      'host/kernel/acl.ts': ['fs.ts', 'path.ts', 'url.ts'],
      'host/kernel/community-consent.ts': ['crypto.ts', 'fs-promises.ts', 'path.ts'],
      'host/kernel/connection.ts': ['fs-promises.ts', 'path.ts'],
      'host/kernel/contracts.ts': ['fs.ts', 'path.ts', 'url.ts'],
      // profile.ts loads the desktop declarative adapter, never used by mobile bundled installs.
      'host/kernel/declarative-loader.ts': ['fs-promises.ts', 'path.ts'],
      'host/kernel/plugin-admin.ts': ['crypto.ts', 'fs-promises.ts', 'path.ts', 'url.ts'],
      'host/kernel/plugin-execution.ts': ['async-hooks.ts'],
      'host/kernel/plugin-packages/index.ts': ['crypto.ts'],
      'host/kernel/profile-store.ts': ['crypto.ts', 'fs-promises.ts', 'path.ts'],
      'host/kernel/profile.ts': ['fs-promises.ts', 'path.ts', 'url.ts'],
      'host/kernel/workshop-paths.ts': ['path.ts'],
      'host/platform/files/index.ts': ['crypto.ts', 'fs-promises.ts', 'fs.ts'],
      'host/platform/util/durable-fs.ts': ['fs.ts'],
      'host/platform/zip/node/file.ts': ['fs-promises.ts', 'stream.ts', 'zlib.ts'],
      // Workshop uses the synchronous SHA-256 implementation in mobile/src/shims/crypto.ts.
      'host/plugins/plugin-workshop/src/remote-pack-fetch.ts': ['crypto.ts'],
    });
  });

  it('the diagnostics build (used by the Playwright e2e) does include the diagnostics plugin', async () => {
    const diagnostics = await bundleWorker('diagnostics', join(dir, 'diagnostics'), false);
    expect(diagnostics.files.has('mobile/src/worker/diagnostics-plugin.ts')).toBe(true);
  }, BUILD_TIMEOUT_MS);

  it('the production Worker applies the mobile command ACL: a registered command missing from the manifest is refused', async () => {
    // The bundled MCP plugin now registers this command itself. A second registration
    // from a fixture would make that plugin inactive and no longer exercise the shipped ACL.
    const mcp = profileEntries.find(entry => entry.id === 'dstu.mcp');
    expect(mcp?.plugin.meta.commands).toContain('test_rmcp_streamable_http');
    const result = runBundle(join(dir, 'production'), [['test_rmcp_streamable_http', { url: 'http://127.0.0.1:1/mcp' }]]);
    expect(result.error).toBeUndefined();
    expect(result.ready).toBe('ready');
    const manifest = result.manifest as { body: { plugins: { id: string }[] } };
    expect(manifest.body.plugins.map(p => p.id)).toContain('dstu.mcp');
    expect(Object.values(MOBILE_APP_COMMANDS).flat()).not.toContain('test_rmcp_streamable_http');
    expect(result.extra).toEqual([{ ok: false, body: 'Command test_rmcp_streamable_http not allowed by ACL' }]);
    expect(unexpectedWarnings(result)).toEqual([]);
    expect(result.workerExits).toEqual([0]);
  }, BUILD_TIMEOUT_MS);

  it('boots without Node globals: handshake, migrations, invoke, orderly exit, invokes after exit fail at once', async () => {
    // 第二个参数：Worker 里 `plugin:host|call` 不带 caller —— 移动端 Host 入口没有覆盖 kernel 默认（require），必须拒绝。
    const result = runBundle(join(dir, 'production'), [
      ['plugin:host|call', { service: 'mobileDiagnostics', method: 'ping', args: [] }], ['get_startup_recovery_status', {}],
    ]);

    expect(result.error).toBeUndefined();
    expect(result.uncaught).toEqual([]);
    expect(result.nodeGlobalsAtBoot).toEqual({ process: 'undefined', Buffer: 'undefined', setImmediate: 'undefined', clearImmediate: 'undefined', global: 'undefined' });
    expect(result.ready).toBe('ready');
    expect(result.poolInstalls).toBe(1);
    expect(result.listened).toMatchObject({ ok: true });

    const sqlFiles = ['vfs', 'chat_v2', 'mistakes', 'llm_usage']
      .flatMap(db => readdirSync(join(REPO, 'resources/app/migrations', db)).filter(name => name.endsWith('.sql')));
    const statusEvents = (result.events as { event: string; payload: Record<string, unknown> }[]).filter(e => e.event === 'data-governance-migration-status');
    expect(statusEvents).toHaveLength(1);
    expect(statusEvents[0]!.payload).toMatchObject({ success: true, migrations_applied: sqlFiles.length, warnings: [] });

    // Require every bundled plugin to start, including sync on the shell compression service.
    expect(result.status).toEqual({ ok: true, body: [] });
    // V06-L10：打包进应用的插件是官方插件（不是按打包产物 URL 判成 community）。
    const profile = JSON.parse(readFileSync(join(REPO, 'host/profiles/mobile.json'), 'utf8')) as { plugins: { id: string }[] };
    const manifest = result.manifest as { ok: boolean; body: { plugins: { id: string; origin: string; platforms: string[] }[] } };
    expect(manifest.ok).toBe(true);
    const installed = profile.plugins.map(entry => entry.id);
    const manifestIds = manifest.body.plugins.map(plugin => plugin.id);
    expect(manifestIds[0]).toBe('dstu.mobile.shell');
    expect([...manifestIds].sort()).toEqual(['dstu.mobile.shell', ...installed].sort());
    // 命令 ACL 清单按插件列出的正是 mobile profile 的条目。
    expect(Object.keys(MOBILE_APP_COMMANDS)).toEqual(['dstu.mobile.shell', ...profile.plugins.map(entry => entry.id)]);
    for (const plugin of manifest.body.plugins) {
      expect(plugin.origin, plugin.id).toBe('builtin');
      expect(plugin.platforms, plugin.id).toContain('mobile');
    }
    expect(result.diagnostics).toEqual({ ok: false, body: { error_type: 'Validation', message: 'unknown service "mobileDiagnostics"', details: null } });
    expect(result.extra).toEqual([
      { ok: false, body: { error_type: 'Validation', message: 'plugin:host|call requires "caller", the plugin id of the calling UI half (SEC-E06)', details: null } },
      { ok: true, body: { recovery_required: false, incident: null } },
    ]);
    expect(unexpectedWarnings(result)).toEqual([]);
    expect(result.workerExits).toEqual([0]);
    expect(result.closeCalls).toBe(1);
    expect(result.logs).not.toContain('[host] shutdown timed out, terminating');
    expect(result.afterShutdown).toEqual({ ok: false, body: 'Mobile Host exited (code 0)' });
  });

  it('boots an isolated recovery Host when the restore marker cannot be read', () => {
    const result = runBundle(join(dir, 'production'), [
      ['get_startup_recovery_status', {}], ['list_startup_recovery_incidents', {}],
      ['data_governance_get_maintenance_status', {}], ['get_database_info', {}],
    ], 'corrupt-restore');
    expect(result.error).toBeUndefined();
    expect(result.uncaught).toEqual([]);
    expect(result.ready).toBe('ready');
    expect(result.events).toEqual([]);
    expect(result.extra).toMatchObject([
      { ok: true, body: { recovery_required: true, incident: {
        incident_id: 'pending-mobile-restore', failed_operation: 'mobile_pending_restore',
        recovery_error: '无法读取上次数据恢复的意图文件', resolved: false, candidates: [],
      } } },
      { ok: true, body: [{ failed_operation: 'mobile_pending_restore' }] },
      { ok: true, body: { is_in_maintenance_mode: true, blocked_components: ['vfs', 'mistakes', 'chat_v2', 'llm_usage', 'audit'] } },
      { ok: false, body: 'get_database_info not allowed. Command not found' },
    ]);
    const manifest = result.manifest as { ok: boolean; body: { plugins: { id: string }[] } };
    expect(manifest.body.plugins.map(plugin => plugin.id).sort()).toEqual([
      'dstu.mobile.shell', 'dstu.platform.crypto', 'dstu.platform.files', 'dstu.platform.storage',
    ]);
    expect(result.workerExits).toEqual([0]);
  });
});
