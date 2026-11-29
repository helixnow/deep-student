import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { EmbeddingRuntime, VfsLanceRow } from '../api.ts';
import { VfsEmbeddingPipeline } from '../src/embedding.ts';
import { VfsFullIndexingService } from '../src/index-service.ts';
import { INDEX_STATE_INDEXED, getIndexState } from '../repository/index-state.ts';
import { bindRealOwner } from './support/real-owner.ts';

interface Harness {
  db: DatabaseHandle;
  base: string;
  storage: ReturnType<typeof createStorageService>;
}

const harnesses: Harness[] = [];
let templateDir = '';

beforeAll(async () => {
  templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-epub-index-template-'));
  const storage = createStorageService({
    baseDir: templateDir,
    dataLocalDir: path.join(templateDir, 'local'),
  });
  const report = await storage.migrations.runAll();
  if (!report.success) throw new Error('vfs migration failed');
  storage.dispose();
}, 180_000);

function freshDb(): Harness {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-epub-index-'));
  fs.cpSync(templateDir, base, { recursive: true });
  const storage = createStorageService({ baseDir: base, dataLocalDir: path.join(base, 'local') });
  const harness = { db: storage.database('vfs'), base, storage };
  bindRealOwner(harness.db);
  harnesses.push(harness);
  return harness;
}

afterEach(() => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop()!;
    harness.storage.dispose();
    fs.rmSync(harness.base, { recursive: true, force: true });
  }
});

function createRuntime(): EmbeddingRuntime {
  const vec = new Array<number>(128).fill(0.25);
  return {
    getEmbeddingModelConfig: async () => ({ id: 'cfg-epub', model: 'bge-m3' }),
    callEmbeddingApi: async (texts: string[]) => texts.map(() => vec),
    modelFingerprintForConfig: (config) => `fp:${config.id}:${config.model}`,
  };
}

function createService(db: DatabaseHandle): { service: VfsFullIndexingService; rows: VfsLanceRow[] } {
  const rows: VfsLanceRow[] = [];
  const store: import('../src/index-service.ts').IndexingLanceStore = {
    nextUnitGeneration: () => 1,
    ensureModelProfileWithFingerprint: () => {
      db.run(`INSERT OR IGNORE INTO vfs_index_profiles
        (id, model_fingerprint, model_config_id, model_name, dimension, modality, embedding_protocol,
         schema_version, lance_table_name, active_generation, state, ann_metric, ann_index_version, created_at, updated_at)
        VALUES ('profile-epub', 'fp:cfg-epub:bge-m3', 'cfg-epub', 'bge-m3', 128, 'text', 'text-embedding-v1',
                1, 'vfs_emb_text_128', 0, 'active', 'exact', 0, 0, 0)`);
      db.run(`INSERT INTO vfs_embedding_dims
        (dimension, modality, lance_table_name, record_count, created_at, last_used_at, active_profile_id)
        VALUES (128, 'text', 'vfs_emb_text_128', 0, 0, 0, 'profile-epub')
        ON CONFLICT(dimension, modality) DO UPDATE SET active_profile_id = 'profile-epub'`);
      return { id: 'profile-epub' };
    },
    writeChunks: async (_modality, nextRows) => { rows.push(...nextRows); },
    deleteByResource: async () => 0,
    deleteByEmbeddingIds: async () => 0,
  };
  return {
    rows,
    service: new VfsFullIndexingService({
      db,
      pipeline: new VfsEmbeddingPipeline(createRuntime(), store),
      lanceStore: store,
      unitSync: { syncResourceUnits: () => 0 },
    }),
  };
}

function insertResource(db: DatabaseHandle, id: string, ocrText: string | null, type = 'file'): void {
  db.run(
    `INSERT INTO resources
       (id, hash, type, source_id, source_table, storage_mode, data, ocr_text, metadata_json,
        ref_count, created_at, updated_at, index_state)
     VALUES (?1, ?2, ?3, NULL, 'files', 'inline', NULL, ?4, '{}', 0, 1, 1, 'pending')`,
    [id, `hash-${id}`, type, ocrText],
  );
}

describe('multi-unit EPUB indexing state clearance', () => {
  it('clears index_error when unit[0] yields 0 chunks (empty cover/meta unit) but chapter units index', async () => {
    const { db } = freshDb();
    const owner = bindRealOwner(db);
    insertResource(db, 'res_epub_empty_unit0', 'Book summary fallback text');

    // unit[0] yields 0 chunks (empty text), forcing the `chunks.length === 0` branch
    owner.embeddingUnits.create(db, {
      resourceId: 'res_epub_empty_unit0',
      unitIndex: 0,
      imageBlobHash: null,
      imageMimeType: null,
      textContent: '',
      textSource: 'native',
    });
    // unit[1..2] = real EPUB chapters indexed via indexAdditionalPendingTextUnits
    owner.embeddingUnits.create(db, {
      resourceId: 'res_epub_empty_unit0',
      unitIndex: 1,
      imageBlobHash: null,
      imageMimeType: null,
      textContent: 'Chapter 1: Limits and continuity form the foundation of real analysis and calculus.',
      textSource: 'native',
    });
    owner.embeddingUnits.create(db, {
      resourceId: 'res_epub_empty_unit0',
      unitIndex: 2,
      imageBlobHash: null,
      imageMimeType: null,
      textContent: 'Chapter 2: Derivatives measure instantaneous rates of change across smooth curves.',
      textSource: 'native',
    });

    const { service, rows } = createService(db);
    const result = await service.indexResource('res_epub_empty_unit0');

    // [0, 0] proves the `chunks.length === 0` branch executed for unit[0]
    expect(result).toEqual([0, 0]);
    expect(rows.length).toBe(2);
    const state = getIndexState(db, 'res_epub_empty_unit0');
    expect(state).toMatchObject({
      state: INDEX_STATE_INDEXED,
      hash: 'hash-res_epub_empty_unit0',
      error: null,
    });
  });

  it('clears index_error when unit[0] fails quality filter (0 chunks) but chapter unit indexes', async () => {
    const { db } = freshDb();
    const owner = bindRealOwner(db);
    insertResource(db, 'res_epub_symbol_unit0', 'Book summary fallback text');

    // Symbol-only metadata page fails isTextQualityAcceptable -> chunkText returns []
    owner.embeddingUnits.create(db, {
      resourceId: 'res_epub_symbol_unit0',
      unitIndex: 0,
      imageBlobHash: null,
      imageMimeType: null,
      textContent: '✦❖★◆◇',
      textSource: 'native',
    });
    owner.embeddingUnits.create(db, {
      resourceId: 'res_epub_symbol_unit0',
      unitIndex: 1,
      imageBlobHash: null,
      imageMimeType: null,
      textContent: 'Chapter 1: Real chapter text that passes quality filtering and indexes cleanly.',
      textSource: 'native',
    });

    const { service, rows } = createService(db);
    expect(await service.indexResource('res_epub_symbol_unit0')).toEqual([0, 0]);
    expect(rows.length).toBe(1);
    expect(getIndexState(db, 'res_epub_symbol_unit0')).toMatchObject({
      state: INDEX_STATE_INDEXED,
      hash: 'hash-res_epub_symbol_unit0',
      error: null,
    });
  });

  it('keeps short-content index_error when neither unit[0] nor additional units produce chunks', async () => {
    const { db } = freshDb();
    const owner = bindRealOwner(db);
    insertResource(db, 'res_epub_no_chunks', 'Book summary fallback text');

    owner.embeddingUnits.create(db, {
      resourceId: 'res_epub_no_chunks',
      unitIndex: 0,
      imageBlobHash: null,
      imageMimeType: null,
      textContent: '',
      textSource: 'native',
    });
    owner.embeddingUnits.create(db, {
      resourceId: 'res_epub_no_chunks',
      unitIndex: 1,
      imageBlobHash: null,
      imageMimeType: null,
      textContent: '✦❖★◆◇',
      textSource: 'native',
    });

    const { service, rows } = createService(db);
    expect(await service.indexResource('res_epub_no_chunks')).toEqual([0, 0]);

    expect(rows.length).toBe(0);
    const state = getIndexState(db, 'res_epub_no_chunks');
    expect(state).toMatchObject({
      state: INDEX_STATE_INDEXED,
      hash: 'hash-res_epub_no_chunks',
      error: '文本内容过短，无法生成有效的索引块',
    });
  });

  it('clears empty-content index_error when primary content is empty but additional units index', async () => {
    const { db } = freshDb();
    const owner = bindRealOwner(db);
    insertResource(db, 'res_epub_empty_primary', null);

    owner.embeddingUnits.create(db, {
      resourceId: 'res_epub_empty_primary',
      unitIndex: 1,
      imageBlobHash: null,
      imageMimeType: null,
      textContent: 'Recovered chapter body with enough text to generate valid embedding chunks.',
      textSource: 'native',
    });

    const { service, rows } = createService(db);
    expect(await service.indexResource('res_epub_empty_primary')).toEqual([0, 0]);

    expect(rows.length).toBe(1);
    const state = getIndexState(db, 'res_epub_empty_primary');
    expect(state).toMatchObject({
      state: INDEX_STATE_INDEXED,
      hash: 'hash-res_epub_empty_primary',
      error: null,
    });
  });
});
