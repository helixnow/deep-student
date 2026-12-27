import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestHost } from '../../../kernel/testing.ts';
import { notesServiceDouble } from './support/notes-service.ts';
import { pathsServiceDouble } from './support/paths-service.ts';
import { createVfsTestStorage } from './support/vfs-test-storage.ts';
import type { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import plugin from '../index.ts';

let root: string;
let blobsDir: string;
let storage: ReturnType<typeof createStorageService>;
let host: Awaited<ReturnType<typeof createTestHost>>;
let db: DatabaseHandle;
beforeEach(async () => {
  ({ root, storage } = await createVfsTestStorage('l11-file-'));
  host = await createTestHost({ plugins: [plugin], provide: { storage, paths: pathsServiceDouble(), 'notes': notesServiceDouble(() => storage.database('vfs')) } });
  db = storage.database('vfs');
  blobsDir = join(storage.locations.activeDir, 'vfs_blobs');
}, 120_000);
afterEach(async () => {
  await host?.dispose();
  storage?.dispose();
  if (root) rmSync(root, { recursive: true, force: true });
}, 120_000);
const files = () => host.ctx.vfsRepo.files;
const blobs = () => host.ctx.vfsRepo.blobs;

function blobRef(hash: string): number | null {
  return db.pluck<number>('SELECT ref_count FROM blobs WHERE hash = ?1', [hash]) ?? null;
}

describe('file_repo.rs', { timeout: 120_000 }, () => {
  it('test_create_file', () => {
    const file = files().createFile(db, 'sha256_hash_123', 'document.pdf', 1024000, 'document',
      'application/pdf', null, '/path/to/file.pdf');
    expect(file.id.length).toBeGreaterThan(0);
    expect(file.id.startsWith('file_')).toBe(true);
    expect(file.fileName).toBe('document.pdf');
    expect(file.sha256).toBe('sha256_hash_123');
    expect(file.fileType).toBe('document');
    expect(file.status).toBe('active');
  });

  it('test_file_dedup_by_sha256', () => {
    const file1 = files().createFile(db, 'sha256_same', 'file1.pdf', 1024, 'document', null, null, null);
    const file2 = files().createFile(db, 'sha256_same', 'file2.pdf', 2048, 'document', null, null, null);
    expect(file1.id).toBe(file2.id);
  });

  it('test_list_files', () => {
    files().createFile(db, 'sha1', 'file1.pdf', 1024, 'document', null, null, null);
    files().createFile(db, 'sha2', 'image.png', 1024, 'image', 'image/png', null, null);
    files().createFile(db, 'sha3', 'audio.mp3', 1024, 'audio', 'audio/mpeg', null, null);
    expect(files().listFiles(db, 10, 0)).toHaveLength(3);
  });

  it('test_list_files_by_type', () => {
    files().createFile(db, 'sha1', 'doc1.pdf', 1024, 'document', null, null, null);
    files().createFile(db, 'sha2', 'doc2.pdf', 1024, 'document', null, null, null);
    files().createFile(db, 'sha3', 'image.png', 1024, 'image', 'image/png', null, null);
    expect(files().listFilesByType(db, 'document', 10, 0)).toHaveLength(2);
    expect(files().listFilesByType(db, 'image', 10, 0)).toHaveLength(1);
  });

  it('test_soft_delete_and_restore', () => {
    const file = files().createFile(db, 'sha256_123', 'test.pdf', 1024, 'document', null, null, null);
    files().deleteFile(db, file.id);
    const deleted = files().getFile(db, file.id);
    expect(deleted).not.toBeNull();
    expect(deleted!.status).toBe('deleted');
    files().restoreFile(db, file.id);
    const restored = files().getFile(db, file.id);
    expect(restored).not.toBeNull();
    expect(restored!.status).toBe('active');
  });

  it('test_copy_file_shares_blobs_and_survives_source_purge', () => {
    const mainBlob = blobs().storeBlob(db, blobsDir, Buffer.from('copy-file-main'), 'application/pdf', 'pdf');
    const compressedBlob = blobs().storeBlob(db, blobsDir, Buffer.from('copy-file-compressed'), 'image/webp', 'webp');
    const pageBlob = blobs().storeBlob(db, blobsDir, Buffer.from('copy-file-page'), 'image/jpeg', 'jpg');
    const pageCompressed = blobs().storeBlob(db, blobsDir, Buffer.from('copy-file-page-c'), 'image/webp', 'webp');

    const src = files().createFile(db, 'sha_copy_src', 'source.pdf', 4096, 'document',
      'application/pdf', mainBlob.hash, null);
    const previewJson = JSON.stringify({
      pages: [{
        pageIndex: 0,
        blobHash: pageBlob.hash,
        width: 100,
        height: 100,
        mimeType: 'image/jpeg',
        compressedBlobHash: pageCompressed.hash,
      }],
      renderDpi: 144,
      totalPages: 1,
      renderedAt: '2026-06-12T00:00:00Z',
    });
    db.run(`UPDATE files SET preview_json = ?1, compressed_blob_hash = ?2,
        extracted_text = 'hello text', ocr_pages_json = '[]' WHERE id = ?3`,
    [previewJson, compressedBlob.hash, src.id]);

    const copy = files().copyFile(db, src.id, 'source (副本).pdf');
    expect(copy.id).not.toBe(src.id);
    expect(copy.sha256).not.toBe(src.sha256);
    expect(copy.blobHash).toBe(mainBlob.hash);
    expect(copy.compressedBlobHash).toBe(compressedBlob.hash);
    expect(copy.extractedText).toBe('hello text');
    expect(copy.previewJson ?? '').toContain(pageBlob.hash);
    for (const [label, hash] of [
      ['main', mainBlob.hash], ['compressed', compressedBlob.hash],
      ['page', pageBlob.hash], ['page_compressed', pageCompressed.hash],
    ] as const) {
      expect(blobRef(hash), `${label} blob ref after copy`).toBe(2);
    }

    files().purgeFile(db, blobsDir, src.id);
    expect(files().getFile(db, copy.id)).not.toBeNull();
    for (const [label, hash] of [
      ['main', mainBlob.hash], ['compressed', compressedBlob.hash],
      ['page', pageBlob.hash], ['page_compressed', pageCompressed.hash],
    ] as const) {
      expect(blobRef(hash), `${label} blob ref after source purge`).toBe(1);
    }

    files().purgeFile(db, blobsDir, copy.id);
    for (const [label, hash] of [
      ['main', mainBlob.hash], ['compressed', compressedBlob.hash],
      ['page', pageBlob.hash], ['page_compressed', pageCompressed.hash],
    ] as const) {
      const ref = blobRef(hash);
      expect(ref === null || ref === 0, `${label} blob ref after copy purge, got ${ref}`).toBe(true);
    }
  });

  // L03 context_compiler.rs:634-639: id match wins over resource_id match; deleted rows are not filtered.
  it('getBlobHashByFileOrResourceId resolves by id first, then resource_id', () => {
    const a = files().createFile(db, 'sha_lookup_a', 'a.png', 1, 'image', 'image/png', null);
    const blobA = blobs().storeBlob(db, blobsDir, Buffer.from('lookup-a'), 'image/png', 'png');
    const blobB = blobs().storeBlob(db, blobsDir, Buffer.from('lookup-b'), 'image/png', 'png');
    db.run('UPDATE files SET blob_hash = ?1 WHERE id = ?2', [blobA.hash, a.id]);
    const b = files().createFile(db, 'sha_lookup_b', 'b.png', 1, 'image', 'image/png', blobB.hash);
    expect(files().getBlobHashByFileOrResourceId(db, b.resourceId!)).toBe(blobB.hash);

    // A resource whose id collides with file a's id: the id match must still win.
    db.run(`INSERT INTO resources (id, hash, type, storage_mode, data, ref_count, created_at, updated_at)
      VALUES (?1, 'hash_collide', 'file', 'inline', '', 0, 0, 0)`, [a.id]);
    db.run('UPDATE files SET resource_id = ?1 WHERE id = ?2', [a.id, b.id]);
    expect(files().getBlobHashByFileOrResourceId(db, a.id)).toBe(blobA.hash);

    files().deleteFile(db, b.id);
    expect(files().getBlobHashByFileOrResourceId(db, b.id)).toBe(blobB.hash);
    db.run('UPDATE files SET blob_hash = NULL WHERE id = ?1', [b.id]);
    expect(files().getBlobHashByFileOrResourceId(db, b.id)).toBeNull();
    expect(files().getBlobHashByFileOrResourceId(db, 'missing')).toBeNull();
  });
});

// dstu-qbank question_import_service.rs:3758-3812 ensure_vfs_file_for_blob (L14 resume_question_import).
describe('ensure_vfs_file_for_blob owner write', { timeout: 120_000 }, () => {
  const FILE_ID = /^file_[A-Za-z0-9_-]{12}$/;

  it('returns the first live files row for the blob hash and skips soft-deleted rows', () => {
    const blob = blobs().storeBlob(db, blobsDir, Buffer.from('question-image'), 'image/png', 'png');
    const live = files().createFile(db, 'sha_ensure_live', 'q.png', 10, 'image', 'image/png', blob.hash, null);
    expect(files().ensureFileForBlobWithConn(db, blob.hash, 'other.png', 'image/png')).toBe(live.id);

    db.run("UPDATE files SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1", [live.id]);
    const created = files().ensureFileForBlobWithConn(db, blob.hash, 'other.png', 'image/png');
    expect(created).toMatch(FILE_ID);
    expect(created).not.toBe(live.id);
  });

  it('RF-W10-ensure-file-for-blob-sha256: the row is written with sha256 = blob hash, so the returned id resolves and later calls dedupe', () => {
    const blob = blobs().storeBlob(db, blobsDir, Buffer.from('orphan-question-image'), 'image/png', 'png');
    const id = files().ensureFileForBlobWithConn(db, blob.hash, '题图.png', 'image/png');
    expect(id).toMatch(FILE_ID);
    // Rust omits sha256 (NOT NULL UNIQUE); OR IGNORE swallowed that violation, left no row and minted a new id per call.
    expect(db.get('SELECT sha256, blob_hash, file_name, size, "type", mime_type, status, deleted_at FROM files WHERE id = ?1', [id])).toEqual({
      sha256: blob.hash, blob_hash: blob.hash, file_name: '题图.png', size: 0, type: 'image', mime_type: 'image/png',
      status: 'active', deleted_at: null,
    });
    expect(files().ensureFileForBlobWithConn(db, blob.hash, '题图.png', 'image/png')).toBe(id);
  });

  it('RF-W10-ensure-file-for-blob-sha256: same content held by a soft-deleted row is restored instead of dangling', () => {
    const blob = blobs().storeBlob(db, blobsDir, Buffer.from('deleted-question-image'), 'image/png', 'png');
    const old = files().createFile(db, blob.hash, 'old.png', 10, 'image', 'image/png', blob.hash, null);
    db.run("UPDATE files SET status = 'deleted', deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1", [old.id]);
    expect(files().ensureFileForBlobWithConn(db, blob.hash, 'new.png', 'image/png')).toBe(old.id);
    expect(db.get('SELECT status, deleted_at FROM files WHERE id = ?1', [old.id])).toEqual({ status: 'active', deleted_at: null });
  });

  it('binds the Rust INSERT OR IGNORE column set and timestamp params', () => {
    const calls: Array<{ sql: string; params: unknown }> = [];
    const conn = {
      get: db.get.bind(db), one: db.one.bind(db), all: db.all.bind(db), iterate: db.iterate.bind(db),
      exec: db.exec.bind(db), pluck: db.pluck.bind(db),
      run: (sql: string, params?: unknown) => { calls.push({ sql, params }); return { changes: 1, lastInsertRowid: 0 }; },
    } as unknown as Parameters<ReturnType<typeof files>['ensureFileForBlobWithConn']>[0];
    const id = files().ensureFileForBlobWithConn(conn, 'blob_cols', 'a.jpg', 'image/jpeg');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain(`INSERT OR IGNORE INTO files (id, sha256, blob_hash, file_name, original_path, size, "type", mime_type, tags_json, is_favorite, status, created_at, updated_at)`);
    expect(calls[0]!.sql).toContain(`VALUES (?1, ?2, ?2, ?3, '', 0, 'image', ?4, '[]', 0, 'active', ?5, ?6)`);
    const params = calls[0]!.params as string[];
    expect(params.slice(0, 4)).toEqual([id, 'blob_cols', 'a.jpg', 'image/jpeg']);
    expect(params[4]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(params[5]).toBe(params[4]);
  });

  it('treats a lookup SQL error as a miss and propagates insert errors unwrapped', () => {
    const insertError = new Error('database is locked');
    const conn = {
      pluck: () => { throw new Error('no such table: files'); },
      run: () => { throw insertError; },
    } as unknown as Parameters<ReturnType<typeof files>['ensureFileForBlobWithConn']>[0];
    let thrown: unknown;
    try { files().ensureFileForBlobWithConn(conn, 'blob_err', 'x.png', 'image/png'); }
    catch (error) { thrown = error; }
    expect(thrown).toBe(insertError);
  });
});

describe('RF-W10-blob-path-containment', { timeout: 120_000 }, () => {
  const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');
  const seedFile = (id: string, hash: string, originalPath: string, blobHash: string | null = null) => db.run(
    `INSERT INTO files (id, sha256, blob_hash, file_name, original_path, size, type, mime_type, tags_json, status,
                        created_at, updated_at)
     VALUES (?1, ?2, ?3, 'book.pdf', ?4, 6, 'document', 'application/pdf', '[]', 'active', ?5, ?5)`,
    [id, hash, blobHash, originalPath, '2026-01-01T00:00:00.000Z']);

  it('getContent does not read a blob whose relative_path leaves vfs_blobs', () => {
    mkdirSync(blobsDir, { recursive: true });
    writeFileSync(join(blobsDir, '..', 'slot-secret.txt'), 'secret');
    db.run(`INSERT INTO blobs (hash, relative_path, size, mime_type, ref_count, created_at)
            VALUES ('blob_up', '../slot-secret.txt', 6, NULL, 1, 1)`);
    seedFile('file_blob_up', 'sha_file_blob_up', '', 'blob_up');
    expect(files().getContent(db, blobsDir, 'file_blob_up')).toBeNull();
  });

  it('getContent still reads a legacy external original_path holding the recorded bytes', () => {
    const external = join(root, 'Downloads', 'book.pdf');
    mkdirSync(join(root, 'Downloads'));
    writeFileSync(external, 'legacy textbook bytes');
    const hash = sha256('legacy textbook bytes');
    seedFile('file_legacy', hash.toUpperCase(), external);
    seedFile('file_legacy_copy', `${hash}_copy_AbCd1234`, external);
    const expected = Buffer.from('legacy textbook bytes').toString('base64');
    expect(files().getContent(db, blobsDir, 'file_legacy')).toBe(expected);
    expect(files().getContent(db, blobsDir, 'file_legacy_copy')).toBe(expected);
  });

  it('getContent reads new bytes after a legitimately imported external file is modified in place without a blob', () => {
    const external = join(root, 'Downloads', 'annotated-book.pdf');
    mkdirSync(join(root, 'Downloads'));
    const imported = 'original textbook bytes';
    writeFileSync(external, imported);
    const hash = sha256(imported);
    const file = files().createFile(db, hash, 'annotated-book.pdf', Buffer.byteLength(imported),
      'document', 'application/pdf', null, external);
    expect(db.get('SELECT blob_hash FROM files WHERE id = ?1', [file.id])).toEqual({ blob_hash: null });
    expect(files().getContent(db, blobsDir, file.id)).toBe(Buffer.from(imported).toString('base64'));

    const annotated = 'textbook bytes with external annotations';
    writeFileSync(external, annotated);
    expect(files().getFile(db, file.id)?.sha256).toBe(hash);
    expect(db.pluck<number>('SELECT COUNT(*) FROM blobs')).toBe(0);
    expect(files().getContent(db, blobsDir, file.id)).toBe(Buffer.from(annotated).toString('base64'));
  });

  it('getContent keeps skipping virtual URIs and returns null for missing original paths', () => {
    for (const [index, path] of ['content://books/1', 'asset://books/1', 'primary:books/1', join(root, 'missing.pdf'), ''].entries()) {
      const id = `file_unavailable_${index}`;
      seedFile(id, sha256(id), path);
      expect(files().getContent(db, blobsDir, id)).toBeNull();
    }
  });
});

it('resolves the same live file as an attachment read and never redirects a tombstone or a missing blob', () => {
  const blob = blobs().storeBlob(db, blobsDir, Buffer.from('video'), 'video/mp4', null);
  const video = files().createFile(db, blob.hash, 'video.mp4', blob.size, 'video', 'video/mp4', blob.hash);
  const local = files().createFile(db, 'without-blob', 'missing.mp4', 5, 'video', 'video/mp4', null);
  const read = (id: string) => files().getFileBlobHash!(db, id);
  expect(read(video.id)).toBe(blob.hash);
  expect(read(video.resourceId!)).toBe(blob.hash);
  expect(read('file_missing')).toBeNull();
  db.exec('CREATE TABLE IF NOT EXISTS __sync_id_aliases (table_name TEXT, remote_id TEXT, canonical_id TEXT)');
  db.run(`INSERT INTO __sync_id_aliases (table_name, remote_id, canonical_id)
    VALUES ('files', 'tb_old', ?1), ('resources', 'res_old', ?2),
           ('files', ?3, ?1), ('resources', ?4, ?2),
           ('files', 'file_cycle', 'file_other'), ('files', 'file_other', 'file_cycle')`,
  [video.id, video.resourceId!, local.id, local.resourceId!]);
  for (const id of ['tb_old', 'res_old']) {
    expect(host.ctx.vfsRepo.attachments.getById(db, id, { resolveAlias: true })?.id).toBe(video.id);
    expect(read(id)).toBe(blob.hash);
  }
  db.run("UPDATE files SET status = 'expired' WHERE id = ?1", [video.id]);
  expect(read('tb_old')).toBeNull();
  expect(read('res_old')).toBeNull();
  db.run("UPDATE files SET status = 'active' WHERE id = ?1", [video.id]);
  expect(read('file_cycle')).toBeNull();
  expect(read(local.id)).toBeNull();
  db.run("UPDATE files SET blob_hash = ?1, status = 'deleted' WHERE id = ?2", [blob.hash, local.id]);
  expect(read(local.id)).toBeNull();
  db.run("UPDATE files SET status = 'active', deleted_at = 'removed' WHERE id = ?1", [local.id]);
  expect(read(local.id)).toBeNull();
  db.run('UPDATE resources SET deleted_at = 1 WHERE id IN (?1, ?2)', [local.resourceId!, video.resourceId!]);
  for (const id of [local.resourceId!, video.id, 'tb_old', 'res_old']) expect(read(id), id).toBeNull();
}, 120_000);

it('stops both file and resource alias chains at the first local row, even after deletion', () => {
  const create = (name: string) => {
    const blob = blobs().storeBlob(db, blobsDir, Buffer.from(name), 'video/mp4', null);
    return files().createFile(db, blob.hash, name, blob.size, 'video', 'video/mp4', blob.hash);
  };
  const first = create('first.mp4');
  const other = create('other.mp4');
  expect(first.blobHash).not.toBe(other.blobHash);
  db.exec('CREATE TABLE IF NOT EXISTS __sync_id_aliases (table_name TEXT, remote_id TEXT, canonical_id TEXT)');
  db.run(`INSERT INTO __sync_id_aliases (table_name, remote_id, canonical_id)
    VALUES ('files', 'file_old', 'file_middle'), ('files', 'file_middle', ?1), ('files', ?1, ?2),
           ('resources', 'res_old', 'res_middle'), ('resources', 'res_middle', ?3), ('resources', ?3, ?4)`,
  [first.id, other.id, first.resourceId!, other.resourceId!]);
  const read = (id: string) => files().getFileBlobHash!(db, id);
  const attachments = host.ctx.vfsRepo.attachments;
  const check = (active: boolean) => {
    const before = db.pluck('SELECT total_changes()');
    for (const id of ['file_old', 'res_old']) {
      expect(attachments.getById(db, id, { resolveAlias: true })?.id, id).toBe(first.id);
      expect(read(id), id).toBe(active ? first.blobHash : null);
      expect(attachments.getContent(db, blobsDir, id), id).toBe(active ? Buffer.from('first.mp4').toString('base64') : null);
    }
    expect(db.pluck('SELECT total_changes()')).toBe(before);
  };
  check(true);
  db.run("UPDATE files SET deleted_at = 'removed' WHERE id = ?1", [first.id]);
  check(false);
  db.run('UPDATE files SET deleted_at = NULL WHERE id = ?1', [first.id]);
  check(true);
  db.run('UPDATE resources SET deleted_at = 1 WHERE id = ?1', [first.resourceId!]);
  check(false);
  db.run('UPDATE resources SET deleted_at = NULL WHERE id = ?1', [first.resourceId!]);
  check(true);
  expect(read(other.id)).toBe(other.blobHash);

  // A reference can disappear independently of the file it names.
  db.run(`INSERT INTO resources (id, hash, type, source_id, created_at, updated_at)
    VALUES ('res_linked', 'linked', 'file', ?1, 1, 1)`, [first.resourceId!]);
  db.run("INSERT INTO __sync_id_aliases (table_name, remote_id, canonical_id) VALUES ('resources', 'res_ref', 'res_linked')");
  const entry = 'res_ref';
  for (const removed of [null, 1, null]) {
    db.run("UPDATE resources SET deleted_at = ?1 WHERE id = 'res_linked'", [removed]);
    const fileId = attachments.resolveFileId(db, entry);
    expect(fileId).toBe(removed ? null : first.id);
    expect(read(entry)).toBe(removed ? null : first.blobHash);
    expect(attachments.getContentSource(db, blobsDir, entry)?.kind).toBe(removed ? undefined : 'file');
    expect(read(first.id)).toBe(first.blobHash);
  }

  // A legacy file can share its identifier with an unrelated resource.
  db.run("UPDATE files SET id = 'res_linked' WHERE id = ?1", [other.id]);
  db.run("UPDATE resources SET deleted_at = 1 WHERE id = 'res_linked'");
  expect(attachments.getById(db, 'res_linked', { resolveAlias: true })?.id).toBe('res_linked');
  expect(attachments.resolveFileId(db, 'res_linked')).toBe('res_linked');
  expect(read('res_linked')).toBe(other.blobHash);
  db.run("UPDATE resources SET deleted_at = NULL WHERE id = 'res_linked'");
  db.run("UPDATE files SET deleted_at = 'removed' WHERE id = 'res_linked'");
  expect(attachments.resolveFileId(db, 'res_linked')).toBeNull();
  expect(read('res_linked')).toBeNull();
}, 120_000);

it('does not reinterpret a purged file alias as a resource with the same key', () => {
  const repo = host.ctx.vfsRepo.attachments;
  const create = (name: string) => {
    const blob = blobs().storeBlob(db, blobsDir, Buffer.from(name), 'video/mp4', null);
    return files().createFile(db, blob.hash, name, blob.size, 'video', 'video/mp4', blob.hash);
  };
  const original = create('original.mp4');
  const neighbor = create('neighbor.mp4');
  const key = neighbor.resourceId!;
  db.run('UPDATE files SET id = ?1 WHERE id = ?2', [key, original.id]);
  db.exec('CREATE TABLE IF NOT EXISTS __sync_id_aliases (table_name TEXT, remote_id TEXT, canonical_id TEXT)');
  db.run(`INSERT INTO __sync_id_aliases (table_name, remote_id, canonical_id)
    VALUES ('files', 'file_remote', 'att_middle'), ('files', 'att_middle', ?1),
           ('files', ?1, ?2)`, [key, neighbor.id]);
  const reference = host.ctx.vfsRepo.resources.createOrReuse(
    db, 'file', JSON.stringify({ id: key, name: 'original.mp4' }), key, 'files', null);
  const item = { type: 'file', sourceId: key, resourceId: original.resourceId, resourceHash: original.blobHash };
  const links = [
    ...[[], [{}], { refs: [] }, { references: [] }].map(data =>
      host.ctx.vfsRepo.resources.createOrReuse(db, 'file', JSON.stringify(data), key, 'files', null)),
    host.ctx.vfsRepo.resources.createOrReuse(db, 'file', JSON.stringify({ refs: [item] }), key, 'files', null),
    host.ctx.vfsRepo.resources.createOrReuse(db, 'file', JSON.stringify({ refs: [item], totalCount: 1 }), key, null, null),
  ];
  const upload = host.ctx.vfsRepo.resources.createOrReuse(db, 'file', '{"type":"upload"}', key, 'resources', null);
  for (const link of links) expect(repo.resolveFileId(db, link.resourceId)).toBe(key);
  expect(repo.resolveFileId(db, upload.resourceId)).toBe(neighbor.id);
  db.run(`INSERT INTO resources (id, hash, type, source_id, created_at, updated_at)
    VALUES ('res_wrapper', 'wrapper', 'file', ?1, 1, 1)`, [original.resourceId!]);
  db.run("INSERT INTO __sync_id_aliases (table_name, remote_id, canonical_id) VALUES ('resources', ?1, ?2)",
    [original.resourceId!, key]);
  expect(repo.resolveFileId(db, 'res_wrapper')).toBe(key);
  expect(repo.resolveFileId(db, reference.resourceId)).toBe(key);
  expect(repo.resolveFileId(db, 'file_remote')).toBe(key);
  files().deleteFile(db, key);
  expect(repo.resolveFileId(db, 'file_remote')).toBeNull();
  files().restoreFile(db, key);
  expect(repo.resolveFileId(db, 'file_remote')).toBe(key);
  files().deleteFile(db, key);
  const external = host.ctx.vfsRepo.resources.createOrReuseExternal(
    db, 'file', repo.computeHash(Buffer.from('saved file')), original.blobHash!, key, 'files', null);
  files().purgeFileWithConn(db, key, blobsDir);
  expect(repo.resolveFileId(db, 'file_remote')).toBeNull();
  expect(db.pluck('SELECT source_id FROM resources WHERE id = ?1', [external.resourceId])).toBe(key);
  expect(repo.resolveFileId(db, external.resourceId)).toBeNull();
  expect(repo.resolveFileId(db, 'att_middle')).toBeNull();
  expect(repo.resolveFileId(db, 'res_wrapper')).toBeNull();
  for (const link of links) {
    expect(repo.getById(db, link.resourceId, { resolveAlias: true })).toBeNull();
    expect(repo.resolveFileId(db, link.resourceId)).toBeNull();
    expect(files().getFileBlobHash!(db, link.resourceId)).toBeNull();
    expect(repo.getContent(db, blobsDir, link.resourceId)).toBeNull();
  }
  // Older clients retained the source key on the placeholder when purging.
  const saved = links[2]!.resourceId;
  db.run('UPDATE resources SET source_id = ?1 WHERE id = ?2', [key, saved]);
  db.run("INSERT INTO __sync_id_aliases (table_name, remote_id, canonical_id) VALUES ('resources', 'res_archived', ?1)", [saved]);
  for (const id of [saved, 'res_archived']) {
    expect(repo.resolveFileId(db, id)).toBeNull();
    expect(repo.getContent(db, blobsDir, id)).toBeNull();
  }
  db.exec('CREATE TABLE IF NOT EXISTS __sync_delete_versions (table_name TEXT, record_id TEXT)');
  db.run("INSERT INTO __sync_delete_versions (table_name, record_id) VALUES ('files', ?1)", [key]);
  db.run("DELETE FROM __change_log WHERE table_name = 'files' AND record_id = ?1", [key]);
  expect(repo.resolveFileId(db, saved)).toBeNull();
  expect(repo.resolveFileId(db, upload.resourceId)).toBe(neighbor.id);
  expect(repo.resolveFileId(db, reference.resourceId)).toBeNull();
  expect(repo.getContent(db, blobsDir, reference.resourceId)).toBeNull();
  expect(files().getFileBlobHash!(db, reference.resourceId)).toBeNull();
  expect(repo.resolveFileId(db, key)).toBe(neighbor.id);
  expect(files().getFileBlobHash!(db, neighbor.id)).toBe(neighbor.blobHash);
}, 120_000);

it('keeps a restored deletion separate from a live upload with the same key', () => {
  const { attachments, resources } = host.ctx.vfsRepo;
  const blob = blobs().storeBlob(db, blobsDir, Buffer.from('active'), 'video/mp4', null);
  const live = files().createFile(db, blob.hash, 'active.mp4', blob.size, 'video', 'video/mp4', blob.hash);
  const key = live.resourceId!;
  const saved = [[], [{}], { refs: [] }, { references: [] }].map(value =>
    resources.createOrReuse(db, 'file', JSON.stringify(value), key, 'files', null).resourceId);
  const explicit = resources.createOrReuse(db, 'file', '{"type":"upload"}', key, 'resources', null);
  const retain = (side: string, resolution: string, data: string) => db.run(
    `INSERT INTO __sync_conflicts (table_name, record_id, side, resolution, data_json, resolved_at)
      VALUES ('files', ?1, ?2, ?3, ?4, datetime('now'))`, [key, side, resolution, data]);
  retain('local', 'restored_pending', '{"operation":"UPDATE"}');
  retain('local', 'restored_pending', 'unknown');
  retain('cloud', 'restored_pending', '{"operation":"DELETE"}');
  retain('local', 'keep_cloud', '{"operation":"DELETE"}');
  for (const id of saved) expect(attachments.resolveFileId(db, id)).toBe(live.id);

  retain('local', 'restored_pending', '{"operation":"DELETE"}');
  for (const id of saved) {
    expect(attachments.resolveFileId(db, id)).toBeNull();
    expect(files().getFileBlobHash!(db, id)).toBeNull();
  }
  expect(attachments.resolveFileId(db, explicit.resourceId)).toBe(live.id);
  expect(attachments.resolveFileId(db, key)).toBe(live.id);
});

it('stops saved references at a removed file even when an old mapping points beyond it', () => {
  const { attachments, resources } = host.ctx.vfsRepo;
  const store = (name: string) => {
    const blob = blobs().storeBlob(db, blobsDir, Buffer.from(name), 'video/mp4', null);
    return files().createFile(db, blob.hash, name, blob.size, 'video', 'video/mp4', blob.hash);
  };
  const a = store('first.mp4');
  const b = store('other.mp4');
  const saved = resources.createOrReuseExternal(db, 'file', attachments.computeHash(Buffer.from('pinned')),
    a.blobHash!, a.id, 'files', null);
  db.exec('CREATE TABLE IF NOT EXISTS __sync_id_aliases (table_name TEXT, remote_id TEXT, canonical_id TEXT)');
  db.run(`INSERT INTO __sync_id_aliases (table_name, remote_id, canonical_id)
    VALUES ('files', 'att_early', ?1), ('files', ?1, ?2), ('resources', 'res_early', ?3),
           ('resources', 'res_prior', ?4), ('resources', ?4, ?5)`,
  [a.id, b.id, saved.resourceId, a.resourceId!, b.resourceId!]);
  const keys = [a.id, 'att_early', saved.resourceId, 'res_early', a.resourceId!, 'res_prior'];
  for (const key of keys) expect(attachments.resolveFileId(db, key)).toBe(a.id);
  files().deleteFile(db, a.id);
  files().purgeFileWithConn(db, a.id, blobsDir);
  for (const key of keys) {
    expect(attachments.resolveFileId(db, key)).toBeNull();
    expect(attachments.getById(db, key, { resolveAlias: true })).toBeNull();
    expect(files().getFileBlobHash!(db, key)).toBeNull();
    expect(attachments.getContent(db, blobsDir, key)).toBeNull();
  }
  expect(attachments.resolveFileId(db, b.resourceId!)).toBe(b.id);
  expect(files().getFileBlobHash!(db, b.id)).toBe(b.blobHash);
});

it('chooses the live source before other uploads sharing its resource', () => {
  const makeFile = (name: string) => {
    const blob = blobs().storeBlob(db, blobsDir, Buffer.from(name), 'video/mp4', null);
    return files().createFile(db, blob.hash, name, blob.size, 'video', 'video/mp4', blob.hash);
  };
  const older = makeFile('older.mp4');
  const source = makeFile('source.mp4');
  const resource = source.resourceId!;
  db.run('UPDATE files SET resource_id = ?1 WHERE id = ?2', [resource, older.id]);
  db.run('UPDATE resources SET source_id = ?1 WHERE id = ?2', [source.id, resource]);
  const repo = host.ctx.vfsRepo.attachments;
  const checkOwner = (file: typeof source) => {
    expect(repo.getById(db, resource, { resolveAlias: true })?.id).toBe(file.id);
    expect(repo.resolveFileId(db, resource)).toBe(file.id);
    expect(files().getFileBlobHash!(db, resource)).toBe(file.blobHash);
    expect(repo.getContent(db, blobsDir, resource)).toBe(Buffer.from(file.fileName).toString('base64'));
  };
  checkOwner(source);
  db.exec(`INSERT INTO folders(id, title, created_at, updated_at) VALUES ('fld_docs', 'Documents', 1, 1);
    INSERT INTO folders(id, title, parent_id, created_at, updated_at) VALUES ('fld_class', 'Class', 'fld_docs', 1, 1);`);
  db.run("DELETE FROM folder_items WHERE item_id = ?1", [source.id]);
  db.run(`INSERT INTO folder_items(id, folder_id, item_type, item_id, created_at)
    VALUES ('fi_source', 'fld_class', 'file', ?1, 1)`, [source.id]);
  db.run("UPDATE folders SET deleted_at = 'removed' WHERE id = 'fld_docs'");
  expect(repo.resolveFileId(db, source.id)).toBeNull();
  checkOwner(older);
  db.run("UPDATE folders SET deleted_at = NULL WHERE id = 'fld_docs'");
  checkOwner(source);
  db.run("UPDATE files SET status = 'expired' WHERE id = ?1", [older.id]);
  checkOwner(source);
  db.run("UPDATE files SET status = 'active' WHERE id = ?1", [older.id]);
  db.run("UPDATE files SET deleted_at = 'removed' WHERE id = ?1", [source.id]);
  checkOwner(older);
  expect(repo.resolveFileId(db, source.id)).toBeNull();
  db.run('UPDATE files SET deleted_at = NULL WHERE id = ?1', [source.id]);
  checkOwner(source);
}, 120_000);
