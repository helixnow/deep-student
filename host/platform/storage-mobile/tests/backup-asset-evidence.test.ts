import { join } from 'node:path';
import Database from 'better-sqlite3';
import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { updateCoverage, type BackupManifest } from '../../../plugins/backup/src/manifest-model.ts';
import { hash, mobileBackupFixture } from './mobile-backup-fixture.ts';

it('requires historical note images and active workspace databases in full ZIPs and at restore cutover', async () => {
  const { root, active, dbs, store, backup } = await mobileBackupFixture();
  const photo = 'notes_assets/_global/n_123/几何 作图.png';
  const work = 'workspaces/ws_ws_课程.db';
  const vfs = new Database(Buffer.from(dbs.get('vfs')!));
  vfs.exec('CREATE TABLE note_document_revisions(content_md TEXT,asset_refs_json TEXT)');
  vfs.prepare('INSERT INTO note_document_revisions VALUES (?,?)').run(
    `<img src="${photo}"> ![图](https://example.test/notes_assets/remote.png)`,
    JSON.stringify(['notes_assets/_global/n_123/几何', 'notes_assets/remote.png'].map(value => ({ kind: 'notes_asset', value }))),
  );
  dbs.set('vfs', vfs.serialize());
  vfs.close();
  const chat = new Database(Buffer.from(dbs.get('chat_v2')!));
  chat.exec(`CREATE TABLE workspace_index(workspace_id TEXT, deleted_at TEXT);
    INSERT INTO workspace_index VALUES('ws_课程', NULL), ('ws_deleted', '2026-11-01')`);
  dbs.set('chat_v2', chat.serialize());
  chat.close();

  await expect(backup.exportBackup('missing-image')).rejects.toThrow(photo);
  await store.writeAtomic(join(active, photo), 'diagram', { createParents: true });
  await expect(backup.exportBackup('missing-chat')).rejects.toThrow(work);
  const partial = await backup.exportBackup('db-only', null, undefined, { databases: ['vfs', 'chat_v2'], assetRoots: [] });
  expect(partial.restorable).toBe(false);
  expect((await backup.verifyBackup('db-only')).base.is_valid).toBe(true);
  await store.writeAtomic(join(active, work), dbs.get('chat_v2')!, { createParents: true });
  await expect(backup.exportBackup('wrong-database')).rejects.toThrow(work);
  const workspace = new Database(':memory:');
  workspace.exec('CREATE TABLE workspace(id TEXT PRIMARY KEY)');
  await store.writeAtomic(join(active, work), workspace.serialize());
  await expect(backup.exportBackup('placeholder')).rejects.toThrow(work);
  workspace.exec("INSERT INTO workspace VALUES ('ws_课程')");
  await store.writeAtomic(join(active, work), workspace.serialize());
  workspace.close();
  const full = await backup.exportBackup('healthy');
  expect(full.restorable).toBe(true);
  expect((await backup.verifyBackup('healthy')).base.is_valid).toBe(true);

  // An unchanged SHA-256 does not guarantee that a legacy manifest puts
  // each file back where the note history needs it.
  const redirect = (source: string) => {
    const manifest = JSON.parse(source) as BackupManifest;
    manifest.assets!.files.find(asset => asset.original_path === photo)!.original_path += '.other';
    return manifest;
  };
  const zip = await JSZip.loadAsync(await store.readBytes(full.zipPath));
  const manifest = redirect(await zip.file('manifest.json')!.async('string'));
  manifest.backup_id = 'incomplete';
  zip.file('manifest.json', JSON.stringify(manifest));
  const bad = join(root, 'backups', 'incomplete.zip');
  await store.writeAtomic(bad, await zip.generateAsync({ type: 'uint8array' }));
  expect((await backup.verifyBackup('incomplete')).base).toMatchObject({ is_valid: false, errors: [expect.stringContaining(photo)] });
  await expect(backup.exportPortable(bad, join(root, 'blocked.zip'), 'password-for-test')).rejects.toThrow(photo);
  await expect(backup.importArchive(bad, 'blocked', undefined, true)).rejects.toThrow(photo);

  const imported = await backup.importArchive(full.zipPath, 'valid', undefined, true);
  const staged = join(imported.stageDir, 'manifest.json');
  const asset = join(imported.stageDir, 'live', photo);
  await store.rename(asset, `${asset}.other`);
  await store.writeAtomic(staged, JSON.stringify(redirect(await store.readText(staged))));
  await expect(backup.restoreArchive('valid')).rejects.toThrow(photo);
  expect(await store.readText(join(active, photo))).toBe('diagram');
});

it('keeps early v3 archives missing only undeclared card media, without enabling restore or overlooking other damage', async () => {
  const { root, store, backup } = await mobileBackupFixture();
  const source = await backup.exportBackup('source');
  const bytes = await store.readBytes(source.zipPath);
  const media = 'asset-root:anki_media';
  const packageFor = async (name: string, legacy: boolean, references: string[]) => {
    const zip = await JSZip.loadAsync(bytes);
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as BackupManifest;
    const file = manifest.files.find(item => item.database_id === 'mistakes')!;
    const db = new Database(await zip.file(file.path)!.async('nodebuffer'));
    db.exec("CREATE TABLE anki_cards(front TEXT, images_json TEXT); INSERT INTO anki_cards VALUES ('text only','[]')");
    db.prepare('INSERT INTO anki_cards VALUES (?,?)').run('lesson', JSON.stringify(references));
    const updated = db.serialize();
    db.close();
    zip.file(file.path, updated);
    file.sha256 = hash(updated);
    file.size = updated.length;
    const [domain, evidence] = Object.entries(manifest.coverage!.domains).find(([, entry]) => entry.paths.includes(file.path))!;
    updateCoverage(manifest, domain, 'complete', evidence.paths);
    if (legacy) {
      delete manifest.coverage!.domains[media];
      manifest.required_components = manifest.required_components.filter(id => id !== media);
      manifest.included_components = manifest.included_components.filter(id => id !== media);
    }
    zip.file('manifest.json', JSON.stringify(manifest));
    const path = join(root, name + '.zip');
    await store.writeAtomic(path, await zip.generateAsync({ type: 'uint8array' }));
    return path;
  };
  const missing = '/old/slots/slotB/anki_media/recording.wav';
  const modern = await packageFor('modern', false, [missing]);
  await expect(backup.importArchive(modern, 'bad', undefined, true)).rejects.toThrow('recording.wav');
  const other = await packageFor('joint', true, [missing, '/old/slots/slotB/images/second.png']);
  await expect(backup.importArchive(other, 'joint', undefined, true)).rejects.toThrow('second.png');
  const plain = await packageFor('plain', true, []);
  expect(await backup.describeBackup(plain)).toMatchObject({ recovery_kind: 'disaster_recovery', restorable: true });
  await expect(backup.importArchive(plain, 'plain', undefined, true)).resolves.toMatchObject({ restorable: true });
  const old = await packageFor('old', true, [missing]);
  const original = hash(await store.readBytes(old));
  const damaged = { recovery_kind: 'damaged', restorable: false, anki_media_missing: true };
  expect(await backup.describeBackup(old)).toMatchObject(damaged);
  // An earlier Worker may also have extracted this ZIP with an optimistic
  // mobile_restorable flag. Listing must not rewrite the archived evidence.
  const earlier = await backup.importArchive(old, 'previous', undefined, true);
  const previousMarker = join(earlier.stageDir, 'manifest.json');
  const originalManifest = await (await JSZip.loadAsync(await store.readBytes(old))).file('manifest.json')!.async('string');
  const originalStage = JSON.stringify({ ...JSON.parse(originalManifest), mobile_restorable: true });
  await store.writeAtomic(previousMarker, originalStage);
  expect((await backup.listImports(new Set())).find(item => item.path === 'previous')).toMatchObject(damaged);
  expect(await store.readText(previousMarker)).toBe(originalStage);
  await expect(backup.restoreArchive('previous')).rejects.toThrow('recording.wav');
  const imported = await backup.importArchive(old, 'archived', undefined, true);
  expect(imported).toMatchObject({ restorable: false, legacyAnkiMediaMissing: true });
  expect(hash(await store.readBytes(old))).toBe(original);
  expect(JSON.parse(await store.readText(join(imported.stageDir, 'manifest.json')))).toMatchObject({
    snapshot_kind: 'partial_overlay', coverage: { domains: { [media]: { status: 'failed' } } },
  });
  expect((await backup.listImports(new Set())).find(item => item.path === 'archived'))
    .toMatchObject({ recovery_kind: 'partial_archive', restorable: false, anki_media_missing: true });
  expect((await backup.listImports(new Set())).find(item => item.path === 'plain'))
    .not.toHaveProperty('anki_media_missing');
  await expect(backup.restoreArchive('archived')).rejects.toThrow('部分归档');
});
