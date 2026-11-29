/** `VfsFullIndexingService::index_question` / `index_exam_questions` (`indexing.rs`). */
import { nanoid } from 'nanoid';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import type { ChunkingConfig, TextChunk, VfsLanceRow } from '../api.ts';
import { chunkText } from './indexing.ts';
import type { LaneLogger } from './logger.ts';
import { refreshCountsFromSegments } from '../repository/index-state.ts';
import { getUnitIdAt, insertIndexingUnitRow, markUnitIndexedRow } from '../repository/index-content.ts';
import {
  MODALITY_TEXT, getFullResource, registerAndIncrementEmbeddingDim,
  replaceSegmentsByUnitAndModality, setUnitIndexProfile, type CreateSegmentInput,
} from '../repository/index-units.ts';
import { vfsTableOwners } from '../repository/owners.ts';
import { chunksToLanceRows, type VfsEmbeddingPipeline } from './embedding.ts';
import { isModelFingerprintMismatchError } from './lance-store.ts';
import type { QuestionRepository } from '../../vfs-repos/api.ts';
import { inTransaction, messageOf } from './indexing-content.ts';
import type { IndexingLanceStore } from './full-indexing-types.ts';

type PrecheckableLanceStore = IndexingLanceStore & {
  checkModelProfileCompatibility?(
    modality: string,
    modelConfigId: string,
    modelName: string | null | undefined,
    expectedFingerprint: string,
    dim?: number | null,
  ): void;
};

interface QuestionContentShape {
  readonly id: string;
  readonly content: string;
  readonly options: ReadonlyArray<{ readonly key: string; readonly content: string }> | null;
  readonly answer: string | null;
  readonly explanation: string | null;
  readonly tags: readonly string[];
  readonly user_note: string | null;
}

function formatQuestionChunks(question: QuestionContentShape, chunkingConfig: ChunkingConfig): TextChunk[] {
  const texts: string[] = [];
  if (rustTrim(question.content) !== '') texts.push(`题目: ${rustTrim(question.content)}`);
  if (question.options !== null) {
    for (const option of question.options) texts.push(`选项${option.key}: ${option.content}`);
  }
  if (question.answer !== null && rustTrim(question.answer) !== '') {
    texts.push(`答案: ${rustTrim(question.answer)}`);
  }
  if (question.explanation !== null && rustTrim(question.explanation) !== '') {
    texts.push(`解析: ${rustTrim(question.explanation)}`);
  }
  if (question.tags.length > 0) texts.push(`标签: ${question.tags.join(', ')}`);
  if (question.user_note !== null && rustTrim(question.user_note) !== '') {
    texts.push(`笔记: ${rustTrim(question.user_note)}`);
  }
  if (texts.length === 0) return [];
  return chunkText(texts.join('\n\n'), chunkingConfig);
}

function ensureQuestionUnitId(ctx: QuestionIndexingContext, questionId: string): string {
  let unitId: string | null = null;
  try {
    unitId = getUnitIdAt(ctx.db, questionId, 0);
  } catch (lookupError) {
    ctx.logger?.warn(`[VfsFullIndexingService] Failed to look up question unit: ${messageOf(lookupError)}`);
  }
  if (unitId === null) {
    unitId = `unit_${nanoid(10)}`;
    try {
      insertIndexingUnitRow(ctx.db, unitId, questionId, Date.now());
    } catch (insertError) {
      ctx.logger?.warn(`[VfsFullIndexingService] Failed to insert question unit: ${messageOf(insertError)}`);
    }
  }
  return unitId;
}

function existingQuestionSegmentRowIds(db: SqlExecutor, unitId: string): string[] {
  const owners = vfsTableOwners(db);
  if (owners === undefined) return [];
  return owners.embeddingSegments.listLanceRowIdsByUnitAndModality(db, unitId, MODALITY_TEXT);
}

export interface QuestionIndexingContext {
  readonly db: SqlExecutor;
  readonly pipeline: VfsEmbeddingPipeline;
  readonly lanceStore: IndexingLanceStore;
  readonly chunkingConfig: ChunkingConfig;
  readonly questionRepo: QuestionRepository | undefined;
  readonly logger: LaneLogger | undefined;
}

/**
 * `VfsFullIndexingService::index_question`: index one question's content,
 * options, answer, explanation, tags and note as a text unit.
 */
export async function indexQuestion(
  ctx: QuestionIndexingContext, questionId: string, examId: string,
): Promise<[number, number]> {
  if (ctx.questionRepo === undefined) {
    throw new Error('L11 vfsRepo questions service is not available');
  }
  const question = ctx.questionRepo.getQuestion(ctx.db, questionId);
  if (question === null) {
    throw new Error(`Question not found: ${questionId}`);
  }
  const chunks = formatQuestionChunks(question, ctx.chunkingConfig);
  if (chunks.length === 0) return [0, 0];

  const examResource = getFullResource(ctx.db, examId);
  const folderId = examResource?.sourceId ?? null;
  const unitId = ensureQuestionUnitId(ctx, questionId);

  const result = await ctx.pipeline.indexChunks(
    questionId, unitId, 'question', folderId, chunks, MODALITY_TEXT, null,
  );
  const count = result.count;
  const dim = result.dim;
  if (result.index_profile_id === null) {
    throw new Error('question indexing result missing index_profile_id');
  }
  if (result.generation === null) {
    throw new Error('question indexing result missing generation');
  }
  const embeddingIds = result.embedding_ids;
  if (count > 0) {
    try {
      inTransaction(ctx.db, (tx) => {
        registerAndIncrementEmbeddingDim(tx, dim, MODALITY_TEXT, 0);
        setUnitIndexProfile(tx, unitId!, MODALITY_TEXT, result.index_profile_id!, result.generation!);
        if (embeddingIds.length !== chunks.length) {
          throw new Error(
            `question embedding_id mismatch: expected ${chunks.length}, got ${embeddingIds.length}`,
          );
        }
        const inputs: CreateSegmentInput[] = chunks.map((chunk, index) => ({
          unitId: unitId!,
          segmentIndex: chunk.index,
          modality: MODALITY_TEXT,
          embeddingDim: dim,
          lanceRowId: embeddingIds[index]!,
          contentText: chunk.text,
          startPos: chunk.start_pos,
          endPos: chunk.end_pos,
          metadataJson: null,
        }));
        replaceSegmentsByUnitAndModality(tx, questionId, unitId!, MODALITY_TEXT, inputs);
        markUnitIndexedRow(tx, unitId!, Date.now(), count, dim);
        refreshCountsFromSegments(tx);
      });
    } catch (syncError) {
      ctx.logger?.error(
        `[VfsFullIndexingService] SQLite metadata sync failed for question ${questionId}, rolling back Lance vectors: ${messageOf(syncError)}`,
      );
      try {
        await ctx.lanceStore.discardUncommittedRows?.(
          MODALITY_TEXT, questionId, embeddingIds,
        );
      } catch (rollbackError) {
        ctx.logger?.error(
          `[VfsFullIndexingService] Lance rollback also failed for question ${questionId}: ${messageOf(rollbackError)}`,
        );
      }
      throw syncError;
    }

    try {
      await ctx.lanceStore.deleteByUnitExceptIds?.(
        MODALITY_TEXT, questionId, unitId, embeddingIds,
      );
    } catch (cleanupError) {
      ctx.logger?.warn(
        `[VfsFullIndexingService] Deferred cleanup for question Unit ${unitId} failed: ${messageOf(cleanupError)}`,
      );
    }
  }
  return [count, dim];
}

/** `VfsFullIndexingService::index_exam_questions` (page 1, page size 1000), batched into one Lance commit. */
export async function indexExamQuestions(
  ctx: QuestionIndexingContext, examId: string,
  indexOne: (questionId: string) => Promise<[number, number]>,
): Promise<[number, number]> {
  if (ctx.questionRepo === undefined) {
    throw new Error('L11 vfsRepo questions service is not available');
  }
  const result = ctx.questionRepo.listQuestions(ctx.db, examId, {}, 1, 1000);
  if (result.questions.length === 0) return [0, 0];

  const examResource = getFullResource(ctx.db, examId);
  const folderId = examResource?.sourceId ?? null;

  interface PreparedQuestion {
    readonly questionId: string;
    readonly unitId: string;
    readonly chunks: TextChunk[];
    readonly staleRowIds: string[];
  }

  let success = 0;
  let failed = 0;
  const prepared: PreparedQuestion[] = [];
  for (const question of result.questions) {
    const chunks = formatQuestionChunks(question, ctx.chunkingConfig);
    if (chunks.length === 0) {
      success += 1;
      continue;
    }
    const unitId = ensureQuestionUnitId(ctx, question.id);
    prepared.push({
      questionId: question.id,
      unitId,
      chunks,
      staleRowIds: existingQuestionSegmentRowIds(ctx.db, unitId),
    });
  }

  if (prepared.length === 0) return [success, failed];

  const embeddings = ctx.pipeline.embeddingService();
  const precheckStore = ctx.lanceStore as PrecheckableLanceStore;

  try {
    // PR-19-2: pre-check model fingerprint compatibility BEFORE calling paid embedding APIs.
    if (typeof precheckStore.checkModelProfileCompatibility === 'function') {
      const [modelConfigId, modelName, fingerprint] = await embeddings.getEmbeddingModelInfo();
      precheckStore.checkModelProfileCompatibility(MODALITY_TEXT, modelConfigId, modelName, fingerprint);
    }

    const allChunks = prepared.flatMap((item) => item.chunks);
    const embeddingResult = await embeddings.generateEmbeddingsForChunks(allChunks, null);
    if (embeddingResult.chunks.length === 0) {
      return [success + prepared.length, failed];
    }
    await embeddings.ensureModelAssignmentUnchanged(
      embeddingResult.model_config_id,
      embeddingResult.model_name,
      embeddingResult.model_fingerprint,
    );
    const profile = ctx.lanceStore.ensureModelProfileWithFingerprint(
      MODALITY_TEXT,
      embeddingResult.embedding_dim,
      embeddingResult.model_config_id,
      embeddingResult.model_name,
      embeddingResult.model_fingerprint,
    );

    interface BuiltQuestionBatch {
      readonly prepared: PreparedQuestion;
      readonly generation: number | bigint;
      readonly rows: VfsLanceRow[];
      readonly embeddingIds: string[];
    }

    const built: BuiltQuestionBatch[] = [];
    const allRows: VfsLanceRow[] = [];
    let offset = 0;
    for (const item of prepared) {
      const embeddedSlice = embeddingResult.chunks.slice(offset, offset + item.chunks.length);
      offset += item.chunks.length;
      if (embeddedSlice.length !== item.chunks.length) {
        throw new Error(
          `question embedding_id mismatch for ${item.questionId}: expected ${item.chunks.length}, got ${embeddedSlice.length}`,
        );
      }
      const generation = ctx.lanceStore.nextUnitGeneration(item.unitId, MODALITY_TEXT);
      const rows = chunksToLanceRows(
        embeddedSlice,
        item.questionId,
        item.unitId,
        'question',
        folderId,
        profile.id,
        generation,
      );
      built.push({
        prepared: item,
        generation,
        rows,
        embeddingIds: rows.map((row) => row.embedding_id),
      });
      allRows.push(...rows);
    }

    await embeddings.ensureModelAssignmentUnchanged(
      embeddingResult.model_config_id,
      embeddingResult.model_name,
      embeddingResult.model_fingerprint,
    );

    // Single Lance add commit for the entire exam's questions.
    await ctx.lanceStore.writeChunks(MODALITY_TEXT, allRows);

    const allEmbeddingIds = allRows.map((row) => row.embedding_id);
    const dim = embeddingResult.embedding_dim;
    const now = Date.now();
    try {
      inTransaction(ctx.db, (tx) => {
        registerAndIncrementEmbeddingDim(tx, dim, MODALITY_TEXT, 0);
        for (const item of built) {
          setUnitIndexProfile(tx, item.prepared.unitId, MODALITY_TEXT, profile.id, item.generation);
          const inputs: CreateSegmentInput[] = item.prepared.chunks.map((chunk, index) => ({
            unitId: item.prepared.unitId,
            segmentIndex: chunk.index,
            modality: MODALITY_TEXT,
            embeddingDim: dim,
            lanceRowId: item.embeddingIds[index]!,
            contentText: chunk.text,
            startPos: chunk.start_pos,
            endPos: chunk.end_pos,
            metadataJson: null,
          }));
          replaceSegmentsByUnitAndModality(tx, item.prepared.questionId, item.prepared.unitId, MODALITY_TEXT, inputs);
          markUnitIndexedRow(tx, item.prepared.unitId, now, item.rows.length, dim);
        }
        refreshCountsFromSegments(tx);
      });
    } catch (syncError) {
      ctx.logger?.error(
        `[VfsFullIndexingService] Batch SQLite metadata sync failed for exam ${examId}, rolling back Lance vectors: ${messageOf(syncError)}`,
      );
      try {
        await ctx.lanceStore.deleteByEmbeddingIds(MODALITY_TEXT, allEmbeddingIds);
      } catch (rollbackError) {
        ctx.logger?.error(
          `[VfsFullIndexingService] Batch Lance rollback failed for exam ${examId}: ${messageOf(rollbackError)}`,
        );
      }
      throw syncError;
    }

    // Single stale-generation Lance delete across all re-indexed questions.
    const keepSet = new Set(allEmbeddingIds);
    const staleIds = built.flatMap((item) => item.prepared.staleRowIds).filter((id) => !keepSet.has(id));
    if (staleIds.length > 0) {
      try {
        await ctx.lanceStore.deleteByEmbeddingIds(MODALITY_TEXT, staleIds);
      } catch (cleanupError) {
        ctx.logger?.warn(
          `[VfsFullIndexingService] Deferred batch stale-row cleanup for exam ${examId} failed: ${messageOf(cleanupError)}`,
        );
      }
    }

    return [success + built.length, failed];
  } catch (batchError) {
    if (isModelFingerprintMismatchError(batchError)) {
      ctx.logger?.warn(`[VfsFullIndexingService] Aborting batch exam indexing ${examId} due to model mismatch: ${messageOf(batchError)}`);
      return [success, failed + prepared.length];
    }
    ctx.logger?.warn(`[VfsFullIndexingService] Batch exam indexing failed for ${examId}, falling back per-question: ${messageOf(batchError)}`);
    for (const item of prepared) {
      try {
        await indexOne(item.questionId);
        success += 1;
      } catch (error) {
        ctx.logger?.warn(`[VfsFullIndexingService] Failed to index question ${item.questionId}: ${messageOf(error)}`);
        failed += 1;
      }
    }
    if (success > 0) {
      try {
        refreshCountsFromSegments(ctx.db);
      } catch (refreshError) {
        ctx.logger?.warn(
          `[VfsFullIndexingService] Failed to refresh counts after batch indexing exam ${examId}: ${messageOf(refreshError)}`,
        );
      }
    }
    return [success, failed];
  }
}
