import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, onTestFinished } from 'vitest';
import type { DatabaseHandle } from '../../../../platform/storage/api.ts';
import { createStorageService } from '../../../../platform/storage/service.ts';

export type TestStorage = ReturnType<typeof createStorageService>;

function openStorage(baseDir: string): TestStorage {
  return createStorageService({ baseDir, dataLocalDir: join(baseDir, 'local') });
}

/** One closed, fully migrated template per suite. Each call opens a private copy. */
export function setupMigratedStorage(prefix: string) {
  let template: string;

  beforeAll(async () => {
    template = mkdtempSync(join(tmpdir(), `${prefix}template-`));
    const storage = openStorage(template);
    try {
      const report = await storage.migrations.runAll();
      if (!report.success) throw new Error(report.error ?? 'vfs migration failed');
    } finally {
      storage.dispose();
    }
  }, 180_000);

  afterAll(() => {
    if (template) rmSync(template, { recursive: true, force: true });
  });

  return () => {
    const base = mkdtempSync(join(tmpdir(), prefix));
    // Vitest runs these in reverse order after the suite's afterEach host teardown.
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    cpSync(template, base, { recursive: true });
    const storage = openStorage(base);
    onTestFinished(() => storage.dispose());
    return storage;
  };
}

export function setupVfsDatabase(prefix: string, bind?: (db: DatabaseHandle) => void) {
  const migratedStorage = setupMigratedStorage(prefix);
  return () => {
    const storage = migratedStorage();
    const base = storage.locations.baseDir;
    const db = storage.database('vfs');
    bind?.(db);
    return { db, base, storage, blobsDir: join(base, 'vfs_blobs') };
  };
}
