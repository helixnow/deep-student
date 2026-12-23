/**
 * `crates/dstu-vfs/src/vfs/multimodal_service.rs` service orchestration.
 *
 * The pure request/provenance/scoring helpers live in `multimodal.ts`, Lance
 * row building in `multimodal-rows.ts`, progress events in `multimodal-progress.ts`. Page
 * indexing mirrors `index_resource_pages_with_options`: durable blob
 * provenance, owner-side Unit sync, batched multimodal embeddings, Lance append
 * and the SQLite segment-ledger switch. L02 supplies the frozen VL embedding
 * configuration (`llmEmbeddingModels`) and the embedding transport
 * (`embedding@1`); both are resolved per call by the runtime adapter.
 */
import { checkedEmbeddingBatch } from './vector-validation.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { fromBase64, toBase64 } from '../../../platform/crypto/encoding.ts';
import { JsonSyntaxError } from '../../../platform/util/portable.ts';
import { parseAttachmentPreviewJson, type AttachmentPreview } from '../../llm-providers/api.ts';
import type {
  CreateSegmentInput, EmbeddingModelConfig, VfsIndexUnit, VfsReposService,
} from '../../vfs-repos/api.ts';
import type {
  UnifiedRetrievalRequest, UnifiedRetrievalResponse, VfsLanceStore,
} from '../api.ts';
import {
  MultimodalInput,
  normalizeMultimodalRrfScore, unifiedMultimodalRequest,
  type MultimodalInput as MultimodalInputValue,
  type VfsMultimodalIndexResult, type VfsMultimodalPage,
  type VfsMultimodalSearchResult, type VfsMultimodalStats,
} from './multimodal.ts';
import {
  MODALITY_MULTIMODAL, clearMultimodalIndex, listMultimodalDimensions,
  setResourceMmState, setUnitMmStateRow, setUnitIndexProfile,
} from '../repository/index-units.ts';
import {
  getImageFileInfo, getSourcePreview, syncBusinessMmStateByResource, updateBusinessMmState,
} from '../repository/multimodal-source.ts';
import { getFileIdByResourceRow, getMediaMetadata } from '../repository/pdf.ts';
import { readPdfPreviewMaxPages } from './pdf-preview.ts';
import { parseMediaType } from './pdf-service.ts';
import { getResourceType, resolveResourceFolderId } from '../repository/index-content.ts';
import { refreshCountsFromSegments } from '../repository/index-state.ts';
import { inTransaction } from './indexing-content.ts';
import type { LaneLogger } from './logger.ts';
import {
  MM_INDEX_PROGRESS_EVENT, progressEvent, type IndexProgressEvent, type ProgressSink,
} from './multimodal-progress.ts';
import { buildMultimodalLanceRows, provenance } from './multimodal-rows.ts';

export interface MultimodalSearchBackend {
  searchMultimodal(request: UnifiedRetrievalRequest): Promise<UnifiedRetrievalResponse>;
}

/** L02 VL embedding config carrying the full vector-space identity. */
export type MultimodalModelConfig = EmbeddingModelConfig;

/** Minimal L02 multimodal embedding surface (config + transport). */
export interface MultimodalEmbeddingCapability {
  isConfigured(): Promise<boolean>;
  getModelConfig(): Promise<MultimodalModelConfig>;
  embed(inputs: readonly MultimodalInputValue[], modelId: string): Promise<number[][]>;
}

export interface VfsMultimodalDeps {
  readonly db: SqlExecutor;
  readonly blobsDir?: string;
  readonly backend: MultimodalSearchBackend;
  readonly lanceStore: VfsLanceStore;
  readonly embedding?: MultimodalEmbeddingCapability;
  /** L11 owner repositories; lazily resolved so plugin load order is irrelevant. */
  readonly repositories?: () => VfsReposService | undefined;
  /** `ctx.files.readBytes`：多模态页面图片字节（移动端同一套异步接口）。 */
  readonly readBytes?: (path: string) => Promise<Uint8Array>;
  /** Cordis logger (`ctx.logger('vfs-index')`); diagnostics only. */
  readonly logger?: LaneLogger;
  /** Backend events (`ctx.backendEvents`): carries `mm_index_progress`. */
  readonly events?: { emit(channel: string, payload: unknown): void };
  /** Expands eager-truncated (2-3 page) PDF previews up to background coverage before indexing. */
  readonly expandTruncatedPreview?: (fileId: string) => Promise<boolean>;
  /** Re-syncs page units after an eager preview expansion adds new page blobs. */
  readonly syncUnitsForResource?: (resourceId: string) => void;
}

export { MM_INDEX_PROGRESS_EVENT, type IndexProgressEvent };

class MissingPageImageError extends Error {}

/** Rust `InvalidState` is retryable; the by-source caller resets to pending. */
class MultimodalAssignmentChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MultimodalAssignmentChangedError';
  }
}

interface IndexOptions {
  forceRebuild: boolean;
  refreshCounts: boolean;
  reopen?: boolean;
  pdfPageLimit?: number;
  fileId?: string | null;
}

const EMBED_READ_BATCH = 8;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function base64Payload(encoded: string): string {
  const separator = encoded.lastIndexOf(';base64,');
  return separator === -1 ? encoded : encoded.slice(separator + ';base64,'.length);
}

function imageExtension(mime: string): string {
  switch (mime) {
    case 'image/jpeg': return 'jpg';
    case 'image/webp': return 'webp';
    case 'image/gif': return 'gif';
    default: return 'png';
  }
}

export class VfsMultimodalService {
  // One resource may be rebuilt explicitly while its previous model call is
  // awaiting a reply. Only the current caller owns publication and rollback.
  private readonly requests = new Map<string, { active?: IndexOptions; preparing?: IndexOptions }>();
  private readonly db: SqlExecutor;
  private readonly blobsDir: string | undefined;
  private readonly backend: MultimodalSearchBackend;
  private readonly lanceStore: VfsLanceStore;
  private readonly embedding: MultimodalEmbeddingCapability | undefined;
  private readonly repositories: (() => VfsReposService | undefined) | undefined;
  private readonly readBytes: ((path: string) => Promise<Uint8Array>) | undefined;
  private readonly logger: LaneLogger | undefined;
  private readonly events: VfsMultimodalDeps['events'];
  private readonly expandTruncatedPreview: ((fileId: string) => Promise<boolean>) | undefined;
  private readonly syncUnitsForResource: ((resourceId: string) => void) | undefined;

  constructor(deps: VfsMultimodalDeps) {
    this.db = deps.db;
    this.blobsDir = deps.blobsDir;
    this.backend = deps.backend;
    this.lanceStore = deps.lanceStore;
    this.embedding = deps.embedding;
    this.repositories = deps.repositories;
    this.readBytes = deps.readBytes;
    this.logger = deps.logger;
    this.events = deps.events;
    this.expandTruncatedPreview = deps.expandTruncatedPreview;
    this.syncUnitsForResource = deps.syncUnitsForResource;
  }

  /**
   * The command-facing entry points (`indexResourcePages`, `indexResourceBySource`) are the
   * counterparts of Rust's `*_with_progress(.., Some(progress_tx))` calls in handlers.rs:6081/6420,
   * whose relay emits every event as `mm_index_progress`; emit failures are ignored (`let _ =`).
   * The background batch path passes no sink, like Rust's `None`.
   */
  private progressSink(): ProgressSink {
    const events = this.events;
    if (events === undefined) return null;
    return (event) => {
      try {
        events.emit(MM_INDEX_PROGRESS_EVENT, event);
      } catch (error) {
        this.logger?.debug(`[VfsMultimodalService] mm_index_progress emit failed: ${messageOf(error)}`);
      }
    };
  }

  async isConfigured(): Promise<boolean> {
    if (this.embedding === undefined) return false;
    return this.embedding.isConfigured();
  }

  async search(
    query: string,
    topK: number,
    folderIds: readonly string[] | null = null,
    resourceTypes: readonly string[] | null = null,
  ): Promise<VfsMultimodalSearchResult[]> {
    return this.searchFull(query, topK, folderIds, null, resourceTypes);
  }

  async searchFull(
    query: string,
    topK: number,
    folderIds: readonly string[] | null = null,
    resourceIds: readonly string[] | null = null,
    resourceTypes: readonly string[] | null = null,
  ): Promise<VfsMultimodalSearchResult[]> {
    return this.searchInputFull(
      { text: query, image: null, instruction: null, video: null },
      topK, folderIds, resourceIds, resourceTypes,
    );
  }

  async searchInputFull(
    queryInput: MultimodalInput,
    topK: number,
    folderIds: readonly string[] | null = null,
    resourceIds: readonly string[] | null = null,
    resourceTypes: readonly string[] | null = null,
  ): Promise<VfsMultimodalSearchResult[]> {
    const response = await this.backend.searchMultimodal(
      unifiedMultimodalRequest(queryInput, topK, folderIds, resourceIds, resourceTypes),
    );
    const best = response.result.hits[0]?.rrfScore ?? 0;
    return response.result.hits.map((fused) => {
      const [metadataBlobHash, unitId] = provenance(fused.hit.metadata);
      return {
        embedding_id: fused.hit.embeddingId,
        resource_id: fused.hit.identity.resourceId,
        unit_id: unitId,
        resource_type: fused.hit.resourceType ?? 'unknown',
        page_index: fused.hit.identity.pageIndex ?? fused.hit.identity.chunkIndex,
        text_content: fused.hit.text,
        blob_hash: fused.hit.blobHash ?? metadataBlobHash,
        score: normalizeMultimodalRrfScore(fused.rrfScore, best),
        folder_id: fused.hit.folderId,
      };
    });
  }

  /**
   * `multimodal_service.rs::process_pending_batch`: claim pending mm resources,
   * index each one, then refresh dimension counts once for the batch.
   */
  async processPendingBatch(limit: number): Promise<[number, number]> {
    const repos = this.requireRepositories();
    const db = this.db;
    const batchLimit = Math.min(100, Math.max(1, limit));
    const maxRetries = repos.indexingConfig.getI32(db, 'indexing.max_retries', 3);
    const pending = repos.embeddingUnits.listPendingMm(db, batchLimit);
    const candidateIds: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (resourceId: string): void => {
      if (this.requests.has(resourceId) || seen.has(resourceId) || candidateIds.length >= batchLimit) return;
      seen.add(resourceId);
      const state = repos.indexStates.getMmIndexState(db, resourceId);
      if (state !== null) {
        if (state.state === 'disabled') return;
        if (state.state === 'failed' && state.retryCount >= maxRetries) return;
      }
      candidateIds.push(resourceId);
    };
    for (const unit of pending) addCandidate(unit.resourceId);
    if (candidateIds.length < batchLimit) {
      for (const id of repos.indexStates.getMmPendingResources(db, batchLimit, maxRetries)) {
        // Only claim resources that already have multimodal units waiting/retrying;
        // brand-new PDFs before unit-sync and non-visual files must not be prematurely marked disabled.
        const hasActionableUnit = repos.embeddingUnits.getByResource(db, id)
          .some((unit) => unit.mmRequired && unit.imageBlobHash !== null
            && (unit.mmState === 'pending' || unit.mmState === 'failed'));
        if (hasActionableUnit) addCandidate(id);
      }
    }
    const resourceIds = repos.indexStates.claimMmIndexingResources(db, candidateIds, maxRetries);
    if (resourceIds.length < candidateIds.length) {
      const log = resourceIds.length === 0 ? this.logger?.debug : this.logger?.info;
      log?.call(
        this.logger,
        `[VfsMultimodalService] process_pending_batch: claimed ${resourceIds.length}/${candidateIds.length} resources (rest busy, backing off, or over retry limit)`,
      );
    }
    let success = 0;
    let failed = 0;
    for (const resourceId of resourceIds) {
      if (this.requests.get(resourceId)?.active ||
        repos.indexStates.getMmIndexState(db, resourceId)?.state !== 'indexing') continue;
      const resourceType = getResourceType(db, resourceId);
      const folderId = resolveResourceFolderId(db, resourceId);
      const fileId = resourceType === 'textbook' || resourceType === 'file' || resourceType === 'attachment'
        ? getFileIdByResourceRow(db, resourceId) : null;
      const options: IndexOptions = { forceRebuild: false, refreshCounts: false, fileId };
      this.requests.set(resourceId, { active: options, preparing: this.requests.get(resourceId)?.preparing });
      try {
        if (this.expandTruncatedPreview !== undefined && (resourceType === 'textbook' || resourceType === 'file')) {
          if (fileId !== null) {
            try {
              const expanded = await this.expandTruncatedPreview(fileId);
              if (!this.ownsRequest(resourceId, options)) continue;
              if (expanded) this.syncUnitsForResource?.(resourceId);
            } catch (error) {
              this.logger?.warn(
                `[VfsMultimodalService] Eager preview expansion skipped for ${resourceId}: ${messageOf(error)}`,
              );
            }
          }
        }
        if (!this.ownsRequest(resourceId, options)) continue;
        const pdfPageLimit = this.pdfPageLimit(fileId);
        options.pdfPageLimit = pdfPageLimit;
        const pages: VfsMultimodalPage[] = repos.embeddingUnits.getByResource(db, resourceId)
          .filter((unit) => unit.mmRequired && unit.imageBlobHash !== null
            && (!pdfPageLimit || unit.unitIndex < pdfPageLimit))
          .map((unit) => ({
            page_index: unit.unitIndex,
            image_base64: null,
            image_mime: unit.imageMimeType,
            // OCR/native text stays a separate unit artifact and is not sent to ME.
            text_content: null,
            blob_hash: unit.imageBlobHash,
          }));
        // Incremental rebuild: only pages whose image changed become pending;
        // batch-level count refresh happens after the loop.
        const result = await this.indexResourcePagesWithOptions(
          resourceId, resourceType, folderId, pages,
          options,
        );
        if (this.requests.get(resourceId)?.active !== options || (pages.length && this.indexDisabled(resourceId))) continue;
        const indexedPagesJson = this.indexedPagesJson(resourceId, pages, result, pdfPageLimit);
        const state = indexedPagesJson !== null ? 'indexed' : 'disabled';
        if (!pages.length && pdfPageLimit) this.setResourceState(resourceId, state, null);
        syncBusinessMmStateByResource(
          db, resourceId, resourceType, state,
          indexedPagesJson, result.dimension, repos,
        );
        success += 1;
      } catch (error) {
        if (!this.ownsRequest(resourceId, options)) continue;
        if (error instanceof MultimodalAssignmentChangedError) {
          this.setResourceState(resourceId, 'pending', null);
          syncBusinessMmStateByResource(db, resourceId, resourceType, 'pending', null, 0, repos);
          continue;
        }
        failed += 1;
        const errMessage = messageOf(error);
        this.logger?.warn(
          `[VfsMultimodalService] Pending resource ${resourceId} failed: ${errMessage}`,
        );
        // Most failure paths already wrote failed/pending; recover resources
        // still stuck in `indexing` from the claim.
        const state = repos.indexStates.getMmIndexState(db, resourceId);
        if (state?.state === 'indexing') {
          repos.indexStates.markMmFailed(db, resourceId, errMessage);
        }
        syncBusinessMmStateByResource(
          db, resourceId, resourceType, 'failed', errMessage, 0, repos,
        );
      } finally {
        this.releaseRequest(resourceId, options);
      }
    }
    if (success > 0 || failed > 0) {
      try {
        repos.embeddingDims.refreshCountsFromSegments(db);
      } catch (error) {
        this.logger?.warn(
          `[VfsMultimodalService] Failed to refresh embedding_dim counts after batch: ${messageOf(error)}`,
        );
      }
    }
    return [success, failed];
  }

  async deleteResourceIndex(resourceId: string): Promise<void> {
    this.requests.delete(resourceId);
    await this.clearResourceMultimodalIndex(resourceId);
  }

  async getStats(): Promise<VfsMultimodalStats> {
    const dims = listMultimodalDimensions(this.db);
    return {
      total_records: dims.reduce((sum, dim) => sum + dim.record_count, 0),
      dimensions: dims.map((dim) => dim.dimension),
    };
  }

  async indexResourcePages(
    resourceId: string,
    resourceType: string,
    folderId: string | null,
    inputPages: readonly VfsMultimodalPage[],
    forceRebuild = true,
  ): Promise<VfsMultimodalIndexResult> {
    // The service resolves inline bytes to durable blob hashes on its own copy.
    const pages = inputPages.map(page => ({ ...page }));
    const options: IndexOptions = { forceRebuild, refreshCounts: true, reopen: this.indexDisabled(resourceId) };
    this.requests.set(resourceId, { active: this.requests.get(resourceId)?.active, preparing: options });
    try {
      const result = await this.indexResourcePagesWithOptions(
        resourceId, resourceType, folderId, pages, options, this.progressSink(),
      );
      if (result.indexed_pages && this.ownsRequest(resourceId, options)) {
        syncBusinessMmStateByResource(
          this.db, resourceId, resourceType, 'indexed', this.indexedPagesJson(resourceId, pages, result, 0),
          result.dimension, this.requireRepositories(),
        );
      }
      return result;
    } catch (error) {
      if (this.ownsRequest(resourceId, options)) {
        const repos = this.requireRepositories();
        const state = repos.indexStates.getMmIndexState(this.db, resourceId)?.state;
        if (state === 'failed' || state === 'pending') {
          syncBusinessMmStateByResource(this.db, resourceId, resourceType, state,
            state === 'failed' ? messageOf(error) : null, 0, repos);
        }
      }
      throw error;
    } finally {
      this.releaseRequest(resourceId, options);
    }
  }

  private async indexResourcePagesWithOptions(
    resourceId: string,
    resourceType: string,
    folderId: string | null,
    pages: readonly VfsMultimodalPage[],
    options: IndexOptions,
    progress: ProgressSink = null,
  ): Promise<VfsMultimodalIndexResult> {
    if (pages.length === 0) {
      this.checkRequestStart(resourceId, options);
      if (options.pdfPageLimit) {
        const repos = this.requireRepositories();
        inTransaction(this.db, tx => repos.embeddingUnits.syncMultimodalUnits(
          tx, resourceId, [], false, options.pdfPageLimit,
        ));
      } else {
        await this.clearResourceMultimodalIndex(resourceId, options);
      }
      return { indexed_pages: 0, dimension: 0, failed_pages: [] };
    }

    this.logger?.info(
      `[VfsMultimodalService] Indexing ${pages.length} pages for resource ${resourceId} (type=${resourceType})`,
    );

    // 1. Model configuration. OCR/TM never participate; pages go to ME directly.
    if (this.embedding === undefined) {
      throw new Error('L02 multimodal embedding service is not available');
    }
    if (!(await this.embedding.isConfigured())) {
      throw new Error(
        '还没有启用多模态索引：请在「设置 → 模型 → 模型分配 → 嵌入维度管理」中新建一个多模态维度并绑定多模态嵌入模型（已有多个时把要用的设为默认）',
      );
    }
    const repos = this.requireRepositories();
    const blobsDir = this.requireBlobsDir();

    // 2. Durable provenance: persist inline images, then validate blobs.
    const failedPages: number[] = [];
    for (const page of pages) {
      if (page.blob_hash === null) {
        if (page.image_base64 === null) {
          failedPages.push(page.page_index);
          continue;
        }
        const encoded = base64Payload(page.image_base64);
        const data = fromBase64(encoded);
        if (data.length === 0) {
          failedPages.push(page.page_index);
          continue;
        }
        const mime = page.image_mime ?? 'image/png';
        const ext = imageExtension(mime);
        const path = await repos.blobs.persistBlob(this.db, blobsDir, data, ext);
        const blob = repos.blobs.storeBlob(this.db, blobsDir, data, mime, ext, path);
        page.blob_hash = blob.hash;
        page.image_base64 = null;
      }
      if (repos.blobs.getBlobPath(this.db, blobsDir, page.blob_hash) === null) {
        failedPages.push(page.page_index);
        continue;
      }
      if (page.image_mime === null) page.image_mime = 'image/png';
    }
    if (failedPages.length > 0) {
      throw new MissingPageImageError(`多模态页面缺少可读取的原图或 blob_hash: [${failedPages.join(', ')}]`);
    }

    // Check the current assignment even on cache hits. All pages can belong
    // to the same previous model, including one with the same dimension.
    const modelConfig = await this.embedding.getModelConfig();
    const fingerprint = repos.embeddingDims.modelFingerprintForConfig(
      modelConfig, MODALITY_MULTIMODAL,
    );
    // Check ownership before touching SQLite. Publish the replacement only
    // once the whole setup transaction commits, leaving the old owner intact
    // on duplicate page indices or other repository failures.
    this.checkRequestStart(resourceId, options);
    const { units, cachedDimension } = inTransaction(this.db, tx => {
      const synced = repos.embeddingUnits.syncMultimodalUnits(
        tx, resourceId, pages.map(page => ({
          resourceId,
          unitIndex: page.page_index,
          imageBlobHash: page.blob_hash,
          imageMimeType: page.image_mime,
          textContent: null,
          textSource: null,
        })), options.forceRebuild, options.pdfPageLimit,
      ).units;
      if (options.refreshCounts) repos.embeddingDims.refreshCountsFromSegments(tx);

      // A smaller page cap can leave the tail in an older vector space.
      const dimension = synced[0]?.mmEmbeddingDim;
      const cached = !options.forceRebuild && dimension
        ? repos.embeddingDims.getActiveProfile(tx, dimension, MODALITY_MULTIMODAL) : null;
      if (cached?.modelFingerprint === fingerprint && synced.every(unit => unit.mmState === 'indexed'
        && unit.mmEmbeddingDim === dimension && unit.mmProfileId === cached.id
        && repos.embeddingSegments.getByUnitAndModality(tx, unit.id, MODALITY_MULTIMODAL).length === 1)) {
        repos.indexStates.setMmIndexState(tx, resourceId, 'indexed', null);
        return { units: synced, cachedDimension: cached.dimension };
      }

      for (const unit of synced) repos.embeddingUnits.setMmState(tx, unit.id, 'indexing', null);
      repos.indexStates.setMmIndexState(tx, resourceId, 'indexing', null);
      syncBusinessMmStateByResource(tx, resourceId, resourceType, 'indexing', null, 0, repos);
      return { units: synced, cachedDimension: null };
    });
    this.activateRequest(resourceId, options);
    if (cachedDimension !== null) {
      return { indexed_pages: units.length, dimension: cachedDimension, failed_pages: [] };
    }

    const unitByIndex = new Map(units.map((unit) => [unit.unitIndex, unit]));

    // 5. Stream embeddings in read batches; image bytes never outlive a batch.
    // Progress relays the embedding service's per-call events (start, one batch of
    // DEFAULT_BATCH_SIZE = 8 ≥ chunk, done) with the chunk offset added (multimodal_service.rs:446-468).
    const totalPages = pages.length;
    const skippedPages = failedPages.length;
    const relay = (offset: number, completed: number, message: string): void => {
      progress?.(progressEvent(
        resourceType, resourceId, totalPages, 'embedding', message,
        Math.min(offset + completed + skippedPages, totalPages), offset + completed, skippedPages,
      ));
    };
    const embeddings: number[][] = [];
    try {
      for (let start = 0; start < pages.length; start += EMBED_READ_BATCH) {
        const chunk = pages.slice(start, start + EMBED_READ_BATCH);
        const inputs: MultimodalInputValue[] = [];
        for (const page of chunk) {
          const blobHash = page.blob_hash;
          if (blobHash === null) throw new Error(`多模态页面 ${page.page_index} 缺少 blob_hash`);
          const blobPath = repos.blobs.getBlobPath(this.db, blobsDir, blobHash);
          if (blobPath === null) {
            throw new Error(`多模态页面 ${page.page_index} 的 blob ${blobHash} 不存在`);
          }
          const data = await this.readBlobBytes(blobPath);
          if (data.length === 0) {
            throw new Error(`多模态页面 ${page.page_index} 的 blob ${blobHash} 为空`);
          }
          inputs.push(MultimodalInput.imageBase64(
            toBase64(data),
            page.image_mime ?? 'image/png',
          ));
        }
        this.checkIndexRequest(resourceId, options);
        relay(start, 0, `开始多模态嵌入: 0/${inputs.length}`);
        const chunkEmbeddings = await this.embedding.embed(inputs, modelConfig.id);
        if (chunkEmbeddings.length !== inputs.length) {
          throw new Error(
            `多模态嵌入数量不匹配: expected=${inputs.length}, actual=${chunkEmbeddings.length}`,
          );
        }
        relay(start, inputs.length, `多模态嵌入进度: ${inputs.length}/${inputs.length}`);
        relay(start, inputs.length, `多模态嵌入完成: ${inputs.length}/${inputs.length}`);
        embeddings.push(...checkedEmbeddingBatch(chunkEmbeddings, inputs.length, embeddings[0]?.length));
      }
      await this.ensureAssignmentUnchanged(modelConfig, fingerprint);
      this.checkIndexRequest(resourceId, options);
    } catch (error) {
      if (!this.ownsRequest(resourceId, options)) throw error;
      if (error instanceof MultimodalAssignmentChangedError) {
        this.resetPending(units, resourceId);
        throw error;
      }
      const message = messageOf(error);
      this.setUnitsState(units, 'failed', message);
      this.setResourceState(resourceId, 'failed', message);
      throw new Error(message.startsWith('多模态嵌入生成失败') || message.startsWith('多模态页面')
        ? message : `多模态嵌入生成失败: ${message}`);
    }

    if (embeddings.length !== pages.length) {
      const message = `多模态嵌入数量不匹配: expected=${pages.length}, actual=${embeddings.length}`;
      this.setUnitsState(units, 'failed', message);
      this.setResourceState(resourceId, 'failed', message);
      throw new Error(message);
    }

    const dimension = embeddings[0]?.length ?? 0;
    if (dimension === 0 || embeddings.some((embedding) => embedding.length !== dimension)) {
      const message = '多模态嵌入维度为空或批次内不一致';
      this.setUnitsState(units, 'failed', message);
      this.setResourceState(resourceId, 'failed', message);
      throw new Error(message);
    }

    let rows: ReturnType<typeof buildMultimodalLanceRows> = [];
    try {
      // Same dimension does not imply the same vector space: activate the
      // fingerprint-specific profile before Lance writes.
      const profile = this.lanceStore.ensureModelProfileWithFingerprint(
        MODALITY_MULTIMODAL, dimension, modelConfig.id, modelConfig.model, fingerprint,
      );

      // 6. Build Lance rows with fresh per-Unit generations.
      rows = buildMultimodalLanceRows(pages, embeddings, unitByIndex, {
        resourceId, resourceType, folderId, profileId: profile.id,
        nextGeneration: (unitId) => this.lanceStore.nextUnitGeneration(unitId, MODALITY_MULTIMODAL),
      });

      // 7. No empty window: append Lance rows first, then switch the SQLite ledger.
      await this.lanceStore.writeChunks(MODALITY_MULTIMODAL, rows);
      // Settings and deletion can change during the asynchronous append.
      // Only publish rows after checking both again.
      await this.ensureAssignmentUnchanged(modelConfig, fingerprint);
      this.checkIndexRequest(resourceId, options);
      inTransaction(this.db, (tx) => {
        for (const row of rows) {
          const unit = unitByIndex.get(row.chunk_index);
          if (unit === undefined) throw new Error(`Lance row page ${row.chunk_index} has no Unit`);
          setUnitIndexProfile(
            tx, unit.id, MODALITY_MULTIMODAL, profile.id, row.generation,
          );
          const segment: CreateSegmentInput = {
            unitId: unit.id,
            segmentIndex: 0,
            modality: MODALITY_MULTIMODAL,
            embeddingDim: dimension,
            lanceRowId: row.embedding_id,
            contentText: row.text === '' ? null : row.text,
            contentHash: unit.contentHash,
            startPos: null,
            endPos: null,
            metadataJson: row.metadata_json,
          };
          repos.embeddingSegments.replaceByUnitAndModality(
            tx, resourceId, unit.id, MODALITY_MULTIMODAL, [segment],
          );
          repos.embeddingUnits.setMmIndexed(tx, unit.id, dimension);
        }
        if (options.refreshCounts) repos.embeddingDims.refreshCountsFromSegments(tx);
      });
    } catch (error) {
      const message = `多模态索引写入失败: ${messageOf(error)}`;
      try {
        if (rows.length > 0) await this.lanceStore.discardUncommittedRows(
          MODALITY_MULTIMODAL, resourceId, rows.map((row) => row.embedding_id),
        );
      } catch (cleanupError) {
        this.logger?.warn(
          `[VfsMultimodalService] Failed to reclaim uncommitted rows for ${resourceId}: ${messageOf(cleanupError)}`,
        );
      }
      if (!this.ownsRequest(resourceId, options)) throw error;
      if (error instanceof MultimodalAssignmentChangedError) {
        this.resetPending(units, resourceId);
        throw error;
      }
      this.setUnitsState(units, 'failed', message);
      this.setResourceState(resourceId, 'failed', message);
      throw new Error(message);
    }

    // New generations are active; retire old rows only after the ledger switch.
    for (const row of rows) {
      this.checkIndexRequest(resourceId, options);
      try {
        await this.lanceStore.deleteByUnitExceptIds(
          MODALITY_MULTIMODAL, resourceId, row.unit_id, [row.embedding_id],
        );
      } catch (error) {
        this.logger?.warn(
          `[VfsMultimodalService] Deferred cleanup for Unit ${row.unit_id} failed: ${messageOf(error)}`,
        );
      }
    }
    this.checkIndexRequest(resourceId, options);
    try {
      if (!options.pdfPageLimit) {
        await this.lanceStore.deleteByResourceExceptDim(MODALITY_MULTIMODAL, resourceId, dimension);
      }
    } catch (error) {
      this.logger?.warn(
        `[VfsMultimodalService] Failed to cleanup retired multimodal profiles for ${resourceId}: ${messageOf(error)}`,
      );
    }
    this.checkIndexRequest(resourceId, options);
    this.setResourceState(resourceId, 'indexed', null);

    this.logger?.info(
      `[VfsMultimodalService] Successfully indexed ${rows.length} pages for resource ${resourceId} (dim=${dimension})`,
    );
    progress?.(progressEvent(
      resourceType, resourceId, pages.length, 'saving', '正在保存索引...',
      pages.length, rows.length, failedPages.length,
    ));
    return { indexed_pages: rows.length, dimension, failed_pages: failedPages };
  }

  async indexResourceBySource(
    sourceType: string,
    sourceId: string,
    folderId: string | null,
    forceRebuild = true,
  ): Promise<VfsMultimodalIndexResult> {
    this.logger?.info(
      `[VfsMultimodalService] index_resource_by_source: type=${sourceType}, id=${sourceId}`,
    );
    const source = getSourcePreview(this.db, sourceType, sourceId);
    if (source.resourceId === null) {
      throw new Error(`Resource not found: ${sourceType}:${sourceId}`);
    }
    const resourceId = source.resourceId;
    const options: IndexOptions = { forceRebuild, refreshCounts: true, reopen: this.indexDisabled(resourceId) };
    this.requests.set(resourceId, { active: this.requests.get(resourceId)?.active, preparing: options });
    try {
      return await this.indexSource(resourceId, sourceType, sourceId, folderId, source, options);
    } finally {
      this.releaseRequest(resourceId, options);
    }
  }

  private async indexSource(
    resourceId: string, sourceType: string, sourceId: string, folderId: string | null,
    source: ReturnType<typeof getSourcePreview>, options: IndexOptions,
  ): Promise<VfsMultimodalIndexResult> {
    const fileId = sourceType === 'exam' || sourceType === 'image' ? null : sourceId;
    if (this.expandTruncatedPreview !== undefined && fileId !== null) {
      let expanded = false;
      try {
        expanded = await this.expandTruncatedPreview(fileId);
      } catch (error) {
        this.logger?.warn(
          `[VfsMultimodalService] Eager preview expansion failed for ${sourceId}: ${messageOf(error)}`,
        );
      }
      if (this.requests.get(resourceId)?.preparing !== options || (!options.reopen && this.indexDisabled(resourceId))) {
        throw new Error('多模态索引已清除或替换');
      }
      if (expanded) {
        this.syncUnitsForResource?.(resourceId);
        source = getSourcePreview(this.db, sourceType, sourceId);
      }
    }

    const pdfPageLimit = this.pdfPageLimit(fileId);
    let pages: VfsMultimodalPage[] = [];
    if (source.previewJson !== null) {
      let preview: AttachmentPreview;
      try {
        preview = parseAttachmentPreviewJson(source.previewJson);
      } catch (error) {
        // L01 retains serde's original detail/position separately from its own context.
        if (error instanceof Error && error.cause instanceof JsonSyntaxError) {
          throw new Error(`Failed to parse preview_json: ${error.cause.message}`, { cause: error.cause });
        }
        throw error;
      }
      pages = preview.pages.flatMap((page) => page.blob_hash === undefined
        || (pdfPageLimit > 0 && page.page_index >= pdfPageLimit)
        ? []
        : [{
          page_index: Number(BigInt.asIntN(32, page.page_index)),
          image_base64: null,
          image_mime: page.mime_type ?? 'image/png',
          text_content: null,
          blob_hash: page.blob_hash,
        }]);
    } else if (sourceType === 'image') {
      const image = getImageFileInfo(this.db, sourceId);
      if (image !== null && image.blobHash !== null) {
        this.logger?.info(
          `[VfsMultimodalService] Image fallback: using blob_hash=${image.blobHash} for single-page index`,
        );
        pages = [{
          page_index: 0,
          image_base64: null,
          image_mime: image.mimeType ?? 'image/png',
          text_content: null,
          blob_hash: image.blobHash,
        }];
      } else {
        this.logger?.warn(
          `[VfsMultimodalService] Image ${sourceId} has no blob_hash, cannot index`,
        );
      }
    } else {
      this.logger?.warn(
        `[VfsMultimodalService] Resource ${sourceId} has no preview_json in business table`,
      );
    }

    const progress = this.progressSink();
    progress?.(progressEvent(sourceType, sourceId, pages.length, 'preparing', '准备多模态索引...', 0, 0, 0));

    if (pages.length === 0) {
      this.logger?.warn(
        `[VfsMultimodalService] No pages found for resource ${sourceId} (type=${sourceType})`,
      );
      if (!pdfPageLimit) {
        this.checkRequestStart(resourceId, options);
        await this.clearResourceMultimodalIndex(resourceId, options);
        if (this.requests.get(resourceId)?.active !== options) throw new Error('多模态索引已清除或替换');
      }
      progress?.(progressEvent(sourceType, sourceId, 0, 'completed', '无可索引内容', 0, 0, 0));
      return { indexed_pages: 0, dimension: 0, failed_pages: [] };
    }

    options.pdfPageLimit = pdfPageLimit;
    options.fileId = fileId;
    try {
      // Inner page events are keyed by the VFS resource id, as in Rust.
      const result = await this.indexResourcePagesWithOptions(
        resourceId, sourceType, folderId, pages,
        options,
        progress,
      );
      this.checkIndexRequest(resourceId, options);
      const indexedPagesJson = this.indexedPagesJson(resourceId, pages, result, pdfPageLimit);
      updateBusinessMmState(
        this.db, sourceType, sourceId, 'indexed', indexedPagesJson,
        result.dimension, result.indexed_pages, this.requireRepositories(),
      );
      progress?.(progressEvent(
        sourceType, sourceId, pages.length, 'completed', `索引完成: ${result.indexed_pages} 页`,
        pages.length, result.indexed_pages, result.failed_pages.length,
      ));
      return result;
    } catch (error) {
      const request = this.requests.get(resourceId);
      const active = request?.active === options;
      if (!active && request?.preparing !== options) throw error;
      const repos = this.requireRepositories();
      const state = repos.indexStates.getMmIndexState(this.db, resourceId)?.state;
      if (state === 'disabled' && (active || !options.reopen)) throw error;

      const retryable = error instanceof MultimodalAssignmentChangedError;
      const message = messageOf(error);
      // A setup failure ends the current progress notification without replacing
      // a working index. Missing source images are a content failure even before
      // activation, provided no other request is running or has finished indexing.
      const missingSource = error instanceof MissingPageImageError
        && !request?.active && state !== 'indexed' && state !== 'indexing';
      if (active || missingSource) {
        // The active page pipeline can already have incremented the retry count.
        const alreadyMarkedFailed = active && !retryable && state === 'failed';
        updateBusinessMmState(
          this.db, sourceType, sourceId,
          retryable ? 'pending' : 'failed',
          retryable ? null : message,
          0,
          0,
          repos,
          { updateResourceState: !alreadyMarkedFailed },
        );
      }
      progress?.(progressEvent(sourceType, sourceId, pages.length, retryable ? 'pending' : 'failed', message, 0, 0, 0));
      throw error;
    }
  }

  // ---------------------------------------------------------------- helpers

  private checkRequestStart(resourceId: string, options: IndexOptions): void {
    const request = this.requests.get(resourceId);
    if (request?.active === options) return this.checkIndexRequest(resourceId, options);
    if (request?.preparing !== options || (!options.reopen && this.indexDisabled(resourceId))) {
      throw new Error('多模态索引已清除或替换');
    }
    this.checkPageLimit(options);
  }

  private activateRequest(resourceId: string, options: IndexOptions): void {
    const request = this.requests.get(resourceId);
    if (request?.preparing !== options) return;
    request.active = options;
    delete request.preparing;
  }

  private releaseRequest(resourceId: string, options: IndexOptions): void {
    const request = this.requests.get(resourceId);
    if (!request) return;
    if (request.active === options) delete request.active;
    if (request.preparing === options) delete request.preparing;
    if (!request.active && !request.preparing) this.requests.delete(resourceId);
  }

  private ownsRequest(resourceId: string, options: IndexOptions): boolean {
    return this.requests.get(resourceId)?.active === options && !this.indexDisabled(resourceId);
  }

  private indexDisabled(resourceId: string): boolean {
    return this.repositories?.()?.indexStates.getMmIndexState(this.db, resourceId)?.state === 'disabled';
  }

  private checkIndexRequest(resourceId: string, options: IndexOptions): void {
    if (!this.ownsRequest(resourceId, options)) throw new Error('多模态索引已清除或替换');
    this.checkPageLimit(options);
  }

  private checkPageLimit(options: IndexOptions): void {
    if (options.fileId && options.pdfPageLimit !== this.pdfPageLimit(options.fileId)) {
      throw new MultimodalAssignmentChangedError('PDF 页数上限已更改，等待重新索引');
    }
  }

  private pdfPageLimit(fileId: string | null): number {
    if (fileId === null) return 0;
    const limit = readPdfPreviewMaxPages(this.db);
    if (!limit) return 0;
    const file = getMediaMetadata(this.db, fileId);
    return file && parseMediaType(file.mimeType, file.fileName) === 'pdf' ? limit : 0;
  }

  private indexedPagesJson(resourceId: string, pages: readonly VfsMultimodalPage[],
    result: VfsMultimodalIndexResult, pdfPageLimit: number): string | null {
    const indexed = pages.filter(page => !result.failed_pages.includes(page.page_index)).map(page => ({
      page_index: page.page_index,
      blob_hash: page.blob_hash,
      embedding_dim: result.dimension,
      indexing_mode: 'vl_embedding',
      indexed_at: new Date().toISOString(),
    }));
    if (pdfPageLimit) {
      for (const unit of this.requireRepositories().embeddingUnits.getByResource(this.db, resourceId)) {
        if (unit.unitIndex < pdfPageLimit || unit.mmState !== 'indexed' || unit.mmEmbeddingDim === null) continue;
        indexed.push({
          page_index: unit.unitIndex,
          blob_hash: unit.imageBlobHash,
          embedding_dim: unit.mmEmbeddingDim,
          indexing_mode: 'vl_embedding',
          indexed_at: new Date(unit.mmIndexedAt ?? Date.now()).toJSON() ?? new Date().toISOString(),
        });
      }
    }
    return indexed.length ? JSON.stringify(indexed) : null;
  }

  private requireRepositories(): VfsReposService {
    const repos = this.repositories?.();
    if (repos === undefined) throw new Error('L11 vfsRepo service is not available');
    return repos;
  }

  private requireBlobsDir(): string {
    if (this.blobsDir === undefined) throw new Error('VFS blob directory is not configured');
    return this.blobsDir;
  }

  private readBlobBytes(path: string): Promise<Uint8Array> {
    if (this.readBytes === undefined) throw new Error('待接线：files（ctx.files 文件服务）');
    return this.readBytes(path);
  }

  private async ensureAssignmentUnchanged(
    config: MultimodalModelConfig,
    fingerprint: string,
  ): Promise<void> {
    if (this.embedding === undefined) throw new Error('L02 multimodal embedding service is not available');
    let current: MultimodalModelConfig;
    try {
      current = await this.embedding.getModelConfig();
    } catch (error) {
      throw new MultimodalAssignmentChangedError(
        `Multimodal embedding assignment became unavailable while a batch was running: ${messageOf(error)}`,
      );
    }
    const repos = this.requireRepositories();
    const currentFingerprint = repos.embeddingDims.modelFingerprintForConfig(
      current, MODALITY_MULTIMODAL,
    );
    if (current.id !== config.id || current.model !== config.model
      || currentFingerprint !== fingerprint) {
      throw new MultimodalAssignmentChangedError(
        `Multimodal embedding assignment changed while the batch was running: ${config.id}/${config.model} -> ${current.id}/${current.model}`,
      );
    }
  }

  private resetPending(units: readonly VfsIndexUnit[], resourceId: string): void {
    this.setUnitsState(units, 'pending', null);
    this.setResourceState(resourceId, 'pending', null);
  }

  private setUnitsState(
    units: readonly VfsIndexUnit[],
    state: 'pending' | 'indexing' | 'indexed' | 'failed',
    error: string | null,
  ): void {
    const repos = this.repositories?.();
    for (const unit of units) {
      if (repos !== undefined) {
        if (state === 'indexed') repos.embeddingUnits.setMmIndexed(this.db, unit.id, unit.mmEmbeddingDim ?? 0);
        else repos.embeddingUnits.setMmState(this.db, unit.id, state, error);
        continue;
      }
      setUnitMmStateRow(this.db, unit.id, state, error, Date.now());
    }
  }

  private setResourceState(resourceId: string, state: string, error: string | null): void {
    const repos = this.repositories?.();
    if (repos !== undefined) {
      if (state === 'failed') {
        repos.indexStates.markMmFailed(this.db, resourceId, error ?? 'multimodal indexing failed');
      } else {
        repos.indexStates.setMmIndexState(this.db, resourceId, state, error);
      }
      return;
    }
    setResourceMmState(this.db, resourceId, state, error);
  }

  private async clearResourceMultimodalIndex(resourceId: string, options?: IndexOptions): Promise<void> {
    const repos = this.repositories?.();
    inTransaction(this.db, (tx) => {
      if (repos !== undefined) {
        repos.embeddingUnits.clearMultimodalIndex(tx, resourceId);
        repos.embeddingDims.refreshCountsFromSegments(tx);
        syncBusinessMmStateByResource(tx, resourceId, getResourceType(tx, resourceId), 'disabled', null, 0, repos);
      } else {
        clearMultimodalIndex(tx, resourceId);
        refreshCountsFromSegments(tx);
      }
      this.setResourceState(resourceId, 'disabled', null);
    });
    if (options) this.activateRequest(resourceId, options);
    try {
      await this.lanceStore.deleteByResource(MODALITY_MULTIMODAL, resourceId);
    } catch (error) {
      this.logger?.warn(
        `[VfsMultimodalService] Direct Lance cleanup failed for ${resourceId}: ${messageOf(error)}; queued for retry`,
      );
    }
  }
}
