import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
import { backupInfo, createBackup, verifyWithAssets } from '../src/backup-manager.ts';
import { loadManifest, saveManifest, updateCoverage, markFull } from '../src/manifest.ts';
import { validateImportedBackupDir } from '../src/zip/ManifestValidator.ts';
import { purgePortableTrash } from '../repository/portable-trash.ts';
import { createBackupHost, hostBackupRoot } from './helpers.ts';

it('verifies declared Anki media across slots and preserves a partial safety archive for prior damage', async () => {
  let storage!: ReturnType<typeof createStorageService>;
  const { host } = await createBackupHost({
    storageFactory: baseDir => (storage = createStorageService({ baseDir, dataLocalDir: baseDir })),
  });
  try {
    expect((await storage.migrations.runAll()).success).toBe(true);
    const db = storage.database('mistakes');
    db.exec("INSERT INTO document_tasks(id,document_id,original_document_name,segment_index,content_segment,status,anki_generation_options_json) VALUES ('task','doc','复习.apkg',0,'','Completed','{}')");
    const card = (id: string, images: string[], deleted?: boolean) => db.run(
      "INSERT INTO anki_cards(id,task_id,front,back,source_type,source_id,images_json,deleted_at) VALUES (?,'task','问题','解答','apkg_import','doc',?,?)",
      [id, JSON.stringify(images), deleted ? '2026-01-01T10:00:00Z' : null],
    );
    const context = { ctx: host.ctx, backupRoot: hostBackupRoot(host), activeDir: storage.locations.activeDir, baseDir: host.app.dataDir };
    const snapshot = (safety = false) => createBackup(context, {
      includeAssets: true, ...(safety ? { backupIdSuffix: 'pre_restore' } : { requireFull: true }),
    });
    card('plain', []);
    card('other', ['data:image/png;base64,aGVsbG8=', 'https://example.test/slots/slotA/anki_media/web.png']);
    expect((await snapshot()).snapshot_kind).toBe('full');
    card('active', ['C:\\previous\\slots\\slotB\\anki_media\\呼吸 光.png', '/old/slots/slotB/anki_media/声音.wav']);
    card('trash', ['呼吸 光.png', 'anki-media://过去.mp3'], true);
    // The v0.20.18 manifest covered every then-known domain but never archived
    // APKG media. Only the imported copy can be retained as a partial archive.
    const early = await snapshot(true);
    const target = join(context.backupRoot, early.backup_id);
    const marker = join(target, 'manifest.json');
    const mediaId = 'asset-root:anki_media';
    updateCoverage(early, mediaId, 'empty', []);
    markFull(early);
    saveManifest(marker, early);
    await expect(validateImportedBackupDir(host.ctx, target, true)).rejects.toThrow('anki_media/');
    delete early.coverage!.domains[mediaId];
    early.required_components = early.required_components.filter(id => id !== mediaId);
    early.included_components = early.included_components.filter(id => id !== mediaId);
    saveManifest(marker, early);
    const prior = await host.invoke<Array<{ path: string }>>('data_governance_get_backup_list', {});
    expect(prior.find(item => item.path === early.backup_id)).toMatchObject({
      recovery_kind: 'damaged', restorable: false, anki_media_missing: true,
    });
    expect(loadManifest(marker).snapshot_kind).toBe('full');
    await validateImportedBackupDir(host.ctx, target, true);
    expect(loadManifest(marker)).toMatchObject({
      snapshot_kind: 'partial_overlay', coverage: { domains: { [mediaId]: { status: 'failed' } } },
    });
    expect(backupInfo(loadManifest(marker), context.backupRoot)).toMatchObject({
      recovery_kind: 'partial_archive', restorable: false, anki_media_missing: true,
    });
    const media = join(context.activeDir, 'anki_media');
    mkdirSync(media, { recursive: true });
    const audio = join(media, '声音.wav');
    writeFileSync(join(media, '呼吸 光.png'), 'photo');
    writeFileSync(join(media, '过去.mp3'), 'old audio');
    await expect(snapshot()).rejects.toThrow('anki_media/声音.wav');
    writeFileSync(audio, '');
    await expect(snapshot()).rejects.toThrow('anki_media/声音.wav');
    writeFileSync(audio, 'sound');
    const good = await snapshot();
    expect(good.snapshot_kind).toBe('full');
    expect(backupInfo(good, context.backupRoot)).not.toHaveProperty('anki_media_missing');
    expect((await verifyWithAssets(host.ctx, context.backupRoot, good)).isValid).toBe(true);
    renameSync(join(media, '过去.mp3'), join(context.baseDir, 'missing'));
    await expect(snapshot()).rejects.toThrow('anki_media/过去.mp3');
    const safety = await snapshot(true);
    expect(safety.snapshot_kind).toBe('partial_overlay');
    expect(safety.coverage!.domains['asset-root:anki_media']!.status).toBe('failed');
    expect(backupInfo(safety, context.backupRoot)).toHaveProperty('anki_media_missing', true);
    const excluded = purgePortableTrash(db);
    expect(excluded).toContain('anki_media/过去.mp3');
    expect(excluded).not.toContain('anki_media/呼吸 光.png');
    expect((await snapshot()).snapshot_kind).toBe('full');
  } finally {
    await host.dispose();
    storage.dispose();
  }
}, 60_000);
