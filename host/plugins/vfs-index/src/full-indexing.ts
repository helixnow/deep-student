/**
 * Full embedding/Lance indexing service.
 *
 * `VfsFullIndexingService` from `crates/dstu-vfs/src/vfs/indexing.rs`: unit
 * preparation, text/question indexing, retries and deferred cleanup. Pure
 * content resolution lives in `indexing-content.ts`; SQL lives in `repository/`.
 *
 * L11 has not published `index_unit_repo` / `index_service` in
 * `vfs-repos/api.ts`; unit syncing and OCR are injected. When those services are
 * absent the full indexer still indexes the primary content unit and reports
 * the missing capability instead of fabricating results.
 */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { rustTrim, utf8ByteLength } from '../../../platform/util/portable.ts';
import { mixedPdfPages } from '../../vfs-repos/api.ts';
import type { ChunkingConfig, EmbeddingProgressCallback, IndexingConfig, SearchConfig, TextChunk, VfsLanceRow } from '../api.ts';
import { chunkText, chunkTextWithPages, shouldDisableIndexForMissingNote } from './indexing.ts';
import type { LaneLogger } from './logger.ts';
import { isInvalidState, other } from './lance-types.ts';
import { isModelFingerprintMismatchError } from './lance-store.ts';
import {
  INDEX_STATE_INDEXED, INDEX_STATE_INDEXING, claimPendingResources, getIndexState, getPendingResources,
  markFailed, markIndexed, markIndexing, markPending, markDisabledWithReason,
  refreshCountsFromSegments, setIndexState,
} from '../repository/index-state.ts';
import {
  clearTextIndexRowsForResource, contentHashChanged, getFileExtractedTextForRecovery,
  hasLegacyUnpagedPdf, hasMediaTranscript, listOrphanQueueEntries,
  legacyMemoryIndexIds, listPrepareCandidateStamps, recoverStuckIndexingRows, updateOrphanRetry,
} from '../repository/index-content.ts';
import { getFileIdByResourceRow } from '../repository/pdf.ts';
import {
  MODALITY_MULTIMODAL, MODALITY_TEXT,
  ensurePrimaryUnit, getFullResource, getNoteFolderId, getNoteRecord, getUnitsByResource,
  markTextUnitsFailedWithoutDim, markTextUnitsState, markUnitTextIndexed,
  purgeIndexArtifactsByResource, registerAndIncrementEmbeddingDim,
  replaceSegmentsByUnitAndModality, setUnitIndexProfile, setUnitTextState,
  type CreateSegmentInput,
} from '../repository/index-units.ts';
import { freezeTextResource, freezeTextPublication, SupersededTextIndex, type TextPublicationCheck } from '../repository/text-publication.ts';
import { deleteLanceOrphan } from '../repository/index-segment.ts';
import { vfsTableOwners } from '../repository/owners.ts';
import { chunksToLanceRows, type VfsEmbeddingPipeline } from './embedding.ts';
import type { QuestionRepository } from '../../vfs-repos/api.ts';
import {
  checkNeedsReindex, emptyContentReason, getIndexingConfig, getSearchConfig, PDF_TEXT_THRESHOLD,
  TRANSCRIPT_TEXT_SOURCE, getChunkingConfig, hasValidText, inTransaction, messageOf,
  requirePendingUnits, resolveIndexableContent, resolveIndexablePages,
} from './indexing-content.ts';
import type {
  IndexEventSink, IndexingLanceStore, IndexUnitSync, OcrRecovery, VfsFullIndexingDeps,
} from './full-indexing-types.ts';
import * as questions from './question-indexing.ts';
export type {
  IndexEventSink, IndexingLanceStore, IndexUnitSync, OcrRecovery, VfsFullIndexingDeps,
} from './full-indexing-types.ts';

type BatchCapableLanceStore = IndexingLanceStore & {
  checkModelProfileCompatibility?(
    modality: string,
    modelConfigId: string,
    modelName: string | null | undefined,
    expectedFingerprint: string,
    dim?: number | null,
  ): void;
  deleteByResourceExceptIds?(
    modality: string,
    resourceId: string,
    keepIds: readonly string[],
  ): Promise<number>;
};

function isRetryableIndexingInvalidState(error: unknown): boolean {
  // Model-fingerprint mismatch is a persistent configuration/reindex-required error;
  // never re-mark as pending (which bypasses backoff and hammers paid embedding APIs every 5s).
  return isInvalidState(error) && !isModelFingerprintMismatchError(error);
}

export class UnsupportedIndexResourceTypeError extends Error {
  readonly param = 'resource_type';
  constructor() {
    super('Invalid argument \'resource_type\': unsupported for indexing');
    this.name = 'UnsupportedIndexResourceTypeError';
  }
}

// Do not simply replace the timestamp with today's hash. Remove the old
// projections and queue their Lance IDs in the same transaction as the retry.
// Until then retrieval rejects the sentinel. Repeated startup is idempotent.
function recoverLegacyMemoryIndexes(db: SqlExecutor): number {
  if (legacyMemoryIndexIds(db, 1).length === 0) return 0;
  return inTransaction(db, tx => {
    const ids = legacyMemoryIndexIds(tx, 64);
    for (const id of ids) {
      purgeIndexArtifactsByResource(tx, id);
      markPending(tx, id);
    }
    return ids.length;
  });
}

export class VfsFullIndexingService {
  private readonly db: SqlExecutor;
  private readonly pipeline: VfsEmbeddingPipeline;
  private readonly lanceStore: IndexingLanceStore;
  private readonly vectorIndexAvailable: () => boolean;
  private readonly chunkingConfig: ChunkingConfig;
  private readonly events: IndexEventSink | undefined;
  private readonly unitSync: IndexUnitSync | undefined;
  private readonly ocrRecovery: OcrRecovery | undefined;
  private readonly expandTruncatedPreview: ((fileId: string) => Promise<boolean>) | undefined;
  private readonly questionRepo: QuestionRepository | undefined;
  private readonly mediaIndex: VfsFullIndexingDeps['mediaIndex'];
  private readonly logger: LaneLogger | undefined;
  private readonly shutdown = new AbortController();
  private readonly attemptedWithoutEmbedding = new Map<string, string>();

  constructor(deps: VfsFullIndexingDeps) {
    this.db = deps.db;
    this.pipeline = deps.pipeline;
    this.lanceStore = deps.lanceStore;
    this.vectorIndexAvailable = deps.vectorIndexAvailable ?? (() => true);
    this.chunkingConfig = deps.chunkingConfig ?? getChunkingConfig(deps.db);
    this.events = deps.events;
    this.unitSync = deps.unitSync;
    this.ocrRecovery = deps.ocrRecovery;
    this.expandTruncatedPreview = deps.expandTruncatedPreview;
    this.questionRepo = deps.questionRepo;
    this.mediaIndex = deps.mediaIndex;
    this.logger = deps.logger;
  }

  /** Recover `indexing` rows left behind by a crash. */
  static recoverStuckIndexing(db: SqlExecutor): number {
    return recoverStuckIndexingRows(db, Date.now()) + recoverLegacyMemoryIndexes(db);
  }

  syncResourceToUnits(resourceId: string): void {
    if (this.unitSync === undefined) return;
    try {
      const units = this.unitSync.syncResourceUnits(resourceId);
      if (typeof units === 'number') {
        this.logger?.debug(`[VfsFullIndexingService] Synced ${units} units for resource ${resourceId}`);
      }
    } catch (error) {
      this.handleUnitSyncError(resourceId, error);
    }
  }

  private async syncResourceToUnitsAsync(resourceId: string): Promise<void> {
    if (this.unitSync === undefined) return;
    try {
      const units = this.unitSync.syncResourceUnitsAsync === undefined
        ? this.unitSync.syncResourceUnits(resourceId)
        : await this.unitSync.syncResourceUnitsAsync(resourceId);
      if (typeof units === 'number') {
        this.logger?.debug(`[VfsFullIndexingService] Synced ${units} units for resource ${resourceId}`);
      }
    } catch (error) {
      this.handleUnitSyncError(resourceId, error);
    }
  }

  private handleUnitSyncError(resourceId: string, error: unknown): void {
    if (error instanceof UnsupportedIndexResourceTypeError
      || (error instanceof Error && /Invalid argument 'resource_type'/.test(error.message))) {
      markDisabledWithReason(this.db, resourceId, '该类型不建立检索索引');
      throw new UnsupportedIndexResourceTypeError();
    }
    // Rust warns and lets legacy indexing continue for non-type errors.
    this.logger?.warn(
      `[VfsFullIndexingService] Failed to sync units for resource ${resourceId}: ${messageOf(error)}`,
    );
  }

  async indexResource(
    resourceId: string,
    folderId: string | null = null,
    progress: EmbeddingProgressCallback | null = null,
    options?: { recoverOcr: boolean; refreshUnits?: boolean },
  ): Promise<[number, number]> {
    return this.indexResourceWithOptions(resourceId, folderId, progress, true, undefined, options);
  }

  private async indexResourceWithOptions(
    resourceId: string,
    folderId: string | null,
    progress: EmbeddingProgressCallback | null,
    refreshCounts: boolean,
    vectorAvailable = this.vectorIndexAvailable(),
    options?: { recoverOcr: boolean; refreshUnits?: boolean },
  ): Promise<[number, number]> {
    const { recoverOcr = true, refreshUnits = false } = options ?? {};
    const db = this.db;
    let previewExpanded = false;
    const initialResource = getFullResource(db, resourceId);
    if (this.expandTruncatedPreview !== undefined
      && initialResource !== undefined
      && (initialResource.resourceType === 'textbook' || initialResource.resourceType === 'file')) {
      const fileId = getFileIdByResourceRow(db, resourceId);
      if (fileId !== null) {
        try {
          previewExpanded = await this.expandTruncatedPreview(fileId);
        } catch (error) {
          this.logger?.warn(
            `[VfsFullIndexingService] Preview expansion skipped for ${resourceId}: ${messageOf(error)}`,
          );
        }
      }
    }
    const existingUnits = getUnitsByResource(db, resourceId);
    const hasValidUnits = existingUnits.some(
      (unit) => unit.textContent !== null || unit.imageBlobHash !== null,
    );
    const contentChanged = contentHashChanged(db, resourceId);
    const hasPendingTextUnit = existingUnits.some(
      (unit) => unit.textRequired && unit.textState === 'pending',
    );
    const legacyUnpagedPdf = hasLegacyUnpagedPdf(db, resourceId);
    const hasTranscriptUnits = existingUnits.some(
      (unit) => unit.textSource === TRANSCRIPT_TEXT_SOURCE,
    );
    let mediaTranscript = hasTranscriptUnits;
    if (!mediaTranscript) {
      try {
        mediaTranscript = hasMediaTranscript(db, resourceId);
      } catch (error) {
        this.logger?.warn(`[VfsFullIndexingService] Failed to probe media transcript: ${messageOf(error)}`);
        mediaTranscript = false;
      }
    }
    // Rust exam units never carry text or images, so `has_valid_units` is always false and
    // indexing.rs:2299 re-syncs exams every time. Exam units carry text here
    // (RUST-FIX(RF-W04-exam-unit-canonical-text)), so keep that re-sync explicitly.
    const examResource = initialResource?.resourceType === 'exam';
    if (refreshUnits || !(hasValidUnits && !contentChanged && !hasPendingTextUnit && !previewExpanded
      && !legacyUnpagedPdf && !mediaTranscript && !examResource)) {
      try {
        await this.syncResourceToUnitsAsync(resourceId);
      } catch (error) {
        if (error instanceof UnsupportedIndexResourceTypeError) return [0, 0];
        throw error;
      }
    }

    const resource = getFullResource(db, resourceId);
    if (resource === undefined) {
      throw new Error(`Resource not found: ${resourceId}`);
    }

    let resolvedFolderId = folderId;
    if (resource.resourceType === 'note' && resource.sourceId !== null) {
      const note = getNoteRecord(db, resource.sourceId);
      if (note === undefined) {
        if (shouldDisableIndexForMissingNote(resource)) {
          await this.deleteResourceIndex(resourceId);
          markDisabledWithReason(db, resourceId, 'note missing');
          return [0, 0];
        }
      } else if (note.deleted) {
        await this.deleteResourceIndex(resourceId);
        markDisabledWithReason(db, resourceId, 'note deleted');
        return [0, 0];
      }
      if (resolvedFolderId === null) {
        resolvedFolderId = getNoteFolderId(db, resource.sourceId);
      }
    }

    if (vectorAvailable) markIndexing(db, resourceId);

    let content = resolveIndexableContent(db, resource, this.logger);
    const transcriptFirstUnit = existingUnits.find(
      (unit) => unit.unitIndex === 0 && unit.textSource === TRANSCRIPT_TEXT_SOURCE,
    )?.textContent ?? null;
    if (transcriptFirstUnit !== null) content = transcriptFirstUnit;

    let nativePages: string[] | undefined;
    const needsContentRecovery = transcriptFirstUnit !== null
      ? false
      : resource.resourceType === 'textbook' || resource.resourceType === 'file'
        ? (() => {
          const fileText = getFileExtractedTextForRecovery(db, resource.id, resource.sourceId);
          const threshold = this.ocrRecovery?.pdfOcrConfig?.().pdfTextThreshold ?? PDF_TEXT_THRESHOLD;
          if (!hasValidText(fileText, threshold)) return true;
          if (recoverOcr && threshold > 0) nativePages = mixedPdfPages(fileText);
          return nativePages !== undefined || !hasValidText(content, 1);
        })()
        : !hasValidText(content, 1);

    let ocrRecovered = false;
    if (recoverOcr && needsContentRecovery
      && (resource.resourceType === 'textbook'
        || resource.resourceType === 'image'
        || resource.resourceType === 'file')) {
      if (this.ocrRecovery !== undefined) {
        const kind = resource.resourceType === 'textbook' ? 'Textbook' : resource.resourceType === 'image' ? 'Image' : 'File';
        this.logger?.info(`[VfsFullIndexingService] Resource ${resourceId} (${kind}) needs OCR recovery, attempting auto-OCR...`);
        try {
          const recovered = await this.ocrRecovery.recover(resource, (event) => {
            this.events?.emit('vfs-index-progress', event);
          }, nativePages);
          if (recovered !== null) {
            this.logger?.info(`[VfsFullIndexingService] Auto-OCR succeeded for ${resourceId} (${utf8ByteLength(recovered)} chars)`);
            content = recovered;
            ocrRecovered = true;
          } else {
            this.logger?.info(`[VfsFullIndexingService] Auto-OCR returned no content for ${resourceId}`);
          }
        } catch (ocrError) {
          if (ocrError instanceof SupersededTextIndex) {
            if (vectorAvailable && getIndexState(db, resourceId)?.state === INDEX_STATE_INDEXING) markPending(db, resourceId);
            throw ocrError;
          }
          this.logger?.warn(`[VfsFullIndexingService] Auto-OCR failed for ${resourceId}: ${messageOf(ocrError)}`);
        }
      }
    }

    if (ocrRecovered) {
      try { await this.syncResourceToUnitsAsync(resourceId); }
      catch (error) {
        if (!(error instanceof UnsupportedIndexResourceTypeError)) {
          this.logger?.warn(`[VfsFullIndexingService] Unit re-sync after OCR failed for ${resourceId}: ${messageOf(error)}`);
        }
      }
    }

    if (!vectorAvailable) {
      this.logger?.debug(`[VfsFullIndexingService] Vector index not compiled in; text ledger refreshed for ${resourceId}`);
      return [0, 0];
    }

    // Repair any corrupted `text_state = 'indexed'` units that have 0 text segments
    // (e.g. after historical unit truncation or crash), so incremental indexing rebuilds them.
    if (vfsTableOwners(db) !== undefined) {
      for (const unit of getUnitsByResource(db, resourceId)) {
        if (unit.textRequired && unit.textState === 'indexed' && this.unitTextSegmentRowIds(unit.id).length === 0) {
          this.setAdditionalUnitStateBestEffort(unit.id, 'pending', null);
        }
      }
    }

    const checkResource = freezeTextResource(db, resourceId, resource.hash);
    const unitsAfterSync = getUnitsByResource(db, resourceId);
    const otherUnitsRequireText = unitsAfterSync.some((unit) => unit.unitIndex > 0 && unit.textRequired);

    if (!hasValidText(content, 1)) {
      if (!otherUnitsRequireText) {
        await this.clearEmptyTextIndex(resourceId);
      }
      checkResource(db);
      const reason = emptyContentReason(resource.resourceType);
      setIndexState(db, resourceId, INDEX_STATE_INDEXED, resource.hash, reason);
      // RUST-FIX(RF-W04-empty-text-additional-units-folder): indexing.rs:2535 passes `None` here (its
      // other two call sites pass resolved_folder_id), so these Lance rows miss `folder_id IN (...)` filters.
      const checkEmptyResource = freezeTextResource(db, resourceId, resource.hash);
      const additionalIndexed = await this.indexAdditionalPendingTextUnits(
        resourceId, resource.resourceType, resolvedFolderId,
      );
      const hasAnyTextSegments = additionalIndexed > 0
        || (vfsTableOwners(db) !== undefined && this.activeTextSegmentRowIds(resourceId).length > 0);
      if (hasAnyTextSegments) {
        this.finishTextPublication(resourceId, resource.hash, checkEmptyResource);
        if (refreshCounts) {
          try { refreshCountsFromSegments(db); }
          catch (error) {
            this.logger?.warn(`[VfsFullIndexingService] Failed to refresh embedding_dim counts after indexing ${resourceId}: ${messageOf(error)}`);
          }
        }
      }
      return [0, 0];
    }

    let primaryContent = content!;
    const hasPerPageUnits = (() => {
      const textUnits = unitsAfterSync.filter(
        (unit) => unit.textContent !== null && rustTrim(unit.textContent) !== '',
      ).length;
      return (unitsAfterSync.length > 1 || transcriptFirstUnit !== null) && textUnits > 0;
    })();
    const unitZero = unitsAfterSync.find((unit) => unit.unitIndex === 0);
    if (hasPerPageUnits) {
      // Incremental multi-unit fast path: if unit 0 is already indexed with valid text
      // segments and resource content hash did not change, reuse unit 0 without re-embedding
      // and only index pending additional units (e.g. newly OCR'd PDF pages 32..57).
      if (unitZero !== undefined
        && unitZero.textState === 'indexed'
        && (this.unitSync !== undefined || !contentChanged)
        && (vfsTableOwners(db) === undefined || this.unitTextSegmentRowIds(unitZero.id).length > 0)) {
        try {
          const additionalIndexed = await this.indexAdditionalPendingTextUnits(
            resourceId, resource.resourceType, resolvedFolderId,
          );
          this.finishTextPublication(resourceId, resource.hash, checkResource);
          if (refreshCounts && additionalIndexed > 0) {
            try { refreshCountsFromSegments(db); }
            catch (error) {
              this.logger?.warn(`[VfsFullIndexingService] Failed to refresh embedding_dim counts after indexing ${resourceId}: ${messageOf(error)}`);
            }
          }
          return [
            additionalIndexed > 0 ? additionalIndexed : unitZero.textChunkCount,
            unitZero.textEmbeddingDim ?? 0,
          ];
        } catch (error) {
          if (error instanceof SupersededTextIndex) throw error;
          if (isRetryableIndexingInvalidState(error)) markPending(db, resourceId);
          else markFailed(db, resourceId, messageOf(error));
          throw error;
        }
      }
      primaryContent = unitZero?.textContent ?? '';
    }

    const pages = hasPerPageUnits
      ? null
      : resolveIndexablePages(db, resource);
    let chunks = pages !== null
      ? chunkTextWithPages(pages, this.chunkingConfig)
      : chunkText(primaryContent, this.chunkingConfig);
    let transcriptMetadata: string | null = null;
    if (transcriptFirstUnit !== null) {
      const media = this.requireMediaIndex();
      const range = media.rangeForUnit(media.unitTimeRanges(db, resourceId), 0);
      transcriptMetadata = range === null ? null : media.segmentMetadataJson(range);
      chunks = chunks.map((chunk) => ({ ...chunk, page_index: 0 }));
    }
    const chunksForDb = chunks.map((chunk) => ({ ...chunk }));
    if (chunks.length === 0) {
      if (hasPerPageUnits && otherUnitsRequireText) {
        // Page 0 (e.g. cover page) is blank/short while other pages have text:
        // never wipe the whole resource's text segments — only clear unit 0 if needed.
        if (unitZero !== undefined) {
          inTransaction(db, (tx) => {
            replaceSegmentsByUnitAndModality(tx, resourceId, unitZero.id, MODALITY_TEXT, []);
          });
          await this.lanceStore.deleteByUnitExceptIds?.(MODALITY_TEXT, resourceId, unitZero.id, []);
        }
      } else {
        await this.clearEmptyTextIndex(resourceId);
      }
      checkResource(db);
      setIndexState(
        db, resourceId, INDEX_STATE_INDEXED, resource.hash,
        '文本内容过短，无法生成有效的索引块',
      );
      const checkEmptyResource = freezeTextResource(db, resourceId, resource.hash);
      const additionalIndexed = await this.indexAdditionalPendingTextUnits(
        resourceId, resource.resourceType, resolvedFolderId,
      );
      const hasAnyTextSegments = additionalIndexed > 0
        || (vfsTableOwners(db) !== undefined && this.activeTextSegmentRowIds(resourceId).length > 0);
      if (hasAnyTextSegments) {
        this.finishTextPublication(resourceId, resource.hash, checkEmptyResource);
        if (refreshCounts) {
          try { refreshCountsFromSegments(db); }
          catch (error) {
            this.logger?.warn(`[VfsFullIndexingService] Failed to refresh embedding_dim counts after indexing ${resourceId}: ${messageOf(error)}`);
          }
        }
      }
      return [0, 0];
    }

    const primaryUnitId = ensurePrimaryUnit(db, resourceId);
    const checkPrimary = freezeTextPublication(db, resourceId, primaryUnitId, resource.hash);
    let result;
    try {
      result = await this.pipeline.indexChunks(
        resourceId, primaryUnitId, resource.resourceType, resolvedFolderId,
        chunks, MODALITY_TEXT, progress, this.shutdown.signal,
      );
    } catch (error) {
      // A failed older request must not overwrite a newer job's state.
      checkPrimary(db);
      // Rust's Err arm belongs only to index_chunks, not to the later Ok arm
      // (including additional units whose errors have their own recovery).
      if (!this.shutdown.signal.aborted) this.logger?.error(`[VfsFullIndexingService] Failed to index resource ${resourceId}: ${messageOf(error)}`);
      const retryable = this.shutdown.signal.aborted || isRetryableIndexingInvalidState(error);
      try {
        if (retryable) markTextUnitsState(db, resourceId, 'pending', null, { requiredOnly: true });
        else markTextUnitsFailedWithoutDim(db, resourceId, messageOf(error), true);
      } catch (dbError) {
        this.logger?.warn(`[VfsIndexing] Failed to update text_state to 'failed' for resource ${resourceId}: ${messageOf(dbError)}`);
      }
      if (retryable) markPending(db, resourceId);
      else markFailed(db, resourceId, messageOf(error));
      throw error;
    }
    // Rust `Ok(result)` arm (indexing.rs: primary metadata → additional units).
    {
      const count = result.count;
      const dim = result.dim;
      if (result.index_profile_id === null) {
        throw new Error('text indexing result missing index_profile_id');
      }
      if (result.generation === null) {
        throw new Error('text indexing result missing generation');
      }
      const embeddingIds = result.embedding_ids;
      try {
        this.syncSegmentMetadata(
          resourceId, primaryUnitId, chunksForDb, embeddingIds, dim,
          result.index_profile_id, result.generation,
          transcriptMetadata, 'primary', checkPrimary,
        );
      } catch (error) {
        if (error instanceof SupersededTextIndex) {
          await this.discardSuperseded(resourceId, embeddingIds);
          throw error;
        }
        const syncError = messageOf(error);
        const retryable = isRetryableIndexingInvalidState(error);
        try {
          if (retryable) {
            markTextUnitsState(db, resourceId, 'pending', null, { requiredOnly: true });
          } else {
            markTextUnitsFailedWithoutDim(db, resourceId, syncError, true);
          }
        } catch (markerError) {
          this.logger?.warn(`[VfsIndexing] Failed to update text_state to 'failed' for resource ${resourceId}: ${messageOf(markerError)}`);
        }
        this.logger?.error(`[VfsFullIndexingService] Metadata sync failed after Lance write for ${resourceId}: ${syncError}. Rolling back Lance vectors...`);
        try {
          await this.lanceStore.discardUncommittedRows?.(
            MODALITY_TEXT, resourceId, embeddingIds,
          );
        } catch (discardError) {
          this.logger?.error(`[VfsFullIndexingService] Lance rollback failed for ${resourceId}: ${messageOf(discardError)}`);
          if (!retryable) {
            const combined = `${syncError}; rollback failed: ${messageOf(discardError)}`;
            markFailed(db, resourceId, combined);
            throw other(combined);
          }
        }
        if (retryable) markPending(db, resourceId);
        else markFailed(db, resourceId, syncError);
        throw error;
      }

      const batchStore = this.lanceStore as BatchCapableLanceStore;
      const hasPendingAdditionalText = requirePendingUnits(db, resourceId).some(
        (unit) => unit.textContent !== null && rustTrim(unit.textContent) !== '',
      );
      const deferCleanupToAdditionalBatch = hasPendingAdditionalText
        && typeof batchStore.deleteByResourceExceptIds === 'function';

      if (!deferCleanupToAdditionalBatch) {
        try {
          await this.lanceStore.deleteByUnitExceptIds?.(
            MODALITY_TEXT, resourceId, primaryUnitId, embeddingIds,
          );
        } catch (cleanupError) {
          this.logger?.warn(`[VfsFullIndexingService] Deferred unit cleanup failed: ${messageOf(cleanupError)}`);
        }
      }

      try {
        checkResource(db);
        await this.indexAdditionalPendingTextUnits(resourceId, resource.resourceType, resolvedFolderId);
      } catch (error) {
        if (error instanceof SupersededTextIndex) throw error;
        if (isRetryableIndexingInvalidState(error)) {
          markPending(db, resourceId);
        } else {
          markFailed(db, resourceId, messageOf(error));
        }
        throw error;
      }
      this.finishTextPublication(resourceId, resource.hash, checkResource);
      this.logger?.info(`[VfsFullIndexingService] Successfully indexed resource ${resourceId} (${count} chunks, dim=${dim})`);
      if (refreshCounts) {
        try { refreshCountsFromSegments(db); }
        catch (error) {
          this.logger?.warn(`[VfsFullIndexingService] Failed to refresh embedding_dim counts after indexing ${resourceId}: ${messageOf(error)}`);
        }
      }
      return [count, dim];
    }
  }

  /**
   * `VfsFullIndexingService::index_question`: index one question's content,
   * options, answer, explanation, tags and note as a text unit.
   */
  async indexQuestion(questionId: string, examId: string): Promise<[number, number]> {
    return questions.indexQuestion(this.questionIndexing(), questionId, examId);
  }

  /** `VfsFullIndexingService::index_exam_questions` (page 1, page size 1000). */
  async indexExamQuestions(examId: string): Promise<[number, number]> {
    return questions.indexExamQuestions(
      this.questionIndexing(), examId, (questionId) => this.indexQuestion(questionId, examId),
    );
  }

  private questionIndexing(): questions.QuestionIndexingContext {
    return {
      db: this.db, pipeline: this.pipeline, lanceStore: this.lanceStore,
      chunkingConfig: this.chunkingConfig, questionRepo: this.questionRepo, logger: this.logger,
    };
  }

  /** `VfsFullIndexingService::reindex_resource`. */
  async reindexResource(
    resourceId: string,
    folderId: string | null = null,
    progress: EmbeddingProgressCallback | null = null,
  ): Promise<[number, number]> {
    await this.deleteResourceIndex(resourceId);
    return this.indexResource(resourceId, folderId, progress);
  }

  private finishTextPublication(resourceId: string, hash: string, checkResource: TextPublicationCheck): void {
    inTransaction(this.db, tx => {
      checkResource(tx);
      markIndexed(tx, resourceId, hash);
    });
  }

  private async discardSuperseded(resourceId: string, ids: readonly string[]): Promise<void> {
    try {
      await this.lanceStore.discardUncommittedRows?.(MODALITY_TEXT, resourceId, ids);
    } catch (error) {
      // Never mark the new revision failed or delete another job's rows.
      this.logger?.warn(`[VfsFullIndexingService] Deferred superseded row cleanup: ${messageOf(error)}`);
    }
  }

  private syncSegmentMetadata(
    resourceId: string,
    unitId: string,
    chunks: readonly TextChunk[],
    embeddingIds: readonly string[],
    dimension: number,
    profileId: string,
    generation: number | bigint,
    metadataJson: string | null,
    role: 'primary' | 'additional',
    checkPublication: TextPublicationCheck,
  ): void {
    if (role === 'primary' && dimension > 0 && (dimension < 64 || dimension > 8192)) {
      this.logger?.warn(`[VfsFullIndexingService] Embedding dimension ${dimension} is outside valid range [64, 8192] for resource ${resourceId}`);
    }
    if (embeddingIds.length !== chunks.length) {
      throw new Error(
        `lance_row_id count mismatch for resource ${resourceId}: embedding_ids=${embeddingIds.length}, chunks=${chunks.length}`,
      );
    }
    inTransaction(this.db, (tx) => {
      // The staged Lance rows only become visible when this immediate
      // transaction switches the SQLite generation and segment bindings.
      checkPublication(tx);
      setUnitIndexProfile(tx, unitId, MODALITY_TEXT, profileId, generation);
      try {
        setUnitTextState(tx, unitId, 'indexing', null, dimension);
      } catch (error) {
        // indexing.rs:2754-2764 warns for primary; :3132-3140 propagates for additional.
        if (role !== 'primary') throw error;
        this.logger?.warn(`[VfsIndexing] Failed to update text_state to 'indexing' for unit ${unitId}: ${messageOf(error)}`);
      }
      const inputs: CreateSegmentInput[] = chunks.map((chunk, index) => {
        const lanceRowId = embeddingIds[index];
        if (lanceRowId === undefined) {
          throw new Error(`missing embedding_id at index ${index} for resource ${resourceId}`);
        }
        return {
          unitId,
          segmentIndex: chunk.index,
          modality: MODALITY_TEXT,
          embeddingDim: dimension,
          lanceRowId,
          contentText: chunk.text,
          startPos: chunk.start_pos,
          endPos: chunk.end_pos,
          metadataJson: metadataJson ?? (chunk.page_index === null ? null : JSON.stringify({ page_index: chunk.page_index })),
        };
      });
      replaceSegmentsByUnitAndModality(tx, resourceId, unitId, MODALITY_TEXT, inputs);
      markUnitTextIndexed(tx, unitId, chunks.length, dimension);
      registerAndIncrementEmbeddingDim(tx, dimension, MODALITY_TEXT, chunks.length);
    });
  }

  /** Rust additional-unit status writes use `let _ = conn.execute(...)`. */
  private setAdditionalUnitStateBestEffort(unitId: string, state: 'pending' | 'failed', error: string | null): void {
    try { setUnitTextState(this.db, unitId, state, error); }
    catch {
      // indexing.rs:3072/3078/3115/3212/3218: no status-write diagnostic and
      // no replacement of the original indexing/metadata error.
      return;
    }
  }

  private activeTextSegmentRowIds(resourceId: string): string[] {
    const owners = vfsTableOwners(this.db);
    if (owners === undefined) return [];
    const ids: string[] = [];
    for (const unit of getUnitsByResource(this.db, resourceId)) {
      ids.push(...owners.embeddingSegments.listLanceRowIdsByUnitAndModality(this.db, unit.id, MODALITY_TEXT));
    }
    return ids;
  }

  private unitTextSegmentRowIds(unitId: string): string[] {
    const owners = vfsTableOwners(this.db);
    if (owners === undefined) return [];
    return owners.embeddingSegments.listLanceRowIdsByUnitAndModality(this.db, unitId, MODALITY_TEXT);
  }

  private async cleanupStaleResourceRowsOnce(
    resourceId: string,
    staleIds: readonly string[],
    newKeepIds: ReadonlySet<string>,
  ): Promise<void> {
    const batchStore = this.lanceStore as BatchCapableLanceStore;
    if (typeof batchStore.deleteByResourceExceptIds === 'function') {
      try {
        const keepIds = this.activeTextSegmentRowIds(resourceId);
        await batchStore.deleteByResourceExceptIds(MODALITY_TEXT, resourceId, keepIds);
      } catch (cleanupError) {
        this.logger?.warn(`[VfsFullIndexingService] Deferred resource cleanup for ${resourceId} failed: ${messageOf(cleanupError)}`);
      }
      return;
    }
    const toDelete = staleIds.filter((id) => !newKeepIds.has(id));
    if (toDelete.length === 0) return;
    try {
      await this.lanceStore.deleteByEmbeddingIds(MODALITY_TEXT, toDelete);
    } catch (cleanupError) {
      this.logger?.warn(`[VfsFullIndexingService] Deferred batch stale-row cleanup for ${resourceId} failed: ${messageOf(cleanupError)}`);
    }
  }

  private async indexAdditionalPendingTextUnits(
    resourceId: string,
    resourceType: string,
    folderId: string | null,
  ): Promise<number> {
    const units = requirePendingUnits(this.db, resourceId);
    let transcriptRanges: import('../api.ts').MediaTimeRange[] | undefined;

    interface PreparedAdditionalUnit {
      readonly unit: (typeof units)[number];
      readonly chunks: TextChunk[];
      readonly transcriptMetadata: string | null;
      readonly staleRowIds: string[];
      readonly checkPublication: TextPublicationCheck;
    }

    const prepared: PreparedAdditionalUnit[] = [];
    for (const unit of units) {
      const text = unit.textContent;
      if (text === null || rustTrim(text) === '') continue;
      const isTranscript = unit.textSource === TRANSCRIPT_TEXT_SOURCE;
      const chunks = chunkText(text, this.chunkingConfig).map((chunk) => (
        isTranscript ? { ...chunk, page_index: unit.unitIndex } : chunk
      ));
      if (chunks.length === 0) continue;
      let transcriptMetadata: string | null = null;
      if (isTranscript) {
        const media = this.requireMediaIndex();
        transcriptRanges ??= media.unitTimeRanges(this.db, resourceId);
        const range = media.rangeForUnit(transcriptRanges, unit.unitIndex);
        transcriptMetadata = range === null ? null : media.segmentMetadataJson(range);
      }
      const source = unit.textSource === null ? 'None' : `Some(${JSON.stringify(unit.textSource)})`;
      this.logger?.info(`[VfsFullIndexingService] Indexing additional text unit ${unit.id} (source=${source}) for resource ${resourceId}`);
      prepared.push({
        unit,
        chunks,
        transcriptMetadata,
        staleRowIds: this.unitTextSegmentRowIds(unit.id),
        checkPublication: freezeTextPublication(this.db, resourceId, unit.id),
      });
    }

    if (prepared.length === 0) return 0;

    const embeddings = this.pipeline.embeddingService();
    const batchStore = this.lanceStore as BatchCapableLanceStore;

    // Pre-check PR-19-2 model fingerprint compatibility BEFORE calling the paid embedding API.
    if (typeof batchStore.checkModelProfileCompatibility === 'function') {
      try {
        const [modelConfigId, modelName, fingerprint] = await embeddings.getEmbeddingModelInfo();
        batchStore.checkModelProfileCompatibility(MODALITY_TEXT, modelConfigId, modelName, fingerprint);
      } catch (error) {
        for (const item of prepared) {
          this.setAdditionalUnitStateBestEffort(
            item.unit.id,
            isRetryableIndexingInvalidState(error) ? 'pending' : 'failed',
            isRetryableIndexingInvalidState(error) ? null : messageOf(error),
          );
        }
        if (isRetryableIndexingInvalidState(error) || isModelFingerprintMismatchError(error)) {
          throw error;
        }
        this.logger?.warn(`[VfsFullIndexingService] Model compatibility pre-check failed for resource ${resourceId}: ${messageOf(error)}`);
        return 0;
      }
    }

    const allChunks = prepared.flatMap((item) => item.chunks);
    let embeddingResult;
    try {
      embeddingResult = await embeddings.generateEmbeddingsForChunks(allChunks, null);
      if (embeddingResult.chunks.length === 0) return 0;
      await embeddings.ensureModelAssignmentUnchanged(
        embeddingResult.model_config_id,
        embeddingResult.model_name,
        embeddingResult.model_fingerprint,
      );
    } catch (error) {
      const retryable = isRetryableIndexingInvalidState(error);
      for (const item of prepared) {
        this.setAdditionalUnitStateBestEffort(
          item.unit.id,
          retryable ? 'pending' : 'failed',
          retryable ? null : messageOf(error),
        );
      }
      if (retryable || isModelFingerprintMismatchError(error)) {
        throw error;
      }
      this.logger?.warn(`[VfsFullIndexingService] Failed to generate embeddings for additional units of resource ${resourceId}: ${messageOf(error)}`);
      return 0;
    }

    let profile: { id: string };
    try {
      profile = this.lanceStore.ensureModelProfileWithFingerprint(
        MODALITY_TEXT,
        embeddingResult.embedding_dim,
        embeddingResult.model_config_id,
        embeddingResult.model_name,
        embeddingResult.model_fingerprint,
      );
    } catch (error) {
      const retryable = isRetryableIndexingInvalidState(error);
      for (const item of prepared) {
        this.setAdditionalUnitStateBestEffort(
          item.unit.id,
          retryable ? 'pending' : 'failed',
          retryable ? null : messageOf(error),
        );
      }
      if (retryable || isModelFingerprintMismatchError(error)) {
        throw error;
      }
      this.logger?.warn(`[VfsFullIndexingService] Failed to resolve index profile for additional units of resource ${resourceId}: ${messageOf(error)}`);
      return 0;
    }

    interface BuiltUnitBatch {
      readonly prepared: PreparedAdditionalUnit;
      readonly generation: number | bigint;
      readonly rows: VfsLanceRow[];
      readonly embeddingIds: string[];
    }

    const builtUnits: BuiltUnitBatch[] = [];
    const allRows: VfsLanceRow[] = [];
    let offset = 0;
    for (const item of prepared) {
      const unitEmbedded = embeddingResult.chunks.slice(offset, offset + item.chunks.length);
      offset += item.chunks.length;
      if (unitEmbedded.length !== item.chunks.length) {
        this.setAdditionalUnitStateBestEffort(
          item.unit.id,
          'failed',
          `additional unit embedding_id mismatch: unit=${item.unit.id}, embeddings=${unitEmbedded.length}, chunks=${item.chunks.length}`,
        );
        continue;
      }
      const generation = this.lanceStore.nextUnitGeneration(item.unit.id, MODALITY_TEXT);
      const rows = chunksToLanceRows(
        unitEmbedded,
        resourceId,
        item.unit.id,
        resourceType,
        folderId,
        profile.id,
        generation,
      );
      builtUnits.push({
        prepared: item,
        generation,
        rows,
        embeddingIds: rows.map((row) => row.embedding_id),
      });
      allRows.push(...rows);
    }

    if (builtUnits.length === 0) return 0;

    try {
      await embeddings.ensureModelAssignmentUnchanged(
        embeddingResult.model_config_id,
        embeddingResult.model_name,
        embeddingResult.model_fingerprint,
      );
    } catch (error) {
      const retryable = isRetryableIndexingInvalidState(error);
      for (const built of builtUnits) {
        this.setAdditionalUnitStateBestEffort(
          built.prepared.unit.id,
          retryable ? 'pending' : 'failed',
          retryable ? null : messageOf(error),
        );
      }
      if (retryable || isModelFingerprintMismatchError(error)) {
        throw error;
      }
      return 0;
    }

    const commitUnitsMetadata = async (unitsToCommit: readonly BuiltUnitBatch[]): Promise<BuiltUnitBatch[]> => {
      const committed: BuiltUnitBatch[] = [];
      for (const [index, built] of unitsToCommit.entries()) {
        try {
          this.syncSegmentMetadata(
            resourceId,
            built.prepared.unit.id,
            built.prepared.chunks,
            built.embeddingIds,
            embeddingResult.embedding_dim,
            profile.id,
            built.generation,
            built.prepared.transcriptMetadata,
            'additional', built.prepared.checkPublication,
          );
          committed.push(built);
          this.logger?.info(
            `[VfsFullIndexingService] Additional unit ${built.prepared.unit.id} indexed: ${built.rows.length} chunks, dim=${embeddingResult.embedding_dim}`,
          );
        } catch (error) {
          if (error instanceof SupersededTextIndex) {
            await this.discardSuperseded(resourceId, unitsToCommit.slice(index).flatMap(item => item.embeddingIds));
            throw error;
          }
          try {
            await this.lanceStore.discardUncommittedRows?.(
              MODALITY_TEXT, resourceId, built.embeddingIds,
            );
          } catch (discardError) {
            this.logger?.warn(`[VfsFullIndexingService] Failed to rollback additional unit vectors ${built.prepared.unit.id}: ${messageOf(discardError)}`);
          }
          if (isRetryableIndexingInvalidState(error)) {
            this.setAdditionalUnitStateBestEffort(built.prepared.unit.id, 'pending', null);
            throw error;
          }
          this.setAdditionalUnitStateBestEffort(built.prepared.unit.id, 'failed', messageOf(error));
          if (isModelFingerprintMismatchError(error)) {
            throw error;
          }
        }
      }
      return committed;
    };

    // Single resource-level Lance write commit for all additional units.
    let batchSucceeded = false;
    let batchWriteError: unknown = null;
    try {
      await this.lanceStore.writeChunks(MODALITY_TEXT, allRows);
      batchSucceeded = true;
    } catch (error) {
      batchWriteError = error;
    }

    if (batchSucceeded) {
      const committed = await commitUnitsMetadata(builtUnits);
      const staleIds = committed.flatMap((built) => built.prepared.staleRowIds);
      const keepSet = new Set(committed.flatMap((built) => built.embeddingIds));
      await this.cleanupStaleResourceRowsOnce(resourceId, staleIds, keepSet);
      return committed.length;
    }

    if (isModelFingerprintMismatchError(batchWriteError)) {
      for (const built of builtUnits) {
        this.setAdditionalUnitStateBestEffort(built.prepared.unit.id, 'failed', messageOf(batchWriteError));
      }
      throw batchWriteError;
    }

    if (builtUnits.length === 1) {
      const only = builtUnits[0]!;
      if (isRetryableIndexingInvalidState(batchWriteError)) {
        this.setAdditionalUnitStateBestEffort(only.prepared.unit.id, 'pending', null);
        throw batchWriteError;
      }
      this.setAdditionalUnitStateBestEffort(only.prepared.unit.id, 'failed', messageOf(batchWriteError));
      this.logger?.warn(`[VfsFullIndexingService] Failed to index additional unit ${only.prepared.unit.id} for resource ${resourceId}: ${messageOf(batchWriteError)}`);
      return 0;
    }

    // Multi-unit fallback: isolate any single faulty unit using already-computed rows (zero extra API calls).
    const fallbackCommitted: BuiltUnitBatch[] = [];
    for (const built of builtUnits) {
      try {
        await this.lanceStore.writeChunks(MODALITY_TEXT, built.rows);
      } catch (unitError) {
        if (isRetryableIndexingInvalidState(unitError)) {
          this.setAdditionalUnitStateBestEffort(built.prepared.unit.id, 'pending', null);
          throw unitError;
        }
        this.setAdditionalUnitStateBestEffort(built.prepared.unit.id, 'failed', messageOf(unitError));
        if (isModelFingerprintMismatchError(unitError)) {
          throw unitError;
        }
        this.logger?.warn(`[VfsFullIndexingService] Failed to index additional unit ${built.prepared.unit.id} for resource ${resourceId}: ${messageOf(unitError)}`);
        continue;
      }
      const committed = await commitUnitsMetadata([built]);
      fallbackCommitted.push(...committed);
    }
    if (fallbackCommitted.length > 0) {
      const staleIds = fallbackCommitted.flatMap((built) => built.prepared.staleRowIds);
      const keepSet = new Set(fallbackCommitted.flatMap((built) => built.embeddingIds));
      await this.cleanupStaleResourceRowsOnce(resourceId, staleIds, keepSet);
    }
    return fallbackCommitted.length;
  }

  private async clearEmptyTextIndex(resourceId: string): Promise<void> {
    inTransaction(this.db, (tx) => {
      clearTextIndexRowsForResource(tx, resourceId, MODALITY_TEXT);
      refreshCountsFromSegments(tx);
    });
    try {
      await this.lanceStore.deleteByResource(MODALITY_TEXT, resourceId);
    } catch (deleteError) {
      this.logger?.warn(
        `[VfsFullIndexingService] Direct empty-text Lance cleanup failed for ${resourceId}: ${messageOf(deleteError)}; queued for retry`,
      );
    }
  }

  private requireMediaIndex(): ReturnType<NonNullable<VfsFullIndexingDeps['mediaIndex']>> {
    if (this.mediaIndex === undefined) throw new Error('L13 vfs mediaIndex service is not available');
    return this.mediaIndex();
  }

  async deleteResourceIndex(resourceId: string): Promise<void> {
    try {
      await this.lanceStore.deleteByResource(MODALITY_MULTIMODAL, resourceId);
    } catch (error) {
      throw new Error(`Failed to delete multimodal vectors for ${resourceId}: ${messageOf(error)}`);
    }
    await this.pipeline.deleteResourceIndex(resourceId);
    // A search issued after rebuild start can still read the old SQL segments
    // while the vector store is busy. Notify again at the actual removal.
    if (purgeIndexArtifactsByResource(this.db, resourceId) > 0) {
      try {
        this.events?.emit('vfs-index-progress', { type: 'index_cleared', resourceId });
      } catch (error) {
        this.logger?.warn(`[VfsFullIndexingService] Failed to notify index removal: ${messageOf(error)}`);
      }
    }
    try {
      refreshCountsFromSegments(this.db);
    } catch (refreshError) {
      this.logger?.warn(`[VfsFullIndexingService] Failed to refresh embedding counts: ${messageOf(refreshError)}`);
    }
    markPending(this.db, resourceId);
    this.attemptedWithoutEmbedding.delete(resourceId);
  }

  prepareUnitsWithoutEmbedding(limit: number): number {
    if (limit <= 0) return 0;
    this.recoverLegacyBatch();
    const candidates = listPrepareCandidateStamps(this.db, limit);
    const pending: Array<{ id: string; stamp: string }> = [];
    for (const candidate of candidates) {
      if (this.attemptedWithoutEmbedding.get(candidate.id) === candidate.stamp) continue;
      pending.push(candidate);
      if (pending.length >= limit) break;
    }
    if (pending.length === 0) return 0;

    // Batch unit preparation into a single SQLite transaction with a synchronous time budget
    // so large libraries never incur 2N autocommit fsyncs or stall the Host event loop.
    const PREPARE_BATCH_TIME_BUDGET_MS = 50;
    const startedAt = performance.now();
    let prepared = 0;
    inTransaction(this.db, () => {
      for (const { id: resourceId, stamp } of pending) {
        if (prepared > 0 && performance.now() - startedAt >= PREPARE_BATCH_TIME_BUDGET_MS) break;
        this.attemptedWithoutEmbedding.set(resourceId, stamp);
        try {
          this.syncResourceToUnits(resourceId);
          prepared += 1;
        } catch (error) {
          this.logger?.warn(`[VfsFullIndexingService] Failed to prepare units for ${resourceId}: ${messageOf(error)}`);
        }
        if (prepared >= limit) break;
      }
    });
    return prepared;
  }

  private legacyScanComplete = false;
  private recoverLegacyBatch(): void {
    // Hosts without a startup finalizer also recover; a large library drains
    // incrementally. Stop scanning after the last page instead of polling forever.
    if (!this.legacyScanComplete) this.legacyScanComplete = recoverLegacyMemoryIndexes(this.db) < 64;
  }

  /** The host is releasing the embedding and VFS providers. */
  markExiting(): void { this.shutdown.abort(); }

  async processPendingBatch(batchSize: number): Promise<[number, number]> {
    this.recoverLegacyBatch();
    if (!this.vectorIndexAvailable()) return [0, 0];
    try {
      await this.drainLanceOrphanQueue(200);
    } catch (drainError) {
      this.logger?.warn(`[VfsFullIndexingService] drain_lance_orphan_queue failed: ${messageOf(drainError)}`);
    }
    const config = getIndexingConfig(this.db);
    if (this.shutdown.signal.aborted) return [0, 0];
    const pending = claimPendingResources(this.db, batchSize, config.maxRetries);
    if (pending.length === 0) return [0, 0];
    const concurrency = Math.max(1, config.maxConcurrent);
    this.logger?.info(`[VfsFullIndexingService] Processing ${pending.length} claimed pending resources (max_concurrent=${concurrency})`);
    let success = 0;
    let failed = 0;
    let index = 0;
    const workers = Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
      while (index < pending.length) {
        const current = pending[index];
        index += 1;
        if (current === undefined) break;
        if (this.shutdown.signal.aborted) {
          // Only release unstarted claims. A newer edit may have disabled the resource.
          if (getIndexState(this.db, current)?.state === INDEX_STATE_INDEXING) markPending(this.db, current);
          continue;
        }
        try {
          const [count] = await this.indexResourceWithOptions(current, null, null, false, true);
          success += 1;
          this.logger?.info(`[VfsFullIndexingService] Indexed ${current} (${count} chunks)`);
        } catch (indexError) {
          if (this.shutdown.signal.aborted) continue;
          this.logger?.warn(`[VfsFullIndexingService] Failed to index ${current}: ${messageOf(indexError)}`);
          failed += 1;
        }
      }
    });
    await Promise.all(workers);
    if (success > 0) {
      try {
        refreshCountsFromSegments(this.db);
      } catch (refreshError) {
        this.logger?.warn(`[VfsFullIndexingService] Failed to refresh embedding_dim counts after batch: ${messageOf(refreshError)}`);
      }
    }
    this.logger?.info(`[VfsFullIndexingService] Batch complete: ${success} success, ${failed} failed`);
    return [success, failed];
  }

  async drainLanceOrphanQueue(limit: number): Promise<number> {
    try {
      await this.lanceStore.sweepRetiredProfileTables?.();
    } catch (sweepError) {
      this.logger?.warn(`[VfsFullIndexingService] Retired profile sweep failed: ${messageOf(sweepError)}`);
    }
    const entries = listOrphanQueueEntries(this.db, Date.now(), limit);
    if (entries.length === 0) return 0;
    const ids = entries.map((entry) => entry.lance_row_id);
    let textOk = true;
    let mmOk = true;
    try {
      await this.lanceStore.deleteByEmbeddingIds(MODALITY_TEXT, ids);
    } catch (deleteError) {
      this.logger?.warn(`[VfsFullIndexingService] Orphan text deletion failed: ${messageOf(deleteError)}`);
      textOk = false;
    }
    try {
      await this.lanceStore.deleteByEmbeddingIds(MODALITY_MULTIMODAL, ids);
    } catch (deleteError) {
      this.logger?.warn(`[VfsFullIndexingService] Orphan multimodal deletion failed: ${messageOf(deleteError)}`);
      mmOk = false;
    }
    if (textOk && mmOk) {
      for (const id of ids) deleteLanceOrphan(this.db, id);
      return ids.length;
    }
    for (const entry of entries) {
      const retryCount = entry.retry_count;
      const delaySecs = Math.min(5 * (1 << Math.min(Math.max(retryCount, 0), 10)), 3600);
      updateOrphanRetry(
        this.db, entry.lance_row_id, Date.now() + delaySecs * 1000, 'lance delete failed',
      );
    }
    return 0;
  }

  getIndexingConfig(): IndexingConfig {
    return getIndexingConfig(this.db);
  }

  getChunkingConfig(): ChunkingConfig {
    return this.chunkingConfig;
  }

  getSearchConfig(): SearchConfig {
    return getSearchConfig(this.db);
  }

  getPendingResources(): string[] {
    const config = getIndexingConfig(this.db);
    return getPendingResources(this.db, config.batchSize, config.maxRetries);
  }

  markResourcePending(resourceId: string): void {
    markPending(this.db, resourceId);
  }

  markResourceFailed(resourceId: string, error: string): void {
    markFailed(this.db, resourceId, error);
  }

  recoverStuckIndexing(): number {
    return VfsFullIndexingService.recoverStuckIndexing(this.db);
  }

  checkNeedsReindex(resourceId: string): boolean {
    return checkNeedsReindex(this.db, resourceId);
  }

  chunkingConfigValue(): ChunkingConfig {
    return this.chunkingConfig;
  }
}

// ---------------------------------------------------------------- search service
