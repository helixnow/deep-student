import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { VfsDatabase } from '../../vfs/api.ts';
import media from '../index.ts';
import { unusedStorage } from './helpers/storage-double.ts';

function settings() {
  return { get: () => null, save: () => undefined };
}

const testPaths = { appDataDir: process.cwd() };

function database(
  dir: string,
  query: (sql: string) => string | null | undefined,
): VfsDatabase {
  return {
    getConnSafe: () => ({
      // This fixture models a database without optional placement or alias tables.
      pluck: (sql: string) => sql.includes('FROM sqlite_master') ? 0 : query(sql),
    }) as unknown as SqlExecutor,
    blobsDir: () => dir,
  } as unknown as VfsDatabase;
}

function failingDatabase(detail: string): VfsDatabase {
  return {
    getConnSafe: () => { throw new Error(detail); },
    blobsDir: () => '/nonexistent',
  } as unknown as VfsDatabase;
}

it('vfs_get_file_blob_path returns the on-disk blob for a files row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-vfs-blob-'));
  const blobsDir = join(dir, 'vfs_blobs');
  mkdirSync(join(blobsDir, 'ab'), { recursive: true });
  writeFileSync(join(blobsDir, 'ab', 'abcdef.pdf'), 'pdf');
  const vfsDatabase = database(blobsDir, sql =>
    sql.includes('FROM files') ? 'abcdef' : 'ab/abcdef.pdf');
  const host = await createTestHost({ plugins: [media], provide: { storage: unusedStorage(), settings: settings(), paths: testPaths, vfsDatabase } });
  try {
    expect(await host.invoke('vfs_get_file_blob_path', { id: 'file-1' }))
      .toBe(join(blobsDir, 'ab', 'abcdef.pdf'));
  } finally {
    await host.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('vfs_get_file_blob_path returns null for missing rows, hashes and files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-vfs-blob-'));
  const host = await createTestHost({
    plugins: [media],
    provide: { storage: unusedStorage(), settings: settings(), paths: testPaths, vfsDatabase: database(dir, sql =>
      sql.includes('FROM files') ? null : undefined) },
  });
  try {
    expect(await host.invoke('vfs_get_file_blob_path', { id: 'missing' })).toBeNull();
  } finally {
    await host.dispose();
    rmSync(dir, { recursive: true, force: true });
  }

  const nullHash = await createTestHost({
    plugins: [media],
    provide: { storage: unusedStorage(), settings: settings(), paths: testPaths, vfsDatabase: database(dir, () => null) },
  });
  try {
    expect(await nullHash.invoke('vfs_get_file_blob_path', { id: 'file-1' })).toBeNull();
  } finally { await nullHash.dispose(); }

  const missingBlobRow = await createTestHost({
    plugins: [media],
    provide: { storage: unusedStorage(), settings: settings(), paths: testPaths, vfsDatabase: database(dir, sql =>
      sql.includes('FROM files') ? 'abcdef' : undefined) },
  });
  try {
    expect(await missingBlobRow.invoke('vfs_get_file_blob_path', { id: 'file-1' })).toBeNull();
  } finally { await missingBlobRow.dispose(); }

  // blob 行存在但磁盘文件已被清理。
  const missingFile = await createTestHost({
    plugins: [media],
    provide: { storage: unusedStorage(), settings: settings(), paths: testPaths, vfsDatabase: database(dir, sql =>
      sql.includes('FROM files') ? 'abcdef' : 'ab/abcdef.pdf') },
  });
  try {
    expect(await missingFile.invoke('vfs_get_file_blob_path', { id: 'file-1' })).toBeNull();
  } finally {
    await missingFile.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('vfs_get_file_blob_path maps VFS configuration and query failures', async () => {
  const noDatabase = await createTestHost({ plugins: [media], provide: { storage: unusedStorage(), settings: settings(), paths: testPaths } });
  try {
    await expect(noDatabase.invoke('vfs_get_file_blob_path', { id: 'file-1' })).rejects.toEqual({
      error_type: 'Configuration', message: 'VFS database not configured', details: null,
    });
  } finally { await noDatabase.dispose(); }

  const noConn = await createTestHost({
    plugins: [media],
    provide: { storage: unusedStorage(), settings: settings(), paths: testPaths, vfsDatabase: failingDatabase('boom') },
  });
  try {
    await expect(noConn.invoke('vfs_get_file_blob_path', { id: 'file-1' })).rejects.toEqual({
      error_type: 'Database', message: '获取 VFS 连接失败: boom', details: null,
    });
  } finally { await noConn.dispose(); }

  const schemaQuery = await createTestHost({
    plugins: [media],
    provide: {
      storage: unusedStorage(), settings: settings(), paths: testPaths,
      vfsDatabase: {
        getConnSafe: () => ({
          pluck: (sql: string) => {
            if (sql.includes('FROM sqlite_master')) throw new Error('schema unavailable');
            throw new Error('unexpected query');
          },
        }) as unknown as SqlExecutor,
        blobsDir: () => testPaths.appDataDir,
      } as unknown as VfsDatabase,
    },
  });
  try {
    await expect(schemaQuery.invoke('vfs_get_file_blob_path', { id: 'file-1' })).rejects.toEqual({
      error_type: 'Database', message: '查询 blob_hash 失败: 检查快照表是否存在失败: schema unavailable', details: null,
    });
  } finally { await schemaQuery.dispose(); }

  const fileQuery = await createTestHost({
    plugins: [media],
    provide: {
      storage: unusedStorage(), settings: settings(), paths: testPaths,
      vfsDatabase: database(testPaths.appDataDir, sql => {
        if (sql.includes('FROM files')) throw new Error('files broken');
        throw new Error('unexpected query');
      }),
    },
  });
  try {
    await expect(fileQuery.invoke('vfs_get_file_blob_path', { id: 'file-1' })).rejects.toEqual({
      error_type: 'Database', message: '查询 blob_hash 失败: files broken', details: null,
    });
  } finally { await fileQuery.dispose(); }

  const blobQuery = await createTestHost({
    plugins: [media],
    provide: {
      storage: unusedStorage(), settings: settings(), paths: testPaths,
      vfsDatabase: database(testPaths.appDataDir, sql => {
        if (sql.includes('FROM files')) return 'abcdef';
        if (sql.includes('FROM blobs')) throw new Error('blobs broken');
        throw new Error('unexpected query');
      }),
    },
  });
  try {
    await expect(blobQuery.invoke('vfs_get_file_blob_path', { id: 'file-1' })).rejects.toEqual({
      error_type: 'Database', message: '查询 blob 路径失败: blobs broken', details: null,
    });
  } finally { await blobQuery.dispose(); }
});

it('RF-W04-blob-relative-path-escape: vfs_get_file_blob_path never hands out a path outside vfs_blobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-vfs-blob-'));
  const blobsDir = join(dir, 'vfs_blobs');
  mkdirSync(join(blobsDir, 'ab'), { recursive: true });
  const outside = join(dir, 'outside.pdf');
  writeFileSync(outside, 'secret');
  const relativePaths = ['../outside.pdf', outside];
  if (process.platform !== 'win32') {
    symlinkSync(outside, join(blobsDir, 'ab', 'link.pdf'));
    relativePaths.push('ab/link.pdf');
  }
  try {
    for (const relativePath of relativePaths) {
      const host = await createTestHost({
        plugins: [media],
        provide: { storage: unusedStorage(), settings: settings(), paths: testPaths, vfsDatabase: database(blobsDir, sql =>
          sql.includes('FROM files') ? 'abcdef' : relativePath) },
      });
      try {
        expect(await host.invoke('vfs_get_file_blob_path', { id: 'file-1' }), relativePath).toBeNull();
      } finally { await host.dispose(); }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('distinguishes a missing files table from a missing blobs table', async () => {
  const root = mkdtempSync(join(tmpdir(), 'media-lookup-'));
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  try {
    const conn = storage.openFile(join(root, 'lookup.db'));
    const vfsDatabase = { getConnSafe: () => conn, blobsDir: () => root } as unknown as VfsDatabase;
    const host = await createTestHost({ plugins: [media], provide: {
      storage, settings: settings(), paths: { appDataDir: root }, vfsDatabase,
    } });
    try {
      const lookup = () => host.invoke('vfs_get_file_blob_path', { id: 'file-1' });
      await expect(lookup()).rejects.toEqual({
        error_type: 'Database', message: '查询 blob_hash 失败: no such table: files', details: null,
      });
      conn.exec(`
        CREATE TABLE files (id TEXT PRIMARY KEY, blob_hash TEXT, resource_id TEXT, deleted_at INTEGER, status TEXT);
        CREATE TABLE resources (id TEXT PRIMARY KEY, deleted_at INTEGER);
        INSERT INTO files VALUES ('file-1', 'abcdef', NULL, NULL, 'active');
      `);
      await expect(lookup()).rejects.toEqual({
        error_type: 'Database', message: '查询 blob 路径失败: no such table: blobs', details: null,
      });
    } finally { await host.dispose(); }
  } finally {
    storage.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

it('resolves uploaded and referenced videos by live file, resource and synced IDs without modifying the database', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vfs-video-'));
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  try {
    const report = await storage.migrations.runAll();
    expect(report.success, report.error ?? '').toBe(true);
    const conn = storage.database('vfs');
    const blobsDir = join(root, 'vfs_blobs');
    const path = join(blobsDir, 'ab', 'video.mp4');
    mkdirSync(join(blobsDir, 'ab'), { recursive: true });
    writeFileSync(path, 'video');
    conn.exec(`
      INSERT INTO blobs (hash, relative_path, size, mime_type, ref_count, created_at)
        VALUES ('abc', 'ab/video.mp4', 5, 'video/mp4', 1, 1);
      INSERT INTO resources (id, hash, type, source_id, created_at, updated_at)
        VALUES ('res_upload', 'upload', 'file', 'att_video', 1, 1),
               ('res_direct', 'direct', 'file', 'att_video', 1, 1),
               ('res_reference', 'reference', 'file', 'res_upload', 1, 1),
               ('res_historical', 'old', 'file', 'att_old', 1, 1);
      INSERT INTO files (id, resource_id, blob_hash, sha256, file_name, size, mime_type, type, created_at, updated_at)
        VALUES ('att_video', 'res_upload', 'abc', 'abc', 'lecture.mp4', 5, 'video/mp4', 'video', '1', '1');
      CREATE TABLE IF NOT EXISTS __sync_id_aliases (table_name TEXT, remote_id TEXT, canonical_id TEXT);
      INSERT INTO __sync_id_aliases (table_name, remote_id, canonical_id)
        VALUES ('files', 'att_old', 'file_earlier'), ('files', 'file_earlier', 'att_video'),
               ('resources', 'res_old', 'res_reference'), ('resources', 'res_missing', 'res_removed');
    `);
    const vfsDatabase = { getConnSafe: () => conn, blobsDir: () => blobsDir } as unknown as VfsDatabase;
    const host = await createTestHost({ plugins: [media], provide: {
      storage, settings: settings(), paths: { appDataDir: root }, vfsDatabase,
    } });
    try {
      const resolve = (id: string) => host.invoke('vfs_get_file_blob_path', { id });
      const changes = conn.pluck('SELECT total_changes()');
      for (const id of ['att_video', 'res_upload', 'res_direct', 'res_reference', 'res_historical', 'att_old', 'res_old']) {
        expect(await resolve(id), id).toBe(path);
      }
      expect(await resolve('res_missing')).toBeNull();
      expect(conn.pluck('SELECT total_changes()')).toBe(changes);
      conn.run("UPDATE resources SET deleted_at = 1 WHERE id = 'res_reference'");
      expect(await resolve('res_old')).toBeNull();
      expect(await resolve('res_upload')).toBe(path);
      conn.run("UPDATE blobs SET relative_path = '../outside.mp4' WHERE hash = 'abc'");
      writeFileSync(join(root, 'outside.mp4'), 'outside');
      expect(await resolve('res_historical')).toBeNull();
    } finally { await host.dispose(); }
  } finally {
    storage.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
