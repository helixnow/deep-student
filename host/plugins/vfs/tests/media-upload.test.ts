import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import pathsPlugin from '../../../platform/paths/index.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { append, beginIn, maxBytesForName, StagedFile, STAGED_UPLOAD_MEDIA_MAX_BYTES } from '../../../platform/storage/staged-upload.ts';
import notesPlugin from '../../notes/index.ts';
import indexPlugin from '../../vfs-index/index.ts';
import reposPlugin from '../../vfs-repos/index.ts';
import type { DstuExportResult, DstuNode } from '../api.ts';
import plugin from '../index.ts';
import { stageMediaBlob } from '../src/media-upload.ts';
import { directoryMimeTypeFromName } from '../src/tools/directory-import.ts';
import type { DstuUploadPort } from '../src/tools/dstu-executor.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-media-'));
const staging = path.join(root, 'uploads');
const storage = createStorageService({ baseDir: root, dataLocalDir: root });
let host: TestHost;
let blobs: string;
let port: DstuUploadPort;

beforeAll(async () => {
  const result = await storage.migrations.runAll();
  expect(result.success, result.error ?? '').toBe(true);
  host = await createTestHost({
    plugins: [pathsPlugin, notesPlugin, reposPlugin, indexPlugin, plugin],
    app: { dataDir: root },
    shell: op => {
      if (op === 'app.pdfStreamAllowedDirs') return [];
      throw new Error(`Unexpected shell request: ${op}`);
    },
    provide: { storage, settings: { get: () => null }, memoryConfig: { get: () => null, set: () => undefined } },
  });
  blobs = host.ctx.vfsDatabase.blobsDir();
  port = host.ctx.get('dstuUpload') as DstuUploadPort;
}, 120_000);

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of [staging, path.join(blobs, '.staging')]) {
    if (fs.existsSync(dir)) expect(fs.readdirSync(dir)).toEqual([]);
  }
});

afterAll(async () => {
  await host?.dispose();
  storage.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

function stage(name: string, bytes: Buffer) {
  const id = beginIn(staging, name, bytes.length, maxBytesForName(name));
  append(id, 0, bytes);
  return id;
}

const create = (name: string, stagedUploadId: string, metadata: Record<string, unknown>) =>
  host.invoke<DstuNode>('dstu_create', { path: '/', options: { type: 'file', name, stagedUploadId, metadata } });

it('streams staged audio through the library, preserves shared and independent imports and exports exact bytes', async () => {
  const bytes = Buffer.alloc(640 * 1024 + 44);
  // 16-bit mono PCM silence at 16 kHz.
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const read = vi.spyOn(StagedFile.prototype, 'readBounded');
  const stream = vi.spyOn(host.ctx.vfsRepo.blobs, 'stageStream');
  const upload = (name: string, duplicateMode: string) =>
    create(name, stage(name, bytes), { mimeType: 'audio/wav', duplicateMode, fileSize: 1 });
  const original = await upload('lecture.wav', 'shared');
  expect(original.size).toBe(bytes.length);
  const reused = await upload('renamed.wav', 'shared');
  expect(reused.id).toBe(original.id);
  expect(reused.name).toBe('lecture.wav');
  const copy = await upload('second.wav', 'independent');
  expect(copy.id).not.toBe(original.id);
  expect(read).not.toHaveBeenCalled();
  expect(stream.mock.calls.map(call => call[2])).toEqual(Array(3).fill(STAGED_UPLOAD_MEDIA_MAX_BYTES));
  const db = host.ctx.vfsDatabase.getConnSafe();
  expect(host.ctx.vfsRepo.blobs.getBlob(db, hash)).toMatchObject({ refCount: 2, size: bytes.length });
  const result = await host.invoke<DstuExportResult>('dstu_export', { path: original.id, format: 'original' });
  expect(result).toMatchObject({ payloadType: 'file', mimeType: 'audio/wav' });
  expect(fs.readFileSync(result.tempPath!).equals(bytes)).toBe(true);
  const url = `filestream://localhost/${encodeURIComponent(result.tempPath!)}`;
  const reply = await host.protocol('filestream', url, { headers: { Range: 'bytes=0-43' } });
  expect(reply.status).toBe(206);
  expect(bytes.subarray(0, 44).equals(reply.body)).toBe(true);
});

it('uses the disk limit for staged and authorized local video, keeping the byte and Base64 budgets separate', async () => {
  const name = 'session.mp4';
  const mimeType = 'video/mp4';
  const bytes = Buffer.from('media stream payload');
  const localSourcePath = path.join(root, name);
  fs.writeFileSync(localSourcePath, bytes);
  const stream = vi.spyOn(host.ctx.vfsRepo.blobs, 'stageStream');
  expect(port.maxUploadSizeBytes(mimeType)).toBe(STAGED_UPLOAD_MEDIA_MAX_BYTES);
  expect(port.maxUploadSizeBytes('audio/wav')).toBe(STAGED_UPLOAD_MEDIA_MAX_BYTES);
  const attachments = host.ctx.vfsRepo.attachments;
  const maxBytes = attachments.maxUploadSizeBytes.bind(attachments);
  const limits = vi.spyOn(attachments, 'maxUploadSizeBytes').mockImplementation(
    (mime, diskStream) => diskStream ? maxBytes(mime, diskStream) : 8,
  );
  const params = { name, mimeType, stagedUploadId: stage(name, bytes) };
  const uploaded = await host.invoke<{ sourceId: string }>('vfs_upload_file', { params });
  const reused = await port.upload({ name, mimeType, localSourcePath });
  expect(reused).toMatchObject({ isNew: false, sourceId: uploaded.sourceId });
  expect(stream.mock.calls.map(call => call[2])).toEqual([STAGED_UPLOAD_MEDIA_MAX_BYTES, STAGED_UPLOAD_MEDIA_MAX_BYTES]);
  expect(fs.readFileSync(localSourcePath).equals(bytes)).toBe(true);
  await expect(host.invoke('vfs_upload_file', { params: { name, mimeType, base64Content: bytes.toString('base64') } }))
    .rejects.toContain('File too large');
  expect(limits).toHaveBeenCalledWith(mimeType);
});

it.each([
  ['lecture.MKA', 'audio/x-matroska'],
  ['lecture.M4b', 'audio/mp4'],
  ['lecture.wma', 'audio/x-ms-wma'],
  ['lecture.wmv', 'video/x-ms-wmv'],
  ['lecture.flv', 'video/x-flv'],
  ['lecture.MTS', 'video/mp2t'],
  ['lecture.m2ts', 'video/mp2t'],
  ['lecture.ogv', 'video/ogg'],
  ['lecture.mpg', 'video/mpeg'],
  ['lecture.mpeg', 'video/mpeg'],
] as const)('streams %s with missing browser media metadata', async (name, mime) => {
  const generic = 'application/octet-stream';
  expect(directoryMimeTypeFromName(name)).toBe(mime);
  expect(port.maxUploadSizeBytes(generic, name)).toBe(STAGED_UPLOAD_MEDIA_MAX_BYTES);
  expect(port.maxUploadSizeBytes('text/plain', name)).toBe(200 * 1024 * 1024);
  const stream = vi.spyOn(host.ctx.vfsRepo.blobs, 'stageStream');
  const read = vi.spyOn(StagedFile.prototype, 'readBounded');
  const created = await create(name, stage(name, Buffer.from(name)), { mimeType: generic });
  expect(created.metadata).toMatchObject({ mimeType: mime });
  await host.invoke('vfs_upload_file', {
    params: { name, mimeType: generic, stagedUploadId: stage(name, Buffer.from(name + ' copy')) },
  });
  const bytes = Buffer.from(name + ' directory');
  const directory = await host.invoke<{ entries: Array<{ inferredCategory: string; disposition: string }> }>(
    'vfs_import_directory', { mode: 'import', stagedEntries: [{
      relativePath: name, name, size: bytes.length, mimeType: generic, stagedUploadId: stage(name, bytes),
    }] },
  );
  expect(directory.entries[0]).toMatchObject({ inferredCategory: 'media', disposition: 'imported' });
  expect(stream.mock.calls.map(call => call[2])).toEqual(Array(3).fill(STAGED_UPLOAD_MEDIA_MAX_BYTES));

  const attachment = Buffer.from(name + ' attachment');
  const repo = host.ctx.vfsRepo.attachments;
  const upload = vi.spyOn(repo, 'uploadMediaStreamPersisted');
  const limit = vi.spyOn(repo, 'maxUploadSizeBytes');
  const result = await host.invoke('vfs_upload_attachment', {
    params: { name, mimeType: generic, stagedUploadId: stage(name, attachment) },
  });
  expect(upload).toHaveBeenCalledTimes(1);
  expect(limit).toHaveBeenCalledWith(mime, { name });
  expect(result).toMatchObject({ resourceHash: createHash('sha256').update(attachment).digest('hex') });
  expect(read).not.toHaveBeenCalled();
});

it('applies the ordinary attachment budget before decoding inline media or reading conflicting inputs', async () => {
  const repo = host.ctx.vfsRepo.attachments;
  const media = vi.spyOn(repo, 'uploadMediaStreamPersisted');
  const maxBytes = repo.maxUploadSizeBytes.bind(repo);
  vi.spyOn(repo, 'maxUploadSizeBytes').mockImplementation((mime, disk) => disk ? maxBytes(mime, disk) : 8);
  const name = 'clip.ogv';
  const bytes = Buffer.alloc(9);
  const attach = (mimeType: string, data: { stagedUploadId?: string; base64Content?: string }) =>
    host.invoke('vfs_upload_attachment', { params: { name, mimeType, ...data } });
  await expect(attach('image/png', { stagedUploadId: stage(name, bytes) })).rejects.toContain('Image type conflicts');
  await expect(attach('text/plain', { stagedUploadId: stage(name, bytes) })).rejects.toContain('File too large');
  await expect(attach('application/octet-stream', { base64Content: bytes.toString('base64') })).rejects.toContain('File too large');
  expect(media).not.toHaveBeenCalled();
});

it('keeps the existing limits for memory-backed storage, links, ambiguous extensions and conflicting types', () => {
  const repo = host.ctx.vfsRepo.attachments;
  for (const mime of ['video/mp4', 'audio/wav', ' VIDEO/OGG ', 'audio/x-matroska']) {
    expect(repo.maxUploadSizeBytes(mime)).toBe(200 * 1024 * 1024);
    expect(repo.maxUploadSizeBytes(mime, {})).toBe(STAGED_UPLOAD_MEDIA_MAX_BYTES);
  }
  expect(repo.maxUploadSizeBytes('image/png', { name: 'image.mp4' })).toBe(50 * 1024 * 1024);
  expect(port.maxUploadSizeBytes('video/mpeg', 'lecture.mpg')).toBe(STAGED_UPLOAD_MEDIA_MAX_BYTES);
  for (const [name, mime] of [['image.mp4', 'image/png'], ['text.ts', 'text/plain'], ['code.ts', 'application/octet-stream'],
    ['file.pdf', 'audio/mpeg'], ['link.bilibili', 'video/x-bilibili']] as const) {
    expect(port.maxUploadSizeBytes(mime, name)).toBe(repo.maxUploadSizeBytes(mime));
  }
  expect(port.maxUploadSizeBytes('application/octet-stream', 'clip.WAV')).toBe(STAGED_UPLOAD_MEDIA_MAX_BYTES);
  for (const mime of ['image/png', 'text/plain', 'application/pdf', 'video/x-bilibili']) {
    expect(port.maxUploadSizeBytes(mime)).toBe(host.ctx.vfsRepo.attachments.maxUploadSizeBytes(mime));
  }
});

it.each(['dstu_create', 'vfs_upload_file'])('%s rejects a truncated staged recording and cleans up both stages', async cmd => {
  const name = 'truncated.wav';
  const mimeType = 'audio/wav';
  const stagedUploadId = stage(name, Buffer.alloc(512 * 1024));
  fs.truncateSync(path.join(staging, `${stagedUploadId}.part`), 300 * 1024);
  const upload = cmd === 'dstu_create' ? create(name, stagedUploadId, { mimeType })
    : host.invoke(cmd, { params: { name, mimeType, stagedUploadId } });
  await expect(upload).rejects.toContain('changed on disk');
  expect(host.ctx.vfsDatabase.getConnSafe().pluck('SELECT COUNT(*) FROM files WHERE file_name = ?', [name])).toBe(0);
});

it.each(['dstu_create', 'vfs_upload_file'])('%s disposes the staged upload if the blob directory is unavailable', async cmd => {
  const name = 'unavailable.wav';
  const mimeType = 'audio/wav';
  const stagedUploadId = stage(name, Buffer.alloc(64));
  vi.spyOn(host.ctx.vfsDatabase, 'blobsDir').mockImplementationOnce(() => { throw new Error('no blob directory'); });
  const upload = cmd === 'dstu_create' ? create(name, stagedUploadId, { mimeType })
    : host.invoke(cmd, { params: { name, mimeType, stagedUploadId } });
  await expect(upload).rejects.toContain('no blob directory');
});

it('rejects oversized directory entries and disposes of their unused uploads', async () => {
  const name = 'oversize.mp4';
  const stagedUploadId = stage(name, Buffer.alloc(1));
  const result = await host.invoke('vfs_import_directory', {
    mode: 'import', stagedEntries: [{ relativePath: name, stagedUploadId, size: STAGED_UPLOAD_MEDIA_MAX_BYTES + 1 }],
  });
  expect(result).toMatchObject({ entries: [{ disposition: 'rejected', reason: expect.stringContaining('file_too_large') }] });
});

it('rejects an oversized memory-backed upload before materializing its path', () => {
  const source = { size: () => 1025, path: vi.fn(() => { throw new Error('unexpected materialization'); }) };
  expect(() => stageMediaBlob(host.ctx.vfsRepo.blobs, blobs, source, 1024)).toThrow('File too large');
  expect(source.path).not.toHaveBeenCalled();
});

it('applies the stream limit to the file on disk and leaves the original intact', () => {
  const source = path.join(root, 'over-limit.wav');
  const bytes = Buffer.alloc(1025);
  fs.writeFileSync(source, bytes);
  expect(() => stageMediaBlob(host.ctx.vfsRepo.blobs, blobs, source, 1024)).toThrow('File too large');
  expect(fs.readFileSync(source).equals(bytes)).toBe(true);
});

it('releases the staged blob when persistence fails before registration', async () => {
  const name = 'pending.mp4';
  vi.spyOn(host.ctx.vfsRepo.blobs, 'persistStagedBlob').mockRejectedValueOnce(new Error('disk full'));
  await expect(create(name, stage(name, Buffer.alloc(128)), { mimeType: 'video/mp4' })).rejects.toContain('disk full');
  expect(host.ctx.vfsDatabase.getConnSafe().pluck('SELECT COUNT(*) FROM files WHERE file_name = ?', [name])).toBe(0);
});

it('removes a newly published blob if library metadata fails to commit', async () => {
  const bytes = Buffer.from('uncommitted recording');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const db = host.ctx.vfsDatabase.getConnSafe();
  db.exec(`CREATE TEMP TRIGGER fail_media_insert BEFORE INSERT ON files
    WHEN NEW.file_name = 'failed.wav' BEGIN SELECT RAISE(ABORT, 'failed media insert'); END`);
  try {
    await expect(create('failed.wav', stage('failed.wav', bytes), { mimeType: 'audio/wav' }))
      .rejects.toContain('failed media insert');
    expect(host.ctx.vfsRepo.blobs.getBlob(db, hash)).toBeNull();
    expect(fs.existsSync(path.join(blobs, hash.slice(0, 2), `${hash}.wav`))).toBe(false);
  } finally { db.exec('DROP TRIGGER fail_media_insert'); }
});
