import type { Context } from '@deepseek-ai/cordis';
import { validateCommandArgs } from '../../../../platform/errors/api.ts';
import { webImage } from '../../../../platform/native/image/web.ts';
import type { FilesService } from '../../../../platform/files/api.ts';
import type { LlmEmbeddingModels } from '../../../llm/api.ts';
import type { VfsDatabase } from '../../../vfs/api.ts';
import type { VfsIndexService } from '../../../vfs-index/api.ts';
import type { VfsRefTextService } from '../../api.ts';
import * as embedding from '../embedding.ts';
import * as indexAdmin from '../index-admin.ts';
import * as refs from '../refs.ts';
import * as search from '../search.ts';

export const refCommands = [
  'vfs_get_resource_refs',
  'vfs_resolve_resource_refs',
  'vfs_get_resource_ref_count',
] as const;

export const indexCommands = [
  'vfs_unified_index_status',
  'vfs_get_resource_units',
  'vfs_list_embedding_dims',
  'vfs_reindex_unit',
  'vfs_sync_resource_units',
  'vfs_unified_batch_index',
  'vfs_delete_resource_index',
  'vfs_get_all_index_status',
  'vfs_debug_index_status',
] as const;

export const embeddingCommands = [
  'vfs_assign_dimension_model',
  'vfs_batch_index_pending',
  'vfs_clear_default_embedding_dimension',
  'vfs_create_dimension',
  'vfs_delete_dimension',
  'vfs_get_default_embedding_dimension',
  'vfs_get_dimension_range',
  'vfs_get_embedding_readiness',
  'vfs_get_embedding_stats',
  'vfs_get_index_status',
  'vfs_get_indexing_config',
  'vfs_get_pending_resources',
  'vfs_get_preset_dimensions',
  'vfs_list_dimensions',
  'vfs_reindex_resource',
  'vfs_reset_all_index_state',
  'vfs_reset_disabled_to_pending',
  'vfs_reset_indexed_without_embeddings',
  'vfs_set_default_embedding_dimension',
  'vfs_set_indexing_config',
  'vfs_toggle_index_disabled',
] as const;

export const searchCommands = [
  'vfs_diagnose_lance_schema',
  'vfs_get_lance_stats',
  'vfs_inspect_retrieval_capabilities',
  'vfs_multimodal_delete',
  'vfs_multimodal_index',
  'vfs_multimodal_index_resource',
  'vfs_multimodal_search',
  'vfs_multimodal_search_detailed',
  'vfs_multimodal_stats',
  'vfs_optimize_lance',
  'vfs_rag_search',
  'vfs_search',
] as const;

export function registerBatchAndSearchHandlers(
  ctx: Context,
  database: VfsDatabase,
  filesService: () => FilesService,
  resolveOptionalLlm: () => unknown,
  resolveEmbeddingModels: () => LlmEmbeddingModels | undefined,
): void {
  const repos = ctx.vfsRepo;
  const maintenance = ctx.vfsMaintenance;
  const indexService = ctx.vfsIndex as VfsIndexService;

  const refDeps: refs.RefDeps = {
    conn: () => database.getConnSafe(),
    blobsDir: () => database.blobsDir(),
    repos,
    log: ctx.logger,
    readBytes: path => filesService().readBytes(path),
    get image() {
      return (ctx.reflect.get('nativeImage', false) as typeof webImage | undefined)
        ?? (typeof createImageBitmap === 'function' ? webImage : undefined);
    },
    get docs() {
      return ctx.reflect.get('docs', false) as refs.RefDeps['docs'];
    },
    get pdfium() {
      return ctx.reflect.get('nativePdfium', false) as refs.RefDeps['pdfium'];
    },
  };
  ctx.inject(['qbank'], scoped => {
    refDeps.qbank = scoped.qbank as unknown as refs.RefDeps['qbank'];
    scoped.effect(() => () => { refDeps.qbank = undefined; });
  });
  ctx.commands.register<{ params: refs.GetResourceRefsInput }>(
    'vfs_get_resource_refs',
    ({ params }) => refs.getResourceRefs(refDeps, params),
  );
  ctx.commands.register<{ refs: refs.VfsResourceRef__De[] }>(
    'vfs_resolve_resource_refs',
    args => refs.resolveResourceRefs(refDeps, args.refs),
  );
  ctx.commands.register<{ sourceId: string }>(
    'vfs_get_resource_ref_count',
    ({ sourceId }) => refs.getResourceRefCount(refDeps, sourceId),
  );
  const refText: VfsRefTextService = {
    version: 1,
    extractFileTextWithStrategy: (refConn, sourceId, fileName, base64Content) =>
      refs.extractFileTextWithConn(refDeps, refConn, sourceId, fileName, base64Content),
  };
  ctx.provide('vfsRefText', refText);

  const indexDeps: indexAdmin.IndexAdminDeps = {
    maintenance: ctx.vfsIndexMaintenance,
    conn: () => database.getConn(),
    repos,
    index: indexService,
    log: ctx.logger,
    vectorAvailable: false,
    multimodalBatch: indexService.multimodal,
    unitBuilder: ctx.vfsUnitBuilder,
  };
  ctx.inject(['vector'], scoped => {
    indexDeps.vectorAvailable = scoped.vector !== undefined;
    scoped.effect(() => () => { indexDeps.vectorAvailable = false; });
  });
  ctx.commands.register('vfs_unified_index_status', () => indexAdmin.getStatus(indexDeps));
  ctx.commands.register<indexAdmin.IndexStatusArgs>('vfs_get_all_index_status', args =>
    indexAdmin.getAllIndexStatus(indexDeps, args));
  ctx.commands.register<{ resourceId?: string | null }>('vfs_debug_index_status', ({ resourceId }) =>
    indexAdmin.debugIndexStatus(indexDeps, resourceId ?? null));
  ctx.commands.register<{ resourceId: string }>('vfs_get_resource_units', ({ resourceId }) =>
    indexAdmin.getResourceUnits(indexDeps, resourceId));
  ctx.commands.register('vfs_list_embedding_dims', () => indexAdmin.listDimensions(indexDeps));
  ctx.commands.register<{ unitId: string; mode: string }>('vfs_reindex_unit', (args) => {
    const { unitId, mode } = validateCommandArgs<{ unitId: string; mode: string }>('vfs_reindex_unit', args, {
      unitId: { type: 'string' },
      mode: { type: 'string' },
    });
    return indexAdmin.reindexUnit(indexDeps, unitId, mode);
  });
  ctx.commands.register<indexAdmin.SyncUnitInput>('vfs_sync_resource_units', args =>
    indexAdmin.syncResourceUnits(indexDeps, args));
  ctx.commands.register<{ mode: string; batchSize?: number | null }>('vfs_unified_batch_index', ({ mode, batchSize }) =>
    indexAdmin.batchIndex(indexDeps, mode, batchSize ?? null));
  ctx.commands.register<{ resourceId: string }>('vfs_delete_resource_index', (args) => {
    const { resourceId } = validateCommandArgs<{ resourceId: string }>('vfs_delete_resource_index', args, {
      resourceId: { type: 'string' },
    });
    return indexAdmin.deleteResourceIndex(indexDeps, resourceId);
  });

  const embeddingDeps: embedding.EmbeddingDeps = {
    get maintenance() { return maintenance; },
    get vectorAvailable() { return indexDeps.vectorAvailable; },
    conn: () => database.getConn(),
    repos,
    indexing: indexService.indexing,
    search: indexService.search,
    lance: indexService.lance,
    pdf: indexService.pdf,
    settings: ctx.settings,
    get llm() { return resolveOptionalLlm() as embedding.EmbeddingLlm | undefined; },
    get embeddingModels() { return resolveEmbeddingModels(); },
    emit: (event, payload) => ctx.backendEvents.emit(event, payload),
    log: ctx.logger,
  };
  ctx.commands.register<{ resourceId: string }>('vfs_get_index_status', ({ resourceId }) =>
    embedding.getIndexStatus(embeddingDeps, resourceId));
  ctx.commands.register<{ resourceId: string }>('vfs_toggle_index_disabled', (args) => {
    const { resourceId } = validateCommandArgs<{ resourceId: string }>('vfs_toggle_index_disabled', args, {
      resourceId: { type: 'string' },
    });
    return embedding.toggleIndexDisabled(embeddingDeps, resourceId);
  });
  ctx.commands.register<Record<string, never>>('vfs_get_embedding_stats', () =>
    embedding.getEmbeddingStats(embeddingDeps));
  ctx.commands.register<Record<string, never>>('vfs_list_dimensions', () =>
    embedding.listDimensions(embeddingDeps));
  ctx.commands.register<Record<string, never>>('vfs_get_pending_resources', () =>
    embedding.getPendingResources(embeddingDeps));
  ctx.commands.register<{
    dimension: number; modality: string; modelConfigId: string; modelName: string;
  }>('vfs_assign_dimension_model', (args) => {
    const { dimension, modality, modelConfigId, modelName } = validateCommandArgs<{
      dimension: number; modality: string; modelConfigId: string; modelName: string;
    }>('vfs_assign_dimension_model', args, {
      dimension: { type: 'integer' },
      modality: { type: 'string' },
      modelConfigId: { type: 'string' },
      modelName: { type: 'string' },
    });
    return embedding.assignDimensionModel(embeddingDeps, dimension, modality, modelConfigId, modelName);
  });
  ctx.commands.register<{
    dimension: number; modality: string; modelConfigId?: string | null; modelName?: string | null;
  }>('vfs_create_dimension', (args) => {
    const { dimension, modality, modelConfigId, modelName } = validateCommandArgs<{
      dimension: number; modality: string; modelConfigId?: string | null; modelName?: string | null;
    }>('vfs_create_dimension', args, {
      dimension: { type: 'integer' },
      modality: { type: 'string' },
      modelConfigId: { type: 'string', optional: true, nullable: true },
      modelName: { type: 'string', optional: true, nullable: true },
    });
    return embedding.createDimension(embeddingDeps, dimension, modality, modelConfigId ?? null, modelName ?? null);
  });
  ctx.commands.register<{ dimension: number; modality: string }>('vfs_delete_dimension', (args) => {
    const { dimension, modality } = validateCommandArgs<{ dimension: number; modality: string }>(
      'vfs_delete_dimension',
      args,
      {
        dimension: { type: 'integer' },
        modality: { type: 'string' },
      },
    );
    return embedding.deleteDimension(embeddingDeps, dimension, modality);
  });
  ctx.commands.register<Record<string, never>>('vfs_get_preset_dimensions', () => embedding.getPresetDimensions());
  ctx.commands.register<Record<string, never>>('vfs_get_dimension_range', () => embedding.getDimensionRange());
  ctx.commands.register<{ dimension: number; modality: string }>('vfs_set_default_embedding_dimension', (args) => {
    const { dimension, modality } = validateCommandArgs<{ dimension: number; modality: string }>(
      'vfs_set_default_embedding_dimension',
      args,
      {
        dimension: { type: 'integer' },
        modality: { type: 'string' },
      },
    );
    return embedding.setDefaultEmbeddingDimension(embeddingDeps, dimension, modality);
  });
  ctx.commands.register<{ modality: string }>('vfs_get_default_embedding_dimension', ({ modality }) =>
    embedding.getDefaultEmbeddingDimension(embeddingDeps, modality));
  ctx.commands.register<{ modality: string }>('vfs_clear_default_embedding_dimension', (args) => {
    const { modality } = validateCommandArgs<{ modality: string }>('vfs_clear_default_embedding_dimension', args, {
      modality: { type: 'string' },
    });
    return embedding.clearDefaultEmbeddingDimension(embeddingDeps, modality);
  });
  ctx.commands.register<{ batchSize?: number | null }>('vfs_batch_index_pending', ({ batchSize }) =>
    embedding.batchIndexPending(embeddingDeps, batchSize ?? null));
  ctx.commands.register<{ resourceId: string; embeddingDim?: number | null }>('vfs_reindex_resource', (args) => {
    const { resourceId, embeddingDim } = validateCommandArgs<{ resourceId: string; embeddingDim?: number | null }>(
      'vfs_reindex_resource',
      args,
      {
        resourceId: { type: 'string' },
        embeddingDim: { type: 'integer', optional: true, nullable: true },
      },
    );
    return embedding.reindexResource(embeddingDeps, resourceId, embeddingDim ?? null);
  });
  ctx.commands.register<{ key: string }>('vfs_get_indexing_config', ({ key }) =>
    embedding.getIndexingConfig(embeddingDeps, key));
  ctx.commands.register<{ key: string; value: string }>('vfs_set_indexing_config', (args) => {
    const { key, value } = validateCommandArgs<{ key: string; value: string }>('vfs_set_indexing_config', args, {
      key: { type: 'string' },
      value: { type: 'string' },
    });
    return embedding.setIndexingConfig(embeddingDeps, key, value);
  });
  ctx.commands.register<Record<string, never>>('vfs_get_embedding_readiness', () =>
    embedding.getEmbeddingReadiness(embeddingDeps));
  ctx.commands.register<Record<string, never>>('vfs_reset_disabled_to_pending', () =>
    embedding.resetDisabledToPending(embeddingDeps));
  ctx.commands.register<Record<string, never>>('vfs_reset_indexed_without_embeddings', () =>
    embedding.resetIndexedWithoutEmbeddings(embeddingDeps));
  ctx.commands.register<Record<string, never>>('vfs_reset_all_index_state', () =>
    embedding.resetAllIndexState(embeddingDeps));

  const searchDeps: search.SearchDeps = {
    get vectorAvailable() { return indexDeps.vectorAvailable; },
    conn: () => database.getConn(),
    index: indexService,
    retrieval: ctx.retrieval,
    log: ctx.logger,
  };
  ctx.commands.register<{ params: search.VfsSearchParams }>('vfs_search', ({ params }) =>
    search.search(searchDeps, params));
  ctx.commands.register<{ input: search.VfsRagSearchInput }>('vfs_rag_search', ({ input }) =>
    search.ragSearch(searchDeps, input));
  ctx.commands.register<{ modality?: string | null }>('vfs_get_lance_stats', ({ modality }) =>
    search.getLanceStats(searchDeps, modality ?? null));
  ctx.commands.register<{ modality?: string | null }>('vfs_optimize_lance', ({ modality }) =>
    search.optimizeLance(searchDeps, modality ?? null));
  ctx.commands.register<{ modality?: string | null }>('vfs_diagnose_lance_schema', ({ modality }) =>
    search.diagnoseLanceSchema(searchDeps, modality ?? null));
  ctx.commands.register<Record<string, never>>('vfs_inspect_retrieval_capabilities', () =>
    search.inspectRetrievalCapabilities(searchDeps));
  ctx.commands.register<{ params: search.VfsMultimodalSearchInput }>('vfs_multimodal_search', ({ params }) =>
    search.multimodalSearch(searchDeps, params));
  ctx.commands.register<{ params: search.VfsMultimodalSearchInput }>('vfs_multimodal_search_detailed', ({ params }) =>
    search.multimodalSearchDetailed(searchDeps, params));
  ctx.commands.register<Record<string, never>>('vfs_multimodal_stats', () =>
    search.multimodalStats(searchDeps));
  ctx.commands.register<{ resourceId: string }>('vfs_multimodal_delete', (args) => {
    const { resourceId } = validateCommandArgs<{ resourceId: string }>('vfs_multimodal_delete', args, {
      resourceId: { type: 'string' },
    });
    return search.multimodalDelete(searchDeps, resourceId);
  });
  ctx.commands.register<{ params: import('../../../../../contracts/ipc/generated/L13-vfs-api.ts').VfsMultimodalIndexInput }>(
    'vfs_multimodal_index',
    (args) => {
      const { params } = validateCommandArgs<{
        params: import('../../../../../contracts/ipc/generated/L13-vfs-api.ts').VfsMultimodalIndexInput;
      }>('vfs_multimodal_index', args, {
        params: { type: 'object' },
      });
      return search.multimodalIndex(searchDeps, params);
    },
  );
  ctx.commands.register<{
    sourceType: string; sourceId: string; folderId?: string | null; forceRebuild?: boolean | null;
  }>('vfs_multimodal_index_resource', (args) => {
    const { sourceType, sourceId, folderId, forceRebuild } = validateCommandArgs<{
      sourceType: string; sourceId: string; folderId?: string | null; forceRebuild?: boolean | null;
    }>('vfs_multimodal_index_resource', args, {
      sourceType: { type: 'string' },
      sourceId: { type: 'string' },
      folderId: { type: 'string', optional: true, nullable: true },
      forceRebuild: { type: 'boolean', optional: true, nullable: true },
    });
    return search.multimodalIndexResource(
      searchDeps,
      sourceType,
      sourceId,
      folderId ?? null,
      forceRebuild ?? false,
    );
  });
}
