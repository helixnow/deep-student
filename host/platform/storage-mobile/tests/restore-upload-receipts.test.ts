import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { uploadReceiptScope } from '../../storage/upload-receipts.ts';
import { mobileRestoreActivationPath, mobileRestoreIntentPath } from '../restore-intent.ts';
import { hash, mobileBackupFixture } from './mobile-backup-fixture.ts';

function syncState(instance?: string) {
  const db = new Database(':memory:');
  try {
    if (instance) {
      db.exec('CREATE TABLE legacy_processed_key (instance_id TEXT, object_key TEXT)');
      db.prepare("INSERT INTO legacy_processed_key VALUES (?, 'fragment')").run(instance);
    } else db.exec('CREATE TABLE instance_binding (instance_id TEXT)');
    return db.serialize();
  } finally { db.close(); }
}

async function stagedRestore() {
  const fixture = await mobileBackupFixture();
  const { root, active, store, dbs, backup } = fixture;
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const full = await backup.exportBackup('before');
  await backup.importArchive(full.zipPath, 'good', undefined, true);
  const pdf = join(active, 'vfs_blobs', 'file.pdf');
  await store.writeAtomic(pdf, 'local edit');
  const local = new Database(Buffer.from(dbs.get('chat_v2')!));
  try {
    local.exec("UPDATE probe SET message = 'local edit'");
    dbs.set('chat_v2', local.serialize());
  } finally { local.close(); }
  const before = hash(dbs.get('chat_v2')!);
  const intent = mobileRestoreIntentPath(root);
  const activation = mobileRestoreActivationPath(root);
  async function unchanged() {
    expect(hash(dbs.get('chat_v2')!)).toBe(before);
    expect(await store.readText(pdf)).toBe('local edit');
    expect(await store.exists(activation)).toBe(false);
    expect(fixture.maintenance).toBe(false);
  }
  return { fixture, intent, activation, pdf, unchanged };
}

it.each(['before restore', 'during maintenance drain'])('blocks a prior writer receipt %s and allows retry after confirmation', async timing => {
  const { fixture, intent, activation, pdf, unchanged } = await stagedRestore();
  const { dbs, backup, store } = fixture;
  const pending = syncState(uploadReceiptScope('prior-device'));
  const safety = vi.spyOn(backup, 'exportBackup');
  if (timing === 'before restore') dbs.set('sync_state', pending);
  else fixture.drainEdit = () => dbs.set('sync_state', pending);

  await expect(backup.restoreArchive('good')).rejects.toThrow('E_SYNC_UPLOAD_UNCONFIRMED');
  if (timing === 'before restore') expect(safety).not.toHaveBeenCalled();
  expect(dbs.get('sync_state')).toEqual(pending);
  expect(await store.exists(intent)).toBe(false);
  await unchanged();

  fixture.drainEdit = () => {};
  dbs.set('sync_state', syncState('remote-instance'));
  await backup.restoreArchive('good');
  expect(await store.readText(pdf)).toBe('original PDF');
  expect(await store.exists(activation)).toBe(true);
});

it('preserves an interrupted restore and its previous snapshot until the prior upload is confirmed', async () => {
  const { fixture, intent, activation, pdf, unchanged } = await stagedRestore();
  const { dbs, backup, store } = fixture;
  const raw = JSON.stringify({ id: 'good', previousBackupId: 'before' });
  await store.writeAtomic(intent, raw, { createParents: true });
  const pending = syncState(uploadReceiptScope('prior-device'));
  dbs.set('sync_state', pending);
  await expect(backup.recoverPendingRestore()).resolves.toMatchObject({
    id: 'good', previousBackupId: 'before', reason: expect.stringContaining('E_SYNC_UPLOAD_UNCONFIRMED'),
  });
  expect(await store.readText(intent)).toBe(raw);
  await unchanged();
  await expect(backup.replacePendingRestore('before', 'before', () => {})).rejects.toThrow('E_SYNC_UPLOAD_UNCONFIRMED');
  expect(await store.readText(intent)).toBe(raw);
  expect(dbs.get('sync_state')).toEqual(pending);
  await unchanged();

  dbs.set('sync_state', syncState());
  await expect(backup.recoverPendingRestore()).resolves.toMatchObject({ id: 'good', reason: null });
  expect(await store.readText(pdf)).toBe('original PDF');
  expect(await store.exists(intent)).toBe(false);
  expect(await store.exists(activation)).toBe(true);
});

it('keeps the original intent when a receipt arrives while validating its replacement', async () => {
  const { fixture, intent, unchanged } = await stagedRestore();
  const { dbs, backup, store } = fixture;
  const raw = JSON.stringify({ id: 'interrupted', previousBackupId: 'before' });
  await store.writeAtomic(intent, raw, { createParents: true });
  const pending = syncState(uploadReceiptScope('prior-device'));
  await expect(backup.replacePendingRestore('good', 'before', () => {
    dbs.set('sync_state', pending);
  })).rejects.toThrow('E_SYNC_UPLOAD_UNCONFIRMED');
  expect(await store.readText(intent)).toBe(raw);
  expect(dbs.get('sync_state')).toEqual(pending);
  await unchanged();
});

it('propagates a sync state read error without treating the database as absent', async () => {
  const { fixture, intent, unchanged } = await stagedRestore();
  const { dbs, backup, store } = fixture;
  dbs.set('sync_state', Buffer.from('unreadable SQLite data'));
  await expect(backup.restoreArchive('good')).rejects.toThrow(/not a database/);
  expect(await store.exists(intent)).toBe(false);
  await unchanged();
});
