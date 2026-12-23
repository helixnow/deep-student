import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createNodeFiles } from '../../../platform/files/index.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { NativePdfium } from '../../../platform/native/pdfium/api.ts';
import { image as nativeImage } from '../../../platform/native/image/index.ts';
import { adjustImageQualityBytes, adjustImageQualityBase64 } from '../../../platform/storage/file-manager.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import { NativePdfStageRuntime, parsePreviewJson, type PdfNativeRuntimeDeps } from '../src/pdf-runtime.ts';
import { ProcessingSlots } from '../src/pdf-processing.ts';
import { PdfProcessingService } from '../src/pdf-service.ts';
import type { ProcessingProgress, ProcessingStage } from '../api.ts';
import type { MediaTranscriberService } from '../api.ts';
import { bindVfsTableOwners } from '../repository/owners.ts';
import { listPdfIdsMissingPreview } from '../repository/pdf.ts';
import { realOwner } from './support/real-owner.ts';

interface Harness {
  db: DatabaseHandle;
  base: string;
  storage: ReturnType<typeof createStorageService>;
}

const harnesses: Harness[] = [];
const tempHashes = new Map<string, { data: Uint8Array; path: string }>();

it('R12-08 PdfPreviewJson serde rejects missing or mistyped required fields without invented defaults', () => {
  const page = { pageIndex: 0, blobHash: 'image', width: 30, height: 40, mimeType: 'image/png' };
  const valid = { pages: [page], renderDpi: 150, totalPages: 1, renderedAt: 'recorded' };
  expect(parsePreviewJson(JSON.stringify(valid))).toEqual({ ...valid, isTruncated: false, maxRenderedPages: 0 });
  for (const field of ['pages', 'renderDpi', 'totalPages', 'renderedAt']) {
    const invalid: Record<string, unknown> = { ...valid };
    delete invalid[field];
    expect(parsePreviewJson(JSON.stringify(invalid)), field).toBeNull();
  }
  for (const field of ['pageIndex', 'blobHash', 'width', 'height', 'mimeType']) {
    const invalid: Record<string, unknown> = { ...page };
    delete invalid[field];
    expect(parsePreviewJson(JSON.stringify({ ...valid, pages: [invalid] })), field).toBeNull();
  }
  for (const patch of [
    { renderDpi: -1 }, { totalPages: '1' }, { renderedAt: null }, { isTruncated: null },
    { maxRenderedPages: -1 }, { pages: [{ ...page, width: 4294967296 }] },
    { pages: [{ ...page, height: 1.5 }] }, { pages: [{ ...page, compressedBlobHash: 7 }] },
  ]) expect(parsePreviewJson(JSON.stringify({ ...valid, ...patch }))).toBeNull();
  expect(parsePreviewJson(JSON.stringify({ ...valid, pages: [{ ...page, compressedBlobHash: null }] })))
    .toEqual({ ...valid, isTruncated: false, maxRenderedPages: 0 });
});
let templateDir = '';

beforeAll(async () => {
  templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-pdf-runtime-template-'));
  const storage = createStorageService({
    baseDir: templateDir,
    dataLocalDir: path.join(templateDir, 'local'),
  });
  const report = await storage.migrations.runAll();
  if (!report.success) throw new Error('vfs migration failed');
  storage.dispose();
}, 180_000);

function freshDb(): Harness {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-pdf-runtime-'));
  fs.cpSync(templateDir, base, { recursive: true });
  const storage = createStorageService({ baseDir: base, dataLocalDir: path.join(base, 'local') });
  const harness = { db: storage.database('vfs'), base, storage };
  harnesses.push(harness);
  return harness;
}

afterEach(() => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop()!;
    harness.storage.dispose();
    fs.rmSync(harness.base, { recursive: true, force: true });
  }
  tempHashes.clear();
});

function storeBlob(data: Uint8Array): string {
  const hash = `blob_${tempHashes.size}`;
  const filePath = path.join(os.tmpdir(), `vfs-pdf-runtime-${process.pid}-${hash}`);
  fs.writeFileSync(filePath, data);
  tempHashes.set(hash, { data, path: filePath });
  return hash;
}

/**
 * Formal L11 provider members (files/exams/resources/mediaTranscripts) on the
 * test's own connection; only the blob store is a test-local temp-file fixture.
 */
function repositories(db: DatabaseHandle): VfsReposService {
  const owner = realOwner();
  const repos = {
    blobs: {
      getBlobPath: (_db: unknown, _dir: unknown, hash: string) => tempHashes.get(hash)?.path ?? null,
      persistBlob: async () => undefined,
      storeBlob: (_db: unknown, _dir: unknown, data: Uint8Array) => ({ hash: storeBlob(data) }),
      getBlob: () => null,
      blobExists: (hash: string) => tempHashes.has(hash),
      incrementRef: () => 1,
      decrementRef: () => 0,
      cleanupBlob: () => true,
      prepareBlobDeletion: () => null,
      recoverPreparedBlobDeletions: () => 0,
      removeUnregisteredBlobFile: () => true,
      cleanupUnreferenced: () => 0,
      stageStream: () => { throw new Error('not used'); },
      storeStagedBlob: () => { throw new Error('not used'); },
    },
    files: owner.files,
    exams: owner.exams,
    resources: owner.resources,
    mediaTranscripts: owner.mediaTranscripts,
  } as unknown as VfsReposService;
  bindVfsTableOwners(db, repos);
  return repos;
}

function pdfium(bytes: Uint8Array, text: string): NativePdfium & {
  diagnostics(): Promise<Record<string, string>>;
} {
  return {
    async diagnostics() { throw new Error('PDF pipeline fixture does not exercise native diagnostics'); },
    async extractText() { return text; },
    async open() {
      return {
        pageCount: 2,
        async page(index: number) {
          return {
            width: 600,
            height: 800,
            async text() { return index === 0 ? text : ''; },
            async render() {
              return {
                width: 2,
                height: 2,
                rgba: new Uint8Array([
                  255, 0, 0, 255, 0, 255, 0, 255,
                  0, 0, 255, 255, 255, 255, 255, 255,
                ]),
              };
            },
          };
        },
        async close() {},
      };
    },
  };
}

function deps(db: DatabaseHandle, options: {
  pdfium?: NativePdfium;
  ocrText?: string;
  transcriber?: MediaTranscriberService;
} = {}): {
  deps: PdfNativeRuntimeDeps;
  progress: Array<[ProcessingStage, ProcessingProgress]>;
  indexed: string[];
} {
  const progress: Array<[ProcessingStage, ProcessingProgress]> = [];
  const indexed: string[] = [];
  const owner = repositories(db);
  // 测试夹具的 blob 与 OCR 临时文件都在系统临时目录下，用同一根的真实 files 服务。
  const files = createNodeFiles({ roots: [{ name: 'temp', path: os.tmpdir() }] });
  return {
    progress,
    indexed,
    deps: {
      db,
      blobsDir: path.join(os.tmpdir(), 'vfs-pdf-blobs'),
      appDataDir: path.join(os.tmpdir(), 'vfs-pdf-appdata'),
      files: () => files,
      pdfium: () => options.pdfium,
      nativeImage: () => nativeImage,
      imageQuality: () => ({ adjustImageQualityBytes, adjustImageQualityBase64 }),
      repositories: () => owner,
      ocr: () => ({
        available: async () => true,
        recognize: async () => options.ocrText ?? '扫描页 OCR 文本 '.repeat(8),
      }),
      indexing: () => ({
        async indexResource(resourceId: string) {
          indexed.push(resourceId);
          return [1, 0] as [number, number];
        },
      }),
      transcriber: () => options.transcriber,
      ocrConfig: () => ({ enabled: true, pdfTextThreshold: 100, ocrImages: true, ocrScannedPdf: true }),
      chatModelIsMultimodal: async () => false,
      slots: new ProcessingSlots(1),
      nowIso: () => '2026-01-01T00:00:00.000Z',
    },
  };
}

function insertFile(
  db: DatabaseHandle,
  blobHash: string,
  mime = 'application/pdf',
  fileName = 'scan.pdf',
): void {
  db.run(
    `INSERT INTO blobs (hash, relative_path, size, mime_type, ref_count, created_at)
     VALUES (?1, 'objects/test', 8, ?2, 1, 1)`,
    [blobHash, mime],
  );
  db.run(
    `INSERT INTO resources (id, hash, type, storage_mode, data, created_at, updated_at)
     VALUES ('res_pdf', 'h', 'file', 'external', NULL, 1, 1)`,
  );
  db.run(
    `INSERT INTO files (id, resource_id, blob_hash, sha256, file_name, size, "type", mime_type,
       status, created_at, updated_at, page_count)
     VALUES ('file_pdf', 'res_pdf', ?1, 'sha', ?2, 12, 'file', ?3, 'active', 1, 1, NULL)`,
    [blobHash, fileName, mime],
  );
}

describe('Rust pdf_processing_service.rs native stages', () => {
  it.each(['rebound', 'empty', 'newer'])('keeps foreground OCR from overwriting a changed source or cache (%s)', async mode => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const blobHash = storeBlob(new Uint8Array([1]));
    const pages = [{ pageIndex: 0, blobHash, compressedBlobHash: blobHash, width: 2, height: 2, mimeType: 'image/png' }];
    db.run("UPDATE files SET page_count=1, preview_json=? WHERE id='file_pdf'",
      [JSON.stringify({ pages, totalPages: 1, renderDpi: 150, renderedAt: 'now' })]);
    const cache = mode === 'empty' ? '[""]' : '["newer"]';
    const context = deps(db);
    const recognize = vi.fn(async () => {
      if (mode === 'rebound') db.run("UPDATE files SET blob_hash=NULL WHERE id='file_pdf'");
      else db.run("UPDATE files SET ocr_pages_json=? WHERE id='file_pdf'", [cache]);
      return 'stale text';
    });
    const runtime = new NativePdfStageRuntime({
      ...context.deps, ocr: () => ({ available: async () => true, recognize }),
    });
    const result = await runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    expect(recognize).toHaveBeenCalledOnce();
    expect(result.readyModes.includes('ocr')).toBe(mode === 'newer');
    expect(db.pluck("SELECT ocr_pages_json FROM files WHERE id='file_pdf'")).toBe(mode === 'rebound' ? null : cache);
    expect(db.pluck("SELECT ocr_text FROM resources WHERE id='res_pdf'")).toBeNull();
  });

  it.each(['offline', 'cancel', 'marker'])('keeps the original cache when no new page succeeded (%s)', async mode => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const blobHash = storeBlob(new Uint8Array([1]));
    const pages = [0, 1].map(pageIndex => ({
      pageIndex, blobHash, compressedBlobHash: blobHash, width: 2, height: 2, mimeType: 'image/png',
    }));
    const cache = JSON.stringify({ totalPages: 2, pages: [{ pageIndex: 0, text: 'previous', confidence: 0.91 }] });
    db.run("UPDATE files SET page_count = 2, preview_json = ?1, ocr_pages_json = ?2 WHERE id = 'file_pdf'",
      [JSON.stringify({ pages, totalPages: 2, renderDpi: 150, renderedAt: 'now' }), cache]);
    db.run("UPDATE resources SET ocr_text = 'original formatting' WHERE id = 'res_pdf'");
    const context = deps(db);
    const controller = new AbortController();
    const recognize = vi.fn(async () => {
      if (mode === 'offline') throw new Error('offline');
      if (mode === 'cancel') controller.abort();
      return mode === 'marker' ? '__OCR_FAILED__' : 'late reply';
    });
    const runtime = new NativePdfStageRuntime({
      ...context.deps,
      ocr: () => ({ available: async () => true, recognize }),
    });
    const result = await runtime.run('file_pdf', 'ocr_processing', controller.signal, { progress() {}, status() {} });
    expect(recognize).toHaveBeenCalledOnce();
    if (mode === 'cancel') expect(context.indexed).toEqual([]);
    else expect(result.failedStages).toMatchObject([{ stage: 'ocr_processing', retriable: true }]);
    expect(db.pluck("SELECT ocr_pages_json FROM files WHERE id = 'file_pdf'")).toBe(cache);
    expect(db.pluck("SELECT ocr_text FROM resources WHERE id = 'res_pdf'")).toBe('original formatting');
  });

  it.each(['page text', ''])('advertises only nonempty OCR when paused after a page containing "%s"', async text => {
    const { db, base } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const pages = [0, 1].map(pageIndex => {
      const blobHash = storeBlob(Uint8Array.of(pageIndex));
      return { pageIndex, blobHash, compressedBlobHash: blobHash, width: 2, height: 2, mimeType: 'image/png' };
    });
    db.run("UPDATE files SET page_count = 2, preview_json = ?1 WHERE id = 'file_pdf'",
      [JSON.stringify({ pages, totalPages: 2, renderDpi: 150, renderedAt: 'now' })]);
    let release!: (value: string) => void;
    const delayed = new Promise<string>(resolve => { release = resolve; });
    const runtime = new NativePdfStageRuntime({
      ...deps(db).deps,
      ocr: () => ({ available: async () => true, recognize: async (_url, bytes) => bytes[0] === 0 ? text : delayed }),
    });
    const service = new PdfProcessingService({ db, appDataDir: base, events: { emit() {} }, runtime });
    try {
      await service.startPipeline('file_pdf');
      await vi.waitFor(() => expect(service.getStatus('file_pdf')?.progress.currentPage).toBe(1));
      expect(service.cancel('file_pdf')).toBe(true);
      expect(service.getStatus('file_pdf')).toMatchObject({
        stage: 'cancelled',
        progress: { stage: 'cancelled', currentPage: 1, totalPages: 2, readyModes: text ? ['image', 'ocr'] : ['image'] },
      });
    } finally {
      release('late reply');
      await service.dispose();
    }
    expect(JSON.parse(db.pluck<string>("SELECT ocr_pages_json FROM files WHERE id = 'file_pdf'")!))
      .toMatchObject({ coveredPages: 1, pages: [{ pageIndex: 0 }] });
  });

  it.each(['model', 'read'])('preserves good and blank pages after %s failure; retry only reprocesses the failed page', async (failure) => {
    const { db, base } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const pages = [0, 1, 2].map(pageIndex => {
      const blobHash = storeBlob(new Uint8Array([pageIndex]));
      return { pageIndex, blobHash, compressedBlobHash: blobHash, width: 2, height: 2, mimeType: 'image/png' };
    });
    db.run("UPDATE files SET page_count = 3, preview_json = ?1, extracted_text = '引言' WHERE id = 'file_pdf'",
      [JSON.stringify({ pages, totalPages: 3, renderDpi: 150, renderedAt: 'now' })]);
    const context = deps(db);
    const calls: number[] = [];
    let offline = true;
    const files = context.deps.files();
    const read = files.readBytes.bind(files);
    vi.spyOn(files, 'readBytes').mockImplementation(async (filePath) => {
      if (offline && failure === 'read' && filePath === tempHashes.get(pages[1]!.blobHash)?.path) {
        throw new Error('local page temporarily unreadable');
      }
      return read(filePath);
    });
    const runtime = new NativePdfStageRuntime({
      ...context.deps,
      ocr: () => ({
        available: async () => true,
        recognize: async (_url, bytes) => {
          const index = bytes[0]!;
          calls.push(index);
          if (offline && index === 1) throw new Error('offline');
          return ['已识别', 'retried', '  '][index]!;
        },
      }),
    });
    const service = new PdfProcessingService({ db, appDataDir: base, events: { emit() {} }, runtime });
    const run = async (retry: boolean) => {
      if (retry) await service.retry('file_pdf');
      else await service.startPipeline('file_pdf');
      await vi.waitFor(() => expect(service.isRunning('file_pdf')).toBe(false));
      return service.getStatus('file_pdf');
    };
    try {
      const partial = await run(false);
      expect(partial).toMatchObject({
        stage: 'completed_with_issues',
        progress: { readyModes: ['text', 'image', 'ocr'], failedStages: [{ stage: 'ocr_processing', retriable: true }] },
      });
      expect(db.pluck("SELECT ocr_text FROM resources WHERE id = 'res_pdf'")).toBe('第 1 页\n已识别');
      calls.length = 0;
      offline = false;
      expect(await run(true)).toMatchObject({ stage: 'completed' });
      expect(calls).toEqual([1]);
      expect(db.pluck("SELECT ocr_text FROM resources WHERE id = 'res_pdf'")).toBe('第 1 页\n已识别\n\n第 2 页\nretried');
      expect(await run(false)).toMatchObject({ stage: 'completed' });
      expect(calls).toEqual([1]);
    } finally {
      await service.dispose();
    }
  });

  it.each([
    { threshold: 0, text: null, count: 1, stored: null, expected: 0 },
    { threshold: 0, text: '', count: 1, stored: null, expected: 0 },
    { threshold: 100, text: null, count: 0, stored: null, expected: 0 },
    { threshold: 100, text: null, count: 1, stored: '[""]', expected: 0 },
    { threshold: 100, text: ' \u3000' + '汉A𠮷'.repeat(33) + '\n', count: 1, stored: null, expected: 1 },
    { threshold: 100, text: '汉A𠮷'.repeat(33) + 'Z', count: 1, stored: null, expected: 0 },
    { threshold: 100, text: 'A'.repeat(49) + '\f\f' + '汉'.repeat(49), count: 1, stored: null, expected: 1 },
  ])('checks only actionable scanned pages before contacting an OCR provider ($threshold, $text, $count, $stored)', async ({
    threshold, text, count, stored, expected,
  }) => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const blobHash = storeBlob(new Uint8Array([9]));
    const pages = count === 0 ? [] : [
      { pageIndex: 0, blobHash, compressedBlobHash: blobHash, width: 2, height: 2, mimeType: 'image/png' },
    ];
    db.run("UPDATE files SET page_count = ?1, preview_json = ?2, extracted_text = ?3, ocr_pages_json = ?4 WHERE id = 'file_pdf'",
      [count, JSON.stringify({ pages, totalPages: count, renderDpi: 150, renderedAt: 'now' }), text, stored]);
    const context = deps(db);
    const available = vi.fn(async () => true);
    const recognize = vi.fn(async () => 'recognized');
    const runtime = new NativePdfStageRuntime({
      ...context.deps,
      ocrConfig: () => ({ ...context.deps.ocrConfig(), pdfTextThreshold: threshold }),
      ocr: () => ({ available, recognize }),
    });
    const result = await runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    expect(available).toHaveBeenCalledTimes(expected);
    expect(recognize).toHaveBeenCalledTimes(expected);
    if (!text && !expected) {
      expect(result.readyModes).not.toContain('ocr');
      expect(result.failedStages).toMatchObject([{ stage: 'ocr_processing' }]);
      expect(db.pluck("SELECT ocr_pages_json FROM files WHERE id = 'file_pdf'")).toBe(stored);
    }
  });

  it('compresses upload previews, OCRs scanned pages and indexes without re-extracting (Rust has no Stage 1/1.5)', async () => {
    const { db, base } = freshDb();
    fs.writeFileSync(path.join(base, 'scan.pdf'), '%PDF-1.4');
    const blobHash = storeBlob(new Uint8Array(Buffer.from('%PDF-1.4')));
    insertFile(db, blobHash);
    db.run("UPDATE files SET page_count = 2 WHERE id = 'file_pdf'");
    const context = deps(db, { pdfium: pdfium(new Uint8Array(), '') });
    const runtime = new NativePdfStageRuntime(context.deps);
    // Upload renders the preview (Stage 1-2 run in create_file_with_doc_data_in_folder).
    expect(runtime.backfillMissingPreviews(10)).toBe(1);
    await vi.waitFor(() => {
      expect(db.pluck<unknown>("SELECT preview_json FROM files WHERE id = 'file_pdf'")).not.toBeNull();
    }, { timeout: 10_000 });
    const extractedBefore = db.pluck<unknown>("SELECT extracted_text FROM files WHERE id = 'file_pdf'");
    const statuses: Array<[ProcessingStage, ProcessingProgress | null | undefined]> = [];

    const result = await runtime.run(
      'file_pdf',
      'text_extraction',
      new AbortController().signal,
      {
        progress: (stage, value) => context.progress.push([stage, value]),
        status: (stage, value) => statuses.push([stage, value]),
      },
    );

    expect(result.readyModes).toEqual(expect.arrayContaining(['image', 'ocr']));
    expect(result.readyModes).not.toContain('text');
    expect(result.totalPages).toBe(2);
    expect(context.indexed).toEqual(['res_pdf']);
    const file = db.get<Record<string, unknown>>(
      "SELECT extracted_text, preview_json, ocr_pages_json, page_count FROM files WHERE id = 'file_pdf'",
    )!;
    expect(file['extracted_text']).toBe(extractedBefore);
    expect(file['page_count']).toBe(2);
    const preview = JSON.parse(String(file['preview_json'])) as {
      pages: Array<{ pageIndex: number; blobHash: string; width: number; height: number }>;
    };
    expect(preview.pages).toHaveLength(2);
    expect(preview).toMatchObject({ isTruncated: false, maxRenderedPages: 2 });
    expect(preview.pages[0]).toMatchObject({ pageIndex: 0, width: 2, height: 2 });
    expect(preview.pages[0]!.blobHash).not.toBe(blobHash);
    const ocr = JSON.parse(String(file['ocr_pages_json'])) as { totalPages: number; pages: unknown[] };
    expect(ocr.totalPages).toBe(2);
    expect(ocr.pages).toHaveLength(2);
    expect(String(db.pluck('SELECT ocr_text FROM resources WHERE id = ?1', ['res_pdf'])))
      .toContain('扫描页 OCR 文本');
    const stages = context.progress.map(([stage]) => stage);
    expect(stages).toEqual(expect.arrayContaining(['page_compression', 'ocr_processing', 'vector_indexing']));
    expect(stages).not.toContain('text_extraction');
    expect(stages).not.toContain('page_rendering');
    expect(statuses.map(([stage, value]) => [stage, value?.percent ?? null])).toEqual([
      ['page_compression', null], ['page_compression', 5], ['ocr_processing', null], ['vector_indexing', null],
    ]);
    expect(context.progress.filter(([stage]) => stage === 'vector_indexing').map(([, value]) => value)).toEqual(
      [75, 85, 95].map(percent => ({
        stage: 'vector_indexing', totalPages: 2, percent, readyModes: ['image', 'ocr'], mediaType: 'pdf',
      })),
    );
  });

  it('backfills missing previews for historical PDFs with page_count', async () => {
    const { db } = freshDb();
    const blobHash = storeBlob(new Uint8Array(Buffer.from('%PDF-1.4')));
    insertFile(db, blobHash);
    db.run("UPDATE files SET page_count = 2 WHERE id = 'file_pdf'");
    const context = deps(db, { pdfium: pdfium(new Uint8Array(), 'page text') });
    const runtime = new NativePdfStageRuntime(context.deps);

    expect(runtime.backfillMissingPreviews(10)).toBe(1);
    await vi.waitFor(() => {
      const previewJson = db.pluck<unknown>("SELECT preview_json FROM files WHERE id = 'file_pdf'");
      expect(previewJson).not.toBeNull();
    }, { timeout: 10_000 });
  });

  it('detects gaps inside a capped preview and reports partial text when OCR is disabled', async () => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const blobHash = storeBlob(new Uint8Array([2]));
    const page = (pageIndex: number) => ({ pageIndex, blobHash, compressedBlobHash: blobHash, width: 2, height: 2, mimeType: 'image/jpeg' });
    const preview = { pages: [page(0), page(2)], totalPages: 3, renderDpi: 150, renderedAt: 'now' };
    const saved = JSON.stringify({ totalPages: 3, pages: [{ pageIndex: 0, text: 'kept' }] });
    db.run("UPDATE files SET page_count = 3, preview_json = ?1, ocr_pages_json = ?2 WHERE id = 'file_pdf'",
      [JSON.stringify(preview), saved]);
    expect(listPdfIdsMissingPreview(db, 10, 2)).toEqual(['file_pdf']);
    expect(listPdfIdsMissingPreview(db, 10, 1)).toEqual([]);
    preview.pages.splice(1, 0, page(1));
    db.run("UPDATE files SET preview_json = ?1 WHERE id = 'file_pdf'", [JSON.stringify(preview)]);
    expect(listPdfIdsMissingPreview(db, 10, 2)).toEqual([]);
    const context = deps(db);
    const runtime = new NativePdfStageRuntime({
      ...context.deps, ocrConfig: () => ({ ...context.deps.ocrConfig(), ocrScannedPdf: false }),
    });
    const result = await runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    expect(result.readyModes).toContain('ocr');
    expect(result.failedStages).toMatchObject([{ stage: 'ocr_processing', retriable: true, message: expect.stringContaining('2 页') }]);
    expect(db.pluck("SELECT ocr_pages_json FROM files WHERE id = 'file_pdf'")).toBe(saved);
  });

  it('backfills a missing first page once even when later cached pages meet the cap', async () => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const second = { pageIndex: 1, blobHash: storeBlob(new Uint8Array([2])), width: 2, height: 2, mimeType: 'image/jpeg' };
    const preview = { pages: [second], totalPages: 2, renderDpi: 150, renderedAt: 'now' };
    db.run("UPDATE files SET page_count = 2, preview_json = ?1 WHERE id = 'file_pdf'", [JSON.stringify(preview)]);
    db.run("INSERT OR REPLACE INTO vfs_indexing_config (key, value, updated_at) VALUES ('indexing.pdf_preview_max_pages', '1', 1)");
    const runtime = new NativePdfStageRuntime(deps(db, { pdfium: pdfium(new Uint8Array(), '') }).deps);
    const tracked: Promise<void>[] = [];
    const scope = { signal: new AbortController().signal, track: (task: Promise<void>) => tracked.push(task) };
    expect(runtime.backfillMissingPreviews(10, scope)).toBe(1);
    await Promise.all(tracked);
    const stored = parsePreviewJson(db.pluck<string>("SELECT preview_json FROM files WHERE id = 'file_pdf'")!);
    expect(stored?.pages).toMatchObject([{ pageIndex: 0 }, second]);
    expect(stored?.isTruncated).toBe(false);
    expect(runtime.backfillMissingPreviews(10, scope)).toBe(0);
    db.run("UPDATE files SET preview_json = ?1 WHERE id = 'file_pdf'",
      [JSON.stringify({ ...preview, pages: [{ ...second, pageIndex: '1' }] })]);
    expect(runtime.backfillMissingPreviews(10, scope)).toBe(0);
  });

  it.each(['missing image', 'duplicate page', 'short file count', 'empty preview'])(
    'restores missing scan pages without repeating cached OCR (%s)', async scenario => {
      const { db } = freshDb();
      insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
      const blobHash = storeBlob(new Uint8Array([1, 2, 3]));
      const first = { pageIndex: 0, blobHash, compressedBlobHash: blobHash, width: 2, height: 2, mimeType: 'image/jpeg' };
      const pages = scenario === 'empty preview' ? [] : [first];
      if (scenario === 'duplicate page') pages.push(first);
      if (scenario === 'missing image') {
        pages.push({ ...first, pageIndex: 1, blobHash: 'missing', compressedBlobHash: 'missing' });
      }
      const totalPages = pages.length ? 2 : 0;
      const preview = { pages, renderDpi: 150, totalPages, renderedAt: 'now' };
      db.run("UPDATE files SET page_count = ?1, preview_json = ?2, ocr_pages_json = ?3 WHERE id = 'file_pdf'", [
        scenario === 'short file count' ? 1 : totalPages, JSON.stringify(preview), JSON.stringify(['first']),
      ]);
      const context = deps(db, { pdfium: pdfium(new Uint8Array(), '') });
      const recognize = vi.fn(async () => 'second');
      const runtime = new NativePdfStageRuntime({
        ...context.deps, ocr: () => ({ available: async () => true, recognize }),
      });
      const result = await runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
      expect(result).toMatchObject({ totalPages: 2, readyModes: expect.arrayContaining(['image', 'ocr']) });
      expect(result.failedStages).toBeUndefined();
      expect(recognize).toHaveBeenCalledOnce();
      const stored = parsePreviewJson(db.pluck<string>("SELECT preview_json FROM files WHERE id = 'file_pdf'")!);
      expect(stored?.pages.map(p => p.pageIndex)).toEqual([0, 1]);
      if (pages.length) expect(stored?.pages[0]?.blobHash).toBe(blobHash);
      expect(db.pluck<string>("SELECT ocr_text FROM resources WHERE id = 'res_pdf'")).toContain('second');
    },
  );

  it('exposes the only readable OCR page when two other pages fail', async () => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const pages = [0, 1, 2].map(pageIndex => {
      const blobHash = storeBlob(new Uint8Array([pageIndex]));
      return { pageIndex, blobHash, compressedBlobHash: blobHash, width: 2, height: 2, mimeType: 'image/png' };
    });
    db.run("UPDATE files SET page_count = 3, preview_json = ?1, extracted_text = ?2 WHERE id = 'file_pdf'",
      [JSON.stringify({ pages, totalPages: 3, renderDpi: 150, renderedAt: 'now' }), 'intro\f\f']);
    const runtime = new NativePdfStageRuntime({
      ...deps(db).deps,
      ocr: () => ({ available: async () => true, recognize: async (_url, bytes) =>
        bytes[0] === 1 ? 'readable' : '__OCR_FAILED__' }),
    });
    const result = await runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    expect(result.readyModes).toEqual(expect.arrayContaining(['text', 'ocr']));
    expect(result.failedStages).toMatchObject([{ stage: 'ocr_processing', retriable: true }]);
    expect(db.pluck("SELECT ocr_text FROM resources WHERE id = 'res_pdf'")).toBe('第 2 页\nreadable');
  });

  it('only OCRs empty pages of long mixed PDFs after they enter the configured page range', async () => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const blobHash = storeBlob(new Uint8Array([1]));
    const pages = [0, 1, 2].map(pageIndex => ({
      pageIndex, blobHash, compressedBlobHash: blobHash, width: 2, height: 2, mimeType: 'image/jpeg',
    }));
    db.run("UPDATE files SET page_count = 3, preview_json = ?1, extracted_text = ?2 WHERE id = 'file_pdf'",
      [JSON.stringify({ pages, totalPages: 3, renderDpi: 150, renderedAt: 'now' }), 'x'.repeat(200) + '\f\fend']);
    db.run("INSERT OR REPLACE INTO vfs_indexing_config (key, value, updated_at) VALUES ('indexing.pdf_preview_max_pages', '1', 1)");
    const context = deps(db);
    const recognize = vi.fn(async () => 'middle');
    let enabled = true;
    const runtime = new NativePdfStageRuntime({
      ...context.deps, ocrConfig: () => ({ ...context.deps.ocrConfig(), enabled }),
      ocr: () => ({ available: async () => true, recognize }),
    });
    const run = () => runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    await run();
    db.run("UPDATE vfs_indexing_config SET value = '0' WHERE key = 'indexing.pdf_preview_max_pages'");
    enabled = false;
    expect((await run()).failedStages).toMatchObject([{ stage: 'ocr_processing', retriable: true }]);
    expect(recognize).not.toHaveBeenCalled();
    enabled = true;
    expect((await run()).readyModes).toEqual(expect.arrayContaining(['ocr', 'text']));
    await run();
    enabled = false;
    expect((await run()).failedStages).toBeUndefined();
    expect(recognize).toHaveBeenCalledOnce();
    expect(JSON.parse(db.pluck<string>("SELECT ocr_pages_json FROM files WHERE id = 'file_pdf'")!)).toMatchObject({
      totalPages: 3, pages: [{ pageIndex: 1 }],
    });
  });

  it.each(['complete preview', 'missing first page', 'cached second OCR'])(
    'limits OCR by physical page without trimming the preview or existing OCR (%s)', async scenario => {
      const { db } = freshDb();
      insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
      const blobHash = storeBlob(new Uint8Array([1]));
      const second = { pageIndex: 1, blobHash, width: 2, height: 2, mimeType: 'image/jpeg' };
      const pages = scenario === 'complete preview' ? [{ ...second, pageIndex: 0, compressedBlobHash: blobHash }, second] : [second];
      const cached = scenario === 'cached second OCR'
        ? JSON.stringify({ totalPages: 2, coveredPages: 0, pages: [{ pageIndex: 1, text: 'second' }] }) : null;
      db.run("UPDATE files SET page_count = 2, preview_json = ?1, ocr_pages_json = ?2 WHERE id = 'file_pdf'",
        [JSON.stringify({ pages, totalPages: 2, renderDpi: 150, renderedAt: 'now' }), cached]);
      db.run("INSERT OR REPLACE INTO vfs_indexing_config (key, value, updated_at) VALUES ('indexing.pdf_preview_max_pages', '1', 1)");
      const context = deps(db, { pdfium: pdfium(new Uint8Array(), '') });
      const recognize = vi.fn(async () => 'second').mockResolvedValueOnce('first');
      const runtime = new NativePdfStageRuntime({
        ...context.deps, ocr: () => ({ available: async () => true, recognize }),
      });
      const status = vi.fn();
      const run = () => runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status });
      expect((await run()).failedStages).toBeUndefined();
      expect(status).not.toHaveBeenCalledWith('page_compression');
      expect(recognize).toHaveBeenCalledOnce();
      const stored = parsePreviewJson(db.pluck<string>("SELECT preview_json FROM files WHERE id = 'file_pdf'")!);
      expect(stored?.pages.map(page => page.pageIndex)).toEqual([0, 1]);
      expect(stored?.pages[1]).toEqual(second);
      expect(JSON.parse(db.pluck<string>("SELECT ocr_pages_json FROM files WHERE id = 'file_pdf'")!)).toMatchObject({
        totalPages: 2, pages: cached ? [{ pageIndex: 0 }, { pageIndex: 1 }] : [{ pageIndex: 0 }],
      });
      db.run("UPDATE vfs_indexing_config SET value = '0' WHERE key = 'indexing.pdf_preview_max_pages'");
      expect((await run()).failedStages).toBeUndefined();
      expect(recognize).toHaveBeenCalledTimes(cached ? 1 : 2);
      expect(db.pluck<string>("SELECT ocr_text FROM resources WHERE id = 'res_pdf'")).toBe('第 1 页\nfirst\n\n第 2 页\nsecond');
    },
  );

  it.each(['ocr', 'text'])('leaves a retry when all previews are lost and only partial %s survives', async mode => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const saved = mode === 'ocr' ? JSON.stringify(['page one']) : null;
    db.run("UPDATE files SET page_count = 2, extracted_text = ?1, ocr_pages_json = ?2 WHERE id = 'file_pdf'",
      [mode === 'text' ? 'page 1' : '', saved]);
    const reader = pdfium(new Uint8Array(), '');
    vi.spyOn(reader, 'open').mockRejectedValue(new Error('Temporarily unavailable'));
    const runtime = new NativePdfStageRuntime(deps(db, { pdfium: reader }).deps);
    const result = await runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    expect(result.readyModes).toEqual([mode]);
    expect(result.failedStages).toMatchObject([{ stage: 'page_rendering', retriable: true }]);
    expect(db.pluck("SELECT ocr_pages_json FROM files WHERE id = 'file_pdf'")).toBe(saved);
  });

  it.each(['missing preview', 'missing blobs'])('keeps page two and retries only page one after rendering fails (%s)', async mode => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const preview = mode === 'missing preview' ? null : JSON.stringify({
      pages: [0, 1].map(pageIndex => ({
        pageIndex, blobHash: 'missing-' + pageIndex, width: 2, height: 2, mimeType: 'image/jpeg',
      })),
      renderDpi: 150, totalPages: 2, renderedAt: 'now',
    });
    db.run("UPDATE files SET page_count = 2, extracted_text = 'p1', preview_json = ?1 WHERE id = 'file_pdf'", [preview]);
    const reader = pdfium(new Uint8Array(), '');
    const document = await reader.open(new Uint8Array());
    const page = vi.spyOn(document, 'page').mockRejectedValueOnce(new Error('Page one render failed'));
    vi.spyOn(reader, 'open').mockResolvedValue(document);
    const recognize = vi.fn(async () => 'first').mockResolvedValueOnce('second');
    const runtime = new NativePdfStageRuntime({
      ...deps(db, { pdfium: reader }).deps, ocr: () => ({ available: async () => true, recognize }),
    });
    const run = () => runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    const partial = await run();
    expect(partial.failedStages).toMatchObject([{ retriable: true }]);
    expect(partial.readyModes).toContain('ocr');
    expect(JSON.parse(db.pluck<string>("SELECT ocr_pages_json FROM files WHERE id = 'file_pdf'")!))
      .toMatchObject({ coveredPages: 0, pages: [{ pageIndex: 1, blocks: [{ text: 'second' }] }] });
    expect((await run()).failedStages).toBeUndefined();
    expect(page.mock.calls).toEqual([[0], [1], [0]]);
    expect(recognize).toHaveBeenCalledTimes(2);
    expect(db.pluck("SELECT ocr_text FROM resources WHERE id = 'res_pdf'")).toBe('第 1 页\nfirst\n\n第 2 页\nsecond');
  });

  it('keeps OCR for the readable page and reports a missing page when the original cannot be opened', async () => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const blobHash = storeBlob(new Uint8Array([1]));
    const preview = { renderDpi: 150, totalPages: 2, renderedAt: 'now', pages: [
      { pageIndex: 0, blobHash, compressedBlobHash: blobHash, width: 2, height: 2, mimeType: 'image/jpeg' },
    ] };
    db.run("UPDATE files SET page_count = 2, preview_json = ?1 WHERE id = 'file_pdf'", [JSON.stringify(preview)]);
    const reader = pdfium(new Uint8Array(), '');
    vi.spyOn(reader, 'open').mockRejectedValue(new Error('Unreadable PDF'));
    const context = deps(db, { pdfium: reader, ocrText: 'first page' });
    const runtime = new NativePdfStageRuntime(context.deps);
    const result = await runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    expect(result.failedStages).toMatchObject([{ stage: 'page_rendering', retriable: true }]);
    expect(result.readyModes).toContain('ocr');
    expect(db.pluck<string>("SELECT ocr_text FROM resources WHERE id = 'res_pdf'")).toContain('first page');
  });

  it('persists physical page numbers when previews are truncated and an earlier OCR page is missing', async () => {
    const { db } = freshDb();
    insertFile(db, storeBlob(new TextEncoder().encode('%PDF-1.4')));
    const pageBlob = storeBlob(new Uint8Array([1, 2, 3]));
    const preview = { totalPages: 75, renderDpi: 150, renderedAt: 'recorded', isTruncated: true,
      pages: [ { pageIndex: 0, blobHash: 'missing' }, { pageIndex: 46, blobHash: pageBlob } ].map(p => ({
        ...p, compressedBlobHash: p.blobHash, width: 2, height: 2, mimeType: 'image/png',
      })) };
    db.run("UPDATE files SET page_count = 75, preview_json = ? WHERE id = 'file_pdf'", [JSON.stringify(preview)]);
    const context = deps(db, { ocrText: 'recognized page forty-seven' });
    const runtime = new NativePdfStageRuntime(context.deps);
    await runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    const stored = JSON.parse(db.pluck<string>('SELECT ocr_pages_json FROM files WHERE id = ?', ['file_pdf'])!);
    expect(stored).toMatchObject({ totalPages: 75, pages: [{ pageIndex: 46 }] });
    expect(db.pluck('SELECT ocr_text FROM resources WHERE id = ?', ['res_pdf']))
      .toBe('第 47 页\nrecognized page forty-seven');
  });

  it('a backfill whose scope is already aborted hands its task to the scope and renders nothing', async () => {
    const { db, base } = freshDb();
    fs.writeFileSync(path.join(base, 'scan.pdf'), '%PDF-1.4');
    insertFile(db, storeBlob(new Uint8Array(Buffer.from('%PDF-1.4'))));
    db.run("UPDATE files SET page_count = 2 WHERE id = 'file_pdf'");
    const context = deps(db, { pdfium: pdfium(new Uint8Array(), 'page text') });
    const runtime = new NativePdfStageRuntime(context.deps);
    const tracked: Array<Promise<void>> = [];
    expect(runtime.backfillMissingPreviews(10, { signal: AbortSignal.abort(), track: (task) => tracked.push(task) })).toBe(1);
    expect(tracked).toHaveLength(1);
    await tracked[0];
    expect(db.pluck<unknown>("SELECT preview_json FROM files WHERE id = 'file_pdf'")).toBeNull();
  });

  it('retries preview expansion without joining or publishing an aborted final page', async () => {
    const { db } = freshDb();
    const bytes = Uint8Array.of(1, 2);
    insertFile(db, storeBlob(bytes));
    const preview = JSON.stringify({
      pages: [{ pageIndex: 0, blobHash: storeBlob(bytes), width: 2, height: 2, mimeType: 'image/jpeg' }],
      renderDpi: 150, totalPages: 2, renderedAt: 'recorded', isTruncated: true, maxRenderedPages: 1,
    });
    db.run("UPDATE files SET page_count = 2, preview_json = ?1 WHERE id = 'file_pdf'", [preview]);
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const encode = vi.fn(async () => bytes).mockImplementationOnce(async () => { await delayed; return bytes; });
    const context = deps(db, { pdfium: pdfium(bytes, '') });
    const runtime = new NativePdfStageRuntime({ ...context.deps, nativeImage: () => ({ ...nativeImage, encode }) });
    const controller = new AbortController();
    const old = runtime.expandTruncatedPreview('file_pdf', controller.signal);
    await vi.waitFor(() => expect(encode).toHaveBeenCalledTimes(1));
    controller.abort();
    const next = runtime.expandTruncatedPreview('file_pdf');
    release();
    expect(await old).toBe(false);
    expect(await next).toBe(true);
    expect(encode).toHaveBeenCalledTimes(2);
    expect(await runtime.expandTruncatedPreview('file_pdf')).toBe(false);
  });

  it('expands eager-truncated (2-page) PDF previews up to PREVIEW_MAX_PAGES without re-rendering cached pages', async () => {
    const { db } = freshDb();
    const blobHash = storeBlob(new Uint8Array(Buffer.from('%PDF-1.4')));
    insertFile(db, blobHash);
    const cached0 = storeBlob(new Uint8Array([10, 11]));
    const cached1 = storeBlob(new Uint8Array([12, 13]));
    const eagerPreview = {
      pages: [
        { pageIndex: 0, blobHash: cached0, width: 2, height: 2, mimeType: 'image/jpeg' },
        { pageIndex: 1, blobHash: cached1, width: 2, height: 2, mimeType: 'image/jpeg' },
      ],
      renderDpi: 150,
      totalPages: 6,
      renderedAt: '2026-01-01T00:00:00Z',
      isTruncated: true,
      maxRenderedPages: 2,
    };
    db.run(
      "UPDATE files SET page_count = 6, preview_json = ?1, extracted_text = 'full text layer for all 6 pages' WHERE id = 'file_pdf'",
      [JSON.stringify(eagerPreview)],
    );
    const renderedPages: number[] = [];
    const expandedResources: string[] = [];
    const multiPagePdfium: NativePdfium = {
      async open() {
        return {
          pageCount: 6,
          async page(index: number) {
            renderedPages.push(index);
            return {
              index,
              width: 200,
              height: 300,
              async text() { return ''; },
              async render() {
                return { width: 2, height: 2, rgba: new Uint8Array(16).fill(index + 1) };
              },
            };
          },
          async close() {},
        };
      },
      async extractText() { return 'full text layer for all 6 pages'; },
    };
    const context = deps(db, { pdfium: multiPagePdfium });
    const runtime = new NativePdfStageRuntime({
      ...context.deps,
      onPreviewExpanded: (resourceId) => expandedResources.push(resourceId),
    });

    expect(await runtime.expandTruncatedPreview('file_pdf')).toBe(true);
    expect(renderedPages).toEqual([2, 3, 4, 5]);
    expect(expandedResources).toEqual(['res_pdf']);
    const updated = JSON.parse(String(db.pluck("SELECT preview_json FROM files WHERE id = 'file_pdf'"))) as {
      pages: Array<{ pageIndex: number; blobHash: string; compressedBlobHash?: string; mimeType: string }>;
      isTruncated: boolean;
      maxRenderedPages: number;
      totalPages: number;
    };
    expect(updated).toMatchObject({ totalPages: 6, isTruncated: false, maxRenderedPages: 6 });
    expect(updated.pages.map((p) => p.pageIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(updated.pages[0]!.blobHash).toBe(cached0);
    expect(updated.pages[1]!.blobHash).toBe(cached1);
    expect(updated.pages[2]!.mimeType).toBe('image/jpeg');
    expect(updated.pages[2]!.compressedBlobHash).toBe(updated.pages[2]!.blobHash);
    // Already expanded -> idempotent no-op.
    expect(await runtime.expandTruncatedPreview('file_pdf')).toBe(false);
  });

  it('expands >50-page PDFs in full by default (0), honors explicit indexing.pdf_preview_max_pages caps, and deduplicates concurrent calls', async () => {
    const { db } = freshDb();
    const blobHash = storeBlob(new Uint8Array(Buffer.from('%PDF-1.4')));
    insertFile(db, blobHash);
    const cached0 = storeBlob(new Uint8Array([1, 2]));
    const cached1 = storeBlob(new Uint8Array([3, 4]));
    const eagerPreview = {
      pages: [
        { pageIndex: 0, blobHash: cached0, width: 2, height: 2, mimeType: 'image/jpeg' },
        { pageIndex: 1, blobHash: cached1, width: 2, height: 2, mimeType: 'image/jpeg' },
      ],
      renderDpi: 150,
      totalPages: 64,
      renderedAt: '2026-01-01T00:00:00Z',
      isTruncated: true,
      maxRenderedPages: 2,
    };
    db.run(
      "UPDATE files SET page_count = 64, preview_json = ?1, extracted_text = 'text layer' WHERE id = 'file_pdf'",
      [JSON.stringify(eagerPreview)],
    );
    const renderedPages: number[] = [];
    const pdfium64: NativePdfium = {
      async open() {
        return {
          pageCount: 64,
          async page(index: number) {
            renderedPages.push(index);
            return {
              index,
              width: 200,
              height: 300,
              async text() { return ''; },
              async render() {
                return { width: 2, height: 2, rgba: new Uint8Array(16).fill((index % 250) + 1) };
              },
            };
          },
          async close() {},
        };
      },
      async extractText() { return 'text layer'; },
    };

    const context = deps(db, { pdfium: pdfium64 });
    const runtime = new NativePdfStageRuntime(context.deps);

    // 1. Explicit cap of 10 pages stops cleanly at 10.
    db.run(
      "INSERT OR REPLACE INTO vfs_indexing_config (key, value, updated_at) VALUES ('indexing.pdf_preview_max_pages', '10', 1)",
    );
    expect(await runtime.expandTruncatedPreview('file_pdf')).toBe(true);
    let updated = JSON.parse(String(db.pluck("SELECT preview_json FROM files WHERE id = 'file_pdf'"))) as {
      pages: Array<{ pageIndex: number }>;
      isTruncated: boolean;
      maxRenderedPages: number;
    };
    expect(updated.pages).toHaveLength(10);
    expect(updated).toMatchObject({ isTruncated: true, maxRenderedPages: 10 });
    expect(renderedPages).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);

    // 2. Raising config to 0 (unlimited) expands the remaining 54 pages beyond 50;
    //    concurrent calls share one render pass without duplicating any page.
    renderedPages.length = 0;
    db.run(
      "INSERT OR REPLACE INTO vfs_indexing_config (key, value, updated_at) VALUES ('indexing.pdf_preview_max_pages', '0', 2)",
    );
    const [first, second] = await Promise.all([
      runtime.expandTruncatedPreview('file_pdf'),
      runtime.expandTruncatedPreview('file_pdf'),
    ]);
    expect(first).toBe(true);
    expect(second).toBe(true);
    updated = JSON.parse(String(db.pluck("SELECT preview_json FROM files WHERE id = 'file_pdf'"))) as {
      pages: Array<{ pageIndex: number }>;
      isTruncated: boolean;
      maxRenderedPages: number;
    };
    expect(updated.pages).toHaveLength(64);
    expect(updated).toMatchObject({ isTruncated: false, maxRenderedPages: 64 });
    expect(renderedPages).toHaveLength(54);
    expect(renderedPages[0]).toBe(10);
    expect(renderedPages.at(-1)).toBe(63);
  });

  it('runs incremental OCR only on newly expanded PDF pages, updates resources.ocr_text, and caches blank pages', async () => {
    const { db } = freshDb();
    const blobHash = storeBlob(new Uint8Array(Buffer.from('%PDF-1.4')));
    insertFile(db, blobHash);
    const pageBlobs = Array.from({ length: 4 }, (_, i) => storeBlob(new Uint8Array([20 + i])));
    const preview = {
      pages: pageBlobs.map((hash, pageIndex) => ({
        pageIndex,
        blobHash: hash,
        compressedBlobHash: hash,
        width: 2,
        height: 2,
        mimeType: 'image/jpeg',
      })),
      renderDpi: 150,
      totalPages: 4,
      renderedAt: '2026-01-01T00:00:00Z',
      isTruncated: false,
      maxRenderedPages: 4,
    };
    const partialOcr = {
      total_pages: 2,
      pages: [
        { page_index: 0, blocks: [{ text: '已有第1页文本', bbox: { x: 0, y: 0, width: 1, height: 1 } }] },
        { page_index: 1, blocks: [{ text: '已有第2页文本', bbox: { x: 0, y: 0, width: 1, height: 1 } }] },
      ],
    };
    db.run(
      "UPDATE files SET page_count = 4, preview_json = ?1, ocr_pages_json = ?2 WHERE id = 'file_pdf'",
      [JSON.stringify(preview), JSON.stringify(partialOcr)],
    );
    db.run("UPDATE resources SET ocr_text = '旧的部分文本' WHERE id = 'res_pdf'");

    const ocrCalledBytes: number[] = [];
    const context = deps(db);
    const runtime = new NativePdfStageRuntime({
      ...context.deps,
      ocr: () => ({
        available: async () => true,
        recognize: async (_url, bytes) => {
          ocrCalledBytes.push(bytes[0]!);
          // Page 2 has text, page 3 is genuinely blank.
          return bytes[0] === 22 ? '新增第3页文本' : '   ';
        },
      }),
    });

    await runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    // Only pages 2 & 3 were OCR'd; pages 0 & 1 were reused from cache.
    expect(ocrCalledBytes.sort((a, b) => a - b)).toEqual([22, 23]);
    const storedOcr = JSON.parse(String(db.pluck("SELECT ocr_pages_json FROM files WHERE id = 'file_pdf'"))) as {
      totalPages: number;
      pages: Array<{ pageIndex: number; blocks: Array<{ text: string }> }>;
    };
    expect(storedOcr.totalPages).toBe(4);
    expect(storedOcr.pages.map((p) => p.pageIndex)).toEqual([0, 1, 2, 3]);
    expect(storedOcr.pages[2]!.blocks[0]!.text).toBe('新增第3页文本');
    expect(storedOcr.pages[3]!.blocks).toEqual([]);
    const resourceOcr = String(db.pluck("SELECT ocr_text FROM resources WHERE id = 'res_pdf'"));
    expect(resourceOcr).toContain('已有第1页文本');
    expect(resourceOcr).toContain('已有第2页文本');
    expect(resourceOcr).toContain('新增第3页文本');

    // Re-running does NOT re-OCR the cached blank page 3!
    ocrCalledBytes.length = 0;
    await runtime.run('file_pdf', 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    expect(ocrCalledBytes).toEqual([]);
  });
});

describe('Rust pdf_processing_service.rs media transcription hook', () => {
  it('delegates audio transcription to L18 mediaTranscriber and schedules transcript indexing', async () => {
    const { db } = freshDb();
    const blobHash = storeBlob(new Uint8Array(Buffer.from('audio-bytes')));
    insertFile(db, blobHash, 'audio/mpeg', 'clip.mp3');
    const requests: Array<{ fileId: string; imported: boolean }> = [];
    const segments: Array<{ completedSegments?: number | null; totalSegments?: number | null }> = [];
    const context = deps(db, {
      transcriber: {
        async transcribe(request) {
          requests.push({ fileId: request.fileId, imported: request.imported });
          request.onProgress({ stage: 'asr', percent: 50, completedSegments: 1, totalSegments: 2 });
          return { transcriptChars: 24, doneSegments: 2, totalSegments: 2, failedSegments: 0 };
        },
      },
    });
    const runtime = new NativePdfStageRuntime(context.deps);

    const result = await runtime.run(
      'file_pdf',
      'queued',
      new AbortController().signal,
      {
        progress: (stage, value, detail) => {
          context.progress.push([stage, value]);
          if (detail !== undefined) segments.push(detail);
        },
        status: () => undefined,
      },
    );

    expect(requests).toEqual([{ fileId: 'file_pdf', imported: false }]);
    expect(result.readyModes).toEqual(['text']);
    expect(result).toMatchObject({ completedSegments: 2, totalSegments: 2 });
    expect(context.indexed).toEqual(['res_pdf']);
    expect(context.progress.map(([stage]) => stage)).toEqual(['asr', 'indexing']);
    expect(segments).toEqual([
      { completedSegments: 1, totalSegments: 2 },
      { completedSegments: 2, totalSegments: 2 },
    ]);
  });

  it('fails explicitly until the L18 mediaTranscriber provider is on main', async () => {
    const { db } = freshDb();
    const blobHash = storeBlob(new Uint8Array(Buffer.from('audio-bytes')));
    insertFile(db, blobHash, 'audio/mpeg', 'clip.mp3');
    const runtime = new NativePdfStageRuntime(deps(db).deps);

    await expect(runtime.run(
      'file_pdf',
      'queued',
      new AbortController().signal,
      { progress: () => undefined, status: () => undefined },
    )).rejects.toThrow(
      'media transcriber not registered (L18 mediaTranscriber 待 ds-mig/L18-media-docs 合入 main)',
    );
  });
});
