import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { EmbeddingRuntime, LanceEngineService, VfsLanceRow } from '../api.ts';
import { KbMutationLock } from '../src/kb-mutation-lock.ts';
import { VfsEmbeddingPipeline } from '../src/embedding.ts';
import { VfsFullIndexingService } from '../src/full-indexing.ts';
import { runStartupLanceMaintenance } from '../src/startup-maintenance.ts';
import { VfsLanceStore } from '../src/lance-store.ts';
import { bindRealOwner } from './support/real-owner.ts';

interface Harness {
  db: DatabaseHandle;
  mistakesDb: DatabaseHandle;
  base: string;
  storage: ReturnType<typeof createStorageService>;
}

const harnesses: Harness[] = [];
let templateDir = '';

beforeAll(async () => {
  templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-pr19-template-'));
  const storage = createStorageService({
    baseDir: templateDir,
    dataLocalDir: path.join(templateDir, 'local'),
  });
  const report = await storage.migrations.runAll();
  if (!report.success) throw new Error('vfs migration failed');
  storage.dispose();
}, 180_000);

function freshDb(): Harness {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-pr19-'));
  fs.cpSync(templateDir, base, { recursive: true });
  const storage = createStorageService({ baseDir: base, dataLocalDir: path.join(base, 'local') });
  const harness = {
    db: storage.database('vfs'),
    mistakesDb: storage.database('mistakes'),
    base,
    storage,
  };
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

describe('PR-19-1: KbMutationLock reader-starvation deadlock fix', () => {
  it('wakes ALL consecutive readers waiting behind a writer with zero deadlock', async () => {
    const lock = new KbMutationLock();
    const events: string[] = [];
    let releaseWriter!: () => void;
    const writerEntered = new Promise<void>((resolve) => {
      void lock.write(async () => {
        events.push('w1-start');
        resolve();
        await new Promise<void>((done) => { releaseWriter = done; });
        events.push('w1-end');
      });
    });

    await writerEntered;

    let activeReaders = 0;
    let maxConcurrentReaders = 0;
    const readerPromises = [1, 2, 3, 4].map((idx) => lock.read(async () => {
      activeReaders += 1;
      maxConcurrentReaders = Math.max(maxConcurrentReaders, activeReaders);
      events.push(`r${idx}-start`);
      await new Promise((r) => setTimeout(r, 10));
      events.push(`r${idx}-end`);
      activeReaders -= 1;
      return idx;
    }));

    // Queue a second writer behind the readers and a late reader behind w2.
    const w2Promise = lock.write(async () => {
      expect(activeReaders).toBe(0);
      events.push('w2');
      return 'w2';
    });
    const lateReaderPromise = lock.read(async () => {
      events.push('r5');
      return 5;
    });

    releaseWriter();

    const results = await Promise.all([...readerPromises, w2Promise, lateReaderPromise]);
    expect(results).toEqual([1, 2, 3, 4, 'w2', 5]);
    // All 4 queued readers ran concurrently after w1 released.
    expect(maxConcurrentReaders).toBe(4);
    expect(events.indexOf('w1-end')).toBeLessThan(events.indexOf('r1-start'));
    expect(events.indexOf('r4-end')).toBeLessThan(events.indexOf('w2'));
    expect(events.indexOf('w2')).toBeLessThan(events.indexOf('r5'));
  });
});

describe('PR-19-1: Single-batch Lance commits for multi-unit resources and exams', { timeout: 60_000 }, () => {
  it('batches multi-unit PDF additional units into ONE writeChunks and ONE deleteByResourceExceptIds commit', async () => {
    const { db } = freshDb();
    db.run(
      `INSERT INTO resources
         (id, hash, type, source_id, source_table, storage_mode, data, metadata_json,
          ref_count, created_at, updated_at, index_state)
       VALUES ('res_pdf_10', 'hash-pdf-10', 'note', NULL, 'notes', 'inline', 'Page 0 text content', '{}', 0, 1, 1, 'pending')`,
    );
    const owner = bindRealOwner(db);
    for (let page = 0; page < 10; page += 1) {
      owner.embeddingUnits.create(db, {
        resourceId: 'res_pdf_10',
        unitIndex: page,
        imageBlobHash: null,
        imageMimeType: null,
        textContent: `Page ${page} detailed lecture notes for single-batch Lance commit testing.`,
        textSource: 'native',
      });
    }
    db.run(
      `INSERT OR IGNORE INTO vfs_index_profiles
         (id, model_fingerprint, model_config_id, model_name, dimension, modality, embedding_protocol,
          schema_version, lance_table_name, active_generation, state, ann_metric, ann_index_version, created_at, updated_at)
       VALUES ('profile-1', 'fp-1', 'cfg-1', 'model-1', 64, 'text', 'text-embedding-v1',
               1, 'vfs_emb_text_64', 0, 'active', 'exact', 0, 1, 1)`,
    );
    db.run(
      `INSERT INTO vfs_embedding_dims
         (dimension, modality, lance_table_name, record_count, created_at, last_used_at, active_profile_id)
       VALUES (64, 'text', 'vfs_emb_text_64', 0, 1, 1, 'profile-1')
       ON CONFLICT(dimension, modality) DO UPDATE SET active_profile_id = 'profile-1'`,
    );

    const writeBatches: number[] = [];
    const resourceDeletes: Array<{ resourceId: string; keepCount: number }> = [];
    const unitDeletes: string[] = [];

    const store = {
      nextUnitGeneration: () => 2,
      ensureModelProfileWithFingerprint: () => ({ id: 'profile-1' }),
      writeChunks: async (_modality: string, rows: readonly VfsLanceRow[]) => {
        writeBatches.push(rows.length);
      },
      deleteByResource: async () => 0,
      deleteByEmbeddingIds: async () => 0,
      deleteByUnitExceptIds: async (_m: string, _r: string, unitId: string) => {
        unitDeletes.push(unitId);
        return 0;
      },
      deleteByResourceExceptIds: async (_m: string, resourceId: string, keepIds: readonly string[]) => {
        resourceDeletes.push({ resourceId, keepCount: keepIds.length });
        return 1;
      },
    };
    const runtime: EmbeddingRuntime = {
      getEmbeddingModelConfig: async () => ({ id: 'cfg-1', model: 'model-1' }),
      modelFingerprintForConfig: () => 'fp-1',
      callEmbeddingApi: async (texts) => texts.map(() => new Array<number>(64).fill(0.1)),
    };
    const full = new VfsFullIndexingService({
      db,
      pipeline: new VfsEmbeddingPipeline(runtime, store),
      lanceStore: store,
    });

    await full.indexResource('res_pdf_10');

    // Primary unit (1 row) + ONE single batched write for all 9 additional pages (NOT 9 separate commits!).
    expect(writeBatches).toEqual([1, 9]);
    // Deferred to ONE single resource-level stale-generation delete covering all 10 active rows.
    expect(unitDeletes).toEqual([]);
    expect(resourceDeletes).toEqual([{ resourceId: 'res_pdf_10', keepCount: 10 }]);
  });

  it('batches indexExamQuestions into ONE writeChunks commit and ONE stale deleteByEmbeddingIds', async () => {
    const { db } = freshDb();
    db.run(
      `INSERT INTO resources
         (id, hash, type, source_id, source_table, storage_mode, data, metadata_json,
          ref_count, created_at, updated_at, index_state)
       VALUES ('exam_batch', 'hash-exam', 'exam', 'folder_exam', 'exams', 'inline', '', '{}', 0, 1, 1, 'pending')`,
    );
    db.run(
      `INSERT OR IGNORE INTO vfs_index_profiles
         (id, model_fingerprint, model_config_id, model_name, dimension, modality, embedding_protocol,
          schema_version, lance_table_name, active_generation, state, ann_metric, ann_index_version, created_at, updated_at)
       VALUES ('profile-1', 'fp-1', 'cfg-1', 'model-1', 64, 'text', 'text-embedding-v1',
               1, 'vfs_emb_text_64', 0, 'active', 'exact', 0, 1, 1)`,
    );
    db.run(
      `INSERT INTO vfs_embedding_dims
         (dimension, modality, lance_table_name, record_count, created_at, last_used_at, active_profile_id)
       VALUES (64, 'text', 'vfs_emb_text_64', 0, 1, 1, 'profile-1')
       ON CONFLICT(dimension, modality) DO UPDATE SET active_profile_id = 'profile-1'`,
    );

    const questions = Array.from({ length: 8 }, (_, idx) => ({
      id: `q_batch_${idx}`,
      exam_id: 'exam_batch',
      content: `Question ${idx}: solve integral of x^${idx}.`,
      options: [{ key: 'A', content: 'Option A' }],
      answer: 'A',
      explanation: `Explanation for question ${idx}`,
      tags: ['calculus'],
      user_note: null,
    }));

    const writeBatches: number[] = [];
    const deletedEmbeddingIdBatches: string[][] = [];
    const store = {
      nextUnitGeneration: () => 2,
      ensureModelProfileWithFingerprint: () => ({ id: 'profile-1' }),
      writeChunks: async (_modality: string, rows: readonly VfsLanceRow[]) => {
        writeBatches.push(rows.length);
      },
      deleteByResource: async () => 0,
      deleteByEmbeddingIds: async (_modality: string, ids: readonly string[]) => {
        deletedEmbeddingIdBatches.push([...ids]);
        return ids.length;
      },
    };
    const runtime: EmbeddingRuntime = {
      getEmbeddingModelConfig: async () => ({ id: 'cfg-1', model: 'model-1' }),
      modelFingerprintForConfig: () => 'fp-1',
      callEmbeddingApi: async (texts) => texts.map(() => new Array<number>(64).fill(0.2)),
    };
    const questionRepo = {
      getQuestion: (_conn: unknown, id: string) => questions.find((q) => q.id === id) ?? null,
      listQuestions: () => ({ questions, total: questions.length }),
    } as unknown as import('../../vfs-repos/api.ts').QuestionRepository;

    const full = new VfsFullIndexingService({
      db,
      pipeline: new VfsEmbeddingPipeline(runtime, store),
      lanceStore: store,
      questionRepo,
    });

    // First run: 8 questions indexed in 1 single writeChunks commit.
    expect(await full.indexExamQuestions('exam_batch')).toEqual([8, 0]);
    expect(writeBatches).toEqual([8]);
    expect(deletedEmbeddingIdBatches).toEqual([]);

    // Re-index same 8 questions: 1 single writeChunks commit + 1 single deleteByEmbeddingIds commit for all 8 old rows!
    expect(await full.indexExamQuestions('exam_batch')).toEqual([8, 0]);
    expect(writeBatches).toEqual([8, 8]);
    expect(deletedEmbeddingIdBatches).toHaveLength(1);
    expect(deletedEmbeddingIdBatches[0]).toHaveLength(8);
  });
});

describe('PR-19-1: startup-maintenance compacts active vfs_emb_* tables', () => {
  it('calls vfsLanceStore.optimizeAll for text and multimodal modalities during startup maintenance', async () => {
    const { db, base, mistakesDb } = freshDb();
    const optimizedModalities: string[] = [];
    const engine = {
      connect: async () => ({
        tableNames: async () => [],
        openTable: async () => null,
        createTable: async () => { throw new Error('unused'); },
        dropTable: async () => undefined,
        hasTableDirectory: () => false,
      }),
    } as unknown as LanceEngineService;
    const files = {
      mkdir: async () => undefined,
    } as unknown as import('../../../platform/files/api.ts').FilesService;

    await runStartupLanceMaintenance({
      db: mistakesDb,
      engine,
      files,
      lanceEnabled: () => true,
      vfsLanceStore: {
        optimizeAll: async (modality: string) => {
          optimizedModalities.push(modality);
          return 1;
        },
      },
    });

    expect(optimizedModalities).toEqual(['text', 'multimodal']);

    // A worker and the startup timer see the same live store. Neither
    // modality should be compacted twice in the same maintenance window.
    const store = new VfsLanceStore(db, { basePath: path.join(base, 'lance'), adapter: engine });
    const optimize = vi.spyOn(store, 'optimizeAll').mockResolvedValue(1);
    await Promise.all([
      store.maybeOptimizeAll(),
      runStartupLanceMaintenance({ db: mistakesDb, engine, files, lanceEnabled: () => true, vfsLanceStore: store }),
    ]);
    expect(optimize.mock.calls).toEqual([['text'], ['multimodal']]);
  });
});
