/**
 * Memory search store — TS mirror of `MemoryService::{search,
 * search_with_rerank, search_unified_for_purpose, apply_time_decay,
 * trigger_immediate_index}`.
 */
import { isInternalMemoryVfsNode } from '../../../../contracts/memory-vfs.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { MemoryOperationScope, MemorySearchResult } from '../api.ts';
import type { MemoryVfsDependencies } from '../repository/vfs.ts';
import {
  buildFolderPath,
  getFolderIdsRecursive,
  getNoteLocation,
  listFoldersByParent,
  listNotesByResourceId,
  markIndexed,
  recordSearchHits,
} from '../repository/vfs.ts';
import type {
  RetrievalService, UnifiedRetrievalRequest, UnifiedRetrievalResponse, VfsIndexService,
} from '../../vfs-index/api.ts';
import type { MemoryConfig } from './config.ts';
import { f32 } from './f32.ts';
import { rerankShortCircuit } from './reranker.ts';
import {
  collectEligibleSearchNotes,
  isNoteReadableInNamespace,
  isNoteWritableInNamespace,
  owningNamespaceRootForNote,
  SPACES_CONTAINER_TITLE,
  type ResolvedMemoryNamespace,
} from './namespace-scope.ts';
import {
  LOG_TARGET, TAG_ARCHIVED, TIME_DECAY_HALF_LIFE_DAYS, computeTagWeight, ctxGet, errorText,
  relativizeFolderPath,
} from './memory-utils.ts';

/** L12 cancellation-capable retrieval service (published entry point pending in main). */
interface CancellableRetrievalLike {
  search(request: UnifiedRetrievalRequest, signal: AbortSignal | null): Promise<UnifiedRetrievalResponse>;
}

function abortError(): Error {
  const error = new Error('memory search aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * Rejects as soon as `signal` aborts. When the provider exposes the cancellable
 * entry point the same signal is passed down, so the owner can drop the actual
 * retrieval work; the race alone only stops the memory post-processing.
 */
function abortable<T>(operation: Promise<T>, signal: AbortSignal | null): Promise<T> {
  if (signal === null) return operation;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then((value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, (error: unknown) => {
      signal.removeEventListener('abort', onAbort);
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

export interface SearchStoreHost {
  readonly hostContext: Context;
  readonly db: DatabaseHandle;
  readonly deps: MemoryVfsDependencies;
  readonly config: MemoryConfig;
  readonly activeScope?: MemoryOperationScope | null;
  rootId(): string;
  getRootFolderId(): string | null;
  resolveReadNamespace(scopeOverride?: MemoryOperationScope | null): ResolvedMemoryNamespace;
  isNoteInMemoryRoot(noteId: string, rootId: string): boolean;
  warn(message: string): void;
  warnOnce(key: string, message: string): void;
}

export class MemorySearchStore {
  private readonly host: SearchStoreHost;
  constructor(host: SearchStoreHost) { this.host = host; }

  /** Rust `MemoryService::search` (user retrieval purpose). */
  async search(query: string, topK: number,
    signal: AbortSignal | null = null,
    scopeOverride?: MemoryOperationScope | null): Promise<MemorySearchResult[]> {
    if (signal?.aborted) throw abortError();
    return this.searchForPurpose(query, topK, 'user_retrieval', signal, scopeOverride);
  }

  /**
   * Rust `search_with_rerank`: the Host has no published reranker model API, so
   * `has_reranker_api()` is false and the deterministic short-circuit applies.
   */
  async searchWithRerank(query: string, topK: number,
    useQueryRewrite: boolean,
    scopeOverride?: MemoryOperationScope | null): Promise<MemorySearchResult[]> {
    if (this.host.config.isPrivacyMode()) {
      this.host.warn('[Memory] Privacy mode enabled, skipping search_with_rerank (no external API calls)');
      return [];
    }
    if (useQueryRewrite) {
      this.host.warnOnce('query-rewrite',
        '[Memory] Query rewrite skipped: L02 LLM completion API is not published, using the original query');
    }
    const results = await this.search(query, topK, null, scopeOverride);
    const reranked = rerankShortCircuit(results, false) ?? results;
    return reranked.slice(0, topK);
  }

  /**
   * Rust `search_with_embedding_for_purpose`: a bare vector has no model/profile
   * fingerprint, so the embedding is deliberately ignored and the unified route
   * still selects lexical/vector spaces itself.
   */
  async searchWithEmbeddingForPurpose(query: string, _queryEmbedding: readonly number[],
    topK: number, purpose: 'user_retrieval' | 'internal_dedup'): Promise<MemorySearchResult[]> {
    return this.searchForPurpose(query, topK, purpose);
  }

  async searchWithEmbedding(query: string, queryEmbedding: readonly number[],
    topK: number): Promise<MemorySearchResult[]> {
    return this.searchWithEmbeddingForPurpose(query, queryEmbedding, topK, 'user_retrieval');
  }

  /** Rust `search_unified_for_purpose`: VFS lexical/vector routes, then memory post-processing. */
  async searchForPurpose(query: string, topK: number,
    purpose: 'user_retrieval' | 'internal_dedup',
    signal: AbortSignal | null = null,
    scopeOverride?: MemoryOperationScope | null): Promise<MemorySearchResult[]> {
    if (topK === 0) return [];
    if (signal?.aborted) throw abortError();
    if (this.host.config.isPrivacyMode()) {
      this.host.warn('[Memory] Privacy mode enabled, skipping unified retrieval');
      return [];
    }

    const effectiveScope = scopeOverride !== undefined ? scopeOverride : this.host.activeScope;
    const ns = this.host.resolveReadNamespace(effectiveScope);
    if (ns.status === 'unavailable') return [];

    const hasSpacesPartition = ns.globalRootId !== null && (
      ns.allMemoryFolderIds.size !== ns.globalPoolFolderIds.size
      || listFoldersByParent(this.host.db, ns.globalRootId).some(f => f.title === SPACES_CONTAINER_TITLE)
    );
    // 用户检索必须先过滤系统笔记和归档项。若等返回 topK 后再过滤，
    // 内部记录会占满候选，令仍有可见命中的查询看起来为空。
    const usePreconstrainedEntityFilter = purpose === 'user_retrieval'
      || ns.mode !== 'unscoped' || hasSpacesPartition;

    let requestFolderIds: string[] | null = null;
    let requestResourceIds: string[] | null = null;
    let eligibleNotes: Map<string, { note: import('../repository/vfs.ts').VfsNote; folderId: string; namespaceRootId: string }> | null = null;

    if (usePreconstrainedEntityFilter) {
      try {
        eligibleNotes = collectEligibleSearchNotes(
          this.host.db,
          ns,
          purpose,
          effectiveScope?.targetPool,
        );
      } catch (error) {
        // 与未分区路径的 listNotesByResourceId 可选读取保持一致，绝不放宽范围重查。
        if (ns.mode === 'unscoped' && !hasSpacesPartition) return [];
        throw error;
      }
      if (eligibleNotes.size === 0) return [];
      requestResourceIds = [
        ...new Set([...eligibleNotes.values()].map(entry => entry.note.resourceId)),
      ];
      if (requestResourceIds.length === 0) return [];
      requestFolderIds = null;
    } else {
      const rootId = ns.globalRootId ?? this.host.rootId();
      const folderIds = getFolderIdsRecursive(this.host.db, rootId);
      if (folderIds.length === 0) return [];
      requestFolderIds = folderIds;
      requestResourceIds = null;
    }

    const retrieval = ctxGet(this.host.hostContext, 'retrieval') as RetrievalService | undefined;
    if (retrieval === undefined) throw new Error('retrieval is not available');
    const cancellable = ctxGet(this.host.hostContext, 'retrievalCancellable') as
      CancellableRetrievalLike | undefined;
    const retrievalK = Math.min(Number.MAX_SAFE_INTEGER, topK * 3);
    const request: UnifiedRetrievalRequest = {
      queryText: query, queryImageBase64: null, queryImageMediaType: null,
      queryModality: 'text', topK: retrievalK, folderIds: requestFolderIds, resourceIds: requestResourceIds,
      resourceTypes: ['note'],
    };
    const response = cancellable === undefined
      ? await abortable(retrieval.retrieve(request), signal)
      : await abortable(Promise.resolve().then(() => cancellable.search(request, signal)), signal);
    if (signal?.aborted) throw abortError();

    // Re-resolve live namespace state after async retrieval to guard against stale index entries or concurrent moves/unpins.
    const liveNs = this.host.resolveReadNamespace(effectiveScope);
    if (liveNs.status === 'unavailable') return [];
    const rootPathCache = new Map<string, string>();
    const rootPathOf = (rid: string | null): string => {
      if (rid === null) return '';
      let cached = rootPathCache.get(rid);
      if (cached === undefined) {
        cached = buildFolderPath(this.host.db, rid);
        rootPathCache.set(rid, cached);
      }
      return cached;
    };

    const bestRrf = response.result.hits[0]?.rrfScore ?? 0;
    const results: MemorySearchResult[] = [];
    const seen = new Set<string>();
    for (const fused of response.result.hits) {
      const candidateNotes = listNotesByResourceId(this.host.db, fused.hit.identity.resourceId);
      if (candidateNotes.length === 0) continue;
      for (const note of candidateNotes) {
        if (note.title.startsWith('__')) continue;
        if (note.tags.includes(TAG_ARCHIVED)) continue;
        if (seen.has(note.id)) continue;
        if (eligibleNotes !== null && !eligibleNotes.has(note.id)) continue;
        const authorized = purpose === 'internal_dedup'
          ? isNoteWritableInNamespace(this.host.db, note, liveNs, effectiveScope?.targetPool)
          : isNoteReadableInNamespace(this.host.db, note, liveNs);
        if (!authorized) continue;
        seen.add(note.id);
        const ownerRootId = owningNamespaceRootForNote(this.host.db, note.id, liveNs) ?? liveNs.globalRootId;
        const folderPath = relativizeFolderPath(
          getNoteLocation(this.host.db, note.id)?.folderPath ?? '',
          rootPathOf(ownerRootId),
        );
        // Folders may have been moved or renamed since the index was built.
        // Resolve live membership before this hit can take a visible result slot.
        if (purpose === 'user_retrieval' && isInternalMemoryVfsNode({ name: note.title, path: folderPath })) continue;
        const retrievalScore = Number.isFinite(fused.rrfScore) && Number.isFinite(bestRrf)
          && bestRrf > 0 ? Math.min(1, Math.max(0, fused.rrfScore / bestRrf)) : 0;
        results.push({
          noteId: note.id, noteTitle: note.title, folderPath,
          chunkText: fused.hit.text,
          score: f32(retrievalScore * computeTagWeight(note.tags)),
          updatedAt: note.updatedAt,
        });
        if (results.length >= retrievalK) break;
      }
      if (results.length >= retrievalK) break;
    }
    this.applyTimeDecay(results);
    const truncated = results.slice(0, topK);
    if (purpose === 'user_retrieval' && truncated.length > 0) {
      try { recordSearchHits(this.host.deps, this.host.db, truncated.map(result => result.noteId), Date.now()); }
      catch (error) { this.host.warn(`[Memory] Failed to record search hits: ${errorText(error)}`); }
    }
    return truncated;
  }

  /** Rust `apply_time_decay` (RFC3339 or numeric epoch strings). */
  private applyTimeDecay(results: MemorySearchResult[]): void {
    const nowMs = Date.now();
    for (const result of results) {
      let ageDays = 0;
      if (result.updatedAt !== null && result.updatedAt !== undefined) {
        const parsed = Date.parse(result.updatedAt);
        if (Number.isFinite(parsed)) {
          ageDays = Math.max(0, nowMs - parsed) / 86_400_000;
        } else {
          const numeric = Number(result.updatedAt);
          ageDays = Number.isFinite(numeric)
            ? Math.max(0, (nowMs - numeric) / (1000 * 86_400)) : 0;
        }
      }
      result.score = f32(result.score * Math.pow(0.5, ageDays / TIME_DECAY_HALF_LIFE_DAYS));
    }
    results.sort((a, b) => b.score - a.score);
  }

  /** Rust handlers' `trigger_immediate_index` (fire-and-forget, failures only warn). */
  async triggerImmediateIndex(resourceId: string): Promise<void> {
    const index = ctxGet(this.host.hostContext, 'vfsIndex') as VfsIndexService | undefined;
    if (index === undefined) {
      this.host.warn(`[Memory] vfsIndex is not available; immediate index for ${resourceId} skipped`);
      return;
    }
    try {
      const [chunkCount, dim] = await index.indexing.indexResource(resourceId, null, null);
      try { markIndexed(this.host.deps, this.host.db, resourceId, `mem_handler_${Date.now()}`); }
      catch (error) {
        this.host.warn(`[Memory] Failed to mark indexed after immediate indexing: ${errorText(error)}`);
      }
      this.host.hostContext.log.logger(LOG_TARGET).info(
        `[Memory] Immediate index completed for resource ${resourceId} (${chunkCount} chunks, dim=${dim})`);
    } catch (error) {
      this.host.warn(`[Memory] Immediate index failed for resource ${resourceId} (will retry in next batch): ${errorText(error)}`);
    }
  }
}
