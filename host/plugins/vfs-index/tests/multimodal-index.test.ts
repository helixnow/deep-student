import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { testFiles } from './support/files.ts';

/** 生产由 `ctx.files.readBytes` 提供；测试直接走 Node 的测试夹具文件。 */
const readBytes = async (file: string): Promise<Uint8Array> => new Uint8Array(fs.readFileSync(file));
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import plugin from '../index.ts';
// boundary-allow cross-plugin-impl: real table-owner repositories exercised through the production service
import reposPlugin from '../../vfs-repos/index.ts';
import type { VfsLanceRow, VfsLanceStore } from '../api.ts';
import type { VfsMultimodalPage } from '../src/multimodal.ts';
import type { VfsIndexProfile as OwnerProfile } from '../../vfs-repos/api.ts';
import type { VfsIndexProfile } from '../repository/embedding-dim.ts';
import { VfsMultimodalService, type MultimodalModelConfig } from '../src/multimodal-service.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import { bindVfsTableOwners } from '../repository/owners.ts';
import { pathsServiceDouble } from './support/paths-service.ts';

type TestStorage = ReturnType<typeof createStorageService>;

interface Harness {
  host: TestHost;
  db: DatabaseHandle;
  base: string;
  storage: TestStorage;
  repositories: VfsReposService;
}

let templateDir = '';
const roots: string[] = [];
const storages: TestStorage[] = [];
const hosts: TestHost[] = [];

beforeAll(async () => {
  templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-mm-index-template-'));
  const storage = createStorageService({
    baseDir: templateDir,
    dataLocalDir: path.join(templateDir, 'local'),
  });
  try {
    const report = await storage.migrations.runAll();
    if (!report.success) throw new Error(report.error ?? 'vfs migration failed');
  } finally {
    storage.dispose();
  }
}, 180_000);

afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()!.dispose();
  while (storages.length > 0) storages.pop()!.dispose();
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

async function harness(): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-mm-index-'));
  roots.push(base);
  fs.cpSync(templateDir, base, { recursive: true });
  const storage = createStorageService({ baseDir: base, dataLocalDir: path.join(base, 'local') });
  storages.push(storage);
  const host = await createTestHost({
    plugins: [reposPlugin, plugin],
    provide: { files: testFiles(storage),  storage, paths: pathsServiceDouble() },
  });
  hosts.push(host);
  const db = storage.database('vfs');
  // The formal L11 provider installed in this host, bound to the same vfs handle.
  const repositories = host.ctx.get('vfsRepo') as VfsReposService;
  bindVfsTableOwners(db, repositories);
  return {
    host,
    db,
    base,
    storage,
    repositories,
  };
}

function ownerProfile(profile: OwnerProfile): VfsIndexProfile {
  return {
    id: profile.id,
    model_fingerprint: profile.modelFingerprint,
    model_config_id: profile.modelConfigId,
    model_name: profile.modelName,
    dimension: profile.dimension,
    modality: profile.modality,
    embedding_protocol: profile.embeddingProtocol,
    schema_version: profile.schemaVersion,
    lance_table_name: profile.lanceTableName,
    active_generation: profile.activeGeneration,
    state: profile.state,
    ann_metric: profile.annMetric,
    ann_index_version: profile.annIndexVersion,
    created_at: profile.createdAt,
    updated_at: profile.updatedAt,
  };
}

interface FakeStore {
  store: VfsLanceStore;
  writes: VfsLanceRow[];
  deleted: string[];
}

/**
 * Real owner repositories drive profile registration/segment bookkeeping; only
 * the Lance transport is in-memory so the test can inspect the exact rows the
 * service would append.
 */
function fakeStore(db: DatabaseHandle, repositories: VfsReposService): FakeStore {
  const writes: VfsLanceRow[] = [];
  const deleted: string[] = [];
  let generation = 0;
  const store = {
    ensureModelProfileWithFingerprint(
      modality: string,
      dimension: number,
      modelConfigId: string,
      modelName: string | null | undefined,
      expectedFingerprint: string,
    ): VfsIndexProfile {
      const registered = repositories.embeddingDims.registerWithModelFingerprint(
        db, dimension, modality, modelConfigId, modelName ?? null, expectedFingerprint,
      );
      if (registered.activeProfileId === null) throw new Error('profile was not activated');
      const profile = repositories.embeddingDims.getProfileById(db, registered.activeProfileId);
      if (profile === null) throw new Error('profile row missing');
      return ownerProfile(profile);
    },
    nextUnitGeneration(): number {
      generation += 1;
      return generation;
    },
    async writeChunks(_modality: string, rows: readonly VfsLanceRow[]): Promise<void> {
      writes.push(...rows);
    },
    async deleteByUnitExceptIds(
      _modality: string, resourceId: string, unitId: string,
    ): Promise<number> {
      deleted.push(`unit:${resourceId}:${unitId}`);
      return 0;
    },
    async deleteByResourceExceptDim(
      _modality: string, resourceId: string,
    ): Promise<number> {
      deleted.push(`dim:${resourceId}`);
      return 0;
    },
    async deleteByResource(_modality: string, resourceId: string): Promise<number> {
      deleted.push(`resource:${resourceId}`);
      return 0;
    },
    async discardUncommittedRows(): Promise<void> {},
  } as unknown as VfsLanceStore;
  return { store, writes, deleted };
}

function embeddingCapability(inputsSeen: string[][]): {
  isConfigured: () => Promise<boolean>;
  getModelConfig: () => Promise<MultimodalModelConfig>;
  embed: (inputs: readonly import('../src/multimodal.ts').MultimodalInput[], modelId: string) => Promise<number[][]>;
} {
  const config: MultimodalModelConfig = {
    id: 'vl-embed',
    model: 'vl-embed-model',
    baseUrl: 'https://example.invalid/v1',
    providerType: 'openai',
    providerScope: 'official',
    apiProtocol: 'openai_chat_completions',
    modelAdapter: 'openai',
  };
  return {
    isConfigured: async () => true,
    getModelConfig: async () => ({ ...config }),
    async embed(inputs) {
      inputsSeen.push(inputs.map((input) => input.image?.kind === 'base64'
        ? input.image.data : ''));
      return inputs.map((_input, index) => [0.1 + index, ...new Array<number>(63).fill(0.2)]);
    },
  };
}

function insertResource(db: DatabaseHandle, id: string, type: string): void {
  db.run(
    `INSERT INTO resources (id, hash, type, storage_mode, data, created_at, updated_at,
       mm_index_state)
     VALUES (?1, ?2, ?3, 'external', NULL, 1, 1, 'pending')`,
    [id, `hash_${id}`, type],
  );
}

function page(index: number, content: string): VfsMultimodalPage {
  return {
    page_index: index,
    image_base64: Buffer.from(content).toString('base64'),
    image_mime: 'image/png',
    text_content: null,
    blob_hash: null,
  };
}

describe('Rust multimodal_service.rs page indexing', () => {
  it('R12-08 index_resource_by_source casts exact preview usize to i32 before creating units', async () => {
    const { db, base, repositories } = await harness();
    insertResource(db, 'res_large_page', 'textbook');
    const blobsDir = path.join(base, 'vfs_blobs');
    const blob = repositories.blobs.storeBlob(db, blobsDir, Buffer.from('large preview page'), 'image/png');
    const raw = `{"pages":[{"pageIndex":9007199254740993,"blobHash":"${blob.hash}","width":1,"height":1,"mimeType":"image/png"}],"renderDpi":150,"totalPages":18446744073709551615,"renderedAt":"recorded"}`;
    db.run(`INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, created_at, updated_at, preview_json)
      VALUES ('file_large_page', 'res_large_page', 'sha_large', 'book.pdf', 20, 'textbook', 'application/pdf', 1, 1, ?1)`, [raw]);
    const fake = fakeStore(db, repositories);
    const service = new VfsMultimodalService({ readBytes, db, blobsDir, lanceStore: fake.store,
      backend: { searchMultimodal: async () => { throw new Error('not used'); } },
      embedding: embeddingCapability([]), repositories: () => repositories });
    expect(await service.indexResourceBySource('textbook', 'file_large_page', null))
      .toEqual({ indexed_pages: 1, dimension: 64, failed_pages: [] });
    expect(repositories.embeddingUnits.getByResource(db, 'res_large_page').map(unit => unit.unitIndex)).toEqual([1]);
    expect(fake.writes.map(row => row.chunk_index)).toEqual([1]);
  });
  it('indexes pages through owner repositories, Lance transport and the segment ledger', async () => {
    const { db, base, repositories } = await harness();
    insertResource(db, 'res_mm_page', 'textbook');
    const inputsSeen: string[][] = [];
    const fake = fakeStore(db, repositories);
    const service = new VfsMultimodalService({
      readBytes,
      db,
      blobsDir: path.join(base, 'vfs_blobs'),
      backend: { searchMultimodal: async () => { throw new Error('not used'); } },
      lanceStore: fake.store,
      embedding: embeddingCapability(inputsSeen),
      repositories: () => repositories,
    });

    const result = await service.indexResourcePages(
      'res_mm_page', 'textbook', 'folder_1',
      [page(0, 'first page image'), page(1, 'second page image')],
    );

    expect(result).toEqual({ indexed_pages: 2, dimension: 64, failed_pages: [] });
    // One ME call for the whole batch, with the stored bytes (not the data URL prefix).
    expect(inputsSeen).toHaveLength(1);
    expect(inputsSeen[0]).toEqual([
      Buffer.from('first page image').toString('base64'),
      Buffer.from('second page image').toString('base64'),
    ]);
    expect(fake.writes).toHaveLength(2);
    const profile = repositories.embeddingDims.getActiveProfile(db, 64, 'multimodal');
    expect(profile).not.toBeNull();
    expect(fake.writes.map((row) => row.chunk_index)).toEqual([0, 1]);
    for (const row of fake.writes) {
      expect(row.resource_id).toBe('res_mm_page');
      expect(row.resource_type).toBe('textbook');
      expect(row.folder_id).toBe('folder_1');
      expect(row.index_profile_id).toBe(profile!.id);
      expect(row.embedding).toHaveLength(64);
      expect(JSON.parse(String(row.metadata_json))).toMatchObject({
        blob_hash: expect.any(String),
        unit_id: row.unit_id,
        index_profile_id: profile!.id,
        generation: row.generation,
      });
    }
    // Cleanup is deferred until after the SQLite ledger switched.
    expect(fake.deleted).toEqual(expect.arrayContaining([
      'unit:res_mm_page:' + fake.writes[0]!.unit_id,
      'unit:res_mm_page:' + fake.writes[1]!.unit_id,
      'dim:res_mm_page',
    ]));

    const units = repositories.embeddingUnits.getByResource(db, 'res_mm_page');
    expect(units).toHaveLength(2);
    for (const unit of units) {
      expect(unit.mmState).toBe('indexed');
      expect(unit.mmEmbeddingDim).toBe(64);
      expect(repositories.embeddingSegments.getByUnitAndModality(
        db, unit.id, 'multimodal',
      )).toHaveLength(1);
    }
    expect(db.pluck<unknown>(
      "SELECT mm_index_state FROM resources WHERE id = 'res_mm_page'",
    )).toBe('indexed');
    expect(db.pluck<unknown>(
      "SELECT record_count FROM vfs_embedding_dims WHERE dimension = 64 AND modality = 'multimodal'",
    )).toBe(2);
  });

  it('skips embedding when every page already has one active segment and forceRebuild is false', async () => {
    const { db, base, repositories } = await harness();
    insertResource(db, 'res_mm_idempotent', 'textbook');
    const inputsSeen: string[][] = [];
    const fake = fakeStore(db, repositories);
    const service = new VfsMultimodalService({
      readBytes,
      db,
      blobsDir: path.join(base, 'vfs_blobs'),
      backend: { searchMultimodal: async () => { throw new Error('not used'); } },
      lanceStore: fake.store,
      embedding: embeddingCapability(inputsSeen),
      repositories: () => repositories,
    });
    const pages = [page(0, 'only page')];

    await service.indexResourcePages('res_mm_idempotent', 'textbook', null, pages, true);
    const writesAfterFirst = fake.writes.length;
    const inputsAfterFirst = inputsSeen.length;

    const second = await service.indexResourcePages(
      'res_mm_idempotent', 'textbook', null, pages, false,
    );

    expect(second).toEqual({ indexed_pages: 1, dimension: 64, failed_pages: [] });
    expect(inputsSeen).toHaveLength(inputsAfterFirst);
    expect(fake.writes).toHaveLength(writesAfterFirst);
    expect(db.pluck<unknown>(
      "SELECT mm_index_state FROM resources WHERE id = 'res_mm_idempotent'",
    )).toBe('indexed');
  });

  it.each(['cached', 'model during embedding', 'model during write', 'limit during setup',
    'clear during embedding', 'clear during write', 'clear during expansion'])(
    'keeps the active model and user settings when indexing changes (%s)', async scenario => {
      const { db, base, repositories } = await harness();
      const id = 'res_in_flight';
      insertResource(db, id, 'textbook');
      const blobsDir = path.join(base, 'vfs_blobs');
      const pages = [0, 1].map(pageIndex => {
        const blob = repositories.blobs.storeBlob(db, blobsDir, Buffer.from(String(pageIndex)), 'image/png');
        repositories.embeddingUnits.create(db, {
          resourceId: id, unitIndex: pageIndex, imageBlobHash: blob.hash, imageMimeType: 'image/png',
          textContent: null, textSource: null,
        });
        return { pageIndex, blobHash: blob.hash, width: 1, height: 1, mimeType: 'image/png' };
      });
      db.run(`INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, created_at, updated_at, preview_json)
        VALUES ('file_in_flight', ?1, 'sha', 'test.pdf', 20, 'textbook', 'application/pdf', 1, 1, ?2)`,
        [id, JSON.stringify({ pages, totalPages: 2, renderDpi: 150, renderedAt: 'now' })]);
      const fake = fakeStore(db, repositories);
      const inputs: string[][] = [];
      const embedding = embeddingCapability(inputs);
      const { getModelConfig, embed } = embedding;
      const { writeChunks } = fake.store;
      let model = 'first';
      let discarded = 0;
      const change = async (stage: string) => {
        if (scenario === 'model during ' + stage) model = 'second';
        if (scenario === 'clear during ' + stage) await service.deleteResourceIndex(id);
      };
      embedding.getModelConfig = async () => ({ ...await getModelConfig(), model });
      embedding.embed = async (batch, modelId) => {
        await change('embedding');
        return embed(batch, modelId);
      };
      fake.store.writeChunks = async (...args) => {
        await writeChunks(...args);
        await change('write');
      };
      fake.store.discardUncommittedRows = async (_modality, _id, ids) => { discarded += ids.length; };
      if (scenario === 'limit during setup') {
        repositories.indexingConfig.setConfig(db, 'indexing.pdf_preview_max_pages', '1');
        embedding.isConfigured = async () => {
          repositories.indexingConfig.setConfig(db, 'indexing.pdf_preview_max_pages', 'all');
          return true;
        };
      }
      const service = new VfsMultimodalService({
        readBytes, db, blobsDir, lanceStore: fake.store, embedding, repositories: () => repositories,
        backend: { searchMultimodal: async () => { throw new Error('not used'); } },
        expandTruncatedPreview: async () => { await change('expansion'); return false; },
      });
      const source = () => service.indexResourceBySource('textbook', 'file_in_flight', null, false);
      const states = () => [
        repositories.indexStates.getMmIndexState(db, id)?.state,
        db.pluck("SELECT mm_index_state FROM files WHERE id = 'file_in_flight'"),
        ...repositories.embeddingUnits.getByResource(db, id).map(unit => unit.mmState),
      ];
      if (scenario === 'cached') {
        await source();
        model = 'second';
        await source();
      } else {
        if (scenario === 'clear during expansion') await expect(source()).rejects.toThrow('已清除');
        else expect(await service.processPendingBatch(10)).toEqual([0, 0]);
        expect(discarded).toBe(scenario.endsWith('write') ? 2 : 0);
        expect(db.pluck("SELECT COUNT(*) FROM vfs_index_segments WHERE modality = 'multimodal'")).toBe(0);
        if (scenario.startsWith('clear')) {
          expect(states()).toEqual(Array(4).fill('disabled'));
          expect(await service.processPendingBatch(10)).toEqual([0, 0]);
          return;
        }
        expect(states()).toEqual(Array(4).fill('pending'));
        expect(await service.processPendingBatch(10)).toEqual([1, 0]);
      }
      expect(states()).toEqual(Array(4).fill('indexed'));
      expect(inputs.at(-1)).toHaveLength(2);
      for (const unit of repositories.embeddingUnits.getByResource(db, id)) {
        expect(repositories.embeddingDims.getProfileById(db, unit.mmProfileId!)?.modelName).toBe(model);
      }
    },
  );

  it.each([false, true])('allows explicit page and source indexing after clearing (force=%s)', async force => {
    const { db, base, repositories } = await harness();
    const id = 'res_rebuild';
    insertResource(db, id, 'textbook');
    repositories.indexStates.markMmDisabled(db, id);
    const blobsDir = path.join(base, 'vfs_blobs');
    const blob = repositories.blobs.storeBlob(db, blobsDir, Buffer.from('original'), 'image/png');
    const preview = JSON.stringify({
      pages: [{ pageIndex: 0, blobHash: blob.hash, width: 1, height: 1, mimeType: 'image/png' }],
      totalPages: 1, renderDpi: 150, renderedAt: 'now',
    });
    db.run(`INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, created_at, updated_at,
      preview_json, mm_index_state) VALUES ('file_rebuild', ?1, 'sha', 'test.pdf', 20, 'textbook',
      'application/pdf', 1, 1, ?2, 'disabled')`, [id, preview]);
    const service = new VfsMultimodalService({
      readBytes, db, blobsDir, lanceStore: fakeStore(db, repositories).store, embedding: embeddingCapability([]),
      backend: { searchMultimodal: async () => { throw new Error('not used'); } }, repositories: () => repositories,
      expandTruncatedPreview: async () => false,
    });
    const inline = page(0, 'new image');
    const source = () => service.indexResourceBySource('textbook', 'file_rebuild', null, force);
    const direct = () => service.indexResourcePages(id, 'textbook', null, [inline], force);
    for (const start of [source, direct, source]) {
      expect(repositories.indexStates.getMmIndexState(db, id)?.state).toBe('disabled');
      expect((await start()).indexed_pages).toBe(1);
      expect(repositories.indexStates.getMmIndexState(db, id)?.state).toBe('indexed');
      const unit = repositories.embeddingUnits.getByResource(db, id)[0]!;
      expect(unit).toMatchObject({ mmState: 'indexed', mmRequired: true });
      const file = db.get("SELECT mm_index_state, mm_indexed_pages_json FROM files WHERE id='file_rebuild'")!;
      expect(file.mm_index_state).toBe('indexed');
      expect(JSON.parse(String(file.mm_indexed_pages_json))).toMatchObject([{ blob_hash: unit.imageBlobHash }]);
      expect(inline.blob_hash).toBeNull();
      await service.deleteResourceIndex(id);
    }
  });

  it.each(['late success', 'late failure', 'late batch', 'late source', 'failed setup', 'failed profile',
    'missing image', 'duplicate page', 'missing model', 'older finishes first', 'clear during setup', 'success during setup'])(
    'keeps the latest explicit rebuild authoritative (%s)', async scenario => {
      const { db, base, repositories } = await harness();
      const id = 'res_owned';
      insertResource(db, id, 'textbook');
      const blobsDir = path.join(base, 'vfs_blobs');
      const blob = repositories.blobs.storeBlob(db, blobsDir, Buffer.from('page'), 'image/png');
      repositories.embeddingUnits.create(db, {
        resourceId: id, unitIndex: 0, imageBlobHash: blob.hash, imageMimeType: 'image/png',
        textContent: null, textSource: null,
      });
      const preview = JSON.stringify({
        pages: [{ pageIndex: 0, blobHash: blob.hash, width: 1, height: 1, mimeType: 'image/png' }],
        totalPages: 1, renderDpi: 150, renderedAt: 'now',
      });
      db.run(`INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, created_at, updated_at, preview_json)
        VALUES ('file_owned', ?1, 'sha', 'book.pdf', 1, 'textbook', 'application/pdf', 1, 1, ?2)`, [id, preview]);
      const fake = fakeStore(db, repositories);
      const embedding = embeddingCapability([]);
      const service = new VfsMultimodalService({
        readBytes, db, blobsDir, lanceStore: fake.store, embedding, repositories: () => repositories,
        backend: { searchMultimodal: async () => { throw new Error('not used'); } },
      });
      const source = () => service.indexResourceBySource('textbook', 'file_owned', null);
      const direct = () => service.indexResourcePages(id, 'textbook', null, [page(0, 'page')]);
      const duplicate = () => service.indexResourcePages(id, 'textbook', null, [
        page(0, 'different'), page(0, 'duplicate'),
      ]);
      const states = () => [
        repositories.indexStates.getMmIndexState(db, id)?.state,
        db.pluck("SELECT mm_index_state FROM files WHERE id = 'file_owned'"),
        repositories.embeddingUnits.getByResource(db, id)[0]?.mmState,
      ];
      if (scenario === 'duplicate page') {
        await service.deleteResourceIndex(id);
        await expect(duplicate()).rejects.toThrow('duplicate multimodal page index');
        expect(states()).toEqual(['disabled', 'disabled', 'disabled']);
      }
      if (scenario === 'failed setup' || scenario === 'failed profile') {
        await service.deleteResourceIndex(id);
        if (scenario === 'failed setup') {
          embedding.isConfigured = async () => false;
          await expect(direct()).rejects.toThrow('还没有启用多模态索引');
          await expect(source()).rejects.toThrow('还没有启用多模态索引');
          expect(states()).toEqual(['disabled', 'disabled', 'disabled']);
        } else {
          fake.store.ensureModelProfileWithFingerprint = () => { throw new Error('profile failed'); };
          await expect(direct()).rejects.toThrow('profile failed');
          expect(states()).toEqual(['failed', 'failed', 'failed']);
          expect(repositories.indexStates.getMmIndexState(db, id)?.retryCount).toBe(1);
        }
        return;
      }
      let start!: () => void;
      let resume!: () => void;
      const started = new Promise<void>(resolve => { start = resolve; });
      const resumed = new Promise<void>(resolve => { resume = resolve; });
      const { embed } = embedding;
      embedding.embed = async (inputs, model) => {
        embedding.embed = embed;
        start();
        await resumed;
        if (scenario === 'late failure') throw new Error('old failure');
        return embed(inputs, model);
      };
      const old = scenario === 'late batch' ? service.processPendingBatch(10)
        : scenario === 'late source' ? source() : direct();
      await started;
      if (scenario === 'missing image' || scenario === 'duplicate page') {
        if (scenario === 'duplicate page') {
          await expect(duplicate()).rejects.toThrow('duplicate multimodal page index');
          expect(repositories.embeddingUnits.getByResource(db, id)[0]?.imageBlobHash).toBe(blob.hash);
        } else {
          await expect(service.indexResourcePages(id, 'textbook', null, [
            { ...page(0, 'invalid'), image_base64: null },
          ])).rejects.toThrow('缺少可读取的原图');
        }
        expect(states()).toEqual(['indexing', 'indexing', 'indexing']);
        resume();
        await expect(old).resolves.toMatchObject({ indexed_pages: 1 });
      } else if (['missing model', 'older finishes first', 'clear during setup', 'success during setup'].includes(scenario)) {
        let finishSetup!: (configured: boolean) => void;
        embedding.isConfigured = () => new Promise(resolve => { finishSetup = resolve; });
        const invalid = source();
        if (scenario === 'older finishes first') {
          resume();
          await old;
        } else if (scenario === 'clear during setup') {
          await service.deleteResourceIndex(id);
        } else if (scenario === 'success during setup') {
          embedding.isConfigured = async () => true;
          await direct();
        }
        finishSetup(false);
        await expect(invalid).rejects.toThrow('还没有启用多模态索引');
        resume();
        if (scenario === 'clear during setup' || scenario === 'success during setup') {
          await expect(old).rejects.toThrow('已清除');
          if (scenario === 'clear during setup') {
            expect(states()).toEqual(['disabled', 'disabled', 'disabled']);
            expect(fake.writes).toHaveLength(0);
            return;
          }
        } else await expect(old).resolves.toMatchObject({ indexed_pages: 1 });
      } else {
        if (scenario !== 'late failure') await service.deleteResourceIndex(id);
        await source();
        resume();
        if (scenario === 'late batch') expect(await old).toEqual([0, 0]);
        else await expect(old).rejects.toThrow(scenario === 'late failure' ? 'old failure' : '已清除');
      }
      expect(states()).toEqual(['indexed', 'indexed', 'indexed']);
      expect(repositories.indexStates.getMmIndexState(db, id)?.retryCount).toBe(0);
      expect(fake.writes).toHaveLength(1);
    },
  );

  it('index_resource_by_source reads business preview pages and records mm state', async () => {
    const { db, base, repositories } = await harness();
    insertResource(db, 'res_tb_source', 'textbook');
    const blobsDir = path.join(base, 'vfs_blobs');
    const first = repositories.blobs.storeBlob(
      db, blobsDir, new Uint8Array(Buffer.from('preview one')), 'image/png',
    );
    const second = repositories.blobs.storeBlob(
      db, blobsDir, new Uint8Array(Buffer.from('preview two')), 'image/png',
    );
    const previewJson = JSON.stringify({
      pages: [
        { pageIndex: 0, blobHash: first.hash, width: 10, height: 10, mimeType: 'image/png' },
        { pageIndex: 1, blobHash: second.hash, width: 10, height: 10, mimeType: 'image/png' },
      ],
      renderDpi: 150,
      totalPages: 2,
      renderedAt: '2026-01-01T00:00:00.000Z',
    });
    db.run(
      `INSERT INTO files (id, resource_id, blob_hash, sha256, file_name, size, "type", mime_type,
         status, created_at, updated_at, preview_json, mm_index_state)
       VALUES ('file_tb_source', 'res_tb_source', ?1, 'sha', 'book.pdf', 20, 'textbook',
         'application/pdf', 'active', 1, 1, ?2, 'pending')`,
      [first.hash, previewJson],
    );
    const inputsSeen: string[][] = [];
    const fake = fakeStore(db, repositories);
    const service = new VfsMultimodalService({
      readBytes,
      db,
      blobsDir,
      backend: { searchMultimodal: async () => { throw new Error('not used'); } },
      lanceStore: fake.store,
      embedding: embeddingCapability(inputsSeen),
      repositories: () => repositories,
    });

    const result = await service.indexResourceBySource('textbook', 'file_tb_source', null);

    expect(result).toEqual({ indexed_pages: 2, dimension: 64, failed_pages: [] });
    expect(inputsSeen[0]).toEqual([
      Buffer.from('preview one').toString('base64'),
      Buffer.from('preview two').toString('base64'),
    ]);
    expect(db.pluck<unknown>(
      "SELECT mm_index_state FROM files WHERE id = 'file_tb_source'",
    )).toBe('indexed');
    const pagesJson = JSON.parse(String(db.pluck(
      "SELECT mm_indexed_pages_json FROM files WHERE id = 'file_tb_source'",
    ))) as Array<{ page_index: number; embedding_dim: number }>;
    expect(pagesJson.map((entry) => entry.page_index)).toEqual([0, 1]);
    expect(pagesJson.every((entry) => entry.embedding_dim === 64)).toBe(true);
    expect(db.pluck<unknown>(
      "SELECT mm_index_state FROM resources WHERE id = 'res_tb_source'",
    )).toBe('indexed');
  });

  it('limits PDF jobs from the file and pending queue without discarding already indexed pages', async () => {
    const { db, base, repositories } = await harness();
    const resourceId = 'res_capped';
    insertResource(db, resourceId, 'textbook');
    const inputsSeen: string[][] = [];
    const fake = fakeStore(db, repositories);
    const embedding = embeddingCapability(inputsSeen);
    const service = new VfsMultimodalService({
      readBytes, db, blobsDir: path.join(base, 'vfs_blobs'), lanceStore: fake.store,
      backend: { searchMultimodal: async () => { throw new Error('not used'); } },
      embedding, repositories: () => repositories,
    });
    await service.indexResourcePages(resourceId, 'textbook', null, [page(0, 'first'), page(1, 'second')]);
    const units = repositories.embeddingUnits.getByResource(db, resourceId);
    const second = units.find(unit => unit.unitIndex === 1)!;
    const previewJson = JSON.stringify({
      pages: units.map(unit => ({
        pageIndex: unit.unitIndex, blobHash: unit.imageBlobHash, width: 2, height: 2, mimeType: 'image/png',
      })).reverse(),
      renderDpi: 150, totalPages: 2, renderedAt: 'now',
    });
    db.run(`INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, created_at, updated_at, preview_json)
      VALUES ('file_capped', ?1, 'sha_capped', 'book.pdf', 20, 'textbook', 'application/pdf', 1, 1, ?2)`,
      [resourceId, previewJson]);
    repositories.indexingConfig.setConfig(db, 'indexing.pdf_preview_max_pages', '1');
    const firstInput = Buffer.from('first').toString('base64');
    expect(await service.indexResourceBySource('textbook', 'file_capped', null)).toMatchObject({ indexed_pages: 1 });
    expect(inputsSeen[1]).toEqual([firstInput]);
    repositories.embeddingUnits.setMmState(db, units.find(unit => unit.unitIndex === 0)!.id, 'pending', null);
    repositories.indexStates.setMmIndexState(db, resourceId, 'pending', null);
    expect(await service.processPendingBatch(10)).toEqual([1, 0]);
    expect(inputsSeen[2]).toEqual([firstInput]);
    expect(repositories.embeddingUnits.getById(db, second.id)).toMatchObject({
      mmState: 'indexed', mmGeneration: second.mmGeneration, imageBlobHash: second.imageBlobHash,
    });
    expect(repositories.embeddingSegments.getByUnitAndModality(db, second.id, 'multimodal')).toHaveLength(1);
    expect(db.pluck("SELECT preview_json FROM files WHERE id = 'file_capped'")).toBe(previewJson);
    const indexed = JSON.parse(String(db.pluck("SELECT mm_indexed_pages_json FROM files WHERE id = 'file_capped'")));
    expect(indexed.map((entry: { page_index: number }) => entry.page_index)).toEqual([0, 1]);

    // A malformed timestamp in a retained page must not break a valid rebuild.
    db.run('UPDATE vfs_index_units SET mm_indexed_at = 8640000000000001 WHERE id = ?1', [second.id]);
    const embed = embedding.embed;
    embedding.embed = async (inputs, model) => (await embed(inputs, model)).map(vector => [...vector, ...vector]);
    const dimensions = () => repositories.embeddingUnits.getByResource(db, resourceId).map(u => u.mmEmbeddingDim);
    await service.indexResourceBySource('textbook', 'file_capped', null);
    expect(dimensions()).toEqual([128, 64]);
    repositories.indexingConfig.setConfig(db, 'indexing.pdf_preview_max_pages', 'all');
    await service.indexResourceBySource('textbook', 'file_capped', null, false);
    expect(dimensions()).toEqual([128, 128]);
    expect(repositories.embeddingSegments.getByUnitAndModality(db, second.id, 'multimodal')[0]?.embeddingDim).toBe(128);
  });

  it('stops requeuing a sparse PDF when only pages beyond the configured limit are pending', async () => {
    const { db, base, repositories } = await harness();
    const resourceId = 'res_sparse';
    insertResource(db, resourceId, 'file');
    const blobsDir = path.join(base, 'vfs_blobs');
    const blob = repositories.blobs.storeBlob(db, blobsDir, Buffer.from('second'), 'image/png');
    db.run(`INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, created_at, updated_at)
      VALUES ('file_sparse', ?1, 'sha_sparse', 'scan.pdf', 20, 'file', 'application/pdf', 1, 1)`, [resourceId]);
    const unit = repositories.embeddingUnits.create(db, {
      resourceId, unitIndex: 1, imageBlobHash: blob.hash, imageMimeType: 'image/png', textContent: null, textSource: null,
    });
    repositories.indexingConfig.setConfig(db, 'indexing.pdf_preview_max_pages', '1');
    const inputsSeen: string[][] = [];
    const service = new VfsMultimodalService({
      readBytes, db, blobsDir, lanceStore: fakeStore(db, repositories).store,
      backend: { searchMultimodal: async () => { throw new Error('not used'); } },
      embedding: embeddingCapability(inputsSeen), repositories: () => repositories,
    });
    expect(await service.processPendingBatch(10)).toEqual([1, 0]);
    expect(inputsSeen).toEqual([]);
    expect(repositories.embeddingUnits.getById(db, unit.id)).toMatchObject({
      mmState: 'disabled', imageBlobHash: blob.hash,
    });
    expect(await service.processPendingBatch(10)).toEqual([0, 0]);
    repositories.indexingConfig.setConfig(db, 'indexing.pdf_preview_max_pages', '2');
    expect(await service.processPendingBatch(10)).toEqual([1, 0]);
    expect(inputsSeen).toEqual([[Buffer.from('second').toString('base64')]]);
    expect(repositories.embeddingUnits.getById(db, unit.id)?.mmState).toBe('indexed');
    expect(await service.processPendingBatch(10)).toEqual([0, 0]);
  });

  it('indexResourceBySource increments mm_index_retry_count only once on failure and processPendingBatch skips over-retry resources', async () => {
    const { db, base, repositories } = await harness();
    insertResource(db, 'res_mm_fail', 'textbook');
    const blobsDir = path.join(base, 'vfs_blobs');
    const first = repositories.blobs.storeBlob(
      db, blobsDir, new Uint8Array(Buffer.from('fail page')), 'image/png',
    );
    const previewJson = JSON.stringify({
      pages: [{ pageIndex: 0, blobHash: first.hash, width: 10, height: 10, mimeType: 'image/png' }],
      renderDpi: 150,
      totalPages: 1,
      renderedAt: '2026-01-01T00:00:00.000Z',
    });
    db.run(
      `INSERT INTO files (id, resource_id, blob_hash, sha256, file_name, size, "type", mime_type,
         status, created_at, updated_at, preview_json, mm_index_state)
       VALUES ('file_mm_fail', 'res_mm_fail', ?1, 'sha', 'fail.pdf', 20, 'textbook',
         'application/pdf', 'active', 1, 1, ?2, 'pending')`,
      [first.hash, previewJson],
    );
    const infoLogs: string[] = [];
    const fake = fakeStore(db, repositories);
    const service = new VfsMultimodalService({
      readBytes,
      db,
      blobsDir,
      backend: { searchMultimodal: async () => { throw new Error('not used'); } },
      lanceStore: fake.store,
      embedding: {
        ...embeddingCapability([]),
        embed: async () => { throw new Error('upstream 500'); },
      },
      repositories: () => repositories,
      logger: { debug() {}, info: (m) => infoLogs.push(m), warn() {}, error() {} },
    });

    await expect(service.indexResourceBySource('textbook', 'file_mm_fail', null, true))
      .rejects.toThrow('upstream 500');
    expect(db.pluck<number>(
      "SELECT mm_index_retry_count FROM resources WHERE id = 'res_mm_fail'",
    )).toBe(1);

    // Put resource over max_retries (default 3) with a pending unit and confirm no info spam.
    db.run("UPDATE resources SET mm_index_state = 'failed', mm_index_retry_count = 3, mm_index_next_retry_at = 0 WHERE id = 'res_mm_fail'");
    db.run("UPDATE vfs_index_units SET mm_state = 'pending' WHERE resource_id = 'res_mm_fail'");
    infoLogs.length = 0;
    expect(await service.processPendingBatch(10)).toEqual([0, 0]);
    expect(infoLogs.filter((line) => line.includes('claimed 0/'))).toHaveLength(0);

    // Brand-new pending PDF with no units yet must NOT be claimed or prematurely disabled.
    insertResource(db, 'res_brand_new_pdf', 'textbook');
    expect(await service.processPendingBatch(10)).toEqual([0, 0]);
    expect(db.pluck<string>(
      "SELECT mm_index_state FROM resources WHERE id = 'res_brand_new_pdf'",
    )).toBe('pending');
  });
});
