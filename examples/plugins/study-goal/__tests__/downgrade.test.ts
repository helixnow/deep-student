// @vitest-environment node
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import studyGoal, { DATABASE_FILE } from '../index.ts';
import { createTestHost, type TestHost } from '../../../../host/kernel/testing.ts';
import { createStorageService } from '../../../../host/platform/storage/service.ts';
import { buildOwnerDatabase, rawOwnerDatabase } from '../../../../host/e2e/data-compat/__fixtures__/fixtures.ts';

const date = '2026-12-24';
const unsupportedVersion = 'Unsupported study-goal database version 2. Update the plugin before writing.';
let host: TestHost;
let file: string;

beforeEach(async () => {
  host = await createTestHost({ contracts: { only: [] } });
  const { dataDir } = host.app;
  const storage = createStorageService({ baseDir: dataDir, dataLocalDir: dataDir });
  host.ctx.provide('storage', storage);
  file = join(dataDir, 'plugins', studyGoal.meta.id, DATABASE_FILE);
  return async () => {
    try { await host.dispose(); } finally { storage.dispose(); }
  };
});

// A renamed table catches attempts to create the v1 table before checking the version.
it.each([
  { journal: 'DELETE', table: 'study_minutes' },
  { journal: 'DELETE', table: 'study_sessions' },
  { journal: 'WAL', table: 'study_minutes' },
  { journal: 'WAL', table: 'study_sessions' },
])('$journal rejects v2 at startup and preserves $table and its DDL', async ({ journal, table }) => {
  buildOwnerDatabase(file, `
    PRAGMA journal_mode = ${journal};
    CREATE TABLE ${table} (date TEXT PRIMARY KEY, minutes INTEGER NOT NULL, note TEXT);
    CREATE INDEX by_note ON ${table}(note);
  `, { [table]: [{ date, minutes: 12, note: 'future' }] }, 2);
  const before = rawOwnerDatabase(file, [table]);

  const result = await host.runtime.installIsolated({ plugin: studyGoal });
  expect(rawOwnerDatabase(file, [table])).toEqual(before);
  expect(result).toEqual({ ok: false, reason: unsupportedVersion });
  expect(host.ctx.get('exampleStudyGoal')).toBeUndefined();
});

it.each([
  { journal: 'DELETE', timing: 'queued before' },
  { journal: 'DELETE', timing: 'called after' },
  { journal: 'WAL', timing: 'queued before' },
  { journal: 'WAL', timing: 'called after' },
])('$journal rejects log $timing another connection upgrades the live database to v2', async ({ journal, timing }) => {
  buildOwnerDatabase(file, `
    PRAGMA journal_mode = ${journal};
    CREATE TABLE study_minutes (date TEXT PRIMARY KEY, minutes INTEGER NOT NULL);
  `, {}, 1);
  await host.install(studyGoal);
  const service = host.ctx.exampleStudyGoal;
  await expect(service.log(date, 10)).resolves.toEqual({ date, minutes: 10 });
  await expect(service.log(date, 15)).resolves.toEqual({ date, minutes: 25 });

  const peer = createStorageService({ baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir });
  try {
    const other = peer.openFile(file, { profile: 'plain', mustExist: true });
    expect(other.pluck('PRAGMA journal_mode')).toBe(journal.toLowerCase());
    // The queued case only changes the version between write() and BEGIN IMMEDIATE.
    // The other case adds a new column with a value an older client cannot recreate.
    if (timing === 'called after') {
      other.exec("ALTER TABLE study_minutes ADD COLUMN note TEXT; UPDATE study_minutes SET note = 'future'");
    }
    const pending = timing === 'queued before' ? service.log(date, 8) : undefined;
    other.exec('PRAGMA user_version = 2');
    const dataVersion = other.pluck('PRAGMA data_version');
    expect(dataVersion).toBeDefined();
    const before = rawOwnerDatabase(file, ['study_minutes']);
    expect(before.schema.userVersion).toBe(2);
    expect(() => service.day(date)).toThrow(unsupportedVersion);
    expect(before.rows.study_minutes).toEqual([
      timing === 'called after' ? { date, minutes: 25n, note: 'future' } : { date, minutes: 25n },
    ]);

    await expect(pending ?? service.log(date, 8)).rejects.toMatchObject({
      value: { error_type: 'Validation', message: unsupportedVersion },
    });
    expect(host.eventsNamed('example/study-goal:today')).toEqual([{ date, minutes: 10 }, { date, minutes: 25 }]);
    expect(other.pluck('PRAGMA data_version')).toBe(dataVersion);
    await host.unload(studyGoal.meta.id);
    expect(rawOwnerDatabase(file, ['study_minutes'])).toEqual(before);
  } finally {
    peer.dispose();
  }
});

it.each([
  { source: 'a fresh install', version: null, minutes: 0 },
  { source: 'an unversioned database', version: 0, minutes: 12 },
  { source: 'a v1 database', version: 1, minutes: 12 },
])('study-goal reads and persists minutes on $source', async ({ version, minutes }) => {
  if (version !== null) {
    buildOwnerDatabase(file, 'CREATE TABLE study_minutes (date TEXT PRIMARY KEY, minutes INTEGER NOT NULL CHECK (minutes > 0))',
      { study_minutes: [{ date, minutes }] }, version);
  }
  await host.install(studyGoal);
  expect(host.ctx.exampleStudyGoal.day(date)).toEqual({ date, minutes });
  await expect(host.ctx.exampleStudyGoal.log(date, 8)).resolves.toEqual({ date, minutes: minutes + 8 });
  await host.unload(studyGoal.meta.id);

  const saved = rawOwnerDatabase(file, ['study_minutes']);
  expect(saved.schema.userVersion).toBe(1);
  expect(saved.rows.study_minutes).toEqual([{ date, minutes: BigInt(minutes + 8) }]);
});
