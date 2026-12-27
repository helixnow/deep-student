import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BASELINE_FILE, run } from './cordis-isolation.mjs';

const host = 'host/kernel/core.ts';
const declaration = `export interface Result { ok: boolean }
declare module '@deepseek-ai/cordis' { interface Context { commands: unknown } }`;
const tmp = path.resolve(__dirname, '../../../.tmp');
const roots: string[] = [];

function project(files: Record<string, string>) {
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(path.join(tmp, 'cordis-'));
  roots.push(root);
  const sources = {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { moduleResolution: 'bundler', module: 'esnext', paths: { '@/*': ['./src/*'], '#kernel/*': ['./host/kernel/*'] } },
      include: ['src'], exclude: ['src/**/__tests__/**', 'src/**/*.test.ts'],
    }),
    'src/app.ts': 'export {}',
    [host]: declaration,
    ...files,
  };
  for (const [name, text] of Object.entries(sources)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  return { root };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Cordis type isolation', () => {
  it('checks the real renderer and shared contracts in the Host test suite', () => {
    const result = run();
    expect(result.entries).toBeGreaterThan(0);
    expect(result.findings).toEqual([]);
    expect(result.baselined).toBeLessThanOrEqual(4);
  }, 120_000);

  it('follows aliases, re-exports, .js substitution and cycles to the declaration site', () => {
    const result = run(project({
      'src/app.ts': "import type { Result } from '@/shared/results';",
      'src/shared/results.ts': "\nexport type { Result } from '../../host/barrel';",
      'host/barrel/index.ts': "export * from './cycle';",
      'host/barrel/cycle.ts': "export * from './index'; export type * from '#kernel/core.js';",
    }));
    expect(result.findings).toMatchObject([{
      file: 'src/shared/results.ts', line: 2, declarationLine: 2,
      chain: ['src/shared/results.ts', 'host/barrel/index.ts', 'host/barrel/cycle.ts', host],
    }]);
  });

  it('protects unreferenced contracts, preload, Web and mobile entries, including declarations', () => {
    const result = run(project({
      'contracts/update.d.ts': "type Update = import('../host/kernel/core').Result;",
      'web/client/bootstrap.ts': "void import('../../host/kernel/core');",
      'web/shared/wire.ts': "import type Core = require('../../host/kernel/core');",
      'electron/preload/bridge.ts': "require('../../host/kernel/core');",
      'mobile/src/shell/bridge.ts': "import '../../../host/kernel/core';",
      'src/types.d.ts': '/// <reference path="../host/kernel/core.ts" />',
    }));
    expect(result.findings.map(f => f.file).sort()).toEqual([
      'contracts/update.d.ts', 'electron/preload/bridge.ts', 'mobile/src/shell/bridge.ts',
      'src/types.d.ts', 'web/client/bootstrap.ts', 'web/shared/wire.ts',
    ]);
  });

  it.each(['.ts', '.tsx', '.d.ts'])('follows an extensionless path reference to %s', extension => {
    const target = 'host/bridge' + extension;
    const result = run(project({
      'src/app.ts': '\n/// <reference path="../host/bridge" />',
      [target]: declaration,
    }));
    expect(result.findings).toMatchObject([{
      file: 'src/app.ts', line: 2, declarationLine: 2, chain: ['src/app.ts', target],
    }]);
  });

  it('takes the first path reference match without searching a directory index', () => {
    const result = run(project({
      'src/app.ts': '/// <reference path="../host/bridge" />\n/// <reference path="../host/helpers" />',
      'host/bridge.ts': 'export {}',
      'host/bridge.d.ts': declaration,
      'host/helpers/index.ts': declaration,
    }));
    expect(result.findings).toEqual([]);
  });

  it('allows UI services, pure Host leaves and comments, but detects a second augmentation', () => {
    const service = 'src/ui-kernel/ui-service.ts';
    const ui = "declare module '@deepseek-ai/cordis' { interface Context { ui: UiService } }";
    const options = project({
      [service]: ui,
      'src/app.ts': "import type { Result } from '#kernel/leaf'; // import '#kernel/core'",
      'host/kernel/leaf.ts': "export type Result = string; const doc = \"declare module '@deepseek-ai/cordis' {}\";",
      'src/__tests__/integration.ts': "import '#kernel/core';",
      'src/bridge.test.ts': "import '#kernel/core';",
    });
    expect(run(options).findings).toEqual([]);
    writeFileSync(path.join(options.root, service), ui + '\n' + declaration);
    expect(run(options).findings).toMatchObject([{ file: service, line: 3 }]);
  });

  it('does not let an old shell import cover another import, target or renderer path', () => {
    const file = 'mobile/src/main.ts';
    const to = 'host/adapter.ts';
    const options = project({
      [file]: "import '../../host/adapter';",
      [to]: "export * from './kernel/core';",
      [BASELINE_FILE]: JSON.stringify({ entries: [{ file, to, target: host }] }),
    });
    expect(run(options)).toMatchObject({ findings: [], baselined: 1 });
    writeFileSync(path.join(options.root, file), "import '../../host/adapter';\nimport type { Result } from '../../host/adapter';");
    expect(run(options).findings).toMatchObject([{ file, line: 2 }]);
    writeFileSync(path.join(options.root, file), "import '../../host/adapter';");
    writeFileSync(path.join(options.root, 'src/app.ts'), "import '../mobile/src/main';");
    expect(run(options).findings).toMatchObject([{ chain: ['src/app.ts', file, to, host] }]);
    writeFileSync(path.join(options.root, 'src/app.ts'), 'export {}');
    writeFileSync(path.join(options.root, to), declaration);
    expect(run(options).findings).toMatchObject([
      { rule: 'host-cordis-augmentation', chain: [file, to] },
      { rule: 'stale-cordis-baseline' },
    ]);
  });

  it('recognizes a module augmentation by its resolved Cordis target', () => {
    const options = project({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          moduleResolution: 'bundler', module: 'esnext',
          paths: { '@deepseek-ai/cordis': ['./types/cordis'], '#kernel-api': ['./types/cordis'] },
        },
        include: ['src'],
      }),
      'types/cordis.d.ts': 'export interface Context {}',
      'src/app.ts': "import type { Result } from '../host/kernel/core';",
      [host]: "export type Result = string; declare module '#kernel-api' { interface Context { pluginEvents: number } }",
    });
    expect(run(options).findings).toMatchObject([{ chain: ['src/app.ts', host] }]);
  });

  it('fails the check command for a direct type-only updater dependency', () => {
    const { root } = project({ 'src/hooks/useAppUpdater.ts': "import type { Result } from '../../host/kernel/core';" });
    const result = spawnSync(process.execPath, [path.join(__dirname, 'cordis-isolation.mjs'), '--root', root, '--check'], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain('src/hooks/useAppUpdater.ts → host/kernel/core.ts:2');
  });
});
