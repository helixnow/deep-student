import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { finalizeMobileRestore } from '../../../plugins/backup/mobile.ts';
import { createNodeFiles } from '../../files/index.ts';
import { createOpfsFiles } from '../../files/opfs.ts';
import { createFakeOpfs } from '../../files/tests/__fixtures__/fake-opfs.ts';
import { createStorageService } from '../../storage/service.ts';
import { assertNoUnconfirmedUploadInDatabase, uploadReceiptScope } from '../../storage/upload-receipts.ts';
import { MOBILE_MIGRATION_ORDER } from '../migrations.ts';
import { mobileRestoreActivationPath } from '../restore-intent.ts';

it('blocks normal startup if OPFS cannot distinguish an unreadable activation from a missing one', async () => {
  const baseDir = '/deep-student';
  const root = createFakeOpfs();
  const files = createOpfsFiles({ root, roots: [{ name: 'appData', path: baseDir }] });
  const marker = mobileRestoreActivationPath(baseDir);
  const ctx = {
    files, storage: { locations: { baseDir }, startupMigrationReport: () => ({ success: true }) },
  } as unknown as Context;
  await expect(finalizeMobileRestore(ctx)).resolves.toBeUndefined();
  await files.writeAtomic(marker, '{"id":"pending"}', { createParents: true });
  const lookup = vi.spyOn(root, 'getDirectoryHandle').mockRejectedValue(new DOMException('unreadable', 'UnknownError'));
  try {
    await expect(finalizeMobileRestore(ctx)).rejects.toMatchObject({ osCode: 'UnknownError' });
  } finally { lookup.mockRestore(); }
  expect(await files.readText(marker)).toBe('{"id":"pending"}');
});

it('retains the activation marker through migration failure and retries with the same device identity after an interrupted write', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'dstu-mobile-activation-'));
  const files = createNodeFiles({ roots: [{ name: 'appData', path: root }], backupRoot: join(root, 'backups') });
  const marker = mobileRestoreActivationPath(root);
  await files.writeAtomic(marker, JSON.stringify({ id: 'restore-1' }), { createParents: true });
  let migrated = false;
  let deviceId = 'device-old';
  const persisted = vi.fn(async (newId: string) => { deviceId = newId; });
  persisted.mockImplementationOnce(async newId => {
    deviceId = newId;
    throw new Error('process interrupted after writing the file');
  });
  const generate = vi.fn(() => 'device-new');
  const reset = vi.fn((tx: { pluck(sql: string): string }) => tx.pluck('SELECT name FROM probe'));
  const rotate = vi.fn();
  const rows = new Map([
    ['data_governance.pending_full_snapshot_push', 'true'], ['data_governance.last_sync_at', 'stale'],
    ['skill.ui.enable_overrides', 'old'], ['skill.ui.trust_overrides', 'old'],
    ['sync.include_plugins', 'true'], ['sync.include_skills', 'true'], ['sync.merge_strategy', 'use_cloud'],
    ['skill.ui.favorites', 'keep'], ['skill.ui.bundles', 'keep'],
    ['webview.localstorage.backup', JSON.stringify({ 'deep-student.skill-trust-overrides': 'old', essay_draft_imported: 'draft' })],
  ]);
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  onTestFinished(() => storage.dispose());
  for (const name of MOBILE_MIGRATION_ORDER) {
    const db = storage.database(name);
    db.exec('CREATE TABLE probe (name TEXT)');
    db.run('INSERT INTO probe VALUES (?)', [name]);
  }
  const db = storage.database('mistakes');
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  for (const [key, value] of rows) db.run("INSERT INTO settings VALUES (?, ?, 'original')", [key, value]);
  const state = storage.database('sync_state');
  state.exec('CREATE TABLE legacy_processed_key (instance_id TEXT, object_key TEXT)');
  const ctx = {
    files,
    paths: { deviceId: async () => deviceId, generateDeviceIdAfterRestore: generate, persistDeviceIdAfterRestore: persisted },
    storage: {
      locations: { baseDir: root }, startupMigrationReport: () => ({ success: migrated }),
      database: storage.database.bind(storage),
    },
    get: (name: string) => name === 'sync' ? {
      assertNoUnconfirmedUpload: async () => assertNoUnconfirmedUploadInDatabase(state),
      resetSyncBaselineAfterRestore: reset,
    } : { state: { recordDeviceRotation: rotate } },
  } as unknown as Context;
  await finalizeMobileRestore(ctx);
  expect(await files.exists(marker)).toBe(true);
  expect(reset).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
  migrated = true;
  // A receipt can appear after installation, including on a restart with both IDs already persisted.
  async function blockActivation(previousAttempts: number) {
    const before = await files.readText(marker);
    const writer = uploadReceiptScope('prior-device');
    state.run("INSERT INTO legacy_processed_key VALUES (?, 'pending')", [writer]);
    await expect(finalizeMobileRestore(ctx)).rejects.toThrow('E_SYNC_UPLOAD_UNCONFIRMED');
    expect(await files.readText(marker)).toBe(before);
    expect(state.pluck('SELECT instance_id FROM legacy_processed_key')).toBe(writer);
    expect(generate).toHaveBeenCalledTimes(previousAttempts);
    expect(reset).toHaveBeenCalledTimes(previousAttempts * MOBILE_MIGRATION_ORDER.length);
    expect(rotate).toHaveBeenCalledTimes(previousAttempts);
    expect(persisted).toHaveBeenCalledTimes(previousAttempts);
    state.run('DELETE FROM legacy_processed_key WHERE instance_id = ?', [writer]);
  }
  await blockActivation(0);
  await expect(finalizeMobileRestore(ctx)).rejects.toThrow('process interrupted');
  expect(JSON.parse(await files.readText(marker))).toEqual({ id: 'restore-1', oldDeviceId: 'device-old', newDeviceId: 'device-new' });
  await blockActivation(1);
  await finalizeMobileRestore(ctx);
  await finalizeMobileRestore(ctx);
  expect(await files.exists(marker)).toBe(false);
  expect(generate).toHaveBeenCalledOnce();
  expect(persisted.mock.calls).toEqual([['device-new'], ['device-new']]);
  expect(reset.mock.results.map(result => result.value)).toEqual([...MOBILE_MIGRATION_ORDER, ...MOBILE_MIGRATION_ORDER]);
  expect(db.pluck("SELECT updated_at FROM settings WHERE key = 'webview.localstorage.backup'")).toBe('original');
  expect(Object.fromEntries(db.all<{ key: string; value: string }>('SELECT key, value FROM settings').map(row => [row.key, row.value]))).toEqual({
    'skill.ui.favorites': 'keep', 'skill.ui.bundles': 'keep',
    'sync.include_plugins': 'false', 'sync.include_skills': 'false', 'sync.merge_strategy': 'keep_latest',
    'plugin.ilinkbot.enabled': 'false',
    'webview.localstorage.backup': JSON.stringify({ essay_draft_imported: 'draft' }),
  });
  const rotation = ['device-old', 'device-new', 'backup_restore_activation'];
  expect(rotate.mock.calls).toEqual([rotation, rotation]);
});
