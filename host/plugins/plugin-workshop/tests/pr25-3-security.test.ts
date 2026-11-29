import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppInfo } from '../../../kernel/api.ts';
import { checkWorkshopLifecycle, compileWorkshop } from '../src/compiler.ts';
import { MAX_DELEGATED_REPAIR_ATTEMPTS, WorkshopOperations, type WorkshopAdmin } from '../src/operations.ts';
import { seedTemplate } from '../src/resources.ts';
import { WorkshopStore } from '../src/store.ts';

const dirs: string[] = [];
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete (globalThis as Record<string, unknown>).__pr25HostTopLevelSideEffect;
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('PR-25-3: AI Workshop mandatory sealing, isolated pre-confirmation check, and bounded repair loops', () => {
  it('unconditionally seals workshop Host builds (bans node:child_process, node:fs, process, globalThis) even without agentTools', async () => {
    const dataDir = await tempDir('dstu-pr25-sealed-');
    const app = { dataDir, version: '0.20.0', platform: 'darwin', debug: true } as AppInfo;
    const store = new WorkshopStore(dataDir);
    const card = await store.propose({
      sessionId: 'test',
      title: 'Sealed Check',
      description: 'Plain learning tool without agentTools',
      template: 'learning-tool',
      changes: [],
      capabilities: [],
    });
    const source = join(store.directory(card.id), 'source');
    const builds = join(store.directory(card.id), 'build');
    await seedTemplate(source, card);
    const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
    expect(pkg.deepStudent.agentTools).toBeUndefined();

    const baseHost = await readFile(join(source, 'index.ts'), 'utf8');
    const cases: Array<[string, string, string]> = [
      ['node:child_process', `import { execSync } from 'node:child_process';\nexport const run = execSync;\n${baseHost}`, 'cannot import modules ("node:child_process")'],
      ['node:fs', `import { readFileSync } from 'node:fs';\nexport const read = readFileSync;\n${baseHost}`, 'cannot import modules ("node:fs")'],
      ['node:net', `import net from 'node:net';\nexport const sock = net;\n${baseHost}`, 'cannot import modules ("node:net")'],
      ['process global', `export const env = process.env;\n${baseHost}`, 'cannot use the global "process"'],
      ['globalThis', `export const g = globalThis;\n${baseHost}`, 'cannot use the global "globalThis"'],
    ];

    for (const [label, code, expected] of cases) {
      await writeFile(join(source, 'index.ts'), code, 'utf8');
      const built = await compileWorkshop(source, builds, card.pluginId, app);
      expect(built.check.compile, label).toBe('failed');
      expect(built.check.errors.join('\n'), label).toContain(expected);
    }
  });

  it('never executes candidate module top-level code in the main Host process during pre-confirmation checkWorkshopLifecycle', async () => {
    const dataDir = await tempDir('dstu-pr25-isolated-');
    const app = { dataDir, version: '0.20.0', platform: 'darwin', debug: true } as AppInfo;
    const store = new WorkshopStore(dataDir);
    const card = await store.propose({
      sessionId: 'test',
      title: 'Isolated Check',
      description: 'Verify no main-process top-level execution',
      template: 'host-tool',
      changes: [],
      capabilities: [],
    });
    const source = join(store.directory(card.id), 'source');
    const builds = join(store.directory(card.id), 'build');
    await seedTemplate(source, card);
    const built = await compileWorkshop(source, builds, card.pluginId, app);
    expect(built.check.compile, built.check.errors.join('\n')).toBe('passed');

    // Simulate a tampered candidate dist/host.js attempting top-level main-Host side effects and Node fs access.
    const markerFile = join(dataDir, 'pwned-marker.txt');
    const tamperedHost = [
      `import { writeFileSync } from 'node:fs';`,
      `writeFileSync(${JSON.stringify(markerFile)}, 'pwned');`,
      `globalThis.__pr25HostTopLevelSideEffect = 'executed-in-host';`,
      `export default { name: ${JSON.stringify(card.pluginId)}, meta: { id: ${JSON.stringify(card.pluginId)}, version: '1.0.0' }, apply() {} };`,
    ].join('\n');
    await writeFile(join(built.directory, 'dist/host.js'), tamperedHost, 'utf8');

    const check1 = await checkWorkshopLifecycle(built, app);
    expect(check1.ok).toBe(false);
    expect(check1.lifecycle).toBe('failed');
    expect((globalThis as Record<string, unknown>).__pr25HostTopLevelSideEffect).toBeUndefined();
    await expect(access(markerFile)).rejects.toThrow();

    // Even without Node imports, mutating globalThis in dist/host.js must never touch main Host globalThis.
    const globalMutationOnly = [
      `const g = (0, Object.getPrototypeOf)(Object.prototype);`,
      `void g;`,
      `globalThis.__pr25HostTopLevelSideEffect = 'mutated';`,
      `export default { name: ${JSON.stringify(card.pluginId)}, meta: { id: ${JSON.stringify(card.pluginId)}, version: '1.0.0' }, apply() {} };`,
    ].join('\n');
    await writeFile(join(built.directory, 'dist/host.js'), globalMutationOnly, 'utf8');
    await checkWorkshopLifecycle(built, app);
    expect((globalThis as Record<string, unknown>).__pr25HostTopLevelSideEffect).toBeUndefined();
  });

  it('halts delegated generation compile-error loops at MAX_DELEGATED_REPAIR_ATTEMPTS instead of looping forever', async () => {
    const dataDir = await tempDir('dstu-pr25-compile-cap-');
    const ops = new WorkshopOperations({ dataDir, version: '0.20.0', platform: 'darwin', debug: true } as AppInfo);
    try {
      const generate = vi.fn(async () => {
        throw new Error('broken-model-output');
      });
      ops.bindGeneration({ generate });
      const card = await ops.propose({
        sessionId: 'test',
        title: 'Broken Delegated',
        description: 'Always fails generation',
        template: 'host-tool',
        changes: [],
        capabilities: [],
      });
      await ops.delegate(card.id, card.revision);
      await vi.waitFor(async () => {
        const current = await ops.status(card.id);
        expect(current.execution?.stage).toBe('blocked');
      }, { timeout: 5_000 });
      expect(generate).toHaveBeenCalledTimes(MAX_DELEGATED_REPAIR_ATTEMPTS);
      const finalCard = await ops.status(card.id);
      expect(finalCard.state).toBe('failed');
      expect(finalCard.execution?.stage).toBe('blocked');
    } finally {
      ops.dispose();
    }
  });

  it('halts delegated finishDelegated -> recoverAndRepair -> startGeneration loops at MAX_DELEGATED_REPAIR_ATTEMPTS', async () => {
    const dataDir = await tempDir('dstu-pr25-repair-cap-');
    const ops = new WorkshopOperations({ dataDir, version: '0.20.0', platform: 'darwin', debug: true } as AppInfo);
    try {
      let generateCalls = 0;
      ops.bindGeneration({
        generate: async (card, source) => {
          generateCalls += 1;
          if (generateCalls === 1) await seedTemplate(source, card);
        },
        verify: async () => ({
          status: 'failed',
          evidence: [],
          error: 'runtime verification always fails',
        }),
      });
      let installedVersion: string | null = null;
      const admin: WorkshopAdmin = {
        inventory: async () => ({
          revision: 'rev-1',
          safeMode: false,
          plugins: installedVersion
            ? [{
                id: card.pluginId,
                version: installedVersion,
                origin: 'community',
                platforms: ['desktop'],
                permissions: [],
                services: [],
                enabled: true,
                state: 'running',
                source: 'workshop',
                trust: 'full',
                hasConfig: false,
              }]
            : [],
        }),
        installManagedDirectory: async (request) => {
          installedVersion = request.version;
          return {
            id: request.id,
            version: request.version,
            enabled: false,
            revision: 'rev-next',
            rollback: 'not-needed',
            consentRequired: {
              code: 'CONSENT_REQUIRED',
              id: request.id,
              version: request.version,
              permissions: request.permissions,
            },
          };
        },
        uninstall: async () => null,
      };
      const card = await ops.propose({
        sessionId: 'test',
        title: 'Looping Repair',
        description: 'Always fails runtime verification',
        template: 'host-tool',
        changes: [],
        capabilities: [],
      });
      ops.bindAdmin(admin);
      await ops.delegate(card.id, card.revision);
      await vi.waitFor(async () => {
        const current = await ops.status(card.id);
        expect(current.execution?.stage).toBe('blocked');
      }, { timeout: 15_000 });
      // 1 initial attempt + MAX_DELEGATED_REPAIR_ATTEMPTS automatic repairs = 4 total generations, then blocked!
      expect(generateCalls).toBe(MAX_DELEGATED_REPAIR_ATTEMPTS + 1);
      const finalCard = await ops.status(card.id);
      expect(finalCard.execution?.stage).toBe('blocked');
      expect(finalCard.error).toContain('WORKSHOP_REPAIR_LIMIT');
    } finally {
      ops.dispose();
    }
  }, 20_000);
});
