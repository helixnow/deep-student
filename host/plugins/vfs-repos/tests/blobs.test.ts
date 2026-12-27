import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { setVfsReposLocalRuntime, vfsReposLocalRuntime } from '../src/local-runtime.ts';
import { buildBlobPath, computeBlobHash } from '../repository/blobs.ts';

let root: string;
let blobsDir: string;
let storage: ReturnType<typeof createStorageService>;
let host: Awaited<ReturnType<typeof createTestHost>>;
let db: DatabaseHandle;
beforeEach(async () => {
  ({ root, storage } = await createVfsTestStorage('l11-blob-'));
  host = await createTestHost({ plugins: [plugin], provide: { storage, paths: pathsServiceDouble(), 'notes': notesServiceDouble(() => storage.database('vfs')) } });
  db = storage.database('vfs');
  blobsDir = join(storage.locations.activeDir, 'vfs_blobs');
}, 120_000);
afterEach(async () => {
  await host?.dispose();
  storage?.dispose();
  if (root) rmSync(root, { recursive: true, force: true });
}, 120_000);
const repo = () => host.ctx.vfsRepo.blobs;

describe('blob_repo.rs', { timeout: 120_000 }, () => {
  it('test_store_blob', () => {
    const data = Buffer.from('Hello, VFS Blob!');
    const blob = repo().storeBlob(db, blobsDir, data, 'text/plain', 'txt');
    expect(blob.hash.length).toBeGreaterThan(0);
    expect(blob.size).toBe(data.length);
    expect(blob.mimeType).toBe('text/plain');
    expect(blob.refCount).toBe(1);

    const filePath = join(blobsDir, blob.relativePath);
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath).equals(data)).toBe(true);
  });

  it('test_blob_dedup', () => {
    const data = Buffer.from('Same content');
    const blob1 = repo().storeBlob(db, blobsDir, data, null, null);
    expect(blob1.refCount).toBe(1);
    const blob2 = repo().storeBlob(db, blobsDir, data, null, null);
    expect(blob1.hash).toBe(blob2.hash);
    expect(blob2.refCount).toBe(2);
  });

  it('test_blob_dedup_different_extension_no_orphan', () => {
    const data = Buffer.from('Same content, different extension');
    const blob1 = repo().storeBlob(db, blobsDir, data, null, 'pdf');
    const blob2 = repo().storeBlob(db, blobsDir, data, null, 'bin');
    expect(blob1.hash).toBe(blob2.hash);
    expect(blob1.relativePath).toBe(blob2.relativePath);
    expect(blob2.refCount).toBe(2);

    const prefixDir = join(blobsDir, blob1.hash.slice(0, 2));
    const count = readdirSync(prefixDir).filter(name => name.startsWith(blob1.hash)).length;
    expect(count).toBe(1);
  });

  it('repairs same-size damage before adding a reference and preserves the registered path', () => {
    const data = Buffer.from('same file, another reference');
    const first = repo().storeBlob(db, blobsDir, data, null, 'txt');
    const file = join(blobsDir, first.relativePath);
    writeFileSync(file, Buffer.alloc(data.length));
    const second = repo().storeBlob(db, blobsDir, data, null, 'bin');
    expect(second).toMatchObject({ relativePath: first.relativePath, refCount: 2 });
    expect(readFileSync(file)).toEqual(data);
  });

  it('keeps the existing payload and reference on a failed repair or inconsistent upload', async () => {
    const data = Buffer.from('a registered recording');
    const blob = repo().storeBlob(db, blobsDir, data, null, 'mp4');
    const file = join(blobsDir, blob.relativePath);
    const damaged = Buffer.alloc(data.length);
    writeFileSync(file, damaged);
    await expect(repo().persistBlob(db, blobsDir, damaged, 'bin', blob.hash)).rejects.toThrow(/do not match/);
    const staged = repo().stageStream(blobsDir, [data], data.length);
    try {
      writeFileSync(staged.path!, damaged);
      await expect(repo().persistStagedBlob(db, blobsDir, staged, 'bin', blob.hash)).rejects.toThrow(/changed/);
      vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('rename failed'); });
      await expect(repo().persistBlob(db, blobsDir, data, 'bin', blob.hash)).rejects.toThrow(/rename failed/);
    } finally {
      vi.restoreAllMocks();
      staged.dispose();
    }
    expect(readFileSync(file)).toEqual(damaged);
    expect(repo().getBlob(db, blob.hash)?.refCount).toBe(1);
    expect(readdirSync(join(blobsDir, blob.hash.slice(0, 2)))).toHaveLength(1);
    await repo().persistBlob(db, blobsDir, data, 'bin', blob.hash);
    expect(readFileSync(file)).toEqual(data);
  });

  it('refuses to publish a repair if the registered path changes during verification', async () => {
    const data = Buffer.from('a document');
    const blob = repo().storeBlob(db, blobsDir, data, null, 'txt');
    const file = join(blobsDir, blob.relativePath);
    const damaged = Buffer.alloc(data.length);
    writeFileSync(file, damaged);
    const pending = repo().persistBlob(db, blobsDir, data, 'bin', blob.hash);
    const moved = blob.relativePath + '.moved';
    db.run('UPDATE blobs SET relative_path = ?1 WHERE hash = ?2', [moved, blob.hash]);
    await expect(pending).rejects.toThrow(/blob.reimport/);
    expect(readFileSync(file)).toEqual(damaged);
    expect(existsSync(join(blobsDir, moved))).toBe(false);
    expect(repo().getBlob(db, blob.hash)?.refCount).toBe(1);
  });

  it('never republishes a blob pending deletion', async () => {
    const data = Buffer.from('pending deletion');
    const blob = repo().storeBlob(db, blobsDir, data, null, 'txt');
    repo().decrementRef(db, blob.hash);
    repo().prepareBlobDeletion(db, blobsDir, repo().getBlob(db, blob.hash)!);
    await expect(repo().persistBlob(db, blobsDir, data, 'txt', blob.hash)).rejects.toThrow(/deletion_prepared/);
    expect(repo().getBlob(db, blob.hash)).toBeNull();
  });

  it.each(['replacement', 'redirect'])('checks the staged file after asynchronous hashing (%s)', async change => {
    const data = Buffer.from('recording to recover');
    const blob = repo().storeBlob(db, blobsDir, data, null, 'mp4');
    const file = join(blobsDir, blob.relativePath);
    rmSync(file);
    const staged = repo().stageStream(blobsDir, [data], data.length);
    const initial = staged.path!;
    const other = initial + '.other';
    writeFileSync(other, Buffer.alloc(data.length));
    const runtime = vfsReposLocalRuntime();
    setVfsReposLocalRuntime({
      ...runtime,
      async hashFile(path) {
        const hash = await runtime.hashFile!(path);
        if (change === 'replacement') fs.renameSync(other, initial);
        else staged.path = other;
        return hash;
      },
    });
    try {
      await expect(repo().persistStagedBlob(db, blobsDir, staged, 'mp4', blob.hash)).rejects.toThrow(/changed/);
      expect(existsSync(file)).toBe(false);
      expect(repo().getBlob(db, blob.hash)?.refCount).toBe(1);
    } finally {
      setVfsReposLocalRuntime(runtime);
      staged.path = initial;
      staged.dispose();
    }
  });

  it('only registers the repaired recording once and checks its identity at commit', async () => {
    const data = Buffer.from('a missing recording');
    const blob = repo().storeBlob(db, blobsDir, data, null, 'mp4');
    const target = join(blobsDir, blob.relativePath);
    for (const replace of [true, false]) {
      rmSync(target);
      const staged = repo().stageStream(blobsDir, [data], data.length);
      try {
        const verified = await repo().persistStagedBlob(db, blobsDir, staged, 'mp4');
        expect(verified).toBe(target);
        const commit = () => repo().storeStagedBlob(db, blobsDir, staged, null, 'mp4', verified);
        if (replace) {
          writeFileSync(target + '.other', Buffer.alloc(data.length));
          fs.renameSync(target + '.other', target);
          expect(commit).toThrow(/persisted_path/);
          expect(repo().getBlob(db, blob.hash)?.refCount).toBe(1);
        } else {
          expect(commit().refCount).toBe(2);
          expect(commit).toThrow(/consumed/);
          await expect(repo().persistStagedBlob(db, blobsDir, staged, 'mp4')).rejects.toThrow(/consumed/);
          expect(repo().getBlob(db, blob.hash)?.refCount).toBe(2);
        }
      } finally { staged.dispose(); }
    }
  });

  it('consumes the staged copy when registering verified, unchanged bytes', async () => {
    const data = Buffer.from('a complete recording');
    const blob = repo().storeBlob(db, blobsDir, data, null, 'mp4');
    const staged = repo().stageStream(blobsDir, [data], data.length);
    const verified = await repo().persistStagedBlob(db, blobsDir, staged, 'mp4');
    expect(repo().storeStagedBlob(db, blobsDir, staged, null, 'mp4', verified).refCount).toBe(2);
    expect(staged.path).toBeNull();
    expect(() => repo().storeStagedBlob(db, blobsDir, staged)).toThrow(/consumed/);
    await expect(repo().persistStagedBlob(db, blobsDir, staged, 'mp4')).rejects.toThrow(/consumed/);
    expect(repo().getBlob(db, blob.hash)?.refCount).toBe(2);
  });

  it('rejects altered staging bytes and a registration changed during a durable write', async () => {
    const data = Buffer.from('mobile recording');
    const blob = repo().storeBlob(db, blobsDir, data, null, 'mp4');
    const staged = repo().stageStream(blobsDir, [data], data.length);
    const runtime = vfsReposLocalRuntime();
    const write = vi.fn(async () => {
      db.run('UPDATE blobs SET relative_path = ?1 WHERE hash = ?2', [blob.relativePath + '.moved', blob.hash]);
    });
    setVfsReposLocalRuntime({ ...runtime, writeDurableFile: write });
    try {
      writeFileSync(staged.path!, Buffer.alloc(data.length));
      await expect(repo().persistStagedBlob(db, blobsDir, staged, 'mp4', blob.hash)).rejects.toThrow(/changed/);
      expect(write).not.toHaveBeenCalled();
      await expect(repo().persistBlob(db, blobsDir, data, 'mp4', blob.hash)).rejects.toThrow(/blob.reimport/);
      expect(write).toHaveBeenCalledOnce();
      expect(repo().getBlob(db, blob.hash)?.refCount).toBe(1);
    } finally {
      setVfsReposLocalRuntime(runtime);
      staged.dispose();
    }
  });

  it('allows fresh durable persistence with expectedHash before registration while rejecting concurrent deletion', async () => {
    const freshData = Buffer.from('fresh mobile textbook bytes');
    const freshHash = computeBlobHash(freshData);
    const runtime = vfsReposLocalRuntime();
    const written: string[] = [];
    setVfsReposLocalRuntime({
      ...runtime,
      writeDurableFile: async (target, payload) => {
        mkdirSync(join(target, '..'), { recursive: true });
        writeFileSync(target, payload);
        written.push(target);
      },
    });
    try {
      const persisted = await repo().persistBlob(db, blobsDir, freshData, 'pdf', freshHash);
      expect(persisted).toBeTruthy();
      expect(written).toEqual([persisted]);
      const registered = repo().storeBlob(db, blobsDir, freshData, 'application/pdf', 'pdf', persisted);
      setVfsReposLocalRuntime({
        ...runtime,
        writeDurableFile: async () => { db.run('DELETE FROM blobs WHERE hash = ?1', [registered.hash]); },
      });
      await expect(repo().persistBlob(db, blobsDir, freshData, 'pdf', registered.hash)).rejects.toThrow(/blob.reimport/);
    } finally {
      setVfsReposLocalRuntime(runtime);
    }
  });

  it('test_get_blob_path', () => {
    const data = Buffer.from('Test data');
    const blob = repo().storeBlob(db, blobsDir, data, null, 'dat');
    const path = repo().getBlobPath(db, blobsDir, blob.hash);
    expect(path).not.toBeNull();
    expect(path!.startsWith(blobsDir)).toBe(true);
    expect(existsSync(path!)).toBe(true);
  });

  it('test_ref_count_operations', () => {
    const blob = repo().storeBlob(db, blobsDir, Buffer.from('Test data'), null, null);
    expect(blob.refCount).toBe(1);
    expect(repo().incrementRef(db, blob.hash)).toBe(2);
    expect(repo().decrementRef(db, blob.hash)).toBe(1);
    expect(repo().decrementRef(db, blob.hash)).toBe(0);
    expect(repo().decrementRef(db, blob.hash)).toBe(0);
  });

  it('test_compute_hash', () => {
    const hash1 = computeBlobHash(Buffer.from('test'));
    const hash2 = computeBlobHash(Buffer.from('test'));
    const hash3 = computeBlobHash(Buffer.from('different'));
    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(hash3);
    expect(hash1).toHaveLength(64);
  });

  it('test_blob_path_structure', () => {
    const [relative, absolute] = buildBlobPath('/tmp/vfs_blobs', 'abcdef1234567890', 'pdf');
    expect(relative).toBe('ab/abcdef1234567890.pdf');
    expect(absolute).toBe(join('/tmp/vfs_blobs', 'ab/abcdef1234567890.pdf'));
  });

  it('deletion_prepare_failure_keeps_blob_metadata_and_file', () => {
    const blob = repo().storeBlob(db, blobsDir, Buffer.from('prepare failure'), null, null);
    repo().decrementRef(db, blob.hash);
    db.exec(`CREATE TRIGGER fail_blob_prepare
      BEFORE INSERT ON __file_deletion_journal
      WHEN NEW.target_kind = 'blob'
      BEGIN
        SELECT RAISE(FAIL, 'injected blob prepare failure');
      END;`);

    let message = '';
    try { repo().cleanupBlob(db, blobsDir, blob.hash); }
    catch (error) { message = String(error); }
    expect(message).toContain('injected blob prepare failure');
    expect(repo().blobExists(db, blob.hash)).toBe(true);
    expect(existsSync(join(blobsDir, blob.relativePath))).toBe(true);
  });

  it('recovers_blob_crash_after_prepare', () => {
    const blob = repo().storeBlob(db, blobsDir, Buffer.from('prepared crash'), null, null);
    repo().decrementRef(db, blob.hash);
    const current = repo().getBlob(db, blob.hash)!;
    const intent = repo().prepareBlobDeletion(db, blobsDir, current)!;

    expect(repo().blobExists(db, blob.hash)).toBe(false);
    expect(existsSync(join(blobsDir, blob.relativePath))).toBe(true);
    expect(repo().recoverPreparedBlobDeletions(db, blobsDir)).toBe(1);
    expect(existsSync(join(blobsDir, blob.relativePath))).toBe(false);
    const state = db.pluck<string>('SELECT state FROM __file_deletion_journal WHERE operation_id = ?1', [intent.operationId]);
    expect(state).toBe('ready');
  });

  it('blob_ready_outbox_failure_is_visible_and_recoverable', () => {
    const blob = repo().storeBlob(db, blobsDir, Buffer.from('outbox failure'), null, null);
    repo().decrementRef(db, blob.hash);
    db.exec(`CREATE TRIGGER fail_blob_outbox
      BEFORE INSERT ON __blob_deletion_queue
      BEGIN
        SELECT RAISE(FAIL, 'injected blob outbox failure');
      END;`);

    let message = '';
    try { repo().cleanupBlob(db, blobsDir, blob.hash); }
    catch (error) { message = String(error); }
    expect(message).toContain('injected blob outbox failure');
    expect(repo().blobExists(db, blob.hash)).toBe(false);
    expect(existsSync(join(blobsDir, blob.relativePath))).toBe(false);
    let state = db.pluck<string>(
      "SELECT state FROM __file_deletion_journal WHERE target_kind = 'blob' AND entity_key = ?1", [blob.hash]);
    expect(state).toBe('prepared');

    db.exec('DROP TRIGGER fail_blob_outbox');
    expect(repo().recoverPreparedBlobDeletions(db, blobsDir)).toBe(1);
    db.run('DELETE FROM __blob_deletion_queue WHERE hash = ?1', [blob.hash]);
    state = db.pluck<string>(
      "SELECT state FROM __file_deletion_journal WHERE target_kind = 'blob' AND entity_key = ?1", [blob.hash]);
    expect(state).toBe('published');
  });

  // X6-LP-0291: blob_repo.rs:330-341 rename failure has its own error log/message and removes the temp file.
  it('store_blob reports a failed final rename separately and leaves no temp file', () => {
    const data = Buffer.from('rename-collision');
    const hash = createHash('sha256').update(data).digest('hex');
    const finalPath = join(blobsDir, hash.slice(0, 2), `${hash}.txt`);
    mkdirSync(finalPath, { recursive: true });
    writeFileSync(join(finalPath, 'occupant'), 'x');
    expect(() => repo().storeBlob(db, blobsDir, data, 'text/plain', 'txt'))
      .toThrow('IO error: Failed to rename temp blob to final path:');
    expect(readdirSync(join(blobsDir, hash.slice(0, 2))).filter(name => name.endsWith('.tmp'))).toEqual([]);
    expect(repo().getBlob(db, hash)).toBeNull();
  });
});

describe('RF-W10-blob-path-containment', { timeout: 120_000 }, () => {
  const seedBlob = (hash: string, relativePath: string, refCount = 1) => db.run(
    `INSERT INTO blobs (hash, relative_path, size, mime_type, ref_count, created_at)
     VALUES (?1, ?2, 6, NULL, ?3, 1)`, [hash, relativePath, refCount]);
  const linkedDir = () => {
    const target = join(root, 'outside-dir');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'x.bin'), 'secret');
    mkdirSync(blobsDir, { recursive: true });
    symlinkSync(target, join(blobsDir, 'ln'), 'dir');
    return target;
  };

  it('getBlobPath does not resolve a synced relative_path that leaves vfs_blobs', () => {
    mkdirSync(blobsDir, { recursive: true });
    writeFileSync(join(blobsDir, '..', 'outside.txt'), 'secret');
    const absolute = join(root, 'absolute.txt');
    writeFileSync(absolute, 'secret');
    linkedDir();
    const unsafe: Array<[string, string]> = [
      ['up', '../outside.txt'],
      ['nested-up', 'ab/../../outside.txt'],
      ['backslash-up', '..\\outside.txt'],
      ['absolute', absolute],
      ['drive', 'C:\\Windows\\win.ini'],
      ['unc', '\\\\server\\share\\x.bin'],
      ['linked-parent', 'ln/x.bin'],
    ];
    for (const [hash, relativePath] of unsafe) seedBlob(hash, relativePath);
    for (const [hash] of unsafe) expect(repo().getBlobPath(db, blobsDir, hash), hash).toBeNull();

    const blob = repo().storeBlob(db, blobsDir, Buffer.from('inside'), null, 'bin');
    expect(repo().getBlobPath(db, blobsDir, blob.hash)).toBe(join(blobsDir, blob.relativePath));
  });

  it('storeBlob refuses to write through an escaping or symlinked relative_path from an existing row', () => {
    const target = linkedDir();
    const escaping = Buffer.from('escaping payload');
    const escapingHash = computeBlobHash(escaping);
    seedBlob(escapingHash, '../escaped.bin');
    expect(() => repo().storeBlob(db, blobsDir, escaping, null, 'bin'))
      .toThrow("Failed to parse path '../escaped.bin'");
    expect(existsSync(join(blobsDir, '..', 'escaped.bin'))).toBe(false);

    const linked = Buffer.from('linked payload');
    const linkedHash = computeBlobHash(linked);
    seedBlob(linkedHash, 'ln/payload.bin');
    expect(() => repo().storeBlob(db, blobsDir, linked, null, 'bin'))
      .toThrow("Failed to parse path 'ln/payload.bin'");
    expect(readdirSync(target)).toEqual(['x.bin']);
    expect(repo().getBlob(db, escapingHash)!.refCount).toBe(1);
    expect(repo().getBlob(db, linkedHash)!.refCount).toBe(1);
  });

  it('cleanupBlob does not delete through a symlinked directory under vfs_blobs', () => {
    const target = linkedDir();
    seedBlob('linked', 'ln/x.bin', 0);
    expect(() => repo().cleanupBlob(db, blobsDir, 'linked')).toThrow("Failed to parse path 'ln/x.bin'");
    expect(readFileSync(join(target, 'x.bin'), 'utf8')).toBe('secret');
    expect(repo().blobExists(db, 'linked')).toBe(true);
  });

  it('a final path component that is a symlink must resolve inside vfs_blobs', () => {
    const outside = join(root, 'outside-leaf.bin');
    writeFileSync(outside, 'secret');
    mkdirSync(join(blobsDir, 'ab'), { recursive: true });
    symlinkSync(outside, join(blobsDir, 'ab', 'leaf.bin'), 'file');
    symlinkSync(join(root, 'missing-leaf.bin'), join(blobsDir, 'ab', 'dangling.bin'), 'file');
    writeFileSync(join(blobsDir, 'ab', 'real.bin'), 'inside');
    symlinkSync(join(blobsDir, 'ab', 'real.bin'), join(blobsDir, 'ab', 'alias.bin'), 'file');
    seedBlob('leaf', 'ab/leaf.bin');
    seedBlob('dangling', 'ab/dangling.bin');
    seedBlob('alias', 'ab/alias.bin');

    expect(repo().getBlobPath(db, blobsDir, 'leaf')).toBeNull();
    expect(repo().resolveBlobPath(blobsDir, 'ab/leaf.bin')).toBeNull();
    expect(repo().getBlobPath(db, blobsDir, 'dangling')).toBeNull();
    expect(repo().getBlobPath(db, blobsDir, 'alias')).toBe(join(blobsDir, 'ab', 'alias.bin'));
    expect(repo().resolveBlobPath(blobsDir, 'ab/not-yet.bin')).toBe(join(blobsDir, 'ab', 'not-yet.bin'));

    const payload = Buffer.from('secret');
    const payloadHash = computeBlobHash(payload);
    seedBlob(payloadHash, 'ab/leaf.bin');
    expect(() => repo().storeBlob(db, blobsDir, payload, null, 'bin'))
      .toThrow("Failed to parse path 'ab/leaf.bin'");
    expect(repo().getBlob(db, payloadHash)!.refCount).toBe(1);

    db.run('UPDATE blobs SET ref_count = 0 WHERE hash = ?1', ['leaf']);
    expect(() => repo().cleanupBlob(db, blobsDir, 'leaf')).toThrow("Failed to parse path 'ab/leaf.bin'");
    expect(readFileSync(outside, 'utf8')).toBe('secret');
    expect(fs.lstatSync(join(blobsDir, 'ab', 'leaf.bin')).isSymbolicLink()).toBe(true);
    expect(repo().blobExists(db, 'leaf')).toBe(true);
  });
});

describe('blob renames go through the W07 retry helper (RF-W07-windows-rename-retry)', { timeout: 120_000 }, () => {
  const realPlatform = process.platform;
  const setPlatform = (platform: NodeJS.Platform) =>
    Object.defineProperty(process, 'platform', { value: platform, configurable: true, enumerable: true, writable: false });
  /** The first `failures` renames throw `code`, later ones rename for real. */
  const flakyRename = (code: string, failures: number) => {
    const real = fs.renameSync;
    let calls = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      calls += 1;
      if (calls <= failures) throw Object.assign(new Error(`${code}: rename`), { code, syscall: 'rename' });
      real(from, to);
    });
    return () => calls;
  };
  afterEach(() => {
    setPlatform(realPlatform);
    vi.restoreAllMocks();
  });

  it('on win32 a briefly held target no longer fails storeBlob, storeStagedBlob or cleanupBlob', () => {
    setPlatform('win32');
    let calls = flakyRename('EPERM', 2);
    const bytes = repo().storeBlob(db, blobsDir, Buffer.from('held temp target'), null, 'bin');
    expect(calls()).toBe(3);
    expect(readFileSync(join(blobsDir, bytes.relativePath), 'utf8')).toBe('held temp target');
    vi.restoreAllMocks();

    const staged = repo().stageStream(blobsDir, [Buffer.from('held staged target')], 1024);
    calls = flakyRename('EBUSY', 1);
    const fromStage = repo().storeStagedBlob(db, blobsDir, staged, null, 'bin');
    expect(calls()).toBe(2);
    expect(readFileSync(join(blobsDir, fromStage.relativePath), 'utf8')).toBe('held staged target');
    vi.restoreAllMocks();

    repo().decrementRef(db, bytes.hash);
    calls = flakyRename('EACCES', 1);
    expect(repo().cleanupBlob(db, blobsDir, bytes.hash)).toBe(true);
    expect(calls()).toBe(2);
    expect(existsSync(join(blobsDir, bytes.relativePath))).toBe(false);
  });

  it('elsewhere a rename error still fails on the first attempt, like Rust', () => {
    setPlatform('linux');
    const calls = flakyRename('EPERM', 1);
    expect(() => repo().storeBlob(db, blobsDir, Buffer.from('linux temp target'), null, 'bin'))
      .toThrow('Failed to rename temp blob to final path');
    expect(calls()).toBe(1);
  });
});
