import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestHost } from '../../../kernel/testing.ts';
import { notesServiceDouble } from './support/notes-service.ts';
import { pathsServiceDouble } from './support/paths-service.ts';
import { createVfsTestStorage } from './support/vfs-test-storage.ts';
import type { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import plugin from '../index.ts';
import { computeBlobHash } from '../repository/blobs.ts';
import { setVfsReposLocalRuntime, vfsReposLocalRuntime } from '../src/local-runtime.ts';
import { nodeVfsReposLocalRuntime } from '../src/local-runtime.node.ts';

let root: string;
let blobsDir: string;
let storage: ReturnType<typeof createStorageService>;
let host: Awaited<ReturnType<typeof createTestHost>>;
let db: DatabaseHandle;

beforeEach(async () => {
  ({ root, storage } = await createVfsTestStorage('l11-blob-gc-'));
  host = await createTestHost({
    plugins: [plugin],
    provide: {
      storage,
      paths: pathsServiceDouble(),
      notes: notesServiceDouble(() => storage.database('vfs')),
    },
  });
  db = storage.database('vfs');
  blobsDir = join(storage.locations.activeDir, 'vfs_blobs');
}, 120_000);

afterEach(async () => {
  setVfsReposLocalRuntime(nodeVfsReposLocalRuntime);
  vi.restoreAllMocks();
  await host?.dispose();
  storage?.dispose();
  if (root) rmSync(root, { recursive: true, force: true });
}, 120_000);

const blobs = () => host.ctx.vfsRepo.blobs;
const files = () => host.ctx.vfsRepo.files;

describe('PR-18-1 & PR-18-2: VFS blob GC race, streaming >2 GiB, and ref leaks', { timeout: 120_000 }, () => {
  it('removeUnregisteredBlobFile skips .deleting-* quarantine files and .tmp files', () => {
    const payload = Buffer.from('quarantine-protected-blob');
    const hash = computeBlobHash(payload);
    const prefixDir = join(blobsDir, hash.slice(0, 2));
    mkdirSync(prefixDir, { recursive: true });

    const orphanPath = join(prefixDir, `${hash}.bin`);
    const tmpPath = join(prefixDir, `${hash}.abc12345.tmp`);
    const quarantinePath = join(prefixDir, `${hash}.bin.deleting-op-1234`);
    writeFileSync(orphanPath, payload);
    writeFileSync(tmpPath, payload);
    writeFileSync(quarantinePath, payload);

    expect(blobs().removeUnregisteredBlobFile(db, blobsDir, hash)).toBe(true);
    expect(existsSync(orphanPath)).toBe(false);
    expect(existsSync(tmpPath)).toBe(true);
    expect(existsSync(quarantinePath)).toBe(true);

    // Calling again when only .tmp and .deleting-* remain returns false and leaves both untouched.
    expect(blobs().removeUnregisteredBlobFile(db, blobsDir, hash)).toBe(false);
    expect(existsSync(tmpPath)).toBe(true);
    expect(existsSync(quarantinePath)).toBe(true);
  });

  it('removeUnregisteredBlobFile respects in-flight hash guard during concurrent persistBlob', async () => {
    const payload = Buffer.from('concurrent-upload-protected');
    const hash = computeBlobHash(payload);
    const prefixDir = join(blobsDir, hash.slice(0, 2));
    mkdirSync(prefixDir, { recursive: true });
    const targetPath = join(prefixDir, `${hash}.bin`);
    writeFileSync(targetPath, payload);

    let removedWhileInFlight: boolean | null = null;
    const baseRuntime = vfsReposLocalRuntime();
    setVfsReposLocalRuntime({
      ...baseRuntime,
      async writeDurableFile(_target, _bytes, _sha256) {
        removedWhileInFlight = blobs().removeUnregisteredBlobFile(db, blobsDir, hash);
      },
    });

    await blobs().persistBlob(db, blobsDir, payload, 'bin');
    expect(removedWhileInFlight).toBe(false);
    expect(existsSync(targetPath)).toBe(true);
  });

  it('streaming computeFileHash during cleanupBlob works without calling readFile', () => {
    // Store multi-chunk (>256 KiB) blob so chunked hashing exercises multiple read iterations.
    const data = Buffer.alloc(300 * 1024, 0x42);
    const stored = blobs().storeBlob(db, blobsDir, data, 'video/mp4', 'mp4');
    blobs().decrementRef(db, stored.hash);

    const baseRuntime = vfsReposLocalRuntime();
    const readFileSpy = vi.fn(() => {
      throw Object.assign(new Error('File size is greater than 2 GiB'), { code: 'ERR_FS_FILE_TOO_LARGE' });
    });
    const openReadSpy = vi.fn((filePath: string) => baseRuntime.openRead(filePath));
    setVfsReposLocalRuntime({
      ...baseRuntime,
      readFile: readFileSpy,
      openRead: openReadSpy,
    });

    expect(blobs().cleanupBlob(db, blobsDir, stored.hash)).toBe(true);
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(openReadSpy).toHaveBeenCalled();
    expect(existsSync(join(blobsDir, stored.relativePath))).toBe(false);
  });

  it('stageStream reuses a single openWrite handle across chunks without calling appendFile', () => {
    const baseRuntime = vfsReposLocalRuntime();
    const appendSpy = vi.fn();
    const openWriteSpy = vi.fn((filePath: string) => baseRuntime.openWrite(filePath));
    setVfsReposLocalRuntime({
      ...baseRuntime,
      appendFile: appendSpy,
      openWrite: openWriteSpy,
    });

    const chunks = [Buffer.from('chunk-1-'), Buffer.from('chunk-2-'), Buffer.from('chunk-3')];
    const staged = blobs().stageStream(blobsDir, chunks, 1024);
    try {
      expect(appendSpy).not.toHaveBeenCalled();
      expect(openWriteSpy).toHaveBeenCalledTimes(1);
      expect(staged.size).toBe(23);
      expect(staged.hash).toBe(computeBlobHash(Buffer.from('chunk-1-chunk-2-chunk-3')));
    } finally {
      staged.dispose();
    }
  });

  it('cleanupUnreferenced continues past a failing blob without poison-pilling remaining GC queue', () => {
    const poisonData = Buffer.from('poison-blob-content');
    const healthyData = Buffer.from('healthy-blob-content');
    const poison = blobs().storeBlob(db, blobsDir, poisonData, 'application/octet-stream', 'bin');
    const healthy = blobs().storeBlob(db, blobsDir, healthyData, 'application/octet-stream', 'bin');
    blobs().decrementRef(db, poison.hash);
    blobs().decrementRef(db, healthy.hash);

    const poisonAbs = join(blobsDir, poison.relativePath);
    const baseRuntime = vfsReposLocalRuntime();
    setVfsReposLocalRuntime({
      ...baseRuntime,
      openRead: (filePath: string) => {
        if (filePath === poisonAbs) {
          throw new Error('simulated corrupt/unreadable >2GiB blob');
        }
        return baseRuntime.openRead(filePath);
      },
    });

    const cleaned = blobs().cleanupUnreferenced(db, blobsDir);
    expect(cleaned).toBe(1);
    expect(blobs().blobExists(db, healthy.hash)).toBe(false);
    expect(existsSync(join(blobsDir, healthy.relativePath))).toBe(false);
    // Poison blob stays recorded for future retry without blocking healthy GC.
    expect(blobs().blobExists(db, poison.hash)).toBe(true);
  });

  it('replaceFileContentWithConn decrements and clears old preview_json and compressed_blob_hash', () => {
    const origBlob = blobs().storeBlob(db, blobsDir, Buffer.from('original-pdf'), 'application/pdf', 'pdf');
    const compressedBlob = blobs().storeBlob(db, blobsDir, Buffer.from('compressed-img'), 'image/webp', 'webp');
    const pageBlob = blobs().storeBlob(db, blobsDir, Buffer.from('page-0-raw'), 'image/png', 'png');
    const pageCompressedBlob = blobs().storeBlob(db, blobsDir, Buffer.from('page-0-webp'), 'image/webp', 'webp');
    const newBlob = blobs().storeBlob(db, blobsDir, Buffer.from('updated-pdf'), 'application/pdf', 'pdf');

    const previewJson = JSON.stringify({
      pages: [{
        pageIndex: 0,
        blobHash: pageBlob.hash,
        compressedBlobHash: pageCompressedBlob.hash,
        width: 800,
        height: 600,
        mimeType: 'image/png',
      }],
      renderDpi: 150,
      totalPages: 1,
      renderedAt: new Date().toISOString(),
    });

    const created = files().createFile(
      db, origBlob.hash, 'doc.pdf', origBlob.size, 'document', 'application/pdf', origBlob.hash, null,
    );
    db.run(
      'UPDATE files SET preview_json = ?1, compressed_blob_hash = ?2 WHERE id = ?3',
      [previewJson, compressedBlob.hash, created.id],
    );

    const outcome = files().replaceFileContentWithConn(db, created.id, {
      sha256: newBlob.hash,
      size: newBlob.size,
      blobHash: newBlob.hash,
      extractedText: 'updated text',
      pageCount: 1,
      ocrPagesJson: null,
    });

    expect(outcome.file.previewJson).toBeUndefined();
    expect(outcome.file.compressedBlobHash).toBeUndefined();
    expect(blobs().getBlob(db, origBlob.hash)!.refCount).toBe(0);
    expect(blobs().getBlob(db, compressedBlob.hash)!.refCount).toBe(0);
    expect(blobs().getBlob(db, pageBlob.hash)!.refCount).toBe(0);
    expect(blobs().getBlob(db, pageCompressedBlob.hash)!.refCount).toBe(0);
    expect(blobs().getBlob(db, newBlob.hash)!.refCount).toBe(1);
  });

  it('attachment upload dedup conflict decrements extra blob ref_count cleanly', async () => {
    // >1 MiB payload forces storeExternal (which increments blobs.ref_count).
    const payload = Buffer.alloc(1024 * 1024 + 64, 0x61);
    const first = await host.ctx.vfsRepo.attachments.uploadBytesWithConn(
      db,
      blobsDir,
      { name: 'large.txt', mimeType: 'text/plain', base64Content: '' },
      payload,
    );
    expect(first.isNew).toBe(true);
    const hash = first.attachment.blobHash!;
    expect(blobs().getBlob(db, hash)!.refCount).toBe(1);

    // Force a dedup conflict after storeExternal by clearing content_hash on the existing row
    // while keeping sha256 intact (mirrors a row created via files.createFile/textbooks).
    db.run('UPDATE files SET content_hash = NULL WHERE id = ?1', [first.sourceId]);

    const second = await host.ctx.vfsRepo.attachments.uploadBytesWithConn(
      db,
      blobsDir,
      { name: 'large-copy.txt', mimeType: 'text/plain', base64Content: '' },
      payload,
    );
    expect(second.isNew).toBe(false);
    expect(second.sourceId).toBe(first.sourceId);
    // ref_count must remain 1 (NOT leaked to 2!).
    expect(blobs().getBlob(db, hash)!.refCount).toBe(1);
  });
});
