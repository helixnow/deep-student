import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { compression } from '../../../platform/native/compression/index.ts';
import { collectMediaEntries } from '../src/apkg-export-media.ts';
import { decodeCollection, predecodeArchiveZstdEntries } from '../src/apkg-import-archive.ts';
import {
  APKG_ERROR_LIMIT_EXCEEDED, MAX_APKG_ARCHIVE_BYTES, SQLITE_HEADER, defaultImportLimits,
} from '../src/apkg-import-types.ts';
import { zstdDecompressUpTo, zstdDecompressUpToWith, zstdFrameWindowLog } from '../src/apkg-import-zstd.ts';
import { ZipArchiveReader, buildZip, readZip } from '../src/apkg-zip.ts';
import { setAnkiLocalRuntime } from '../src/local-runtime.ts';
import { nodeAnkiLocalRuntime } from '../src/local-runtime.node.ts';

beforeEach(() => setAnkiLocalRuntime(nodeAnkiLocalRuntime));
afterEach(() => {
  vi.restoreAllMocks();
  setAnkiLocalRuntime(null);
});

function snapshot(bytes: Uint8Array) {
  const read = vi.fn((start = 0, end = bytes.length) => bytes.slice(start, end));
  return { size: bytes.length, modifiedMs: 1, read };
}

function changeDeclaredSize(bytes: Uint8Array, size: number) {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const directory = header.getUint32(bytes.length - 6, true);
  header.setUint32(directory + 24, size, true);
}

const limitError = { details: { errorCode: APKG_ERROR_LIMIT_EXCEEDED } };

it('bounds snapshot directory reads and handles names crossing the window boundary', async () => {
  const entries = ['a', 'b', 'c'].map((ch, i) => ({ name: ch.repeat(50_000), data: Uint8Array.of(i), store: true }));
  const source = snapshot(buildZip(entries));
  await expect(predecodeArchiveZstdEntries(source, { ...defaultImportLimits(), maxEntries: 2 }, compression))
    .rejects.toMatchObject(limitError);
  expect(source.read).toHaveBeenCalledTimes(1);
  const archive = ZipArchiveReader.open(source, 3);
  for (const [i, entry] of entries.entries()) {
    expect(archive.entry(i).name).toBe(entry.name);
    expect(archive.readEntry(i)).toEqual(entry.data);
  }
  for (const [start, end] of source.read.mock.calls) expect(end! - start!).toBeLessThanOrEqual(46 + 0xffff);
});

it('rejects oversized archives before reading even a tail or invoking a codec', async () => {
  const source = { ...snapshot(new Uint8Array()), size: MAX_APKG_ARCHIVE_BYTES + 1 };
  await expect(predecodeArchiveZstdEntries(source, defaultImportLimits(), compression)).rejects.toMatchObject(limitError);
  expect(source.read).not.toHaveBeenCalled();
});

it('rejects over-limit or inconsistent stored entries before fetching their payloads', async () => {
  const bytes = buildZip([{ name: '0', data: new Uint8Array(128 * 1024), store: true }]);
  const source = snapshot(bytes);
  const archive = ZipArchiveReader.open(source);
  source.read.mockClear();
  expect(() => archive.readEntry(0, 16)).toThrow(/limit/);
  expect(source.read).not.toHaveBeenCalled();
  await predecodeArchiveZstdEntries(source, { ...defaultImportLimits(), maxEntryBytes: 16 }, compression);
  expect(source.read).toHaveBeenCalledTimes(1);
  changeDeclaredSize(bytes, 16);
  const mismatch = ZipArchiveReader.open(source);
  source.read.mockClear();
  expect(() => mismatch.readEntry(0)).toThrow(/size mismatch/);
  expect(source.read.mock.calls).toEqual([[0, 30]]);
});

it('limits inflate to the declared length even with a larger caller budget and checks exact size', () => {
  const bytes = buildZip([{ name: 'media', data: new Uint8Array(8192) }]);
  const inflate = vi.spyOn(nodeAnkiLocalRuntime, 'inflateRaw');
  changeDeclaredSize(bytes, 12);
  expect(() => ZipArchiveReader.open(bytes).readEntry(0, 65536)).toThrow(/declared size/);
  expect(inflate).toHaveBeenCalledWith(expect.any(Uint8Array), 13);
  changeDeclaredSize(bytes, 8193);
  expect(() => readZip(bytes)).toThrow(/size mismatch/);
  changeDeclaredSize(bytes, 8192);
  expect(readZip(bytes).get('media')).toHaveLength(8192);
});

it('can borrow stored media for import without copying, while ordinary reads keep their own bytes', () => {
  const bytes = buildZip([{ name: '0', data: Uint8Array.of(1, 2, 3), store: true }]);
  const archive = ZipArchiveReader.open(bytes);
  const media = archive.readEntryView(0);
  expect(media.buffer).toBe(bytes.buffer);
  archive.readEntry(0).fill(0);
  expect(media).toEqual(Uint8Array.of(1, 2, 3));
  const buffer = Buffer.from(bytes);
  const owned = readZip(buffer).get('0')!;
  expect(Buffer.isBuffer(owned)).toBe(true);
  owned.fill(0);
  expect(readZip(buffer).get('0')).toEqual(Buffer.from([1, 2, 3]));
  bytes[media.byteOffset - bytes.byteOffset] = 4;
  expect(() => archive.readEntryView(0)).toThrow(/checksum/);
});

it('rejects a short snapshot read even when the central directory is intact', () => {
  const bytes = buildZip([{ name: '0', data: Uint8Array.of(1, 2, 3), store: true }]);
  const source = snapshot(bytes);
  const archive = ZipArchiveReader.open(source);
  source.read.mockImplementation((start = 0, end = bytes.length) => bytes.slice(start, end - 1));
  expect(() => archive.readEntry(0)).toThrow(/truncated/);
});

it('applies the collection limit to predecoded SQLite bytes', () => {
  expect(() => decodeCollection(new Uint8Array(), SQLITE_HEADER.length - 1, SQLITE_HEADER)).toThrowError(
    expect.objectContaining(limitError),
  );
});

it('counts fractional zstd windows before invoking either decompressor', async () => {
  const frame = Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0, 0x88, 1, 0, 0);
  expect(zstdFrameWindowLog(frame)).toBe(27);
  frame[5] = 0x89;
  expect(zstdFrameWindowLog(frame)).toBe(28);
  const sync = vi.spyOn(nodeAnkiLocalRuntime, 'zstdDecompress');
  const zstdDecode = vi.fn(compression.zstdDecode);
  expect(() => zstdDecompressUpTo(frame, 1024)).toThrow(/window-log limit/);
  await expect(zstdDecompressUpToWith({ ...compression, zstdDecode }, frame, 1024)).rejects.toThrow(/window-log limit/);
  expect(sync).not.toHaveBeenCalled();
  expect(zstdDecode).not.toHaveBeenCalled();
});

it('does not publish a media file that changes size between stat and read', () => {
  vi.spyOn(nodeAnkiLocalRuntime, 'stat').mockReturnValue({ kind: 'file', size: 1 });
  vi.spyOn(nodeAnkiLocalRuntime, 'readBytes').mockReturnValue(Uint8Array.of(1, 2));
  const result = collectMediaEntries([{
    id: 'changed', task_id: '', front: 'Q', back: 'A', text: null,
    tags: [], images: ['changed.png'], is_error_card: false, error_content: null,
    created_at: '', updated_at: '', extra_fields: {}, template_id: null,
  }]);
  expect(result.entries).toEqual([]);
  expect(result.missing).toEqual(['changed.png']);
});
