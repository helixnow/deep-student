/**
 * APKG 流式 zstd 预算防护、媒体去重、高熵 STORE、anki21b Protobuf 解析、
 * 选择导出 FSRS+媒体保真以及导入 dr/decay/elapsedDays 恢复回归测试。
 */
import fs from 'node:fs';
import path from 'node:path';
import * as zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnkiCard } from '../../../../contracts/ipc/generated/_shared.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { compression as nativeCompression } from '../../../platform/native/compression/index.ts';
import {
  APKG_ERROR_LIMIT_EXCEEDED,
  ApkgImporterService,
  TemporaryApkgCollection,
  FSRS_STATE_REVIEW,
  MS_PER_DAY,
  ankiSchedToFsrs,
  errorCodeOf,
  parseCardFsrsDataFull,
  parseModernMediaManifestDetailed,
  parseModernNotetypeConfig,
  parseModernTemplateConfig,
  type ApkgImportRuntime,
  type CardSchedState,
} from '../src/apkg-importer.ts';
import { ZipArchiveReader, buildZip, iterateZipChunks, readZip } from '../src/apkg-zip.ts';
import { iterateLegacyCollectionCards } from '../repository/apkg-import.ts';
import { ankiMediaDirectory } from '../src/plugin-runtime.ts';
import { setAnkiLocalRuntime } from '../src/local-runtime.ts';
import { nodeAnkiLocalRuntime } from '../src/local-runtime.node.ts';
import { createAnkiTestEnv, type AnkiTestEnv } from './env.ts';

const zstd = zlib as unknown as {
  zstdCompressSync(data: Uint8Array): Buffer;
};

let env: AnkiTestEnv;
let db: DatabaseHandle;
let tempCounter = 0;
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

beforeAll(async () => {
  env = await createAnkiTestEnv();
  db = env.storage.database('mistakes');
}, 120_000);

afterAll(async () => {
  await env.dispose();
  setAnkiLocalRuntime(null);
});

beforeEach(() => {
  setAnkiLocalRuntime(nodeAnkiLocalRuntime);
  db.exec(`
    DELETE FROM fsrs_review_logs;
    DELETE FROM fsrs_card_states;
    DELETE FROM anki_cards;
    DELETE FROM document_tasks;
    DELETE FROM custom_anki_templates;
    DELETE FROM anki_decks;
  `);
});

function tempPath(label: string): string {
  tempCounter += 1;
  return path.join(env.dir, `${label}-${process.pid}-${tempCounter}.anki2`);
}

function tempDir(label: string): string {
  return fs.mkdtempSync(path.join(env.dir, `${label}-`));
}

function importRuntime(mediaDir: string | null = null, now?: () => number): ApkgImportRuntime {
  return {
    db,
    openDatabase: (filePath) => env.storage.openFile(filePath),
    closeDatabase: (handle) => env.storage.close(handle),
    tempDir: tempDir('apkg-tmp'),
    mediaDir,
    fsrsOwner: env.host.ctx.review,
    logger: silentLogger,
    ...(now === undefined ? {} : { now }),
  };
}

function encodeVarint(value: number): number[] {
  let n = BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return out;
}

function encodeLengthDelimited(fieldNumber: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([Buffer.from(tag), Buffer.from(len), Buffer.from(payload)]);
}

function encodeVarintField(fieldNumber: number, value: number): Uint8Array {
  const tag = encodeVarint((fieldNumber << 3) | 0);
  return Buffer.concat([Buffer.from(tag), Buffer.from(encodeVarint(value))]);
}

function encodeModernMediaEntries(
  entries: ReadonlyArray<{ name: string; size?: number; sha1?: Uint8Array }>,
): Buffer {
  const chunks: Uint8Array[] = [];
  for (const entry of entries) {
    const inner: Uint8Array[] = [encodeLengthDelimited(1, Buffer.from(entry.name, 'utf8'))];
    if (entry.size !== undefined) inner.push(encodeVarintField(2, entry.size));
    if (entry.sha1 !== undefined) inner.push(encodeLengthDelimited(3, entry.sha1));
    chunks.push(encodeLengthDelimited(1, Buffer.concat(inner)));
  }
  return Buffer.concat(chunks);
}

function makeModernCollection(cardFront: string): Buffer {
  const file = tempPath('modern-col');
  const handle = env.storage.openFile(file);
  try {
    handle.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE col (crt INTEGER NOT NULL);
      CREATE TABLE notetypes (id INTEGER PRIMARY KEY, name TEXT NOT NULL, config BLOB NOT NULL);
      CREATE TABLE decks (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE fields (ntid INTEGER NOT NULL, ord INTEGER NOT NULL, name TEXT NOT NULL);
      CREATE TABLE notes (
        id INTEGER PRIMARY KEY, mid INTEGER NOT NULL, tags TEXT NOT NULL, flds TEXT NOT NULL
      );
      CREATE TABLE cards (
        id INTEGER PRIMARY KEY, nid INTEGER NOT NULL, did INTEGER NOT NULL, ord INTEGER NOT NULL,
        type INTEGER NOT NULL, queue INTEGER NOT NULL, due INTEGER NOT NULL, ivl INTEGER NOT NULL,
        factor INTEGER NOT NULL, reps INTEGER NOT NULL, lapses INTEGER NOT NULL, data TEXT NOT NULL
      );
    `);
    handle.run('INSERT INTO col (crt) VALUES (1700000000)');
    handle.run('INSERT INTO notetypes (id, name, config) VALUES (100, ?1, ?2)', ['Basic', Buffer.alloc(0)]);
    handle.run('INSERT INTO decks (id, name) VALUES (1, ?1)', ['Default']);
    handle.run('INSERT INTO fields (ntid, ord, name) VALUES (100, 0, ?1)', ['Front']);
    handle.run('INSERT INTO fields (ntid, ord, name) VALUES (100, 1, ?1)', ['Back']);
    handle.run("INSERT INTO notes (id, mid, tags, flds) VALUES (1, 100, '', ?1)", [`${cardFront}\u001fBack`]);
    handle.run(
      'INSERT INTO cards (id, nid, did, ord, type, queue, due, ivl, factor, reps, lapses, data) VALUES (10, 1, 1, 0, 0, 0, 1, 0, 2500, 0, 0, ?1)',
      ['{}'],
    );
  } finally {
    env.storage.close(handle);
  }
  const bytes = fs.readFileSync(file);
  fs.rmSync(file, { force: true });
  return bytes;
}

describe('APKG streaming zstd budget, media deduplication, ZIP STORE & Protobuf parsing', () => {
  it('reads only the directory, local headers and requested payloads from an OPFS snapshot', () => {
    const first = new TextEncoder().encode('first');
    const last = new TextEncoder().encode('last');
    const bytes = buildZip([
      { name: 'before', data: first },
      { name: 'unused', data: new Uint8Array(1024 * 1024), store: true },
      { name: 'after', data: last, store: true },
    ]);
    const reads: [number, number][] = [];
    const reader = ZipArchiveReader.open({
      size: bytes.length, modifiedMs: 1,
      read(start = 0, end = bytes.length) {
        reads.push([start, end]);
        return bytes.slice(start, end);
      },
    });
    expect(reader.length).toBe(3);
    expect(reader.readEntry(2)).toEqual(last);
    expect([...reader.readEntry(0)]).toEqual([...first]);
    expect(reads.every(([start, end]) => end <= 256 || start >= bytes.length - 65_557)).toBe(true);
  });

  it('sorts cards before reading note payloads and keeps sibling order and exact IDs', () => {
    const collection = env.storage.openFile(tempPath('siblings'));
    try {
      // Instrument the repository read with a failing last payload. Sorting joined rows
      // evaluates it before even the first card can reach the caller's budget check.
      collection.exec(`
        CREATE TABLE source_notes (id INTEGER PRIMARY KEY, mid INTEGER, tags TEXT, flds TEXT);
        CREATE VIEW notes AS SELECT id, mid, tags,
          CASE WHEN id = 3 THEN json_extract(flds, '$.value') ELSE flds END AS flds FROM source_notes;
        CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER, did INTEGER, ord INTEGER);
        INSERT INTO source_notes VALUES (1, 10, '', 'first'), (2, 20, '', 'unused'), (3, 30, '', 'invalid');
        INSERT INTO cards VALUES (1, 1, 1, 1), (2, 1, 1, 0), (9007199254740993, 3, 1, 0), (9007199254740992, 3, 1, 0);
      `);
      const rows = () => iterateLegacyCollectionCards(collection, {
        hasNoteGuid: false, hasNoteData: false, hasCardData: false, hasSchedColumns: false,
      });
      const iterator = rows();
      try {
        expect(iterator.next().value).toMatchObject({ card_id: '2', flds: 'first' });
        expect(iterator.next().value).toMatchObject({ card_id: '1', flds: 'first' });
        expect(() => iterator.next()).toThrow(/malformed JSON/);
      } finally {
        iterator.return?.();
      }
      collection.exec(`UPDATE source_notes SET flds = '{"value":"last"}' WHERE id = 3;`);
      expect([...rows()].map(row => [row.card_id, row.flds])).toEqual([
        ['2', 'first'], ['1', 'first'], ['9007199254740992', 'last'], ['9007199254740993', 'last'],
      ]);
    } finally {
      env.storage.close(collection);
    }
  });

  it('shares the manifest index across mixed-case references and leaves exact matches intact', () => {
    const source = makeModernCollection('<img src="PAPER.PnG">');
    const handle = new TemporaryApkgCollection(importRuntime());
    const media = new Map([['paper.png', 'first'], ['PAPER.png', 'second']]);
    const entries = vi.spyOn(media, 'entries');
    const file = tempPath('many-notes');
    fs.writeFileSync(file, source);
    const collection = env.storage.openFile(file);
    try {
      collection.exec(`
        PRAGMA journal_mode = DELETE;
        WITH RECURSIVE seq(n) AS (SELECT 2 UNION ALL SELECT n+1 FROM seq WHERE n < 200)
        INSERT INTO notes SELECT n, 100, '', '<img src="missing.png"><img src="PAPER.PnG">' || char(31)
          || '<img src="PAPER.png">' FROM seq;
        INSERT INTO cards SELECT 10*id, id, 1, 0, 0, 0, 1, 0, 2500, 0, 0, '{}' FROM notes WHERE id > 1;
      `);
    } finally {
      env.storage.close(collection);
    }
    try {
      const { cards } = handle.parse(fs.readFileSync(file), 4 * 1024 * 1024, media, true);
      expect(cards).toHaveLength(200);
      expect(cards[0]!.images).toEqual(['first']);
      expect(cards.slice(1).every(card => card.images.join(',') === 'first,second')).toBe(true);
      expect(entries).toHaveBeenCalledOnce();
    } finally {
      handle.close();
    }
  });

  it('waits for each media flush with the local decoder and rolls back a failed flush', async () => {
    const mediaDir = tempDir('media-flush');
    const names = ['one.png', 'two.png', 'three.png'];
    const bytes = buildZip([
      { name: 'collection.anki21b', data: zstd.zstdCompressSync(makeModernCollection('<img src="one.png">')) },
      { name: 'media', data: zstd.zstdCompressSync(encodeModernMediaEntries(names.map(name => ({ name })))) },
      ...names.map((name, i) => ({ name: String(i), data: zstd.zstdCompressSync(Buffer.from(name)) })),
    ]);
    const progress: string[][] = [];
    setAnkiLocalRuntime({
      ...nodeAnkiLocalRuntime,
      async persistFile() {
        progress.push(fs.readdirSync(mediaDir).sort());
        if (progress.length === 2) throw new Error('storage full');
      },
    });
    const service = new ApkgImporterService(importRuntime(mediaDir));
    await expect(service.importBytesAsync(bytes, 'flush.apkg')).rejects.toThrow('storage full');
    expect(progress).toEqual([['one.png'], ['one.png', 'two.png']]);
    expect(fs.readdirSync(mediaDir)).toEqual([]);
    expect(db.pluck('SELECT count(*) FROM anki_cards')).toBe(0);
    await expect(service.importBytesAsync(bytes, 'flush.apkg')).resolves.toMatchObject({ mediaImported: 3 });
    for (const name of names) expect(fs.readFileSync(path.join(mediaDir, name), 'utf8')).toBe(name);
  });

  it('reads a path by range, closes the handle and rejects a source changed during media persistence', async () => {
    const mediaDir = tempDir('range');
    const file = path.join(env.dir, 'changing.apkg');
    const bytes = buildZip([
      { name: 'collection.anki21b', data: makeModernCollection('<img src="one.png">') },
      { name: 'media', data: encodeModernMediaEntries([{ name: 'one.png' }]) },
      { name: '0', data: Buffer.from('picture') },
      { name: 'unused', data: new Uint8Array(1024 * 1024), store: true },
    ]);
    fs.writeFileSync(file, bytes);
    const sizes: number[] = [];
    let closed = 0;
    setAnkiLocalRuntime({
      ...nodeAnkiLocalRuntime,
      readBytes(name) {
        if (name === file) throw new Error('unexpected full archive read');
        return nodeAnkiLocalRuntime.readBytes(name);
      },
      openArchive(name, size) {
        const source = nodeAnkiLocalRuntime.openArchive!(name, size);
        return {
          ...source,
          read(start = 0, end = size) {
            sizes.push(end - start);
            return source.read(start, end);
          },
          close() { closed++; source.close(); },
        };
      },
      async persistFile() { fs.appendFileSync(file, 'changed'); },
    });
    const service = new ApkgImporterService(importRuntime(mediaDir));
    await expect(service.importPathAsync(file)).rejects.toMatchObject({
      error_type: 'FileSystem', message: expect.stringContaining('changed during import'),
    });
    expect(closed).toBe(1);
    expect(fs.readdirSync(mediaDir)).toEqual([]);
    expect(db.pluck('SELECT count(*) FROM document_tasks')).toBe(0);
    fs.writeFileSync(file, bytes);
    expect(service.importPath(file)).toMatchObject({ importedCards: 1, mediaImported: 1 });
    expect(closed).toBe(2);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(65_557);
    fs.writeFileSync(file, 'invalid');
    expect(() => service.importPath(file)).toThrow();
    expect(closed).toBe(3);
  });

  it('rejects multi-entry zstd bomb exceeding maxTotalUncompressedBytes even when ZIP declaredSize is tiny (async & sync)', async () => {
    const collection = makeModernCollection('front <img src="m0.bin"> <img src="m1.bin"> <img src="m2.bin"> <img src="m3.bin">');
    const compressedCollection = zstd.zstdCompressSync(collection);
    // Each media blob decompresses to 80 KiB of zeros, but compresses to < 100 bytes in zstd!
    const rawBlob = Buffer.alloc(80 * 1024, 0);
    const compressedBlob = zstd.zstdCompressSync(rawBlob);
    expect(compressedBlob.length).toBeLessThan(256);

    const manifest = zstd.zstdCompressSync(encodeModernMediaEntries([
      { name: 'm0.bin' },
      { name: 'm1.bin' },
      { name: 'm2.bin' },
      { name: 'm3.bin' },
      { name: 'm4.bin' },
    ]));
    const apkg = Buffer.from(buildZip([
      { name: 'collection.anki21b', data: compressedCollection },
      { name: 'media', data: manifest },
      { name: '0', data: compressedBlob },
      { name: '1', data: compressedBlob },
      { name: '2', data: compressedBlob },
      { name: '3', data: compressedBlob },
      { name: '4', data: compressedBlob },
    ]));
    // ZIP archive itself is tiny (< 10 KiB), far below the 200 KiB total uncompressed budget.
    const totalBudget = 200 * 1024;
    expect(apkg.length).toBeLessThan(16 * 1024);

    // 1. Async nativeCompression path: stops lazily when cumulative decoded bytes exceed budget and rolls back media.
    const asyncMediaDir = tempDir('zstd-budget-async');
    let decodeCalls = 0;
    const trackingCompression = {
      ...nativeCompression,
      async zstdDecode(bytes: Uint8Array, maxOutputBytes?: number) {
        decodeCalls += 1;
        return nativeCompression.zstdDecode(bytes, maxOutputBytes);
      },
    };
    let asyncError: unknown;
    try {
      await new ApkgImporterService({
        ...importRuntime(asyncMediaDir),
        compression: trackingCompression,
      }).importReaderAsync(apkg, 'zstd-bomb.apkg', null, {
        maxEntryBytes: 128 * 1024,
        maxTotalUncompressedBytes: totalBudget,
      });
    } catch (error) {
      asyncError = error;
    }
    expect(errorCodeOf(asyncError)).toBe(APKG_ERROR_LIMIT_EXCEEDED);
    // Collection (1) + manifest (1) + at most 2 media blobs fit in 200 KiB; entries 3 & 4 must never be decoded.
    expect(decodeCalls).toBeLessThanOrEqual(4);
    expect(fs.readdirSync(asyncMediaDir)).toEqual([]);

    // 2. Sync path: also rejects with APKG_ERROR_LIMIT_EXCEEDED and rolls back partially written media.
    const syncMediaDir = tempDir('zstd-budget-sync');
    let syncError: unknown;
    try {
      new ApkgImporterService(importRuntime(syncMediaDir)).importReader(apkg, 'zstd-bomb.apkg', null, {
        maxEntryBytes: 128 * 1024,
        maxTotalUncompressedBytes: totalBudget,
      });
    } catch (error) {
      syncError = error;
    }
    expect(errorCodeOf(syncError)).toBe(APKG_ERROR_LIMIT_EXCEEDED);
    expect(fs.readdirSync(syncMediaDir)).toEqual([]);
  });

  it('enforces maxEntries BEFORE any zstd decompression on async import', async () => {
    const collection = makeModernCollection('front');
    const apkg = Buffer.from(buildZip([
      { name: 'collection.anki21b', data: zstd.zstdCompressSync(collection) },
      { name: 'media', data: zstd.zstdCompressSync(encodeModernMediaEntries([{ name: 'a.png' }, { name: 'b.png' }])) },
      { name: '0', data: zstd.zstdCompressSync(Buffer.from('a')) },
      { name: '1', data: zstd.zstdCompressSync(Buffer.from('b')) },
    ]));

    let decodeCalls = 0;
    const trackingCompression = {
      ...nativeCompression,
      async zstdDecode(bytes: Uint8Array, maxOutputBytes?: number) {
        decodeCalls += 1;
        return nativeCompression.zstdDecode(bytes, maxOutputBytes);
      },
    };
    let caught: unknown;
    try {
      await new ApkgImporterService({
        ...importRuntime(tempDir('max-entries')),
        compression: trackingCompression,
      }).importReaderAsync(apkg, 'too-many.apkg', null, { maxEntries: 2 });
    } catch (error) {
      caught = error;
    }
    expect(errorCodeOf(caught)).toBe(APKG_ERROR_LIMIT_EXCEEDED);
    expect(decodeCalls).toBe(0);
  });

  it('deduplicates identical anki21b media blobs by MediaEntry.sha1 without redundant zstd decompression', async () => {
    const mediaDir = tempDir('sha1-dedup');
    const collection = makeModernCollection('front <img src="first.png"> <img src="second.png">');
    const payload = Buffer.from('shared-png-payload-bytes', 'utf8');
    const sha1Bytes = Buffer.alloc(20, 0xab);
    const compressedPayload = zstd.zstdCompressSync(payload);
    const manifestRaw = encodeModernMediaEntries([
      { name: 'first.png', size: payload.length, sha1: sha1Bytes },
      { name: 'second.png', size: payload.length, sha1: sha1Bytes },
    ]);
    const detailed = parseModernMediaManifestDetailed(manifestRaw);
    expect(detailed.get('0')?.sha1Hex).toBe('ab'.repeat(20));
    expect(detailed.get('1')?.sha1Hex).toBe('ab'.repeat(20));

    const apkg = Buffer.from(buildZip([
      { name: 'collection.anki21b', data: zstd.zstdCompressSync(collection) },
      { name: 'media', data: zstd.zstdCompressSync(manifestRaw) },
      { name: '0', data: compressedPayload },
      { name: '1', data: compressedPayload },
    ]));

    let decodeCalls = 0;
    const trackingCompression = {
      ...nativeCompression,
      async zstdDecode(bytes: Uint8Array, maxOutputBytes?: number) {
        decodeCalls += 1;
        return nativeCompression.zstdDecode(bytes, maxOutputBytes);
      },
    };

    const result = await new ApkgImporterService({
      ...importRuntime(mediaDir),
      compression: trackingCompression,
    }).importBytesAsync(apkg, 'dedup.apkg', null);

    expect(result.mediaImported).toBe(2);
    expect(fs.readFileSync(path.join(mediaDir, 'first.png'))).toEqual(payload);
    expect(fs.readFileSync(path.join(mediaDir, 'second.png'))).toEqual(payload);
    // 1 for collection + 1 for manifest + 1 for first media blob (second was deduplicated via sha1!).
    expect(decodeCalls).toBe(3);
  });

  it('stores high-entropy media uncompressed (method = 0) without calling deflateRaw while deflating compressible entries', () => {
    const deflateSpy = vi.spyOn(nodeAnkiLocalRuntime, 'deflateRaw');
    try {
      const compressibleSql = Buffer.from('SQLite format 3\0' + 'A'.repeat(2048), 'utf8');
      const fakeJpg = Buffer.from('A'.repeat(1024), 'utf8');
      const fakeMp3 = Buffer.from('B'.repeat(1024), 'utf8');
      const fakeZst = Buffer.from('C'.repeat(1024), 'utf8');
      const mediaManifest = Buffer.from(JSON.stringify({ '0': 'photo.jpg', '1': 'audio.mp3', '2': 'blob.zst' }), 'utf8');

      const entries = [
        { name: 'collection.anki2', data: compressibleSql },
        { name: 'media', data: mediaManifest },
        { name: '0', data: fakeJpg },
        { name: '1', data: fakeMp3 },
        { name: '2', data: fakeZst },
        { name: 'direct.webp', data: Buffer.from('D'.repeat(1024), 'utf8') },
      ];
      const zipBytes = buildZip(entries);
      // Stream-friendly chunk generator must produce identical bytes to buildZip.
      const streamed = Buffer.concat([...iterateZipChunks(entries)]);
      expect(streamed).toEqual(Buffer.from(zipBytes));

      const reader = ZipArchiveReader.open(zipBytes);
      const methodOf = (name: string): number => reader.entry(reader.findLastIndexByName(name)!).method;
      expect(methodOf('collection.anki2')).toBe(8);
      expect(methodOf('0')).toBe(0);
      expect(methodOf('1')).toBe(0);
      expect(methodOf('2')).toBe(0);
      expect(methodOf('direct.webp')).toBe(0);

      // deflateRaw must only have been invoked for collection.anki2 and media (2 entries x 2 builds = 4), never for media blobs.
      expect(deflateSpy).toHaveBeenCalledTimes(4);

      const unpacked = readZip(zipBytes);
      expect(Buffer.from(unpacked.get('0')!)).toEqual(fakeJpg);
      expect(Buffer.from(unpacked.get('1')!)).toEqual(fakeMp3);
      expect(Buffer.from(unpacked.get('collection.anki2')!)).toEqual(compressibleSql);
    } finally {
      deflateSpy.mockRestore();
    }
  });

  it('parses anki21b notetypes.config and templates.config Protobuf fields cleanly', () => {
    const notetypeBuf = Buffer.concat([
      encodeVarintField(1, 1), // kind = cloze
      encodeVarintField(2, 2), // sort_field_idx = 2
      encodeLengthDelimited(3, Buffer.from('.card { font-size: 18px; }', 'utf8')),
      encodeLengthDelimited(5, Buffer.from('\\documentclass{article}', 'utf8')),
      encodeLengthDelimited(6, Buffer.from('\\end{document}', 'utf8')),
      encodeVarintField(7, 1), // latex_svg = true
      encodeVarintField(9, 4), // original_stock_kind = 4
    ]);
    expect(parseModernNotetypeConfig(notetypeBuf)).toEqual({
      kind: 1,
      sortFieldIdx: 2,
      css: '.card { font-size: 18px; }',
      latexPre: '\\documentclass{article}',
      latexPost: '\\end{document}',
      latexSvg: true,
      originalStockKind: 4,
    });

    const templateBuf = Buffer.concat([
      encodeLengthDelimited(1, Buffer.from('{{Front}}', 'utf8')),
      encodeLengthDelimited(2, Buffer.from('{{FrontSide}}<hr id=answer>{{Back}}', 'utf8')),
      encodeLengthDelimited(3, Buffer.from('Browser Q', 'utf8')),
      encodeLengthDelimited(4, Buffer.from('Browser A', 'utf8')),
      encodeVarintField(5, 42),
      encodeLengthDelimited(6, Buffer.from('Inter', 'utf8')),
      encodeVarintField(7, 16),
      encodeVarintField(8, 999),
    ]);
    expect(parseModernTemplateConfig(templateBuf)).toEqual({
      qFormat: '{{Front}}',
      aFormat: '{{FrontSide}}<hr id=answer>{{Back}}',
      qFormatBrowser: 'Browser Q',
      aFormatBrowser: 'Browser A',
      targetDeckId: 42,
      browserFontName: 'Inter',
      browserFontSize: 16,
      id: 999,
    });
  });
});

describe('Selection export FSRS+media round-trip & import dr/decay/elapsedDays restoration', () => {
  it('export_apkg_for_selection preserves FSRS review state, revlog, and mediaRoot-backed media on round-trip', async () => {
    const nowIso = '2026-07-13T00:00:00Z';
    const mediaRoot = ankiMediaDirectory(env.host.ctx);
    fs.mkdirSync(mediaRoot, { recursive: true });
    const mediaBytes = Buffer.from('selection-media-png-bytes', 'utf8');
    fs.writeFileSync(path.join(mediaRoot, 'diagram.png'), mediaBytes);

    db.run(
      `INSERT INTO document_tasks (
        id, document_id, original_document_name, segment_index, content_segment,
        status, created_at, updated_at, anki_generation_options_json
      ) VALUES ('task-sel-1', 'doc-sel-1', 'physics.md', 0, 'body', 'Completed', ?1, ?1, ?2)`,
      [nowIso, JSON.stringify({ deck_name: 'Physics::Optics' })],
    );

    const card: AnkiCard = {
      id: 'card-sel-1',
      task_id: 'task-sel-1',
      front: 'Refraction law <img src="diagram.png">',
      back: 'n1 sin(theta1) = n2 sin(theta2)',
      text: null,
      tags: ['optics'],
      // Relative media path stored in anki_media/ — only resolves when mediaRoot is wired!
      images: ['diagram.png'],
      is_error_card: false,
      error_content: null,
      created_at: nowIso,
      updated_at: nowIso,
      extra_fields: {},
      template_id: null,
    };
    expect(env.host.ctx.anki.insertAnkiCard(card)).toBe(true);

    const nowMs = 1_790_000_000_000;
    const lastReviewMs = nowMs - 4 * MS_PER_DAY;
    const dueMs = nowMs + 6 * MS_PER_DAY;
    db.transaction((tx) => {
      env.host.ctx.review.enqueueImportedCardsInTx(tx, [{
        cardId: card.id,
        seed: {
          state: FSRS_STATE_REVIEW,
          stability: 18.5,
          difficulty: 5.4,
          elapsedDays: 4,
          scheduledDays: 10,
          reps: 5,
          lapses: 1,
          dueMs,
          lastReviewMs,
          suspended: false,
        },
        reviewLogs: [{
          rating: 3,
          stateBefore: FSRS_STATE_REVIEW,
          stateAfter: FSRS_STATE_REVIEW,
          scheduledDays: 10,
          elapsedDays: 3,
          reviewMs: lastReviewMs,
          dueAfterMs: dueMs,
          durationMs: 4200,
        }],
      }]);
    });

    const exportedPath = await env.host.invoke<string>('export_apkg_for_selection', {
      cardIds: [card.id],
      options: {
        deck_name: 'Physics::Optics',
        note_type: 'Basic',
        template_id: null,
        enable_images: false,
        max_cards_per_mistake: 5,
        segment_overlap_size: 0,
      },
    });
    expect(fs.existsSync(exportedPath)).toBe(true);

    // Verify media was packed into the exported .apkg.
    const zipEntries = readZip(fs.readFileSync(exportedPath));
    const manifest = JSON.parse(new TextDecoder().decode(zipEntries.get('media')!)) as Record<string, string>;
    expect(Object.values(manifest)).toContain('diagram.png');
    const mediaKey = Object.entries(manifest).find(([, name]) => name === 'diagram.png')![0];
    expect(Buffer.from(zipEntries.get(mediaKey)!)).toEqual(mediaBytes);

    // Verify FSRS state & revlog were written into collection.anki2.
    const checkDbPath = tempPath('sel-export-check');
    fs.writeFileSync(checkDbPath, zipEntries.get('collection.anki2')!);
    const checkDb = env.storage.openFile(checkDbPath);
    try {
      const cardRow = checkDb.one<{ type: number; reps: number; lapses: number; ivl: number; data: string }>(
        'SELECT type, reps, lapses, ivl, data FROM cards LIMIT 1',
      );
      expect(cardRow.type).toBe(2);
      expect(cardRow.reps).toBe(5);
      expect(cardRow.lapses).toBe(1);
      expect(cardRow.ivl).toBe(10);
      const parsedData = parseCardFsrsDataFull(cardRow.data);
      expect(parsedData.memory).toEqual([18.5, 5.4]);
      expect(parsedData.desiredRetention).toBeCloseTo(0.9, 4);
      expect(parsedData.decay).toBeGreaterThan(0);
      expect(Number(checkDb.pluck<number>('SELECT COUNT(*) FROM revlog'))).toBe(1);
    } finally {
      env.storage.close(checkDb);
      fs.rmSync(checkDbPath, { force: true });
    }

    // Also verify chatanki service adapter (`service.apkgExporter`) attaches FSRS progress + mediaRoot.
    const chatankiOut = path.join(env.dir, 'chatanki-adapter-export.apkg');
    const report = env.host.ctx.anki.apkgExporter.exportMultiTemplateReport(
      [card], 'Physics::Optics', chatankiOut, new Map(),
    );
    expect(report.exportedMedia).toBe(1);
    expect(report.missingMedia).toEqual([]);
    const adapterEntries = readZip(fs.readFileSync(chatankiOut));
    const adapterDbPath = tempPath('adapter-export-check');
    fs.writeFileSync(adapterDbPath, adapterEntries.get('collection.anki2')!);
    const adapterDb = env.storage.openFile(adapterDbPath);
    try {
      const cardRow = adapterDb.one<{ type: number; reps: number; data: string }>(
        'SELECT type, reps, data FROM cards LIMIT 1',
      );
      expect(cardRow.type).toBe(2);
      expect(cardRow.reps).toBe(5);
      expect(parseCardFsrsDataFull(cardRow.data).memory).toEqual([18.5, 5.4]);
    } finally {
      env.storage.close(adapterDb);
      fs.rmSync(adapterDbPath, { force: true });
    }
  });

  it('restores dr, decay (with finite bounds) and non-zero elapsedDays from revlog on APKG import', () => {
    // 1. Unit checks for parseCardFsrsDataFull bounds validation.
    expect(parseCardFsrsDataFull('{"s":14.2,"d":5.8,"dr":0.85,"decay":0.22,"lrt":1780000000}')).toEqual({
      memory: [14.2, 5.8],
      lastReviewSecs: 1_780_000_000,
      desiredRetention: 0.85,
      decay: 0.22,
    });
    expect(parseCardFsrsDataFull('{"memory_state":{"stability":9.5,"difficulty":4.2},"desired_retention":0.92,"decay":0.5}')).toEqual({
      memory: [9.5, 4.2],
      lastReviewSecs: null,
      desiredRetention: 0.92,
      decay: 0.5,
    });
    // Out-of-bounds dr (<= 0 or >= 1) and decay (<= 0 or > 1) are rejected to null.
    expect(parseCardFsrsDataFull('{"s":5,"d":4,"dr":1.0,"decay":0}')).toEqual({
      memory: [5, 4],
      lastReviewSecs: null,
      desiredRetention: null,
      decay: null,
    });
    expect(parseCardFsrsDataFull('{"s":5,"d":4,"dr":-0.1,"decay":1.5}')).toEqual({
      memory: [5, 4],
      lastReviewSecs: null,
      desiredRetention: null,
      decay: null,
    });

    // 2. Unit check for ankiSchedToFsrs restoring dr, decay, and real elapsedDays from latest revlog.
    const nowMs = 1_800_000_000_000;
    const revlogTimestampMs = nowMs - 7 * MS_PER_DAY;
    const sched: CardSchedState = {
      cardType: 2,
      queue: 2,
      due: 50,
      ivl: 14,
      factor: 2500,
      reps: 4,
      lapses: 0,
      fsrsMemory: [22.4, 5.1],
      lastReviewSecs: null,
      desiredRetention: 0.88,
      decay: 0.25,
      latestRevlogMs: revlogTimestampMs,
    };
    const converted = ankiSchedToFsrs(sched, 1_700_000_000, nowMs);
    expect(converted.desiredRetention).toBe(0.88);
    expect(converted.decay).toBe(0.25);
    expect(converted.lastReviewMs).toBe(revlogTimestampMs);
    expect(converted.elapsedDays).toBe(7);

    // 3. End-to-end APKG import with revlog & cards.data persists non-zero elapsed_days in fsrs_card_states.
    const importNowMs = 1_790_000_000_000;
    const latestReviewMs = importNowMs - 5 * MS_PER_DAY;
    const file = tempPath('fsrs-elapsed-col');
    const handle = env.storage.openFile(file);
    try {
      handle.exec(`
        PRAGMA journal_mode = DELETE;
        CREATE TABLE col (models TEXT NOT NULL, decks TEXT NOT NULL, crt INTEGER NOT NULL);
        CREATE TABLE notes (
          id INTEGER PRIMARY KEY, mid INTEGER NOT NULL, tags TEXT NOT NULL, flds TEXT NOT NULL
        );
        CREATE TABLE cards (
          id INTEGER PRIMARY KEY, nid INTEGER NOT NULL, did INTEGER NOT NULL, ord INTEGER NOT NULL,
          type INTEGER NOT NULL, queue INTEGER NOT NULL, due INTEGER NOT NULL, ivl INTEGER NOT NULL,
          factor INTEGER NOT NULL, reps INTEGER NOT NULL, lapses INTEGER NOT NULL, data TEXT NOT NULL
        );
        CREATE TABLE revlog (
          id INTEGER PRIMARY KEY, cid INTEGER NOT NULL, usn INTEGER NOT NULL,
          ease INTEGER NOT NULL, ivl INTEGER NOT NULL, lastIvl INTEGER NOT NULL,
          factor INTEGER NOT NULL, time INTEGER NOT NULL, type INTEGER NOT NULL
        );
      `);
      handle.run('INSERT INTO col (models, decks, crt) VALUES (?1, ?2, ?3)', [
        JSON.stringify({ 100: { name: 'Basic', type: 0, flds: [{ name: 'Front', ord: 0 }, { name: 'Back', ord: 1 }] } }),
        JSON.stringify({ 1: { name: 'FSRS Deck' } }),
        1_780_000_000,
      ]);
      handle.run("INSERT INTO notes (id, mid, tags, flds) VALUES (1, 100, '', 'Q\u001fA')");
      handle.run(
        'INSERT INTO cards (id, nid, did, ord, type, queue, due, ivl, factor, reps, lapses, data) VALUES (10, 1, 1, 0, 2, 2, 120, 10, 2500, 3, 0, ?1)',
        [JSON.stringify({ s: 15.5, d: 4.8, dr: 0.87, decay: 0.21 })],
      );
      handle.run(
        'INSERT INTO revlog (id, cid, usn, ease, ivl, lastIvl, factor, time, type) VALUES (?1, 10, -1, 3, 10, 3, 2500, 3500, 1)',
        [latestReviewMs],
      );
    } finally {
      env.storage.close(handle);
    }
    const collectionBytes = fs.readFileSync(file);
    fs.rmSync(file, { force: true });

    const apkg = Buffer.from(buildZip([{ name: 'collection.anki2', data: collectionBytes }]));
    const imported = new ApkgImporterService(importRuntime(null, () => importNowMs))
      .withReviewEnqueue()
      .importBytes(apkg, 'fsrs-revlog.apkg', null);

    expect(imported.importedCards).toBe(1);
    const fsrsRow = db.one<{ stability: number; difficulty: number; elapsed_days: number; last_review_ms: number }>(
      'SELECT stability, difficulty, elapsed_days, last_review_ms FROM fsrs_card_states WHERE anki_card_id = ?1',
      [imported.cardIds[0]!],
    );
    expect(fsrsRow.stability).toBeCloseTo(15.5, 4);
    expect(fsrsRow.difficulty).toBeCloseTo(4.8, 4);
    expect(fsrsRow.last_review_ms).toBe(latestReviewMs);
    expect(fsrsRow.elapsed_days).toBeCloseTo(5, 4);
  });
});
