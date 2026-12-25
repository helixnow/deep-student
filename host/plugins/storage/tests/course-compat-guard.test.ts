import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
import { inspectDesktopCourse } from '../src/course-compat-guard.ts';

const supported = { vfs: 20261224, mistakes: 20261219, llm_usage: 20260826, chat_v2: 20261202 };
let base: string;
let storage: ReturnType<typeof createStorageService>;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'course-versions-'));
  storage = createStorageService({ baseDir: base, dataLocalDir: base });
});

afterEach(() => {
  storage.shutdown();
  rmSync(base, { recursive: true, force: true });
});

function histories(versions: Partial<typeof supported>) {
  for (const id of ['vfs', 'mistakes', 'llm_usage', 'chat_v2'] as const) {
    const db = storage.openFile(storage.pathOf(id));
    try {
      db.exec('CREATE TABLE refinery_schema_history(version INTEGER PRIMARY KEY)');
      db.run('INSERT INTO refinery_schema_history VALUES (?1)', [versions[id] ?? supported[id]]);
    } finally { storage.close(db); }
  }
}

it('allows the normal migration path when all histories are supported', () => {
  histories({ vfs: 20261027, mistakes: 20261005 });
  expect(inspectDesktopCourse(storage, supported)).toEqual({ mode: 'migrate', newer: [], message: null });
});

it('reports every newer database and explains which edits an independent copy lacks', () => {
  histories({ vfs: 20261228, mistakes: 20261225 });
  const path = storage.pathOf('vfs');
  const bytes = readFileSync(path);
  const result = inspectDesktopCourse(storage, supported);
  expect(result.mode).toBe('read-only');
  expect(result.newer).toEqual([
    { database: 'vfs', version: 20261228, supported: 20261224 },
    { database: 'mistakes', version: 20261225, supported: 20261219 },
  ]);
  expect(result.message).toMatch(/只读.*新版.*独立副本.*不含升级后的更改/);
  expect(readFileSync(path).equals(bytes)).toBe(true);
});

it('keeps the whole course read-only when only a secondary database is newer', () => {
  histories({ chat_v2: 20261203 });
  expect(inspectDesktopCourse(storage, supported).mode).toBe('read-only');
});

it('does not create a missing course or treat it as a fresh database', () => {
  expect(() => inspectDesktopCourse(storage, supported)).toThrow();
  expect(existsSync(storage.pathOf('vfs'))).toBe(false);
});
