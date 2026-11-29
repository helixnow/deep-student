import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { EmbeddingRuntime, TextChunk } from '../api.ts';
import { VfsEmbeddingPipeline } from '../src/embedding.ts';
import { VfsFullIndexingService } from '../src/full-indexing.ts';
import {
  VfsLanceStore,
  VFS_EMBEDDING_MODEL_MISMATCH_CODE,
  type LanceAdapter,
  type LanceConnection,
} from '../src/lance-store.ts';
import { getIndexState, INDEX_STATE_FAILED } from '../repository/index-state.ts';
import { invalidState } from '../src/lance-types.ts';
import { bindRealOwner } from './support/real-owner.ts';

interface Harness {
  db: DatabaseHandle;
  base: string;
  storage: ReturnType<typeof createStorageService>;
}

const harnesses: Harness[] = [];
let templateDir = '';

beforeAll(async () => {
  templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-mismatch-template-'));
  const storage = createStorageService({
    baseDir: templateDir,
    dataLocalDir: path.join(templateDir, 'local'),
  });
  const report = await storage.migrations.runAll();
  if (!report.success) throw new Error('vfs migration failed');
  storage.dispose();
}, 180_000);

function freshDb(): Harness {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-mismatch-'));
  fs.cpSync(templateDir, base, { recursive: true });
  const storage = createStorageService({ baseDir: base, dataLocalDir: path.join(base, 'local') });
  const harness = { db: storage.database('vfs'), base, storage };
  bindRealOwner(harness.db);
  harnesses.push(harness);
  return harness;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (harnesses.length > 0) {
    const harness = harnesses.pop()!;
    harness.storage.dispose();
    fs.rmSync(harness.base, { recursive: true, force: true });
  }
});

function noopLanceAdapter(): LanceAdapter {
  const connection: LanceConnection = {
    tableNames: async () => [],
    openTable: async () => null,
    createTable: async () => { throw new Error('unexpected table creation'); },
    dropTable: async () => undefined,
    hasTableDirectory: () => false,
  };
  return { connect: async () => connection };
}

function insertNoteResource(db: DatabaseHandle, id: string, content: string): void {
  db.run(
    `INSERT INTO resources
       (id, hash, type, source_id, source_table, storage_mode, data, metadata_json,
        ref_count, created_at, updated_at, index_state)
     VALUES (?1, ?2, 'note', NULL, 'notes', 'inline', ?3, '{}', 0, 1, 1, 'pending')`,
    [id, `hash-${id}`, content],
  );
}

describe('PR-19-2: embedding model fingerprint mismatch stops paid API retry loops', () => {
  it('pre-checks model fingerprint BEFORE calling paid generateEmbeddingsForChunks (0 API calls)', async () => {
    const { db, base } = freshDb();
    const store = new VfsLanceStore(db, {
      basePath: path.join(base, 'lance'),
      adapter: noopLanceAdapter(),
    });

    // Existing indexed table belongs to Model A (dim=64, record_count > 0).
    store.ensureModelProfileWithFingerprint('text', 64, 'cfg-a', 'model-a', 'sha256:fp-model-a');
    db.run("UPDATE vfs_embedding_dims SET record_count = 12 WHERE dimension = 64 AND modality = 'text'");

    // User switches to Model B (same dimension 64, different fingerprint).
    const callEmbeddingApi = vi.fn().mockResolvedValue([new Array<number>(64).fill(0.1)]);
    const runtime: EmbeddingRuntime = {
      getEmbeddingModelConfig: async () => ({ id: 'cfg-b', model: 'model-b' }),
      modelFingerprintForConfig: () => 'sha256:fp-model-b',
      callEmbeddingApi,
    };

    const pipeline = new VfsEmbeddingPipeline(runtime, store);
    const chunks: TextChunk[] = [{
      index: 0,
      text: 'This chunk must never be sent to the paid embedding API on model mismatch.',
      start_pos: 0,
      end_pos: 74,
      page_index: null,
      source_id: null,
    }];

    await expect(
      pipeline.indexChunks('res_mismatch', 'unit_mismatch', 'note', null, chunks, 'text'),
    ).rejects.toMatchObject({
      code: VFS_EMBEDDING_MODEL_MISMATCH_CODE,
      message: expect.stringMatching(/当前嵌入模型与已有索引不匹配.*rebuild\/reindex/i),
    });

    // Zero paid API calls were spent.
    expect(callEmbeddingApi).not.toHaveBeenCalled();
  });

  it('marks resource failed (non-retryable, NOT pending) on same-dim model switch so 5s worker stops looping', async () => {
    const { db, base } = freshDb();
    const store = new VfsLanceStore(db, {
      basePath: path.join(base, 'lance'),
      adapter: noopLanceAdapter(),
    });

    store.ensureModelProfileWithFingerprint('text', 64, 'cfg-a', 'model-a', 'sha256:fp-model-a');
    db.run("UPDATE vfs_embedding_dims SET record_count = 5 WHERE dimension = 64 AND modality = 'text'");
    insertNoteResource(db, 'res_loop_guard', 'Calculus integration notes for testing model switch guard.');

    const callEmbeddingApi = vi.fn().mockResolvedValue([new Array<number>(64).fill(0.25)]);
    const runtime: EmbeddingRuntime = {
      getEmbeddingModelConfig: async () => ({ id: 'cfg-b', model: 'model-b' }),
      modelFingerprintForConfig: () => 'sha256:fp-model-b',
      callEmbeddingApi,
    };

    const full = new VfsFullIndexingService({
      db,
      pipeline: new VfsEmbeddingPipeline(runtime, store),
      lanceStore: store,
    });

    const [success, failed] = await full.processPendingBatch(10);
    expect([success, failed]).toEqual([0, 1]);
    expect(callEmbeddingApi).not.toHaveBeenCalled();

    const state = getIndexState(db, 'res_loop_guard')!;
    expect(state.state).toBe(INDEX_STATE_FAILED);
    expect(state.retry_count).toBe(1);
    expect(state.error).toContain('当前嵌入模型与已有索引不匹配');
    const nextRetryAt = Number(db.pluck<unknown>('SELECT index_next_retry_at FROM resources WHERE id = ?1', ['res_loop_guard']));
    expect(nextRetryAt).toBeGreaterThan(Date.now());

    // Immediate next worker tick must NOT claim the failed resource again.
    expect(await full.processPendingBatch(10)).toEqual([0, 0]);
    expect(callEmbeddingApi).not.toHaveBeenCalled();
  });

  it('also classifies legacy INVALID_STATE stale-profile errors as non-retryable failed', async () => {
    const { db } = freshDb();
    insertNoteResource(db, 'res_legacy_stale', 'Enough text to produce at least one chunk for indexing.');

    const runtime: EmbeddingRuntime = {
      getEmbeddingModelConfig: async () => ({ id: 'cfg-b', model: 'model-b' }),
      modelFingerprintForConfig: () => 'sha256:fp-model-b',
      callEmbeddingApi: async () => [new Array<number>(64).fill(0.5)],
    };
    const staleStore = {
      nextUnitGeneration: () => 1,
      ensureModelProfileWithFingerprint: () => {
        throw invalidState('Embedding result for cfg-b/model-b is stale; writable text:64 profile is "sha256:fp-model-a"');
      },
      writeChunks: async () => undefined,
      deleteByResource: async () => 0,
      deleteByEmbeddingIds: async () => 0,
    };

    const full = new VfsFullIndexingService({
      db,
      pipeline: new VfsEmbeddingPipeline(runtime, staleStore),
      lanceStore: staleStore,
    });

    await expect(full.indexResource('res_legacy_stale')).rejects.toThrow(/INVALID_STATE/);
    const state = getIndexState(db, 'res_legacy_stale')!;
    expect(state.state).toBe(INDEX_STATE_FAILED);
    expect(state.retry_count).toBe(1);
  });
});
