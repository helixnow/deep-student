import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import JSZip from 'jszip';
import { exportBackupToZip, importBackupFromZip } from '../../../plugins/backup/src/zip.ts';
import { portableManifestObject } from '../../../plugins/backup/src/zip-policy.ts';
import { createStorageService } from '../../storage/service.ts';
import { createBackupCrypto } from '../../secrets/backup-crypto.ts';
import { createMobileSecrets } from '../../secrets/mobile.ts';
import { expect, it, vi } from 'vitest';
import type { MobileBackupContext } from '../backup.ts';
import { hash, mobileBackupFixture } from './mobile-backup-fixture.ts';

it('refuses missing and same-size corrupt VFS attachments at capture, verification and import', async () => {
  const { root, active, store, backup } = await mobileBackupFixture();
  const full = await backup.exportBackup('before');
  expect((await backup.verifyBackup('before')).base.is_valid).toBe(true);
  const attachment = join(active, 'vfs_blobs', 'file.pdf');
  await store.rename(attachment, `${attachment}.tmp`);
  await store.mkdir(attachment);
  await expect(backup.exportBackup('bad-source')).rejects.toThrow(/缺少 VFS 附件/);
  expect(await backup.existingZip('bad-source')).toBeNull();
  await store.rename(attachment, join(active, 'collision-directory'));
  await store.rename(`${attachment}.tmp`, attachment);
  await store.writeAtomic(attachment, 'corrupt body'); // Same length; manifest alone cannot diagnose this.
  await expect(backup.exportBackup('bad-source')).rejects.toThrow(/VFS 附件内容损坏/);
  await store.writeAtomic(attachment, 'original PDF');

  // Legacy archives can faithfully hash every included file while omitting a blob referenced by SQLite.
  const tampered = await JSZip.loadAsync(await store.readBytes(full.zipPath));
  const tamperedManifest = JSON.parse(await tampered.file('manifest.json')!.async('string'));
  const archiveAsset = 'assets/vfs_blobs/file.pdf';
  tamperedManifest.backup_id = 'old-corrupt';
  tamperedManifest.assets.files[0].checksum = hash('corrupt body');
  tampered.file(archiveAsset, 'corrupt body');
  tampered.file('manifest.json', JSON.stringify(tamperedManifest));
  const tamperedPath = join(root, 'backups', 'old-corrupt.zip');
  await store.writeAtomic(tamperedPath, await tampered.generateAsync({ type: 'uint8array' }));
  expect((await backup.verifyBackup('old-corrupt')).base).toMatchObject({ is_valid: false, errors: [expect.stringMatching(/VFS 附件内容损坏/)] });
  await expect(backup.exportPortable(tamperedPath, join(root, 'blocked.zip'), 'password-for-test')).rejects.toThrow(/VFS 附件内容损坏/);
  await expect(backup.importArchive(tamperedPath, 'blocked', undefined, true)).rejects.toThrow(/VFS 附件内容损坏/);
  expect(await store.exists(join(root, 'backups', 'imports', 'blocked', 'manifest.json'))).toBe(false);
  tampered.remove(archiveAsset);
  tamperedManifest.assets.files = [];
  tamperedManifest.backup_id = 'old-missing';
  // A ZIP that lists only a temporary file still cannot satisfy the canonical SQLite path.
  tamperedManifest.assets.files.push({ relative_path: `${archiveAsset}.tmp`, original_path: 'vfs_blobs/file.pdf.tmp',
    asset_type: 'vfs_blobs', size: 12, is_directory: false, checksum: hash('original PDF') });
  for (const domain of Object.values(tamperedManifest.coverage.domains) as Array<{ paths?: string[] }>) {
    if (domain.paths) domain.paths = domain.paths.map(path => path === archiveAsset ? `${archiveAsset}.tmp` : path);
  }
  tampered.file(`${archiveAsset}.tmp`, 'original PDF');
  tampered.file('manifest.json', JSON.stringify(tamperedManifest));
  const missingPath = join(root, 'backups', 'old-missing.zip');
  await store.writeAtomic(missingPath, await tampered.generateAsync({ type: 'uint8array' }));
  expect((await backup.verifyBackup('old-missing')).base).toMatchObject({ is_valid: false, errors: [expect.stringMatching(/缺少 VFS 附件/)] });
  await expect(backup.importArchive(missingPath, 'blocked-missing', undefined, true)).rejects.toThrow(/缺少 VFS 附件/);
});

it('distinguishes missing or truncated local ZIP entries and staged attachments from portable copies', async () => {
  const { root, store, backup } = await mobileBackupFixture();
  const full = await backup.exportBackup('verified');
  const stage = await backup.importArchive(full.zipPath, 'restorable', undefined, true);
  expect(await backup.describeBackup(full.zipPath)).toMatchObject({ backup_type: 'full', restorable: true });
  expect(await backup.listImports(new Set())).toMatchObject([{ path: 'restorable', restorable: true }]);
  const asset = join(stage.stageDir, 'live', 'vfs_blobs', 'file.pdf');
  await store.rename(asset, join(root, 'held.pdf'));
  const damaged = { backup_type: 'full', restorable: false, recovery_kind: 'damaged' };
  expect(await backup.listImports(new Set())).toMatchObject([{ path: 'restorable', ...damaged }]);
  await store.writeAtomic(asset, 'tiny');
  expect(await backup.listImports(new Set())).toMatchObject([{ path: 'restorable', ...damaged }]);
  const zip = await JSZip.loadAsync(await store.readBytes(full.zipPath));
  const path = 'assets/vfs_blobs/file.pdf';
  expect(zip.file(path)).toBeTruthy();
  zip.remove(path);
  const altered = join(root, 'altered.zip');
  await store.writeAtomic(altered, await zip.generateAsync({ type: 'uint8array' }));
  expect(await backup.describeBackup(altered)).toMatchObject(damaged);
  zip.file(path, 'tiny');
  await store.writeAtomic(altered, await zip.generateAsync({ type: 'uint8array' }));
  expect(await backup.describeBackup(altered)).toMatchObject(damaged);
});

type BackupFixture = Awaited<ReturnType<typeof mobileBackupFixture>>;

async function withDesktopBackup({ root, store }: BackupFixture, run: (ctx: MobileBackupContext['ctx']) => Promise<void>) {
  const desktopStorage = createStorageService({ baseDir: root, dataLocalDir: root });
  const desktopContext = {
    app: { dataDir: root },
    get: () => store,
    logger: () => ({ info() {}, warn() {} }),
    storage: desktopStorage,
    secrets: { backup: createBackupCrypto() },
  } as unknown as MobileBackupContext['ctx'];
  try { await run(desktopContext); }
  finally { desktopStorage.dispose(); }
}

async function exportDesktopArchive(fixture: BackupFixture, localZip: string, outputPath: string, password: string) {
  const { root, store } = fixture;
  const desktopFiles = await JSZip.loadAsync(await store.readBytes(localZip));
  const desktopSource = join(root, 'desktop-source');
  await Promise.all(Object.values(desktopFiles.files).filter(file => !file.dir).map(async file => {
    const output = join(desktopSource, file.name);
    await mkdir(join(output, '..'), { recursive: true });
    await writeFile(output, await file.async('nodebuffer'));
  }));
  await withDesktopBackup(fixture, async desktopContext => {
    await exportBackupToZip(desktopContext, desktopSource, { compressionLevel: 6, includeChecksums: true,
      outputPath, encryptionPassword: password, sealFullArchive: true }, () => undefined, () => false);
  });
}

it('reports a failed mobile publication while preserving the damaged record and the source ZIP for another import', async () => {
  const fixture = await mobileBackupFixture();
  const { root, store, backup } = fixture;
  const full = await backup.exportBackup('valid');
  const source = join(root, 'exported.zip');
  // Both attempts must decrypt the very same source. Mobile export has its own round trip below.
  await exportDesktopArchive(fixture, full.zipPath, source, 'test-passphrase');
  const before = hash(await store.readBytes(source));
  const write = store.writeAtomic.bind(store);
  const fault = vi.spyOn(store, 'writeAtomic').mockImplementation(async (path, body, options) => {
    await write(path, body, options);
    if (path.endsWith('/imports/bad-copy/manifest.json')) {
      await write(join(backup.backupRoot, 'imports', 'bad-copy', 'live', 'vfs_blobs', 'file.pdf'), 'bad');
    }
  });
  try { await expect(backup.importArchive(source, 'bad-copy', 'test-passphrase')).rejects.toThrow(/文件缺失或大小不符/); }
  finally { fault.mockRestore(); }
  expect(await backup.listImports(new Set())).toMatchObject([{ path: 'bad-copy', backup_type: 'full', recovery_kind: 'damaged', restorable: false }]);
  expect(await backup.importArchive(source, 'retry', 'test-passphrase')).toMatchObject({ backupId: 'retry', restorable: true });
  expect(await store.exists(source)).toBe(true);
  expect(hash(await store.readBytes(source))).toBe(before);
});

it('rejects missing chat images and orphaned incremental markers before mobile activation', async () => {
  const { root, dbs, active, store, backup } = await mobileBackupFixture();
  const chat = new Database(Buffer.from(dbs.get('chat_v2')!));
  try {
    chat.exec('CREATE TABLE chat_v2_messages(attachments_json TEXT)');
    chat.prepare('INSERT INTO chat_v2_messages VALUES (?)').run(JSON.stringify([
      { previewUrl: '/old/slots/slotB/images/旧资料/图 1.png' },
      { previewUrl: 'https://example.org/images/external.png' },
    ]));
    dbs.set('chat_v2', chat.serialize());
  } finally { chat.close(); }
  await expect(backup.exportBackup('absent')).rejects.toThrow('缺少聊天或学习附件: images/旧资料/图 1.png');
  await store.writeAtomic(join(active, 'images/旧资料/图 1.png'), '原始图片', { createParents: true });
  const full = await backup.exportBackup('healthy');
  const zip = await JSZip.loadAsync(await store.readBytes(full.zipPath));
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  const altered = join(root, 'backups', 'orphan.zip');
  zip.file('manifest.json', JSON.stringify({ ...manifest, incremental_base: 'absent', is_incremental: undefined }));
  await store.writeAtomic(altered, await zip.generateAsync({ type: 'uint8array' }));
  expect(await backup.describeBackup(altered)).toMatchObject({
    backup_type: 'incremental', recovery_kind: 'partial_archive', restorable: false,
  });
  await expect(backup.importArchive(altered, 'orphan-import')).rejects.toThrow(/Incremental backup/);
  const imported = await backup.importArchive(full.zipPath, 'staged', undefined, true);
  const stagedPath = join(imported.stageDir, 'manifest.json');
  const staged = JSON.parse(await store.readText(stagedPath));
  await store.writeAtomic(stagedPath, JSON.stringify({ ...staged, is_incremental: false, incremental_base: 'absent' }));
  expect(await backup.listImports(new Set())).toMatchObject([{ backup_type: 'incremental', restorable: false }]);
  await expect(backup.restoreArchive('staged')).rejects.toThrow(/Incremental backup/);
  expect(await store.readText(join(active, 'images/旧资料/图 1.png'))).toBe('原始图片');
});

it('filters status-only chat trash before VFS and asset output, including on legacy tables without cascades', async () => {
  const { root, dbs, active, store, backup } = await mobileBackupFixture();
  const update = (name: string, sql: string) => {
    const db = new Database(Buffer.from(dbs.get(name)!));
    try { db.exec(sql); dbs.set(name, db.serialize()); } finally { db.close(); }
  };
  update('chat_v2', `
    CREATE TABLE chat_v2_sessions(id TEXT PRIMARY KEY, persist_status TEXT);
    CREATE TABLE chat_v2_messages(id TEXT PRIMARY KEY, session_id TEXT, meta_json TEXT, attachments_json TEXT);
    CREATE TABLE chat_v2_blocks(id TEXT PRIMARY KEY, message_id TEXT, content TEXT);
    CREATE TABLE chat_v2_session_state(session_id TEXT PRIMARY KEY, input_value TEXT);
    INSERT INTO chat_v2_sessions VALUES ('removed','deleted'),('kept','active');
    INSERT INTO chat_v2_messages VALUES
      ('lost','removed',NULL,'[{"name":"PrivateMobileAttachment"}]'),
      ('saved','kept','{"contextSnapshot":{"userRefs":[{"resourceId":"linked"}]}}',
        '[{"previewUrl":"notes_assets/_global/old/shared.png"}]');
    INSERT INTO chat_v2_blocks VALUES ('b1','lost','PrivateLegacyMessage'),('b2','saved','VisibleMobileMessage');
    INSERT INTO chat_v2_session_state VALUES ('removed','PrivateMobileDraft');
    CREATE TABLE chat_v2_attachments(message_id TEXT,storage_path TEXT);
    INSERT INTO chat_v2_attachments VALUES ('lost','images/shared.png');
  `);
  update('mistakes', `
    CREATE TABLE chat_messages(id INTEGER PRIMARY KEY,migrated_session_id TEXT,migrated_to_v2 INTEGER,content TEXT,image_paths TEXT);
    INSERT INTO chat_messages VALUES
      (1,'removed',1,'PrivateMigratedMessage','["images/removed.png"]'),
      (2,'kept',1,'LiveMigratedMessage','["images/shared.png"]'),
      (3,'removed',0,'UnmigratedMessage','[]');
  `);
  for (const name of ['shared.png', 'removed.png']) {
    await store.writeAtomic(join(active, 'images', name), name, { createParents: true });
  }
  update('vfs', `
    ALTER TABLE files ADD COLUMN id TEXT;
    ALTER TABLE files ADD COLUMN resource_id TEXT;
    ALTER TABLE files ADD COLUMN deleted_at TEXT;
    UPDATE files SET id='attachment', resource_id='linked', deleted_at='yesterday';
    CREATE TABLE notes(id TEXT PRIMARY KEY, deleted_at TEXT);
    INSERT INTO notes VALUES ('old','yesterday');
  `);
  for (const name of ['shared.png', 'private.png']) {
    await store.writeAtomic(join(active, 'notes_assets', '_global', 'old', name), name, { createParents: true });
  }
  const full = await backup.exportBackup('before');
  const source = await JSZip.loadAsync(await store.readBytes(full.zipPath));
  const reordered = new JSZip();
  const order = (name: string) => name.startsWith('assets/') ? 0 : name === 'vfs.db' ? 1 : 2;
  for (const [name, entry] of Object.entries(source.files).sort(([a], [b]) => order(a) - order(b))) {
    if (!entry.dir) reordered.file(name, await entry.async('uint8array'));
  }
  const input = join(root, 'old-layout.zip');
  await store.writeAtomic(input, await reordered.generateAsync({ type: 'uint8array' }));
  const output = join(root, 'portable.zip');
  await backup.exportPortable(input, output);
  const zip = await JSZip.loadAsync(await store.readBytes(output));
  const chat = await zip.file('chat_v2.db')!.async('nodebuffer');
  for (const marker of ['PrivateLegacyMessage', 'PrivateMobileDraft', 'PrivateMobileAttachment']) {
    expect(chat.includes(marker), marker).toBe(false);
  }
  expect(chat.includes('VisibleMobileMessage')).toBe(true);
  const legacy = await zip.file('mistakes.db')!.async('nodebuffer');
  expect(legacy.includes('PrivateMigratedMessage')).toBe(false);
  expect(legacy.includes('LiveMigratedMessage')).toBe(true);
  expect(legacy.includes('UnmigratedMessage')).toBe(true);
  expect(zip.file('assets/images/removed.png')).toBeNull();
  expect(await zip.file('assets/images/shared.png')!.async('string')).toBe('shared.png');
  expect(await zip.file('assets/vfs_blobs/file.pdf')!.async('string')).toBe('original PDF');
  expect(zip.file('assets/notes_assets/_global/old/private.png')).toBeNull();
  expect(await zip.file('assets/notes_assets/_global/old/shared.png')!.async('string')).toBe('shared.png');
  expect((await source.file('chat_v2.db')!.async('nodebuffer')).includes('PrivateLegacyMessage')).toBe(true);
  expect((await backup.importArchive(output, 'portable')).restorable).toBe(false);
});

it('exports encrypted full ZIPs for desktop while keeping the password-free archive partial', async () => {
  const fixture = await mobileBackupFixture();
  const { root, store, key, backup } = fixture;
  const full = await backup.exportBackup('before');
  const portable = join(root, 'portable.zip');
  await backup.exportPortable(full.zipPath, portable);
  expect(await backup.describeBackup(portable)).toMatchObject({ recovery_kind: 'partial_archive', restorable: false });
  expect(await backup.importArchive(portable, 'plain')).toMatchObject({ restorable: false, blobCount: 1 });
  await expect(backup.restoreArchive('plain')).rejects.toThrow(/部分归档/);
  const protectedZip = join(root, 'encrypted.zip');
  await backup.exportPortable(full.zipPath, protectedZip, 'password-for-test');
  expect((await backup.describeBackup(protectedZip)).recovery_kind).not.toBe('damaged');
  const portableFiles = await JSZip.loadAsync(await store.readBytes(protectedZip));
  // The password must cover study content, filenames and attachment metadata as well as API keys.
  expect(Object.keys(portableFiles.files).sort()).toEqual(['manifest.json', 'portable_secrets.dsbk']);
  expect(await portableFiles.file('manifest.json')!.async('string')).not.toContain('file.pdf');
  const output = join(root, 'desktop-import');
  await withDesktopBackup(fixture, async desktopContext => {
    await importBackupFromZip(desktopContext, protectedZip, output, {
      password: 'password-for-test', skipExisting: false, onProgress: () => undefined, isCancelled: () => false,
    });
  });
  expect(await readFile(join(output, 'crypto', '.master_key'), 'utf8')).toBe(key);
  expect(await readFile(join(output, 'assets', 'vfs_blobs', 'file.pdf'), 'utf8')).toBe('original PDF');
  const encrypted = await store.readBytes(protectedZip);
  expect(new TextDecoder().decode(encrypted)).not.toContain(key);
  await expect(backup.importArchive(protectedZip, 'missing')).rejects.toThrow(/SEALED_PASSWORD_REQUIRED/);
  await expect(backup.importArchive(protectedZip, 'wrong', 'wrong-password')).rejects.toThrow(/SEALED_DECRYPT_FAILED/);
});

it.each(['desktop', 'mobile'])('restores an encrypted full ZIP exported by %s on mobile', async origin => {
  const fixture = await mobileBackupFixture();
  const { root, store, key, backup } = fixture;
  const full = await backup.exportBackup('before');
  const source = join(root, 'encrypted.zip');
  if (origin === 'desktop') await exportDesktopArchive(fixture, full.zipPath, source, 'password-for-test');
  else await backup.exportPortable(full.zipPath, source, 'password-for-test');
  const staging = await backup.importArchive(source, 'good', 'password-for-test');
  expect(staging).toMatchObject({ restorable: true, blobCount: 1, databaseCount: 4 });
  expect(staging.legacyPartialEncryption).toBeUndefined();
  await backup.restoreArchive(staging.backupId);
  expect(await store.readText(join(root, '.master_key'))).toBe(key);
});

it('continues to accept the historical split archive with a desktop v1 sealed key payload', async () => {
  // Current writers seal the full archive. Reconstruct the old outer/inner separation explicitly.
  const { root, store, backup, key } = await mobileBackupFixture();
  const local = await backup.exportBackup('legacy');
  const original = await JSZip.loadAsync(await store.readBytes(local.zipPath));
  const text = await original.file('manifest.json')!.async('string');
  const portable = portableManifestObject(JSON.parse(text));
  const inner = new JSZip();
  inner.file('manifest.json', text);
  inner.file('crypto/.master_key', key);
  const sealed = await createBackupCrypto().encryptBackup(await inner.generateAsync({ type: 'uint8array' }), 'password-for-test');
  portable.key_policy = 'included_encrypted';
  portable.files.push({ path: 'portable_secrets.dsbk', size: sealed.byteLength, sha256: hash(sealed) });
  original.remove('crypto');
  original.file('manifest.json', JSON.stringify(portable));
  original.file('portable_secrets.dsbk', sealed);
  const split = join(root, 'split.zip');
  await store.writeAtomic(split, await original.generateAsync({ type: 'uint8array' }));
  const stage = await backup.importArchive(split, 'old-split', 'password-for-test');
  expect(stage).toMatchObject({ restorable: true, blobCount: 1, databaseCount: 4, legacyPartialEncryption: true });
  expect(await store.readText(join(stage.stageDir, 'root', '.master_key'))).toBe(key);
});

it('captures the last acknowledged edit and recovers a torn cutover without overwriting another file from a damaged stage', async () => {
  const fixture = await mobileBackupFixture();
  const { root, active, store, dbs, key, backup } = fixture;
  const full = await backup.exportBackup('before');
  const original = await (await JSZip.loadAsync(await store.readBytes(full.zipPath))).file('chat_v2.db')!.async('uint8array');
  const staging = await backup.importArchive(full.zipPath, 'good', undefined, true);
  dbs.set('chat_v2', dbs.get('mistakes')!.slice());
  dbs.get('chat_v2')![200] = dbs.get('chat_v2')![200]! ^ 1;
  await store.writeAtomic(join(root, '.master_key'), 'new fake key');
  await store.writeAtomic(join(active, 'vfs_blobs', 'new.pdf'), 'new PDF');
  const snapshot = vi.spyOn(backup, 'exportBackup').mockImplementationOnce(async () => {
    expect(fixture.maintenance).toBe(true);
    throw new Error('storage full');
  });
  await expect(backup.restoreArchive(staging.backupId)).rejects.toThrow(/storage full/);
  expect(fixture.maintenance).toBe(false);
  expect(await store.readText(join(active, 'vfs_blobs', 'new.pdf'))).toBe('new PDF');
  expect(dbs.get('chat_v2')).not.toEqual(original);
  snapshot.mockRestore();
  fixture.drainEdit = () => {
    const db = new Database(Buffer.from(original));
    try {
      db.exec("UPDATE probe SET message = 'last acknowledged edit'");
      db.exec('CREATE TABLE refinery_schema_history(version INTEGER); INSERT INTO refinery_schema_history VALUES (17)');
      dbs.set('chat_v2', db.serialize());
    } finally { db.close(); }
  };
  const restored = await backup.restoreArchive(staging.backupId);
  expect(fixture.maintenance).toBe(true);
  const safetyZip = await JSZip.loadAsync(await store.readBytes(restored.preRestoreZip!));
  const safetyDb = new Database(await safetyZip.file('chat_v2.db')!.async('nodebuffer'));
  try { expect(safetyDb.prepare('SELECT message FROM probe').pluck().get()).toBe('last acknowledged edit'); }
  finally { safetyDb.close(); }
  const safetyManifest = JSON.parse(await safetyZip.file('manifest.json')!.async('string'));
  expect(safetyManifest.schema_versions.chat_v2).toBe(17);
  expect(dbs.get('chat_v2')).toEqual(original);
  expect(await store.readText(join(root, '.master_key'))).toBe(key);
  expect(await store.readText(join(active, 'vfs_blobs', 'file.pdf'))).toBe('original PDF');

  // Simulate a process exit after the recovery intent and only some writes were published.
  await store.writeAtomic(join(root, 'recovery', 'pending-mobile-restore.json'), '{"id":"good"}', { createParents: true });
  await store.writeAtomic(join(active, 'vfs_blobs', 'file.pdf'), 'partially written');
  dbs.get('chat_v2')![200] = dbs.get('chat_v2')![200]! ^ 1;
  await expect(backup.recoverPendingRestore()).resolves.toMatchObject({ id: 'good', reason: null });
  expect(dbs.get('chat_v2')).toEqual(original);
  expect(await store.readText(join(active, 'vfs_blobs', 'file.pdf'))).toBe('original PDF');
  expect(await store.exists(join(root, 'recovery', 'pending-mobile-restore.json'))).toBe(false);

  // Corrupt a late database without changing its size or SQLite header. An earlier, otherwise
  // restorable database must not be overwritten before the damage is detected.
  const stageChat = join(staging.stageDir, 'chat_v2.db');
  const damaged = await store.readBytes(stageChat);
  damaged[200] = damaged[200]! ^ 1;
  await store.writeAtomic(stageChat, damaged);
  const beforeActivation = dbs.get('vfs')!.slice();
  beforeActivation[200] = beforeActivation[200]! ^ 1;
  dbs.set('vfs', beforeActivation);
  const intent = join(root, 'recovery', 'pending-mobile-restore.json');
  const preventOverwrite = vi.spyOn(backup, 'exportBackup').mockRejectedValue(new Error('reached overwrite barrier'));
  await expect(backup.restoreArchive('good')).rejects.toThrow(/SHA-256.*chat_v2/);
  expect(preventOverwrite).not.toHaveBeenCalled();
  preventOverwrite.mockRestore();
  expect(await store.exists(intent)).toBe(false);
  await store.writeAtomic(intent, JSON.stringify({ id: 'good', previousBackupId: 'before' }));
  for (let startup = 0; startup < 2; startup++) {
    await expect(backup.recoverPendingRestore()).resolves.toMatchObject({ id: 'good', reason: expect.stringMatching(/SHA-256.*chat_v2/), previousBackupId: 'before' });
    expect(dbs.get('vfs')).toEqual(beforeActivation);
    expect(await store.exists(intent)).toBe(true);
  }
  await backup.replacePendingRestore('before', 'before', () => undefined);
  expect(dbs.get('vfs')).not.toEqual(beforeActivation);
  expect(dbs.get('chat_v2')).toEqual(original);
  expect(await store.exists(intent)).toBe(false);
  expect(await store.exists(full.zipPath)).toBe(true);
});

it('rejects a newer physical schema even if the ZIP manifest understates it and every hash matches', async () => {
  const release = vi.fn();
  const { backup, store, root } = await mobileBackupFixture(release);
  const { zipPath } = await backup.exportBackup('current');
  const zip = await JSZip.loadAsync(await store.readBytes(zipPath));
  const db = new Database(await zip.file('chat_v2.db')!.async('nodebuffer'));
  let bytes: Uint8Array;
  try {
    db.exec('CREATE TABLE refinery_schema_history(version INTEGER); INSERT INTO refinery_schema_history VALUES (20991231)');
    bytes = db.serialize();
  } finally { db.close(); }
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  manifest.backup_id = 'future';
  const file = manifest.files.find((item: { path: string }) => item.path === 'chat_v2.db');
  file.size = bytes.byteLength;
  file.sha256 = hash(bytes);
  manifest.coverage.domains['database:chat_v2'].total_size = bytes.byteLength;
  zip.file('chat_v2.db', bytes);
  zip.file('manifest.json', JSON.stringify(manifest));
  const future = join(root, 'backups', 'future.zip');
  await store.writeAtomic(future, await zip.generateAsync({ type: 'uint8array' }));
  release.mockClear();
  expect((await backup.verifyBackup('future')).base).toMatchObject({
    is_valid: false, errors: [expect.stringMatching(/chat_v2.*20991231/)],
  });
  await expect(backup.importArchive(future, 'future', undefined, true)).rejects.toThrow(/chat_v2.*20991231/);
  expect(await store.exists(join(root, 'backups', 'imports', 'future', 'manifest.json'))).toBe(false);
  expect(release).not.toHaveBeenCalled();
});

it('preserves a desktop workspace database in its own archive domain and rejects an outstanding WAL', async () => {
  const { backup, active, dbs, store } = await mobileBackupFixture();
  const workspace = join(active, 'workspaces', 'ws_物理 01.db');
  await store.writeAtomic(workspace, dbs.get('chat_v2')!, { createParents: true });
  await store.writeAtomic(join(active, 'workspaces', '讲义.md'), '双缝干涉');
  await store.writeAtomic(join(active, 'workspaces', 'agents', '课程.md'), 'untrusted content', { createParents: true });
  const { zipPath } = await backup.exportBackup('workspace');
  const zip = await JSZip.loadAsync(await store.readBytes(zipPath));
  expect(zip.file('workspaces/ws_物理 01.db')).not.toBeNull();
  expect(zip.file('assets/workspaces/ws_物理 01.db')).toBeNull();
  expect(await zip.file('assets/workspaces/讲义.md')!.async('string')).toBe('双缝干涉');
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  expect(manifest.coverage.domains['workspaces-root']).toMatchObject({ status: 'complete', paths: ['workspaces/ws_物理 01.db'] });
  expect(manifest.coverage.domains.agents).toMatchObject({ status: 'complete', paths: ['assets/workspaces/agents/课程.md'] });
  const renamed = manifest.assets.files.find((file: { original_path: string }) => file.original_path === 'workspaces/讲义.md');
  renamed.original_path = 'workspaces/光学讲义.md';
  zip.file('manifest.json', JSON.stringify(manifest));
  const renamedZip = join(active, 'renamed.zip');
  await store.writeAtomic(renamedZip, await zip.generateAsync({ type: 'uint8array' }));
  const imported = await backup.importArchive(renamedZip, 'workspace', undefined, true);
  expect(await store.readText(join(imported.stageDir, 'live', 'workspaces', '光学讲义.md'))).toBe('双缝干涉');
  expect(await store.exists(join(imported.stageDir, 'live', 'workspaces', 'agents', '课程.md'))).toBe(false);
  expect(imported.restorable).toBe(true);
  expect(await store.readBytes(join(imported.stageDir, 'live', 'workspaces', 'ws_物理 01.db'))).toEqual(dbs.get('chat_v2'));
  await store.writeAtomic(`${workspace}-wal`, 'pending');
  await expect(backup.exportBackup('unfinished')).rejects.toThrow(/工作区数据库仍有未合并/);
  expect(await backup.existingZip('unfinished')).toBeNull();
});

it('redacts private settings and historical values from plaintext exports without modifying the local SQLite backup', async () => {
  const { backup, dbs, store, root } = await mobileBackupFixture();
  const db = new Database(Buffer.from(dbs.get('mistakes')!));
  try {
    db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO settings VALUES ('vendor_configs','PRIVATE_VENDOR_MARKER'),('llm_providers','PRIVATE_LLM_MARKER'),('theme','dark'),
        ('model_profiles','[{"id":"m","model":"math","extraBody":{"metadata":"PRIVATE_REQUEST_MARKER"}}]'),
        ('webview.localstorage.backup','{"essay_draft_offline":"草稿","cookie":"PRIVATE_COOKIE_MARKER","dstu-auto-sync":"PRIVATE_UPLOAD_MARKER"}');
      CREATE TABLE __change_log (table_name TEXT, record_id TEXT, field_deltas_json TEXT);
      INSERT INTO __change_log VALUES ('settings','old-key','HISTORICAL_KEY_MARKER'),('anki_cards','card-1','retained');`);
    dbs.set('mistakes', db.serialize());
  } finally { db.close(); }
  const local = await backup.exportBackup('sensitive');
  const output = join(root, 'plaintext.zip');
  await backup.exportPortable(local.zipPath, output);
  const zip = await JSZip.loadAsync(await store.readBytes(output));
  const sqlite = await zip.file('mistakes.db')!.async('nodebuffer');
  const localZip = await JSZip.loadAsync(await store.readBytes(local.zipPath));
  const original = await localZip.file('mistakes.db')!.async('nodebuffer');
  for (const marker of ['PRIVATE_VENDOR_MARKER', 'PRIVATE_LLM_MARKER', 'HISTORICAL_KEY_MARKER', 'PRIVATE_UPLOAD_MARKER',
    'PRIVATE_REQUEST_MARKER', 'PRIVATE_COOKIE_MARKER']) {
    expect(original.includes(marker)).toBe(true);
    expect(sqlite.includes(marker)).toBe(false);
  }
  const clean = new Database(sqlite);
  try {
    expect(clean.prepare('SELECT key,value FROM settings ORDER BY key').all()).toEqual([
      { key: 'model_profiles', value: JSON.stringify([{ id: 'm', model: 'math' }]) },
      { key: 'theme', value: 'dark' },
      { key: 'webview.localstorage.backup', value: JSON.stringify({ essay_draft_offline: '草稿' }) },
    ]);
    expect(clean.prepare('SELECT table_name FROM __change_log').pluck().all()).toEqual(['anki_cards']);
  } finally { clean.close(); }
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  expect(manifest.coverage.domains['database:mistakes'].total_size).toBe(sqlite.length);
  await expect(backup.importArchive(output, 'sensitive')).rejects.toThrow(/已有本地备份/);
  expect(await backup.importArchive(output, 'redacted')).toMatchObject({ restorable: false });
  expect(await backup.listImports(new Set(['sensitive']))).toMatchObject([
    { path: 'redacted', backup_type: 'tiered', restorable: false, recovery_kind: 'partial_archive' },
  ]);
});

it('preserves a damaged source as a partial safety copy while restoring the valid attachment', async () => {
  const { backup, store, active, root } = await mobileBackupFixture();
  const local = await backup.exportBackup('known-good');
  const staged = await backup.importArchive(local.zipPath, 'known-good', undefined, true);
  const attachment = join(active, 'vfs_blobs', 'file.pdf');
  await store.writeAtomic(attachment, 'corrupt body');
  const result = await backup.restoreArchive(staged.backupId);
  expect(result.preRestoreRestorable).toBe(false);
  expect(await store.readText(attachment)).toBe('original PDF');
  expect(await backup.describeBackup(result.preRestoreZip)).toMatchObject({ restorable: false, recovery_kind: 'partial_archive' });
  const safety = await JSZip.loadAsync(await store.readBytes(result.preRestoreZip));
  expect(await safety.file('assets/vfs_blobs/file.pdf')!.async('string')).toBe('corrupt body');
  expect(JSON.parse(await safety.file('manifest.json')!.async('string')).coverage.domains['asset-root:vfs_blobs'].status).toBe('failed');
  const activation = JSON.parse(await store.readText(join(root, 'recovery', 'mobile-restore-activation.json')));
  expect(activation).toEqual({ id: 'known-good', destinationSync: {
    'sync.include_plugins': 'false', 'sync.include_skills': 'false', 'sync.merge_strategy': 'keep_latest',
  } });
  await expect(backup.removeBackup(result.preRestoreBackupId)).rejects.toThrow(/进行/);
});

it('keeps restored skills and agents out of live roots and includes them in a subsequent backup without replacing a local package', async () => {
  const { backup, root, active, store, release } = await mobileBackupFixture();
  const installed = join(root, 'skills', '物理', 'SKILL.md');
  const script = join(active, 'workspaces', 'agents', '实验助手.js');
  const webview = join(active, 'webview_settings.json');
  const json = JSON.stringify({ essay_draft_mobile: '作文', 'deep-student.skill-trust-overrides': 'old', 'dstu-auto-sync': 'old' });
  await store.writeAtomic(installed, 'archived definition', { createParents: true });
  await store.writeAtomic(script, 'archived script', { createParents: true });
  await store.writeAtomic(webview, json);
  const original = await backup.exportBackup('scripts');
  const portable = join(root, 'portable-scripts.zip');
  await backup.exportPortable(original.zipPath, portable);
  const plain = await JSZip.loadAsync(await store.readBytes(portable));
  expect(plain.file('persistent/user_skills/物理/SKILL.md')).toBeNull();
  expect(plain.file('assets/workspaces/agents/实验助手.js')).toBeNull();
  expect(JSON.parse(await plain.file('persistent/webview_settings.json')!.async('string'))).toEqual({ essay_draft_mobile: '作文' });
  const archived = await JSZip.loadAsync(await store.readBytes(original.zipPath));
  expect(await archived.file('persistent/webview_settings.json')!.async('string')).toBe(json);
  expect(JSON.parse(await archived.file('manifest.json')!.async('string')).coverage.domains['user-skills'].status).toBe('complete');
  const imported = await backup.importArchive(original.zipPath, 'scripts', undefined, true);
  await store.writeAtomic(installed, 'different local installation');
  const result = await backup.restoreArchive(imported.backupId);
  expect(result).toMatchObject({ isolatedDomains: ['user-skills', 'agents'], isolatedCount: 2 });
  expect(await store.readText(installed)).toBe('different local installation');
  expect(await store.exists(script)).toBe(false);
  expect(JSON.parse(await store.readText(webview))).toEqual({ essay_draft_mobile: '作文' });
  const quarantine = join(active, '.restore_pending_trust');
  expect(await store.readText(join(quarantine, 'user-skills', '物理', 'SKILL.md'))).toBe('archived definition');
  expect(await store.readText(join(quarantine, 'agents', '实验助手.js'))).toBe('archived script');
  release();
  const next = await backup.exportBackup('forward');
  const retained = await JSZip.loadAsync(await store.readBytes(next.zipPath));
  expect(await retained.file('persistent/user_skills/物理/SKILL.md')!.async('string')).toBe('different local installation');
  expect(await retained.file('persistent/user_skills/.restored-forward/物理/SKILL.md')!.async('string')).toBe('archived definition');
  expect(await retained.file('assets/workspaces/agents/实验助手.js')!.async('string')).toBe('archived script');
});

it('re-seals other service credentials without transferring an account or replacing the recipient’s cloud seed', async () => {
  const { backup, root, store, ctx, localSettings } = await mobileBackupFixture();
  const source = ctx.secrets.openFallbackStore();
  await source.saveCloudCredentials({ webdavPassword: 'source-pass', encryptionPassword: 'Source-only-!42' });
  await source.saveSecret('example_provider', 'archived api key');
  const local = await backup.exportBackup('cloud-owner');
  const stage = await backup.importArchive(local.zipPath, 'cloud-owner', undefined, true);
  await store.rename(join(root, '.secure'), join(root, 'previous-device'));
  ctx.secrets = createMobileSecrets(store, ctx.crypto, root);
  const recipient = ctx.secrets.openFallbackStore();
  const credentials = { webdavPassword: 'target-pass', encryptionPassword: 'Target-only-!45' };
  await recipient.saveCloudCredentials(credentials);
  const seed = await store.readText(join(root, '.secure', '.key_seed'));
  localSettings.set('cloud_storage.config.safe_v1', JSON.stringify({
    provider: 'webdav', root: '目标资料', webdav: { endpoint: 'https://example.org/dav/', username: 'recipient' }, allow_insecure: false,
  }));
  expect(await backup.restoreArchive(stage.backupId)).toMatchObject({ localCloudPreserved: true, cloudSetupRequired: false });
  expect(await store.readText(join(root, '.secure', '.key_seed'))).toBe(seed);
  const actual = createMobileSecrets(store, ctx.crypto, root).openFallbackStore();
  expect(await actual.getCloudCredentials()).toEqual(credentials);
  expect(await actual.getSecret('example_provider')).toBe('archived api key');
  expect(await store.exists(join(stage.stageDir, 'destination-cloud'))).toBe(false);
  const marker = await store.readText(join(root, 'recovery', 'mobile-restore-activation.json'));
  expect(JSON.parse(JSON.parse(marker).destinationCloud).root).toBe('目标资料');
  expect(marker).not.toContain('target-pass');
});

it('blocks a pending credential change and validates the recipient secret copy before replaying any database', async () => {
  const { backup, root, store, ctx, dbs } = await mobileBackupFixture();
  const source = ctx.secrets.openFallbackStore();
  await source.saveSecret('provider_key', 'archived secret');
  const local = await backup.exportBackup('cloud-interrupted');
  const stage = await backup.importArchive(local.zipPath, 'cloud-interrupted', undefined, true);
  expect(await backup.listImports(new Set())).toMatchObject([
    { path: 'cloud-interrupted', backup_type: 'full', restorable: true, recovery_kind: 'disaster_recovery' },
  ]);
  expect(await backup.listImports(new Set([stage.backupId]))).toEqual([]);
  const before = dbs.get('mistakes')!.slice();
  dbs.set('vfs', before);
  await source.saveSecret('cloud_storage_credentials_staged', 'not published');
  await expect(backup.restoreArchive(stage.backupId)).rejects.toThrow(/云凭据尚未完成保存/);
  await store.rename(join(root, '.secure', 'cloud_storage_credentials_staged.enc'), join(root, 'unpublished.enc'));
  const pending = join(root, 'recovery', 'pending-mobile-restore.json');
  await store.writeAtomic(pending, JSON.stringify({ id: stage.backupId, destinationCloud: JSON.stringify({ root: 'target' }) }),
    { createParents: true });
  const target = createMobileSecrets(store, ctx.crypto, join(stage.stageDir, 'destination-cloud')).openFallbackStore();
  for (const scenario of ['missing', 'unrelated', 'unexpected']) {
    if (scenario === 'unrelated') {
      await target.saveCloudCredentials({ webdavPassword: 'target' });
      await target.saveSecret('provider_key', 'incorrect');
    }
    if (scenario === 'unexpected') {
      await target.saveSecret('provider_key', 'archived secret');
      await target.saveSecret('unknown', 'stale value');
    }
    expect((await backup.recoverPendingRestore()).reason).toMatch(/云凭据恢复暂存/);
    expect(await store.exists(pending)).toBe(true);
    expect(dbs.get('vfs')).toEqual(before);
  }
  await store.rename(join(stage.stageDir, 'destination-cloud', '.secure', 'unknown.enc'), join(root, 'stale.enc'));
  expect((await backup.recoverPendingRestore()).reason).toBeNull();
  expect(dbs.get('vfs')).not.toEqual(before);
  expect(await createMobileSecrets(store, ctx.crypto, root).openFallbackStore().getCloudCredentials()).toMatchObject({ webdavPassword: 'target' });
});

it('keeps the activation marker readable if local plugin schedules exceed its size limit', async () => {
  const { backup, root, store, ctx, localSettings } = await mobileBackupFixture();
  Object.assign(ctx.settings, {
    listByPrefix: (prefix: string) => [...localSettings]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value })),
  });
  const nightly = 'plugin.schedule.workshop.plugin-00000000-0000-4000-8000-000000000001.nightly-summary';
  const completed = JSON.stringify({ last: 200, since: 100 });
  const exported = await backup.exportBackup('schedule-limit');
  const stage = await backup.importArchive(exported.zipPath, 'schedule-limit', undefined, true);
  localSettings.set('plugin.ilinkbot.enabled', 'true');
  for (let id = 0; id < 1000; id++) localSettings.set(`${nightly}-${id}`, completed);
  await backup.restoreArchive(stage.backupId);
  const marker = JSON.parse(await store.readText(join(root, 'recovery', 'mobile-restore-activation.json')));
  expect(marker.destinationPlugins).toEqual({ ilinkbotEnabled: true, schedules: {} });
});
