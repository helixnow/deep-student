import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { setupVfsDatabase } from './support/migrated-storage.ts';
import { createNodeFiles } from '../../../platform/files/index.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { EmbeddingRuntime, VfsLanceRow } from '../api.ts';
import { VfsEmbeddingPipeline } from '../src/embedding.ts';
import { VfsFullIndexingService } from '../src/index-service.ts';
import { NativePdfStageRuntime, defaultPdfOcrConfig } from '../src/pdf-runtime.ts';
import { VfsOcrRecovery } from '../src/ocr-recovery.ts';
import { VfsUnitIndexService } from '../src/unit-sync-service.ts';
import { syncUnitsAfterPreviewExpansion } from '../src/runtime-adapter.ts';
import { getFullResource } from '../repository/index-units.ts';
import { listPdfIdsMissingPreview } from '../repository/pdf.ts';
import { getIndexState } from '../repository/index-state.ts';
import { bindRealOwner } from './support/real-owner.ts';

const freshDb = setupVfsDatabase('vfs-full-pdf-629-', bindRealOwner);

function createEmbeddingTracker() {
  const embeddedTexts: string[] = [];
  const vec = new Array<number>(128).fill(0.125);
  const runtime: EmbeddingRuntime = {
    getEmbeddingModelConfig: async () => ({ id: 'cfg-text', model: 'bge-m3' }),
    callEmbeddingApi: async (texts: string[]) => {
      embeddedTexts.push(...texts);
      return texts.map(() => vec);
    },
    modelFingerprintForConfig: (config) => `fp:${config.id}:${config.model}`,
  };
  return { runtime, embeddedTexts };
}

function createFakeLanceStore(db: DatabaseHandle) {
  const rows: VfsLanceRow[] = [];
  const deletedResources: string[] = [];
  const store: import('../src/index-service.ts').IndexingLanceStore = {
    nextUnitGeneration: () => 1,
    ensureModelProfileWithFingerprint: () => {
      db.run(`INSERT OR IGNORE INTO vfs_index_profiles
        (id, model_fingerprint, model_config_id, model_name, dimension, modality, embedding_protocol,
         schema_version, lance_table_name, active_generation, state, ann_metric, ann_index_version, created_at, updated_at)
        VALUES ('profile-629', 'fp:cfg-text:bge-m3', 'cfg-text', 'bge-m3', 128, 'text', 'text-embedding-v1',
                1, 'vfs_emb_text_128', 0, 'active', 'exact', 0, 0, 0)`);
      db.run(`INSERT INTO vfs_embedding_dims
        (dimension, modality, lance_table_name, record_count, created_at, last_used_at, active_profile_id)
        VALUES (128, 'text', 'vfs_emb_text_128', 0, 0, 0, 'profile-629')
        ON CONFLICT(dimension, modality) DO UPDATE SET active_profile_id = 'profile-629'`);
      return { id: 'profile-629' };
    },
    writeChunks: async (_modality, nextRows) => { rows.push(...nextRows); },
    deleteByResource: async (_modality, resourceId) => {
      deletedResources.push(resourceId);
      return 0;
    },
    deleteByEmbeddingIds: async () => 0,
    deleteByUnitExceptIds: async () => 0,
  };
  return { store, rows, deletedResources };
}

async function createScannedPdf(totalPages: number) {
  const { db, storage } = freshDb();
  const owner = bindRealOwner(db);
  const blobsDir = path.join(storage.locations.activeDir, 'vfs_blobs');
  const bytes = new Uint8Array([1, 2, 3]);
  const persisted = await owner.blobs.persistBlob(db, blobsDir, bytes, 'jpg');
  const blobHash = owner.blobs.storeBlob(db, blobsDir, bytes, 'image/jpeg', 'jpg', persisted).hash;
  const preview = JSON.stringify({
    pages: Array.from({ length: totalPages }, (_, pageIndex) => ({ pageIndex, blobHash, width: 12, height: 12, mimeType: 'image/jpeg' })),
    totalPages, renderedAt: 'now', renderDpi: 150,
  });
  const file = owner.files.createFileWithDocDataInFolder(
    db, 'scan-test', 'scan.pdf', 128, 'file', 'application/pdf', null, null, null, preview, null, totalPages,
  );
  const unitIndex = new VfsUnitIndexService({ database: db, repositories: () => owner });
  const { runtime, embeddedTexts } = createEmbeddingTracker();
  const { store } = createFakeLanceStore(db);
  return { db, owner, blobsDir, blobHash, bytes, file, unitIndex, runtime, embeddedTexts, store };
}

describe('Issue #629: full PDF preview expansion, textbook unit sync, incremental OCR, and index consistency', () => {
  it.each(['file trashed', 'resource trashed', 'file replaced'])(
    'stops PDF recovery before dispatch if the source changes during a preview read (%s)', async change => {
      const { db, owner, blobsDir, blobHash, bytes, file } = await createScannedPdf(2);
      const resource = getFullResource(db, file.resourceId!)!;
      const files = createNodeFiles({ roots: [{ name: 'appData', path: blobsDir }] });
      const reads: Uint8Array[] = [];
      const progress: string[] = [];
      let calls = 0;
      const recovery = new VfsOcrRecovery({
        db, blobsDir, repositories: () => owner,
        readBytes: async pagePath => {
          const page = await files.readBytes(pagePath);
          reads.push(page);
          if (reads.length === 1) {
            if (change === 'file trashed') owner.files.deleteFile(db, file.id);
            else if (change === 'resource trashed') db.run('UPDATE resources SET deleted_at = 1 WHERE id = ?1', [resource.id]);
            else db.run('UPDATE files SET blob_hash = ?1 WHERE id = ?2', [blobHash, file.id]);
          }
          return page;
        },
        provider: { available: async () => true, recognize: async () => { calls++; return 'obsolete'; } },
      });
      expect(await recovery.recover(resource, event => progress.push(String(event.type)))).toBeNull();
      expect(reads).toEqual([bytes, bytes]);
      expect(calls).toBe(0);
      expect(progress).toEqual(['auto_ocr_started']);
      expect(db.pluck('SELECT ocr_pages_json FROM files WHERE id = ?1', [file.id])).toBeNull();
      expect(db.pluck('SELECT ocr_text FROM resources WHERE id = ?1', [resource.id])).toBeNull();
    },
  );

  it.each([
    { phase: 'read', disabled: false },
    { phase: 'recognize', disabled: false },
    { phase: 'reject', disabled: false },
    { phase: 'recognize', disabled: true },
  ])('discards an interrupted OCR batch after restore during $phase (disabled=$disabled)', async ({ phase, disabled }) => {
    const { db, owner, blobsDir, bytes, file, unitIndex, runtime, embeddedTexts, store } = await createScannedPdf(2);
    const resourceId = file.resourceId!;
    const progress: unknown[] = [];
    let arrivals = 0;
    const interrupt = async () => {
      const page = ++arrivals;
      if (page === 1) {
        // Let both workers enter the same operation before the first result arrives.
        await Promise.resolve();
        owner.files.deleteFile(db, file.id);
      } else if (page === 2) {
        // Drain the first result while trashed, then deliver the second after restore.
        await new Promise<void>(resolve => setImmediate(resolve));
        owner.files.restoreFile(db, file.id);
        if (disabled) owner.indexStates.markDisabled(db, resourceId);
      }
    };
    let calls = 0;
    const ocrRecovery = new VfsOcrRecovery({
      db, blobsDir, repositories: () => owner,
      readBytes: async () => {
        if (phase === 'read') await interrupt();
        return bytes;
      },
      provider: {
        available: async () => true,
        recognize: async () => {
          const call = ++calls;
          if (phase !== 'read') await interrupt();
          if (phase === 'reject' && call === 1) throw new Error('offline');
          return `第 ${call} 次识别返回的扫描文档内容足够长以生成分块`;
        },
      },
    });
    const indexing = new VfsFullIndexingService({
      db, pipeline: new VfsEmbeddingPipeline(runtime, store), lanceStore: store, ocrRecovery,
      unitSync: { syncResourceUnits: id => unitIndex.syncResourceUnitsForResource(id).length },
      events: { emit: (_, payload) => progress.push(payload) },
    });

    expect(await indexing.processPendingBatch(1)).toEqual([0, 1]);
    const pages = () => db.pluck<string>('SELECT ocr_pages_json FROM files WHERE id = ?1', [file.id]);
    const segments = () => Number(db.pluck('SELECT COUNT(*) FROM vfs_index_segments'));
    expect(getIndexState(db, resourceId)).toMatchObject({ state: disabled ? 'disabled' : 'pending', retry_count: 0 });
    expect(progress).toEqual([expect.objectContaining({ type: 'auto_ocr_started' })]);
    expect(calls).toBe(phase === 'read' ? 0 : 2);
    expect(pages()).toBeNull();
    expect(db.pluck('SELECT ocr_text FROM resources WHERE id = ?1', [resourceId])).toBeNull();
    expect(segments()).toBe(0);
    expect(embeddedTexts).toEqual([]);

    if (disabled) {
      expect(await indexing.processPendingBatch(1)).toEqual([0, 0]);
      return;
    }
    expect(await indexing.processPendingBatch(1)).toEqual([1, 0]);
    expect(getIndexState(db, resourceId)?.state).toBe('indexed');
    expect(segments()).toBe(2);
    expect(JSON.parse(pages()!)).toMatchObject({ covered_pages: 2, pages: [{ page_index: 0 }, { page_index: 1 }] });
    expect(progress.at(-1)).toMatchObject({ type: 'auto_ocr_completed', totalPages: 2, successCount: 2, failCount: 0 });
  });

  it.each(['immediate', 'cancelled', 'unavailable'])('indexes the missing mixed-PDF page on %s retry without replacing other segments', async mode => {
    const { db, owner, blobsDir, file, unitIndex, runtime, embeddedTexts, store, blobHash } = await createScannedPdf(3);
    const id = file.resourceId!;
    const native = 'Native text from the first page. '.repeat(4).trim();
    const second = 'Recovered scan on the second page.';
    const third = 'Previously indexed text from the last page.';
    owner.files.updatePdfExtractedText(db, file.id, native + '\f\f', 3);
    owner.files.updatePdfOcrPages(db, file.id, JSON.stringify({ totalPages: 3, pages: [{ pageIndex: 2, text: third }] }));
    const preview = JSON.parse(file.previewJson!);
    for (const page of preview.pages) page.compressedBlobHash = blobHash;
    owner.files.updatePdfPreview(db, file.id, JSON.stringify(preview), 3);
    const indexing = new VfsFullIndexingService({
      db, pipeline: new VfsEmbeddingPipeline(runtime, store), lanceStore: store,
      unitSync: { syncResourceUnits: key => unitIndex.syncResourceUnitsForResource(key).length },
    });
    await indexing.indexResource(id);
    expect(embeddedTexts).toEqual([native, third]);
    const units = () => owner.embeddingUnits.getByResource(db, id);
    const before = units();
    const segments = () => db.all('SELECT unit_id, lance_row_id FROM vfs_index_segments');
    const original = segments();
    expect(original).toHaveLength(2);
    expect(getIndexState(db, id)?.state).toBe('indexed');

    const files = createNodeFiles({ roots: [{ name: 'appData', path: blobsDir }] });
    let calls = 0;
    let available = mode !== 'unavailable';
    const pdf = new NativePdfStageRuntime({
      db, blobsDir, appDataDir: blobsDir, files: () => files, repositories: () => owner,
      pdfium: () => undefined, nativeImage: () => undefined, imageQuality: () => undefined,
      indexing: () => available ? indexing : undefined, ocrConfig: defaultPdfOcrConfig, chatModelIsMultimodal: async () => false,
      ocr: () => ({ available: async () => true, recognize: async () => { calls++; return second; } }),
    });
    if (mode !== 'immediate') {
      const controller = new AbortController();
      const first = await pdf.run(file.id, 'ocr_processing', controller.signal, {
        progress(stage, value) {
          if (mode === 'cancelled' && stage === 'ocr_processing' && value.currentPage === 3) controller.abort();
        },
        status() {},
      });
      if (mode === 'cancelled') expect(controller.signal.aborted).toBe(true);
      else expect(first.failedStages).toContainEqual(expect.objectContaining({ stage: 'vector_indexing' }));
      expect(owner.files.getFile(db, file.id)?.ocrPagesJson).toContain(second);
      expect(segments()).toEqual(original);
      expect(getIndexState(db, id)?.state).toBe('indexed');
      available = true;
    }
    const result = await pdf.run(file.id, 'ocr_processing', new AbortController().signal, { progress() {}, status() {} });
    expect(result.failedStages).toBeUndefined();
    expect(calls).toBe(1);
    expect(embeddedTexts).toEqual([native, third, second]);
    expect(units().map(unit => unit.id)).toEqual(before.map(unit => unit.id));
    expect(units().map(unit => [unit.unitIndex, unit.textSource, unit.textContent])).toEqual([
      [0, 'native', native], [1, 'ocr', second], [2, 'ocr', third],
    ]);
    expect(segments()).toHaveLength(3);
    expect(segments()).toEqual(expect.arrayContaining(original));
  });

  it('respects current PDF OCR settings on later indexing passes and reuses completed pages', async () => {
    const { db, owner, blobsDir, bytes, file, unitIndex, runtime, store } = await createScannedPdf(1);
    const config = { enabled: false, ocrScannedPdf: true, ocrImages: false, pdfTextThreshold: 100 };
    let calls = 0;
    const recovery = new VfsOcrRecovery({
      db, blobsDir, readBytes: async () => bytes, repositories: () => owner, pdfOcrConfig: () => config,
      provider: { available: async () => true, recognize: async () => { calls++; return '识别文本'; } },
    });
    const indexing = new VfsFullIndexingService({
      db, pipeline: new VfsEmbeddingPipeline(runtime, store), lanceStore: store, vectorIndexAvailable: () => false,
      ocrRecovery: recovery, unitSync: { syncResourceUnits: id => unitIndex.syncResourceUnitsForResource(id).length },
    });
    const run = () => indexing.indexResource(file.resourceId!);
    await run();
    config.enabled = true;
    config.ocrScannedPdf = false;
    await run();
    config.ocrScannedPdf = true;
    config.pdfTextThreshold = 0;
    await run();
    expect(calls).toBe(0);
    owner.files.updatePdfExtractedText(db, file.id, '扫描'.repeat(25), 1);
    config.pdfTextThreshold = 50;
    await run();
    expect(calls).toBe(0);
    owner.files.updatePdfExtractedText(db, file.id, '汉字Ab'.repeat(30), 1);
    config.pdfTextThreshold = 150;
    await run();
    expect(calls).toBe(1);
    await run();
    expect(calls).toBe(1);
  });

  it('preserves textbook text segments on preview expansion (32 -> 58 pages), marks pending, and incrementally OCRs & indexes ONLY new pages', async () => {
    const { db, storage } = freshDb();
    const owner = bindRealOwner(db);
    const blobsDir = path.join(storage.locations.activeDir, 'vfs_blobs');
    const filesPort = createNodeFiles({ roots: [{ name: 'appData', path: storage.locations.activeDir }] });

    // Create 6 pages (simulating 32 -> 58 expansion cleanly in fast test time: 3 -> 6 pages).
    const pageBlobs: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const payload = new Uint8Array([100 + i, 1, 2, 3]);
      const p = await owner.blobs.persistBlob(db, blobsDir, payload, 'jpg');
      const stored = owner.blobs.storeBlob(db, blobsDir, payload, 'image/jpeg', 'jpg', p);
      pageBlobs.push(stored.hash);
    }

    const initialPreview = {
      pages: pageBlobs.slice(0, 3).map((blobHash, pageIndex) => ({
        pageIndex,
        blobHash,
        compressedBlobHash: blobHash,
        width: 200,
        height: 300,
        mimeType: 'image/jpeg',
      })),
      renderDpi: 150,
      totalPages: 6,
      renderedAt: '2026-01-01T00:00:00Z',
      isTruncated: true,
      maxRenderedPages: 3,
    };
    const initialOcr = {
      total_pages: 3,
      pages: [0, 1, 2].map((pageIndex) => ({
        page_index: pageIndex,
        blocks: [{ text: `数据结构第 ${pageIndex + 1} 页已有 OCR 识别内容足够长以生成分块`, bbox: { x: 0, y: 0, width: 1, height: 1 } }],
      })),
    };

    const file = owner.files.createFileWithDocDataInFolder(
      db, 'sha-ds-exam', '数据结构期末试卷.pdf', 1024, 'textbook', 'application/pdf',
      null, null, null, JSON.stringify(initialPreview), null, 6,
    );
    const resourceId = file.resourceId!;
    // Ensure the resource has type = 'textbook' (previously omitted in getIndexingUnitSource!).
    db.run("UPDATE resources SET type = 'textbook' WHERE id = ?1", [resourceId]);
    owner.files.updatePdfOcrPages(db, file.id, JSON.stringify(initialOcr));

    const unitIndex = new VfsUnitIndexService({ database: db, repositories: () => owner });
    const { runtime, embeddedTexts } = createEmbeddingTracker();
    const { store } = createFakeLanceStore(db);
    const ocrRecognizedTags: number[] = [];
    const ocrRecovery = new VfsOcrRecovery({
      db,
      blobsDir,
      readBytes: (p) => filesPort.readBytes(p),
      repositories: () => owner,
      provider: {
        available: async () => true,
        recognize: async (_url, bytes) => {
          ocrRecognizedTags.push(bytes[0]!);
          const pageNo = bytes[0]! - 100 + 1;
          return `数据结构第 ${pageNo} 页增量 OCR 识别的新内容足够长以生成分块`;
        },
      },
    });
    const indexing = new VfsFullIndexingService({
      db,
      pipeline: new VfsEmbeddingPipeline(runtime, store),
      lanceStore: store,
      ocrRecovery,
      unitSync: {
        syncResourceUnits: (id) => unitIndex.syncResourceUnitsForResource(id).length,
        syncResourceUnitsAsync: (id) => unitIndex.syncResourceUnitsForResourceAsync(id).then((u) => u.length),
      },
    });

    // Step 1: Initial indexing covers pages 0..2 with existing OCR (0 new OCR calls).
    await indexing.indexResource(resourceId);
    expect(ocrRecognizedTags).toEqual([]);
    expect(getIndexState(db, resourceId)?.state).toBe('indexed');
    const segmentsBefore = Number(db.pluck(
      "SELECT COUNT(*) FROM vfs_index_segments s JOIN vfs_index_units u ON s.unit_id = u.id WHERE u.resource_id = ?1 AND s.modality = 'text'",
      [resourceId],
    ));
    expect(segmentsBefore).toBe(3);

    // Step 2: Expand preview from 3 -> 6 pages and sync units via syncUnitsAfterPreviewExpansion.
    const expandedPreview = {
      ...initialPreview,
      pages: pageBlobs.map((blobHash, pageIndex) => ({
        pageIndex,
        blobHash,
        compressedBlobHash: blobHash,
        width: 200,
        height: 300,
        mimeType: 'image/jpeg',
      })),
      isTruncated: false,
      maxRenderedPages: 6,
    };
    owner.files.updatePdfPreview(db, file.id, JSON.stringify(expandedPreview), 6);
    syncUnitsAfterPreviewExpansion(db, unitIndex, owner, resourceId, 100);

    // Regression checks:
    // - Existing 3 text segments were NOT wiped/orphaned!
    expect(Number(db.pluck('SELECT COUNT(*) FROM __lance_orphan_queue'))).toBe(0);
    const segmentsAfterSync = Number(db.pluck(
      "SELECT COUNT(*) FROM vfs_index_segments s JOIN vfs_index_units u ON s.unit_id = u.id WHERE u.resource_id = ?1 AND s.modality = 'text'",
      [resourceId],
    ));
    expect(segmentsAfterSync).toBe(3);
    // - Scanned PDF has uncovered pages 3..5, so resource MUST be pending (not stuck as indexed)!
    expect(getIndexState(db, resourceId)?.state).toBe('pending');

    // Step 3: Background text indexing runs -> incrementally OCRs ONLY pages 3..5,
    // reuses already-indexed pages 0..2 (0 redundant embedding calls for pages 0..2!),
    // and embeds ONLY newly OCR'd pages 3..5!
    embeddedTexts.length = 0;
    await indexing.indexResource(resourceId);

    expect(ocrRecognizedTags.sort((a, b) => a - b)).toEqual([103, 104, 105]);
    expect(embeddedTexts).toHaveLength(3);
    expect(embeddedTexts.every((t) => t.includes('增量 OCR'))).toBe(true);
    expect(getIndexState(db, resourceId)?.state).toBe('indexed');
    const segmentsFinal = Number(db.pluck(
      "SELECT COUNT(*) FROM vfs_index_segments s JOIN vfs_index_units u ON s.unit_id = u.id WHERE u.resource_id = ?1 AND s.modality = 'text'",
      [resourceId],
    ));
    expect(segmentsFinal).toBe(6);
    const storedOcr = JSON.parse(String(db.pluck('SELECT ocr_pages_json FROM files WHERE id = ?1', [file.id]))) as {
      total_pages: number;
      pages: Array<{ page_index: number }>;
    };
    expect(storedOcr.total_pages).toBe(6);
    expect(storedOcr.pages.map((p) => p.page_index)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('does NOT wipe already-indexed pages 1..N when page 0 (cover page) has no text', async () => {
    const { db } = freshDb();
    const owner = bindRealOwner(db);
    const now = Date.now();
    db.run(
      `INSERT INTO resources (id, hash, type, storage_mode, data, ocr_text, ref_count, created_at, updated_at, index_state, index_hash)
       VALUES ('res_cover', 'h_cover', 'file', 'inline', NULL, 'Chapter 1 content long enough to index', 0, ?1, ?1, 'pending', 'h_cover')`,
      [now],
    );
    // Page 0: blank cover page
    owner.embeddingUnits.create(db, {
      resourceId: 'res_cover', unitIndex: 0, imageBlobHash: 'img0', imageMimeType: 'image/jpeg',
      textContent: null, textSource: null,
    });
    // Page 1: already indexed with text segment
    const unit1 = owner.embeddingUnits.create(db, {
      resourceId: 'res_cover', unitIndex: 1, imageBlobHash: 'img1', imageMimeType: 'image/jpeg',
      textContent: 'Chapter 1: Already indexed page content that must never be wiped when cover page is blank.',
      textSource: 'ocr',
    });
    owner.embeddingSegments.create(db, {
      unitId: unit1.id, segmentIndex: 0, modality: 'text', embeddingDim: 128,
      lanceRowId: 'existing_row_page1', contentText: unit1.textContent!, contentHash: 'ch1',
      startPos: 0, endPos: unit1.textContent!.length, metadataJson: null,
    });
    owner.embeddingUnits.setTextIndexed(db, unit1.id, 1, 128);
    // Page 2: newly expanded pending page
    owner.embeddingUnits.create(db, {
      resourceId: 'res_cover', unitIndex: 2, imageBlobHash: 'img2', imageMimeType: 'image/jpeg',
      textContent: 'Chapter 2: Newly added page content that should be incrementally indexed.',
      textSource: 'ocr',
    });

    const { runtime, embeddedTexts } = createEmbeddingTracker();
    const { store, deletedResources } = createFakeLanceStore(db);
    const indexing = new VfsFullIndexingService({
      db,
      pipeline: new VfsEmbeddingPipeline(runtime, store),
      lanceStore: store,
      unitSync: { syncResourceUnits: () => 3 },
    });

    await indexing.indexResource('res_cover');

    expect(deletedResources).toEqual([]);
    expect(embeddedTexts).toHaveLength(1);
    expect(embeddedTexts[0]).toContain('Chapter 2');
    const rowIds = db.all<{ lance_row_id: string }>(
      "SELECT s.lance_row_id FROM vfs_index_segments s JOIN vfs_index_units u ON s.unit_id = u.id WHERE u.resource_id = 'res_cover' AND s.modality = 'text'",
    ).map((r) => r.lance_row_id);
    expect(rowIds).toContain('existing_row_page1');
    expect(rowIds).toHaveLength(2);
    expect(getIndexState(db, 'res_cover')).toMatchObject({ state: 'indexed', error: null });
  });

  it('self-heals indexed resources with 0 text segments even when multimodal segments exist, and validates indexing.pdf_preview_max_pages', () => {
    const { db } = freshDb();
    const owner = bindRealOwner(db);
    const now = Date.now();
    db.run(
      `INSERT INTO resources (id, hash, type, storage_mode, data, ref_count, created_at, updated_at, index_state, mm_index_state)
       VALUES ('res_corrupt', 'h_corrupt', 'textbook', 'inline', NULL, 0, ?1, ?1, 'indexed', 'indexed')`,
      [now],
    );
    const unit = owner.embeddingUnits.create(db, {
      resourceId: 'res_corrupt', unitIndex: 0, imageBlobHash: 'img0', imageMimeType: 'image/jpeg',
      textContent: 'Some OCR text that lost its text segment', textSource: 'ocr',
    });
    owner.embeddingUnits.setTextIndexed(db, unit.id, 1, 128);
    // Only a multimodal segment exists — 0 text segments!
    owner.embeddingSegments.create(db, {
      unitId: unit.id, segmentIndex: 0, modality: 'multimodal', embeddingDim: 1024,
      lanceRowId: 'mm_row_0', contentText: null, contentHash: 'mm0',
      startPos: 0, endPos: 0, metadataJson: null,
    });

    // getPendingResources detects the corrupted state automatically.
    expect(owner.indexStates.getPendingResources(db, 10, 3)).toContain('res_corrupt');

    // resetIndexedWithoutEmbeddings also ignores multimodal segments and resets both resource + unit.
    expect(owner.maintenance.resetIndexedWithoutEmbeddings(db)).toBe(1);
    expect(getIndexState(db, 'res_corrupt')?.state).toBe('pending');
    expect(owner.embeddingUnits.getById(db, unit.id)?.textState).toBe('pending');

    // indexing.pdf_preview_max_pages config validation & 'all' normalization.
    owner.indexingConfig.setConfig(db, 'indexing.pdf_preview_max_pages', 'all');
    expect(owner.indexingConfig.getConfig(db, 'indexing.pdf_preview_max_pages')).toBe('0');
    owner.indexingConfig.setConfig(db, 'indexing.pdf_preview_max_pages', '120');
    expect(owner.indexingConfig.getConfig(db, 'indexing.pdf_preview_max_pages')).toBe('120');
    expect(() => owner.indexingConfig.setConfig(db, 'indexing.pdf_preview_max_pages', '-1')).toThrow();
    expect(() => owner.indexingConfig.setConfig(db, 'indexing.pdf_preview_max_pages', '70000')).toThrow();

    // listPdfIdsMissingPreview uses configured maxPages dynamically (no hardcoded 3 or 50).
    const preview32 = JSON.stringify({ pages: Array.from({ length: 32 }, (_, pageIndex) => ({ pageIndex })), totalPages: 58 });
    const preview50 = JSON.stringify({ pages: Array.from({ length: 50 }, (_, pageIndex) => ({ pageIndex })), totalPages: 104 });
    db.run(
      `INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, status, page_count, preview_json, created_at, updated_at)
       VALUES
         ('f_32_of_58', 'res_corrupt', 'sha32', 'a.pdf', 10, 'textbook', 'application/pdf', 'active', 58, ?1, '0', '0'),
         ('f_50_of_104', 'res_corrupt', 'sha50', 'b.pdf', 10, 'textbook', 'application/pdf', 'active', 104, ?2, '0', '0')`,
      [preview32, preview50],
    );
    // With cap 50: only 32/58 needs expansion; 50/104 is already at cap 50.
    expect(listPdfIdsMissingPreview(db, 50, 50)).toEqual(['f_32_of_58']);
    // With cap 0 (unlimited): BOTH 32/58 and 50/104 need expansion!
    expect(listPdfIdsMissingPreview(db, 50, 0).sort()).toEqual(['f_32_of_58', 'f_50_of_104']);
  });
});
