/**
 * Memory search store — TS mirror of `MemoryService::{search,
 * search_with_rerank, search_unified_for_purpose, apply_time_decay,
 * trigger_immediate_index}`.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { MemoryOperationScope, MemorySearchResult } from '../api.ts';
import type { MemoryVfsDependencies, VfsNote } from '../repository/vfs.ts';
import { readGuard, spaceGuard, watchNote } from '../repository/write-guards.ts';
import {
  buildFolderPath,
  factTexts,
  pendingMemoryResources,
  getFolderIdsRecursive,
  getNote,
  getNoteLocation,
  readNoteContent,
  listFoldersByParent,
  listNotesByResourceId,
  literalMemoryMatches,
  recordSearchHits,
} from '../repository/vfs.ts';
import type {
  RetrievalService, UnifiedRetrievalRequest, UnifiedRetrievalResponse, VfsIndexService,
} from '../../vfs-index/api.ts';
import type { MemoryConfig } from './config.ts';
import { f32 } from './f32.ts';
import { bindRecallRows, currentRecallRows } from './recall-delivery.ts';
import { rerankShortCircuit } from './reranker.ts';
import { bm25QueryTerms, bm25Scores, extractLexicalTerms, normalizeCalendarDates, requestedCalendarDay } from '../../vfs-index/api.ts';
import {
  collectEligibleSearchNotes,
  isNoteReadableInNamespace,
  isNoteWritableInNamespace,
  isVisibleMemoryNote,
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
  pendingRecall?(scope: MemoryOperationScope | null | undefined): Promise<boolean> | null;
  rootId(): string;
  getRootFolderId(): string | null;
  resolveReadNamespace(scopeOverride?: MemoryOperationScope | null): ResolvedMemoryNamespace;
  isNoteInMemoryRoot(noteId: string, rootId: string): boolean;
  warn(message: string): void;
  warnOnce(key: string, message: string): void;
}

function sameNamespace(a: ResolvedMemoryNamespace, b: ResolvedMemoryNamespace): boolean {
  return a.mode === b.mode && a.spaceId === b.spaceId && a.globalRootId === b.globalRootId
    && a.spaceMemoryFolderId === b.spaceMemoryFolderId;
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
    scopeOverride?: MemoryOperationScope | null,
    signal: AbortSignal | null = null): Promise<MemorySearchResult[]> {
    if (this.host.config.isPrivacyMode()) {
      this.host.warn('[Memory] Privacy mode enabled, skipping search_with_rerank (no external API calls)');
      return [];
    }
    if (useQueryRewrite) {
      this.host.warnOnce('query-rewrite',
        '[Memory] Query rewrite skipped: L02 LLM completion API is not published, using the original query');
    }
    const results = await this.search(query, topK, signal, scopeOverride);
    if (!currentRecallRows(results)) return [];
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
    purpose: 'user_retrieval' | 'internal_dedup' | 'management',
    signal: AbortSignal | null = null,
    scopeOverride?: MemoryOperationScope | null): Promise<MemorySearchResult[]> {
    if (topK === 0) return [];
    if (signal?.aborted) throw abortError();
    if (this.host.config.isPrivacyMode()) {
      this.host.warn('[Memory] Privacy mode enabled, skipping unified retrieval');
      return [];
    }

    const management = purpose === 'management';
    if (management && !query.trim()) return [];
    const sourceScope = scopeOverride !== undefined ? scopeOverride : this.host.activeScope;
    const effectiveScope = sourceScope == null ? sourceScope : { ...sourceScope };
    const pending = purpose === 'user_retrieval' ? this.host.pendingRecall?.(effectiveScope) : null;
    if (pending && (!await abortable(pending, signal) || this.host.config.isPrivacyMode())) return [];
    const epoch = this.recallEpoch(effectiveScope);
    const resolveNamespace = () => {
      const ns = this.host.resolveReadNamespace(effectiveScope);
      if (!management || ns.mode !== 'unscoped') return ns;
      // Match memory_list. A space may still be bound beneath an old root.
      const folderIds = ns.globalRootId === null ? [] : getFolderIdsRecursive(this.host.db, ns.globalRootId);
      return { ...ns, allMemoryFolderIds: new Set(folderIds) };
    };
    const ns = resolveNamespace();
    if (ns.status === 'unavailable') return [];

    const hasSpacesPartition = ns.globalRootId !== null && (
      ns.allMemoryFolderIds.size !== ns.globalPoolFolderIds.size
      || listFoldersByParent(this.host.db, ns.globalRootId).some(f => f.title === SPACES_CONTAINER_TITLE)
    );
    // 用户检索必须先过滤系统笔记和归档项。若等返回 topK 后再过滤，
    // 内部记录会占满候选，令仍有可见命中的查询看起来为空。
    const usePreconstrainedEntityFilter = purpose !== 'internal_dedup'
      || ns.mode !== 'unscoped' || hasSpacesPartition;

    let requestFolderIds: string[] | null = null;
    let requestResourceIds: string[] | null = null;
    let eligibleNotes: ReturnType<typeof collectEligibleSearchNotes> | null = null;

    if (usePreconstrainedEntityFilter) {
      try {
        eligibleNotes = collectEligibleSearchNotes(
          this.host.db,
          ns,
          purpose === 'management' ? 'user_retrieval' : purpose,
          effectiveScope?.targetPool,
        );
      } catch (error) {
        // 与未分区路径的 listNotesByResourceId 可选读取保持一致，绝不放宽范围重查。
        if (!management && ns.mode === 'unscoped' && !hasSpacesPartition) return [];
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
      resourceTypes: ['note'], skipEditionRanking: true,
    };
    // Capture both edges of the asynchronous search: a worker can publish a new
    // index after the lexical route already read the previous generation.
    const activeIds = purpose !== 'internal_dedup' ? requestResourceIds ?? [] : [];
    const inFlight = pendingMemoryResources(this.host.db, activeIds);
    const response = cancellable === undefined
      ? await abortable(retrieval.retrieve(request), signal)
      : await abortable(Promise.resolve().then(() => cancellable.search(request, signal)), signal);
    if (signal?.aborted) throw abortError();

    // Re-resolve live namespace state after async retrieval to guard against stale index entries or concurrent moves/unpins.
    const liveNs = resolveNamespace();
    if (liveNs.status === 'unavailable' || this.host.config.isPrivacyMode()
      || this.recallEpoch(effectiveScope) !== epoch || !sameNamespace(ns, liveNs)) return [];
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

    for (const id of pendingMemoryResources(this.host.db, activeIds)) inFlight.add(id);
    const pendingNotes = new Map<string, VfsNote>();
    if (inFlight.size && eligibleNotes) {
      const live = collectEligibleSearchNotes(this.host.db, liveNs, 'user_retrieval', effectiveScope?.targetPool);
      for (const [id, { note, folderId }] of live) {
        const before = eligibleNotes.get(id);
        if (inFlight.has(note.resourceId) && before?.folderId === folderId
          && before.note.resourceId === note.resourceId && before.note.createdAt === note.createdAt) {
          pendingNotes.set(id, note);
        }
      }
    }
    const texts = factTexts(this.host.db, [...pendingNotes.keys()]);
    const bodies = new Map([...texts].map(([id, body]) => [pendingNotes.get(id)!.resourceId, body]));
    const hits = response.result.hits.filter(({ hit }) => !inFlight.has(hit.identity.resourceId)
      || (!!hit.text.trim() && bodies.get(hit.identity.resourceId)?.includes(hit.text.trim())));
    const bestRrf = hits[0]?.rrfScore ?? 0;
    const results: MemorySearchResult[] = [];
    const receipts = new Map<string, { resourceId: string; createdAt: string; folderId: string }>();
    const seen = new Set<string>();
    const addHit = (note: VfsNote, retrievalScore: number, snippet?: string) => {
      if (purpose === 'internal_dedup' && note.title.startsWith('__')) return;
      if (note.tags.includes(TAG_ARCHIVED) || seen.has(note.id)) return;
      const before = eligibleNotes?.get(note.id);
      if (eligibleNotes !== null && (!before || before.note.createdAt !== note.createdAt
        || before.note.resourceId !== note.resourceId)) return;
      const authorized = purpose === 'internal_dedup'
        ? isNoteWritableInNamespace(this.host.db, note, liveNs, effectiveScope?.targetPool)
        : isNoteReadableInNamespace(this.host.db, note, liveNs);
      if (!authorized) return;
      const location = getNoteLocation(this.host.db, note.id);
      if (!location?.folderId || (before && before.folderId !== location.folderId)) return;
      const livePath = location.folderPath;
      if (purpose !== 'internal_dedup' && !isVisibleMemoryNote(note, livePath)) return;
      const chunkText = snippet ?? readNoteContent(this.host.deps, this.host.db, note.id);
      if (!chunkText?.trim()) return;
      receipts.set(note.id, { resourceId: note.resourceId, createdAt: note.createdAt, folderId: location.folderId });
      seen.add(note.id);
      const ownerRootId = owningNamespaceRootForNote(this.host.db, note.id, liveNs) ?? liveNs.globalRootId;
      results.push({
        noteId: note.id, noteTitle: note.title, folderPath: relativizeFolderPath(livePath, rootPathOf(ownerRootId)),
        chunkText, score: f32(retrievalScore * computeTagWeight(note.tags)), updatedAt: note.updatedAt,
      });
    };
    for (const fused of hits) {
      const candidateNotes = listNotesByResourceId(this.host.db, fused.hit.identity.resourceId, management);
      const retrievalScore = Number.isFinite(fused.rrfScore) && Number.isFinite(bestRrf)
        && bestRrf > 0 ? Math.min(1, Math.max(0, fused.rrfScore / bestRrf)) : 0;
      for (const note of candidateNotes) {
        addHit(note, retrievalScore);
        if (results.length >= retrievalK) break;
      }
      if (results.length >= retrievalK) break;
    }
    // Rank locally against the actual indexed candidates, not an isolated batch
    // where even the weakest pending match would always normalize to 1.
    if (texts.size && query.trim()) {
      const normalized = normalizeCalendarDates(query.trim()).toLowerCase();
      const patterns = [normalized, ...extractLexicalTerms(normalized)];
      const local = [...texts].flatMap(([id, body]) => {
        const note = pendingNotes.get(id)!;
        const doc = normalizeCalendarDates(note.title + '\n' + body).toLowerCase();
        return patterns.some(term => doc.includes(term)) ? [{ note, body, doc }] : [];
      });
      const scores = bm25Scores(bm25QueryTerms(normalized), [
        ...local.map(row => row.doc),
        ...results.filter(row => !pendingNotes.has(row.noteId))
          .map(row => normalizeCalendarDates(row.noteTitle + '\n' + row.chunkText)),
      ]);
      const best = scores.reduce((max, score) => Math.max(max, score), 0);
      const localStart = results.length;
      for (const [i, { note, body }] of local.entries()) {
        if (!scores[i] && !local[i]!.doc.includes(normalized)) continue;
        const score = best > 0 ? scores[i]! / best : 1;
        const position = body.toLowerCase().indexOf(query.trim().toLowerCase());
        const start = Math.max(0, position - 80);
        addHit(note, score, management ? Array.from(body.slice(start)).slice(0, 360).join('') : body);
      }
      // The existing stable date/tag ranking resolves ties in favour of new commits.
      results.unshift(...results.splice(localStart));
    }
    // The management UI additionally accepts literal title and body matches.
    if (management && eligibleNotes !== null && results.length < topK) {
      // Recheck before the SQL LIMIT. A newly hidden or moved match must
      // neither have its body read nor displace a still-visible result.
      const liveNotes = collectEligibleSearchNotes(this.host.db, liveNs, 'user_retrieval', effectiveScope?.targetPool);
      const remaining = [...liveNotes.keys()].filter(id => eligibleNotes.has(id) && !seen.has(id));
      for (const { note, snippet } of literalMemoryMatches(this.host.db, query.trim(), remaining, topK - results.length)) {
        addHit(note, 1, snippet);
      }
      if (results.length === 0 && response.result.failures.length > 0) {
        throw new Error('Memory search failed');
      }
    }
    const day = purpose === 'internal_dedup' ? null : requestedCalendarDay(query);
    const matching = day && new Set(results.filter(r => day(r.noteTitle) || day(r.chunkText)));
    if (matching?.size) {
      // Keep relevance and deliberate priorities. For a dated lookup, resolve
      // equal scores by the event date instead of the last note edit.
      results.sort((a, b) => b.score - a.score || Number(matching.has(b)) - Number(matching.has(a)));
    } else this.applyTimeDecay(results);
    const truncated = results.slice(0, topK);
    if (purpose === 'user_retrieval' && truncated.length > 0) {
      this.bindDeliveryCheck(truncated, receipts, liveNs, effectiveScope, epoch);
      if (!currentRecallRows(truncated)) return [];
    }
    if (purpose !== 'internal_dedup' && truncated.length > 0) {
      try { recordSearchHits(this.host.deps, this.host.db, truncated.map(result => result.noteId), Date.now()); }
      catch (error) { this.host.warn(`[Memory] Failed to record search hits: ${errorText(error)}`); }
    }
    return truncated;
  }

  private recallEpoch(scope: MemoryOperationScope | null | undefined): string | undefined {
    const epoch = this.host.config.getWriteEpoch?.();
    return epoch === undefined ? undefined : JSON.stringify([epoch, spaceGuard(this.host.db, scope?.spaceId)]);
  }

  /** Keep only the selected sources, never an open read transaction or the full candidate set. */
  private bindDeliveryCheck(rows: MemorySearchResult[],
    receipts: ReadonlyMap<string, { resourceId: string; createdAt: string; folderId: string }>,
    ns: ResolvedMemoryNamespace, scope: MemoryOperationScope | null | undefined,
    epoch: string | undefined): void {
    const selected = new Map(rows.map(row => [row, {
      ...row, ...receipts.get(row.noteId)!, incarnation: epoch === undefined ? null : watchNote(this.host.db, row.noteId),
    }]));
    bindRecallRows(rows, batch => {
      const { config, db, deps } = this.host;
      if (config.isPrivacyMode() || this.recallEpoch(scope) !== epoch) return false;
      const live = this.host.resolveReadNamespace(scope);
      if (live.status !== 'ready' || !sameNamespace(ns, live)) return false;
      return batch.every(row => {
        const expected = selected.get(row);
        if (!expected || expected.noteId !== row.noteId || expected.chunkText !== row.chunkText
          || expected.updatedAt !== row.updatedAt || expected.folderPath !== row.folderPath
          || expected.noteTitle !== row.noteTitle) return false;
        const note = getNote(deps, db, row.noteId);
        if (!note || note.deletedAt !== null || note.tags.includes(TAG_ARCHIVED)
          || (expected.incarnation !== null && readGuard(db, 'note:' + note.id) !== expected.incarnation)
          || note.resourceId !== expected.resourceId || note.createdAt !== expected.createdAt
          || note.title !== expected.noteTitle || note.updatedAt !== expected.updatedAt
          || !isNoteReadableInNamespace(db, note, live)) return false;
        const loc = getNoteLocation(db, row.noteId);
        if (loc?.folderId !== expected.folderId) return false;
        const root = owningNamespaceRootForNote(db, note.id, live) ?? live.globalRootId;
        const path = relativizeFolderPath(loc.folderPath, root === null ? '' : buildFolderPath(db, root));
        return path === expected.folderPath && isVisibleMemoryNote(note, loc.folderPath)
          && readNoteContent(deps, db, row.noteId) === expected.chunkText;
      });
    });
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
      // Zero chunks can mean lexical-only, disabled, or deferred. In all
      // cases the owner has the only trustworthy source version and state.
      const [chunkCount, dim] = await index.indexing.indexResource(resourceId, null, null);
      this.host.hostContext.log.logger(LOG_TARGET).info(
        `[Memory] Immediate index returned for resource ${resourceId} (${chunkCount} chunks, dim=${dim})`);
    } catch (error) {
      this.host.warn(`[Memory] Immediate index failed for resource ${resourceId} (retry managed by VFS): ${errorText(error)}`);
    }
  }
}
